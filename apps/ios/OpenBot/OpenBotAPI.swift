import Foundation
import Security

enum APIError: LocalizedError {
    case invalidAddress, invalidResponse, accessRequired, sessionExpired, keychain(OSStatus)
    case server(Int, String?)

    var errorDescription: String? {
        switch self {
        case .invalidAddress: "请输入一个 HTTPS 服务器地址。"
        case .invalidResponse: "这个地址没有返回 Niuma Bot API 响应。"
        case .accessRequired: "请先完成 Cloudflare Access 验证。"
        case .sessionExpired: "Niuma Bot 登录已过期，请重新登录。"
        case .keychain: "无法访问 iPhone 钥匙串。"
        case .server(let code, let message): message ?? "服务器返回 HTTP \(code)。"
        }
    }
}

struct ServerAddress: Equatable, Sendable {
    let url: URL

    init(_ input: String) throws {
        let text = input.trimmingCharacters(in: .whitespacesAndNewlines)
        let candidate = text.contains("://") ? text : "https://" + text
        guard let parts = URLComponents(string: candidate),
              let host = parts.host, !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
              parts.path.isEmpty || parts.path == "/",
              let url = parts.url else { throw APIError.invalidAddress }
        let scheme = parts.scheme?.lowercased()
        #if targetEnvironment(simulator)
        let loopback = scheme == "http" && ["localhost", "127.0.0.1"].contains(host)
        #else
        let loopback = false
        #endif
        guard scheme == "https" || loopback else { throw APIError.invalidAddress }
        self.url = url
    }

    var origin: String {
        let parts = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        var origin = URLComponents()
        origin.scheme = parts.scheme?.lowercased()
        origin.host = parts.host?.lowercased()
        origin.port = parts.port
        return origin.string!
    }

    func endpoint(_ path: String, query: [URLQueryItem] = []) -> URL {
        var parts = URLComponents(url: url, resolvingAgainstBaseURL: false)!
        parts.path = "/api/" + path
        parts.queryItems = query.isEmpty ? nil : query
        return parts.url!
    }
}

