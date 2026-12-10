// 监听地址与「对外暴露」告警（纯函数，便于自检；不 import 任何运行时依赖）。
//
// 背景（P0 安全修复）：旧默认是 0.0.0.0 + 认证默认关闭 —— 裸机 npm start 就等于
// 「局域网任意主机零凭据可调全部写接口」。现在默认只听回环；要对外必须显式
// AUTOTEST_HOST=0.0.0.0，并且会在启动日志里收到一条明确告警（若认证仍关闭）。

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK.has(String(host ?? '').trim().toLowerCase());
}

/** 监听地址：默认只回环；显式 AUTOTEST_HOST 才对外。 */
export function resolveListenHost(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = String(env.AUTOTEST_HOST ?? '').trim();
  return explicit || '127.0.0.1';
}

/**
 * 启动告警：对外监听且认证关闭时返回告警文案（否则 null）。
 * 用例：`AUTOTEST_HOST=0.0.0.0` 且 `auth.enabled=false` → 局域网任何人都能写。
 */
export function listenWarning(host: string, authEnabled: boolean, bypassEnabled = true): string | null {
  if (isLoopbackHost(host)) return null;
  const parts = [`[autotest] ⚠️ 正在对外监听 ${host}（不是回环地址）`];
  if (!authEnabled) parts.push('且访问认证处于关闭状态：局域网/公网内任何主机都能调用全部写接口');
  if (bypassEnabled) parts.push('「回环免 Key」对直连本机仍生效，反代场景请确保代理不透传回环 socket 或关闭 auth.allowLocalBypass');
  parts.push('建议：设置 AUTOTEST_HOST=127.0.0.1 只在本机使用，或开启访问认证并在反向代理层做来源限制');
  return parts.join('；');
}
