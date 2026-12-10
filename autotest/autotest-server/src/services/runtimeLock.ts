// 跨进程互斥锁（批次 5）：不依赖 Redis 的 DB 租约。
//
// 用途：多 worker / 多节点下"同一时刻只允许一个执行者"的动作 —— 任务 lane（同库任务串行）、
// 归档、设备扫描、仓库对账等。旧实现只有进程内 Map/布尔量，多进程各算各的，
// 同库两个任务并发跑会互相踩 git 工作区与用例表。
//
// 语义：
//   - acquire：抢占成功返回 true；已被他人持有且未过期返回 false（调用方应稍后重试）
//   - 租约带 TTL：持有者被杀后无需人工清理，到期即可被抢占
//   - renew：长任务运行期间续期（否则 TTL 到期后别人会插进来）
//   - release：只释放自己的（owner 不匹配不删）
import { getDb } from '../db/connection.js';

export interface LockHandle {
  name: string;
  owner: string;
  /** 本进程内的释放函数（幂等） */
  release: () => Promise<void>;
  /** 续期（长任务每 N 秒调一次） */
  renew: (ttlMs?: number) => Promise<boolean>;
}

// 毫秒精度：只到秒的话，短 TTL（<1s）会被截断成「立即过期」，租约语义不稳
const fmt = (ms: number): string => new Date(ms).toISOString().replace('T', ' ').slice(0, 23);

/**
 * 尝试抢占一把锁。
 * @returns 抢到返回 handle；被他人持有返回 null
 */
export async function acquireLock(name: string, owner: string, ttlMs = 120_000): Promise<LockHandle | null> {
  const db = getDb();
  // 比较用毫秒精度：now() 只到秒，短 TTL 会被多等最多 1 秒（跨进程测试会因此误判为未过期）
  const t = fmt(Date.now());
  const until = fmt(Date.now() + ttlMs);
  // 1) 无人持有 / 已过期 / 就是自己 → 直接更新
  const upd = await db.prepare(
    `UPDATE runtime_locks SET owner = ?, acquired_at = ?, expires_at = ?
      WHERE name = ? AND (expires_at < ? OR owner = ?)`,
  ).run(owner, t, until, name, t, owner);
  if (Number(upd.changes) === 0) {
    // 2) 记录不存在 → 插入（并发插入冲突时回到步骤 1 再试一次）
    try {
      await db.prepare(
        `INSERT INTO runtime_locks (name, owner, acquired_at, expires_at) VALUES (?, ?, ?, ?)`,
      ).run(name, owner, t, until);
    } catch {
      const retry = await db.prepare(
        `UPDATE runtime_locks SET owner = ?, acquired_at = ?, expires_at = ?
          WHERE name = ? AND (expires_at < ? OR owner = ?)`,
      ).run(owner, t, until, name, t, owner);
      if (Number(retry.changes) === 0) return null;
    }
  }
  let released = false;
  return {
    name,
    owner,
    release: async () => {
      if (released) return;
      released = true;
      try {
        await getDb().prepare('DELETE FROM runtime_locks WHERE name = ? AND owner = ?').run(name, owner);
      } catch { /* 释放失败会被 TTL 兜底 */ }
    },
    renew: async (nextTtlMs = ttlMs) => {
      try {
        const r = await getDb().prepare(
          'UPDATE runtime_locks SET expires_at = ? WHERE name = ? AND owner = ?',
        ).run(fmt(Date.now() + nextTtlMs), name, owner);
        return Number(r.changes) > 0;
      } catch {
        return false;
      }
    },
  };
}

/** 当前锁的持有者（排障/自检用）。 */
export async function lockHolder(name: string): Promise<{ owner: string; expiresAt: string } | null> {
  const row = await getDb().prepare('SELECT owner, expires_at FROM runtime_locks WHERE name = ?')
    .get<{ owner: string; expires_at: string }>(name);
  return row ? { owner: row.owner, expiresAt: row.expires_at } : null;
}

/** 清理过期锁（调度器周期调用；正常情况下 TTL 已足够，这里防表膨胀）。 */
export async function purgeExpiredLocks(): Promise<number> {
  const r = await getDb().prepare('DELETE FROM runtime_locks WHERE expires_at < ?').run(fmt(Date.now()));
  return Number(r.changes);
}