private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(
        _ session: URLSession, task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

struct SessionCookie: Codable, Sendable {
    let value: String
    let expiration: Date?

    init(_ cookie: HTTPCookie) {
        value = cookie.value
        expiration = cookie.expiresDate
    }

    var isValid: Bool {
        !value.isEmpty && (expiration.map { $0 > Date() } ?? true)
    }
}

private struct SessionKeychain {
    let origin: String

    private var query: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "OpenBot.MobileSession",
            kSecAttrAccount as String: origin
        ]
    }

    func read() throws -> [String: SessionCookie] {
        var result: CFTypeRef?
        var request = query
        request[kSecReturnData as String] = true
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return [:] }
        guard status == errSecSuccess, let data = result as? Data else { throw APIError.keychain(status) }
        return try JSONDecoder().decode([String: SessionCookie].self, from: data)
    }

    func write(_ cookies: [String: SessionCookie]) throws {
        let data = try JSONEncoder().encode(cookies)
        let status = SecItemUpdate(query as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if status == errSecItemNotFound {
            var item = query
            item[kSecValueData as String] = data
            item[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
            let added = SecItemAdd(item as CFDictionary, nil)
            guard added == errSecSuccess else { throw APIError.keychain(added) }
        } else if status != errSecSuccess {
            throw APIError.keychain(status)
        }
    }
}

final class OpenBotAPI: Sendable {
    static let accessCookie = "CF_Authorization"
    static let appCookie = "ob_session"

    let address: ServerAddress
    private let session: URLSession
    private var keychain: SessionKeychain { SessionKeychain(origin: address.origin) }

    init(address: ServerAddress) {
        self.address = address
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = 60
        config.timeoutIntervalForResource = 6 * 60 * 60
        session = URLSession(configuration: config, delegate: NoRedirects(), delegateQueue: nil)
    }

    func get<T: Decodable>(_ path: String, query: [URLQueryItem] = []) async throws -> T {
        try await perform(request(path, query: query))
    }

    func post<T: Decodable>(_ path: String, _ body: some Encodable) async throws -> T {
        var request = try request(path)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(body)
        return try await perform(request)
    }

    func patch<T: Decodable>(_ path: String, _ body: some Encodable) async throws -> T {
        var request = try request(path)
        request.httpMethod = "PATCH"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(body)
        return try await perform(request)
    }

    func delete<T: Decodable>(_ path: String) async throws -> T {
        var request = try request(path)
        request.httpMethod = "DELETE"
        return try await perform(request)
    }

    func upload(filename: String, data: Data, mediaType: String) async throws -> Attachment {
        let boundary = "OpenBot-\(UUID().uuidString)"
        var request = try request("uploads")
        request.httpMethod = "POST"
        request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 300

        let safeName = filename
            .replacingOccurrences(of: "\"", with: "_")
            .replacingOccurrences(of: "\r", with: "_")
            .replacingOccurrences(of: "\n", with: "_")
        let contentType = mediaType.isEmpty ? "application/octet-stream" : mediaType

        let tempURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("openbot-upload-\(UUID().uuidString).multipart")
        FileManager.default.createFile(atPath: tempURL.path, contents: nil)
        defer { try? FileManager.default.removeItem(at: tempURL) }

        let handle = try FileHandle(forWritingTo: tempURL)
        do {
            try handle.write(contentsOf: Data("--\(boundary)\r\n".utf8))
            try handle.write(contentsOf: Data("Content-Disposition: form-data; name=\"file\"; filename=\"\(safeName)\"\r\n".utf8))
            try handle.write(contentsOf: Data("Content-Type: \(contentType)\r\n\r\n".utf8))
            try handle.write(contentsOf: data)
            try handle.write(contentsOf: Data("\r\n--\(boundary)--\r\n".utf8))
            try handle.close()
        } catch {
            try? handle.close()
            throw error
        }

        let (responseData, response) = try await session.upload(for: request, fromFile: tempURL)
        try validate(response, expected: "application/json", data: responseData)
        let uploaded = try JSONDecoder().decode([Attachment].self, from: responseData)
        guard let first = uploaded.first else { throw APIError.invalidResponse }
        return first
    }

    func fetchMediaData(path: String, query: [URLQueryItem] = []) async throws -> (Data, String?) {
        var req = try request(path, query: query, accept: "*/*")
        req.timeoutInterval = 120
        let (data, response) = try await session.data(for: req)
        try validate(response, expected: nil, data: data)
        let mime = (response as? HTTPURLResponse)?.mimeType
        return (data, mime)
    }

    func downloadMedia(path: String, query: [URLQueryItem] = [], suggestedName: String) async throws -> URL {
        let endpoint = address.endpoint(path, query: query)
        let cacheDir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("OpenBotMedia", isDirectory: true)
            .appendingPathComponent(Self.stableHash(endpoint.absoluteString), isDirectory: true)
        let safeFileName = Self.sanitizeFilename(suggestedName)
        let destination = cacheDir.appendingPathComponent(safeFileName)
        if FileManager.default.fileExists(atPath: destination.path) {
            return destination
        }

        var req = try request(path, query: query, accept: "*/*")
        req.timeoutInterval = 300
        let (tempURL, response) = try await session.download(for: req)
        let http = response as? HTTPURLResponse
        let status = http?.statusCode ?? 0
        if !(200..<300).contains(status) {
            let errorData = try? Data(contentsOf: tempURL)
            try? FileManager.default.removeItem(at: tempURL)
            try validate(response, expected: nil, data: errorData)
        } else {
            try validate(response, expected: nil)
        }

        try FileManager.default.createDirectory(at: cacheDir, withIntermediateDirectories: true)
        if FileManager.default.fileExists(atPath: destination.path) {
            try FileManager.default.removeItem(at: destination)
        }
        try FileManager.default.moveItem(at: tempURL, to: destination)
        return destination
    }

    func cookieHeader() throws -> String? {
        let cookies = try keychain.read()
        let values = cookies.filter { $0.value.isValid }.map { "\($0.key)=\($0.value.value)" }
        return values.isEmpty ? nil : values.joined(separator: "; ")
    }

    func httpCookiesForOrigin() throws -> [HTTPCookie] {
        guard let host = address.url.host else { return [] }
        let secure = address.url.scheme?.lowercased() == "https"
        let cookies = try keychain.read()
        return cookies.compactMap { name, entry in
            guard entry.isValid else { return nil }
            var props: [HTTPCookiePropertyKey: Any] = [
                .domain: host,
                .path: "/",
                .name: name,
                .value: entry.value
            ]
            if secure { props[.secure] = "TRUE" }
            if let expiration = entry.expiration { props[.expires] = expiration }
            return HTTPCookie(properties: props)
        }
    }

    func stream(_ path: String, onEvent: @MainActor (RunEvent) async throws -> Void) async throws {
        var request = try request(path)
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        let (bytes, response) = try await session.bytes(for: request)
        try validate(response, expected: "text/event-stream")
        let decoder = JSONDecoder()
        for try await line in bytes.lines {
            try Task.checkCancellation()
            // OpenBot sends a complete JSON event on each SSE data line.
            guard line.hasPrefix("data:") else { continue }
            let payload = line.dropFirst(5).drop(while: { $0 == " " })
            if let event = try? decoder.decode(RunEvent.self, from: Data(payload.utf8)) {
                try await onEvent(event)
            }
        }
    }

    @MainActor
    func acceptAccessCookie(_ cookie: SessionCookie) throws {
        var cookies = try keychain.read()
        cookies[Self.accessCookie] = cookie
        try keychain.write(cookies)
    }

    @MainActor
    func clearAppSession() throws {
        var cookies = try keychain.read()
        cookies.removeValue(forKey: Self.appCookie)
        try keychain.write(cookies)
    }

    private func request(_ path: String, query: [URLQueryItem] = [], accept: String = "application/json") throws -> URLRequest {
        var request = URLRequest(url: address.endpoint(path, query: query))
        request.setValue(accept, forHTTPHeaderField: "Accept")
        if let header = try cookieHeader() {
            request.setValue(header, forHTTPHeaderField: "Cookie")
        }
        return request
    }

    private func perform<T: Decodable>(_ request: URLRequest) async throws -> T {
        let (data, response) = try await session.data(for: request)
        try validate(response, expected: "application/json", data: data, login: request.url?.path == "/api/auth/login")
        let result = try JSONDecoder().decode(T.self, from: data)
        if request.url?.path == "/api/auth/login", let response = response as? HTTPURLResponse,
           let header = response.value(forHTTPHeaderField: "Set-Cookie"),
           let cookie = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": header], for: address.url)
               .first(where: { $0.name == Self.appCookie }) {
            var cookies = try keychain.read()
            cookies[Self.appCookie] = SessionCookie(cookie)
            try keychain.write(cookies)
        }
        return result
    }

    private func validate(_ response: URLResponse, expected: String?, data: Data? = nil, login: Bool = false) throws {
        guard let http = response as? HTTPURLResponse else { throw APIError.invalidResponse }
        let location = http.value(forHTTPHeaderField: "Location")?.lowercased() ?? ""
        if location.contains("/cdn-cgi/access/") || http.value(forHTTPHeaderField: "Cf-Mitigated") == "challenge" {
            throw APIError.accessRequired
        }
        if http.statusCode == 401 && !login { throw APIError.sessionExpired }
        guard (200..<300).contains(http.statusCode) else {
            struct Failure: Decodable { let error: String? }
            let error = data.flatMap { try? JSONDecoder().decode(Failure.self, from: $0) }
            throw APIError.server(http.statusCode, error?.error)
        }
        if let expected, http.mimeType != expected { throw APIError.invalidResponse }
    }

    private static func stableHash(_ input: String) -> String {
        var hash: UInt64 = 14695981039346656037
        for byte in input.utf8 {
            hash ^= UInt64(byte)
            hash &*= 1099511628211
        }
        return String(hash, radix: 16)
    }

    private static func sanitizeFilename(_ name: String) -> String {
        let clean = name
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "\\", with: "_")
            .replacingOccurrences(of: "\0", with: "_")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return clean.isEmpty ? "file" : String(clean.prefix(160))
    }
}

