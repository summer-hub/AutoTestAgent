// 设置弹框 DOM 断言：版本号对齐 / 模型可编辑 / 添加模型走弹框。
//
// 为什么值得单独跑：
//   · 版本号曾经写死在前端（v0.1.0），和后端 package.json（1.0.0-rc.1）对不上，
//     纯视觉问题但会让人怀疑"装的是不是另一个版本"；
//   · 模型列表没有「编辑」入口，后端 PUT /models/:id 明明是有的 —— 功能缺在 UI；
//   · 添加模型的 5 个字段表单铺在列表下面，把整页撑得很长。
import { launchChrome, connectFirstPage, sleep } from './cdp.mjs';

const PORT = 9229;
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
  await sleep(2500);

  // ---------- 1. 版本号：前后端一致 ----------
  console.log('— 版本号 —');
  const backendVersion = String(
    JSON.parse(await evalJs(`(async () => {
      const r = await fetch('/api/autotest/health');
      return JSON.stringify(await r.json());
    })()`)).version,
  );
  check(/^\d+\.\d+\.\d+(-rc\.\d+)?$/.test(backendVersion), '后端版本号格式正常', backendVersion);

  // 打开设置弹框（真正打开才算：.s-panel 一直在 DOM 里，display 才是判据）
  await evalJs(`document.querySelector('.set-trigger')?.click()`);
  await sleep(1600);
  {
    const s = JSON.parse(await evalJs(`JSON.stringify({
      open: getComputedStyle(document.querySelector('.s-overlay')).display === 'flex',
      navFoot: document.querySelector('.s-navFoot')?.textContent?.trim() ?? '',
      sec: document.querySelector('.s-header .t')?.textContent?.trim() ?? '',
      rows: document.querySelectorAll('.s-rowCard').length,
    })`));
    check(s.open, '设置弹框已打开', s.sec);
    check(s.navFoot.includes(backendVersion), '★ 侧栏底部版本号 = 后端版本', `${s.navFoot} vs ${backendVersion}`);
    check(s.rows > 0, '模型列表已加载', `${s.rows} 条`);
  }

  // ---------- 2. 关于页版本号 ----------
  console.log('\n— 关于页 —');
  {
    // 点导航里的「关于」
    await evalJs(`(() => {
      const cells = [...document.querySelectorAll('.s-navCell')];
      const about = cells.find((c) => c.textContent.includes('关于'));
      about?.click();
      return 'ok';
    })()`);
    await sleep(600);
    const s = JSON.parse(await evalJs(`JSON.stringify({
      title: document.querySelector('.s-section .s-title')?.textContent?.trim() ?? '',
      tag: document.querySelector('.s-rowTag')?.textContent?.trim() ?? '',
      body: document.querySelector('.s-section')?.textContent ?? '',
    })`));
    check(s.title === '关于', '切到「关于」页', s.title);
    check(s.tag === `v${backendVersion}`, '★ 关于页版本号 = 后端版本', `${s.tag} vs v${backendVersion}`);
    check(!s.body.includes('v0.1.0'), '关于页不再出现旧版本号 v0.1.0');
  }

  // ---------- 3. 模型页：每条都有「编辑」 ----------
  console.log('\n— 模型列表 —');
  await evalJs(`(() => {
    const cells = [...document.querySelectorAll('.s-navCell')];
    cells.find((c) => c.textContent.includes('模型'))?.click();
    return 'ok';
  })()`);
  await sleep(900);
  {
    const s = JSON.parse(await evalJs(`JSON.stringify({
      rows: document.querySelectorAll('.s-rowCard').length,
      editBtns: [...document.querySelectorAll('.s-rowActions button')].filter((b) => b.textContent.trim() === '编辑').length,
      names: [...document.querySelectorAll('.s-rowName')].map((n) => n.textContent.trim()),
      inlineEditor: !!document.querySelector('.s-editor'),
      addBtn: [...document.querySelectorAll('button')].some((b) => b.textContent.includes('添加自定义模型')),
    })`));
    check(s.rows > 0, '模型列表有内容', `${s.rows} 条`);
    check(s.editBtns === s.rows, '★ 每条模型都有「编辑」按钮（默认模型也能编辑）', `${s.editBtns}/${s.rows}`);
    check(!s.inlineEditor, '★ 添加模型表单不再直接铺在列表下面');
    check(s.addBtn, '有「＋ 添加自定义模型」入口');
    check(s.names.includes('deepseek-flash'), '★ 种子模型已改名为 deepseek-flash', s.names.join(', '));
    check(!s.names.includes('deepseek-reasoner'), '旧的 deepseek-reasoner 已不存在');
  }

  // ---------- 4. 添加模型 → 弹框 ----------
  console.log('\n— 添加模型弹框 —');
  {
    await evalJs(`(() => {
      const b = [...document.querySelectorAll('button')].find((x) => x.textContent.includes('添加自定义模型'));
      b?.click();
      return 'ok';
    })()`);
    await sleep(700);
    const s = JSON.parse(await evalJs(`JSON.stringify({
      dialog: !!document.querySelector('.s-overlay-nested'),
      panel: !!document.querySelector('.s-panel-sm'),
      title: document.querySelector('.s-panel-sm .s-header .t')?.textContent?.trim() ?? '',
      fields: [...document.querySelectorAll('.s-panel-sm .s-field .ft')].map((x) => x.textContent.trim()),
      nameValue: document.querySelector('.s-panel-sm input')?.value ?? '',
    })`));
    check(s.dialog, '★ 点击后弹出独立弹框');
    check(s.panel, '弹框是窄面板（不是整页）');
    check(s.title.includes('添加自定义模型'), '弹框标题正确', s.title);
    check(s.fields.length === 6, '弹框里有 6 个字段', s.fields.join('/'));
    check(s.nameValue === '', '新增时表单是空的', s.nameValue);
  }

  // ---------- 5. 编辑：回填既有值 ----------
  console.log('\n— 编辑模型弹框 —');
  {
    // 先关掉添加弹框
    await evalJs(`document.querySelector('.s-panel-sm .s-header .x')?.click()`);
    await sleep(500);
    // 点第二条（deepseek-flash）的编辑
    await evalJs(`(() => {
      const cards = [...document.querySelectorAll('.s-rowCard')];
      const card = cards.find((c) => c.textContent.includes('deepseek-flash')) ?? cards[1];
      const btn = [...card.querySelectorAll('button')].find((b) => b.textContent.trim() === '编辑');
      btn?.click();
      return 'ok';
    })()`);
    await sleep(700);
    const s = JSON.parse(await evalJs(`JSON.stringify({
      title: document.querySelector('.s-panel-sm .s-header .t')?.textContent?.trim() ?? '',
      values: [...document.querySelectorAll('.s-panel-sm input, .s-panel-sm select')].map((x) => x.value),
      submitLabel: [...document.querySelectorAll('.s-panel-sm button')].map((b) => b.textContent.trim()).join('|'),
    })`));
    check(s.title.includes('编辑模型'), '标题是「编辑模型」', s.title);
    check(s.values.some((v) => v.includes('deepseek-flash')), '★ 表单回填了模型 ID', s.values.join('|'));
    check(s.values.some((v) => v.includes('api.deepseek.com')), '表单回填了 Base URL');
    check(s.submitLabel.includes('保存修改'), '按钮是「保存修改」');
  }

  // ---------- 6. 新增 + 编辑 + 清理（用临时模型，不动种子条目） ----------
  console.log('\n— 新增/编辑/清理 —');
  const TMP = `tmp-probe-${Date.now()}`;
  {
    // 6a. 新增：先关掉可能开着的编辑弹框，再点「＋ 添加自定义模型」
    await evalJs(`(() => {
      document.querySelector('.s-panel-sm .s-header .x')?.click();
      return 'ok';
    })()`);
    await sleep(500);
    await evalJs(`(() => {
      const b = [...document.querySelectorAll('button')].find((x) => x.textContent.includes('添加自定义模型'));
      b?.click();
      return 'ok';
    })()`);
    await sleep(700);
    await evalJs(`(() => {
      const dlg = document.querySelector('.s-panel-sm');
      const inputs = [...dlg.querySelectorAll('input')];
      const setVal = (el, v) => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, v);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      // 输入框顺序：名称 / API Base URL / 模型 ID / API Key
      setVal(inputs[0], '${TMP}');
      setVal(inputs[1], 'https://example.invalid/v1');
      setVal(inputs[2], '${TMP}-v1');
      return 'ok';
    })()`);
    await sleep(400);
    await evalJs(`[...document.querySelectorAll('.s-panel-sm button')].find((b) => b.textContent.includes('保存模型'))?.click()`);
    await sleep(1500);
    const created = JSON.parse(await evalJs(`(async () => {
      const list = await (await fetch('/api/autotest/models')).json();
      const m = list.find((x) => x.name === '${TMP}');
      return JSON.stringify({ found: !!m, modelId: m?.modelId ?? null, listed: document.body.textContent.includes('${TMP}') });
    })()`));
    check(created.found, '★ 新增的模型写进了后端', JSON.stringify(created));
    check(created.modelId === `${TMP}-v1`, '新增时模型 ID 正确', String(created.modelId));
    check(created.listed, '新增后出现在列表里');

    // 6b. 编辑：只改「模型 ID」字段（输入框顺序：名称 / Base URL / 模型 ID / API Key）
    await evalJs(`(() => {
      const cards = [...document.querySelectorAll('.s-rowCard')];
      const card = cards.find((c) => c.textContent.includes('${TMP}'));
      [...card.querySelectorAll('button')].find((b) => b.textContent.trim() === '编辑')?.click();
      return 'ok';
    })()`);
    await sleep(700);
    const prefill = JSON.parse(await evalJs(`JSON.stringify({
      values: [...document.querySelectorAll('.s-panel-sm input')].map((i) => i.value),
    })`));
    check(prefill.values.includes(`${TMP}-v1`), '★ 编辑时模型 ID 被回填', prefill.values.join('|'));
    await evalJs(`(() => {
      const inputs = [...document.querySelectorAll('.s-panel-sm input')];
      const mid = inputs[2];
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(mid, '${TMP}-v2');
      mid.dispatchEvent(new Event('input', { bubbles: true }));
      return 'ok';
    })()`);
    await sleep(300);
    await evalJs(`[...document.querySelectorAll('.s-panel-sm button')].find((b) => b.textContent.includes('保存修改'))?.click()`);
    await sleep(1500);
    const after = JSON.parse(await evalJs(`(async () => {
      const list = await (await fetch('/api/autotest/models')).json();
      const m = list.find((x) => x.name === '${TMP}');
      return JSON.stringify({ modelId: m?.modelId ?? null, dialogOpen: !!document.querySelector('.s-overlay-nested') });
    })()`));
    check(after.modelId === `${TMP}-v2`, '★ 编辑真的写进后端', String(after.modelId));
    check(!after.dialogOpen, '保存后弹框自动关闭');

    // 6c. 清理临时模型
    const cleaned = JSON.parse(await evalJs(`(async () => {
      const list = await (await fetch('/api/autotest/models')).json();
      const m = list.find((x) => x.name === '${TMP}');
      if (m) await fetch('/api/autotest/models/' + m.id, { method: 'DELETE' });
      const after = await (await fetch('/api/autotest/models')).json();
      return JSON.stringify({ left: after.some((x) => x.name === '${TMP}') });
    })()`));
    check(!cleaned.left, '临时模型已清理');
  }

  await session.close();
} finally {
  chrome.kill();
}

console.log(`\n${fail === 0 ? '✅ 全部通过' : `❌ ${fail} 项失败`}`);
process.exit(fail === 0 ? 0 : 1);
