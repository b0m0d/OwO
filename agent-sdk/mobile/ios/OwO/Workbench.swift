import SwiftUI

@MainActor
final class Workbench: ObservableObject {
    enum Page: Equatable { case signIn, devices, pairing, threads, conversation }
    private typealias API = MobileAPI

    @Published private(set) var page = Page.signIn
    @Published private(set) var email = ""
    @Published private(set) var computers: [MobileAPI.Device] = []
    @Published private(set) var sessions: [MobileAPI.Thread] = []
    @Published private(set) var messages: [MobileAPI.Message] = []
    @Published private(set) var computer = ""
    @Published private(set) var workspace: MobileAPI.Workspace?
    @Published private(set) var notice = ""
    @Published private(set) var pairing = ""
    @Published private(set) var threadTitle = ""
    @Published private(set) var threadID = ""
    @Published private(set) var nextCursor: String?
    @Published private(set) var online = false
    @Published private(set) var busy = false
    @Published var draft = ""

    private let api = MobileAPI()
    private var token: String?
    private var link: DesktopLink?
    private var generation = 0
    private var lastSync: Date?
    private var paged = false
    private var retryBody: Data?
    private var retryThread: String?
    private var drafts: [String: String] = [:]
    private var deviceNotice = ""

    var retrying: Bool { retryThread == threadID && retryBody != nil }
    var canSend: Bool {
        online && !busy && (retrying || (retryBody == nil && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
    }

    func restore() {
        guard token == nil, let saved = Vault.load() else { return }
        perform({ try await self.api.account("/session", token: saved) }) { (session: API.Session) in
            self.signedIn(session.email, token: saved)
        }
    }

    func signIn(email: String, password: String) {
        let cleaned = email.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty, !password.isEmpty else { notice = "请输入邮箱和密码。"; return }
        notice = "正在登录…"
        perform({
            let result: API.Session = try await self.api.account("/login", method: "POST",
                                                                  body: API.json(["email": cleaned, "password": password]))
            guard let token = result.token, API.tokenValid(token) else { throw URLError(.badServerResponse) }
            do { try Vault.save(token) }
            catch {
                let _: API.Done? = try? await self.api.account("/session", token: token, method: "DELETE")
                throw error
            }
            return (result.email, token)
        }) { result in
            self.signedIn(result.0, token: result.1)
        }
    }

    private func signedIn(_ email: String, token: String) {
        self.email = email
        self.token = token
        showDevices()
    }

    func signOut() {
        let previous = token
        clearLogin()
        let version = generation
        Task {
            guard let previous else { return }
            do {
                let _: API.Done = try await api.account("/session", token: previous, method: "DELETE")
            } catch {
                if generation == version { notice = "已退出本机。账号服务暂不可达，可在电脑设置撤销设备。" }
            }
        }
    }

    private func clearLogin() {
        Vault.clear()
        token = nil
        email = ""
        computers = []
        resetDesktop()
        move(to: .signIn)
    }

    private func resetDesktop() {
        link = nil
        computer = ""
        workspace = nil
        pairing = ""
        threadID = ""
        threadTitle = ""
        nextCursor = nil
        sessions = []
        messages = []
        draft = ""
        drafts = [:]
        retryBody = nil
        retryThread = nil
        online = false
        lastSync = nil
    }

    private func move(to next: Page) {
        generation += 1
        busy = false
        notice = ""
        page = next
    }

    func showDevices(notice: String = "") {
        resetDesktop()
        deviceNotice = notice
        move(to: .devices)
        self.notice = notice
        loadDevices()
    }

    private func loadDevices() {
        guard let token else { return }
        perform({ try await self.api.account("/devices", token: token) }) { (result: API.Devices) in
            self.computers = result.devices
            self.notice = self.deviceNotice
        }
    }

    func select(_ device: MobileAPI.Device) {
        guard device.online, UUID(uuidString: device.id) != nil, let token else { return }
        computer = device.name
        link = DesktopLink(api: api, id: device.id, accountToken: token)
        pairing = "connecting"
        move(to: .pairing)
        requestPair()
    }

    func requestPair() {
        refreshPair(send: true)
    }

    private func refreshPair(send: Bool) {
        guard let link else { return }
        perform({
            let result: API.Approval = try await link.get("/connect", method: send ? "POST" : "GET",
                                                          body: send ? API.json(["platform": "ios"]) : nil)
            let boot: API.Bootstrap? = result.status == "ready" ? try await link.get("/bootstrap") : nil
            return (result.status, boot)
        }, apply: { result in
            self.pairing = result.0
            if let boot = result.1 {
                self.workspace = boot.workspace
                self.synced()
                self.showThreads()
            }
        }, fail: { error in
            self.pairing = "retry"
            self.failed(error)
        })
    }

    func showThreads() {
        drafts[threadID] = draft
        sessions = []
        paged = false
        nextCursor = nil
        move(to: .threads)
        loadThreads()
    }

    func loadThreads(more: Bool = false) {
        guard let link else { return }
        let cursor = more ? nextCursor ?? "" : ""
        if more && UUID(uuidString: cursor) == nil { return }
        let route = "/threads" + (cursor.isEmpty ? "" : "?cursor=" + cursor)
        perform({ try await link.get(route) }) { (result: API.Threads) in
            self.sessions = more ? self.sessions + result.threads : result.threads
            self.nextCursor = result.next_cursor
            self.paged = more
            self.synced()
            self.notice = ""
        }
    }

    func open(_ thread: MobileAPI.Thread? = nil) {
        threadID = thread?.thread_id ?? ""
        draft = drafts[threadID] ?? ""
        threadTitle = thread?.title ?? "新任务"
        messages = []
        move(to: .conversation)
        readThread()
    }

    private func readThread() {
        guard let link, UUID(uuidString: threadID) != nil else { return }
        let route = "/threads/" + threadID
        perform({ try await link.get(route) }) { (result: API.Snapshot) in
            self.synced()
            self.threadTitle = result.title
            self.messages = result.messages
            self.notice = Self.taskStatus(result.status) + (self.retrying ? " · 有一条消息待确认送达" : "")
        }
    }

    func send() {
        guard canSend, let link, let workspace else { return }
        let target = threadID
        if retryBody == nil {
            var command: [String: Any] = [
                "workspace_id": workspace.id, "command_id": UUID().uuidString.lowercased(),
                "type": target.isEmpty ? "start" : "follow_up",
                "payload": ["text": draft.trimmingCharacters(in: .whitespacesAndNewlines)]
            ]
            if !target.isEmpty { command["thread_id"] = target }
            retryBody = try? API.json(command)
            retryThread = target
        }
        guard let body = retryBody else { return }
        notice = "正在确认送达…"
        perform({
            let receipt: API.Receipt = try await link.get("/commands", method: "POST", body: body)
            guard ["queued", "accepted"].contains(receipt.status),
                  UUID(uuidString: receipt.thread_id) != nil else { throw URLError(.badServerResponse) }
            return receipt
        }, apply: { receipt in
            self.drafts.removeValue(forKey: target)
            self.draft = ""
            self.retryBody = nil
            self.retryThread = nil
            self.threadID = receipt.thread_id
            self.notice = "电脑已接收，正在同步…"
            self.readThread()
        }, fail: { error in
            if let http = error as? APIError, (400..<500).contains(http.status),
               http.status != 408, http.status != 429 {
                self.retryBody = nil
                self.retryThread = nil
                self.failed(error)
            } else {
                self.notice = "暂未确认送达。重试将沿用同一条发送记录。"
            }
        })
    }

    func refresh() {
        switch page {
        case .devices: loadDevices()
        case .pairing: if pairing == "pending" { refreshPair(send: false) }
        case .threads: if !paged { loadThreads() }
        case .conversation:
            if threadID.isEmpty, let link, !online {
                perform({ try await link.get("/bootstrap") }) { (_: API.Bootstrap) in
                    self.synced()
                    self.notice = "电脑在线"
                }
            } else { readThread() }
        default: break
        }
    }

    private func synced() {
        online = true
        lastSync = Date()
    }

    private func perform<T>(_ action: @escaping () async throws -> T, apply: @escaping (T) -> Void,
                            fail: ((Error) -> Void)? = nil) {
        guard !busy else { return }
        let version = generation
        busy = true
        Task {
            do {
                let result = try await action()
                guard version == generation else { return }
                busy = false
                apply(result)
            } catch {
                guard version == generation else { return }
                busy = false
                if let fail { fail(error) } else { failed(error) }
            }
        }
    }

    private func failed(_ error: Error) {
        if let http = error as? APIError {
            if http.status == 401 && http.code != "invalid_login" {
                if http.account {
                    clearLogin()
                    notice = "登录已失效，请重新登录。"
                } else { showDevices(notice: "设备授权已失效。重新连接后在电脑上确认。") }
                return
            }
            if http.code == "invalid_login" { notice = "邮箱或密码有误。"; return }
            if http.code == "not_found" { notice = "OwO 手机版服务暂未开放。"; return }
            if http.status == 429 { notice = "请求过于频繁，请稍后再试。"; return }
        }
        if link != nil {
            online = false
            notice = "电脑暂不可达。请检查 OwO 和 Tailscale 私网连接。"
            if let lastSync { notice += "\n上次同步 " + lastSync.formatted(date: .omitted, time: .shortened) }
        } else { notice = "暂时无法连接 OwO 账号服务。" }
    }

    static func taskStatus(_ status: String) -> String {
        switch status {
        case "approval": "在电脑上待确认"
        case "running": "进行中"
        case "completed": "已完成"
        case "failed": "执行失败"
        case "stopped": "已停止"
        case "interrupted": "已中断"
        default: "等待进度"
        }
    }
}
