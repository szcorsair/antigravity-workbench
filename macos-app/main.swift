import SwiftUI
import AppKit
import Foundation

// MARK: - JSON Models (Read-Only Status Payload from `node install.mjs status`)

struct StatusReport: Decodable {
    let ok: Bool
    let timestamp: String
    let node: NodeStatus
    let antigravity: AntigravityStatus
    let daemon: DaemonStatus
    let deployment: DeploymentStatus
    let liveWindow: LiveWindowStatus
}

struct NodeStatus: Decodable {
    let version: String
    let execPath: String
    let minOk: Bool
    let sqliteAvailable: Bool
}

struct HostProcess: Decodable {
    let pid: Int
    let channel: String
    let hasCdpFlag: Bool
}

struct AntigravityStatus: Decodable {
    let channel: String
    let appExists: Bool
    let appVersion: String?
    let cdpStatus: String
    let runningProcesses: [HostProcess]
    let portFile: String?
    let portFileExists: Bool
}

struct DaemonStatus: Decodable {
    let platform: String
    let label: String
    let serviceFile: String
    let installed: Bool
    let loaded: Bool
    let running: Bool
    let pid: Int?
    let state: String
    let lastExitCode: Int?
    let outLog: String
    let errLog: String
    let outTail: String
    let errTail: String
}

struct ChangedFileItem: Decodable, Identifiable {
    let file: String
    let status: String
    var id: String { "\(status):\(file)" }
}

struct DeploymentStatus: Decodable {
    let workspaceDir: String
    let targetDir: String
    let workspaceValid: Bool
    let installed: Bool
    let rollbackAvailable: Bool
    let inSync: Bool
    let changedCount: Int
    let changedFiles: [ChangedFileItem]
    let configEnabled: Bool?
    let targetIntegrityClean: Bool
    let targetModifiedCount: Int
}

struct LiveWindowStatus: Decodable {
    let reachable: Bool
    let port: Int?
    let title: String?
    let reason: String?
    let injected: Bool
    let version: String?
    let dictCount: Int
    let pillMounted: Bool
    let themeMode: String?
}

struct CommandExecResult {
    let exitCode: Int32
    let stdout: String
    let stderr: String
}

enum LogTab: String, CaseIterable, Identifiable {
    case command = "操作输出"
    case daemonOut = "守护日志"
    case daemonErr = "错误日志"
    var id: String { rawValue }
}

// MARK: - Controller (Pure Shell Calling Workspace CLI)

@MainActor
final class WorkbenchController: ObservableObject {
    private static let workspaceDefaultsKey = "AntigravityWorkbench.WorkspacePath"

    @Published var workspacePath: String
    @Published var nodePath: String?
    @Published var report: StatusReport?
    @Published var errorMessage: String?
    @Published var isRefreshing = false
    @Published var activeActionLabel: String?
    @Published var commandLog = "就绪。所有业务功能均保留在源码目录与运行目录，本控制端仅负责状态巡检与快速部署。"
    @Published var autoRefresh = true
    @Published var showLogs = false
    @Published var selectedLogTab: LogTab = .command
    @Published var lastUpdatedText = "--:--:--"

    private var timer: Timer?

    init() {
        let saved = UserDefaults.standard.string(forKey: Self.workspaceDefaultsKey)
        if let saved, FileManager.default.fileExists(atPath: (saved as NSString).appendingPathComponent("install.mjs")) {
            self.workspacePath = saved
        } else {
            self.workspacePath = (BuildConfig.defaultWorkspacePath as NSString).expandingTildeInPath
        }
        self.nodePath = Self.resolveNodeExecutable()
        startAutoRefreshTimer()
        Task {
            await refreshStatus()
        }
    }

