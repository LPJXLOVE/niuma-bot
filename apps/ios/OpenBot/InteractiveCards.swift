import SwiftUI

enum ToolDisplayNames {
    private static let labels: [String: String] = [
        "bash": "执行命令",
        "cloud_bash": "在云电脑执行命令",
        "Bash": "执行命令",
        "run_command": "执行命令",
        "read_file": "读取文件",
        "Read": "读取文件",
        "write_file": "写入文件",
        "Write": "写入文件",
        "edit_file": "编辑文件",
        "edit_files": "修改文件",
        "Edit": "编辑文件",
        "send_email": "发邮件",
        "browser_navigate": "打开网页",
        "WebFetch": "读取网页",
        "web_fetch": "读取网页",
        "browser_click": "点击网页元素",
        "browser_type": "在网页输入",
        "browser_fill_secret": "填入凭据",
        "request_task_permissions": "批准任务范围",
        "request_network_access": "访问网站",
        "request_human_takeover": "请你接管",
        "request_review": "提交审阅",
        "deliver_files": "交付文件",
        "publish_page": "发布网页",
        "canvas_write": "发布 Canvas",
        "generate_image": "生成图片",
        "delegate_task": "委派任务",
        "transfer_task": "转交任务",
        "create_bot": "创建 Bot"
    ]

    static func label(for toolName: String) -> String {
        if let known = labels[toolName] { return known }
        if toolName.hasPrefix("mcp__") {
            return toolName.split(separator: "__").dropFirst().joined(separator: " · ")
        }
        return toolName
    }

    static func summary(toolName: String, input: JSONValue?) -> String? {
        guard let input else { return nil }
        switch toolName {
        case "bash", "cloud_bash", "Bash", "run_command":
            return input["command"]?.stringValue ?? input["CommandLine"]?.stringValue
        case "browser_navigate", "WebFetch", "web_fetch":
            return input["url"]?.stringValue
        case "write_file", "Write", "edit_file", "Edit", "read_file", "Read":
            return input["path"]?.stringValue ?? input["file_path"]?.stringValue
        case "send_email":
            let to = input["to"]?.stringValue ?? ""
            let subject = input["subject"]?.stringValue ?? ""
            if !to.isEmpty || !subject.isEmpty {
                return [to.isEmpty ? nil : "收件人：\(to)", subject.isEmpty ? nil : "主题：\(subject)"].compactMap { $0 }.joined(separator: "\n")
            }
            return nil
        case "request_task_permissions":
            var lines: [String] = []
            if let purpose = input["purpose"]?.stringValue, !purpose.isEmpty { lines.append(purpose) }
            if let perms = input["permissions"]?.arrayValue {
                for perm in perms {
                    let kind = perm["kind"]?.stringValue ?? ""
                    let whereText = perm["where"]?.stringValue ?? ""
                    let detail = perm["detail"]?.stringValue
                    let line = [kind, whereText, detail].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
                    if !line.isEmpty { lines.append("• \(line)") }
                }
            }
            return lines.isEmpty ? nil : lines.joined(separator: "\n")
        default:
            return input["description"]?.stringValue ?? input["path"]?.stringValue ?? input["url"]?.stringValue
        }
    }
}

struct ApprovalCardView: View {
    let approval: Approval
    let headerSubtitle: String?
    let resolve: (String) async -> Void
    @State private var busy = false
    @State private var confirmDecision: String?

    init(approval: Approval, headerSubtitle: String? = nil, resolve: @escaping (String) async -> Void) {
        self.approval = approval
        self.headerSubtitle = headerSubtitle
        self.resolve = resolve
    }

    private var allowsAlways: Bool {
        approval.toolName != "request_task_permissions"
    }

