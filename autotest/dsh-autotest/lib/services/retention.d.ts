export declare function agentEventsRetentionDays(): number;
/**
 * 分批删除超出保留期的 agent_events。
 * 用 id 子查询而不是 `DELETE ... LIMIT`：后者在 SQLite 默认构建里不可用。
 * @returns 删除条数
 */
export declare function purgeAgentEvents(days?: number, batch?: number): Promise<number>;