struct OK: Decodable { let ok: Bool }
struct EmptyBody: Encodable {}
struct Credentials: Encodable {
    let email: String
    let password: String
}
struct TeamChoice: Encodable { let teamId: String }
struct MessageRequest: Encodable {
    let conversationId: String?
    let botId: String?
    let text: String
    let attachments: [Attachment]?
}
struct MessageResponse: Decodable { let conversationId: String }
struct ApprovalDecision: Encodable { let decision: String }
struct ReadNotices: Encodable { let ids: [String] }
struct TitleUpdate: Encodable { let title: String }
struct ReviewDecision: Encodable {
    let decision: String
    let feedback: String
}
struct UserFormSubmission: Encodable {
    let values: [String: UserFormValue]
}
struct SecretSubmission: Encodable {
    let username: String?
    let password: String?
    let value: String?
}
struct CreateGroupRequest: Encodable {
    let title: String
    let botIds: [String]
}
struct RegenerateResponse: Decodable {
    let runId: String?
}
struct CreateBotRequest: Encodable {
    let name: String
    let avatar: String?
    let role: String
    let engine: String
    let providerId: String?
    let modelId: String?
    let approvalMode: String
}
struct UpdateBotRequest: Encodable {
    let name: String
    let avatar: String?
    let role: String
    let providerId: String?
    let modelId: String?
    let approvalMode: String
}
struct ImportTemplateRequest: Encodable {
    let templateId: String
    let providerId: String?
    let modelId: String?
}
struct ImportTemplateResponse: Decodable {
    let bot: BotDetail?
}
struct RoutineToggleRequest: Encodable {
    let enabled: Bool
}
struct CreateMemoryRequest: Encodable {
    let content: String
}
struct MobilePushRegisterRequest: Encodable {
    let platform: String
    let token: String
    let environment: String
}
