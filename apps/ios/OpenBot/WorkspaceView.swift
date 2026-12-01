import SwiftUI

struct WorkspaceView: View {
    let api: OpenBotAPI
    let auth: AuthState
    let user: AuthState.User
    let account: Account
    @Environment(\.scenePhase) private var scenePhase
    @State private var inboxBadge = 0
    @State private var liveRevision = 0
    @State private var chatPath = NavigationPath()
    @State private var inboxPath = NavigationPath()
    @State private var resultsPath = NavigationPath()

    var body: some View {
        TabView {
            NavigationStack(path: $chatPath) {
                BotList(api: api, account: account, liveRevision: liveRevision)
                    .navigationDestination(for: BotHistoryRoute.self) { route in
                        BotHistory(bot: route, api: api, account: account)
                    }
                    .navigationDestination(for: ChatRoute.self) { route in
                        ChatView(route: route, api: api, account: account)
                    }
            }
            .tabItem { Label("对话", systemImage: "bubble.left.and.bubble.right") }

            NavigationStack(path: $inboxPath) {
                InboxView(api: api, account: account, liveRevision: liveRevision, badgeCount: $inboxBadge)
                    .navigationDestination(for: ChatRoute.self) { route in
                        ChatView(route: route, api: api, account: account)
                            .task(id: route.noticeID) {
                                guard let noticeID = route.noticeID else { return }
                                if (try? await api.post("notifications/read", ReadNotices(ids: [noticeID])) as OK) != nil {
                                    liveRevision += 1
                                }
                            }
                    }
            }
            .tabItem { Label("待办", systemImage: "bell") }
            .badge(inboxBadge)

            NavigationStack(path: $resultsPath) {
                ResultsView(api: api, account: account)
                    .navigationDestination(for: ChatRoute.self) { route in
                        ChatView(route: route, api: api, account: account)
                    }
            }
            .tabItem { Label("成果", systemImage: "folder") }

            NavigationStack {
                Form {
                    Section {
                        HStack(spacing: 14) {
                            BotAvatarView(botID: user.email, avatar: "img:bot-teal", size: 52)
                            VStack(alignment: .leading, spacing: 4) {
                                Text(user.email)
                                    .font(.headline)
                                    .lineLimit(1)
                                if let team = auth.team {
                                    Text(team.name)
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(AppTheme.accent)
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 3)
                                        .background(AppTheme.accentSoft, in: Capsule())
                                }
                            }
                            Spacer()
                        }
                        .padding(.vertical, 6)
                    }
                    Section("账号与团队") {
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
                                LabeledContent("切换团队", value: current.name)
                            }
                        } else if let team = auth.team {
                            LabeledContent("当前团队", value: team.name)
                        }
                    }
                    Section("连接") {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("服务器地址").font(.caption).foregroundStyle(.secondary)
                            Text(api.address.origin).font(.footnote.monospaced()).textSelection(.enabled)
                        }
                        .padding(.vertical, 2)
                        Button("切换服务器") { account.changeServer() }
                    }
                    Section("推送通知") {
                        HStack {
                            Text("状态")
                            Spacer()
                            HStack(spacing: 6) {
                                Circle()
                                    .fill(MobilePushManager.shared.statusText.contains("已注册") || MobilePushManager.shared.statusText.contains("已开启") ? AppTheme.ok : AppTheme.muted)
                                    .frame(width: 8, height: 8)
                                Text(MobilePushManager.shared.statusText)
                                    .foregroundStyle(.secondary)
                            }
                            .font(.subheadline)
                        }
                        Button("开启 / 重新注册本机推送") {
                            Task { await MobilePushManager.shared.enablePush(api: api) }
                        }
                    }
                    Section {
                        Button("退出登录", role: .destructive) {
                            Task { await account.logout() }
                        }
                    }
                    if let error = account.error {
                        Section { Text(error).foregroundStyle(.red) }
                    }
                    Section {
                        HStack {
                            Text("版本")
                            Spacer()
                            Text(Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1.0")
                                .foregroundStyle(.secondary)
                        }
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
        .task(id: "\(scenePhase == .active)-\(account.accessRevision)") {
            guard scenePhase == .active else { return }
            await observeTeamEvents()
        }
    }

    private func observeTeamEvents() async {
        var attempt = 0
        while !Task.isCancelled {
            do {
                try await api.stream("events") { _ in
                    attempt = 0
                    liveRevision += 1
                }
            } catch where !Task.isCancelled {
                switch error as? APIError {
                case .sessionExpired, .accessRequired:
                    account.report(error)
                    return
                default:
                    break
                }
            } catch { return }
            guard !Task.isCancelled else { return }
            attempt = min(attempt + 1, 5)
            do { try await Task.sleep(for: .seconds(1 << (attempt - 1))) }
            catch { return }
        }
    }
}

private struct BotList: View {
    let api: OpenBotAPI
    let account: Account
    let liveRevision: Int
    @Environment(\.scenePhase) private var scenePhase
    private var refreshKey: String { "\(scenePhase)-\(account.accessRevision)-\(liveRevision)" }
    @State private var bots: [Bot] = []
    @State private var groups: [ConversationSummary] = []
    @State private var loaded = false
    @State private var error: String?
    @State private var query = ""
    @State private var searchResult: GlobalSearchResult?
    @State private var searching = false
    @State private var previewItem: DeliverableItem?
    @State private var showCreateBot = false
    @State private var showCreateGroup = false

