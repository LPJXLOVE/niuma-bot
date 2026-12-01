import AVFoundation
import Speech
import SwiftUI
import UIKit
import UserNotifications

struct CameraPicker: UIViewControllerRepresentable {
    @Environment(\.dismiss) private var dismiss
    let onCaptured: (Data, String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    final class Coordinator: NSObject, UINavigationControllerDelegate, UIImagePickerControllerDelegate {
        private let owner: CameraPicker
        init(_ owner: CameraPicker) { self.owner = owner }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            owner.dismiss()
        }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let image = info[.originalImage] as? UIImage,
               let jpeg = image.jpegData(compressionQuality: 0.86) {
                let name = "camera-\(Int(Date().timeIntervalSince1970)).jpg"
                owner.onCaptured(jpeg, name)
            }
            owner.dismiss()
        }
    }
}

@MainActor
@Observable
final class SpeechDictation {
    var recording = false
    var error: String?

    @ObservationIgnored private let audioEngine = AVAudioEngine()
    @ObservationIgnored private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    @ObservationIgnored private var recognitionTask: SFSpeechRecognitionTask?
    @ObservationIgnored private var baseDraft = ""

    func toggle(currentDraft: String, onText: @escaping @MainActor (String) -> Void) {
        if recording {
            stop()
            return
        }
        error = nil
        Task { await start(currentDraft: currentDraft, onText: onText) }
    }

    func stop() {
        if audioEngine.isRunning {
            audioEngine.stop()
            audioEngine.inputNode.removeTap(onBus: 0)
        }
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil
        recording = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func start(currentDraft: String, onText: @escaping @MainActor (String) -> Void) async {
        let speechStatus = await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { status in
                continuation.resume(returning: status)
            }
        }
        guard speechStatus == .authorized else {
            error = "请在系统设置中允许语音识别权限。"
            return
        }

        let micAllowed: Bool
        if #available(iOS 17.0, *) {
            micAllowed = await AVAudioApplication.requestRecordPermission()
        } else {
            micAllowed = await withCheckedContinuation { continuation in
                AVAudioSession.sharedInstance().requestRecordPermission { granted in
                    continuation.resume(returning: granted)
                }
            }
        }
        guard micAllowed else {
            error = "请在系统设置中允许麦克风权限。"
            return
        }

        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN")) ?? SFSpeechRecognizer(),
              recognizer.isAvailable else {
            error = "当前设备语音识别服务暂不可用。"
            return
        }

        stop()
        baseDraft = currentDraft
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.record, mode: .measurement, options: .duckOthers)
            try session.setActive(true, options: .notifyOthersOnDeactivation)

            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            recognitionRequest = request

            let inputNode = audioEngine.inputNode
            let format = inputNode.outputFormat(forBus: 0)
            inputNode.removeTap(onBus: 0)
            inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak request] buffer, _ in
                request?.append(buffer)
            }

            audioEngine.prepare()
            try audioEngine.start()
            recording = true

            recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, err in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    if let result {
                        let spoken = result.bestTranscription.formattedString
                        let sep = self.baseDraft.isEmpty || self.baseDraft.hasSuffix(" ") || self.baseDraft.hasSuffix("\n") ? "" : " "
                        onText(self.baseDraft + sep + spoken)
                        if result.isFinal { self.stop() }
                    } else if err != nil {
                        self.stop()
                    }
                }
            }
        } catch {
            self.error = "无法启动语音输入：\(error.localizedDescription)"
            stop()
        }
    }
}

@MainActor
@Observable
final class MobilePushManager {
    static let shared = MobilePushManager()

    var statusText = "未开启"
    var registered = false
    var deviceToken: String?
    private weak var activeAPI: OpenBotAPI?

    func enablePush(api: OpenBotAPI) async {
        activeAPI = api
        do {
            let granted = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .badge, .sound])
            guard granted else {
                statusText = "系统通知权限未开启"
                return
            }
            statusText = "正在向 APNs 注册设备…"
            UIApplication.shared.registerForRemoteNotifications()
            if let token = deviceToken {
                await registerTokenWithServer(token)
            }
        } catch {
            statusText = "无法请求通知权限：\(error.localizedDescription)"
        }
    }

    func didReceiveDeviceToken(_ data: Data) {
        let token = data.map { String(format: "%02x", $0) }.joined()
        deviceToken = token
        Task { await registerTokenWithServer(token) }
    }

    func didFailToRegister(_ error: Error) {
        statusText = "APNs 注册未启用（需真机推送证书）：\(error.localizedDescription)"
    }

    private func registerTokenWithServer(_ token: String) async {
        guard let api = activeAPI else { return }
        #if DEBUG
        let env = "sandbox"
        #else
        let env = "production"
        #endif
        do {
            let _: OK = try await api.post(
                "push/mobile/register",
                MobilePushRegisterRequest(platform: "ios", token: token, environment: env)
            )
            registered = true
            statusText = "已注册本机推送令牌"
        } catch {
            statusText = "推送令牌上传失败：\(error.localizedDescription)"
        }
    }
}

final class PushAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Task { @MainActor in
            MobilePushManager.shared.didReceiveDeviceToken(deviceToken)
        }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Task { @MainActor in
            MobilePushManager.shared.didFailToRegister(error)
        }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .sound, .badge]
    }
}
