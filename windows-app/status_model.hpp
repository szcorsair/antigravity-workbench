#pragma once
/**
 * windows-app/status_model.hpp — Cross-Platform Pure Logic Layer for Windows Control App
 *
 * Pure status shell model (zero business logic / CSS / i18n):
 * - RFC 8259 JSON parser (UTF-8, \uXXXX + surrogate pairs, BOM-safe)
 * - StatusReport deserialization matching `node install.mjs status`
 * - Banner / card / CDP / daemon status summaries (parity with macos-app/main.swift)
 * - Windows CommandLineToArgvW argument escaping & Node version validation
 * - Responsive DPI-scaled layout engine (unit-testable on macOS/Linux/Windows)
 */
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <map>
#include <optional>
#include <regex>
#include <sstream>
#include <string>
#include <utility>
#include <vector>

namespace ag_control {

enum class Tone {
    Neutral,
    Blue,
    Green,
    Orange,
    Yellow,
    Red
};

enum class LogTab {
    Command = 0,
    DaemonOut = 1,
    DaemonErr = 2
};

// MARK: - Minimal RFC 8259 JSON Parser

struct JsonValue {
    enum class Type { Null, Bool, Number, String, Array, Object };
    Type type = Type::Null;
    bool bool_val = false;
    double num_val = 0.0;
    std::string str_val;
    std::vector<JsonValue> arr_val;
    std::map<std::string, JsonValue> obj_val;

    bool is_null() const { return type == Type::Null; }
    bool is_bool() const { return type == Type::Bool; }
    bool is_number() const { return type == Type::Number; }
    bool is_string() const { return type == Type::String; }
    bool is_array() const { return type == Type::Array; }
    bool is_object() const { return type == Type::Object; }

    const JsonValue* get(const std::string& key) const {
        if (type != Type::Object) return nullptr;
        auto it = obj_val.find(key);
        return it == obj_val.end() ? nullptr : &it->second;
    }

    std::string as_string(const std::string& fallback = "") const {
        return type == Type::String ? str_val : fallback;
    }

    std::optional<std::string> as_opt_string() const {
        if (type == Type::String) return str_val;
        return std::nullopt;
    }

    bool as_bool(bool fallback = false) const {
        return type == Type::Bool ? bool_val : fallback;
    }

    std::optional<bool> as_opt_bool() const {
        if (type == Type::Bool) return bool_val;
        return std::nullopt;
    }

    int as_int(int fallback = 0) const {
        return type == Type::Number ? static_cast<int>(std::llround(num_val)) : fallback;
    }

    std::optional<int> as_opt_int() const {
        if (type == Type::Number) return static_cast<int>(std::llround(num_val));
        return std::nullopt;
    }
};

class JsonParser {
public:
    explicit JsonParser(const std::string& input) : src_(input) {
        // Skip optional UTF-8 BOM
        if (src_.size() >= 3 &&
            static_cast<unsigned char>(src_[0]) == 0xEF &&
            static_cast<unsigned char>(src_[1]) == 0xBB &&
            static_cast<unsigned char>(src_[2]) == 0xBF) {
            pos_ = 3;
        }
    }

    bool parse(JsonValue& out, std::string& err) {
        skip_ws();
        if (!parse_value(out, err, 0)) return false;
        skip_ws();
        if (pos_ != src_.size()) {
            err = "unexpected trailing characters in JSON";
            return false;
        }
        return true;
    }

private:
    const std::string& src_;
    size_t pos_ = 0;

    static constexpr int kMaxDepth = 64;

    void skip_ws() {
        while (pos_ < src_.size()) {
            char c = src_[pos_];
            if (c == ' ' || c == '\t' || c == '\r' || c == '\n') {
                ++pos_;
            } else {
                break;
            }
        }
    }

    bool parse_value(JsonValue& out, std::string& err, int depth) {
        if (depth > kMaxDepth) {
            err = "JSON nesting depth exceeded";
            return false;
        }
        skip_ws();
        if (pos_ >= src_.size()) {
            err = "unexpected end of JSON";
            return false;
        }
        char c = src_[pos_];
        if (c == '{') return parse_object(out, err, depth + 1);
        if (c == '[') return parse_array(out, err, depth + 1);
        if (c == '"') {
            out = JsonValue{};
            out.type = JsonValue::Type::String;
            return parse_string(out.str_val, err);
        }
        if (c == 't') {
            if (src_.compare(pos_, 4, "true") == 0) {
                pos_ += 4;
                out = JsonValue{};
                out.type = JsonValue::Type::Bool;
                out.bool_val = true;
                return true;
            }
            err = "invalid token (expected true)";
            return false;
        }
        if (c == 'f') {
            if (src_.compare(pos_, 5, "false") == 0) {
                pos_ += 5;
                out = JsonValue{};
                out.type = JsonValue::Type::Bool;
                out.bool_val = false;
                return true;
            }
            err = "invalid token (expected false)";
            return false;
        }
        if (c == 'n') {
            if (src_.compare(pos_, 4, "null") == 0) {
                pos_ += 4;
                out = JsonValue{};
                out.type = JsonValue::Type::Null;
                return true;
            }
            err = "invalid token (expected null)";
            return false;
        }
        if (c == '-' || (c >= '0' && c <= '9')) {
            return parse_number(out, err);
        }
        err = std::string("unexpected character: ") + c;
        return false;
    }

