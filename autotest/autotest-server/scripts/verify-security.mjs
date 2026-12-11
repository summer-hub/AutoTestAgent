// 批次 2 自检：**鉴权边界 / 审批闸门 / 路径越界**（无设备、无 LLM；本地临时 DB + 真实 HTTP）。
//
// 守四件事：
//   1) 「回环豁免」不再被反代放大：带任何代理转发头就不认回环，一律要 API Key；
//   2) 危险操作的审批闸门集中在分发器里（批量删/批量改状态/写脚本/跑真机/删分析/开工作区），
//      且有静态审计断言"新增 DELETE 路由必须有归属"；
//   3) 审批不能自批自决、决策人不能自报、决策需要 admin；
//   4) 表格导入/导出路径限制在数据目录/工作区（不再能写任意绝对路径）。
//
// 用法：npm run build && npm run verify:security
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotest-sec-'));
process.env.AUTOTEST_DB_MODE = 'sqlite';
process.env.AUTOTEST_DATA_DIR = tmpDir;
delete process.env.AUTOTEST_MYSQL_URL;
delete process.env.AUTOTEST_ALLOW_CROSS_ORIGIN;

let fail = 0;
const check = (ok, label, extra = '') => {
  if (!ok) fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? `  ${extra}` : ''}`);
};

const { makeApiHandler, auditApprovalCoverage } = await import('../lib/api/http.js');
const { resolveListenHost, listenWarning, isLoopbackHost } = await import('../lib/services/netConfig.js');
const { setSetting } = await import('../lib/services/settings.js');
const { getDb, ensureReady } = await import('../lib/db/connection.js');
await ensureReady();

const stubLlm = async () => { throw new Error('自检桩：不应真正调用 LLM'); };
// ⚠️ 路由是在 makeApiHandler 里注册的：先调一次让路由表就绪，再做静态审计
const handler = makeApiHandler(stubLlm);
const server = http.createServer((req, res) => { void handler(req, res); });
server.on('clientError', (_e, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const BASE = `http://127.0.0.1:${port}/api/autotest`;
console.log(`— 自检服务：${BASE} —\n`);

function raw(method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      { host: '127.0.0.1', port, method, path: urlPath, agent: false, headers: { ...(payload ? { 'Content-Type': 'application/json' } : {}), ...headers } },
      (res) => {
        res.on('error', () => {});
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* 非 JSON */ }
          resolve({ status: res.statusCode, text, json });
        });
      },
    );
    req.on('socket', (s) => s.on('error', () => {}));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const bearer = (k) => ({ Authorization: `Bearer ${k}` });
const PROXY = { 'X-Forwarded-For': '203.0.113.9' };

// ---------- 1. 静态：监听默认值 / 审批覆盖审计 ----------
console.log('— 监听默认值与审批覆盖审计 —');
{
  check(resolveListenHost({}) === '127.0.0.1', '★ 默认只监听回环（不再是 0.0.0.0）', resolveListenHost({}));
  check(resolveListenHost({ AUTOTEST_HOST: '0.0.0.0' }) === '0.0.0.0', '显式 AUTOTEST_HOST 仍可对外');
  check(listenWarning('127.0.0.1', false) === null, '回环监听不告警');
  check((listenWarning('0.0.0.0', false) ?? '').includes('认证'), '★ 对外 + 认证关闭 → 启动告警', String(listenWarning('0.0.0.0', false)).slice(0, 40));
  check(isLoopbackHost('::1') && isLoopbackHost('localhost'), '回环地址识别覆盖 ::1/localhost');

  const audit = auditApprovalCoverage();
  check(audit.missing.length === 0, '★ 中央审批表与路由表一致（没有"表里有、路由没有"）', audit.missing.join(', '));
  check(audit.unclassifiedDeletes.length === 0, '★ 每条 DELETE 路由都有归属（审批表 / handler 闸门 / 明确豁免）',
    audit.unclassifiedDeletes.join(', '));
  console.log(`   受控路由 ${audit.gated.length} 条`);
}

// ---------- 2. 回环豁免：代理头一律不认 ----------
console.log('\n— 回环豁免不再被反代放大 —');
setSetting('auth.enabled', true);
setSetting('auth.allowLocalBypass', true);
setSetting('exec.autoApprove', true);
let adminKey;
let opKey;
{
  const direct = await raw('GET', '/libraries');
  check(direct.status === 200, '本机直连（无代理头）→ 回环豁免放行', `status=${direct.status}`);

  const proxied = await raw('GET', '/libraries', { headers: PROXY });
  check(proxied.status === 401, '★ 带 X-Forwarded-For 的回环请求 → 401（不认豁免）', `status=${proxied.status}`);

  const realIp = await raw('GET', '/libraries', { headers: { 'X-Real-IP': '203.0.113.9' } });
  check(realIp.status === 401, '★ 只带 X-Real-IP 同样不认豁免', `status=${realIp.status}`);

  const created = await raw('POST', '/auth/keys', { body: { name: 'sec-admin', role: 'admin' } });
  adminKey = created.json?.key;
  check(created.status === 200 && !!adminKey, '本机建 admin Key', `status=${created.status}`);

  const withKey = await raw('GET', '/libraries', { headers: { ...bearer(adminKey), ...PROXY } });
  check(withKey.status === 200, '★ 带 Key + 代理头 → 放行（Key 通道不受影响）', `status=${withKey.status}`);

  const op = await raw('POST', '/auth/keys', { body: { name: 'sec-operator', role: 'operator' } });
  opKey = op.json?.key;
  check(!!opKey, '建 operator Key');
}

