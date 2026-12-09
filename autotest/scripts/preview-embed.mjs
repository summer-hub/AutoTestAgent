// 嵌入版本地预览：一个「假 DSH 宿主」+ 真的嵌入包，不需要 DSH profile。
//
// 为什么可以这么做：嵌入包对宿主的唯一依赖是两件可仿真的东西 ——
//   1. 同源 iframe（web/src/theme.ts 的 applyHostTheme 从 parent 文档读变量）；
//   2. 宿主 body 上的 --dsw-* 主题变量（皮肤切换就是改这些值）。
// 所以本脚本把两者都摆出来，再顺手把 /api/autotest/* 反代到独立服务，
// 嵌入版就能带真数据跑，验证「排版 / 宿主令牌跟随 / 显式主题覆盖」。
//
// 用法：
//   node scripts/preview-embed.mjs                     # http://127.0.0.1:3291/
//   node scripts/preview-embed.mjs --port 4000 --api http://127.0.0.1:3280
//   node scripts/preview-embed.mjs --no-api            # 不反代，页面会显示接口错误（只看排版）
import http from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');                                  // autotest/
const webDir = join(root, 'dsh-autotest', 'lib', 'web');        // 嵌入包产物
const harness = join(here, 'embed-host', 'harness.html');

const args = process.argv.slice(2);
const argOf = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : def;
};
const PORT = Number(argOf('--port', '3291'));
const API = args.includes('--no-api') ? null : argOf('--api', 'http://127.0.0.1:3280');

if (!existsSync(webDir)) {
  console.error(`[embed] 找不到嵌入包产物：${webDir}\n先跑 npm run build:embed`);
  process.exit(1);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

/** 把 /api/autotest/** 反代到独立服务（同源，省掉 CORS 与配置）。 */
function proxy(req, res) {
  if (!API) {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'harness 未配置 --api：嵌入包拿不到后端数据（排版仍可看）' }));
    return;
  }
  const target = new URL(req.url, API);
  const up = http.request(
    {
      hostname: target.hostname,
      port: target.port,
      path: target.pathname + target.search,
      method: req.method,
      headers: { ...req.headers, host: target.host },
    },
    (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      upRes.pipe(res);
    },
  );
  up.on('error', (e) => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: `反代失败：${e.message}`, via: API }));
  });
  req.pipe(up);
}

function serveFile(res, file) {
  const ext = extname(file).toLowerCase();
  res.writeHead(200, {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    // 开发期一律不缓存：改完源码重跑 build:embed 就能立刻看到
    'cache-control': 'no-store',
  });
  createReadStream(file).pipe(res);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  let pathname = decodeURIComponent(url.pathname);

  if (pathname.startsWith('/api/autotest')) return proxy(req, res);

  if (pathname === '/' || pathname === '/host' || pathname === '/index.html') {
    return serveFile(res, harness);
  }

  if (pathname.startsWith('/autotest-web')) {
    pathname = pathname.slice('/autotest-web'.length) || '/';
    if (pathname === '/') pathname = '/index.html';
    const file = normalize(join(webDir, pathname));
    // 路径穿越防护：产物目录之外的请求一律 404
    if (!file.startsWith(webDir + sep) && file !== webDir) {
      res.writeHead(404);
      return res.end('not found');
    }
    if (existsSync(file) && statSync(file).isFile()) return serveFile(res, file);
  }

  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(`404 ${pathname}`);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[embed] 假宿主：http://127.0.0.1:${PORT}/`);
  console.log(`[embed] 嵌入包：/autotest-web/  ←  ${webDir}`);
  console.log(`[embed] API 反代：${API ?? '未启用（--no-api）'}`);
});