    private var alwaysLabel: String {
        approval.proposedRule != nil ? "以后都允许" : "始终允许"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.shield.fill")
                    .foregroundStyle(AppTheme.warn)
                VStack(alignment: .leading, spacing: 2) {
                    Text("待确认 · \(approval.toolLabel ?? ToolDisplayNames.label(for: approval.toolName))")
                        .font(.headline)
                    if let headerSubtitle, !headerSubtitle.isEmpty {
                        Text(headerSubtitle)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }

            if let reason = approval.reason, !reason.isEmpty {
                Text(reason)
                    .font(.subheadline)
                    .foregroundStyle(AppTheme.warn)
            }

            if let summary = approval.summary ?? ToolDisplayNames.summary(toolName: approval.toolName, input: approval.input), !summary.isEmpty {
                Text(verbatim: summary)
                    .font(.footnote.monospaced())
                    .textSelection(.enabled)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(AppTheme.panel.opacity(0.9), in: RoundedRectangle(cornerRadius: 10))
            }

            if let rule = approval.proposedRule, !rule.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text(approval.proposedReplaces != nil ? "点「\(alwaysLabel)」会更新允许规则：" : "点「\(alwaysLabel)」会新增允许规则：")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Text(rule)
                        .font(.footnote)
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(AppTheme.panel.opacity(0.75), in: RoundedRectangle(cornerRadius: 10))
            }

            if let input = approval.input, !input.display.isEmpty {
                DisclosureGroup("查看原始参数") {
                    Text(verbatim: input.display)
                        .font(.caption.monospaced())
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.top, 4)
                }
                .font(.caption)
                .foregroundStyle(.secondary)
            }

