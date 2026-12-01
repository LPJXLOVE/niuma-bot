import SwiftUI

struct CreateBotSheet: View {
    @Environment(\.dismiss) private var dismiss
    let api: OpenBotAPI
    let account: Account
    let onCreated: () -> Void

    enum Mode: String, CaseIterable {
        case custom = "自定义"
        case template = "从模板创建"
    }

    @State private var mode: Mode = .custom
    @State private var name = ""
    @State private var avatar = "img:bot-teal"
    @State private var role = ""
    @State private var approvalMode = "smart"
    @State private var selectedProviderId = ""
    @State private var selectedModelId = ""
    @State private var providers: [ProviderInfo] = []
    @State private var templates: [BotTemplate] = []
    @State private var loadingMeta = false
    @State private var busy = false
    @State private var error: String?

    private var selectedProvider: ProviderInfo? {
        providers.first { $0.id == selectedProviderId }
    }

    private var availableModels: [String] {
        selectedProvider?.models ?? []
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("创建方式", selection: $mode) {
                        ForEach(Mode.allCases, id: \.self) { m in
                            Text(m.rawValue).tag(m)
                        }
                    }
                    .pickerStyle(.segmented)
                }

                if mode == .custom {
                    Section("基本信息") {
                        BotAvatarPicker(selection: $avatar)
                        TextField("Bot 名称（例如：写作助手）", text: $name)
                        TextField("角色与职责描述（可选）", text: $role, axis: .vertical)
                            .lineLimit(3...6)
                    }

                    Section("模型配置") {
                        if providers.isEmpty {
                            Text(loadingMeta ? "正在载入模型服务商…" : "尚未配置模型服务商（可在网页端添加）")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        } else {
                            Picker("服务商", selection: $selectedProviderId) {
                                Text("暂不指定").tag("")
                                ForEach(providers) { p in
                                    Text(p.name).tag(p.id)
                                }
                            }
                            .onChange(of: selectedProviderId) { _, _ in
                                selectedModelId = availableModels.first ?? ""
                            }
                            if !availableModels.isEmpty {
                                Picker("模型", selection: $selectedModelId) {
                                    ForEach(availableModels, id: \.self) { m in
                                        Text(m).tag(m)
                                    }
                                }
                            }
                        }
                    }

                    Section("审批策略") {
                        Picker("执行审批", selection: $approvalMode) {
                            Text("每次询问").tag("ask")
                            Text("智能审批（推荐）").tag("smart")
                            Text("自动允许").tag("auto")
                        }
                    }
                } else {
                    Section("内置模板") {
                        if loadingMeta && templates.isEmpty {
                            ProgressView("正在载入模板…")
                        } else if templates.isEmpty {
                            Text("暂无内置模板").foregroundStyle(.secondary)
                        } else {
                            ForEach(templates) { tpl in
                                Button {
                                    Task { await importTemplate(tpl) }
                                } label: {
                                    VStack(alignment: .leading, spacing: 4) {
                                        HStack {
                                            Text(tpl.name).font(.body.weight(.semibold)).foregroundStyle(.primary)
                                            Spacer()
                                            Text("一键创建").font(.caption).foregroundStyle(.tint)
                                        }
                                        if let summary = tpl.summary, !summary.isEmpty {
                                            Text(summary).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                                        }
                                    }
                                    .padding(.vertical, 3)
                                }
                                .buttonStyle(.plain)
                                .disabled(busy)
                            }
                        }
                    }
                }

