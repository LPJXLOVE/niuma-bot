import AVFoundation
import AVKit
import QuickLook
import SwiftUI
import UIKit
import WebKit

@MainActor
final class MediaImageCache {
    static let shared = MediaImageCache()
    private let cache: NSCache<NSString, UIImage> = {
        let store = NSCache<NSString, UIImage>()
        store.countLimit = 80
        store.totalCostLimit = 48 * 1024 * 1024
        return store
    }()

    func image(for key: String) -> UIImage? {
        cache.object(forKey: key as NSString)
    }

    func set(_ image: UIImage, for key: String) {
        let cost = Int(image.size.width * image.size.height * image.scale * image.scale * 4)
        cache.setObject(image, forKey: key as NSString, cost: max(1, cost))
    }
}

struct AuthenticatedImageView: View {
    let item: DeliverableItem
    let api: OpenBotAPI
    let account: Account
    let maxHeight: CGFloat

    @State private var image: UIImage?
    @State private var loading = false
    @State private var failed = false

    private var cacheKey: String {
        api.address.endpoint(item.endpointPath, query: item.queryItems()).absoluteString
    }

    var body: some View {
        ZStack {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
            } else if failed {
                VStack(spacing: 6) {
                    Image(systemName: "photo.badge.exclamationmark")
                        .font(.title3)
                        .foregroundStyle(.secondary)
                    Text(item.name)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                .padding(10)
            } else {
                ProgressView()
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: maxHeight)
        .background(.quaternary)
        .clipped()
        .task(id: "\(cacheKey)-\(account.accessRevision)") {
            await load()
        }
    }

    private func load() async {
        if let cached = MediaImageCache.shared.image(for: cacheKey) {
            image = cached
            failed = false
            return
        }
        guard !loading else { return }
        loading = true
        failed = false
        defer { loading = false }
        do {
            let (data, _) = try await api.fetchMediaData(path: item.endpointPath, query: item.queryItems())
            try Task.checkCancellation()
            if let decoded = UIImage(data: data) {
                MediaImageCache.shared.set(decoded, for: cacheKey)
                image = decoded
            } else {
                failed = true
            }
        } catch where !Task.isCancelled {
            failed = true
            account.report(error)
        } catch {}
    }
}

struct PendingAttachmentStrip: View {
    let items: [PendingAttachment]
    let onRemove: (UUID) -> Void
    let onRetry: (UUID) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 10) {
                ForEach(items) { item in
                    ZStack(alignment: .topTrailing) {
                        content(for: item)
                            .overlay {
                                if item.isUploading {
                                    RoundedRectangle(cornerRadius: 12)
                                        .fill(.black.opacity(0.35))
                                        .overlay { ProgressView().tint(.white) }
                                } else if item.errorText != nil {
                                    Button {
                                        onRetry(item.id)
                                    } label: {
                                        RoundedRectangle(cornerRadius: 12)
                                            .fill(.red.opacity(0.75))
                                            .overlay {
                                                VStack(spacing: 2) {
                                                    Image(systemName: "arrow.clockwise")
                                                        .font(.caption.bold())
                                                    Text("重试")
                                                        .font(.caption2.bold())
                                                }
                                                .foregroundStyle(.white)
                                            }
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        Button {
                            onRemove(item.id)
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: 18))
                                .foregroundStyle(.white, .black.opacity(0.7))
                        }
                        .offset(x: 6, y: -6)
                        .accessibilityLabel("移除附件 \(item.name)")
                    }
                    .padding(.top, 6)
                    .padding(.trailing, 6)
                }
            }
            .padding(.horizontal, 14)
            .padding(.bottom, 6)
        }
    }

    @ViewBuilder
    private func content(for item: PendingAttachment) -> some View {
        if let thumb = item.thumbnail {
            Image(uiImage: thumb)
                .resizable()
                .scaledToFill()
                .frame(width: 64, height: 64)
                .clipShape(RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).stroke(.separator, lineWidth: 0.5))
        } else {
            HStack(spacing: 8) {
                Image(systemName: item.kind.systemImage)
                    .font(.title3)
                    .foregroundStyle(.tint)
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.name)
                        .font(.caption.weight(.medium))
                        .lineLimit(1)
                    if let sizeText = MediaKind.formatSize(item.size) {
                        Text(sizeText)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
            }
            .padding(.horizontal, 10)
            .frame(height: 64)
            .frame(maxWidth: 180)
            .background(.quaternary, in: RoundedRectangle(cornerRadius: 12))
        }
    }
}

