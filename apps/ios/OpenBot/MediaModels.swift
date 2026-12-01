import Foundation
import UIKit

enum MediaKind: String, Hashable, Sendable {
    case image
    case video
    case audio
    case pdf
    case markdown
    case htmlPage
    case file

    static func classify(name: String, mediaType: String? = nil) -> MediaKind {
        if let mediaType, mediaType.contains("/") {
            let parts = mediaType.lowercased().split(separator: "/", maxSplits: 1)
            let major = String(parts[0])
            let sub = parts.count > 1 ? String(parts[1]) : ""
            if major == "image" { return .image }
            if major == "video" { return .video }
            if major == "audio" { return .audio }
            if sub.hasPrefix("pdf") { return .pdf }
            if major == "text" && (sub.hasPrefix("markdown") || sub.hasPrefix("x-markdown")) { return .markdown }
        }
        let clean = name.split(whereSeparator: { $0 == "?" || $0 == "#" }).first.map(String.init) ?? name
        let ext = (clean as NSString).pathExtension.lowercased()
        switch ext {
        case "png", "jpg", "jpeg", "gif", "webp", "svg", "avif", "heic", "heif":
            return .image
        case "mp4", "webm", "mov", "m4v":
            return .video
        case "mp3", "wav", "m4a", "ogg", "flac", "aac", "opus", "weba":
            return .audio
        case "pdf":
            return .pdf
        case "md", "markdown":
            return .markdown
        default:
            return .file
        }
    }

    var systemImage: String {
        switch self {
        case .image: "photo"
        case .video: "play.rectangle.fill"
        case .audio: "waveform"
        case .pdf: "doc.richtext"
        case .markdown: "doc.text"
        case .htmlPage: "globe"
        case .file: "doc"
        }
    }

    var label: String {
        switch self {
        case .image: "图片"
        case .video: "视频"
        case .audio: "音频"
        case .pdf: "PDF"
        case .markdown: "Markdown"
        case .htmlPage: "网页成果"
        case .file: "文件"
        }
    }

    static func formatSize(_ bytes: Int?) -> String? {
        guard let bytes, bytes > 0 else { return nil }
        if bytes < 1024 { return "\(bytes) B" }
        let kb = Double(bytes) / 1024
        if kb < 1024 { return String(format: "%.1f KB", kb) }
        return String(format: "%.1f MB", kb / 1024)
    }
}

struct DeliverableItem: Identifiable, Hashable, Sendable {
    enum Source: Hashable, Sendable {
        case upload(id: String, name: String)
        case botMedia(botId: String, path: String)
        case artifactPage(id: String, title: String, version: Int?)
    }

    let id: String
    let name: String
    let kind: MediaKind
    let mediaType: String?
    let size: Int?
    let summary: String?
    let source: Source

    var endpointPath: String {
        switch source {
        case .upload(let id, let name):
            return "uploads/\(id)/\(name)"
        case .botMedia(let botId, _):
            return "bots/\(botId)/media"
        case .artifactPage(let id, _, _):
            return "artifacts/\(id)/view"
        }
    }

    func queryItems(download: Bool = false) -> [URLQueryItem] {
        switch source {
        case .upload:
            return download ? [URLQueryItem(name: "download", value: "1")] : []
        case .botMedia(_, let path):
            var items = [URLQueryItem(name: "path", value: path)]
            if download { items.append(URLQueryItem(name: "download", value: "1")) }
            return items
        case .artifactPage:
            return []
        }
    }

    var subtitle: String {
        var parts: [String] = []
        if case .artifactPage(_, _, let version) = source, let version {
            parts.append("v\(version)")
        } else {
            parts.append(kind.label)
        }
        if let sizeText = MediaKind.formatSize(size) {
            parts.append(sizeText)
        }
        if let summary, !summary.isEmpty {
            parts.append(summary)
        }
        return parts.joined(separator: " · ")
    }

    static func from(attachment: Attachment) -> DeliverableItem {
        DeliverableItem(
            id: "upload:\(attachment.id):\(attachment.name)",
            name: attachment.name,
            kind: MediaKind.classify(name: attachment.name, mediaType: attachment.mediaType),
            mediaType: attachment.mediaType.isEmpty ? nil : attachment.mediaType,
            size: attachment.size > 0 ? attachment.size : nil,
            summary: nil,
            source: .upload(id: attachment.id, name: attachment.name)
        )
    }

    static func fromBotMedia(botId: String, path: String, size: Int? = nil, summary: String? = nil) -> DeliverableItem {
        let name = Self.basename(of: path)
        return DeliverableItem(
            id: "media:\(botId):\(path)",
            name: name,
            kind: MediaKind.classify(name: name),
            mediaType: nil,
            size: size,
            summary: summary,
            source: .botMedia(botId: botId, path: path)
        )
    }

