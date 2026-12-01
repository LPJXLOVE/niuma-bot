import SwiftUI
import WebKit

@main
struct OpenBotApp: App {
    @UIApplicationDelegateAdaptor(PushAppDelegate.self) private var pushDelegate
    @State private var account = Account()

    var body: some Scene {
        WindowGroup {
            Group {
                if let api = account.api, let auth = account.auth, let user = auth.user {
                    WorkspaceView(api: api, auth: auth, user: user, account: account)
                        .id(api.address.origin + ":" + (auth.team?.id ?? ""))
                } else {
                    SignInView(account: account)
                }
            }
            .tint(AppTheme.accent)
            .sheet(item: $account.accessAddress) { address in
                AccessView(address: address) { cookie in
                    await account.finishAccess(at: address, cookie: cookie)
                }
            }
        }
    }
}

extension ServerAddress: Identifiable {
    var id: String { origin }
}

@MainActor
@Observable
final class Account {
    static let defaultServer = "https://openbot.mylover.space"
    private static let serverKey = "openbot.selectedServer"
    var addressText = UserDefaults.standard.string(forKey: serverKey) ?? defaultServer
    var api: OpenBotAPI?
    var auth: AuthState?
    var accessAddress: ServerAddress?
    var needsAccess = false
    var accessRevision = 0
    var busy = false
    var error: String?
    private var attemptedInitialConnection = false

    func connectInitially() async {
        guard !attemptedInitialConnection else { return }
        attemptedInitialConnection = true
        await connect()
    }

    func connect() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        error = nil
        needsAccess = false
        auth = nil
        api = nil
        do {
            let address = try ServerAddress(addressText)
            let client = OpenBotAPI(address: address)
            api = client
            try await refresh(client)
        } catch { report(error) }
    }

    func login(email: String, password: String) async {
        guard let api, !busy else { return }
        busy = true
        defer { busy = false }
        error = nil
        do {
            let _: OK = try await api.post("auth/login", Credentials(
                email: email.trimmingCharacters(in: .whitespacesAndNewlines), password: password
            ))
            try await refresh(api)
            if auth?.user == nil { error = "服务器没有建立登录会话。" }
        } catch { report(error) }
    }

    func switchTeam(_ id: String) async {
        guard let api, !busy else { return }
        busy = true
        defer { busy = false }
        error = nil
        do {
            let _: OK = try await api.post("teams/switch", TeamChoice(teamId: id))
            try await refresh(api)
        } catch {
            report(error)
            try? await refresh(api)
        }
    }

    func logout() async {
        guard let api, !busy else { return }
        busy = true
        defer { busy = false }
        error = nil
        do {
            let _: OK = try await api.post("auth/logout", EmptyBody())
            try api.clearAppSession()
            auth = nil
            try await refresh(api)
        } catch { report(error) }
    }

    func changeServer() {
        api = nil
        auth = nil
        error = nil
        needsAccess = false
    }

    func finishAccess(at address: ServerAddress, cookie: SessionCookie?) async {
        guard let api, api.address == address, accessAddress == address else { return }
        accessAddress = nil
        busy = true
        defer { busy = false }
        error = nil
        do {
            if let cookie { try api.acceptAccessCookie(cookie) }
            try await refresh(api)
            accessRevision += 1
        } catch { report(error) }
    }

    func report(_ failure: Error) {
        if failure is CancellationError || (failure as? URLError)?.code == .cancelled { return }
        switch failure as? APIError {
        case .accessRequired:
            needsAccess = true

        case .sessionExpired:
            if let api { try? api.clearAppSession() }
            auth = nil
        default:
            break
        }
        error = failure.localizedDescription
    }

    private func refresh(_ client: OpenBotAPI) async throws {
        let state: AuthState = try await client.get("auth/state")
        try Task.checkCancellation()
        auth = state
        needsAccess = false
        UserDefaults.standard.set(client.address.origin, forKey: Self.serverKey)
    }
}

