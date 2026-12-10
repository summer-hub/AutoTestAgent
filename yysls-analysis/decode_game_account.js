// 燕云十六声 game_account.log 解码：全文每个字节 -1（ROT+1 凯撒）
const fs = require('fs');

const src = 'F:\\Game\\yysls_medium\\LocalData\\game_account.log';
const dst = __dirname + '\\game_account.decoded.log';

const raw = fs.readFileSync(src);
const buf = Buffer.alloc(raw.length);
for (let i = 0; i < raw.length; i++) {
  const c = raw[i];
  buf[i] = (c >= 0x21 && c <= 0x7e) ? c - 1 : c; // 可打印区段才位移，避免破坏分隔符
}
fs.writeFileSync(dst, buf);

// 汇总：事件名统计 + 关键事件行
const text = buf.toString('latin1');
const events = {};
for (const m of text.matchAll(/\.\.\.!([A-Za-z_`]{4,60})(?=\r|\n|\.\.\.)/g)) {
  const name = m[1].replace(/`/g, '_');
  events[name] = (events[name] || 0) + 1;
}
console.log('=== 事件统计 ===');
for (const [k, v] of Object.entries(events).sort((a, b) => b[1] - a[1])) console.log(`${String(v).padStart(3)}  ${k}`);

console.log('\n=== 服务器连接相关行 ===');
for (const line of text.split(/\r?\n/)) {
  if (/connect_server|addr_list|server_list|port_list|real_login/i.test(line)) {
    console.log(line.slice(0, 400));
    console.log('---');
  }
}