    var body: some View {
        List {
            if let error { Section { RetryRow(error: error, retry: load) } }
            if !loaded && error == nil {
                ProgressView("正在载入对话…")
            }
            Section("Bot") {
                ForEach(bots.filter { matches($0.name, $0.preview) }) { bot in
                    NavigationLink(
                        value: ChatRoute(
                            title: bot.name,
                            conversationID: bot.lastConversationId,
                            botID: bot.id,
                            botAvatar: bot.avatar,
                            botName: bot.name
                        )
                    ) {
                        HStack(spacing: 12) {
                            BotAvatarView(botID: bot.id, avatar: bot.avatar, size: 42, busy: bot.busy == true)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(bot.name).font(.body.weight(.semibold))
                                if let preview = bot.preview, !preview.isEmpty {
                                    Text(preview).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
                                } else {
                                    Text("点击开始对话").font(.subheadline).foregroundStyle(.tertiary)
                                }
                            }
                            Spacer(minLength: 4)
                            if bot.waiting == true {
                                StatusBadge(text: "待确认", style: .waiting)
                            } else if bot.busy == true {
                                StatusBadge(text: "运行中", style: .running)
                            }
                        }
                        .padding(.vertical, 4)
                    }
                    .contextMenu {
                        NavigationLink(
                            value: ChatRoute(
                                title: bot.name,
                                conversationID: nil,
                                botID: bot.id,
                                botAvatar: bot.avatar,
                                botName: bot.name
                            )
                        ) {
                            Label("新对话", systemImage: "square.and.pencil")
                        }
                        NavigationLink(value: BotHistoryRoute(id: bot.id, name: bot.name, avatar: bot.avatar)) {
                            Label("全部历史对话", systemImage: "clock.arrow.circlepath")
                        }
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
            if !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                if searching && searchResult == nil {
                    Section("全文搜索") { ProgressView("正在搜索历史消息与成果…") }
                }
                if let topics = searchResult?.topics, !topics.isEmpty {
                    Section("相关话题") {
                        ForEach(topics) { topic in
                            NavigationLink(value: ChatRoute(title: topic.title, conversationID: topic.id, botID: topic.botId)) {
                                ConversationRow(icon: "bubble.left", title: topic.title, preview: topic.botName, status: nil)
                            }
                        }
                    }
                }
                if let hits = searchResult?.messages, !hits.isEmpty {
                    Section("消息内容") {
                        ForEach(hits) { hit in
                            NavigationLink(value: ChatRoute(title: hit.title, conversationID: hit.conversationId, botID: hit.botId)) {
                                ConversationRow(icon: "text.magnifyingglass", title: hit.title, preview: hit.snippet, status: hit.botName)
                            }
                        }
                    }
                }
                if let arts = searchResult?.artifacts, !arts.isEmpty {
                    Section("相关成果") {
                        ForEach(arts) { art in
                            if let item = art.asDeliverable {
                                Button {
                                    previewItem = item
                                } label: {
                                    ConversationRow(icon: item.kind.systemImage, title: item.name, preview: art.botName, status: item.kind.label)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }
            }
            if loaded && error == nil && !bots.contains(where: { matches($0.name, $0.preview) }) &&
                !groups.contains(where: { matches($0.title, $0.preview) }) &&
                (searchResult?.topics?.isEmpty ?? true) &&
                (searchResult?.messages?.isEmpty ?? true) &&
                (searchResult?.artifacts?.isEmpty ?? true) &&
                !searching {
                ContentUnavailableView(
                    query.isEmpty ? "还没有 Bot" : "没有匹配的对话或消息",
                    systemImage: query.isEmpty ? "bubble.left" : "magnifyingglass"
                )
            }
        }
        .navigationTitle("对话")
        .searchable(text: $query, prompt: "搜索 Bot、历史消息或成果")
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button {
                        showCreateBot = true
                    } label: {
                        Label("新建 Bot", systemImage: "sparkles")
                    }
                    if bots.count >= 2 {
                        Button {
                            showCreateGroup = true
                        } label: {
                            Label("新建群聊", systemImage: "person.2.badge.plus")
                        }
                    }
                } label: {
                    Image(systemName: "plus")
                }
                .accessibilityLabel("新建")
            }
        }
        .sheet(isPresented: $showCreateBot) {
            CreateBotSheet(api: api, account: account) {
                Task { await load() }
            }
        }
        .sheet(isPresented: $showCreateGroup) {
            CreateGroupSheet(bots: bots, api: api, account: account) {
                Task { await load() }
            }
        }
        .sheet(item: $previewItem) { item in
            MediaPreviewSheet(item: item, api: api, account: account)
        }
        .refreshable { await load() }
        .task(id: refreshKey) {
            if scenePhase == .active { await load() }
        }
        .task(id: query) {
            await performGlobalSearch()
        }
    }

    private func performGlobalSearch() async {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count >= 2 else {
            searchResult = nil
            searching = false
            return
        }
        searching = true
        defer { searching = false }
        do {
            try await Task.sleep(for: .milliseconds(250))
            let result: GlobalSearchResult = try await api.get("search", query: [.init(name: "q", value: trimmed)])
            try Task.checkCancellation()
            searchResult = result
        } catch where !Task.isCancelled {
            searchResult = nil
        } catch {}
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
    let bot: BotHistoryRoute
    let api: OpenBotAPI
    let account: Account
    @Environment(\.dismiss) private var dismiss
    @State private var botName: String?
    @State private var conversations: [ConversationSummary]?
    @State private var renaming: ConversationSummary?
    @State private var renameText = ""
    @State private var showBotSettings = false
    @State private var error: String?

    var body: some View {
        List {
            NavigationLink(value: ChatRoute(title: botName ?? bot.name, botID: bot.id)) {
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
                            .tint(AppTheme.accent)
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
        .navigationTitle(botName ?? bot.name)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    showBotSettings = true
                } label: {
                    Image(systemName: "gearshape")
                }
                .accessibilityLabel("Bot 设置")
            }
        }
        .sheet(isPresented: $showBotSettings) {
            BotSettingsSheet(
                botID: bot.id,
                api: api,
                account: account,
                onSaved: { newName in botName = newName },
                onDeleted: { dismiss() }
            )
        }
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
    let liveRevision: Int
    @Binding var badgeCount: Int
    @Environment(\.scenePhase) private var scenePhase
    private var refreshKey: String { "\(scenePhase)-\(account.accessRevision)-\(liveRevision)" }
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
                                HStack {
                                    Label("进入对话查看上下文", systemImage: "bubble.left.and.bubble.right")
                                        .font(.footnote.weight(.medium))
                                    Spacer()
                                }
                                .foregroundStyle(AppTheme.accent)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8)
                                .background(AppTheme.accentSoft, in: RoundedRectangle(cornerRadius: 10))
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
                                HStack {
                                    Label("进入对话查看交付物", systemImage: "doc.text.magnifyingglass")
                                        .font(.footnote.weight(.medium))
                                    Spacer()
                                }
                                .foregroundStyle(AppTheme.accent)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8)
                                .background(AppTheme.accentSoft, in: RoundedRectangle(cornerRadius: 10))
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
                                NavigationLink(
                                    value: ChatRoute(
                                        title: notice.botName ?? notice.title,
                                        conversationID: id,
                                        noticeID: notice.read ? nil : notice.id
                                    )
                                ) { row(notice) }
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
        HStack(spacing: 10) {
            if !notice.read {
                Circle()
                    .fill(AppTheme.accent)
                    .frame(width: 8, height: 8)
            }
            ConversationRow(
                icon: notice.read ? "bell" : "bell.badge.fill",
                title: notice.title, preview: notice.body,
                status: notice.read ? nil : "未读"
            )
        }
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

struct StatusBadge: View {
    enum Style { case running, waiting, neutral }
    let text: String
    var style: Style = .neutral

    var body: some View {
        HStack(spacing: 4) {
            if style == .running {
                Circle()
                    .fill(AppTheme.accent)
                    .frame(width: 6, height: 6)
            }
            Text(text)
                .font(.caption2.weight(.semibold))
        }
        .foregroundStyle(foreground)
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(background, in: Capsule())
    }

    private var foreground: Color {
        switch style {
        case .running: AppTheme.accent
        case .waiting: AppTheme.warn
        case .neutral: AppTheme.muted
        }
    }

    private var background: Color {
        switch style {
        case .running: AppTheme.accentSoft
        case .waiting: AppTheme.warnSoft
        case .neutral: AppTheme.bubble
        }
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
                StatusBadge(
                    text: status,
                    style: status == "运行中" || status == "去填写" ? .running : status == "未读" || status == "待确认" ? .waiting : .neutral
                )
            }
        }
        .padding(.vertical, 4)
    }
}

struct BotHistorySheet: View {
    let botID: String
    let botName: String
    let botAvatar: String?
    let activeConversationID: String?
    let api: OpenBotAPI
    let account: Account
    let onSelect: (ConversationSummary) -> Void
    let onNewChat: () -> Void
    let onOpenSettings: () -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var conversations: [ConversationSummary]?
    @State private var renaming: ConversationSummary?
    @State private var renameText = ""
    @State private var error: String?

