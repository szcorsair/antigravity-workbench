import CryptoKit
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
    let githubSync: GithubSyncStatus?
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

struct GithubSyncStatus: Decodable {
    let repo: String
    let branch: String
    let isGitRepo: Bool
    let syncedCommit: String?
    let syncedShortSha: String?
    let syncedMessage: String?
    let syncedAt: String?
    let lastCheckedAt: String?
    let lastCheckStatus: String?
    let lastError: String?
}

struct ClientUpdateReport: Decodable {
    let ok: Bool
    let status, currentVersion, latestVersion, afterVersion: String?
    let updateAvailable, isSameVersion, updated, relaunchOk: Bool?
    let reason, error, hint: String?
}

struct SyncCommandReport: Decodable {
    let ok: Bool?
    let status: String?
    let code: String?
    let repo: String?
    let branch: String?
    let commit: String?
    let shortSha: String?
    let commitMessage: String?
    let notModified: Bool?
    let updated: Bool?
    let deployed: Bool?
    let filesSynced: Int?
    let error: String?
}

private let clientUpdateLabel = "正在更新官方客户端…"

// 只跟踪本次补全的子进程。启动和取消在同一把锁下完成，避免退出后再启动下一步。
private final class NodeInstallProcesses: @unchecked Sendable {
    private let lock = NSLock()
    private var current: Process?
    private var cancelled = false

    var isCancelled: Bool { lock.withLock { cancelled } }

    func start(_ process: Process) throws {
        try lock.withLock {
            guard !cancelled else { throw CancellationError() }
            try process.run()
            current = process
        }
    }

    func cancel() {
        lock.withLock {
            cancelled = true
            guard let process = current, process.isRunning else { return }
            // Bash 的 curl、head 和 tar 共用其进程组。仅对独立组发送信号。
            let pid = process.processIdentifier
            if pid > 1 && getpgid(pid) == pid {
                kill(-pid, SIGTERM)
            } else {
                process.terminate()
            }
        }
    }
}

// FileHandle 串行调用读取回调，进程线程等待 EOF 后才读取完整数据。
private final class StderrReader: @unchecked Sendable {
    private var data = Data()
    private var lineStart = 0
    private let eof = DispatchSemaphore(value: 0)

    func read(_ handle: FileHandle, onLine: (@Sendable (String) -> Void)?) {
        let chunk = handle.availableData
        let offset = data.count
        data.append(chunk)
        if let onLine {
            for i in offset..<data.count where data[i] == 10 || data[i] == 13 {
                if i > lineStart { onLine(String(decoding: data[lineStart..<i], as: UTF8.self)) }
                lineStart = i + 1
            }
        }
        if chunk.isEmpty {
            handle.readabilityHandler = nil
            if lineStart < data.count {
                onLine?(String(decoding: data[lineStart...], as: UTF8.self))
            }
            eof.signal()
        }
    }

    func finish() -> String {
        eof.wait()
        return String(decoding: data, as: UTF8.self)
    }
}

struct ConsoleUpdateReport: Decodable {
    let ok: Bool
    let status, currentVersion, latestVersion: String?
    let updateAvailable, readyToApply, canAutoReplace: Bool?
    let replaceBlockedReason, reason, error: String?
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

// MARK: - Controller (Pure Status, GitHub Sync & Deployment Shell)

@MainActor
final class WorkbenchController: ObservableObject {
    private static let workspaceDefaultsKey = "AntigravityWorkbench.WorkspacePath"
    private static let githubRepoDefaultsKey = "AntigravityWorkbench.GithubRepo"
    private static let githubBranchDefaultsKey = "AntigravityWorkbench.GithubBranch"
    private static let autoUpdateDefaultsKey = "AntigravityWorkbench.AutoUpdateEnabled"
    private static let autoUpdateIntervalSeconds: TimeInterval = 300.0 // 5 分钟

    static var managedWorkspacePath: String {
        ("~/.gemini/antigravity/workbench-source" as NSString).expandingTildeInPath
    }

    @Published var workspacePath: String {
        didSet { if workspacePath != oldValue { resetConsoleUpdate() } }
    }
    @Published var nodePath: String?
    @Published var report: StatusReport?
    @Published var errorMessage: String?
    @Published var needsBootstrap = false
    @Published var isRefreshing = false
    @Published var activeActionLabel: String?
    @Published var activeActionProgress: String? = nil
    @Published var commandLog = "就绪。支持直接从 GitHub 拉取已验证核心源码并热部署（保留每台电脑独立的分类卡与个人开关）。"
    @Published var autoRefresh = true
    @Published var showLogs = false
    @Published var selectedLogTab: LogTab = .command
    @Published var lastUpdatedText = "--:--:--"

    @Published var isCheckingClientUpdate = false
    @Published var officialLatestVersion: String?
    @Published var officialUpdateAvailable = false {
        didSet { AppDelegate.shared?.updateBadge() }
    }
    @Published var officialUpdateNote = "尚未检查官网版本"
    @Published var officialUpdateError: String?
    @Published var lastOfficialCheckAt: String?

    // GitHub sync state
    @Published var githubRepo: String {
        didSet { if githubRepo != oldValue { resetConsoleUpdate() } }
    }
    @Published var githubBranch: String
    @Published var autoUpdateFromGithub: Bool {
        didSet {
            UserDefaults.standard.set(autoUpdateFromGithub, forKey: Self.autoUpdateDefaultsKey)
            restartGithubAutoUpdateTimer()
        }
    }
    @Published var isSyncingGithub = false
    @Published var lastGithubCheckText = "尚未检查"
    @Published var lastGithubCommitShort: String?
    @Published var lastGithubCommitMessage: String?
    @Published var githubSyncNote: String?
    @Published var githubSyncError: String?
    @Published var showGithubConfigSheet = false

    @Published var isCheckingConsoleUpdate = false
    @Published var isApplyingConsoleUpdate = false
    @Published var consoleLatestVersion: String?
    @Published var consoleUpdateAvailable = false
    @Published var consoleUpdateReady = false {
        didSet { AppDelegate.shared?.updateBadge() }
    }
    @Published var consoleCanAutoReplace = false
    @Published var consoleReplaceBlockedReason: String?
    @Published var consoleUpdateNote = ""
    @Published var consoleUpdateError: String?
    private var consoleUpdateTimer: Timer?
    private var officialClientTimer: Timer?
    private var startupCheckPending = true
    private var timer: Timer?
    private var githubSyncTimer: Timer?

    var isCurrentWorkspaceGitRepo: Bool {
        FileManager.default.fileExists(atPath: (workspacePath as NSString).appendingPathComponent(".git"))
    }

    var workspaceHasInstallScript: Bool {
        FileManager.default.fileExists(atPath: (workspacePath as NSString).appendingPathComponent("install.mjs"))
    }

    init() {
        let fm = FileManager.default
        let managedDir = Self.managedWorkspacePath
        let saved = UserDefaults.standard.string(forKey: Self.workspaceDefaultsKey)
        let compiledDefault = (BuildConfig.defaultWorkspacePath as NSString).expandingTildeInPath

        let resolvedWorkspace: String
        if let saved,
           !saved.isEmpty,
           (fm.fileExists(atPath: (saved as NSString).appendingPathComponent("install.mjs")) || saved == managedDir) {
            resolvedWorkspace = saved
        } else if fm.fileExists(atPath: (compiledDefault as NSString).appendingPathComponent("install.mjs")) {
            resolvedWorkspace = compiledDefault
        } else {
            resolvedWorkspace = managedDir
        }

        let savedRepo = UserDefaults.standard.string(forKey: Self.githubRepoDefaultsKey)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let savedBranch = UserDefaults.standard.string(forKey: Self.githubBranchDefaultsKey)?
            .trimmingCharacters(in: .whitespacesAndNewlines)

        self.workspacePath = resolvedWorkspace
        self.githubRepo = (savedRepo?.isEmpty == false) ? savedRepo! : BuildConfig.defaultGithubRepo
        self.githubBranch = (savedBranch?.isEmpty == false) ? savedBranch! : BuildConfig.defaultGithubBranch

        let isGitDir = fm.fileExists(atPath: (resolvedWorkspace as NSString).appendingPathComponent(".git"))
        if UserDefaults.standard.object(forKey: Self.autoUpdateDefaultsKey) != nil {
            self.autoUpdateFromGithub = UserDefaults.standard.bool(forKey: Self.autoUpdateDefaultsKey)
        } else {
            // 托管目录/另一台电脑默认开启 5 分钟自动更新；本地 .git 开发仓默认关闭防止误覆盖
            self.autoUpdateFromGithub = !isGitDir
        }

        self.nodePath = Self.resolveNodeExecutable()
        self.needsBootstrap = !fm.fileExists(atPath: (resolvedWorkspace as NSString).appendingPathComponent("install.mjs"))

        // 窗口隐藏时仍每 15 分钟检查控制台，每 30 分钟检查官方客户端。
        consoleUpdateTimer = Timer.scheduledTimer(withTimeInterval: 900, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.checkConsoleUpdate() }
        }
        officialClientTimer = Timer.scheduledTimer(withTimeInterval: 1800, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.checkOfficialClientUpdate(manual: false) }
        }
        Task {
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            if startupCheckPending { checkConsoleUpdate() }
        }
        startAutoRefreshTimer()
        restartGithubAutoUpdateTimer()