            HStack(spacing: 8) {
                Button("拒绝", role: .destructive) { decide("deny") }
                    .buttonStyle(.bordered)
                if allowsAlways {
                    Button(alwaysLabel) { confirmDecision = "always" }
                        .buttonStyle(.bordered)
                }
                Button("允许一次") { confirmDecision = "approve" }
                    .buttonStyle(.borderedProminent)
            }
            .disabled(busy)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(AppTheme.warnSoft, in: RoundedRectangle(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).stroke(AppTheme.warn.opacity(0.3), lineWidth: 1))
        .confirmationDialog(
            confirmDecision == "always" ? "确定「\(alwaysLabel)」这项操作？" : "允许 Bot 执行这项操作？",
            isPresented: Binding(
                get: { confirmDecision != nil },
                set: { if !$0 { confirmDecision = nil } }
            ),
            titleVisibility: .visible
        ) {
            if let decision = confirmDecision {
                Button(decision == "always" ? alwaysLabel : "允许一次") {
                    confirmDecision = nil
                    decide(decision)
                }
            }
        } message: {
            Text(ToolDisplayNames.label(for: approval.toolName))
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

struct UserFormCardView: View {
    let form: UserForm
    let api: OpenBotAPI
    let account: Account
    let onSendFallback: (String) async -> Void
    let onUpdated: () -> Void

    @State private var values: [String: UserFormValue] = [:]
    @State private var otherInputs: [String: String] = [:]
    @State private var otherEnabled: Set<String> = []
    @State private var localStatus: String?
    @State private var submittedValues: [String: UserFormValue]?
    @State private var busy = false
    @State private var error: String?
    @State private var initialized = false

    private var effectiveStatus: String {
        if form.status != "pending" { return form.status }
        return localStatus ?? form.status
    }

    private var isPending: Bool { effectiveStatus == "pending" }

    private var isReady: Bool {
        for field in form.fields where field.required == true {
            let val = values[field.id]
            switch field.type {
            case "checkbox":
                if case .bool(true) = val { continue }
                return false
            case "multiselect":
                if case .strings(let arr) = val, !arr.isEmpty { continue }
                return false
            default:
                if case .string(let s) = val, !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { continue }
                return false
            }
        }
        return true
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: "list.bullet.clipboard.fill")
                    .foregroundStyle(.tint)
                Text(form.title)
                    .font(.headline)
                Spacer(minLength: 4)
                statusBadge
            }

            if let desc = form.description, !desc.isEmpty {
                Text(desc)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }

            if isPending {
                VStack(alignment: .leading, spacing: 14) {
                    ForEach(form.fields) { field in
                        fieldView(field)
                    }
                }
                if let error {
                    Label(error, systemImage: "exclamationmark.circle")
                        .font(.caption)
                        .foregroundStyle(.red)
                }
                HStack(spacing: 10) {
                    Button("跳过") { Task { await dismissForm() } }
                        .buttonStyle(.bordered)
                    Button("提交") { Task { await submitForm() } }
                        .buttonStyle(.borderedProminent)
                        .disabled(!isReady)
                }
                .disabled(busy)
            } else {
                resolvedSummary
                if effectiveStatus == "expired" {
                    if let error {
                        Text(error).font(.caption).foregroundStyle(.secondary)
                    }
                    Button("将已填内容作为消息发给 Bot 继续") {
                        Task { await sendFallbackMessage() }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(busy)
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.quaternary.opacity(0.6), in: RoundedRectangle(cornerRadius: 16))
        .onAppear {
            if !initialized {
                initialized = true
                for field in form.fields {
                    if let def = field.defaultValue {
                        values[field.id] = def
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var statusBadge: some View {
        switch effectiveStatus {
        case "pending":
            Text("待填写")
                .font(.caption2.weight(.semibold))
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(.tint.opacity(0.16), in: Capsule())
                .foregroundStyle(.tint)
        case "approved":
            Text("已提交")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(AppTheme.ok)
        case "denied":
            Text("已跳过")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.secondary)
        default:
            Text("已过期")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(AppTheme.warn)
        }
    }

    @ViewBuilder
    private var resolvedSummary: some View {
        let answers = submittedValues ?? form.values ?? [:]
        if !answers.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(form.fields) { field in
                    if let text = displayText(for: field, value: answers[field.id]), !text.isEmpty {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(field.label).font(.caption).foregroundStyle(.secondary)
                            Text(text).font(.subheadline)
                        }
                    }
                }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.background.opacity(0.75), in: RoundedRectangle(cornerRadius: 10))
        }
    }

    @ViewBuilder
    private func fieldView(_ field: UserFormField) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 4) {
                Text(field.label)
                    .font(.subheadline.weight(.medium))
                if field.required == true {
                    Text("*").foregroundStyle(.red)
                }
                if field.type == "multiselect" {
                    Text("（可多选）").font(.caption).foregroundStyle(.secondary)
                }
            }
            if let hint = field.hint, !hint.isEmpty {
                Text(hint).font(.caption).foregroundStyle(.secondary)
            }

            switch field.type {
            case "textarea":
                TextField("请输入", text: stringBinding(for: field.id), axis: .vertical)
                    .lineLimit(3...6)
                    .padding(9)
                    .background(.background, in: RoundedRectangle(cornerRadius: 10))
            case "checkbox":
                Toggle(field.label, isOn: boolBinding(for: field.id))
                    .labelsHidden()
            case "select":
                choiceOptions(field: field, multi: false)
            case "multiselect":
                choiceOptions(field: field, multi: true)
            default:
                TextField("请输入", text: stringBinding(for: field.id))
                    .padding(9)
                    .background(.background, in: RoundedRectangle(cornerRadius: 10))
            }
        }
    }

    @ViewBuilder
    private func choiceOptions(field: UserFormField, multi: Bool) -> some View {
        let options = field.options ?? []
        let knownValues = Set(options.map(\.value))
        let picked = selectedValues(for: field.id, multi: multi)
        VStack(alignment: .leading, spacing: 6) {
            ForEach(options) { option in
                let isSelected = picked.contains(option.value)
                Button {
                    toggleOption(fieldId: field.id, optionValue: option.value, multi: multi)
                } label: {
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: multi
                            ? (isSelected ? "checkmark.square.fill" : "square")
                            : (isSelected ? "largecircle.fill.circle" : "circle"))
                            .foregroundStyle(isSelected ? Color.accentColor : .secondary)
                            .padding(.top, 2)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(option.label)
                                .font(.subheadline)
                                .foregroundStyle(.primary)
                                .multilineTextAlignment(.leading)
                            if let desc = option.description, !desc.isEmpty {
                                Text(desc)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .multilineTextAlignment(.leading)
                            }
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(10)
                    .background(isSelected ? Color.accentColor.opacity(0.12) : Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10))
                }
                .buttonStyle(.plain)
            }