    bool parse_object(JsonValue& out, std::string& err, int depth) {
        ++pos_; // '{'
        out = JsonValue{};
        out.type = JsonValue::Type::Object;
        skip_ws();
        if (pos_ < src_.size() && src_[pos_] == '}') {
            ++pos_;
            return true;
        }
        while (pos_ < src_.size()) {
            skip_ws();
            if (pos_ >= src_.size() || src_[pos_] != '"') {
                err = "expected object key string";
                return false;
            }
            std::string key;
            if (!parse_string(key, err)) return false;
            skip_ws();
            if (pos_ >= src_.size() || src_[pos_] != ':') {
                err = "expected ':' after object key";
                return false;
            }
            ++pos_;
            JsonValue val;
            if (!parse_value(val, err, depth)) return false;
            out.obj_val[std::move(key)] = std::move(val);
            skip_ws();
            if (pos_ < src_.size() && src_[pos_] == ',') {
                ++pos_;
                continue;
            }
            if (pos_ < src_.size() && src_[pos_] == '}') {
                ++pos_;
                return true;
            }
            err = "expected ',' or '}' in object";
            return false;
        }
        err = "unterminated JSON object";
        return false;
    }

    bool parse_array(JsonValue& out, std::string& err, int depth) {
        ++pos_; // '['
        out = JsonValue{};
        out.type = JsonValue::Type::Array;
        skip_ws();
        if (pos_ < src_.size() && src_[pos_] == ']') {
            ++pos_;
            return true;
        }
        while (pos_ < src_.size()) {
            JsonValue elem;
            if (!parse_value(elem, err, depth)) return false;
            out.arr_val.push_back(std::move(elem));
            skip_ws();
            if (pos_ < src_.size() && src_[pos_] == ',') {
                ++pos_;
                continue;
            }
            if (pos_ < src_.size() && src_[pos_] == ']') {
                ++pos_;
                return true;
            }
            err = "expected ',' or ']' in array";
            return false;
        }
        err = "unterminated JSON array";
        return false;
    }

    static bool parse_hex4(const std::string& s, size_t offset, uint32_t& out) {
        if (offset + 4 > s.size()) return false;
        uint32_t v = 0;
        for (size_t i = 0; i < 4; ++i) {
            char c = s[offset + i];
            v <<= 4;
            if (c >= '0' && c <= '9') v |= static_cast<uint32_t>(c - '0');
            else if (c >= 'a' && c <= 'f') v |= static_cast<uint32_t>(c - 'a' + 10);
            else if (c >= 'A' && c <= 'F') v |= static_cast<uint32_t>(c - 'A' + 10);
            else return false;
        }
        out = v;
        return true;
    }

