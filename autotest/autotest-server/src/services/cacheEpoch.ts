// 缓存世代号（批次 6）：多 worker 下让"写操作失效"变成全局可见。
//
// 问题：读缓存 cache.ts 在没有 Redis 时是**进程内 LRU**。worker A 改完用例后只清了 A 的缓存，
// worker B 仍会在 TTL（默认 30s）内返回旧数据："改完刷新还是旧的"。
//
// 做法：DB 里存一个全局世代号，读缓存 key 带上 `e<epoch>:` 前缀。
//   - 写操作 bump 一次（invalidateCaseCaches 里调用）
//   - 各 worker 每 1 秒最多读一次 epoch（memo），所以最坏 1 秒后所有 worker 都换 key 失效
//   - 不需要 Redis，也不需要在每次读时都打 DB（memo 兜住）
import { getDb } from '../db/connection.js';

const MEMO_MS = 1000;
let memo: { v: number; at: number } | null = null;

/** 当前缓存世代号（1 秒 memo）。读失败时沿用上次值（不因缓存元数据故障阻断请求）。 */
export async function cacheEpoch(): Promise<number> {
  if (memo && Date.now() - memo.at < MEMO_MS) return memo.v;
  try {
    const row = await getDb().prepare(`SELECT v FROM cache_epoch WHERE name = 'global'`)
      .get<{ v: number }>();
    const v = Number(row?.v ?? 0);
    memo = { v, at: Date.now() };
    return v;
  } catch {
    return memo?.v ?? 0;
  }
}

/** 写操作后 bump：本进程立刻生效，其它 worker 最迟 MEMO_MS 后生效。 */
export async function bumpCacheEpoch(): Promise<number> {
  try {
    const r = await getDb().prepare(`UPDATE cache_epoch SET v = v + 1 WHERE name = 'global'`).run();
    if (Number(r.changes) === 0) {
      // 首个写入者：建行（INSERT IGNORE 由 db 层翻译成 SQLite 的 INSERT OR IGNORE）
      await getDb().prepare(`INSERT IGNORE INTO cache_epoch (name, v) VALUES ('global', 1)`).run();
    }
  } catch { /* bump 失败只影响失效及时性，不影响写入本身 */ }
  memo = null;
  return cacheEpoch();
}