    var body: some View {
        NavigationStack {
            List {
                Section {
                    HStack(spacing: 12) {
                        BotAvatarView(botID: botID, avatar: botAvatar, size: 44)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(botName).font(.headline)
                            Text("切换历史对话或开启新话题")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        Button {
                            dismiss()
                            onOpenSettings()
                        } label: {
                            Image(systemName: "gearshape")
                                .font(.body.weight(.medium))
                                .padding(8)
                                .background(AppTheme.bubble, in: Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Bot 设置")
                    }
                    .padding(.vertical, 4)

                    Button {
                        dismiss()
                        onNewChat()
                    } label: {
                        HStack {
                            Spacer()
                            Label("开启新对话", systemImage: "square.and.pencil")
                                .font(.subheadline.weight(.semibold))
                            Spacer()
                        }
                        .foregroundStyle(.white)
                        .padding(.vertical, 10)
                        .background(AppTheme.accent, in: RoundedRectangle(cornerRadius: 12))
                    }
                    .buttonStyle(.plain)
                    .listRowSeparator(.hidden)
                }

                Section("历史对话") {
                    if let error { RetryRow(error: error, retry: load) }
                    if let conversations {
                        if conversations.isEmpty {
                            Text("还没有历史对话").foregroundStyle(.secondary)
                        }
                        ForEach(conversations) { conversation in
                            let isCurrent = conversation.id == activeConversationID
                            Button {
                                dismiss()
                                onSelect(conversation)
                            } label: {
                                HStack(spacing: 10) {
                                    Image(systemName: isCurrent ? "checkmark.circle.fill" : "bubble.left")
                                        .foregroundStyle(isCurrent ? AppTheme.accent : AppTheme.muted)
                                        .frame(width: 22)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(conversation.title)
                                            .font(.body.weight(isCurrent ? .semibold : .regular))
                                            .foregroundStyle(.primary)
                                            .lineLimit(2)
                                    }
                                    Spacer(minLength: 4)
                                    if conversation.active == true {
                                        StatusBadge(text: "运行中", style: .running)
                                    }
                                }
                                .padding(.vertical, 3)
                            }
                            .buttonStyle(.plain)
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
                                .tint(AppTheme.accent)
                            }
                        }
                    } else if error == nil {
                        ProgressView("正在载入历史对话…")
                    }
                }
            }
            .navigationTitle("对话历史")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
            }
            .refreshable { await load() }
            .task { await load() }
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
    }

