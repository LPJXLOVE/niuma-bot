import Foundation

struct AuthState: Decodable {
    let needsSetup: Bool
    let user: User?
    let team: Team?
    let teams: [Team]?

    struct User: Decodable { let email: String }
}

struct Team: Decodable, Identifiable {
    let id: String
    let name: String
}

struct Bot: Decodable, Identifiable {
    let id: String
    let name: String
    let avatar: String?
    let engine: String?
    let preview: String?
    let lastConversationId: String?
    let busy: Bool?
    let waiting: Bool?
}

struct ConversationSummary: Decodable, Identifiable {
    let id: String
    let title: String
    let preview: String?
    let busy: Bool?
    let active: Bool?
}

struct BotHistoryRoute: Hashable {
    let id: String
    let name: String
    let avatar: String?
}

struct ChatRoute: Hashable {
    let title: String
    var conversationID: String?
    var botID: String?
    var botAvatar: String? = nil
    var botName: String? = nil
    var noticeID: String? = nil
}

struct Attachment: Codable, Identifiable, Hashable, Sendable {
    let id: String
    let name: String
    let mediaType: String
    let size: Int
}

struct Conversation: Decodable {
    let id: String?
    let botId: String?
    let title: String
    let messages: [Message]
    let displayTurns: [ServerDisplayTurn]?
    let pendingApprovals: [Approval]
    let userForms: [UserForm]?
    let secretRequests: [SecretRequest]?
    let followups: [Followup]?
    let activeRun: ActiveRun?
    let groupMembers: [Bot]?
}

struct ServerDisplayTurn: Decodable {
    struct DeliverableDTO: Decodable {
        let id: String
        let name: String
        let kind: String
        let mediaType: String?
        let size: Int?
        let summary: String?
        let sourceType: String
        let uploadId: String?
        let botId: String?
        let path: String?
        let pageId: String?
        let version: Int?

        var asDeliverable: DeliverableItem? {
            let mediaKind = MediaKind(rawValue: kind) ?? MediaKind.classify(name: name, mediaType: mediaType)
            let source: DeliverableItem.Source
            switch sourceType {
            case "upload":
                guard let uploadId else { return nil }
                source = .upload(id: uploadId, name: name)
            case "botMedia":
                guard let botId, let path else { return nil }
                source = .botMedia(botId: botId, path: path)
            case "artifactPage":
                guard let pageId else { return nil }
                source = .artifactPage(id: pageId, title: name, version: version)
            default:
                return nil
            }
            return DeliverableItem(
                id: id,
                name: name,
                kind: mediaKind,
                mediaType: mediaType,
                size: size,
                summary: summary,
                source: source
            )
        }
    }

    struct ToolStepDTO: Decodable {
        let id: String
        let name: String
        let label: String
        let summary: String?
        let failed: Bool

        var asToolStep: ToolStep {
            ToolStep(id: id, name: name, label: label, summary: summary, failed: failed)
        }
    }

    let id: String
    let role: String
    let author: String?
    let mine: Bool
    let text: String
    let deliverables: [DeliverableDTO]?
    let toolSteps: [ToolStepDTO]?

    var asDisplayMessage: DisplayMessage {
        DisplayMessage(
            id: id,
            role: role,
            author: author,
            mine: mine,
            text: text,
            deliverables: (deliverables ?? []).compactMap(\.asDeliverable),
            toolSteps: (toolSteps ?? []).map(\.asToolStep)
        )
    }
}

struct Message: Decodable, Identifiable {
    let id: String
    let runId: String?
    let role: String
    let authorBotId: String?
    let content: Content

    struct ToolCallPart {
        let toolCallId: String
        let toolName: String
        let input: JSONValue?
    }

    struct ToolResultPart {
        let toolCallId: String
        let toolName: String
        let output: JSONValue?
    }

    struct Content: Decodable {
        let text: String
        let userAttachments: [Attachment]
        let toolCalls: [ToolCallPart]
        let toolResults: [ToolResultPart]

        private struct Part: Decodable {
            let type: String?
            let text: String?
            let image: String?
            let data: String?
            let mediaType: String?
            let toolCallId: String?
            let toolName: String?
            let input: JSONValue?
            let output: JSONValue?
        }

        private enum CodingKeys: String, CodingKey { case content }