            if field.allowOther == true {
                let isOtherOn = otherEnabled.contains(field.id) || picked.contains(where: { !knownValues.contains($0) })
                VStack(alignment: .leading, spacing: 6) {
                    Button {
                        toggleOther(fieldId: field.id, knownValues: knownValues, multi: multi)
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: multi
                                ? (isOtherOn ? "checkmark.square.fill" : "square")
                                : (isOtherOn ? "largecircle.fill.circle" : "circle"))
                                .foregroundStyle(isOtherOn ? Color.accentColor : .secondary)
                            Text("其他").font(.subheadline).foregroundStyle(.primary)
                            Spacer(minLength: 0)
                        }
                        .padding(10)
                        .background(isOtherOn ? Color.accentColor.opacity(0.12) : Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10))
                    }
                    .buttonStyle(.plain)

                    if isOtherOn {
                        TextField("写下你的想法", text: Binding(
                            get: { otherInputs[field.id] ?? "" },
                            set: { newText in
                                otherInputs[field.id] = newText
                                applyOtherText(fieldId: field.id, text: newText, knownValues: knownValues, multi: multi)
                            }
                        ))
                        .padding(9)
                        .background(.background, in: RoundedRectangle(cornerRadius: 10))
                    }
                }
            }
        }
    }

    private func stringBinding(for id: String) -> Binding<String> {
        Binding(
            get: {
                if case .string(let s) = values[id] { return s }
                return ""
            },
            set: { values[id] = .string($0) }
        )
    }

    private func boolBinding(for id: String) -> Binding<Bool> {
        Binding(
            get: {
                if case .bool(let b) = values[id] { return b }
                return false
            },
            set: { values[id] = .bool($0) }
        )
    }

    private func selectedValues(for id: String, multi: Bool) -> [String] {
        if multi {
            if case .strings(let arr) = values[id] { return arr }
            return []
        } else {
            if case .string(let s) = values[id], !s.isEmpty { return [s] }
            return []
        }
    }

    private func toggleOption(fieldId: String, optionValue: String, multi: Bool) {
        if multi {
            var current = selectedValues(for: fieldId, multi: true)
            if let idx = current.firstIndex(of: optionValue) {
                current.remove(at: idx)
            } else {
                current.append(optionValue)
            }
            values[fieldId] = .strings(current)
        } else {
            otherEnabled.remove(fieldId)
            values[fieldId] = .string(optionValue)
        }
    }

    private func toggleOther(fieldId: String, knownValues: Set<String>, multi: Bool) {
        if multi {
            if otherEnabled.contains(fieldId) {
                otherEnabled.remove(fieldId)
                let cleaned = selectedValues(for: fieldId, multi: true).filter { knownValues.contains($0) }
                values[fieldId] = .strings(cleaned)
            } else {
                otherEnabled.insert(fieldId)
                applyOtherText(fieldId: fieldId, text: otherInputs[fieldId] ?? "", knownValues: knownValues, multi: true)
            }
        } else {
            otherEnabled.insert(fieldId)
            values[fieldId] = .string(otherInputs[fieldId] ?? "")
        }
    }

    private func applyOtherText(fieldId: String, text: String, knownValues: Set<String>, multi: Bool) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if multi {
            var next = selectedValues(for: fieldId, multi: true).filter { knownValues.contains($0) }
            if !trimmed.isEmpty { next.append(trimmed) }
            values[fieldId] = .strings(next)
        } else {
            values[fieldId] = .string(text)
        }
    }

    private func displayText(for field: UserFormField, value: UserFormValue?) -> String? {
        guard let value else { return nil }
        let optionMap = Dictionary(uniqueKeysWithValues: (field.options ?? []).map { ($0.value, $0.label) })
        switch value {
        case .bool(let b): return b ? "已勾选" : "未勾选"
        case .string(let s): return optionMap[s] ?? s
        case .strings(let arr): return arr.map { optionMap[$0] ?? $0 }.joined(separator: "、")
        }
    }

    private func submitForm() async {
        guard !busy, isPending else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            let saved: UserForm = try await api.post("user-forms/\(form.id)/submit", UserFormSubmission(values: values))
            localStatus = saved.status
            submittedValues = saved.values ?? values
            onUpdated()
        } catch {
            if case APIError.server(409, _) = error {
                localStatus = "expired"
                self.error = "这张表单刚才已超时，已保留你的填写内容。"
            } else {
                self.error = error.localizedDescription
                account.report(error)
            }
        }
    }

    private func dismissForm() async {
        guard !busy, isPending else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            let saved: UserForm = try await api.post("user-forms/\(form.id)/dismiss", EmptyBody())
            localStatus = saved.status
            onUpdated()
        } catch {
            self.error = error.localizedDescription
            account.report(error)
        }
    }

    private func sendFallbackMessage() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        let lines = form.fields.compactMap { field -> String? in
            guard let text = displayText(for: field, value: values[field.id]), !text.isEmpty else { return nil }
            return "- \(field.label)：\(text)"
        }
        let message = lines.isEmpty
            ? "关于刚才的表单「\(form.title)」，请按你的推荐默认方案继续。"
            : "补充刚才表单「\(form.title)」的信息，请继续：\n" + lines.joined(separator: "\n")
        await onSendFallback(message)
        onUpdated()
    }
}