// ---------- 3. 审批：不能自批自决、决策要 admin、决策人取自鉴权 ----------
console.log('\n— 审批闸门：批量危险操作不再绕过 —');
setSetting('exec.autoApprove', false);
{
  const lib = await raw('POST', '/libraries', { body: { name: 'verify-sec-lib', repoUrl: 'https://gitcode.com/ohos-verify/sec.git' } });
  const libId = lib.json?.id;
  const mk = async (caseNo) => (await raw('POST', '/cases', {
    body: { libraryId: libId, caseNo, name: `自检用例 ${caseNo}`, steps: ['打开应用', '点击「开始」'] },
  })).json?.id;
  const c1 = await mk('C-SEC-001');
  const c2 = await mk('C-SEC-002');
  check(!!libId && !!c1 && !!c2, '准备：1 个库 + 2 条用例');

  const batch = await raw('POST', '/cases/batch-delete', { body: { ids: [c1, c2] } });
  check(batch.status === 409 && /审批/.test(String(batch.json?.message ?? '')) && batch.json?.statusCode === 409,
    '★ 批量删除 → 409 进审批队列（旧实现直接删）', `status=${batch.status}`);

  const statusGate = await raw('PUT', '/cases/batch-status', { body: { ids: [c1], status: '通过' } });
  check(statusGate.status === 409, '★ 批量改状态同样进审批队列', `status=${statusGate.status}`);

  const analysesGate = await raw('DELETE', '/analyses/999999');
  check(analysesGate.status === 409, '★ 删分析结果也进审批队列（闸门先于业务 404）', `status=${analysesGate.status}`);

  const pending = await getDb().prepare(
    `SELECT id, requested_by FROM approvals WHERE kind = 'case.batch_delete' AND status = 'pending' ORDER BY id DESC LIMIT 1`,
  ).get();
  check(!!pending?.id, '审批单已入队', `id=${pending?.id} by=${pending?.requested_by}`);
  check(String(pending?.requested_by ?? '').startsWith('via:') || String(pending?.requested_by ?? '').startsWith('key#'),
    '★ requested_by 取自鉴权上下文（不是 body 自报）', String(pending?.requested_by));

  const selfDecide = await raw('POST', `/approvals/${pending.id}/decide`, { body: { decision: 'approve' } });
  check(selfDecide.status === 403, '★ 发起人自己批准 → 403（自批自决被拦）', `status=${selfDecide.status}`);

  const opDecide = await raw('POST', `/approvals/${pending.id}/decide`, { headers: bearer(opKey), body: { decision: 'approve' } });
  check(opDecide.status === 403, '★ operator 不能决策审批（需要 admin）', `status=${opDecide.status}`);

  const adminDecide = await raw('POST', `/approvals/${pending.id}/decide`, { headers: bearer(adminKey), body: { decision: 'approve' } });
  check(adminDecide.status === 200 && adminDecide.json?.status === 'approved', 'admin（另一身份）批准成功', `status=${adminDecide.status}`);
  const decided = await getDb().prepare('SELECT decided_by FROM approvals WHERE id = ?').get(pending.id);
  check(String(decided?.decided_by ?? '').startsWith('key#'), '★ decided_by 记录真实身份（不再接受 body.decidedBy）', String(decided?.decided_by));

  const retry = await raw('POST', '/cases/batch-delete', { headers: bearer(adminKey), body: { ids: [c1, c2] } });
  check(retry.status === 200 && Number(retry.json?.deleted) === 2, '批准后重试同一操作 → 放行并真的删掉', `deleted=${retry.json?.deleted}`);

  const left = await getDb().prepare('SELECT COUNT(*) AS n FROM cases WHERE id IN (?, ?)').get(c1, c2);
  check(Number(left?.n ?? 0) === 0, '用例确实被删除（闸门不是只记一条日志）');
}

