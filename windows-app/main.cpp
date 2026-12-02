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
#include <commctrl.h>
#include <dwmapi.h>
#include <gdiplus.h>
#include <shellapi.h>
#include <shobjidl.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <ctime>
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
constexpr wchar_t kWindowTitle[] = L"Antigravity \x63A7\x5236\x53F0"; // Antigravity 控制台
constexpr wchar_t kMutexName[] = L"Local\\AntigravityWorkbenchControlSingleton";
constexpr wchar_t kRegSubKey[] = L"Software\\AntigravityWorkbenchControl";
constexpr wchar_t kRegWorkspaceValue[] = L"WorkspacePath";

constexpr UINT kTimerAutoRefresh = 1;
constexpr UINT kWmStatusDone = WM_APP + 101;
constexpr UINT kWmActionDone = WM_APP + 102;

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
    kIdToggleLogs = 1016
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

std::string get_exe_dir() {
    wchar_t buf[MAX_PATH * 4]{};
    DWORD len = GetModuleFileNameW(nullptr, buf, static_cast<DWORD>(std::size(buf)));
    if (len == 0) return "";
    std::wstring full(buf, len);
    auto pos = full.find_last_of(L"\\/");
    if (pos == std::wstring::npos) return "";
    return wide_to_utf8(full.substr(0, pos));
}

std::string read_registry_workspace() {
    DWORD size = 0;
    if (RegGetValueW(HKEY_CURRENT_USER, kRegSubKey, kRegWorkspaceValue, RRF_RT_REG_SZ, nullptr, nullptr, &size) != ERROR_SUCCESS || size == 0) {
        return "";
    }
    std::wstring buf(size / sizeof(wchar_t), L'\0');
    if (RegGetValueW(HKEY_CURRENT_USER, kRegSubKey, kRegWorkspaceValue, RRF_RT_REG_SZ, nullptr, buf.data(), &size) != ERROR_SUCCESS) {
        return "";
    }
    while (!buf.empty() && buf.back() == L'\0') buf.pop_back();
    return wide_to_utf8(buf);
}