                if let error {
                    Section { Label(error, systemImage: "exclamationmark.circle").foregroundStyle(.red) }
                }
            }
            .disabled(busy)
            .navigationTitle("新建 Bot")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }
                }
                if mode == .custom {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("创建") { Task { await createCustom() } }
                            .disabled(busy || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
            .task { await loadMeta() }
        }
    }

    private func loadMeta() async {
        loadingMeta = true
        defer { loadingMeta = false }
        async let pReq: [ProviderInfo]? = try? api.get("providers")
        async let tReq: [BotTemplate]? = try? api.get("templates")
        let (pList, tList) = await (pReq, tReq)
        providers = pList ?? []
        templates = tList ?? []
        if selectedProviderId.isEmpty, let first = providers.first {
            selectedProviderId = first.id
            selectedModelId = first.models?.first ?? ""
        }
    }

    private func createCustom() async {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            let _: BotDetail = try await api.post(
                "bots",
                CreateBotRequest(
                    name: trimmed,
                    avatar: avatar,
                    role: role.trimmingCharacters(in: .whitespacesAndNewlines),
                    engine: "model",
                    providerId: selectedProviderId.isEmpty ? nil : selectedProviderId,
                    modelId: selectedModelId.isEmpty ? nil : selectedModelId,
                    approvalMode: approvalMode
                )
            )
            onCreated()
            dismiss()
        } catch {
            self.error = error.localizedDescription
            account.report(error)
        }
    }

    private func importTemplate(_ template: BotTemplate) async {
        busy = true
        error = nil
        defer { busy = false }
        do {
            let _: ImportTemplateResponse = try await api.post(
                "bots/import",
                ImportTemplateRequest(
                    templateId: template.id,
                    providerId: selectedProviderId.isEmpty ? nil : selectedProviderId,
                    modelId: selectedModelId.isEmpty ? nil : selectedModelId
                )
            )
            onCreated()
            dismiss()
        } catch {
            self.error = error.localizedDescription
            account.report(error)
        }
    }
}

struct BotSettingsSheet: View {
    @Environment(\.dismiss) private var dismiss
    let botID: String
    let api: OpenBotAPI
    let account: Account
    let onSaved: (String) -> Void
    let onDeleted: () -> Void

    @State private var detail: BotDetail?
    @State private var providers: [ProviderInfo] = []
    @State private var routines: [RoutineInfo] = []
    @State private var memories: [MemoryItem] = []
    @State private var newMemoryText = ""
    @State private var runningRoutineId: String?
    @State private var statusBanner: String?
    @State private var name = ""
    @State private var avatar = "img:bot-teal"
    @State private var role = ""
    @State private var approvalMode = "smart"
    @State private var selectedProviderId = ""
    @State private var selectedModelId = ""
    @State private var loading = true
    @State private var busy = false
    @State private var showDeleteConfirm = false
    @State private var error: String?

    private var availableModels: [String] {
        providers.first { $0.id == selectedProviderId }?.models ?? []
    }

