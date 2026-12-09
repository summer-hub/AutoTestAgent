/**
 * 轻量线性图标集（ToolKnit 皮肤）
 *
 * 为什么不用 emoji 当导航图标：emoji 是彩色位图字形，字号、颜色、基线都不可控，
 * 在单色（黑/白/灰）界面上会立刻把整体质感拉花。这里用 1.5px 描边的内联 SVG，
 * 继承 currentColor，任何主题/主题色下都只剩一种线色。
 *
 * 约束：
 *   · 零依赖（不引 lucide / heroicons），一个 switch 解决，构建产物只多几百字节；
 *   · 24×24 viewBox + stroke=currentColor，尺寸由 CSS 决定，默认 16；
 *   · 新增图标必须同时给出 IconName 与 switch 分支，避免拼错名字静默渲染空白。
 */

export type IconName =
  | 'home' | 'layers' | 'box' | 'bolt' | 'sliders'
  | 'checklist' | 'calendar' | 'terminal' | 'device' | 'book'
  | 'plug' | 'settings' | 'agents' | 'prompt'
  | 'sun' | 'moon' | 'palette' | 'refresh' | 'close' | 'grid'
  | 'arrow-right' | 'arrow-up-right' | 'activity' | 'search' | 'chevron-down'
  | 'flask' | 'bug' | 'branch' | 'user-check' | 'flag' | 'chart' | 'lock';

export interface IconProps {
  name: IconName;
  /** 边长（px），默认 16 */
  size?: number;
  className?: string;
  /** 装饰性图标（旁边已有文字）默认 aria-hidden，避免读屏重复 */
  title?: string;
}

export function Icon({ name, size = 16, className, title }: IconProps) {
  const common = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    className,
    'aria-hidden': title ? undefined : true,
    role: title ? 'img' : undefined,
  };

  switch (name) {
    case 'home':
      return <svg {...common}><path d="M3 10.5 12 3l9 7.5V21H3z" /><path d="M9 21v-7h6v7" /></svg>;
    case 'layers':
      return <svg {...common}><path d="M12 3 3 8l9 5 9-5-9-5Z" /><path d="m3 13 9 5 9-5" /></svg>;
    case 'box':
      return <svg {...common}><path d="M21 8 12 3 3 8v8l9 5 9-5V8Z" /><path d="m3 8 9 5 9-5" /><path d="M12 13v8" /></svg>;
    case 'bolt':
      return <svg {...common}><path d="M13 2 4 14h7l-1 8 9-12h-7l1-8Z" /></svg>;
    case 'sliders':
      return <svg {...common}><path d="M4 7h16M4 17h16" /><circle cx="9" cy="7" r="2" /><circle cx="15" cy="17" r="2" /></svg>;
    case 'checklist':
      return <svg {...common}><path d="M10 6h10M10 12h10M10 18h10" /><path d="m4 6 1.3 1.3L8 4.6" /><path d="m4 12 1.3 1.3L8 10.6" /><path d="m4 18 1.3 1.3L8 16.6" /></svg>;
    case 'calendar':
      return <svg {...common}><path d="M4 6h16v15H4z" /><path d="M4 10h16" /><path d="M8 3v4M16 3v4" /></svg>;
    case 'terminal':
      return <svg {...common}><path d="M3 4h18v16H3z" /><path d="m7 9 3 3-3 3" /><path d="M13 15h4" /></svg>;
    case 'device':
      return <svg {...common}><path d="M7 2h10v20H7z" /><path d="M11 18h2" /></svg>;
    case 'book':
      return <svg {...common}><path d="M4 5a2 2 0 0 1 2-2h14v18H6a2 2 0 0 1-2-2V5Z" /><path d="M8 3v18" /></svg>;
    case 'plug':
      return <svg {...common}><path d="M9 2v6M15 2v6" /><path d="M6 8h12v3a6 6 0 0 1-12 0V8Z" /><path d="M12 17v5" /></svg>;
    case 'settings':
      return <svg {...common}><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M19.1 4.9 17 7M7 17l-2.1 2.1" /></svg>;
    case 'agents':
      return <svg {...common}><rect x="7" y="7" width="10" height="10" rx="1" /><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2" /></svg>;
    case 'prompt':
      return <svg {...common}><path d="M4 5h16v11H8l-4 4V5Z" /><path d="M8 9h8M8 12h5" /></svg>;
    case 'sun':
      return <svg {...common}><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4" /></svg>;
    case 'moon':
      return <svg {...common}><path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5Z" /></svg>;
    case 'palette':
      return <svg {...common}><path d="M12 3a9 9 0 1 0 0 18h1.5a1.8 1.8 0 0 0 0-3.6H12a2.4 2.4 0 0 1 0-4.8h3.5A4.5 4.5 0 0 0 20 8.1 6.2 6.2 0 0 0 12 3Z" /><circle cx="8.5" cy="9" r="1" /><circle cx="8.5" cy="14" r="1" /></svg>;
    case 'refresh':
      return <svg {...common}><path d="M20 12a8 8 0 1 1-2.6-5.9" /><path d="M20 4v5h-5" /></svg>;
    case 'close':
      return <svg {...common}><path d="m6 6 12 12M18 6 6 18" /></svg>;
    case 'grid':
      return <svg {...common}><path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z" /></svg>;
    case 'arrow-right':
      return <svg {...common}><path d="M4 12h15" /><path d="m13 6 6 6-6 6" /></svg>;
    case 'arrow-up-right':
      return <svg {...common}><path d="M7 17 17 7" /><path d="M8 7h9v9" /></svg>;
    case 'activity':
      return <svg {...common}><path d="m3 12 4-7 5 14 4-7h5" /></svg>;
    case 'search':
      return <svg {...common}><circle cx="11" cy="11" r="7" /><path d="m20 20-4.3-4.3" /></svg>;
    case 'chevron-down':
      return <svg {...common}><path d="m6 9 6 6 6-6" /></svg>;
    case 'flask':
      return <svg {...common}><path d="M9 3h6M10 3v6l-5.2 9.3A2 2 0 0 0 6.6 21h10.8a2 2 0 0 0 1.8-2.7L14 9V3" /><path d="M7.4 15h9.2" /></svg>;
    case 'bug':
      return <svg {...common}><rect x="8" y="7" width="8" height="12" rx="4" /><path d="M8 11H4M20 11h-4M8 16H4M20 16h-4M9.5 5 12 7l2.5-2" /></svg>;
    case 'branch':
      return <svg {...common}><circle cx="6" cy="6" r="2.5" /><circle cx="6" cy="18" r="2.5" /><circle cx="18" cy="8" r="2.5" /><path d="M6 8.5v7M8.5 6h4A5.5 5.5 0 0 1 18 11.5v0" /></svg>;
    case 'user-check':
      return <svg {...common}><circle cx="9" cy="8" r="3.5" /><path d="M3 20a6 6 0 0 1 12 0" /><path d="m16 16 2 2 4-4" /></svg>;
    case 'flag':
      return <svg {...common}><path d="M5 21V4" /><path d="M5 4h11l-1.6 4L16 12H5" /></svg>;
    case 'chart':
      return <svg {...common}><path d="M4 20h16" /><path d="M7 20v-6M12 20V8M17 20v-9" /></svg>;
    case 'lock':
      return <svg {...common}><rect x="4.5" y="10" width="15" height="11" rx="2" /><path d="M8 10V7a4 4 0 0 1 8 0v3" /></svg>;
    default:
      return null;
  }
}

export default Icon;
