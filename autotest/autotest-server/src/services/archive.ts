// 数据归档：把超过 N 个月的执行记录移到 executions_archive（主表保持小，查询不衰减）
import { getDb } from '../db/connection.js';

function monthsAgo(n: number): string {
  const d = new Date();
  d.setMonth(d.getMonth() - n);
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

/**
 * 归档列清单（与 executions 一一对应）。
 * 刻意不写 `SELECT *`：隐式依赖"两表列顺序/列数完全一致"，一旦某张表补列而另一张没补，
 * 归档就会在每天凌晨静默报错（历史事故：executions 补了 trace_id，归档表漏了）。
 * 用显式列名后，列漂移会在 schema 自检（scripts/verify-data-integrity.mjs）里被抓住。
 */
const ARCHIVE_COLUMNS = [
  'id', 'plan_id', 'case_id', 'library_id', 'device_id', 'status',
  'steps', 'trace_id', 'thinking', 'logs', 'started_at', 'finished_at',
  // B1 追溯列（本轮修复）：归档表里本来就有这些列，但旧清单只搬 12 列，
  // 归档后「这条失败属于哪个基线/哪版用例」永久不可考。executions 共 20 列，这里必须一一对应。
  'test_run_id', 'run_item_id', 'baseline_id', 'case_version',
  'case_snapshot_json', 'library_version', 'commit_sha', 'actual_json',
] as const;

/**
 * 归档 started_at < cutoff 的执行记录，返回归档条数。
 *
 * 本轮修复的两个静默丢数据点：
 *   1. 列清单与 executions 漂移（少 8 个追溯列）→ 现在按全量列搬；
 *   2. `INSERT IGNORE` + 无条件 `DELETE`：任何一行搬失败（超长/约束）都会被静默跳过，
 *      而 DELETE 照删。现在改成：先搬 → 逐行校验「待归档的 id 是否都已在归档表」→ 才删；
 *      校验不过直接抛错回滚（整个事务），宁可当夜归档失败报错，也不悄悄丢执行历史。
 */
export async function archiveOldExecutions(months = 6): Promise<number> {
  const db = getDb();
  const cutoff = monthsAgo(months);
  const cols = ARCHIVE_COLUMNS.join(', ');
  return db.transaction(async () => {
    const due = await db.prepare(
      'SELECT COUNT(*) AS n FROM executions WHERE started_at IS NOT NULL AND started_at < ?',
    ).get<{ n: number }>(cutoff);
    const dueCount = Number(due?.n ?? 0);
    if (dueCount === 0) return 0;

    await db.prepare(
      `INSERT IGNORE INTO executions_archive (${cols})
       SELECT ${cols} FROM executions WHERE started_at IS NOT NULL AND started_at < ?`,
    ).run(cutoff);

    // 逐行校验：待归档窗口内的 executions.id 必须都能在归档表里找到
    const missing = await db.prepare(
      `SELECT COUNT(*) AS n FROM executions e
        WHERE e.started_at IS NOT NULL AND e.started_at < ?
          AND NOT EXISTS (SELECT 1 FROM executions_archive a WHERE a.id = e.id)`,
    ).get<{ n: number }>(cutoff);
    const missingCount = Number(missing?.n ?? 0);
    if (missingCount > 0) {
      throw new Error(
        `归档校验失败：${missingCount}/${dueCount} 条执行记录未能写入 executions_archive，已回滚（不删除任何记录）。` +
        '常见原因：归档表列缺失/超长。请先检查 schema 迁移。',
      );
    }

    const res = await db.prepare(
      'DELETE FROM executions WHERE started_at IS NOT NULL AND started_at < ?',
    ).run(cutoff);
    if (Number(res.changes) !== dueCount) {
      throw new Error(`归档删除条数不符（预期 ${dueCount}，实际 ${res.changes}），已回滚。`);
    }
    return dueCount;
  });
}
