// 数据保留策略（批次 6）：防「事件表只增不减」。
//
// agent_events 记每次模型调用（含 token 用量、耗时），一条任务动辄几十上百行；
// 长期运行的表会拖慢统计查询、撑大备份。保留天数可配（exec.agentEventsRetentionDays，默认 30）。
import { getDb } from '../db/connection.js';
import { getSetting } from './settings.js';
export function agentEventsRetentionDays() {
    const n = Number(getSetting('exec.agentEventsRetentionDays', 30));
    return Number.isFinite(n) && n > 0 ? Math.min(3650, Math.trunc(n)) : 30;
}
/**
 * 分批删除超出保留期的 agent_events。
 * 用 id 子查询而不是 `DELETE ... LIMIT`：后者在 SQLite 默认构建里不可用。
 * @returns 删除条数
 */
export async function purgeAgentEvents(days = agentEventsRetentionDays(), batch = 5000) {
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString().replace('T', ' ').slice(0, 19);
    const db = getDb();
    let total = 0;
    for (let round = 0; round < 20; round += 1) {
        const r = await db.prepare(`DELETE FROM agent_events WHERE id IN (SELECT id FROM agent_events WHERE created_at < ? LIMIT ?)`).run(cutoff, batch);
        const n = Number(r.changes);
        total += n;
        if (n < batch)
            break;
    }
    return total;
}
