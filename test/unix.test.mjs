import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { binPath, homeDir } from "../lib/home.mjs";
import { startLogin, usesBrowserLogin } from "../lib/login.mjs";

const link = "https://console.enterprise.trae.cn/authorization?auth_type=code&state=fake";

async function checkLogin() {
  globalThis.fetch = () => { throw new Error("Unexpected installer request"); };
  const bin = binPath();
  const dir = path.dirname(bin);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(bin, [
    "#!/bin/sh",
    "[ -t 0 ] && [ -t 1 ] || exit 1",
    `printf '%s\\n' "$#" "$@" "$(pwd -P)" "$HOME" "$TRAE_HOME" "$TRAECLI_HOME" \\`,
    '  "$XDG_CONFIG_HOME" "$TERM" "$PATH" "${TRAECLI_PERSONAL_ACCESS_TOKEN+set}" > "${0%/*}/login.env" || exit 1',
    `printf '\\033[32m%s\\033[0m\\n' '${link}'`,
    // Bound the lifetime even if the wrapper fails to signal its child.
    'for tick in 1 2 3 4 5 6; do [ -d "$HOME" ] || exit 1; /bin/sleep 1; done',
    ': > "${0%/*}/expired"',
    "",
  ].join("\n"), { mode: 0o700 });

  const login = await startLogin("enterprise");
  const homes = path.dirname(homeDir());
  try {
    assert.equal(login.url, link);
    assert.equal(login.method, "code");
    assert.equal(login.opened, false);
    const ids = fs.readdirSync(homes);
    assert.equal(ids.length, 1);
    assert.match(ids[0], /^login-enterprise-/);
    const home = homeDir(ids[0]);
    assert.equal(fs.readFileSync(path.join(dir, "login.env"), "utf8"), [
      "2", "login", "--enterprise", home, home, path.join(home, ".trae"),
      path.join(home, ".trae", "cli"), path.join(home, ".config"), "xterm-256color",
      `${dir}:/usr/bin:/bin`, "", "",
    ].join("\n"));
  } finally {
    await login.cancel();
  }
  assert.deepEqual(fs.readdirSync(homes), []);
  assert.equal(fs.existsSync(path.join(dir, "expired")), false, "CLI timed out instead of being cancelled");
  await assert.rejects(login.finish(), /no longer waiting/);
}

async function checkBrowser() {
  const bin = binPath(), dir = path.dirname(bin);
  fs.mkdirSync(dir, { recursive: true });
  for (const [kind, type, host] of [
    ["enterprise", "traeTobBrowser", "console.enterprise.trae.cn"],
    ["personal", "traePersonalBrowser", "www.trae.cn"],
  ]) {
    const authUrl = `https://${host}/authorization?auth_type=local&auth_callback_url=http%3A%2F%2F127.0.0.1%3A23456%2Fauthorize`;
    fs.writeFileSync(bin, [
      "#!/bin/sh", "set -e",
      '[ "$*" = "app-server --listen stdio://" ] && [ ! -t 0 ] || exit 1',
      '[ "$TRAECLI_HOME" = "$HOME/.trae/cli" ] && [ -z "$TRAECLI_PERSONAL_ACCESS_TOKEN" ] || exit 1',
      'IFS= read -r init', `echo '{"id":1,"result":{}}'`,
      'IFS= read -r ready', 'IFS= read -r start',
      `case "$start" in *${type}*) ;; *) exit 1 ;; esac`,
      `echo '${JSON.stringify({ id: 2, result: { type, loginId: "demo", authUrl } })}'`,
      'IFS= read -r cancel',
      `case "$cancel" in *account/login/cancel*demo*) echo "$HOME" > "\${0%/*}/${kind}.cancel" ;; esac`, "",
    ].join("\n"), { mode: 0o700 });
    const login = await startLogin(kind, undefined, undefined, process.platform === "darwin" ? {} : { browser: true });
    try {
      assert.equal(login.url, authUrl);
      assert.equal(login.method, "auto");
      assert.equal(login.opened, false);
    } finally { await login.cancel(); }
    const home = fs.readFileSync(path.join(dir, `${kind}.cancel`), "utf8").trim();
    assert.ok(home.startsWith(homeDir(`login-${kind}-`)));
    assert.equal(fs.existsSync(home), false);
  }
}

if (process.argv[2] === "--unix-login-fixture") {
  if (process.argv[3] === "browser") await checkBrowser();
  else await checkLogin();
} else {
  test("macOS uses browser RPC instead of a controlling terminal; other platforms retain their login modes", () => {
    assert.equal(usesBrowserLogin("darwin"), true);
    assert.equal(usesBrowserLogin("darwin", "cli"), true);
    assert.equal(usesBrowserLogin("linux"), false);
    assert.equal(usesBrowserLogin("win32"), true);
    assert.equal(usesBrowserLogin("win32", "cli"), false);
  });
  for (const [mode, name, skip] of [
    ["pty", "native script runs the CLI in a private PTY login and cancels it", process.platform !== "linux"],
    ["browser", "both browser logins run without a terminal and clean up after cancellation", process.platform === "win32"],
  ]) test(name, { skip }, async () => {
    // Isolate environment changes and pending login state from other Bun/Node tests.
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "trae unix's login-"));
    try {
      await promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), "--unix-login-fixture", mode], {
        cwd: root,
        env: { PATH: "/usr/bin:/bin", XDG_CONFIG_HOME: root, TRAECLI_PERSONAL_ACCESS_TOKEN: "not-a-token" },
        timeout: 10000,
        killSignal: "SIGKILL",
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}
