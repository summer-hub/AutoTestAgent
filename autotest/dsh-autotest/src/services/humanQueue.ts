// 人工队列（human_queue）的读取口，独立成模块避免 planExecutor ↔ automation 循环依赖。
//
// 批次 7：执行器必须尊重人工队列 —— 进队意味着"人还没处理"（缺判据、需要补丁、需要人工判定…），
// 这时候仍让计划把它自动跑掉，等于把「待人工」当成「可自动化」，结论也不可信。
import { getDb } from '../db/connection.js';

/** 有未处理（status='open'）队列条目的用例 id 集合。 */
export async function listOpenQueueCaseIds(caseIds: number[]): Promise<Set<number>> {
  const ids = [...new Set(caseIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const out = new Set<number>();
  if (ids.length === 0) return out;
  const db = getDb();
  const CHUNK = 500; // SQLite 变量上限 999，分批稳妥
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const marks = chunk.map(() => '?').join(',');
    const rows = await db.prepare(
      `SELECT DISTINCT case_id FROM human_queue WHERE status = 'open' AND case_id IN (${marks})`,
    ).all<{ case_id: number | null }>(...chunk);
    for (const r of rows) if (r.case_id !== null) out.add(Number(r.case_id));
  }
  return out;
}
