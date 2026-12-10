// 批次 4 自检：进程模型（调度角色可被指派 / 超时能杀掉整棵进程树）。
//
// 背景：
//   1) 旧实现用 `cluster.worker.id === 1` 判断"谁跑定时任务"。worker 1 崩溃后集群用新 id 重启，
//      再没有进程满足条件 —— 定时计划/归档/设备扫描/僵死清理永久停摆，且日志里看不出来。
//      现在由主进程指派，并且 /health 暴露 primary 供运维与自检断言。
//   2) 超时只 kill 直接子进程，Windows 上 python/hvigorw 拉起的 hdc 等成为孤儿，
//      继续占着真机，导致"超时之后的所有执行都连不上设备"。
//
// 用法：npm run build && npm run verify:async
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotest-async-'));
process.env.AUTOTEST_DB_MODE = 'sqlite';
process.env.AUTOTEST_DATA_DIR = tmpDir;
delete process.env.AUTOTEST_MYSQL_URL;

let fail = 0;
const check = (ok, label, extra = '') => {
  if (!ok) fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? `  ${extra}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { makeApiHandler } = await import('../lib/api/http.js');
const { markPrimary } = await import('../lib/services/roles.js');
const { killProcessTree } = await import('../lib/services/hypiumRunner.js');
const { acquireDeviceLease, releaseDeviceLeaseByOwner } = await import('../lib/services/deviceLease.js');
const { ensureReady, getDb, now } = await import('../lib/db/connection.js');
await ensureReady();
const db = getDb();

const handler = makeApiHandler(async () => { throw new Error('自检桩：不应调用 LLM'); });
const server = http.createServer((req, res) => { void handler(req, res); });
server.on('clientError', (_e, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const BASE = `http://127.0.0.1:${port}/api/autotest`;
console.log(`— 自检服务：${BASE} —\n`);

async function raw(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      { host: '127.0.0.1', port, method, path: urlPath, agent: false, headers: payload ? { 'Content-Type': 'application/json' } : {} },
      (res) => {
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
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// ---------- 1. 调度角色：可指派、可观测 ----------
console.log('— 调度角色 —');
{
  markPrimary(true);
  const on = await raw('GET', '/api/autotest/health');
  check(on.status === 200 && on.json?.primary === true, '★ primary 角色可被设置，/health 如实暴露',
    `primary=${on.json?.primary}`);
  markPrimary(false);
  const off = await raw('GET', '/api/autotest/health');
  check(off.json?.primary === false, '未承担调度的进程 primary=false（运维据此判断指派是否失败）');
  check(on.json?.pid === process.pid, '/health 带 pid（可定位具体 worker）', `pid=${on.json?.pid}`);
}

// ---------- 2. 超时要杀整棵进程树，而不是只杀直接子进程 ----------
console.log('\n— 进程树终止 —');
{
  const pidFile = path.join(tmpDir, 'grandchild.pid');
  // 父进程：拉起一个孙进程（写自己的 pid 后常驻），父进程自己也常驻
  const script = [
    "const { spawn } = require('node:child_process');",
    "const g = spawn(process.execPath, ['-e', 'require(\"node:fs\").writeFileSync(process.argv[1], String(process.pid)); setInterval(()=>{}, 1000)', process.argv[1]], { stdio: 'ignore' });",
    'setInterval(()=>{}, 1000);',
  ].join('\n');
  const parent = spawn(process.execPath, ['-e', script, pidFile], { stdio: 'ignore' });
  let grandchildPid = 0;
  for (let i = 0; i < 100 && !grandchildPid; i++) {
    await sleep(100);
    try {
      const n = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (Number.isInteger(n) && n > 0) grandchildPid = n;
    } catch { /* 还没写出来 */ }
  }
  check(grandchildPid > 0, '准备：父进程已拉起孙进程', `parent=${parent.pid} grandchild=${grandchildPid}`);

  const alive = (pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  killProcessTree(parent.pid);
  let dead = false;
  for (let i = 0; i < 100; i++) {
    await sleep(100);
    if (!alive(parent.pid) && !alive(grandchildPid)) { dead = true; break; }
  }
  const parentAlive = alive(parent.pid);
  const grandAlive = grandchildPid > 0 && alive(grandchildPid);
  check(!parentAlive, '直接子进程已退出', `parentAlive=${parentAlive}`);
  check(!grandAlive, '★ 孙进程也被杀掉（Windows taskkill /T；只杀直接子进程会留孤儿占真机）',
    `grandchildAlive=${grandAlive}`);
  check(dead, '父子进程都在超时窗口内收敛');
  if (grandAlive) { try { process.kill(grandchildPid, 'SIGKILL'); } catch { /* 清理 */ } }
}

// ---------- 3. 设备租约：同一台真机同一时刻只允许一个执行 ----------
console.log('\n— 设备租约 —');
{
  const t = now();
  await db.prepare(`INSERT INTO devices (serial, model, os_version, status, created_at) VALUES ('VERIFY-DEV-1', 'M', '10', 'online', ?)`).run(t);
  const dev = await db.prepare(`SELECT id FROM devices WHERE serial = 'VERIFY-DEV-1'`).get();
  const a = await acquireDeviceLease(dev.id, 'plan:1');
  check(a.ok, '第一个执行抢到设备租约');
  const b = await acquireDeviceLease(dev.id, 'plan:2');
  check(!b.ok && b.owner === 'plan:1', '★ 第二个执行被拒，并报出占用者', `ok=${b.ok} owner=${b.owner}`);
  // 进程被强杀时租约到期后可被抢占（不会永久占机）
  await db.prepare(`UPDATE devices SET exec_lease_until = '2000-01-01 00:00:00' WHERE id = ?`).run(dev.id);
  const c = await acquireDeviceLease(dev.id, 'plan:3');
  check(c.ok, '★ 租约过期后可被其他执行抢占');
  await releaseDeviceLeaseByOwner('plan:3');
  const after = await db.prepare('SELECT exec_lease_owner FROM devices WHERE id = ?').get(dev.id);
  check(String(after?.exec_lease_owner ?? 'x') === '', '释放后租约清空', `owner=${after?.exec_lease_owner}`);
}

// ---------- 4. 取消请求落库（跨进程/重启可见） ----------
console.log('\n— 取消落库 —');
{
  const t = now();
  const ins = await db.prepare(
    `INSERT INTO plans (plan_no, name, type, scope, device_ids, status, fail_policy, script_mode, progress, progress_note, error, cancel_requested, created_at, updated_at)
     VALUES ('PLAN-VERIFY-CANCEL', '取消自检', 'immediate', '{}', '[]', 'running', 'continue', '', 3, '', '', 0, ?, ?)`,
  ).run(t, t);
  const planId = Number(ins.lastInsertRowid);
  const c1 = await raw('POST', `/api/autotest/plans/${planId}/cancel`);
  check(c1.status === 200 && c1.json?.requested === true, 'cancel 接口返回 accepted', `status=${c1.status}`);
  const row = await db.prepare('SELECT cancel_requested, status FROM plans WHERE id = ?').get(planId);
  check(Number(row?.cancel_requested) === 1, '★ plans.cancel_requested=1（跨 worker / 重启后仍可见）',
    `flag=${row?.cancel_requested}`);
  await db.prepare(`UPDATE plans SET status = 'done' WHERE id = ?`).run(planId);
  const c2 = await raw('POST', `/api/autotest/plans/${planId}/cancel`);
  check(c2.status === 409, '★ 非 running 状态取消 → 409（不产生无意义的取消请求）', `status=${c2.status}`);
  const c3 = await raw('POST', `/api/autotest/plans/999999/cancel`);
  check(c3.status === 404, '不存在的计划 → 404', `status=${c3.status}`);
}

// ---------- 5. 计划排队（运行中重复触发 → 合并一次补跑） ----------
console.log('\n— 计划排队 —');
{
  const t = now();
  const ins = await db.prepare(
    `INSERT INTO plans (plan_no, name, type, scope, device_ids, status, fail_policy, script_mode, progress, progress_note, error, cancel_requested, pending_run, created_at, updated_at)
     VALUES ('PLAN-VERIFY-QUEUE', '排队自检', 'immediate', '{}', '[]', 'running', 'continue', '', 1, '', '', 0, 0, ?, ?)`,
  ).run(t, t);
  const planId = Number(ins.lastInsertRowid);
  const r1 = await raw('POST', `/api/autotest/plans/${planId}/run`);
  check(r1.status === 200 && r1.json?.queued === true, '★ 运行中再次触发 → 200 且 queued=true（不再 409 丢弃）', `status=${r1.status}`);
  const row1 = await db.prepare('SELECT pending_run FROM plans WHERE id = ?').get(planId);
  check(Number(row1?.pending_run) === 1, 'pending_run=1（完成后由 finally 消费并补跑一次）', `pending=${row1?.pending_run}`);
  const r2 = await raw('POST', `/api/autotest/plans/${planId}/run`);
  const row2 = await db.prepare('SELECT pending_run FROM plans WHERE id = ?').get(planId);
  check(r2.status === 200 && Number(row2?.pending_run) === 1, '★ 多次触发合并为一次排队（不会堆积）', `pending=${row2?.pending_run}`);
}

// ---------- 6. 任务取消跨进程（请求落库） ----------
console.log('\n— 任务取消落库 —');
{
  const t = now();
  const ins = await db.prepare(
    `INSERT INTO tasks (task_no, type, title, library_id, input, trace, status, progress, cancel_requested, created_at, updated_at)
     VALUES ('TASK-VERIFY-CANCEL', 'generate', '取消自检', NULL, '{}', '', 'running', 10, 0, ?, ?)`,
  ).run(t, t);
  const taskId = Number(ins.lastInsertRowid);
  const r = await raw('POST', `/api/autotest/tasks/${taskId}/cancel`);
  check(r.status === 200 && r.json?.result === 'requested', '★ 任务跑在别的 worker → 返回 requested（而不是 already_finished）', `result=${r.json?.result}`);
  const row = await db.prepare('SELECT cancel_requested FROM tasks WHERE id = ?').get(taskId);
  check(Number(row?.cancel_requested) === 1, '★ tasks.cancel_requested=1（持有运行的 worker 会轮询到并 abort）', `flag=${row?.cancel_requested}`);
  // 重试清理取消标记，避免新一轮一启动就被取消
  await db.prepare(`UPDATE tasks SET status='cancelled' WHERE id = ?`).run(taskId);
  const retry = await raw('POST', `/api/autotest/tasks/${taskId}/retry`);
  const after = await db.prepare('SELECT cancel_requested, status FROM tasks WHERE id = ?').get(taskId);
  check(retry.status === 200 && Number(after?.cancel_requested) === 0, '★ 重试把 cancel_requested 清 0（不会一启动就自杀）',
    `flag=${after?.cancel_requested} status=${after?.status}`);
  await new Promise((r2) => setTimeout(r2, 1200)); // 让 stub llm 的任务快速失败的 lane 收尾
}

server.close();
console.log(`\n${fail === 0 ? '✅' : '❌'} 失败 ${fail} 项`);
process.exit(fail === 0 ? 0 : 1);
