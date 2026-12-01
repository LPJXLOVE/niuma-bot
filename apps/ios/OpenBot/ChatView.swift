import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

struct ChatView: View {
    let route: ChatRoute
    let api: OpenBotAPI
    let account: Account
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    private enum ConversationOverride {
        case initial
        case conversation(id: String, title: String?)
        case newChat
    }

    @State private var chat = ChatState()
    @State private var conversationOverride: ConversationOverride = .initial
    @State private var newConversationID: String?
    @State private var draft = ""
    @State private var pendingText: String?
    @State private var pendingSentDeliverables: [DeliverableItem] = []
    @State private var pendingAttachments: [PendingAttachment] = []
    @State private var showPhotoPicker = false
    @State private var showCameraPicker = false
    @State private var showFileImporter = false
    @State private var photoSelections: [PhotosPickerItem] = []
    @State private var dictation = SpeechDictation()
    @State private var previewItem: DeliverableItem?
    @State private var showArtifacts = false
    @State private var showGroupBoard = false
    @State private var showHistorySheet = false
    @State private var showBotSettings = false
    @State private var botDisplayName: String?
    @State private var showRenameAlert = false
    @State private var renameText = ""
    @State private var showDeleteConfirm = false
    @State private var mutationInProgress = false
    @State private var messageLimit = 60
    @State private var atLatest = true
    @State private var error: String?

    private static let maxAttachments = 10
    private static let maxFileBytes = 100 * 1024 * 1024