    var body: some View {
        NavigationStack {
            Form {
                if loading {
                    ProgressView("正在载入 Bot 设置…")
                } else {
                    Section("基本信息") {
                        BotAvatarPicker(selection: $avatar)
                        TextField("名称", text: $name)
                        TextField("角色与提示词", text: $role, axis: .vertical)
                            .lineLimit(3...8)
                    }

                    if detail?.engine == nil || detail?.engine == "model" {
                        Section("模型配置") {
                            if providers.isEmpty {
                                Text("尚未配置模型服务商").font(.footnote).foregroundStyle(.secondary)
                            } else {
                                Picker("服务商", selection: $selectedProviderId) {
                                    Text("未指定").tag("")
                                    ForEach(providers) { p in
                                        Text(p.name).tag(p.id)
                                    }
                                }
                                .onChange(of: selectedProviderId) { _, _ in
                                    if !availableModels.contains(selectedModelId) {
                                        selectedModelId = availableModels.first ?? ""
                                    }
                                }
                                if !availableModels.isEmpty {
                                    Picker("模型", selection: $selectedModelId) {
                                        ForEach(availableModels, id: \.self) { m in
                                            Text(m).tag(m)
                                        }
                                    }
                                }
                            }
                        }
                    } else if let engine = detail?.engine {
                        Section("运行引擎") {
                            LabeledContent("当前引擎", value: engine)
                        }
                    }

                    Section("审批策略") {
                        Picker("执行审批", selection: $approvalMode) {
                            Text("每次询问").tag("ask")
                            Text("智能审批").tag("smart")
                            Text("自动允许").tag("auto")
                        }
                    }

                    Section("定时任务（\(routines.count)）") {
                        if routines.isEmpty {
                            Text("暂无定时任务").font(.footnote).foregroundStyle(.secondary)
                        } else {
                            ForEach(routines) { rt in
                                VStack(alignment: .leading, spacing: 6) {
                                    HStack {
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(rt.name).font(.subheadline.weight(.medium))
                                            if let cron = rt.cron, !cron.isEmpty {
                                                Text(cron).font(.caption2.monospaced()).foregroundStyle(.secondary)
                                            }
                                        }
                                        Spacer()
                                        Toggle("", isOn: Binding(
                                            get: { rt.enabled },
                                            set: { enabled in Task { await toggleRoutine(rt, enabled: enabled) } }
                                        ))
                                        .labelsHidden()
                                    }
                                    Button {
                                        Task { await runRoutineNow(rt) }
                                    } label: {
                                        Label(runningRoutineId == rt.id ? "正在触发…" : "立即运行一次", systemImage: "play.circle")
                                            .font(.caption)
                                    }
                                    .buttonStyle(.borderless)
                                    .disabled(runningRoutineId == rt.id)
                                }
                                .padding(.vertical, 2)
                            }
                        }
                    }

                    Section("记忆（\(memories.count)）") {
                        HStack(spacing: 8) {
                            TextField("新增一条记忆…", text: $newMemoryText)
                            Button("添加") { Task { await addMemory() } }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                                .disabled(newMemoryText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        }
                        if memories.isEmpty {
                            Text("还没有记录记忆").font(.footnote).foregroundStyle(.secondary)
                        } else {
                            ForEach(memories.prefix(30)) { mem in
                                HStack(alignment: .top, spacing: 8) {
                                    VStack(alignment: .leading, spacing: 2) {
                                        if let t = mem.title, !t.isEmpty {
                                            Text(t).font(.caption.weight(.semibold))
                                        }
                                        Text(mem.content).font(.footnote).foregroundStyle(.secondary).lineLimit(3)
                                    }
                                    Spacer(minLength: 4)
                                    Button(role: .destructive) {
                                        Task { await deleteMemory(mem) }
                                    } label: {
                                        Image(systemName: "trash").font(.caption)
                                    }
                                    .buttonStyle(.borderless)
                                }
                                .padding(.vertical, 2)
                            }
                        }
                    }

                    if let statusBanner {
                        Section {
                            Label(statusBanner, systemImage: "checkmark.circle.fill")
                                .font(.footnote)
                                .foregroundStyle(.green)
                        }
                    }

                    if detail?.isPrimary != true {
                        Section {
                            Button("删除 Bot", role: .destructive) {
                                showDeleteConfirm = true
                            }
                        }
                    }
                }

                if let error {
                    Section { Label(error, systemImage: "exclamationmark.circle").foregroundStyle(.red) }
                }
            }
            .disabled(busy)
            .navigationTitle("Bot 设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("关闭") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { Task { await save() } }
                        .disabled(loading || busy || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            .confirmationDialog("确定删除这个 Bot？", isPresented: $showDeleteConfirm, titleVisibility: .visible) {
                Button("删除 Bot", role: .destructive) { Task { await deleteBot() } }
            } message: {
                Text("删除后相关历史对话也会一并移除，且无法恢复。")
            }
            .task { await load() }
        }
    }

    private func load() async {
        loading = true
        error = nil
        defer { loading = false }
        do {
            async let botReq: BotDetail = api.get("bots/\(botID)")
            async let provReq: [ProviderInfo]? = try? api.get("providers")
            async let rtReq: [RoutineInfo]? = try? api.get("bots/\(botID)/routines")
            async let memReq: [MemoryItem]? = try? api.get("bots/\(botID)/memories")
            let (loaded, provList, rtList, memList) = try await (botReq, provReq, rtReq, memReq)
            detail = loaded
            providers = provList ?? []
            routines = rtList ?? []
            memories = memList ?? []
            name = loaded.name
            avatar = loaded.avatar ?? "img:bot-teal"
            role = loaded.role ?? ""
            approvalMode = loaded.approvalMode ?? "smart"
            selectedProviderId = loaded.providerId ?? ""
            selectedModelId = loaded.modelId ?? ""
        } catch where !Task.isCancelled {
            self.error = error.localizedDescription
            account.report(error)
        } catch {}
    }

    private func toggleRoutine(_ routine: RoutineInfo, enabled: Bool) async {
        error = nil
        do {
            let updated: RoutineInfo = try await api.patch("routines/\(routine.id)", RoutineToggleRequest(enabled: enabled))
            if let idx = routines.firstIndex(where: { $0.id == routine.id }) {
                routines[idx] = updated
            }
        } catch {
            self.error = error.localizedDescription
            account.report(error)
        }
    }

    private func runRoutineNow(_ routine: RoutineInfo) async {
        runningRoutineId = routine.id
        error = nil
        statusBanner = nil
        defer { runningRoutineId = nil }
        do {
            let _: JSONValue = try await api.post("routines/\(routine.id)/run", EmptyBody())
            statusBanner = "已触发定时任务「\(routine.name)」"
        } catch {
            self.error = error.localizedDescription
            account.report(error)
        }
    }

    private func addMemory() async {
        let trimmed = newMemoryText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        error = nil
        do {
            let created: MemoryItem = try await api.post("bots/\(botID)/memories", CreateMemoryRequest(content: trimmed))
            memories.insert(created, at: 0)
            newMemoryText = ""
        } catch {
            self.error = error.localizedDescription
            account.report(error)
        }
    }

    private func deleteMemory(_ mem: MemoryItem) async {
        error = nil
        do {
            let _: OK = try await api.delete("memories/\(mem.id)")
            memories.removeAll { $0.id == mem.id }
        } catch {
            self.error = error.localizedDescription
            account.report(error)
        }
    }

    private func save() async {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            let _: BotDetail = try await api.patch(
                "bots/\(botID)",
                UpdateBotRequest(
                    name: trimmed,
                    avatar: avatar,
                    role: role.trimmingCharacters(in: .whitespacesAndNewlines),
                    providerId: selectedProviderId.isEmpty ? nil : selectedProviderId,
                    modelId: selectedModelId.isEmpty ? nil : selectedModelId,
                    approvalMode: approvalMode
                )
            )
            onSaved(trimmed)
            dismiss()
        } catch {
            self.error = error.localizedDescription
            account.report(error)
        }
    }

    private func deleteBot() async {
        busy = true
        error = nil
        defer { busy = false }
        do {
            let _: OK = try await api.delete("bots/\(botID)")
            dismiss()
            onDeleted()
        } catch {
            self.error = error.localizedDescription
            account.report(error)
        }
    }
}

struct GroupBoardSheet: View {
    @Environment(\.dismiss) private var dismiss
    let groupID: String
    let api: OpenBotAPI
    let account: Account

