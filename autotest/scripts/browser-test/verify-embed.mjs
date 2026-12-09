// 嵌入版验证（不需要 DSH profile）：起一个假宿主 → 驱动 iframe → 断言契约。
//
// 覆盖的契约（就是嵌入包对宿主的全部依赖）：
//   1. 同源 iframe 里加载 /autotest-web/ 能渲染，且识别为嵌入布局（.app.embed、无独立侧栏）；
//   2. auto 主题跟随宿主 body 上的 --dsw-*（首帧同步）；
//   3. 宿主换皮肤（data-dsh-skin 变化）时实时跟随（MutationObserver 生效）；
//   4. 宿主只改内联 --dsw-*（不改 class/attr）也能跟随；
//   5. 平台显式选主题时压过宿主（data-theme 字面量优先于 --dsw-*）；
//   6. 切回 auto 能重新跟随；全程无 console 错误。
//
// 用法：
//   node scripts/browser-test/verify-embed.mjs                 # 自己起假宿主（默认端口 3291）
//   node scripts/browser-test/verify-embed.mjs --api http://127.0.0.1:3280 --port 3292
//   node scripts/browser-test/verify-embed.mjs --reuse         # 复用已在跑的假宿主，不自己起
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome, connectFirstPage, sleep } from './cdp.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..'); // autotest/

const args = process.argv.slice(2);
const argOf = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
};
const PORT = Number(argOf('--port', '3291'));
const API = argOf('--api', 'http://127.0.0.1:3280');
const REUSE = args.includes('--reuse');

