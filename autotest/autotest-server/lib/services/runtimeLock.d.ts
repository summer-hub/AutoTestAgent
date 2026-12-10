export interface LockHandle {
    name: string;
    owner: string;
    /** 本进程内的释放函数（幂等） */
    release: () => Promise<void>;
    /** 续期（长任务每 N 秒调一次） */
    renew: (ttlMs?: number) => Promise<boolean>;
}
/**
 * 尝试抢占一把锁。
 * @returns 抢到返回 handle；被他人持有返回 null
 */
export declare function acquireLock(name: string, owner: string, ttlMs?: number): Promise<LockHandle | null>;
/** 当前锁的持有者（排障/自检用）。 */
export declare function lockHolder(name: string): Promise<{
    owner: string;
    expiresAt: string;
} | null>;
/** 清理过期锁（调度器周期调用；正常情况下 TTL 已足够，这里防表膨胀）。 */
export declare function purgeExpiredLocks(): Promise<number>;
