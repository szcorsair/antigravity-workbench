/**
 * tests/windows-support.test.mjs — Windows Platform Core, Packaging & Control Model Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { discoverLocalLsProcesses, parseNetstatOutput } from '../core/daemon/quota-client.mjs';
import { findWindowsAntigravityExecutables } from '../core/installer/cdp-launch.mjs';
import { buildWindowsTaskXml, inspectSystemService } from '../core/installer/service.mjs';
import { buildIcoBuffer } from '../windows-app/icon-gen.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

test('discoverLocalLsProcesses (win32) detects language_server_windows_x64.exe & Chinese netstat output', async () => {
  const calls = [];
  const fakeExec = async (bin, args) => {
    calls.push({ bin, args });
    if (/powershell/i.test(bin)) {
      const cmdStr = args.join(' ');
      assert.ok(cmdStr.includes("Name LIKE 'language_server%'"), 'WQL filter must match platform-suffixed Windows LS binaries');
      assert.ok(cmdStr.includes('Encoding]::UTF8'), 'PowerShell must force UTF-8 output encoding');
      return {
        stdout: JSON.stringify([
          {
            ProcessId: 4120,
            Name: 'language_server_windows_x64.exe',
            CommandLine:
              '"C:\\Users\\Alice\\AppData\\Local\\Programs\\Antigravity\\resources\\app\\bin\\language_server_windows_x64.exe" --standalone --subclient_type hub --app_data_dir antigravity'
          },
          {
            ProcessId: 4121,
            Name: 'language_server.native.exe',
            CommandLine: 'C:\\Tools\\language_server.native.exe --standalone --override_ide_name antigravity'
          },
          {
            ProcessId: 4122,
            Name: 'language_server_windows_x64.exe',
            CommandLine: 'language_server_windows_x64.exe --helper-only'
          }
        ])
      };
    }
    if (/netstat/i.test(bin)) {
      return {
        stdout: [
          '  TCP    127.0.0.1:58001        0.0.0.0:0              正在监听        4120',
          '  TCP    [::1]:58002            [::]:0                 侦听            4120',
          '  TCP    127.0.0.1:58003        0.0.0.0:0              LISTENING       4121',
          '  TCP    192.168.1.9:9999       0.0.0.0:0              LISTENING       4120'
        ].join('\r\n')
      };
    }
    throw new Error(`Unexpected binary: ${bin}`);
  };

  const procs = await discoverLocalLsProcesses({ platform: 'win32', runExec: fakeExec });
  assert.equal(procs.length, 2);
  assert.equal(procs[0].pid, 4120);
  assert.deepEqual(procs[0].ports, [58001, 58002]);
  assert.equal(procs[1].pid, 4121);
  assert.deepEqual(procs[1].ports, [58003]);

  const parsedNet = parseNetstatOutput('  TCP    127.0.0.1:61234        0.0.0.0:0              正在监听        9001\r\n');
  assert.deepEqual(parsedNet.get(9001), [61234]);
});

test('findWindowsAntigravityExecutables locates stable, insiders, and x86 paths cleanly', () => {
  const existing = new Set([
    'C:\\Program Files\\Antigravity\\Antigravity.exe',
    'C:\\Users\\Bob\\AppData\\Local\\Programs\\Antigravity - Insiders\\Antigravity - Insiders.exe'
  ]);
  const env = {
    LOCALAPPDATA: 'C:\\Users\\Bob\\AppData\\Local',
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)'
  };
  const exists = (p) => existing.has(p);

  assert.deepEqual(findWindowsAntigravityExecutables({ channel: 'stable', env, home: 'C:\\Users\\Bob', existsSync: exists }), [
    'C:\\Program Files\\Antigravity\\Antigravity.exe'
  ]);
  assert.deepEqual(findWindowsAntigravityExecutables({ channel: 'insiders', env, home: 'C:\\Users\\Bob', existsSync: exists }), [
    'C:\\Users\\Bob\\AppData\\Local\\Programs\\Antigravity - Insiders\\Antigravity - Insiders.exe'
  ]);
  assert.equal(findWindowsAntigravityExecutables({ channel: 'auto', env, home: 'C:\\Users\\Bob', existsSync: exists }).length, 2);
});

test('buildWindowsTaskXml disables battery/72h kill limits, enables restart-on-failure, and escapes XML', () => {
  const xml = buildWindowsTaskXml({
    command: 'wscript.exe',
    argumentsStr: '//B //NoLogo "C:\\Users\\A&B\\workbench-theme\\AntigravityWorkbenchThemeDaemon.vbs"',
    workingDirectory: 'C:\\Users\\A&B\\workbench-theme'
  });

  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-16"?>'));
  assert.ok(xml.includes('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>'));
  assert.ok(xml.includes('<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>'));
  assert.ok(xml.includes('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>'));
  assert.ok(xml.includes('<RestartOnFailure>'));
  assert.ok(xml.includes('<RunLevel>LeastPrivilege</RunLevel>'));
  assert.ok(xml.includes('A&amp;B'), 'XML special characters in paths must be escaped');
  assert.ok(xml.includes('&quot;C:\\Users\\A&amp;B'));
});

test('inspectSystemService (win32) detects schtasks, registry-run, startup-vbs, and fallback daemon PID', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-win-svc-test-'));
  try {
    const fakeEnv = { APPDATA: path.join(tmp, 'Roaming') };

    const viaTask = inspectSystemService(tmp, {
      platform: 'win32',
      home: tmp,
      env: fakeEnv,
      pidDirs: [],
      spawnSyncImpl: (bin) => ({ status: bin === 'schtasks' ? 0 : 1 }),
      findRunningDaemonPidsImpl: () => [7788]
    });
    assert.equal(viaTask.installed, true);
    assert.equal(viaTask.autostartMethod, 'schtasks');
    assert.equal(viaTask.running, true);
    assert.equal(viaTask.pid, 7788);
    assert.equal(viaTask.state, 'running');

    const viaReg = inspectSystemService(tmp, {
      platform: 'win32',
      home: tmp,
      env: fakeEnv,
      pidDirs: [],
      spawnSyncImpl: (bin) => ({ status: bin === 'reg' ? 0 : 1 }),
      findRunningDaemonPidsImpl: () => []
    });
    assert.equal(viaReg.installed, true);
    assert.equal(viaReg.autostartMethod, 'registry-run');
    assert.equal(viaReg.running, false);
    assert.equal(viaReg.state, 'stopped');

    const none = inspectSystemService(tmp, {
      platform: 'win32',
      home: tmp,
      env: fakeEnv,
      pidDirs: [],
      spawnSyncImpl: () => ({ status: 1 }),
      findRunningDaemonPidsImpl: () => []
    });
    assert.equal(none.installed, false);
    assert.equal(none.autostartMethod, 'none');
    assert.equal(none.state, 'unloaded');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('windows-app/icon-gen.mjs generates a valid multi-resolution PNG-in-ICO binary', () => {
  const sizes = [16, 32, 48, 256];
  const buf = buildIcoBuffer(sizes);
  assert.equal(buf.readUInt16LE(0), 0); // reserved
  assert.equal(buf.readUInt16LE(2), 1); // ICO type
  assert.equal(buf.readUInt16LE(4), sizes.length);

  for (let i = 0; i < sizes.length; i++) {
    const entryOff = 6 + i * 16;
    const expectedDim = sizes[i] >= 256 ? 0 : sizes[i];
    assert.equal(buf[entryOff], expectedDim);
    assert.equal(buf[entryOff + 1], expectedDim);
    const pngLen = buf.readUInt32LE(entryOff + 8);
    const pngOff = buf.readUInt32LE(entryOff + 12);
    assert.ok(pngLen > 40);
    assert.deepEqual(
      [...buf.subarray(pngOff, pngOff + 8)],
      [137, 80, 78, 71, 13, 10, 26, 10],
      `Frame ${sizes[i]}px must embed a valid PNG header`
    );
  }
});

test('Windows install scripts enforce PowerShell 5.1 UTF-8 BOM and cmd.exe non-BOM ASCII CRLF hygiene', () => {
  const ps1 = fs.readFileSync(path.join(ROOT_DIR, 'install-win.ps1'));
  assert.equal(ps1[0], 0xef);
  assert.equal(ps1[1], 0xbb);
  assert.equal(ps1[2], 0xbf);
  assert.ok(ps1.toString('utf8').includes('\r\n'), 'install-win.ps1 should use CRLF line endings');

  const bat = fs.readFileSync(path.join(ROOT_DIR, '一键安装.bat'));
  assert.notEqual(bat[0], 0xef, '一键安装.bat must NOT begin with UTF-8 BOM');
  for (let i = 0; i < bat.length; i++) {
    assert.ok(bat[i] < 0x80, `一键安装.bat should stay pure ASCII for cross-codepage cmd.exe safety (byte ${i})`);
  }
  assert.ok(bat.toString('ascii').includes('\r\n'), '一键安装.bat should use CRLF line endings');
});

test('windows-app/status_model.hpp JSON parser, banner summaries, Windows quoting & responsive layout pass native C++20 verification', (t) => {
  const hostCxx = ['clang++', 'g++'].find((bin) => spawnSync(bin, ['--version'], { stdio: 'ignore' }).status === 0);
  if (!hostCxx) {
    t.skip('No host C++ compiler available');
    return;
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-win-model-test-'));
  try {
    const testCpp = path.join(tmp, 'model_test.cpp');
    const testBin = path.join(tmp, 'model_test');
    fs.writeFileSync(
      testCpp,
      `#include <cassert>
#include <iostream>
#include "status_model.hpp"

using namespace ag_control;

static bool overlaps(const Rect& a, const Rect& b) {
    return a.x < b.right() && b.x < a.right() && a.y < b.bottom() && b.y < a.bottom();
}

int main() {
    // 1. Parse UTF-8 BOM + Chinese + \\uXXXX JSON
    const std::string sample = "\\xEF\\xBB\\xBF{"
        "\\"ok\\": true,"
        "\\"timestamp\\": \\"2026-12-02T10:00:00Z\\","
        "\\"node\\": {\\"version\\": \\"22.14.0\\", \\"execPath\\": \\"C:\\\\\\\\Program Files\\\\\\\\nodejs\\\\\\\\node.exe\\", \\"minOk\\": true, \\"sqliteAvailable\\": true},"
        "\\"antigravity\\": {\\"channel\\": \\"stable\\", \\"appExists\\": true, \\"appVersion\\": \\"2.36.0\\", \\"cdpStatus\\": \\"ready\\", \\"runningProcesses\\": [{\\"pid\\": 1234, \\"channel\\": \\"stable\\", \\"hasCdpFlag\\": true}], \\"portFile\\": \\"C:\\\\\\\\Users\\\\\\\\Test\\\\\\\\DevToolsActivePort\\", \\"portFileExists\\": true},"
        "\\"daemon\\": {\\"platform\\": \\"win32\\", \\"label\\": \\"AntigravityWorkbenchThemeDaemon\\", \\"autostartMethod\\": \\"schtasks\\", \\"serviceFile\\": \\"C:\\\\\\\\x.vbs\\", \\"installed\\": true, \\"loaded\\": true, \\"running\\": true, \\"pid\\": 5678, \\"state\\": \\"running\\", \\"lastExitCode\\": null, \\"outLog\\": \\"a\\", \\"errLog\\": \\"b\\", \\"outTail\\": \\"hello \\\\u4e2d\\\\u6587\\", \\"errTail\\": \\"\\"},"
        "\\"deployment\\": {\\"workspaceDir\\": \\"C:\\\\\\\\Users\\\\\\\\Test\\\\\\\\src\\", \\"targetDir\\": \\"C:\\\\\\\\Users\\\\\\\\Test\\\\\\\\run\\", \\"workspaceValid\\": true, \\"installed\\": true, \\"rollbackAvailable\\": true, \\"inSync\\": true, \\"changedCount\\": 0, \\"changedFiles\\": [], \\"configEnabled\\": true, \\"targetIntegrityClean\\": true, \\"targetModifiedCount\\": 0},"
        "\\"liveWindow\\": {\\"reachable\\": true, \\"port\\": 51234, \\"title\\": \\"Antigravity\\", \\"reason\\": null, \\"injected\\": true, \\"version\\": \\"1.4.0-stable-abcd1234\\", \\"dictCount\\": 5400, \\"pillMounted\\": true, \\"themeMode\\": \\"light\\"},"
        "\\"githubSync\\": {\\"repo\\": \\"szcorsair/antigravity-workbench\\", \\"branch\\": \\"main\\", \\"isGitRepo\\": false, \\"syncedCommit\\": \\"9b3eb30123456789\\", \\"syncedShortSha\\": \\"9b3eb30\\", \\"syncedMessage\\": \\"Keep project order\\", \\"syncedAt\\": \\"2026-12-09T03:00:00Z\\", \\"lastCheckedAt\\": \\"2026-12-09T03:05:00Z\\", \\"lastCheckStatus\\": \\"up_to_date\\", \\"lastError\\": null}"
    "}";

    StatusReport r;
    std::string err;
    assert(parse_status_report(sample, r, err));
    assert(r.ok);
    auto incomplete = std::string(sample);
    incomplete.replace(incomplete.find("appExists"), 9, "something");
    StatusReport missing;
    assert(!parse_status_report(incomplete, missing, err));
    assert(r.node.version == "22.14.0");
    assert(r.antigravity.running_processes.size() == 1 && r.antigravity.running_processes[0].pid == 1234);
    assert(r.daemon.autostart_method == "schtasks");
    assert(r.daemon.out_tail == "hello 中文");
    assert(r.live_window.port.has_value() && *r.live_window.port == 51234);
    assert(r.github_sync.has_value() && r.github_sync->synced_short_sha.value_or("") == "9b3eb30");

    // 1.5 Parse sync command payload
    SyncCommandReport sr;
    const std::string sync_json = "{\\"ok\\": true, \\"status\\": \\"updated\\", \\"shortSha\\": \\"9b3eb30\\", \\"commitMessage\\": \\"Fix sync\\", \\"updated\\": true, \\"deployed\\": true, \\"filesSynced\\": 42}";
    assert(parse_sync_report(sync_json, sr, err));
    assert(sr.ok && sr.status == "updated" && sr.updated && sr.deployed && sr.files_synced == 42);

    ClientUpdateReport client;
    assert(parse_client_update_report(R"({"ok":true,"status":"update_available","currentVersion":"1.0.0","latestVersion":"1.1.0","updateAvailable":true,"isSameVersion":false})", client, err));
    assert(client.ok && client.status == "update_available" && client.current_version == "1.0.0");
    assert(client.latest_version == "1.1.0" && client.update_available == true && client.is_same_version == false);
    assert(parse_client_update_report(R"({"ok":true,"updated":true,"afterVersion":"1.1.0","latestVersion":"1.1.0","relaunchOk":false})", client, err));
    assert(client.updated == true && client.after_version == "1.1.0" && client.relaunch_ok == false);
    assert(!client.current_version && !client.update_available);
    assert(parse_client_update_report(R"({"ok":false,"reason":"active_conversation_detected","hint":"暂停更新"})", client, err));
    assert(!client.ok && client.reason == "active_conversation_detected" && client.hint == "暂停更新");
    assert(parse_client_update_report(R"({"ok":false,"error":"offline","currentVersion":null})", client, err));
    assert(!client.current_version && !client.relaunch_ok && client.error == "offline");
    assert(!parse_client_update_report("[]", client, err));
    assert(!parse_client_update_report("{", client, err));

    // 2. Banner state coverage
    ConsoleUpdateReport console;
    assert(parse_console_update_report(R"({"ok":true,"status":"ready","currentVersion":"1.5.3","latestVersion":"2.0.0","updateAvailable":true,"readyToApply":true,"canAutoReplace":false,"replaceBlockedReason":"只读"})", console, err));
    assert(console.ok && console.status == "ready" && console.current_version == "1.5.3" && console.latest_version == "2.0.0");
    assert(console.update_available && console.ready_to_apply && !console.can_auto_replace);
    assert(console.replace_blocked_reason == "只读");
    assert(parse_console_update_report(R"({"ok":false,"reason":"checksum_mismatch","error":"校验失败"})", console, err));
    assert(!console.ok && !console.ready_to_apply && !console.latest_version && console.reason == "checksum_mismatch" && console.error == "校验失败");
    assert(parse_console_update_report(R"({"ok":true,"status":"applying"})", console, err));
    assert(console.ok && console.status == "applying" && !console.error);
    assert(!parse_console_update_report(R"({"ok":"true"})", console, err));
    assert(!parse_console_update_report("{", console, err));

    auto b_ok = compute_banner_summary(r, "", "");
    assert(b_ok.tone == Tone::Green);
    auto b_boot = compute_banner_summary(std::nullopt, "", "", true, "szcorsair/antigravity-workbench", "main");
    assert(b_boot.tone == Tone::Blue);
    auto b_boot_syncing = compute_banner_summary(std::nullopt, "", "", true, "szcorsair/antigravity-workbench", "main", true);
    assert(b_boot_syncing.tone == Tone::Blue);
    assert(b_boot_syncing.title.find("正在首次") != std::string::npos);
    auto b_act = compute_banner_summary(r, "部署中", "");
    assert(b_act.tone == Tone::Blue);
    auto b_err = compute_banner_summary(r, "", "boom");
    assert(b_err.tone == Tone::Red);

    StatusReport r_dirty = r;
    r_dirty.deployment.in_sync = false;
    r_dirty.deployment.changed_count = 2;
    assert(compute_banner_summary(r_dirty, "", "").tone == Tone::Blue);

    StatusReport r_nocdp = r;
    r_nocdp.antigravity.cdp_status = "missing_opt_in_flag";
    assert(compute_banner_summary(r_nocdp, "", "").tone == Tone::Orange);

    StatusReport r_uninst = r;
    r_uninst.deployment.installed = false;
    assert(compute_banner_summary(r_uninst, "", "").tone == Tone::Orange);

    // 3. Node version & Windows argument quoting
    const std::string hash(64, 'a');
    const auto row = hash + "  node-v22.13.0-win-arm64.zip";
    const auto release = parse_node_release(row + "\\r\\n", "arm64");
    assert(release && release->version == "22.13.0" && release->hash == hash);
    assert(!parse_node_release(row, "x64"));
    assert(!parse_node_release(row.substr(1), "arm64"));
    assert(!parse_node_release(hash + "  node-v22.12.9-win-x64.zip", "x64"));
    assert(!parse_node_release(row + "/../evil", "arm64"));
    assert(parse_node_version_supported("v22.13.0"));
    assert(parse_node_version_supported("24.0.1"));
    assert(!parse_node_version_supported("22.12.9"));
    assert(!parse_node_version_supported("20.18.0"));
    assert(quote_windows_arg("C:\\\\Program Files\\\\nodejs\\\\node.exe") == "\\"C:\\\\Program Files\\\\nodejs\\\\node.exe\\"");
    assert(quote_windows_arg("simple") == "simple");
    assert(quote_windows_arg("dir with space\\\\") == "\\"dir with space\\\\\\\\\\"");
    assert(abbreviate_home_path("C:\\\\Users\\\\Alice\\\\.gemini\\\\antigravity", "C:\\\\Users\\\\Alice") == "~\\\\.gemini\\\\antigravity");
    assert(normalize_newlines_crlf("a\\nb\\r\\nc") == "a\\r\\nb\\r\\nc");

    // 4. Layout non-overlap & bounds verification across window sizes & DPI scales
    const float scales[] = {1.0f, 1.25f, 1.5f, 2.0f};
    const std::pair<int, int> sizes[] = {{760, 640}, {810, 656}, {810, 816}, {1200, 900}};
    for (float s : scales) {
        for (auto [bw, bh] : sizes) {
            int cw = static_cast<int>(bw * s);
            for (bool logs : {false, true}) for (bool update : {false, true}) {
              int ch = static_cast<int>(((logs && bh < 800 ? bh + 160 : bh) + (update ? 64 : 0)) * s);
              for (bool self_inst : {false, true}) {
                auto L = compute_dashboard_layout(cw, ch, logs, s, self_inst, update);
                assert(L.banner.valid());
                assert(L.card_client.valid() && L.card_daemon.valid() && L.card_live.valid() && L.card_sync.valid());
                assert(L.github_strip.valid());
                const auto& strip = L.client_update_strip;
                assert(strip.valid() && strip.x >= 0 && strip.right() <= cw && strip.bottom() <= ch);
                assert(strip.y > L.github_strip.bottom());
                const auto& notice = L.console_update_strip;
                const auto& upgrade = L.console_update_btn;
                assert(notice.valid() == update && upgrade.valid() == update);
                if (update) {
                    assert(notice.y > L.github_strip.bottom() && notice.bottom() < strip.y);
                    assert(notice.x >= 0 && notice.right() <= cw);
                    assert(upgrade.x > notice.x && upgrade.right() < notice.right());
                    assert(upgrade.y > notice.y && upgrade.bottom() < notice.bottom());
                }
                for (const auto& btn : {L.client_check_btn, L.client_update_btn}) {
                    assert(btn.valid() && btn.x >= strip.x && btn.right() <= strip.right());
                    assert(btn.y >= strip.y && btn.bottom() <= strip.bottom());
                }
                assert(!overlaps(L.client_check_btn, L.client_update_btn));
                assert(L.footer_path.bottom() <= ch && L.footer_updated_lbl.right() <= cw);
                assert(L.btn_deploy.bottom() <= (logs ? L.log_tab_cmd.y : L.footer_path.y));
                assert(!overlaps(L.card_client, L.card_daemon));
                assert(!overlaps(L.card_client, L.card_live));
                assert(!overlaps(L.card_daemon, L.card_sync));
                assert(!overlaps(L.card_live, L.card_sync));
                assert(!overlaps(L.card_live, L.github_strip));
                assert(!overlaps(L.card_sync, L.github_strip));
                assert(!overlaps(L.banner, L.card_client));
                assert(!overlaps(L.auto_refresh_chk, L.refresh_btn));
                assert(!overlaps(L.gh_auto_update_chk, L.gh_config_btn));
                assert(!overlaps(L.gh_config_btn, L.gh_sync_btn));
                const Rect acts[] = {L.btn_deploy, L.btn_relaunch, L.btn_verify, L.btn_rollback, L.btn_uninstall};
                for (int i = 0; i < 5; ++i) {
                    assert(acts[i].valid());
                    assert(acts[i].y > strip.bottom() && acts[i].right() <= cw);
                    assert(!overlaps(L.card_live, acts[i]));
                    assert(!overlaps(L.github_strip, acts[i]));
                    for (int j = i + 1; j < 5; ++j) {
                        assert(!overlaps(acts[i], acts[j]));
                    }
                }
                if (logs) {
                    assert(L.log_edit.valid());
                    assert(!overlaps(L.log_tab_cmd, L.log_tab_out));
                    assert(!overlaps(L.log_tab_out, L.log_tab_err));
                    assert(!overlaps(L.log_tab_err, L.log_collapse_btn));
                    assert(!overlaps(L.log_edit, L.footer_path));
                }
                if (self_inst) {
                    assert(L.footer_install_btn.valid());
                    assert(!overlaps(L.footer_path, L.footer_install_btn));
                    assert(!overlaps(L.footer_install_btn, L.footer_choose_btn));
                } else {
                    assert(!L.footer_install_btn.valid());
                    assert(!overlaps(L.footer_path, L.footer_choose_btn));
                }
                assert(!overlaps(L.footer_choose_btn, L.footer_open_src_btn));
                assert(!overlaps(L.footer_open_src_btn, L.footer_open_target_btn));
                assert(!overlaps(L.footer_open_target_btn, L.footer_toggle_logs_btn));
                assert(!overlaps(L.footer_toggle_logs_btn, L.footer_updated_lbl));
              }
            }
        }
    }
    return 0;
}
`,
      'utf8'
    );

    execFileSync(hostCxx, ['-std=c++20', '-Wall', '-Wextra', '-I', path.join(ROOT_DIR, 'windows-app'), testCpp, '-o', testBin], {
      stdio: 'pipe'
    });
    execFileSync(testBin, [], { stdio: 'pipe' });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Windows keystore.ps1 locks directory DACL without Set-Acl or SetOwner (works at Medium integrity)', () => {
  const script = fs.readFileSync(path.join(ROOT_DIR, 'core', 'collab', 'lib', 'keystore.ps1'), 'utf8');
  assert.ok(!/\bSet-Acl\b/i.test(script), 'Set-Acl requires SeSecurityPrivilege when paired with new DirectorySecurity/SetOwner');
  assert.ok(!/\.SetOwner\s*\(/i.test(script), 'SetOwner requires elevated privilege under UAC Medium integrity');
  assert.ok(script.includes('[IO.Directory]::GetAccessControl($dir,[Security.AccessControl.AccessControlSections]::Access)'));
  assert.ok(script.includes('[IO.Directory]::SetAccessControl($dir,$acl)'));
  assert.ok(script.includes('$acl.SetAccessRuleProtection($true,$false)'));
  assert.ok(script.includes('$acl.RemoveAccessRuleSpecific($rule)'));
});
