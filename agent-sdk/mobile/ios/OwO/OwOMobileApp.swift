import OSLog
import SwiftUI

@main
@MainActor
struct OwOMobileApp: App {
    var body: some Scene {
        WindowGroup { HomeView() }
    }
}

@MainActor
private struct HomeView: View {
    @StateObject private var model = Workbench()
    @Environment(\.scenePhase) private var scenePhase
    @State private var email = ""
    @State private var password = ""
    @State private var confirmSignOut = false
    @FocusState private var composing: Bool

    var body: some View {
        NavigationStack {
            Group {
                switch model.page {
                case .signIn: login
                case .devices: devices
                case .pairing: pairing
                case .threads: threads
                case .conversation: conversation
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if model.page != .signIn && model.page != .devices {
                    ToolbarItem(placement: .topBarLeading) {
                        Button(model.page == .conversation ? "会话" : "电脑") {
                            if model.page == .conversation { model.showThreads() }
                            else { model.showDevices() }
                        }
                    }
                }
                if model.page == .devices {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("退出") { confirmSignOut = true }
                            .accessibilityLabel("退出登录")
                    }
                }
                if model.page == .threads {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("新任务") { model.open() }
                    }
                }
            }
        }
        .tint(.teal)
        .confirmationDialog("退出 OwO 账号？", isPresented: $confirmSignOut, titleVisibility: .visible) {
            Button("退出登录", role: .destructive) { email = ""; model.signOut() }
            Button("取消", role: .cancel) {}
        } message: {
            Text("本机将清除登录信息和会话内容。")
        }
        .task {
            model.restore()
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
                if scenePhase == .active { model.refresh() }
            }
        }
    }

    private var title: String {
        switch model.page {
        case .signIn, .devices: "OwO"
        case .pairing: model.computer
        case .threads: "会话"
        case .conversation: model.threadTitle
        }
    }

    private var login: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 15) {
                Text("OwO")
                    .font(.system(size: 42, weight: .heavy, design: .rounded))
                    .foregroundStyle(.teal)
                    .accessibilityHidden(true)
                Text("登录 OwO").font(.largeTitle.bold())
                Text("用你在电脑上使用的 OwO 账号登录。").foregroundStyle(.secondary)
                TextField("邮箱", text: $email)
                    .textContentType(.username)
                    .keyboardType(.emailAddress)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .padding(13)
                    .background(.quaternary, in: RoundedRectangle(cornerRadius: 14))
                SecureField("密码", text: $password)
                    .textContentType(.password)
                    .padding(13)
                    .background(.quaternary, in: RoundedRectangle(cornerRadius: 14))
                Button {
                    let entered = password
                    password = ""
                    model.signIn(email: email, password: entered)
                } label: {
                    Text("登录").frame(maxWidth: .infinity, minHeight: 35)
                }
                .buttonStyle(.borderedProminent)
                .disabled(model.busy)
                notice
            }
            .padding(24)
            .frame(maxWidth: 480)
            .frame(maxWidth: .infinity)
        }
        .scrollDismissesKeyboard(.interactively)
        .task(id: scenePhase) {
            #if DEBUG
            if scenePhase == .active {
                Logger(subsystem: "homes.dafeiyu.owo.mobile.preflight", category: "ui")
                    .notice("OwO native sign-in visible")
            }
            #endif
        }
    }

    private var devices: some View {
        List {
            Section {
                if model.computers.isEmpty {
                    ContentUnavailableView("还没有可用电脑", systemImage: "desktopcomputer",
                        description: Text("在电脑设置中开启「手机控制」，两端连接同一个 Tailscale 私网。"))
                }
                ForEach(model.computers) { device in
                    Button { model.select(device) } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(device.name).font(.headline)
                            Text(device.online ? "在线 · 点击连接" : "离线")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                        .frame(minHeight: 44, alignment: .leading)
                    }
                    .disabled(!device.online)
                }
            } header: { Text(model.email) }
            notice
        }
        .refreshable { model.refresh() }
    }

    private var pairing: some View {
        VStack(spacing: 12) {
            switch model.pairing {
            case "pending":
                ContentUnavailableView("请在电脑上确认", systemImage: "checkmark.shield",
                    description: Text("在 OwO 的「设置 → 手机控制」中允许此设备。"))
            case "connecting":
                ProgressView("正在连接电脑…")
            default:
                ContentUnavailableView(model.pairing == "denied" ? "电脑未允许连接" : "暂时无法连接",
                    systemImage: "desktopcomputer.trianglebadge.exclamationmark",
                    description: Text("检查手机控制和 Tailscale 私网后重试。"))
                Button("重新连接") { model.requestPair() }
                    .buttonStyle(.borderedProminent)
                    .disabled(model.busy)
            }
            notice
        }.padding()
    }

    private var threads: some View {
        List {
            Section {
                if model.sessions.isEmpty {
                    ContentUnavailableView("还没有会话", systemImage: "bubble.left",
                        description: Text("点「新任务」，让电脑开始工作。"))
                }
                ForEach(model.sessions) { thread in
                    Button { model.open(thread) } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(thread.title).font(.headline).foregroundStyle(.primary)
                            Text(Workbench.taskStatus(thread.status)).font(.caption).foregroundStyle(.secondary)
                        }
                        .frame(minHeight: 44, alignment: .leading)
                    }
                }
                if model.nextCursor != nil {
                    Button("加载较早会话") { model.loadThreads(more: true) }
                }
            } header: { Text(model.computer + " · " + (model.workspace?.name ?? "")) }
            notice
        }
        .refreshable { model.loadThreads() }
    }

    private var conversation: some View {
        VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 4) {
                Text(model.computer + " · " + (model.workspace?.name ?? ""))
                    .font(.caption).foregroundStyle(.secondary)
                notice
            }
            .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 16)
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 10) {
                        if model.messages.isEmpty {
                            ContentUnavailableView(model.threadID.isEmpty ? "开始一项任务" : "等待工作进度",
                                systemImage: "bubble.left")
                        }
                        ForEach(model.messages) { message in messageRow(message) }
                        Color.clear.frame(height: 1).id("end")
                    }
                    .padding()
                }
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: model.messages.last?.id) { _, _ in
                    withAnimation(.easeOut(duration: 0.18)) { proxy.scrollTo("end", anchor: .bottom) }
                }
            }
        }
        .safeAreaInset(edge: .bottom) {
            HStack(alignment: .bottom, spacing: 10) {
                TextField(model.threadID.isEmpty ? "描述要交给电脑的任务" : "补充要求",
                          text: $model.draft, axis: .vertical)
                    .lineLimit(1...6)
                    .padding(12)
                    .background(.quaternary, in: RoundedRectangle(cornerRadius: 18))
                    .focused($composing)
                    .disabled(model.retrying)
                    .onChange(of: model.draft) { _, value in
                        if value.count > 16_000 { model.draft = String(value.prefix(16_000)) }
                    }
                Button {
                    composing = false
                    model.send()
                } label: {
                    Text(model.retrying ? "重试" : "发送").frame(minHeight: 34)
                }
                .buttonStyle(.borderedProminent)
                .disabled(!model.canSend)
            }
            .padding(.horizontal, 12).padding(.vertical, 8).background(.regularMaterial)
        }
    }

    private func messageRow(_ message: MobileAPI.Message) -> some View {
        let own = message.role == "user"
        return VStack(alignment: .leading, spacing: 4) {
            if message.kind == "text" {
                Text(own ? "你" : message.author ?? "OwO").font(.caption.bold()).foregroundStyle(.secondary)
                Text(message.text ?? "").textSelection(.enabled)
            } else if message.kind == "approval" {
                Text(message.state == "pending" ? "需要在电脑上确认" : "审批已处理")
                    .font(.caption.bold()).foregroundStyle(.orange)
                Text(message.title ?? "").font(.headline)
                if let detail = message.detail { Text(detail).foregroundStyle(.secondary) }
            } else { Text(message.label ?? "").font(.caption).foregroundStyle(.secondary) }
        }
        .padding(12)
        .background(own ? Color.teal.opacity(0.12) : Color(uiColor: .secondarySystemGroupedBackground),
                    in: RoundedRectangle(cornerRadius: 16))
        .frame(maxWidth: .infinity, alignment: own ? .trailing : .leading)
    }

    @ViewBuilder private var notice: some View {
        if !model.notice.isEmpty {
            Text(model.notice)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .accessibilityAddTraits(.updatesFrequently)
        }
    }
}