void write_registry_workspace(const std::string& path_utf8) {
    HKEY hkey = nullptr;
    if (RegCreateKeyExW(HKEY_CURRENT_USER, kRegSubKey, 0, nullptr, 0, KEY_SET_VALUE, nullptr, &hkey, nullptr) != ERROR_SUCCESS) {
        return;
    }
    std::wstring w = utf8_to_wide(path_utf8);
    RegSetValueExW(
        hkey,
        kRegWorkspaceValue,
        0,
        REG_SZ,
        reinterpret_cast<const BYTE*>(w.c_str()),
        static_cast<DWORD>((w.size() + 1) * sizeof(wchar_t))
    );
    RegCloseKey(hkey);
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

std::string read_pipe_all(HANDLE hPipe) {
    std::string out;
    char buf[4096];
    DWORD read_bytes = 0;
    while (ReadFile(hPipe, buf, sizeof(buf), &read_bytes, nullptr) && read_bytes > 0) {
        out.append(buf, read_bytes);
    }
    return out;
}

struct ActiveProcessGuard {
    std::mutex mu;
    HANDLE handle = nullptr;

    void set(HANDLE h) {
        std::lock_guard<std::mutex> lock(mu);
        handle = h;
    }

    void terminate_if_active() {
        std::lock_guard<std::mutex> lock(mu);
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
    ActiveProcessGuard* active_proc = nullptr) {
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
    std::thread t_err([&]() { err_buf = read_pipe_all(err_read); });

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

bool is_supported_node_binary(const std::string& exe_path) {
    if (!file_exists_utf8(exe_path)) return false;
    auto res = run_process_hidden(exe_path, {"-p", "process.versions.node"}, "", 4000);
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

std::string resolve_node_executable() {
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
    std::vector<std::string> subcommand_args;
    std::string stamp;
    bool is_relaunch = false;
    bool is_force_relaunch = false;
    CommandExecResult result;
};

struct StatusPayload {
    CommandExecResult result;
};

class ControlWindow {
public:
    HWND hwnd = nullptr;
    UINT dpi = 96;
    float dpi_scale = 1.0f;

    std::string workspace_path;
    std::string node_path;
    std::optional<StatusReport> report;
    std::string error_message;
    std::string active_action_label;
    std::string command_log =
        "\xE5\xB0\xB1\xE7\xBB\xAA\xE3\x80\x82\xE6\x89\x80\xE6\x9C\x89\xE4\xB8\x9A\xE5\x8A\xA1\xE5\x8A\x9F\xE8\x83\xBD\xE5\x9D\x87\xE4\xBF\x9D\xE7\x95\x99\xE5\x9C\xA8\xE6\xBA\x90\xE7\xA0\x81\xE7\x9B\xAE\xE5\xBD\x95\xE4\xB8\x8E\xE8\xBF\x90\xE8\xA1\x8C\xE7\x9B\xAE\xE5\xBD\x95\xEF\xBC\x8C\xE6\x9C\xAC\xE6\x8E\xA7\xE5\x88\xB6\xE7\xAB\xAF\xE4\xBB\x85\xE8\xB4\x9F\xE8\xB4\xA3\xE7\x8A\xB6\xE6\x80\x81\xE5\xB7\xA1\xE6\xA3\x80\xE4\xB8\x8E\xE5\xBF\xAB\xE9\x80\x9F\xE9\x83\xA8\xE7\xBD\xB2\xE3\x80\x82";
    bool auto_refresh = true;
    bool show_logs = false;
    LogTab selected_log_tab = LogTab::Command;
    std::string last_updated = "--:--:--";

    bool is_refreshing = false;
    std::atomic<bool> shutting_down{false};
    ActiveProcessGuard active_refresh_proc;
    ActiveProcessGuard active_action_proc;
    std::thread refresh_thread;
    std::thread action_thread;

    DashboardLayout layout{};
    HWND hovered_btn = nullptr;

    // Child controls
    HWND hAutoRefresh = nullptr;
    HWND hBtnRefresh = nullptr;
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
        std::string saved = read_registry_workspace();
        if (!saved.empty() && file_exists_utf8(join_path(saved, "install.mjs"))) {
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
        std::string home = get_user_home();
        if (!home.empty()) {
            std::string fixed_src = join_path(home, ".gemini\\antigravity\\workbench-source");
            if (file_exists_utf8(join_path(fixed_src, "install.mjs"))) return fixed_src;
            std::string runtime_dir = join_path(home, ".gemini\\antigravity\\workbench-theme");
            if (file_exists_utf8(join_path(runtime_dir, "install.mjs"))) return runtime_dir;
            return fixed_src;
        }
        return compiled;
    }

    void stop_workers() {
        shutting_down.store(true);
        active_refresh_proc.terminate_if_active();
        active_action_proc.terminate_if_active();
        if (refresh_thread.joinable()) refresh_thread.join();
        if (action_thread.joinable()) action_thread.join();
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
            0, L"BUTTON", utf8_to_wide("自动刷新").c_str(),
            WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_AUTOCHECKBOX,
            0, 0, 10, 10, hwnd, reinterpret_cast<HMENU>(static_cast<intptr_t>(kIdAutoRefresh)), hInst, nullptr
        );
        SendMessageW(hAutoRefresh, BM_SETCHECK, BST_CHECKED, 0);

        hBtnRefresh = create_owner_btn(kIdRefresh, "刷新", ButtonStyle::Secondary);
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
        layout = compute_dashboard_layout(cr.right - cr.left, cr.bottom - cr.top, show_logs, dpi_scale);

        move_ctrl(hAutoRefresh, layout.auto_refresh_chk, true);
        move_ctrl(hBtnRefresh, layout.refresh_btn, true);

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

        move_ctrl(hBtnChooseDir, layout.footer_choose_btn, true);
        move_ctrl(hBtnOpenSrc, layout.footer_open_src_btn, true);
        bool has_target = report.has_value() && !report->deployment.target_dir.empty();
        move_ctrl(hBtnOpenTarget, layout.footer_open_target_btn, has_target);
        move_ctrl(hBtnToggleLogs, layout.footer_toggle_logs_btn, true);

        InvalidateRect(hwnd, nullptr, FALSE);
    }

    void resize_for_log_drawer(bool expand) {
        RECT wr{};
        GetWindowRect(hwnd, &wr);
        int cur_w = wr.right - wr.left;
        int target_client_h = expand ? sc(668) : sc(476);
        RECT adj{0, 0, sc(790), target_client_h};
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
        const bool busy = !active_action_label.empty();
        const bool installed = report.has_value() && report->deployment.installed;
        const bool rollback_ok = report.has_value() && report->deployment.rollback_available;
        const bool client_running = report.has_value() && !report->antigravity.running_processes.empty();
        const int pending_count = report.has_value() ? report->deployment.changed_count : 0;

        std::string deploy_title = pending_count > 0
            ? ("快速部署更新 (" + std::to_string(pending_count) + ")")
            : "快速部署同步";
        std::string relaunch_title = client_running ? "以 CDP 重启客户端" : "以 CDP 启动客户端";

        SetWindowTextW(hBtnDeploy, utf8_to_wide(deploy_title).c_str());
        SetWindowTextW(hBtnRelaunch, utf8_to_wide(relaunch_title).c_str());
        SetWindowTextW(hBtnToggleLogs, utf8_to_wide(show_logs ? "隐藏日志" : "查看日志").c_str());

        EnableWindow(hBtnRefresh, (!is_refreshing && !busy) ? TRUE : FALSE);
        EnableWindow(hBtnDeploy, !busy ? TRUE : FALSE);
        EnableWindow(hBtnRelaunch, !busy ? TRUE : FALSE);
        EnableWindow(hBtnVerify, (!busy && installed) ? TRUE : FALSE);
        EnableWindow(hBtnRollback, (!busy && rollback_ok) ? TRUE : FALSE);
        EnableWindow(hBtnUninstall, (!busy && installed) ? TRUE : FALSE);
        EnableWindow(hBtnChooseDir, !busy ? TRUE : FALSE);

        for (HWND b : {hBtnRefresh, hBtnDeploy, hBtnRelaunch, hBtnVerify, hBtnRollback, hBtnUninstall, hTabCmd, hTabOut, hTabErr, hBtnToggleLogs}) {
            if (b) InvalidateRect(b, nullptr, FALSE);
        }
    }

    // MARK: - Actions & CLI Subprocess Dispatch

    void trigger_refresh_status() {
        if (is_refreshing || shutting_down.load()) return;
        if (node_path.empty()) {
            node_path = resolve_node_executable();
        }
        if (node_path.empty()) {
            error_message = "未找到可用的 Node.js (>= 22.13.0)，请先安装 Node.js LTS 并确保加入 PATH。";
            sync_controls_state();
            InvalidateRect(hwnd, nullptr, FALSE);
            return;
        }
        std::string install_script = join_path(workspace_path, "install.mjs");
        if (!file_exists_utf8(install_script)) {
            error_message = "源码目录不存在 install.mjs：" + workspace_path + "，请点击「切换目录」重新指定。";
            sync_controls_state();
            InvalidateRect(hwnd, nullptr, FALSE);
            return;
        }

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
    }

    void run_cli_action(
        const std::string& label,
        std::vector<std::string> sub_args,
        bool is_relaunch = false,
        bool is_force_relaunch = false) {
        if (!active_action_label.empty() || shutting_down.load()) return;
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

        active_action_label = label;
        selected_log_tab = LogTab::Command;
        if (!show_logs) set_show_logs(true);

        std::string joined;
        for (size_t i = 0; i < sub_args.size(); ++i) {
            if (i > 0) joined.push_back(' ');
            joined += sub_args[i];
        }
        std::string stamp = current_time_hms();
        command_log = "[" + stamp + "] $ node install.mjs " + joined + "\n正在执行，请稍候…";
        refresh_log_box();
        sync_controls_state();
        InvalidateRect(hwnd, nullptr, FALSE);

        if (action_thread.joinable()) action_thread.join();
        std::string node_copy = node_path;
        std::string ws_copy = workspace_path;
        std::string script_copy = install_script;

        action_thread = std::thread([this, node_copy, ws_copy, script_copy, sub_args, stamp, is_relaunch, is_force_relaunch]() {
            auto* payload = new ActionPayload();
            payload->subcommand_args = sub_args;
            payload->stamp = stamp;
            payload->is_relaunch = is_relaunch;
            payload->is_force_relaunch = is_force_relaunch;

            std::vector<std::string> full_args = {"--disable-warning=ExperimentalWarning", script_copy};
            full_args.insert(full_args.end(), sub_args.begin(), sub_args.end());
            payload->result = run_process_hidden(node_copy, full_args, ws_copy, 90000, &active_action_proc);

            if (shutting_down.load() || !PostMessageW(hwnd, kWmActionDone, 0, reinterpret_cast<LPARAM>(payload))) {
                delete payload;
            }
        });
    }

    void on_action_done(ActionPayload* payload) {
        std::unique_ptr<ActionPayload> guard(payload);
        active_action_label.clear();
        if (!guard) return;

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
        sync_controls_state();
        InvalidateRect(hwnd, nullptr, FALSE);

        if (guard->is_relaunch && !guard->is_force_relaunch &&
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
                    if (file_exists_utf8(join_path(picked, "install.mjs"))) {
                        workspace_path = picked;
                        write_registry_workspace(picked);
                        error_message.clear();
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

        // Background matches parent surface (white inside banner, light gray elsewhere)
        Gdiplus::Color outer_bg = (id == kIdRefresh)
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
        BannerSummary banner = compute_banner_summary(report, active_action_label, error_message);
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

        float text_x = static_cast<float>(dot_x + dot_d + sc(14));
        float text_w = static_cast<float>(layout.auto_refresh_chk.x - sc(12)) - text_x;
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

        // 5. Card 4: Source Sync & Quick Deploy
        draw_card_frame(g, layout.card_sync, "源码同步与快速部署", f_card_title);
        std::string sync_val = "-";
        Gdiplus::Color sync_col = col_secondary;
        if (report.has_value()) {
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
        draw_info_row(g, layout.card_sync, 0, "同步状态", sync_val, sync_col, f_label, f_val);
        draw_info_row(g, layout.card_sync, 1, "回滚快照", rb_ok ? "core.prev 可随时回滚" : "暂无历史备份", col_secondary, f_label, f_label);

        if (report.has_value() && !report->deployment.changed_files.empty()) {
            const auto& cf = report->deployment.changed_files;
            int max_show = std::min<int>(2, static_cast<int>(cf.size()));
            float cx = static_cast<float>(layout.card_sync.x + sc(13));
            float cw_in = static_cast<float>(layout.card_sync.w - sc(26));
            for (int i = 0; i < max_show; ++i) {
                std::string line = "• [" + format_change_tag(cf[i].status) + "] " + cf[i].file;
                draw_text_line(
                    g, line, f_mono_sm, tone_text_color(Tone::Blue),
                    cx, static_cast<float>(layout.card_sync.y + sc(90) + i * sc(17)),
                    cw_in, static_cast<float>(sc(16)), Gdiplus::StringTrimmingEllipsisPath
                );
            }
            if (static_cast<int>(cf.size()) > max_show) {
                std::string more = "…及其他 " + std::to_string(cf.size() - max_show) + " 个文件";
                draw_text_line(
                    g, more, f_hint, col_secondary,
                    cx, static_cast<float>(layout.card_sync.y + sc(124)),
                    cw_in, static_cast<float>(sc(16))
                );
            }
        } else {
            draw_info_row(
                g, layout.card_sync, 2, "源码目录",
                abbreviate_home_path(workspace_path, get_user_home()),
                col_secondary, f_label, f_mono_sm, Gdiplus::StringTrimmingEllipsisPath
            );
        }

        // 6. Footer Path & Timestamp
        std::string foot_src = "源码：" + abbreviate_home_path(workspace_path, get_user_home());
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

    // MARK: - Window Message Router

    LRESULT handle_message(UINT msg, WPARAM wp, LPARAM lp) {
        switch (msg) {
            case WM_CREATE: {
                dpi = get_window_dpi(hwnd);
                dpi_scale = static_cast<float>(dpi) / 96.0f;
                create_children();
                apply_layout();
                SetTimer(hwnd, kTimerAutoRefresh, 5000, nullptr);
                trigger_refresh_status();
                return 0;
            }
            case WM_GETMINMAXINFO: {
                auto* mmi = reinterpret_cast<MINMAXINFO*>(lp);
                RECT adj{0, 0, sc(740), show_logs ? sc(640) : sc(460)};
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
                if (ctrl == hAutoRefresh) {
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
            case kWmActionDone:
                on_action_done(reinterpret_cast<ActionPayload*>(lp));
                return 0;
            case WM_DESTROY:
                KillTimer(hwnd, kTimerAutoRefresh);
                stop_workers();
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
            ShowWindow(existing, IsIconic(existing) ? SW_RESTORE : SW_SHOW);
            SetForegroundWindow(existing);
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

    // Size initial window according to primary monitor DPI
    HDC screenDC = GetDC(nullptr);
    UINT init_dpi = screenDC ? static_cast<UINT>(GetDeviceCaps(screenDC, LOGPIXELSX)) : 96;
    if (screenDC) ReleaseDC(nullptr, screenDC);
    float init_scale = static_cast<float>(init_dpi >= 72 ? init_dpi : 96) / 96.0f;

    RECT wr{
        0, 0,
        static_cast<LONG>(std::lround(790 * init_scale)),
        static_cast<LONG>(std::lround(476 * init_scale))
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
        0, kWindowClass, kWindowTitle, style,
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
