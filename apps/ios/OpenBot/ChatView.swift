import SwiftUI

struct ChatView: View {
    let route: ChatRoute
    let api: OpenBotAPI
    let account: Account
    @Environment(\.scenePhase) private var scenePhase
    @State private var chat = ChatState()
    @State private var newConversationID: String?
    @State private var draft = ""
    @State private var pendingText: String?
    @State private var mutationInProgress = false
    @State private var messageLimit = 60
    @State private var atLatest = true
    @State private var error: String?

    private var conversationID: String? { newConversationID ?? route.conversationID }
    private var visibleMessages: ArraySlice<Message> { chat.messages.suffix(messageLimit) }
    private var streamIdentity: String {
        "\(conversationID ?? "")-\(scenePhase == .active)-\(account.accessRevision)"
    }

    var body: some View {
        ScrollViewReader { reader in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 16) {
                    if visibleMessages.count < chat.messages.count {
                        Button("显示更早的消息") {
                            let first = visibleMessages.first?.id
                            messageLimit += 60
                            if let first { reader.scrollTo(first, anchor: .top) }
                        }
                        .frame(maxWidth: .infinity)
                    }
                    if conversationID == nil && pendingText == nil {
                        ContentUnavailableView("开始新对话", systemImage: "bubble.left")
                            .padding(.vertical, 36)
                    } else if !chat.loaded && pendingText == nil && error == nil {
                        ProgressView("正在载入消息…").frame(maxWidth: .infinity).padding()
                    }
                    ForEach(visibleMessages) { message in
                        MessageBubble(
                            text: message.content.text,
                            author: message.role == "user" ? "你" : chat.memberNames[message.authorBotId ?? ""],
                            mine: message.role == "user"
                        )
                        .equatable()
                        .id(message.id)
                    }
                    if let pendingText {
                        MessageBubble(text: pendingText, author: "你", mine: true)
                            .opacity(0.65)
                    }
                    if !chat.liveText.isEmpty || !chat.tools.isEmpty {
                        LiveReply(chat: chat)
                    }
                    ForEach(chat.followups.filter { $0.status != "delivered" }) { followup in
                        if !followup.text.isEmpty {
                            MessageBubble(text: followup.text, author: "你 · 等待送达", mine: true)
                        }
                    }
                    ForEach(chat.approvals) { approval in
                        ApprovalCard(approval: approval) { decision in
                            await resolve(approval, decision: decision)
                        }
                    }
                    if let run = chat.run {
                        Label(runLabel(run), systemImage: run.status == "waiting_approval" ? "exclamationmark.shield" : "ellipsis.bubble")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                    if let issue = error ?? chat.runError {
                        Label(issue, systemImage: "exclamationmark.circle")
                            .font(.footnote)
                            .foregroundStyle(.red)
                    }
                    if chat.reconnecting {
                        Label("正在重新连接实时消息…", systemImage: "arrow.clockwise")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                    Color.clear.frame(height: 1).id("latest")
                        .onAppear { atLatest = true }
                        .onDisappear { atLatest = false }
                }
                .padding(16)
            }
            .defaultScrollAnchor(.bottom)
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: chat.messages.last?.id) { _, _ in
                if atLatest || chat.messages.count == 1 { reader.scrollTo("latest", anchor: .bottom) }
            }
            .onChange(of: pendingText) { _, text in
                if text != nil { reader.scrollTo("latest", anchor: .bottom) }
            }
            .onChange(of: chat.liveText) { _, _ in
                if atLatest { reader.scrollTo("latest", anchor: .bottom) }
            }
            .overlay(alignment: .bottomTrailing) {
                if !atLatest && chat.loaded {
                    Button {
                        reader.scrollTo("latest", anchor: .bottom)
                    } label: {
                        Image(systemName: "arrow.down")
                            .padding(10)
                            .background(.regularMaterial, in: Circle())
                    }
                    .accessibilityLabel("跳到最新消息")
                    .padding()
                }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { composer }
        .navigationTitle(chat.title ?? route.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .task(id: streamIdentity) {
            if let id = conversationID, scenePhase == .active {
                await observe(id)
            }
        }
        .task(id: chat.refreshCount) {
            if chat.refreshCount > 0, let id = conversationID {
                do {
                    try await Task.sleep(for: .milliseconds(120))
                    try await load(id)
                } catch where !Task.isCancelled { handle(error) } catch {}
            }
        }
    }

    private var composer: some View {
        HStack(alignment: .bottom, spacing: 12) {
            TextField("发消息", text: $draft, axis: .vertical)
                .lineLimit(1...5)
                .padding(10)
                .background(.quaternary, in: RoundedRectangle(cornerRadius: 18))
                .accessibilityIdentifier("messageComposer")
            if let run = chat.run {
                Button {
                    Task { await stop(run) }
                } label: {
                    Image(systemName: "stop.circle.fill").font(.system(size: 33))
                }
                .disabled(mutationInProgress)
                .accessibilityLabel("停止运行")
            }
            Button {
                Task { await send() }
            } label: {
                Image(systemName: "arrow.up.circle.fill").font(.system(size: 34))
            }
            .disabled(mutationInProgress || draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .accessibilityLabel("发送消息")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .background(.bar)
    }

    private func runLabel(_ run: ActiveRun) -> String {
        switch run.status {
        case "queued": run.reason ?? "正在排队"
        case "waiting_approval": "等待确认"
        default: "Bot 正在工作"
        }
    }

    private func observe(_ id: String) async {
        var attempt = 0
        if !chat.loaded {
            do { try await load(id) }
            catch where !Task.isCancelled { handle(error) }
            catch { return }
        }
        while !Task.isCancelled {
            do {
                try await api.stream("conversations/\(id)/events") { event in
                    if event.type == "run-snapshot" {
                        attempt = 0
                        chat.reconnecting = false
                        error = nil
                    }
                    chat.apply(event)
                }
            } catch where !Task.isCancelled {
                switch error as? APIError {
                case .sessionExpired, .accessRequired, .server(404, _):
                    handle(error)
                    return
                default:
                    break
                }
            } catch { return }
            guard !Task.isCancelled else { return }
            chat.reconnecting = true
            attempt = min(attempt + 1, 5)
            do { try await Task.sleep(for: .seconds(1 << (attempt - 1))) }
            catch { return }
        }
    }

    private func load(_ id: String) async throws {
        let detail: Conversation = try await api.get("conversations/\(id)")
        try Task.checkCancellation()
        guard id == conversationID else { return }
        chat.load(detail)
    }

    private func send() async {
        guard !mutationInProgress else { return }
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        draft = ""
        pendingText = text
        mutationInProgress = true
        defer {
            pendingText = nil
            mutationInProgress = false
        }
        error = nil
        do {
            let result: MessageResponse = try await api.post(
                "chat",
                MessageRequest(conversationId: conversationID, botId: conversationID == nil ? route.botID : nil, text: text)
            )
            if conversationID == nil { newConversationID = result.conversationId }
            else { chat.requestRefresh() }
        } catch {
            if draft.isEmpty { draft = text }
            handle(error)
        }
    }

    private func stop(_ run: ActiveRun) async {
        guard !mutationInProgress else { return }
        mutationInProgress = true
        defer { mutationInProgress = false }
        do {
            let _: OK = try await api.post("runs/\(run.id)/cancel", EmptyBody())
            chat.requestRefresh()
        } catch { handle(error) }
    }

    private func resolve(_ approval: Approval, decision: String) async {
        do {
            let _: OK = try await api.post("approvals/\(approval.id)", ApprovalDecision(decision: decision))
            chat.approvals.removeAll { $0.id == approval.id }
        } catch { handle(error) }
    }

    private func handle(_ failure: Error) {
        if failure is CancellationError || (failure as? URLError)?.code == .cancelled { return }
        error = failure.localizedDescription
        account.report(failure)
    }
}

@MainActor
@Observable
private final class ChatState {
    struct Tool: Identifiable {
        let id: String
        let name: String
        var complete = false
    }

    var title: String?
    var messages: [Message] = []
    var memberNames: [String: String] = [:]
    var followups: [Followup] = []
    var approvals: [Approval] = []
    var run: ActiveRun?
    var liveText = ""
    var tools: [Tool] = []
    var loaded = false
    var reconnecting = false
    var runError: String?
    var refreshCount = 0

    @ObservationIgnored private var hasSnapshot = false
    @ObservationIgnored private var textBuffer = ""
    @ObservationIgnored private var flushTask: Task<Void, Never>?

    func load(_ detail: Conversation) {
        title = detail.title
        messages = detail.messages.filter { $0.role != "tool" && !$0.content.text.isEmpty }
        memberNames = (detail.groupMembers ?? []).reduce(into: [:]) { $0[$1.id] = $1.name }
        if !hasSnapshot {
            run = detail.activeRun
            followups = detail.followups ?? []
            approvals = detail.pendingApprovals
        } else if run == nil {
            resetProgress()
        }
        loaded = true
    }

    func requestRefresh() { refreshCount += 1 }

    func apply(_ event: RunEvent) {
        switch event.type {
        case "run-snapshot":
            hasSnapshot = true
            resetProgress()
            run = event.activeRun
            approvals = event.pendingApprovals ?? []
            followups = event.followups ?? []
            for progress in event.events ?? [] { applyProgress(progress) }
            flushText()
            requestRefresh()
        case "run-start", "run-queued":
            guard let id = event.runId else { return }
            if run?.id != id {
                resetProgress()
                approvals = []
                runError = nil
            }
            run = ActiveRun(id: id, status: event.type == "run-start" ? "running" : "queued", reason: event.reason)
            requestRefresh()
        case "run-end":
            if run?.id == event.runId {
                run = nil
                if event.status == "failed" { runError = event.error ?? "运行失败。" }
                // Keep the streamed answer visible until persisted replacements arrive.
                flushText()
                approvals = []
            }
            requestRefresh()
        case "conversation-updated":
            requestRefresh()
        case "followups":
            followups = event.items ?? []
        case "approval-request":
            guard let id = event.approvalId, let tool = event.toolName, run?.id == event.runId,
                  !approvals.contains(where: { $0.id == id }) else { return }
            approvals.append(Approval(id: id, toolName: tool, input: event.input, reason: event.reason))
        case "approval-resolved":
            approvals.removeAll { $0.id == event.approvalId }
        default:
            if run?.id == event.runId { applyProgress(event) }
        }
    }

    private func applyProgress(_ event: RunEvent) {
        switch event.type {
        case "text-delta":
            guard let text = event.text else { return }
            textBuffer += text
            if flushTask == nil {
                flushTask = Task { [weak self] in
                    try? await Task.sleep(for: .milliseconds(75))
                    guard !Task.isCancelled else { return }
                    self?.flushText()
                }
            }
        case "tool-call":
            guard let id = event.toolCallId, let name = event.toolName,
                  !tools.contains(where: { $0.id == id }) else { return }
            tools.append(Tool(id: id, name: name))
        case "tool-result":
            if let index = tools.firstIndex(where: { $0.id == event.toolCallId }) {
                tools[index].complete = true
            }
        default:
            break
        }
    }

    private func flushText() {
        flushTask?.cancel()
        flushTask = nil
        if !textBuffer.isEmpty {
            liveText += textBuffer
            textBuffer = ""
        }
    }

    private func resetProgress() {
        flushTask?.cancel()
        flushTask = nil
        liveText = ""
        textBuffer = ""
        tools = []
    }
}

private struct LiveReply: View {
    let chat: ChatState

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !chat.tools.isEmpty {
                DisclosureGroup("工具活动（\(chat.tools.count)）") {
                    ForEach(chat.tools) { tool in
                        Label(tool.name, systemImage: tool.complete ? "checkmark.circle" : "hourglass")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.vertical, 3)
                    }
                }
                .font(.footnote.weight(.medium))
            }
            if !chat.liveText.isEmpty {
                Text(verbatim: chat.liveText).textSelection(.enabled)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct MessageBubble: View, Equatable {
    let text: String
    let author: String?
    let mine: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let author {
                Text(author).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            }
            if mine {
                Text(verbatim: text)
                    .textSelection(.enabled)
                    .padding(11)
                    .background(.tint.opacity(0.12), in: RoundedRectangle(cornerRadius: 17))
            } else {
                Text(markdown).textSelection(.enabled)
            }
        }
        .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
    }

    private var markdown: AttributedString {
        (try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
            ?? AttributedString(text)
    }
}

private struct ApprovalCard: View {
    let approval: Approval
    let resolve: (String) async -> Void
    @State private var busy = false
    @State private var confirm = false

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            Label("待确认操作", systemImage: "exclamationmark.shield").font(.headline)
            Text(approval.toolName).font(.subheadline.monospaced())
            if let reason = approval.reason { Text(reason).font(.subheadline) }
            if let input = approval.input, !input.display.isEmpty {
                DisclosureGroup("查看操作内容") {
                    Text(verbatim: input.display)
                        .font(.footnote.monospaced())
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.top, 4)
                }
                .font(.subheadline)
            }
            HStack {
                Button("拒绝", role: .destructive) { decide("deny") }.buttonStyle(.bordered)
                Button("允许一次") { confirm = true }.buttonStyle(.borderedProminent)
            }
            .disabled(busy)
        }
        .padding(13)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.quaternary, in: RoundedRectangle(cornerRadius: 15))
        .confirmationDialog("允许 Bot 执行这项操作？", isPresented: $confirm, titleVisibility: .visible) {
            Button("允许一次") { decide("approve") }
        } message: {
            Text(approval.toolName)
        }
    }

    private func decide(_ decision: String) {
        Task {
            busy = true
            defer { busy = false }
            await resolve(decision)
        }
    }
}

#Preview {
    NavigationStack {
        ChatView(
            route: ChatRoute(title: "OpenBot", botID: "preview"),
            api: OpenBotAPI(address: try! ServerAddress(Account.defaultServer)),
            account: Account()
        )
    }
}
