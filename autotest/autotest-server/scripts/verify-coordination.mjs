// 批次 5 自检：跨进程协调（DB 租约锁 + 多 worker 共享限流）。
//
// 为什么必须有「真·跨进程」用例：批次 5 修的就是"进程内状态各算各的"，
// 只在单进程里断言等于没测。这里用**子进程**去抢主进程持有的锁、去消耗共享的限流额度。
//
// 覆盖：
//   1. 同进程互斥：第二持有者被拒、lockHolder 报占用者、释放后可再获取
//   2. 跨进程互斥：子进程抢主进程的锁 → DENIED；释放后 → ACQUIRED
//   3. TTL 兜底：持有者被"强杀"（不释放）后，租约过期可被他人抢占
//   4. 限流共享：子进程消耗 2 次后，主进程第 3 次 → 429（不再按 worker 各算一份）
//
// 用法：npm run build && npm run verify:coordination
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotest-coord-'));
process.env.AUTOTEST_DB_MODE = 'sqlite';
process.env.AUTOTEST_DATA_DIR = tmpDir;
delete process.env.AUTOTEST_MYSQL_URL;

let fail = 0;
const check = (ok, label, extra = '') => {
  if (!ok) fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? `  ${extra}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { acquireLock, lockHolder, purgeExpiredLocks } = await import('../lib/services/runtimeLock.js');
const { checkLlmRate, purgeRateCounters } = await import('../lib/services/llmLimit.js');
const { cacheIncr } = await import('../lib/services/cache.js');
const { setSetting } = await import('../lib/services/settings.js');
const { ensureReady, getDb, now } = await import('../lib/db/connection.js');
await ensureReady();

const root = path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1');
const lockModule = pathToFileURL(path.join(root, '..', 'lib', 'services', 'runtimeLock.js')).href;
const limitModule = pathToFileURL(path.join(root, '..', 'lib', 'services', 'llmLimit.js')).href;

/** 子进程脚本：尝试拿一次锁 */
const lockChild = path.join(tmpDir, 'lock-child.mjs');
fs.writeFileSync(lockChild, [
  "const { acquireLock } = await import(process.env.LOCK_MODULE);",
  "const h = await acquireLock(process.env.LOCK_NAME, 'child', Number(process.env.LOCK_TTL));",
  "console.log(h ? 'ACQUIRED' : 'DENIED');",
  'if (h) await h.release();',
].join('\n'));

function runLockChild(name, ttl = 60_000) {
  const r = spawnSync(process.execPath, [lockChild], {
    encoding: 'utf8',
    env: { ...process.env, LOCK_MODULE: lockModule, LOCK_NAME: name, LOCK_TTL: String(ttl) },
  });
  return String(r.stdout ?? '').trim();
}

// ---------- 1. 同进程互斥 ----------
console.log('— 同进程互斥 —');
{
  const a = await acquireLock('verify:same', 'pid:1', 60_000);
  const b = await acquireLock('verify:same', 'pid:2', 60_000);
  check(!!a && b === null, '第二持有者被拒');
  const holder = await lockHolder('verify:same');
  check(holder?.owner === 'pid:1', 'lockHolder 报出占用者', `owner=${holder?.owner}`);
  await a?.release();
  const c = await acquireLock('verify:same', 'pid:2', 60_000);
  check(!!c, '释放后可被他人获取');
  await c?.release();
}

// ---------- 2. 跨进程互斥 ----------
console.log('\n— 跨进程互斥（子进程） —');
{
  const main = await acquireLock('verify:xproc', 'pid:main', 60_000);
  check(!!main, '主进程持锁');
  const denied = runLockChild('verify:xproc');
  check(denied === 'DENIED', '★ 子进程抢同一把锁 → DENIED', `child=${denied}`);
  await main?.release();
  const acquired = runLockChild('verify:xproc');
  check(acquired === 'ACQUIRED', '★ 释放后子进程可获取', `child=${acquired}`);
}

// ---------- 3. TTL 兜底（持有者被强杀） ----------
console.log('\n— TTL 兜底 —');
{
  const dying = await acquireLock('verify:ttl', 'pid:dying', 800);
  check(!!dying, '持有者拿到 800ms 短租约');
  const before = runLockChild('verify:ttl');
  check(before === 'DENIED', '租约内他人被拒', `child=${before}`);
  await sleep(1200); // 模拟持有者被强杀：不释放，等 TTL 过期
  const after = runLockChild('verify:ttl');
  check(after === 'ACQUIRED', '★ 租约过期后他人可抢占（无需人工清理）', `child=${after}`);
  await dying?.release();
}

// ---------- 4. 限流跨进程共享 ----------
console.log('\n— 限流跨进程共享 —');
{
  const redisCount = await cacheIncr('verify:no-redis', 5_000);
  check(redisCount === null, '未配置 Redis → 走 DB 计数路径（本用例前提）', `cacheIncr=${redisCount}`);
  setSetting('exec.llmRatePerMin', 2);
  await purgeRateCounters();

  const rateChild = path.join(tmpDir, 'rate-child.mjs');
  fs.writeFileSync(rateChild, [
    "const { checkLlmRate } = await import(process.env.LIMIT_MODULE);",
    'let ok = 0;',
    'for (let i = 0; i < 2; i++) { try { await checkLlmRate(); ok++; } catch { /* 429 */ } }',
    "console.log('OK=' + ok);",
  ].join('\n'));
  const child = spawnSync(process.execPath, [rateChild], {
    encoding: 'utf8',
    env: { ...process.env, LIMIT_MODULE: limitModule },
  });
  check(String(child.stdout ?? '').trim() === 'OK=2', '★ 子进程消耗掉 2 次额度（max=2）', String(child.stdout ?? '').trim());

  let code = 0;
  try { await checkLlmRate(); } catch (e) { code = Number(e?.statusCode ?? 0); }
  check(code === 429, '★ 主进程第 3 次 → 429（额度跨进程共享，不再各算一份）', `statusCode=${code}`);

  const row = await getDb().prepare(`SELECT cnt FROM rate_counters WHERE bucket LIKE 'llmrl:%'`).get();
  // 被拒的那次也计入固定窗口（先加再比较），这是预期语义
  check(Number(row?.cnt ?? 0) === 3, 'DB 计数为 3（含被拒的一次）', `cnt=${row?.cnt}`);

  await purgeRateCounters(0);
  let afterCode = 0;
  try { await checkLlmRate(); } catch (e) { afterCode = Number(e?.statusCode ?? 0); }
  check(afterCode === 0, '清理计数窗口后恢复可用');
}

// ---------- 5. 过期锁清理 ----------
console.log('\n— 过期锁清理 —');
{
  const t = now();
  await getDb().prepare('INSERT INTO runtime_locks (name, owner, acquired_at, expires_at) VALUES (?, ?, ?, ?)')
    .run('verify:stale', 'pid:dead', '2000-01-01 00:00:00', '2000-01-01 00:00:01');
  const purged = await purgeExpiredLocks();
  check(purged >= 1, 'purgeExpiredLocks 清掉过期锁', `purged=${purged}`);
  const left = await lockHolder('verify:stale');
  check(left === null, '过期锁已删除');
  void t;
}

console.log(`\n${fail === 0 ? '✅ 失败 0 项' : `❌ 失败 ${fail} 项`}`);
try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
process.exit(fail === 0 ? 0 : 1);
