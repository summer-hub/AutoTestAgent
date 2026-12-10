// 主题：亮/暗 + 主题色（R7）。
// 独立运行（浏览器 / Tauri 桌面端）下主题完全由本文件决定，不再有宿主同步：
//   data-theme 缺省        → 深色（平台默认观感）
//   data-theme=light|dark  → 对应字面量配色
//   data-accent=auto       → 墨色主色
//   data-accent=<预设>     → 手动选的低饱和主色（雾蓝/苔绿/藕紫/陶土/砖红）
// 持久化走 localStorage（autotest.theme）。

// ============================================================
// 主题切换（亮/暗 + 主题色）—— R7
// ------------------------------------------------------------
// styles.css 里用属性选择器落实：
//   data-theme 缺省        → 深色字面量        = 平台默认观感
//   data-theme=light|dark  → 对应字面量配色    = 显式主题
//   data-accent=auto       → 墨色主色          = 默认
//   data-accent=<预设>     → 字面量主色        = 手动选的主色
// ============================================================

export type ThemeMode = 'auto' | 'light' | 'dark';
export type ThemeAccent = 'auto' | 'blue' | 'green' | 'purple' | 'orange' | 'red';

export interface ThemeState {
  mode: ThemeMode;
  accent: ThemeAccent;
}

const THEME_STORAGE_KEY = 'autotest.theme';
const DEFAULT_THEME: ThemeState = { mode: 'auto', accent: 'auto' };

/** 主题色预设的中文名与色板（供 UI 展示；色值与 styles.css 的 data-accent 一致）。 */
export const ACCENT_PRESETS: Array<{ key: ThemeAccent; label: string; color: string }> = [
  { key: 'auto', label: '墨色（默认）', color: 'var(--pk-auto)' },
  { key: 'blue', label: '雾蓝', color: 'var(--pk-blue)' },
  { key: 'green', label: '苔绿', color: 'var(--pk-green)' },
  { key: 'purple', label: '藕紫', color: 'var(--pk-purple)' },
  { key: 'orange', label: '陶土', color: 'var(--pk-orange)' },
  { key: 'red', label: '砖红', color: 'var(--pk-red)' },
];

export const MODE_LABEL: Record<ThemeMode, string> = {
  auto: '默认（深色）', light: '浅色', dark: '深色',
};

/** 读取本地主题（坏数据/越界值一律回退默认，与 TabBar 的 loadTabs 同策略）。 */
export function loadTheme(): ThemeState {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ThemeState>;
      const mode: ThemeMode = ['auto', 'light', 'dark'].includes(String(parsed.mode))
        ? (parsed.mode as ThemeMode) : 'auto';
      const accent: ThemeAccent = ['auto', 'blue', 'green', 'purple', 'orange', 'red'].includes(String(parsed.accent))
        ? (parsed.accent as ThemeAccent) : 'auto';
      return { mode, accent };
    }
  } catch { /* 隐私模式 / 坏 JSON：忽略 */ }
  return DEFAULT_THEME;
}

/** 应用主题：写 data-* 属性（CSS 负责真正变色）+ 持久化。 */
export function applyTheme(state: ThemeState): void {
  const root = document.documentElement;
  // auto 模式不写 data-theme：走 :root 的深色字面量（平台默认观感）
  if (state.mode === 'auto') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', state.mode);
  root.setAttribute('data-accent', state.accent);
  try { localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify(state)); } catch { /* 隐私模式：忽略 */ }
}

/** 切到下一个主题色（顶栏按钮单击用；避免每次都要开浮层选色）。 */
export function nextAccent(current: ThemeAccent): ThemeAccent {
  const order: ThemeAccent[] = ['auto', 'blue', 'green', 'purple', 'orange', 'red'];
  const i = order.indexOf(current);
  return order[(i + 1) % order.length];
}

/** 浅色/深色互切（auto 视为深色——独立运行的默认观感就是深色）。 */
export function toggleMode(current: ThemeMode): ThemeMode {
  if (current === 'light') return 'dark';
  return 'light';   // auto / dark → light
}
