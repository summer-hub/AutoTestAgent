/** 清理过期计数窗口（调度器周期调用，防表膨胀）。 */
export declare function purgeRateCounters(olderThanWindows?: number): Promise<number>;
/**
 * 限流检查：超限抛 429，通过则计入一次。
 * 计数优先级：Redis（多节点）→ DB（多 worker，无 Redis）→ 进程内（最后兜底，至少单进程有效）。
 * 任何一层故障都静默降级，不因限流组件故障阻断正常请求。
 */
export declare function checkLlmRate(): Promise<void>;
/** 自检/测试用：清空进程内计数。 */
export declare function resetLlmRateForTest(): Promise<void>;
