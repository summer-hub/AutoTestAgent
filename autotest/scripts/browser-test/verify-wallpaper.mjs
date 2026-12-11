// 壁纸 DOM 断言：用真实 Chrome 验证壁纸"真的看得见"，而不是只切了变量。
//
// 为什么值得单独跑（第一版翻过的车）：
//   · 预设切了但**看不见**——纹理写成 rgba(255,255,255,.035)，在近黑底上等于隐形，
//     变量全对、截图看着"没反应"，控制台也不会报错；
//   · 网格用普通 linear-gradient → 只在起点画一条线，铺不出网格；
//   · 写死白色 → 浅色模式看不见、主题色也不起作用。
// 所以这里断言的是**计算后的实际颜色与 alpha**，而不是"属性有没有被设置"。
import { launchChrome, connectFirstPage, sleep } from './cdp.mjs';

const PORT = 9228;
const BASE = process.argv[2] ?? 'http://127.0.0.1:3280';

let fail = 0;
const check = (ok, label, extra = '') => {
  if (!ok) fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? `  ${extra}` : ''}`);
};

/** 取 computed background-image 里的所有 alpha（color(srgb r g b / a) 形式）。 */
const ALPHA_JS = `
  const alphas = (bg) => [...String(bg).matchAll(/\\/\\s*([\\d.]+)\\)/g)].map((m) => parseFloat(m[1]));
`;
/** 取 computed background-image 里的第一个 srgb 颜色分量。 */
const RGB_JS = `
  const firstRgb = (bg) => {
    const m = String(bg).match(/color\\(srgb ([\\d.]+) ([\\d.]+) ([\\d.]+)/);
    return m ? [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3])] : null;
  };