    static func fromPage(id: String, title: String, version: Int? = nil) -> DeliverableItem {
        let displayTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return DeliverableItem(
            id: "page:\(id)",
            name: displayTitle.isEmpty ? "网页成果" : displayTitle,
            kind: .htmlPage,
            mediaType: "text/html",
            size: nil,
            summary: nil,
            source: .artifactPage(id: id, title: displayTitle.isEmpty ? "网页成果" : displayTitle, version: version)
        )
    }

    static func basename(of path: String) -> String {
        let cleaned = path.split(whereSeparator: { $0 == "?" || $0 == "#" }).first.map(String.init) ?? path
        let name = cleaned.split(separator: "/").last.map(String.init) ?? cleaned
        return name.removingPercentEncoding ?? name
    }
}

struct ConversationArtifact: Decodable, Identifiable {
    struct BotRef: Decodable {
        let id: String
        let name: String
    }

    let id: String
    let botId: String?
    let conversationId: String?
    let kind: String
    let title: String
    let description: String?
    let path: String?
    let mediaType: String?
    let size: Int?
    let version: Int?
    let canvas: Bool?
    let updatedAt: String?
    let bot: BotRef?

    var asDeliverable: DeliverableItem? {
        if kind == "page" {
            return DeliverableItem.fromPage(id: id, title: title, version: version)
        }
        guard let botId, let path, !path.isEmpty else { return nil }
        let name = title.isEmpty ? DeliverableItem.basename(of: path) : title
        return DeliverableItem(
            id: "artifact:\(id)",
            name: name,
            kind: MediaKind.classify(name: path, mediaType: mediaType),
            mediaType: mediaType,
            size: size,
            summary: description?.isEmpty == false ? description : nil,
            source: .botMedia(botId: botId, path: path)
        )
    }
}

struct PendingAttachment: Identifiable {
    enum Status: Equatable {
        case uploading
        case ready(Attachment)
        case failed(String)
    }

    let id = UUID()
    let name: String
    let mediaType: String
    let size: Int
    let data: Data
    let thumbnail: UIImage?
    var status: Status = .uploading

    var readyAttachment: Attachment? {
        if case .ready(let attachment) = status { return attachment }
        return nil
    }

    var isUploading: Bool {
        if case .uploading = status { return true }
        return false
    }

    var errorText: String? {
        if case .failed(let message) = status { return message }
        return nil
    }

    var kind: MediaKind {
        MediaKind.classify(name: name, mediaType: mediaType)
    }
}

struct ToolStep: Identifiable, Equatable {
    let id: String
    let name: String
    let label: String
    let summary: String?
    let failed: Bool
}

struct DisplayMessage: Identifiable, Equatable {
    let id: String
    let role: String
    let author: String?
    let mine: Bool
    let text: String
    let deliverables: [DeliverableItem]
    let toolSteps: [ToolStep]

    init(
        id: String,
        role: String,
        author: String?,
        mine: Bool,
        text: String,
        deliverables: [DeliverableItem],
        toolSteps: [ToolStep] = []
    ) {
        self.id = id
        self.role = role
        self.author = author
        self.mine = mine
        self.text = text
        self.deliverables = deliverables
        self.toolSteps = toolSteps
    }
}

enum DeliverableExtractor {
    private struct UnwrappedResult {
        let value: JSONValue?
        let isError: Bool
    }

