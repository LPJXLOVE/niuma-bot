import SwiftUI

struct WorkspaceView: View {
    let api: OpenBotAPI
    let auth: AuthState
    let user: AuthState.User
    let account: Account

    var body: some View {
        TabView {
            NavigationStack {
                BotList(api: api, account: account)
                    .navigationDestination(for: ChatRoute.self) { route in
                        ChatView(route: route, api: api, account: account)
                    }
            }
            .tabItem { Label("对话", systemImage: "bubble.left.and.bubble.right") }

            NavigationStack {
                InboxView(api: api, account: account)
                    .navigationDestination(for: ChatRoute.self) { route in
                        ChatView(route: route, api: api, account: account)
                    }
            }
            .tabItem { Label("通知", systemImage: "bell") }

            NavigationStack {
                Form {
                    Section("账号") {
                        LabeledContent("邮箱", value: user.email)
                        if let current = auth.team, let teams = auth.teams, teams.count > 1 {
                            Menu {
                                ForEach(teams) { team in
                                    Button {
                                        Task { await account.switchTeam(team.id) }
                                    } label: {
                                        if current.id == team.id { Label(team.name, systemImage: "checkmark") }
                                        else { Text(team.name) }
                                    }
                                }
                            } label: {
                                LabeledContent("团队", value: current.name)
                            }
                        } else if let team = auth.team {
                            LabeledContent("团队", value: team.name)
                        }
                    }
                    Section("连接") {
                        Text(api.address.origin).font(.footnote.monospaced()).textSelection(.enabled)
                        Button("切换服务器") { account.changeServer() }
                    }
                    Section {
                        Button("退出登录", role: .destructive) {
                            Task { await account.logout() }
                        }
                    }
                    if let error = account.error {
                        Section { Text(error).foregroundStyle(.red) }
                    }
                }
                .disabled(account.busy)
                .navigationTitle("设置")
            }
            .tabItem { Label("设置", systemImage: "gearshape") }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            if account.needsAccess {
                Button {
                    account.accessAddress = api.address
                } label: {
                    Label("重新验证 Cloudflare Access", systemImage: "lock.shield")
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .padding(10)
                }
                .background(.regularMaterial)
            }
        }
    }
}

private struct BotList: View {
    let api: OpenBotAPI
    let account: Account
    @Environment(\.scenePhase) private var scenePhase
    private var refreshKey: String { "\(scenePhase)-\(account.accessRevision)" }
    @State private var bots: [Bot] = []
    @State private var groups: [ConversationSummary] = []
    @State private var loaded = false
    @State private var error: String?
    @State private var query = ""

    var body: some View {
        List {
            if let error { Section { RetryRow(error: error, retry: load) } }
            if !loaded && error == nil {
                ProgressView("正在载入对话…")
            }
            Section("Bot") {
                ForEach(bots.filter { matches($0.name, $0.preview) }) { bot in
                    NavigationLink {
                        BotHistory(bot: bot, api: api, account: account)
                    } label: {
                        ConversationRow(
                            icon: "sparkles", title: bot.name, preview: bot.preview,
                            status: bot.waiting == true ? "待确认" : bot.busy == true ? "运行中" : nil
                        )
                    }
                }
            }
            if !groups.isEmpty {
                Section("群聊") {
                    ForEach(groups.filter { matches($0.title, $0.preview) }) { group in
                        NavigationLink(value: ChatRoute(title: group.title, conversationID: group.id)) {
                            ConversationRow(
                                icon: "person.2.fill", title: group.title, preview: group.preview,
                                status: group.busy == true ? "运行中" : nil
                            )
                        }
                    }
                }
            }
            if loaded && error == nil && !bots.contains(where: { matches($0.name, $0.preview) }) &&
                !groups.contains(where: { matches($0.title, $0.preview) }) {
                ContentUnavailableView(
                    query.isEmpty ? "还没有 Bot" : "没有匹配的对话",
                    systemImage: query.isEmpty ? "bubble.left" : "magnifyingglass"
                )
            }
        }
        .navigationTitle("对话")
        .searchable(text: $query, prompt: "搜索 Bot 或群聊")
        .refreshable { await load() }
        .task(id: refreshKey) {
            if scenePhase == .active { await load() }
        }
    }

    private func matches(_ title: String, _ preview: String?) -> Bool {
        query.isEmpty || title.localizedStandardContains(query) || preview?.localizedStandardContains(query) == true
    }

