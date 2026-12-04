import fs from 'node:fs';

// 读取 kit 版本号的单源（审查遗留批 2026-11-23：此前 install.mjs 与 metrics.mjs 各读一份 package.json）。
// 只依赖 node:fs、不 import 任何 src 模块：供 commands 与 install 两侧共用而不成环。
export function readKitVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

// BACKLOG #51：当前 CLI 与装户清单各自演进时点名错配。两端各取第一段 x.y.z；
// 任一侧缺失 / 无法解析或版本相等时返回 null。cliOlder 供调用方选择升级方向。
export function kitVersionDrift(cliVersion, manifestVersion) {
  const pick = (text) => (String(text || '').match(/\d+\.\d+\.\d+/) || [])[0] || null;
  const cli = pick(cliVersion);
  const manifest = pick(manifestVersion);
  if (!cli || !manifest) return null;
  const cliParts = cli.split('.').map(Number);
  const manifestParts = manifest.split('.').map(Number);
  const cmp = cliParts[0] - manifestParts[0] || cliParts[1] - manifestParts[1] || cliParts[2] - manifestParts[2];
  if (cmp === 0) return null;
  return { cli, manifest, cliOlder: cmp < 0 };
}

export function readNodeMinimum() {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    const match = pkg.engines?.node?.match(/\d+/);
    return match ? match[0] : '22';
  } catch {
    return '22';
  }
}
