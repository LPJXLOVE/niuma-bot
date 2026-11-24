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

struct ChatRoute: Hashable {
    let title: String
    var conversationID: String?
    var botID: String?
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
    let pendingApprovals: [Approval]
    let followups: [Followup]?
    let activeRun: ActiveRun?
    let groupMembers: [Bot]?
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
    let input: JSONValue?
    let reason: String?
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
