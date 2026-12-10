// 深挖：24B 心跳包字节变化、S2C 帧头全程验证、周期统计
const fs = require('fs');
const raw = fs.readFileSync(__dirname + '\\packets.tsv', 'utf16le');
const lines = raw.replace(/^\uFEFF/, '').split('\n').map(l => l.replace(/\r/g, '')).filter(l => l.trim());
const pkts = [];
for (const l of lines) {
  const f = l.split('\t');
  if (f.length < 6 || !f[0] || !f[1] || !f[2]) continue;
  pkts.push({ t: +f[0], stream: +f[1], src: f[2], sport: +f[3], seq: +f[4], len: +f[5], hex: (f[6] || '').trim() });
}

// ---- 1. 24B 心跳包：哪些字节在变 ----
const hb = pkts.filter(p => p.stream === 0 && p.len === 24 && p.src.startsWith('192.168'));
console.log(`=== C2S 24B 心跳: ${hb.length} 个, 时间跨度 ${ (hb[hb.length-1].t - hb[0].t).toFixed(1) }s ===`);
const gaps = hb.slice(1).map((p, i) => +(p.t - hb[i].t).toFixed(2));
const gapAvg = gaps.reduce((a, b) => a + b, 0) / gaps.length;
console.log(`间隔: 平均 ${gapAvg.toFixed(2)}s, 最小 ${Math.min(...gaps)}s, 最大 ${Math.max(...gaps)}s`);
console.log('前 5 个心跳全文:');
for (const p of hb.slice(0, 5)) console.log('  t=' + p.t.toFixed(2), p.hex);
// 变化字节位置
if (hb.length > 3) {
  const ref = Buffer.from(hb[0].hex, 'hex');
  const varying = new Set();
  for (const p of hb.slice(1, 30)) {
    const b = Buffer.from(p.hex, 'hex');
    for (let i = 0; i < Math.min(ref.length, b.length); i++) if (ref[i] !== b[i]) varying.add(i);
  }
  console.log('前 30 个心跳中变化的字节偏移:', [...varying].sort((a, b) => a - b).join(','));
  console.log('固定部分:', [...ref].map((v, i) => varying.has(i) ? '__' : v.toString(16).padStart(2, '0')).join(' '));
}

// ---- 2. S2C 帧头全程验证: [8B][u16BE len][payload] ----
const s2c = pkts.filter(p => p.stream === 0 && !p.src.startsWith('192.168')).sort((a, b) => a.seq - b.seq);
const base = s2c[0].seq;
const end = s2c.reduce((m, p) => Math.max(m, p.seq - base + p.len), 0);
const buf = Buffer.alloc(end);
for (const p of s2c) Buffer.from(p.hex, 'hex').copy(buf, p.seq - base);
console.log(`\n=== S2C 流: ${end}B, 验证 [skip8][u16BE len][payload len] ===`);
let pos = 0, frames = [], bad = 0;
while (pos + 10 <= buf.length && frames.length < 500) {
  const L = buf.readUInt16BE(pos + 8);
  const total = L; // excl: 帧总长 = 8 + 2 + L? 先按 L=负载长度试
  if (L < 2 || L > 30000) { bad++; pos += 1; continue; }
  frames.push({ pos, L, first: buf.slice(pos, Math.min(pos + 16, buf.length)).toString('hex') });
  pos += 8 + 2 + L;
}
console.log(`解析出 ${frames.length} 帧, 坏步进 ${bad}, 终点 ${pos}/${end} (${(pos / end * 100).toFixed(1)}%)`);
const lens = frames.map(f => f.L);
console.log('前 12 帧长度:', lens.slice(0, 12).join(','));
console.log('帧头 16B 样例:');
for (const f of frames.slice(0, 6)) console.log('  @' + f.pos, f.first);

// ---- 3. S2C 80B 心跳 ----
const hb2 = s2c.filter(p => p.len === 80);
if (hb2.length > 3) {
  console.log(`\n=== S2C 80B 帧: ${hb2.length} 个 ===`);
  const g2 = hb2.slice(1).map((p, i) => +(p.t - hb2[i].t).toFixed(2));
  console.log(`间隔平均 ${(g2.reduce((a, b) => a + b, 0) / g2.length).toFixed(2)}s`);
  for (const p of hb2.slice(0, 3)) console.log('  t=' + p.t.toFixed(2), p.hex.slice(0, 60) + '...');
}

// ---- 4. 21308 通道首包结构 ----
const s1 = pkts.filter(p => p.stream === 1).sort((a, b) => a.t - b.t);
console.log('\n=== 21308 通道全部包 ===');
for (const p of s1) console.log(`  t=${p.t.toFixed(2)} ${p.src.startsWith('192.168') ? 'C2S' : 'S2C'} len=${p.len} seq=${p.seq}`, p.hex.slice(0, 56));