    @State private var state: GroupBoardState?
    @State private var error: String?

    var body: some View {
        NavigationStack {
            List {
                if let error {
                    RetryRow(error: error, retry: load)
                }
                if let board = state?.board {
                    if let goal = board.goal, !goal.isEmpty {
                        Section("本期目标") {
                            Text(goal).font(.body)
                        }
                    }
                    let tasks = board.tasks ?? []
                    Section("任务看板（\(tasks.count)）") {
                        if tasks.isEmpty {
                            Text("还没有任务卡片").foregroundStyle(.secondary)
                        } else {
                            ForEach(tasks) { task in
                                VStack(alignment: .leading, spacing: 4) {
                                    HStack {
                                        Text(task.title).font(.subheadline.weight(.semibold))
                                        Spacer()
                                        Text(statusLabel(task.status))
                                            .font(.caption2.weight(.semibold))
                                            .padding(.horizontal, 7)
                                            .padding(.vertical, 2)
                                            .background(statusColor(task.status).opacity(0.15), in: Capsule())
                                            .foregroundStyle(statusColor(task.status))
                                    }
                                    if let owner = task.owner, !owner.isEmpty {
                                        Text("负责人：\(owner)").font(.caption).foregroundStyle(.secondary)
                                    }
                                    if let result = task.result, !result.isEmpty {
                                        Text(result).font(.caption).foregroundStyle(.secondary).lineLimit(3)
                                    }
                                }
                                .padding(.vertical, 2)
                            }
                        }
                    }
                    if let notes = board.notes, !notes.isEmpty {
                        Section("协作备注") {
                            Text(notes).font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                } else if error == nil {
                    ProgressView("正在载入群看板…")
                }
            }
            .navigationTitle("群看板")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("完成") { dismiss() }
                }
            }
            .refreshable { await load() }
            .task { await load() }
        }
    }

    private func statusLabel(_ status: String) -> String {
        switch status {
        case "doing": "进行中"
        case "done": "已完成"
        case "blocked": "受阻"
        default: "待办"
        }
    }

    private func statusColor(_ status: String) -> Color {
        switch status {
        case "doing": AppTheme.accent
        case "done": AppTheme.ok
        case "blocked": AppTheme.err
        default: .secondary
        }
    }

    private func load() async {
        do {
            let loaded: GroupBoardState = try await api.get("groups/\(groupID)/board")
            try Task.checkCancellation()
            state = loaded
            error = nil
        } catch where !Task.isCancelled {
            self.error = error.localizedDescription
            account.report(error)
        } catch {}
    }
}