struct SignInView: View {
    @Bindable var account: Account
    @State private var email = ""
    @State private var password = ""
    @State private var showAddress = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    VStack(alignment: .leading, spacing: 8) {
                        Image(systemName: "bubble.left.and.bubble.right.fill")
                            .font(.system(size: 35, weight: .semibold))
                            .foregroundStyle(.tint)
                            .accessibilityHidden(true)
                        Text("Niuma Bot").font(.largeTitle.bold())
                        Text("连接你的 Niuma Bot 服务器").foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 10)
                    .listRowBackground(Color.clear)
                }
                if account.auth == nil || showAddress {
                    Section("服务器") {
                        TextField("https://openbot.mylover.space", text: $account.addressText)
                            .keyboardType(.URL)
                            .textContentType(.URL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .accessibilityLabel("服务器地址")
                        Button("连接服务器") { Task { await account.connect() } }
                    }
                }
                if account.needsAccess, let address = account.api?.address {
                    Section {
                        Button("验证 Cloudflare Access") { account.accessAddress = address }
                    }
                }
                if let auth = account.auth {
                    if auth.needsSetup {
                        Section {
                            Text("请先在网页版初始化 Niuma Bot。")
                            if let url = account.api?.address.url { Link("打开服务器", destination: url) }
                        }
                    } else {
                        Section("Niuma Bot 账号") {
                            TextField("邮箱", text: $email)
                                .keyboardType(.emailAddress)
                                .textContentType(.username)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                            SecureField("密码", text: $password)
                                .textContentType(.password)
                                .submitLabel(.go)
                                .onSubmit(signIn)
                            Button("登录", action: signIn)
                                .disabled(email.isEmpty || password.isEmpty)
                        }
                    }
                }
                if let error = account.error {
                    Section { Label(error, systemImage: "exclamationmark.circle").foregroundStyle(.red) }
                }
                if account.busy {
                    Section { ProgressView("正在连接…") }
                }
            }
            .disabled(account.busy)
            .toolbar {
                if account.auth != nil {
                    Button("服务器") { showAddress.toggle() }
                }
            }
            .task {
                await account.connectInitially()
            }
        }
    }

    private func signIn() {
        guard !email.isEmpty, !password.isEmpty else { return }
        let submittedPassword = password
        Task {
            await account.login(email: email, password: submittedPassword)
            if account.auth?.user != nil { password = "" }
        }
    }
}

private struct AccessView: View {
    @Environment(\.dismiss) private var dismiss
    let address: ServerAddress
    let completion: @MainActor (SessionCookie?) async -> Void
    @State private var error: String?

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if let error {
                    Label(error, systemImage: "exclamationmark.circle")
                        .foregroundStyle(.red)
                        .padding()
                }
                AccessBrowser(address: address, completion: completion, error: $error)
            }
            .navigationTitle("Cloudflare Access")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
        }
    }
}

private struct AccessBrowser: UIViewRepresentable {
    let address: ServerAddress
    let completion: @MainActor (SessionCookie?) async -> Void
    @Binding var error: String?

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let browser = WKWebView(frame: .zero, configuration: config)
        browser.navigationDelegate = context.coordinator
        browser.load(URLRequest(url: address.endpoint("auth/state")))
        return browser
    }

    func updateUIView(_ view: WKWebView, context: Context) {}

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate {
        private let owner: AccessBrowser
        private var accepted = false

        init(_ owner: AccessBrowser) { self.owner = owner }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            let endpoint = owner.address.endpoint("auth/state")
            guard !accepted, let url = webView.url, url.host == endpoint.host,
                  url.scheme == endpoint.scheme, url.port == endpoint.port,
                  url.path == endpoint.path else { return }
            accepted = true
            Task {
                let cookies = await webView.configuration.websiteDataStore.httpCookieStore.allCookies()
                let cookie = cookies.first {
                    $0.name == OpenBotAPI.accessCookie && $0.isSecure &&
                        $0.domain.trimmingCharacters(in: CharacterSet(charactersIn: ".")).lowercased() == endpoint.host?.lowercased() &&
                        endpoint.path.hasPrefix($0.path)
                }
                await owner.completion(cookie.map(SessionCookie.init))
            }
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            guard (error as? URLError)?.code != .cancelled else { return }
            owner.error = error.localizedDescription
        }
    }
}