    func startAutoRefreshTimer() {
        timer?.invalidate()
        timer = Timer.scheduledTimer(withTimeInterval: 5.0, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.autoRefresh, !self.isRefreshing, self.activeActionLabel == nil else { return }
                guard NSApplication.shared.isActive else { return }
                await self.refreshStatus()
            }
        }
    }

    func chooseWorkspaceDirectory() {
        let panel = NSOpenPanel()
        panel.title = "选择包含 install.mjs 的项目源码目录"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.directoryURL = URL(fileURLWithPath: workspacePath)
        if panel.runModal() == .OK, let url = panel.url {
            let candidate = url.path
            let scriptPath = (candidate as NSString).appendingPathComponent("install.mjs")
            if FileManager.default.fileExists(atPath: scriptPath) {
                workspacePath = candidate
                UserDefaults.standard.set(candidate, forKey: Self.workspaceDefaultsKey)
                errorMessage = nil
                Task { await refreshStatus() }
            } else {
                errorMessage = "所选目录未找到 install.mjs：\(candidate)"
            }
        }
    }

    func openInFinder(_ path: String) {
        let expanded = (path as NSString).expandingTildeInPath
        NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: expanded)
    }

    func refreshStatus() async {
        guard !isRefreshing else { return }
        if nodePath == nil {
            nodePath = Self.resolveNodeExecutable()
        }
        guard let node = nodePath else {
            errorMessage = "未找到可用的 Node.js (>= 22.13.0)，请检查 /opt/homebrew/bin/node 或系统环境。"
            return
        }
        let installScript = (workspacePath as NSString).appendingPathComponent("install.mjs")
        guard FileManager.default.fileExists(atPath: installScript) else {
            errorMessage = "源码目录不存在 install.mjs：\(workspacePath)，请点击「切换目录」重新指定。"
            return
        }

        isRefreshing = true
        defer { isRefreshing = false }

        let res = await Self.runProcess(
            executable: node,
            arguments: ["--disable-warning=ExperimentalWarning", installScript, "status"],
            cwd: workspacePath
        )
        if res.exitCode == 0, let data = res.stdout.data(using: .utf8) {
            do {
                let decoded = try JSONDecoder().decode(StatusReport.self, from: data)
                self.report = decoded
                self.errorMessage = nil
                let fmt = DateFormatter()
                fmt.dateFormat = "HH:mm:ss"
                self.lastUpdatedText = fmt.string(from: Date())
            } catch {
                self.errorMessage = "解析状态 JSON 失败：\(error.localizedDescription)"
            }
        } else {
            let detail = res.stderr.isEmpty ? res.stdout : res.stderr
            self.errorMessage = "读取状态失败（退出码 \(res.exitCode)）：\(detail.trimmingCharacters(in: .whitespacesAndNewlines))"
        }
    }

    func runDeploy() {
        Task {
            await executeCliAction(
                label: "正在同步源码并热部署…",
                subcommandArgs: ["install"]
            )
        }
    }

    func runRelaunch(force: Bool = false) {
        Task {
            let label = force ? "正在强制以 CDP 模式重启客户端…" : "正在以 CDP 模式启动/重启客户端…"
            let args = force ? ["relaunch", "--force"] : ["relaunch"]
            let res = await executeCliAction(label: label, subcommandArgs: args)
            if !force && res.exitCode == 2 && res.stdout.contains("active_conversation_detected") {
                if confirmForceRelaunch() {
                    runRelaunch(force: true)
                }
            }
        }
    }

    func runVerifyOnce() {
        Task {
            await executeCliAction(
                label: "正在向当前窗口单次重推注入…",
                subcommandArgs: ["verify"]
            )
        }
    }

    func runRollback() {
        guard confirmDialog(
            title: "确认回滚上一版？",
            message: "将使用备份的 core.prev 覆盖运行目录，并立即恢复当前窗口至上一版注入状态。",
            confirmTitle: "确认回滚"
        ) else { return }

        Task {
            await executeCliAction(
                label: "正在回滚至上一版…",
                subcommandArgs: ["rollback"]
            )
        }
    }

    func runUninstall() {
        guard confirmDialog(
            title: "停用后台守护并还原原生界面？",
            message: "将停止 LaunchAgent 自启服务并移除当前窗口注入（恢复官方英文无主题状态）。user/config.json 个性化配置会保留，随时可点「快速部署」重新启用。",
            confirmTitle: "停用并还原"
        ) else { return }

        Task {
            await executeCliAction(
                label: "正在停用守护并还原原生界面…",
                subcommandArgs: ["uninstall"]
            )
        }
    }

    @discardableResult
    private func executeCliAction(label: String, subcommandArgs: [String]) async -> CommandExecResult {
        if nodePath == nil {
            nodePath = Self.resolveNodeExecutable()
        }
        guard let node = nodePath else {
            errorMessage = "未找到可用的 Node.js (>= 22.13.0)。"
            return CommandExecResult(exitCode: -1, stdout: "", stderr: "Node not found")
        }
        let installScript = (workspacePath as NSString).appendingPathComponent("install.mjs")
        activeActionLabel = label
        showLogs = true
        selectedLogTab = .command

        let stamp = DateFormatter.localizedString(from: Date(), dateStyle: .none, timeStyle: .medium)
        commandLog = "[\(stamp)] $ node install.mjs \(subcommandArgs.joined(separator: " "))\n正在执行，请稍候…"

        let res = await Self.runProcess(
            executable: node,
            arguments: ["--disable-warning=ExperimentalWarning", installScript] + subcommandArgs,
            cwd: workspacePath
        )

        var combined = "[\(stamp)] $ node install.mjs \(subcommandArgs.joined(separator: " ")) (exit \(res.exitCode))\n"
        if !res.stdout.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            combined += res.stdout.trimmingCharacters(in: .whitespacesAndNewlines) + "\n"
        }
        if !res.stderr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            combined += "[stderr]\n" + res.stderr.trimmingCharacters(in: .whitespacesAndNewlines) + "\n"
        }
        commandLog = combined
        activeActionLabel = nil

        await refreshStatus()
        return res
    }

    private func confirmForceRelaunch() -> Bool {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "检测到活跃的 Agent 对话"
        alert.informativeText = "最近 15 秒内有对话数据库写入。现在重启客户端可能中断正在生成的回复，是否仍要强制重启？"
        alert.addButton(withTitle: "强制重启")
        alert.addButton(withTitle: "取消")
        return alert.runModal() == .alertFirstButtonReturn
    }

    private func confirmDialog(title: String, message: String, confirmTitle: String) -> Bool {
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = title
        alert.informativeText = message
        alert.addButton(withTitle: confirmTitle)
        alert.addButton(withTitle: "取消")
        return alert.runModal() == .alertFirstButtonReturn
    }

    // MARK: - Node Discovery & Subprocess Runner

    nonisolated static func resolveNodeExecutable() -> String? {
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser.path
        var candidates: [String] = [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "\(home)/.volta/bin/node",
            "\(home)/.asdf/shims/node",
            "\(home)/.local/share/mise/shims/node"
        ]

        let nvmVersionsDir = "\(home)/.nvm/versions/node"
        if let entries = try? fm.contentsOfDirectory(atPath: nvmVersionsDir) {
            for v in entries.sorted().reversed() {
                candidates.append("\(nvmVersionsDir)/\(v)/bin/node")
            }
        }

        for candidate in candidates where fm.isExecutableFile(atPath: candidate) {
            if isSupportedNode(candidate) {
                return candidate
            }
        }

        let shellProbe = Process()
        shellProbe.executableURL = URL(fileURLWithPath: "/bin/zsh")
        shellProbe.arguments = ["-lc", "command -v node"]
        let pipe = Pipe()
        shellProbe.standardOutput = pipe
        shellProbe.standardError = Pipe()
        if (try? shellProbe.run()) != nil {
            shellProbe.waitUntilExit()
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            if let path = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines),
               !path.isEmpty,
               fm.isExecutableFile(atPath: path),
               isSupportedNode(path) {
                return path
            }
        }
        return nil
    }

    nonisolated private static func isSupportedNode(_ execPath: String) -> Bool {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: execPath)
        proc.arguments = ["-p", "process.versions.node"]
        let out = Pipe()
        proc.standardOutput = out
        proc.standardError = Pipe()
        guard (try? proc.run()) != nil else { return false }
        proc.waitUntilExit()
        guard proc.terminationStatus == 0 else { return false }
        let ver = String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let parts = ver.split(separator: ".").compactMap { Int($0) }
        guard parts.count >= 2 else { return false }
        return parts[0] > 22 || (parts[0] == 22 && parts[1] >= 13)
    }

    nonisolated static func runProcess(executable: String, arguments: [String], cwd: String) async -> CommandExecResult {
        await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let proc = Process()
                proc.executableURL = URL(fileURLWithPath: executable)
                proc.arguments = arguments
                if FileManager.default.fileExists(atPath: cwd) {
                    proc.currentDirectoryURL = URL(fileURLWithPath: cwd)
                }
                var env = ProcessInfo.processInfo.environment
                let basePath = env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"
                env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:\(basePath)"
                proc.environment = env

                let outPipe = Pipe()
                let errPipe = Pipe()
                proc.standardOutput = outPipe
                proc.standardError = errPipe

                do {
                    try proc.run()
                } catch {
                    continuation.resume(returning: CommandExecResult(
                        exitCode: -1,
                        stdout: "",
                        stderr: error.localizedDescription
                    ))
                    return
                }

                let group = DispatchGroup()
                var outData = Data()
                var errData = Data()

                group.enter()
                DispatchQueue.global(qos: .utility).async {
                    outData = outPipe.fileHandleForReading.readDataToEndOfFile()
                    group.leave()
                }
                group.enter()
                DispatchQueue.global(qos: .utility).async {
                    errData = errPipe.fileHandleForReading.readDataToEndOfFile()
                    group.leave()
                }

                proc.waitUntilExit()
                group.wait()

                let stdout = String(data: outData, encoding: .utf8) ?? ""
                let stderr = String(data: errData, encoding: .utf8) ?? ""
                continuation.resume(returning: CommandExecResult(
                    exitCode: proc.terminationStatus,
                    stdout: stdout,
                    stderr: stderr
                ))
            }
        }
    }
}