struct DeliverableListView: View {
    let items: [DeliverableItem]
    let api: OpenBotAPI
    let account: Account
    let alignedRight: Bool
    let onSelect: (DeliverableItem) -> Void

    private var images: [DeliverableItem] { items.filter { $0.kind == .image } }
    private var others: [DeliverableItem] { items.filter { $0.kind != .image } }

    var body: some View {
        VStack(alignment: alignedRight ? .trailing : .leading, spacing: 8) {
            if !images.isEmpty {
                if images.count == 1, let single = images.first {
                    Button { onSelect(single) } label: {
                        AuthenticatedImageView(item: single, api: api, account: account, maxHeight: 200)
                            .frame(maxWidth: 260)
                            .clipShape(RoundedRectangle(cornerRadius: 14))
                            .overlay(RoundedRectangle(cornerRadius: 14).stroke(.separator, lineWidth: 0.5))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("预览图片 \(single.name)")
                } else {
                    LazyVGrid(
                        columns: [GridItem(.flexible(), spacing: 6), GridItem(.flexible(), spacing: 6)],
                        spacing: 6
                    ) {
                        ForEach(images) { img in
                            Button { onSelect(img) } label: {
                                AuthenticatedImageView(item: img, api: api, account: account, maxHeight: 118)
                                    .clipShape(RoundedRectangle(cornerRadius: 12))
                                    .overlay(RoundedRectangle(cornerRadius: 12).stroke(.separator, lineWidth: 0.5))
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("预览图片 \(img.name)")
                        }
                    }
                    .frame(maxWidth: 280)
                }
            }
            ForEach(others) { item in
                Button { onSelect(item) } label: {
                    DeliverableCardRow(item: item)
                }
                .buttonStyle(.plain)
            }
        }
    }
}

struct DeliverableCardRow: View {
    let item: DeliverableItem

    var body: some View {
        HStack(spacing: 11) {
            Image(systemName: item.kind.systemImage)
                .font(.body.weight(.semibold))
                .foregroundStyle(iconColor)
                .frame(width: 36, height: 36)
                .background(iconColor.opacity(0.14), in: RoundedRectangle(cornerRadius: 10))
            VStack(alignment: .leading, spacing: 2) {
                Text(item.name)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(.primary)
                    .lineLimit(1)
                Text(item.subtitle)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 4)
            Image(systemName: actionIcon)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(.secondary)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .frame(maxWidth: 300, alignment: .leading)
        .background(.quaternary.opacity(0.8), in: RoundedRectangle(cornerRadius: 14))
    }

    private var iconColor: Color {
        switch item.kind {
        case .video: .purple
        case .audio: AppTheme.warn
        case .pdf: AppTheme.err
        case .markdown: AppTheme.accent
        case .htmlPage: AppTheme.accent
        default: AppTheme.accent
        }
    }

    private var actionIcon: String {
        switch item.kind {
        case .video, .audio: "play.fill"
        default: "chevron.right"
        }
    }
}

struct MediaPreviewSheet: View {
    @Environment(\.dismiss) private var dismiss
    let item: DeliverableItem
    let api: OpenBotAPI
    let account: Account

    @State private var localFileURL: URL?
    @State private var image: UIImage?
    @State private var markdownText: String?
    @State private var loading = true
    @State private var error: String?
    @State private var zoomScale: CGFloat = 1
    @State private var lastZoomScale: CGFloat = 1

    var body: some View {
        NavigationStack {
            Group {
                if item.kind == .htmlPage {
                    ArtifactPageWebView(item: item, api: api, error: $error)
                } else if loading {
                    VStack(spacing: 12) {
                        ProgressView()
                        Text("正在加载 \(item.name)…")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let error {
                    ContentUnavailableView {
                        Label("无法加载", systemImage: "exclamationmark.triangle")
                    } description: {
                        Text(error)
                    } actions: {
                        Button("重试") { Task { await loadContent() } }
                            .buttonStyle(.borderedProminent)
                    }
                } else {
                    previewContent
                }
            }
            .navigationTitle(item.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
                if let localFileURL {
                    ToolbarItem(placement: .primaryAction) {
                        ShareLink(item: localFileURL) {
                            Image(systemName: "square.and.arrow.up")
                        }
                        .accessibilityLabel("分享或保存")
                    }
                }
            }
        }
        .task(id: "\(item.id)-\(account.accessRevision)") {
            if item.kind != .htmlPage {
                await loadContent()
            } else {
                loading = false
            }
        }
    }

    @ViewBuilder
    private var previewContent: some View {
        switch item.kind {
        case .image:
            if let image {
                GeometryReader { proxy in
                    ScrollView([.horizontal, .vertical], showsIndicators: false) {
                        Image(uiImage: image)
                            .resizable()
                            .scaledToFit()
                            .frame(
                                width: proxy.size.width * zoomScale,
                                height: proxy.size.height * zoomScale
                            )
                            .gesture(
                                MagnifyGesture()
                                    .onChanged { value in
                                        zoomScale = min(4, max(1, lastZoomScale * value.magnification))
                                    }
                                    .onEnded { _ in
                                        lastZoomScale = zoomScale
                                    }
                            )
                            .onTapGesture(count: 2) {
                                withAnimation(.snappy) {
                                    if zoomScale > 1.05 {
                                        zoomScale = 1
                                        lastZoomScale = 1
                                    } else {
                                        zoomScale = 2.2
                                        lastZoomScale = 2.2
                                    }
                                }
                            }
                    }
                }
                .background(.black)
            }
        case .video:
            if let localFileURL {
                NativeVideoPlayerView(url: localFileURL)
                    .background(.black)
            }
        case .audio:
            if let localFileURL {
                NativeAudioPlayerView(url: localFileURL, title: item.name, subtitle: item.subtitle)
            }
        case .markdown:
            if let markdownText {
                ScrollView {
                    Text(renderedMarkdown(markdownText))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(16)
                }
            }
        case .pdf, .file:
            if let localFileURL {
                QuickLookPreview(url: localFileURL)
                    .ignoresSafeArea(edges: .bottom)
            }
        case .htmlPage:
            EmptyView()
        }
    }

    private func renderedMarkdown(_ raw: String) -> AttributedString {
        (try? AttributedString(markdown: raw, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
            ?? AttributedString(raw)
    }

    private func loadContent() async {
        loading = true
        error = nil
        do {
            let fileURL = try await api.downloadMedia(
                path: item.endpointPath,
                query: item.queryItems(),
                suggestedName: item.name
            )
            try Task.checkCancellation()
            localFileURL = fileURL
            switch item.kind {
            case .image:
                let data = try Data(contentsOf: fileURL)
                if let decoded = UIImage(data: data) {
                    image = decoded
                } else {
                    self.error = "图片格式无法识别。"
                }
            case .markdown:
                let data = try Data(contentsOf: fileURL)
                markdownText = String(decoding: data, as: UTF8.self)
            default:
                break
            }
            loading = false
        } catch where !Task.isCancelled {
            self.error = error.localizedDescription
            account.report(error)
            loading = false
        } catch {}
    }
}

private struct NativeVideoPlayerView: View {
    let url: URL
    @State private var player: AVPlayer?

    var body: some View {
        Group {
            if let player {
                VideoPlayer(player: player)
            } else {
                ProgressView()
            }
        }
        .onAppear {
            let avPlayer = AVPlayer(url: url)
            player = avPlayer
            avPlayer.play()
        }
        .onDisappear {
            player?.pause()
            player = nil
        }
    }
}

private struct NativeAudioPlayerView: View {
    let url: URL
    let title: String
    let subtitle: String

    @State private var player: AVPlayer?
    @State private var playing = false
    @State private var currentTime: Double = 0
    @State private var duration: Double = 0
    @State private var timeObserver: Any?

    var body: some View {
        VStack(spacing: 24) {
            Spacer()
            Image(systemName: "waveform.circle.fill")
                .font(.system(size: 76))
                .foregroundStyle(.tint)
            VStack(spacing: 4) {
                Text(title).font(.headline).multilineTextAlignment(.center)
                Text(subtitle).font(.subheadline).foregroundStyle(.secondary)
            }
            .padding(.horizontal, 24)

            VStack(spacing: 6) {
                Slider(value: $currentTime, in: 0...max(duration, 1)) { editing in
                    if !editing {
                        player?.seek(to: CMTime(seconds: currentTime, preferredTimescale: 600))
                    }
                }
                HStack {
                    Text(formatTime(currentTime)).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                    Spacer()
                    Text(formatTime(duration)).font(.caption.monospacedDigit()).foregroundStyle(.secondary)
                }
            }
            .padding(.horizontal, 28)

            Button {
                togglePlayback()
            } label: {
                Image(systemName: playing ? "pause.circle.fill" : "play.circle.fill")
                    .font(.system(size: 62))
            }
            Spacer()
        }
        .onAppear { setupPlayer() }
        .onDisappear { teardownPlayer() }
    }

    private func setupPlayer() {
        let item = AVPlayerItem(url: url)
        let avPlayer = AVPlayer(playerItem: item)
        player = avPlayer
        Task {
            if let loaded = try? await item.asset.load(.duration) {
                let sec = loaded.seconds
                if sec.isFinite && sec > 0 { duration = sec }
            }
        }
        timeObserver = avPlayer.addPeriodicTimeObserver(
            forInterval: CMTime(seconds: 0.25, preferredTimescale: 600),
            queue: .main
        ) { time in
            let sec = time.seconds
            if sec.isFinite { currentTime = sec }
            if duration > 0 && sec >= duration - 0.1 {
                playing = false
            }
        }
    }

    private func teardownPlayer() {
        if let observer = timeObserver {
            player?.removeTimeObserver(observer)
            timeObserver = nil
        }
        player?.pause()
        player = nil
        playing = false
    }

    private func togglePlayback() {
        guard let player else { return }
        if playing {
            player.pause()
            playing = false
        } else {
            if duration > 0 && currentTime >= duration - 0.2 {
                player.seek(to: .zero)
            }
            player.play()
            playing = true
        }
    }

    private func formatTime(_ seconds: Double) -> String {
        guard seconds.isFinite && seconds >= 0 else { return "0:00" }
        let total = Int(seconds)
        return String(format: "%d:%02d", total / 60, total % 60)
    }
}

private struct QuickLookPreview: UIViewControllerRepresentable {
    let url: URL

    func makeCoordinator() -> Coordinator { Coordinator(url: url) }

    func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        return controller
    }

    func updateUIViewController(_ uiViewController: QLPreviewController, context: Context) {
        if context.coordinator.url != url {
            context.coordinator.url = url
            uiViewController.reloadData()
        }
    }

    final class Coordinator: NSObject, QLPreviewControllerDataSource {
        var url: URL
        init(url: URL) { self.url = url }

        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem {
            url as NSURL
        }
    }
}

private struct ArtifactPageWebView: UIViewRepresentable {
    let item: DeliverableItem
    let api: OpenBotAPI
    @Binding var error: String?

    func makeCoordinator() -> Coordinator { Coordinator(error: $error) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        let target = api.address.endpoint(item.endpointPath, query: item.queryItems())
        let cookies = (try? api.httpCookiesForOrigin()) ?? []
        Task { @MainActor in
            let store = webView.configuration.websiteDataStore.httpCookieStore
            for cookie in cookies {
                await store.setCookie(cookie)
            }
            webView.load(URLRequest(url: target))
        }
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKNavigationDelegate {
        @Binding var error: String?
        init(error: Binding<String?>) { _error = error }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            guard (error as? URLError)?.code != .cancelled else { return }
            self.error = error.localizedDescription
        }
    }
}

struct ConversationArtifactsSheet: View {
    @Environment(\.dismiss) private var dismiss
    let conversationID: String
    let api: OpenBotAPI
    let account: Account
    let onSelect: (DeliverableItem) -> Void

    enum Filter: String, CaseIterable {
        case all = "全部"
        case media = "媒体"
        case files = "文件"
        case pages = "页面"
    }

    @State private var artifacts: [ConversationArtifact]?
    @State private var filter: Filter = .all
    @State private var error: String?

    private var filteredItems: [DeliverableItem] {
        let all = (artifacts ?? []).compactMap(\.asDeliverable)
        switch filter {
        case .all: return all
        case .media: return all.filter { $0.kind == .image || $0.kind == .video || $0.kind == .audio }
        case .files: return all.filter { $0.kind == .pdf || $0.kind == .markdown || $0.kind == .file }
        case .pages: return all.filter { $0.kind == .htmlPage }
        }
    }

    var body: some View {
        NavigationStack {
            List {
                if let error {
                    RetryRow(error: error, retry: load)
                }
                if artifacts == nil && error == nil {
                    ProgressView("正在载入交付物…")
                } else if filteredItems.isEmpty && error == nil {
                    ContentUnavailableView("暂无交付物", systemImage: "doc.on.doc")
                } else {
                    ForEach(filteredItems) { item in
                        Button {
                            dismiss()
                            DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
                                onSelect(item)
                            }
                        } label: {
                            HStack(spacing: 12) {
                                if item.kind == .image {
                                    AuthenticatedImageView(item: item, api: api, account: account, maxHeight: 44)
                                        .frame(width: 44, height: 44)
                                        .clipShape(RoundedRectangle(cornerRadius: 8))
                                } else {
                                    Image(systemName: item.kind.systemImage)
                                        .font(.body.weight(.semibold))
                                        .foregroundStyle(.tint)
                                        .frame(width: 44, height: 44)
                                        .background(.tint.opacity(0.12), in: RoundedRectangle(cornerRadius: 10))
                                }
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(item.name)
                                        .font(.body.weight(.medium))
                                        .foregroundStyle(.primary)
                                        .lineLimit(1)
                                    Text(item.subtitle)
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                                Spacer(minLength: 4)
                                Image(systemName: "chevron.right")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.tertiary)
                            }
                            .padding(.vertical, 2)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .safeAreaInset(edge: .top, spacing: 0) {
                Picker("筛选", selection: $filter) {
                    ForEach(Filter.allCases, id: \.self) { option in
                        Text(option.rawValue).tag(option)
                    }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .background(.bar)
            }
            .navigationTitle("对话交付物")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("完成") { dismiss() }
                }
            }
            .refreshable { await load() }
            .task(id: account.accessRevision) { await load() }
        }
    }

    private func load() async {
        do {
            let result: [ConversationArtifact] = try await api.get("conversations/\(conversationID)/artifacts")
            try Task.checkCancellation()
            artifacts = result
            error = nil
        } catch where !Task.isCancelled {
            self.error = error.localizedDescription
            account.report(error)
        } catch {}
    }
}
