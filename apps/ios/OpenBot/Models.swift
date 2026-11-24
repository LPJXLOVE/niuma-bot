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

struct Conversation: Decodable {
    let title: String
    let messages: [Message]
    let pendingApprovals: [Approval]
    let followups: [Followup]?
    let activeRun: ActiveRun?
    let groupMembers: [Bot]?
}

struct Message: Decodable, Identifiable {
    let id: String
    let role: String
    let authorBotId: String?
    let content: Content

    struct Content: Decodable {
        let text: String

        private struct Part: Decodable {
            let type: String?
            let text: String?
        }
        private enum CodingKeys: String, CodingKey { case content }

        init(from decoder: Decoder) throws {
            if let text = try? decoder.singleValueContainer().decode(String.self) {
                self.text = text
                return
            }
            let keyed = try? decoder.container(keyedBy: CodingKeys.self)
            if let text = try? keyed?.decode(String.self, forKey: .content) {
                self.text = text
            } else {
                let parts = (try? keyed?.decode([Part].self, forKey: .content)) ?? []
                self.text = parts.filter { $0.type == "text" }.compactMap(\.text).joined(separator: "\n\n")
            }
        }
    }
}

struct JSONValue: Decodable {
    private let value: Any

    init(from decoder: Decoder) throws {
        let box = try decoder.singleValueContainer()
        if box.decodeNil() { value = NSNull() }
        else if let result = try? box.decode(Bool.self) { value = result }
        else if let result = try? box.decode(Double.self) { value = result }
        else if let result = try? box.decode(String.self) { value = result }
        else if let result = try? box.decode([JSONValue].self) { value = result.map(\.value) }
        else { value = try box.decode([String: JSONValue].self).mapValues(\.value) }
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