    private func load() async {
        do {
            let result: [ConversationSummary] = try await api.get("conversations", query: [.init(name: "botId", value: botID)])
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
            if conversation.id == activeConversationID {
                onNewChat()
            }
        } catch where !Task.isCancelled {
            self.error = error.localizedDescription
            account.report(error)
        } catch {}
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

private struct CreateGroupSheet: View {
    @Environment(\.dismiss) private var dismiss
    let bots: [Bot]
    let api: OpenBotAPI
    let account: Account
    let onCreated: () -> Void

    @State private var title = ""
    @State private var selected: Set<String> = []
    @State private var busy = false
    @State private var error: String?

    private var canCreate: Bool {
        !busy && !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && selected.count >= 2 && selected.count <= 6
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("群聊名称") {
                    TextField("例如：内容选题小组", text: $title)
                }
                Section("选择成员（2–6 个 Bot，已选 \(selected.count)）") {
                    ForEach(bots) { bot in
                        let isPicked = selected.contains(bot.id)
                        Button {
                            if isPicked { selected.remove(bot.id) }
                            else if selected.count < 6 { selected.insert(bot.id) }
                        } label: {
                            HStack(spacing: 10) {
                                Image(systemName: isPicked ? "checkmark.circle.fill" : "circle")
                                    .foregroundStyle(isPicked ? Color.accentColor : .secondary)
                                BotAvatarView(botID: bot.id, avatar: bot.avatar, size: 28)
                                Text(bot.name).foregroundStyle(.primary)
                                Spacer()
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }
                if let error {
                    Section { Label(error, systemImage: "exclamationmark.circle").foregroundStyle(.red) }
                }
            }
            .navigationTitle("新建群聊")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("创建") { Task { await create() } }
                        .disabled(!canCreate)
                }
            }
        }
    }

    private func create() async {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, selected.count >= 2 else { return }
        busy = true
        error = nil
        defer { busy = false }
        let ordered = bots.map(\.id).filter { selected.contains($0) }
        do {
            let _: ConversationSummary = try await api.post("groups", CreateGroupRequest(title: trimmed, botIds: ordered))
            onCreated()
            dismiss()
        } catch {
            self.error = error.localizedDescription
            account.report(error)
        }
    }
}

private struct ResultsView: View {
    let api: OpenBotAPI
    let account: Account
    @Environment(\.scenePhase) private var scenePhase
    private var refreshKey: String { "\(scenePhase)-\(account.accessRevision)" }

