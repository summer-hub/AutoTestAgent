// 燕云十六声 TCP 流分析：重组、帧头假设扫描、心跳/周期检测、熵估计
const fs = require('fs');

const raw = fs.readFileSync(__dirname + '\\packets.tsv', 'utf16le');
const lines = raw.replace(/^\uFEFF/, '').split('\n').map(l => l.replace(/\r/g, '')).filter(l => l.trim());
const pkts = [];
for (const l of lines) {
  const f = l.split('\t');
  if (f.length < 6 || !f[0] || !f[1] || !f[2]) continue;
  pkts.push({ t: +f[0], stream: +f[1], src: f[2], sport: +f[3], seq: +f[4], len: +f[5], hex: (f[6] || '').trim() });
}

// ---- 按 stream+方向分组并重组 ----
const dirs = new Map();
for (const p of pkts) {
  const key = p.stream + (p.src.startsWith('192.168') ? '_C2S' : '_S2C');
  if (!dirs.has(key)) dirs.set(key, []);
  dirs.get(key).push(p);
}

function reassemble(arr) {
  arr.sort((a, b) => a.seq - b.seq);
  const base = arr[0].seq;
  let end = 0;
  for (const p of arr) end = Math.max(end, p.seq - base + p.len);
  const buf = Buffer.alloc(end);
  for (const p of arr) {
    const data = Buffer.from(p.hex, 'hex');
    data.copy(buf, p.seq - base);
  }
  return buf;
}

function entropyRatio(buf) {
  const seen = new Set(buf);
  return seen.size / Math.min(buf.length, 256);
}

// ---- 帧头假设扫描 ----
// 假设: 流 = 帧*帧。帧头: [pad 字节][LEN 字段][更多 pad]；LEN 可能含/不含头
function scanFraming(stream, maxFrames) {
  const results = [];
  for (const off of [0, 1, 2, 4, 8]) {
    for (const size of [2, 4]) {
      for (const le of [false, true]) {
        for (const incl of [true, false]) {
          let pos = 0, frames = 0, fail = false;
          while (frames < maxFrames) {
            if (pos + off + size > stream.length) break;
            let L = le
              ? stream.readUIntLE(pos + off, size)
              : stream.readUIntBE(pos + off, size);
            let total = incl ? L : L + off + size;
            if (total < off + size || total > 200000) { fail = true; break; }
            pos += total; frames++;
          }
          const consumed = pos / Math.min(stream.length, 1 << 20);
          if (!fail && frames >= 10 && pos > stream.length * 0.7) {
            results.push({ off, size, le, incl, frames, consumed: (consumed * 100).toFixed(1) + '%', coverage: pos + '/' + stream.length });
          }
        }
      }
    }
  }
  return results;
}

// ---- 心跳/重复载荷检测 ----
function detectPeriodic(arr) {
  const byPrefix = new Map();
  for (const p of arr) {
    if (!p.hex) continue;
    const k = p.len + ':' + p.hex.slice(0, 24);
    if (!byPrefix.has(k)) byPrefix.set(k, []);
    byPrefix.get(k).push(p);
  }
  const out = [];
  for (const [k, list] of byPrefix) {
    if (list.length < 4) continue;
    const gaps = [];
    for (let i = 1; i < list.length; i++) gaps.push(+(list[i].t - list[i - 1].t).toFixed(2));
    const avg = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    out.push({ size: list[0].len, count: list.length, avgGap: +avg.toFixed(2), gaps: gaps.slice(0, 8) });
  }
  return out.sort((a, b) => b.count - a.count);
}

for (const [key, arr] of dirs) {
  const stream = reassemble(arr);
  console.log('====== ' + key + ' ======');
  console.log(`packets=${arr.length}  reassembled=${stream.length}B  entropyRatio=${entropyRatio(stream.slice(0, 1024)).toFixed(2)}`);
  console.log('first 48B:', stream.slice(0, 48).toString('hex').replace(/(..)/g, '$1 ').trim());

  const framing = scanFraming(stream, 60);
  if (framing.length) {
    console.log('framing candidates:');
    for (const f of framing.slice(0, 6)) console.log('  ', JSON.stringify(f));
  } else {
    console.log('framing: no consistent length-prefix found in simple hypotheses');
  }

  const per = detectPeriodic(arr);
  if (per.length) {
    console.log('periodic payloads (heartbeat candidates):');
    for (const p of per.slice(0, 5)) console.log('  ', JSON.stringify(p));
  }

  // 包大小分布
  const sizes = {};
  for (const p of arr) sizes[p.len] = (sizes[p.len] || 0) + 1;
  const top = Object.entries(sizes).sort((a, b) => b[1] - a[1]).slice(0, 10);
  console.log('size histogram (top10):', top.map(([s, c]) => `${s}B×${c}`).join('  '));
  console.log('');
}