// ---------- 4. 表格路径越界 ----------
console.log('\n— 表格导入/导出路径限制 —');
setSetting('exec.autoApprove', true);
{
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotest-outside-'));
  const outside = path.join(outsideDir, 'evil.xlsx');
  const bad = await raw('POST', '/libraries/export-sheet', { body: { file: outside } });
  check(bad.status === 400, '★ 导出到数据目录之外 → 400（旧实现可覆盖任意可写文件）', `status=${bad.status}`);
  check(!fs.existsSync(outside), '越界路径没有被创建');

  const good = await raw('POST', '/libraries/export-sheet', { body: { file: path.join(tmpDir, 'export-ok.xlsx') } });
  check(good.status === 200 && fs.existsSync(path.join(tmpDir, 'export-ok.xlsx')), '数据目录内导出正常', `status=${good.status}`);

  const readOutside = await raw('POST', '/libraries/sync-sheet', { body: { file: path.join(outsideDir, 'nope.xlsx') } });
  check(readOutside.status === 400, '★ 从数据目录之外读表 → 400', `status=${readOutside.status}`);
}

// ---------- 5. 知识确认的越权校验（批次 7） ----------
console.log('\n— 知识确认权限 —');
{
  // 认证已在第 2 节开启：admin/operator 两把 Key 都在
  // 带代理头 → 不享受回环免 Key 豁免，等价于"外部未认证请求"
  const noKey = await raw('POST', '/knowledge/confirm', { headers: PROXY, body: { id: 'x' } });
  check(noKey.status === 401, '未认证确认知识 → 401（经代理由外部进入）', `status=${noKey.status}`);

  const op = await raw('POST', '/knowledge/confirm', { headers: bearer(opKey), body: { id: 'x' } });
  check(op.status === 403, '★ operator 不能确认知识（人工确认是 admin 的信任决定）', `status=${op.status}`);

  const admin = await raw('POST', '/knowledge/confirm', { headers: bearer(adminKey), body: { id: 'no-such-entry' } });
  check(admin.status === 404, 'admin 可进入确认逻辑（条目不存在 → 404，而不是 403）', `status=${admin.status}`);

  // 状态接口不能直接跳到 human_confirmed（否则绕过"必须有证据"的确认闸门）
  const bypass = await raw('POST', '/knowledge/status', { headers: bearer(adminKey), body: { id: 'no-such-entry', status: 'human_confirmed' } });
  check(bypass.status === 400 && /confirm/.test(String(bypass.json?.message ?? '')),
    '★ 状态接口直接设 human_confirmed → 400（必须走带证据校验的 confirm）', `status=${bypass.status}`);

  const opStatus = await raw('POST', '/knowledge/status', { headers: bearer(opKey), body: { id: 'x', status: 'rejected' } });
  check(opStatus.status === 403, 'operator 不能改知识生命周期状态', `status=${opStatus.status}`);
}

// ---------- 6. Agent 绑定：写操作要 admin，且审计记录变更人 ----------
// 动机：绑定直接决定用例质量。谁把某个阶段从内置换成了自写 prompt，
// 必须查得到人——否则出了问题只能猜。
{
  console.log('— Agent 绑定权限与审计 —');
  const opPost = await raw('POST', '/agent/bindings', { headers: bearer(opKey), body: { stage: 'case_draft', scope: 'global', kind: 'builtin' } });
  check(opPost.status === 403, '★ operator 不能改 Agent 绑定（403）', `status=${opPost.status}`);

  const adminPost = await raw('POST', '/agent/bindings', {
    headers: bearer(adminKey),
    body: { stage: 'case_draft', scope: 'global', kind: 'builtin' },
  });
  check(adminPost.status === 200, 'admin 可以改绑定', `status=${adminPost.status}`);
  const change = adminPost.json?.lastChange;
  check(!!change, '★ 写操作返回 lastChange（谁改的）', JSON.stringify(change));
  check(String(change?.actor ?? '').startsWith('key#'), '★ lastChange.actor 是 key# 身份', String(change?.actor));

  const audit = await raw('GET', '/agent/audit?stage=case_draft', { headers: bearer(adminKey) });
  check(audit.status === 200, '审计列表可读', `status=${audit.status}`);
  const entries = Array.isArray(audit.json?.entries) ? audit.json.entries : [];
  check(entries.length >= 1, '审计里有记录', `n=${entries.length}`);
  check(String(entries[0]?.actor ?? '').startsWith('key#'), '★ 审计里的 actor 是发起变更的 key',
    `${entries[0]?.action} by ${entries[0]?.actor}`);

  const opDelete = await raw('DELETE', `/agent/bindings/${entries[0]?.id ?? 1}`, { headers: bearer(opKey) });
  check(opDelete.status === 403, 'operator 不能删绑定', `status=${opDelete.status}`);
}

server.close();server.close();
console.log(`\n${fail === 0 ? '✅' : '❌'} 失败 ${fail} 项`);
process.exit(fail === 0 ? 0 : 1);
