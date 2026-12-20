/**
 * windows-app/main.cpp — Pure Status & Quick-Deploy Native Windows Control App
 *
 * Strictly a zero-business-logic status & deployment shell matching macos-app/main.swift:
 * - Never embeds theme CSS, runtime JS, i18n dictionary, or feature toggles.
 * - Delegates all actions to `node.exe install.mjs <status|install|relaunch|verify|rollback|uninstall>`.
 * - Native Win32 + GDI+ double-buffered UI, PerMonitorV2 DPI-aware, Unicode (UTF-8 <-> UTF-16).
 */
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <windows.h>
#include <winhttp.h>
#include <bcrypt.h>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <commctrl.h>
#include <dwmapi.h>
#include <gdiplus.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shobjidl.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <ctime>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

#include "build_config.hpp"
#include "status_model.hpp"

using namespace ag_control;

namespace {

constexpr wchar_t kWindowClass[] = L"AntigravityWorkbenchControlWnd";
constexpr wchar_t kGithubDlgClass[] = L"AntigravityGithubConfigDlg";
constexpr wchar_t kWindowTitle[] = L"Antigravity \x63A7\x5236\x53F0"; // Antigravity 控制台
constexpr wchar_t kMutexName[] = L"Local\\AntigravityWorkbenchControlSingleton";
constexpr wchar_t kRegSubKey[] = L"Software\\AntigravityWorkbenchControl";
constexpr wchar_t kRegWorkspaceValue[] = L"WorkspacePath";
constexpr wchar_t kRegGithubRepoValue[] = L"GithubRepo";
constexpr wchar_t kRegGithubBranchValue[] = L"GithubBranch";
constexpr wchar_t kRegAutoUpdateValue[] = L"AutoUpdateEnabled";

constexpr UINT kTimerAutoRefresh = 1;
constexpr UINT kTimerGithubSync = 2;
constexpr UINT kTimerStartupSync = 3;
constexpr UINT kTimerConsoleUpdate = 4;
constexpr UINT kTimerStartupConsoleCheck = 5;
constexpr UINT kTimerClientCheck = 6;
constexpr UINT kWmConsoleDone = WM_APP + 106;
constexpr UINT kWmTrayIcon = WM_APP + 107;
constexpr UINT kWmRestoreWindow = WM_APP + 108;
const UINT WM_TASKBARCREATED = RegisterWindowMessageW(L"TaskbarCreated");
constexpr UINT kAutoUpdateIntervalMs = 300000; // 5 分钟
constexpr UINT kWmStatusDone = WM_APP + 101;
constexpr UINT kWmActionDone = WM_APP + 102;
constexpr UINT kWmClientCheckDone = WM_APP + 104;
constexpr UINT kWmSyncDone = WM_APP + 103;
constexpr UINT kWmActionProgress = WM_APP + 105;
constexpr char kClientUpdateLabel[] = "正在更新官方客户端…";

enum ControlId : int {
    kIdAutoRefresh = 1001,
    kIdRefresh = 1002,
    kIdDeploy = 1003,
    kIdRelaunch = 1004,
    kIdVerify = 1005,
    kIdRollback = 1006,
    kIdUninstall = 1007,
    kIdTabCmd = 1008,
    kIdTabOut = 1009,
    kIdTabErr = 1010,
    kIdCollapseLog = 1011,
    kIdLogEdit = 1012,
    kIdChooseDir = 1013,
    kIdOpenSrc = 1014,
    kIdOpenTarget = 1015,
    kIdToggleLogs = 1016,
    kIdGhAutoUpdate = 1017,
    kIdGhConfig = 1018,
    kIdGhSync = 1019,
    kIdInstallSelf = 1020,
    kIdClientCheck,
    kIdClientUpdate,
    kIdConsoleUpdate
};

enum class ButtonStyle {
    Primary,
    Secondary,
    Danger,
    Tab
};

// MARK: - UTF-8 / UTF-16 & System Helpers

std::wstring utf8_to_wide(const std::string& s) {
    if (s.empty()) return L"";
    int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
    if (n <= 0) return L"";
    std::wstring w(static_cast<size_t>(n), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), w.data(), n);
    return w;
}

std::string wide_to_utf8(const std::wstring& w) {
    if (w.empty()) return "";
    int n = WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), nullptr, 0, nullptr, nullptr);
    if (n <= 0) return "";
    std::string s(static_cast<size_t>(n), '\0');
    WideCharToMultiByte(CP_UTF8, 0, w.data(), static_cast<int>(w.size()), s.data(), n, nullptr, nullptr);
    return s;
}

std::string trim_copy(const std::string& s) {
    size_t a = 0;
    while (a < s.size() && (s[a] == ' ' || s[a] == '\t' || s[a] == '\r' || s[a] == '\n')) ++a;
    size_t b = s.size();
    while (b > a && (s[b - 1] == ' ' || s[b - 1] == '\t' || s[b - 1] == '\r' || s[b - 1] == '\n')) --b;
    return s.substr(a, b - a);
}

std::string get_env_utf8(const wchar_t* name) {
    DWORD needed = GetEnvironmentVariableW(name, nullptr, 0);
    if (needed == 0) return "";
    std::wstring buf(needed, L'\0');
    DWORD got = GetEnvironmentVariableW(name, buf.data(), needed);
    if (got == 0) return "";
    buf.resize(got);
    return wide_to_utf8(buf);
}

std::string get_user_home() {
    std::string h = get_env_utf8(L"USERPROFILE");
    if (!h.empty()) return h;
    std::string drive = get_env_utf8(L"HOMEDRIVE");
    std::string hpath = get_env_utf8(L"HOMEPATH");
    return drive + hpath;
}

bool file_exists_utf8(const std::string& p) {
    if (p.empty()) return false;
    DWORD attr = GetFileAttributesW(utf8_to_wide(p).c_str());
    return attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY) == 0;
}

bool dir_exists_utf8(const std::string& p) {
    if (p.empty()) return false;
    DWORD attr = GetFileAttributesW(utf8_to_wide(p).c_str());
    return attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY) != 0;
}

std::string join_path(const std::string& base, const std::string& child) {
    if (base.empty()) return child;
    std::string b = base;
    while (b.size() > 3 && (b.back() == '\\' || b.back() == '/')) b.pop_back();
    if (!b.empty() && b.back() != '\\' && b.back() != '/') b.push_back('\\');
    return b + child;
}

std::string expand_workspace_template(const std::string& raw) {
    std::string s = raw;
    std::string home = get_user_home();
    if (!home.empty()) {
        if (s == "~") {
            s = home;
        } else if (s.size() >= 2 && s[0] == '~' && (s[1] == '/' || s[1] == '\\')) {
            s = home + s.substr(1);
        }
    }
    std::wstring w = utf8_to_wide(s);
    DWORD needed = ExpandEnvironmentStringsW(w.c_str(), nullptr, 0);
    if (needed > 0) {
        std::wstring expanded(needed, L'\0');
        DWORD got = ExpandEnvironmentStringsW(w.c_str(), expanded.data(), needed);
        if (got > 0) {
            if (got <= expanded.size() && expanded[got - 1] == L'\0') expanded.resize(got - 1);
            else expanded.resize(got);
            s = wide_to_utf8(expanded);
        }
    }
    for (char& c : s) {
        if (c == '/') c = '\\';
    }
    return s;
}

std::string get_exe_path() {
    wchar_t buf[MAX_PATH * 4]{};
    DWORD len = GetModuleFileNameW(nullptr, buf, static_cast<DWORD>(std::size(buf)));
    if (len == 0) return "";
    return wide_to_utf8(std::wstring(buf, len));
}

std::string get_exe_dir() {
    std::string full = get_exe_path();
    auto pos = full.find_last_of("\\/");
    if (pos == std::string::npos) return "";
    return full.substr(0, pos);
}

std::string normalize_win_path_cmp(const std::string& s) {
    std::string r = s;
    for (char& c : r) {
        if (c == '/') c = '\\';
        else if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
    }
    while (r.size() > 3 && r.back() == '\\') r.pop_back();
    return r;
}

std::string get_installed_exe_path() {
    std::string local_app_data = get_env_utf8(L"LOCALAPPDATA");
    if (local_app_data.empty()) return "";
    return join_path(join_path(local_app_data, "Programs\\Antigravity 控制台"), "Antigravity 控制台.exe");
}

bool is_running_from_installed_location() {
    std::string cur = get_exe_path();
    std::string dst = get_installed_exe_path();
    if (cur.empty() || dst.empty()) return true;
    return normalize_win_path_cmp(cur) == normalize_win_path_cmp(dst);
}

bool create_windows_shortcut(
    const std::wstring& lnk_path,
    const std::wstring& target_path,
    const std::wstring& working_dir,
    const std::wstring& description) {
    IShellLinkW* psl = nullptr;
    HRESULT hr = CoCreateInstance(CLSID_ShellLink, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&psl));
    if (FAILED(hr) || !psl) return false;

    psl->SetPath(target_path.c_str());
    if (!working_dir.empty()) psl->SetWorkingDirectory(working_dir.c_str());
    psl->SetIconLocation(target_path.c_str(), 0);
    if (!description.empty()) psl->SetDescription(description.c_str());

    IPersistFile* ppf = nullptr;
    hr = psl->QueryInterface(IID_PPV_ARGS(&ppf));
    bool ok = false;
    if (SUCCEEDED(hr) && ppf) {
        hr = ppf->Save(lnk_path.c_str(), TRUE);
        ok = SUCCEEDED(hr);
        ppf->Release();
    }
    psl->Release();
    return ok;
}

std::wstring get_known_csidl_dir(int csidl) {
    wchar_t buf[MAX_PATH]{};
    if (SUCCEEDED(SHGetFolderPathW(nullptr, csidl, nullptr, SHGFP_TYPE_CURRENT, buf))) {
        return std::wstring(buf);
    }
    return L"";
}

std::string read_registry_string(const wchar_t* value_name) {
    DWORD size = 0;
    if (RegGetValueW(HKEY_CURRENT_USER, kRegSubKey, value_name, RRF_RT_REG_SZ, nullptr, nullptr, &size) != ERROR_SUCCESS || size == 0) {
        return "";
    }
    std::wstring buf(size / sizeof(wchar_t), L'\0');
    if (RegGetValueW(HKEY_CURRENT_USER, kRegSubKey, value_name, RRF_RT_REG_SZ, nullptr, buf.data(), &size) != ERROR_SUCCESS) {
        return "";
    }
    while (!buf.empty() && buf.back() == L'\0') buf.pop_back();
    return wide_to_utf8(buf);
}

void write_registry_string(const wchar_t* value_name, const std::string& val_utf8) {
    HKEY hkey = nullptr;
    if (RegCreateKeyExW(HKEY_CURRENT_USER, kRegSubKey, 0, nullptr, 0, KEY_SET_VALUE, nullptr, &hkey, nullptr) != ERROR_SUCCESS) {
        return;
    }
    std::wstring w = utf8_to_wide(val_utf8);
    RegSetValueExW(
        hkey,
        value_name,
        0,
        REG_SZ,
        reinterpret_cast<const BYTE*>(w.c_str()),
        static_cast<DWORD>((w.size() + 1) * sizeof(wchar_t))
    );
    RegCloseKey(hkey);
}

std::optional<bool> read_registry_bool(const wchar_t* value_name) {
    DWORD val = 0;
    DWORD size = sizeof(val);
    if (RegGetValueW(HKEY_CURRENT_USER, kRegSubKey, value_name, RRF_RT_REG_DWORD, nullptr, &val, &size) != ERROR_SUCCESS) {
        return std::nullopt;
    }
    return val != 0;
}

void write_registry_bool(const wchar_t* value_name, bool val) {
    HKEY hkey = nullptr;
    if (RegCreateKeyExW(HKEY_CURRENT_USER, kRegSubKey, 0, nullptr, 0, KEY_SET_VALUE, nullptr, &hkey, nullptr) != ERROR_SUCCESS) {
        return;
    }
    DWORD dw = val ? 1 : 0;
    RegSetValueExW(hkey, value_name, 0, REG_DWORD, reinterpret_cast<const BYTE*>(&dw), sizeof(dw));
    RegCloseKey(hkey);
}

std::string read_registry_workspace() {
    return read_registry_string(kRegWorkspaceValue);
}

void write_registry_workspace(const std::string& path_utf8) {
    write_registry_string(kRegWorkspaceValue, path_utf8);
}

std::string get_managed_workspace_path() {
    std::string home = get_user_home();
    if (!home.empty()) {
        return join_path(home, ".gemini\\antigravity\\workbench-source");
    }
    return expand_workspace_template(kDefaultWorkspacePath);
}

bool is_git_workspace_dir(const std::string& dir_utf8) {
    if (dir_utf8.empty()) return false;
    std::string git_path = join_path(dir_utf8, ".git");
    return dir_exists_utf8(git_path) || file_exists_utf8(git_path);
}

