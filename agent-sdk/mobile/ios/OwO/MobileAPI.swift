import Foundation
import Security

struct APIError: Error {
    let status: Int
    let code: String
    let account: Bool
}

private final class SameOriginSession: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

struct MobileAPI {
    struct Session: Decodable { let email: String; let token: String? }
    struct Device: Decodable, Identifiable {
        let id: String
        let name: String
        let online: Bool
        let last_seen_at: Double?
    }
    struct Devices: Decodable { let devices: [Device] }
    struct Access: Decodable { let origin: String; let access: String }
    struct Approval: Decodable { let status: String }
    struct Workspace: Decodable { let id: String; let name: String }
    struct Bootstrap: Decodable { let workspace: Workspace }
    struct Thread: Decodable, Identifiable {
        let thread_id: String
        let title: String
        let status: String
        var id: String { thread_id }
    }
    struct Threads: Decodable { let threads: [Thread]; let next_cursor: String? }
    struct Snapshot: Decodable { let title: String; let status: String; let messages: [Message] }
    struct Message: Decodable, Identifiable {
        let id: String
        let kind: String
        let role: String?
        let author: String?
        let text: String?
        let title: String?
        let detail: String?
        let label: String?
        let state: String?
    }
    struct Receipt: Decodable { let thread_id: String; let status: String }
    struct Done: Decodable { let ok: Bool }
    private struct Problem: Decodable { let error: String }

    static var localQA: Bool {
        #if DEBUG
        ProcessInfo.processInfo.environment["OWO_MOBILE_QA"] == "1"
        #else
        false
        #endif
    }

    private var origin: String { Self.localQA ? "http://127.0.0.1:18790" : "https://owo.dafeiyu.homes" }
    private static let transport: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForRequest = 9
        config.timeoutIntervalForResource = 14
        return URLSession(configuration: config, delegate: SameOriginSession(), delegateQueue: nil)
    }()

    static func tokenValid(_ token: String) -> Bool {
        token.range(of: "^[A-Za-z0-9_-]{43}$", options: .regularExpression) != nil
    }

    static func json(_ values: [String: Any]) throws -> Data {
        try JSONSerialization.data(withJSONObject: values, options: .sortedKeys)
    }

    func account<T: Decodable>(_ path: String, token: String? = nil, method: String = "GET", body: Data? = nil) async throws -> T {
        try await request(origin + "/account/api/mobile" + path, method, token, body, account: true)
    }

    func desktop<T: Decodable>(_ path: String, access: Access, method: String = "GET", body: Data? = nil) async throws -> T {
        let tailnet = access.origin.range(of: #"^https://[a-z0-9-]+(?:\.[a-z0-9-]+)+\.ts\.net:8443$"#,
                                           options: .regularExpression) != nil
        let loopback = Self.localQA && access.origin.range(of: #"^http://127\.0\.0\.1:[0-9]{1,5}$"#,
                                                            options: .regularExpression) != nil
        guard (tailnet || loopback), Self.tokenValid(access.access) else { throw URLError(.badURL) }
        return try await request(access.origin + "/mobile/api/v1/native" + path, method, access.access, body, account: false)
    }

    private func request<T: Decodable>(_ url: String, _ method: String, _ token: String?, _ body: Data?, account: Bool) async throws -> T {
        guard let url = URL(string: url) else { throw URLError(.badURL) }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpMethod = method
        request.httpShouldHandleCookies = false
        request.httpBody = body
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if body != nil { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        if let token { request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization") }
        let (data, response) = try await Self.transport.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        if !(200..<300).contains(http.statusCode) {
            let code = (try? JSONDecoder().decode(Problem.self, from: data))?.error ?? ""
            throw APIError(status: http.statusCode, code: code, account: account)
        }
        guard data.count <= 2_097_152 else { throw URLError(.dataLengthExceedsMaximum) }
        return try JSONDecoder().decode(T.self, from: data)
    }
}

actor DesktopLink {
    private let api: MobileAPI
    private let id: String
    private let accountToken: String
    private var access: MobileAPI.Access?

    init(api: MobileAPI, id: String, accountToken: String) {
        self.api = api
        self.id = id
        self.accountToken = accountToken
    }

    private func renew() async throws -> MobileAPI.Access {
        let ticket: MobileAPI.Access = try await api.account("/access", token: accountToken, method: "POST",
                                                             body: MobileAPI.json(["id": id]))
        access = ticket
        return ticket
    }

    func get<T: Decodable>(_ path: String, method: String = "GET", body: Data? = nil) async throws -> T {
        let ticket: MobileAPI.Access
        if let access { ticket = access }
        else { ticket = try await renew() }
        do { return try await api.desktop(path, access: ticket, method: method, body: body) }
        catch let error as APIError where error.status == 409 && error.code == "native_access_expired" {
            let replacement = try await renew()
            return try await api.desktop(path, access: replacement, method: method, body: body)
        }
    }
}

enum Vault {
    private static var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: MobileAPI.localQA ? "homes.dafeiyu.owo.mobile.qa" : "homes.dafeiyu.owo.mobile",
         kSecAttrAccount as String: "account-session"]
    }

    static func load() -> String? {
        var read = query
        read[kSecReturnData as String] = true
        read[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        guard SecItemCopyMatching(read as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data,
              let token = String(data: data, encoding: .utf8), MobileAPI.tokenValid(token) else { return nil }
        return token
    }

    static func save(_ token: String) throws {
        let values = [kSecValueData as String: Data(token.utf8),
                      kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly] as [String: Any]
        var status = SecItemUpdate(query as CFDictionary, values as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(query.merging(values) { _, replacement in replacement } as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw URLError(.secureConnectionFailed) }
    }

    static func clear() {
        SecItemDelete(query as CFDictionary)
    }
}