// MARK: - SwiftUI Views

struct BannerSummary {
    let color: Color
    let title: String
    let subtitle: String
}

struct DashboardView: View {
    @ObservedObject var vm: WorkbenchController

    private var banner: BannerSummary {
        if let action = vm.activeActionLabel {
            return BannerSummary(color: .blue, title: action, subtitle: "正在执行后台命令，完成后将自动刷新状态")
        }
        if let err = vm.errorMessage {
            return BannerSummary(color: .red, title: "巡检异常", subtitle: err)
        }
        guard let r = vm.report else {
            return BannerSummary(color: .secondary, title: "正在读取本机状态…", subtitle: "正在连接本地环境与 CDP 端口")
        }
        if !r.deployment.installed {
            return BannerSummary(
                color: .orange,
                title: "尚未部署运行目录",
                subtitle: "点击下方「快速部署」即可安装后台守护服务并同步当前源码"
            )
        }
        if r.antigravity.runningProcesses.isEmpty {
            return BannerSummary(
                color: .secondary,
                title: "官方客户端未运行",
                subtitle: r.deployment.inSync
                    ? "点击「以 CDP 启动客户端」即可免终端启动并自动挂载增强"
                    : "客户端未运行 · 另有 \(r.deployment.changedCount) 个源码文件改动待部署"
            )
        }
        if r.antigravity.cdpStatus == "missing_opt_in_flag" {
            return BannerSummary(
                color: .orange,
                title: "客户端缺少 CDP 启动参数",
                subtitle: "当前 Antigravity 未开启随机调试端口，点击「以 CDP 重启客户端」即可一键接入"
            )
        }
        if !r.daemon.running {
            return BannerSummary(
                color: .orange,
                title: "后台守护服务未运行",
                subtitle: "点击「快速部署」可重新拉起 LaunchAgent 守护并同步注入"
            )
        }
        if !r.deployment.inSync {
            return BannerSummary(
                color: .blue,
                title: "运行正常 · 检测到 \(r.deployment.changedCount) 项源码更新待部署",
                subtitle: "点按「快速部署更新」即可秒级同步至运行目录并热更新当前窗口（无需重启客户端）"
            )
        }
        if r.liveWindow.injected {
            return BannerSummary(
                color: .green,
                title: "运行正常 · 本地 CDP 实时注入已生效",
                subtitle: "客户端 v\(r.antigravity.appVersion ?? "-") · 端口 127.0.0.1:\(r.liveWindow.port.map(String.init) ?? "-") · 源码与运行目录已完全同步"
            )
        }
        return BannerSummary(
            color: .yellow,
            title: "CDP 已连接 · 等待工作台页面就绪",
            subtitle: r.liveWindow.reason ?? "若刚启动客户端，稍候片刻或点击「单次重推注入」"
        )
    }

