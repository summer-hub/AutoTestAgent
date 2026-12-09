// 待办工作台（R8 Phase 5）DOM 断言：验证首页从"统计堆砌"变为"待办驱动"。
// 视觉层（ToolKnit 皮肤）改用 .tk-display / .tk-todo / .tk-metric，
// 断言跟着类名走——检测的是"结构还在不在"，不是"某个像素长什么样"。
import { launchChrome, connectFirstPage, sleep } from './cdp.mjs';

const PORT = 9238;
const BASE = process.argv[2] ?? 'http://127.0.0.1:3280';

let fail = 0;
const check = (ok, label, extra = '') => {
  if (!ok) fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? `  ${extra}` : ''}`);
};

const chrome = await launchChrome(PORT);
try {
  const session = await connectFirstPage(PORT);
  await session.send('Page.enable');
  await session.send('Runtime.enable');
  const evalJs = (e) => session.evalJs(e);

  await session.send('Page.navigate', { url: `${BASE}/#home` });
  await sleep(3200);

  // 1. 标题与定位
  {
    const s = JSON.parse(await evalJs(`JSON.stringify({
      title: document.querySelector('.tk-display')?.textContent ?? '',
      desc: document.querySelector('.tk-hero-sub')?.textContent ?? '',
    })`));
    check(s.title.replace(/\s/g, '') === '待办工作台', '★ 首页主标题为「待办工作台」', s.title.trim());
    check(s.desc.includes('该做什么') || s.desc.includes('待办'), '副标题说明这是待办驱动', s.desc.slice(0, 40));
  }

  // 2. 待办行（每项都是可点链接，带数量、理由与严重度）
  {
    const s = JSON.parse(await evalJs(`JSON.stringify({
      todos: [...document.querySelectorAll('.tk-todo')].map(a => ({
        text: (a.textContent ?? '').slice(0, 80),
        href: a.getAttribute('href'),
        cls: a.className,
      })),
      metrics: document.querySelectorAll('.tk-metric').length,
    })`));
    check(s.todos.length > 0, '★ 有待办行（不是空页）', `${s.todos.length} 项`);
    check(s.todos.every((t) => t.href?.startsWith('#')), '★ 每项都是 hash 跳转链接', JSON.stringify(s.todos.map((t) => t.href)));
    check(s.todos.every((t) => /high|medium|low/.test(t.cls)), '每项带严重度类名（视觉分层）');
    check(s.metrics === 4, '★ 统计指标降为副栏（4 格）', `${s.metrics} 格`);
  }

  // 3. 点击待办跳到库工作区
  {
    const first = await evalJs(`document.querySelector('.tk-todo')?.getAttribute('href') ?? ''`);
    await evalJs(`document.querySelector('.tk-todo')?.click()`);
    await sleep(2200);
    const s = JSON.parse(await evalJs(`JSON.stringify({
      hash: location.hash,
      inWorkspace: !!document.querySelector('.ws'),
    })`));
    check(first.startsWith('#workspace') || first.startsWith('#assets') || first.startsWith('#execution'),
      '待办跳转目标是四个新区之一', first);
    check(s.inWorkspace, '★ 点击待办跳到库工作区（不停留在首页）', `hash=${s.hash}`);
  }

  await session.close();
} finally {
  chrome.kill();
}

console.log(`\n${fail === 0 ? '✅ 全部通过' : `❌ ${fail} 项失败`}`);
process.exit(fail === 0 ? 0 : 1);
