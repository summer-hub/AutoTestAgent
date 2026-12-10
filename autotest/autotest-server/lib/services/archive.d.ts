/**
 * 归档 started_at < cutoff 的执行记录，返回归档条数。
 *
 * 本轮修复的两个静默丢数据点：
 *   1. 列清单与 executions 漂移（少 8 个追溯列）→ 现在按全量列搬；
 *   2. `INSERT IGNORE` + 无条件 `DELETE`：任何一行搬失败（超长/约束）都会被静默跳过，
 *      而 DELETE 照删。现在改成：先搬 → 逐行校验「待归档的 id 是否都已在归档表」→ 才删；
 *      校验不过直接抛错回滚（整个事务），宁可当夜归档失败报错，也不悄悄丢执行历史。
 */
export declare function archiveOldExecutions(months?: number): Promise<number>;