struct SecretRequestCardView: View {
    let request: SecretRequest
    let api: OpenBotAPI
    let account: Account
    let onUpdated: () -> Void

    @State private var useOpRef = false
    @State private var username = ""
    @State private var password = ""
    @State private var value = ""
    @State private var localStatus: String?
    @State private var savedAs: String?
    @State private var busy = false
    @State private var error: String?

    private var effectiveStatus: String {
        request.status == "pending" ? (localStatus ?? "pending") : request.status
    }

    private var kindLabel: String {
        switch request.kind {
        case "login": "网站登录凭据"
        case "note": "敏感信息"
        default: "API 密钥 / 令牌"
        }
    }

    private var canSubmit: Bool {
        if request.kind == "login" {
            return !password.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
        return !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "key.fill")
                    .foregroundStyle(.tint)
                VStack(alignment: .leading, spacing: 2) {
                    Text(request.title).font(.headline)
                    Text("\(request.name) · \(kindLabel)")
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                }
            }

            Text(request.reason)
                .font(.subheadline)
                .foregroundStyle(.secondary)

            if effectiveStatus == "approved" {
                Label("已安全保存到团队保险箱（\(savedAs ?? request.savedAs ?? request.name)），明文未进入对话历史。", systemImage: "checkmark.shield.fill")
                    .font(.caption)
                    .foregroundStyle(AppTheme.ok)
            } else if effectiveStatus == "denied" {
                Text("已拒绝提供该凭据。")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else if effectiveStatus == "expired" {
                Text("该凭据请求已过期。")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else {
                Picker("输入方式", selection: $useOpRef) {
                    Text("直接输入").tag(false)
                    Text("1Password (op://)").tag(true)
                }
                .pickerStyle(.segmented)

                if request.kind == "login" {
                    TextField("用户名 / 邮箱（可选）", text: $username)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(9)
                        .background(.background, in: RoundedRectangle(cornerRadius: 10))
                    if useOpRef {
                        TextField("op://Private/GitHub/password", text: $password)
                            .font(.subheadline.monospaced())
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .padding(9)
                            .background(.background, in: RoundedRectangle(cornerRadius: 10))
                    } else {
                        SecureField("输入密码", text: $password)
                            .padding(9)
                            .background(.background, in: RoundedRectangle(cornerRadius: 10))
                    }
                } else {
                    if useOpRef {
                        TextField("op://Private/Service/api_key", text: $value)
                            .font(.subheadline.monospaced())
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .padding(9)
                            .background(.background, in: RoundedRectangle(cornerRadius: 10))
                    } else {
                        SecureField("输入 API Key / 令牌内容", text: $value)
                            .padding(9)
                            .background(.background, in: RoundedRectangle(cornerRadius: 10))
                    }
                }

                Text("明文加密入库，不会进入对话上下文")
                    .font(.caption2)
                    .foregroundStyle(.secondary)

                if let error {
                    Label(error, systemImage: "exclamationmark.circle")
                        .font(.caption)
                        .foregroundStyle(.red)
                }

                HStack(spacing: 10) {
                    Button("拒绝", role: .destructive) { Task { await deny() } }
                        .buttonStyle(.bordered)
                    Button("安全保存并继续") { Task { await submit() } }
                        .buttonStyle(.borderedProminent)
                        .disabled(!canSubmit)
                }
                .disabled(busy)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.quaternary.opacity(0.6), in: RoundedRectangle(cornerRadius: 16))
    }

    private func submit() async {
        guard !busy, canSubmit else { return }
        busy = true
        error = nil
        defer { busy = false }
        let payload: SecretSubmission = request.kind == "login"
            ? SecretSubmission(
                username: username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : username.trimmingCharacters(in: .whitespacesAndNewlines),
                password: password.trimmingCharacters(in: .whitespacesAndNewlines),
                value: nil
            )
            : SecretSubmission(username: nil, password: nil, value: value.trimmingCharacters(in: .whitespacesAndNewlines))
        do {
            let saved: SecretRequest = try await api.post("secret-requests/\(request.id)/submit", payload)
            localStatus = saved.status
            savedAs = saved.savedAs
            password = ""
            value = ""
            onUpdated()
        } catch {
            self.error = error.localizedDescription
            account.report(error)
        }
    }

    private func deny() async {
        guard !busy else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            let saved: SecretRequest = try await api.post("secret-requests/\(request.id)/deny", EmptyBody())
            localStatus = saved.status
            onUpdated()
        } catch {
            self.error = error.localizedDescription
            account.report(error)
        }
    }
}