std::string write_temp_bootstrap_script() {
    wchar_t tmp_dir[MAX_PATH * 2]{};
    DWORD len = GetTempPathW(static_cast<DWORD>(std::size(tmp_dir)), tmp_dir);
    if (len == 0) return "";
    std::wstring fname = L"ag-gh-bootstrap-" + std::to_wstring(GetCurrentProcessId()) + L"-" + std::to_wstring(GetTickCount64()) + L".mjs";
    std::wstring full = std::wstring(tmp_dir, len) + fname;
    HANDLE hf = CreateFileW(full.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (hf == INVALID_HANDLE_VALUE) return "";
    DWORD written = 0;
    BOOL ok = WriteFile(hf, kBootstrapScriptBytes, static_cast<DWORD>(kBootstrapScriptLen), &written, nullptr);
    CloseHandle(hf);
    if (!ok || written != static_cast<DWORD>(kBootstrapScriptLen)) {
        DeleteFileW(full.c_str());
        return "";
    }
    return wide_to_utf8(full);
}

std::string extract_hms_from_iso(const std::string& iso) {
    auto tpos = iso.find('T');
    if (tpos == std::string::npos || tpos + 9 > iso.size()) return "";
    // Parse UTC YYYY-MM-DDTHH:MM:SSZ into local HH:MM:SS when possible
    int y = 0, mo = 0, d = 0, hh = 0, mm = 0, ss = 0;
    if (std::sscanf(iso.c_str(), "%d-%d-%dT%d:%d:%d", &y, &mo, &d, &hh, &mm, &ss) == 6) {
        SYSTEMTIME utc{};
        utc.wYear = static_cast<WORD>(y);
        utc.wMonth = static_cast<WORD>(mo);
        utc.wDay = static_cast<WORD>(d);
        utc.wHour = static_cast<WORD>(hh);
        utc.wMinute = static_cast<WORD>(mm);
        utc.wSecond = static_cast<WORD>(ss);
        SYSTEMTIME local{};
        if (SystemTimeToTzSpecificLocalTime(nullptr, &utc, &local)) {
            char buf[16]{};
            std::snprintf(buf, sizeof(buf), "%02u:%02u:%02u", local.wHour, local.wMinute, local.wSecond);
            return buf;
        }
    }
    return iso.substr(tpos + 1, 8);
}

std::string current_time_hms() {
    SYSTEMTIME st{};
    GetLocalTime(&st);
    char buf[16]{};
    std::snprintf(buf, sizeof(buf), "%02u:%02u:%02u", st.wHour, st.wMinute, st.wSecond);
    return buf;
}

UINT get_window_dpi(HWND hwnd) {
    using GetDpiForWindowFn = UINT(WINAPI*)(HWND);
    static auto fn = reinterpret_cast<GetDpiForWindowFn>(
        reinterpret_cast<void*>(GetProcAddress(GetModuleHandleW(L"user32.dll"), "GetDpiForWindow"))
    );
    if (fn && hwnd) {
        UINT d = fn(hwnd);
        if (d >= 72) return d;
    }
    HDC hdc = GetDC(hwnd);
    UINT dpi = hdc ? static_cast<UINT>(GetDeviceCaps(hdc, LOGPIXELSX)) : 96;
    if (hdc) ReleaseDC(hwnd, hdc);
    return dpi >= 72 ? dpi : 96;
}

// MARK: - Subprocess Execution (Hidden Window, Deadlock-Free Pipe Reads, Timeout)

struct CommandExecResult {
    int exit_code = -1;
    std::string stdout_text;
    std::string stderr_text;
};

std::string read_pipe_all(HANDLE hPipe, const std::function<void(const std::string&)>& on_line = nullptr) {
    std::string out;
    size_t start = 0;
    auto emit = [&](size_t end) {
        if (end > start && out[end - 1] == '\r') --end;
        if (end > start) on_line(out.substr(start, end - start));
    };
    char buf[4096];
    DWORD read_bytes = 0;
    while (ReadFile(hPipe, buf, sizeof(buf), &read_bytes, nullptr) && read_bytes > 0) {
        const size_t offset = out.size();
        out.append(buf, read_bytes);
        if (!on_line) continue;
        for (size_t i = offset; i < out.size(); ++i) {
            if (out[i] != '\n') continue;
            emit(i);
            start = i + 1;
        }
    }
    if (on_line) emit(out.size());
    return out;
}

struct ActiveProcessGuard {
    std::mutex mu;
    HANDLE handle = nullptr;

    bool stopping = false;

    void set(HANDLE h) {
        std::lock_guard<std::mutex> lock(mu);
        handle = h;
        if (stopping && handle) TerminateProcess(handle, 1);
    }

    void terminate_if_active() {
        std::lock_guard<std::mutex> lock(mu);
        stopping = true;
        if (handle) {
            TerminateProcess(handle, 1);
        }
    }
};

CommandExecResult run_process_hidden(
    const std::string& exe_utf8,
    const std::vector<std::string>& args_utf8,
    const std::string& cwd_utf8,
    DWORD timeout_ms = 60000,
    ActiveProcessGuard* active_proc = nullptr,
    std::function<void(const std::string&)> on_stderr_line = nullptr) {
    CommandExecResult result;

    SECURITY_ATTRIBUTES sa{};
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;

    HANDLE out_read = nullptr, out_write = nullptr;
    HANDLE err_read = nullptr, err_write = nullptr;
    if (!CreatePipe(&out_read, &out_write, &sa, 0)) {
        result.stderr_text = "CreatePipe(stdout) failed";
        return result;
    }
    if (!CreatePipe(&err_read, &err_write, &sa, 0)) {
        CloseHandle(out_read);
        CloseHandle(out_write);
        result.stderr_text = "CreatePipe(stderr) failed";
        return result;
    }
    SetHandleInformation(out_read, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(err_read, HANDLE_FLAG_INHERIT, 0);

    STARTUPINFOW si{};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;
    si.hStdOutput = out_write;
    si.hStdError = err_write;
    si.hStdInput = nullptr;

    PROCESS_INFORMATION pi{};
    std::wstring cmdline = utf8_to_wide(build_windows_command_line(exe_utf8, args_utf8));
    std::wstring app_w = utf8_to_wide(exe_utf8);
    std::wstring cwd_w = dir_exists_utf8(cwd_utf8) ? utf8_to_wide(cwd_utf8) : L"";

    BOOL ok = CreateProcessW(
        app_w.empty() ? nullptr : app_w.c_str(),
        cmdline.data(),
        nullptr,
        nullptr,
        TRUE,
        CREATE_NO_WINDOW,
        nullptr,
        cwd_w.empty() ? nullptr : cwd_w.c_str(),
        &si,
        &pi
    );

    CloseHandle(out_write);
    CloseHandle(err_write);

    if (!ok) {
        DWORD err = GetLastError();
        CloseHandle(out_read);
        CloseHandle(err_read);
        result.stderr_text = "CreateProcessW failed (error " + std::to_string(err) + ")";
        return result;
    }

    if (active_proc) {
        active_proc->set(pi.hProcess);
    }

    std::string out_buf;
    std::string err_buf;
    std::thread t_out([&]() { out_buf = read_pipe_all(out_read); });
    std::thread t_err([&]() { err_buf = read_pipe_all(err_read, on_stderr_line); });

    DWORD wait_rc = WaitForSingleObject(pi.hProcess, timeout_ms);
    bool timed_out = (wait_rc == WAIT_TIMEOUT);
    if (timed_out) {
        TerminateProcess(pi.hProcess, 124);
        WaitForSingleObject(pi.hProcess, 2000);
    }

    DWORD exit_code = 1;
    GetExitCodeProcess(pi.hProcess, &exit_code);

    if (active_proc) {
        active_proc->set(nullptr);
    }

    t_out.join();
    t_err.join();
    CloseHandle(out_read);
    CloseHandle(err_read);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);

    result.exit_code = timed_out ? 124 : static_cast<int>(exit_code);
    result.stdout_text = std::move(out_buf);
    result.stderr_text = timed_out
        ? (err_buf.empty() ? "Command timed out" : err_buf + "\n[Command timed out]")
        : std::move(err_buf);
    return result;
}

// MARK: - Node.js (>= 22.13.0) Discovery

bool is_supported_node_binary(const std::string& exe_path, ActiveProcessGuard* active_proc = nullptr) {
    if (!file_exists_utf8(exe_path)) return false;
    auto res = run_process_hidden(exe_path, {"-p", "process.versions.node"}, "", 4000, active_proc);
    if (res.exit_code != 0) return false;
    return parse_node_version_supported(trim_copy(res.stdout_text));
}

void collect_versioned_node_bins(const std::string& root_dir, const std::string& sub_rel, std::vector<std::string>& out) {
    if (!dir_exists_utf8(root_dir)) return;
    WIN32_FIND_DATAW fd{};
    std::wstring pattern = utf8_to_wide(join_path(root_dir, "*"));
    HANDLE hFind = FindFirstFileW(pattern.c_str(), &fd);
    if (hFind == INVALID_HANDLE_VALUE) return;
    std::vector<std::string> dirs;
    do {
        if ((fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
            std::wstring name = fd.cFileName;
            if (name != L"." && name != L"..") {
                dirs.push_back(wide_to_utf8(name));
            }
        }
    } while (FindNextFileW(hFind, &fd));
    FindClose(hFind);
    std::sort(dirs.begin(), dirs.end(), std::greater<std::string>());
    for (const auto& d : dirs) {
        out.push_back(join_path(join_path(root_dir, d), sub_rel));
    }
}

namespace fs = std::filesystem;

fs::path node_root() {
    return fs::path(utf8_to_wide(get_user_home())) / L".gemini\\antigravity\\runtime";
}

using NodeProgress = std::function<void(const std::string&)>;

struct NodeHash {
    BCRYPT_ALG_HANDLE algorithm = nullptr;
    BCRYPT_HASH_HANDLE handle = nullptr;
    ~NodeHash() {
        if (handle) BCryptDestroyHash(handle);
        if (algorithm) BCryptCloseAlgorithmProvider(algorithm, 0);
    }
    void start() {
        if (BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0) < 0 ||
            BCryptCreateHash(algorithm, &handle, nullptr, 0, nullptr, 0, 0) < 0)
            throw std::runtime_error("无法初始化 SHA-256");
    }
    std::string finish() {
        unsigned char bytes[32];
        if (BCryptFinishHash(handle, bytes, sizeof bytes, 0) < 0) throw std::runtime_error("SHA-256 计算失败");
        std::ostringstream out;
        for (auto b : bytes) out << std::hex << std::setw(2) << std::setfill('0') << int(b);
        return out.str();
    }
};

void check_node_cancelled(const std::atomic<bool>* shutting_down) {
    if (shutting_down->load()) throw std::runtime_error("控制台已退出，取消补全运行环境");
}

std::string download_node_file(const std::string& resource, const fs::path& archive,
                               const NodeProgress& progress, const std::atomic<bool>* shutting_down) {
    check_node_cancelled(shutting_down);
    using Internet = std::unique_ptr<void, decltype(&WinHttpCloseHandle)>;
    Internet session(WinHttpOpen(L"AntigravityWorkbench", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
        nullptr, nullptr, 0), WinHttpCloseHandle);
    if (!session || !WinHttpSetTimeouts(session.get(), 15000, 15000, 30000, 30000))
        throw std::runtime_error("无法初始化 WinHTTP");
    Internet host(WinHttpConnect(session.get(), L"nodejs.org", INTERNET_DEFAULT_HTTPS_PORT, 0), WinHttpCloseHandle);
    if (!host) throw std::runtime_error("无法连接 nodejs.org");
    Internet request(WinHttpOpenRequest(host.get(), L"GET", utf8_to_wide("/dist/" + resource).c_str(),
        nullptr, nullptr, nullptr, WINHTTP_FLAG_SECURE), WinHttpCloseHandle);
    DWORD policy = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
    if (!request || !WinHttpSetOption(request.get(), WINHTTP_OPTION_REDIRECT_POLICY, &policy, sizeof policy) ||
        !WinHttpSendRequest(request.get(), nullptr, 0, nullptr, 0, 0, 0) ||
        !WinHttpReceiveResponse(request.get(), nullptr))
        throw std::runtime_error("Node.js 请求失败或超时，请检查网络");
    DWORD status = 0, len = sizeof status;
    if (!WinHttpQueryHeaders(request.get(), WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            nullptr, &status, &len, nullptr) || status != 200)
        throw std::runtime_error("Node.js 响应异常，禁止重定向，HTTP " + std::to_string(status));
    DWORD total = 0;
    len = sizeof total;
    bool known = WinHttpQueryHeaders(request.get(), WINHTTP_QUERY_CONTENT_LENGTH | WINHTTP_QUERY_FLAG_NUMBER,
        nullptr, &total, &len, nullptr);
    if (!known && GetLastError() != ERROR_WINHTTP_HEADER_NOT_FOUND) throw std::runtime_error("无效的下载长度");
    const DWORD limit = archive.empty() ? 1048576 : 134217728;
    if (total > limit) throw std::runtime_error("Node.js 下载超过大小限制");
    std::string manifest;
    std::ofstream output;
    NodeHash hash;
    if (!archive.empty()) {
        output.open(archive, std::ios::binary);
        if (!output) throw std::runtime_error("无法创建 Node.js 暂存文件");
        hash.start();
    }
    using Clock = std::chrono::steady_clock;
    auto start = Clock::now();
    double last = -1;
    DWORD size = 0;
    for (;;) {
        check_node_cancelled(shutting_down);
        unsigned char data[65536];
        DWORD count = 0;
        if (!WinHttpReadData(request.get(), data, sizeof data, &count)) throw std::runtime_error("Node.js 下载中断或超时");
        if (!count) break;
        size += count;
        if (size > limit) throw std::runtime_error("Node.js 下载超过大小限制");
        const double seconds = std::chrono::duration<double>(Clock::now() - start).count();
        if (seconds > 300) throw std::runtime_error("Node.js 下载超时");
        if (archive.empty()) {
            manifest.append(reinterpret_cast<char*>(data), count);
            continue;
        }
        if (!output.write(reinterpret_cast<char*>(data), count)) throw std::runtime_error("写入 Node.js 暂存文件失败");
        if (BCryptHashData(hash.handle, data, count, 0) < 0) throw std::runtime_error("SHA-256 计算失败");
        if (seconds - last >= 0.5 || size == total) {
            std::ostringstream msg;
            msg << "Node.js " << std::fixed << std::setprecision(1);
            if (total) msg << 100.0 * size / total << "% ";
            msg << size / 1048576.0 << " MB · " << size / 1048576.0 / std::max(0.001, seconds) << " MB/s";
            progress(msg.str());
            last = seconds;
        }
    }
    if (!size || (known && size != total)) throw std::runtime_error("Node.js 下载长度不符");
    if (archive.empty()) return manifest;
    output.close();
    if (!output) throw std::runtime_error("保存 Node.js 压缩包失败");
    return hash.finish();
}

void install_private_node(const NodeProgress& progress, ActiveProcessGuard* active_proc,
                          const std::atomic<bool>* shutting_down) {
    auto cpu = get_env_utf8(L"PROCESSOR_ARCHITEW6432");
    if (cpu.empty()) cpu = get_env_utf8(L"PROCESSOR_ARCHITECTURE");
    const std::string arch = cpu == "ARM64" ? "arm64" : cpu == "AMD64" ? "x64" : "";
    if (arch.empty()) throw std::runtime_error("不支持的 Windows 芯片架构");
    const auto root = node_root();
    const auto id = std::to_wstring(GetCurrentProcessId()) + L"-" + std::to_wstring(GetTickCount64());
    const auto stage = root / (L".staging-" + id);
    const auto backup = root / (L".bak-" + id);
    const auto target = root / L"node";
    if (!fs::create_directories(stage)) throw std::runtime_error("暂存目录已存在");
    struct Cleanup {
        fs::path dir;
        const NodeProgress& progress;
        ~Cleanup() noexcept {
            try {
                std::error_code ec;
                fs::remove_all(dir, ec);
                if (ec) progress("暂存目录清理失败，请检查权限");
            } catch (...) {
                // 异常展开期间，清理和进度回调都不能让异常逃出析构函数。
            }
        }
    } cleanup{stage, progress};
    progress("正在获取 Node.js 官方校验清单…");
    auto manifest = download_node_file("latest-v22.x/SHASUMS256.txt", {}, progress, shutting_down);
    check_node_cancelled(shutting_down);
    auto release = parse_node_release(manifest, arch);
    if (!release) throw std::runtime_error("未找到满足 22.13.0 要求的官方 Node.js 22.x");
    auto digest = download_node_file("v" + release->version + "/" + release->filename,
                                     stage / L"node.zip", progress, shutting_down);
    if (_stricmp(digest.c_str(), release->hash.c_str()) != 0) throw std::runtime_error("Node.js SHA-256 校验失败");
    check_node_cancelled(shutting_down);
    progress("正在安全解压并验证 Node.js…");
    // 以 runtime 为工作目录，只把生成的目录名放入脚本，用户路径由 PowerShell 解析。
    const std::string script = std::string("$ErrorActionPreference='Stop'\n") + kExpandNodeArchive +
        "\n$stage = [IO.Path]::Combine([Environment]::CurrentDirectory, '" + wide_to_utf8(stage.filename().wstring()) + "')"
        "\nExpand-NodeArchive (Join-Path $stage 'node.zip') (Join-Path $stage 'node') '" +
        release->filename.substr(0, release->filename.size() - 4) + "'";
    auto ps = join_path(get_env_utf8(L"SystemRoot"), "System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    auto result = run_process_hidden(ps, {"-NoProfile", "-NonInteractive", "-Command", script},
        wide_to_utf8(root.wstring()), 120000, active_proc);
    check_node_cancelled(shutting_down);
    if (result.exit_code != 0) throw std::runtime_error("Node.js 解压失败，路径非法、权限不足或超时");
    if (!is_supported_node_binary(wide_to_utf8((stage / L"node/node.exe").wstring()), active_proc))
        throw std::runtime_error("解压后的 Node.js 版本不合格");
    const bool existing = fs::exists(target);
    check_node_cancelled(shutting_down);
    if (existing) fs::rename(target, backup);
    std::error_code ec;
    fs::rename(stage / L"node", target, ec);
    if (ec) {
        if (existing) fs::rename(backup, target);
        throw std::runtime_error("无法替换 Node.js，请检查目录权限");
    }
    if (existing) { std::error_code rm_ec; fs::remove_all(backup, rm_ec); }
}

std::string resolve_node_executable() {
    auto managed = wide_to_utf8((node_root() / L"node" / L"node.exe").wstring());
    if (is_supported_node_binary(managed)) return managed;
    std::vector<std::string> candidates;

    // 1. Check PATH via `where.exe node`
    std::string sys_dir = get_env_utf8(L"SystemRoot");
    std::string where_exe = sys_dir.empty() ? "C:\\Windows\\System32\\where.exe" : join_path(sys_dir, "System32\\where.exe");
    if (file_exists_utf8(where_exe)) {
        auto wres = run_process_hidden(where_exe, {"node.exe"}, "", 3000);
        if (wres.exit_code == 0) {
            std::istringstream iss(wres.stdout_text);
            std::string line;
            while (std::getline(iss, line)) {
                line = trim_copy(line);
                if (!line.empty()) candidates.push_back(line);
            }
        }
    }

    // 2. Common Windows installer & version manager locations
    std::string pf = get_env_utf8(L"ProgramFiles");
    std::string pf86 = get_env_utf8(L"ProgramFiles(x86)");
    std::string local_app = get_env_utf8(L"LOCALAPPDATA");
    std::string app_data = get_env_utf8(L"APPDATA");
    std::string home = get_user_home();
    std::string nvm_symlink = get_env_utf8(L"NVM_SYMLINK");
    std::string nvm_home = get_env_utf8(L"NVM_HOME");

    if (!pf.empty()) candidates.push_back(join_path(pf, "nodejs\\node.exe"));
    if (!local_app.empty()) candidates.push_back(join_path(local_app, "Programs\\nodejs\\node.exe"));
    if (!pf86.empty()) candidates.push_back(join_path(pf86, "nodejs\\node.exe"));
    if (!nvm_symlink.empty()) candidates.push_back(join_path(nvm_symlink, "node.exe"));
    if (!home.empty()) {
        candidates.push_back(join_path(home, ".volta\\bin\\node.exe"));
        candidates.push_back(join_path(home, "scoop\\apps\\nodejs-lts\\current\\node.exe"));
        candidates.push_back(join_path(home, "scoop\\apps\\nodejs\\current\\node.exe"));
    }
    if (!nvm_home.empty()) collect_versioned_node_bins(nvm_home, "node.exe", candidates);
    if (!app_data.empty()) {
        collect_versioned_node_bins(join_path(app_data, "nvm"), "node.exe", candidates);
        collect_versioned_node_bins(join_path(app_data, "fnm\\node-versions"), "installation\\node.exe", candidates);
    }
    if (!home.empty()) {
        collect_versioned_node_bins(join_path(home, ".fnm\\node-versions"), "installation\\node.exe", candidates);
    }
    if (!local_app.empty()) {
        collect_versioned_node_bins(join_path(local_app, "mise\\installs\\node"), "node.exe", candidates);
    }

    std::vector<std::string> seen;
    for (const auto& c : candidates) {
        std::string low = c;
        for (char& ch : low) {
            if (ch == '/') ch = '\\';
            else if (ch >= 'A' && ch <= 'Z') ch = static_cast<char>(ch - 'A' + 'a');
        }
        if (std::find(seen.begin(), seen.end(), low) != seen.end()) continue;
        seen.push_back(low);
        if (is_supported_node_binary(c)) {
            return c;
        }
    }
    return "";
}

// MARK: - GDI+ Drawing Palette & Helpers

Gdiplus::Color tone_gdi_color(Tone t) {
    switch (t) {
        case Tone::Green:  return Gdiplus::Color(255, 22, 163, 74);
        case Tone::Blue:   return Gdiplus::Color(255, 37, 99, 235);
        case Tone::Orange: return Gdiplus::Color(255, 217, 119, 6);
        case Tone::Yellow: return Gdiplus::Color(255, 202, 138, 4);
        case Tone::Red:    return Gdiplus::Color(255, 220, 38, 38);
        default:           return Gdiplus::Color(255, 107, 114, 128);
    }
}

Gdiplus::Color tone_text_color(Tone t) {
    switch (t) {
        case Tone::Green:  return Gdiplus::Color(255, 21, 128, 61);
        case Tone::Blue:   return Gdiplus::Color(255, 29, 78, 216);
        case Tone::Orange: return Gdiplus::Color(255, 180, 83, 9);
        case Tone::Yellow: return Gdiplus::Color(255, 161, 98, 7);
        case Tone::Red:    return Gdiplus::Color(255, 185, 28, 28);
        default:           return Gdiplus::Color(255, 100, 116, 139);
    }
}

void add_rounded_rect(Gdiplus::GraphicsPath& path, float x, float y, float w, float h, float r) {
    float d = std::min(r * 2.0f, std::min(w, h));
    path.AddArc(x, y, d, d, 180.0f, 90.0f);
    path.AddArc(x + w - d, y, d, d, 270.0f, 90.0f);
    path.AddArc(x + w - d, y + h - d, d, d, 0.0f, 90.0f);
    path.AddArc(x, y + h - d, d, d, 90.0f, 90.0f);
    path.CloseFigure();
}

void draw_rounded_box(
    Gdiplus::Graphics& g,
    const Rect& rc,
    float radius,
    const Gdiplus::Color& fill,
    const Gdiplus::Color& stroke,
    float stroke_w = 1.0f) {
    Gdiplus::GraphicsPath path;
    add_rounded_rect(path, static_cast<float>(rc.x), static_cast<float>(rc.y), static_cast<float>(rc.w - 1), static_cast<float>(rc.h - 1), radius);
    Gdiplus::SolidBrush br(fill);
    g.FillPath(&br, &path);
    Gdiplus::Pen pen(stroke, stroke_w);
    g.DrawPath(&pen, &path);
}

void draw_text_line(
    Gdiplus::Graphics& g,
    const std::string& utf8_text,
    const Gdiplus::Font& font,
    const Gdiplus::Color& color,
    float x,
    float y,
    float w,
    float h,
    Gdiplus::StringTrimming trimming = Gdiplus::StringTrimmingEllipsisCharacter,
    Gdiplus::StringAlignment align = Gdiplus::StringAlignmentNear) {
    std::wstring wtext = utf8_to_wide(utf8_text);
    Gdiplus::SolidBrush brush(color);
    Gdiplus::StringFormat fmt;
    fmt.SetAlignment(align);
    fmt.SetLineAlignment(Gdiplus::StringAlignmentCenter);
    fmt.SetTrimming(trimming);
    fmt.SetFormatFlags(Gdiplus::StringFormatFlagsNoWrap);
    Gdiplus::RectF box(x, y, std::max(1.0f, w), std::max(1.0f, h));
    g.DrawString(wtext.c_str(), -1, &font, box, &fmt, &brush);
}

void draw_text_wrap(
    Gdiplus::Graphics& g,
    const std::string& utf8_text,
    const Gdiplus::Font& font,
    const Gdiplus::Color& color,
    float x,
    float y,
    float w,
    float h) {
    std::wstring wtext = utf8_to_wide(utf8_text);
    Gdiplus::SolidBrush brush(color);
    Gdiplus::StringFormat fmt;
    fmt.SetAlignment(Gdiplus::StringAlignmentNear);
    fmt.SetLineAlignment(Gdiplus::StringAlignmentNear);
    fmt.SetTrimming(Gdiplus::StringTrimmingEllipsisWord);
    Gdiplus::RectF box(x, y, std::max(1.0f, w), std::max(1.0f, h));
    g.DrawString(wtext.c_str(), -1, &font, box, &fmt, &brush);
}

// MARK: - Main Controller Window

struct ActionPayload {
    bool installing_node = false;
    std::vector<std::string> subcommand_args;
    std::string stamp;
    bool is_relaunch = false;
    bool is_force_relaunch = false;
    bool is_auto_post_bootstrap = false;
    CommandExecResult result;
};

struct StatusPayload {
    CommandExecResult result;
};

struct SyncPayload {
    bool manual = false;
    bool used_bootstrap = false;
    std::string stamp;
    std::string cmd_preview;
    CommandExecResult result;
};

struct GithubConfigModalResult {
    bool saved = false;
    bool switch_to_managed = false;
    std::string repo;
    std::string branch;
};

struct GithubConfigModalState {
    HWND owner = nullptr;
    HWND dlg = nullptr;
    HWND hEditRepo = nullptr;
    HWND hEditBranch = nullptr;
    HFONT hfUi = nullptr;
    bool is_git_workspace = false;
    bool done = false;
    GithubConfigModalResult result;
};

constexpr int kDlgIdEditRepo = 2001;
constexpr int kDlgIdEditBranch = 2002;
constexpr int kDlgIdBtnReset = 2003;
constexpr int kDlgIdBtnManaged = 2004;
constexpr int kDlgIdBtnSave = 2005;
constexpr int kDlgIdBtnCancel = 2006;

std::string get_window_text_utf8(HWND h) {
    int len = GetWindowTextLengthW(h);
    if (len <= 0) return "";
    std::wstring buf(static_cast<size_t>(len) + 1, L'\0');
    int got = GetWindowTextW(h, buf.data(), len + 1);
    buf.resize(got > 0 ? static_cast<size_t>(got) : 0);
    return wide_to_utf8(buf);
}

LRESULT CALLBACK GithubConfigDlgProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    GithubConfigModalState* st = nullptr;
    if (msg == WM_NCCREATE) {
        auto* cs = reinterpret_cast<CREATESTRUCTW*>(lp);
        st = reinterpret_cast<GithubConfigModalState*>(cs->lpCreateParams);
        st->dlg = hwnd;
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(st));
        return TRUE;
    }
    st = reinterpret_cast<GithubConfigModalState*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
    if (!st) return DefWindowProcW(hwnd, msg, wp, lp);

    switch (msg) {
        case WM_COMMAND: {
            int id = LOWORD(wp);
            if (id == kDlgIdBtnReset) {
                SetWindowTextW(st->hEditRepo, utf8_to_wide(kDefaultGithubRepo).c_str());
                SetWindowTextW(st->hEditBranch, utf8_to_wide(kDefaultGithubBranch).c_str());
                return 0;
            }
            if (id == kDlgIdBtnManaged) {
                st->result.repo = trim_copy(get_window_text_utf8(st->hEditRepo));
                st->result.branch = trim_copy(get_window_text_utf8(st->hEditBranch));
                st->result.saved = true;
                st->result.switch_to_managed = true;
                st->done = true;
                DestroyWindow(hwnd);
                return 0;
            }
            if (id == kDlgIdBtnSave || id == IDOK) {
                st->result.repo = trim_copy(get_window_text_utf8(st->hEditRepo));
                st->result.branch = trim_copy(get_window_text_utf8(st->hEditBranch));
                st->result.saved = true;
                st->done = true;
                DestroyWindow(hwnd);
                return 0;
            }
            if (id == kDlgIdBtnCancel || id == IDCANCEL) {
                st->done = true;
                DestroyWindow(hwnd);
                return 0;
            }
            break;
        }
        case WM_CLOSE:
            st->done = true;
            DestroyWindow(hwnd);
            return 0;
        default:
            break;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

GithubConfigModalResult show_github_config_modal(
    HWND owner,
    float dpi_scale,
    HFONT hfUi,
    const std::string& cur_repo,
    const std::string& cur_branch,
    bool is_git_workspace) {
    static bool registered = false;
    HINSTANCE hInst = GetModuleHandleW(nullptr);
    if (!registered) {
        WNDCLASSEXW wc{};
        wc.cbSize = sizeof(wc);
        wc.lpfnWndProc = GithubConfigDlgProc;
        wc.hInstance = hInst;
        wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
        wc.hbrBackground = reinterpret_cast<HBRUSH>(COLOR_BTNFACE + 1);
        wc.lpszClassName = kGithubDlgClass;
        RegisterClassExW(&wc);
        registered = true;
    }

    auto s = [dpi_scale](int px) { return std::max(1, static_cast<int>(std::lround(px * dpi_scale))); };
    GithubConfigModalState st;
    st.owner = owner;
    st.hfUi = hfUi;
    st.is_git_workspace = is_git_workspace;
    st.result.repo = cur_repo;
    st.result.branch = cur_branch;

    int cw = s(440);
    int ch = is_git_workspace ? s(276) : s(232);
    DWORD style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU;
    RECT wr{0, 0, cw, ch};
    AdjustWindowRectEx(&wr, style, FALSE, WS_EX_DLGMODALFRAME);
    int ww = wr.right - wr.left;
    int wh = wr.bottom - wr.top;

    RECT pr{};
    GetWindowRect(owner, &pr);
    int x = pr.left + (pr.right - pr.left - ww) / 2;
    int y = pr.top + (pr.bottom - pr.top - wh) / 2;

    HWND dlg = CreateWindowExW(
        WS_EX_DLGMODALFRAME,
        kGithubDlgClass,
        utf8_to_wide("GitHub 云端同步设置").c_str(),
        style,
        x, y, ww, wh,
        owner, nullptr, hInst, &st
    );
    if (!dlg) return st.result;

    auto mk = [&](const wchar_t* cls, const std::string& text, DWORD st_flags, DWORD ex_flags, int cx, int cy, int w, int h, int id) {
        HWND ctrl = CreateWindowExW(
            ex_flags, cls, utf8_to_wide(text).c_str(),
            WS_CHILD | WS_VISIBLE | st_flags,
            cx, cy, w, h, dlg, reinterpret_cast<HMENU>(static_cast<intptr_t>(id)), hInst, nullptr
        );
        if (ctrl && hfUi) SendMessageW(ctrl, WM_SETFONT, reinterpret_cast<WPARAM>(hfUi), TRUE);
        return ctrl;
    };

    int pad = s(16);
    int iw = cw - pad * 2;
    int cy = pad;
    mk(L"STATIC", "控制台将从公开 GitHub 仓库拉取已校验核心源码并热部署，仅同步功能代码，绝不覆盖本机分类卡与 user/ 个人配置。", 0, 0, pad, cy, iw, s(36), 0);
    cy += s(44);

    mk(L"STATIC", "GitHub 仓库（owner/repo）：", 0, 0, pad, cy, iw, s(18), 0);
    cy += s(22);
    st.hEditRepo = mk(L"EDIT", cur_repo, WS_TABSTOP | ES_AUTOHSCROLL, WS_EX_CLIENTEDGE, pad, cy, iw, s(26), kDlgIdEditRepo);
    cy += s(36);

    mk(L"STATIC", "跟踪分支：", 0, 0, pad, cy, iw, s(18), 0);
    cy += s(22);
    st.hEditBranch = mk(L"EDIT", cur_branch, WS_TABSTOP | ES_AUTOHSCROLL, WS_EX_CLIENTEDGE, pad, cy, iw, s(26), kDlgIdEditBranch);
    cy += s(36);

    if (is_git_workspace) {
        mk(L"STATIC", "当前目录为本地 .git 开发仓（已防覆盖）：", 0, 0, pad, cy + s(4), s(255), s(20), 0);
        mk(L"BUTTON", "切换为托管目录", WS_TABSTOP | BS_PUSHBUTTON, 0, pad + iw - s(132), cy, s(132), s(28), kDlgIdBtnManaged);
        cy += s(40);
    }

    int by = ch - pad - s(30);
    mk(L"BUTTON", "恢复默认", WS_TABSTOP | BS_PUSHBUTTON, 0, pad, by, s(86), s(30), kDlgIdBtnReset);
    mk(L"BUTTON", "保存", WS_TABSTOP | BS_DEFPUSHBUTTON, 0, pad + iw - s(78), by, s(78), s(30), kDlgIdBtnSave);
    mk(L"BUTTON", "取消", WS_TABSTOP | BS_PUSHBUTTON, 0, pad + iw - s(164), by, s(78), s(30), kDlgIdBtnCancel);

    EnableWindow(owner, FALSE);
    ShowWindow(dlg, SW_SHOW);
    UpdateWindow(dlg);
    SetFocus(st.hEditRepo);

    MSG m{};
    while (!st.done && GetMessageW(&m, nullptr, 0, 0) > 0) {
        if (m.message == WM_KEYDOWN && m.wParam == VK_ESCAPE) {
            SendMessageW(dlg, WM_COMMAND, kDlgIdBtnCancel, 0);
            continue;
        }
        if (!IsDialogMessageW(dlg, &m)) {
            TranslateMessage(&m);
            DispatchMessageW(&m);
        }
    }

    EnableWindow(owner, TRUE);
    SetForegroundWindow(owner);
    SetActiveWindow(owner);
    return st.result;
}

class ControlWindow {
public:
    HWND hwnd = nullptr;
    UINT dpi = 96;
    float dpi_scale = 1.0f;

    std::string workspace_path;
    std::string node_path;
    std::optional<StatusReport> report;
    std::string error_message;
    bool needs_bootstrap = false;
    bool attempted_client_install = false;
    bool initial_client_check = true;
    bool pending_auto_relaunch_after_bootstrap = false;
    bool show_self_install_btn = false;
    HANDLE* singleton_mutex_ptr = nullptr;
    std::string active_action_label;
    std::string active_action_progress;
    std::string command_log =
        "就绪。支持直接从 GitHub 拉取已验证核心源码并热部署（保留每台电脑独立的分类卡与个人开关）。";
    bool auto_refresh = true;
    bool show_logs = false;
    LogTab selected_log_tab = LogTab::Command;
    std::string last_updated = "--:--:--";

    bool checking_console = false;
    bool applying_console = false;
    bool startup_check_pending = true;
    ConsoleUpdateReport console_upd;
    std::string console_update_error;
    std::string console_workspace, console_repo;
    ActiveProcessGuard console_check_proc;
    std::thread console_check_thread;
    CommandExecResult console_check_result;
    HWND hBtnConsoleUpdate = nullptr;
    bool is_quitting = false;
    NOTIFYICONDATAW tray{};
    HICON tray_badge = nullptr;

    bool checking_client = false;
    ClientUpdateReport official;
    std::string official_note = "尚未检查官网版本";
    std::string official_error;
    ActiveProcessGuard client_check_proc;
    std::thread client_check_thread;
    CommandExecResult client_check_result;
    HWND hBtnClientCheck = nullptr;
    HWND hBtnClientUpdate = nullptr;

    // GitHub sync state
    std::string github_repo;
    std::string github_branch;
    bool auto_update_github = true;
    bool is_syncing_github = false;
    std::string last_github_check = "尚未检查";
    std::string last_github_commit_short;
    std::string last_github_commit_message;
    std::string github_sync_note;
    std::string github_sync_error;

    bool is_refreshing = false;
    std::atomic<bool> shutting_down{false};
    ActiveProcessGuard active_refresh_proc;
    ActiveProcessGuard active_action_proc;
    ActiveProcessGuard active_sync_proc;
    std::thread refresh_thread;
    std::thread action_thread;
    std::thread sync_thread;

    DashboardLayout layout{};
    HWND hovered_btn = nullptr;

    // Child controls
    HWND hAutoRefresh = nullptr;
    HWND hBtnRefresh = nullptr;
    HWND hChkAutoUpdate = nullptr;
    HWND hBtnGhConfig = nullptr;
    HWND hBtnGhSync = nullptr;
    HWND hBtnDeploy = nullptr;
    HWND hBtnRelaunch = nullptr;
    HWND hBtnVerify = nullptr;
    HWND hBtnRollback = nullptr;
    HWND hBtnUninstall = nullptr;
    HWND hTabCmd = nullptr;
    HWND hTabOut = nullptr;
    HWND hTabErr = nullptr;
    HWND hBtnCollapseLog = nullptr;
    HWND hLogEdit = nullptr;
    HWND hBtnInstallSelf = nullptr;
    HWND hBtnChooseDir = nullptr;
    HWND hBtnOpenSrc = nullptr;
    HWND hBtnOpenTarget = nullptr;
    HWND hBtnToggleLogs = nullptr;

    HFONT hfUi = nullptr;
    HFONT hfMono = nullptr;
    HBRUSH hbrCardBg = nullptr;
    HBRUSH hbrLogBg = nullptr;

    ControlWindow() {
        workspace_path = resolve_initial_workspace();
        node_path = resolve_node_executable();
        needs_bootstrap = !file_exists_utf8(join_path(workspace_path, "install.mjs"));
        show_self_install_btn = !is_running_from_installed_location();

        std::string saved_repo = trim_copy(read_registry_string(kRegGithubRepoValue));
        std::string saved_branch = trim_copy(read_registry_string(kRegGithubBranchValue));
        github_repo = saved_repo.empty() ? std::string(kDefaultGithubRepo) : saved_repo;
        github_branch = saved_branch.empty() ? std::string(kDefaultGithubBranch) : saved_branch;

        auto saved_auto = read_registry_bool(kRegAutoUpdateValue);
        if (saved_auto.has_value()) {
            auto_update_github = *saved_auto;
        } else {
            auto_update_github = !is_git_workspace_dir(workspace_path);
        }

        hbrCardBg = CreateSolidBrush(RGB(255, 255, 255));
        hbrLogBg = CreateSolidBrush(RGB(250, 251, 253));
    }

    ~ControlWindow() {
        stop_workers();
        destroy_fonts();
        if (hbrCardBg) DeleteObject(hbrCardBg);
        if (hbrLogBg) DeleteObject(hbrLogBg);
    }

    static std::string resolve_initial_workspace() {
        std::string managed = get_managed_workspace_path();
        std::string saved = read_registry_workspace();
        if (!saved.empty() && (file_exists_utf8(join_path(saved, "install.mjs")) || saved == managed)) {
            return saved;
        }
        std::string compiled = expand_workspace_template(kDefaultWorkspacePath);
        if (!compiled.empty() && file_exists_utf8(join_path(compiled, "install.mjs"))) {
            return compiled;
        }
        std::string exe_dir = get_exe_dir();
        if (!exe_dir.empty() && file_exists_utf8(join_path(exe_dir, "install.mjs"))) {
            return exe_dir;
        }
        if (!managed.empty()) {
            return managed;
        }
        return compiled;
    }

    void stop_workers() {
        shutting_down.store(true);
        active_refresh_proc.terminate_if_active();
        active_action_proc.terminate_if_active();
        active_sync_proc.terminate_if_active();
        client_check_proc.terminate_if_active();
        console_check_proc.terminate_if_active();
        if (console_check_thread.joinable()) console_check_thread.join();
        if (client_check_thread.joinable()) client_check_thread.join();
        if (refresh_thread.joinable()) refresh_thread.join();
        if (action_thread.joinable()) action_thread.join();
        if (sync_thread.joinable()) sync_thread.join();
    }

    int sc(int px) const {
        return std::max(1, static_cast<int>(std::lround(px * dpi_scale)));
    }

    void destroy_fonts() {
        if (hfUi) { DeleteObject(hfUi); hfUi = nullptr; }
        if (hfMono) { DeleteObject(hfMono); hfMono = nullptr; }
    }

    void rebuild_fonts() {
        destroy_fonts();
        hfUi = CreateFontW(
            -sc(13), 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE,
            DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY,
            DEFAULT_PITCH | FF_SWISS, L"Microsoft YaHei UI"
        );
        hfMono = CreateFontW(
            -sc(12), 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE,
            DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY,
            FIXED_PITCH | FF_MODERN, L"Consolas"
        );
        if (hAutoRefresh) SendMessageW(hAutoRefresh, WM_SETFONT, reinterpret_cast<WPARAM>(hfUi), TRUE);
        if (hChkAutoUpdate) SendMessageW(hChkAutoUpdate, WM_SETFONT, reinterpret_cast<WPARAM>(hfUi), TRUE);
        if (hLogEdit) SendMessageW(hLogEdit, WM_SETFONT, reinterpret_cast<WPARAM>(hfMono), TRUE);
    }

    static LRESULT CALLBACK ButtonHoverProc(HWND btn, UINT msg, WPARAM wp, LPARAM lp, UINT_PTR, DWORD_PTR refData) {
        auto* self = reinterpret_cast<ControlWindow*>(refData);
        if (msg == WM_MOUSEMOVE) {
            if (self->hovered_btn != btn) {
                HWND prev = self->hovered_btn;
                self->hovered_btn = btn;
                if (prev) InvalidateRect(prev, nullptr, FALSE);
                InvalidateRect(btn, nullptr, FALSE);
                TRACKMOUSEEVENT tme{};
                tme.cbSize = sizeof(tme);
                tme.dwFlags = TME_LEAVE;
                tme.hwndTrack = btn;
                TrackMouseEvent(&tme);
            }
        } else if (msg == WM_MOUSELEAVE) {
            if (self->hovered_btn == btn) {
                self->hovered_btn = nullptr;
                InvalidateRect(btn, nullptr, FALSE);
            }
        }
        return DefSubclassProc(btn, msg, wp, lp);
    }

    HWND create_owner_btn(int id, const std::string& label_utf8, ButtonStyle style) {
        std::wstring wlabel = utf8_to_wide(label_utf8);
        HWND h = CreateWindowExW(
            0, L"BUTTON", wlabel.c_str(),
            WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_OWNERDRAW,
            0, 0, 10, 10,
            hwnd, reinterpret_cast<HMENU>(static_cast<intptr_t>(id)),
            GetModuleHandleW(nullptr), nullptr
        );
        SetWindowLongPtrW(h, GWLP_USERDATA, static_cast<LONG_PTR>(style));
        SetWindowSubclass(h, ButtonHoverProc, 1, reinterpret_cast<DWORD_PTR>(this));
        return h;
    }

    void create_children() {
        HINSTANCE hInst = GetModuleHandleW(nullptr);
        hAutoRefresh = CreateWindowExW(
            0, L"BUTTON", utf8_to_wide("本地刷新").c_str(),
            WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_AUTOCHECKBOX,
            0, 0, 10, 10, hwnd, reinterpret_cast<HMENU>(static_cast<intptr_t>(kIdAutoRefresh)), hInst, nullptr
        );
        SendMessageW(hAutoRefresh, BM_SETCHECK, BST_CHECKED, 0);

        hChkAutoUpdate = CreateWindowExW(
            0, L"BUTTON", utf8_to_wide("每5分钟自动更新").c_str(),
            WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_AUTOCHECKBOX,
            0, 0, 10, 10, hwnd, reinterpret_cast<HMENU>(static_cast<intptr_t>(kIdGhAutoUpdate)), hInst, nullptr
        );
        SendMessageW(hChkAutoUpdate, BM_SETCHECK, auto_update_github ? BST_CHECKED : BST_UNCHECKED, 0);

        hBtnRefresh = create_owner_btn(kIdRefresh, "刷新", ButtonStyle::Secondary);
        hBtnGhConfig = create_owner_btn(kIdGhConfig, "配置…", ButtonStyle::Secondary);
        hBtnConsoleUpdate = create_owner_btn(kIdConsoleUpdate, "重启升级", ButtonStyle::Primary);
        hBtnClientCheck = create_owner_btn(kIdClientCheck, "检查官网", ButtonStyle::Secondary);
        hBtnClientUpdate = create_owner_btn(kIdClientUpdate, "更新官方客户端", ButtonStyle::Secondary);
        hBtnGhSync = create_owner_btn(kIdGhSync, "立即从 GitHub 更新", ButtonStyle::Secondary);
        hBtnDeploy = create_owner_btn(kIdDeploy, "快速部署同步", ButtonStyle::Primary);
        hBtnRelaunch = create_owner_btn(kIdRelaunch, "以 CDP 启动客户端", ButtonStyle::Secondary);
        hBtnVerify = create_owner_btn(kIdVerify, "单次重推注入", ButtonStyle::Secondary);
        hBtnRollback = create_owner_btn(kIdRollback, "回滚上一版", ButtonStyle::Secondary);
        hBtnUninstall = create_owner_btn(kIdUninstall, "停用还原", ButtonStyle::Danger);

        hTabCmd = create_owner_btn(kIdTabCmd, "操作输出", ButtonStyle::Tab);
        hTabOut = create_owner_btn(kIdTabOut, "守护日志", ButtonStyle::Tab);
        hTabErr = create_owner_btn(kIdTabErr, "错误日志", ButtonStyle::Tab);
        hBtnCollapseLog = create_owner_btn(kIdCollapseLog, "收起日志", ButtonStyle::Secondary);

        hLogEdit = CreateWindowExW(
            0, L"EDIT", L"",
            WS_CHILD | WS_VSCROLL | WS_HSCROLL | WS_BORDER |
                ES_MULTILINE | ES_READONLY | ES_AUTOVSCROLL | ES_AUTOHSCROLL,
            0, 0, 10, 10, hwnd, reinterpret_cast<HMENU>(static_cast<intptr_t>(kIdLogEdit)), hInst, nullptr
        );
        SendMessageW(hLogEdit, EM_SETLIMITTEXT, 256 * 1024, 0);

        hBtnInstallSelf = create_owner_btn(kIdInstallSelf, "安装到本机", ButtonStyle::Secondary);
        hBtnChooseDir = create_owner_btn(kIdChooseDir, "切换目录…", ButtonStyle::Secondary);
        hBtnOpenSrc = create_owner_btn(kIdOpenSrc, "打开源码", ButtonStyle::Secondary);
        hBtnOpenTarget = create_owner_btn(kIdOpenTarget, "打开运行目录", ButtonStyle::Secondary);
        hBtnToggleLogs = create_owner_btn(kIdToggleLogs, "查看日志", ButtonStyle::Secondary);

        rebuild_fonts();
        sync_controls_state();
    }

    static void move_ctrl(HWND h, const Rect& r, bool visible = true) {
        if (!h) return;
        ShowWindow(h, visible ? SW_SHOW : SW_HIDE);
        if (visible) {
            MoveWindow(h, r.x, r.y, r.w, r.h, TRUE);
        }
    }

    void apply_layout() {
        RECT cr{};
        GetClientRect(hwnd, &cr);
        layout = compute_dashboard_layout(
            cr.right - cr.left,
            cr.bottom - cr.top,
            show_logs,
            dpi_scale,
            show_self_install_btn,
            console_update_visible()
        );

        move_ctrl(hAutoRefresh, layout.auto_refresh_chk, true);
        move_ctrl(hBtnRefresh, layout.refresh_btn, true);

        move_ctrl(hChkAutoUpdate, layout.gh_auto_update_chk, true);
        move_ctrl(hBtnGhConfig, layout.gh_config_btn, true);
        move_ctrl(hBtnConsoleUpdate, layout.console_update_btn, console_update_visible());
        move_ctrl(hBtnClientCheck, layout.client_check_btn, true);
        move_ctrl(hBtnClientUpdate, layout.client_update_btn, true);
        move_ctrl(hBtnGhSync, layout.gh_sync_btn, true);

        move_ctrl(hBtnDeploy, layout.btn_deploy, true);
        move_ctrl(hBtnRelaunch, layout.btn_relaunch, true);
        move_ctrl(hBtnVerify, layout.btn_verify, true);
        move_ctrl(hBtnRollback, layout.btn_rollback, true);
        move_ctrl(hBtnUninstall, layout.btn_uninstall, true);

        move_ctrl(hTabCmd, layout.log_tab_cmd, show_logs);
        move_ctrl(hTabOut, layout.log_tab_out, show_logs);
        move_ctrl(hTabErr, layout.log_tab_err, show_logs);
        move_ctrl(hBtnCollapseLog, layout.log_collapse_btn, show_logs);
        move_ctrl(hLogEdit, layout.log_edit, show_logs);

        move_ctrl(hBtnInstallSelf, layout.footer_install_btn, show_self_install_btn);
        move_ctrl(hBtnChooseDir, layout.footer_choose_btn, true);
        move_ctrl(hBtnOpenSrc, layout.footer_open_src_btn, true);
        bool has_target = report.has_value() && !report->deployment.target_dir.empty();
        move_ctrl(hBtnOpenTarget, layout.footer_open_target_btn, has_target);
        move_ctrl(hBtnToggleLogs, layout.footer_toggle_logs_btn, true);

        InvalidateRect(hwnd, nullptr, FALSE);
    }

    int min_height(bool logs) const {
        return sc(logs ? 800 : 640) + (console_update_visible() ? sc(52) + sc(12) : 0);
    }

    void resize_for_log_drawer(bool expand) {
        RECT wr{};
        GetWindowRect(hwnd, &wr);
        int cur_w = wr.right - wr.left;
        int target_client_h = min_height(expand) + sc(16);
        RECT adj{0, 0, sc(810), target_client_h};
        DWORD style = static_cast<DWORD>(GetWindowLongPtrW(hwnd, GWL_STYLE));
        DWORD ex_style = static_cast<DWORD>(GetWindowLongPtrW(hwnd, GWL_EXSTYLE));
        AdjustWindowRectEx(&adj, style, FALSE, ex_style);
        int target_h = adj.bottom - adj.top;

        MONITORINFO mi{};
        mi.cbSize = sizeof(mi);
        HMONITOR hmon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
        if (GetMonitorInfoW(hmon, &mi)) {
            int max_h = mi.rcWork.bottom - mi.rcWork.top - sc(24);
            if (target_h > max_h) target_h = max_h;
        }
        SetWindowPos(hwnd, nullptr, 0, 0, cur_w, target_h, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
    }

    void set_show_logs(bool next) {
        if (show_logs == next) return;
        show_logs = next;
        resize_for_log_drawer(show_logs);
        sync_controls_state();
        apply_layout();
        refresh_log_box();
    }

    std::string active_log_content() const {
        if (selected_log_tab == LogTab::Command) {
            return command_log;
        }
        if (selected_log_tab == LogTab::DaemonOut) {
            if (report.has_value() && !report->daemon.out_tail.empty()) return report->daemon.out_tail;
            return "（daemon.log 暂无输出）";
        }
        if (report.has_value() && !report->daemon.err_tail.empty()) return report->daemon.err_tail;
        return "（daemon.err 暂无错误输出）";
    }

    void refresh_log_box() {
        if (!hLogEdit) return;
        std::wstring text = utf8_to_wide(normalize_newlines_crlf(active_log_content()));
        SetWindowTextW(hLogEdit, text.c_str());
    }

    void sync_controls_state() {
        const bool busy = !active_action_label.empty() || is_syncing_github || applying_console;
        const bool is_git = is_git_workspace_dir(workspace_path);
        const bool installed = report.has_value() && report->deployment.installed;
        const bool rollback_ok = report.has_value() && report->deployment.rollback_available;
        const bool client_running = report.has_value() && !report->antigravity.running_processes.empty();
        const int pending_count = report.has_value() ? report->deployment.changed_count : 0;

        std::string deploy_title = pending_count > 0
            ? ("快速部署更新 (" + std::to_string(pending_count) + ")")
            : "快速部署同步";
        std::string relaunch_title = client_running ? "以 CDP 重启客户端" : "以 CDP 启动客户端";
        std::string gh_sync_title = node_path.empty() ? "重试补全运行环境" : is_syncing_github
            ? (needs_bootstrap ? "拉取中…" : "检查中…")
            : (needs_bootstrap ? "从 GitHub 拉取并生成" : "立即从 GitHub 更新");

        const auto upgrade = applying_console ? "正在升级…" : console_upd.latest_version
            ? "重启升级至 v" + *console_upd.latest_version : "重启升级";
        SetWindowTextW(hBtnConsoleUpdate, utf8_to_wide(upgrade).c_str());
        EnableWindow(hBtnConsoleUpdate, can_apply_console());
        const bool available = official.update_available == true && official.latest_version.has_value();
        const auto title = report && !report->antigravity.app_exists ? "重试安装官方客户端" : available ? "更新至 v" + *official.latest_version : "更新官方客户端";
        SetWindowTextW(hBtnClientUpdate, utf8_to_wide(title).c_str());
        SetWindowLongPtrW(hBtnClientUpdate, GWLP_USERDATA,
            static_cast<LONG_PTR>(available ? ButtonStyle::Primary : ButtonStyle::Secondary));
        EnableWindow(hBtnClientCheck, !busy && !node_path.empty() && !needs_bootstrap && !checking_client);
        EnableWindow(hBtnClientUpdate, !busy && !node_path.empty() && !needs_bootstrap && !checking_client);
        SetWindowTextW(hBtnDeploy, utf8_to_wide(deploy_title).c_str());
        SetWindowTextW(hBtnRelaunch, utf8_to_wide(relaunch_title).c_str());
        SetWindowTextW(hBtnGhSync, utf8_to_wide(gh_sync_title).c_str());
        SetWindowTextW(hBtnToggleLogs, utf8_to_wide(show_logs ? "隐藏日志" : "查看日志").c_str());
        SendMessageW(hChkAutoUpdate, BM_SETCHECK, auto_update_github ? BST_CHECKED : BST_UNCHECKED, 0);

        if (hBtnGhSync) {
            SetWindowLongPtrW(
                hBtnGhSync,
                GWLP_USERDATA,
                static_cast<LONG_PTR>(needs_bootstrap ? ButtonStyle::Primary : ButtonStyle::Secondary)
            );
        }

        EnableWindow(hBtnRefresh, (!is_refreshing && !busy) ? TRUE : FALSE);
        EnableWindow(hChkAutoUpdate, !is_git ? TRUE : FALSE);
        EnableWindow(hBtnGhConfig, !busy ? TRUE : FALSE);
        EnableWindow(hBtnGhSync, !busy ? TRUE : FALSE);
        EnableWindow(hBtnDeploy, (!busy && !node_path.empty() && !needs_bootstrap) ? TRUE : FALSE);
        EnableWindow(hBtnRelaunch, (!busy && !node_path.empty() && !needs_bootstrap) ? TRUE : FALSE);
        EnableWindow(hBtnVerify, (!busy && installed) ? TRUE : FALSE);
        EnableWindow(hBtnRollback, (!busy && rollback_ok) ? TRUE : FALSE);
        EnableWindow(hBtnUninstall, (!busy && installed) ? TRUE : FALSE);
        EnableWindow(hBtnInstallSelf, !busy ? TRUE : FALSE);
        EnableWindow(hBtnChooseDir, !busy ? TRUE : FALSE);

        for (HWND b : {hBtnConsoleUpdate, hBtnClientCheck, hBtnClientUpdate, hBtnRefresh, hBtnGhConfig, hBtnGhSync, hBtnDeploy, hBtnRelaunch, hBtnVerify, hBtnRollback, hBtnUninstall, hTabCmd, hTabOut, hTabErr, hBtnInstallSelf, hBtnToggleLogs}) {
            if (b) InvalidateRect(b, nullptr, FALSE);
        }
    }

    void update_github_timer() {
        if (!hwnd) return;
        KillTimer(hwnd, kTimerGithubSync);
        if (auto_update_github) {
            SetTimer(hwnd, kTimerGithubSync, kAutoUpdateIntervalMs, nullptr);
        }
    }

    void switch_to_managed_workspace(bool trigger_sync_after) {
        std::string managed = get_managed_workspace_path();
        if (managed.empty()) return;
        workspace_path = managed;
        write_registry_workspace(managed);
        error_message.clear();
        github_sync_error.clear();
        needs_bootstrap = !file_exists_utf8(join_path(workspace_path, "install.mjs"));
        sync_controls_state();
        InvalidateRect(hwnd, nullptr, FALSE);
        trigger_refresh_status();
        if (trigger_sync_after) {
            trigger_github_sync(true, false);
        }
        reset_console_update();
    }

    void open_github_config_dialog() {
        auto res = show_github_config_modal(
            hwnd,
            dpi_scale,
            hfUi,
            github_repo,
            github_branch,
            is_git_workspace_dir(workspace_path)
        );
        if (!res.saved) return;
        github_repo = res.repo.empty() ? std::string(kDefaultGithubRepo) : res.repo;
        github_branch = res.branch.empty() ? std::string(kDefaultGithubBranch) : res.branch;
        write_registry_string(kRegGithubRepoValue, github_repo);
        write_registry_string(kRegGithubBranchValue, github_branch);
        github_sync_error.clear();
        github_sync_note = "已更新云端源：" + github_repo + " (" + github_branch + ")";
        if (res.switch_to_managed) {
            switch_to_managed_workspace(false);
        } else {
            reset_console_update();
            sync_controls_state();
            InvalidateRect(hwnd, nullptr, FALSE);
        }
    }

    void trigger_manual_github_sync() {
        if (is_git_workspace_dir(workspace_path)) {
            int ans = MessageBoxW(
                hwnd,
                utf8_to_wide("为防止覆盖未提交的本地代码，禁止向含 .git 的开发目录同步 GitHub。\n\n是否切换到托管同步目录（~\\.gemini\\antigravity\\workbench-source）并立即从 GitHub 拉取部署？").c_str(),
                utf8_to_wide("当前目录为本地 Git 开发仓").c_str(),
                MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON1
            );
            if (ans == IDYES) {
                switch_to_managed_workspace(true);
            }
            return;
        }
        trigger_github_sync(true, false);
    }

    void trigger_github_sync(bool manual, bool force) {
        if (applying_console || is_syncing_github || !active_action_label.empty() || shutting_down.load()) return;
        if (node_path.empty()) {
            node_path = resolve_node_executable();
        }
        if (node_path.empty()) {
            std::string msg = "未找到可用的 Node.js (>= 22.13.0)，无法从 GitHub 拉取配置。";
            github_sync_error = msg;
            if (manual) error_message = msg;
            sync_controls_state();
            InvalidateRect(hwnd, nullptr, FALSE);
            return;
        }
        if (is_git_workspace_dir(workspace_path)) {
            github_sync_note = "本地 .git 开发仓已受保护，自动更新已跳过。";
            InvalidateRect(hwnd, nullptr, FALSE);
            return;
        }

        std::string install_script = join_path(workspace_path, "install.mjs");
        std::string sync_mod = join_path(workspace_path, "core\\installer\\github-sync.mjs");
        bool use_bootstrap = !(file_exists_utf8(install_script) && file_exists_utf8(sync_mod));

        is_syncing_github = true;
        std::string stamp = current_time_hms();
        if (use_bootstrap) {
            github_sync_note = "正在首次从 GitHub 拉取并初始化运行环境…";
        }
        if (manual) {
            active_action_label = use_bootstrap
                ? "正在从 GitHub 首次拉取并生成运行环境…"
                : "正在从 GitHub 检查并热部署更新…";
            selected_log_tab = LogTab::Command;
            if (!show_logs) set_show_logs(true);
            command_log = "[" + stamp + "] 正在连接 GitHub（" + github_repo + " @ " + github_branch + "）…\n请稍候…";
            refresh_log_box();
        }
        sync_controls_state();
        InvalidateRect(hwnd, nullptr, FALSE);

        if (sync_thread.joinable()) sync_thread.join();
        std::string node_copy = node_path;
        std::string ws_copy = workspace_path;
        std::string repo_copy = github_repo;
        std::string branch_copy = github_branch;

        sync_thread = std::thread([this, node_copy, ws_copy, install_script, repo_copy, branch_copy, manual, force, use_bootstrap, stamp]() {
            auto* payload = new SyncPayload();
            payload->manual = manual;
            payload->used_bootstrap = use_bootstrap;
            payload->stamp = stamp;

            if (use_bootstrap) {
                std::string tmp_script = write_temp_bootstrap_script();
                if (tmp_script.empty()) {
                    payload->result.exit_code = -1;
                    payload->result.stderr_text = "写入临时冷启动引导脚本失败";
                } else {
                    payload->cmd_preview = "node <bootstrap-sync.mjs> --repo " + repo_copy + " --branch " + branch_copy;
                    std::string cwd = dir_exists_utf8(ws_copy) ? ws_copy : get_user_home();
                    payload->result = run_process_hidden(
                        node_copy,
                        {
                            "--disable-warning=ExperimentalWarning",
                            tmp_script,
                            "--repo", repo_copy,
                            "--branch", branch_copy,
                            "--workspace", ws_copy
                        },
                        cwd,
                        120000,
                        &active_sync_proc
                    );
                    DeleteFileW(utf8_to_wide(tmp_script).c_str());
                }
            } else {
                std::vector<std::string> args = {
                    "--disable-warning=ExperimentalWarning",
                    install_script,
                    "sync",
                    "--repo", repo_copy,
                    "--branch", branch_copy,
                    "--workspace", ws_copy
                };
                if (force) args.push_back("--force");
                payload->cmd_preview = "node install.mjs sync --repo " + repo_copy + " --branch " + branch_copy + (force ? " --force" : "");
                payload->result = run_process_hidden(node_copy, args, ws_copy, 120000, &active_sync_proc);
            }

            if (shutting_down.load() || !PostMessageW(hwnd, kWmSyncDone, 0, reinterpret_cast<LPARAM>(payload))) {
                delete payload;
            }
        });
    }

    void on_sync_done(SyncPayload* payload) {
        std::unique_ptr<SyncPayload> guard(payload);
        is_syncing_github = false;
        if (guard && guard->manual) {
            active_action_label.clear();
        }
        if (!guard) {
            sync_controls_state();
            InvalidateRect(hwnd, nullptr, FALSE);
            return;
        }

        std::string finish_stamp = current_time_hms();
        last_github_check = finish_stamp;
        std::string mode_tag = guard->manual ? "手动" : "自动";

        SyncCommandReport parsed;
        std::string perr;
        bool has_parsed = parse_sync_report(guard->result.stdout_text, parsed, perr);

        if (guard->result.exit_code == 0 && has_parsed && parsed.ok) {
            github_sync_error.clear();
            if (parsed.short_sha.has_value() && !parsed.short_sha->empty()) {
                last_github_commit_short = *parsed.short_sha;
            }
            if (parsed.commit_message.has_value() && !parsed.commit_message->empty()) {
                last_github_commit_message = *parsed.commit_message;
            }
            std::string short_sha = last_github_commit_short.empty() ? "-" : last_github_commit_short;
            std::string summary;
            if (parsed.status == "updated") {
                summary = "已于 " + finish_stamp + " " + mode_tag + "更新至 " + short_sha + " 并完成热部署（本机分类卡已保留）";
                needs_bootstrap = false;
            } else if (parsed.status == "deployed_local") {
                summary = "远端无新提交（" + short_sha + "），已补齐本地热部署";
                needs_bootstrap = false;
            } else {
                summary = parsed.not_modified
                    ? ("已是最新（" + short_sha + " · 304 零配额检查）")
                    : ("已是最新（" + short_sha + "）");
            }
            github_sync_note = summary;

            if (guard->manual || parsed.status == "updated" || parsed.status == "deployed_local") {
                std::string combined = "[" + guard->stamp + "] $ " + guard->cmd_preview + " (exit 0)\n" + summary + "\n";
                if (!last_github_commit_message.empty()) {
                    combined += "最新提交：" + short_sha + " " + last_github_commit_message + "\n";
                }
                std::string out_t = trim_copy(guard->result.stdout_text);
                if (!out_t.empty()) combined += "\n" + out_t + "\n";
                command_log = std::move(combined);
                refresh_log_box();
                if (guard->used_bootstrap && (parsed.status == "updated" || parsed.status == "deployed_local")) {
                    pending_auto_relaunch_after_bootstrap = true;
                }
                trigger_refresh_status();
            }
        } else {
            std::string err_detail;
            if (has_parsed && parsed.error.has_value() && !parsed.error->empty()) {
                err_detail = *parsed.error;
            } else {
                err_detail = trim_copy(guard->result.stderr_text.empty() ? guard->result.stdout_text : guard->result.stderr_text);
            }
            if (err_detail.empty()) {
                err_detail = "同步失败（退出码 " + std::to_string(guard->result.exit_code) + "）";
            }
            github_sync_error = err_detail;
            github_sync_note = mode_tag + "检查失败（已保留现有运行版本）";

            if (guard->manual) {
                std::string combined = "[" + guard->stamp + "] $ " + guard->cmd_preview +
                    " (exit " + std::to_string(guard->result.exit_code) + ")\n[ERROR] " + err_detail + "\n";
                std::string err_t = trim_copy(guard->result.stderr_text);
                if (!err_t.empty()) combined += "\n[stderr]\n" + err_t + "\n";
                command_log = std::move(combined);
                refresh_log_box();
            }
        }

        if (guard->manual || guard->used_bootstrap || startup_check_pending) check_console_update();
        sync_controls_state();
        InvalidateRect(hwnd, nullptr, FALSE);
    }

    // MARK: - Actions & CLI Subprocess Dispatch

    void post_progress(const std::string& line) {
        auto* progress = new std::string(line);
        if (shutting_down.load() || !PostMessageW(hwnd, kWmActionProgress, 0, reinterpret_cast<LPARAM>(progress))) {
            delete progress;
        }
    }

    void start_runtime() {
        if (!active_action_label.empty() || is_syncing_github || shutting_down.load()) return;
        if (!node_path.empty()) {
            trigger_refresh_status();
            if (auto_update_github && !is_git_workspace_dir(workspace_path)) {
                SetTimer(hwnd, kTimerStartupSync, 1200, nullptr);
            }
            return;
        }
        active_action_label = "正在补全运行环境 · Node.js 22.x";
        error_message.clear();
        selected_log_tab = LogTab::Command;
        command_log = active_action_label + "\n";
        if (!show_logs) set_show_logs(true);
        refresh_log_box();
        sync_controls_state();
        InvalidateRect(hwnd, nullptr, FALSE);
        if (action_thread.joinable()) action_thread.join();
        action_thread = std::thread([this] {
            auto* payload = new ActionPayload();
            payload->installing_node = true;
            try {
                install_private_node([this](const std::string& line) {
                    post_progress(line);
                }, &active_action_proc, &shutting_down);
                payload->result.exit_code = 0;
            } catch (const fs::filesystem_error& error) {
                payload->result.stderr_text = "无法写入运行目录，请检查权限、空间或文件占用，错误码 " +
                    std::to_string(error.code().value());
            } catch (const std::runtime_error& error) {
                payload->result.stderr_text = error.what();
            }
            if (shutting_down.load() || !PostMessageW(hwnd, kWmActionDone, 0, reinterpret_cast<LPARAM>(payload))) {
                delete payload;
            }
        });
    }

    void trigger_refresh_status() {
        if (node_path.empty() || is_refreshing || shutting_down.load()) return;
        std::string install_script = join_path(workspace_path, "install.mjs");
        if (!file_exists_utf8(install_script)) {
            needs_bootstrap = true;
            report.reset();
            error_message.clear();
            sync_controls_state();
            InvalidateRect(hwnd, nullptr, FALSE);
            return;
        }
        needs_bootstrap = false;

        is_refreshing = true;
        sync_controls_state();

        if (refresh_thread.joinable()) refresh_thread.join();
        std::string node_copy = node_path;
        std::string ws_copy = workspace_path;
        std::string script_copy = install_script;

        refresh_thread = std::thread([this, node_copy, ws_copy, script_copy]() {
            auto* payload = new StatusPayload();
            payload->result = run_process_hidden(
                node_copy,
                {"--disable-warning=ExperimentalWarning", script_copy, "status"},
                ws_copy,
                15000,
                &active_refresh_proc
            );
            if (shutting_down.load() || !PostMessageW(hwnd, kWmStatusDone, 0, reinterpret_cast<LPARAM>(payload))) {
                delete payload;
            }
        });
    }

    void on_status_done(StatusPayload* payload) {
        std::unique_ptr<StatusPayload> guard(payload);
        is_refreshing = false;
        if (!guard) return;

        if (guard->result.exit_code == 0) {
            StatusReport parsed;
            std::string perr;
            if (parse_status_report(guard->result.stdout_text, parsed, perr)) {
                if (parsed.github_sync.has_value()) {
                    const auto& gh = *parsed.github_sync;
                    if (gh.synced_short_sha.has_value() && !gh.synced_short_sha->empty()) {
                        last_github_commit_short = *gh.synced_short_sha;
                    }
                    if (gh.synced_message.has_value() && !gh.synced_message->empty()) {
                        last_github_commit_message = *gh.synced_message;
                    }
                    if (gh.last_checked_at.has_value() && !gh.last_checked_at->empty()) {
                        std::string hms = extract_hms_from_iso(*gh.last_checked_at);
                        if (!hms.empty()) last_github_check = hms;
                    }
                    if (gh.last_error.has_value() && !gh.last_error->empty()) {
                        github_sync_error = *gh.last_error;
                    }
                }
                report = std::move(parsed);
                error_message.clear();
                last_updated = current_time_hms();
            } else {
                error_message = "解析状态 JSON 失败：" + perr;
            }
        } else {
            std::string detail = trim_copy(guard->result.stderr_text.empty() ? guard->result.stdout_text : guard->result.stderr_text);
            error_message = "读取状态失败（退出码 " + std::to_string(guard->result.exit_code) + "）：" + detail;
        }

        sync_controls_state();
        apply_layout();
        if (selected_log_tab != LogTab::Command) {
            refresh_log_box();
        }
        InvalidateRect(hwnd, nullptr, FALSE);

        if (!report || !error_message.empty() || needs_bootstrap || node_path.empty()) return;
        if (!report->antigravity.app_exists && !attempted_client_install && !checking_client &&
            !is_syncing_github && !applying_console && active_action_label.empty()) {
            attempted_client_install = true;
            initial_client_check = false;
            pending_auto_relaunch_after_bootstrap = false;
            run_cli_action(kClientUpdateLabel, {"update-client"}, false, false, true);
            return;
        }
        if (initial_client_check && report->antigravity.app_exists) {
            initial_client_check = false;
            check_official_client(false);
        }
        if (pending_auto_relaunch_after_bootstrap) {
            pending_auto_relaunch_after_bootstrap = false;
            if (report->antigravity.app_exists && !report->live_window.reachable &&
                active_action_label.empty() && !is_syncing_github) {
                run_cli_action("首次初始化完成，正在以 CDP 模式启动/重启客户端…", {"relaunch"}, true, false, true);
            }
        }
    }

    bool console_update_visible() const {
        return console_upd.ready_to_apply || console_upd.update_available || !console_update_error.empty();
    }

    bool console_busy() const {
        return needs_bootstrap || is_syncing_github || !active_action_label.empty() ||
               checking_console || applying_console || shutting_down.load();
    }

    bool can_apply_console() const {
        return !console_busy() && console_upd.ready_to_apply && console_upd.can_auto_replace;
    }

    void reset_console_update() {
        console_upd = {};
        console_update_error.clear();
        sync_controls_state();
        apply_layout();
        update_tray(NIM_MODIFY);
        check_console_update();
    }

    void check_console_update() {
        if (console_busy() || node_path.empty()) return;
        startup_check_pending = false;
        console_workspace = workspace_path;
        console_repo = github_repo;
        run_console_command(is_git_workspace_dir(workspace_path) ? "--check-only" : "--prepare");
    }

    void apply_console_update() {
        if (can_apply_console()) run_console_command("--apply");
    }

    void run_console_command(const std::string& mode) {
        applying_console = mode == "--apply";
        checking_console = !applying_console;
        std::vector<std::string> args{"install.mjs", "update-console", mode, "--current-version", kAppVersion,
                                      "--repo", github_repo, "--app-path", get_exe_path()};
        if (applying_console) args.insert(args.end(), {"--pid", std::to_string(GetCurrentProcessId())});
        sync_controls_state();
        console_check_thread = std::thread([this, node = node_path, ws = workspace_path, args]() {
            console_check_result = run_process_hidden(node, args, ws, 240000, &console_check_proc);
            if (!shutting_down.load()) PostMessageW(hwnd, kWmConsoleDone, 0, 0);
        });
    }

    void on_console_done() {
        if ((!checking_console && !applying_console) || is_quitting) return;
        if (console_check_thread.joinable()) console_check_thread.join();
        const bool applying = applying_console;
        const bool visible = console_update_visible();
        checking_console = applying_console = false;
        if (!applying && (workspace_path != console_workspace || github_repo != console_repo)) {
            reset_console_update();
            return;
        }
        ConsoleUpdateReport parsed;
        std::string err;
        const auto& res = console_check_result;
        const bool success = parse_console_update_report(res.stdout_text, parsed, err) && res.exit_code == 0 && parsed.ok;
        if (applying && success && parsed.status == "applying") {
            release_singleton();
            quit_application();
            return;
        }
        if (!applying) {
            console_upd = success ? parsed : ConsoleUpdateReport{};
            console_update_error.clear();
        } else {
            console_update_error = parsed.error.value_or(parsed.reason.value_or("无法启动控制台升级助手"));
            command_log = console_update_error + "\n" + res.stderr_text;
            refresh_log_box();
        }
        if (!visible && console_update_visible() && !IsZoomed(hwnd) && !IsIconic(hwnd)) {
            RECT client{}, window{};
            GetClientRect(hwnd, &client);
            GetWindowRect(hwnd, &window);
            int extra = min_height(show_logs) - client.bottom;
            if (extra > 0) SetWindowPos(hwnd, nullptr, 0, 0, window.right - window.left,
                window.bottom - window.top + extra, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE);
        }
        sync_controls_state();
        apply_layout();
        update_tray(NIM_MODIFY);
    }

    void check_official_client(bool manual) {
        if (applying_console || checking_client || needs_bootstrap || is_syncing_github || !active_action_label.empty() || shutting_down.load()) return;
        if (node_path.empty()) {
            official_error = "未找到可用的 Node.js";
            InvalidateRect(hwnd, nullptr, FALSE);
            return;
        }
        checking_client = true;
        sync_controls_state();
        InvalidateRect(hwnd, nullptr, FALSE);
        client_check_thread = std::thread([this, node = node_path, ws = workspace_path, manual]() {
            client_check_result = run_process_hidden(node, {"install.mjs", "update-client", "--check-only"},
                ws, 30000, &client_check_proc);
            if (!shutting_down.load()) PostMessageW(hwnd, kWmClientCheckDone, manual, 0);
        });
    }

    void apply_client_report(const CommandExecResult& result) {
        ClientUpdateReport r;
        std::string err;
        official = {};
        if (!parse_client_update_report(result.stdout_text, r, err) || result.exit_code != 0 || !r.ok || !r.latest_version) {
            official_error = r.error.value_or(r.hint.value_or(r.reason.value_or(
                result.stderr_text.empty() ? "无法解析官方客户端更新结果" : result.stderr_text)));
            return;
        }
        official_error.clear();
        official = r;
        const auto version = r.after_version ? r.after_version : r.current_version;
        const std::string local = version ? "本机 v" + *version :
            (r.status == "not_installed" ? "本机未安装" : "本机版本未知");
        if (r.update_available == true) {
            official_note = "发现官网新版本 v" + *r.latest_version + "（" + local + "）";
        } else {
            official_note = local + " · 官网最新 v" + *r.latest_version;
            if (r.updated == true) official_note += r.relaunch_ok == false ? "（已安装，CDP 重启失败）" : "（已安装）";
            else if (r.is_same_version == true) official_note += "（已是最新）";
        }
    }

    void run_official_client_update() {
        if (applying_console || checking_client || needs_bootstrap || is_syncing_github || !active_action_label.empty()) return;
        std::vector<std::string> args{"update-client"};
        if (official.update_available != true && official.latest_version) {
            auto prompt = "本机已是官网最新版本 v" + *official.latest_version + "，是否重新下载并覆盖安装？";
            if (MessageBoxW(hwnd, utf8_to_wide(prompt).c_str(), L"官方客户端更新",
                    MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON2) != IDYES) return;
            args.push_back("--reinstall");
        }
        run_cli_action(kClientUpdateLabel, args);
    }

    void run_cli_action(
        const std::string& label,
        std::vector<std::string> sub_args,
        bool is_relaunch = false,
        bool is_force_relaunch = false,
        bool is_auto_post_bootstrap = false) {
        if (!active_action_label.empty() || is_syncing_github || shutting_down.load()) return;
        if (node_path.empty()) {
            node_path = resolve_node_executable();
        }
        if (node_path.empty()) {
            error_message = "未找到可用的 Node.js (>= 22.13.0)。";
            InvalidateRect(hwnd, nullptr, FALSE);
            return;
        }
        std::string install_script = join_path(workspace_path, "install.mjs");
        if (!file_exists_utf8(install_script)) {
            error_message = "源码目录不存在 install.mjs：" + workspace_path;
            InvalidateRect(hwnd, nullptr, FALSE);
            return;
        }

        active_action_progress.clear();
        active_action_label = label;
        selected_log_tab = LogTab::Command;
        if (!show_logs) set_show_logs(true);

        std::string joined;
        for (size_t i = 0; i < sub_args.size(); ++i) {
            if (i > 0) joined.push_back(' ');
            joined += sub_args[i];
        }
        std::string stamp = current_time_hms();
        command_log = "[" + stamp + "] $ node install.mjs " + joined + "\n正在执行，请稍候…\n";
        refresh_log_box();
        sync_controls_state();
        InvalidateRect(hwnd, nullptr, FALSE);

        if (action_thread.joinable()) action_thread.join();
        std::string node_copy = node_path;
        std::string ws_copy = workspace_path;
        std::string script_copy = install_script;

        action_thread = std::thread([this, node_copy, ws_copy, script_copy, sub_args, stamp, is_relaunch, is_force_relaunch, is_auto_post_bootstrap]() {
            auto* payload = new ActionPayload();
            payload->subcommand_args = sub_args;
            payload->stamp = stamp;
            payload->is_relaunch = is_relaunch;
            payload->is_force_relaunch = is_force_relaunch;
            payload->is_auto_post_bootstrap = is_auto_post_bootstrap;

            std::vector<std::string> full_args = {"--disable-warning=ExperimentalWarning", script_copy};
            full_args.insert(full_args.end(), sub_args.begin(), sub_args.end());
            payload->result = run_process_hidden(node_copy, full_args, ws_copy,
                sub_args.front() == "update-client" ? 600000 : 90000, &active_action_proc,
                [this](const std::string& line) { post_progress(line); });

            if (shutting_down.load() || !PostMessageW(hwnd, kWmActionDone, 0, reinterpret_cast<LPARAM>(payload))) {
                delete payload;
            }
        });
    }

    void on_action_done(ActionPayload* payload) {
        active_action_progress.clear();
        std::unique_ptr<ActionPayload> guard(payload);
        active_action_label.clear();
        if (!guard) return;

        if (guard->installing_node) {
            if (guard->result.exit_code == 0) {
                node_path = wide_to_utf8((node_root() / L"node" / L"node.exe").wstring());
                command_log += "Node.js 已就绪\n";
                start_runtime();
            } else {
                error_message = "补全运行环境失败：" + guard->result.stderr_text;
                command_log += error_message + "\n";
            }
            refresh_log_box();
            sync_controls_state();
            InvalidateRect(hwnd, nullptr, FALSE);
            return;
        }

        std::string joined;
        for (size_t i = 0; i < guard->subcommand_args.size(); ++i) {
            if (i > 0) joined.push_back(' ');
            joined += guard->subcommand_args[i];
        }
        std::string combined = "[" + guard->stamp + "] $ node install.mjs " + joined +
            " (exit " + std::to_string(guard->result.exit_code) + ")\n";
        std::string out_t = trim_copy(guard->result.stdout_text);
        std::string err_t = trim_copy(guard->result.stderr_text);
        if (!out_t.empty()) combined += out_t + "\n";
        if (!err_t.empty()) combined += "[stderr]\n" + err_t + "\n";
        command_log = std::move(combined);
        refresh_log_box();
        const bool client_update = guard->subcommand_args.front() == "update-client";
        if (client_update) {
            apply_client_report(guard->result);
            update_tray(NIM_MODIFY);
        }
        sync_controls_state();
        InvalidateRect(hwnd, nullptr, FALSE);

        if (client_update) {
            auto& args = guard->subcommand_args;
            if (!guard->is_auto_post_bootstrap && guard->result.exit_code == 2 && args.back() != "--force" &&
                (out_t + err_t).find("active_conversation_detected") != std::string::npos &&
                MessageBoxW(hwnd, L"更新可能中断正在生成的回复，是否强制更新？", L"检测到活跃对话",
                    MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2) == IDYES) {
                args.push_back("--force");
                run_cli_action(kClientUpdateLabel, args);
                return;
            }
        } else if (guard->is_auto_post_bootstrap) {
            if (guard->result.exit_code == 0) {
                github_sync_note = "首次初始化完成，已以 CDP 模式启动 Antigravity 并接入注入";
            } else if (guard->result.exit_code == 2 &&
                       guard->result.stdout_text.find("active_conversation_detected") != std::string::npos) {
                github_sync_note = "首次初始化完成；检测到活跃对话已跳过自动重启，稍后可手动点击重启客户端";
            } else {
                github_sync_note = "首次初始化完成；可点击「以 CDP 启动/重启客户端」完成接入";
            }
            InvalidateRect(hwnd, nullptr, FALSE);
        } else if (guard->is_relaunch && !guard->is_force_relaunch &&
            guard->result.exit_code == 2 &&
            guard->result.stdout_text.find("active_conversation_detected") != std::string::npos) {
            int ans = MessageBoxW(
                hwnd,
                utf8_to_wide("最近 15 秒内有对话数据库写入。现在重启客户端可能中断正在生成的回复，是否仍要强制重启？").c_str(),
                utf8_to_wide("检测到活跃的 Agent 对话").c_str(),
                MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2
            );
            if (ans == IDYES) {
                run_cli_action("正在强制以 CDP 模式重启客户端…", {"relaunch", "--force"}, true, true);
                return;
            }
        }

        trigger_refresh_status();
    }

    void install_self_to_local_programs() {
        std::string cur_exe = get_exe_path();
        std::string dst_exe = get_installed_exe_path();
        if (cur_exe.empty() || dst_exe.empty()) {
            MessageBoxW(
                hwnd,
                utf8_to_wide("无法解析当前路径或 %LOCALAPPDATA% 安装目录。").c_str(),
                kWindowTitle,
                MB_OK | MB_ICONERROR
            );
            return;
        }

        auto slash_pos = dst_exe.find_last_of("\\/");
        std::string dst_dir = (slash_pos == std::string::npos) ? "" : dst_exe.substr(0, slash_pos);
        if (dst_dir.empty()) return;

        std::wstring dst_dir_w = utf8_to_wide(dst_dir);
        std::wstring cur_exe_w = utf8_to_wide(cur_exe);
        std::wstring dst_exe_w = utf8_to_wide(dst_exe);

        int dir_rc = SHCreateDirectoryExW(hwnd, dst_dir_w.c_str(), nullptr);
        if (dir_rc != ERROR_SUCCESS && dir_rc != ERROR_ALREADY_EXISTS && dir_rc != ERROR_FILE_EXISTS) {
            MessageBoxW(
                hwnd,
                utf8_to_wide("创建安装目录失败：" + dst_dir).c_str(),
                kWindowTitle,
                MB_OK | MB_ICONERROR
            );
            return;
        }

        if (!CopyFileW(cur_exe_w.c_str(), dst_exe_w.c_str(), FALSE)) {
            DWORD err = GetLastError();
            MessageBoxW(
                hwnd,
                utf8_to_wide("复制控制台至安装目录失败（错误码 " + std::to_string(err) + "）。如已打开旧版控制台，请先关闭后重试。").c_str(),
                kWindowTitle,
                MB_OK | MB_ICONERROR
            );
            return;
        }

        std::string managed_ws = get_managed_workspace_path();
        if (!is_git_workspace_dir(workspace_path) && !managed_ws.empty()) {
            write_registry_workspace(managed_ws);
        }

        std::wstring ws_w = utf8_to_wide(managed_ws.empty() ? workspace_path : managed_ws);
        std::wstring desc_w = utf8_to_wide("Antigravity Workbench 状态巡检与快速部署控制台");
        std::wstring lnk_name = utf8_to_wide("Antigravity 控制台.lnk");

        bool start_ok = false;
        std::wstring start_dir = get_known_csidl_dir(CSIDL_PROGRAMS);
        if (!start_dir.empty()) {
            start_ok = create_windows_shortcut(start_dir + L"\\" + lnk_name, dst_exe_w, ws_w, desc_w);
        }

        bool desk_ok = false;
        std::wstring desk_dir = get_known_csidl_dir(CSIDL_DESKTOPDIRECTORY);
        if (!desk_dir.empty()) {
            desk_ok = create_windows_shortcut(desk_dir + L"\\" + lnk_name, dst_exe_w, ws_w, desc_w);
        }

        std::string msg = "已将控制台安装到本机固定目录：\n" + dst_exe + "\n\n";
        msg += std::string("• 开始菜单快捷方式：") + (start_ok ? "已创建" : "创建失败") + "\n";
        msg += std::string("• 桌面快捷方式：") + (desk_ok ? "已创建" : "创建失败") + "\n\n";
        msg += "后续可直接删除下载目录中的临时安装包。是否立即从安装目录重新打开？";

        int ans = MessageBoxW(
            hwnd,
            utf8_to_wide(msg).c_str(),
            utf8_to_wide("安装完成").c_str(),
            MB_YESNO | MB_ICONINFORMATION | MB_DEFBUTTON1
        );
        if (ans == IDYES) {
            release_singleton();
            STARTUPINFOW si{};
            si.cb = sizeof(si);
            PROCESS_INFORMATION pi{};
            std::wstring cmdline = L"\"" + dst_exe_w + L"\"";
            if (CreateProcessW(dst_exe_w.c_str(), cmdline.data(), nullptr, nullptr, FALSE, 0, nullptr,
                               ws_w.empty() ? nullptr : ws_w.c_str(), &si, &pi)) {
                CloseHandle(pi.hThread);
                CloseHandle(pi.hProcess);
                DestroyWindow(hwnd);
            }
        }
    }

    void choose_workspace_dir() {
        IFileOpenDialog* dlg = nullptr;
        HRESULT hr = CoCreateInstance(CLSID_FileOpenDialog, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&dlg));
        if (FAILED(hr) || !dlg) return;

        DWORD opts = 0;
        if (SUCCEEDED(dlg->GetOptions(&opts))) {
            dlg->SetOptions(opts | FOS_PICKFOLDERS | FOS_PATHMUSTEXIST | FOS_FORCEFILESYSTEM);
        }
        dlg->SetTitle(utf8_to_wide("选择包含 install.mjs 的项目源码目录").c_str());

        if (dir_exists_utf8(workspace_path)) {
            IShellItem* init_item = nullptr;
            if (SUCCEEDED(SHCreateItemFromParsingName(utf8_to_wide(workspace_path).c_str(), nullptr, IID_PPV_ARGS(&init_item))) && init_item) {
                dlg->SetFolder(init_item);
                init_item->Release();
            }
        }

        if (SUCCEEDED(dlg->Show(hwnd))) {
            IShellItem* item = nullptr;
            if (SUCCEEDED(dlg->GetResult(&item)) && item) {
                PWSTR path_w = nullptr;
                if (SUCCEEDED(item->GetDisplayName(SIGDN_FILESYSPATH, &path_w)) && path_w) {
                    std::string picked = wide_to_utf8(path_w);
                    CoTaskMemFree(path_w);
                    if (file_exists_utf8(join_path(picked, "install.mjs")) || picked == get_managed_workspace_path()) {
                        workspace_path = picked;
                        write_registry_workspace(picked);
                        error_message.clear();
                        github_sync_error.clear();
                        needs_bootstrap = !file_exists_utf8(join_path(picked, "install.mjs"));
                        reset_console_update();
                        trigger_refresh_status();
                    } else {
                        error_message = "所选目录未找到 install.mjs：" + picked;
                        InvalidateRect(hwnd, nullptr, FALSE);
                    }
                }
                item->Release();
            }
        }
        dlg->Release();
    }

    void open_in_explorer(const std::string& dir_utf8) {
        if (dir_utf8.empty()) return;
        std::string expanded = expand_workspace_template(dir_utf8);
        ShellExecuteW(hwnd, L"open", utf8_to_wide(expanded).c_str(), nullptr, nullptr, SW_SHOWNORMAL);
    }

    // MARK: - Owner-Draw Modern Buttons

    void draw_owner_button(const DRAWITEMSTRUCT* dis) {
        if (!dis) return;
        HWND btn = dis->hwndItem;
        int id = static_cast<int>(dis->CtlID);
        auto style = static_cast<ButtonStyle>(GetWindowLongPtrW(btn, GWLP_USERDATA));

        bool disabled = (dis->itemState & ODS_DISABLED) != 0;
        bool pressed = (dis->itemState & ODS_SELECTED) != 0;
        bool focused = (dis->itemState & ODS_FOCUS) != 0;
        bool hovered = (!disabled && hovered_btn == btn);
        bool tab_active =
            (id == kIdTabCmd && selected_log_tab == LogTab::Command) ||
            (id == kIdTabOut && selected_log_tab == LogTab::DaemonOut) ||
            (id == kIdTabErr && selected_log_tab == LogTab::DaemonErr);

        RECT rc = dis->rcItem;
        int w = rc.right - rc.left;
        int h = rc.bottom - rc.top;
        if (w <= 0 || h <= 0) return;

        HDC memDC = CreateCompatibleDC(dis->hDC);
        HBITMAP memBmp = CreateCompatibleBitmap(dis->hDC, w, h);
        HGDIOBJ oldBmp = SelectObject(memDC, memBmp);

        Gdiplus::Graphics g(memDC);
        g.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
        g.SetTextRenderingHint(Gdiplus::TextRenderingHintClearTypeGridFit);

        // Background matches parent surface (white inside banner & GitHub strip, light gray elsewhere)
        Gdiplus::Color outer_bg = (id == kIdRefresh || id == kIdGhConfig || id == kIdGhSync || id == kIdClientCheck || id == kIdClientUpdate || id == kIdConsoleUpdate)
            ? Gdiplus::Color(255, 255, 255, 255)
            : Gdiplus::Color(255, 245, 246, 248);
        g.Clear(outer_bg);

        Gdiplus::Color fill, border, text_col;
        bool bold = false;
        if (style == ButtonStyle::Primary) {
            bold = true;
            if (disabled) {
                fill = Gdiplus::Color(255, 147, 197, 253);
                border = Gdiplus::Color(255, 147, 197, 253);
                text_col = Gdiplus::Color(255, 255, 255, 255);
            } else if (pressed) {
                fill = Gdiplus::Color(255, 29, 78, 216);
                border = Gdiplus::Color(255, 30, 64, 175);
                text_col = Gdiplus::Color(255, 255, 255, 255);
            } else if (hovered) {
                fill = Gdiplus::Color(255, 29, 78, 216);
                border = Gdiplus::Color(255, 29, 78, 216);
                text_col = Gdiplus::Color(255, 255, 255, 255);
            } else {
                fill = Gdiplus::Color(255, 37, 99, 235);
                border = Gdiplus::Color(255, 37, 99, 235);
                text_col = Gdiplus::Color(255, 255, 255, 255);
            }
        } else if (style == ButtonStyle::Danger) {
            if (disabled) {
                fill = Gdiplus::Color(255, 249, 250, 251);
                border = Gdiplus::Color(255, 229, 231, 235);
                text_col = Gdiplus::Color(255, 156, 163, 175);
            } else if (pressed) {
                fill = Gdiplus::Color(255, 254, 226, 226);
                border = Gdiplus::Color(255, 239, 68, 68);
                text_col = Gdiplus::Color(255, 185, 28, 28);
            } else if (hovered) {
                fill = Gdiplus::Color(255, 254, 242, 242);
                border = Gdiplus::Color(255, 248, 113, 113);
                text_col = Gdiplus::Color(255, 220, 38, 38);
            } else {
                fill = Gdiplus::Color(255, 255, 255, 255);
                border = Gdiplus::Color(255, 252, 165, 165);
                text_col = Gdiplus::Color(255, 220, 38, 38);
            }
        } else if (style == ButtonStyle::Tab) {
            bold = tab_active;
            if (tab_active) {
                fill = Gdiplus::Color(255, 239, 246, 255);
                border = Gdiplus::Color(255, 147, 197, 253);
                text_col = Gdiplus::Color(255, 29, 78, 216);
            } else if (hovered) {
                fill = Gdiplus::Color(255, 255, 255, 255);
                border = Gdiplus::Color(255, 203, 213, 225);
                text_col = Gdiplus::Color(255, 30, 41, 59);
            } else {
                fill = Gdiplus::Color(255, 248, 250, 252);
                border = Gdiplus::Color(255, 226, 232, 240);
                text_col = Gdiplus::Color(255, 100, 116, 139);
            }
        } else {
            if (disabled) {
                fill = Gdiplus::Color(255, 249, 250, 251);
                border = Gdiplus::Color(255, 229, 231, 235);
                text_col = Gdiplus::Color(255, 156, 163, 175);
            } else if (pressed) {
                fill = Gdiplus::Color(255, 241, 245, 249);
                border = Gdiplus::Color(255, 148, 163, 184);
                text_col = Gdiplus::Color(255, 15, 23, 42);
            } else if (hovered) {
                fill = Gdiplus::Color(255, 248, 250, 252);
                border = Gdiplus::Color(255, 148, 163, 184);
                text_col = Gdiplus::Color(255, 15, 23, 42);
            } else {
                fill = Gdiplus::Color(255, 255, 255, 255);
                border = Gdiplus::Color(255, 209, 213, 219);
                text_col = Gdiplus::Color(255, 31, 41, 55);
            }
        }

        float radius = static_cast<float>(sc(style == ButtonStyle::Tab || h < sc(28) ? 6 : 8));
        draw_rounded_box(g, {0, 0, w, h}, radius, fill, border, 1.0f);

        if (focused && !disabled) {
            Gdiplus::GraphicsPath fp;
            add_rounded_rect(fp, 2.0f, 2.0f, static_cast<float>(w - 5), static_cast<float>(h - 5), std::max(2.0f, radius - 2.0f));
            Gdiplus::Pen fpen(Gdiplus::Color(110, 59, 130, 246), 1.0f);
            g.DrawPath(&fpen, &fp);
        }

        wchar_t label_buf[256]{};
        GetWindowTextW(btn, label_buf, static_cast<int>(std::size(label_buf)));
        float font_px = static_cast<float>(sc(h <= sc(26) ? 11 : 12));
        Gdiplus::Font font(L"Microsoft YaHei UI", font_px, bold ? Gdiplus::FontStyleBold : Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);
        Gdiplus::SolidBrush tb(text_col);
        Gdiplus::StringFormat sf;
        sf.SetAlignment(Gdiplus::StringAlignmentCenter);
        sf.SetLineAlignment(Gdiplus::StringAlignmentCenter);
        sf.SetTrimming(Gdiplus::StringTrimmingEllipsisCharacter);
        sf.SetFormatFlags(Gdiplus::StringFormatFlagsNoWrap);
        g.DrawString(label_buf, -1, &font, Gdiplus::RectF(4.0f, 0.0f, static_cast<float>(w - 8), static_cast<float>(h)), &sf, &tb);

        if (id == kIdClientUpdate && official.update_available == true) {
            Gdiplus::SolidBrush badge(Gdiplus::Color(255, 220, 38, 38));
            g.FillEllipse(&badge, w - sc(13), sc(4), sc(8), sc(8));
        }
        BitBlt(dis->hDC, rc.left, rc.top, w, h, memDC, 0, 0, SRCCOPY);
        SelectObject(memDC, oldBmp);
        DeleteObject(memBmp);
        DeleteDC(memDC);
    }

    // MARK: - Main Dashboard Canvas Painting (Double-Buffered GDI+)

    void draw_card_frame(Gdiplus::Graphics& g, const Rect& rc, const std::string& title, const Gdiplus::Font& f_title) {
        draw_rounded_box(
            g, rc, static_cast<float>(sc(10)),
            Gdiplus::Color(255, 255, 255, 255),
            Gdiplus::Color(255, 226, 232, 240),
            1.0f
        );
        float px = static_cast<float>(rc.x + sc(13));
        float py = static_cast<float>(rc.y + sc(10));
        float pw = static_cast<float>(rc.w - sc(26));
        draw_text_line(g, title, f_title, Gdiplus::Color(255, 15, 23, 42), px, py, pw, static_cast<float>(sc(20)));

        Gdiplus::Pen sep(Gdiplus::Color(255, 241, 245, 249), 1.0f);
        float sep_y = static_cast<float>(rc.y + sc(35));
        g.DrawLine(&sep, px, sep_y, px + pw, sep_y);
    }

    void draw_info_row(
        Gdiplus::Graphics& g,
        const Rect& card,
        int row_idx,
        const std::string& label,
        const std::string& value,
        const Gdiplus::Color& val_color,
        const Gdiplus::Font& f_lbl,
        const Gdiplus::Font& f_val,
        Gdiplus::StringTrimming trimming = Gdiplus::StringTrimmingEllipsisCharacter) {
        float x = static_cast<float>(card.x + sc(13));
        float y = static_cast<float>(card.y + sc(42) + row_idx * sc(24));
        float lbl_w = static_cast<float>(sc(86));
        float row_h = static_cast<float>(sc(21));
        float val_x = x + lbl_w + static_cast<float>(sc(6));
        float val_w = static_cast<float>(card.right() - sc(13)) - val_x;

        draw_text_line(g, label, f_lbl, Gdiplus::Color(255, 100, 116, 139), x, y, lbl_w, row_h);
        draw_text_line(g, value, f_val, val_color, val_x, y, val_w, row_h, trimming);
    }

    void paint_dashboard(HDC hdc) {
        RECT cr{};
        GetClientRect(hwnd, &cr);
        int cw = cr.right - cr.left;
        int ch = cr.bottom - cr.top;
        if (cw <= 0 || ch <= 0) return;

        HDC memDC = CreateCompatibleDC(hdc);
        HBITMAP memBmp = CreateCompatibleBitmap(hdc, cw, ch);
        HGDIOBJ oldBmp = SelectObject(memDC, memBmp);

        Gdiplus::Graphics g(memDC);
        g.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
        g.SetTextRenderingHint(Gdiplus::TextRenderingHintClearTypeGridFit);
        g.Clear(Gdiplus::Color(255, 245, 246, 248));

        Gdiplus::Font f_banner_title(L"Microsoft YaHei UI", static_cast<float>(sc(15)), Gdiplus::FontStyleBold, Gdiplus::UnitPixel);
        Gdiplus::Font f_banner_sub(L"Microsoft YaHei UI", static_cast<float>(sc(12)), Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);
        Gdiplus::Font f_card_title(L"Microsoft YaHei UI", static_cast<float>(sc(13)), Gdiplus::FontStyleBold, Gdiplus::UnitPixel);
        Gdiplus::Font f_label(L"Microsoft YaHei UI", static_cast<float>(sc(12)), Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);
        Gdiplus::Font f_val(L"Microsoft YaHei UI", static_cast<float>(sc(12)), Gdiplus::FontStyleBold, Gdiplus::UnitPixel);
        Gdiplus::Font f_hint(L"Microsoft YaHei UI", static_cast<float>(sc(11)), Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);
        Gdiplus::Font f_mono_sm(L"Consolas", static_cast<float>(sc(11)), Gdiplus::FontStyleRegular, Gdiplus::UnitPixel);

        const Gdiplus::Color col_primary(255, 15, 23, 42);
        const Gdiplus::Color col_secondary(255, 100, 116, 139);

        // 1. Header Banner
        BannerSummary banner = compute_banner_summary(
            report, active_action_label, error_message, needs_bootstrap, github_repo, github_branch, is_syncing_github
        );
        if (!active_action_label.empty() && !active_action_progress.empty()) {
            banner.subtitle = active_action_progress;
        }
        Gdiplus::Color dot_col = tone_gdi_color(banner.tone);
        Gdiplus::Color border_col(110, dot_col.GetR(), dot_col.GetG(), dot_col.GetB());
        draw_rounded_box(
            g, layout.banner, static_cast<float>(sc(10)),
            Gdiplus::Color(255, 255, 255, 255),
            border_col, 1.2f
        );

        // Status dot with soft glow halo
        int dot_d = sc(11);
        int dot_x = layout.banner.x + sc(16);
        int dot_y = layout.banner.y + (layout.banner.h - dot_d) / 2;
        Gdiplus::SolidBrush halo_br(Gdiplus::Color(55, dot_col.GetR(), dot_col.GetG(), dot_col.GetB()));
        g.FillEllipse(&halo_br, dot_x - sc(3), dot_y - sc(3), dot_d + sc(6), dot_d + sc(6));
        Gdiplus::SolidBrush dot_br(dot_col);
        g.FillEllipse(&dot_br, dot_x, dot_y, dot_d, dot_d);

        std::string badge_text = std::string("控制台 v") + kAppVersion;
        std::wstring badge_wtext = utf8_to_wide(badge_text);
        Gdiplus::StringFormat badge_measure_fmt;
        badge_measure_fmt.SetFormatFlags(Gdiplus::StringFormatFlagsNoWrap);
        Gdiplus::RectF badge_measured{};
        g.MeasureString(badge_wtext.c_str(), -1, &f_hint, Gdiplus::PointF(0.0f, 0.0f), &badge_measure_fmt, &badge_measured);
        int badge_pad_x = sc(8);
        int badge_w = static_cast<int>(std::ceil(badge_measured.Width)) + badge_pad_x * 2;
        int badge_h = sc(22);
        int badge_x = layout.auto_refresh_chk.x - sc(10) - badge_w;
        int badge_y = layout.banner.y + (layout.banner.h - badge_h) / 2;
        Rect badge_rc{badge_x, badge_y, badge_w, badge_h};
        draw_rounded_box(
            g, badge_rc, static_cast<float>(badge_h) / 2.0f,
            Gdiplus::Color(255, 241, 245, 249),
            Gdiplus::Color(255, 203, 213, 225),
            1.0f
        );
        draw_text_line(
            g, badge_text, f_hint, col_primary,
            static_cast<float>(badge_rc.x), static_cast<float>(badge_rc.y),
            static_cast<float>(badge_rc.w), static_cast<float>(badge_rc.h),
            Gdiplus::StringTrimmingNone, Gdiplus::StringAlignmentCenter
        );

        float text_x = static_cast<float>(dot_x + dot_d + sc(14));
        float text_w = std::max(40.0f, static_cast<float>(badge_rc.x - sc(12)) - text_x);
        draw_text_line(g, banner.title, f_banner_title, col_primary, text_x, static_cast<float>(layout.banner.y + sc(12)), text_w, static_cast<float>(sc(22)));
        draw_text_line(g, banner.subtitle, f_banner_sub, col_secondary, text_x, static_cast<float>(layout.banner.y + sc(36)), text_w, static_cast<float>(sc(20)));

        // 2. Card 1: Client & CDP
        draw_card_frame(g, layout.card_client, "官方客户端 & CDP", f_card_title);
        std::string client_ver = "未检测到";
        if (report.has_value() && report->antigravity.app_version.has_value()) {
            client_ver = "v" + *report->antigravity.app_version + " (" + report->antigravity.channel + ")";
        } else if (report.has_value() && report->antigravity.app_exists) {
            client_ver = "已安装 (" + report->antigravity.channel + ")";
        }
        std::string proc_val = "未运行";
        Gdiplus::Color proc_col = col_secondary;
        if (report.has_value() && !report->antigravity.running_processes.empty()) {
            proc_val = "运行中 (PID " + std::to_string(report->antigravity.running_processes[0].pid) + ")";
            proc_col = col_primary;
        }
        auto [cdp_lbl, cdp_tone] = format_cdp_status(report);
        draw_info_row(g, layout.card_client, 0, "客户端版本", client_ver, col_primary, f_label, f_val);
        draw_info_row(g, layout.card_client, 1, "主进程状态", proc_val, proc_col, f_label, f_val);
        draw_info_row(g, layout.card_client, 2, "CDP 调试链路", cdp_lbl, tone_text_color(cdp_tone), f_label, f_val);
        draw_info_row(g, layout.card_client, 3, "修改官方包体", "零修改（纯回环动态注入）", col_secondary, f_label, f_label);

        // 3. Card 2: Daemon Service
        draw_card_frame(g, layout.card_daemon, "后台守护服务", f_card_title);
        auto [autostart_lbl, autostart_tone] = format_daemon_autostart(report);
        std::string daemon_val = "-";
        Gdiplus::Color daemon_col = col_secondary;
        if (report.has_value()) {
            const auto& d = report->daemon;
            if (d.running) {
                daemon_val = d.pid.has_value() ? ("运行中 (PID " + std::to_string(*d.pid) + ")") : "运行中";
                daemon_col = tone_text_color(Tone::Green);
            } else {
                daemon_val = "已停止 (" + (d.state.empty() ? "stopped" : d.state) + ")";
                daemon_col = tone_text_color(Tone::Orange);
            }
        }
        std::string integrity_val = "-";
        Gdiplus::Color integrity_col = col_secondary;
        if (report.has_value()) {
            const auto& dep = report->deployment;
            if (!dep.installed) {
                integrity_val = "尚未安装";
            } else if (dep.target_integrity_clean) {
                integrity_val = "SHA-256 完整";
                integrity_col = col_primary;
            } else {
                integrity_val = "有 " + std::to_string(dep.target_modified_count) + " 处本地漂移";
                integrity_col = tone_text_color(Tone::Orange);
            }
        }
        std::string node_val = "-";
        if (report.has_value()) {
            node_val = "v" + report->node.version + (report->node.sqlite_available ? " (SQLite 就绪)" : "");
        }
        draw_info_row(g, layout.card_daemon, 0, "Windows 自启", autostart_lbl, tone_text_color(autostart_tone), f_label, f_val);
        draw_info_row(g, layout.card_daemon, 1, "守护进程", daemon_val, daemon_col, f_label, f_val);
        draw_info_row(g, layout.card_daemon, 2, "运行清单校验", integrity_val, integrity_col, f_label, f_val);
        draw_info_row(g, layout.card_daemon, 3, "Node 运行时", node_val, col_primary, f_label, f_val);

        // 4. Card 3: Live Window Injection (Read-Only)
        draw_card_frame(g, layout.card_live, "窗口实时注入（只读）", f_card_title);
        bool injected = report.has_value() && report->live_window.injected;
        std::string patch_ver = (report.has_value() && report->live_window.version.has_value()) ? *report->live_window.version : "-";
        std::string i18n_pill = "-";
        if (injected) {
            std::string pill = report->live_window.pill_mounted ? "底栏已挂载" : "等待进入对话页";
            i18n_pill = std::to_string(report->live_window.dict_count) + " 词条 · " + pill;
        }
        draw_info_row(g, layout.card_live, 0, "注入状态", injected ? "已挂载生效" : "未挂载", injected ? tone_text_color(Tone::Green) : col_secondary, f_label, f_val);
        draw_info_row(g, layout.card_live, 1, "生效补丁号", patch_ver, col_primary, f_label, f_val);
        draw_info_row(g, layout.card_live, 2, "汉化 / 底栏", i18n_pill, col_primary, f_label, f_val);
        draw_text_wrap(
            g,
            "具体功能模块与外观开关请在 Antigravity「设置 → Codex 主题」中调整。",
            f_hint,
            col_secondary,
            static_cast<float>(layout.card_live.x + sc(13)),
            static_cast<float>(layout.card_live.y + sc(115)),
            static_cast<float>(layout.card_live.w - sc(26)),
            static_cast<float>(sc(26))
        );

        // 5. Card 4: GitHub Sync & Quick Deploy
        draw_card_frame(g, layout.card_sync, "GitHub 同步与快速部署", f_card_title);
        bool is_git = is_git_workspace_dir(workspace_path);
        std::string cloud_val;
        Gdiplus::Color cloud_col = tone_text_color(Tone::Blue);
        if (is_git) {
            cloud_val = "本地开发仓（已保护）";
            cloud_col = tone_text_color(Tone::Orange);
        } else if (needs_bootstrap) {
            cloud_val = "待首次拉取";
            cloud_col = tone_text_color(Tone::Blue);
        } else if (!last_github_commit_short.empty()) {
            cloud_val = last_github_commit_short + " · " + github_branch;
            cloud_col = tone_text_color(Tone::Green);
        } else {
            cloud_val = "尚未检查 (" + github_branch + ")";
            cloud_col = tone_text_color(Tone::Blue);
        }

        std::string sync_val = "-";
        Gdiplus::Color sync_col = col_secondary;
        if (needs_bootstrap) {
            sync_val = "拉取后自动生成";
            sync_col = tone_text_color(Tone::Blue);
        } else if (report.has_value()) {
            const auto& dep = report->deployment;
            if (!dep.installed) {
                sync_val = "待首次部署";
                sync_col = tone_text_color(Tone::Blue);
            } else if (dep.in_sync) {
                sync_val = "源码与运行目录一致";
                sync_col = tone_text_color(Tone::Green);
            } else {
                sync_val = std::to_string(dep.changed_count) + " 个文件有改动待部署";
                sync_col = tone_text_color(Tone::Blue);
            }
        }
        bool rb_ok = report.has_value() && report->deployment.rollback_available;
        draw_info_row(g, layout.card_sync, 0, "云端版本", cloud_val, cloud_col, f_label, f_val);
        draw_info_row(g, layout.card_sync, 1, "本地部署", sync_val, sync_col, f_label, f_val);
        draw_info_row(g, layout.card_sync, 2, "回滚与配置", rb_ok ? "core.prev 可回滚 · 保留分类卡" : "仅同步功能 · 保留本机分类卡", col_secondary, f_label, f_label);

        if (report.has_value() && !report->deployment.changed_files.empty()) {
            const auto& cf = report->deployment.changed_files;
            std::string line = "• [" + format_change_tag(cf[0].status) + "] " + cf[0].file;
            if (cf.size() > 1) {
                line += " (+ " + std::to_string(cf.size() - 1) + ")";
            }
            draw_text_line(
                g, line, f_mono_sm, tone_text_color(Tone::Blue),
                static_cast<float>(layout.card_sync.x + sc(13)),
                static_cast<float>(layout.card_sync.y + sc(116)),
                static_cast<float>(layout.card_sync.w - sc(26)),
                static_cast<float>(sc(18)), Gdiplus::StringTrimmingEllipsisPath
            );
        } else if (!last_github_commit_message.empty()) {
            draw_info_row(
                g, layout.card_sync, 3, "最新提交",
                last_github_commit_message,
                col_secondary, f_label, f_label, Gdiplus::StringTrimmingEllipsisCharacter
            );
        } else {
            draw_info_row(
                g, layout.card_sync, 3, "源码目录",
                abbreviate_home_path(workspace_path, get_user_home()),
                col_secondary, f_label, f_mono_sm, Gdiplus::StringTrimmingEllipsisPath
            );
        }

        // 5.5 GitHub Cloud Sync Strip
        Gdiplus::Color gh_accent = !github_sync_error.empty()
            ? tone_gdi_color(Tone::Orange)
            : tone_gdi_color(Tone::Blue);
        draw_rounded_box(
            g, layout.github_strip, static_cast<float>(sc(10)),
            Gdiplus::Color(255, 255, 255, 255),
            Gdiplus::Color(95, gh_accent.GetR(), gh_accent.GetG(), gh_accent.GetB()),
            1.0f
        );
        int gdot_d = sc(8);
        int gdot_x = layout.github_strip.x + sc(14);
        int gdot_y = layout.github_strip.y + (layout.github_strip.h - gdot_d) / 2;
        Gdiplus::SolidBrush gdot_br(gh_accent);
        g.FillEllipse(&gdot_br, gdot_x, gdot_y, gdot_d, gdot_d);

        float gh_tx = static_cast<float>(gdot_x + gdot_d + sc(10));
        float gh_tw = std::max(40.0f, static_cast<float>(layout.gh_auto_update_chk.x - sc(10)) - gh_tx);
        std::string gh_title = "GitHub 云端同步  " + github_repo + " · " + github_branch;
        std::string gh_sub;
        Gdiplus::Color gh_sub_col = col_secondary;
        if (is_syncing_github) {
            gh_sub = "正在向 GitHub 检查最新提交并同步核心功能（保留本机分类卡）…";
        } else if (is_git) {
            gh_sub = "当前为本地 .git 开发仓已保护防误覆盖；点「配置…」可一键切换托管目录";
            gh_sub_col = tone_text_color(Tone::Orange);
        } else if (!github_sync_error.empty()) {
            gh_sub = "上次检查失败（" + last_github_check + "）：" + github_sync_error;
            gh_sub_col = tone_text_color(Tone::Orange);
        } else if (!github_sync_note.empty()) {
            gh_sub = github_sync_note + " · 上次检查 " + last_github_check;
        } else if (needs_bootstrap) {
            gh_sub = "未检测到本地源码，点右侧按钮即可直接从 GitHub 拉取并生成运行环境";
        } else {
            gh_sub = std::string(auto_update_github ? "每 5 分钟自动检查" : "仅手动更新") +
                " · 上次检查 " + last_github_check + " · 仅同步功能，保留分类卡";
        }
        draw_text_line(g, gh_title, f_val, col_primary, gh_tx, static_cast<float>(layout.github_strip.y + sc(7)), gh_tw, static_cast<float>(sc(19)));
        draw_text_line(g, gh_sub, f_hint, gh_sub_col, gh_tx, static_cast<float>(layout.github_strip.y + sc(28)), gh_tw, static_cast<float>(sc(18)));

        const Gdiplus::Color red(255, 220, 38, 38);
        if (console_update_visible()) {
            const auto& notice = layout.console_update_strip;
            draw_rounded_box(g, notice, sc(10), Gdiplus::Color(255, 255, 255, 255),
                             Gdiplus::Color(120, 220, 38, 38), 1.0f);
            Gdiplus::SolidBrush badge(red);
            g.FillEllipse(&badge, gdot_x, notice.y + (notice.h - gdot_d) / 2, gdot_d, gdot_d);
            const float text_width = layout.console_update_btn.x - sc(10) - gh_tx;
            const std::string title = console_upd.latest_version
                ? "控制台新版本 v" + *console_upd.latest_version + "（当前 v" + kAppVersion + "）" : "控制台更新";
            const std::string detail = !console_update_error.empty() ? console_update_error :
                console_upd.replace_blocked_reason.value_or(console_upd.ready_to_apply
                    ? "已通过安全校验，点击右侧按钮重启并自动升级" : "开发仓仅检查版本，请切换至托管目录以自动下载");
            draw_text_line(g, title, f_val, col_primary, gh_tx, notice.y + sc(7), text_width, sc(19));
            draw_text_line(g, detail, f_hint, col_secondary, gh_tx, notice.y + sc(28), text_width, sc(18));
        }

        const auto& strip = layout.client_update_strip;
        const bool failed = !checking_client && !needs_bootstrap && !official_error.empty();
        const auto accent = official.update_available == true ? red : tone_gdi_color(failed ? Tone::Orange : Tone::Blue);
        draw_rounded_box(g, strip, sc(10), Gdiplus::Color(255, 255, 255, 255),
            Gdiplus::Color(95, accent.GetR(), accent.GetG(), accent.GetB()), 1.0f);
        Gdiplus::SolidBrush dot(accent);
        g.FillEllipse(&dot, gdot_x, strip.y + (strip.h - gdot_d) / 2, gdot_d, gdot_d);
        const float width = layout.client_check_btn.x - sc(10) - gh_tx;
        const std::string subtitle = active_action_label == kClientUpdateLabel && !active_action_progress.empty()
            ? active_action_progress : needs_bootstrap ? "请先从 GitHub 拉取源码" :
            checking_client ? "正在检查官网版本…" : failed ? official_error : official_note;
        draw_text_line(g, "官方客户端更新", f_val, col_primary, gh_tx, strip.y + sc(7), width, sc(19));
        draw_text_line(g, subtitle, f_hint, failed ? accent : col_secondary, gh_tx, strip.y + sc(28), width, sc(18));

        // 6. Footer Path & Timestamp
        std::string foot_src = std::string("v") + kAppVersion + " · 源码：" + abbreviate_home_path(workspace_path, get_user_home());
        draw_text_line(
            g, foot_src, f_mono_sm, col_secondary,
            static_cast<float>(layout.footer_path.x),
            static_cast<float>(layout.footer_path.y),
            static_cast<float>(layout.footer_path.w),
            static_cast<float>(layout.footer_path.h),
            Gdiplus::StringTrimmingEllipsisPath
        );
        draw_text_line(
            g, "更新于 " + last_updated, f_hint, col_secondary,
            static_cast<float>(layout.footer_updated_lbl.x),
            static_cast<float>(layout.footer_updated_lbl.y),
            static_cast<float>(layout.footer_updated_lbl.w),
            static_cast<float>(layout.footer_updated_lbl.h),
            Gdiplus::StringTrimmingEllipsisCharacter,
            Gdiplus::StringAlignmentFar
        );

        BitBlt(hdc, 0, 0, cw, ch, memDC, 0, 0, SRCCOPY);
        SelectObject(memDC, oldBmp);
        DeleteObject(memBmp);
        DeleteDC(memDC);
    }

    void release_singleton() {
        if (!singleton_mutex_ptr || !*singleton_mutex_ptr) return;
        ReleaseMutex(*singleton_mutex_ptr);
        CloseHandle(*singleton_mutex_ptr);
        *singleton_mutex_ptr = nullptr;
    }

    void restore_main_window() {
        ShowWindow(hwnd, IsIconic(hwnd) ? SW_RESTORE : SW_SHOW);
        SetForegroundWindow(hwnd);
    }

    static HICON make_tray_badge(HICON icon) {
        if (!icon) return nullptr;
        Gdiplus::Bitmap source(icon);
        Gdiplus::Bitmap image(16, 16, PixelFormat32bppARGB);
        if (source.GetLastStatus() != Gdiplus::Ok || image.GetLastStatus() != Gdiplus::Ok) return nullptr;
        {
            Gdiplus::Graphics g(&image);
            if (g.DrawImage(&source, 0, 0, 16, 16) != Gdiplus::Ok) return nullptr;
            g.SetSmoothingMode(Gdiplus::SmoothingModeAntiAlias);
            Gdiplus::SolidBrush edge(Gdiplus::Color(255, 255, 255, 255));
            Gdiplus::SolidBrush red(Gdiplus::Color(255, 220, 38, 38));
            g.FillEllipse(&edge, 8, 0, 7, 7);
            g.FillEllipse(&red, 9, 1, 5, 5);
        }
        HICON result = nullptr;
        return image.GetHICON(&result) == Gdiplus::Ok ? result : nullptr;
    }

    void update_tray(DWORD operation) {
        if (is_quitting) return;
        tray.cbSize = sizeof(tray);
        tray.hWnd = hwnd;
        tray.uID = 1;
        tray.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
        tray.uCallbackMessage = kWmTrayIcon;
        auto small = reinterpret_cast<HICON>(GetClassLongPtrW(hwnd, GCLP_HICONSM));
        const bool show_badge = console_upd.ready_to_apply || official.update_available == true;
        if (show_badge && !tray_badge) tray_badge = make_tray_badge(small);
        tray.hIcon = show_badge && tray_badge ? tray_badge : small;
        std::string tip = std::string("Antigravity 控制台 v") + kAppVersion;
        if (console_upd.update_available && console_upd.latest_version)
            tip += " · 控制台新版本 v" + *console_upd.latest_version;
        if (official.update_available == true && official.latest_version)
            tip += " · 官方客户端 v" + *official.latest_version;
        lstrcpynW(tray.szTip, utf8_to_wide(tip).c_str(), static_cast<int>(std::size(tray.szTip)));
        Shell_NotifyIconW(operation, &tray);
    }

    void quit_application() {
        is_quitting = true;
        DestroyWindow(hwnd);
    }

    void show_tray_menu() {
        HMENU menu = CreatePopupMenu();
        if (!menu) return;
        enum { open = 1, upgrade, client, quit };
        AppendMenuW(menu, MF_STRING, open, L"打开 Antigravity 控制台");
        SetMenuDefaultItem(menu, open, FALSE);
        if (console_upd.ready_to_apply && console_upd.latest_version) {
            auto title = utf8_to_wide("重启升级控制台至 v" + *console_upd.latest_version);
            AppendMenuW(menu, MF_STRING | (can_apply_console() ? MF_ENABLED : MF_GRAYED), upgrade, title.c_str());
        }
        if (official.update_available == true && official.latest_version) {
            auto title = utf8_to_wide("发现官方客户端 v" + *official.latest_version + "（点击查看）");
            AppendMenuW(menu, MF_STRING, client, title.c_str());
        }
        AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
        AppendMenuW(menu, MF_STRING, quit, L"退出控制台");
        POINT pt{};
        GetCursorPos(&pt);
        SetForegroundWindow(hwnd);
        int id = TrackPopupMenu(menu, TPM_RETURNCMD | TPM_RIGHTBUTTON, pt.x, pt.y, 0, hwnd, nullptr);
        DestroyMenu(menu);
        PostMessageW(hwnd, WM_NULL, 0, 0);
        if (id == open || id == client) restore_main_window();
        else if (id == upgrade) apply_console_update();
        else if (id == quit) quit_application();
    }

    // MARK: - Window Message Router

    LRESULT handle_message(UINT msg, WPARAM wp, LPARAM lp) {
        if (msg == WM_TASKBARCREATED && WM_TASKBARCREATED != 0) {
            update_tray(NIM_ADD);
            return 0;
        }
        switch (msg) {
            case kWmRestoreWindow:
                restore_main_window();
                return 0;
            case kWmTrayIcon:
                if (lp == WM_LBUTTONUP || lp == WM_LBUTTONDBLCLK) restore_main_window();
                else if (lp == WM_RBUTTONUP) show_tray_menu();
                return 0;
            case WM_CLOSE:
                if (!is_quitting) {
                    ShowWindow(hwnd, SW_HIDE);
                    return 0;
                }
                break;
            case WM_QUERYENDSESSION:
                is_quitting = true;
                return TRUE;
            case WM_ENDSESSION:
                is_quitting = wp != 0;
                if (is_quitting) quit_application();
                return 0;
            case WM_CREATE: {
                dpi = get_window_dpi(hwnd);
                dpi_scale = static_cast<float>(dpi) / 96.0f;
                create_children();
                apply_layout();
                update_tray(NIM_ADD);
                SetTimer(hwnd, kTimerStartupConsoleCheck, 3000, nullptr);
                SetTimer(hwnd, kTimerConsoleUpdate, 900000, nullptr); // 每 15 分钟检查控制台
                SetTimer(hwnd, kTimerClientCheck, 1800000, nullptr); // 每 30 分钟检查官方客户端
                SetTimer(hwnd, kTimerAutoRefresh, 5000, nullptr);
                update_github_timer();
                start_runtime();
                return 0;
            }
            case WM_GETMINMAXINFO: {
                auto* mmi = reinterpret_cast<MINMAXINFO*>(lp);
                RECT adj{0, 0, sc(760), min_height(show_logs)};
                DWORD style = static_cast<DWORD>(GetWindowLongPtrW(hwnd, GWL_STYLE));
                DWORD ex_style = static_cast<DWORD>(GetWindowLongPtrW(hwnd, GWL_EXSTYLE));
                AdjustWindowRectEx(&adj, style, FALSE, ex_style);
                mmi->ptMinTrackSize.x = adj.right - adj.left;
                mmi->ptMinTrackSize.y = adj.bottom - adj.top;
                return 0;
            }
            case WM_SIZE: {
                apply_layout();
                return 0;
            }
            case WM_DPICHANGED: {
                dpi = HIWORD(wp);
                dpi_scale = static_cast<float>(dpi) / 96.0f;
                const auto* suggested = reinterpret_cast<const RECT*>(lp);
                if (suggested) {
                    SetWindowPos(
                        hwnd, nullptr,
                        suggested->left, suggested->top,
                        suggested->right - suggested->left,
                        suggested->bottom - suggested->top,
                        SWP_NOZORDER | SWP_NOACTIVATE
                    );
                }
                rebuild_fonts();
                apply_layout();
                return 0;
            }
            case WM_TIMER: {
                if (wp == kTimerAutoRefresh && auto_refresh && !is_refreshing && active_action_label.empty()) {
                    if (GetForegroundWindow() == hwnd) {
                        trigger_refresh_status();
                    }
                } else if (wp == kTimerConsoleUpdate) {
                    check_console_update();
                } else if (wp == kTimerStartupConsoleCheck) {
                    KillTimer(hwnd, kTimerStartupConsoleCheck);
                    if (startup_check_pending) check_console_update();
                } else if (wp == kTimerClientCheck) {
                    check_official_client(false);
                } else if (wp == kTimerGithubSync) {
                    if (auto_update_github && !is_syncing_github && active_action_label.empty() && !is_git_workspace_dir(workspace_path)) {
                        trigger_github_sync(false, false);
                    }
                } else if (wp == kTimerStartupSync) {
                    if (is_refreshing || !active_action_label.empty()) return 0;
                    KillTimer(hwnd, kTimerStartupSync);
                    if (auto_update_github && !is_syncing_github && active_action_label.empty() && !is_git_workspace_dir(workspace_path)) {
                        trigger_github_sync(false, false);
                    }
                }
                return 0;
            }
            case WM_ERASEBKGND:
                return 1;
            case WM_PAINT: {
                PAINTSTRUCT ps{};
                HDC hdc = BeginPaint(hwnd, &ps);
                paint_dashboard(hdc);
                EndPaint(hwnd, &ps);
                return 0;
            }
            case WM_DRAWITEM: {
                draw_owner_button(reinterpret_cast<const DRAWITEMSTRUCT*>(lp));
                return TRUE;
            }
            case WM_CTLCOLORSTATIC:
            case WM_CTLCOLORBTN: {
                HDC hdc = reinterpret_cast<HDC>(wp);
                HWND ctrl = reinterpret_cast<HWND>(lp);
                if (ctrl == hAutoRefresh || ctrl == hChkAutoUpdate) {
                    SetBkColor(hdc, RGB(255, 255, 255));
                    SetTextColor(hdc, RGB(51, 65, 85));
                    return reinterpret_cast<INT_PTR>(hbrCardBg);
                }
                if (ctrl == hLogEdit) {
                    SetBkColor(hdc, RGB(250, 251, 253));
                    SetTextColor(hdc, RGB(30, 41, 59));
                    return reinterpret_cast<INT_PTR>(hbrLogBg);
                }
                break;
            }
            case WM_COMMAND: {
                int id = LOWORD(wp);
                switch (id) {
                    case kIdAutoRefresh:
                        auto_refresh = (SendMessageW(hAutoRefresh, BM_GETCHECK, 0, 0) == BST_CHECKED);
                        break;
                    case kIdGhAutoUpdate:
                        auto_update_github = (SendMessageW(hChkAutoUpdate, BM_GETCHECK, 0, 0) == BST_CHECKED);
                        write_registry_bool(kRegAutoUpdateValue, auto_update_github);
                        update_github_timer();
                        InvalidateRect(hwnd, nullptr, FALSE);
                        break;
                    case kIdGhConfig:
                        open_github_config_dialog();
                        break;
                    case kIdConsoleUpdate:
                        apply_console_update();
                        break;
                    case kIdClientCheck:
                        check_official_client(true);
                        return 0;
                    case kIdClientUpdate:
                        run_official_client_update();
                        return 0;
                    case kIdGhSync:
                        if (node_path.empty()) start_runtime();
                        else trigger_manual_github_sync();
                        break;
                    case kIdRefresh:
                        trigger_refresh_status();
                        break;
                    case kIdDeploy:
                        run_cli_action("正在同步源码并热部署…", {"install"});
                        break;
                    case kIdRelaunch:
                        run_cli_action("正在以 CDP 模式启动/重启客户端…", {"relaunch"}, true, false);
                        break;
                    case kIdVerify:
                        run_cli_action("正在向当前窗口单次重推注入…", {"verify"});
                        break;
                    case kIdRollback: {
                        int ans = MessageBoxW(
                            hwnd,
                            utf8_to_wide("将使用备份的 core.prev 覆盖运行目录，并立即恢复当前窗口至上一版注入状态。").c_str(),
                            utf8_to_wide("确认回滚上一版？").c_str(),
                            MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON2
                        );
                        if (ans == IDYES) {
                            run_cli_action("正在回滚至上一版…", {"rollback"});
                        }
                        break;
                    }
                    case kIdUninstall: {
                        int ans = MessageBoxW(
                            hwnd,
                            utf8_to_wide("将停止 Windows 后台自启服务、清理快捷方式调试参数并移除当前窗口注入（恢复官方英文无主题状态）。user/config.json 个性化配置会保留，随时可点「快速部署」重新启用。").c_str(),
                            utf8_to_wide("停用后台守护并还原原生界面？").c_str(),
                            MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2
                        );
                        if (ans == IDYES) {
                            run_cli_action("正在停用守护并还原原生界面…", {"uninstall"});
                        }
                        break;
                    }
                    case kIdTabCmd:
                        selected_log_tab = LogTab::Command;
                        sync_controls_state();
                        refresh_log_box();
                        break;
                    case kIdTabOut:
                        selected_log_tab = LogTab::DaemonOut;
                        sync_controls_state();
                        refresh_log_box();
                        break;
                    case kIdTabErr:
                        selected_log_tab = LogTab::DaemonErr;
                        sync_controls_state();
                        refresh_log_box();
                        break;
                    case kIdCollapseLog:
                        set_show_logs(false);
                        break;
                    case kIdToggleLogs:
                        set_show_logs(!show_logs);
                        break;
                    case kIdInstallSelf:
                        install_self_to_local_programs();
                        break;
                    case kIdChooseDir:
                        choose_workspace_dir();
                        break;
                    case kIdOpenSrc:
                        open_in_explorer(workspace_path);
                        break;
                    case kIdOpenTarget:
                        if (report.has_value() && !report->deployment.target_dir.empty()) {
                            open_in_explorer(report->deployment.target_dir);
                        }
                        break;
                    default:
                        break;
                }
                return 0;
            }
            case kWmStatusDone:
                on_status_done(reinterpret_cast<StatusPayload*>(lp));
                return 0;
            case kWmActionProgress: {
                std::unique_ptr<std::string> line(reinterpret_cast<std::string*>(lp));
                active_action_progress = std::move(*line);
                command_log += active_action_progress + "\n";
                if (selected_log_tab == LogTab::Command) {
                    refresh_log_box();
                    SendMessageW(hLogEdit, EM_SETSEL, GetWindowTextLengthW(hLogEdit), -1);
                    SendMessageW(hLogEdit, EM_SCROLLCARET, 0, 0);
                }
                InvalidateRect(hwnd, nullptr, FALSE);
                return 0;
            }
            case kWmActionDone:
                on_action_done(reinterpret_cast<ActionPayload*>(lp));
                return 0;
            case kWmConsoleDone:
                on_console_done();
                return 0;
            case kWmClientCheckDone:
                if (!checking_client) return 0;
                client_check_thread.join();
                checking_client = false;
                apply_client_report(client_check_result);
                update_tray(NIM_MODIFY);
                if (wp && active_action_label.empty() && !is_syncing_github) {
                    command_log = "$ node install.mjs update-client --check-only (exit " +
                        std::to_string(client_check_result.exit_code) + ")\n" +
                        client_check_result.stdout_text + client_check_result.stderr_text;
                    refresh_log_box();
                }
                sync_controls_state();
                InvalidateRect(hwnd, nullptr, FALSE);
                return 0;
            case kWmSyncDone:
                on_sync_done(reinterpret_cast<SyncPayload*>(lp));
                return 0;
            case WM_DESTROY:
                KillTimer(hwnd, kTimerConsoleUpdate);
                KillTimer(hwnd, kTimerStartupConsoleCheck);
                KillTimer(hwnd, kTimerClientCheck);
                Shell_NotifyIconW(NIM_DELETE, &tray);
                if (tray_badge) {
                    DestroyIcon(tray_badge);
                    tray_badge = nullptr;
                }
                KillTimer(hwnd, kTimerAutoRefresh);
                KillTimer(hwnd, kTimerGithubSync);
                KillTimer(hwnd, kTimerStartupSync);
                stop_workers();
                MSG pending;
                while (PeekMessageW(&pending, hwnd, kWmActionProgress, kWmActionProgress, PM_REMOVE)) {
                    delete reinterpret_cast<std::string*>(pending.lParam);
                }
                PostQuitMessage(0);
                return 0;
            default:
                break;
        }
        return DefWindowProcW(hwnd, msg, wp, lp);
    }

    static LRESULT CALLBACK WndProc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
        ControlWindow* self = nullptr;
        if (msg == WM_NCCREATE) {
            auto* cs = reinterpret_cast<CREATESTRUCTW*>(lp);
            self = reinterpret_cast<ControlWindow*>(cs->lpCreateParams);
            self->hwnd = hwnd;
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(self));
        } else {
            self = reinterpret_cast<ControlWindow*>(GetWindowLongPtrW(hwnd, GWLP_USERDATA));
        }
        if (self) return self->handle_message(msg, wp, lp);
        return DefWindowProcW(hwnd, msg, wp, lp);
    }
};

} // namespace

