import fs from 'node:fs';
import path from 'node:path';

// Display only. The official installer still chooses, downloads and verifies
// the release. No URLs or commands from this optional lookup are used.
const manifest = 'https://lf-cdn.trae.com.cn/obj/trae-com-cn/trae-cli/v2/public/stable/latest.json';
const archive = /^traex-(?:(?:macos|linux)-(?:x86_64|aarch64)\.(?:tar\.)?gz|windows-(?:x86_64|aarch64)\.(?:zip|exe\.gz))$/;

async function sizes(signal) {
  const res = await fetch(manifest, { signal, redirect: 'error' });
  if (!res.ok) return;
  const m = await res.json();
  if (m.product !== 'traecli' || m.channel !== 'public' || m.release_channel !== 'stable' || !Array.isArray(m.artifacts)) return;
  const result = new Map();
  for (const item of m.artifacts) {
    if (archive.test(item?.filename) && Number.isSafeInteger(item.size) && item.size > 0) result.set(item.filename, item.size);
  }
  return result;
}

// Both installers download into a fresh directory under the private temp
// root. Ignore old releases, extracted binaries, helpers and symlinks. The
// newest attempt wins on retries; temp files can disappear between reads.
export function currentArchive(root, since) {
  let latest;
  try {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^traecli-install[.-][a-z0-9]+$/i.test(entry.name)) continue;
      const dir = path.join(root, entry.name);
      try {
        for (const name of fs.readdirSync(dir)) {
          if (!archive.test(name)) continue;
          const stat = fs.lstatSync(path.join(dir, name));
          if (!stat.isFile() || stat.mtimeMs < since || stat.mtimeMs < (latest?.mtime ?? 0)) continue;
          latest = { name, done: stat.size, mtime: stat.mtimeMs };
        }
      } catch { /* busy or removed */ }
    }
  } catch { /* still preparing */ }
  return latest;
}

export function downloadReporter(progress) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  timer.unref?.();
  let totals, lastDone = 0, lastTotal = 0;
  sizes(controller.signal).then(map => { totals = map; }).catch(() => {}).finally(() => clearTimeout(timer));
  return {
    sample(file) {
      if (!file?.done) return;
      const size = totals?.get(file.name);
      const total = size >= file.done ? size : 0;
      if (file.done < lastDone || (lastDone === file.done && lastTotal === total)) return;
      lastDone = file.done;
      lastTotal = total;
      try { progress(file.done, total); } catch { /* optional UI, never a download failure */ }
    },
    close() { clearTimeout(timer); controller.abort(); },
  };
}
