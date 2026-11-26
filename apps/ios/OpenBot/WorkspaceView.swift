import SwiftUI

struct WorkspaceView: View {
    let api: OpenBotAPI
    let auth: AuthState
    let user: AuthState.User
    let account: Account
    @State private var inboxBadge = 0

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
                InboxView(api: api, account: account, badgeCount: $inboxBadge)
                    .navigationDestination(for: ChatRoute.self) { route in
                        ChatView(route: route, api: api, account: account)
                    }
            }
            .tabItem { Label("待办", systemImage: "bell") }
            .badge(inboxBadge)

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
    @State private var renaming: ConversationSummary?
    @State private var renameText = ""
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
                        NavigationLink(value: ChatRoute(title: conversation.title, conversationID: conversation.id, botID: bot.id)) {
                            ConversationRow(
                                icon: "bubble.left", title: conversation.title, preview: nil,
                                status: conversation.active == true ? "运行中" : nil
                            )
                        }
                        .swipeActions(edge: .trailing) {
                            Button(role: .destructive) {
                                Task { await delete(conversation) }
                            } label: {
                                Label("删除", systemImage: "trash")
                            }
                            Button {
                                renaming = conversation
                                renameText = conversation.title
                            } label: {
                                Label("重命名", systemImage: "pencil")
                            }
                            .tint(.blue)
                        }
                        .contextMenu {
                            Button {
                                renaming = conversation
                                renameText = conversation.title
                            } label: {
                                Label("重命名", systemImage: "pencil")
                            }
                            Button(role: .destructive) {
                                Task { await delete(conversation) }
                            } label: {
                                Label("删除对话", systemImage: "trash")
                            }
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
        .alert("重命名对话", isPresented: Binding(
            get: { renaming != nil },
            set: { if !$0 { renaming = nil } }
        )) {
            TextField("对话标题", text: $renameText)
            Button("取消", role: .cancel) { renaming = nil }
            Button("保存") {
                if let target = renaming {
                    Task { await rename(target) }
                }
            }
        }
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

    private func rename(_ conversation: ConversationSummary) async {
        let trimmed = renameText.trimmingCharacters(in: .whitespacesAndNewlines)
        renaming = nil
        guard !trimmed.isEmpty else { return }
        do {
            let _: ConversationSummary = try await api.patch("conversations/\(conversation.id)", TitleUpdate(title: trimmed))
            await load()
        } catch where !Task.isCancelled {
            self.error = error.localizedDescription
            account.report(error)
        } catch {}
    }

    private func delete(_ conversation: ConversationSummary) async {
        do {
            let _: OK = try await api.delete("conversations/\(conversation.id)")
            conversations?.removeAll { $0.id == conversation.id }
        } catch where !Task.isCancelled {
            self.error = error.localizedDescription
            account.report(error)
        } catch {}
    }
}

private struct InboxView: View {
    let api: OpenBotAPI
    let account: Account
    @Binding var badgeCount: Int
    @Environment(\.scenePhase) private var scenePhase
    private var refreshKey: String { "\(scenePhase)-\(account.accessRevision)" }
    @State private var inbox: InboxData?
    @State private var notices: [Notice]?
    @State private var error: String?

    private var approvals: [InboxApproval] { inbox?.approvals ?? [] }
    private var forms: [InboxForm] { inbox?.forms ?? [] }
    private var reviews: [InboxReview] { inbox?.reviews ?? [] }
    private var unreadNotices: [Notice] { (notices ?? []).filter { !$0.read } }
    private var hasAnything: Bool {
        !approvals.isEmpty || !forms.isEmpty || !reviews.isEmpty || !(notices ?? []).isEmpty
    }

    var body: some View {
        List {
            if let error { Section { RetryRow(error: error, retry: load) } }

            if !approvals.isEmpty {
                Section("待审批（\(approvals.count)）") {
                    ForEach(approvals) { item in
                        VStack(alignment: .leading, spacing: 8) {
                            ApprovalCardView(
                                approval: item.asApproval,
                                headerSubtitle: [item.botName, item.conversationTitle].compactMap { $0 }.joined(separator: " · ")
                            ) { decision in
                                await decideApproval(item, decision: decision)
                            }
                            NavigationLink(value: ChatRoute(title: item.conversationTitle ?? item.botName ?? "对话", conversationID: item.conversationId)) {
                                Text("进入对话查看上下文")
                                    .font(.caption)
                                    .foregroundStyle(.tint)
                            }
                        }
                        .listRowInsets(EdgeInsets(top: 8, leading: 12, bottom: 8, trailing: 12))
                    }
                }
            }

            if !forms.isEmpty {
                Section("待填写问卷（\(forms.count)）") {
                    ForEach(forms) { form in
                        NavigationLink(value: ChatRoute(title: form.conversationTitle ?? form.botName ?? form.title, conversationID: form.conversationId)) {
                            ConversationRow(
                                icon: "list.bullet.clipboard",
                                title: form.title,
                                preview: [form.botName, form.description].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "),
                                status: "去填写"
                            )
                        }
                    }
                }
            }

            if !reviews.isEmpty {
                Section("待审阅交付（\(reviews.count)）") {
                    ForEach(reviews) { review in
                        VStack(alignment: .leading, spacing: 6) {
                            InboxReviewCardView(review: review) { decision, feedback in
                                await decideReview(review, decision: decision, feedback: feedback)
                            }
                            NavigationLink(value: ChatRoute(title: review.conversationTitle ?? review.botName ?? review.title, conversationID: review.conversationId)) {
                                Text("进入对话查看交付物")
                                    .font(.caption)
                                    .foregroundStyle(.tint)
                            }
                        }
                    }
                }
            }

            if let notices {
                if !notices.isEmpty {
                    Section("通知") {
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
                    }
                }
                if !hasAnything && error == nil {
                    ContentUnavailableView("暂无待办与通知", systemImage: "checkmark.circle")
                }
            } else if error == nil {
                ProgressView("正在载入待办与通知…")
            }
        }
        .navigationTitle("待办")
        .toolbar {
            if !unreadNotices.isEmpty {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("全部已读") { Task { await markAllRead() } }
                }
            }
        }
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

    private func updateBadge() {
        badgeCount = approvals.count + forms.count + reviews.count + unreadNotices.count
    }

    private func decideApproval(_ item: InboxApproval, decision: String) async {
        do {
            let _: OK = try await api.post("approvals/\(item.id)", ApprovalDecision(decision: decision))
            await load()
        } catch where !Task.isCancelled {
            self.error = error.localizedDescription
            account.report(error)
        } catch {}
    }

    private func decideReview(_ review: InboxReview, decision: String, feedback: String) async {
        do {
            let _: InboxReview = try await api.post("reviews/\(review.id)", ReviewDecision(decision: decision, feedback: feedback))
            await load()
        } catch where !Task.isCancelled {
            self.error = error.localizedDescription
            account.report(error)
        } catch {}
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

    private func markAllRead() async {
        let ids = unreadNotices.map(\.id)
        guard !ids.isEmpty else { return }
        do {
            let _: OK = try await api.post("notifications/read", ReadNotices(ids: ids))
            await load()
        } catch where !Task.isCancelled {
            self.error = error.localizedDescription
            account.report(error)
        } catch {}
    }

    private func load() async {
        do {
            async let inboxReq: InboxData = api.get("inbox")
            async let noticesReq: [Notice] = api.get("notifications")
            let (newInbox, newNotices) = try await (inboxReq, noticesReq)
            try Task.checkCancellation()
            inbox = newInbox
            notices = newNotices
            error = nil
            updateBadge()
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
