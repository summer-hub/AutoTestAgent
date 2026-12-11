// 壁纸系统（对齐 toolknit-desktop 的「自定义背景」能力，按 AutoTest 的壳简化）。
//
// ToolKnit 原版是完整主题运行时：壁纸开关 + 预设/本地上传 + 深浅主题通用 + 文字对比度自适应。
// AutoTest 这次只移植设计语言，没带背景子系统；这里补一套等价但更轻的实现：
//   · 四个内置预设（山景图 / 纸纹 / 墨格 / 暮色）+ 本地上传图片（自动缩放压缩后存 localStorage）
//   · 深浅色都可开；「强度」控制壁纸层不透明度（越低越接近纯色底，保证可读性）
//   · 通过 <html data-wallpaper> + CSS 变量驱动，背景层是 body 下的一张固定图层
//
// 预设颜色的关键约定（第一版踩过的坑）：
//   渐变里**不能写死 rgba(255,255,255,...)**——深色底上白线要 0.03 的 alpha 才看得见，
//   等于隐形；而且写死白色后主题色/浅色模式完全不起作用。
//   现在一律用 color-mix(in srgb, var(--tk-ink) N%, transparent)：
//     · --tk-ink 随深浅模式翻转 → 浅色模式是深线、深色模式是浅线，两边都看得见；
//     · 自定义属性在 :root 上按「计算值」解析 var()，主题一变就重算，不用重设壁纸。
import type { WallpaperPresetId } from './wallpaperTypes';

export type { WallpaperPresetId };

// 持久化：localStorage autotest.wallpaper.v1（纯前端，不上传服务端）。
const WALLPAPER_STORAGE_KEY = 'autotest.wallpaper.v1';

export interface WallpaperState {
  on: boolean;
  preset: WallpaperPresetId;
  /** 自定义图片的 dataURL（仅 preset==='custom' 时有意义） */
  customSrc: string;
  /** 壁纸强度 0..100（100 = 完全不透明；建议 45–75） */
  strength: number;
}

export const DEFAULT_WALLPAPER: WallpaperState = { on: false, preset: 'mountain', customSrc: '', strength: 52 };

export interface WallpaperPreset {
  id: WallpaperPresetId;
  label: string;
  /** 背景层用的 background-image（整屏构图） */
  image: string;
  /** 缩略图用的 background-image（小尺寸构图，缩略图框只有 ~50px） */
  thumb: string;
  /** 是否为照片类（照片需要更重的压暗遮罩） */
  photo?: boolean;
}

/**
 * 内置预设。
 *   山景 = ToolKnit 默认壁纸；纸纹/墨格 = 纸面与网格纹理；暮色 = 跟随主题色的柔光。
 *   纹理类一律用 --tk-ink 混色（深浅模式自适应），暮色用 --accent（主题色切换立刻可见）。
 */
export const WALLPAPER_PRESETS: WallpaperPreset[] = [
  {
    id: 'mountain',
    label: '山景',
    image: 'url("/wallpapers/default-mountain.jpg")',
    thumb: 'url("/wallpapers/default-mountain.jpg")',
    photo: true,
  },
  {
    id: 'paper',
    label: '纸纹',
    image:
      'repeating-linear-gradient(0deg, color-mix(in srgb, var(--tk-ink) 22%, transparent) 0 1px, transparent 1px 4px),' +
      'repeating-linear-gradient(90deg, color-mix(in srgb, var(--tk-ink) 16%, transparent) 0 1px, transparent 1px 5px)',
    thumb:
      'repeating-linear-gradient(0deg, color-mix(in srgb, var(--tk-ink) 40%, transparent) 0 1px, transparent 1px 4px),' +
      'repeating-linear-gradient(90deg, color-mix(in srgb, var(--tk-ink) 30%, transparent) 0 1px, transparent 1px 5px)',
  },
  {
    id: 'grid',
    label: '墨格',
    // 必须用 repeating-linear-gradient：普通 linear-gradient 只在起点画一条线，铺不出网格
    image:
      'repeating-linear-gradient(0deg, color-mix(in srgb, var(--tk-ink) 26%, transparent) 0 1px, transparent 1px 32px),' +
      'repeating-linear-gradient(90deg, color-mix(in srgb, var(--tk-ink) 26%, transparent) 0 1px, transparent 1px 32px)',
    thumb:
      'repeating-linear-gradient(0deg, color-mix(in srgb, var(--tk-ink) 46%, transparent) 0 1px, transparent 1px 9px),' +
      'repeating-linear-gradient(90deg, color-mix(in srgb, var(--tk-ink) 46%, transparent) 0 1px, transparent 1px 9px)',
  },
  {
    id: 'dusk',
    label: '暮色',
    image:
      'radial-gradient(120% 85% at 10% 0%, color-mix(in srgb, var(--accent) 65%, transparent), transparent 60%),' +
      'radial-gradient(100% 75% at 92% 96%, color-mix(in srgb, var(--accent) 42%, transparent), transparent 62%)',
    thumb:
      'radial-gradient(72% 72% at 22% 16%, color-mix(in srgb, var(--accent) 95%, transparent), transparent 72%),' +
      'radial-gradient(72% 72% at 84% 88%, color-mix(in srgb, var(--accent) 60%, transparent), transparent 72%)',
  },
];