`;

const chrome = await launchChrome(PORT);
try {
  const session = await connectFirstPage(PORT);
  await session.send('Page.enable');
  await session.send('Runtime.enable');
  const evalJs = (e) => session.evalJs(e);

  // ---------- 0. 干净起点 ----------
  await session.send('Page.navigate', { url: `${BASE}/#home` });
  await sleep(2500);
  await evalJs(`localStorage.removeItem('autotest.theme'); localStorage.removeItem('autotest.wallpaper.v1');`);
  await session.send('Page.reload');
  await sleep(2500);

  // ---------- 1. 关闭态：图层存在但不显示 ----------
  console.log('— 默认态（壁纸关闭）—');
  {
    const s = JSON.parse(await evalJs(`JSON.stringify({
      layer: !!document.getElementById('tk-wallpaper'),
      display: document.getElementById('tk-wallpaper') ? getComputedStyle(document.getElementById('tk-wallpaper')).display : null,
      attr: document.documentElement.getAttribute('data-wallpaper'),
      stored: localStorage.getItem('autotest.wallpaper.v1'),
    })`));
    check(s.layer, '壁纸图层已创建（body 下固定图层）');
    check(s.display === 'none', '关闭时图层不显示', String(s.display));
    check(!s.attr, 'html 上没有 data-wallpaper', String(s.attr));
    check(!!s.stored && JSON.parse(s.stored).on === false, '默认不开启', s.stored);
  }

  // ---------- 2. 开浮层 + 选预设 ----------
  console.log('\n— 选预设（逐个断言“真的看得见”）—');
  await evalJs(`document.querySelectorAll('.theme-btn')[1].click()`);
  await sleep(500);
  {
    const n = Number(await evalJs(`document.querySelectorAll('.wp-thumb').length`));
    check(n === 5, '浮层里有 5 个缩略图（4 预设 + 上传）', String(n));
  }

  const PRESETS = [
    { idx: 0, id: 'mountain', name: '山景', kind: 'photo' },
    { idx: 1, id: 'paper', name: '纸纹', kind: 'texture' },
    { idx: 2, id: 'grid', name: '墨格', kind: 'texture' },
    { idx: 3, id: 'dusk', name: '暮色', kind: 'glow' },
  ];

  const computed = {};
  for (const p of PRESETS) {
    await evalJs(`document.querySelectorAll('.wp-thumb')[${p.idx}].click()`);
    await sleep(500);
    const s = JSON.parse(await evalJs(`(() => {
      ${ALPHA_JS}
      const layer = document.getElementById('tk-wallpaper');
      const cs = getComputedStyle(layer, '::before');
      const root = document.documentElement;
      return JSON.stringify({
        presetAttr: root.getAttribute('data-wallpaper-preset'),
        attr: root.getAttribute('data-wallpaper'),
        display: getComputedStyle(layer).display,
        bg: cs.backgroundImage,
        opacity: cs.opacity,
        alphas: alphas(cs.backgroundImage),
        thumb: getComputedStyle(document.querySelectorAll('.wp-thumb')[${p.idx}]).backgroundImage,
      });
    })()`));
    computed[p.id] = s;
    check(s.presetAttr === p.id, `「${p.name}」→ data-wallpaper-preset=${p.id}`, String(s.presetAttr));
    check(s.attr === 'on' && s.display === 'block', `「${p.name}」图层已显示`);
    if (p.kind === 'photo') {
      check(s.bg.includes('default-mountain.jpg'), `「${p.name}」是图片背景`);
    } else {
      const maxAlpha = s.alphas.length ? Math.max(...s.alphas) : 0;
      // 隐形值回归点：<0.1 的 alpha 在近黑底上等于没有纹理
      check(maxAlpha >= 0.2, `★ 「${p.name}」纹理 alpha 足够（不是隐形值）`, `max=${maxAlpha}`);
      if (p.kind === 'texture') {
        // 回归点：普通 linear-gradient 只在起点画一条线，铺不出网格/纹理
        check(s.bg.includes('repeating-linear-gradient'), `「${p.name}」用的是 repeating 渐变（能铺满整屏）`);
      } else {
        check(s.bg.includes('radial-gradient'), `「${p.name}」用的是 radial 渐变（整屏柔光）`);
      }
      check(s.thumb.includes('gradient'), `「${p.name}」缩略图有真实预览（不是纯色块）`);
    }
  }

  // ---------- 3. 网格预设之间要真的不同 ----------
  console.log('\n— 预设之间确实不同 —');
  {
    check(computed.paper.bg !== computed.grid.bg, '纸纹与墨格的背景不同');
    check(computed.grid.bg !== computed.dusk.bg, '墨格与暮色的背景不同');
  }

  // ---------- 4. 主题色影响暮色（"颜色生效"） ----------
  console.log('\n— 主题色联动暮色 —');
  {
    await evalJs(`document.querySelectorAll('.theme-swatch')[3].click()`);   // 藕紫
    await sleep(600);
    const s = JSON.parse(await evalJs(`(() => {
      ${ALPHA_JS}
      ${RGB_JS}
      const cs = getComputedStyle(document.getElementById('tk-wallpaper'), '::before');
      return JSON.stringify({ bg: cs.backgroundImage, rgb: firstRgb(cs.backgroundImage), alphas: alphas(cs.backgroundImage) });
    })()`));
    const [r, g, b] = s.rgb ?? [0, 0, 0];
    check(b > r && b > g, '★ 暮色跟着主题色变成紫色相', `rgb=${s.rgb?.map((n) => n.toFixed(2)).join(',')}`);
    check((s.alphas.length ? Math.max(...s.alphas) : 0) >= 0.3, '暮色 alpha 足够（看得见）', `max=${Math.max(...s.alphas, 0)}`);
  }

  // ---------- 5. 深浅模式：纹理颜色要翻转 ----------
  console.log('\n— 深浅模式纹理翻转 —');
  {
    // 先在深色下取纸纹的颜色
    await evalJs(`document.querySelectorAll('.wp-thumb')[1].click()`);
    await sleep(500);
    const dark = JSON.parse(await evalJs(`(() => {
      ${RGB_JS}
      const cs = getComputedStyle(document.getElementById('tk-wallpaper'), '::before');
      return JSON.stringify({ rgb: firstRgb(cs.backgroundImage) });
    })()`));
    // 切浅色
    await evalJs(`document.querySelectorAll('.theme-btn')[0].click()`);
    await sleep(700);
    const light = JSON.parse(await evalJs(`(() => {
      ${RGB_JS}
      const cs = getComputedStyle(document.getElementById('tk-wallpaper'), '::before');
      return JSON.stringify({ rgb: firstRgb(cs.backgroundImage) });
    })()`));
    const d = dark.rgb ?? [0, 0, 0];
    const l = light.rgb ?? [1, 1, 1];
    check(d[0] > 0.7, '深色模式下纹理是浅色', `rgb=${d.map((n) => n.toFixed(2)).join(',')}`);
    check(l[0] < 0.5, '★ 浅色模式下纹理翻转为深色（不是白线看不见）', `rgb=${l.map((n) => n.toFixed(2)).join(',')}`);
  }

  // ---------- 6. 强度滑块 ----------
  console.log('\n— 强度调节 —');
  {
    await evalJs(`(() => {
      const input = document.querySelector('.wp-strength input[type=range]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, '85');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return 'ok';
    })()`);
    await sleep(500);
    const s = JSON.parse(await evalJs(`JSON.stringify({
      strength: document.documentElement.style.getPropertyValue('--tk-wp-strength'),
      opacity: getComputedStyle(document.getElementById('tk-wallpaper'), '::before').opacity,
    })`));
    check(s.strength === '0.85', '强度写入 CSS 变量', s.strength);
    check(Math.abs(parseFloat(s.opacity) - 0.85) < 0.01, '图层不透明度跟着变', s.opacity);
  }

  // ---------- 7. 持久化 + 刷新后仍在 ----------
  console.log('\n— 持久化 —');
  {
    await session.send('Page.reload');
    await sleep(2600);
    const s = JSON.parse(await evalJs(`JSON.stringify({
      attr: document.documentElement.getAttribute('data-wallpaper'),
      preset: document.documentElement.getAttribute('data-wallpaper-preset'),
      display: getComputedStyle(document.getElementById('tk-wallpaper')).display,
      stored: localStorage.getItem('autotest.wallpaper.v1'),
    })`));
    check(s.attr === 'on', '★ 刷新后壁纸仍然开启');
    check(s.display === 'block', '刷新后图层仍显示');
    check(!!s.stored && JSON.parse(s.stored).strength === 85, '强度已持久化', s.stored);
  }

  // ---------- 8. 关闭壁纸保留设置 ----------
  console.log('\n— 关闭壁纸（保留设置）—');
  {
    await evalJs(`document.querySelectorAll('.theme-btn')[1].click()`);
    await sleep(400);
    await evalJs(`document.querySelector('.wp-switch').click()`);
    await sleep(500);
    const s = JSON.parse(await evalJs(`JSON.stringify({
      attr: document.documentElement.getAttribute('data-wallpaper'),
      display: getComputedStyle(document.getElementById('tk-wallpaper')).display,
      stored: JSON.parse(localStorage.getItem('autotest.wallpaper.v1')),
    })`));
    check(!s.attr && s.display === 'none', '关闭后图层隐藏');
    check(s.stored.on === false && s.stored.strength === 85 && s.stored.preset === 'paper',
      '★ 关闭后预设/强度仍保留（与 ToolKnit 一致）', JSON.stringify(s.stored));
  }

  await session.close();
} finally {
  chrome.kill();
}

console.log(`\n${fail === 0 ? '✅ 全部通过' : `❌ ${fail} 项失败`}`);
process.exit(fail === 0 ? 0 : 1);