const results = [];
const check = (ok, label, detail = '') => {
  results.push({ ok, label, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `   ${detail}` : ''}`);
};

let harness;
async function waitHttp(url, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (r.ok) return true;
    } catch {
      /* 还没起来 */
    }
    if (Date.now() > deadline) return false;
    await sleep(200);
  }
}

if (!REUSE) {
  harness = spawn(
    process.execPath,
    [join(root, 'scripts', 'preview-embed.mjs'), '--port', String(PORT), '--api', API],
    { cwd: root, stdio: 'ignore' },
  );
}

const chrome = await launchChrome(9224);
let session;
try {
  const up = await waitHttp(`http://127.0.0.1:${PORT}/`);
  if (!up) throw new Error(`假宿主没起来：http://127.0.0.1:${PORT}/（先跑 npm run build:embed）`);

  session = await connectFirstPage(9224);
  await session.send('Page.enable');
  await session.send('Runtime.enable');
  await session.send('Emulation.setDeviceMetricsOverride', { width: 1584, height: 905, deviceScaleFactor: 1, mobile: false });

  const errors = [];
  session.on('Runtime.exceptionThrown', (p) => errors.push(`exception: ${p.exceptionDetails?.text}`));
  session.on('Runtime.consoleAPICalled', (p) => {
    if (p.type === 'error') errors.push(`console.error: ${p.args?.map((a) => a.value ?? a.description).join(' ')}`);
  });

  await session.send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
  await sleep(2600);

  // 顶页里读 iframe（同源，可直接访问 contentDocument）
  const probe = () =>
    session.evalJs(`(() => {
      const f = document.getElementById('frame');
      const doc = f.contentDocument;
      const root = doc.documentElement;
      const cs = f.contentWindow.getComputedStyle(root);
      const host = getComputedStyle(document.body);
      const norm = (s) => (s || '').trim().toLowerCase();
      return JSON.stringify({
        hostBg: norm(host.getPropertyValue('--dsw-alias-bg-base')),
        frameHostBg: norm(cs.getPropertyValue('--dsw-alias-bg-base')),
        tkBg: norm(cs.getPropertyValue('--tk-bg')),
        dataTheme: root.getAttribute('data-theme'),
        appLen: (doc.getElementById('root')?.innerHTML ?? '').length,
        embed: !!doc.querySelector('.app.embed'),
        sidebar: !!doc.querySelector('.sidebar'),
        embedHostClass: doc.body.classList.contains('dsh-embed-host'),
        crumb: doc.querySelector('.embed-crumb')?.textContent?.trim().slice(0, 40) ?? '',
      });
    })()`);

  const s0 = JSON.parse(await probe());

  console.log('\n— 加载与嵌入布局 —');
  check(s0.appLen > 2000, 'iframe 里嵌入包渲染出来了', `${s0.appLen} 字符`);
  check(s0.embed, '★ 识别为嵌入布局（.app.embed）');
  check(!s0.sidebar, '嵌入态没有独立侧栏（不重复导航）');
  check(s0.embedHostClass, 'body.dsh-embed-host 已打上（透明底交给宿主）');
  check(s0.crumb.includes('工作台') || s0.crumb.includes('首页'), '紧凑面包屑已渲染', s0.crumb);

  console.log('\n— auto 主题：跟随宿主 --dsw-* —');
  check(s0.dataTheme === null, 'auto 模式不写 data-theme（干净回退给宿主）', String(s0.dataTheme));
  check(s0.frameHostBg === s0.hostBg && s0.hostBg !== '', '宿主 --dsw-bg 已同步进 iframe', `${s0.hostBg} → ${s0.frameHostBg}`);
  check(s0.tkBg === s0.hostBg, '★ --tk-bg 解析到宿主背景（皮肤真正生效）', s0.tkBg);

  console.log('\n— 宿主换皮肤：实时跟随（MutationObserver） —');
  await session.evalJs(`document.getElementById('skin-light').click(), 'ok'`);
  await sleep(1200);
  const s1 = JSON.parse(await probe());
  check(s1.hostBg !== s0.hostBg, '宿主皮肤已切成浅色', `${s0.hostBg} → ${s1.hostBg}`);
  check(s1.tkBg === s1.hostBg, '★ iframe 背景跟着宿主变了', s1.tkBg);
  check(s1.frameHostBg === s1.hostBg, '变量整体重新同步（不是只改一个值）', s1.frameHostBg);

  console.log('\n— 只改 token（不改 class/attr） —');
  await session.evalJs(`document.getElementById('token-only').click(), 'ok'`);
  await sleep(900);
  const s2 = JSON.parse(await probe());
  check(s2.tkBg === s2.hostBg && s2.hostBg !== s1.hostBg, '内联 style 改 --dsw-* 也能跟随', `${s1.hostBg} → ${s2.hostBg} → ${s2.tkBg}`);

  console.log('\n— 平台显式主题：压过宿主 —');
  await session.evalJs(`(() => {
    const f = document.getElementById('frame');
    f.contentWindow.localStorage.setItem('autotest.theme', JSON.stringify({ mode: 'light', accent: 'auto' }));
    f.contentWindow.location.reload();
    return 'ok';
  })()`);
  await sleep(2600);
  const s3 = JSON.parse(await probe());
  check(s3.dataTheme === 'light', '显式主题写入 data-theme=light', String(s3.dataTheme));
  check(s3.tkBg !== s3.hostBg, '★ 显式主题不再吃宿主背景（字面量优先）', `iframe ${s3.tkBg} vs 宿主 ${s3.hostBg}`);

  console.log('\n— 切回 auto：重新跟随 —');
  await session.evalJs(`(() => {
    const f = document.getElementById('frame');
    f.contentWindow.localStorage.setItem('autotest.theme', JSON.stringify({ mode: 'auto', accent: 'auto' }));
    f.contentWindow.location.reload();
    return 'ok';
  })()`);
  await sleep(2600);
  const s4 = JSON.parse(await probe());
  check(s4.dataTheme === null && s4.tkBg === s4.hostBg, '回到 auto 后恢复跟随宿主', `${s4.tkBg}`);

  console.log('\n— 控制台 —');
  check(errors.length === 0, '无 console 错误 / 未捕获异常', errors.slice(0, 3).join(' | '));

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${failed === 0 ? '✅' : '❌'} 出现 ${results.length} 项断言，失败 ${failed} 项`);
  if (failed > 0) process.exitCode = 1;
} finally {
  try { await session?.close(); } catch { /* ignore */ }
  chrome.kill();
  if (harness) harness.kill();
}