    static func buildDisplayMessages(
        from messages: [Message],
        defaultBotId: String?,
        memberNames: [String: String]
    ) -> [DisplayMessage] {
        var resultsByKey: [String: UnwrappedResult] = [:]
        for message in messages where message.role == "tool" {
            for result in message.content.toolResults {
                let unwrapped = unwrapOutput(result.output)
                let key = "\(message.runId ?? ""):\(result.toolCallId)"
                resultsByKey[key] = unwrapped
            }
        }

        let visible = messages.filter { $0.role != "tool" }
        var output: [DisplayMessage] = []
        var assistantGroup: [Message] = []

        func flushAssistantGroup() {
            guard !assistantGroup.isEmpty else { return }
            let group = assistantGroup
            assistantGroup = []

            let first = group[0]
            let ownerBotId = first.authorBotId ?? defaultBotId
            let author = first.authorBotId.flatMap { memberNames[$0] }
            let textParts = group.map(\.content.text).filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            let combinedText = textParts.joined(separator: "\n\n")

            var deliverables: [DeliverableItem] = []
            var toolSteps: [ToolStep] = []
            var seenKeys = Set<String>()
            var deliveredBasenames = Set<String>()

            func appendUnique(_ item: DeliverableItem) {
                guard seenKeys.insert(item.id).inserted else { return }
                deliverables.append(item)
                deliveredBasenames.insert(item.name.lowercased())
            }

            // 1. Tool-produced deliverables & step summaries
            for msg in group {
                let msgBotId = msg.authorBotId ?? ownerBotId
                for call in msg.content.toolCalls {
                    let key = "\(msg.runId ?? ""):\(call.toolCallId)"
                    let res = resultsByKey[key]
                    let parsed = parseStructured(res?.value)
                    let failed = res.map { isToolFailure(parsed, isError: $0.isError) } ?? false
                    toolSteps.append(ToolStep(
                        id: "\(msg.id):\(call.toolCallId)",
                        name: call.toolName,
                        label: ToolDisplayNames.label(for: call.toolName),
                        summary: ToolDisplayNames.summary(toolName: call.toolName, input: call.input),
                        failed: failed
                    ))
                    if let res {
                        extractToolDeliverables(
                            toolName: call.toolName,
                            output: res.value,
                            isError: res.isError,
                            fallbackBotId: msgBotId,
                            append: appendUnique
                        )
                    }
                }
            }

            // 2. Media paths referenced directly in the reply text
            if let ownerBotId, !combinedText.isEmpty {
                for path in findReferencedMediaPaths(in: combinedText) {
                    let base = DeliverableItem.basename(of: path).lowercased()
                    if deliveredBasenames.contains(base) { continue }
                    appendUnique(DeliverableItem.fromBotMedia(botId: ownerBotId, path: path))
                }
            }

            if !combinedText.isEmpty || !deliverables.isEmpty || !toolSteps.isEmpty {
                output.append(DisplayMessage(
                    id: group.last?.id ?? first.id,
                    role: "assistant",
                    author: author,
                    mine: false,
                    text: combinedText,
                    deliverables: deliverables,
                    toolSteps: toolSteps
                ))
            }
        }

        for message in visible {
            if message.role == "assistant" {
                if let last = assistantGroup.last,
                   last.authorBotId != message.authorBotId || (last.runId != nil && message.runId != nil && last.runId != message.runId) {
                    flushAssistantGroup()
                }
                assistantGroup.append(message)
            } else {
                flushAssistantGroup()
                let items = message.content.userAttachments.map(DeliverableItem.from(attachment:))
                if !message.content.text.isEmpty || !items.isEmpty {
                    output.append(DisplayMessage(
                        id: message.id,
                        role: message.role,
                        author: message.role == "user" ? "你" : nil,
                        mine: message.role == "user",
                        text: message.content.text,
                        deliverables: items
                    ))
                }
            }
        }
        flushAssistantGroup()
        return output
    }

    private static func unwrapOutput(_ raw: JSONValue?) -> UnwrappedResult {
        guard let raw else { return UnwrappedResult(value: nil, isError: false) }
        if let type = raw["type"]?.stringValue {
            let isError = type == "error-text" || type == "error-json"
            if type == "content", let parts = raw["value"]?.arrayValue {
                let text = parts.compactMap { part -> String? in
                    if part["type"]?.stringValue == "text" { return part["text"]?.stringValue }
                    return nil
                }.joined(separator: "\n")
                return UnwrappedResult(value: JSONValue(text), isError: isError)
            }
            return UnwrappedResult(value: raw["value"], isError: isError)
        }
        return UnwrappedResult(value: raw, isError: false)
    }

    private static func parseStructured(_ value: JSONValue?) -> JSONValue? {
        guard let value else { return nil }
        if value.objectValue != nil { return value }
        if let str = value.stringValue {
            let cleaned = stripTimestampPrefix(str).trimmingCharacters(in: .whitespacesAndNewlines)
            if cleaned.hasPrefix("{") || cleaned.hasPrefix("[") {
                return JSONValue.parseJSONString(cleaned)
            }
        }
        return nil
    }

    private static func stripTimestampPrefix(_ text: String) -> String {
        var lines = text.split(separator: "\n", omittingEmptySubsequences: false)
        while let first = lines.first, first.hasPrefix("Created At:") || first.hasPrefix("Completed At:") {
            lines.removeFirst()
        }
        return lines.joined(separator: "\n")
    }

