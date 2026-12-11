// 智能体页 DOM 断言：页面级 IA + 按库覆盖（阶段即接口）的完整闭环。
//
// 为什么值得单独跑：这块的核心承诺是"优先级 按库 > 全局 > 内置，切换即生效"。
// 光看界面像不像 DSH 没用 —— 必须真的写一条按库覆盖、看到卡片变成"已覆盖"、
// 切换视角后生效实现跟着变、再"恢复默认"回到内置。这些都是幂等可回滚的操作。
import { launchChrome, connectFirstPage, sleep } from './cdp.mjs';

const PORT = 9243;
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

  await session.send('Page.navigate', { url: `${BASE}/#config` });
  await sleep(2600);
  await evalJs(`[...document.querySelectorAll('.ws-tab')].find((t) => t.textContent.includes('智能体')).click()`);
  await sleep(1200);

  const stageCount = Number(JSON.parse(await evalJs(`(async () => {
    const r = await (await fetch('/api/autotest/agent/stages')).json();
    return JSON.stringify(r.stages.length);
  })()`)));
  const libs = JSON.parse(await evalJs(`(async () => {
    const r = await (await fetch('/api/autotest/libraries?page=1&pageSize=2')).json();
    return JSON.stringify((r.items ?? []).slice(0, 2).map((l) => ({ id: l.id, name: l.name })));
  })()`));

  // ---------- 1. 页面结构 ----------
  console.log('— 页面结构（DSH 式列表页）—');
  {
    const s = JSON.parse(await evalJs(`JSON.stringify({
      title: [...document.querySelectorAll('.page-title')].map((x) => x.textContent.trim()).pop() ?? '',
      segs: [...document.querySelectorAll('.ag-seg button')].map((b) => b.textContent.replace(/\\s+/g, ' ').trim()),
      search: !!document.querySelector('.ag-search input'),
      cards: document.querySelectorAll('.ag-card').length,
      viewSel: !!document.querySelector('.page-head-actions select'),
      firstCard: (() => {
        const c = document.querySelector('.ag-card');
        return c ? {
          title: c.querySelector('.ag-card-title')?.textContent?.trim(),
          stage: c.querySelector('.ag-stage')?.textContent?.trim(),
          io: c.querySelector('.ag-io')?.textContent?.trim().slice(0, 40),
          kind: c.querySelector('.ag-kind')?.textContent?.trim(),
        } : null;
      })(),
    })`));
    check(s.title === '智能体', '页面标题是「智能体」', s.title);
    check(s.segs.length === 3, '有分段筛选（全部/已覆盖/仅内置）', s.segs.join(' | '));
    check(s.search, '有搜索框');
    check(s.viewSel, '有「视角」库选择器');
    check(s.cards === stageCount, '★ 卡片数 = 阶段数', `${s.cards} vs ${stageCount}`);
    check(!!s.firstCard?.stage && !!s.firstCard?.io, '卡片展示了阶段标识与输入→输出', JSON.stringify(s.firstCard));
  }

  // ---------- 2. 搜索 / 筛选 ----------
  console.log('\n— 搜索与筛选 —');
  {
    await evalJs(`(() => {
      const el = document.querySelector('.ag-search input');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, '脚本');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return 'ok';
    })()`);
    await sleep(500);
    const s = JSON.parse(await evalJs(`JSON.stringify({
      cards: [...document.querySelectorAll('.ag-card')].map((c) => c.querySelector('.ag-card-title')?.textContent?.trim()),
    })`));
    check(s.cards.length > 0 && s.cards.length < stageCount, '★ 搜索能收敛结果', `${s.cards.length} 张：${s.cards.join(' / ')}`);
    await evalJs(`(() => {
      const el = document.querySelector('.ag-search input');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, '');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return 'ok';
    })()`);
    await sleep(400);
  }

  // ---------- 3. 空态（仅在没有任何覆盖时才有意义） ----------
  console.log('\n— 空态 —');
  const overridesBefore = Number(JSON.parse(await evalJs(`(async () => {
    const r = await (await fetch('/api/autotest/agent/overrides')).json();
    return JSON.stringify(r.bindings.length);
  })()`)));
  if (overridesBefore === 0) {
    await evalJs(`[...document.querySelectorAll('.ag-seg button')].find((b) => b.textContent.includes('已覆盖')).click()`);
    await sleep(600);
    const s = JSON.parse(await evalJs(`JSON.stringify({
      empty: !!document.querySelector('.ag-empty'),
      text: document.querySelector('.ag-empty')?.innerText ?? '',
      cards: document.querySelectorAll('.ag-card').length,
    })`));
    check(s.empty, '★ 无覆盖时显示空态（不是空白页）', `${s.cards} 张卡`);
    check(s.text.includes('内置智能体'), '空态说明了当前状态与下一步', s.text.replace(/\s+/g, ' ').slice(0, 60));
    await evalJs(`[...document.querySelectorAll('.ag-empty .btn')].find((b) => b.textContent.includes('看全部'))?.click()`);
    await sleep(500);
  } else {
    // 已经有覆盖（别人配过）时，空态不成立；不为了跑通测试去删用户的绑定
    console.log(`SKIP  空态（库里已有 ${overridesBefore} 条覆盖，空态不适用）`);
    await evalJs(`[...document.querySelectorAll('.ag-seg button')].find((b) => b.textContent.includes('全部')).click()`);
    await sleep(400);
  }

  // ---------- 4. 配置抽屉 ----------
  console.log('\n— 配置抽屉 —');
  {
    await evalJs(`[...document.querySelectorAll('.ag-card')][0].querySelector('.btn').click()`);
    await sleep(700);
    const s = JSON.parse(await evalJs(`JSON.stringify({
      open: !!document.querySelector('.drawer-mask.show'),
      labels: [...document.querySelectorAll('.drawer .set-label')].map((x) => x.textContent.trim()),
      scopes: [...document.querySelectorAll('.drawer select')].map((sel) => [...sel.options].map((o) => o.textContent.trim())),
    })`));
    check(s.open, '抽屉已打开');
    check(s.labels.includes('作用范围') && s.labels.includes('实现方式'), '★ 有作用范围与实现方式', s.labels.join(' / '));
    check(s.scopes[0]?.some((o) => o.includes('按库')), '★ 作用范围可选「按库」（支持按库覆盖）', s.scopes[0]?.join(' | '));
  }

  // ---------- 5. 真实写一条按库覆盖 ----------
  console.log('\n— 按库覆盖闭环 —');
  if (libs.length === 0) {
    check(false, '需要有至少 1 个库才能测按库覆盖');
  } else {
    const lib = libs[0];
    // 作用范围 → 按库
    await evalJs(`(() => {
      const sel = [...document.querySelectorAll('.drawer select')][0];
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
      setter.call(sel, 'library');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return 'ok';
    })()`);
    await sleep(500);
    // 选目标库
    await evalJs(`(() => {
      const sels = [...document.querySelectorAll('.drawer select')];
      const libSel = sels[1];
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
      setter.call(libSel, '${lib.id}');
      libSel.dispatchEvent(new Event('change', { bubbles: true }));
      return 'ok';
    })()`);
    await sleep(500);
    // 保存
    await evalJs(`[...document.querySelectorAll('.drawer .btn')].find((b) => b.textContent.includes('保存')).click()`);
    await sleep(1600);
    const after = JSON.parse(await evalJs(`(async () => {
      const ov = await (await fetch('/api/autotest/agent/overrides')).json();
      const mine = ov.bindings.filter((b) => b.scope === 'library' && b.libraryId === ${lib.id});
      const card = document.querySelector('.ag-card');
      return JSON.stringify({
        count: mine.length,
        stage: mine[0]?.stage ?? null,
        cardOver: card?.querySelector('.ag-over-libs')?.textContent?.trim() ?? '',
        segText: [...document.querySelectorAll('.ag-seg button')].map((b) => b.textContent.replace(/\\s+/g, ' ').trim()),
      });
    })()`));
    check(after.count === 1, '★ 按库覆盖真的写进后端', `count=${after.count} stage=${after.stage}`);
    check(after.cardOver.includes('1 个库覆盖'), '★ 卡片标出「N 个库覆盖」', after.cardOver);
    check(after.segText.some((t) => /已覆盖\s*1/.test(t)), '★ 分段计数同步为 1', after.segText.join(' | '));

    // 视角切到该库 → 生效实现应该来自按库绑定
    await evalJs(`(() => {
      const sel = document.querySelector('.page-head-actions select');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
      setter.call(sel, '${lib.id}');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return 'ok';
    })()`);
    await sleep(1500);
    const perspective = JSON.parse(await evalJs(`(() => {
      const first = document.querySelector('.ag-card');
      return JSON.stringify({
        source: first?.querySelector('.ag-source')?.textContent?.trim() ?? '',
        cardTitle: first?.querySelector('.ag-card-title')?.textContent?.trim() ?? '',
      });
    })()`));
    check(perspective.source.includes('按库绑定'), '★ 切到该库视角后，来源显示「按库绑定」', perspective.source);

    // 恢复默认 → 覆盖消失
    await evalJs(`(() => {
      const card = document.querySelector('.ag-card');
      card?.querySelector('.ag-restore')?.click();
      return 'ok';
    })()`);
    await sleep(1500);
    const cleaned = JSON.parse(await evalJs(`(async () => {
      const ov = await (await fetch('/api/autotest/agent/overrides')).json();
      return JSON.stringify({ left: ov.bindings.filter((b) => b.scope === 'library' && b.libraryId === ${lib.id}).length });
    })()`));
    check(cleaned.left === 0, '★ 「恢复默认」删掉了按库覆盖', `left=${cleaned.left}`);
  }

  // ---------- 6. 设置里已拆出去 + 跳转入口 ----------
  console.log('\n— 设置里已拆出智能体 —');
  {
    await evalJs(`document.querySelector('.set-trigger')?.click()`);
    await sleep(1400);
    await evalJs(`[...document.querySelectorAll('.s-navCell')].find((c) => c.textContent.includes('Agent')).click()`);
    await sleep(900);
    const s = JSON.parse(await evalJs(`JSON.stringify({
      agentCards: document.querySelectorAll('.agent-card').length,
      jump: !!document.querySelector('.set-jump'),
      jumpText: document.querySelector('.set-jump')?.textContent?.trim() ?? '',
      groups: [...document.querySelectorAll('.set-group-title')].map((x) => x.textContent.trim()),
    })`));
    check(s.agentCards === 0, '★ 设置里不再有智能体卡片（已拆出）', `${s.agentCards}`);
    check(s.jump, '有指向智能体页的入口条');
    check(!s.groups.includes('智能体'), '设置分组里没有「智能体」', s.groups.join(' / '));
    check(s.groups.includes('模型'), '平台参数仍在设置里（模型组）');

    // 点跳转 → 落到 配置 → 智能体 tab
    await evalJs(`[...document.querySelectorAll('.set-jump .btn')][0].click()`);
    await sleep(1600);
    const jumped = JSON.parse(await evalJs(`JSON.stringify({
      hash: location.hash,
      modalOpen: getComputedStyle(document.querySelector('.s-overlay')).display === 'flex',
      activeTab: [...document.querySelectorAll('.ws-tab')].find((t) => t.classList.contains('active'))?.textContent?.trim() ?? '',
    })`));
    check(jumped.hash.includes('config'), '★ 跳转到配置页', jumped.hash);
    check(!jumped.modalOpen, '设置弹框已收起');
    check(jumped.activeTab.includes('智能体'), '★ 落在「智能体」Tab 上', jumped.activeTab);
  }

  await session.close();
} finally {
  chrome.kill();
}

console.log(`\n${fail === 0 ? '✅ 全部通过' : `❌ ${fail} 项失败`}`);
process.exit(fail === 0 ? 0 : 1);
