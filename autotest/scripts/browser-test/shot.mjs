// 单页截图探针：改完一个页面立刻看一眼，不必跑 17 页全量 ui-walk。
// 用法：
//   node shot.mjs --page tasks --out .test-results/shots/tasks.png
//   node shot.mjs --page workspace --out lib.png --eval "document.querySelector('.ws-item').click()"
//   node shot.mjs --page workspace --theme light --eval "..." --eval "..."   （多次 --eval 按顺序执行）
//   node shot.mjs --hash workspace --theme light   （显式亮色，验证浅色主题下的发丝线）
// 说明：固定视口（不靠窗口尺寸），截图前等首屏数据回来；控制台错误会一并打印。
//   深层页面（用例/脚本/接口面…）不在 hash 路由里，靠 --eval 点进 Tab 后再截。
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { launchChrome, connectFirstPage, sleep } from './cdp.mjs';

const args = process.argv.slice(2);
const argOf = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
};
const allOf = (name) => {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1] && !args[i + 1].startsWith('--')) out.push(args[i + 1]);
  }
  return out;
};

const BASE = argOf('--base', 'http://127.0.0.1:3280');
const PAGE = argOf('--page', argOf('--hash', 'home'));
const OUT = argOf('--out', `.test-results/shots/${PAGE}.png`);
const PORT = Number(argOf('--port', '9226'));
const W = Number(argOf('--w', '1584'));
const H = Number(argOf('--h', '905'));
const THEME = argOf('--theme', '');

const chrome = await launchChrome(PORT);
let session;
const problems = [];
try {
  session = await connectFirstPage(PORT);
  await session.send('Page.enable');
  await session.send('Runtime.enable');
  await session.send('Emulation.setDeviceMetricsOverride', {
    width: W, height: H, deviceScaleFactor: 1, mobile: false,
  });
  session.on('Runtime.exceptionThrown', (p) => problems.push(`exception: ${p.exceptionDetails?.text}`));
  session.on('Runtime.consoleAPICalled', (p) => {
    if (p.type === 'error') problems.push(`console.error: ${p.args?.map((a) => a.value ?? a.description).join(' ')}`);
  });

  const url = `${BASE}/#${PAGE}`;
  const nav = await session.send('Page.navigate', { url });
  if (nav.errorText) throw new Error(`导航失败：${nav.errorText}`);
  await sleep(1200);

  // 显式主题：hash 之间是同文档跳转，改完 localStorage 必须整页重载，否则应用不会重新读主题
  if (THEME) {
    await session.evalJs(`localStorage.setItem('autotest.theme', JSON.stringify({ mode: '${THEME}', accent: 'auto' })), 'ok'`);
    await session.send('Page.reload', { ignoreCache: true });
    await sleep(1500);
  }
  await sleep(700);

  // 深层页面：按顺序执行 --eval（点 Tab / 选库），每步留出渲染时间
  const steps = allOf('--eval');
  for (const [i, js] of steps.entries()) {
    await session.evalJs(js);
    await sleep(900);
    console.log(`[shot] step ${i + 1}/${steps.length} ok`);
  }

  const state = await session.evalJs(`JSON.stringify({
    href: location.href,
    crumb: document.querySelector('.tb-crumb, .crumb')?.textContent?.trim() ?? '',
    len: (document.getElementById('root')?.innerHTML ?? '').length,
    text: (document.body.innerText || '').slice(0, 90),
  })`);
  const shot = await session.send('Page.captureScreenshot', { format: 'png' });
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, Buffer.from(shot.data, 'base64'));
  console.log(`[shot] ${PAGE} -> ${OUT}`);
  console.log(`[shot] state: ${state}`);
  console.log(problems.length ? `[shot] 问题 ${problems.length} 条：\n  ${problems.join('\n  ')}` : '[shot] 无控制台错误');
} finally {
  try { await session?.close(); } catch { /* ignore */ }
  chrome.kill();
}