    private static func isToolFailure(_ parsed: JSONValue?, isError: Bool) -> Bool {
        if isError { return true }
        guard let parsed else { return false }
        if parsed["denied"]?.boolValue == true { return true }
        if parsed["timedOut"]?.boolValue == true { return true }
        if let exitCode = parsed["exitCode"]?.intValue, exitCode != 0 { return true }
        if let err = parsed["error"]?.stringValue, !err.isEmpty { return true }
        return false
    }

    private static func extractToolDeliverables(
        toolName: String,
        output: JSONValue?,
        isError: Bool,
        fallbackBotId: String?,
        append: (DeliverableItem) -> Void
    ) {
        let parsed = parseStructured(output)

        if toolName == "deliver_files" || toolName == "cloud_task" {
            if let files = parsed?["files"]?.arrayValue {
                for entry in files {
                    guard let path = entry["path"]?.stringValue, !path.isEmpty,
                          let botId = entry["botId"]?.stringValue ?? fallbackBotId else { continue }
                    let size = entry["size"]?.intValue
                    let summary = entry["meta"]?["summary"]?.stringValue
                    append(DeliverableItem.fromBotMedia(botId: botId, path: path, size: size, summary: summary))
                }
            }
            return
        }

        guard !isToolFailure(parsed, isError: isError) else { return }

        if toolName == "generate_image" || toolName.localizedCaseInsensitiveContains("screenshot") {
            if let path = parsed?["path"]?.stringValue, !path.isEmpty, let botId = fallbackBotId {
                append(DeliverableItem.fromBotMedia(botId: botId, path: path, size: parsed?["size"]?.intValue))
            }
            return
        }

        if toolName == "publish_page" || toolName == "canvas_write" || toolName == "canvas_edit" {
            if let pageId = parsed?["pageId"]?.stringValue, !pageId.isEmpty {
                let title = parsed?["title"]?.stringValue ?? "网页成果"
                let version = parsed?["version"]?.intValue
                append(DeliverableItem.fromPage(id: pageId, title: title, version: version))
            }
            return
        }
    }

    private static let mediaExtensions = "png|jpe?g|gif|webp|svg|avif|mp4|webm|mov|m4v|mp3|wav|m4a|ogg|flac|aac|opus|weba|pdf|zip"
    private static let placeholderRegex = try! NSRegularExpression(
        pattern: #"YYYY|MM-DD|\bDD\b|<[^>]*>|\{[^}]*\}|\$\{?\w+|\*|\bxxx+\b|\.\.\."#,
        options: [.caseInsensitive]
    )
    private static let markdownLinkRegex = try! NSRegularExpression(
        pattern: #"!?\[[^\]]*\]\(([^)\s]+)\)"#,
        options: []
    )
    private static let inlineMediaRegex = try! NSRegularExpression(
        pattern: #"`([^`\n]+?\.(?:"# + mediaExtensions + #"|md|markdown))`|((?:~|\.{0,2})?/[^\s`'"()<>（）【】，。；、]+?\.(?:"# + mediaExtensions + #"))(?=[\s`'"()<>（）【】，。；、:：]|$)"#,
        options: [.caseInsensitive]
    )

    static func findReferencedMediaPaths(in text: String) -> [String] {
        var results: [String] = []
        var seen = Set<String>()
        let nsText = text as NSString
        let fullRange = NSRange(location: 0, length: nsText.length)

        func accept(_ candidate: String) {
            let trimmed = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return }
            let lower = trimmed.lowercased()
            if lower.hasPrefix("http://") || lower.hasPrefix("https://") || lower.hasPrefix("mailto:") || lower.hasPrefix("data:") || lower.hasPrefix("#") {
                return
            }
            let ns = trimmed as NSString
            if placeholderRegex.firstMatch(in: trimmed, range: NSRange(location: 0, length: ns.length)) != nil {
                return
            }
            if seen.insert(trimmed).inserted {
                results.append(trimmed)
            }
        }

        // Markdown links/images pointing to local files
        for match in markdownLinkRegex.matches(in: text, range: fullRange) {
            let targetRange = match.range(at: 1)
            guard targetRange.location != NSNotFound else { continue }
            var raw = nsText.substring(with: targetRange)
            if raw.hasPrefix("<") && raw.hasSuffix(">") && raw.count > 2 {
                raw = String(raw.dropFirst().dropLast())
            }
            let kind = MediaKind.classify(name: raw)
            if kind != .file || raw.lowercased().hasSuffix(".zip") {
                accept(raw)
            }
        }

        // Backticked or bare absolute media paths
        for match in inlineMediaRegex.matches(in: text, range: fullRange) {
            for group in [1, 2] {
                let r = match.range(at: group)
                if r.location != NSNotFound {
                    accept(nsText.substring(with: r))
                    break
                }
            }
        }

        return results
    }
}
