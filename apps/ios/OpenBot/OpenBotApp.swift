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
            ScrollView {
                VStack(spacing: 22) {
                    VStack(spacing: 10) {
                        BotAvatarView(botID: "niuma-signin", avatar: "img:bot-teal", size: 72)
                        Text("Niuma Bot")
                            .font(.largeTitle.bold())
                        Text("连接你的 Niuma Bot 团队工作区")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.top, 28)

                    if account.auth == nil || showAddress {
                        VStack(alignment: .leading, spacing: 12) {
                            Text("服务器地址")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                            TextField("https://openbot.mylover.space", text: $account.addressText)
                                .keyboardType(.URL)
                                .textContentType(.URL)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .accessibilityLabel("服务器地址")
                                .padding(12)
                                .background(AppTheme.bubble, in: RoundedRectangle(cornerRadius: 12))
                            Button {
                                Task { await account.connect() }
                            } label: {
                                Text("连接服务器")
                                    .font(.headline)
                                    .frame(maxWidth: .infinity)
                                    .padding(.vertical, 12)
                                    .foregroundStyle(.white)
                                    .background(AppTheme.accent, in: RoundedRectangle(cornerRadius: 12))
                            }
                            .buttonStyle(.plain)
                        }
                        .padding(16)
                        .background(AppTheme.panel, in: RoundedRectangle(cornerRadius: 16))
                        .overlay(RoundedRectangle(cornerRadius: 16).stroke(AppTheme.border, lineWidth: 0.75))
                    }

                    if account.needsAccess, let address = account.api?.address {
                        Button {
                            account.accessAddress = address
                        } label: {
                            Label("验证 Cloudflare Access", systemImage: "lock.shield")
                                .font(.headline)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 13)
                                .foregroundStyle(AppTheme.accent)
                                .background(AppTheme.accentSoft, in: RoundedRectangle(cornerRadius: 14))
                        }
                        .buttonStyle(.plain)
                    }

                    if let auth = account.auth {
                        if auth.needsSetup {
                            VStack(spacing: 12) {
                                Text("请先在网页版初始化 Niuma Bot。")
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                                if let url = account.api?.address.url {
                                    Link("打开服务器", destination: url)
                                        .font(.headline)
                                        .frame(maxWidth: .infinity)
                                        .padding(.vertical, 12)
                                        .foregroundStyle(.white)
                                        .background(AppTheme.accent, in: RoundedRectangle(cornerRadius: 12))
                                }
                            }
                            .padding(16)
                            .background(AppTheme.panel, in: RoundedRectangle(cornerRadius: 16))
                            .overlay(RoundedRectangle(cornerRadius: 16).stroke(AppTheme.border, lineWidth: 0.75))
                        } else {
                            VStack(alignment: .leading, spacing: 12) {
                                Text("账号登录")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.secondary)
                                TextField("邮箱", text: $email)
                                    .keyboardType(.emailAddress)
                                    .textContentType(.username)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .padding(12)
                                    .background(AppTheme.bubble, in: RoundedRectangle(cornerRadius: 12))
                                SecureField("密码", text: $password)
                                    .textContentType(.password)
                                    .submitLabel(.go)
                                    .onSubmit(signIn)
                                    .padding(12)
                                    .background(AppTheme.bubble, in: RoundedRectangle(cornerRadius: 12))
                                Button(action: signIn) {
                                    Text("登录")
                                        .font(.headline)
                                        .frame(maxWidth: .infinity)
                                        .padding(.vertical, 13)
                                        .foregroundStyle(.white)
                                        .background(
                                            (email.isEmpty || password.isEmpty) ? AppTheme.muted.opacity(0.45) : AppTheme.accent,
                                            in: RoundedRectangle(cornerRadius: 12)
                                        )
                                }
                                .buttonStyle(.plain)
                                .disabled(email.isEmpty || password.isEmpty)
                            }
                            .padding(16)
                            .background(AppTheme.panel, in: RoundedRectangle(cornerRadius: 16))
                            .overlay(RoundedRectangle(cornerRadius: 16).stroke(AppTheme.border, lineWidth: 0.75))
                        }
                    }

                    if let error = account.error {
                        Label(error, systemImage: "exclamationmark.circle")
                            .font(.footnote)
                            .foregroundStyle(AppTheme.err)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(12)
                            .background(AppTheme.err.opacity(0.1), in: RoundedRectangle(cornerRadius: 12))
                    }

                    if account.busy {
                        ProgressView("正在连接…")
                            .padding(.top, 4)
                    }
                }
                .padding(.horizontal, 20)
                .padding(.bottom, 32)
            }
            .background(AppTheme.sidebar.ignoresSafeArea())
            .scrollDismissesKeyboard(.interactively)
            .disabled(account.busy)
            .toolbar {
                if account.auth != nil {
                    Button(showAddress ? "收起服务器" : "服务器") {
                        withAnimation(.easeInOut(duration: 0.2)) { showAddress.toggle() }
                    }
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