        init(from decoder: Decoder) throws {
            if let text = try? decoder.singleValueContainer().decode(String.self) {
                self.text = text
                self.userAttachments = []
                self.toolCalls = []
                self.toolResults = []
                return
            }
            let keyed = try? decoder.container(keyedBy: CodingKeys.self)
            if let text = try? keyed?.decode(String.self, forKey: .content) {
                self.text = text
                self.userAttachments = []
                self.toolCalls = []
                self.toolResults = []
                return
            }
            let parts = (try? keyed?.decode([Part].self, forKey: .content)) ?? []
            self.text = parts
                .filter { $0.type == "text" }
                .compactMap(\.text)
                .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
                .joined(separator: "\n\n")
            self.userAttachments = parts.compactMap { part in
                let ref: String?
                if part.type == "image" {
                    ref = part.image
                } else if part.type == "file" {
                    ref = part.data
                } else {
                    ref = nil
                }
                guard let ref, let parsed = Self.parseUploadRef(ref) else { return nil }
                return Attachment(
                    id: parsed.id,
                    name: parsed.name,
                    mediaType: part.mediaType ?? "",
                    size: 0
                )
            }
            self.toolCalls = parts.compactMap { part in
                guard part.type == "tool-call", let id = part.toolCallId, let name = part.toolName else { return nil }
                return ToolCallPart(toolCallId: id, toolName: name, input: part.input)
            }
            self.toolResults = parts.compactMap { part in
                guard part.type == "tool-result", let id = part.toolCallId else { return nil }
                return ToolResultPart(toolCallId: id, toolName: part.toolName ?? "", output: part.output)
            }
        }

        private static func parseUploadRef(_ ref: String) -> (id: String, name: String)? {
            let prefix = "openbot-upload://"
            guard ref.hasPrefix(prefix) else { return nil }
            let rest = ref.dropFirst(prefix.count)
            guard let slash = rest.firstIndex(of: "/") else { return nil }
            let id = String(rest[..<slash])
            let rawName = String(rest[rest.index(after: slash)...])
            guard !id.isEmpty, !rawName.isEmpty else { return nil }
            return (id, rawName.removingPercentEncoding ?? rawName)
        }
    }
}

struct JSONValue: Decodable {
    private let value: Any

    init(_ raw: Any) {
        self.value = raw
    }

    init(from decoder: Decoder) throws {
        let box = try decoder.singleValueContainer()
        if box.decodeNil() { value = NSNull() }
        else if let result = try? box.decode(Bool.self) { value = result }
        else if let result = try? box.decode(Double.self) { value = result }
        else if let result = try? box.decode(String.self) { value = result }
        else if let result = try? box.decode([JSONValue].self) { value = result.map(\.value) }
        else { value = try box.decode([String: JSONValue].self).mapValues(\.value) }
    }

    var stringValue: String? { value as? String }
    var boolValue: Bool? { value as? Bool }
    var doubleValue: Double? { value as? Double }
    var intValue: Int? {
        if let number = value as? Int { return number }
        if let number = value as? Double { return Int(number) }
        return nil
    }
    var objectValue: [String: JSONValue]? {
        guard let dict = value as? [String: Any] else { return nil }
        return dict.mapValues(JSONValue.init)
    }
    var arrayValue: [JSONValue]? {
        guard let array = value as? [Any] else { return nil }
        return array.map(JSONValue.init)
    }

    subscript(_ key: String) -> JSONValue? {
        guard let dict = value as? [String: Any], let entry = dict[key] else { return nil }
        return JSONValue(entry)
    }

    static func parseJSONString(_ raw: String) -> JSONValue? {
        guard let data = raw.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) else {
            return nil
        }
        return JSONValue(object)
    }

    var display: String {
        if let text = value as? String { return text }
        guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.fragmentsAllowed, .prettyPrinted, .sortedKeys]) else { return "" }
        return String(decoding: data, as: UTF8.self)
    }
}

struct Approval: Decodable, Identifiable {
    let id: String
    let toolName: String
    let toolLabel: String?
    let summary: String?
    let input: JSONValue?
    let reason: String?
    let proposedRule: String?
    let proposedReplaces: String?
}

enum UserFormValue: Codable, Equatable {
    case string(String)
    case bool(Bool)
    case strings([String])

    init(from decoder: Decoder) throws {
        let single = try decoder.singleValueContainer()
        if let b = try? single.decode(Bool.self) {
            self = .bool(b)
        } else if let arr = try? single.decode([String].self) {
            self = .strings(arr)
        } else if let s = try? single.decode(String.self) {
            self = .string(s)
        } else {
            self = .string("")
        }
    }

    func encode(to encoder: Encoder) throws {
        var single = encoder.singleValueContainer()
        switch self {
        case .string(let s): try single.encode(s)
        case .bool(let b): try single.encode(b)
        case .strings(let arr): try single.encode(arr)
        }
    }
}

struct UserFormOption: Decodable, Identifiable, Hashable {
    var id: String { value }
    let label: String
    let value: String
    let description: String?
}

struct UserFormField: Decodable, Identifiable {
    let id: String
    let label: String
    let type: String
    let required: Bool?
    let hint: String?
    let options: [UserFormOption]?
    let allowOther: Bool?
    let defaultValue: UserFormValue?
}

