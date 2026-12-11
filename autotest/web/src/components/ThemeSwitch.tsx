import { useEffect, useRef, useState } from 'react';
import {
  ACCENT_PRESETS, MODE_LABEL, applyTheme, loadTheme, nextAccent, toggleMode,
  type ThemeAccent, type ThemeMode,
} from '../theme';
import {
  DEFAULT_WALLPAPER, WALLPAPER_PRESETS, applyWallpaper, loadWallpaper, readWallpaperFile, wallpaperImage,
  type WallpaperState,
} from '../wallpaper';
import { Icon, type IconName } from './Icon';

/**
 * 主题切换控件（顶栏）：图标按钮 + 浮层。
 *
 * 交互取舍（参考 ruoyi-vue-pro 的主题设置，但更轻）：
 *   · 单击图标 = 浅色/深色互切（最高频操作，一次点击到位）；
 *   · 浮层里可选「跟随宿主 / 浅色 / 深色」+ 6 个主题色 + 壁纸（低频但需要可发现）。
 * 为什么不只用浮层：切深浅是高频，每次开浮层多点两下不值得。
 *
 * 点击外部关闭：浮层没有 mask 层（会挡住整个顶栏），所以用 document 监听捕获。
 */
export default function ThemeSwitch() {
  const [theme, setTheme] = useState(() => loadTheme());
  const [wallpaper, setWallpaper] = useState<WallpaperState>(() => loadWallpaper());
  const [wpError, setWpError] = useState('');
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  // 挂载时应用一次（App 里也会应用，这里保证控件自身的初值一致）
  useEffect(() => { applyTheme(theme); }, [theme]);
  useEffect(() => { applyWallpaper(wallpaper); }, [wallpaper]);

  // 点击浮层外部关闭
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const update = (patch: Partial<{ mode: ThemeMode; accent: ThemeAccent }>) => {
    setTheme((prev) => {
      const next = { ...prev, ...patch };
      applyTheme(next);
      return next;
    });
  };

  const updateWallpaper = (patch: Partial<WallpaperState>) => {
    setWallpaper((prev) => {
      const next = { ...prev, ...patch };
      applyWallpaper(next);
      return next;
    });
  };

  const pickCustom = async (file: File) => {
    setWpError('');
    try {
      const src = await readWallpaperFile(file);
      updateWallpaper({ preset: 'custom', customSrc: src, on: true });
    } catch (e) {
      setWpError((e as Error).message);
    }
  };

  const icon: IconName = theme.mode === 'light' ? 'sun' : theme.mode === 'dark' ? 'moon' : 'palette';

  // 底部状态行：两个「跟随宿主」叠在一起会读成「跟随宿主 · 跟随宿主」，没有信息量。
  // 拆成「模式 + 主题色」，两者都自动时合并成一句。
  const accentLabel = ACCENT_PRESETS.find((a) => a.key === theme.accent)?.label ?? theme.accent;
  const currentLabel = theme.mode === 'auto' && theme.accent === 'auto'
    ? '完全跟随宿主'
    : theme.accent === 'auto'
      ? `${MODE_LABEL[theme.mode]} · 主题色跟随宿主`
      : `${MODE_LABEL[theme.mode]} · ${accentLabel}`;
  const wpLabel = wallpaper.on
    ? `${WALLPAPER_PRESETS.find((p) => p.id === wallpaper.preset)?.label ?? '自定义'} · ${wallpaper.strength}%`
    : '未启用';

  return (
    <div style={{ position: 'relative' }} ref={wrapRef}>
      <div className="theme-cluster">
        <button
          type="button"
          className="theme-btn"
          title={`主题：${MODE_LABEL[theme.mode]}（单击切换深浅，右键打开面板）`}
          aria-label={`主题：${MODE_LABEL[theme.mode]}`}
          onClick={() => update({ mode: toggleMode(theme.mode) })}
          onContextMenu={(e) => { e.preventDefault(); setOpen((v) => !v); }}
        ><Icon name={icon} size={15} /></button>
        <button
          type="button"
          className="theme-btn"
          title={`主题设置（模式 / 主题色 / 壁纸：${wpLabel}）`}
          aria-label="主题设置"
          onClick={() => setOpen((v) => !v)}
        ><Icon name="palette" size={15} /></button>
      </div>

      {open && (
        <div className="theme-pop" role="dialog" aria-label="主题设置">
          <div className="theme-pop-title">外观模式</div>
          <div className="theme-seg">
            {(['auto', 'light', 'dark'] as ThemeMode[]).map((m) => (
              <button key={m} type="button" className={theme.mode === m ? 'on' : ''} onClick={() => update({ mode: m })}>
                {MODE_LABEL[m]}
              </button>
            ))}
          </div>

          <div className="theme-pop-title">主题色（单击图标也可快速切换）</div>
          <div className="theme-swatches">
            {ACCENT_PRESETS.map((a) => (
              <button
                key={a.key}
                type="button"
                className={`theme-swatch ${theme.accent === a.key ? 'on' : ''}`}
                style={{ background: a.color }}
                title={a.label}
                aria-label={`主题色：${a.label}`}
                aria-pressed={theme.accent === a.key}
                onClick={() => update({ accent: a.key })}
              />
            ))}
          </div>

          <div className="theme-pop-title wp-title">
            壁纸
            <button
              type="button"
              className={`wp-switch ${wallpaper.on ? 'on' : ''}`}
              aria-pressed={wallpaper.on}
              title={wallpaper.on ? '关闭壁纸（保留设置）' : '启用壁纸'}
              onClick={() => updateWallpaper({ on: !wallpaper.on })}
            >
              <i />
            </button>
          </div>

          <div className="wp-thumbs" role="group" aria-label="壁纸预设">
            {WALLPAPER_PRESETS.map((p) => (
              <button
                key={p.id}
                type="button"
                className={`wp-thumb ${wallpaper.preset === p.id && wallpaper.on ? 'on' : ''}`}
                style={{ backgroundImage: p.thumb }}
                title={p.label}
                aria-label={`壁纸：${p.label}`}
                aria-pressed={wallpaper.preset === p.id}
                onClick={() => updateWallpaper({ preset: p.id, on: true })}
              >
                <span>{p.label}</span>
              </button>
            ))}
            <button
              type="button"
              className={`wp-thumb wp-thumb-custom ${wallpaper.preset === 'custom' && wallpaper.on ? 'on' : ''}`}
              style={wallpaper.customSrc ? { backgroundImage: `url("${wallpaper.customSrc}")` } : undefined}
              title={wallpaper.customSrc ? '更换本地图片（还可用「强度」调节）' : '上传本地图片作为壁纸'}
              aria-label="上传本地图片"
              onClick={() => fileRef.current?.click()}
            >
              <span>{wallpaper.customSrc ? '自定义' : '＋ 上传'}</span>
            </button>
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) void pickCustom(f);
              }}
            />
          </div>

          <div className={`wp-strength ${wallpaper.on ? '' : 'is-off'}`}>
            <span className="wp-strength-label">强度</span>
            <input
              type="range"
              min={20}
              max={100}
              step={1}
              value={wallpaper.strength}
              disabled={!wallpaper.on}
              aria-label="壁纸强度"
              onChange={(e) => updateWallpaper({ strength: Number(e.target.value) })}
            />
            <b>{wallpaper.strength}%</b>
          </div>
          {wpError && <div className="wp-error">{wpError}</div>}
          {wallpaper.preset === 'custom' && wallpaper.customSrc && (
            <button
              type="button"
              className="wp-clear"
              onClick={() => updateWallpaper({ preset: 'mountain', customSrc: '', on: wallpaper.on })}
            >清除自定义图片</button>
          )}
          {wallpaper.on && (
            <div className="wp-preview-note">
              预览背景：{wpLabel}（{wallpaperImage(wallpaper) ? '已应用' : '未应用'}）
            </div>
          )}
          <button type="button" className="wp-reset" onClick={() => updateWallpaper(DEFAULT_WALLPAPER)}>
            恢复默认（无壁纸）
          </button>

          <div className="theme-pop-title" style={{ marginTop: 10, marginBottom: 0 }}>
            当前：{currentLabel}
          </div>
        </div>
      )}
    </div>
  );
}

export { nextAccent };
