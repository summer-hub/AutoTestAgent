// 集群角色（谁在跑调度类任务）。
//
// 独立成模块，避免 standalone ↔ api/http 的循环依赖：两者都只依赖这里。
// 用途：/health 暴露 primary 字段（运维能确认"到底有没有人在跑定时任务"），
// 自检也能直接断言指派逻辑。

let primary = false;

export function markPrimary(value: boolean): void {
  primary = value;
}

/** 当前进程是否承担调度类任务（定时计划 / 归档 / 设备扫描 / 僵死清理）。 */
export function isPrimaryWorker(): boolean {
  return primary;
}