struct UserForm: Decodable, Identifiable {
    let id: String
    let runId: String?
    let toolCallId: String?
    let title: String
    let description: String?
    let fields: [UserFormField]
    let status: String
    let values: [String: UserFormValue]?
    let expiresAt: String?
}

struct SecretRequest: Decodable, Identifiable {
    let id: String
    let runId: String?
    let toolCallId: String?
    let name: String
    let kind: String
    let title: String
    let reason: String
    let domain: String?
    let status: String
    let savedAs: String?
    let isOpRef: Bool?
    let opRefPreview: String?
}

struct InboxApproval: Decodable, Identifiable {
    let id: String
    let toolName: String
    let toolLabel: String?
    let summary: String?
    let input: JSONValue?
    let reason: String?
    let proposedRule: String?
    let proposedReplaces: String?
    let botName: String?
    let conversationId: String
    let conversationTitle: String?

    var asApproval: Approval {
        Approval(
            id: id,
            toolName: toolName,
            toolLabel: toolLabel,
            summary: summary,
            input: input,
            reason: reason,
            proposedRule: proposedRule,
            proposedReplaces: proposedReplaces
        )
    }
}

struct InboxForm: Decodable, Identifiable {
    let id: String
    let title: String
    let description: String?
    let botName: String?
    let conversationId: String
    let conversationTitle: String?
}

struct InboxReview: Decodable, Identifiable {
    let id: String
    let title: String
    let summary: String
    let path: String?
    let status: String
    let botName: String?
    let conversationId: String
    let conversationTitle: String?
}

struct InboxData: Decodable {
    let approvals: [InboxApproval]?
    let forms: [InboxForm]?
    let reviews: [InboxReview]?
}

struct ActiveRun: Decodable {
    let id: String
    let status: String
    let reason: String?
}

struct Followup: Decodable, Identifiable {
    let id: String
    let text: String
    let attachments: [Attachment]?
    let status: String
}

struct RunEvent: Decodable {
    let type: String
    let runId: String?
    let text: String?
    let status: String?
    let error: String?
    let reason: String?
    let toolName: String?
    let toolCallId: String?
    let approvalId: String?
    let input: JSONValue?
    let proposedRule: String?
    let proposedReplaces: String?
    let activeRun: ActiveRun?
    let pendingApprovals: [Approval]?
    let events: [RunEvent]?
    let followups: [Followup]?
    let items: [Followup]?
}

struct Notice: Decodable, Identifiable {
    let id: String
    let title: String
    let body: String?
    let read: Bool
    let conversationId: String?
    let botName: String?
}

struct BotDetail: Decodable, Identifiable {
    let id: String
    let name: String
    let avatar: String?
    let role: String?
    let engine: String?
    let providerId: String?
    let modelId: String?
    let approvalMode: String?
    let isPrimary: Bool?
}

struct ProviderInfo: Decodable, Identifiable {
    let id: String
    let name: String
    let models: [String]?
}

struct BotTemplate: Decodable, Identifiable {
    let id: String
    let name: String
    let avatar: String?
    let summary: String?
    let role: String?
    let engine: String?
}

struct GlobalSearchResult: Decodable {
    struct TopicHit: Decodable, Identifiable {
        let id: String
        let title: String
        let botId: String?
        let botName: String?
    }

    struct MessageHit: Decodable, Identifiable {
        var id: String { conversationId + ":" + snippet }
        let conversationId: String
        let title: String
        let botId: String?
        let botName: String?
        let snippet: String
    }

    struct ArtifactHit: Decodable, Identifiable {
        let id: String
        let kind: String
        let title: String
        let path: String?
        let botId: String?
        let botName: String?
        let conversationId: String?

        var asDeliverable: DeliverableItem? {
            if kind == "page" {
                return DeliverableItem.fromPage(id: id, title: title)
            }
            guard let botId, let path, !path.isEmpty else { return nil }
            return DeliverableItem.fromBotMedia(botId: botId, path: path)
        }
    }

    let topics: [TopicHit]?
    let messages: [MessageHit]?
    let artifacts: [ArtifactHit]?
}

struct RoutineInfo: Decodable, Identifiable {
    let id: String
    let name: String
    let triggerType: String?
    let cron: String?
    let enabled: Bool
    let lastRunAt: String?
}

struct MemoryItem: Decodable, Identifiable {
    let id: String
    let title: String?
    let content: String
    let kind: String?
    let trust: String?
}

struct GroupBoardState: Decodable {
    struct BoardTask: Decodable, Identifiable {
        let id: String
        let title: String
        let owner: String?
        let status: String
        let result: String?
    }

    struct Board: Decodable {
        let goal: String?
        let tasks: [BoardTask]?
        let notes: String?
    }

    let board: Board?
}