    private var conversationID: String? {
        if let newConversationID { return newConversationID }
        switch conversationOverride {
        case .initial: return route.conversationID
        case .conversation(let id, _): return id
        case .newChat: return nil
        }
    }
    private var resolvedBotName: String {
        botDisplayName ?? route.botName ?? route.title
    }
    private var navigationTitleText: String {
        if let loadedTitle = chat.title, !loadedTitle.isEmpty { return loadedTitle }
        switch conversationOverride {
        case .initial: return route.title
        case .conversation(_, let title): return title ?? resolvedBotName
        case .newChat: return resolvedBotName
        }
    }
    private var visibleMessages: ArraySlice<DisplayMessage> { chat.messages.suffix(messageLimit) }
    private var streamIdentity: String {
        "\(conversationID ?? "")-\(scenePhase == .active)-\(account.accessRevision)"
    }
    private var hasUploadingAttachments: Bool {
        pendingAttachments.contains(where: \.isUploading)
    }
    private var readyAttachments: [Attachment] {
        pendingAttachments.compactMap(\.readyAttachment)
    }
    private var canSend: Bool {
        !mutationInProgress && !hasUploadingAttachments &&
            (!draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !readyAttachments.isEmpty)
    }
    private var remainingSlots: Int {
        max(1, Self.maxAttachments - pendingAttachments.count)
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
                    if conversationID == nil && pendingText == nil && pendingSentDeliverables.isEmpty {
                        VStack(spacing: 14) {
                            BotAvatarView(botID: route.botID ?? route.title, avatar: route.botAvatar, size: 64)
                            VStack(spacing: 4) {
                                Text(resolvedBotName)
                                    .font(.title3.weight(.semibold))
                                Text("发一段消息、拍照或上传文件，随时开始协作")
                                    .font(.subheadline)
                                    .foregroundStyle(.secondary)
                                    .multilineTextAlignment(.center)
                            }
                            HStack(spacing: 8) {
                                ForEach(["帮我梳理今天的重点", "总结一份文档", "给个灵感方案"], id: \.self) { hint in
                                    Button(hint) {
                                        draft = hint
                                    }
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(AppTheme.accent)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .background(AppTheme.accentSoft, in: Capsule())
                                    .buttonStyle(.plain)
                                }
                            }
                            .padding(.top, 4)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 44)
                        .padding(.horizontal, 12)
                    } else if !chat.loaded && pendingText == nil && pendingSentDeliverables.isEmpty && error == nil {
                        ProgressView("正在载入消息…").frame(maxWidth: .infinity).padding()
                    }
                    ForEach(visibleMessages) { message in
                        MessageRow(
                            message: message,
                            api: api,
                            account: account,
                            onSelectDeliverable: { previewItem = $0 }
                        )
                        .id(message.id)
                    }
                    if pendingText != nil || !pendingSentDeliverables.isEmpty {
                        MessageRow(
                            message: DisplayMessage(
                                id: "pending",
                                role: "user",
                                author: "你",
                                mine: true,
                                text: pendingText ?? "",
                                deliverables: pendingSentDeliverables
                            ),
                            api: api,
                            account: account,
                            onSelectDeliverable: { previewItem = $0 }
                        )
                        .opacity(0.65)
                    }
                    if !chat.liveText.isEmpty || !chat.tools.isEmpty {
                        LiveReply(chat: chat)
                    }
                    ForEach(chat.followups.filter { $0.status != "delivered" }) { followup in
                        let items = (followup.attachments ?? []).map(DeliverableItem.from(attachment:))
                        if !followup.text.isEmpty || !items.isEmpty {
                            VStack(alignment: .trailing, spacing: 4) {
                                MessageRow(
                                    message: DisplayMessage(
                                        id: "followup:\(followup.id)",
                                        role: "user",
                                        author: followup.status == "sending" ? "你 · 正在送达" : "你 · 等待送达",
                                        mine: true,
                                        text: followup.text,
                                        deliverables: items
                                    ),
                                    api: api,
                                    account: account,
                                    onSelectDeliverable: { previewItem = $0 }
                                )
                                if followup.status == "queued" {
                                    Button("撤回") {
                                        Task { await cancelFollowup(followup.id) }
                                    }
                                    .font(.caption)
                                    .buttonStyle(.borderless)
                                    .foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                    ForEach(chat.userForms) { form in
                        UserFormCardView(
                            form: form,
                            api: api,
                            account: account,
                            onSendFallback: { fallbackText in
                                await sendTextMessage(fallbackText)
                            },
                            onUpdated: { chat.requestRefresh() }
                        )
                    }
                    ForEach(chat.secretRequests) { req in
                        SecretRequestCardView(
                            request: req,
                            api: api,
                            account: account,
                            onUpdated: { chat.requestRefresh() }
                        )
                    }
                    ForEach(chat.approvals) { approval in
                        ApprovalCardView(approval: approval) { decision in
                            await resolve(approval, decision: decision)
                        }
                    }
                    if let run = chat.run {
                        Label(runLabel(run), systemImage: run.status == "waiting_approval" ? "exclamationmark.shield" : "ellipsis.bubble")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                    if let issue = error ?? dictation.error ?? chat.runError {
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
            .onChange(of: pendingSentDeliverables.count) { _, count in
                if count > 0 { reader.scrollTo("latest", anchor: .bottom) }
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
        .navigationTitle(navigationTitleText)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if route.botID != nil && !chat.isGroup {
                    Button {
                        showHistorySheet = true
                    } label: {
                        Image(systemName: "clock.arrow.circlepath")
                    }
                    .accessibilityLabel("历史对话")
                }
                if conversationID != nil {
                    Button {
                        showArtifacts = true
                    } label: {
                        Image(systemName: "doc.on.doc")
                    }
                    .accessibilityLabel("查看对话交付物")
                }
                if conversationID != nil || route.botID != nil {
                    Menu {
                        if route.botID != nil && !chat.isGroup {
                            Button {
                                startNewConversation()
                            } label: {
                                Label("开启新对话", systemImage: "square.and.pencil")
                            }
                            Button {
                                showBotSettings = true
                            } label: {
                                Label("Bot 设置", systemImage: "gearshape")
                            }
                        }
                        if chat.isGroup {
                            Button {
                                showGroupBoard = true
                            } label: {
                                Label("群看板", systemImage: "rectangle.3.group")
                            }
                        }
                        if conversationID != nil && !chat.isGroup && chat.run == nil && !chat.messages.isEmpty {
                            Button {
                                Task { await regenerateLastReply() }
                            } label: {
                                Label("重新生成回复", systemImage: "arrow.clockwise")
                            }
                        }
                        if conversationID != nil {
                            Button {
                                renameText = navigationTitleText
                                showRenameAlert = true
                            } label: {
                                Label("重命名对话", systemImage: "pencil")
                            }
                            Button(role: .destructive) {
                                showDeleteConfirm = true
                            } label: {
                                Label("删除对话", systemImage: "trash")
                            }
                        }
                    } label: {
                        Image(systemName: "ellipsis.circle")
                    }
                    .accessibilityLabel("对话操作")
                }
            }
        }
        .alert("重命名对话", isPresented: $showRenameAlert) {
            TextField("对话标题", text: $renameText)
            Button("取消", role: .cancel) {}
            Button("保存") { Task { await renameConversation() } }
        }
        .confirmationDialog("确定删除这个对话？", isPresented: $showDeleteConfirm, titleVisibility: .visible) {
            Button("删除对话", role: .destructive) { Task { await deleteConversation() } }
        } message: {
            Text("删除后无法恢复。")
        }
        .photosPicker(
            isPresented: $showPhotoPicker,
            selection: $photoSelections,
            maxSelectionCount: remainingSlots,
            matching: .any(of: [.images, .videos])
        )
        .onChange(of: photoSelections) { _, items in
            guard !items.isEmpty else { return }
            photoSelections = []
            Task { await importPhotoItems(items) }
        }
        .fileImporter(
            isPresented: $showFileImporter,
            allowedContentTypes: [.item],
            allowsMultipleSelection: true
        ) { result in
            switch result {
            case .success(let urls):
                Task { await importFileURLs(urls) }
            case .failure(let failure):
                handle(failure)
            }
        }
        .sheet(isPresented: $showCameraPicker) {
            CameraPicker { data, name in
                let thumb = UIImage(data: data)
                let pending = PendingAttachment(name: name, mediaType: "image/jpeg", size: data.count, data: data, thumbnail: thumb)
                pendingAttachments.append(pending)
                Task { await uploadPending(id: pending.id) }
            }
            .ignoresSafeArea()
        }
        .onDisappear { dictation.stop() }
        .sheet(item: $previewItem) { item in
            MediaPreviewSheet(item: item, api: api, account: account)
        }
        .sheet(isPresented: $showArtifacts) {
            if let id = conversationID {
                ConversationArtifactsSheet(
                    conversationID: id,
                    api: api,
                    account: account,
                    onSelect: { previewItem = $0 }
                )
            }
        }
        .sheet(isPresented: $showGroupBoard) {
            if let id = conversationID {
                GroupBoardSheet(groupID: id, api: api, account: account)
            }
        }
        .sheet(isPresented: $showHistorySheet) {
            if let botID = route.botID {
                BotHistorySheet(
                    botID: botID,
                    botName: resolvedBotName,
                    botAvatar: route.botAvatar,
                    activeConversationID: conversationID,
                    api: api,
                    account: account,
                    onSelect: { switchToConversation($0) },
                    onNewChat: { startNewConversation() },
                    onOpenSettings: { showBotSettings = true }
                )
                .presentationDetents([.medium, .large])
            }
        }
        .sheet(isPresented: $showBotSettings) {
            if let botID = route.botID {
                BotSettingsSheet(
                    botID: botID,
                    api: api,
                    account: account,
                    onSaved: { newName in botDisplayName = newName },
                    onDeleted: { dismiss() }
                )
            }
        }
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

    private var mentionSuggestions: [Bot] {
        guard !chat.groupMembers.isEmpty,
              let range = draft.range(of: #"(?:^|\s)@([^\s@]*)$"#, options: .regularExpression) else {
            return []
        }
        let segment = String(draft[range])
        let query = segment.split(separator: "@", maxSplits: 1, omittingEmptySubsequences: false).last.map(String.init) ?? ""
        if query.isEmpty { return chat.groupMembers }
        return chat.groupMembers.filter { $0.name.localizedStandardContains(query) }
    }

    private func insertMention(_ member: Bot) {
        if let range = draft.range(of: #"@([^\s@]*)$"#, options: .regularExpression) {
            draft.replaceSubrange(range, with: "@\(member.name) ")
        }
    }

    private var composer: some View {
        VStack(spacing: 0) {
            if !mentionSuggestions.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(mentionSuggestions) { member in
                            Button {
                                insertMention(member)
                            } label: {
                                Label(member.name, systemImage: "at")
                                    .font(.caption.weight(.medium))
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .background(.tint.opacity(0.14), in: Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 6)
                }
            }
            if !pendingAttachments.isEmpty {
                PendingAttachmentStrip(
                    items: pendingAttachments,
                    onRemove: { id in pendingAttachments.removeAll { $0.id == id } },
                    onRetry: { id in Task { await uploadPending(id: id) } }
                )
            }
            HStack(alignment: .bottom, spacing: 10) {
                Menu {
                    if UIImagePickerController.isSourceTypeAvailable(.camera) {
                        Button {
                            showCameraPicker = true
                        } label: {
                            Label("拍照", systemImage: "camera")
                        }
                    }
                    Button {
                        showPhotoPicker = true
                    } label: {
                        Label("照片与视频", systemImage: "photo.on.rectangle")
                    }
                    Button {
                        showFileImporter = true
                    } label: {
                        Label("选取文件", systemImage: "folder")
                    }
                } label: {
                    Image(systemName: "plus.circle.fill")
                        .font(.system(size: 32))
                        .foregroundStyle(.secondary)
                }
                .disabled(mutationInProgress || pendingAttachments.count >= Self.maxAttachments)
                .accessibilityLabel("添加附件")

                TextField(dictation.recording ? "正在聆听…" : "发消息", text: $draft, axis: .vertical)
                    .lineLimit(1...5)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    .background(AppTheme.bubble, in: RoundedRectangle(cornerRadius: 20))
                    .overlay(
                        RoundedRectangle(cornerRadius: 20)
                            .stroke(dictation.recording ? AppTheme.err.opacity(0.6) : AppTheme.border, lineWidth: 0.75)
                    )
                    .accessibilityIdentifier("messageComposer")

                if let run = chat.run {
                    Button {
                        Task { await stop(run) }
                    } label: {
                        Image(systemName: "stop.circle.fill")
                            .font(.system(size: 32))
                            .foregroundStyle(AppTheme.err)
                    }
                    .disabled(mutationInProgress)
                    .accessibilityLabel("停止运行")
                }

                if canSend {
                    Button {
                        Task { await send() }
                    } label: {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.system(size: 33))
                            .foregroundStyle(AppTheme.accent)
                    }
                    .disabled(!canSend)
                    .accessibilityLabel("发送消息")
                } else {
                    Button {
                        dictation.toggle(currentDraft: draft) { text in
                            draft = text
                        }
                    } label: {
                        Image(systemName: dictation.recording ? "waveform.circle.fill" : "mic.circle.fill")
                            .font(.system(size: 32))
                            .foregroundStyle(dictation.recording ? AppTheme.err : .secondary)
                    }
                    .disabled(mutationInProgress)
                    .accessibilityLabel(dictation.recording ? "停止语音输入" : "语音输入")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .animation(.easeInOut(duration: 0.16), value: canSend)
        }
        .background(.bar)
    }

    private func switchToConversation(_ item: ConversationSummary) {
        guard item.id != conversationID else { return }
        newConversationID = nil
        conversationOverride = .conversation(id: item.id, title: item.title)
        chat = ChatState()
        pendingText = nil
        pendingSentDeliverables = []
        error = nil
        messageLimit = 60
        atLatest = true
    }

    private func startNewConversation() {
        newConversationID = nil
        conversationOverride = .newChat
        chat = ChatState()
        pendingText = nil
        pendingSentDeliverables = []
        error = nil
        messageLimit = 60
        atLatest = true
    }

    private func runLabel(_ run: ActiveRun) -> String {
        switch run.status {
        case "queued": run.reason ?? "正在排队"
        case "waiting_approval": "等待确认"
        default: "Bot 正在工作"
        }
    }

    private func importPhotoItems(_ items: [PhotosPickerItem]) async {
        error = nil
        let slots = max(0, Self.maxAttachments - pendingAttachments.count)
        for item in items.prefix(slots) {
            do {
                guard let data = try await item.loadTransferable(type: Data.self) else { continue }
                if data.count > Self.maxFileBytes {
                    error = "单个附件不能超过 100 MB。"
                    continue
                }
                let contentType = item.supportedContentTypes.first
                let ext = contentType?.preferredFilenameExtension ?? "bin"
                let mime = contentType?.preferredMIMEType ?? "application/octet-stream"
                let isVideo = contentType?.conforms(to: .movie) == true || mime.hasPrefix("video/")
                let prefix = isVideo ? "video" : "photo"
                let name = "\(prefix)-\(Int(Date().timeIntervalSince1970))-\(UUID().uuidString.prefix(4)).\(ext)"
                let thumb = mime.hasPrefix("image/") ? UIImage(data: data) : nil
                let pending = PendingAttachment(name: name, mediaType: mime, size: data.count, data: data, thumbnail: thumb)
                pendingAttachments.append(pending)
                Task { await uploadPending(id: pending.id) }
            } catch {
                handle(error)
            }
        }
    }

    private func importFileURLs(_ urls: [URL]) async {
        error = nil
        let slots = max(0, Self.maxAttachments - pendingAttachments.count)
        for url in urls.prefix(slots) {
            let accessed = url.startAccessingSecurityScopedResource()
            defer { if accessed { url.stopAccessingSecurityScopedResource() } }
            do {
                let data = try Data(contentsOf: url)
                if data.count > Self.maxFileBytes {
                    error = "文件「\(url.lastPathComponent)」超过 100 MB 限制。"
                    continue
                }
                let name = url.lastPathComponent.isEmpty ? "file" : url.lastPathComponent
                let utType = UTType(filenameExtension: url.pathExtension)
                let mime = utType?.preferredMIMEType ?? "application/octet-stream"
                let thumb = mime.hasPrefix("image/") ? UIImage(data: data) : nil
                let pending = PendingAttachment(name: name, mediaType: mime, size: data.count, data: data, thumbnail: thumb)
                pendingAttachments.append(pending)
                Task { await uploadPending(id: pending.id) }
            } catch {
                handle(error)
            }
        }
    }

    private func uploadPending(id: UUID) async {
        guard let index = pendingAttachments.firstIndex(where: { $0.id == id }) else { return }
        pendingAttachments[index].status = .uploading
        let item = pendingAttachments[index]
        do {
            let uploaded = try await api.upload(filename: item.name, data: item.data, mediaType: item.mediaType)
            if let currentIndex = pendingAttachments.firstIndex(where: { $0.id == id }) {
                pendingAttachments[currentIndex].status = .ready(uploaded)
            }
        } catch where !Task.isCancelled {
            if let currentIndex = pendingAttachments.firstIndex(where: { $0.id == id }) {
                pendingAttachments[currentIndex].status = .failed(error.localizedDescription)
            }
            handle(error)
        } catch {}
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
        chat.load(detail, fallbackBotId: route.botID)
    }

    private func send() async {
        guard canSend else { return }
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let uploaded = readyAttachments
        let previousPending = pendingAttachments
        guard !text.isEmpty || !uploaded.isEmpty else { return }
        draft = ""
        pendingAttachments = []
        pendingText = text.isEmpty ? nil : text
        pendingSentDeliverables = uploaded.map(DeliverableItem.from(attachment:))
        mutationInProgress = true
        defer {
            pendingText = nil
            pendingSentDeliverables = []
            mutationInProgress = false
        }
        error = nil
        do {
            let result: MessageResponse = try await api.post(
                "chat",
                MessageRequest(
                    conversationId: conversationID,
                    botId: conversationID == nil ? route.botID : nil,
                    text: text,
                    attachments: uploaded.isEmpty ? nil : uploaded
                )
            )
            if conversationID == nil { newConversationID = result.conversationId }
            else { chat.requestRefresh() }
        } catch {
            if draft.isEmpty { draft = text }
            if pendingAttachments.isEmpty { pendingAttachments = previousPending }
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
            chat.requestRefresh()
        } catch { handle(error) }
    }

    private func sendTextMessage(_ text: String) async {
        guard let id = conversationID else { return }
        do {
            let _: MessageResponse = try await api.post(
                "chat",
                MessageRequest(conversationId: id, botId: nil, text: text, attachments: nil)
            )
            chat.requestRefresh()
        } catch { handle(error) }
    }

    private func cancelFollowup(_ followupId: String) async {
        guard let id = conversationID else { return }
        do {
            let _: OK = try await api.delete("conversations/\(id)/followups/\(followupId)")
            chat.followups.removeAll { $0.id == followupId }
            chat.requestRefresh()
        } catch { handle(error) }
    }

    private func renameConversation() async {
        guard let id = conversationID else { return }
        let trimmed = renameText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        do {
            let _: ConversationSummary = try await api.patch("conversations/\(id)", TitleUpdate(title: trimmed))
            chat.title = trimmed
        } catch { handle(error) }
    }

    private func deleteConversation() async {
        guard let id = conversationID else { return }
        do {
            let _: OK = try await api.delete("conversations/\(id)")
            dismiss()
        } catch { handle(error) }
    }

    private func regenerateLastReply() async {
        guard let id = conversationID, !mutationInProgress else { return }
        mutationInProgress = true
        defer { mutationInProgress = false }
        error = nil
        do {
            let _: RegenerateResponse = try await api.post("conversations/\(id)/regenerate", EmptyBody())
            chat.requestRefresh()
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
    var messages: [DisplayMessage] = []
    var groupMembers: [Bot] = []
    var memberNames: [String: String] = [:]
    var isGroup: Bool { !groupMembers.isEmpty }
    var followups: [Followup] = []
    var approvals: [Approval] = []
    var userForms: [UserForm] = []
    var secretRequests: [SecretRequest] = []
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

    func load(_ detail: Conversation, fallbackBotId: String?) {
        title = detail.title
        groupMembers = detail.groupMembers ?? []
        memberNames = groupMembers.reduce(into: [:]) { $0[$1.id] = $1.name }
        if let serverTurns = detail.displayTurns {
            messages = serverTurns.map(\.asDisplayMessage)
        } else {
            messages = DeliverableExtractor.buildDisplayMessages(
                from: detail.messages,
                defaultBotId: detail.botId ?? fallbackBotId,
                memberNames: memberNames
            )
        }
        userForms = detail.userForms ?? []
        secretRequests = detail.secretRequests ?? []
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
            approvals.append(Approval(
                id: id,
                toolName: tool,
                toolLabel: nil,
                summary: nil,
                input: event.input,
                reason: event.reason,
                proposedRule: event.proposedRule,
                proposedReplaces: event.proposedReplaces
            ))
            requestRefresh()
        case "approval-resolved":
            approvals.removeAll { $0.id == event.approvalId }
            requestRefresh()
        case "user-form-request", "user-form-resolved", "secret-request", "secret-request-resolved":
            requestRefresh()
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
                        Label(tool.name, systemImage: tool.complete ? "checkmark.circle.fill" : "hourglass")
                            .font(.footnote)
                            .foregroundStyle(tool.complete ? AppTheme.ok : .secondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.vertical, 3)
                    }
                }
                .font(.footnote.weight(.medium))
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(AppTheme.bubble, in: RoundedRectangle(cornerRadius: 12))
            }
            if !chat.liveText.isEmpty {
                MarkdownMessageView(text: chat.liveText)
            }
            if chat.run != nil {
                HStack(spacing: 6) {
                    Circle()
                        .fill(AppTheme.accent)
                        .frame(width: 6, height: 6)
                    Text("正在生成…")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct MessageRow: View {
    let message: DisplayMessage
    let api: OpenBotAPI
    let account: Account
    let onSelectDeliverable: (DeliverableItem) -> Void

    var body: some View {
        VStack(alignment: message.mine ? .trailing : .leading, spacing: 8) {
            if let author = message.author {
                Text(author).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            }
            if !message.mine && !message.toolSteps.isEmpty {
                DisclosureGroup {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(message.toolSteps) { step in
                            HStack(alignment: .top, spacing: 6) {
                                Image(systemName: step.failed ? "xmark.circle.fill" : "checkmark.circle.fill")
                                    .font(.caption)
                                    .foregroundStyle(step.failed ? .red : AppTheme.ok)
                                    .padding(.top, 2)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(step.label)
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(.secondary)
                                    if let summary = step.summary, !summary.isEmpty {
                                        Text(summary)
                                            .font(.caption2.monospaced())
                                            .foregroundStyle(.tertiary)
                                            .lineLimit(2)
                                    }
                                }
                            }
                        }
                    }
                    .padding(.top, 4)
                } label: {
                    let failedCount = message.toolSteps.filter(\.failed).count
                    Text(failedCount > 0 ? "执行过程（\(message.toolSteps.count) 步 · \(failedCount) 步失败）" : "执行过程（\(message.toolSteps.count) 步）")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(AppTheme.bubble, in: RoundedRectangle(cornerRadius: 12))
            }
            if !message.text.isEmpty {
                if message.mine {
                    Text(verbatim: message.text)
                        .font(.system(size: 15.5))
                        .lineSpacing(3.5)
                        .foregroundStyle(AppTheme.text)
                        .textSelection(.enabled)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .background(AppTheme.accentSoft, in: RoundedRectangle(cornerRadius: 18))
                        .padding(.leading, 48)
                        .contextMenu {
                            Button {
                                UIPasteboard.general.string = message.text
                            } label: {
                                Label("复制消息", systemImage: "doc.on.doc")
                            }
                        }
                } else {
                    MarkdownMessageView(text: message.text)
                        .contextMenu {
                            Button {
                                UIPasteboard.general.string = message.text
                            } label: {
                                Label("复制消息", systemImage: "doc.on.doc")
                            }
                        }
                }
            }
            if !message.deliverables.isEmpty {
                DeliverableListView(
                    items: message.deliverables,
                    api: api,
                    account: account,
                    alignedRight: message.mine,
                    onSelect: onSelectDeliverable
                )
            }
        }
        .frame(maxWidth: .infinity, alignment: message.mine ? .trailing : .leading)
    }
}

private struct MarkdownMessageView: View {
    let text: String

    private enum Block: Identifiable {
        case heading(Int, level: Int, text: String)
        case paragraph(Int, text: String)
        case bullet(Int, text: String)
        case numbered(Int, marker: String, text: String)
        case quote(Int, text: String)
        case divider(Int)
        case code(Int, language: String?, body: String)

        var id: Int {
            switch self {
            case .heading(let i, _, _): i
            case .paragraph(let i, _): i
            case .bullet(let i, _): i
            case .numbered(let i, _, _): i
            case .quote(let i, _): i
            case .divider(let i): i
            case .code(let i, _, _): i
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            ForEach(parseBlocks(text)) { block in
                switch block {
                case .heading(_, let level, let content):
                    Text(inlineMarkdown(content))
                        .font(headingFont(level))
                        .lineSpacing(3)
                        .foregroundStyle(AppTheme.text)
                        .textSelection(.enabled)
                        .padding(.top, level == 1 ? 6 : 4)
                        .frame(maxWidth: .infinity, alignment: .leading)

                case .paragraph(_, let content):
                    Text(inlineMarkdown(content))
                        .font(.system(size: 15.5))
                        .lineSpacing(4.5)
                        .foregroundStyle(AppTheme.text)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)

                case .bullet(_, let content):
                    HStack(alignment: .top, spacing: 8) {
                        Text("•")
                            .font(.system(size: 15.5, weight: .bold))
                            .foregroundStyle(AppTheme.accent)
                            .padding(.top, 0.5)
                        Text(inlineMarkdown(content))
                            .font(.system(size: 15.5))
                            .lineSpacing(4.5)
                            .foregroundStyle(AppTheme.text)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(.leading, 2)

                case .numbered(_, let marker, let content):
                    HStack(alignment: .top, spacing: 6) {
                        Text(marker)
                            .font(.system(size: 14.5, weight: .semibold).monospacedDigit())
                            .foregroundStyle(AppTheme.accent)
                            .frame(minWidth: 20, alignment: .trailing)
                            .padding(.top, 1)
                        Text(inlineMarkdown(content))
                            .font(.system(size: 15.5))
                            .lineSpacing(4.5)
                            .foregroundStyle(AppTheme.text)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }

                case .quote(_, let content):
                    HStack(alignment: .top, spacing: 10) {
                        RoundedRectangle(cornerRadius: 2)
                            .fill(AppTheme.accent)
                            .frame(width: 3)
                        Text(inlineMarkdown(content))
                            .font(.system(size: 14.5))
                            .lineSpacing(4)
                            .foregroundStyle(AppTheme.muted)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .background(AppTheme.bubble.opacity(0.65), in: RoundedRectangle(cornerRadius: 10))

                case .divider:
                    Rectangle()
                        .fill(AppTheme.border)
                        .frame(height: 0.75)
                        .padding(.vertical, 4)

                case .code(_, let language, let code):
                    CodeBlockCard(language: language, code: code)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func headingFont(_ level: Int) -> Font {
        switch level {
        case 1: .system(size: 19, weight: .bold)
        case 2: .system(size: 17, weight: .bold)
        default: .system(size: 15.5, weight: .semibold)
        }
    }

    private func inlineMarkdown(_ raw: String) -> AttributedString {
        var attributed = (try? AttributedString(markdown: raw, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
            ?? AttributedString(raw)
        for run in attributed.runs {
            if let intent = run.inlinePresentationIntent, intent.contains(.code) {
                attributed[run.range].font = .system(size: 13.5, design: .monospaced)
                attributed[run.range].backgroundColor = AppTheme.code
                attributed[run.range].foregroundColor = AppTheme.accent
            }
        }
        return attributed
    }

    private func parseBlocks(_ source: String) -> [Block] {
        let lines = source.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var blocks: [Block] = []
        var paraBuffer: [String] = []
        var codeBuffer: [String] = []
        var inCode = false
        var codeLang: String?
        var idx = 0

        func flushParagraph() {
            let joined = paraBuffer.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            paraBuffer = []
            if !joined.isEmpty {
                blocks.append(.paragraph(idx, text: joined))
                idx += 1
            }
        }

        for line in lines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") {
                if !inCode {
                    flushParagraph()
                    let lang = String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                    codeLang = lang.isEmpty ? nil : lang
                    inCode = true
                } else {
                    blocks.append(.code(idx, language: codeLang, body: codeBuffer.joined(separator: "\n")))
                    idx += 1
                    codeBuffer = []
                    codeLang = nil
                    inCode = false
                }
                continue
            }

            if inCode {
                codeBuffer.append(line)
                continue
            }

            if trimmed.isEmpty {
                flushParagraph()
                continue
            }

            if trimmed == "---" || trimmed == "***" || trimmed == "___" {
                flushParagraph()
                blocks.append(.divider(idx))
                idx += 1
            } else if trimmed.hasPrefix("### ") {
                flushParagraph()
                blocks.append(.heading(idx, level: 3, text: String(trimmed.dropFirst(4))))
                idx += 1
            } else if trimmed.hasPrefix("## ") {
                flushParagraph()
                blocks.append(.heading(idx, level: 2, text: String(trimmed.dropFirst(3))))
                idx += 1
            } else if trimmed.hasPrefix("# ") {
                flushParagraph()
                blocks.append(.heading(idx, level: 1, text: String(trimmed.dropFirst(2))))
                idx += 1
            } else if trimmed.hasPrefix("> ") {
                flushParagraph()
                blocks.append(.quote(idx, text: String(trimmed.dropFirst(2))))
                idx += 1
            } else if trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") || trimmed.hasPrefix("• ") {
                flushParagraph()
                blocks.append(.bullet(idx, text: String(trimmed.dropFirst(2))))
                idx += 1
            } else if let (marker, rest) = parseOrderedList(trimmed) {
                flushParagraph()
                blocks.append(.numbered(idx, marker: marker, text: rest))
                idx += 1
            } else {
                paraBuffer.append(line)
            }
        }

        if inCode {
            blocks.append(.code(idx, language: codeLang, body: codeBuffer.joined(separator: "\n")))
        } else {
            flushParagraph()
        }
        return blocks
    }

    private func parseOrderedList(_ line: String) -> (String, String)? {
        var digits = ""
        var index = line.startIndex
        while index < line.endIndex, line[index].isNumber, digits.count < 3 {
            digits.append(line[index])
            index = line.index(after: index)
        }
        guard !digits.isEmpty, index < line.endIndex, line[index] == "." else { return nil }
        let afterDot = line.index(after: index)
        guard afterDot < line.endIndex, line[afterDot] == " " else { return nil }
        let restStart = line.index(after: afterDot)
        return ("\(digits).", String(line[restStart...]))
    }
}

private struct CodeBlockCard: View {
    let language: String?
    let code: String
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text((language ?? "code").lowercased())
                    .font(.caption2.monospaced().weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                Button {
                    UIPasteboard.general.string = code
                    copied = true
                    Task {
                        try? await Task.sleep(for: .seconds(1.5))
                        copied = false
                    }
                } label: {
                    Label(copied ? "已复制" : "复制", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(copied ? AppTheme.ok : .secondary)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(AppTheme.border.opacity(0.35))

            ScrollView(.horizontal, showsIndicators: false) {
                Text(verbatim: code)
                    .font(.system(size: 13, design: .monospaced))
                    .lineSpacing(3.5)
                    .textSelection(.enabled)
                    .padding(12)
            }
        }
        .background(AppTheme.code, in: RoundedRectangle(cornerRadius: 12))
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .stroke(AppTheme.border, lineWidth: 0.75)
        )
    }
}

#Preview {
    NavigationStack {
        ChatView(
            route: ChatRoute(title: "Niuma Bot", botID: "preview"),
            api: OpenBotAPI(address: try! ServerAddress(Account.defaultServer)),
            account: Account()
        )
    }
}
