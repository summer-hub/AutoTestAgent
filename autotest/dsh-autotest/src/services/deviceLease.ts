// 设备执行租约（批次 4）：保证同一台真机同一时刻只有一个执行在跑。
//
// 为什么需要：执行前会写 `workspace/hypium/<lib>/user_config.xml` 的设备序列号，
// 两个执行同时挑中同一台设备时，后写的会把前一个的配置覆盖 ——
// 前一个的用例实际跑到了另一台设备（或直接连不上），结论却是"这条用例失败"。
// 分布式下 cron 触发 + 手动触发 + 多 worker 并发都会踩到。
//
// 实现：devices 表两列 + 原子 UPDATE 抢占（带过期时间，进程被强杀后租约会自然过期）。
import { getDb, now } from '../db/connection.js';

export interface DeviceLease {
  ok: boolean;
  /** 持有者标识（plan:12 / script:run / task:9），失败时是当前占用者 */
  owner: string;
  /** 租约到期时间（'YYYY-MM-DD HH:MM:SS'） */
  until: string;
}

/**
 * 抢占设备租约。
 * @param deviceId devices.id；为 null（设备还没入册）时放行 —— 此时无法加锁，保持旧行为
 * @param owner 持有者标识，必须能唯一定位一次执行（如 `plan:12`）
 * @param ttlMs 租约时长；执行结束会主动释放，这只是进程被杀后的兜底
 */
export async function acquireDeviceLease(
  deviceId: number | null,
  owner: string,
  ttlMs = 3 * 60 * 60 * 1000,
): Promise<DeviceLease> {
  if (deviceId === null) return { ok: true, owner, until: '' };
  const db = getDb();
  const t = now();
  const until = new Date(Date.now() + ttlMs).toISOString().replace('T', ' ').slice(0, 19);
  const res = await db.prepare(
    `UPDATE devices SET exec_lease_owner = ?, exec_lease_until = ?
      WHERE id = ?
        AND (exec_lease_owner = '' OR exec_lease_until IS NULL OR exec_lease_until < ? OR exec_lease_owner = ?)`,
  ).run(owner, until, deviceId, t, owner);
  if (Number(res.changes) > 0) return { ok: true, owner, until };
  const row = await db.prepare('SELECT exec_lease_owner, exec_lease_until FROM devices WHERE id = ?')
    .get<{ exec_lease_owner: string; exec_lease_until: string | null }>(deviceId);
  return {
    ok: false,
    owner: String(row?.exec_lease_owner ?? ''),
    until: String(row?.exec_lease_until ?? ''),
  };
}

/** 释放租约（只释放自己的，避免把别人的租约清掉）。 */
export async function releaseDeviceLease(deviceId: number | null, owner: string): Promise<void> {
  if (deviceId === null) return;
  await getDb().prepare(
    `UPDATE devices SET exec_lease_owner = '', exec_lease_until = NULL WHERE id = ? AND exec_lease_owner = ?`,
  ).run(deviceId, owner);
}

/** 按持有者释放（执行结束/异常兜底；不需要知道 deviceId）。 */
export async function releaseDeviceLeaseByOwner(owner: string): Promise<void> {
  await getDb().prepare(
    `UPDATE devices SET exec_lease_owner = '', exec_lease_until = NULL WHERE exec_lease_owner = ?`,
  ).run(owner);
}