    enum Filter: String, CaseIterable {
        case all = "全部"
        case media = "媒体"
        case files = "文件"
        case pages = "页面"
    }

    @State private var artifacts: [ConversationArtifact]?
    @State private var filter: Filter = .all
    @State private var query = ""
    @State private var previewItem: DeliverableItem?
    @State private var error: String?

    private var filtered: [(artifact: ConversationArtifact, deliverable: DeliverableItem)] {
        let list: [(artifact: ConversationArtifact, deliverable: DeliverableItem)] = (artifacts ?? []).compactMap { art in
            guard let item = art.asDeliverable else { return nil }
            return (artifact: art, deliverable: item)
        }
        return list.filter { entry in
            let kindOK: Bool
            switch filter {
            case .all: kindOK = true
            case .media: kindOK = entry.deliverable.kind == .image || entry.deliverable.kind == .video || entry.deliverable.kind == .audio
            case .files: kindOK = entry.deliverable.kind == .pdf || entry.deliverable.kind == .markdown || entry.deliverable.kind == .file
            case .pages: kindOK = entry.deliverable.kind == .htmlPage
            }
            guard kindOK else { return false }
            if query.isEmpty { return true }
            return entry.deliverable.name.localizedStandardContains(query)
                || entry.artifact.bot?.name.localizedStandardContains(query) == true
                || entry.artifact.path?.localizedStandardContains(query) == true
        }
    }

