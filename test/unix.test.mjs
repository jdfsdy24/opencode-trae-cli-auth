import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { binPath, homeDir } from "../lib/home.mjs";
import { startLogin } from "../lib/login.mjs";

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

if (process.argv[2] === "--unix-login-fixture") {
  await checkLogin();
} else {
  test("native script runs the CLI in a private PTY login and cancels it", {
    skip: !["linux", "darwin"].includes(process.platform),
  }, async () => {
    // Isolate environment changes and pending login state from other Bun/Node tests.
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "trae unix's login-"));
    try {
      await promisify(execFile)(process.execPath, [fileURLToPath(import.meta.url), "--unix-login-fixture"], {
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