int WINAPI wWinMain(HINSTANCE hInstance, HINSTANCE, PWSTR, int nCmdShow) {
    // Single-instance check: focus existing control window if already running
    HANDLE hMutex = CreateMutexW(nullptr, TRUE, kMutexName);
    if (hMutex && GetLastError() == ERROR_ALREADY_EXISTS) {
        if (HWND existing = FindWindowW(kWindowClass, nullptr)) {
            DWORD pid = 0;
            GetWindowThreadProcessId(existing, &pid);
            if (pid) AllowSetForegroundWindow(pid);
            PostMessageW(existing, kWmRestoreWindow, 0, 0);
        }
        CloseHandle(hMutex);
        return 0;
    }

    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);

    INITCOMMONCONTROLSEX icc{};
    icc.dwSize = sizeof(icc);
    icc.dwICC = ICC_STANDARD_CLASSES | ICC_WIN95_CLASSES;
    InitCommonControlsEx(&icc);

    Gdiplus::GdiplusStartupInput gdip_in{};
    ULONG_PTR gdip_token = 0;
    Gdiplus::GdiplusStartup(&gdip_token, &gdip_in, nullptr);

    HICON hIconBig = LoadIconW(hInstance, MAKEINTRESOURCEW(1));
    HICON hIconSmall = static_cast<HICON>(LoadImageW(hInstance, MAKEINTRESOURCEW(1), IMAGE_ICON, 16, 16, LR_DEFAULTCOLOR));

    WNDCLASSEXW wc{};
    wc.cbSize = sizeof(wc);
    wc.style = CS_HREDRAW | CS_VREDRAW;
    wc.lpfnWndProc = ControlWindow::WndProc;
    wc.hInstance = hInstance;
    wc.hIcon = hIconBig ? hIconBig : LoadIconW(nullptr, IDI_APPLICATION);
    wc.hIconSm = hIconSmall ? hIconSmall : wc.hIcon;
    wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
    wc.hbrBackground = nullptr;
    wc.lpszClassName = kWindowClass;
    RegisterClassExW(&wc);

    ControlWindow ctrl;
    ctrl.singleton_mutex_ptr = &hMutex;

    // Size initial window according to primary monitor DPI
    HDC screenDC = GetDC(nullptr);
    UINT init_dpi = screenDC ? static_cast<UINT>(GetDeviceCaps(screenDC, LOGPIXELSX)) : 96;
    if (screenDC) ReleaseDC(nullptr, screenDC);
    float init_scale = static_cast<float>(init_dpi >= 72 ? init_dpi : 96) / 96.0f;

    RECT wr{
        0, 0,
        static_cast<LONG>(std::lround(810 * init_scale)),
        static_cast<LONG>(std::lround(656 * init_scale))
    };
    DWORD style = WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN;
    AdjustWindowRectEx(&wr, style, FALSE, 0);
    int win_w = wr.right - wr.left;
    int win_h = wr.bottom - wr.top;
    int screen_w = GetSystemMetrics(SM_CXSCREEN);
    int screen_h = GetSystemMetrics(SM_CYSCREEN);
    int win_x = std::max(0, (screen_w - win_w) / 2);
    int win_y = std::max(0, (screen_h - win_h) / 2);

    HWND hwnd = CreateWindowExW(
        0, kWindowClass, utf8_to_wide(std::string("Antigravity 控制台 v") + kAppVersion).c_str(), style,
        win_x, win_y, win_w, win_h,
        nullptr, nullptr, hInstance, &ctrl
    );

    if (hwnd) {
        ShowWindow(hwnd, nCmdShow);
        UpdateWindow(hwnd);

        MSG msg{};
        while (GetMessageW(&msg, nullptr, 0, 0) > 0) {
            if (!IsDialogMessageW(hwnd, &msg)) {
                TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
    }

    Gdiplus::GdiplusShutdown(gdip_token);
    CoUninitialize();
    if (hMutex) CloseHandle(hMutex);
    return 0;
}
