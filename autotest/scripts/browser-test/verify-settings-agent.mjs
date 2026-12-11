// 设置「Agent 与任务」DOM 断言：验证按 DSH 风格重做后的结构真的成立。
//
// 为什么值得单独跑（旧版的问题就是"看着业余"）：
//   · 每行把 DB key（agent.maxCasesPerTask）当说明显示 —— 内部实现细节漏给用户；
//   · 字段左右分栏、无单位无范围、布尔项用「开启/关闭」下拉；
//   · 默认模型是自由文本框（手打 model id），而模型列表就在隔壁；
//   · 保存是整页一次性，没有"有改动未保存"的提示。
// 这里断言的是**结构与语义**（分组/说明/控件类型/脏状态），不是像素。
import { launchChrome, connectFirstPage, sleep } from './cdp.mjs';

const PORT = 9242;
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

  const promptsCount = Number(
    JSON.parse(await evalJs(`(async () => {
      const list = await (await fetch('/api/autotest/prompts')).json();
      return JSON.stringify(list.filter((p) => p.builtin).length);
    })()`)),
  );
  const modelsCount = Number(
    JSON.parse(await evalJs(`(async () => {
      const list = await (await fetch('/api/autotest/models')).json();
      return JSON.stringify(list.length);
    })()`)),
  );

  // 打开设置 → Agent 与任务
  await evalJs(`document.querySelector('.set-trigger')?.click()`);
  await sleep(1400);
  await evalJs(`[...document.querySelectorAll('.s-navCell')].find((c) => c.textContent.includes('Agent')).click()`);
  await sleep(1000);

  // ---------- 1. 分组结构 ----------
  console.log('— 分组结构（DSH 的"一组=一个能力面"）—');
  {
    const s = JSON.parse(await evalJs(`JSON.stringify({
      open: getComputedStyle(document.querySelector('.s-overlay')).display === 'flex',
      groups: [...document.querySelectorAll('.set-group-title')].map((x) => x.textContent.trim()),
      intro: document.querySelector('.set-section > .s-intro')?.textContent?.trim() ?? '',
    })`));
    check(s.open, '设置弹框已打开');
    check(s.groups.length >= 4, '★ 分区被拆成多个能力组（不是一长串字段）', String(s.groups.length));
    check(s.groups.includes('智能体'), '有「智能体」组', s.groups.join(' / '));
    check(s.groups.includes('模型'), '有「模型」组');
    check(s.groups.includes('任务规模'), '有「任务规模」组');
    check(s.groups.includes('LLM 行为'), '有「LLM 行为」组');
    check(s.intro.length > 20, '分区顶部有一句话说明', s.intro.slice(0, 40));
  }

  // ---------- 2. 不再把 DB key 当文案 ----------
  console.log('\n— 不再暴露 DB key —');
  {
    const s = JSON.parse(await evalJs(`JSON.stringify({
      text: document.querySelector('.set-section')?.innerText ?? '',
      keys: ['agent.maxCasesPerTask', 'agent.maxTokensPerTask', 'exec.llmTemperature', 'exec.llmTimeoutMs', 'agent.defaultModel']
        .filter((k) => (document.querySelector('.set-section')?.innerText ?? '').includes(k)),
    })`));
    check(s.keys.length === 0, '★ 页面上不再出现 settings 的原始 key', s.keys.join(','));
  }

  // ---------- 3. 字段排版与说明 ----------
  console.log('\n— 字段：标签在上 + 输入通栏 + 说明在下 —');
  {
    const s = JSON.parse(await evalJs(`JSON.stringify((() => {
      const fields = [...document.querySelectorAll('.set-field')];
      const withHint = fields.filter((f) => (f.querySelector('.set-hint')?.textContent ?? '').trim().length > 8);
      const withLabel = fields.filter((f) => (f.querySelector('.set-label')?.textContent ?? '').trim().length > 0);
      const widths = fields.map((f) => {
        const inp = f.querySelector('input, select, .set-switch');
        return inp ? Math.round(inp.getBoundingClientRect().width) : 0;
      });
      return {
        total: fields.length,
        withHint: withHint.length,
        withLabel: withLabel.length,
        maxWidth: Math.max(...widths, 0),
      };
    })())`));
    check(s.total >= 8, '字段数量比旧版更多（暴露了真实可配项）', String(s.total));
    check(s.withHint === s.total, '★ 每个字段都有说明（讲影响，不是讲 key）', `${s.withHint}/${s.total}`);
    check(s.withLabel === s.total, '每个字段都有标签');
    check(s.maxWidth >= 200, '输入是通栏宽度（不是窄窄的 140px）', `${s.maxWidth}px`);
  }

  // ---------- 4. 控件类型 ----------
  console.log('\n— 控件类型对齐 DSH —');
  {
    const s = JSON.parse(await evalJs(`JSON.stringify({
      switches: document.querySelectorAll('.set-switch[role="switch"]').length,
      modelSelect: (() => {
        const sel = [...document.querySelectorAll('.set-field select')].find((x) => x.id === 'set-agent.defaultModel');
        return sel ? { options: [...sel.options].map((o) => o.textContent.trim()), value: sel.value } : null;
      })(),
      range: !!document.querySelector('input[type="range"]#set-exec\\\\.llmTemperature') || !!document.querySelector('.set-field input[type=range]'),
      legacyBoolSelect: [...document.querySelectorAll('.set-field select')].some((s2) => s2.id !== 'set-agent.defaultModel' && s2.options.length === 2 && s2.options[0].textContent.includes('开启')),
    })`));
    check(s.switches >= 1, '★ 布尔项用开关（不是"开启/关闭"下拉）', String(s.switches));
    check(!s.legacyBoolSelect, '没有残留的开启/关闭下拉');
    check(!!s.modelSelect, '★ 默认模型是下拉选择');
    if (s.modelSelect) {
      check(s.modelSelect.options.length === modelsCount + 1, '下拉选项 = 已配置模型 + "未指定"', `${s.modelSelect.options.length} vs ${modelsCount + 1}`);
      check(s.modelSelect.options.slice(1).some((o) => o.includes('deepseek')), '选项来自真实模型列表', s.modelSelect.options.join(' | ').slice(0, 80));
    }
    check(s.range, '温度是滑块（0-1 范围可视化）');
  }

  // ---------- 5. 智能体卡片 ----------
  console.log('\n— 智能体卡片 —');
  {
    const s = JSON.parse(await evalJs(`JSON.stringify((() => {
      const cards = [...document.querySelectorAll('.agent-card')];
      return {
        count: cards.length,
        names: cards.map((c) => c.querySelector('.agent-card-name')?.textContent?.trim()),
        roles: cards.map((c) => c.querySelector('.agent-card-role')?.textContent?.trim()),
        descLens: cards.map((c) => (c.querySelector('.agent-card-desc')?.textContent ?? '').trim().length),
        chips: cards.map((c) => (c.querySelector('.agent-chip')?.textContent ?? '').trim()),
      };
    })())`));
    check(s.count === promptsCount, '★ 卡片数 = 内置智能体数', `${s.count} vs ${promptsCount}`);
    check(s.names.every(Boolean), '每张卡都有名称', s.names.slice(0, 3).join(' / '));
    check(s.roles.every(Boolean), '每张卡都有角色', s.roles.slice(0, 3).join(' / '));
    check(Math.max(...s.descLens) <= 60, '★ 摘要是一句话（不把整段提示词糊在卡片上）', `max=${Math.max(...s.descLens)}`);
  }

  // ---------- 6. 查看提示词弹层 ----------
  console.log('\n— 查看提示词 —');
  {
    await evalJs(`[...document.querySelectorAll('.agent-card .s-btn')].find((b) => b.textContent.includes('查看提示词')).click()`);
    await sleep(700);
    const s = JSON.parse(await evalJs(`JSON.stringify({
      dialog: !!document.querySelector('.s-overlay-nested'),
      title: document.querySelector('.s-overlay-nested .s-header .t')?.textContent?.trim() ?? '',
      len: document.querySelector('.agent-prompt')?.textContent?.length ?? 0,
      chips: [...document.querySelectorAll('.s-overlay-nested .s-rowTag')].map((x) => x.textContent.trim()),
    })`));
    check(s.dialog, '弹层已打开');
    check(s.len > 200, '★ 弹层里是完整提示词（不是截断版）', `${s.len} 字`);
    check(s.chips.some((c) => c.includes('内置')), '标了「内置」');
    await evalJs(`document.querySelector('.s-overlay-nested .s-header .x').click()`);
    await sleep(500);
  }

  // ---------- 7. 脏状态 + 保存 + 恢复默认 ----------
  console.log('\n— 保存条与脏状态 —');
  {
    const before = JSON.parse(await evalJs(`JSON.stringify({
      dirty: document.querySelector('.set-dirty')?.textContent?.trim(),
      saveDisabled: [...document.querySelectorAll('.set-savebar .s-btn')].find((b) => b.textContent.trim() === '保存')?.disabled,
    })`));
    check(before.dirty.includes('全部已保存'), '初始显示「全部已保存」', before.dirty);
    check(before.saveDisabled === true, '无改动时保存按钮禁用');

    // 改一项：单任务用例上限 +1
    await evalJs(`(() => {
      const el = document.getElementById('set-agent.maxCasesPerTask');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, String(Number(el.value) + 1));
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return 'ok';
    })()`);
    await sleep(500);
    const after = JSON.parse(await evalJs(`JSON.stringify({
      dirty: document.querySelector('.set-dirty')?.textContent?.trim(),
      saveDisabled: [...document.querySelectorAll('.set-savebar .s-btn')].find((b) => b.textContent.trim() === '保存')?.disabled,
    })`));
    check(after.dirty.includes('1 项'), '★ 改动后提示「有 1 项改动未保存」', after.dirty);
    check(after.saveDisabled === false, '有改动时保存按钮可用');

    // 恢复默认：值回到 20
    await evalJs(`[...document.querySelectorAll('.set-savebar .s-btn')].find((b) => b.textContent.includes('恢复默认')).click()`);
    await sleep(500);
    const reset = JSON.parse(await evalJs(`JSON.stringify({
      value: document.getElementById('set-agent.maxCasesPerTask')?.value,
      notice: document.querySelector('.s-notice')?.textContent?.trim() ?? '',
    })`));
    check(reset.value === '20', '★ 恢复默认把值改回服务端默认 20', String(reset.value));
    check(reset.notice.includes('保存'), '提示需要点保存才生效', reset.notice.slice(0, 30));
  }

  await session.close();
} finally {
  chrome.kill();
}

console.log(`\n${fail === 0 ? '✅ 全部通过' : `❌ ${fail} 项失败`}`);
process.exit(fail === 0 ? 0 : 1);
