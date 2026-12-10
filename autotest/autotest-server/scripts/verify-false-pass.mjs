// 批次 1 自检：**测试结论可信度**（无设备、无 LLM；本地临时 DB + 真实 HTTP）。
//
// 这一套专门守本轮修的四个洞（都是"37 套全绿但结论仍不可信"的类型）：
//   1) Hypium 报告：本次没产出报告 / 报告里 0 条 testcase / tests=0 → 一律失败，
//      不再回退到上一轮报告冒充当次结果；
//   2) 断言条数用**脚本里真实的 assert 调用数**，不是"用例声明的 oracle 条数"；
//   3) 质量门槛的输入从「人手填的 cases.status」改成「executions 的真实结果 + 落库的 oracles 事实」；
//   4) 「转脚本」只剩 bindCaseScript 一个入口：没有判据的用例会被拒绝，不再偷偷标成"已绑定"。
//
// 用法：npm run build && npm run verify:false-pass
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotest-fp-'));
process.env.AUTOTEST_DB_MODE = 'sqlite';
process.env.AUTOTEST_DATA_DIR = tmpDir;
process.env.AUTOTEST_WORKSPACE_DIR = path.join(tmpDir, 'workspace');
delete process.env.AUTOTEST_MYSQL_URL;

let fail = 0;
const check = (ok, label, extra = '') => {
  if (!ok) fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? `  ${extra}` : ''}`);
};

const { parseHypiumReport } = await import('../lib/services/hypiumRunner.js');
const { countScriptAssertions } = await import('../lib/services/hypiumGen.js');
const { getDb } = await import('../lib/db/connection.js');
const { makeApiHandler } = await import('../lib/api/http.js');
const stubLlm = async () => { throw new Error('自检桩：不应真正调用 LLM'); };

const server = http.createServer((req, res) => { void makeApiHandler(stubLlm)(req, res); });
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

// ---------- 1. Hypium 报告严格性 ----------
console.log('— Hypium 报告：空的/别人的/上一轮的都不能算通过 —');
const reportDirOf = (label, xml) => {
  const d = path.join(tmpDir, 'reports-fixture', label);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'summary_report.xml'), xml, 'utf8');
  return d;
};
{
  const r1 = parseHypiumReport(reportDirOf('empty', '<testsuite tests="0" failures="0" errors="0"></testsuite>'), 'mod_a', '');
  check(r1.status === 'failed' && /没有任何 <testcase>|tests=0/.test(r1.log), '★ tests=0 且无 testcase → 失败（不再"通过 0 tests"）', r1.status);

  const r2 = parseHypiumReport(reportDirOf('no-case', '<testsuite tests="3" failures="0"></testsuite>'), 'mod_a', '');
  check(r2.status === 'failed', '有 tests 计数但一条 testcase 都没有 → 失败', r2.status);

  const r3 = parseHypiumReport(
    reportDirOf('other-module', '<testsuite tests="1" failures="0"><testcase classname="mod_b" name="mod_b" result="true"/></testsuite>'),
    'mod_a', '',
  );
  check(r3.status === 'failed' && /没有模块 mod_a/.test(r3.log), '★ 报告里是别的模块 → 失败（四方一致性）', r3.log.slice(0, 60));

  const r4 = parseHypiumReport(
    reportDirOf('pass', '<testsuite tests="1" failures="0" errors="0"><testcase classname="mod_a" name="mod_a" result="true" time="2.1"/></testsuite>'),
    'mod_a', '',
  );
  check(r4.status === 'passed' && /通过/.test(r4.log), '正常报告（本模块、0 失败）→ 通过', r4.status);

  const r5 = parseHypiumReport(
    reportDirOf('fail', '<testsuite tests="1" failures="1"><testcase classname="mod_a" name="mod_a" result="false" message="boom"/></testsuite>'),
    'mod_a', '',
  );
  check(r5.status === 'failed', '本模块 result=false → 失败', r5.status);
}

// ---------- 2. 断言条数 = 脚本里真实的 assert 调用 ----------
console.log('\n— 断言条数（oraclesChecked 的真实来源） —');
{
  const write = (name, content) => {
    const f = path.join(tmpDir, name);
    fs.writeFileSync(f, content, 'utf8');
    return f;
  };
  check(countScriptAssertions(write('no_assert.py', 'def test_x(self):\n    self.driver.click(BY.text("a"))\n')) === 0,
    '★ 没有任何断言的脚本 → 0 条（旧实现会拿"声明条数"冒充）');
  check(countScriptAssertions(write('two_assert.py', [
    'def test_x(self):',
    '    assert_control_text(self.driver, "a")',
    '    assert_text_value(self.driver, "b", op="contains", expect="c")',
  ].join('\n'))) === 2, '两条 assert_* 调用 → 2 条');
  check(countScriptAssertions(write('native_assert.py', 'def test_x(self):\n    assert 1 == 1\n')) === 1, '原生 assert 语句也计入');
  check(countScriptAssertions(path.join(tmpDir, 'not-exist.py')) === 0, '文件不存在 → 0 条（宁可判弱也不放过）');
}

// ---------- 3. 质量门槛：数据源是 executions，不是 cases.status ----------
console.log('\n— 质量门槛：真实执行结果说了算 —');
const OK_ORACLES = [{ type: 'control_text', control: '实际结果：true' }];
const db = getDb();
const insertExec = async (caseId, libraryId, status, actual) => {
  const t = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const r = await db.prepare(
    `INSERT INTO executions (case_id, library_id, status, steps, actual_json, started_at, finished_at)
     VALUES (?, ?, ?, '[]', ?, ?, ?)`,
  ).run(caseId, libraryId, status, actual, t, t);
  return r.lastInsertRowid;
};
{
  const lib = await raw('POST', '/api/autotest/libraries', {
    headers: { 'Content-Type': 'application/json' },
    body: { name: 'verify-fp-lib', repoUrl: 'https://gitcode.com/ohos-verify/fp.git' },
  });
  const libId = lib.json?.id;
  check(!!libId, '建自检库', `id=${libId}`);

  const q0 = await raw('GET', `/api/autotest/libraries/${libId}/quality`);
  check(q0.json?.applicability === 'no_cases', '★ 没有用例时 applicability=no_cases（不再宣称达标）', String(q0.json?.applicability));
  check(q0.json?.gates?.allPassed === false, '★ 没有用例时不判 allPassed', JSON.stringify(q0.json?.gates));

  const created = await raw('POST', '/api/autotest/cases', {
    headers: { 'Content-Type': 'application/json' },
    body: { libraryId: libId, caseNo: 'C-FP-001', name: '有判据的用例', steps: ['打开应用', '点击「开始」', '验证「实际结果：true」'] },
  });
  const caseId = created.json?.id;
  check(!!caseId, '建自检用例', `id=${caseId}`);

  const q1 = await raw('GET', `/api/autotest/libraries/${libId}/quality`);
  check(q1.json?.applicability === 'no_executions' && q1.json?.gates?.allPassed === false,
    '★ 没有执行记录时不判达标（no_executions）', `${q1.json?.applicability}/${q1.json?.gates?.allPassed}`);

  await db.prepare('UPDATE cases SET oracle_json = ? WHERE id = ?').run(JSON.stringify(OK_ORACLES), caseId);
  const q2 = await raw('GET', `/api/autotest/libraries/${libId}/quality`);
  check(q2.json?.withOracle === 1 && q2.json?.oracleCoverage === 100, '补上可核验判据后断言覆盖率 100%', `${q2.json?.oracleCoverage}`);

  // 3.1 通过但一条断言都没校验 → 假通过（旧实现恒 false）
  await insertExec(caseId, libId, 'passed', JSON.stringify({ result: { status: 'passed' }, oracles: { declared: 1, checked: 0, falsePass: false } }));
  const q3 = await raw('GET', `/api/autotest/libraries/${libId}/quality`);
  check(q3.json?.falsePass === 1 && q3.json?.gates?.falsePass === false, '★ 执行 passed 但断言 0 条 → 判假通过、门槛不达标',
    `falsePass=${q3.json?.falsePass}`);
  check(q3.json?.falsePassCases?.[0]?.reason?.includes('oracle'), '假通过理由指向"没有校验 oracle"', q3.json?.falsePassCases?.[0]?.reason);

  // 3.2 只有 cases.status 写着"通过"、但从未执行 → 不进假通过统计（证明不再读人工状态）
  await db.prepare("UPDATE cases SET status = '通过' WHERE id = ?").run(caseId);
  const q3b = await raw('GET', `/api/autotest/libraries/${libId}/quality`);
  check(q3b.json?.falsePass === 1, '★ 手改 cases.status 不影响门槛结论（仍按最近一次执行算）', `falsePass=${q3b.json?.falsePass}`);
  await db.prepare("UPDATE cases SET status = '未执行' WHERE id = ?").run(caseId);

  // 3.3 最近一次执行：断言 2 条 → 不是假通过、门槛达标
  await insertExec(caseId, libId, 'passed', JSON.stringify({ result: { status: 'passed' }, oracles: { declared: 1, checked: 2, falsePass: false } }));
  const q4 = await raw('GET', `/api/autotest/libraries/${libId}/quality`);
  check(q4.json?.falsePass === 0 && q4.json?.gates?.allPassed === true, '★ 最近一次执行断言已校验 → 门槛回到达标', `falsePass=${q4.json?.falsePass}`);

  // 3.4 旧数据（没有 oracles 事实）→ 单列为"无法核验"，不误判为假通过
  await insertExec(caseId, libId, 'passed', JSON.stringify({ result: { status: 'passed' } }));
  const q5 = await raw('GET', `/api/autotest/libraries/${libId}/quality`);
  check(q5.json?.falsePass === 0 && (q5.json?.unverifiablePasses?.length ?? 0) === 1,
    '★ 改造前的执行记录 → 进 unverifiablePasses，不冤判假通过', `unverifiable=${q5.json?.unverifiablePasses?.length}`);

  // ---------- 4. 「转脚本」旁路已关 ----------
  console.log('\n— 转脚本：没有判据就拒绝（不再偷偷标"已绑定"） —');
  const noOracle = await raw('POST', '/api/autotest/cases', {
    headers: { 'Content-Type': 'application/json' },
    body: { libraryId: libId, caseNo: 'C-FP-002', name: '没有判据的用例', steps: ['打开应用', '点击「开始」'] },
  });
  const noOracleId = noOracle.json?.id;
  const conv = await raw('POST', `/api/autotest/cases/${noOracleId}/script`);
  check(conv.status === 400 && /断言/.test(String(conv.json?.message ?? conv.text)),
    '★ 无判据用例转脚本 → 400 并说明"没有断言"', `status=${conv.status} ${String(conv.json?.message ?? '').slice(0, 40)}`);

  const after = await db.prepare('SELECT script_status FROM cases WHERE id = ?').get(noOracleId);
  check(after?.script_status === '未绑定', '拒绝后 script_status 仍是「未绑定」（旧实现会写成"已绑定"）', String(after?.script_status));
  const bindRow = await db.prepare('SELECT COUNT(*) AS n FROM case_script_bindings WHERE case_id = ?').get(noOracleId);
  check(Number(bindRow?.n ?? 0) === 0, '拒绝后没有留下伪造的绑定记录');

  await raw('DELETE', `/api/autotest/libraries/${libId}?force=1`);
}

server.close();
console.log(`\n${fail === 0 ? '✅' : '❌'} 失败 ${fail} 项`);
process.exit(fail === 0 ? 0 : 1);
