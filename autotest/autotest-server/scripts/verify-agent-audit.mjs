// Agent 绑定变更审计自检：谁在什么时候把哪个阶段从什么改成了什么。
//
// 为什么值得单独跑：绑定直接决定用例质量，"当前生效是什么"不够，
// 出问题时要能回答"是谁、原来是什么、什么时候改的"。这条链路涉及
// 请求身份（RBAC key）、快照 diff、任务轨迹三处，任一环断了都不报错却查不到人。
//
// 覆盖：
//   ① 无鉴权：create / update / delete 三条都落审计，actor = web，快照从 null → {...} → null
//   ② diff 文案：实现/prompt/model 变化要写进 summary（不是只留一句"改了"）
//   ③ 开鉴权：写操作要求 admin（operator 403），且 actor 落成 key#N（不是 web）
//   ④ 任务轨迹：bindingTraceLine 带上「最近变更 谁 @ 时间」
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotest-agent-audit-'));
process.env.AUTOTEST_DB_MODE = 'sqlite';
process.env.AUTOTEST_DATA_DIR = tmpDir;
process.env.AUTOTEST_WORKSPACE = path.join(tmpDir, 'workspace');
delete process.env.AUTOTEST_MYSQL_URL;
delete process.env.AUTOTEST_HDC;

let fail = 0;
const check = (ok, label, extra = '') => {
  if (!ok) fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? `  ${extra}` : ''}`);
};

const { ensureReady, getDb } = await import('../lib/db/connection.js');
const AB = await import('../lib/services/agentBinding.js');
const settings = await import('../lib/services/settings.js');

await ensureReady();
const db = getDb();

// ---------- ① 无鉴权：create → update → delete ----------
console.log('— 无鉴权下的三条审计 —');
{
  await AB.upsertBinding({ stage: 'case_draft', scope: 'global', kind: 'builtin', actor: 'web' });
  let rows = await db.prepare('SELECT * FROM agent_binding_audit WHERE stage = ? ORDER BY id').all('case_draft');
  check(rows.length === 1, 'create 落一条审计', `n=${rows.length}`);
  check(rows[0]?.action === 'create', 'action=create', String(rows[0]?.action));
  check(rows[0]?.actor === 'web', '无鉴权时 actor=web', String(rows[0]?.actor));
  check(JSON.parse(String(rows[0]?.before_json)) === null, 'create 的 before 为空（原来没有绑定）');

  await AB.upsertBinding({ stage: 'case_draft', scope: 'global', kind: 'prompt', promptId: 7, model: 'deepseek-flash', actor: 'key#9' });
  rows = await db.prepare('SELECT * FROM agent_binding_audit WHERE stage = ? ORDER BY id').all('case_draft');
  check(rows.length === 2, 'update 再落一条', `n=${rows.length}`);
  const upd = rows[1];
  check(upd?.action === 'update', 'action=update', String(upd?.action));
  check(upd?.actor === 'key#9', '★ actor 记录了变更人（key#9）', String(upd?.actor));
  const before = JSON.parse(String(upd?.before_json));
  const after = JSON.parse(String(upd?.after_json));
  check(before?.kind === 'builtin' && after?.kind === 'prompt', 'before/after 快照都留了（能看到从什么改成什么）',
    `${before?.kind} → ${after?.kind}`);

  const summary = AB.diffSnapshots(before, after);
  check(summary.includes('builtin → prompt'), '★ diff 写明了实现变化', summary.slice(0, 60));
  check(summary.includes('prompt 无 → 7'), 'diff 写明了 prompt 变化', summary.slice(0, 80));
  check(summary.includes('model'), 'diff 写明了 model 变化', summary.slice(0, 100));

  const binding = await db.prepare('SELECT id FROM agent_bindings WHERE stage = ? AND scope = ?').get('case_draft', 'global');
  await AB.deleteBinding(Number(binding.id), 'key#9');
  rows = await db.prepare('SELECT * FROM agent_binding_audit WHERE stage = ? ORDER BY id').all('case_draft');
  check(rows.length === 3, 'delete 再落一条', `n=${rows.length}`);
  check(rows[2]?.action === 'delete', 'action=delete', String(rows[2]?.action));
  check(JSON.parse(String(rows[2]?.after_json)) === null, 'delete 的 after 为空');
  check(JSON.parse(String(rows[2]?.before_json))?.kind === 'prompt', 'delete 保留了删除前的快照');
}

// ---------- ② 生效绑定带上最近变更 ----------
console.log('\n— 生效绑定 / 任务轨迹带变更线索 —');
{
  await AB.upsertBinding({ stage: 'script_gen', scope: 'global', kind: 'skill', skillPath: 'skills/x/SKILL.md', actor: 'key#3' });
  const b = await AB.resolveBinding('script_gen', null);
  check(!!b.lastChange, '★ resolveBinding 返回 lastChange', JSON.stringify(b.lastChange));
  check(b.lastChange?.actor === 'key#3', 'lastChange 记的是带身份的变更人', String(b.lastChange?.actor));
  const line = AB.bindingTraceLine(b);
  check(line.includes('最近变更 key#3'), '★ 任务轨迹行里带「最近变更 谁」', line.slice(0, 120));
  check(line.includes('新建绑定'), '轨迹里写明了变更内容', line.slice(0, 160));
}

// ---------- ③ 审计列表接口用到的 listAudit ----------
console.log('\n— listAudit（页面「变更记录」用）—');
{
  const all = await AB.listAudit({ limit: 10 });
  check(all.length >= 4, '能列出审计', `n=${all.length}`);
  check(all[0].id > all[1].id, '按时间倒序（最新在前）');
  const only = await AB.listAudit({ stage: 'script_gen' });
  check(only.length === 1 && only[0].stage === 'script_gen', '按阶段过滤有效', `n=${only.length}`);
}

// ---------- ④ 开鉴权：actor 落成 key#N，operator 不能改 ----------
console.log('\n— 开鉴权后的 identity —');
{
  settings.setSetting('auth.enabled', true);
  settings.setSetting('auth.allowLocalBypass', false);

  const { createApiKey } = await import('../lib/services/auth.js');
  const admin = await createApiKey({ name: 'audit-admin', role: 'admin' });
  const operator = await createApiKey({ name: 'audit-operator', role: 'operator' });
  const adminKey = String(admin.key ?? admin.plaintext ?? admin.apiKey ?? '');
  const opKey = String(operator.key ?? operator.plaintext ?? operator.apiKey ?? '');
  check(adminKey.length > 10 && opKey.length > 10, '拿到 admin / operator 的 key');

  // 直接调服务层验证 actor 透传：路由层用 requesterOf(auth) 得到 "key#<id>"
  await AB.upsertBinding({
    stage: 'triage', scope: 'global', kind: 'builtin', actor: `key#${admin.id}`,
  });
  const rows = await db.prepare('SELECT * FROM agent_binding_audit WHERE stage = ? ORDER BY id').all('triage');
  check(rows.length === 1, '鉴权态下也能落审计');
  check(String(rows[0]?.actor).startsWith('key#'), '★ actor 是 key# 身份而不是 web', String(rows[0]?.actor));

  // 鉴权态下 operator 的写操作必须被路由层挡掉（403）—— 这条属于 HTTP 层，
  // 由 verify:security 的鉴权实例覆盖（本套件不连服务，避免依赖外部实例）。
  void adminKey;
  void opKey;
}

console.log(`\n${fail === 0 ? '✅ 全部通过' : `❌ ${fail} 项失败`}`);
process.exit(fail === 0 ? 0 : 1);