    var body: some View {
        VStack(spacing: 14) {
            headerBanner
            cardsGrid
            actionToolbar
            if vm.showLogs {
                logDrawer
            }
            footerBar
        }
        .padding(18)
        .frame(minWidth: 720, minHeight: vm.showLogs ? 640 : 450)
    }

    private var headerBanner: some View {
        HStack(spacing: 12) {
            Circle()
                .fill(banner.color)
                .frame(width: 12, height: 12)
                .shadow(color: banner.color.opacity(0.45), radius: 4)

            VStack(alignment: .leading, spacing: 3) {
                Text(banner.title)
                    .font(.system(size: 15, weight: .semibold))
                Text(banner.subtitle)
                    .font(.system(size: 12))
                    .foregroundColor(.secondary)
                    .lineLimit(2)
            }

            Spacer()

            Toggle("自动刷新", isOn: $vm.autoRefresh)
                .toggleStyle(.switch)
                .controlSize(.small)
                .font(.system(size: 12))

            Button {
                Task { await vm.refreshStatus() }
            } label: {
                Label("刷新", systemImage: "arrow.clockwise")
            }
            .controlSize(.regular)
            .disabled(vm.isRefreshing || vm.activeActionLabel != nil)
        }
        .padding(14)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(Color(nsColor: .controlBackgroundColor))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(banner.color.opacity(0.35), lineWidth: 1)
        )
    }

    private var cardsGrid: some View {
        let r = vm.report
        return Grid(horizontalSpacing: 12, verticalSpacing: 12) {
            GridRow {
                StatusCard(title: "官方客户端 & CDP", icon: "macwindow.badge.plus") {
                    InfoRow(label: "客户端版本", value: r?.antigravity.appVersion.map { "v\($0) (\(r?.antigravity.channel ?? "auto"))" } ?? "未检测到")
                    InfoRow(
                        label: "主进程状态",
                        value: {
                            guard let procs = r?.antigravity.runningProcesses, let first = procs.first else {
                                return "未运行"
                            }
                            return "运行中 (PID \(first.pid))"
                        }(),
                        valueColor: (r?.antigravity.runningProcesses.isEmpty == false) ? .primary : .secondary
                    )
                    InfoRow(
                        label: "CDP 调试链路",
                        value: cdpStatusLabel(r),
                        valueColor: cdpStatusColor(r)
                    )
                    InfoRow(label: "修改官方包体", value: "零修改（纯回环动态注入）", valueColor: .secondary)
                }

                StatusCard(title: "后台守护服务", icon: "bolt.horizontal.circle") {
                    InfoRow(
                        label: "LaunchAgent",
                        value: (r?.daemon.installed == true) ? "已注册自启" : "未注册",
                        valueColor: (r?.daemon.installed == true) ? .green : .secondary
                    )
                    InfoRow(
                        label: "守护进程",
                        value: {
                            guard let d = r?.daemon else { return "-" }
                            if d.running {
                                return d.pid != nil ? "运行中 (PID \(d.pid!))" : "运行中"
                            }
                            return "已停止 (\(d.state))"
                        }(),
                        valueColor: (r?.daemon.running == true) ? .green : .orange
                    )
                    InfoRow(
                        label: "运行清单校验",
                        value: {
                            guard let dep = r?.deployment else { return "-" }
                            if !dep.installed { return "尚未安装" }
                            return dep.targetIntegrityClean ? "SHA-256 完整" : "有 \(dep.targetModifiedCount) 处本地漂移"
                        }(),
                        valueColor: (r?.deployment.targetIntegrityClean == true) ? .primary : .orange
                    )
                    InfoRow(
                        label: "Node 运行时",
                        value: r.map { "v\($0.node.version)\($0.node.sqliteAvailable ? " (SQLite 就绪)" : "")" } ?? "-"
                    )
                }
            }

            GridRow {
                StatusCard(title: "窗口实时注入（只读）", icon: "sparkles.rectangle.stack") {
                    InfoRow(
                        label: "注入状态",
                        value: (r?.liveWindow.injected == true) ? "已挂载生效" : "未挂载",
                        valueColor: (r?.liveWindow.injected == true) ? .green : .secondary
                    )
                    InfoRow(label: "生效补丁号", value: r?.liveWindow.version ?? "-")
                    InfoRow(
                        label: "汉化 / 底栏圆环",
                        value: {
                            guard let lw = r?.liveWindow, lw.injected else { return "-" }
                            let pill = lw.pillMounted ? "底栏已挂载" : "等待进入对话页"
                            return "\(lw.dictCount) 词条 · \(pill)"
                        }()
                    )
                    Text("具体功能模块与外观开关请在 Antigravity「设置 → Codex 主题」中调整。")
                        .font(.system(size: 11))
                        .foregroundColor(.secondary)
                        .padding(.top, 2)
                }

                StatusCard(title: "源码同步与快速部署", icon: "arrow.triangle.2.circlepath.circle") {
                    InfoRow(
                        label: "同步状态",
                        value: {
                            guard let dep = r?.deployment else { return "-" }
                            if !dep.installed { return "待首次部署" }
                            return dep.inSync ? "源码与运行目录一致" : "\(dep.changedCount) 个文件有改动待部署"
                        }(),
                        valueColor: {
                            guard let dep = r?.deployment else { return .secondary }
                            return (dep.installed && dep.inSync) ? .green : .blue
                        }()
                    )
                    InfoRow(
                        label: "回滚快照",
                        value: (r?.deployment.rollbackAvailable == true) ? "core.prev 可随时回滚" : "暂无历史备份",
                        valueColor: .secondary
                    )
                    if let changed = r?.deployment.changedFiles, !changed.isEmpty {
                        VStack(alignment: .leading, spacing: 2) {
                            ForEach(changed.prefix(3)) { item in
                                Text("• [\(changeTag(item.status))] \(item.file)")
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundColor(.blue)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                            if changed.count > 3 {
                                Text("…及其他 \(changed.count - 3) 个文件")
                                    .font(.system(size: 11))
                                    .foregroundColor(.secondary)
                            }
                        }
                        .padding(.top, 2)
                    } else {
                        InfoRow(label: "源码目录", value: (vm.workspacePath as NSString).abbreviatingWithTildeInPath, valueColor: .secondary)
                    }
                }
            }
        }
    }

    private var actionToolbar: some View {
        let busy = vm.activeActionLabel != nil
        let isClientRunning = vm.report?.antigravity.runningProcesses.isEmpty == false
        let pendingCount = vm.report?.deployment.changedCount ?? 0
        let deployTitle = pendingCount > 0 ? "快速部署更新 (\(pendingCount))" : "快速部署同步"
        let relaunchTitle = isClientRunning ? "以 CDP 重启客户端" : "以 CDP 启动客户端"

        return HStack(spacing: 10) {
            Button {
                vm.runDeploy()
            } label: {
                Label(deployTitle, systemImage: "shippingbox.and.arrow.backward.fill")
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .disabled(busy)

            Button {
                vm.runRelaunch(force: false)
            } label: {
                Label(relaunchTitle, systemImage: "power.circle")
            }
            .controlSize(.large)
            .disabled(busy)

            Button {
                vm.runVerifyOnce()
            } label: {
                Label("单次重推注入", systemImage: "wand.and.rays")
            }
            .controlSize(.large)
            .disabled(busy || vm.report?.deployment.installed != true)

            Spacer()

            Button {
                vm.runRollback()
            } label: {
                Label("回滚上一版", systemImage: "arrow.uturn.backward")
            }
            .controlSize(.large)
            .disabled(busy || vm.report?.deployment.rollbackAvailable != true)

            Button(role: .destructive) {
                vm.runUninstall()
            } label: {
                Label("停用还原", systemImage: "stop.circle")
            }
            .controlSize(.large)
            .disabled(busy || vm.report?.deployment.installed != true)
        }
        .padding(.vertical, 4)
    }

    private var logDrawer: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Picker("日志视图", selection: $vm.selectedLogTab) {
                    ForEach(LogTab.allCases) { tab in
                        Text(tab.rawValue).tag(tab)
                    }
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(width: 270)

                Spacer()

                Button("收起日志") {
                    vm.showLogs = false
                }
                .controlSize(.small)
            }

            ScrollView {
                Text(activeLogContent)
                    .font(.system(size: 11.5, design: .monospaced))
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
                    .padding(10)
            }
            .frame(height: 155)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(Color(nsColor: .textBackgroundColor))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(Color.secondary.opacity(0.2), lineWidth: 1)
            )
        }
    }

    private var footerBar: some View {
        HStack(spacing: 12) {
            Text("源码：\((vm.workspacePath as NSString).abbreviatingWithTildeInPath)")
                .font(.system(size: 11, design: .monospaced))
                .foregroundColor(.secondary)
                .lineLimit(1)
                .truncationMode(.middle)

            Button("切换目录…") {
                vm.chooseWorkspaceDirectory()
            }
            .controlSize(.mini)

            Button("打开源码") {
                vm.openInFinder(vm.workspacePath)
            }
            .controlSize(.mini)

            if let targetDir = vm.report?.deployment.targetDir {
                Button("打开运行目录") {
                    vm.openInFinder(targetDir)
                }
                .controlSize(.mini)
            }

            Spacer()

            Button(vm.showLogs ? "隐藏日志" : "查看日志") {
                vm.showLogs.toggle()
            }
            .controlSize(.mini)

            Text("更新于 \(vm.lastUpdatedText)")
                .font(.system(size: 11))
                .foregroundColor(.secondary)
        }
    }

    private var activeLogContent: String {
        switch vm.selectedLogTab {
        case .command:
            return vm.commandLog
        case .daemonOut:
            let tail = vm.report?.daemon.outTail ?? ""
            return tail.isEmpty ? "（daemon.log 暂无输出）" : tail
        case .daemonErr:
            let tail = vm.report?.daemon.errTail ?? ""
            return tail.isEmpty ? "（daemon.err 暂无错误输出）" : tail
        }
    }

    private func cdpStatusLabel(_ r: StatusReport?) -> String {
        guard let r else { return "-" }
        if r.liveWindow.reachable, let port = r.liveWindow.port {
            return "已连接 (127.0.0.1:\(port))"
        }
        switch r.antigravity.cdpStatus {
        case "ready":
            return "端口文件已就绪"
        case "missing_opt_in_flag":
            return "未开启 CDP 参数（需重启接入）"
        case "app_not_running":
            return "等待客户端启动"
        case "stale_port_file":
            return "残留旧端口文件（客户端未运行）"
        default:
            return r.antigravity.cdpStatus
        }
    }

    private func cdpStatusColor(_ r: StatusReport?) -> Color {
        guard let r else { return .secondary }
        if r.liveWindow.reachable { return .green }
        if r.antigravity.cdpStatus == "missing_opt_in_flag" { return .orange }
        return .secondary
    }

    private func changeTag(_ status: String) -> String {
        switch status {
        case "added": return "新增"
        case "modified": return "修改"
        case "deleted": return "移除"
        default: return status
        }
    }
}

