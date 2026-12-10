// 批次 6 自检：缓存世代号（跨进程失效）、事件保留策略、5xx 不外泄、WS 帧上限。
//
// 用法：npm run build && npm run verify:housekeeping
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autotest-house-'));
process.env.AUTOTEST_DB_MODE = 'sqlite';
process.env.AUTOTEST_DATA_DIR = tmpDir;
delete process.env.AUTOTEST_MYSQL_URL;

let fail = 0;
const check = (ok, label, extra = '') => {
  if (!ok) fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? `  ${extra}` : ''}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { makeApiHandler, httpErrorPayload } = await import('../lib/api/http.js');
const { handleWsUpgrade } = await import('../lib/api/ws.js');
const { cacheEpoch, bumpCacheEpoch } = await import('../lib/services/cacheEpoch.js');
const { purgeAgentEvents } = await import('../lib/services/retention.js');
const { ensureReady, getDb, now } = await import('../lib/db/connection.js');
await ensureReady();
const db = getDb();

const handler = makeApiHandler(async () => { throw new Error('自检桩：不应调用 LLM'); });
const server = http.createServer((req, res) => { void handler(req, res); });
server.on('upgrade', (req, socket, head) => { void handleWsUpgrade(req, socket, head); });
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

const libModule = (rel) => pathToFileURL(path.join(path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1'), '..', 'lib', rel)).href;

// ---------- 1. 缓存世代号：另一个进程写入后，本进程 1 秒内看到新数据 ----------
console.log('— 缓存跨进程失效 —');
{
  const lib = await raw('POST', '/api/autotest/libraries', { name: 'house-lib', repoUrl: 'https://gitcode.com/ohos-verify/house.git' });
  const libId = lib.json?.id;
  const created = await raw('POST', '/api/autotest/cases', {
    libraryId: libId, caseNo: 'C-HOUSE-001', name: '原始名称', steps: ['打开应用'],
  });
  check(!!created.json?.id, '准备：库 + 用例');

  const first = await raw('GET', `/api/autotest/libraries/${libId}/cases?page=1&pageSize=20`);
  const name1 = first.json?.items?.find((c) => c.caseNo === 'C-HOUSE-001')?.name;
  check(name1 === '原始名称', '首次读取并写入缓存', `name=${name1}`);

  // 子进程模拟"另一个 worker"：直接改库 + bump 世代号
  const childFile = path.join(tmpDir, 'bump-child.mjs');
  fs.writeFileSync(childFile, [
    `const { ensureReady, getDb } = await import(process.env.DB_MODULE);`,
    `const { bumpCacheEpoch } = await import(process.env.EPOCH_MODULE);`,
    'await ensureReady();',
    `await getDb().prepare("UPDATE cases SET name = '别的进程改过' WHERE case_no = 'C-HOUSE-001'").run();`,
    'const v = await bumpCacheEpoch();',
    "console.log('EPOCH=' + v);",
  ].join('\n'));
  const child = spawnSync(process.execPath, [childFile], {
    encoding: 'utf8',
    env: { ...process.env, DB_MODULE: libModule('db/connection.js'), EPOCH_MODULE: libModule('services/cacheEpoch.js') },
  });
  check(/EPOCH=\d+/.test(String(child.stdout ?? '')), '子进程完成改动并 bump 世代号', String(child.stdout ?? '').trim());

  const beforeMemo = await cacheEpoch();
  await sleep(1200); // 各 worker 的 epoch memo 是 1 秒
  const second = await raw('GET', `/api/autotest/libraries/${libId}/cases?page=1&pageSize=20`);
  const name2 = second.json?.items?.find((c) => c.caseNo === 'C-HOUSE-001')?.name;
  check(name2 === '别的进程改过', '★ 本进程 1 秒内读到另一个进程写入的新数据（旧实现要等 TTL 30 秒）', `name=${name2}`);
  const afterMemo = await cacheEpoch();
  check(afterMemo > beforeMemo, '世代号确实递增', `${beforeMemo} → ${afterMemo}`);
}

// ---------- 2. 事件保留策略 ----------
console.log('\n— 事件保留 —');
{
  const oldTs = '2020-01-01 00:00:00';
  const newTs = now();
  const ins = async (kind, ts) => (await db.prepare(
    `INSERT INTO agent_events (kind, status, provider, model, created_at) VALUES (?, 'ok', '', '', ?)`,
  ).run(kind, ts)).lastInsertRowid;
  await ins('old-event', oldTs);
  await ins('new-event', newTs);
  const purged = await purgeAgentEvents(30);
  check(purged >= 1, '★ 超出 30 天的事件被清理', `purged=${purged}`);
  const oldLeft = await db.prepare(`SELECT COUNT(*) AS n FROM agent_events WHERE kind = 'old-event'`).get();
  const newLeft = await db.prepare(`SELECT COUNT(*) AS n FROM agent_events WHERE kind = 'new-event'`).get();
  check(Number(oldLeft?.n) === 0, '旧事件已删除', `old=${oldLeft?.n}`);
  check(Number(newLeft?.n) === 1, '★ 保留期内的事件不受影响', `new=${newLeft?.n}`);
}

// ---------- 3. 5xx 响应不外泄内部信息 ----------
console.log('\n— 5xx 错误形状 —');
{
  const leaky = Object.assign(new Error('SQLITE_ERROR: no such column: foo.bar（内部路径 D:/secret/db.sqlite3）'), { statusCode: 500 });
  const payload = httpErrorPayload(500, leaky);
  check(payload.error === 'Internal Server Error', '5xx 的 error 固定为 Internal Server Error');
  check(!payload.message.includes('SQLITE') && !payload.message.includes('secret'), '★ 5xx message 不含内部异常文本', payload.message);
  check(typeof payload.ref === 'string' && payload.ref.length >= 6, '5xx 返回 ref 供排查', `ref=${payload.ref}`);

  const bad = Object.assign(new Error('name 必填'), { statusCode: 400 });
  const p400 = httpErrorPayload(400, bad);
  check(p400.message === 'name 必填' && !p400.ref, '★ 4xx 仍把可操作说明回给调用方（不误伤）', p400.message);
}

// ---------- 4. WS 帧上限（真实握手 + 超限帧 → 1009） ----------
console.log('\n— WS 帧上限 —');
function wsHandshake(socket) {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString('base64');
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => reject(new Error('WS 握手超时')), 5000);
    socket.on('data', function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) return;
      clearTimeout(timer);
      socket.off('data', onData);
      const head = buf.subarray(0, idx).toString('utf8');
      const rest = buf.subarray(idx + 4);
      if (!head.startsWith('HTTP/1.1 101')) { reject(new Error(head.split('\r\n')[0])); return; }
      resolve({ rest, consume: (fn) => socket.on('data', fn), socket, key });
    });
    socket.write([
      'GET /api/autotest/ws HTTP/1.1',
      `Host: 127.0.0.1:${port}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
      '', '',
    ].join('\r\n'));
  });
}
function maskedFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) { header = Buffer.from([0x80 | opcode, 0x80 | len]); }
  else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 0x80 | 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(len), 2); }
  const mask = crypto.randomBytes(4);
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) masked[i] = payload[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}
{
  // 4.1 正常小帧仍然可用（ping → pong）
  const okSock = await new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => resolve(s));
    s.on('error', reject);
  });
  const hs = await wsHandshake(okSock);
  const replies = [];
  okSock.on('data', (d) => replies.push(d));
  hs.socket.write(maskedFrame(1, Buffer.from(JSON.stringify({ action: 'ping' }))));
  await sleep(400);
  const text = Buffer.concat(replies).toString('utf8');
  check(text.includes('pong'), '正常小帧仍可用（ping → pong）', text.slice(0, 60));
  okSock.destroy();

  // 4.2 超限帧（声明 200KB > 64KB）→ close 1009
  const badSock = await new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => resolve(s));
    s.on('error', reject);
  });
  const hs2 = await wsHandshake(badSock);
  const frames = [];
  badSock.on('data', (d) => frames.push(d));
  // 只发头 + mask（解析器看到声明长度即拒绝，不需要真发 200KB）
  const bigHeader = Buffer.alloc(14);
  bigHeader[0] = 0x81; bigHeader[1] = 0x80 | 127;
  bigHeader.writeBigUInt64BE(BigInt(200 * 1024), 2);
  crypto.randomBytes(4).copy(bigHeader, 10);
  hs2.socket.write(bigHeader);
  await sleep(600);
  const resp = Buffer.concat(frames);
  const opcode = resp.length > 0 ? (resp[0] & 0x0f) : -1;
  const code = resp.length >= 4 ? resp.readUInt16BE(2) : -1;
  check(opcode === 8 && code === 1009, '★ 超限帧 → close(1009 Message Too Big)', `opcode=${opcode} code=${code}`);
  badSock.destroy();
}

server.close();
console.log(`\n${fail === 0 ? '✅ 失败 0 项' : `❌ 失败 ${fail} 项`}`);
try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
process.exit(fail === 0 ? 0 : 1);
