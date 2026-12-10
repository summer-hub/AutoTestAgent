// 清理 tauri 产物里的资源副本（target/<profile>/server）。
// 为什么需要：tauri 的资源复制是"覆盖"而不是"镜像"——上一次构建带进去的文件
// （曾把本地 14 个 hmos-* 技能包一起打进安装包）在重新构建后仍留在 target 里，
// 于是安装包继续携带已删掉的资源（体积膨胀 + 深路径超过 Windows MAX_PATH 直接复制失败）。
import { existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
for (const profile of ['release', 'debug']) {
  const dir = join(root, 'src-tauri', 'target', profile, 'server');
  if (existsSync(dir)) {
    rmSync(dir, { recursive: true, force: true });
    console.log(`[clean] 已移除 ${profile}/server（构建时按最新 resources 重新复制）`);
  }
}
