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
export declare function acquireDeviceLease(deviceId: number | null, owner: string, ttlMs?: number): Promise<DeviceLease>;
/** 释放租约（只释放自己的，避免把别人的租约清掉）。 */
export declare function releaseDeviceLease(deviceId: number | null, owner: string): Promise<void>;
/** 按持有者释放（执行结束/异常兜底；不需要知道 deviceId）。 */
export declare function releaseDeviceLeaseByOwner(owner: string): Promise<void>;
