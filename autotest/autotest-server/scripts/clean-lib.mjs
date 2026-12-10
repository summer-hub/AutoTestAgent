// 构建前清空 lib：tsc 只写不删，源文件删掉后编译产物会变成孤儿，
// 还会被打进桌面端资源（历史上 DSH 插件移除后就漏了 lib/services/llmHarness.*）。
import { existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const lib = join(root, 'lib');
if (existsSync(lib)) rmSync(lib, { recursive: true, force: true });
console.log('[build] 已清理 lib/（避免已删除源码的编译产物残留）');