const PRESET_IDS: WallpaperPresetId[] = ['mountain', 'paper', 'grid', 'dusk', 'custom'];

/** 读取本地壁纸（坏数据/越界值一律回退默认）。 */
export function loadWallpaper(): WallpaperState {
  try {
    const raw = localStorage.getItem(WALLPAPER_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_WALLPAPER };
    const p = JSON.parse(raw) as Partial<WallpaperState>;
    const preset = PRESET_IDS.includes(p.preset as WallpaperPresetId) ? (p.preset as WallpaperPresetId) : 'mountain';
    const strength = Number(p.strength);
    const customSrc = typeof p.customSrc === 'string' && p.customSrc.startsWith('data:image/') ? p.customSrc : '';
    return {
      on: p.on === true,
      preset: preset === 'custom' && !customSrc ? 'mountain' : preset,
      customSrc,
      strength: Number.isFinite(strength) ? Math.min(100, Math.max(0, Math.round(strength))) : DEFAULT_WALLPAPER.strength,
    };
  } catch {
    return { ...DEFAULT_WALLPAPER };
  }
}

/** 当前状态对应的 CSS background-image（自定义优先，缺图回退山景）。 */
export function wallpaperImage(state: WallpaperState): string {
  if (state.preset === 'custom') {
    return state.customSrc ? `url("${state.customSrc}")` : WALLPAPER_PRESETS[0].image;
  }
  return WALLPAPER_PRESETS.find((p) => p.id === state.preset)?.image ?? WALLPAPER_PRESETS[0].image;
}

/** 预设查找（外部按 id 取缩略图/文案）。 */
export function presetById(id: WallpaperPresetId): WallpaperPreset | undefined {
  return WALLPAPER_PRESETS.find((p) => p.id === id);
}

/** 确保 body 下有且只有一张壁纸图层（z-index 在 #root 之下）。 */
function ensureLayer(): HTMLElement {
  let el = document.getElementById('tk-wallpaper');
  if (!el) {
    el = document.createElement('div');
    el.id = 'tk-wallpaper';
    el.setAttribute('aria-hidden', 'true');
    document.body.insertBefore(el, document.body.firstChild);
  }
  return el;
}

/**
 * 应用壁纸：写 html 属性 + CSS 变量 + 更新图层 + 持久化。
 * 关闭时仍保留预设/强度设置（与 ToolKnit「关闭后保留背景设置」一致）。
 */
export function applyWallpaper(state: WallpaperState): void {
  const root = document.documentElement;
  const layer = ensureLayer();
  const image = wallpaperImage(state);
  if (state.on) {
    root.setAttribute('data-wallpaper', 'on');
    root.setAttribute('data-wallpaper-preset', state.preset);
  } else {
    root.removeAttribute('data-wallpaper');
    root.removeAttribute('data-wallpaper-preset');
  }
  root.style.setProperty('--tk-wp-image', image);
  root.style.setProperty('--tk-wp-strength', String(Math.min(1, Math.max(0, state.strength / 100))));
  layer.dataset.preset = state.preset;
  try {
    localStorage.setItem(WALLPAPER_STORAGE_KEY, JSON.stringify(state));
  } catch { /* 隐私模式：忽略 */ }
}

/**
 * 本地图片 → 压缩后的 dataURL（长边 ≤ 1920，JPEG 0.82）。
 * 直接存原图会撑爆 localStorage（常见手机照片 3–8 MB），这里在浏览器里先缩一次。
 */
export function readWallpaperFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!file.type.startsWith('image/')) {
      reject(new Error('请选择图片文件（jpg / png / webp）'));
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      reject(new Error('图片过大（>20 MB），请先压缩后再上传'));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('解码图片失败（可能不是有效图片）'));
      img.onload = () => {
        const MAX = 1920;
        const scale = Math.min(1, MAX / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) { reject(new Error('当前浏览器不支持图片处理')); return; }
        ctx.drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
        if (dataUrl.length > 6 * 1024 * 1024) {
          reject(new Error('压缩后仍然过大，请换一张尺寸更小的图片'));
          return;
        }
        resolve(dataUrl);
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}