    var body: some View {
        List {
            if let error { Section { RetryRow(error: error, retry: load) } }
            if artifacts == nil && error == nil {
                ProgressView("正在载入成果…")
            } else if filtered.isEmpty && error == nil {
                ContentUnavailableView(
                    query.isEmpty ? "暂无成果" : "没有匹配的成果",
                    systemImage: query.isEmpty ? "folder" : "magnifyingglass"
                )
            } else if filter == .media {
                let columns = [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)]
                LazyVGrid(columns: columns, spacing: 10) {
                    ForEach(filtered, id: \.artifact.id) { entry in
                        Button {
                            previewItem = entry.deliverable
                        } label: {
                            VStack(alignment: .leading, spacing: 6) {
                                Group {
                                    if entry.deliverable.kind == .image {
                                        AuthenticatedImageView(item: entry.deliverable, api: api, account: account, maxHeight: 140)
                                            .frame(maxWidth: .infinity)
                                            .frame(height: 132)
                                            .clipped()
                                    } else {
                                        ZStack {
                                            AppTheme.accentSoft
                                            Image(systemName: entry.deliverable.kind.systemImage)
                                                .font(.title2.weight(.semibold))
                                                .foregroundStyle(AppTheme.accent)
                                        }
                                        .frame(maxWidth: .infinity)
                                        .frame(height: 132)
                                    }
                                }
                                .clipShape(RoundedRectangle(cornerRadius: 12))

                                Text(entry.deliverable.name)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                                if let botName = entry.artifact.bot?.name, !botName.isEmpty {
                                    Text(botName)
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                        .lineLimit(1)
                                }
                            }
                            .padding(8)
                            .background(AppTheme.panel, in: RoundedRectangle(cornerRadius: 14))
                            .overlay(
                                RoundedRectangle(cornerRadius: 14)
                                    .stroke(AppTheme.border, lineWidth: 0.75)
                            )
                        }
                        .buttonStyle(.plain)
                        .contextMenu {
                            Button {
                                previewItem = entry.deliverable
                            } label: {
                                Label("预览", systemImage: "eye")
                            }
                            if let convId = entry.artifact.conversationId {
                                NavigationLink(value: ChatRoute(title: entry.artifact.bot?.name ?? entry.deliverable.name, conversationID: convId, botID: entry.artifact.botId)) {
                                    Label("查看来源对话", systemImage: "bubble.left")
                                }
                            }
                        }
                    }
                }
                .listRowInsets(EdgeInsets(top: 10, leading: 14, bottom: 10, trailing: 14))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            } else {
                ForEach(filtered, id: \.artifact.id) { entry in
                    Button {
                        previewItem = entry.deliverable
                    } label: {
                        HStack(spacing: 12) {
                            if entry.deliverable.kind == .image {
                                AuthenticatedImageView(item: entry.deliverable, api: api, account: account, maxHeight: 46)
                                    .frame(width: 46, height: 46)
                                    .clipShape(RoundedRectangle(cornerRadius: 9))
                            } else {
                                Image(systemName: entry.deliverable.kind.systemImage)
                                    .font(.body.weight(.semibold))
                                    .foregroundStyle(.tint)
                                    .frame(width: 46, height: 46)
                                    .background(.tint.opacity(0.12), in: RoundedRectangle(cornerRadius: 10))
                            }
                            VStack(alignment: .leading, spacing: 3) {
                                Text(entry.deliverable.name)
                                    .font(.body.weight(.medium))
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                                Text([entry.artifact.bot?.name, entry.deliverable.subtitle].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "))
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
                    .contextMenu {
                        Button {
                            previewItem = entry.deliverable
                        } label: {
                            Label("预览", systemImage: "eye")
                        }
                        if let convId = entry.artifact.conversationId {
                            NavigationLink(value: ChatRoute(title: entry.artifact.bot?.name ?? entry.deliverable.name, conversationID: convId, botID: entry.artifact.botId)) {
                                Label("查看来源对话", systemImage: "bubble.left")
                            }
                        }
                    }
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
        .navigationTitle("成果")
        .searchable(text: $query, prompt: "搜索成果或 Bot")
        .refreshable { await load() }
        .sheet(item: $previewItem) { item in
            MediaPreviewSheet(item: item, api: api, account: account)
        }
        .task(id: refreshKey) {
            if scenePhase == .active { await load() }
        }
    }

    private func load() async {
        do {
            let result: [ConversationArtifact] = try await api.get("artifacts", query: [.init(name: "limit", value: "150")])
            try Task.checkCancellation()
            artifacts = result
            error = nil
        } catch where !Task.isCancelled {
            self.error = error.localizedDescription
            account.report(error)
        } catch {}
    }
}
