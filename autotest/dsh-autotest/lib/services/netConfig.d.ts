export declare function isLoopbackHost(host: string): boolean;
/** 监听地址：默认只回环；显式 AUTOTEST_HOST 才对外。 */
export declare function resolveListenHost(env?: NodeJS.ProcessEnv): string;
/**
 * 启动告警：对外监听且认证关闭时返回告警文案（否则 null）。
 * 用例：`AUTOTEST_HOST=0.0.0.0` 且 `auth.enabled=false` → 局域网任何人都能写。
 */
export declare function listenWarning(host: string, authEnabled: boolean, bypassEnabled?: boolean): string | null;