    private func load() async {
        do {
            async let botsRequest: [Bot] = api.get("bots/overview")
            async let groupsRequest: [ConversationSummary] = api.get("groups")
            let (newBots, newGroups) = try await (botsRequest, groupsRequest)
            try Task.checkCancellation()
            bots = newBots
            groups = newGroups
            loaded = true
            error = nil
        } catch where !Task.isCancelled {
            self.error = error.localizedDescription
            account.report(error)
        } catch {}
    }
}

private struct BotHistory: View {
    let bot: Bot
    let api: OpenBotAPI
    let account: Account
    @State private var conversations: [ConversationSummary]?
    @State private var error: String?

    var body: some View {
        List {
            NavigationLink(value: ChatRoute(title: bot.name, botID: bot.id)) {
                Label("新对话", systemImage: "square.and.pencil")
                    .foregroundStyle(.tint)
            }
            Section("历史对话") {
                if let error { RetryRow(error: error, retry: load) }
                if let conversations {
                    if conversations.isEmpty {
                        Text("还没有历史对话").foregroundStyle(.secondary)
                    }
                    ForEach(conversations) { conversation in
                        NavigationLink(value: ChatRoute(title: conversation.title, conversationID: conversation.id)) {
                            ConversationRow(
                                icon: "bubble.left", title: conversation.title, preview: nil,
                                status: conversation.active == true ? "运行中" : nil
                            )
                        }
                    }
                } else if error == nil {
                    ProgressView()
                }
            }
        }
        .navigationTitle(bot.name)
        .refreshable { await load() }
        .task(id: account.accessRevision) { await load() }
    }

    private func load() async {
        do {
            let result: [ConversationSummary] = try await api.get("conversations", query: [.init(name: "botId", value: bot.id)])
            try Task.checkCancellation()
            conversations = result
            error = nil
        } catch where !Task.isCancelled {
            self.error = error.localizedDescription
            account.report(error)
        } catch {}
    }
}

private struct InboxView: View {
    let api: OpenBotAPI
    let account: Account
    @Environment(\.scenePhase) private var scenePhase
    private var refreshKey: String { "\(scenePhase)-\(account.accessRevision)" }
    @State private var notices: [Notice]?
    @State private var error: String?

    var body: some View {
        List {
            if let error { RetryRow(error: error, retry: load) }
            if let notices {
                if notices.isEmpty {
                    ContentUnavailableView("暂无通知", systemImage: "bell")
                }
                ForEach(notices) { notice in
                    if let id = notice.conversationId {
                        NavigationLink {
                            ChatView(
                                route: ChatRoute(title: notice.botName ?? notice.title, conversationID: id),
                                api: api,
                                account: account
                            )
                            .task { await markRead(notice) }
                        } label: { row(notice) }
                    } else {
                        Button {
                            Task { await markRead(notice) }
                        } label: { row(notice) }
                        .buttonStyle(.plain)
                    }
                }
            } else if error == nil {
                ProgressView("正在载入通知…")
            }
        }
        .navigationTitle("通知")
        .refreshable { await load() }
        .task(id: refreshKey) {
            if scenePhase == .active { await load() }
        }
    }

    private func row(_ notice: Notice) -> some View {
        ConversationRow(
            icon: notice.read ? "bell" : "bell.badge.fill",
            title: notice.title, preview: notice.body,
            status: notice.read ? nil : "未读"
        )
    }

    private func markRead(_ notice: Notice) async {
        guard !notice.read else { return }
        do {
            let _: OK = try await api.post("notifications/read", ReadNotices(ids: [notice.id]))
            await load()
        } catch where !Task.isCancelled {
            self.error = error.localizedDescription
            account.report(error)
        } catch {}
    }

    private func load() async {
        do {
            let result: [Notice] = try await api.get("notifications")
            try Task.checkCancellation()
            notices = result
            error = nil
        } catch where !Task.isCancelled {
            self.error = error.localizedDescription
            account.report(error)
        } catch {}
    }
}

private struct ConversationRow: View {
    let icon: String
    let title: String
    let preview: String?
    let status: String?

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: icon)
                .font(.body.weight(.semibold))
                .foregroundStyle(.tint)
                .frame(width: 38, height: 38)
                .background(.tint.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(title).font(.body.weight(.semibold))
                if let preview, !preview.isEmpty {
                    Text(preview).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
                }
            }
            Spacer(minLength: 4)
            if let status {
                Text(status).font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 4)
    }
}

struct RetryRow: View {
    let error: String
    let retry: () async -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(error, systemImage: "exclamationmark.circle").foregroundStyle(.secondary)
            Button("重试") { Task { await retry() } }.buttonStyle(.borderless)
        }
    }
}