struct InboxReviewCardView: View {
    let review: InboxReview
    let onDecide: (String, String) async -> Void
    @State private var busy = false
    @State private var showChangesSheet = false
    @State private var feedback = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Label(review.title, systemImage: "doc.badge.gearshape")
                    .font(.headline)
                Spacer()
                if let bot = review.botName {
                    Text(bot).font(.caption).foregroundStyle(.secondary)
                }
            }
            if !review.summary.isEmpty {
                Text(review.summary)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(4)
            }
            HStack(spacing: 10) {
                Button("需要修改") { showChangesSheet = true }
                    .buttonStyle(.bordered)
                Button("通过") {
                    Task {
                        busy = true
                        defer { busy = false }
                        await onDecide("approve", "")
                    }
                }
                .buttonStyle(.borderedProminent)
            }
            .disabled(busy)
        }
        .padding(.vertical, 4)
        .sheet(isPresented: $showChangesSheet) {
            NavigationStack {
                Form {
                    Section("修改意见") {
                        TextField("写下需要修改的地方", text: $feedback, axis: .vertical)
                            .lineLimit(3...8)
                    }
                }
                .navigationTitle("退回修改")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("取消") { showChangesSheet = false }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("提交") {
                            let text = feedback.trimmingCharacters(in: .whitespacesAndNewlines)
                            guard !text.isEmpty else { return }
                            showChangesSheet = false
                            Task {
                                busy = true
                                defer { busy = false }
                                await onDecide("changes", text)
                            }
                        }
                        .disabled(feedback.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
        }
    }
}