        Task { await prepareRuntime() }
    }

    private var attemptedClientInstall = false
    private var nodeInstall: NodeInstallProcesses?

    func cancelNodeInstallForQuit() -> Bool {
        guard let nodeInstall else { return false }
        nodeInstall.cancel()
        return true
    }

    func prepareRuntime() async {
        guard activeActionLabel == nil, !isSyncingGithub else { return }
        if nodePath == nil {
            activeActionLabel = "正在补全运行环境 · Node.js 22.x"
            errorMessage = nil
            commandLog = "正在获取 Node.js 官方校验清单…\n"
            showLogs = true
            selectedLogTab = .command
            let processes = NodeInstallProcesses()
            nodeInstall = processes
            do {
                nodePath = try await Self.installNode(processes: processes) { [weak self] line in
                    DispatchQueue.main.async { [weak self] in
                        guard let self else { return }
                        self.activeActionProgress = line
                        self.commandLog = Self.recentLog(self.commandLog + line + "\n")
                    }
                }
            } catch {
                if !processes.isCancelled {
                    let message = "补全运行环境失败，请检查网络及写入权限。\(error.localizedDescription)"
                    errorMessage = message
                    commandLog += message + "\n"
                }
            }
            nodeInstall = nil
            if processes.isCancelled {
                NSApp.reply(toApplicationShouldTerminate: true)
                return
            }
            activeActionLabel = nil
            activeActionProgress = nil
            guard nodePath != nil else { return }
        }
        await refreshStatus()
        if autoUpdateFromGithub && !isCurrentWorkspaceGitRepo {
            await syncFromGithub(manual: false)
        }
        if report?.antigravity.appExists == true && !attemptedClientInstall {
            checkOfficialClientUpdate(manual: false)
        }
    }

    nonisolated private static func installNode(processes: NodeInstallProcesses,
                                               progress: @escaping @Sendable (String) -> Void) async throws -> String {
        let fm = FileManager.default
        let root = fm.homeDirectoryForCurrentUser.appendingPathComponent(".gemini/antigravity/runtime")
        let id = UUID().uuidString
        let stage = root.appendingPathComponent(".staging-" + id)
        let target = root.appendingPathComponent("node")
        let backup = root.appendingPathComponent(".bak-" + id)
        try fm.createDirectory(at: stage, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        defer {
            do { try fm.removeItem(at: stage) }
            catch { progress("清理暂存目录失败：\(error.localizedDescription)") }
        }
        func failure(_ text: String) -> NSError {
            NSError(domain: "NodeRuntime", code: 1, userInfo: [NSLocalizedDescriptionKey: text])
        }
        func shell(_ action: String) async throws -> String {
            let script = "set -euo pipefail\nexport PATH=/usr/bin:/bin:/usr/sbin:/sbin\ncd \"$1\"\n" + BuildConfig.nodeInstaller + "\n" + action
            let result = await runProcess(executable: "/bin/bash", arguments: ["-c", script, "node-runtime", stage.path],
                                          cwd: stage.path, nodeInstall: processes, onStderrLine: progress)
            guard result.exitCode == 0 else { throw failure(String(result.stderr.suffix(240))) }
            return result.stdout.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        let expected = try await shell("cleanup_node_staging \"$1\"\nfetch_node")
        progress("正在校验 Node.js SHA-256…")
        let archive = try Data(contentsOf: stage.appendingPathComponent("node.tar.gz"), options: .mappedIfSafe)
        let digest = SHA256.hash(data: archive).map { String(format: "%02x", $0) }.joined()
        guard digest == expected.lowercased() else { throw failure("Node.js SHA-256 校验失败") }
        progress("正在安全解压并验证 Node.js…")
        _ = try await shell("extract_node")
        guard isSupportedNode(stage.appendingPathComponent("node/bin/node").path, nodeInstall: processes) else {
            throw failure("解压后的 Node.js 不可用或版本低于 22.13.0")
        }
        guard !processes.isCancelled else { throw CancellationError() }
        let existing = fm.fileExists(atPath: target.path)
        if existing { try fm.moveItem(at: target, to: backup) }
        do { try fm.moveItem(at: stage.appendingPathComponent("node"), to: target) }
        catch {
            if existing { try fm.moveItem(at: backup, to: target) }
            throw error
        }
        if existing { try? fm.removeItem(at: backup) }
        return target.appendingPathComponent("bin/node").path
    }

    private func installMissingClient() async {
        guard !attemptedClientInstall, !needsBootstrap, nodePath != nil,
              report?.antigravity.appExists == false, errorMessage == nil, !isSyncingGithub,
              !isCheckingClientUpdate, !isApplyingConsoleUpdate, activeActionLabel == nil else { return }
        attemptedClientInstall = true
        let result = await executeCliAction(label: clientUpdateLabel, subcommandArgs: ["update-client"])
        applyOfficialReport(result)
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

    func restartGithubAutoUpdateTimer() {
        githubSyncTimer?.invalidate()
        githubSyncTimer = nil
        guard autoUpdateFromGithub else { return }
        // 每 5 分钟后台自动检查一次 GitHub 更新（即使控制台未聚焦也按时同步）
        githubSyncTimer = Timer.scheduledTimer(withTimeInterval: Self.autoUpdateIntervalSeconds, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                guard self.autoUpdateFromGithub,
                      !self.isSyncingGithub,
                      self.activeActionLabel == nil,
                      !self.isCurrentWorkspaceGitRepo else { return }
                await self.syncFromGithub(manual: false, force: false)
            }
        }
    }

    func saveGithubConfig(repo: String, branch: String) {
        let cleanRepo = repo.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanBranch = branch.trimmingCharacters(in: .whitespacesAndNewlines)
        githubRepo = cleanRepo.isEmpty ? BuildConfig.defaultGithubRepo : cleanRepo
        githubBranch = cleanBranch.isEmpty ? BuildConfig.defaultGithubBranch : cleanBranch
        UserDefaults.standard.set(githubRepo, forKey: Self.githubRepoDefaultsKey)
        UserDefaults.standard.set(githubBranch, forKey: Self.githubBranchDefaultsKey)
        githubSyncError = nil
        githubSyncNote = "已更新云端源：\(githubRepo) (\(githubBranch))"
    }

    func resetGithubConfig() {
        saveGithubConfig(repo: BuildConfig.defaultGithubRepo, branch: BuildConfig.defaultGithubBranch)
    }

    func switchToManagedWorkspace(triggerSyncAfter: Bool = false) {
        let managed = Self.managedWorkspacePath
        workspacePath = managed
        UserDefaults.standard.set(managed, forKey: Self.workspaceDefaultsKey)
        errorMessage = nil
        githubSyncError = nil
        needsBootstrap = !workspaceHasInstallScript
        Task {
            await refreshStatus()
            if triggerSyncAfter {
                await syncFromGithub(manual: true, force: false)
            }
        }
    }

    func chooseWorkspaceDirectory() {
        let panel = NSOpenPanel()
        panel.title = "选择项目源码目录（或托管同步目录）"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.directoryURL = URL(fileURLWithPath: workspacePath)
        if panel.runModal() == .OK, let url = panel.url {
            let candidate = url.path
            let scriptPath = (candidate as NSString).appendingPathComponent("install.mjs")
            let isManaged = candidate == Self.managedWorkspacePath
            if FileManager.default.fileExists(atPath: scriptPath) || isManaged {
                workspacePath = candidate
                UserDefaults.standard.set(candidate, forKey: Self.workspaceDefaultsKey)
                errorMessage = nil
                githubSyncError = nil
                needsBootstrap = !FileManager.default.fileExists(atPath: scriptPath)
                Task { await refreshStatus() }
            } else {
                errorMessage = "所选目录未找到 install.mjs：\(candidate)"
            }
        }
    }

    func openInFinder(_ path: String) {
        let expanded = (path as NSString).expandingTildeInPath
        if !FileManager.default.fileExists(atPath: expanded) {
            try? FileManager.default.createDirectory(atPath: expanded, withIntermediateDirectories: true)
        }
        NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: expanded)
    }

    func refreshStatus() async {
        guard !isRefreshing, let node = nodePath else { return }
        let installScript = (workspacePath as NSString).appendingPathComponent("install.mjs")
        guard FileManager.default.fileExists(atPath: installScript) else {
            needsBootstrap = true
            report = nil
            errorMessage = nil
            return
        }

        needsBootstrap = false
        isRefreshing = true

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
                self.lastUpdatedText = Self.currentHms()
                if let gh = decoded.githubSync {
                    if let sha = gh.syncedShortSha, !sha.isEmpty {
                        self.lastGithubCommitShort = sha
                    }
                    if let msg = gh.syncedMessage, !msg.isEmpty {
                        self.lastGithubCommitMessage = msg
                    }
                    if let checkedIso = gh.lastCheckedAt, let formatted = Self.formatIsoToHms(checkedIso) {
                        self.lastGithubCheckText = formatted
                    }
                    if let err = gh.lastError, !err.isEmpty {
                        self.githubSyncError = err
                    }
                }
            } catch {
                self.errorMessage = "解析状态 JSON 失败：\(error.localizedDescription)"
            }
        } else {
            let detail = res.stderr.isEmpty ? res.stdout : res.stderr
            self.errorMessage = "读取状态失败（退出码 \(res.exitCode)）：\(detail.trimmingCharacters(in: .whitespacesAndNewlines))"
        }
        isRefreshing = false
        await installMissingClient()
    }

    func triggerManualGithubSync(force: Bool = false) {
        if isCurrentWorkspaceGitRepo {
            let switchConfirmed = confirmDialog(
                title: "当前目录为本地 Git 开发仓",
                message: "为防止覆盖未提交的本地代码，禁止向含 .git 的开发目录同步 GitHub。\n\n是否切换到托管同步目录（~/.gemini/antigravity/workbench-source）并立即从 GitHub 拉取部署？",
                confirmTitle: "切换并立即拉取"
            )
            if switchConfirmed {
                switchToManagedWorkspace(triggerSyncAfter: true)
            }
            return
        }
        Task {
            await syncFromGithub(manual: true, force: force)
        }
    }

    func syncFromGithub(manual: Bool, force: Bool = false) async {
        guard !isSyncingGithub && !isApplyingConsoleUpdate && activeActionLabel == nil else { return }
        if nodePath == nil {
            nodePath = Self.resolveNodeExecutable()
        }
        guard let node = nodePath else {
            let msg = "未找到可用的 Node.js (>= 22.13.0)，无法从 GitHub 拉取配置。"
            githubSyncError = msg
            if manual { errorMessage = msg }
            return
        }

        if isCurrentWorkspaceGitRepo {
            let msg = "本地 .git 开发仓已受保护，自动更新已跳过。"
            githubSyncNote = msg
            if manual {
                commandLog = "[\(Self.currentHms())] \(msg)"
                showLogs = true
                selectedLogTab = .command
            }
            return
        }

        let wasBootstrap = needsBootstrap
        var shouldAutoRelaunch = false

        do {
            isSyncingGithub = true
            var tmpBootstrapUrl: URL?
            defer {
                if let url = tmpBootstrapUrl {
                    try? FileManager.default.removeItem(at: url)
                }
                isSyncingGithub = false
                if manual {
                    activeActionLabel = nil
                }
            }

            let stamp = Self.currentHms()
            let installScript = (workspacePath as NSString).appendingPathComponent("install.mjs")
            let syncModule = (workspacePath as NSString).appendingPathComponent("core/installer/github-sync.mjs")
            let useBootstrap = !(FileManager.default.fileExists(atPath: installScript) && FileManager.default.fileExists(atPath: syncModule))

            if useBootstrap {
                githubSyncNote = "正在首次从 GitHub 拉取并初始化运行环境…"
            }

            if manual {
                activeActionLabel = useBootstrap
                    ? "正在从 GitHub 首次拉取并生成运行环境…"
                    : "正在从 GitHub 检查并热部署更新…"
                showLogs = true
                selectedLogTab = .command
                commandLog = "[\(stamp)] 正在连接 GitHub（\(githubRepo) @ \(githubBranch)）…\n请稍候…"
            }

            let res: CommandExecResult
            let cmdPreview: String

            if useBootstrap {
                guard let scriptData = Data(base64Encoded: BuildConfig.bootstrapScriptBase64) else {
                    let err = "内置冷启动引导脚本损坏，请重新编译控制台。"
                    githubSyncError = err
                    if manual { commandLog = "[\(stamp)] [ERROR] \(err)" }
                    return
                }
                let tmpPath = URL(fileURLWithPath: NSTemporaryDirectory())
                    .appendingPathComponent("ag-gh-bootstrap-\(UUID().uuidString).mjs")
                do {
                    try scriptData.write(to: tmpPath, options: .atomic)
                    tmpBootstrapUrl = tmpPath
                } catch {
                    let err = "写入临时引导脚本失败：\(error.localizedDescription)"
                    githubSyncError = err
                    if manual { commandLog = "[\(stamp)] [ERROR] \(err)" }
                    return
                }

                let args = [
                    "--disable-warning=ExperimentalWarning",
                    tmpPath.path,
                    "--repo", githubRepo,
                    "--branch", githubBranch,
                    "--workspace", workspacePath
                ]
                cmdPreview = "node <bootstrap-sync.mjs> --repo \(githubRepo) --branch \(githubBranch)"
                let cwd = FileManager.default.fileExists(atPath: workspacePath) ? workspacePath : NSTemporaryDirectory()
                res = await Self.runProcess(executable: node, arguments: args, cwd: cwd)
            } else {
                var args = [
                    "--disable-warning=ExperimentalWarning",
                    installScript,
                    "sync",
                    "--repo", githubRepo,
                    "--branch", githubBranch,
                    "--workspace", workspacePath
                ]
                if force {
                    args.append("--force")
                }
                cmdPreview = "node install.mjs sync --repo \(githubRepo) --branch \(githubBranch)\(force ? " --force" : "")"
                res = await Self.runProcess(executable: node, arguments: args, cwd: workspacePath)
            }

            let finishStamp = Self.currentHms()
            lastGithubCheckText = finishStamp

            var parsed: SyncCommandReport?
            if let data = res.stdout.data(using: .utf8) {
                parsed = try? JSONDecoder().decode(SyncCommandReport.self, from: data)
            }

            let modeTag = manual ? "手动" : "自动"
            if res.exitCode == 0, let p = parsed, p.ok == true {
                githubSyncError = nil
                if let sha = p.shortSha, !sha.isEmpty {
                    lastGithubCommitShort = sha
                }
                if let msg = p.commitMessage, !msg.isEmpty {
                    lastGithubCommitMessage = msg
                }

                let status = p.status ?? "up_to_date"
                let shortSha = p.shortSha ?? lastGithubCommitShort ?? "-"
                let summaryLine: String
                switch status {
                case "updated":
                    summaryLine = "已于 \(finishStamp) \(modeTag)更新至 \(shortSha) 并完成热部署（本机分类卡已保留）"
                    needsBootstrap = false
                case "deployed_local":
                    summaryLine = "远端无新提交（\(shortSha)），已补齐本地热部署"
                    needsBootstrap = false
                default:
                    summaryLine = p.notModified == true
                        ? "已是最新（\(shortSha) · 304 零配额检查）"
                        : "已是最新（\(shortSha)）"
                }
                githubSyncNote = summaryLine

                if manual || status == "updated" || status == "deployed_local" {
                    var combined = "[\(stamp)] $ \(cmdPreview) (exit 0)\n\(summaryLine)\n"
                    if let msg = p.commitMessage, !msg.isEmpty {
                        combined += "最新提交：\(shortSha) \(msg)\n"
                    }
                    if !res.stdout.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        combined += "\n" + res.stdout.trimmingCharacters(in: .whitespacesAndNewlines) + "\n"
                    }
                    commandLog = combined
                    await refreshStatus()
                    if useBootstrap && (status == "updated" || status == "deployed_local") {
                        if report?.antigravity.appExists == true && report?.liveWindow.reachable != true {
                            shouldAutoRelaunch = true
                        }
                    }
                }
            } else {
                let errDetail = parsed?.error
                    ?? (!res.stderr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        ? res.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
                        : res.stdout.trimmingCharacters(in: .whitespacesAndNewlines))
                let cleanErr = errDetail.isEmpty ? "同步失败（退出码 \(res.exitCode)）" : errDetail
                githubSyncError = cleanErr
                githubSyncNote = "\(modeTag)检查失败（已保留现有运行版本）"

                if manual {
                    var combined = "[\(stamp)] $ \(cmdPreview) (exit \(res.exitCode))\n[ERROR] \(cleanErr)\n"
                    if !res.stderr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        combined += "\n[stderr]\n" + res.stderr.trimmingCharacters(in: .whitespacesAndNewlines) + "\n"
                    }
                    commandLog = combined
                }
            }
        }

        if shouldAutoRelaunch {
            let relaunchRes = await executeCliAction(
                label: "首次初始化完成，正在以 CDP 模式启动/重启客户端…",
                subcommandArgs: ["relaunch"]
            )
            if relaunchRes.exitCode == 0 {
                githubSyncNote = "首次初始化完成，已以 CDP 模式启动 Antigravity 并接入注入"
            } else if relaunchRes.exitCode == 2 && relaunchRes.stdout.contains("active_conversation_detected") {
                githubSyncNote = "首次初始化完成；检测到活跃对话已跳过自动重启，稍后可手动点击重启客户端"
            } else {
                githubSyncNote = "首次初始化完成；可点击「以 CDP 启动/重启客户端」完成接入"
            }
        }
        if manual || wasBootstrap || startupCheckPending { checkConsoleUpdate() }
        await installMissingClient()
    }

    var consoleBusy: Bool {
        needsBootstrap || isSyncingGithub || activeActionLabel != nil || isCheckingConsoleUpdate || isApplyingConsoleUpdate
    }

    private func consoleArguments(_ mode: String) -> [String] {
        ["install.mjs", "update-console", mode, "--current-version", BuildConfig.appVersion,
         "--repo", githubRepo, "--app-path", Bundle.main.bundlePath]
    }

    private func resetConsoleUpdate() {
        consoleLatestVersion = nil
        consoleUpdateAvailable = false
        consoleUpdateReady = false
        consoleUpdateError = nil
        consoleReplaceBlockedReason = nil
        Task { checkConsoleUpdate() }
    }

    func checkConsoleUpdate() {
        guard !consoleBusy, let node = nodePath else { return }
        startupCheckPending = false
        isCheckingConsoleUpdate = true
        let workspace = workspacePath, repo = githubRepo
        let args = consoleArguments(isCurrentWorkspaceGitRepo ? "--check-only" : "--prepare")
        Task {
            let res = await Self.runProcess(executable: node, arguments: args, cwd: workspace)
            isCheckingConsoleUpdate = false
            guard workspace == workspacePath, repo == githubRepo else {
                checkConsoleUpdate()
                return
            }
            let r = try? JSONDecoder().decode(ConsoleUpdateReport.self, from: Data(res.stdout.utf8))
            let success = res.exitCode == 0 && r?.ok == true
            consoleLatestVersion = r?.latestVersion
            consoleUpdateAvailable = success && r?.updateAvailable == true
            consoleUpdateReady = success && r?.readyToApply == true
            consoleCanAutoReplace = r?.canAutoReplace == true
            consoleReplaceBlockedReason = r?.replaceBlockedReason
            consoleUpdateError = nil
            consoleUpdateNote = consoleUpdateReady ? "已通过安全校验，点击右侧按钮重启并自动升级"
                : "开发仓仅检查版本，请切换至托管目录以自动下载"
        }
    }

    func applyConsoleUpdate() {
        guard !consoleBusy, consoleUpdateReady else { return }
        guard consoleCanAutoReplace else {
            consoleUpdateError = consoleReplaceBlockedReason ?? "当前目录无写入权限，请先将应用移至应用程序目录后再更新"
            return
        }
        guard let node = nodePath else {
            commandLog = "未找到可用的 Node.js"
            consoleUpdateError = commandLog
            return
        }
        isApplyingConsoleUpdate = true
        let args = consoleArguments("--apply") + ["--pid", String(ProcessInfo.processInfo.processIdentifier)]
        let workspace = workspacePath
        Task {
            let res = await Self.runProcess(executable: node, arguments: args, cwd: workspace)
            let r = try? JSONDecoder().decode(ConsoleUpdateReport.self, from: Data(res.stdout.utf8))
            if res.exitCode == 0, r?.ok == true, r?.status == "applying" {
                AppDelegate.shared?.quitForUpdate()
                return
            }
            isApplyingConsoleUpdate = false
            let message = r?.error ?? r?.reason ?? "无法启动控制台升级助手（退出码 \(res.exitCode)）"
            consoleUpdateError = message
            commandLog = "[\(Self.currentHms())] \(message)\n\(res.stderr)"
        }
    }

    func checkOfficialClientUpdate(manual: Bool) {
        guard !needsBootstrap, !isApplyingConsoleUpdate, !isCheckingClientUpdate, activeActionLabel == nil, !isSyncingGithub else { return }
        guard let node = nodePath else {
            officialUpdateError = "未找到可用的 Node.js"
            return
        }
        isCheckingClientUpdate = true
        let workspace = workspacePath
        Task {
            defer { isCheckingClientUpdate = false }
            let res = await Self.runProcess(executable: node, arguments: ["install.mjs", "update-client", "--check-only"], cwd: workspace)
            guard workspace == workspacePath else { return }
            applyOfficialReport(res)
            if manual && activeActionLabel == nil && !isSyncingGithub {
                commandLog = "[\(Self.currentHms())] $ node install.mjs update-client --check-only (exit \(res.exitCode))\n\(res.stdout)\(res.stderr)"
            }
        }
    }

    private func applyOfficialReport(_ res: CommandExecResult) {
        lastOfficialCheckAt = Self.currentHms()
        officialLatestVersion = nil
        officialUpdateAvailable = false
        let result = try? JSONDecoder().decode(ClientUpdateReport.self, from: Data(res.stdout.utf8))
        guard let r = result, res.exitCode == 0, r.ok, let latest = r.latestVersion else {
            officialUpdateError = result?.error ?? result?.hint ?? result?.reason ??
                (res.stderr.isEmpty ? "无法解析官方客户端更新结果" : res.stderr)
            return
        }
        officialUpdateError = nil
        officialLatestVersion = latest
        officialUpdateAvailable = r.updateAvailable == true
        let local = (r.afterVersion ?? r.currentVersion).map { "本机 v\($0)" } ??
            (r.status == "not_installed" ? "本机未安装" : "本机版本未知")
        if officialUpdateAvailable {
            officialUpdateNote = "发现官网新版本 v\(latest)（\(local)）"
        } else {
            officialUpdateNote = "\(local) · 官网最新 v\(latest)"
            if r.updated == true {
                officialUpdateNote += r.relaunchOk == false ? "（已安装，CDP 重启失败）" : "（已安装）"
            } else if r.isSameVersion == true {
                officialUpdateNote += "（已是最新）"
            }
        }
    }

    func runOfficialClientUpdate(reinstall: Bool = false, force: Bool = false) {
        guard !needsBootstrap, !isApplyingConsoleUpdate, !isCheckingClientUpdate, activeActionLabel == nil, !isSyncingGithub else { return }
        if !officialUpdateAvailable, !reinstall, !force, let latest = officialLatestVersion {
            if confirmDialog(title: "官方客户端更新", message: "本机已是官网最新版本 v\(latest)，是否重新下载并覆盖安装？", confirmTitle: "覆盖安装") {
                runOfficialClientUpdate(reinstall: true)
            }
            return
        }
        Task {
            guard activeActionLabel == nil, !isSyncingGithub, !isCheckingClientUpdate else { return }
            var args = ["update-client"]
            if reinstall { args.append("--reinstall") }
            if force { args.append("--force") }
            let res = await executeCliAction(label: clientUpdateLabel, subcommandArgs: args)
            applyOfficialReport(res)
            if !force, res.exitCode == 2, (res.stdout + res.stderr).contains("active_conversation_detected"),
               confirmDialog(title: "检测到活跃对话", message: "更新可能中断正在生成的回复，是否强制更新？", confirmTitle: "强制更新") {
                runOfficialClientUpdate(reinstall: reinstall, force: true)
            }
        }
    }

    func runDeploy() {
        if needsBootstrap {
            triggerManualGithubSync(force: false)
            return
        }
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
            message: "将停止 LaunchAgent 自启服务并移除当前窗口注入（恢复官方英文无主题状态）。user/config.json 个性化配置与分类卡会保留，随时可点「快速部署」重新启用。",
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
        guard FileManager.default.fileExists(atPath: installScript) else {
            errorMessage = "尚未拉取源码，请先点击「从 GitHub 更新」。"
            return CommandExecResult(exitCode: -1, stdout: "", stderr: "install.mjs missing")
        }
        activeActionProgress = nil
        activeActionLabel = label
        showLogs = true
        selectedLogTab = .command

        let stamp = Self.currentHms()
        commandLog = "[\(stamp)] $ node install.mjs \(subcommandArgs.joined(separator: " "))\n正在执行，请稍候…\n"

        let res = await Self.runProcess(
            executable: node,
            arguments: ["--disable-warning=ExperimentalWarning", installScript] + subcommandArgs,
            cwd: workspacePath
        ) { [weak self] line in
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.activeActionProgress = line
                self.commandLog = Self.recentLog(self.commandLog + line + "\n")
            }
        }
        activeActionProgress = nil

        var combined = "[\(stamp)] $ node install.mjs \(subcommandArgs.joined(separator: " ")) (exit \(res.exitCode))\n"
        if !res.stdout.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            combined += res.stdout.trimmingCharacters(in: .whitespacesAndNewlines) + "\n"
        }
        if !res.stderr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            combined += "[stderr]\n" + res.stderr.trimmingCharacters(in: .whitespacesAndNewlines) + "\n"
        }
        commandLog = Self.recentLog(combined)
        await refreshStatus()
        activeActionLabel = nil
        return res
    }

    private static func recentLog(_ text: String) -> String {
        text.split(separator: "\n", omittingEmptySubsequences: false).suffix(201).joined(separator: "\n")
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

    // MARK: - Formatting, Node Discovery & Subprocess Runner

    static func currentHms() -> String {
        let fmt = DateFormatter()
        fmt.dateFormat = "HH:mm:ss"
        return fmt.string(from: Date())
    }

    static func formatIsoToHms(_ iso: String) -> String? {
        let isoFmt = ISO8601DateFormatter()
        isoFmt.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        var dt = isoFmt.date(from: iso)
        if dt == nil {
            isoFmt.formatOptions = [.withInternetDateTime]
            dt = isoFmt.date(from: iso)
        }
        guard let date = dt else { return nil }
        let out = DateFormatter()
        out.dateFormat = "HH:mm:ss"
        return out.string(from: date)
    }

    nonisolated static func resolveNodeExecutable() -> String? {
        let fm = FileManager.default
        let home = fm.homeDirectoryForCurrentUser.path
        var candidates: [String] = [
            "\(home)/.gemini/antigravity/runtime/node/bin/node",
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

    nonisolated private static func isSupportedNode(_ execPath: String, nodeInstall: NodeInstallProcesses? = nil) -> Bool {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: execPath)
        proc.arguments = ["-p", "process.versions.node"]
        let out = Pipe()
        proc.standardOutput = out
        proc.standardError = Pipe()
        guard (try? (nodeInstall?.start(proc) ?? proc.run())) != nil else { return false }
        proc.waitUntilExit()
        guard proc.terminationStatus == 0 else { return false }
        let ver = String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let parts = ver.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3, parts.allSatisfy({ !$0.isEmpty && $0.allSatisfy(\.isNumber) }),
              let major = Int(parts[0]), let minor = Int(parts[1]) else { return false }
        return major > 22 || (major == 22 && minor >= 13)
    }

    nonisolated private static func runProcess(
        executable: String, arguments: [String], cwd: String,
        nodeInstall: NodeInstallProcesses? = nil,
        onStderrLine: (@Sendable (String) -> Void)? = nil
    ) async -> CommandExecResult {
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
                    try nodeInstall?.start(proc) ?? proc.run()
                } catch {
                    continuation.resume(returning: CommandExecResult(
                        exitCode: -1,
                        stdout: "",
                        stderr: error.localizedDescription
                    ))
                    return
                }

                let reader = StderrReader()
                errPipe.fileHandleForReading.readabilityHandler = { handle in
                    reader.read(handle, onLine: onStderrLine)
                }
                let outData = outPipe.fileHandleForReading.readDataToEndOfFile()
                proc.waitUntilExit()
                let result = CommandExecResult(
                    exitCode: proc.terminationStatus,
                    stdout: String(decoding: outData, as: UTF8.self),
                    stderr: reader.finish()
                )
                // 最后一行的 UI 更新先入队，避免命令结束后被旧进度覆盖。
                DispatchQueue.main.async { continuation.resume(returning: result) }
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

private struct DashboardBodyHeightKey: PreferenceKey {
    static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

private struct DashboardFooterHeightKey: PreferenceKey {
    static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

struct DashboardView: View {
    let delegate: AppDelegate
    @ObservedObject var vm: WorkbenchController
    private typealias HeightState = SwiftUI.State<CGFloat>
    @HeightState private var bodyHeight: CGFloat = 0
    @HeightState private var footerHeight: CGFloat = 0

    private var requiredContentHeight: CGFloat {
        guard bodyHeight > 0, footerHeight > 0 else { return 0 }
        return ceil(bodyHeight + footerHeight + 2)
    }

    private var banner: BannerSummary {
        if let action = vm.activeActionLabel {
            return BannerSummary(color: .blue, title: action, subtitle: vm.activeActionProgress ?? "正在执行后台命令，完成后将自动刷新状态")
        }
        if let err = vm.errorMessage {
            return BannerSummary(color: .red, title: "巡检异常", subtitle: err)
        }
        if vm.needsBootstrap {
            if vm.isSyncingGithub {
                return BannerSummary(
                    color: .blue,
                    title: "正在首次从 GitHub 拉取并初始化运行环境…",
                    subtitle: "完成后将自动安装后台守护并以 CDP 模式启动 Antigravity，请稍候"
                )
            }
            return BannerSummary(
                color: .blue,
                title: "尚未拉取 GitHub 云端配置与核心源码",
                subtitle: "点击下方「从 GitHub 拉取并生成」即可自动拉取 \(vm.githubRepo) (\(vm.githubBranch)) 并启动注入"
            )
        }
        guard let r = vm.report else {
            return BannerSummary(color: .secondary, title: "正在读取本机状态…", subtitle: "正在连接本地环境与 CDP 端口")
        }
        if !r.deployment.installed {
            return BannerSummary(
                color: .orange,
                title: "尚未部署运行目录",
                subtitle: "点击下方「快速部署」或「从 GitHub 更新」即可安装后台守护服务并同步最新功能"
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
            let syncTag = vm.lastGithubCommitShort.map { " · GitHub \($0)" } ?? ""
            return BannerSummary(
                color: .green,
                title: "运行正常 · 本地 CDP 实时注入已生效",
                subtitle: "客户端 v\(r.antigravity.appVersion ?? "-") · 端口 127.0.0.1:\(r.liveWindow.port.map(String.init) ?? "-")\(syncTag)"
            )
        }
        return BannerSummary(
            color: .yellow,
            title: "CDP 已连接 · 等待工作台页面就绪",
            subtitle: r.liveWindow.reason ?? "若刚启动客户端，稍候片刻或点击「单次重推注入」"
        )
    }

    var body: some View {
        VStack(spacing: 0) {
            ScrollView(.vertical, showsIndicators: true) {
                VStack(spacing: 12) {
                    headerBanner
                    if vm.consoleUpdateReady || vm.consoleUpdateAvailable || vm.consoleUpdateError != nil {
                        consoleUpdateStrip
                    }
                    cardsGrid
                    githubSyncStrip
                    clientUpdateStrip
                    actionToolbar
                    if vm.showLogs {
                        logDrawer
                    }
                }
                .padding(.horizontal, 18)
                .padding(.top, 14)
                .padding(.bottom, 14)
                .frame(maxWidth: .infinity, alignment: .topLeading)
                .background(
                    GeometryReader { geo in
                        Color.clear.preference(key: DashboardBodyHeightKey.self, value: geo.size.height)
                    }
                )
            }
            Divider()
            footerBar
                .padding(.horizontal, 18)
                .padding(.vertical, 10)
                .background(Color(nsColor: .windowBackgroundColor))
                .background(
                    GeometryReader { geo in
                        Color.clear.preference(key: DashboardFooterHeightKey.self, value: geo.size.height)
                    }
                )
        }
        .onPreferenceChange(DashboardBodyHeightKey.self) { height in
            if abs(bodyHeight - height) > 0.5 {
                bodyHeight = height
            }
        }
        .onPreferenceChange(DashboardFooterHeightKey.self) { height in
            if abs(footerHeight - height) > 0.5 {
                footerHeight = height
            }
        }
        .disabled(vm.isApplyingConsoleUpdate)
        .background(
            WindowAccessor(
                delegate: delegate,
                controller: vm,
                requiredContentHeight: requiredContentHeight,
                showLogs: vm.showLogs
            )
        )
        .frame(minWidth: 820, minHeight: 540)
        .sheet(isPresented: $vm.showGithubConfigSheet) {
            GithubConfigSheet(vm: vm)
        }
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

            Text("控制台 v\(BuildConfig.appVersion)")
                .font(.system(size: 11.5, weight: .medium).monospacedDigit())
                .foregroundColor(.primary)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(
                    Capsule().fill(Color.primary.opacity(0.06))
                )
                .overlay(
                    Capsule().stroke(Color.primary.opacity(0.14), lineWidth: 1)
                )
                .fixedSize()
            Toggle("本地刷新", isOn: $vm.autoRefresh)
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
                        value: r.map { "v\($0.node.version)\($0.node.sqliteAvailable ? " (SQLite 就绪)" : "")" } ?? (vm.nodePath != nil ? "已就绪" : "未检测到")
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

                StatusCard(title: "GitHub 同步与快速部署", icon: "arrow.triangle.2.circlepath.circle") {
                    InfoRow(
                        label: "云端版本",
                        value: {
                            if vm.isCurrentWorkspaceGitRepo { return "本地开发仓（已保护）" }
                            if vm.needsBootstrap { return "待首次拉取" }
                            if let sha = vm.lastGithubCommitShort {
                                return "\(sha) · \(vm.githubBranch)"
                            }
                            return "尚未检查 (\(vm.githubBranch))"
                        }(),
                        valueColor: vm.isCurrentWorkspaceGitRepo ? .orange : (vm.lastGithubCommitShort != nil ? .green : .blue)
                    )
                    InfoRow(
                        label: "本地部署",
                        value: {
                            if vm.needsBootstrap { return "拉取后自动生成" }
                            guard let dep = r?.deployment else { return "-" }
                            if !dep.installed { return "待首次部署" }
                            return dep.inSync ? "源码与运行目录一致" : "\(dep.changedCount) 个文件有改动待部署"
                        }(),
                        valueColor: {
                            if vm.needsBootstrap { return .blue }
                            guard let dep = r?.deployment else { return .secondary }
                            return (dep.installed && dep.inSync) ? .green : .blue
                        }()
                    )
                    InfoRow(
                        label: "回滚与配置",
                        value: (r?.deployment.rollbackAvailable == true) ? "core.prev 可回滚 · 保留分类卡" : "仅同步功能 · 保留本机分类卡",
                        valueColor: .secondary
                    )
                    if let changed = r?.deployment.changedFiles, !changed.isEmpty {
                        VStack(alignment: .leading, spacing: 2) {
                            ForEach(changed.prefix(2)) { item in
                                Text("• [\(changeTag(item.status))] \(item.file)")
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundColor(.blue)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                            }
                            if changed.count > 2 {
                                Text("…及其他 \(changed.count - 2) 个文件")
                                    .font(.system(size: 11))
                                    .foregroundColor(.secondary)
                            }
                        }
                        .padding(.top, 2)
                    } else if let msg = vm.lastGithubCommitMessage, !msg.isEmpty {
                        InfoRow(label: "最新提交", value: msg, valueColor: .secondary)
                    } else {
                        InfoRow(label: "源码目录", value: (vm.workspacePath as NSString).abbreviatingWithTildeInPath, valueColor: .secondary)
                    }
                }
            }
        }
    }

    private var githubSyncStrip: some View {
        let busy = vm.activeActionLabel != nil || vm.isSyncingGithub
        return HStack(spacing: 10) {
            Image(systemName: vm.isSyncingGithub ? "arrow.triangle.2.circlepath" : "icloud.and.arrow.down")
                .foregroundColor(vm.githubSyncError != nil ? .orange : .accentColor)
                .font(.system(size: 15, weight: .semibold))

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text("GitHub 云端同步")
                        .font(.system(size: 12.5, weight: .semibold))
                        .fixedSize()
                    Text("\(vm.githubRepo) · \(vm.githubBranch)")
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundColor(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                Text(githubStripSubtitle)
                    .font(.system(size: 11))
                    .foregroundColor(vm.githubSyncError != nil ? .orange : .secondary)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .help(githubStripSubtitle)
            }

            Spacer(minLength: 8)

            Toggle("每5分钟自动更新", isOn: $vm.autoUpdateFromGithub)
                .toggleStyle(.switch)
                .controlSize(.small)
                .font(.system(size: 11.5))
                .fixedSize()
                .layoutPriority(1)
                .disabled(vm.isCurrentWorkspaceGitRepo)

            Button("配置…") {
                vm.showGithubConfigSheet = true
            }
            .controlSize(.small)
            .fixedSize()
            .layoutPriority(1)
            .disabled(busy)

            if vm.nodePath == nil {
                Button("重试补全运行环境") { Task { await vm.prepareRuntime() } }
                    .fixedSize()
                    .layoutPriority(1)
                    .disabled(busy)
            } else if vm.needsBootstrap {
                Button {
                    vm.triggerManualGithubSync(force: false)
                } label: {
                    Label(vm.isSyncingGithub ? "拉取中…" : "从 GitHub 拉取并生成", systemImage: "icloud.and.arrow.down.fill")
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.regular)
                .fixedSize()
                .layoutPriority(1)
                .disabled(busy)
            } else {
                Button {
                    vm.triggerManualGithubSync(force: false)
                } label: {
                    Label(vm.isSyncingGithub ? "检查中…" : "立即从 GitHub 更新", systemImage: "icloud.and.arrow.down")
                }
                .controlSize(.regular)
                .fixedSize()
                .layoutPriority(1)
                .disabled(busy)
            }
        }
        .padding(.horizontal, 13)
        .padding(.vertical, 10)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(Color(nsColor: .controlBackgroundColor))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(
                    (vm.githubSyncError != nil ? Color.orange : Color.accentColor).opacity(0.28),
                    lineWidth: 1
                )
        )
    }

    private var consoleUpdateStrip: some View {
        let title = vm.consoleLatestVersion.map { "控制台新版本 v\($0)（当前 v\(BuildConfig.appVersion)）" } ?? "控制台更新"
        let subtitle = vm.consoleUpdateError ?? vm.consoleReplaceBlockedReason ?? vm.consoleUpdateNote
        return HStack(spacing: 10) {
            Circle().fill(Color.red).frame(width: 8, height: 8)
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.system(size: 12.5, weight: .semibold))
                Text(subtitle).font(.system(size: 11)).foregroundColor(.secondary).lineLimit(2).help(subtitle)
            }
            Spacer()
            if let latest = vm.consoleLatestVersion {
                Button("重启升级至 v\(latest)") { vm.applyConsoleUpdate() }
                    .buttonStyle(.borderedProminent)
                    .disabled(vm.consoleBusy || !vm.consoleCanAutoReplace || !vm.consoleUpdateReady)
            }
        }
        .padding(.horizontal, 13).padding(.vertical, 10)
        .background(RoundedRectangle(cornerRadius: 10).fill(Color(nsColor: .controlBackgroundColor)))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color.red.opacity(0.35)))
    }

    private var clientUpdateStrip: some View {
        let color: Color = vm.officialUpdateAvailable ? .red : (vm.officialUpdateError == nil ? .accentColor : .orange)
        let subtitle = vm.activeActionLabel == clientUpdateLabel
            ? (vm.activeActionProgress ?? "正在下载并更新官方客户端，请稍候…")
            : vm.needsBootstrap ? "请先从 GitHub 拉取源码" :
            (vm.isCheckingClientUpdate ? "正在检查官网版本…" : vm.officialUpdateError ?? vm.officialUpdateNote)
        return HStack(spacing: 10) {
            Image(systemName: "arrow.down.circle")
                .font(.system(size: 15, weight: .semibold))
                .foregroundColor(color)
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 5) {
                    if vm.officialUpdateAvailable { Circle().fill(Color.red).frame(width: 8, height: 8) }
                    Text("官方客户端更新")
                        .font(.system(size: 12.5, weight: .semibold))
                        .fixedSize()
                }
                Text(subtitle)
                    .font(.system(size: 11))
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .foregroundColor(vm.officialUpdateError == nil ? Color.secondary : .orange)
                    .help(subtitle)
            }
            Spacer(minLength: 8)
            Button("检查官网") { vm.checkOfficialClientUpdate(manual: true) }
                .fixedSize()
                .layoutPriority(1)
                .help(vm.lastOfficialCheckAt.map { "上次检查 \($0)" } ?? "检查官网版本")
            if vm.officialUpdateAvailable, let latest = vm.officialLatestVersion {
                Circle().fill(Color.red).frame(width: 8, height: 8)
                Button("更新至 v\(latest)") { vm.runOfficialClientUpdate() }
                    .buttonStyle(.borderedProminent)
                    .fixedSize()
                    .layoutPriority(1)
            } else {
                Button(vm.report?.antigravity.appExists == false ? "重试安装官方客户端" : "更新官方客户端") { vm.runOfficialClientUpdate() }
                    .fixedSize()
                    .layoutPriority(1)
            }
        }
        .disabled(vm.nodePath == nil || vm.needsBootstrap || vm.isCheckingClientUpdate || vm.activeActionLabel != nil || vm.isSyncingGithub)
        .padding(.horizontal, 13)
        .padding(.vertical, 10)
        .background(RoundedRectangle(cornerRadius: 10).fill(Color(nsColor: .controlBackgroundColor)))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(color.opacity(0.28), lineWidth: 1))
    }

    private var githubStripSubtitle: String {
        if vm.isSyncingGithub {
            return "正在向 GitHub 检查最新提交并同步核心功能（保留本机分类卡）…"
        }
        if vm.isCurrentWorkspaceGitRepo {
            return "当前为本地 .git 开发仓已保护防误覆盖；点右侧「配置…」可一键切换至云端托管目录"
        }
        if let err = vm.githubSyncError, !err.isEmpty {
            return "上次检查失败（\(vm.lastGithubCheckText)）：\(err)"
        }
        if let note = vm.githubSyncNote, !note.isEmpty {
            return "\(note) · 上次检查 \(vm.lastGithubCheckText)"
        }
        if vm.needsBootstrap {
            return "未检测到本地源码，点击右侧按钮即可直接从 GitHub 拉取并生成运行环境"
        }
        let autoDesc = vm.autoUpdateFromGithub ? "每 5 分钟自动检查" : "仅手动更新"
        return "\(autoDesc) · 上次检查 \(vm.lastGithubCheckText) · 仅同步功能，保留本机分类卡"
    }

    private var actionToolbar: some View {
        let busy = vm.activeActionLabel != nil || vm.isSyncingGithub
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
            .disabled(busy || vm.nodePath == nil || vm.needsBootstrap)

            Button {
                vm.runRelaunch(force: false)
            } label: {
                Label(relaunchTitle, systemImage: "power.circle")
            }
            .controlSize(.large)
            .disabled(busy || vm.nodePath == nil || vm.needsBootstrap)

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
        .padding(.vertical, 2)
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

            ScrollViewReader { proxy in
                ScrollView {
                    Text(activeLogContent)
                        .font(.system(size: 11.5, design: .monospaced))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                        .padding(10)
                        .id("logContent")
                }
                .onChange(of: vm.commandLog) { _ in
                    guard vm.selectedLogTab == .command else { return }
                    withAnimation(.easeOut(duration: 0.15)) {
                        proxy.scrollTo("logContent", anchor: .bottom)
                    }
                }
            }
            .frame(height: 150)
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
        HStack(spacing: 10) {
            Text("源码：\((vm.workspacePath as NSString).abbreviatingWithTildeInPath)")
                .font(.system(size: 11, design: .monospaced))
                .foregroundColor(.secondary)
                .lineLimit(1)
                .truncationMode(.middle)
                .help(vm.workspacePath)

            Button("切换目录…") {
                vm.chooseWorkspaceDirectory()
            }
            .controlSize(.mini)
            .fixedSize()
            .layoutPriority(1)
            .disabled(vm.activeActionLabel != nil || vm.isSyncingGithub)

            Button("打开源码") {
                vm.openInFinder(vm.workspacePath)
            }
            .controlSize(.mini)
            .fixedSize()
            .layoutPriority(1)

            if let targetDir = vm.report?.deployment.targetDir {
                Button("打开运行目录") {
                    vm.openInFinder(targetDir)
                }
                .controlSize(.mini)
                .fixedSize()
                .layoutPriority(1)
            }

            Spacer(minLength: 8)

            Button(vm.showLogs ? "隐藏日志" : "查看日志") {
                vm.showLogs.toggle()
            }
            .controlSize(.mini)
            .fixedSize()
            .layoutPriority(1)

            Text("状态 \(vm.lastUpdatedText)")
                .font(.system(size: 11))
                .foregroundColor(.secondary)
                .fixedSize()
                .layoutPriority(1)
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

struct GithubConfigSheet: View {
    @ObservedObject var vm: WorkbenchController
    private typealias DraftState = SwiftUI.State<String>
    @DraftState private var draftRepo = ""
    @DraftState private var draftBranch = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("GitHub 云端同步设置")
                .font(.system(size: 15, weight: .semibold))

            Text("控制台将从指定的公开 GitHub 仓库拉取已校验的核心源码并热部署，默认每 5 分钟检查一次（304 零限流配额），仅同步功能代码，绝不覆盖本机分类卡与 user/ 个人配置。")
                .font(.system(size: 12))
                .foregroundColor(.secondary)

            VStack(alignment: .leading, spacing: 8) {
                Text("GitHub 仓库（owner/repo）")
                    .font(.system(size: 12, weight: .medium))
                TextField("szcorsair/antigravity-workbench", text: $draftRepo)
                    .textFieldStyle(.roundedBorder)

                Text("跟踪分支")
                    .font(.system(size: 12, weight: .medium))
                    .padding(.top, 4)
                TextField("main", text: $draftBranch)
                    .textFieldStyle(.roundedBorder)
            }

            if vm.isCurrentWorkspaceGitRepo {
                HStack {
                    Text("当前目录是本地 .git 开发仓，已禁止直接覆盖。")
                        .font(.system(size: 11.5))
                        .foregroundColor(.orange)
                    Spacer()
                    Button("切换为托管目录") {
                        vm.saveGithubConfig(repo: draftRepo, branch: draftBranch)
                        vm.showGithubConfigSheet = false
                        vm.switchToManagedWorkspace(triggerSyncAfter: false)
                    }
                    .controlSize(.small)
                }
                .padding(8)
                .background(
                    RoundedRectangle(cornerRadius: 8)
                        .fill(Color.orange.opacity(0.1))
                )
            }

            HStack {
                Button("恢复默认") {
                    draftRepo = BuildConfig.defaultGithubRepo
                    draftBranch = BuildConfig.defaultGithubBranch
                }
                Spacer()
                Button("取消") {
                    vm.showGithubConfigSheet = false
                }
                Button("保存") {
                    vm.saveGithubConfig(repo: draftRepo, branch: draftBranch)
                    vm.showGithubConfigSheet = false
                }
                .buttonStyle(.borderedProminent)
            }
        }
        .padding(18)
        .frame(width: 440)
        .onAppear {
            draftRepo = vm.githubRepo
            draftBranch = vm.githubBranch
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

// 仅拦截关闭请求。尺寸、布局及其余窗口事件仍交给 SwiftUI 的代理。
private final class WindowCloseProxy: NSObject, NSWindowDelegate {
    weak var original: NSWindowDelegate?

    override func responds(to selector: Selector!) -> Bool {
        super.responds(to: selector) || original?.responds(to: selector) == true
    }

    override func forwardingTarget(for selector: Selector!) -> Any? {
        if original?.responds(to: selector) == true { return original }
        return super.forwardingTarget(for: selector)
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if AppDelegate.shared?.allowTerminate == true { return true }
        if let appDelegate = AppDelegate.shared {
            appDelegate.hideMainWindow(sender)
        } else {
            sender.orderOut(nil)
            if NSApp.activationPolicy() != .accessory {
                NSApp.setActivationPolicy(.accessory)
            }
        }
        return false
    }
}

private struct WindowAccessor: NSViewRepresentable {
    let delegate: AppDelegate
    let controller: WorkbenchController
    let requiredContentHeight: CGFloat
    let showLogs: Bool

    final class AccessorView: NSView {
        weak var owner: AppDelegate?
        private let proxy = WindowCloseProxy()
        private var didInitialFit = false
        private var lastShowLogs = false
        private var heightBeforeLogs: CGFloat?
        private var pendingCollapseRestore = false
        private var lastFittedRequiredHeight: CGFloat = 0
        fileprivate var latestRequiredContentHeight: CGFloat = 0
        fileprivate var latestShowLogs = false
        private var isFitScheduled = false
        private var collapseFallbackWorkItem: DispatchWorkItem?

        deinit {
            collapseFallbackWorkItem?.cancel()
        }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            guard let window, let owner else { return }
            owner.mainWindow = window
            window.title = "Antigravity 控制台 v\(BuildConfig.appVersion)"
            if window.delegate !== proxy {
                proxy.original = window.delegate
                window.delegate = proxy
            }
            scheduleFit(requiredContentHeight: latestRequiredContentHeight, showLogs: latestShowLogs)
        }

        func scheduleFit(requiredContentHeight: CGFloat, showLogs: Bool) {
            latestRequiredContentHeight = requiredContentHeight
            latestShowLogs = showLogs
            guard !isFitScheduled else { return }
            isFitScheduled = true
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.isFitScheduled = false
                self.fitWindowHeightIfNeeded(
                    requiredContentHeight: self.latestRequiredContentHeight,
                    showLogs: self.latestShowLogs
                )
            }
        }

        private func fitWindowHeightIfNeeded(requiredContentHeight: CGFloat, showLogs: Bool) {
            guard let window, requiredContentHeight >= 200 else { return }
            let visibleFrame = (window.screen ?? NSScreen.main)?.visibleFrame ?? window.frame
            let currentFrame = window.frame
            let titleBarHeight = max(0, currentFrame.height - window.contentLayoutRect.height)
            let maxContentHeight = max(540, visibleFrame.height - titleBarHeight - 24)
            let targetContentHeight = min(ceil(requiredContentHeight), floor(maxContentHeight))
            let currentContentHeight = window.contentLayoutRect.height

            // 1. 首次挂载适配（无动画直接贴合）
            if !didInitialFit {
                didInitialFit = true
                lastShowLogs = showLogs
                lastFittedRequiredHeight = requiredContentHeight
                let desiredWidth = min(900, floor(visibleFrame.width - 24))
                let needsHeight = currentContentHeight < targetContentHeight - 1
                let needsWidth = currentFrame.width < 880 && desiredWidth > currentFrame.width + 1
                if needsHeight || needsWidth {
                    let newContentHeight = needsHeight ? targetContentHeight : currentContentHeight
                    let newWindowWidth = needsWidth ? desiredWidth : currentFrame.width
                    applyWindowSize(
                        window: window,
                        newWidth: newWindowWidth,
                        newContentHeight: newContentHeight,
                        titleBarHeight: titleBarHeight,
                        visibleFrame: visibleFrame,
                        animate: false
                    )
                }
                return
            }

            // 2. showLogs 状态切换
            if showLogs != lastShowLogs {
                collapseFallbackWorkItem?.cancel()
                collapseFallbackWorkItem = nil
                if showLogs {
                    if !pendingCollapseRestore {
                        heightBeforeLogs = currentContentHeight
                    }
                    pendingCollapseRestore = false
                    lastShowLogs = true
                    lastFittedRequiredHeight = requiredContentHeight
                    let desiredContentHeight = min(max(currentContentHeight, targetContentHeight), floor(maxContentHeight))
                    if desiredContentHeight > currentContentHeight + 1 {
                        applyWindowSize(
                            window: window,
                            newWidth: currentFrame.width,
                            newContentHeight: desiredContentHeight,
                            titleBarHeight: titleBarHeight,
                            visibleFrame: visibleFrame,
                            animate: true
                        )
                    }
                    return
                } else {
                    lastShowLogs = false
                    pendingCollapseRestore = true
                    if requiredContentHeight < lastFittedRequiredHeight - 4 {
                        performCollapseRestore(
                            window: window,
                            requiredContentHeight: requiredContentHeight,
                            targetContentHeight: targetContentHeight,
                            maxContentHeight: maxContentHeight,
                            titleBarHeight: titleBarHeight,
                            visibleFrame: visibleFrame
                        )
                    } else {
                        let work = DispatchWorkItem { [weak self] in
                            guard let self, self.pendingCollapseRestore else { return }
                            self.collapseFallbackWorkItem = nil
                            self.fitWindowHeightIfNeeded(
                                requiredContentHeight: self.latestRequiredContentHeight,
                                showLogs: self.latestShowLogs
                            )
                        }
                        collapseFallbackWorkItem = work
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.12, execute: work)
                    }
                    return
                }
            }

            // 3. 收起日志后等待高度测量回落
            if pendingCollapseRestore {
                if requiredContentHeight < lastFittedRequiredHeight - 4 || collapseFallbackWorkItem == nil {
                    performCollapseRestore(
                        window: window,
                        requiredContentHeight: requiredContentHeight,
                        targetContentHeight: targetContentHeight,
                        maxContentHeight: maxContentHeight,
                        titleBarHeight: titleBarHeight,
                        visibleFrame: visibleFrame
                    )
                }
                return
            }

            // 4. 动态内容增长（仅在内容实际变高时扩展，不对抗用户手动缩矮）
            if requiredContentHeight > lastFittedRequiredHeight + 4 {
                lastFittedRequiredHeight = requiredContentHeight
                if currentContentHeight < targetContentHeight - 1 {
                    applyWindowSize(
                        window: window,
                        newWidth: currentFrame.width,
                        newContentHeight: targetContentHeight,
                        titleBarHeight: titleBarHeight,
                        visibleFrame: visibleFrame,
                        animate: true
                    )
                }
            } else if requiredContentHeight < lastFittedRequiredHeight - 4 {
                lastFittedRequiredHeight = requiredContentHeight
            }
        }

        private func performCollapseRestore(
            window: NSWindow,
            requiredContentHeight: CGFloat,
            targetContentHeight: CGFloat,
            maxContentHeight: CGFloat,
            titleBarHeight: CGFloat,
            visibleFrame: NSRect
        ) {
            collapseFallbackWorkItem?.cancel()
            collapseFallbackWorkItem = nil
            pendingCollapseRestore = false
            lastFittedRequiredHeight = requiredContentHeight
            guard let restoreHeight = heightBeforeLogs else { return }
            heightBeforeLogs = nil
            let desiredContentHeight = min(max(restoreHeight, targetContentHeight), floor(maxContentHeight))
            applyWindowSize(
                window: window,
                newWidth: window.frame.width,
                newContentHeight: desiredContentHeight,
                titleBarHeight: titleBarHeight,
                visibleFrame: visibleFrame,
                animate: true
            )
        }

        private func applyWindowSize(
            window: NSWindow,
            newWidth: CGFloat,
            newContentHeight: CGFloat,
            titleBarHeight: CGFloat,
            visibleFrame: NSRect,
            animate: Bool
        ) {
            let currentFrame = window.frame
            let newWindowHeight = ceil(newContentHeight + titleBarHeight)
            let roundedWidth = ceil(newWidth)
            let maxWindowHeight = max(540 + titleBarHeight, visibleFrame.height - 16)
            let clampedHeight = min(newWindowHeight, floor(maxWindowHeight))
            let maxWindowWidth = max(820, visibleFrame.width - 16)
            let clampedWidth = min(roundedWidth, floor(maxWindowWidth))

            var newOriginY = currentFrame.maxY - clampedHeight
            let minY = visibleFrame.minY + 8
            let maxY = visibleFrame.maxY - 8
            if newOriginY < minY {
                newOriginY = minY
            }
            if newOriginY + clampedHeight > maxY {
                newOriginY = max(minY, maxY - clampedHeight)
            }

            var newOriginX = currentFrame.origin.x
            let minX = visibleFrame.minX + 8
            let maxX = visibleFrame.maxX - 8
            if newOriginX + clampedWidth > maxX {
                newOriginX = max(minX, maxX - clampedWidth)
            }
            if newOriginX < minX {
                newOriginX = minX
            }

            let newFrame = NSRect(x: newOriginX, y: newOriginY, width: clampedWidth, height: clampedHeight)
            if abs(newFrame.width - currentFrame.width) <= 1 && abs(newFrame.height - currentFrame.height) <= 1 {
                return
            }
            window.setFrame(newFrame, display: true, animate: animate)
        }
    }

    func makeNSView(context: Context) -> AccessorView {
        let view = AccessorView()
        view.owner = delegate
        view.latestRequiredContentHeight = requiredContentHeight
        view.latestShowLogs = showLogs
        delegate.controller = controller
        delegate.updateBadge()
        return view
    }

    func updateNSView(_ nsView: AccessorView, context: Context) {
        nsView.scheduleFit(requiredContentHeight: requiredContentHeight, showLogs: showLogs)
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private final class Badge: NSView {
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }
    private let badge = Badge()

    func updateBadge() {
        badge.isHidden = controller?.consoleUpdateReady != true && controller?.officialUpdateAvailable != true
    }

    static weak var shared: AppDelegate?
    weak var controller: WorkbenchController?
    weak var mainWindow: NSWindow?
    var statusItem: NSStatusItem?
    var allowTerminate = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        Self.shared = self
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.image = NSImage(systemSymbolName: "slider.horizontal.3", accessibilityDescription: "Antigravity 控制台")
        item.button?.image?.isTemplate = true
        if let button = item.button {
            badge.wantsLayer = true
            badge.layer?.backgroundColor = NSColor.systemRed.cgColor
            badge.layer?.cornerRadius = 3
            badge.translatesAutoresizingMaskIntoConstraints = false
            button.addSubview(badge)
            NSLayoutConstraint.activate([
                badge.widthAnchor.constraint(equalToConstant: 6),
                badge.heightAnchor.constraint(equalToConstant: 6),
                badge.trailingAnchor.constraint(equalTo: button.trailingAnchor, constant: -3),
                badge.topAnchor.constraint(equalTo: button.topAnchor, constant: 3)
            ])
            updateBadge()
        }
        let menu = NSMenu()
        menu.delegate = self
        menu.autoenablesItems = false
        item.menu = menu
        statusItem = item
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        func add(_ title: String, _ action: Selector?, key: String = "") {
            let item = menu.addItem(withTitle: title, action: action, keyEquivalent: key)
            item.target = self
            item.isEnabled = action != nil
        }
        add("打开 Antigravity 控制台", #selector(showMainWindow))
        add("控制台 v\(BuildConfig.appVersion) · 后台运行中", nil)
        if let vm = controller {
            if vm.consoleUpdateReady, let version = vm.consoleLatestVersion {
                add("重启升级控制台至 v\(version)", #selector(upgrade))
                menu.items.last?.isEnabled = !vm.consoleBusy && vm.consoleCanAutoReplace
            }
            if vm.officialUpdateAvailable, let version = vm.officialLatestVersion {
                add("发现官方客户端 v\(version)（点击查看）", #selector(showMainWindow))
            }
        }
        menu.addItem(.separator())
        add("退出 Antigravity 控制台", #selector(quitApplication), key: "q")
    }

    @objc func upgrade() { controller?.applyConsoleUpdate() }

    func hideMainWindow(_ window: NSWindow) {
        window.orderOut(nil)
        if NSApp.activationPolicy() != .accessory {
            NSApp.setActivationPolicy(.accessory)
        }
    }

    @objc func showMainWindow() {
        if NSApp.activationPolicy() != .regular {
            NSApp.setActivationPolicy(.regular)
        }
        if mainWindow == nil {
            mainWindow = NSApp.windows.first { !($0 is NSPanel) && $0.canBecomeMain }
        }
        mainWindow?.deminiaturize(nil)
        mainWindow?.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        DispatchQueue.main.async { [weak self] in
            guard let self, NSApp.activationPolicy() == .regular else { return }
            self.mainWindow?.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showMainWindow()
        return false
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        allowTerminate = true
        if controller?.cancelNodeInstallForQuit() == true { return .terminateLater }
        return .terminateNow
    }

    @objc func quitApplication() {
        allowTerminate = true
        NSApp.terminate(nil)
    }

    func quitForUpdate() { quitApplication() }
}

@main
struct AntigravityControlApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var controller = WorkbenchController()

    var body: some Scene {
        Window("Antigravity 控制台 v\(BuildConfig.appVersion)", id: "main") {
            DashboardView(delegate: appDelegate, vm: controller)
        }
        .defaultSize(width: 900, height: 720)
        .windowResizability(.contentMinSize)
        .commands {
            CommandGroup(replacing: .newItem) {}
        }
    }
}
