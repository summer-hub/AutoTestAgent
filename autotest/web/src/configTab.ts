// 「配置」页的 Tab 跳转意图（设置弹框里点「打开智能体页」用）。
//
// 为什么需要这个：配置页的 Tab 是组件内部 state，从别处跳过来要能指定初始 Tab。
// 用 hash 承载（#config/agents）会牵动路由解析；这里用一个模块级意图 + 事件：
//   · 页面还没挂载 → 挂载时 take() 拿到意图；
//   · 页面已挂载   → 事件直接切 Tab。
export type ConfigTab = 'settings' | 'prompts' | 'agents' | 'analysis';

let pending: ConfigTab | null = null;

export function setConfigTabIntent(tab: ConfigTab): void {
  pending = tab;
  try {
    window.dispatchEvent(new CustomEvent('autotest:config-tab', { detail: tab }));
  } catch { /* SSR/测试环境忽略 */ }
}

/** 取走挂载前的意图（取一次即清空）。 */
export function takeConfigTabIntent(): ConfigTab | null {
  const t = pending;
  pending = null;
  return t;
}

export function onConfigTabIntent(fn: (tab: ConfigTab) => void): () => void {
  const handler = (e: Event) => fn((e as CustomEvent<ConfigTab>).detail);
  window.addEventListener('autotest:config-tab', handler);
  return () => window.removeEventListener('autotest:config-tab', handler);
}