    static void append_utf8(std::string& dst, uint32_t cp) {
        if (cp <= 0x7F) {
            dst.push_back(static_cast<char>(cp));
        } else if (cp <= 0x7FF) {
            dst.push_back(static_cast<char>(0xC0 | ((cp >> 6) & 0x1F)));
            dst.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else if (cp <= 0xFFFF) {
            dst.push_back(static_cast<char>(0xE0 | ((cp >> 12) & 0x0F)));
            dst.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            dst.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else if (cp <= 0x10FFFF) {
            dst.push_back(static_cast<char>(0xF0 | ((cp >> 18) & 0x07)));
            dst.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
            dst.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            dst.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        }
    }

    bool parse_string(std::string& out, std::string& err) {
        ++pos_; // '"'
        out.clear();
        while (pos_ < src_.size()) {
            char c = src_[pos_++];
            if (c == '"') return true;
            if (static_cast<unsigned char>(c) < 0x20) {
                err = "unescaped control character in JSON string";
                return false;
            }
            if (c != '\\') {
                out.push_back(c);
                continue;
            }
            if (pos_ >= src_.size()) {
                err = "unterminated escape sequence";
                return false;
            }
            char esc = src_[pos_++];
            switch (esc) {
                case '"': out.push_back('"'); break;
                case '\\': out.push_back('\\'); break;
                case '/': out.push_back('/'); break;
                case 'b': out.push_back('\b'); break;
                case 'f': out.push_back('\f'); break;
                case 'n': out.push_back('\n'); break;
                case 'r': out.push_back('\r'); break;
                case 't': out.push_back('\t'); break;
                case 'u': {
                    uint32_t cp = 0;
                    if (!parse_hex4(src_, pos_, cp)) {
                        err = "invalid \\u escape sequence";
                        return false;
                    }
                    pos_ += 4;
                    if (cp >= 0xD800 && cp <= 0xDBFF) {
                        if (pos_ + 6 <= src_.size() && src_[pos_] == '\\' && src_[pos_ + 1] == 'u') {
                            uint32_t low = 0;
                            if (parse_hex4(src_, pos_ + 2, low) && low >= 0xDC00 && low <= 0xDFFF) {
                                pos_ += 6;
                                cp = 0x10000 + (((cp - 0xD800) << 10) | (low - 0xDC00));
                            }
                        }
                    }
                    append_utf8(out, cp);
                    break;
                }
                default:
                    err = std::string("unknown escape character: ") + esc;
                    return false;
            }
        }
        err = "unterminated JSON string";
        return false;
    }

    bool parse_number(JsonValue& out, std::string& err) {
        size_t start = pos_;
        if (src_[pos_] == '-') ++pos_;
        if (pos_ >= src_.size()) {
            err = "incomplete JSON number";
            return false;
        }
        if (src_[pos_] == '0') {
            ++pos_;
        } else if (src_[pos_] >= '1' && src_[pos_] <= '9') {
            while (pos_ < src_.size() && src_[pos_] >= '0' && src_[pos_] <= '9') ++pos_;
        } else {
            err = "invalid JSON number";
            return false;
        }
        if (pos_ < src_.size() && src_[pos_] == '.') {
            ++pos_;
            if (pos_ >= src_.size() || src_[pos_] < '0' || src_[pos_] > '9') {
                err = "invalid fraction in JSON number";
                return false;
            }
            while (pos_ < src_.size() && src_[pos_] >= '0' && src_[pos_] <= '9') ++pos_;
        }
        if (pos_ < src_.size() && (src_[pos_] == 'e' || src_[pos_] == 'E')) {
            ++pos_;
            if (pos_ < src_.size() && (src_[pos_] == '+' || src_[pos_] == '-')) ++pos_;
            if (pos_ >= src_.size() || src_[pos_] < '0' || src_[pos_] > '9') {
                err = "invalid exponent in JSON number";
                return false;
            }
            while (pos_ < src_.size() && src_[pos_] >= '0' && src_[pos_] <= '9') ++pos_;
        }
        try {
            out = JsonValue{};
            out.type = JsonValue::Type::Number;
            out.num_val = std::stod(src_.substr(start, pos_ - start));
            return true;
        } catch (...) {
            err = "number out of range";
            return false;
        }
    }
};

// MARK: - Status Report Data Models

struct NodeStatus {
    std::string version;
    std::string exec_path;
    bool min_ok = false;
    bool sqlite_available = false;
};

struct HostProcess {
    int pid = 0;
    std::string channel;
    bool has_cdp_flag = false;
};

struct AntigravityStatus {
    std::string channel = "auto";
    bool app_exists = false;
    std::optional<std::string> app_version;
    std::string cdp_status;
    std::vector<HostProcess> running_processes;
    std::optional<std::string> port_file;
    bool port_file_exists = false;
};

struct DaemonStatus {
    std::string platform;
    std::string label;
    std::string autostart_method;
    std::string service_file;
    bool installed = false;
    bool loaded = false;
    bool running = false;
    std::optional<int> pid;
    std::string state;
    std::optional<int> last_exit_code;
    std::string out_log;
    std::string err_log;
    std::string out_tail;
    std::string err_tail;
};

struct ChangedFileItem {
    std::string file;
    std::string status;
};

struct DeploymentStatus {
    std::string workspace_dir;
    std::string target_dir;
    bool workspace_valid = false;
    bool installed = false;
    bool rollback_available = false;
    bool in_sync = false;
    int changed_count = 0;
    std::vector<ChangedFileItem> changed_files;
    std::optional<bool> config_enabled;
    bool target_integrity_clean = false;
    int target_modified_count = 0;
};

struct LiveWindowStatus {
    bool reachable = false;
    std::optional<int> port;
    std::optional<std::string> title;
    std::optional<std::string> reason;
    bool injected = false;
    std::optional<std::string> version;
    int dict_count = 0;
    bool pill_mounted = false;
    std::optional<std::string> theme_mode;
};

struct GithubSyncStatus {
    std::string repo;
    std::string branch;
    bool is_git_repo = false;
    std::optional<std::string> synced_commit;
    std::optional<std::string> synced_short_sha;
    std::optional<std::string> synced_message;
    std::optional<std::string> synced_at;
    std::optional<std::string> last_checked_at;
    std::optional<std::string> last_check_status;
    std::optional<std::string> last_error;
};

struct SyncCommandReport {
    bool ok = false;
    std::string status;
    std::string code;
    std::string repo;
    std::string branch;
    std::optional<std::string> commit;
    std::optional<std::string> short_sha;
    std::optional<std::string> commit_message;
    bool not_modified = false;
    bool updated = false;
    bool deployed = false;
    int files_synced = 0;
    std::optional<std::string> error;
};

struct StatusReport {
    bool ok = false;
    std::string timestamp;
    NodeStatus node;
    AntigravityStatus antigravity;
    DaemonStatus daemon;
    DeploymentStatus deployment;
    LiveWindowStatus live_window;
    std::optional<GithubSyncStatus> github_sync;
};

inline bool parse_status_report(const std::string& raw_json, StatusReport& out, std::string& err) {
    JsonValue root;
    JsonParser parser(raw_json);
    if (!parser.parse(root, err)) return false;
    if (!root.is_object()) {
        err = "status root is not a JSON object";
        return false;
    }
    const auto* node_j = root.get("node");
    const auto* ag_j = root.get("antigravity");
    const auto* dm_j = root.get("daemon");
    const auto* dep_j = root.get("deployment");
    const auto* lw_j = root.get("liveWindow");
    if (!node_j || !node_j->is_object() ||
        !ag_j || !ag_j->is_object() ||
        !dm_j || !dm_j->is_object() ||
        !dep_j || !dep_j->is_object() ||
        !lw_j || !lw_j->is_object()) {
        err = "missing required top-level status sections";
        return false;
    }

    StatusReport r;
    r.ok = root.get("ok") ? root.get("ok")->as_bool(false) : false;
    r.timestamp = root.get("timestamp") ? root.get("timestamp")->as_string() : "";

    r.node.version = node_j->get("version") ? node_j->get("version")->as_string() : "";
    r.node.exec_path = node_j->get("execPath") ? node_j->get("execPath")->as_string() : "";
    r.node.min_ok = node_j->get("minOk") ? node_j->get("minOk")->as_bool(false) : false;
    r.node.sqlite_available = node_j->get("sqliteAvailable") ? node_j->get("sqliteAvailable")->as_bool(false) : false;

    r.antigravity.channel = ag_j->get("channel") ? ag_j->get("channel")->as_string("auto") : "auto";
    const auto* installed = ag_j->get("appExists");
    if (!installed || !installed->is_bool()) {
        err = "缺少布尔字段 antigravity.appExists";
        return false;
    }
    r.antigravity.app_exists = installed->bool_val;
    r.antigravity.app_version = ag_j->get("appVersion") ? ag_j->get("appVersion")->as_opt_string() : std::nullopt;
    r.antigravity.cdp_status = ag_j->get("cdpStatus") ? ag_j->get("cdpStatus")->as_string() : "";
    r.antigravity.port_file = ag_j->get("portFile") ? ag_j->get("portFile")->as_opt_string() : std::nullopt;
    r.antigravity.port_file_exists = ag_j->get("portFileExists") ? ag_j->get("portFileExists")->as_bool(false) : false;
    if (const auto* procs = ag_j->get("runningProcesses"); procs && procs->is_array()) {
        for (const auto& item : procs->arr_val) {
            if (!item.is_object()) continue;
            HostProcess hp;
            hp.pid = item.get("pid") ? item.get("pid")->as_int(0) : 0;
            hp.channel = item.get("channel") ? item.get("channel")->as_string("stable") : "stable";
            hp.has_cdp_flag = item.get("hasCdpFlag") ? item.get("hasCdpFlag")->as_bool(false) : false;
            if (hp.pid > 0) r.antigravity.running_processes.push_back(std::move(hp));
        }
    }

    r.daemon.platform = dm_j->get("platform") ? dm_j->get("platform")->as_string() : "";
    r.daemon.label = dm_j->get("label") ? dm_j->get("label")->as_string() : "";
    r.daemon.autostart_method = dm_j->get("autostartMethod") ? dm_j->get("autostartMethod")->as_string() : "";
    r.daemon.service_file = dm_j->get("serviceFile") ? dm_j->get("serviceFile")->as_string() : "";
    r.daemon.installed = dm_j->get("installed") ? dm_j->get("installed")->as_bool(false) : false;
    r.daemon.loaded = dm_j->get("loaded") ? dm_j->get("loaded")->as_bool(false) : false;
    r.daemon.running = dm_j->get("running") ? dm_j->get("running")->as_bool(false) : false;
    r.daemon.pid = dm_j->get("pid") ? dm_j->get("pid")->as_opt_int() : std::nullopt;
    r.daemon.state = dm_j->get("state") ? dm_j->get("state")->as_string() : "";
    r.daemon.last_exit_code = dm_j->get("lastExitCode") ? dm_j->get("lastExitCode")->as_opt_int() : std::nullopt;
    r.daemon.out_log = dm_j->get("outLog") ? dm_j->get("outLog")->as_string() : "";
    r.daemon.err_log = dm_j->get("errLog") ? dm_j->get("errLog")->as_string() : "";
    r.daemon.out_tail = dm_j->get("outTail") ? dm_j->get("outTail")->as_string() : "";
    r.daemon.err_tail = dm_j->get("errTail") ? dm_j->get("errTail")->as_string() : "";

    r.deployment.workspace_dir = dep_j->get("workspaceDir") ? dep_j->get("workspaceDir")->as_string() : "";
    r.deployment.target_dir = dep_j->get("targetDir") ? dep_j->get("targetDir")->as_string() : "";
    r.deployment.workspace_valid = dep_j->get("workspaceValid") ? dep_j->get("workspaceValid")->as_bool(false) : false;
    r.deployment.installed = dep_j->get("installed") ? dep_j->get("installed")->as_bool(false) : false;
    r.deployment.rollback_available = dep_j->get("rollbackAvailable") ? dep_j->get("rollbackAvailable")->as_bool(false) : false;
    r.deployment.in_sync = dep_j->get("inSync") ? dep_j->get("inSync")->as_bool(false) : false;
    r.deployment.changed_count = dep_j->get("changedCount") ? dep_j->get("changedCount")->as_int(0) : 0;
    r.deployment.config_enabled = dep_j->get("configEnabled") ? dep_j->get("configEnabled")->as_opt_bool() : std::nullopt;
    r.deployment.target_integrity_clean = dep_j->get("targetIntegrityClean") ? dep_j->get("targetIntegrityClean")->as_bool(false) : false;
    r.deployment.target_modified_count = dep_j->get("targetModifiedCount") ? dep_j->get("targetModifiedCount")->as_int(0) : 0;
    if (const auto* cf = dep_j->get("changedFiles"); cf && cf->is_array()) {
        for (const auto& item : cf->arr_val) {
            if (!item.is_object()) continue;
            ChangedFileItem ci;
            ci.file = item.get("file") ? item.get("file")->as_string() : "";
            ci.status = item.get("status") ? item.get("status")->as_string() : "";
            if (!ci.file.empty()) r.deployment.changed_files.push_back(std::move(ci));
        }
    }

    r.live_window.reachable = lw_j->get("reachable") ? lw_j->get("reachable")->as_bool(false) : false;
    r.live_window.port = lw_j->get("port") ? lw_j->get("port")->as_opt_int() : std::nullopt;
    r.live_window.title = lw_j->get("title") ? lw_j->get("title")->as_opt_string() : std::nullopt;
    r.live_window.reason = lw_j->get("reason") ? lw_j->get("reason")->as_opt_string() : std::nullopt;
    r.live_window.injected = lw_j->get("injected") ? lw_j->get("injected")->as_bool(false) : false;
    r.live_window.version = lw_j->get("version") ? lw_j->get("version")->as_opt_string() : std::nullopt;
    r.live_window.dict_count = lw_j->get("dictCount") ? lw_j->get("dictCount")->as_int(0) : 0;
    r.live_window.pill_mounted = lw_j->get("pillMounted") ? lw_j->get("pillMounted")->as_bool(false) : false;
    r.live_window.theme_mode = lw_j->get("themeMode") ? lw_j->get("themeMode")->as_opt_string() : std::nullopt;

    if (const auto* gh_j = root.get("githubSync"); gh_j && gh_j->is_object()) {
        GithubSyncStatus gh;
        gh.repo = gh_j->get("repo") ? gh_j->get("repo")->as_string() : "";
        gh.branch = gh_j->get("branch") ? gh_j->get("branch")->as_string() : "";
        gh.is_git_repo = gh_j->get("isGitRepo") ? gh_j->get("isGitRepo")->as_bool(false) : false;
        gh.synced_commit = gh_j->get("syncedCommit") ? gh_j->get("syncedCommit")->as_opt_string() : std::nullopt;
        gh.synced_short_sha = gh_j->get("syncedShortSha") ? gh_j->get("syncedShortSha")->as_opt_string() : std::nullopt;
        gh.synced_message = gh_j->get("syncedMessage") ? gh_j->get("syncedMessage")->as_opt_string() : std::nullopt;
        gh.synced_at = gh_j->get("syncedAt") ? gh_j->get("syncedAt")->as_opt_string() : std::nullopt;
        gh.last_checked_at = gh_j->get("lastCheckedAt") ? gh_j->get("lastCheckedAt")->as_opt_string() : std::nullopt;
        gh.last_check_status = gh_j->get("lastCheckStatus") ? gh_j->get("lastCheckStatus")->as_opt_string() : std::nullopt;
        gh.last_error = gh_j->get("lastError") ? gh_j->get("lastError")->as_opt_string() : std::nullopt;
        r.github_sync = std::move(gh);
    }

    out = std::move(r);
    return true;
}

struct ConsoleUpdateReport {
    bool ok = false;
    std::optional<std::string> status, current_version, latest_version;
    bool update_available = false, ready_to_apply = false, can_auto_replace = false;
    std::optional<std::string> replace_blocked_reason, reason, error;
};

inline bool parse_console_update_report(const std::string& json, ConsoleUpdateReport& out, std::string& err) {
    JsonValue root;
    JsonParser parser(json);
    if (!parser.parse(root, err)) return false;
    const auto* ok = root.get("ok");
    if (!ok || !ok->is_bool()) {
        err = "update-console 缺少布尔字段 ok";
        return false;
    }
    auto text = [&](const char* key) {
        const auto* field = root.get(key);
        return field ? field->as_opt_string() : std::nullopt;
    };
    auto flag = [&](const char* key) {
        const auto* field = root.get(key);
        return field && field->is_bool() && field->bool_val;
    };
    out.ok = ok->bool_val;
    out.status = text("status");
    out.current_version = text("currentVersion");
    out.latest_version = text("latestVersion");
    out.update_available = flag("updateAvailable");
    out.ready_to_apply = flag("readyToApply");
    out.can_auto_replace = flag("canAutoReplace");
    out.replace_blocked_reason = text("replaceBlockedReason");
    out.reason = text("reason");
    out.error = text("error");
    return true;
}

struct ClientUpdateReport {
    bool ok = false;
    std::optional<std::string> status, current_version, latest_version, after_version;
    std::optional<bool> update_available, is_same_version, updated, relaunch_ok;
    std::optional<std::string> reason, error, hint;
};

inline bool parse_client_update_report(const std::string& raw_json, ClientUpdateReport& out, std::string& err) {
    JsonValue root;
    JsonParser parser(raw_json);
    if (!parser.parse(root, err)) return false;
    const auto* ok = root.get("ok");
    if (!ok || !ok->is_bool()) {
        err = "update-client 缺少布尔字段 ok";
        return false;
    }
    auto string_field = [&](const char* key) {
        const auto* v = root.get(key);
        return v ? v->as_opt_string() : std::nullopt;
    };
    auto bool_field = [&](const char* key) -> std::optional<bool> {
        const auto* v = root.get(key);
        if (!v || !v->is_bool()) return std::nullopt;
        return v->bool_val;
    };
    out.ok = ok->bool_val;
    out.status = string_field("status");
    out.current_version = string_field("currentVersion");
    out.latest_version = string_field("latestVersion");
    out.after_version = string_field("afterVersion");
    out.update_available = bool_field("updateAvailable");
    out.is_same_version = bool_field("isSameVersion");
    out.updated = bool_field("updated");
    out.relaunch_ok = bool_field("relaunchOk");
    out.reason = string_field("reason");
    out.error = string_field("error");
    out.hint = string_field("hint");
    return true;
}

inline bool parse_sync_report(const std::string& raw_json, SyncCommandReport& out, std::string& err) {
    JsonValue root;
    JsonParser parser(raw_json);
    if (!parser.parse(root, err)) return false;
    if (!root.is_object()) {
        err = "sync root is not a JSON object";
        return false;
    }
    SyncCommandReport r;
    r.ok = root.get("ok") ? root.get("ok")->as_bool(false) : false;
    r.status = root.get("status") ? root.get("status")->as_string() : "";
    r.code = root.get("code") ? root.get("code")->as_string() : "";
    r.repo = root.get("repo") ? root.get("repo")->as_string() : "";
    r.branch = root.get("branch") ? root.get("branch")->as_string() : "";
    r.commit = root.get("commit") ? root.get("commit")->as_opt_string() : std::nullopt;
    r.short_sha = root.get("shortSha") ? root.get("shortSha")->as_opt_string() : std::nullopt;
    r.commit_message = root.get("commitMessage") ? root.get("commitMessage")->as_opt_string() : std::nullopt;
    r.not_modified = root.get("notModified") ? root.get("notModified")->as_bool(false) : false;
    r.updated = root.get("updated") ? root.get("updated")->as_bool(false) : false;
    r.deployed = root.get("deployed") ? root.get("deployed")->as_bool(false) : false;
    r.files_synced = root.get("filesSynced") ? root.get("filesSynced")->as_int(0) : 0;
    r.error = root.get("error") ? root.get("error")->as_opt_string() : std::nullopt;
    out = std::move(r);
    return true;
}

// MARK: - View-Model Summaries (Parity with macos-app/main.swift)

struct BannerSummary {
    Tone tone = Tone::Neutral;
    std::string title;
    std::string subtitle;
};

inline BannerSummary compute_banner_summary(
    const std::optional<StatusReport>& report,
    const std::string& active_action_label,
    const std::string& error_message,
    bool needs_bootstrap = false,
    const std::string& github_repo = "",
    const std::string& github_branch = "",
    bool is_syncing_github = false) {
    if (!active_action_label.empty()) {
        return {Tone::Blue, active_action_label, "正在执行后台命令，完成后将自动刷新状态"};
    }
    if (!error_message.empty()) {
        return {Tone::Red, "巡检异常", error_message};
    }
    if (needs_bootstrap) {
        if (is_syncing_github) {
            return {
                Tone::Blue,
                "正在首次从 GitHub 拉取并初始化运行环境…",
                "完成后将自动安装后台守护并以 CDP 模式启动 Antigravity，请稍候"
            };
        }
        std::string src = github_repo.empty() ? "GitHub 仓库" : (github_repo + " (" + (github_branch.empty() ? "main" : github_branch) + ")");
        return {
            Tone::Blue,
            "尚未拉取 GitHub 云端配置与核心源码",
            "点击下方「从 GitHub 拉取并生成」即可自动拉取 " + src + " 并启动注入"
        };
    }
    if (!report.has_value()) {
        return {Tone::Neutral, "正在读取本机状态…", "正在连接本地环境与 CDP 端口"};
    }
    const StatusReport& r = *report;
    if (!r.deployment.installed) {
        return {
            Tone::Orange,
            "尚未部署运行目录",
            "点击下方「快速部署」即可注册后台自启服务并同步当前源码"
        };
    }
    if (r.antigravity.running_processes.empty()) {
        std::string sub = r.deployment.in_sync
            ? "点击「以 CDP 启动客户端」即可免终端启动并自动挂载增强"
            : ("客户端未运行 · 另有 " + std::to_string(r.deployment.changed_count) + " 个源码文件改动待部署");
        return {Tone::Neutral, "官方客户端未运行", sub};
    }
    if (r.antigravity.cdp_status == "missing_opt_in_flag") {
        return {
            Tone::Orange,
            "客户端缺少 CDP 启动参数",
            "当前 Antigravity 未开启随机调试端口，点击「以 CDP 重启客户端」即可一键接入"
        };
    }
    if (!r.daemon.running) {
        return {
            Tone::Orange,
            "后台守护服务未运行",
            "点击「快速部署」可重新拉起 Windows 后台守护并同步注入"
        };
    }
    if (!r.deployment.in_sync) {
        return {
            Tone::Blue,
            "运行正常 · 检测到 " + std::to_string(r.deployment.changed_count) + " 项源码更新待部署",
            "点按「快速部署更新」即可秒级同步至运行目录并热更新当前窗口（无需重启客户端）"
        };
    }
    if (r.live_window.injected) {
        std::string ver = r.antigravity.app_version.value_or("-");
        std::string port = r.live_window.port.has_value() ? std::to_string(*r.live_window.port) : "-";
        return {
            Tone::Green,
            "运行正常 · 本地 CDP 实时注入已生效",
            "客户端 v" + ver + " · 端口 127.0.0.1:" + port + " · 源码与运行目录已完全同步"
        };
    }
    return {
        Tone::Yellow,
        "CDP 已连接 · 等待工作台页面就绪",
        r.live_window.reason.value_or("若刚启动客户端，稍候片刻或点击「单次重推注入」")
    };
}

inline std::pair<std::string, Tone> format_cdp_status(const std::optional<StatusReport>& report) {
    if (!report.has_value()) return {"-", Tone::Neutral};
    const auto& r = *report;
    if (r.live_window.reachable && r.live_window.port.has_value()) {
        return {"已连接 (127.0.0.1:" + std::to_string(*r.live_window.port) + ")", Tone::Green};
    }
    const auto& s = r.antigravity.cdp_status;
    if (s == "ready") return {"端口文件已就绪", Tone::Neutral};
    if (s == "missing_opt_in_flag") return {"未开启 CDP 参数（需重启接入）", Tone::Orange};
    if (s == "app_not_running") return {"等待客户端启动", Tone::Neutral};
    if (s == "stale_port_file") return {"残留旧端口文件（客户端未运行）", Tone::Neutral};
    return {s.empty() ? "-" : s, Tone::Neutral};
}

inline std::pair<std::string, Tone> format_daemon_autostart(const std::optional<StatusReport>& report) {
    if (!report.has_value()) return {"-", Tone::Neutral};
    const auto& d = report->daemon;
    if (!d.installed) return {"未注册", Tone::Neutral};
    if (d.autostart_method == "schtasks") return {"已注册（任务计划程序）", Tone::Green};
    if (d.autostart_method == "registry-run") return {"已注册（登录启动项）", Tone::Green};
    if (d.autostart_method == "startup-vbs") return {"已注册（启动文件夹）", Tone::Green};
    return {"已注册自启", Tone::Green};
}

inline std::string format_change_tag(const std::string& status) {
    if (status == "added") return "新增";
    if (status == "modified") return "修改";
    if (status == "deleted") return "移除";
    return status;
}

// MARK: - Helpers: Node Version, Windows CommandLine Escaping & Path Formatting

inline bool parse_node_version_supported(const std::string& raw) {
    static const std::regex version(R"(^[vV]?([0-9]{1,6})\.([0-9]{1,6})\.[0-9]+$)");
    std::smatch m;
    if (!std::regex_match(raw, m, version)) return false;
    const int major = std::stoi(m[1]);
    return major > 22 || (major == 22 && std::stoi(m[2]) >= 13);
}

struct NodeRelease {
    std::string hash, filename, version;
};

inline std::optional<NodeRelease> parse_node_release(const std::string& manifest, const std::string& arch) {
    static const std::regex row(R"(^([0-9a-fA-F]{64})[ \t]+(node-v(22\.[0-9]+\.[0-9]+)-win-(arm64|x64)\.zip)\r?$)");
    std::istringstream lines(manifest);
    std::string line;
    std::smatch match;
    while (std::getline(lines, line)) {
        if (std::regex_match(line, match, row) && match[4] == arch && parse_node_version_supported(match[3])) {
            return NodeRelease{match[1], match[2], match[3]};
        }
    }
    return std::nullopt;
}

/**
 * Quote a single argument according to Windows CommandLineToArgvW rules.
 */
inline std::string quote_windows_arg(const std::string& arg) {
    if (!arg.empty() && arg.find_first_of(" \t\n\v\"") == std::string::npos) {
        return arg;
    }
    std::string out;
    out.push_back('"');
    for (auto it = arg.begin();; ++it) {
        size_t backslashes = 0;
        while (it != arg.end() && *it == '\\') {
            ++it;
            ++backslashes;
        }
        if (it == arg.end()) {
            out.append(backslashes * 2, '\\');
            break;
        } else if (*it == '"') {
            out.append(backslashes * 2 + 1, '\\');
            out.push_back('"');
        } else {
            out.append(backslashes, '\\');
            out.push_back(*it);
        }
    }
    out.push_back('"');
    return out;
}

inline std::string build_windows_command_line(const std::string& exe, const std::vector<std::string>& args) {
    std::string cmd = quote_windows_arg(exe);
    for (const auto& a : args) {
        cmd.push_back(' ');
        cmd += quote_windows_arg(a);
    }
    return cmd;
}

inline std::string abbreviate_home_path(const std::string& path_str, const std::string& home_dir) {
    if (home_dir.empty() || path_str.size() < home_dir.size()) return path_str;
    auto normalize_cmp = [](const std::string& s) {
        std::string r = s;
        for (char& c : r) {
            if (c == '/') c = '\\';
            else if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
        }
        while (r.size() > 3 && r.back() == '\\') r.pop_back();
        return r;
    };
    std::string p_low = normalize_cmp(path_str);
    std::string h_low = normalize_cmp(home_dir);
    if (p_low == h_low) return "~";
    if (p_low.size() > h_low.size() && p_low.compare(0, h_low.size(), h_low) == 0 && p_low[h_low.size()] == '\\') {
        return "~" + path_str.substr(h_low.size());
    }
    return path_str;
}

inline std::string normalize_newlines_crlf(const std::string& text) {
    std::string out;
    out.reserve(text.size() + 32);
    for (size_t i = 0; i < text.size(); ++i) {
        if (text[i] == '\r') {
            if (i + 1 < text.size() && text[i + 1] == '\n') {
                out += "\r\n";
                ++i;
            } else {
                out += "\r\n";
            }
        } else if (text[i] == '\n') {
            out += "\r\n";
        } else {
            out.push_back(text[i]);
        }
    }
    return out;
}

// MARK: - Pure DPI-Aware Responsive Dashboard Layout Geometry

struct Rect {
    int x = 0;
    int y = 0;
    int w = 0;
    int h = 0;
    int right() const { return x + w; }
    int bottom() const { return y + h; }
    bool valid() const { return w > 0 && h > 0; }
};

struct DashboardLayout {
    Rect banner;
    Rect auto_refresh_chk;
    Rect refresh_btn;

    Rect card_client;
    Rect card_daemon;
    Rect card_live;
    Rect card_sync;

    Rect github_strip;
    Rect gh_auto_update_chk;
    Rect gh_config_btn;
    Rect gh_sync_btn;
    Rect console_update_strip;
    Rect console_update_btn;
    Rect client_update_strip;
    Rect client_check_btn;
    Rect client_update_btn;

    Rect btn_deploy;
    Rect btn_relaunch;
    Rect btn_verify;
    Rect btn_rollback;
    Rect btn_uninstall;

    bool show_logs = false;
    Rect log_tab_cmd;
    Rect log_tab_out;
    Rect log_tab_err;
    Rect log_collapse_btn;
    Rect log_edit;

    Rect footer_path;
    Rect footer_install_btn;
    Rect footer_choose_btn;
    Rect footer_open_src_btn;
    Rect footer_open_target_btn;
    Rect footer_toggle_logs_btn;
    Rect footer_updated_lbl;
};

inline DashboardLayout compute_dashboard_layout(
    int client_w,
    int client_h,
    bool show_logs,
    float dpi_scale,
    bool show_self_install = false,
    bool show_console_update = false) {
    auto sc = [dpi_scale](int px) {
        return std::max(1, static_cast<int>(std::lround(px * dpi_scale)));
    };

    DashboardLayout L;
    L.show_logs = show_logs;

    const int pad = sc(16);
    const int gap = sc(12);
    const int content_w = std::max(sc(660), client_w - pad * 2);

    int y = pad;

    // 1. Header Banner
    const int banner_h = sc(68);
    L.banner = {pad, y, content_w, banner_h};
    const int btn_refresh_w = sc(74);
    const int btn_refresh_h = sc(30);
    const int chk_w = sc(84);
    const int chk_h = sc(24);
    L.refresh_btn = {
        L.banner.right() - sc(12) - btn_refresh_w,
        L.banner.y + (banner_h - btn_refresh_h) / 2,
        btn_refresh_w,
        btn_refresh_h
    };
    L.auto_refresh_chk = {
        L.refresh_btn.x - sc(10) - chk_w,
        L.banner.y + (banner_h - chk_h) / 2,
        chk_w,
        chk_h
    };
    y = L.banner.bottom() + gap;

    // 2. 2x2 Cards Grid
    const int card_w = (content_w - gap) / 2;
    const int card_w_right = content_w - gap - card_w;
    const int card_h = sc(146);

    L.card_client = {pad, y, card_w, card_h};
    L.card_daemon = {pad + card_w + gap, y, card_w_right, card_h};
    y += card_h + gap;

    L.card_live = {pad, y, card_w, card_h};
    L.card_sync = {pad + card_w + gap, y, card_w_right, card_h};
    y += card_h + gap;

    // 2.5 GitHub Cloud Sync Strip
    const int gh_h = sc(52);
    L.github_strip = {pad, y, content_w, gh_h};
    const int gh_btn_h = sc(28);
    const int gh_sync_w = sc(146);
    const int gh_cfg_w = sc(58);
    const int gh_chk_w = sc(126);
    const int gh_chk_h = sc(24);
    const int gh_btn_y = L.github_strip.y + (gh_h - gh_btn_h) / 2;
    int gx = L.github_strip.right() - sc(12);
    L.gh_sync_btn = {gx - gh_sync_w, gh_btn_y, gh_sync_w, gh_btn_h}; gx -= gh_sync_w + sc(8);
    L.gh_config_btn = {gx - gh_cfg_w, gh_btn_y, gh_cfg_w, gh_btn_h}; gx -= gh_cfg_w + sc(10);
    L.gh_auto_update_chk = {gx - gh_chk_w, L.github_strip.y + (gh_h - gh_chk_h) / 2, gh_chk_w, gh_chk_h};
    y = L.github_strip.bottom() + gap;

    if (show_console_update) {
        L.console_update_strip = {pad, y, content_w, gh_h};
        const int width = sc(172);
        L.console_update_btn = {L.console_update_strip.right() - sc(12) - width,
                                y + (gh_h - gh_btn_h) / 2, width, gh_btn_h};
        y = L.console_update_strip.bottom() + gap;
    }

    L.client_update_strip = {pad, y, content_w, gh_h};
    const int client_btn_y = y + (gh_h - gh_btn_h) / 2;
    L.client_update_btn = {L.client_update_strip.right() - sc(12) - gh_sync_w, client_btn_y, gh_sync_w, gh_btn_h};
    L.client_check_btn = {L.client_update_btn.x - sc(8) - sc(88), client_btn_y, sc(88), gh_btn_h};
    y = L.client_update_strip.bottom() + gap;

    // 3. Action Toolbar (5 buttons: 3 left, 2 right)
    const int act_h = sc(36);
    const int act_gap = sc(8);
    int w_deploy = sc(148);
    int w_relaunch = sc(150);
    int w_verify = sc(116);
    int w_rollback = sc(104);
    int w_uninstall = sc(92);
    const int total_btn_w = w_deploy + w_relaunch + w_verify + w_rollback + w_uninstall + act_gap * 4;
    if (total_btn_w > content_w) {
        double ratio = static_cast<double>(content_w - act_gap * 4) /
                       static_cast<double>(w_deploy + w_relaunch + w_verify + w_rollback + w_uninstall);
        w_deploy = std::max(sc(96), static_cast<int>(w_deploy * ratio));
        w_relaunch = std::max(sc(96), static_cast<int>(w_relaunch * ratio));
        w_verify = std::max(sc(80), static_cast<int>(w_verify * ratio));
        w_rollback = std::max(sc(76), static_cast<int>(w_rollback * ratio));
        w_uninstall = std::max(sc(70), content_w - act_gap * 4 - (w_deploy + w_relaunch + w_verify + w_rollback));
    }

    int ax = pad;
    L.btn_deploy = {ax, y, w_deploy, act_h}; ax += w_deploy + act_gap;
    L.btn_relaunch = {ax, y, w_relaunch, act_h}; ax += w_relaunch + act_gap;
    L.btn_verify = {ax, y, w_verify, act_h};

    int rx = pad + content_w;
    L.btn_uninstall = {rx - w_uninstall, y, w_uninstall, act_h}; rx -= w_uninstall + act_gap;
    L.btn_rollback = {rx - w_rollback, y, w_rollback, act_h};
    y += act_h + gap;

    // 4. Footer anchored to bottom
    const int footer_h = sc(28);
    const int footer_y = std::max(y + (show_logs ? sc(160) : sc(4)), client_h - pad - footer_h);

    // 5. Optional Log Drawer between toolbar and footer
    if (show_logs) {
        const int tab_h = sc(26);
        const int tab_w = sc(84);
        const int tab_gap = sc(4);
        L.log_tab_cmd = {pad, y, tab_w, tab_h};
        L.log_tab_out = {L.log_tab_cmd.right() + tab_gap, y, tab_w, tab_h};
        L.log_tab_err = {L.log_tab_out.right() + tab_gap, y, tab_w, tab_h};
        const int collapse_w = sc(76);
        L.log_collapse_btn = {pad + content_w - collapse_w, y, collapse_w, tab_h};

        const int edit_y = y + tab_h + sc(6);
        const int edit_h = std::max(sc(110), footer_y - sc(10) - edit_y);
        L.log_edit = {pad, edit_y, content_w, edit_h};
    }

    // Footer controls
    const int f_btn_h = sc(24);
    const int f_btn_y = footer_y + (footer_h - f_btn_h) / 2;
    const int f_gap = sc(6);

    const int w_upd = sc(96);
    const int w_toggle = sc(74);
    const int w_open_tg = sc(92);
    const int w_open_src = sc(72);
    const int w_choose = sc(78);
    const int w_install = sc(86);

    int fr = pad + content_w;
    L.footer_updated_lbl = {fr - w_upd, footer_y, w_upd, footer_h}; fr -= w_upd + f_gap;
    L.footer_toggle_logs_btn = {fr - w_toggle, f_btn_y, w_toggle, f_btn_h}; fr -= w_toggle + sc(10);
    L.footer_open_target_btn = {fr - w_open_tg, f_btn_y, w_open_tg, f_btn_h}; fr -= w_open_tg + f_gap;
    L.footer_open_src_btn = {fr - w_open_src, f_btn_y, w_open_src, f_btn_h}; fr -= w_open_src + f_gap;
    L.footer_choose_btn = {fr - w_choose, f_btn_y, w_choose, f_btn_h}; fr -= w_choose + f_gap;
    if (show_self_install) {
        L.footer_install_btn = {fr - w_install, f_btn_y, w_install, f_btn_h};
        fr -= w_install + sc(10);
    } else {
        fr -= sc(4);
    }

    const int path_w = std::max(sc(80), fr - pad);
    L.footer_path = {pad, footer_y, path_w, footer_h};

    return L;
}

} // namespace ag_control
