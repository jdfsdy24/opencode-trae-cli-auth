import { win32 as path } from "node:path";
import fs from "node:fs";

// The official installer publishes a junction. Do not invoke its .cmd shim
// via cmd.exe, or accidentally select an unrelated executable on PATH.
export function windowsBinary(dir, isFile = (p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile()) {
  const bins = [path.join(dir, "bin"), path.join(dir, "state", "current")]
    .flatMap((root) => [path.join(root, "traex.exe"), path.join(root, "bin", "traex.exe")]);
  return bins.find(isFile) || bins[0];
}

export function windowsEnvironment(source, home, bin) {
  const env = {};
  // A plain JS object can contain both Path and PATH, but Windows cannot.
  for (const [k, v] of Object.entries(source)) env[k.toUpperCase()] = v;
  const root = path.parse(home).root;
  return Object.assign(env, {
    HOME: home, USERPROFILE: home, HOMEDRIVE: root.slice(0, -1), HOMEPATH: home.slice(root.length - 1),
    LOCALAPPDATA: path.join(home, "AppData", "Local"), APPDATA: path.join(home, "AppData", "Roaming"),
    PATH: [bin, env.PATH].filter(Boolean).join(";"),
  });
}

// The CLI launches the system browser during sign-in. A temporary LOCALAPPDATA
// makes Edge create a fresh profile. Restore the Windows shell directories only
// for login, while retaining private HOME, TRAE_HOME and TRAECLI_HOME.
export function windowsLoginEnvironment(isolated, source = process.env) {
  const env = { ...isolated };
  const keys = new Set(["USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA"]);
  for (const key of keys) delete env[key];
  for (const [key, value] of Object.entries(source)) {
    if (keys.has(key.toUpperCase()) && value) env[key.toUpperCase()] = value;
  }
  return env;
}

export function windowsInstaller(env, runner) {
  const system = env.SYSTEMROOT || env.WINDIR || "C:\\Windows";
  const psHome = path.join(system, "System32", "WindowsPowerShell", "v1.0");
  return {
    cmd: path.join(psHome, "powershell.exe"),
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "RemoteSigned", "-File", runner],
    env: { ...env, PSMODULEPATH: path.join(psHome, "Modules"),
      TRAECLI_INSTALL_SKIP_USER_PATH: "1", TRAECLI_INSTALL_KEEP_EXISTING_COMMANDS: "1",
      TRAECLI_INSTALL_REMOVE_COCO: "0", TRAECLI_INSTALL_AUTO_UPDATE: "0" },
  };
}
