// 把打好的 NSIS 安装包复制到**工作区之外**的发布目录。
//
// 为什么需要这一步（本机踩过两次）：
//   本机（DSH 会话所在的 Windows）对"位于工作区目录内的可执行文件"有写入限制——
//   从 ...\bundle\nsis\ 里直接双击安装包，会在写 D:\Programs\AutoTest\autotest-desktop.exe
//   时弹 "Error opening file for writing"。同一个文件复制到 TEMP / 其它盘就正常。
//   所以产物不能只躺在 target/ 里让人就地双击，构建完顺手拷一份出去。
//
// 目标目录优先级：AUTOTEST_DIST_DIR → <用户桌面>/AutoTest-dist → <系统盘>:\AutoTest-dist
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.join(here, '..');
const bundleDir = path.join(desktopRoot, 'src-tauri', 'target', 'release', 'bundle', 'nsis');

function pickOutDir() {
  const env = String(process.env.AUTOTEST_DIST_DIR ?? '').trim();
  if (env) return env;
  const desktop = path.join(os.homedir(), 'Desktop');
  if (fs.existsSync(desktop)) return path.join(desktop, 'AutoTest-dist');
  const drive = path.parse(os.homedir()).root;
  return path.join(drive, 'AutoTest-dist');
}

const installers = fs.existsSync(bundleDir)
  ? fs.readdirSync(bundleDir).filter((f) => f.toLowerCase().endsWith('.exe'))
  : [];
if (installers.length === 0) {
  console.error(`[dist] 找不到安装包：${bundleDir}\n  先跑 npm run build（需要 Rust 与 NSIS）`);
  process.exit(1);
}

const outDir = pickOutDir();
fs.mkdirSync(outDir, { recursive: true });

for (const name of installers) {
  const src = path.join(bundleDir, name);
  const dst = path.join(outDir, name);
  fs.copyFileSync(src, dst);
  const mb = (fs.statSync(dst).size / 1024 / 1024).toFixed(2);
  console.log(`[dist] ${name} → ${dst}（${mb} MB）`);
}

console.log(`[dist] 请从上面的目录运行安装包（不要在工作区内就地双击，会被本机沙箱拦写入）`);
if (process.env.AUTOTEST_DIST_DIR) console.log('[dist] 目标目录来自 AUTOTEST_DIST_DIR');
