// LLM 限流：按分钟窗口卡调用次数，防刷模型额度。
//
// 为什么从 http.ts 搬出来：
// 原来是 http.ts 里的模块级 `llmCalls` 数组，只在**本进程**有效。多节点部署
// （docs/deploy/multi-node.md）下每个节点各算一份，限额形同虚设；而且模块级数组
// 在插件重载时会翻倍累计。
//
// 两级实现：
//  - Redis 可用（data.redisCache + data.redisUrl）：固定窗口 INCR 全局计数，多节点共享；
//  - 不可用：进程内滑动窗口（保持原有语义，至少单节点仍有限流作用）。
//
// 计数点刻意只挂在 API 入口（http.ts 里 { llm: true } 的路由）：一次任务内部会连环
// 调十几次模型，按分钟条数卡会让任务直接失败——那部分成本由 token 预算管
// （services/tokenBudget.ts 的 agent.maxTokensPerTask）。
import { cacheIncr } from './cache.js';
import { getDb } from '../db/connection.js';
import { getSetting } from './settings.js';
const WINDOW_MS = 60_000;
let localCalls = [];
/** 每分钟上限（exec.llmRatePerMin，最小 1）。 */
function limitPerMin() {
    return Math.max(1, Number(getSetting('exec.llmRatePerMin', 10)) || 10);
}
/** 超限错误（带 statusCode，http.ts 统一转 429）。 */
function tooManyRequests(max) {
    return Object.assign(new Error(`LLM 调用过于频繁（${max} 次/分钟），请稍后再试`), { statusCode: 429 });
}
/**
 * DB 固定窗口计数（批次 5：无 Redis 时的跨进程兜底）。
 *
 * 旧实现只有「Redis 计数 / 进程内数组」两档：没配 Redis 的多 worker 部署里，
 * 每个 worker 各算一份限额 → 实际限额变成 max × worker 数，成本控制形同虚设。
 * 这里用 rate_counters 表做原子自增，两个栈都能跑（不用 ON CONFLICT 这类方言语法）：
 *   1) 同窗口直接 +1；2) 窗口变了重置为 1；3) 没有记录则插入（并发冲突时回到 1）。
 */
async function dbIncr(bucket, windowStart) {
    const db = getDb();
    try {
        const bump = await db.prepare('UPDATE rate_counters SET cnt = cnt + 1 WHERE bucket = ? AND window_start = ?')
            .run(bucket, windowStart);
        if (Number(bump.changes) === 0) {
            const roll = await db.prepare('UPDATE rate_counters SET window_start = ?, cnt = 1 WHERE bucket = ? AND window_start < ?')
                .run(windowStart, bucket, windowStart);
            if (Number(roll.changes) === 0) {
                try {
                    await db.prepare('INSERT INTO rate_counters (bucket, window_start, cnt) VALUES (?, ?, 1)')
                        .run(bucket, windowStart);
                }
                catch {
                    const retry = await db.prepare('UPDATE rate_counters SET cnt = cnt + 1 WHERE bucket = ? AND window_start = ?')
                        .run(bucket, windowStart);
                    if (Number(retry.changes) === 0) {
                        const force = await db.prepare('UPDATE rate_counters SET window_start = ?, cnt = 1 WHERE bucket = ?')
                            .run(windowStart, bucket);
                        if (Number(force.changes) === 0)
                            return null;
                    }
                }
            }
        }
        const row = await db.prepare('SELECT window_start, cnt FROM rate_counters WHERE bucket = ?')
            .get(bucket);
        if (!row || Number(row.window_start) !== windowStart)
            return null;
        return Number(row.cnt);
    }
    catch {
        return null;
    }
}
/** 清理过期计数窗口（调度器周期调用，防表膨胀）。 */
export async function purgeRateCounters(olderThanWindows = 5) {
    try {
        const r = await getDb().prepare('DELETE FROM rate_counters WHERE window_start <= ?')
            .run(Math.floor(Date.now() / WINDOW_MS) - Math.max(0, olderThanWindows));
        return Number(r.changes);
    }
    catch {
        return 0;
    }
}
/**
 * 限流检查：超限抛 429，通过则计入一次。
 * 计数优先级：Redis（多节点）→ DB（多 worker，无 Redis）→ 进程内（最后兜底，至少单进程有效）。
 * 任何一层故障都静默降级，不因限流组件故障阻断正常请求。
 */
export async function checkLlmRate() {
    const max = limitPerMin();
    // 固定窗口键：按分钟取整，跨窗口自然重置
    const windowStart = Math.floor(Date.now() / WINDOW_MS);
    const bucket = `llmrl:${windowStart}`;
    const n = await cacheIncr(bucket, WINDOW_MS * 2);
    if (n !== null) {
        if (n > max)
            throw tooManyRequests(max);
        return;
    }
    const dbn = await dbIncr(bucket, windowStart);
    if (dbn !== null) {
        if (dbn > max)
            throw tooManyRequests(max);
        return;
    }
    const nowMs = Date.now();
    localCalls = localCalls.filter((t) => nowMs - t < WINDOW_MS);
    if (localCalls.length >= max)
        throw tooManyRequests(max);
    localCalls.push(nowMs);
}
/** 自检/测试用：清空进程内计数。 */
export async function resetLlmRateForTest() {
    localCalls = [];
    // 批次 5：计数已落到 DB（多 worker 共享），重置必须连 DB 一起清，否则用例之间会互相污染
    await purgeRateCounters(0);
}