struct StatusCard<Content: View>: View {
    let title: String
    let icon: String
    @ViewBuilder let content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: icon)
                    .foregroundColor(.accentColor)
                    .font(.system(size: 13, weight: .semibold))
                Text(title)
                    .font(.system(size: 13, weight: .semibold))
                Spacer()
            }
            Divider()
            VStack(alignment: .leading, spacing: 6) {
                content
            }
            Spacer(minLength: 0)
        }
        .padding(13)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(Color(nsColor: .controlBackgroundColor))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(Color.secondary.opacity(0.18), lineWidth: 1)
        )
    }
}

struct InfoRow: View {
    let label: String
    let value: String
    var valueColor: Color = .primary

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(label)
                .font(.system(size: 12))
                .foregroundColor(.secondary)
                .frame(width: 82, alignment: .leading)
            Text(value)
                .font(.system(size: 12, weight: .medium))
                .foregroundColor(valueColor)
                .lineLimit(1)
                .truncationMode(.middle)
            Spacer(minLength: 0)
        }
    }
}

// MARK: - App Lifecycle

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApplication.shared.setActivationPolicy(.regular)
        NSApplication.shared.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }
}

@main
struct AntigravityControlApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var controller = WorkbenchController()

    var body: some Scene {
        WindowGroup("Antigravity 控制台") {
            DashboardView(vm: controller)
        }
        .windowResizability(.contentMinSize)
        .commands {
            CommandGroup(replacing: .newItem) {}
        }
    }
}
