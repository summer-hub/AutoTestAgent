/** 当前缓存世代号（1 秒 memo）。读失败时沿用上次值（不因缓存元数据故障阻断请求）。 */
export declare function cacheEpoch(): Promise<number>;
/** 写操作后 bump：本进程立刻生效，其它 worker 最迟 MEMO_MS 后生效。 */
export declare function bumpCacheEpoch(): Promise<number>;
