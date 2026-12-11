import fs from 'node:fs';
import path from 'node:path';
import XLSX from 'xlsx';
import { ensureReady, dbMode, getDb, now, withRead } from '../db/connection.js';
import { caseTableFor, shardOf, shardStats } from '../db/repository.js';
import { optimizeCaseById, insertDraftCases } from '../services/executor.js';
import { cancelTask, enqueueTask } from '../services/taskLane.js';
import { executePlan } from '../services/planExecutor.js';
import { registerScheduledPlan, unregisterScheduledPlan } from '../services/scheduler.js';
import { analyzeAttribution, analyzeCaseUpdates, analyzePrChanges, fetchPr, fetchPrs, fetchPrsFromGit, parseRepoPath, llmUnavailableError, } from '../services/analyzer.js';
import { getAllSettings, getSetting, maskSettingValue, SECRET_SETTING_KEYS, setSetting } from '../services/settings.js';
import { isMaskedSecret, maskSecret, resolveSecretInput } from '../services/secrets.js';
import { decryptSecret, encryptSecret, sealSecretInput } from '../services/crypto.js';
import { httpDuration, httpRequests, renderMetrics } from '../services/metrics.js';
import { logger } from '../services/logger.js';
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { authEnabled, createApiKey, currentAuthContext, enforceAuth, listApiKeys, localBypassEnabled, revokeApiKey, } from '../services/auth.js';
import { decideApproval, listApprovals, pendingApprovalCount, requireApproval } from '../services/approvals.js';
import { verifySkillLock } from '../services/skillLock.js';
import { injectRules } from '../services/rules.js';
import { cacheDel, cacheGet, cacheSet } from '../services/cache.js';
import { corsHeaders, crossOriginFullyOpen, isOriginAllowed } from '../services/cors.js';
// LLM 限流单独一个模块：Redis 可用时多节点共享计数，模块级数组在多节点下形同虚设
import { checkLlmRate } from '../services/llmLimit.js';
// B4：需求/PR 追踪（设计 §7 / §10.2 / §10.3）
import { createRequirement, getRequirementDetail, linkRequirementCases, linkRequirementPrs, listRequirements, unlinkRequirementCase, updateRequirement, } from '../services/requirements.js';
import { createBaselineFromPr, getPrDetail, linkPrCases, linkPrRequirements, listLibraryPrs, syncLibraryPrs, } from '../services/prTracking.js';
import { derivePrTestStatus } from '../services/prStatus.js';
import { readDshDefaultModel } from '../services/llmCore.js';
import { listDirectModels, normalizeProtocol, readLlmEnvOverride, } from '../services/llmDirect.js';
import { autoScanDevices } from '../services/deviceScanner.js';
import { guessBundleFor, hdcAvailable, listTargets } from '../services/hdc.js';
import { spawn } from 'node:child_process';
import { normalizeSubpath, pullRepo, repoDirFor, repoRootDir, splitRepoUrl, workspaceConfigured, workspaceDir, workspaceNotice } from '../services/gitRepo.js';
import { hypiumProjectDir, ensureHypiumProject } from '../services/hypiumGen.js';
import { listEvents } from '../services/events.js';
import { readTaskEvents } from '../services/taskEvents.js';
import { exportLibrariesSheet, resolveSheetPath, syncLibrariesFromSheet } from '../services/librarySheet.js';
import { catalogStatus } from '../services/catalog.js';
import { runSurveyBatch, surveyLibrary, surveyStats, availablePresetKinds, presetsRoot, } from '../services/survey/index.js';
import { runL2Increment } from '../services/survey/llm.js';
import { listResources, registerSyntheticForKind, expiringCerts, bumpReuse, } from '../services/resourcekit/index.js';
import { listScripts, getScript, seedBuiltinScripts, validateAllScripts, detectContractDrift, validateContract, runEnvProfile, loadProfileSteps, classifyFailure, FAILURE_LABEL, EXIT_CODES, } from '../services/envkit/index.js';
import { loadStoredSymbols, runApiExtraction } from '../services/apiExtract.js';
import { buildCoverageMatrix, loadCoverageMatrix, renderMatrixCsv, renderMatrixMarkdown } from '../services/coverageMatrix.js';
// 场景级覆盖度（Demo 场景 × Demo 代码）：与接口级矩阵并列的第二个覆盖维度
import { loadScenarioCoverage, syncScenarioCoverage, renderScenarioCoverageMarkdown } from '../services/demoScenarios.js';
import { linkCasesForLibrary, listLinks, setManualLink } from '../services/caseLink.js';
import { planLibraryCases, samplePlan } from '../services/casePlan.js';
import { applyCasePatch, revertCasePatch, runTestability } from '../services/testability.js';
import { evaluateQuality, validateOracles } from '../services/oracle.js';
import { loadHumanQueue, resolveQueueItem, runTriage, queueSummary } from '../services/automation.js';
import { ATTRIBUTIONS, createTicket, decideTicket, listTickets, loadTicket, updateTicketAttribution, } from '../services/issueRoot.js';
import { generateIssueReport, getReport, getReportByIssue, getReportMarkdown, listReports, } from '../services/analysisReport.js';
import { bindCaseScript, confirmBinding, listBindings, refreshBindingStatuses, unbindCaseScript } from '../services/scriptBinding.js';
import { formatCaseNo, nextCaseSeq } from '../services/caseNumbering.js';
import { isPrimaryWorker } from '../services/roles.js';
import { cacheEpoch, bumpCacheEpoch } from '../services/cacheEpoch.js';
import { acquireDeviceLease, releaseDeviceLease } from '../services/deviceLease.js';
import { canConfirm, loadEntriesFromDisk, rebuildIndex, renderInjection, retrieve, saveEntry, wikiRoot, sediteFromQueue, } from '../services/knowledge.js';
import { bindingTraceLine, deleteBinding, externalCmdAvailable, JSONRPC, listAllBindings, listAudit, listResolvedBindings, mcpInitializeResult, mcpTools, rpcError, rpcResult, STAGES, upsertBinding, } from '../services/agentBinding.js';
import { detectPython, runHypiumModule, probePythons, describePythonProbe } from '../services/hypiumRunner.js';
import { archiveBaseline, createBaselineForLibrary, deleteBaseline, getBaselineDetail, listBaselines, verifyBaseline, } from '../services/baseline.js';
import { applyAssetToRunItem, buildAssetZip, createAsset, deprecateAsset, getAssetDetail, getResourceSet, linkCases, linkRequirements, listAssetFiles, listAssets, removeAsset, updateAsset, validateAsset, writeAssetFiles, ASSET_KINDS, SCENARIO_KINDS, } from '../services/scenarioAssets.js';
const routes = [];
// 分析进度（内存态，供前端轮询展示实时过程；完成后 60s 自动清理）
const analysisProgress = new Map();
function setProgress(runId, p) {
    analysisProgress.set(runId, { stage: p.stage, done: p.done ?? false, error: p.error });
    if (p.done)
        setTimeout(() => analysisProgress.delete(runId), 60_000);
}
function compile(pattern) {
    const keys = [];
    const regex = new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\:]/g, '\\$&').replace(/\\:([A-Za-z0-9_]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    return { regex, keys };
}
function route(method, pattern, handler, opts) {
    const { regex, keys } = compile(pattern);
    routes.push({ method, pattern, keys, regex, handler, llm: opts?.llm, role: opts?.role, authOpen: opts?.authOpen });
}
/** 路由默认所需角色：GET=viewer，写操作=operator；敏感组路由显式标注 admin（见各 route 调用）。 */
function requiredRole(r) {
    if (r.role)
        return r.role;
    return r.method === 'GET' ? 'viewer' : 'operator';
}
/** 从 body 里安全取非空整数 id 列表（批量接口共用）。 */
function idListOf(args) {
    const raw = args.body?.ids;
    if (!Array.isArray(raw))
        return [];
    return raw.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 500);
}
/** 短而稳定的 target：全量 id 会撑爆审批表，取前 20 个 + 数量做指纹。 */
function idsDigest(ids) {
    const head = [...ids].sort((a, b) => a - b).slice(0, 20).join(',');
    return `${ids.length}:${head}`;
}
const CENTRAL_APPROVALS = {
    'POST /cases/batch-delete': {
        kind: 'case.batch_delete',
        target: (a) => `case:batch-delete:${idsDigest(idListOf(a))}`,
        payload: (a) => ({ ids: idListOf(a) }),
    },
    'PUT /cases/batch-status': {
        kind: 'case.batch_status',
        target: (a) => `case:batch-status:${String(a.body?.status ?? '')}:${idsDigest(idListOf(a))}`,
        payload: (a) => ({ ids: idListOf(a), status: a.body?.status }),
    },
    'PUT /repos/:libraryId/file': {
        kind: 'script.write',
        target: (a) => `script:${a.params.libraryId}:${a.query.get('root') ?? 'repos'}:${a.query.get('path') ?? ''}:write`,
        payload: (a) => ({ libraryId: a.params.libraryId, path: a.query.get('path') ?? '' }),
    },
    'POST /scripts/run': {
        kind: 'device.run',
        target: (a) => `script:run:${String(a.body?.libraryId ?? '')}:${String(a.body?.name ?? '')}`,
        payload: (a) => ({ libraryId: a.body?.libraryId, name: a.body?.name }),
    },
    'DELETE /analyses/round/:round': { kind: 'analysis.delete', target: (a) => `analyses:round:${a.params.round}` },
    'DELETE /analyses/library/:libraryId': { kind: 'analysis.delete', target: (a) => `analyses:library:${a.params.libraryId}` },
    'DELETE /analyses/:id': { kind: 'analysis.delete', target: (a) => `analyses:${a.params.id}` },
    'POST /workspace/open': {
        kind: 'workspace.open',
        target: (a) => `workspace:${String(a.body?.path ?? '') || '(default)'}`,
    },
};
/**
 * 已经在 handler / service 层挂过闸门的路由（历史路径，保留是为了不重复建审批单）。
 * 审计时把它们视为「已受控」，但**新增路由不要再往这里加**——进 CENTRAL_APPROVALS。
 */
const HANDLER_GATED = new Set([
    'DELETE /libraries/:id', // library.delete
    'DELETE /cases/:id', // case.delete
    'DELETE /tasks/:id', // task.delete
    'DELETE /repos/:libraryId/file', // script.delete
    'POST /cases/:id/script', // 走 bindCaseScript → script.generate
    'POST /cases/:id/script/regenerate', // 同上
]);
/** DELETE 路由里明确不需要审批的（附理由）。新增 DELETE 路由必须落到三处之一，否则自检失败。 */
const DELETE_EXEMPT = {
    'DELETE /auth/keys/:id': '吊销凭据是收紧权限的动作，且本身要求 admin',
    'DELETE /env/profiles/:id': '环境画像可重建，不级联删用例/执行历史',
    'DELETE /agent/bindings/:id': '解绑 agent 只是回到内置默认',
    'DELETE /requirements/:id/cases/:caseId': '解除需求↔用例关联（不删数据本体）',
    'DELETE /cases/:id/links/:symbolId': '解除用例↔接口关联（不删数据本体）',
    'DELETE /models/:id': '删除模型配置（凭据外置，不影响业务数据）',
    'DELETE /prompts/:id': '删除提示词模板（内置模板不可删）',
    'DELETE /plans/:id': '删除执行计划（有运行记录时接口自行拒绝，见实现）',
    'DELETE /baselines/:id': '删除基线（被计划引用时接口自行拒绝，见实现）',
    'DELETE /scenario-assets/:id': '删除场景资产（可重建，版本记录保留）',
    'DELETE /devices/:id': '删除历史设备记录（不触碰真机）',
};
/** 自检用：必须受控的路由是否都挂了闸门。 */
export function auditApprovalCoverage() {
    const gated = [];
    const missing = [];
    for (const [key, gate] of Object.entries(CENTRAL_APPROVALS)) {
        const [method, pattern] = key.split(' ');
        const rt = routes.find((r) => r.method === method && r.pattern === pattern);
        if (rt)
            gated.push(key);
        else
            missing.push(key); // 表里写了路由却没注册（改路由忘了改表）
    }
    // 反向：已知必须受控、但既不在中央表也不在 handler 名单里的（新增危险路由会掉进来）
    for (const key of [...HANDLER_GATED]) {
        const [method, pattern] = key.split(' ');
        if (!routes.some((r) => r.method === method && r.pattern === pattern))
            missing.push(`${key}（HANDLER_GATED 里有但路由不存在）`);
    }
    void gated;
    const routesAll = routes.filter((r) => r.keys.length === 0 || true);
    const unclassifiedDeletes = routesAll
        .filter((r) => r.method === 'DELETE')
        .map((r) => `DELETE ${r.pattern}`)
        .filter((k) => !CENTRAL_APPROVALS[k] && !HANDLER_GATED.has(k) && !DELETE_EXEMPT[k]);
    return { missing, unclassifiedDeletes, gated: Object.keys(CENTRAL_APPROVALS) };
}
/** 请求方身份（写进审批单 requested_by；自动审批关闭时用于"不能自批自决"）。 */
function requesterOf(auth) {
    if (!auth)
        return 'web';
    return auth.keyId ? `key#${auth.keyId}` : `via:${auth.via ?? 'unknown'}`;
}
/** 读缓存 → 未命中执行并回填。 */
async function withCache(key, fn) {
    // 批次 6：key 带全局世代号 —— 任何 worker 的写操作都会 bump，
    // 各 worker 最多 1 秒后换 key，读到新数据（不再有 TTL 长度的脏读窗口）。
    const scoped = `e${await cacheEpoch()}:${key}`;
    const hit = await cacheGet(scoped);
    if (hit !== undefined)
        return hit;
    const value = await fn();
    await cacheSet(scoped, value);
    return value;
}
/**
 * 用例写路径统一失效。
 * ⚠️ 必须在"写库成功之后"调用：写在写库之前时，并发读会把旧值重新回填进缓存，
 * 造成 TTL 内的脏读（改完仍看到旧内容、删完仍能看到该用例）。
 */
function invalidateCaseCaches(opts = {}) {
    void cacheDel('cases');
    void cacheDel('stats');
    if (opts.libCounts !== false) {
        void cacheDel('lib');
        void cacheDel('libs');
    }
    // 批次 6：多 worker 场景下，本进程 cacheDel 管不到别的 worker。
    // bump 全局世代号 → 其它 worker 的读缓存 key 变化，最迟 1 秒后自然失效。
    void bumpCacheEpoch();
}
/** 请求体上限：Excel 导入走 base64 JSON，正常远小于此；无上限时单个请求即可打爆内存。 */
const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** 解析 JSON 请求体：限制大小、校验 Content-Type、坏 JSON 明确报错（不再静默变成 {}）。 */
function readBody(req) {
    return new Promise((resolve, reject) => {
        const ctype = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
        if (ctype && ctype !== 'application/json') {
            reject(Object.assign(new Error(`不支持的 Content-Type：${ctype}（仅接受 application/json）`), { statusCode: 415 }));
            return;
        }
        const chunks = [];
        let size = 0;
        let overflow = 0; // 超限后仍继续收到的字节数（只计数、不缓冲）
        let settled = false;
        const settle = (fn) => { if (!settled) {
            settled = true;
            fn();
        } };
        req.on('data', (c) => {
            if (settled)
                return;
            // 超限后不再缓冲，但把剩余数据读完，好让客户端能正常读到 413
            // （立刻 pause/destroy 会让客户端看到 ECONNRESET，拿不到错误原因）
            if (overflow > 0 || size + c.length > MAX_BODY_BYTES) {
                overflow += c.length;
                chunks.length = 0;
                // 硬上限：防慢速灌水长期占住连接
                if (overflow > MAX_BODY_BYTES * 8) {
                    req.destroy();
                    settle(() => reject(Object.assign(new Error(`请求体过大（超过 ${Math.round(MAX_BODY_BYTES / 1024 / 1024)}MB）`), { statusCode: 413 })));
                }
                return;
            }
            size += c.length;
            chunks.push(c);
        });
        req.on('end', () => settle(() => {
            if (overflow > 0) {
                reject(Object.assign(new Error(`请求体过大（超过 ${Math.round(MAX_BODY_BYTES / 1024 / 1024)}MB）`), { statusCode: 413 }));
                return;
            }
            if (chunks.length === 0) {
                resolve({});
                return;
            }
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
            }
            catch {
                reject(Object.assign(new Error('请求体不是合法 JSON（已拒绝，避免按空对象继续写库）'), { statusCode: 400 }));
            }
        }));
        // 客户端中途断开：必须让 Promise 落地，否则 handler 永久挂起、连接与闭包常驻
        req.on('aborted', () => settle(() => reject(Object.assign(new Error('客户端提前断开连接'), { statusCode: 400 }))));
        req.on('error', (e) => settle(() => reject(e)));
    });
}
/**
 * 同源闸门。
 * 本 API 无鉴权且挂在 127.0.0.1，浏览器里的任意网页都能发"简单请求"触发副作用
 * （不校验 Content-Type 时，<form enctype="text/plain"> 就能构造出合法 JSON body）。
 * 这里拒绝跨站来源：带 Origin 且与 Host 不一致 → 403；Sec-Fetch-Site: cross-site 同理。
 * 服务端/CLI/脚本调用不带 Origin，照常放行。
 * 放行通道（A3 · 设计 §13.3，按优先级）：
 *   1. AUTOTEST_ALLOW_CROSS_ORIGIN=1 —— 完全放开（旧开关，保留给既有部署）；
 *   2. Origin 命中 AUTOTEST_CORS_ORIGINS 白名单 —— 分离部署的前端来源；
 *   3. 同源（Origin host == Host）—— 默认拓扑。
 */
function assertSameOrigin(req) {
    if (crossOriginFullyOpen())
        return;
    const originHeader = req.headers.origin ? String(req.headers.origin) : '';
    if (originHeader && isOriginAllowed(originHeader))
        return;
    const site = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
    if (site === 'cross-site') {
        throw Object.assign(new Error('拒绝跨站请求（Sec-Fetch-Site: cross-site）'), { statusCode: 403 });
    }
    const origin = req.headers.origin;
    if (!origin)
        return;
    if (origin === 'null') {
        throw Object.assign(new Error('拒绝来自不透明来源（Origin: null）的请求'), { statusCode: 403 });
    }
    let originHost = '';
    try {
        originHost = new URL(origin).host;
    }
    catch {
        originHost = '';
    }
    const reqHost = String(req.headers.host ?? '');
    if (!originHost || originHost !== reqHost) {
        throw Object.assign(new Error(`拒绝跨源请求：Origin=${origin} 与 Host=${reqHost} 不一致`), { statusCode: 403 });
    }
}
function send(res, status, data) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
}
/**
 * 整数查询参数钳制（必须同时给上下限）。
 *  - 缺省（null/undefined/''）要回落到默认值：`Number(null)` 是 0，若不先判空会被夹成下限 1，
 *    于是"没传 limit"变成"只返回 1 条"。
 *  - 只设上限也是个真实陷阱：SQLite 里 `LIMIT -1` 表示"无限制"，`?limit=-1` 会让整张表
 *    （含 logs/thinking 大字段）一次性返回；MySQL 下同一请求则直接语法错误 500。
 */
function clampInt(raw, def, min, max) {
    if (raw === null || raw === undefined || raw === '')
        return def;
    const n = Math.trunc(Number(raw));
    if (!Number.isFinite(n))
        return def;
    return Math.min(max, Math.max(min, n));
}
/**
 * 模型端点（baseUrl）校验。
 * 连通性测试会携带 `Authorization: Bearer <apiKey>` 请求该地址，所以 baseUrl 是"把密钥送出去"的方向：
 *  - 限定 http/https；
 *  - 拒绝链路本地/云元数据地址（169.254.0.0/16 等）——经典凭据窃取目标；
 *  - 环回与本网段刻意放行：本工具常见用法就是本机 ollama（种子里的 http://localhost:11434/v1），
 *    一刀切封掉会直接废掉内置默认模型。跨站写入风险由 assertSameOrigin 闸门承担。
 */
function assertSafeModelBaseUrl(raw) {
    const s = String(raw ?? '').trim();
    if (!s)
        throw Object.assign(new Error('baseUrl 必填'), { statusCode: 400 });
    let u;
    try {
        u = new URL(s);
    }
    catch {
        throw Object.assign(new Error(`baseUrl 不是合法 URL：${s}`), { statusCode: 400 });
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        throw Object.assign(new Error(`baseUrl 仅支持 http/https，收到 ${u.protocol}`), { statusCode: 400 });
    }
    const host = u.hostname.toLowerCase();
    const blocked = /^169\.254\./.test(host) ||
        host === 'metadata.google.internal' ||
        host === 'metadata' ||
        host === '[fd00:ec2::254]';
    if (blocked) {
        throw Object.assign(new Error(`出于安全考虑，不允许把模型端点指向链路本地/元数据地址：${host}`), { statusCode: 400 });
    }
    return s;
}
function errorStatus(e) {
    return e.statusCode ?? 500;
}
/**
 * 错误响应的对外形状（批次 6）。
 * 4xx：把可操作的说明原样回给调用方。
 * 5xx：只回通用文案 + ref —— 内部异常文本（SQL、路径、内部标识）属于信息泄露面，
 *      详情只进服务端日志，用户凭 ref 排查。
 */
export function httpErrorPayload(statusCode, e, ref = randomUUID().slice(0, 8)) {
    if (statusCode >= 500) {
        return {
            error: 'Internal Server Error',
            message: `服务器内部错误（ref=${ref}）：详情已写入服务端日志，可凭该编号排查`,
            statusCode,
            ref,
        };
    }
    const detail = e?.message ?? String(e);
    return { error: detail, message: detail, statusCode };
}
/** 组装 API 分发 handler（独立服务器与桌面端共用） */
export function makeApiHandler(llm) {
    defineRoutes(llm);
    return async (req, res) => {
        // 埋点（P0-3）：按路由模式聚合请求数与延迟；finally 统一出口（早 return 也覆盖）
        const startedAt = performance.now();
        const method = (req.method ?? 'GET').toUpperCase();
        let routeLabel = '(unmatched)';
        let statusCode = 500;
        try {
            await ensureReady();
            // A3（设计 §13.3）：白名单 Origin 的跨源请求。
            //  - 响应头：命中白名单即附加 CORS 头（res.setHeader 与后续 writeHead 合并，所有出口统一覆盖）；
            //  - 预检：OPTIONS → 204，不要求认证（浏览器预检不带 Authorization），也不进路由/鉴权；
            //    非白名单 Origin 的 OPTIONS 走下方 assertSameOrigin → 403。
            const originHeader = req.headers.origin ? String(req.headers.origin) : '';
            const corsAllowed = originHeader !== '' && isOriginAllowed(originHeader);
            if (corsAllowed) {
                for (const [k, v] of Object.entries(corsHeaders(originHeader)))
                    res.setHeader(k, v);
            }
            if (method === 'OPTIONS' && corsAllowed) {
                routeLabel = '(preflight)';
                statusCode = 204;
                res.writeHead(204);
                res.end();
                return;
            }
            assertSameOrigin(req);
            const url = new URL(req.url ?? '/', 'http://localhost');
            const path = url.pathname.replace(/^\/api\/autotest/, '') || '/';
            const query = url.searchParams;
            // 可观测出口（P0-3）：/metrics 独立分支——Prometheus 文本格式，不走 JSON 信封。
            // 含路由拓扑与调用量，认证开启时限 admin；关闭时直通（与其他路由一致）。
            if (path === '/metrics') {
                await enforceAuth(req, 'admin');
                routeLabel = '/metrics';
                statusCode = 200;
                res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
                res.end(renderMetrics());
                return;
            }
            // 路由匹配：静态段优先于参数段（两遍扫描）。
            // 历史教训：曾依赖注册顺序规避（见 /cases/export 的注释），但 /libraries/sheet
            // 仍被先注册的 /libraries/:id 捕获（id='sheet' → NaN → 404），线上真实中招。
            // 静态优先是各框架的通用语义，且没有任何处理器依赖"参数路由先于静态路由"。
            let matched = null;
            let params = {};
            for (let pass = 0; pass < 2 && !matched; pass++) {
                for (const r of routes) {
                    if (r.method !== method)
                        continue;
                    if (pass === 0 && r.keys.length > 0)
                        continue; // 第一遍只试纯静态路由
                    if (pass === 1 && r.keys.length === 0)
                        continue; // 第二遍只试含参数路由
                    const m = path.match(r.regex);
                    if (m) {
                        matched = r;
                        r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
                        break;
                    }
                }
            }
            if (!matched) {
                statusCode = 404;
                return send(res, 404, {
                    error: 'Not Found',
                    path,
                    message: `接口不存在：${method} ${path} —— 服务端可能未更新到最新版本，请重启宿主进程后重试`,
                });
            }
            routeLabel = matched.pattern;
            // 鉴权（P0-1）：路由匹配后、执行业务前。认证关闭时 enforceAuth 直通（零开销，既有部署无感知）。
            // 401/403 由下方既有 catch 统一出参；拒绝发生在读 body 之前，未认证请求不消耗解析成本。
            const auth = await enforceAuth(req, requiredRole(matched), { authOpen: matched.authOpen });
            const body = ['POST', 'PUT', 'PATCH'].includes(method) ? await readBody(req) : {};
            // 中央审批闸门：危险路由在执行业务前统一过闸（autoApprove 开启时直通，零开销）
            const gate = CENTRAL_APPROVALS[`${method} ${matched.pattern}`];
            if (gate) {
                const args = { params, query, body, req, auth };
                await requireApproval(gate.kind, gate.target(args), gate.payload ? gate.payload(args) : {}, requesterOf(auth));
            }
            if (matched.llm)
                await checkLlmRate();
            const data = await matched.handler({ params, query, body, req, auth });
            // 二进制下载（带元数据的 Buffer）：zip 报告等非 xlsx 场景
            if (data !== null && typeof data === 'object' && data.__binary === true) {
                const bin = data;
                statusCode = 200;
                res.writeHead(200, {
                    'Content-Type': bin.contentType,
                    'Content-Disposition': `attachment; filename="${bin.filename}"`,
                });
                res.end(bin.data);
                return;
            }
            if (Buffer.isBuffer(data)) {
                statusCode = 200;
                res.writeHead(200, {
                    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                    'Content-Disposition': 'attachment; filename="cases.xlsx"',
                });
                res.end(data);
                return;
            }
            statusCode = 200;
            send(res, 200, data);
        }
        catch (e) {
            statusCode = errorStatus(e);
            if (statusCode >= 500) {
                const payload = httpErrorPayload(statusCode, e);
                console.error(`[autotest] 5xx ref=${payload.ref} ${method} ${routeLabel} ::`, e);
                send(res, statusCode, payload);
            }
            else {
                send(res, statusCode, httpErrorPayload(statusCode, e));
            }
        }
        finally {
            // 埋点出口：计数 + 延迟直方图（秒）+ json 日志模式的请求行（文本模式自动跳过）
            const durationMs = performance.now() - startedAt;
            httpRequests.inc({ method, route: routeLabel, status: String(statusCode) });
            httpDuration.observe({ method, route: routeLabel }, durationMs / 1000);
            logger.request(method, routeLabel, statusCode, durationMs);
        }
    };
}
// ---------- 业务路由 ----------
// 插件版本（读 package.json，供 /health 暴露；用于核对运行进程加载的代码版本）
const PKG_VERSION = (() => {
    try {
        return String(JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version ?? 'unknown');
    }
    catch {
        return 'unknown';
    }
})();
function defineRoutes(llm) {
    if (defineRoutes.done)
        return;
    defineRoutes.done = true;
    // ---- health ----（免鉴权：LB 探活与桌面端就绪探测用）
    // primary：本进程是否在跑调度类任务（批次 4）。集群里应当恰好有一个 worker 为 true ——
    // 若全部 false，说明指派链路断了（旧实现 worker 1 崩溃后就是这样，定时任务永久停摆）。
    route('GET', '/health', async () => ({
        ok: true, service: 'autotest-server', version: PKG_VERSION, db: dbMode(), routes: routes.length,
        primary: isPrimaryWorker(), pid: process.pid, time: new Date().toISOString(),
    }), { authOpen: true });
    // A3（设计 §13.2/§13.3）：分离部署 runtime config。前端启动时读取，用于跨域拓扑下
    // 指定 apiBase/wsBase（AUTOTEST_PUBLIC_API_BASE / AUTOTEST_PUBLIC_WS_BASE，缺省空串 =
    // 同源默认）。authOpen：拓扑探测先于登录，不依赖密钥；无敏感信息（只有地址与特性开关）。
    route('GET', '/runtime-config', async () => ({
        edition: 'standalone',
        apiBase: String(process.env.AUTOTEST_PUBLIC_API_BASE ?? '').trim(),
        wsBase: String(process.env.AUTOTEST_PUBLIC_WS_BASE ?? '').trim(),
        features: { baseline: true, scenarioAssets: true, mdReport: true },
    }), { authOpen: true });
    // ---- 认证与 RBAC（P0-1）----
    // /auth/status 免鉴权：登录门需要在不带 key 时得知认证是否开启、当前身份是什么
    route('GET', '/auth/status', async ({ req }) => currentAuthContext(req), { authOpen: true });
    route('GET', '/auth/keys', async () => ({ items: await listApiKeys() }), { role: 'admin' });
    route('POST', '/auth/keys', async ({ body }) => {
        const b = (body ?? {});
        if (!b.name || !String(b.name).trim())
            throw Object.assign(new Error('name 必填'), { statusCode: 400 });
        const role = String(b.role ?? 'viewer');
        if (role !== 'admin' && role !== 'operator' && role !== 'viewer') {
            throw Object.assign(new Error('role 必须是 admin/operator/viewer'), { statusCode: 400 });
        }
        const created = await createApiKey({
            name: String(b.name),
            role: role,
            expiresInDays: b.expiresInDays !== undefined && Number.isFinite(Number(b.expiresInDays)) ? Number(b.expiresInDays) : undefined,
        });
        console.log(`[autotest] 创建 API Key #${created.id}「${created.name}」（role=${created.role}）—— 明文仅此一次返回，库内只存哈希`);
        return created;
    }, { role: 'admin' });
    route('DELETE', '/auth/keys/:id', async ({ params }) => {
        const ok = await revokeApiKey(Number(params.id));
        if (!ok)
            throw Object.assign(new Error('Key 不存在'), { statusCode: 404 });
        return { ok: true };
    }, { role: 'admin' });
    route('PUT', '/auth/settings', async ({ body }) => {
        const b = (body ?? {});
        if (b.enabled !== undefined)
            setSetting('auth.enabled', b.enabled === true);
        if (b.allowLocalBypass !== undefined)
            setSetting('auth.allowLocalBypass', b.allowLocalBypass === true);
        console.log(`[autotest] 认证设置更新：enabled=${authEnabled()} allowLocalBypass=${localBypassEnabled()}`);
        return { ok: true, enabled: authEnabled(), allowLocalBypass: localBypassEnabled() };
    }, { role: 'admin' });
    // ---- 技能供应链锁状态（P1-2，GET 默认 viewer 可看）----
    route('GET', '/skills', async () => verifySkillLock());
    // ---- 规则注入（B3：编码时纪律注入；GET 默认 viewer 可看）----
    // agent-tools 的 rules.inject 命令（CLI/MCP）经此调用；本地开发用 scripts/inject-rules.mjs。
    route('GET', '/rules/inject', async ({ query }) => {
        const paths = (query.get('paths') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
        const touches = (query.get('touches') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
        const budgetRaw = Number(query.get('budgetChars'));
        return injectRules({
            paths,
            touches,
            budgetChars: Number.isFinite(budgetRaw) && budgetRaw > 0 ? budgetRaw : undefined,
        });
    });
    // ---- 危险操作审批（P0-4）----
    // exec.autoApprove=true（默认）时这里只是空队列查看；关闭后危险操作在此排队等人批。
    // 列表/计数 viewer 可看（前端人工队列页要渲染）；决策限 operator（viewer 只读）。
    route('GET', '/approvals', async ({ query }) => {
        const status = query.get('status') ?? undefined;
        const items = await listApprovals(status);
        return { items, pending: await pendingApprovalCount() };
    });
    route('GET', '/approvals/pending-count', async () => ({ pending: await pendingApprovalCount() }));
    // 人工审批决策（P1 安全修复）：
    //   - 只允许 admin 决策（以前是 operator，等于"发起人自己批自己"）；
    //   - 决策人身份从鉴权上下文取，不再接受 body.decidedBy 自报（审计字段以前可随意伪造）；
    //   - 开启认证时禁止自批自决（发起人 == 决策人直接 403）。
    route('POST', '/approvals/:id/decide', async ({ params, body, auth }) => {
        const b = (body ?? {});
        if (b.decision !== 'approve' && b.decision !== 'reject')
            throw Object.assign(new Error('decision 必须是 approve/reject'), { statusCode: 400 });
        const decider = requesterOf(auth);
        const r = await decideApproval(Number(params.id), b.decision, decider, String(b.reason ?? ''), {
            forbidSelf: auth !== null,
        });
        console.log(`[autotest] 审批 #${params.id} → ${r.status}（by ${decider}）`);
        return r;
    }, { role: 'admin' });
    // ---- 工作区 ----
    route('GET', '/workspace/info', async () => {
        const setting = String(getSetting('app.workspace', '') || '').trim();
        return {
            configured: workspaceConfigured(),
            setting,
            effective: workspaceDir(),
            notice: workspaceNotice(),
        };
    });
    // 在服务器本机的资源管理器中打开（不存在则先创建）目录
    route('POST', '/workspace/open', async ({ body }) => {
        const requested = String(body.path ?? '').trim();
        const target = path.resolve(requested || workspaceDir());
        if (!/^[a-zA-Z]:[\\/]/.test(target) && !target.startsWith('/')) {
            throw Object.assign(new Error('路径非法：需为绝对路径'), { statusCode: 400 });
        }
        fs.mkdirSync(target, { recursive: true });
        const cmd = process.platform === 'win32' ? 'explorer' : process.platform === 'darwin' ? 'open' : 'xdg-open';
        // 必须挂 error 监听：ChildProcess 的 'error' 是事件而非 Promise，无人监听时会抛出未捕获异常，
        // 直接干掉整个 DSH 宿主进程（headless Linux 上没有 xdg-open 时必现）。
        // 该事件是异步的，此处只能记日志；目录本身已创建成功。
        const child = spawn(cmd, [target], { detached: true, stdio: 'ignore' });
        child.on('error', (e) => console.warn(`[autotest-server] 调起 ${cmd} 失败（目录已创建）：${e.message}`));
        child.unref();
        return { ok: true, opened: target };
    });
    // ---- 系统配置 ----
    route('GET', '/settings', async () => getAllSettings());
    route('PUT', '/settings/:key', async ({ params, body }) => {
        const { value } = body;
        if (value === undefined)
            throw Object.assign(new Error('value 必填'), { statusCode: 400 });
        // params.key 在路由层已经 decodeURIComponent 过一次，这里不能再解（含 % 的键会抛 URIError）
        const key = params.key;
        // 敏感键：如果客户端回传的是脱敏回显（••••），视为"不改动"，绝不能拿掩码覆盖真实凭据
        if (SECRET_SETTING_KEYS[key] && isMaskedSecret(value)) {
            return { ok: true, key, value: maskSettingValue(key, getSetting(key, '')), unchanged: true };
        }
        setSetting(key, value);
        return { ok: true, key, value: maskSettingValue(key, value) };
    }, { role: 'admin' });
    // ---- libraries ----
    route('GET', '/libraries', async ({ query }) => {
        const q = query.get('q') ?? '';
        const page = Math.max(1, Number(query.get('page')) || 1);
        const pageSize = Math.min(100, Math.max(1, Number(query.get('pageSize')) || 20));
        const cursor = Number(query.get('cursor')) || 0;
        return withCache(`libs:${page}:${pageSize}:${q}:${cursor}`, () => withRead(async (db) => {
            const like = `%${q}%`;
            const conds = [];
            if (q)
                conds.push('(l.name LIKE @like OR l.description LIKE @like)');
            if (cursor)
                conds.push('l.id < @cursor');
            const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
            const order = cursor ? 'l.id DESC' : 'l.id';
            const total = (await db.prepare(`SELECT COUNT(*) AS n FROM libraries l ${where}`).get({ like, cursor }))?.n ?? 0;
            // 有用例的库数：前端"用例库覆盖率"必须用全量聚合值。
            // 它只能从 items 里数当页的（被 pageSize 上限截断），除以真实 total 会得出被低估的覆盖率。
            const withCases = (await db.prepare(`SELECT COUNT(*) AS n FROM libraries l ${where ? `${where} AND` : 'WHERE'} EXISTS (SELECT 1 FROM cases c WHERE c.library_id = l.id)`).get({ like, cursor }))?.n ?? 0;
            const rows = await db.prepare(`
        SELECT l.*, (SELECT COUNT(*) FROM cases c WHERE c.library_id = l.id) AS case_count
        FROM libraries l ${where} ORDER BY ${order} LIMIT @limit OFFSET @offset`).all({ like, cursor, limit: pageSize, offset: (page - 1) * pageSize });
            const nextCursor = rows.length > 0 ? Number(rows[rows.length - 1].id) : null;
            return { items: rows.map(mapLibrary), total, withCases, page, pageSize, nextCursor };
        }));
    });
    route('GET', '/libraries/:id', async ({ params }) => {
        return withCache(`lib:${params.id}`, async () => {
            const db = getDb();
            const row = await db.prepare(`SELECT l.*, (SELECT COUNT(*) FROM cases c WHERE c.library_id = l.id) AS case_count FROM libraries l WHERE l.id = ?`)
                .get(Number(params.id));
            if (!row)
                throw Object.assign(new Error('库不存在'), { statusCode: 404 });
            return mapLibrary(row);
        });
    });
    // ---- 三方库测试表（xlsx）→ 库表 同步 ----
    //
    // 分工：xlsx 是人维护的库清单（有哪些库、对应哪个仓库/子目录），db 是 Agent 维护的运行时事实
    // （包名、入口 Ability、同步状态…）。所以同步**单向**且只写人维护的那两列，
    // 绝不覆盖包名，也绝不删除库表里有、表里没有的库（删库会级联删用例与执行历史）。
    route('GET', '/libraries/sheet', async () => {
        const { file, exists } = resolveSheetPath();
        return { file, exists, configuredPath: String(getSetting('libraries.xlsxPath', '') || '') };
    });
    // ---- R0：目录引导状态 ----
    //
    // 让两个端（独立 Web / 桌面端）都能自证"内置的三方库测试表导进来没有"：
    // 349 行的表少一行没人会发现，所以问题行必须带行号原样透出。
    // 路由是静态段，匹配器静态优先（两遍扫描），不会被 /libraries/:id 捕获。
    route('GET', '/libraries/catalog', async () => {
        return await catalogStatus();
    });
    route('POST', '/libraries/sync-sheet', async ({ body, query }) => {
        const b = (body ?? {});
        const apply = b.apply === true || ['1', 'true', 'yes'].includes(String(query.get('apply') ?? '').toLowerCase());
        const r = await syncLibrariesFromSheet({ file: b.file ? String(b.file) : undefined, apply });
        if (apply) {
            invalidateCaseCaches();
            console.log(`[autotest] 三方库测试表同步：新增 ${r.plan.added.length} / 更新 ${r.plan.updated.length} / 无变化 ${r.plan.unchanged.length} / 仅库中存在 ${r.plan.dbOnly.length} / 跳过 ${r.plan.problems.length}`);
        }
        return {
            file: r.file, total: r.total, applied: r.applied, header: r.header,
            counts: {
                added: r.plan.added.length, updated: r.plan.updated.length,
                unchanged: r.plan.unchanged.length, dbOnly: r.plan.dbOnly.length, problems: r.plan.problems.length,
            },
            plan: r.plan,
        };
    });
    // 反向导出：把库表里的事实写成一份**新文件**给人看（不写回人维护的那份表）
    route('POST', '/libraries/export-sheet', async ({ body }) => {
        const b = (body ?? {});
        const r = await exportLibrariesSheet(b.file ? String(b.file) : undefined);
        console.log(`[autotest] 库状态导出：${r.rows} 行 → ${r.file}`);
        return r;
    });
    // ---- R1：环境纵轴（脚本资产 + 环境画像 + 环境准备运行）----
    //
    // 这一组路由是「从克隆代码到装上包」的入口。三条设计要点：
    //  1. 契约即数据：脚本资产的输入/输出/失败分类/审批等级都在契约里（envkit/contract.ts），
    //     API 只做转发，不在路由层重复实现校验逻辑；
    //  2. 环境准备是长任务：run 是异步的，前端拿 run id 轮询/WS 订阅步骤进度，
    //     不占着 HTTP 连接等几十分钟；
    //  3. 审批复用同一套闸门：approval 级别非 none 的步骤走 requireApproval，
    //     autoApprove 默认放行（企业部署关掉它即进入审批模式）。
    route('GET', '/env/scripts', async () => {
        const scripts = await listScripts();
        const drift = await detectContractDrift();
        return {
            items: scripts.map((s) => ({
                id: s.id, summary: s.summary, version: s.version, approval: s.approval,
                enabled: s.enabled, builtin: s.builtin, sha256: s.sha256,
                inputs: s.contract.inputs, outputs: s.contract.outputs,
                appliesWhen: s.contract.applies_when, failureTaxonomy: s.contract.failure_taxonomy,
                idempotent: s.contract.idempotent, timeoutSec: s.contract.timeout_sec,
            })),
            drift,
            failureLabels: FAILURE_LABEL,
            exitCodes: EXIT_CODES,
        };
    });
    route('GET', '/env/scripts/:id', async ({ params }) => {
        const s = await getScript(params.id);
        if (!s)
            throw Object.assign(new Error(`脚本资产不存在：${params.id}`), { statusCode: 404 });
        const problems = validateContract(s.contract);
        return { ...s, contractProblems: problems };
    });
    // 把内置脚本播种进 DB（幂等；人改过的行不动）。首次启动由 bootstrap 调用，
    // 这里暴露出来是为了「升级后新增了内置脚本」能手动补播种。
    route('POST', '/env/scripts/seed', async () => {
        const r = await seedBuiltinScripts();
        const report = await validateAllScripts();
        return { ...r, validation: report };
    });
    route('GET', '/env/profiles', async ({ query }) => {
        const libraryId = Number(query.get('libraryId')) || 0;
        const cond = libraryId ? 'WHERE p.library_id = ?' : '';
        const args = libraryId ? [libraryId] : [];
        const rows = await getDb().prepare(`SELECT p.*, l.name AS library_name,
              (SELECT COUNT(*) FROM env_profile_steps s WHERE s.profile_id = p.id) AS step_count,
              (SELECT COUNT(*) FROM env_runs r WHERE r.profile_id = p.id) AS run_count,
              (SELECT status FROM env_runs r WHERE r.profile_id = p.id ORDER BY id DESC LIMIT 1) AS last_run_status
       FROM env_profiles p LEFT JOIN libraries l ON l.id = p.library_id ${cond} ORDER BY p.id DESC LIMIT 200`).all(...args);
        return {
            items: rows.map((r) => ({
                id: Number(r.id), libraryId: Number(r.library_id), libraryName: String(r.library_name ?? ''),
                name: String(r.name), status: String(r.status), presetKind: String(r.preset_kind ?? ''),
                source: String(r.source ?? ''), confidence: Number(r.confidence ?? 50),
                stepCount: Number(r.step_count ?? 0), runCount: Number(r.run_count ?? 0),
                lastRunStatus: String(r.last_run_status ?? ''),
                toolchain: (() => { try {
                    return JSON.parse(String(r.toolchain_json ?? '{}'));
                }
                catch {
                    return {};
                } })(),
                components: (() => { try {
                    return JSON.parse(String(r.components_json ?? '{}'));
                }
                catch {
                    return {};
                } })(),
                confirmedAt: r.confirmed_at ?? null,
                updatedAt: String(r.updated_at ?? ''),
            })),
        };
    });
    route('GET', '/env/profiles/:id', async ({ params }) => {
        const id = Number(params.id);
        const row = await getDb().prepare('SELECT * FROM env_profiles WHERE id = ?').get(id);
        if (!row)
            throw Object.assign(new Error('环境画像不存在'), { statusCode: 404 });
        const steps = await loadProfileSteps(id);
        return {
            id, libraryId: Number(row.library_id), name: String(row.name), status: String(row.status),
            presetKind: String(row.preset_kind ?? ''), source: String(row.source ?? ''),
            confidence: Number(row.confidence ?? 50),
            toolchain: (() => { try {
                return JSON.parse(String(row.toolchain_json ?? '{}'));
            }
            catch {
                return {};
            } })(),
            components: (() => { try {
                return JSON.parse(String(row.components_json ?? '{}'));
            }
            catch {
                return {};
            } })(),
            steps,
        };
    });
    route('POST', '/env/profiles', async ({ body }) => {
        const b = (body ?? {});
        const libraryId = Number(b.libraryId);
        if (!libraryId)
            throw Object.assign(new Error('libraryId 必填'), { statusCode: 400 });
        const name = String(b.name ?? '').trim();
        if (!name)
            throw Object.assign(new Error('name 必填'), { statusCode: 400 });
        const lib = await getDb().prepare('SELECT id FROM libraries WHERE id = ?').get(libraryId);
        if (!lib)
            throw Object.assign(new Error('库不存在'), { statusCode: 404 });
        const t = now();
        const ins = await getDb().prepare(`INSERT INTO env_profiles
      (library_id, name, status, preset_kind, toolchain_json, components_json, source, confidence, knowledge_refs, confirmed_by, confirmed_at, created_at, updated_at)
      VALUES (?, ?, 'draft', ?, ?, ?, 'manual', ?, '[]', '', NULL, ?, ?)`)
            .run(libraryId, name, String(b.presetKind ?? ''), JSON.stringify(b.toolchain ?? {}), JSON.stringify(b.components ?? {}), Math.max(0, Math.min(100, Number(b.confidence ?? 60))), t, t);
        const profileId = Number(ins.lastInsertRowid);
        // 步骤落库：校验脚本存在 + 参数可解析，避免建出一份跑不起来的画像
        const problems = [];
        let seq = 0;
        for (const s of b.steps ?? []) {
            seq++;
            const script = await getScript(String(s.scriptId));
            if (!script) {
                problems.push(`第 ${seq} 步：脚本不存在 ${s.scriptId}`);
                continue;
            }
            if (!script.enabled) {
                problems.push(`第 ${seq} 步：脚本已禁用 ${s.scriptId}`);
                continue;
            }
            const { resolveParams } = await import('../services/envkit/contract.js');
            const resolved = resolveParams(script.contract, s.params ?? {});
            if (!resolved.ok)
                problems.push(`第 ${seq} 步（${s.scriptId}）：${resolved.problems.join('；')}`);
            await getDb().prepare(`INSERT INTO env_profile_steps (profile_id, seq, script_id, params_json, required, skip_if, created_at)
        VALUES (?, ?, ?, ?, ?, '', ?)`)
                .run(profileId, seq, script.id, JSON.stringify(resolved.params), s.required === false ? 0 : 1, t);
        }
        return { id: profileId, problems, stepCount: seq };
    });
    route('DELETE', '/env/profiles/:id', async ({ params }) => {
        const id = Number(params.id);
        const row = await getDb().prepare('SELECT id FROM env_profiles WHERE id = ?').get(id);
        if (!row)
            throw Object.assign(new Error('环境画像不存在'), { statusCode: 404 });
        await getDb().prepare('DELETE FROM env_profile_steps WHERE profile_id = ?').run(id);
        await getDb().prepare('DELETE FROM env_profiles WHERE id = ?').run(id);
        return { ok: true };
    });
    route('POST', '/env/profiles/:id/run', async ({ params, body }) => {
        const id = Number(params.id);
        const b = (body ?? {});
        const row = await getDb().prepare('SELECT id FROM env_profiles WHERE id = ?').get(id);
        if (!row)
            throw Object.assign(new Error('环境画像不存在'), { statusCode: 404 });
        // 长任务：同步执行但立即返回 run 概要（前端「环境」页按 run id 拉步骤明细）。
        // 批次流水线（R2）会用同一函数并传 AbortSignal。
        const r = await runEnvProfile({
            profileId: id, trigger: b.trigger ?? 'manual', cwd: b.cwd ? String(b.cwd) : undefined,
            commit: b.commit ? String(b.commit) : undefined,
            allowCache: b.allowCache !== false,
        });
        return r;
    });
    route('GET', '/env/runs', async ({ query }) => {
        const libraryId = Number(query.get('libraryId')) || 0;
        const limit = Math.min(100, Math.max(1, Number(query.get('limit')) || 30));
        const cond = libraryId ? 'WHERE r.library_id = ?' : '';
        const args = libraryId ? [libraryId] : [];
        const rows = await getDb().prepare(`SELECT r.*, l.name AS library_name FROM env_runs r
       LEFT JOIN libraries l ON l.id = r.library_id ${cond} ORDER BY r.id DESC LIMIT ${limit}`).all(...args);
        return {
            items: rows.map((r) => ({
                id: Number(r.id), runNo: String(r.run_no), profileId: Number(r.profile_id),
                libraryId: Number(r.library_id), libraryName: String(r.library_name ?? ''),
                status: String(r.status), trigger: String(r.trigger ?? ''),
                cachedFrom: r.cached_from ?? null,
                durationMs: Number(r.duration_ms ?? 0), error: String(r.error ?? ''),
                createdAt: String(r.created_at ?? ''),
            })),
        };
    });
    route('GET', '/env/runs/:id', async ({ params }) => {
        const id = Number(params.id);
        const row = await getDb().prepare('SELECT * FROM env_runs WHERE id = ?').get(id);
        if (!row)
            throw Object.assign(new Error('环境运行记录不存在'), { statusCode: 404 });
        const steps = await getDb().prepare('SELECT * FROM env_run_steps WHERE run_id = ? ORDER BY seq').all(id);
        return {
            id, runNo: String(row.run_no), profileId: Number(row.profile_id), libraryId: Number(row.library_id),
            status: String(row.status), cachedFrom: row.cached_from ?? null,
            durationMs: Number(row.duration_ms ?? 0), error: String(row.error ?? ''),
            steps: steps.map((s) => ({
                seq: Number(s.seq), scriptId: String(s.script_id), status: String(s.status),
                exitCode: s.exit_code ?? null, failureKind: String(s.failure_kind ?? ''),
                artifacts: (() => { try {
                    return JSON.parse(String(s.artifacts_json ?? '[]'));
                }
                catch {
                    return [];
                } })(),
                logPath: String(s.log_path ?? ''), durationMs: Number(s.duration_ms ?? 0),
            })),
        };
    });
    // 失败归类试算（不执行脚本，只把一段输出归类）——前端「环境」页的失败说明与自检共用。
    route('POST', '/env/classify', async ({ body }) => {
        const b = (body ?? {});
        const c = classifyFailure({
            exitCode: Number(b.exitCode ?? 1), output: String(b.output ?? ''),
            taxonomy: (b.taxonomy ?? []),
        });
        return { ...c, label: FAILURE_LABEL[c.kind] ?? c.kind };
    });
    // ---- R2：全量库采集（L0 画像 + 预设匹配 + 资源登记）----
    //
    // 全量规模化的入口：一个批次跑 N 个库的 L0→L1，受控并发、断点续跑、单库失败隔离。
    // 批次是长任务，前端按批次 id 轮询进度（env run 同款思路）。
    route('POST', '/survey/batches', async ({ body }) => {
        const b = (body ?? {});
        const scope = ['all', 'kinds', 'ids'].includes(String(b.scope)) ? String(b.scope) : 'all';
        const kinds = Array.isArray(b.kinds) ? b.kinds : undefined;
        const ids = Array.isArray(b.ids) ? b.ids.map(Number).filter((n) => Number.isFinite(n) && n > 0) : undefined;
        if (scope === 'kinds' && (!kinds || kinds.length === 0)) {
            throw Object.assign(new Error('scope=kinds 时必须给出 kinds'), { statusCode: 400 });
        }
        if (scope === 'ids' && (!ids || ids.length === 0)) {
            throw Object.assign(new Error('scope=ids 时必须给出 ids'), { statusCode: 400 });
        }
        const r = await runSurveyBatch({
            scope: scope, kinds: kinds, ids,
            concurrency: b.concurrency ? Number(b.concurrency) : undefined,
        });
        console.log(`[autotest] 全量采集批次：共 ${r.total} · 完成 ${r.done} · 需 LLM ${r.needsLlm} · 失败 ${r.failed} · 跳过 ${r.skipped}（${(r.durationMs / 1000).toFixed(1)}s）`);
        return r;
    }, { role: 'operator' });
    route('GET', '/survey/stats', async () => {
        return await surveyStats();
    }, { role: 'viewer' });
    route('GET', '/survey/batches/:id', async ({ params }) => {
        const id = Number(params.id);
        const row = await getDb().prepare('SELECT * FROM library_survey_batches WHERE id = ?').get(id);
        if (!row)
            throw Object.assign(new Error('采集批次不存在'), { statusCode: 404 });
        const runs = await getDb().prepare(`SELECT r.*, l.name AS library_name FROM library_survey_runs r
       LEFT JOIN libraries l ON l.id = r.library_id
       WHERE r.batch_id = ? ORDER BY r.id LIMIT 500`).all(id);
        return {
            id, batchNo: String(row.batch_no), scope: String(row.scope), total: Number(row.total),
            done: Number(row.done), failed: Number(row.failed), skipped: Number(row.skipped),
            needsLlm: Number(row.needs_llm), status: String(row.status), concurrency: Number(row.concurrency),
            startedAt: row.started_at ?? null,
            finishedAt: row.finished_at ?? null,
            runs: runs.map((r) => ({
                libraryId: Number(r.library_id), libraryName: String(r.library_name ?? ''),
                status: String(r.status), failureKind: String(r.failure_kind ?? ''),
                failureWhat: String(r.failure_what ?? ''), needsLlm: Number(r.needs_llm ?? 0) === 1,
                llmReason: String(r.llm_reason ?? ''), durationMs: Number(r.duration_ms ?? 0),
            })),
        };
    }, { role: 'viewer' });
    // 单库采集（批次之外手动跑一个；断点续跑由 batch 负责，这里强制重扫）
    route('POST', '/survey/libraries/:id', async ({ params }) => {
        const id = Number(params.id);
        const r = await surveyLibrary(id, {});
        return r;
    }, { role: 'operator' });
    // ---- R2：测试资源（登记 / 合成 / 清单 / 临期）----
    route('GET', '/resources', async ({ query }) => {
        const kind = query.get('kind') ?? undefined;
        const scopeKey = query.get('scopeKey') ?? undefined;
        const items = await listResources({
            kind: kind ? kind : undefined,
            scopeKey: scopeKey ?? undefined,
        });
        return {
            items: items.map((r) => ({
                resourceId: r.resourceId, kind: r.kind, origin: r.origin, scopeKind: r.scopeKind, scopeKey: r.scopeKey,
                libraryId: r.libraryId, generator: r.generator, filePath: r.filePath, sha256: r.fileSha256,
                size: r.fileSize, validated: r.validated, problems: r.validProblems, intent: r.intent,
                reuseCount: r.reuseCount, expiresAt: r.expiresAt,
            })),
        };
    }, { role: 'viewer' });
    route('POST', '/resources/synthesize', async ({ body }) => {
        const b = (body ?? {});
        const kind = String(b.kind ?? 'animation');
        if (!['animation', 'storage', 'network', 'codec', 'ui_component'].includes(kind)) {
            throw Object.assign(new Error(`不支持的类别：${kind}`), { statusCode: 400 });
        }
        const r = await registerSyntheticForKind(kind);
        return r;
    }, { role: 'operator' });
    route('GET', '/resources/expiring', async () => {
        const items = await expiringCerts();
        return { items: items.map((r) => ({ resourceId: r.resourceId, expiresAt: r.expiresAt, intent: r.intent })) };
    }, { role: 'viewer' });
    route('POST', '/resources/:id/reuse', async ({ params }) => {
        await bumpReuse(params.id);
        return { ok: true };
    }, { role: 'operator' });
    // ---- R2：预设库（有哪些类别有开箱方案）----
    route('GET', '/survey/presets', async () => {
        return { kinds: availablePresetKinds(), root: presetsRoot() };
    }, { role: 'viewer' });
    // ---- R3：L2 LLM 增量采集（只跑 L0/L1 搞不定的差异库）----
    //
    // 为什么单独一组路由：L2 花 token，必须可控——能指定库、能限条数、
    // 结果要能看出"哪些库解决了、哪些只是转去问人"。批量跑则由前端按需触发。
    route('POST', '/survey/l2', async ({ body }) => {
        const b = (body ?? {});
        const ids = Array.isArray(b.ids) ? b.ids.map(Number).filter((n) => Number.isFinite(n) && n > 0) : undefined;
        const r = await runL2Increment(llm, {
            ids, limit: b.limit ? Number(b.limit) : undefined,
            // taskId 透传：token 记账与 agent.maxTokensPerTask 预算闸门都按它归集。
            // 不传则 L2 花的 token 不归属任何任务、预算闸门失效（L2 是唯一花 token 的环节）。
            taskId: b.taskId && Number.isFinite(Number(b.taskId)) ? Number(b.taskId) : undefined,
        });
        console.log(`[autotest] L2 增量采集：处理 ${r.processed} · 解决 ${r.resolved} · 待确认 ${r.queued} · 失败 ${r.failed} · 跳过 ${r.skipped}`);
        return r;
    }, { role: 'operator' });
    // 待 L2 处理的库清单（前端「全量分析」页展示"还有多少库要花 token"）
    route('GET', '/survey/l2/pending', async ({ query }) => {
        const limit = Math.min(200, Math.max(1, Number(query.get('limit')) || 50));
        const rows = await getDb().prepare(`SELECT l.id, l.name, r.llm_reason, f.kind, f.kind_reason, f.confidence
       FROM library_survey_runs r
       JOIN libraries l ON l.id = r.library_id
       LEFT JOIN library_facts f ON f.library_id = l.id
       WHERE r.needs_llm = 1 AND r.status = 'needs_llm'
       ORDER BY l.id LIMIT ?`).all(limit);
        return {
            items: rows.map((r) => ({
                libraryId: Number(r.id), libraryName: String(r.name), llmReason: String(r.llm_reason ?? ''),
                kind: String(r.kind ?? 'unknown'), kindReason: String(r.kind_reason ?? ''), confidence: Number(r.confidence ?? 0),
            })),
        };
    }, { role: 'viewer' });
    // ---- P2：接口面提取（导出符号 + demo 资产）----
    //
    // 这是覆盖矩阵的分母：没有一份完整、可定位的符号清单，"哪些接口没被测到"就是不可证伪的。
    route('POST', '/libraries/:id/extract-api', async ({ params }) => {
        const id = Number(params.id);
        const row = await getDb().prepare('SELECT id, name, repo_url, repo_subpath, last_commit, current_version FROM libraries WHERE id = ?')
            .get(id);
        if (!row)
            throw Object.assign(new Error('库不存在'), { statusCode: 404 });
        const r = await runApiExtraction(row);
        if (!r.ok)
            throw Object.assign(new Error(r.reason ?? '接口提取失败'), { statusCode: 400 });
        console.log(`[autotest] 接口提取 #${id} ${row.name}：入口 ${r.entryFile} · 符号 ${r.symbols} · demo 调用点 ${r.callSites}（单元测试 ${r.testCallSites}）· 问题 ${r.problems.length}`);
        return r;
    });
    route('GET', '/libraries/:id/api-symbols', async ({ params, query }) => {
        const id = Number(params.id);
        const row = await getDb().prepare('SELECT id, name FROM libraries WHERE id = ?').get(id);
        if (!row)
            throw Object.assign(new Error('库不存在'), { statusCode: 404 });
        const { version, symbols } = await loadStoredSymbols(id, query.get('version') ?? undefined);
        const demoAssets = await getDb().prepare(`SELECT kind, name, page_path, source_file, source_line, snippet, mutability
       FROM demo_assets WHERE library_id = ? AND library_version = ? ORDER BY kind, name, source_line LIMIT 2000`).all(id, version);
        const call = symbols.filter((s) => s.demoCallCount > 0).length;
        return {
            libraryId: id, name: row.name, version,
            counts: {
                total: symbols.length,
                demoUsed: call,
                testOnly: symbols.filter((s) => s.demoCallCount === 0 && s.testCallCount > 0).length,
                unused: symbols.filter((s) => s.demoCallCount === 0 && s.testCallCount === 0).length,
            },
            symbols,
            demoAssets: demoAssets.map((a) => ({
                kind: a.kind, name: a.name, pagePath: a.page_path, sourceFile: a.source_file,
                sourceLine: a.source_line, snippet: a.snippet, mutability: a.mutability,
            })),
        };
    });
    // ---- P9：知识库（LLM wiki，无向量）----
    //
    // md 是唯一事实来源（workspace/knowledge/wiki/**），DB 只是索引。
    // 检索是纯函数：作用域键精确命中 + 关键词命中，命中理由可逐字解释（不是相似度黑盒）。
    route('GET', '/knowledge', async ({ query }) => {
        const { entries, broken } = loadEntriesFromDisk();
        const scopeKind = query.get('scopeKind');
        const kind = query.get('kind');
        const status = query.get('status');
        const q = (query.get('q') ?? '').toLowerCase();
        const filtered = entries.filter((e) => (!scopeKind || e.scopeKind === scopeKind)
            && (!kind || e.kind === kind)
            && (!status || e.status === status)
            && (!q || `${e.title} ${e.keywords.join(' ')} ${e.scopeKey}`.toLowerCase().includes(q)));
        const byStatus = {};
        const byKind = {};
        for (const e of entries) {
            byStatus[e.status] = (byStatus[e.status] ?? 0) + 1;
            byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
        }
        return { total: entries.length, broken, byStatus, byKind, wikiRoot: wikiRoot(), entries: filtered };
    });
    route('POST', '/knowledge', async ({ body }) => {
        const b = (body ?? {});
        if (!b.title || !b.scopeKind)
            throw Object.assign(new Error('缺少 title 或 scopeKind'), { statusCode: 400 });
        const e = await saveEntry({
            id: b.id || `kn-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${String(Date.now()).slice(-4)}`,
            scopeKind: b.scopeKind, scopeKey: String(b.scopeKey ?? ''), kind: b.kind ?? 'human_verdict',
            title: b.title, keywords: b.keywords ?? [], status: b.status ?? 'ai_draft',
            confidence: b.confidence ?? 50, evidence: b.evidence ?? [], body: b.body ?? '',
            createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        });
        console.log(`[autotest] 写入知识条目 ${e.id}（${e.scopeKind}/${e.scopeKey} · ${e.kind}）`);
        return e;
    });
    // 知识确认（批次 7 收紧）：
    //  - 只能 admin 决策：人工确认是信任决定，operator 不该能自己确认自己产出的经验；
    //  - 确认人来自鉴权上下文（不再匿名），写进响应并打日志，便于追溯谁背的书。
    route('POST', '/knowledge/confirm', async ({ body, auth }) => {
        const b = (body ?? {});
        const { entries } = loadEntriesFromDisk();
        const e = entries.find((x) => x.id === b.id);
        if (!e)
            throw Object.assign(new Error('知识条目不存在'), { statusCode: 404 });
        // 生命周期纪律：没有证据的结论不允许标为人工确认（知识库不能收传闻）
        const can = canConfirm(e);
        if (!can.ok)
            throw Object.assign(new Error(can.reason), { statusCode: 400 });
        const saved = await saveEntry({ ...e, status: 'human_confirmed' });
        const confirmedBy = auth ? (auth.keyId ? `key#${auth.keyId}` : `via:${auth.via ?? 'unknown'}`) : 'web';
        console.log(`[autotest] 知识条目确认 ${saved.id}：${saved.title}（by ${confirmedBy}）`);
        return { ...saved, confirmedBy };
    }, { role: 'admin' });
    route('POST', '/knowledge/status', async ({ body, auth }) => {
        const b = (body ?? {});
        const wanted = String(b.status);
        if (!['ai_draft', 'human_confirmed', 'rejected', 'deprecated'].includes(wanted)) {
            throw Object.assign(new Error(`非法的知识状态：${wanted}`), { statusCode: 400 });
        }
        // 批次 7：不允许从状态接口直接跳到 human_confirmed —— 那会绕过"必须有证据"的确认闸门。
        // 人工确认一律走 POST /knowledge/confirm（带 evidence 校验 + 记录确认人）。
        if (wanted === 'human_confirmed') {
            throw Object.assign(new Error('人工确认请走 POST /knowledge/confirm（需要证据校验）：状态接口只用于 ai_draft / rejected / deprecated'), { statusCode: 400 });
        }
        const { entries } = loadEntriesFromDisk();
        const e = entries.find((x) => x.id === b.id);
        if (!e)
            throw Object.assign(new Error('知识条目不存在'), { statusCode: 404 });
        const saved = await saveEntry({ ...e, status: wanted });
        const by = auth ? (auth.keyId ? `key#${auth.keyId}` : `via:${auth.via ?? 'unknown'}`) : 'web';
        console.log(`[autotest] 知识条目状态变更 ${saved.id} → ${wanted}（by ${by}）`);
        return saved;
    }, { role: 'admin' });
    route('POST', '/knowledge/rebuild', async () => {
        const r = await rebuildIndex();
        console.log(`[autotest] 知识索引重建：${r.total} 条${r.broken.length ? ` · 跳过坏文件 ${r.broken.length}` : ''}`);
        return r;
    });
    /** 检索预览：让人看到"换成任务时会注入哪些条目、为什么"（注入不是黑盒）。 */
    route('POST', '/knowledge/retrieve', async ({ body }) => {
        const b = (body ?? {});
        const { entries } = loadEntriesFromDisk();
        const r = retrieve({ ...b }, entries, b.budgetChars ?? 1500);
        return {
            selected: r.selected.map((e) => ({ id: e.id, title: e.title, scopeKind: e.scopeKind, kind: e.kind, status: e.status, confidence: e.confidence })),
            why: r.scored.slice(0, 20).map((s) => ({ id: s.entry.id, title: s.entry.title, score: s.score, why: s.why })),
            truncated: r.truncated,
            text: renderInjection(r.selected),
        };
    });
    // ---- P10：Agent 绑定（阶段即接口）----
    route('GET', '/agent/stages', async () => ({ stages: STAGES }));
    route('GET', '/agent/bindings', async ({ query }) => {
        const libId = query.get('libraryId') ? Number(query.get('libraryId')) : null;
        return { libraryId: libId, bindings: await listResolvedBindings(libId) };
    });
    /** 全部覆盖记录（原始行，不解析）：Agent 页用它标出「哪些库覆盖了哪些阶段」。 */
    route('GET', '/agent/overrides', async () => ({ bindings: await listAllBindings() }));
    /** 变更审计：谁在什么时候把哪个阶段从什么改成了什么（Agent 页的「变更记录」）。 */
    route('GET', '/agent/audit', async ({ query }) => ({ entries: await listAudit({ stage: query.get('stage') ?? undefined, limit: Number(query.get('limit') ?? 50) }) }));
    route('POST', '/agent/bindings', async ({ body, auth }) => {
        const b = (body ?? {});
        const actor = requesterOf(auth);
        const r = await upsertBinding({
            stage: String(b.stage ?? ''), scope: b.scope === 'library' ? 'library' : 'global', libraryId: b.libraryId ?? null,
            kind: (b.kind ?? 'builtin'), promptId: b.promptId ?? null, skillPath: b.skillPath,
            model: b.model, params: b.params, externalCmd: b.externalCmd, actor,
        });
        console.log(`[autotest] Agent 绑定更新（by ${actor}）：${bindingTraceLine(r)}`);
        return r;
    }, { role: 'admin' });
    route('DELETE', '/agent/bindings/:id', async ({ params, auth }) => deleteBinding(Number(params.id), requesterOf(auth)), { role: 'admin' });
    /** 外部 agent 可用性体检（不做实际调用，只看命令是否在 PATH 里）。 */
    route('GET', '/agent/external-check', async ({ query }) => externalCmdAvailable(query.get('cmd') ?? ''));
    /**
     * 最小 MCP 服务端（JSON-RPC 2.0 over HTTP）：initialize / tools/list / tools/call。
     *
     * 这是"外部 agent 用同一份约定接入"的落点（设计 §8.4）。刻意只实现核心三个方法：
     * 不实现 stdio 传输、resources/prompts、会话协商等 —— 够用且每一处行为都可核对。
     */
    route('POST', '/mcp', async ({ body }) => {
        const req = (body ?? {});
        if (req.jsonrpc !== '2.0' || !req.method) {
            return rpcError(req.id ?? null, JSONRPC.INVALID_REQUEST, '需要 JSON-RPC 2.0 请求（含 jsonrpc 与 method）');
        }
        if (req.method === 'initialize')
            return rpcResult(req.id, mcpInitializeResult());
        if (req.method === 'tools/list')
            return rpcResult(req.id, { tools: mcpTools() });
        if (req.method === 'tools/call') {
            const { name, arguments: args } = (req.params ?? {});
            try {
                const payload = await callMcpTool(String(name ?? ''), args ?? {});
                return rpcResult(req.id, { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] });
            }
            catch (e) {
                const err = e;
                return rpcError(req.id, JSONRPC.INVALID_PARAMS, err.message, { statusCode: err.statusCode ?? 500 });
            }
        }
        return rpcError(req.id, JSONRPC.METHOD_NOT_FOUND, `未实现的方法：${req.method}（支持 initialize / tools/list / tools/call）`);
    });
    // ---- P8：用例 ↔ 脚本映射与版本联动 ----
    //
    // 需求明确的一条：手工用例更新后要能提示对应脚本"可能过期"。
    // 状态是**算出来的**（每次读取都按当前文件内容与版本重新判定），不是落库的快照。
    route('GET', '/libraries/:id/script-bindings', async ({ params }) => {
        const id = Number(params.id);
        const lib = await getDb().prepare('SELECT id FROM libraries WHERE id = ?').get(id);
        if (!lib)
            throw Object.assign(new Error('库不存在'), { statusCode: 404 });
        const bindings = await listBindings(id);
        const byStatus = {};
        for (const b of bindings)
            byStatus[b.status] = (byStatus[b.status] ?? 0) + 1;
        return { libraryId: id, total: bindings.length, byStatus, bindings };
    });
    route('POST', '/libraries/:id/script-bindings/refresh', async ({ params }) => {
        const id = Number(params.id);
        const r = await refreshBindingStatuses(id);
        console.log(`[autotest] 脚本绑定状态重算 #${id}：${r.total} 条 · ${JSON.stringify(r.byStatus)}`);
        return r;
    });
    route('POST', '/cases/:id/script/regenerate', async ({ params, body }) => {
        const id = Number(params.id);
        const force = body?.force === true;
        const r = await bindCaseScript(id, { force });
        if (!r.ok) {
            // 失败要给出确切原因（未映射的步骤 / 没有断言 / 人工改过需确认），不能用 500 糊过去
            throw Object.assign(new Error(r.reason ?? '脚本生成失败'), {
                statusCode: 400, unmappedStep: r.unmappedStep ?? null,
            });
        }
        invalidateCaseCaches();
        return r;
    });
    route('POST', '/cases/:id/script/confirm', async ({ params }) => {
        const r = await confirmBinding(Number(params.id));
        invalidateCaseCaches();
        return r;
    });
    route('POST', '/cases/:id/script/unbind', async ({ params, body }) => {
        const removeFile = body?.removeFile !== false;
        const r = await unbindCaseScript(Number(params.id), { removeFile });
        invalidateCaseCaches();
        return r;
    });
    // ---- P7：自动化可行性分流 + 人工接管队列 ----
    //
    // 分流是确定性规则（先规则、后 LLM、规则结果优先）：决定"这条用例到底会不会被自动执行"，
    // 交给模型自由发挥就无法核对。进人工队列的每条都带阻塞类别、面向人的原因与「需要人做什么」。
    route('POST', '/libraries/:id/triage', async ({ params, body }) => {
        const id = Number(params.id);
        const maxDurationSec = Number(body?.maxDurationSec ?? 0) || undefined;
        const r = await runTriage(id, { maxDurationSec });
        console.log(`[autotest] 可行性分流 #${id} ${r.libraryName}：${r.total} 条用例 → 可自动化 ${r.auto} / 人工 ${r.human} · 新增队列条目 ${r.queued}`);
        return r;
    });
    route('GET', '/libraries/:id/human-queue', async ({ params, query }) => {
        const id = Number(params.id);
        const lib = await getDb().prepare('SELECT id FROM libraries WHERE id = ?').get(id);
        if (!lib)
            throw Object.assign(new Error('库不存在'), { statusCode: 404 });
        const items = await loadHumanQueue(id, query.get('status') ?? undefined);
        const byStage = {};
        for (const i of items)
            byStage[i.stage] = (byStage[i.stage] ?? 0) + 1;
        return { libraryId: id, total: items.length, open: items.filter((i) => i.status === 'open').length, byStage, items };
    });
    // ---- G4：人工队列跨库聚合（按「库类别 × 阻塞原因」）----
    //
    // 为什么单独一组路由：人工队列此前只能按库逐条看，而全量规模化的前提是
    // 「一次解决一类」——348 个库里同一类库的阻塞原因高度同构（动画库都要决策
    // .so 预编译还是现编、网络库都要配 CA），逐个库处理等于把同样的判断做 N 遍。
    // 按 (kind, stage) 聚合并按影响面排序，人看一组就能解决一批。
    route('GET', '/automation/queue-summary', async ({ query }) => {
        const status = query.get('status') ?? undefined;
        const limit = Number(query.get('limit')) || undefined;
        const s = await queueSummary({ status, limit });
        return {
            ...s,
            // 前端展示用：类别中文名（unknown 也要有说法，不能显示英文 key）
            kindLabels: Object.fromEntries(Object.keys(s.byKind).map((k) => [k, k === 'unknown' ? '未识别（需先跑全量采集）' : k])),
        };
    }, { role: 'viewer' });
    // ---- R5：问题归因工单（现象 → AI 根因 → 自测试 → 人工验收）----
    //
    // 与 human_queue 的分工：human_queue 是"自动化跑不了"的阻塞条目；
    // 工单是"人对用例有疑问"的一次完整归因流程（含 AI 根因、证据、自测试、人工结论）。
    route('POST', '/issues', async ({ body }) => {
        const b = (body ?? {});
        const caseId = Number(b.caseId);
        if (!Number.isFinite(caseId) || caseId <= 0)
            throw Object.assign(new Error('caseId 必填'), { statusCode: 400 });
        const r = await createTicket({ caseId, symptom: String(b.symptom ?? ''), executionId: b.executionId });
        console.log(`[autotest] 问题工单创建：${r.ticketNo}（用例 #${r.caseId}${r.executionId ? ` · 执行 #${r.executionId}` : ''}）`);
        invalidateCaseCaches();
        return r;
    }, { role: 'operator' });
    route('GET', '/issues', async ({ query }) => {
        const libraryId = Number(query.get('libraryId')) || undefined;
        const caseId = Number(query.get('caseId')) || undefined;
        const status = query.get('status') ?? undefined;
        const limit = Number(query.get('limit')) || undefined;
        const items = await listTickets({ libraryId, caseId, status, limit });
        return { items, total: items.length };
    }, { role: 'viewer' });
    route('GET', '/issues/:id', async ({ params }) => {
        const row = await loadTicket(Number(params.id));
        if (!row)
            throw Object.assign(new Error('工单不存在'), { statusCode: 404 });
        return row;
    }, { role: 'viewer' });
    // 触发 AI 分析（建 analyze_issue 任务入 lane；自测试失败会让任务失败并写明原因）
    route('POST', '/issues/:id/analyze', async ({ params }) => {
        const id = Number(params.id);
        const row = await loadTicket(id);
        if (!row)
            throw Object.assign(new Error('工单不存在'), { statusCode: 404 });
        if (!row.symptom.trim())
            throw Object.assign(new Error('该工单没有问题现象，无法分析'), { statusCode: 400 });
        const t = now();
        const ins = await getDb().prepare(`INSERT INTO tasks (task_no, type, title, library_id, input, trace, trace_id, status, progress, created_at, updated_at)
      VALUES (?, 'analyze_issue', ?, ?, ?, '[]', ?, 'pending', 0, ?, ?)`)
            .run(`TK-${Date.now()}-${Math.floor(Math.random() * 10000)}`, '问题根因定位与自测试', row.libraryId, String(id), `tr-${Date.now()}`, t, t);
        const taskId = Number(ins.lastInsertRowid);
        await getDb().prepare('UPDATE issue_tickets SET task_id = ?, updated_at = ? WHERE id = ?').run(taskId, t, id);
        enqueueTask(taskId, row.libraryId, llm);
        console.log(`[autotest] 工单 ${row.ticketNo} 触发分析任务 #${taskId}`);
        return { ok: true, taskId };
    }, { role: 'operator', llm: true });
    // 人工验收：接受 → 结论沉淀为知识条目（复用 P9 机制）
    route('POST', '/issues/:id/accept', async ({ params, body }) => {
        const id = Number(params.id);
        const b = (body ?? {});
        const reason = String(b.reason ?? '').trim();
        if (!reason)
            throw Object.assign(new Error('验收结论不能为空（空结论等于没处理）'), { statusCode: 400 });
        const before = await loadTicket(id);
        if (!before)
            throw Object.assign(new Error('工单不存在'), { statusCode: 404 });
        if (!before.rootCause)
            throw Object.assign(new Error('该工单还没有根因结论，先跑分析再验收'), { statusCode: 400 });
        const row = await decideTicket({ ticketId: id, accept: true, reason, by: String(b.by ?? 'human') });
        // 沉淀知识条目：把"人确认过的根因"变成下次可复用的经验
        let knowledgeId = '';
        try {
            const lib = await getDb().prepare('SELECT name FROM libraries WHERE id = ?').get(row.libraryId);
            const entry = await sediteFromQueue({
                libraryId: row.libraryId, libraryName: lib?.name ?? `#${row.libraryId}`,
                caseNo: String(before.caseId), stage: 'issue_root_cause',
                reason: `问题现象：${row.symptom}`, question: '请人工确认根因是否成立',
                resolution: `根因：${before.rootCause?.rootCause ?? ''}\n人工验收：${reason}`,
                payload: { ticketId: row.id, ticketNo: row.ticketNo, confidence: before.rootCause?.confidence ?? 0, evidence: before.evidence.length },
            });
            knowledgeId = entry.id;
            await getDb().prepare('UPDATE issue_tickets SET knowledge_id = ?, updated_at = ? WHERE id = ?').run(knowledgeId, now(), id);
        }
        catch (e) {
            console.warn(`[autotest] 工单验收知识沉淀失败（不影响验收本身）：${e.message}`);
        }
        invalidateCaseCaches();
        console.log(`[autotest] 工单 ${row.ticketNo} 验收通过${knowledgeId ? `，已沉淀知识 ${knowledgeId}` : ''}`);
        return { ...row, knowledgeId };
    }, { role: 'operator' });
    route('POST', '/issues/:id/reject', async ({ params, body }) => {
        const id = Number(params.id);
        const b = (body ?? {});
        const reason = String(b.reason ?? '').trim();
        if (!reason)
            throw Object.assign(new Error('驳回理由不能为空（理由供反查"为什么这条结论不成立"）'), { statusCode: 400 });
        const row = await decideTicket({ ticketId: id, accept: false, reason, by: String(b.by ?? 'human') });
        invalidateCaseCaches();
        console.log(`[autotest] 工单 ${row.ticketNo} 验收驳回：${reason.slice(0, 60)}`);
        return row;
    }, { role: 'operator' });
    // ---- B3：归因修正 + Markdown 分析报告（设计 §10.7）----
    // 人工修正归因（attribution 是主结论；修正必须留理由，历史追加在 attribution_reason）
    route('PUT', '/issues/:id/attribution', async ({ params, body }) => {
        const id = Number(params.id);
        const b = (body ?? {});
        const attribution = String(b.attribution ?? '');
        if (!ATTRIBUTIONS.includes(attribution)) {
            throw Object.assign(new Error(`归因必须是合法枚举：${ATTRIBUTIONS.join(' / ')}`), { statusCode: 400 });
        }
        const row = await updateTicketAttribution({
            ticketId: id, attribution: attribution, reason: String(b.reason ?? ''), by: String(b.by ?? 'human'),
        });
        console.log(`[autotest] 工单 ${row.ticketNo} 归因修正：${attribution}`);
        return row;
    }, { role: 'operator' });
    // 工单的报告元数据（无报告 404 —— 与「报告不存在」区分开）
    route('GET', '/issues/:id/report', async ({ params }) => {
        const id = Number(params.id);
        const ticket = await loadTicket(id);
        if (!ticket)
            throw Object.assign(new Error('工单不存在'), { statusCode: 404 });
        const report = await getReportByIssue(id, { withContent: false });
        if (!report)
            throw Object.assign(new Error('该工单还没有分析报告（先跑分析，或用 POST /issues/:id/report 生成）'), { statusCode: 404 });
        return report;
    }, { role: 'viewer' });
    // 生成/重新生成报告：不可变 —— 每次都是新 report_no，旧报告保留可查
    route('POST', '/issues/:id/report', async ({ params, body }) => {
        const id = Number(params.id);
        const ticket = await loadTicket(id);
        if (!ticket)
            throw Object.assign(new Error('工单不存在'), { statusCode: 404 });
        if (!ticket.rootCause) {
            throw Object.assign(new Error('该工单还没有根因结论，先跑分析（POST /issues/:id/analyze）再生成报告'), { statusCode: 400 });
        }
        const b = (body ?? {});
        const report = await generateIssueReport(id, { createdBy: String(b.createdBy ?? 'human') });
        console.log(`[autotest] 工单 ${ticket.ticketNo} 报告生成：${report.reportNo}（${report.mdPath}）`);
        return report;
    }, { role: 'operator' });
    // 工单报告 Markdown 下载（text/markdown + attachment；设计 §9.6）
    route('GET', '/issues/:id/report.md', async ({ params }) => {
        const id = Number(params.id);
        const report = await getReportByIssue(id, { withContent: false });
        if (!report)
            throw Object.assign(new Error('该工单还没有分析报告'), { statusCode: 404 });
        const md = await getReportMarkdown(report.id);
        return {
            __binary: true,
            contentType: 'text/markdown; charset=utf-8',
            filename: `${report.reportNo}.md`,
            data: Buffer.from(md.content, 'utf8'),
        };
    }, { role: 'viewer' });
    // 报告列表 / 详情 / 下载（跨工单的统一报告入口）
    route('GET', '/reports', async ({ query }) => {
        const items = await listReports({
            libraryId: Number(query.get('libraryId')) || undefined,
            kind: query.get('kind') ?? undefined,
            limit: Number(query.get('limit')) || undefined,
        });
        return { items, total: items.length };
    }, { role: 'viewer' });
    route('GET', '/reports/:id.md', async ({ params }) => {
        const md = await getReportMarkdown(Number(params.id));
        return {
            __binary: true,
            contentType: 'text/markdown; charset=utf-8',
            filename: `${md.report.reportNo}.md`,
            data: Buffer.from(md.content, 'utf8'),
        };
    }, { role: 'viewer' });
    route('GET', '/reports/:id', async ({ params }) => {
        const id = Number(params.id);
        const report = await getReport(id, { withContent: false });
        if (!report)
            throw Object.assign(new Error(`报告 #${id} 不存在`), { statusCode: 404 });
        return report;
    }, { role: 'viewer' });
    // ---- B4：需求追踪（设计 §10.2）----
    // 需求只存 external_id + url + 验收点；用例/PR/统计从关联表派生（§7.1）。
    route('GET', '/requirements', async ({ query }) => {
        const items = await listRequirements({
            libraryId: Number(query.get('libraryId')) || undefined,
            status: query.get('status') ?? undefined,
            q: query.get('q') ?? undefined,
            limit: Number(query.get('limit')) || undefined,
        });
        return { items, total: items.length };
    }, { role: 'viewer' });
    route('POST', '/requirements', async ({ body }) => {
        const b = (body ?? {});
        const source = ['manual', 'onebox', 'import'].includes(String(b.source)) ? b.source : 'manual';
        const status = ['active', 'done', 'closed', 'dropped'].includes(String(b.status)) ? b.status : 'active';
        const row = await createRequirement({
            title: String(b.title ?? ''),
            source,
            externalId: b.externalId,
            url: b.url,
            primaryLibraryId: b.primaryLibraryId ?? null,
            priority: b.priority,
            acceptanceMd: b.acceptanceMd,
            owner: b.owner,
            status,
        });
        console.log(`[autotest] 需求创建：${row.requirementNo} ${row.title}`);
        return row;
    }, { role: 'operator' });
    route('GET', '/requirements/:id', async ({ params }) => {
        return getRequirementDetail(Number(params.id));
    }, { role: 'viewer' });
    route('PUT', '/requirements/:id', async ({ params, body }) => {
        const id = Number(params.id);
        const b = (body ?? {});
        const status = ['active', 'done', 'closed', 'dropped'].includes(String(b.status)) ? b.status : undefined;
        return updateRequirement(id, {
            title: b.title, status, priority: b.priority, url: b.url,
            externalId: b.externalId, acceptanceMd: b.acceptanceMd, owner: b.owner,
        });
    }, { role: 'operator' });
    route('POST', '/requirements/:id/cases', async ({ params, body }) => {
        const id = Number(params.id);
        const b = (body ?? {});
        const caseIds = Array.isArray(b.caseIds) ? b.caseIds.map((c) => Number(c)).filter((c) => Number.isFinite(c) && c > 0) : [];
        if (caseIds.length === 0)
            throw Object.assign(new Error('caseIds 不能为空（要关联哪些用例）'), { statusCode: 400 });
        return linkRequirementCases(id, caseIds, String(b.relation ?? 'covers'));
    }, { role: 'operator' });
    route('DELETE', '/requirements/:id/cases/:caseId', async ({ params }) => {
        return unlinkRequirementCase(Number(params.id), Number(params.caseId));
    }, { role: 'operator' });
    route('POST', '/requirements/:id/prs', async ({ params, body }) => {
        const id = Number(params.id);
        const b = (body ?? {});
        const prIds = Array.isArray(b.prIds) ? b.prIds.map((p) => Number(p)).filter((p) => Number.isFinite(p) && p > 0) : [];
        if (prIds.length === 0)
            throw Object.assign(new Error('prIds 不能为空（要关联哪些 PR）'), { statusCode: 400 });
        return linkRequirementPrs(id, prIds);
    }, { role: 'operator' });
    // ---- B4：PR 追踪（设计 §10.3）----
    // PR 同步进表（GitCode 优先 / 本地 git 降级）；测试状态派生（§7.3）。
    route('POST', '/libraries/:libraryId/prs/sync', async ({ params, body }) => {
        const id = Number(params.libraryId);
        const b = (body ?? {});
        const r = await syncLibraryPrs(id, { limit: Number(b.limit) || 20, state: b.state });
        console.log(`[autotest] PR 同步 #${id}：provider=${r.provider} 同步 ${r.synced} 条${r.note ? `（${r.note}）` : ''}`);
        return r;
    }, { role: 'operator' });
    route('GET', '/prs/:prId', async ({ params }) => {
        return getPrDetail(Number(params.prId));
    }, { role: 'viewer' });
    route('POST', '/prs/:prId/requirements', async ({ params, body }) => {
        const id = Number(params.prId);
        const b = (body ?? {});
        const requirementIds = Array.isArray(b.requirementIds) ? b.requirementIds.map((r) => Number(r)).filter((r) => Number.isFinite(r) && r > 0) : [];
        if (requirementIds.length === 0)
            throw Object.assign(new Error('requirementIds 不能为空（要关联哪些需求）'), { statusCode: 400 });
        return linkPrRequirements(id, requirementIds);
    }, { role: 'operator' });
    route('POST', '/prs/:prId/cases', async ({ params, body }) => {
        const id = Number(params.prId);
        const b = (body ?? {});
        const caseIds = Array.isArray(b.caseIds) ? b.caseIds.map((c) => Number(c)).filter((c) => Number.isFinite(c) && c > 0) : [];
        if (caseIds.length === 0)
            throw Object.assign(new Error('caseIds 不能为空（要关联哪些用例）'), { statusCode: 400 });
        return linkPrCases(id, caseIds, String(b.basis ?? 'manual'));
    }, { role: 'operator' });
    // 从 PR 建基线（§7.4）：merge 需合入提交；head 是预验证通道（不伪造"已合入"）
    route('POST', '/prs/:prId/baseline', async ({ params, body }) => {
        const id = Number(params.prId);
        const b = (body ?? {});
        const ref = b.ref === 'head' ? 'head' : 'merge';
        const r = await createBaselineFromPr(id, { ref, versionLabel: b.versionLabel, createdBy: 'human' });
        console.log(`[autotest] PR #${id} 建基线：${r.baseline.baseline_no}${r.reused ? '（复用已有）' : ''}`);
        return r;
    }, { role: 'operator' });
    route('GET', '/prs/:prId/test-status', async ({ params }) => {
        return derivePrTestStatus(Number(params.prId));
    }, { role: 'viewer' });
    route('POST', '/human-queue/:id/resolve', async ({ params, body }) => {
        const id = Number(params.id);
        const b = (body ?? {});
        const resolution = String(b.resolution ?? '').trim();
        if (!resolution)
            throw Object.assign(new Error('回填结论不能为空（结论会沉淀为知识条目，空结论等于没处理）'), { statusCode: 400 });
        const r = await resolveQueueItem(id, resolution, String(b.resolvedBy ?? 'human'));
        console.log(`[autotest] 人工队列回填 #${id}：${r.message}`);
        invalidateCaseCaches();
        return r;
    });
    // ---- P6：质量度量（两条硬门槛：断言覆盖率 100%、假通过 0）----
    route('GET', '/libraries/:id/quality', async ({ params }) => {
        const id = Number(params.id);
        const lib = await getDb().prepare('SELECT id, name FROM libraries WHERE id = ?').get(id);
        if (!lib)
            throw Object.assign(new Error('库不存在'), { statusCode: 404 });
        return { name: lib.name, ...(await evaluateQuality(id)) };
    });
    // ---- P5：demo 可测性判定 + 补丁评审/应用/回退 ----
    //
    // 纪律：补丁**只在独立副本上应用**（workspace/demo-patches/<库>/<用例>/），原仓库只读；
    // 应用前校验 before 与文件内容一致；回退即还原副本。人工评审是必经环节（见前端补丁视图）。
    route('POST', '/libraries/:id/testability', async ({ params }) => {
        const id = Number(params.id);
        const r = await runTestability(id);
        console.log(`[autotest] 可测性判定 #${id} ${r.libraryName}：${r.total} 条用例 · A ${r.byClass.A} / B ${r.byClass.B} / C ${r.byClass.C} / D ${r.byClass.D} · 带补丁草案 ${r.withPatch}`);
        invalidateCaseCaches();
        return r;
    });
    route('GET', '/cases/:id/patch', async ({ params }) => {
        const id = Number(params.id);
        const row = await getDb().prepare(`SELECT c.id, c.case_no, c.name, c.testability, c.testability_reason, c.demo_patch_json
      FROM cases c WHERE c.id = ?`)
            .get(id);
        if (!row)
            throw Object.assign(new Error('用例不存在'), { statusCode: 404 });
        let patch = null;
        try {
            patch = row.demo_patch_json ? JSON.parse(row.demo_patch_json) : null;
        }
        catch {
            patch = null;
        }
        return {
            caseId: row.id, caseNo: row.case_no, name: row.name,
            testability: row.testability, testabilityReason: row.testability_reason,
            patch,
        };
    });
    route('POST', '/cases/:id/patch/apply', async ({ params, body }) => {
        const id = Number(params.id);
        const approved = body?.approved === true;
        if (!approved) {
            // 人工评审闸门：没有显式批准不落盘，避免"点错一下就把别人工程改了"
            throw Object.assign(new Error('需要人工评审通过后才能应用补丁（请传 approved=true）'), { statusCode: 400 });
        }
        const r = await applyCasePatch(id);
        console.log(`[autotest] 应用补丁 用例 #${id}：副本 ${r.copyDir}（${r.files} 个文件）· 应用 ${r.applied.length} 处 · 失败 ${r.failed.length} 处`);
        return r;
    });
    route('POST', '/cases/:id/patch/revert', async ({ params, body }) => {
        const id = Number(params.id);
        const removeCopy = body?.removeCopy === true;
        const r = await revertCasePatch(id, removeCopy);
        console.log(`[autotest] 回退补丁 用例 #${id}：还原 ${r.removed.length} 个文件${removeCopy ? '，并删除副本' : ''}`);
        return r;
    });
    // ---- P4：矩阵驱动用例计划（dry-run，不调 LLM、不写用例）----
    //
    // 先看数量报告再决定要不要花 token 生成：报告里每条都带"为什么会有这条"，
    // 以及"哪些符号被判为不可测所以不生成"。抽样（预算裁剪）也在这里显式报出。
    route('POST', '/libraries/:id/case-plan', async ({ params, body }) => {
        const id = Number(params.id);
        const lib = await getDb().prepare('SELECT id, name FROM libraries WHERE id = ?').get(id);
        if (!lib)
            throw Object.assign(new Error('库不存在'), { statusCode: 404 });
        const b = (body ?? {});
        const plan = await planLibraryCases(id, {
            maxTriggersPerSymbol: b.maxTriggersPerSymbol ?? (Number(getSetting('explore.matrixMaxTriggers', 3)) || 3),
            maxCasesPerSymbol: b.maxCasesPerSymbol ?? (Number(getSetting('explore.matrixMaxCasesPerSymbol', 12)) || 12),
        });
        const budget = b.budget === undefined ? 0 : Number(b.budget);
        const sampled = budget > 0 ? samplePlan(plan.plans, budget) : { selected: plan.plans, skipped: [], report: `共 ${plan.plans.length} 条，未设预算（全部纳入）` };
        return {
            libraryId: id, name: lib.name, version: plan.version,
            summary: plan.summary,
            perSymbol: plan.perSymbol.map((p) => ({
                symbolId: p.symbolId, name: p.name, kind: p.kind, triggers: p.triggers, planned: p.planned,
                fit: p.applicability.fit, reasons: p.applicability.reasons, negExtra: p.negExtra,
            })),
            sampling: { budget, selected: sampled.selected.length, skipped: sampled.skipped.length, report: sampled.report },
            plans: sampled.selected,
        };
    });
    // ---- P3：覆盖矩阵（接口 × demo × 真机控件 × 用例）----
    route('POST', '/libraries/:id/coverage-matrix', async ({ params }) => {
        const id = Number(params.id);
        const r = await buildCoverageMatrix(id);
        console.log(`[autotest] 覆盖矩阵 #${id} ${r.libraryName}：${r.rows} 行 · covered ${r.summary.covered} / partial ${r.summary.partial} / not_covered ${r.summary.notCovered} / blocked ${r.summary.blocked}`);
        return {
            libraryId: r.libraryId, libraryName: r.libraryName, version: r.version, rows: r.rows,
            summary: r.summary, matrix: r.matrix,
        };
    });
    route('GET', '/libraries/:id/coverage-matrix', async ({ params, query }) => {
        const id = Number(params.id);
        const row = await getDb().prepare('SELECT id FROM libraries WHERE id = ?').get(id);
        if (!row)
            throw Object.assign(new Error('库不存在'), { statusCode: 404 });
        const r = await loadCoverageMatrix(id, {
            status: query.get('status') ?? undefined,
            risk: query.get('risk') ?? undefined,
        });
        return { libraryId: id, version: r.version, summary: r.summary, rows: r.rows.length, matrix: r.rows };
    });
    route('POST', '/libraries/:id/coverage-matrix/export', async ({ params, body }) => {
        const id = Number(params.id);
        const lib = await getDb().prepare('SELECT id, name FROM libraries WHERE id = ?').get(id);
        if (!lib)
            throw Object.assign(new Error('库不存在'), { statusCode: 404 });
        const format = String(body?.format ?? 'md').toLowerCase() === 'csv' ? 'csv' : 'md';
        const r = await loadCoverageMatrix(id);
        if (r.rows.length === 0)
            throw Object.assign(new Error('该库还没有覆盖矩阵，请先构建。'), { statusCode: 400 });
        const dir = path.join(workspaceDir(), 'coverage', lib.name.replace(/[^\w.-]/g, '_'));
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, format === 'csv' ? '覆盖矩阵.csv' : '覆盖矩阵.md');
        const content = format === 'csv' ? renderMatrixCsv(r.rows) : renderMatrixMarkdown(lib.name, r.version, r.rows, r.summary);
        fs.writeFileSync(file, content, 'utf8');
        console.log(`[autotest] 覆盖矩阵导出 #${id} ${lib.name} → ${file}（${r.rows.length} 行）`);
        return { file, format, rows: r.rows.length, summary: r.summary, preview: content.slice(0, 1200) };
    });
    // ---- 场景级覆盖度（Demo 场景 × Demo 代码）----
    // 与接口级矩阵互补：矩阵行是导出符号，这里的行是场景（P01/N07…）。
    // md（场景清单 + 覆盖率报告）是唯一事实来源，GET 直接解析；sync 才落快照。
    route('GET', '/libraries/:id/demo-scenarios', async ({ params }) => {
        const r = await loadScenarioCoverage(Number(params.id));
        return r;
    });
    route('POST', '/libraries/:id/demo-scenarios/sync', async ({ params }) => {
        const r = await syncScenarioCoverage(Number(params.id));
        if (r.missing.length > 0) {
            throw Object.assign(new Error(`缺少产出文档：${r.missing.join('；')}`), { statusCode: 400 });
        }
        console.log(`[autotest] 场景覆盖度同步 #${r.libraryId} ${r.libraryName}：${r.rows} 条 · 整体 ${r.summary.overall}% · 告警 ${r.warnings.length} 条`);
        return r;
    });
    route('POST', '/libraries/:id/demo-scenarios/export', async ({ params, body }) => {
        const id = Number(params.id);
        const lib = await getDb().prepare('SELECT id, name FROM libraries WHERE id = ?').get(id);
        if (!lib)
            throw Object.assign(new Error('库不存在'), { statusCode: 404 });
        const format = String(body?.format ?? 'md').toLowerCase() === 'csv' ? 'csv' : 'md';
        const r = await loadScenarioCoverage(id);
        if (r.rows === 0)
            throw Object.assign(new Error('该库还没有场景清单/覆盖率报告，请先跑 demo 场景与覆盖分析两个阶段。'), { statusCode: 400 });
        const dir = path.join(workspaceDir(), 'coverage', lib.name.replace(/[^\w.-]/g, '_'));
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, format === 'csv' ? 'Demo场景覆盖度.csv' : 'Demo场景覆盖度.md');
        const content = format === 'csv'
            ? ['编号,场景,类型,模块,状态,接口覆盖率,匹配文件,差距说明',
                ...r.scenarios.map((s) => [s.no, s.name, s.kind === 'negative' ? '反向' : '正向', s.module,
                    s.status, `${s.apiCovered}/${s.apiTotal}`, s.evidence.replace(/,/g, '，'), s.gap.replace(/,/g, '，')].join(','))].join('\n') + '\n'
            : renderScenarioCoverageMarkdown(lib.name, r.scenarios, r.summary, r.warnings, r.sources);
        fs.writeFileSync(file, content, 'utf8');
        console.log(`[autotest] 场景覆盖度导出 #${id} ${lib.name} → ${file}（${r.rows} 行）`);
        return { file, format, rows: r.rows, summary: r.summary, warnings: r.warnings, preview: content.slice(0, 1200) };
    });
    // ---- P11：用例 ↔ 接口关联（接口覆盖矩阵的「用例」列以此为准）----
    // 关联是纯确定性计算（不调 LLM），所以可以随时重算；人工确认过的关联不会被覆盖。
    route('POST', '/libraries/:id/case-links', async ({ params }) => {
        const id = Number(params.id);
        const row = await getDb().prepare('SELECT id, name FROM libraries WHERE id = ?').get(id);
        if (!row)
            throw Object.assign(new Error('库不存在'), { statusCode: 404 });
        const r = await linkCasesForLibrary(id);
        console.log(`[autotest] 用例↔接口关联 #${id} ${row.name}：${r.links} 条 · 已关联 ${r.linkedCases}/${r.totalCases} · 未关联 ${r.unlinkedCases}`);
        return { libraryName: row.name, ...r };
    });
    route('GET', '/libraries/:id/case-links', async ({ params, query }) => {
        const id = Number(params.id);
        const row = await getDb().prepare('SELECT id FROM libraries WHERE id = ?').get(id);
        if (!row)
            throw Object.assign(new Error('库不存在'), { statusCode: 404 });
        return { libraryId: id, links: await listLinks(id, { includeWeak: query.get('weak') !== '0' }) };
    });
    // 人工确认/取消一条关联（basis=manual：重新关联时受保护）
    route('POST', '/cases/:id/links', async ({ params, body }) => {
        const caseId = Number(params.id);
        const b = (body ?? {});
        const symbolId = Number(b.symbolId);
        if (!Number.isFinite(symbolId) || symbolId <= 0)
            throw Object.assign(new Error('symbolId 必填'), { statusCode: 400 });
        const r = await setManualLink(caseId, symbolId, b.linked !== false);
        if (!r.ok)
            throw Object.assign(new Error(r.message), { statusCode: 404 });
        return { ok: true, message: r.message, links: await listLinks(Number((await getDb().prepare('SELECT library_id FROM cases WHERE id = ?').get(caseId))?.library_id ?? 0)) };
    });
    route('DELETE', '/cases/:id/links/:symbolId', async ({ params }) => {
        const r = await setManualLink(Number(params.id), Number(params.symbolId), false);
        if (!r.ok)
            throw Object.assign(new Error(r.message), { statusCode: 404 });
        return { ok: true, message: r.message };
    });
    // ---- 库管理：新增 / 修改（含包名）/ 删除 ----
    //
    // 背景：此前 /libraries 只有 GET，没有写入路由。而 `libraries.package_name` 是遍历/执行的前提
    // （真机遍历靠它 aa start 拉起被测应用），它只有「拉取仓库代码 → 解析 app.json5」这一条填充路径。
    // 没拉过仓库的库包名为空 → 遍历时 aa start 失败 → 第一屏 dump 到的是桌面 → 整个遍历作废。
    route('POST', '/libraries', async ({ body }) => {
        const b = body;
        const name = String(b.name ?? '').trim();
        if (!name)
            throw Object.assign(new Error('库名必填'), { statusCode: 400 });
        if (name.length > 128)
            throw Object.assign(new Error('库名过长（≤128 字符）'), { statusCode: 400 });
        const db = getDb();
        if (await db.prepare('SELECT id FROM libraries WHERE name = ?').get(name)) {
            throw Object.assign(new Error(`库名「${name}」已存在`), { statusCode: 409 });
        }
        const packageName = normalizeBundleName(b.packageName);
        const mainAbility = normalizeAbilityName(b.mainAbility);
        // 仓库地址里可能自带 `/tree/<分支>/<子目录>`（单体仓子目录库就是这么给的）：
        // 拆成「仓库根 URL + 子目录」两列存，克隆按仓库根共享，工程解析只看子目录。
        const { repoUrl, repoSubpath } = splitRepoInput(b.repoUrl, b.repoSubpath);
        const t = now();
        const res = await db.prepare(`INSERT INTO libraries (name, repo_url, repo_subpath, description, current_version, package_name, main_ability, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'v0.0.0', ?, ?, 'active', ?, ?)`).run(name, repoUrl, repoSubpath, String(b.description ?? '').trim(), packageName, mainAbility, t, t);
        invalidateCaseCaches(); // 库列表/覆盖率统计都在缓存里
        const row = await db.prepare('SELECT * FROM libraries WHERE id = ?').get(Number(res.lastInsertRowid));
        console.log(`[autotest] 新增三方库 #${res.lastInsertRowid} ${name}（包名 ${packageName || '未填写'}${repoSubpath ? ` · 子目录 ${repoSubpath}` : ''}）`);
        return mapLibrary(row);
    });
    route('PUT', '/libraries/:id', async ({ params, body }) => {
        const id = Number(params.id);
        const b = body;
        const db = getDb();
        const row = await db.prepare('SELECT * FROM libraries WHERE id = ?').get(id);
        if (!row)
            throw Object.assign(new Error('库不存在'), { statusCode: 404 });
        const name = b.name === undefined ? String(row.name) : String(b.name).trim();
        if (!name)
            throw Object.assign(new Error('库名不能为空'), { statusCode: 400 });
        if (name !== row.name) {
            const dup = await db.prepare('SELECT id FROM libraries WHERE name = ? AND id <> ?').get(name, id);
            if (dup)
                throw Object.assign(new Error(`库名「${name}」已被占用`), { statusCode: 409 });
        }
        // 仓库地址/子目录：两者都可独立修改；给了仓库地址就顺手再解析一次子目录
        // （用户往往是直接把带 /tree/<分支>/<子目录> 的地址贴进来）
        let repoUrl = String(row.repo_url ?? '');
        let repoSubpath = String(row.repo_subpath ?? '');
        if (b.repoUrl !== undefined || b.repoSubpath !== undefined) {
            const r = splitRepoInput(b.repoUrl === undefined ? row.repo_url : b.repoUrl, b.repoSubpath === undefined ? repoSubpath : b.repoSubpath);
            repoUrl = r.repoUrl;
            repoSubpath = r.repoSubpath;
        }
        const description = b.description === undefined ? String(row.description) : String(b.description).trim();
        const packageName = b.packageName === undefined ? String(row.package_name ?? '') : normalizeBundleName(b.packageName);
        const mainAbility = b.mainAbility === undefined ? String(row.main_ability ?? '') : normalizeAbilityName(b.mainAbility);
        const status = b.status === undefined ? String(row.status) : String(b.status);
        await db.prepare(`UPDATE libraries SET name=?, repo_url=?, repo_subpath=?, description=?, package_name=?, main_ability=?, status=?, updated_at=? WHERE id=?`)
            .run(name, repoUrl, repoSubpath, description, packageName, mainAbility, status, now(), id);
        invalidateCaseCaches();
        console.log(`[autotest] 更新三方库 #${id} ${name}（包名 ${packageName || '未填写'}${repoSubpath ? ` · 子目录 ${repoSubpath}` : ''}）`);
        return mapLibrary(await db.prepare('SELECT * FROM libraries WHERE id = ?').get(id));
    });
    // 删除前置影响面统计：默认拒绝删除有数据的库，避免误点一下丢掉整库用例与执行历史
    route('GET', '/libraries/:id/impact', async ({ params }) => {
        const id = Number(params.id);
        const db = getDb();
        const row = await db.prepare('SELECT id, name, repo_url, repo_subpath FROM libraries WHERE id = ?').get(id);
        if (!row)
            throw Object.assign(new Error('库不存在'), { statusCode: 404 });
        return { libraryId: id, name: row.name, ...(await libraryImpact(id)), repoDir: repoDirFor(row) };
    });
    route('DELETE', '/libraries/:id', async ({ params, query }) => {
        const id = Number(params.id);
        const db = getDb();
        const row = await db.prepare('SELECT id, name, repo_url, repo_subpath FROM libraries WHERE id = ?').get(id);
        if (!row)
            throw Object.assign(new Error('库不存在'), { statusCode: 404 });
        // 危险操作闸门（P0-4）：删库级联删用例与执行历史；autoApprove 关闭时需人工批准
        await requireApproval('library.delete', `library:${id}:delete`, { name: row.name }, 'web');
        const force = ['1', 'true', 'yes'].includes(String(query.get('force') ?? '').toLowerCase());
        const impact = await libraryImpact(id);
        const total = impact.cases + impact.versions + impact.tasks + impact.executions + impact.analyses + impact.plans;
        if (total > 0 && !force) {
            // 不直接删：把影响面告诉人，由前端确认后带 force=1 再来
            throw Object.assign(new Error(`该库还有关联数据（用例 ${impact.cases} / 版本 ${impact.versions} / 任务 ${impact.tasks} / ` +
                `执行记录 ${impact.executions} / 分析 ${impact.analyses} / 计划 ${impact.plans}）。` +
                `确认要一并删除请携带 force=1。`), { statusCode: 409, impact });
        }
        await db.transaction(async () => {
            await db.prepare('DELETE FROM case_versions WHERE case_id IN (SELECT id FROM cases WHERE library_id = ?)').run(id);
            await db.prepare('DELETE FROM executions WHERE library_id = ?').run(id);
            await db.prepare('DELETE FROM analyses WHERE library_id = ?').run(id);
            await db.prepare('DELETE FROM cases WHERE library_id = ?').run(id);
            await db.prepare('DELETE FROM tasks WHERE library_id = ?').run(id);
            await db.prepare('DELETE FROM libraries WHERE id = ?').run(id);
        });
        invalidateCaseCaches();
        console.log(`[autotest] 删除三方库 #${id} ${row.name}（级联：用例 ${impact.cases} / 任务 ${impact.tasks} / 执行 ${impact.executions}）`);
        // 刻意不删本地克隆目录：那是用户磁盘上的真实文件，交给用户自己处置
        return { ok: true, deleted: row.name, impact, repoDirKept: repoDirFor(row) };
    });
    // 自动识别包名：从设备已安装应用里按库名模糊匹配，命中唯一时写入库并带回入口 Ability
    route('POST', '/libraries/:id/detect-bundle', async ({ params }) => {
        const id = Number(params.id);
        const db = getDb();
        const row = await db.prepare('SELECT id, name, package_name, main_ability FROM libraries WHERE id = ?')
            .get(id);
        if (!row)
            throw Object.assign(new Error('库不存在'), { statusCode: 404 });
        const targets = await listTargets();
        const serial = targets[0];
        if (!serial)
            throw Object.assign(new Error('没有在线设备：请先连接真机或启动模拟器'), { statusCode: 400 });
        const candidates = await guessBundleFor(serial, row.name);
        if (candidates.length === 1) {
            const hit = candidates[0];
            await db.prepare('UPDATE libraries SET package_name = ?, main_ability = ?, updated_at = ? WHERE id = ?')
                .run(hit.bundleName, row.main_ability || hit.mainAbility, now(), id);
            invalidateCaseCaches();
            console.log(`[autotest] 自动识别包名 #${id} ${row.name} → ${hit.bundleName}（${hit.mainAbility}）`);
            return { saved: true, bundleName: hit.bundleName, mainAbility: hit.mainAbility, candidates };
        }
        return { saved: false, bundleName: row.package_name, mainAbility: row.main_ability, candidates };
    });
    // PR 列表（B4：优先读同步表 —— 带 关联需求/用例/基线/派生测试状态；表空退回实时拉取）
    route('GET', '/libraries/:libraryId/prs', async ({ params, query }) => {
        const lib = await getDb().prepare('SELECT * FROM libraries WHERE id = ?').get(Number(params.libraryId));
        if (!lib)
            throw Object.assign(new Error('三方库不存在'), { statusCode: 404 });
        // 已同步过的 PR 走表（含派生状态，§7.3）
        const fromDb = await listLibraryPrs(Number(params.libraryId), {
            state: query.get('state') ?? undefined,
            q: query.get('q') ?? undefined,
            limit: Number(query.get('limit')) || 50,
        }).catch(() => []);
        if (fromDb.length > 0) {
            return {
                source: 'db',
                items: fromDb.map((p) => ({
                    id: p.id, number: p.number, title: p.title, state: p.state,
                    mergeCommitSha: p.mergeCommitSha, headSha: p.headSha,
                    requirementCount: p.requirementCount, caseCount: p.caseCount, baselineCount: p.baselineCount,
                    testStatus: p.testStatus.status, mergedAt: p.mergedAt, url: p.url,
                    createdAt: p.createdAt,
                })),
            };
        }
        // 未同步：老行为 —— 实时拉取（GitCode → 本地 git 降级），调用方可再 POST /prs/sync 落表
        const repoPath = parseRepoPath(lib.repo_url);
        try {
            const prs = repoPath ? await fetchPrs(repoPath, 8) : [];
            if (repoPath && prs.length === 0) {
                const dir = repoDirFor(lib);
                const gitPrs = fs.existsSync(`${dir}/.git`) ? fetchPrsFromGit(dir, { limit: 8 }) : [];
                return { items: gitPrs.map((p) => ({ number: p.number, title: p.title, state: p.state, createdAt: p.created_at })), source: 'git' };
            }
            return { items: prs.map((p) => ({ number: p.number, title: p.title, state: p.state, createdAt: p.created_at })) };
        }
        catch (e) {
            // API 失败降级：本地 git 仓库提交
            const dir = repoDirFor(lib);
            const gitPrs = fs.existsSync(`${dir}/.git`) ? fetchPrsFromGit(dir, { limit: 8 }) : [];
            return {
                items: gitPrs.map((p) => ({ number: p.number, title: p.title, state: p.state, createdAt: p.created_at })),
                source: 'git',
                error: gitPrs.length > 0 ? undefined : e.message,
            };
        }
    });
    route('GET', '/libraries/stats/sources', async () => {
        const db = getDb();
        const rows = await db.prepare(`SELECT source, COUNT(*) AS n FROM cases GROUP BY source`).all();
        return { items: rows, total: rows.reduce((s, r) => s + r.n, 0) };
    });
    // ---- cases ----
    route('GET', '/libraries/:id/cases', async ({ params, query }) => {
        const libraryId = Number(params.id);
        const q = query.get('q') ?? '';
        const source = query.get('source') ?? '';
        const status = query.get('status') ?? '';
        const ver = query.get('ver') ?? '';
        const page = Math.max(1, Number(query.get('page')) || 1);
        const pageSize = Math.min(200, Math.max(1, Number(query.get('pageSize')) || 20));
        const shard = shardOf(libraryId);
        return withCache(`cases:${shard}:${libraryId}:${page}:${pageSize}:${q}:${source}:${status}:${ver}`, () => withRead(async (db) => {
            const conds = ['library_id = @libraryId'];
            const p = { libraryId, limit: pageSize, offset: (page - 1) * pageSize };
            if (q) {
                conds.push('(name LIKE @q OR case_no LIKE @q)');
                p.q = `%${q}%`;
            }
            if (source) {
                conds.push('source = @source');
                p.source = source;
            }
            if (status) {
                conds.push('status = @status');
                p.status = status;
            }
            if (ver) {
                conds.push('current_version = @ver');
                p.ver = Number(ver.replace('V', '')) || 0;
            }
            const where = conds.join(' AND ');
            const table = caseTableFor(libraryId);
            const total = (await db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get(p))?.n ?? 0;
            const rows = await db.prepare(`SELECT * FROM ${table} WHERE ${where} ORDER BY case_no LIMIT @limit OFFSET @offset`).all(p);
            const lib = await db.prepare('SELECT name FROM libraries WHERE id = ?').get(libraryId);
            return { items: rows.map((r) => mapCase(r, lib?.name)), total, page, pageSize };
        }));
    });
    // 注意：/cases/export 必须注册在 /cases/:id 之前（单段路径会被 :id 捕获）
    route('GET', '/cases/export', async ({ query }) => {
        const db = getDb();
        const libraryId = Number(query.get('libraryId')) || null;
        const rows = libraryId
            ? await db.prepare('SELECT * FROM cases WHERE library_id = ? ORDER BY case_no LIMIT 20000').all(libraryId)
            : await db.prepare('SELECT * FROM cases ORDER BY id LIMIT 20000').all();
        const data = rows.map((r) => ({
            用例编号: r.case_no, 用例名称: r.name, 来源: r.source, 前置条件: r.precondition ?? '',
            操作步骤: JSON.parse(r.steps || '[]').join('\n'), 预期结果: r.expected ?? '',
            状态: r.status, 脚本状态: r.script_status, 当前版本: `V${r.current_version}`,
            更新时间: r.updated_at,
        }));
        const sheet = XLSX.utils.json_to_sheet(data, { header: CASE_HEADERS });
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, sheet, '用例');
        return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    });
    route('GET', '/cases/:id', async ({ params }) => {
        // 键名必须落在 'cases' 前缀下：写路径统一用 cacheDel('cases') 按前缀失效，
        // 原来的 `case:<id>` 不匹配 'cases' 前缀，导致改/删之后 TTL 内仍返回旧值（甚至已删除的用例）。
        return withCache(`cases:item:${params.id}`, async () => {
            const db = getDb();
            const row = await getCaseOr404(db, Number(params.id));
            const lib = await db.prepare('SELECT name FROM libraries WHERE id = ?').get(row.library_id);
            return mapCase(row, lib?.name);
        });
    });
    route('GET', '/cases/:id/versions', async ({ params }) => {
        const db = getDb();
        await getCaseOr404(db, Number(params.id));
        const rows = await db.prepare('SELECT * FROM case_versions WHERE case_id = ? ORDER BY version DESC').all(Number(params.id));
        return rows.map(mapVersion);
    });
    route('POST', '/cases', async ({ body }) => {
        const b = body;
        if (!b.libraryId || !b.caseNo || !b.name)
            throw Object.assign(new Error('libraryId / caseNo / name 必填'), { statusCode: 400 });
        const db = getDb();
        const t = now();
        const created = await db.transaction(async () => {
            const steps = normalizeStepsInput(b.steps) ?? [];
            // 批次 3：MySQL 侧这三列是 TEXT/BLOB NOT NULL 且没有 DEFAULT（TEXT 在 MySQL 8.0.13 之前
            // 不允许字面量默认值），INSERT 省略它们会报 1364。以前只有 SQLite 能跑通，
            // 切到 MySQL 后「建用例/导入/生成」全链路失败。这里显式提供值，两栈行为一致。
            const res = await db.prepare(`INSERT INTO cases (library_id, case_no, name, source, precondition, steps, expected, status, script_status, dts_url, oracle_json, demo_patch_json, symptom, current_version, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, '未绑定', ?, ?, ?, ?, 1, ?, ?)`).run(b.libraryId, b.caseNo, b.name, b.source ?? '新需求引入', b.precondition ?? '', JSON.stringify(steps), b.expected ?? '', b.status ?? '未执行', b.dtsUrl ?? '', JSON.stringify(b.oracles ?? []), JSON.stringify(b.demoPatch ?? []), String(b.symptom ?? ''), t, t);
            const caseId = Number(res.lastInsertRowid);
            await db.prepare(`INSERT INTO case_versions (case_id, version, snapshot, change_note, author, author_type, created_at)
        VALUES (?, 1, ?, '初始创建', 'AI 用例生成 Agent', 'ai', ?)`).run(caseId, JSON.stringify({
                id: caseId, libraryId: b.libraryId, caseNo: b.caseNo, name: b.name, source: b.source ?? '新需求引入',
                precondition: b.precondition ?? '', steps, expected: b.expected ?? '', status: b.status ?? '未执行',
                scriptStatus: '未绑定', dtsUrl: b.dtsUrl ?? '',
                // 批次 3：判据/补丁/现象进初始快照（判据随版本走，回滚和追溯才有依据）
                oracles: b.oracles ?? [], demoPatch: b.demoPatch ?? [], symptom: b.symptom ?? '',
                currentVersion: 1, createdAt: t, updatedAt: t,
            }), t);
            return caseId;
        });
        invalidateCaseCaches();
        return mapCase(await db.prepare('SELECT * FROM cases WHERE id = ?').get(created));
    });
    // 注意：批量操作必须注册在 /cases/:id 之前（单段路径会被 :id 捕获）
    route('POST', '/cases/batch-delete', async ({ body }) => {
        const ids = Array.isArray(body.ids)
            ? body.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0)
            : [];
        if (ids.length === 0)
            throw Object.assign(new Error('ids 必填（非空数字数组）'), { statusCode: 400 });
        const db = getDb();
        const marks = ids.map(() => '?').join(',');
        const deleted = await db.transaction(async () => {
            await db.prepare(`DELETE FROM case_versions WHERE case_id IN (${marks})`).run(...ids);
            await db.prepare(`DELETE FROM executions WHERE case_id IN (${marks})`).run(...ids);
            await db.prepare(`DELETE FROM analyses WHERE case_id IN (${marks})`).run(...ids);
            const r = await db.prepare(`DELETE FROM cases WHERE id IN (${marks})`).run(...ids);
            return r.changes;
        });
        invalidateCaseCaches();
        // 返回真实删除行数，而不是"请求里带了多少个 id"（后者会把不存在的 id 也算成已删除）
        return { ok: true, deleted };
    });
    route('PUT', '/cases/batch-status', async ({ body }) => {
        const b = body;
        const ids = Array.isArray(b.ids) ? b.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
        const status = String(b.status ?? '');
        if (ids.length === 0)
            throw Object.assign(new Error('ids 必填（非空数字数组）'), { statusCode: 400 });
        if (!['通过', '失败', '待确认', '未执行'].includes(status))
            throw Object.assign(new Error('status 非法'), { statusCode: 400 });
        const db = getDb();
        const marks = ids.map(() => '?').join(',');
        const r = await db.prepare(`UPDATE cases SET status = ?, updated_at = ? WHERE id IN (${marks})`).run(status, now(), ...ids);
        invalidateCaseCaches({ libCounts: false });
        return { ok: true, updated: r.changes, status };
    });
    route('POST', '/cases/:id/optimize', async ({ params }) => {
        const id = Number(params.id);
        const r = await optimizeCaseById(id, llm);
        invalidateCaseCaches();
        return { ok: true, ...r };
    }, { llm: true });
    // 单脚本真机执行（自动化脚本页「执行」按钮）：python main.py <module> → 解析 xdevice 结果
    route('POST', '/scripts/run', async ({ body }) => {
        const b = body;
        const libId = Number(b.libraryId);
        const name = String(b.name ?? '').trim();
        if (!libId || !/^[\w.-]+\.py$/i.test(name))
            throw Object.assign(new Error('libraryId / name(.py) 必填'), { statusCode: 400 });
        const db = getDb();
        const lib = await db.prepare('SELECT name, package_name FROM libraries WHERE id = ?').get(libId);
        if (!lib)
            throw Object.assign(new Error('三方库不存在'), { statusCode: 404 });
        if (!(await hdcAvailable()))
            throw Object.assign(new Error('真机未连接：未检测到 hdc 命令。请连接鸿蒙设备后重试'), { statusCode: 400 });
        const targets = await listTargets();
        if (targets.length === 0)
            throw Object.assign(new Error('真机未连接：hdc list targets 为空，请连接鸿蒙机型设备'), { statusCode: 400 });
        const pythonCmd = await detectPython();
        if (!pythonCmd)
            throw Object.assign(new Error(describePythonProbe(await probePythons())), { statusCode: 400 });
        // 设备租约（批次 4）：手动跑单脚本同样会写 user_config.xml，必须和计划执行互斥
        const devRow = await db.prepare('SELECT id FROM devices WHERE serial = ?').get(targets[0]);
        const deviceId = devRow?.id ?? null;
        const leaseOwner = `script:run:${process.pid}:${Date.now()}`;
        const lease = await acquireDeviceLease(deviceId, leaseOwner);
        if (!lease.ok) {
            throw Object.assign(new Error(`设备 ${targets[0]} 正被其他执行占用（${lease.owner || '未知执行'}，租约到 ${lease.until || '未知'}）。请稍后重试。`), { statusCode: 409 });
        }
        try {
            ensureHypiumProject({ name: lib.name, packageName: lib.package_name || lib.name }, targets[0]);
            const projDir = hypiumProjectDir(lib.name);
            const moduleStem = name.replace(/\.py$/i, '');
            const t0 = Date.now();
            const result = await runHypiumModule(pythonCmd, projDir, moduleStem, 10 * 60_000);
            return {
                ok: true,
                status: result.status,
                durationMs: Date.now() - t0,
                log: `设备 ${targets[0]} · ${pythonCmd} main.py ${moduleStem}\n${result.log}`,
                reportDir: result.reportDir,
            };
        }
        finally {
            await releaseDeviceLease(deviceId, leaseOwner).catch(() => { });
        }
    });
    // 单条用例生成并绑定 Python/Hypium 脚本（行内「转脚本」按钮）
    //
    // 本轮修复：这条路由以前直接调 `writeCaseScript`（只传 steps、不传 oracle、不过程序审批、
    // 不写 case_script_bindings），等于给「脚本生成」开了一扇绕过全部约束的旁路：
    //   - 脚本里没有用例判据，却把 cases.script_status 标成"已绑定"；
    //   - 执行器只看文件存在与否，于是这种脚本会被真机执行并可能记 passed；
    //   - 绑定状态机（fresh/stale/manual/broken）看不到这条用例。
    // 现在统一走 `bindCaseScript`（唯一入口：带 oracle、过审批、写绑定与哈希、失败明确回报）。
    route('POST', '/cases/:id/script', async ({ params }) => {
        const id = Number(params.id);
        const db = getDb();
        const c = await db.prepare(`SELECT l.name AS library_name FROM cases c JOIN libraries l ON l.id = c.library_id WHERE c.id = ?`).get(id);
        if (!c)
            throw Object.assign(new Error('用例不存在'), { statusCode: 404 });
        const r = await bindCaseScript(id, {});
        if (!r.ok) {
            throw Object.assign(new Error(r.reason ?? '脚本生成失败'), {
                statusCode: 400, unmappedStep: r.unmappedStep ?? null,
            });
        }
        invalidateCaseCaches();
        const file = String(r.binding?.script_path ?? '');
        return { ok: true, file: path.basename(file), dir: hypiumProjectDir(c.library_name) };
    });
    route('PUT', '/cases/:id', async ({ params, body }) => {
        const id = Number(params.id);
        const b = body;
        const db = getDb();
        const row = await getCaseOr404(db, id);
        const t = now();
        const nextVersion = row.current_version + 1;
        // 批次 3：判据（oracle）必须跟版本走 —— 以前快照只存 steps/expected，
        // 判据改了却不升版、不写快照，回滚后「steps 回到 V3、oracle 还是 V5」，
        // 而且执行记录无法回答「这条通过是基于哪条判据」。这里把 oracle/demoPatch/symptom 一并快照。
        const oraclesInput = b.oracles;
        if (oraclesInput !== undefined && !Array.isArray(oraclesInput)) {
            throw Object.assign(new Error('oracles 必须是数组（每条判据一个对象）'), { statusCode: 400 });
        }
        const nextOraclesJson = oraclesInput !== undefined
            ? JSON.stringify(oraclesInput)
            : String(row.oracle_json ?? '[]');
        const nextDemoPatchJson = b.demoPatch !== undefined
            ? JSON.stringify(b.demoPatch)
            : String(row.demo_patch_json ?? '[]');
        const nextSymptom = b.symptom !== undefined
            ? String(b.symptom)
            : String(row.symptom ?? '');
        const updated = await db.transaction(async () => {
            const snapshot = {
                id, libraryId: row.library_id, caseNo: row.case_no,
                name: b.name ?? row.name, source: b.source ?? row.source,
                precondition: b.precondition ?? row.precondition,
                // 必须校验数组：传入字符串会被原样落库，之后所有读取路径的 rawSteps.map() 都会抛
                // TypeError，把整个库的用例列表打成 500（只能改库才能恢复）。
                steps: normalizeStepsInput(b.steps) ?? parseStepsStored(row.steps),
                expected: b.expected ?? row.expected,
                status: b.status ?? row.status,
                scriptStatus: b.scriptStatus ?? row.script_status,
                dtsUrl: b.dtsUrl ?? row.dts_url,
                // 判据与补丁草案进快照（回滚/追溯用；老快照没有这两个字段时按 null 处理）
                oracles: oraclesInput !== undefined ? oraclesInput : parseJsonStored(row.oracle_json, []),
                demoPatch: b.demoPatch !== undefined
                    ? b.demoPatch
                    : parseJsonStored(row.demo_patch_json, []),
                symptom: nextSymptom,
                currentVersion: nextVersion, createdAt: row.created_at, updatedAt: t,
            };
            await db.prepare(`UPDATE cases SET name=?, source=?, precondition=?, steps=?, expected=?, status=?, script_status=?, dts_url=?, oracle_json=?, demo_patch_json=?, symptom=?, current_version=?, updated_at=? WHERE id=?`).run(snapshot.name, snapshot.source, snapshot.precondition, JSON.stringify(snapshot.steps), snapshot.expected, snapshot.status, snapshot.scriptStatus, snapshot.dtsUrl, nextOraclesJson, nextDemoPatchJson, nextSymptom, nextVersion, t, id);
            await db.prepare(`INSERT INTO case_versions (case_id, version, snapshot, change_note, author, author_type, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, nextVersion, JSON.stringify(snapshot), b.changeNote ?? 'AI 自动更新：版本自动递增。', b.author ?? 'AI 用例更新 Agent', b.authorType ?? 'ai', t);
            return snapshot;
        });
        invalidateCaseCaches();
        return updated;
    });
    route('DELETE', '/cases/:id', async ({ params }) => {
        const id = Number(params.id);
        const db = getDb();
        const row = await getCaseOr404(db, id);
        // 危险操作闸门（P0-4）：删用例连带版本与执行记录
        await requireApproval('case.delete', `case:${id}:delete`, { caseId: id, caseNo: String(row.case_no ?? '') }, 'web');
        await db.transaction(async () => {
            await db.prepare('DELETE FROM case_versions WHERE case_id = ?').run(id);
            await db.prepare('DELETE FROM executions WHERE case_id = ?').run(id);
            await db.prepare('DELETE FROM analyses WHERE case_id = ?').run(id);
            await db.prepare('DELETE FROM cases WHERE id = ?').run(id);
        });
        invalidateCaseCaches();
        return { ok: true, deletedCaseNo: row.case_no };
    });
    route('POST', '/cases/:id/rollback', async ({ params, body }) => {
        const id = Number(params.id);
        const target = Number(body.version);
        if (!target)
            throw Object.assign(new Error('version 必填'), { statusCode: 400 });
        const db = getDb();
        const row = await getCaseOr404(db, id);
        const vrow = await db.prepare('SELECT * FROM case_versions WHERE case_id = ? AND version = ?').get(id, target);
        if (!vrow)
            throw Object.assign(new Error(`版本 V${target} 不存在`), { statusCode: 404 });
        const snap = JSON.parse(vrow.snapshot);
        const t = now();
        const nextVersion = row.current_version + 1;
        // 批次 3：判据一起回滚（老快照没有 oracles 字段时保留当前值，避免把判据清空）
        const restoredOracles = snap.oracles !== undefined ? JSON.stringify(snap.oracles) : String(row.oracle_json ?? '[]');
        const restoredDemoPatch = snap.demoPatch !== undefined ? JSON.stringify(snap.demoPatch) : String(row.demo_patch_json ?? '[]');
        const restoredSymptom = snap.symptom !== undefined ? String(snap.symptom) : String(row.symptom ?? '');
        await db.transaction(async () => {
            await db.prepare(`UPDATE cases SET name=?, source=?, precondition=?, steps=?, expected=?, status=?, script_status=?, oracle_json=?, demo_patch_json=?, symptom=?, current_version=?, updated_at=? WHERE id=?`).run(snap.name, snap.source, snap.precondition, JSON.stringify(snap.steps), snap.expected, snap.status, snap.scriptStatus, restoredOracles, restoredDemoPatch, restoredSymptom, nextVersion, t, id);
            await db.prepare(`INSERT INTO case_versions (case_id, version, snapshot, change_note, author, author_type, created_at)
        VALUES (?, ?, ?, ?, ?, 'human', ?)`).run(id, nextVersion, JSON.stringify({ ...snap, currentVersion: nextVersion, updatedAt: t }), `回滚到 V${target}：内容恢复至该版本快照。`, body.author ?? '测试工程师', t);
        });
        invalidateCaseCaches();
        return { id, currentVersion: nextVersion, rolledBackTo: target, updatedAt: t };
    });
    // ---- Excel 导入 / 导出（需求：导入 excel 表格并保存到数据库 / 导出 excel）----
    const CASE_HEADERS = ['用例编号', '用例名称', '来源', '前置条件', '操作步骤', '预期结果', '状态', '脚本状态', '当前版本', '更新时间'];
    route('POST', '/cases/import', async ({ body }) => {
        const b = body;
        const libraryId = Number(b.libraryId);
        if (!libraryId || !b.base64)
            throw Object.assign(new Error('libraryId / base64 必填'), { statusCode: 400 });
        const db = getDb();
        const lib = await db.prepare('SELECT id, name FROM libraries WHERE id = ?').get(libraryId);
        if (!lib)
            throw Object.assign(new Error('三方库不存在'), { statusCode: 404 });
        const wb = XLSX.read(b.base64, { type: 'base64' });
        const sheet = wb.Sheets[wb.SheetNames[0]];
        if (!sheet)
            throw Object.assign(new Error('Excel 中没有工作表'), { statusCode: 400 });
        const raw = XLSX.utils.sheet_to_json(sheet, { defval: '' });
        const t = now();
        const errors = [];
        let imported = 0;
        let skipped = 0;
        // 批次 3：序号按「已有 C-IMP-* 的最大序号 + 1」算（COUNT(*) 在删过用例后会回退 → 撞唯一键）
        const existingImpNos = (await db.prepare('SELECT case_no FROM cases WHERE library_id = ?').all(libraryId))
            .map((r) => r.case_no);
        let seq = nextCaseSeq(existingImpNos, 'C-IMP-') - 1;
        await db.transaction(async () => {
            const insertCase = db.prepare(`INSERT INTO cases (library_id, case_no, name, source, precondition, steps, expected, status, script_status, oracle_json, demo_patch_json, symptom, current_version, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '[]', '', 1, ?, ?)`);
            const insertVer = db.prepare(`INSERT INTO case_versions (case_id, version, snapshot, change_note, author, author_type, created_at)
        VALUES (?, 1, ?, 'Excel 导入初始创建', 'Excel 导入', 'human', ?)`);
            for (let ri = 0; ri < raw.length; ri++) {
                const row = raw[ri];
                const norm = normalizeCaseRow(row);
                if (!norm.name) {
                    skipped++;
                    continue;
                }
                try {
                    const caseNo = norm.caseNo || formatCaseNo('C-IMP-', ++seq, 4);
                    const steps = norm.steps;
                    const res = await insertCase.run(libraryId, caseNo, norm.name, norm.source ?? '新需求引入', norm.precondition ?? '', JSON.stringify(steps), norm.expected ?? '', norm.status ?? '未执行', norm.scriptStatus ?? '未绑定', t, t);
                    const caseId = Number(res.lastInsertRowid);
                    await insertVer.run(caseId, JSON.stringify({
                        id: caseId, libraryId, caseNo, name: norm.name, source: norm.source ?? '新需求引入',
                        precondition: norm.precondition ?? '', steps, expected: norm.expected ?? '',
                        status: norm.status ?? '未执行', scriptStatus: norm.scriptStatus ?? '未绑定',
                        currentVersion: 1, createdAt: t, updatedAt: t,
                    }), t);
                    imported++;
                }
                catch (e) {
                    // 用循环下标定位行号：原来对原数组做 indexOf 既是 O(n²)，
                    // 又会在存在重复行时永远指向第一处，报错行号不可信。
                    errors.push(`第 ${ri + 2} 行：${e.message}`);
                }
            }
        });
        invalidateCaseCaches();
        return { imported, skipped, errors, libraryId, libraryName: lib.name, fileName: b.fileName ?? null };
    });
    route('GET', '/cases/stats/overview', async () => {
        return withCache('stats:cases', () => withRead(async (db) => {
            const total = (await db.prepare('SELECT COUNT(*) AS n FROM cases').get())?.n ?? 0;
            const byStatus = await db.prepare('SELECT status, COUNT(*) AS n FROM cases GROUP BY status').all();
            const versioned = (await db.prepare('SELECT COUNT(*) AS n FROM cases WHERE current_version > 1').get())?.n ?? 0;
            return { total, byStatus, versioned };
        }));
    });
    // ---- M7 分表统计 ----
    route('GET', '/stats/sharding', async () => withCache('stats:sharding', async () => shardStats()));
    // ---- models ----
    route('GET', '/models', async () => {
        return (await getDb().prepare('SELECT * FROM models ORDER BY is_default DESC, id').all()).map(mapModel);
    });
    // DSH 当前实际默认模型（供系统配置页展示，agent.defaultModel 留空时即跟随它）
    route('GET', '/models/dsh-default', async () => {
        return { configured: getSetting('agent.defaultModel', ''), dshDefault: readDshDefaultModel() };
    });
    // 当前生效的模型配置（含来源标注）：env 覆盖命中时 source='env'，否则跟随 DB 候选首位。
    // 对应 publishhar 的 Env.sources 思路——排查"为什么用了这个模型"时先看来源。
    route('GET', '/models/effective', async () => {
        const env = readLlmEnvOverride();
        if (env) {
            return {
                source: 'env',
                name: env.name, provider: env.provider, protocol: env.protocol,
                baseUrl: env.base_url, modelId: env.model_id, hasApiKey: env.api_key !== '',
            };
        }
        const rows = await listDirectModels();
        if (rows.length === 0) {
            return { source: 'none', name: '', provider: '', protocol: 'openai', baseUrl: '', modelId: '', hasApiKey: false };
        }
        const preferredName = String(getSetting('agent.defaultModel', '') || '').trim();
        const head = rows.find((m) => m.model_id === preferredName || m.name === preferredName)
            ?? rows.find((m) => m.is_default === 1) ?? rows[0];
        return {
            source: 'db',
            id: head.id, name: head.name, provider: head.provider, protocol: head.protocol,
            baseUrl: head.base_url, modelId: head.model_id, hasApiKey: head.api_key !== '',
            candidates: rows.length,
        };
    });
    route('POST', '/models', async ({ body }) => {
        const b = body;
        if (!b.name || !b.baseUrl || !b.modelId)
            throw Object.assign(new Error('name / baseUrl / modelId 必填'), { statusCode: 400 });
        const db = getDb();
        const t = now();
        // 新建时不存在"原值"，掩码视为空凭据（掩码只应出现在回显里）
        const apiKey = isMaskedSecret(b.apiKey) ? '' : encryptSecret(String(b.apiKey ?? ''));
        const baseUrl = assertSafeModelBaseUrl(b.baseUrl);
        const res = await db.prepare(`INSERT INTO models (name, provider, base_url, model_id, api_key, protocol, is_default, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`).run(b.name, b.provider ?? 'custom', baseUrl, b.modelId, apiKey, normalizeProtocol(b.protocol), t, t);
        return mapModel(await db.prepare('SELECT * FROM models WHERE id = ?').get(Number(res.lastInsertRowid)));
    }, { role: 'admin' });
    route('PUT', '/models/:id', async ({ params, body }) => {
        const id = Number(params.id);
        const b = body;
        const db = getDb();
        const row = await getModelOr404(db, id);
        const t = now();
        // 密钥字段：掩码回显 → 保持原值（库里的密文原样写回，不二次加密）；显式空串 → 清空；其它 → 加密新值
        const apiKey = sealSecretInput(resolveSecretInput(b.apiKey, String(row.api_key ?? '')), String(row.api_key ?? ''));
        const baseUrl = b.baseUrl === undefined ? String(row.base_url) : assertSafeModelBaseUrl(b.baseUrl);
        await db.prepare(`UPDATE models SET name=?, provider=?, base_url=?, model_id=?, api_key=?, protocol=?, is_default=?, updated_at=? WHERE id=?`).run(b.name ?? row.name, b.provider ?? row.provider, baseUrl, b.modelId ?? row.model_id, apiKey, b.protocol === undefined ? normalizeProtocol(row.protocol) : normalizeProtocol(b.protocol), b.isDefault === undefined ? row.is_default : (b.isDefault ? 1 : 0), t, id);
        if (b.isDefault)
            await db.prepare(`UPDATE models SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END`).run(id);
        return mapModel(await db.prepare('SELECT * FROM models WHERE id = ?').get(id));
    }, { role: 'admin' });
    route('DELETE', '/models/:id', async ({ params }) => {
        const id = Number(params.id);
        const db = getDb();
        const row = await getModelOr404(db, id);
        if (row.is_default === 1)
            throw Object.assign(new Error('不能删除默认模型'), { statusCode: 400 });
        await db.prepare('DELETE FROM models WHERE id = ?').run(id);
        return { ok: true };
    }, { role: 'admin' });
    // 连通性测试会真实发起一次模型调用并携带凭据 → 计入 LLM 限流，且对存量 baseUrl 再做一次安全校验
    route('POST', '/models/:id/test', async ({ params }) => {
        const row = await getModelOr404(getDb(), Number(params.id));
        const cfg = {
            baseUrl: row.base_url, modelId: row.model_id,
            apiKey: decryptSecret(String(row.api_key ?? '')),
            protocol: normalizeProtocol(row.protocol),
        };
        if (!cfg.apiKey)
            return { ok: false, latencyMs: null, message: '未配置 API Key：请在设置中填写后重试' };
        const baseUrl = assertSafeModelBaseUrl(cfg.baseUrl);
        const started = Date.now();
        try {
            // 协议分发：openai 走 /chat/completions（Bearer），anthropic 走 /v1/messages（x-api-key）
            const isAnthropic = cfg.protocol === 'anthropic';
            const url = isAnthropic
                ? (baseUrl.replace(/\/+$/, '').endsWith('/v1') ? `${baseUrl.replace(/\/+$/, '')}/messages` : `${baseUrl.replace(/\/+$/, '')}/v1/messages`)
                : baseUrl.replace(/\/+$/, '') + '/chat/completions';
            const res = await fetch(url, {
                method: 'POST',
                headers: isAnthropic
                    ? { 'Content-Type': 'application/json', 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' }
                    : { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
                body: JSON.stringify(isAnthropic
                    ? { model: cfg.modelId, system: '你是连通性测试。', messages: [{ role: 'user', content: '请只回复：OK' }], max_tokens: 16 }
                    : { model: cfg.modelId, messages: [{ role: 'user', content: '你是连通性测试。请只回复：OK' }], max_tokens: 16 }),
                signal: AbortSignal.timeout(30_000),
            });
            if (!res.ok) {
                const text = await res.text().catch(() => '');
                return { ok: false, latencyMs: Date.now() - started, message: `LLM ${res.status} ${res.statusText}: ${text.slice(0, 160)}` };
            }
            const data = (await res.json());
            const preview = isAnthropic
                ? (data.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('').slice(0, 120)
                : data.choices?.[0]?.message?.content?.slice(0, 120);
            return { ok: true, latencyMs: Date.now() - started, message: `HTTP 200 · 延迟 ${Date.now() - started}ms · ${cfg.protocol}`, responsePreview: preview };
        }
        catch (e) {
            return { ok: false, latencyMs: Date.now() - started, message: e.message };
        }
    }, { llm: true, role: 'admin' });
    // ---- prompts ----
    route('GET', '/prompts', async () => withCache('prompts', async () => (await getDb().prepare('SELECT * FROM prompts ORDER BY builtin DESC, id').all()).map(mapPrompt)));
    route('POST', '/prompts', async ({ body }) => {
        const b = body;
        if (!b.name || !b.content)
            throw Object.assign(new Error('name / content 必填'), { statusCode: 400 });
        const db = getDb();
        void cacheDel('prompts');
        const t = now();
        const res = await db.prepare(`INSERT INTO prompts (name, role, content, skill, variables, builtin, version, updated_at) VALUES (?, ?, ?, ?, ?, 0, 1, ?)`).run(b.name, b.role ?? '', b.content, b.skill ?? '', JSON.stringify(b.variables ?? []), t);
        return mapPrompt(await db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(res.lastInsertRowid)));
    });
    route('PUT', '/prompts/:id', async ({ params, body }) => {
        const id = Number(params.id);
        const b = body;
        const db = getDb();
        void cacheDel('prompts');
        const row = await getPromptOr404(db, id);
        const t = now();
        await db.prepare(`UPDATE prompts SET name=?, role=?, content=?, skill=?, variables=?, version=version+1, updated_at=? WHERE id=?`).run(b.name ?? row.name, b.role ?? row.role, b.content ?? row.content, b.skill ?? row.skill, JSON.stringify(b.variables ?? JSON.parse(row.variables || '[]')), t, id);
        return mapPrompt(await db.prepare('SELECT * FROM prompts WHERE id = ?').get(id));
    });
    route('DELETE', '/prompts/:id', async ({ params }) => {
        const id = Number(params.id);
        const db = getDb();
        const row = await getPromptOr404(db, id);
        if (row.builtin === 1)
            throw Object.assign(new Error('内置模板不可删除'), { statusCode: 400 });
        void cacheDel('prompts');
        await db.prepare('DELETE FROM prompts WHERE id = ?').run(id);
        return { ok: true };
    });
    // ---- tasks ----
    route('POST', '/tasks', async ({ body }) => {
        const b = body;
        if (!b.type)
            throw Object.assign(new Error('type 必填'), { statusCode: 400 });
        const db = getDb();
        const t = now();
        const taskNo = await nextTaskNo();
        // 服务端按 type 归一化标题，防止客户端传错标题（如「更新测试用例」显示成「编写测试用例」）
        const titleByType = {
            pull_repo: '拉取仓库代码', update_repo: '更新仓库代码', write_cases: '编写测试用例',
            explore_cases: '真机遍历生成用例',
            update_cases: '更新测试用例', to_script: '用例转自动化脚本',
            matrix_cases: '矩阵驱动生成用例',
            integrate_cases: '整合初版用例为正式用例',
            analyze_issue: '问题根因定位与自测试',
        };
        const title = b.title ?? titleByType[b.type] ?? b.type;
        const traceId = `tr-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
        const res = await db.prepare(`INSERT INTO tasks (task_no, type, title, library_id, input, trace, trace_id, status, progress, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, '[]', ?, 'pending', 0, ?, ?)`).run(taskNo, b.type, title, b.libraryId ?? null, b.input ?? '', traceId, t, t);
        const id = Number(res.lastInsertRowid);
        // 入任务 lane：同库串行、跨库并行（替代裸 setImmediate —— 无串行时同库任务互相踩工作区）
        enqueueTask(id, b.libraryId ?? null, llm);
        return mapTask(await db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));
    }, { llm: true });
    route('GET', '/tasks', async ({ query }) => {
        const status = query.get('status') ?? '';
        const cursor = Number(query.get('cursor')) || 0;
        const conds = [];
        const p = { cursor };
        if (status) {
            conds.push('status = @status');
            p.status = status;
        }
        if (cursor)
            conds.push('id < @cursor');
        const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
        const rows = await getDb().prepare(`SELECT * FROM tasks ${where} ORDER BY id DESC LIMIT 100`).all(p);
        // 统一列表信封：nextCursor 必须放在对象上。挂在数组属性上会被 JSON.stringify 直接丢弃，
        // 客户端永远拿不到游标，这类列表就只能看第一页（历史数据不可达）。
        return { items: rows.map(mapTask), nextCursor: lastIdOf(rows) };
    });
    route('GET', '/tasks/:id', async ({ params }) => {
        const row = await getDb().prepare('SELECT * FROM tasks WHERE id = ?').get(Number(params.id));
        if (!row)
            throw Object.assign(new Error('任务不存在'), { statusCode: 404 });
        return mapTask(row);
    });
    // 任务轨迹事件流（append-only，增量读）：tasks.trace 只是它的快照。
    // afterSeq 让客户端只拉新事件——#6 SSE 推送的读接口就是这一个。
    route('GET', '/tasks/:id/events', async ({ params, query }) => {
        const id = Number(params.id);
        const row = await getDb().prepare('SELECT id FROM tasks WHERE id = ?').get(id);
        if (!row)
            throw Object.assign(new Error('任务不存在'), { statusCode: 404 });
        const afterSeq = Number(query.get('afterSeq')) || 0;
        const limit = clampInt(query.get('limit'), 500, 1, 1000);
        return { ok: true, rows: await readTaskEvents(id, { afterSeq, limit }) };
    });
    route('POST', '/tasks/:id/retry', async ({ params }) => {
        const id = Number(params.id);
        const db = getDb();
        const row = await db.prepare('SELECT status, library_id FROM tasks WHERE id = ?').get(id);
        if (!row)
            throw Object.assign(new Error('任务不存在'), { statusCode: 404 });
        if (row.status !== 'failed' && row.status !== 'cancelled')
            throw Object.assign(new Error('仅失败/已取消任务可重试'), { statusCode: 400 });
        await db.prepare(`UPDATE tasks SET status='pending', progress=0, error=NULL, cancel_requested=0, updated_at=? WHERE id=?`).run(now(), id);
        enqueueTask(id, row.library_id, llm);
        return { ok: true };
    });
    route('POST', '/tasks/:id/cancel', async ({ params }) => {
        const id = Number(params.id);
        const db = getDb();
        const row = await db.prepare('SELECT status FROM tasks WHERE id = ?').get(id);
        if (!row)
            throw Object.assign(new Error('任务不存在'), { statusCode: 404 });
        // 批次 4：取消请求先落库 —— 任务可能跑在**另一个 worker**，本进程的 AbortController 根本管不到；
        // 落库后由持有运行的 worker 轮询到并 abort（见 taskLane）。
        await db.prepare('UPDATE tasks SET cancel_requested = 1, updated_at = ? WHERE id = ?').run(now(), id);
        const r = await cancelTask(id);
        if (r === 'already_finished') {
            // 本进程没有这个任务，但 DB 里还是 running → 交给持有者轮询取消
            if (row.status === 'running' || row.status === 'pending')
                return { ok: true, result: 'requested' };
            throw Object.assign(new Error('任务已终态，无需取消'), { statusCode: 400 });
        }
        return { ok: true, result: r };
    });
    route('DELETE', '/tasks/:id', async ({ params }) => {
        const id = Number(params.id);
        const db = getDb();
        const row = await db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
        if (!row)
            throw Object.assign(new Error('任务不存在'), { statusCode: 404 });
        // 危险操作闸门（P0-4）：删任务连带事件流
        await requireApproval('task.delete', `task:${id}:delete`, { taskNo: row.task_no }, 'web');
        // 事件流一并删掉：任务没了还留着一堆 task_events 只是垃圾（且占用唯一键空间）
        await db.prepare('DELETE FROM task_events WHERE task_id = ?').run(id);
        await db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
        return { ok: true, deletedTaskNo: row.task_no };
    });
    // ---- 仓库本地目录（拉取仓库代码后查看）----
    route('GET', '/repos', async () => {
        const rows = await getDb().prepare(`SELECT id, name, repo_url, repo_subpath, current_version, last_commit, last_synced_at FROM libraries WHERE repo_url != '' ORDER BY name`).all();
        return rows.map((r) => {
            const dir = repoDirFor(r);
            // 「是否已拉取」必须看**仓库根**有没有 .git：单体仓 171 个库共享一份克隆，
            // 而库目录 = 仓库根 + 子目录，子目录里本来就没有 .git——照旧写法会把已拉取的
            // 单体仓库永远显示成"未拉取"（用户据此反复点拉取，白等一场）。
            // 没有 repo_url 的历史库才退回按库名定位的目录。
            const repoRoot = r.repo_url ? repoRootDir(r.repo_url) : dir;
            return {
                id: r.id,
                name: r.name,
                repoUrl: r.repo_url,
                dir,
                exists: fs.existsSync(path.join(repoRoot, '.git')),
                version: r.current_version,
                lastCommit: r.last_commit,
                lastSyncedAt: r.last_synced_at,
            };
        }).sort((a, b) => Number(b.exists) - Number(a.exists) || a.name.localeCompare(b.name));
    });
    // 自动化脚本目录（Python/Hypium：workspace/hypium/<lib>/testcases/<lib>）
    route('GET', '/scripts', async () => {
        const rows = await getDb().prepare('SELECT id, name FROM libraries ORDER BY name').all();
        return rows.map((r) => {
            const dir = path.join(hypiumProjectDir(r.name), 'testcases', r.name.replace(/[^\w.-]/g, '_'));
            let fileCount = 0;
            if (fs.existsSync(dir)) {
                try {
                    fileCount = fs.readdirSync(dir).filter((f) => f.endsWith('.py')).length;
                }
                catch { /* 忽略 */ }
            }
            return { id: r.id, name: r.name, dir, exists: fileCount > 0, fileCount };
        }).sort((a, b) => Number(b.exists) - Number(a.exists) || a.name.localeCompare(b.name));
    });
    route('GET', '/repos/:id/files', async ({ params, query }) => {
        const db = getDb();
        const lib = await db.prepare('SELECT id, name, repo_url, repo_subpath FROM libraries WHERE id = ?').get(Number(params.id));
        if (!lib)
            throw Object.assign(new Error('三方库不存在'), { statusCode: 404 });
        const rootKind = query.get('root') ?? 'repos';
        const root = rootKind === 'scripts'
            ? path.join(hypiumProjectDir(lib.name), 'testcases', lib.name.replace(/[^\w.-]/g, '_'))
            : rootKind === 'hypium'
                ? path.join(hypiumProjectDir(lib.name), 'testcases', lib.name.replace(/[^\w.-]/g, '_'))
                : repoDirFor(lib);
        if (!fs.existsSync(root)) {
            throw Object.assign(new Error(rootKind !== 'repos' ? '该库还没有 Python/Hypium 脚本，请先执行「用例转自动化脚本」或在右侧新建' : '仓库尚未拉取到本地，请先执行「拉取仓库代码」'), { statusCode: 404 });
        }
        const rel = (query.get('path') ?? '').replace(/^\/+/, '');
        const dir = path.resolve(root, rel);
        if (dir !== root && !dir.startsWith(root + path.sep))
            throw Object.assign(new Error('非法路径'), { statusCode: 400 });
        if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory())
            throw Object.assign(new Error('目录不存在'), { statusCode: 404 });
        const entries = fs.readdirSync(dir, { withFileTypes: true })
            .filter((e) => e.name !== '.git')
            .map((e) => {
            const st = fs.statSync(path.join(dir, e.name));
            return {
                name: e.name,
                type: e.isDirectory() ? 'dir' : 'file',
                size: e.isDirectory() ? 0 : st.size,
                mtime: st.mtime.toISOString(),
            };
        })
            .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
        return { path: rel, entries };
    });
    route('GET', '/repos/:id/file', async ({ params, query }) => {
        const db = getDb();
        const lib = await db.prepare('SELECT id, name, repo_url, repo_subpath FROM libraries WHERE id = ?').get(Number(params.id));
        if (!lib)
            throw Object.assign(new Error('三方库不存在'), { statusCode: 404 });
        const rootKind = query.get('root') ?? 'repos';
        const root = rootKind === 'repos' ? repoDirFor(lib) : path.join(hypiumProjectDir(lib.name), 'testcases', lib.name.replace(/[^\w.-]/g, '_'));
        const rel = (query.get('path') ?? '').replace(/^\/+/, '');
        if (!rel)
            throw Object.assign(new Error('缺少文件路径'), { statusCode: 400 });
        const file = path.resolve(root, rel);
        if (file !== root && !file.startsWith(root + path.sep))
            throw Object.assign(new Error('非法路径'), { statusCode: 400 });
        if (!fs.existsSync(file) || !fs.statSync(file).isFile())
            throw Object.assign(new Error('文件不存在'), { statusCode: 404 });
        const stat = fs.statSync(file);
        const truncated = stat.size > 256 * 1024;
        const buf = fs.readFileSync(file);
        const content = buf.subarray(0, 256 * 1024).toString('utf8');
        return { name: rel, content, truncated, binary: buf.includes(0) };
    });
    // 删除自动化脚本（仅 hypium 目录下 .py，带路径穿越防护）
    route('DELETE', '/repos/:libraryId/file', async ({ params, query }) => {
        const db = getDb();
        const lib = await db.prepare('SELECT id, name, repo_url, repo_subpath FROM libraries WHERE id = ?').get(Number(params.libraryId));
        if (!lib)
            throw Object.assign(new Error('三方库不存在'), { statusCode: 404 });
        const rootKind = query.get('root') ?? 'repos';
        const rel = (query.get('path') ?? '').replace(/^\/+/, '');
        // 危险操作闸门（P0-4）：删工程内的脚本文件
        await requireApproval('script.delete', `script:${params.libraryId}:${rootKind}:${rel}:delete`, { name: lib.name, file: rel }, 'web');
        let file;
        if (rootKind === 'repos') {
            if (!rel.endsWith('.ts'))
                throw Object.assign(new Error('仅支持删除 .ts 脚本文件'), { statusCode: 400 });
            const root = repoDirFor(lib);
            file = path.resolve(root, rel);
            if (file !== root && !file.startsWith(root + path.sep))
                throw Object.assign(new Error('非法路径'), { statusCode: 400 });
        }
        else {
            if (!rel || !/\.py$/i.test(rel) || rel.includes('..') || /[\\/]/.test(rel)) {
                throw Object.assign(new Error('仅支持删除当前目录下的 .py 脚本文件'), { statusCode: 400 });
            }
            const root = path.join(hypiumProjectDir(lib.name), 'testcases', lib.name.replace(/[^\w.-]/g, '_'));
            file = path.resolve(root, rel);
            if (!file.startsWith(path.resolve(root)))
                throw Object.assign(new Error('非法路径'), { statusCode: 400 });
        }
        if (!fs.existsSync(file) || !fs.statSync(file).isFile())
            throw Object.assign(new Error('文件不存在'), { statusCode: 404 });
        fs.unlinkSync(file);
        return { ok: true, deleted: rel };
    });
    // 新建 / 编辑自动化脚本（hypium 目录 .py；body: { name, content }）
    route('PUT', '/repos/:libraryId/file', async ({ params, body }) => {
        const db = getDb();
        const lib = await db.prepare('SELECT id, name FROM libraries WHERE id = ?').get(Number(params.libraryId));
        if (!lib)
            throw Object.assign(new Error('三方库不存在'), { statusCode: 404 });
        const b = body;
        const name = String(b.name ?? '').replace(/^\/+/, '').trim();
        const content = String(b.content ?? '');
        if (!name || !/\.py$/i.test(name) || /[\\]/.test(name) || name.includes('..')) {
            throw Object.assign(new Error('文件名非法：须为当前目录下的 .py 文件（如 C-AI-001.py）'), { statusCode: 400 });
        }
        const root = path.join(hypiumProjectDir(lib.name), 'testcases', lib.name.replace(/[^\w.-]/g, '_'));
        const file = path.resolve(root, name);
        if (!file.startsWith(path.resolve(root)))
            throw Object.assign(new Error('非法路径'), { statusCode: 400 });
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content, 'utf8');
        return { ok: true, saved: name, size: Buffer.byteLength(content, 'utf8') };
    });
    // ---- plans ----
    route('GET', '/plans', async () => {
        const db = getDb();
        const rows = await db.prepare('SELECT * FROM plans ORDER BY id DESC LIMIT 100').all();
        const stats = await db.prepare(`SELECT plan_id,
      SUM(CASE WHEN status='passed' THEN 1 ELSE 0 END) AS passed,
      SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed,
      COUNT(*) AS total FROM executions GROUP BY plan_id`).all();
        return rows.map((r) => ({ ...mapPlan(r), execStats: stats.find((s) => s.plan_id === r.id) ?? null }));
    });
    route('POST', '/plans', async ({ body }) => {
        const b = body;
        if (!b.name || !b.type)
            throw Object.assign(new Error('name / type 必填'), { statusCode: 400 });
        const scriptMode = ['script', 'step'].includes(String(b.scriptMode ?? '')) ? String(b.scriptMode) : '';
        // B1：基线模式校验。fixed 必须带 ready 基线 id；pr 模式 B4 未实现 PR 同步，明确拒绝（不静默降级）。
        const baselineMode = ['latest', 'fixed', 'pr'].includes(String(b.baselineMode ?? '')) ? String(b.baselineMode) : 'latest';
        const baselineId = Number(b.baselineId) || null;
        if (baselineMode === 'fixed') {
            if (!baselineId)
                throw Object.assign(new Error('fixed 基线模式必须指定 baselineId'), { statusCode: 400 });
            const bl = await getBaselineDetail(baselineId);
            if (!bl)
                throw Object.assign(new Error('指定的基线不存在'), { statusCode: 404 });
            if (bl.status !== 'ready')
                throw Object.assign(new Error(`基线 ${bl.baseline_no} 状态为 ${bl.status}，不可绑定计划`), { statusCode: 409 });
        }
        if (baselineMode === 'pr')
            throw Object.assign(new Error('pr 基线模式需要先完成 PR 同步（B4），当前不可用'), { statusCode: 400 });
        const db = getDb();
        const t = now();
        const planNo = await nextPlanNo();
        const scope = b.scope ?? { libraryIds: [], caseIds: [] };
        const deviceIds = b.deviceIds ?? [];
        const res = await db.prepare(`INSERT INTO plans (plan_no, name, type, cron, scope, device_ids, status, fail_policy, script_mode, baseline_id, baseline_mode, error, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, '', ?, ?)`).run(planNo, b.name, b.type, b.cron ?? null, JSON.stringify(scope), JSON.stringify(deviceIds), b.failPolicy ?? 'continue', scriptMode, baselineId, baselineMode, t, t);
        const id = Number(res.lastInsertRowid);
        if (b.type === 'scheduled' && b.cron) {
            try {
                registerScheduledPlan(id, b.cron);
            }
            catch (e) {
                await db.prepare('DELETE FROM plans WHERE id = ?').run(id);
                throw e;
            }
        }
        if (b.type === 'immediate') {
            // 不在这里预置 running：占位交给 executePlan 的原子 UPDATE，避免"先置位再执行"中间
            // 出现前端轮询到 running、而实际执行体还没起来的假状态
            setImmediate(() => { executePlan(id).catch((e) => console.error(`[plan #${id}] 执行失败：`, e.message)); });
        }
        return mapPlan(await db.prepare('SELECT * FROM plans WHERE id = ?').get(id));
    });
    route('POST', '/plans/:id/run', async ({ params }) => {
        const id = Number(params.id);
        const db = getDb();
        const row = await db.prepare('SELECT * FROM plans WHERE id = ?').get(id);
        if (!row)
            throw Object.assign(new Error('计划不存在'), { statusCode: 404 });
        if (row.status === 'running') {
            // 批次 4：运行中再触发 → 排队一次（合并），完成后自动补跑；不再直接 409 丢弃
            await db.prepare('UPDATE plans SET pending_run = 1, updated_at = ? WHERE id = ? AND pending_run = 0').run(now(), id);
            return { ok: true, queued: true };
        }
        // 占位与终态由 executePlan 负责；这里不再"先置 running"，否则执行体覆盖异常会让状态永久卡住
        setImmediate(() => { executePlan(id).catch((e) => console.error(`[plan #${id}] 执行失败：`, e.message)); });
        return { ok: true, accepted: true };
    });
    // 取消执行中的计划（批次 4）：取消请求**落库**（plans.cancel_requested），
    // 执行器每条用例前读一次 → 多 worker / 进程重启后都能生效；旧实现只有进程内 map，跨进程取消常常无效。
    route('POST', '/plans/:id/cancel', async ({ params }) => {
        const id = Number(params.id);
        const db = getDb();
        const row = await db.prepare('SELECT status FROM plans WHERE id = ?').get(id);
        if (!row)
            throw Object.assign(new Error('计划不存在'), { statusCode: 404 });
        if (row.status !== 'running') {
            throw Object.assign(new Error('该计划当前没有在执行（只有 running 状态才能取消）'), { statusCode: 409 });
        }
        await db.prepare(`UPDATE plans SET cancel_requested = 1, progress_note = '收到取消请求，正在当前用例结束后停止…', updated_at = ? WHERE id = ?`)
            .run(now(), id);
        return { ok: true, requested: true };
    });
    route('DELETE', '/plans/:id', async ({ params }) => {
        const id = Number(params.id);
        // 先停掉定时任务：否则计划行删了、cron 还在按周期触发 executePlan 并永久报错
        unregisterScheduledPlan(id);
        const r = await getDb().prepare('DELETE FROM plans WHERE id = ?').run(id);
        if (!Number(r.changes))
            throw Object.assign(new Error('计划不存在'), { statusCode: 404 });
        return { ok: true };
    });
    // ---- executions ----
    route('GET', '/executions', async ({ query }) => {
        const planId = Number(query.get('planId')) || null;
        const status = query.get('status') ?? '';
        const baselineId = Number(query.get('baselineId')) || null;
        const testRunId = Number(query.get('testRunId')) || null;
        const runItemId = Number(query.get('runItemId')) || null;
        const limit = clampInt(query.get('limit'), 50, 1, 200);
        const cursor = Number(query.get('cursor')) || 0;
        const conds = [];
        const p = { limit, cursor };
        if (planId) {
            conds.push('e.plan_id = @planId');
            p.planId = planId;
        }
        if (status) {
            conds.push('e.status = @status');
            p.status = status;
        }
        if (baselineId) {
            conds.push('e.baseline_id = @baselineId');
            p.baselineId = baselineId;
        }
        if (testRunId) {
            conds.push('e.test_run_id = @testRunId');
            p.testRunId = testRunId;
        }
        if (runItemId) {
            conds.push('e.run_item_id = @runItemId');
            p.runItemId = runItemId;
        }
        if (cursor)
            conds.push('e.id < @cursor');
        const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
        const rows = await getDb().prepare(
        // 批次 7：列表只取 mapExecution 用到的列（`e.*` 会把 steps/thinking/logs/actual_json
        // 这些大字段全捞出来，大库翻页时单页能到几百 KB；详情接口仍取全量）
        `SELECT e.id, e.plan_id, e.case_id, e.library_id, e.device_id, e.status, e.steps, e.thinking, e.logs,
              e.test_run_id, e.run_item_id, e.baseline_id, e.case_version, e.library_version, e.commit_sha,
              e.actual_json, e.started_at, e.finished_at,
              c.case_no, c.name AS case_name, l.name AS library_name, d.serial AS device_serial
       FROM executions e
       LEFT JOIN cases c ON c.id = e.case_id
       LEFT JOIN libraries l ON l.id = e.library_id
       LEFT JOIN devices d ON d.id = e.device_id
       ${where} ORDER BY e.id DESC LIMIT @limit`).all(p);
        return { items: rows.map(mapExecution), nextCursor: lastIdOf(rows) };
    });
    route('GET', '/executions/:id', async ({ params }) => {
        const row = await getDb().prepare(`SELECT e.*, c.case_no, c.name AS case_name, l.name AS library_name, d.serial AS device_serial
       FROM executions e
       LEFT JOIN cases c ON c.id = e.case_id
       LEFT JOIN libraries l ON l.id = e.library_id
       LEFT JOIN devices d ON d.id = e.device_id
       WHERE e.id = ?`).get(Number(params.id));
        if (!row)
            throw Object.assign(new Error('执行记录不存在'), { statusCode: 404 });
        return mapExecution(row);
    });
    // ---- baselines（B1 测试基线）----
    const mapBaseline = (b) => ({
        id: b.id, baselineNo: b.baseline_no, libraryId: b.library_id, snapshotId: b.snapshot_id,
        repoSubpath: b.repo_subpath, versionLabel: b.version_label, source: b.source,
        status: b.status, note: b.note, createdBy: b.created_by,
        commitSha: b.commit_sha, repoUrl: b.repo_url, relDir: b.rel_dir,
        snapshotStatus: b.snapshot_status, sizeBytes: Number(b.size_bytes ?? 0),
        sourcePrId: b.source_pr_id, execCount: Number(b.exec_count ?? 0),
        referencedByPlan: Boolean(b.referenced_by_plan),
        createdAt: b.created_at, updatedAt: b.updated_at,
    });
    route('GET', '/libraries/:id/baselines', async ({ params }) => {
        return (await listBaselines(Number(params.id))).map(mapBaseline);
    });
    route('POST', '/libraries/:id/baselines', async ({ params, body }) => {
        const b = body;
        const source = (['latest', 'tag', 'manual'].includes(String(b.source ?? '')) ? String(b.source) : 'latest');
        const r = await createBaselineForLibrary(Number(params.id), {
            source,
            ref: b.ref,
            commitSha: b.commitSha,
            versionLabel: b.versionLabel,
            note: b.note,
            createdBy: b.createdBy ?? 'web',
        });
        const detail = await getBaselineDetail(r.baseline.id);
        return { ...mapBaseline(detail), reused: r.reused };
    });
    route('GET', '/baselines/:id', async ({ params }) => {
        const detail = await getBaselineDetail(Number(params.id));
        if (!detail)
            throw Object.assign(new Error('基线不存在'), { statusCode: 404 });
        return mapBaseline(detail);
    });
    route('POST', '/baselines/:id/verify', async ({ params }) => {
        return verifyBaseline(Number(params.id));
    });
    route('POST', '/baselines/:id/archive', async ({ params }) => {
        await archiveBaseline(Number(params.id));
        return { ok: true };
    });
    route('DELETE', '/baselines/:id', async ({ params }) => {
        await deleteBaseline(Number(params.id));
        return { ok: true };
    });
    // ---- test-runs（B1 运行快照）----
    route('GET', '/test-runs', async ({ query }) => {
        const planId = Number(query.get('planId')) || null;
        const limit = clampInt(query.get('limit'), 50, 1, 200);
        const conds = [];
        const p = { limit };
        if (planId) {
            conds.push('r.plan_id = @planId');
            p.planId = planId;
        }
        const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
        const rows = await getDb().prepare(`SELECT r.*, p.name AS plan_name, p.plan_no AS plan_no_ref
       FROM test_runs r LEFT JOIN plans p ON p.id = r.plan_id
       ${where} ORDER BY r.id DESC LIMIT @limit`).all(p);
        return rows.map((r) => ({
            id: r.id, runNo: r.run_no, planId: r.plan_id, planNo: r.plan_no_ref, planName: r.plan_name,
            triggerKind: r.trigger_kind, status: r.status, deviceId: r.device_id,
            manifest: safeParseJson(r.manifest_json), error: r.error ?? '',
            startedAt: r.started_at, finishedAt: r.finished_at, createdAt: r.created_at,
        }));
    });
    route('GET', '/test-runs/:id', async ({ params }) => {
        const db = getDb();
        const r = await db.prepare(`SELECT r.*, p.name AS plan_name, p.plan_no AS plan_no_ref
       FROM test_runs r LEFT JOIN plans p ON p.id = r.plan_id WHERE r.id = ?`).get(Number(params.id));
        if (!r)
            throw Object.assign(new Error('运行记录不存在'), { statusCode: 404 });
        const items = await db.prepare(`SELECT i.*, b.baseline_no, b.version_label AS baseline_label, l.name AS library_name, s.commit_sha
       FROM test_run_items i
       LEFT JOIN test_baselines b ON b.id = i.baseline_id
       LEFT JOIN libraries l ON l.id = i.library_id
       LEFT JOIN repo_snapshots s ON s.id = b.snapshot_id
       WHERE i.run_id = ? ORDER BY i.id`).all(r.id);
        return {
            id: r.id, runNo: r.run_no, planId: r.plan_id, planNo: r.plan_no_ref, planName: r.plan_name,
            triggerKind: r.trigger_kind, status: r.status, deviceId: r.device_id,
            manifest: safeParseJson(r.manifest_json), error: r.error ?? '',
            startedAt: r.started_at, finishedAt: r.finished_at, createdAt: r.created_at,
            items: items.map((i) => ({
                id: i.id, runId: i.run_id, libraryId: i.library_id, libraryName: i.library_name,
                baselineId: i.baseline_id, baselineNo: i.baseline_no, baselineLabel: i.baseline_label,
                commitSha: i.commit_sha ?? '', repoSubpath: i.repo_subpath,
                workspaceRelDir: i.workspace_rel_dir, caseVersions: safeParseJson(i.case_versions_json),
                status: i.status, error: i.error ?? '', startedAt: i.started_at, finishedAt: i.finished_at,
            })),
        };
    });
    // ---- scenario-assets（B2 场景资产，设计 §10.6）----
    // feature.scenarioAssets 关闭 → 全组 403（读写一致，避免"能建不能查"的半开状态）
    const assertScenarioAssets = () => {
        if (!getSetting('feature.scenarioAssets', true)) {
            throw Object.assign(new Error('场景资产功能已关闭（feature.scenarioAssets=false）'), { statusCode: 403 });
        }
    };
    // mapAssetRow 入参：list 带关联统计列，单查/写返回裸行 —— 全字段可选以兼容两种来源
    const mapAssetRow = (a) => ({
        id: a.id, assetNo: a.asset_no, libraryId: a.library_id, libraryName: a.library_name ?? '',
        title: a.title, kind: a.kind, scenarioKind: a.scenario_kind, uri: a.uri,
        entryHint: a.entry_hint, configGuideMd: a.config_guide_md,
        compat: safeParseJson(a.compat_json), status: a.status, version: a.version,
        sha256: a.sha256, validation: safeParseJson(a.validation_json),
        validatedAt: a.validated_at, fileCount: Number(a.file_count ?? 0), caseCount: Number(a.case_count ?? 0),
        createdAt: a.created_at, updatedAt: a.updated_at,
    });
    route('GET', '/scenario-assets', async ({ query }) => {
        assertScenarioAssets();
        const rows = await listAssets({
            libraryId: Number(query.get('libraryId')) || undefined,
            kind: query.get('kind') ?? undefined,
            status: query.get('status') ?? undefined,
            scenarioKind: query.get('scenarioKind') ?? undefined,
            q: query.get('q') ?? undefined,
        });
        return { items: rows.map(mapAssetRow), kinds: ASSET_KINDS, scenarioKinds: SCENARIO_KINDS };
    });
    route('POST', '/scenario-assets', async ({ body }) => {
        assertScenarioAssets();
        const b = body;
        if (!ASSET_KINDS.includes(String(b.kind ?? ''))) {
            throw Object.assign(new Error(`kind 必须是 ${ASSET_KINDS.join(' / ')}`), { statusCode: 400 });
        }
        const input = {
            libraryId: Number(b.libraryId),
            title: String(b.title ?? ''),
            kind: String(b.kind),
            scenarioKind: (SCENARIO_KINDS.includes(String(b.scenarioKind ?? '')) ? String(b.scenarioKind) : 'general'),
            uri: b.uri,
            entryHint: b.entryHint,
            configGuideMd: b.configGuideMd,
            compat: b.compat ?? { minVersion: '', maxVersion: '', commit: '' },
            createdBy: 'web',
        };
        const asset = await createAsset(input);
        return mapAssetRow({ ...asset, library_name: '', file_count: 0, case_count: 0 });
    });
    route('GET', '/scenario-assets/:id', async ({ params }) => {
        assertScenarioAssets();
        const d = await getAssetDetail(Number(params.id));
        return {
            ...mapAssetRow(d.asset),
            files: d.files.map((f) => ({ id: f.id, path: f.rel_path, sha256: f.sha256, size: f.size, role: f.role, createdAt: f.created_at })),
            versions: d.versions,
            cases: d.cases,
            requirements: d.requirements,
            runRefs: d.runRefs,
        };
    });
    route('PUT', '/scenario-assets/:id', async ({ params, body }) => {
        assertScenarioAssets();
        const b = body;
        const input = {};
        if (b.title !== undefined)
            input.title = b.title;
        if (b.scenarioKind !== undefined) {
            if (!SCENARIO_KINDS.includes(String(b.scenarioKind))) {
                throw Object.assign(new Error(`scenarioKind 必须是 ${SCENARIO_KINDS.join(' / ')}`), { statusCode: 400 });
            }
            input.scenarioKind = String(b.scenarioKind);
        }
        if (b.uri !== undefined)
            input.uri = b.uri;
        if (b.entryHint !== undefined)
            input.entryHint = b.entryHint;
        if (b.configGuideMd !== undefined)
            input.configGuideMd = b.configGuideMd;
        if (b.compat !== undefined)
            input.compat = b.compat;
        const asset = await updateAsset(Number(params.id), input);
        return mapAssetRow({ ...asset, library_name: '', file_count: 0, case_count: 0 });
    });
    route('GET', '/scenario-assets/:id/files', async ({ params }) => {
        assertScenarioAssets();
        const files = await listAssetFiles(Number(params.id));
        return { items: files.map((f) => ({ id: f.id, path: f.rel_path, sha256: f.sha256, size: f.size, role: f.role, createdAt: f.created_at })) };
    });
    // 上传（base64 JSON 分批，前端按 2MB 请求体限制切批；zip 解包暂不支持，前端解包后走本接口）
    route('POST', '/scenario-assets/:id/files', async ({ params, body }) => {
        assertScenarioAssets();
        const b = body;
        const files = (b.files ?? []).map((f) => ({ path: String(f.path ?? ''), contentBase64: String(f.contentBase64 ?? ''), role: f.role }));
        const r = await writeAssetFiles(Number(params.id), files, { note: b.note });
        return {
            written: r.written, version: r.version, totalBytes: r.totalBytes,
            asset: mapAssetRow({ ...r.asset, library_name: '', file_count: r.written.length, case_count: 0 }),
        };
    });
    route('GET', '/scenario-assets/:id/download', async ({ params }) => {
        assertScenarioAssets();
        const zip = await buildAssetZip(Number(params.id));
        const asset = await getAssetDetail(Number(params.id));
        return {
            __binary: true,
            contentType: 'application/zip',
            filename: `${asset.asset.asset_no}-v${asset.asset.version}.zip`,
            data: zip,
        };
    });
    route('POST', '/scenario-assets/:id/validate', async ({ params, body }) => {
        assertScenarioAssets();
        const level = String(body?.level ?? 'static');
        return validateAsset(Number(params.id), level);
    });
    route('POST', '/scenario-assets/:id/link-cases', async ({ params, body }) => {
        assertScenarioAssets();
        const b = body;
        const ids = (b.caseIds ?? []).map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0);
        return linkCases(Number(params.id), ids, String(b.role ?? 'precondition'));
    });
    route('POST', '/scenario-assets/:id/link-requirements', async ({ params, body }) => {
        assertScenarioAssets();
        const b = body;
        const ids = (b.requirementIds ?? []).map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0);
        return linkRequirements(Number(params.id), ids);
    });
    // 应用到运行（当前登记制：写 run_item_assets，注入待运行副本机制）
    route('POST', '/scenario-assets/:id/apply', async ({ params, body }) => {
        assertScenarioAssets();
        const b = body;
        const runItemId = Number(b.runItemId);
        if (!Number.isFinite(runItemId) || runItemId <= 0) {
            throw Object.assign(new Error('runItemId 必填'), { statusCode: 400 });
        }
        return applyAssetToRunItem(Number(params.id), runItemId);
    });
    route('POST', '/scenario-assets/:id/deprecate', async ({ params }) => {
        assertScenarioAssets();
        return { ok: true, asset: mapAssetRow({ ...(await deprecateAsset(Number(params.id))), library_name: '', file_count: 0, case_count: 0 }) };
    });
    route('GET', '/scenario-assets/:id/versions', async ({ params }) => {
        assertScenarioAssets();
        const d = await getAssetDetail(Number(params.id));
        return { items: d.versions };
    });
    route('DELETE', '/scenario-assets/:id', async ({ params }) => {
        assertScenarioAssets();
        return removeAsset(Number(params.id));
    });
    // ---- resource-sets（B2 资源集回查，设计 §8.7）----
    route('GET', '/resource-sets/:id', async ({ params }) => {
        assertScenarioAssets();
        const { set, items } = await getResourceSet(Number(params.id));
        return {
            id: set.id, setNo: set.set_no, libraryId: set.library_id, name: set.name,
            manifest: safeParseJson(set.manifest_json), createdAt: set.created_at,
            items: items.map((i) => ({
                id: i.id, kind: i.kind, refId: i.ref_id, version: i.version, role: i.role, sha256: i.sha256, createdAt: i.created_at,
            })),
        };
    });
    // 调试会话追问：基于执行轨迹/思考/日志调用真实 LLM（DSH 模型配置）。
    // LLM 不可用时**直接报错**（红色告警），不再降级为规则回答——旧实装会现编一个
    // "置信度 92% 的回归缺陷结论"，那比没有回答更糟：人会照着这个假根因去改代码。
    route('POST', '/executions/:id/ask', async ({ params, body }) => {
        const id = Number(params.id);
        const question = String(body?.question ?? '').trim();
        if (!question)
            throw Object.assign(new Error('question 必填'), { statusCode: 400 });
        const row = await getDb().prepare(`SELECT e.*, c.case_no, c.name AS case_name, l.name AS library_name
       FROM executions e
       JOIN cases c ON c.id = e.case_id
       JOIN libraries l ON l.id = e.library_id
       WHERE e.id = ?`).get(id);
        if (!row)
            throw Object.assign(new Error('执行记录不存在'), { statusCode: 404 });
        // 执行轨迹同样宽容解析：单条脏数据不应让"追问"接口整体 500
        const steps = parseStepsStored(row.steps);
        const stepsText = steps.map((s) => `${s.seq}. [${s.status}] ${s.desc}${s.log ? `（${s.log}）` : ''}`).join('\n');
        const system = `你是 AutoTest 平台的调试分析助手。用户基于一次用例执行记录进行追问（为什么这样做、判定依据、失败根因、如何修复等）。
要求：结合给出的执行轨迹、AI 思考过程与执行日志回答；用中文；简洁、直接、有依据；不超过 400 字；不要编造轨迹中不存在的信息。`;
        const user = `用例：${row.case_no} ${row.case_name}（三方库：${row.library_name}）
执行状态：${row.status}
执行轨迹：
${stepsText || '（无）'}
AI 思考过程：
${row.thinking ?? '（无）'}
执行日志：
${(row.logs ?? '').slice(0, 4000) || '（无）'}

用户的追问：${question}`;
        let answer;
        try {
            answer = (await llm({ system, user, temperature: 0.3, maxTokens: 800 })).text.trim();
        }
        catch (e) {
            throw llmUnavailableError('调试会话追问', e);
        }
        // 空返回同样按"不可用"处理：空回答会让人以为模型说"没什么问题"
        if (!answer)
            throw llmUnavailableError('调试会话追问', new Error('LLM 返回为空'));
        return { answer };
    }, { llm: true });
    // ---- devices ----
    route('GET', '/devices', async () => withCache('devices', async () => (await getDb().prepare(`SELECT * FROM devices ORDER BY status = 'online' DESC, id`).all()).map(mapDevice)));
    route('POST', '/devices/scan', async () => {
        const db = getDb();
        void cacheDel('devices');
        const count = async () => (await db.prepare('SELECT COUNT(*) AS n FROM devices').get())?.n ?? 0;
        // 真实识别（与后台自动检测同一套逻辑：upsert 在线设备 + 标记离线），不产生任何模拟数据
        const scan = await autoScanDevices();
        if (scan.ok && scan.detected > 0) {
            const row = await db.prepare(`SELECT * FROM devices WHERE status = 'online' ORDER BY last_seen_at DESC, id LIMIT 1`).get();
            return {
                discovered: true,
                device: mapDevice(row),
                total: await count(),
                source: 'hdc',
                note: `识别到 ${scan.detected} 台在线鸿蒙设备（已保存/更新状态；此后每 ${Math.max(1, Number(getSetting('device.autoScanInterval', 30)) || 30)}s 自动检测）`,
            };
        }
        if (!scan.ok) {
            // hdc 不可用：明确报错，引导安装
            throw Object.assign(new Error('未检测到 hdc 命令或服务不可用。请安装 HarmonyOS Device Connector（hdc）并配置环境变量后，通过 USB 连接鸿蒙机型设备'), { statusCode: 400 });
        }
        // hdc 可用但没有设备
        return {
            discovered: false,
            total: await count(),
            source: 'hdc',
            note: '未检测到已连接设备。请通过 USB 连接鸿蒙机型设备（开启 USB 调试），连接后将自动检测上线',
        };
    });
    route('PUT', '/devices/:id', async ({ params, body }) => {
        const id = Number(params.id);
        const b = body;
        const db = getDb();
        void cacheDel('devices');
        const row = await db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
        if (!row)
            throw Object.assign(new Error('设备不存在'), { statusCode: 404 });
        await db.prepare(`UPDATE devices SET model=?, os_version=?, status=?, battery=?, memory_usage=?, last_seen_at=? WHERE id=?`).run(b.model ?? row.model, b.osVersion ?? row.os_version, b.status ?? row.status, b.battery ?? row.battery, b.memoryUsage ?? row.memory_usage, now(), id);
        return mapDevice(await db.prepare('SELECT * FROM devices WHERE id = ?').get(id));
    });
    route('POST', '/devices/:id/connect', async ({ params }) => {
        const id = Number(params.id);
        const db = getDb();
        void cacheDel('devices');
        const row = await db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
        if (!row)
            throw Object.assign(new Error('设备不存在'), { statusCode: 404 });
        await db.prepare(`UPDATE devices SET status='online', last_seen_at=? WHERE id=?`).run(now(), id);
        return mapDevice(await db.prepare('SELECT * FROM devices WHERE id = ?').get(id));
    });
    route('DELETE', '/devices/:id', async ({ params }) => {
        void cacheDel('devices');
        await getDb().prepare('DELETE FROM devices WHERE id = ?').run(Number(params.id));
        return { ok: true };
    });
    // ---- 数据分析 / 归因分析 ----
    route('GET', '/analyses', async ({ query }) => {
        const kind = query.get('kind') ?? '';
        const granularity = query.get('granularity') ?? '';
        const libraryId = Number(query.get('libraryId')) || null;
        const cursor = Number(query.get('cursor')) || 0;
        return withCache(`analyses:${kind}:${libraryId}:${granularity}:${cursor}`, async () => {
            const conds = [];
            const p = { cursor };
            if (kind) {
                conds.push('kind = @kind');
                p.kind = kind;
            }
            if (granularity) {
                conds.push('granularity = @granularity');
                p.granularity = granularity;
            }
            if (libraryId) {
                conds.push('library_id = @libraryId');
                p.libraryId = libraryId;
            }
            if (cursor)
                conds.push('id < @cursor');
            const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
            const rows = await getDb().prepare(`SELECT * FROM analyses ${where} ORDER BY id DESC LIMIT 100`).all(p);
            return { items: rows.map(mapAnalysis), nextCursor: lastIdOf(rows) };
        });
    });
    // 分析结果导出（Excel）：PR 分析 / 用例更新建议，支持按 kind/库/轮次过滤
    route('GET', '/analyses/export', async ({ query }) => {
        const kind = query.get('kind') ?? '';
        const granularity = query.get('granularity') ?? '';
        const libraryId = Number(query.get('libraryId')) || null;
        const round = query.get('round') ?? '';
        const conds = [];
        const p = {};
        if (kind) {
            conds.push('kind = @kind');
            p.kind = kind;
        }
        if (granularity) {
            conds.push('granularity = @granularity');
            p.granularity = granularity;
        }
        if (libraryId) {
            conds.push('library_id = @libraryId');
            p.libraryId = libraryId;
        }
        if (round) {
            conds.push('round = @round');
            p.round = round;
        }
        const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
        const rows = await getDb().prepare(`SELECT * FROM analyses ${where} ORDER BY id DESC LIMIT 5000`).all(p);
        const data = rows.map((r) => {
            const c = safeJsonParse(r.content, {});
            if (r.kind === 'case_update_analysis') {
                return {
                    类型: '用例更新建议',
                    用例编号: String(c.caseNo ?? '新增'),
                    原因: String(c.reason ?? ''),
                    建议动作: String(c.suggestedAction ?? ''),
                    新预期: String(c.newExpected ?? ''),
                    轮次: String(r.round ?? ''),
                    分析时间: String(r.created_at ?? ''),
                };
            }
            return {
                类型: r.kind === 'pr_analysis' ? 'PR 分析' : String(r.kind ?? ''),
                'PR 编号': c.prNumber !== undefined ? String(c.prNumber) : '',
                标题: String(c.title ?? r.title ?? ''),
                更新点: Array.isArray(c.updatePoints) ? c.updatePoints.join('\n') : String(c.updatePoints ?? ''),
                影响范围: String(c.impact ?? ''),
                受影响功能: Array.isArray(c.affectedFeatures) ? c.affectedFeatures.join('\n') : '',
                风险: String(c.risk ?? ''),
                建议用例更新: Array.isArray(c.suggestedCaseUpdates) ? c.suggestedCaseUpdates.join('\n') : '',
                轮次: String(r.round ?? ''),
                分析时间: String(r.created_at ?? ''),
            };
        });
        const sheet = XLSX.utils.json_to_sheet(data);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, sheet, '分析结果');
        return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    });
    route('POST', '/analyses/pr/:libraryId', async ({ params, body }) => {
        void cacheDel('analyses');
        const db = getDb();
        const lib = await db.prepare('SELECT * FROM libraries WHERE id = ?').get(Number(params.libraryId));
        if (!lib)
            throw Object.assign(new Error('三方库不存在'), { statusCode: 404 });
        const repoPath = parseRepoPath(lib.repo_url);
        const b = body;
        const prNumber = Number(b.prNumber) || null;
        const prNumbers = Array.isArray(b.prNumbers)
            ? b.prNumbers.filter((n) => Number.isInteger(n) && n > 0)
            : [];
        const runId = `pr-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
        const target = prNumbers.length > 0 ? prNumbers : prNumber ? [prNumber] : [];
        const round = `R-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
        setProgress(runId, { stage: target.length > 0 ? `拉取 ${target.length} 条 PR…` : '拉取 PR 列表…' });
        setImmediate(async () => {
            try {
                let prs = null;
                if (repoPath) {
                    try {
                        prs = target.length > 0
                            ? await Promise.all(target.map((n) => fetchPr(repoPath, n)))
                            : await fetchPrs(repoPath);
                    }
                    catch (e) {
                        setProgress(runId, { stage: `GitCode API 失败（${e.message.slice(0, 60)}），改用本地 git 仓库降级…` });
                    }
                }
                else {
                    setProgress(runId, { stage: '非 GitCode 仓库，直接使用本地 git 仓库分析…' });
                }
                if (!prs) {
                    const dir = repoDirFor(lib);
                    if (!fs.existsSync(`${dir}/.git`)) {
                        if (!lib.repo_url)
                            throw new Error(`库「${lib.name}」未配置 repo_url，无法拉取到本地`);
                        await pullRepo(lib);
                    }
                    prs = fetchPrsFromGit(dir, { limit: 8, numbers: target.length > 0 ? target : undefined });
                    if (prs.length === 0)
                        throw new Error('本地仓库无可用提交');
                }
                setProgress(runId, { stage: `已获取 ${prs.length} 条 PR` });
                const r = await analyzePrChanges(llm, lib, prs, (s) => setProgress(runId, { stage: s }), round);
                setProgress(runId, { stage: r.message, done: true });
            }
            catch (e) {
                setProgress(runId, { stage: '分析失败', done: true, error: e.message });
            }
        });
        return { runId };
    }, { llm: true });
    route('POST', '/analyses/case-updates/:libraryId', async ({ params, body }) => {
        void cacheDel('analyses');
        const db = getDb();
        const lib = await db.prepare('SELECT * FROM libraries WHERE id = ?').get(Number(params.libraryId));
        if (!lib)
            throw Object.assign(new Error('三方库不存在'), { statusCode: 404 });
        const repoPath = parseRepoPath(lib.repo_url);
        const b = body;
        const prNumber = Number(b.prNumber) || null;
        const prNumbers = Array.isArray(b.prNumbers)
            ? b.prNumbers.filter((n) => Number.isInteger(n) && n > 0)
            : [];
        const runId = `case-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
        const target = prNumbers.length > 0 ? prNumbers : prNumber ? [prNumber] : [];
        const round = `R-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
        setProgress(runId, { stage: target.length > 0 ? `拉取 ${target.length} 条 PR…` : '拉取 PR 列表…' });
        setImmediate(async () => {
            try {
                let prs = null;
                if (repoPath) {
                    try {
                        prs = target.length > 0
                            ? await Promise.all(target.map((n) => fetchPr(repoPath, n)))
                            : await fetchPrs(repoPath, 6);
                    }
                    catch (e) {
                        setProgress(runId, { stage: `GitCode API 失败（${e.message.slice(0, 60)}），改用本地 git 仓库降级…` });
                    }
                }
                else {
                    setProgress(runId, { stage: '非 GitCode 仓库，直接使用本地 git 仓库分析…' });
                }
                if (!prs) {
                    const dir = repoDirFor(lib);
                    if (!fs.existsSync(`${dir}/.git`)) {
                        if (!lib.repo_url)
                            throw new Error(`库「${lib.name}」未配置 repo_url，无法拉取到本地`);
                        await pullRepo(lib);
                    }
                    prs = fetchPrsFromGit(dir, { limit: 6, numbers: target.length > 0 ? target : undefined });
                    if (prs.length === 0)
                        throw new Error('本地仓库无可用提交');
                }
                setProgress(runId, { stage: `已获取 ${prs.length} 条 PR` });
                const r = await analyzeCaseUpdates(llm, lib, prs, (s) => setProgress(runId, { stage: s }), round);
                setProgress(runId, { stage: r.message, done: true });
            }
            catch (e) {
                setProgress(runId, { stage: '分析失败', done: true, error: e.message });
            }
        });
        return { runId };
    }, { llm: true });
    route('GET', '/analyses/progress/:runId', async ({ params }) => {
        const p = analysisProgress.get(String(params.runId));
        if (!p)
            throw Object.assign(new Error('进度不存在或已过期'), { statusCode: 404 });
        return p;
    });
    // 按扫描轮次删除整轮分析结果（多次扫描时标识/清理用）
    route('DELETE', '/analyses/round/:round', async ({ params }) => {
        const round = String(params.round);
        const db = getDb();
        const n = (await db.prepare('DELETE FROM analyses WHERE round = ?').run(round)).changes;
        void cacheDel('analyses');
        return { ok: true, deleted: n };
    });
    // 清空某个三方库的全部分析结果（换库/重新开始用）
    route('DELETE', '/analyses/library/:libraryId', async ({ params }) => {
        const libId = Number(params.libraryId);
        const db = getDb();
        const n = (await db.prepare('DELETE FROM analyses WHERE library_id = ?').run(libId)).changes;
        void cacheDel('analyses');
        return { ok: true, deleted: n };
    });
    route('DELETE', '/analyses/:id', async ({ params }) => {
        const id = Number(params.id);
        const db = getDb();
        const row = await db.prepare('SELECT * FROM analyses WHERE id = ?').get(id);
        if (!row)
            throw Object.assign(new Error('分析结果不存在'), { statusCode: 404 });
        void cacheDel('analyses');
        await db.prepare('DELETE FROM analyses WHERE id = ?').run(id);
        return { ok: true, deletedKind: row.kind };
    });
    route('POST', '/analyses/attribution', async ({ body }) => {
        void cacheDel('analyses');
        const b = body;
        const caseIds = Array.isArray(b.caseIds) ? b.caseIds.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
        const libraryIds = Array.isArray(b.libraryIds) ? b.libraryIds.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
        if (caseIds.length === 0 && libraryIds.length === 0 && !b.allLibraries) {
            throw Object.assign(new Error('请先勾选要归因的失败用例，或选择库级 / 全部'), { statusCode: 400 });
        }
        return analyzeAttribution(llm, { caseIds, libraryIds, allLibraries: !!b.allLibraries });
    }, { llm: true });
    // ---- 真机遍历报告（可视化展示数据源：workspace/explore/<lib>/explore_*.json）----
    // 说明：遍历生成用例统一走 AI 任务 explore_cases（executor.exploreCases：遍历数据 → 用例生成 Agent → 自审进化），
    // 不再提供「直插机械用例」的 /explore 路由；本组路由仅读取历史报告供 API 消费。
    const exploreDirFor = (libName) => path.join(workspaceDir(), 'explore', libName.replace(/[^\w.-]/g, '_'));
    // 报告列表（新→旧）
    route('GET', '/explore/reports/:libraryId', async ({ params }) => {
        const db = getDb();
        const lib = await db.prepare('SELECT name FROM libraries WHERE id = ?').get(Number(params.libraryId));
        if (!lib)
            throw Object.assign(new Error('三方库不存在'), { statusCode: 404 });
        const dir = exploreDirFor(lib.name);
        if (!fs.existsSync(dir))
            return { items: [], dir };
        const items = fs.readdirSync(dir)
            .filter((f) => /^explore_\d+\.json$/.test(f))
            .map((f) => {
            const full = path.join(dir, f);
            const st = fs.statSync(full);
            let pages = 0;
            let visitedCount = 0;
            let durationMs = 0;
            let serial = '';
            let packageName = '';
            try {
                const j = JSON.parse(fs.readFileSync(full, 'utf8'));
                pages = Array.isArray(j.pages) ? j.pages.length : 0;
                visitedCount = Number(j.visitedCount ?? 0) || 0;
                durationMs = Number(j.durationMs ?? 0) || 0;
                serial = String(j.serial ?? '');
                packageName = String(j.packageName ?? '');
            }
            catch { /* 损坏文件仍列出，元信息为空 */ }
            return { file: f, mtime: st.mtime.toISOString(), size: st.size, pages, visitedCount, durationMs, serial, packageName };
        })
            .sort((a, b) => b.file.localeCompare(a.file));
        return { items, dir };
    });
    // 报告内容（name=explore_<ts>.json，白名单校验防路径穿越）
    route('GET', '/explore/reports/:libraryId/content', async ({ params, query }) => {
        const db = getDb();
        const lib = await db.prepare('SELECT name FROM libraries WHERE id = ?').get(Number(params.libraryId));
        if (!lib)
            throw Object.assign(new Error('三方库不存在'), { statusCode: 404 });
        const name = String(query.get('name') ?? '');
        if (!/^explore_\d+\.json$/.test(name))
            throw Object.assign(new Error('非法报告文件名'), { statusCode: 400 });
        const file = path.join(exploreDirFor(lib.name), name);
        if (!fs.existsSync(file))
            throw Object.assign(new Error('报告不存在或已被清理'), { statusCode: 404 });
        try {
            return JSON.parse(fs.readFileSync(file, 'utf8'));
        }
        catch (e) {
            throw Object.assign(new Error(`报告解析失败：${e.message}`), { statusCode: 500 });
        }
    });
    // ---- 页面级覆盖报告：最近一次遍历的页面维度摘要 + 用例/脚本关联 ----
    route('GET', '/explore/reports/:libraryId/summary', async ({ params }) => {
        const db = getDb();
        const lib = await db.prepare('SELECT id, name FROM libraries WHERE id = ?').get(Number(params.libraryId));
        if (!lib)
            throw Object.assign(new Error('三方库不存在'), { statusCode: 404 });
        const dir = exploreDirFor(lib.name);
        if (!fs.existsSync(dir))
            return { ok: true, report: null, pages: [], cases: [], stats: null };
        const files = fs.readdirSync(dir).filter((f) => /^explore_\d+\.json$/.test(f)).sort().reverse();
        if (files.length === 0)
            return { ok: true, report: null, pages: [], cases: [], stats: null };
        const latest = files[0];
        let report;
        try {
            report = JSON.parse(fs.readFileSync(path.join(dir, latest), 'utf8'));
        }
        catch {
            return { ok: true, report: null, pages: [], cases: [], stats: null };
        }
        // 关联用例：读取该库全部 case_versions snapshot 的 pagePath（最近一次遍历生成的，来源 AI 生成）
        const versionRows = await db.prepare(`SELECT v.case_id, v.snapshot, c.case_no, c.name, c.script_status, c.status
       FROM case_versions v JOIN cases c ON c.id = v.case_id
       WHERE c.library_id = ? AND c.source = 'AI 生成'`).all(lib.id);
        const caseByPath = new Map();
        for (const v of versionRows) {
            try {
                const snap = JSON.parse(v.snapshot);
                const pp = String(snap.pagePath ?? '');
                if (!pp)
                    continue;
                if (!caseByPath.has(pp))
                    caseByPath.set(pp, []);
                caseByPath.get(pp).push({ caseId: v.case_id, caseNo: v.case_no, name: v.name, scriptStatus: v.script_status, status: v.status });
            }
            catch { /* 忽略坏快照 */ }
        }
        const pages = (report.pages ?? []).map((p) => {
            const pathStr = p.path.join(' → ');
            const linked = caseByPath.get(pathStr) ?? [];
            return {
                path: p.path,
                pathStr,
                controls: p.controls.map((c) => ({ text: (c.text || c.desc).trim().slice(0, 24), hasText: Boolean((c.text || c.desc).trim()) })),
                controlCount: p.controls.length,
                rich: p.controls.length > 8 || (p.scrolls ?? 0) > 0,
                animation: Boolean(p.animation),
                swipes: p.swipes,
                screen: p.screen,
                note: p.note,
                cases: linked,
                caseCount: linked.length,
                scriptBound: linked.filter((c) => c.scriptStatus === '已绑定').length,
            };
        });
        const totalCases = pages.reduce((a, p) => a + p.caseCount, 0);
        const totalBound = pages.reduce((a, p) => a + p.scriptBound, 0);
        const stats = {
            report: latest,
            generatedAt: (() => { const m = latest.match(/_(\d+)\.json$/); return m ? new Date(Number(m[1])).toLocaleString('zh-CN') : ''; })(),
            totalPages: pages.length,
            richPages: pages.filter((p) => p.rich).length,
            animationPages: pages.filter((p) => p.animation).length,
            swipeAdjustedPages: pages.filter((p) => p.swipes > 0).length,
            totalCases,
            scriptBound: totalBound,
            coverage: pages.length > 0 ? Math.round((pages.filter((p) => p.caseCount > 0).length / pages.length) * 100) : 0,
            scriptCoverage: totalCases > 0 ? Math.round((totalBound / totalCases) * 100) : 0,
        };
        return { ok: true, report: latest, pages, stats };
    });
    // ---- 链路追踪事件查询（agent_events，按任务/类型过滤，全链 traceId 观测） ----
    route('GET', '/events', async ({ query }) => {
        const taskId = Number(query.get('taskId')) || undefined;
        const kind = query.get('kind') ?? undefined;
        const limit = clampInt(query.get('limit'), 100, 1, 500);
        return { ok: true, rows: await listEvents({ taskId, kind, limit }) };
    });
}
// ---------- mappers / helpers ----------
function mapLibrary(row) {
    return {
        id: row.id, name: row.name, repoUrl: row.repo_url, repoSubpath: row.repo_subpath ?? '', description: row.description,
        packageName: row.package_name ?? '', mainAbility: row.main_ability ?? '',
        currentVersion: row.current_version, status: row.status, lastSyncedAt: row.last_synced_at,
        caseCount: row.case_count ?? 0, createdAt: row.created_at, updatedAt: row.updated_at,
    };
}
/**
 * 仓库地址入参归一化：
 *  - 地址自带 `/tree/<分支>/<子目录>` 时，拆成「仓库根 URL + 子目录」；
 *  - 显式传入的 `repoSubpath` 优先（允许人工覆盖从 URL 推出来的值）。
 * 两者分开存是刻意的：克隆按**仓库根**共享（单体仓 168 个子目录库只需一份克隆），
 * 工程解析只看**子目录**（否则会把整个单体仓 250 个样本混成同一个库）。
 */
function splitRepoInput(rawUrl, rawSubpath) {
    const split = splitRepoUrl(String(rawUrl ?? '').trim());
    const explicit = normalizeSubpath(String(rawSubpath ?? ''));
    return { repoUrl: split.repoUrl, repoSubpath: explicit || split.subpath };
}
/** 列表信封的游标：取本页最后一条 id（keyset 分页传回 cursor 继续翻下一页）。 */
function lastIdOf(rows) {
    return rows.length > 0 ? Number(rows[rows.length - 1].id) : null;
}
/**
 * 包名（bundleName）校验与归一化。
 * HarmonyOS 的 bundleName 是反向域名：至少两段、字母开头、只允许字母/数字/下划线。
 * 空值合法（表示"未填写"），因为库可以先建起来、稍后再补包名或让「自动识别」去填。
 */
function normalizeBundleName(raw) {
    const s = String(raw ?? '').trim();
    if (!s)
        return '';
    if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(s)) {
        throw Object.assign(new Error(`包名格式不正确：${s}（应形如 com.example.myapp，至少两段，只含字母/数字/下划线）`), { statusCode: 400 });
    }
    return s;
}
/**
 * 入口 Ability 校验：允许短名（EntryAbility）或全名（com.x.y.EntryAbility）。
 * 空值合法。注意 execShell 走 argv 数组，不存在命令注入问题。
 */
function normalizeAbilityName(raw) {
    const s = String(raw ?? '').trim();
    if (!s)
        return '';
    if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)*$/.test(s)) {
        throw Object.assign(new Error(`入口 Ability 格式不正确：${s}（应形如 EntryAbility 或 com.example.EntryAbility）`), { statusCode: 400 });
    }
    return s;
}
/** 删除库前的影响面统计（用于"确认删除"提示与默认拒绝删除的依据）。 */
async function libraryImpact(libraryId) {
    const db = getDb();
    const one = async (sql, ...args) => {
        const r = await db.prepare(sql).get(...args);
        return Number(r?.n) || 0;
    };
    const cases = await one('SELECT COUNT(*) AS n FROM cases WHERE library_id = ?', libraryId);
    const versions = await one('SELECT COUNT(*) AS n FROM case_versions WHERE case_id IN (SELECT id FROM cases WHERE library_id = ?)', libraryId);
    const tasks = await one('SELECT COUNT(*) AS n FROM tasks WHERE library_id = ?', libraryId);
    const executions = await one('SELECT COUNT(*) AS n FROM executions WHERE library_id = ?', libraryId);
    const analyses = await one('SELECT COUNT(*) AS n FROM analyses WHERE library_id = ?', libraryId);
    // 计划的 scope 是 JSON 文本，无法用 SQL 精确统计 → 取回后在 JS 里解析
    let plans = 0;
    try {
        const rows = await db.prepare('SELECT id, scope FROM plans').all();
        for (const r of rows) {
            let scope = {};
            try {
                scope = JSON.parse(r.scope || '{}');
            }
            catch {
                continue;
            }
            if ((scope.libraryIds ?? []).includes(libraryId)) {
                plans++;
                continue;
            }
            const caseIds = scope.caseIds ?? [];
            if (caseIds.length > 0) {
                const marks = caseIds.map(() => '?').join(',');
                const hit = await one(`SELECT COUNT(*) AS n FROM cases WHERE library_id = ? AND id IN (${marks})`, libraryId, ...caseIds);
                if (hit > 0)
                    plans++;
            }
        }
    }
    catch { /* 统计失败不影响主流程 */ }
    return { cases, versions, tasks, executions, analyses, plans };
}
/** 入参 steps 归一化：只接受字符串数组；字段缺省返回 undefined（调用方回退到库中原值）。 */
/** 解析库里的 JSON 列（oracle_json / demo_patch_json）：坏数据回退默认值，不抛。 */
function parseJsonStored(raw, fallback) {
    if (raw === null || raw === undefined || raw === '')
        return fallback;
    if (typeof raw !== 'string')
        return raw;
    try {
        return JSON.parse(raw);
    }
    catch {
        return fallback;
    }
}
function normalizeStepsInput(raw) {
    if (raw === undefined)
        return undefined;
    if (!Array.isArray(raw)) {
        throw Object.assign(new Error('steps 必须是字符串数组'), { statusCode: 400 });
    }
    return raw.map((s) => (typeof s === 'string' ? s : String(s ?? ''))).filter((s) => s.trim() !== '');
}
/**
 * 读取库中 steps：容忍历史脏数据（非 JSON / 非数组）。
 * 旧版本曾把字符串 steps 原样落库，读取侧直接 .map() 会抛 TypeError，
 * 导致该库的用例列表整体 500 —— 这里必须"读不炸"。
 */
function parseStepsStored(raw) {
    if (raw === null || raw === undefined)
        return [];
    let parsed = raw;
    if (typeof raw === 'string') {
        try {
            parsed = JSON.parse(raw);
        }
        catch {
            return raw.trim() ? [raw] : [];
        }
    }
    if (Array.isArray(parsed))
        return parsed;
    if (typeof parsed === 'string')
        return parsed.trim() ? [parsed] : [];
    return [];
}
/**
 * MCP 工具的实际实现（设计 §8.4）：外部 agent 通过这些工具读写平台数据。
 * 写入路径同样守住硬门槛（case_write 必须带合法 oracle）。
 */
async function callMcpTool(name, args) {
    const num = (v, label) => {
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0)
            throw Object.assign(new Error(`${label} 必须是正整数`), { statusCode: 400 });
        return n;
    };
    switch (name) {
        case 'autotest.api_symbols': {
            const id = num(args.libraryId, 'libraryId');
            return await loadStoredSymbols(id, args.version === undefined ? undefined : String(args.version));
        }
        case 'autotest.coverage_matrix': {
            const id = num(args.libraryId, 'libraryId');
            const r = await loadCoverageMatrix(id, { status: args.status === undefined ? undefined : String(args.status) });
            return { version: r.version, summary: r.summary, rows: r.rows };
        }
        case 'autotest.case_read': {
            const limit = Math.min(200, Number(args.limit ?? 50) || 50);
            if (args.libraryId !== undefined) {
                const id = num(args.libraryId, 'libraryId');
                const rows = await getDb().prepare(`SELECT id, case_no, name, steps, expected, status, scenario_kind, priority, testability, oracle_json
          FROM cases WHERE library_id = ? ORDER BY id LIMIT ?`).all(id, limit);
                return { libraryId: id, cases: rows.map((r) => mapCase(r)) };
            }
            if (args.libraryName !== undefined) {
                const lib = await getDb().prepare('SELECT id FROM libraries WHERE name = ?').get(String(args.libraryName));
                if (!lib)
                    throw Object.assign(new Error(`库不存在：${String(args.libraryName)}`), { statusCode: 404 });
                const rows = await getDb().prepare(`SELECT id, case_no, name, steps, expected, status, scenario_kind, priority, testability, oracle_json
          FROM cases WHERE library_id = ? ORDER BY id LIMIT ?`).all(lib.id, limit);
                return { libraryId: lib.id, cases: rows.map((r) => mapCase(r)) };
            }
            throw Object.assign(new Error('需要 libraryId 或 libraryName'), { statusCode: 400 });
        }
        case 'autotest.case_write': {
            const id = num(args.libraryId, 'libraryId');
            const problems = validateOracles(args.oracles);
            if (problems.length > 0) {
                throw Object.assign(new Error(`oracle 不达标，拒绝写入：${problems.map((p) => p.reason).join('；')}`), { statusCode: 400 });
            }
            const steps = Array.isArray(args.steps) ? args.steps.map(String) : [];
            if (steps.length === 0)
                throw Object.assign(new Error('steps 不能为空'), { statusCode: 400 });
            const created = await insertDraftCases(id, [{
                    name: String(args.name), source: '外部 Agent', precondition: String(args.precondition ?? ''),
                    steps, expected: String(args.expected ?? ''), scenarioKind: String(args.scenarioKind ?? 'happy'),
                    priority: String(args.priority ?? 'P1'), oracles: args.oracles,
                }], 'MCP case_write（外部 agent）');
            return { created };
        }
        case 'autotest.knowledge_retrieve': {
            const { entries } = loadEntriesFromDisk();
            const r = retrieve({
                library: args.library === undefined ? undefined : String(args.library),
                apiName: args.apiName === undefined ? undefined : String(args.apiName),
                scenarioKind: args.scenarioKind === undefined ? undefined : String(args.scenarioKind),
            }, entries, Number(args.budgetChars ?? 1500) || 1500);
            return { picked: r.selected.map((e) => ({ title: e.title, status: e.status, confidence: e.confidence })), text: renderInjection(r.selected) };
        }
        case 'autotest.human_queue': {
            const id = num(args.libraryId, 'libraryId');
            return await loadHumanQueue(id, args.status === undefined ? undefined : String(args.status));
        }
        case 'autotest.quality':
            return await evaluateQuality(num(args.libraryId, 'libraryId'));
        default:
            throw Object.assign(new Error(`未知工具：${name}`), { statusCode: 404 });
    }
}
function mapCase(row, libraryName) {
    const steps = parseStepsStored(row.steps)
        .map((s) => (typeof s === 'string' ? s : String(s?.step ?? s?.text ?? s?.expected ?? '')))
        .filter(Boolean);
    return {
        id: row.id, libraryId: row.library_id, libraryName, caseNo: row.case_no, name: row.name,
        source: row.source, precondition: row.precondition, steps,
        expected: row.expected, status: row.status, scriptStatus: row.script_status,
        dtsUrl: row.dts_url ?? '',
        // P4/P5：场景维度、优先级、可测性判定（前端据此显示标签与补丁入口）
        scenarioKind: row.scenario_kind ?? '',
        priority: row.priority ?? '',
        apiSymbolId: row.api_symbol_id ?? null,
        testability: row.testability ?? '',
        testabilityReason: row.testability_reason ?? '',
        hasPatch: !!String(row.demo_patch_json ?? ''),
        // P6：机器可校验判据（断言覆盖率硬门槛；空数组=该用例断言为空）
        oracles: (() => { try {
            return JSON.parse(String(row.oracle_json ?? '[]'));
        }
        catch {
            return [];
        } })(),
        currentVersion: row.current_version, createdAt: row.created_at, updatedAt: row.updated_at,
    };
}
function mapVersion(row) {
    return {
        id: row.id, caseId: row.case_id, version: row.version, snapshot: JSON.parse(row.snapshot),
        changeNote: row.change_note, author: row.author, authorType: row.author_type, createdAt: row.created_at,
    };
}
function mapModel(row) {
    // 库里是密文（crypto.ts 信封加密），先解密再掩码——让末 4 位反映真实密钥便于人工识别
    const rawKey = decryptSecret(String(row.api_key ?? ''));
    return {
        id: row.id, name: row.name, provider: row.provider, baseUrl: row.base_url, modelId: row.model_id,
        // 只回传掩码，绝不回传明文凭据（无鉴权 API：明文等于泄漏）；hasApiKey 供前端显示"已配置/缺失"
        apiKey: maskSecret(rawKey), hasApiKey: rawKey !== '',
        protocol: normalizeProtocol(row.protocol),
        // 配置来源：env = AUTOTEST_LLM_* 环境变量覆盖（优先），db = models 表（系统配置页维护）
        source: (row.source ?? 'db'),
        isDefault: row.is_default === 1, createdAt: row.created_at, updatedAt: row.updated_at,
    };
}
function mapPrompt(row) {
    return {
        id: row.id, name: row.name, role: row.role ?? '', content: row.content ?? '',
        skill: row.skill ?? '',
        variables: safeJsonArray(row.variables), builtin: row.builtin === 1, version: row.version, updatedAt: row.updated_at,
    };
}
function mapTask(row) {
    return {
        id: row.id, taskNo: row.task_no, type: row.type, title: row.title, libraryId: row.library_id,
        input: row.input ?? '', trace: safeJsonArray(row.trace), status: row.status, progress: row.progress, resultSummary: row.result_summary,
        error: row.error, traceId: row.trace_id ?? '', createdAt: row.created_at, updatedAt: row.updated_at,
    };
}
function mapDevice(row) {
    return {
        id: row.id, serial: row.serial, model: row.model, osVersion: row.os_version, status: row.status,
        battery: row.battery, memoryUsage: row.memory_usage, lastSeenAt: row.last_seen_at, createdAt: row.created_at,
    };
}
function mapAnalysis(row) {
    return {
        id: row.id, kind: row.kind, granularity: row.granularity, libraryId: row.library_id,
        caseId: row.case_id, title: row.title, content: safeJsonParse(row.content, {}),
        round: row.round ?? '', createdAt: row.created_at,
    };
}
function safeJsonArray(v) {
    try {
        const parsed = JSON.parse(v ?? '[]');
        return Array.isArray(parsed) ? parsed : [];
    }
    catch {
        return [];
    }
}
function safeJsonParse(v, fallback) {
    if (typeof v !== 'string')
        return v ?? fallback;
    try {
        return JSON.parse(v);
    }
    catch {
        return fallback;
    }
}
/** Excel 行 → 用例字段（兼容中文表头与英文键，操作步骤支持数组/JSON/换行分隔）。 */
function normalizeCaseRow(row) {
    const ALIAS = {
        '用例编号': 'caseNo', caseNo: 'caseNo', case_no: 'caseNo',
        '用例名称': 'name', '名称': 'name', name: 'name',
        '来源': 'source', '来源分类': 'source', source: 'source',
        '前置条件': 'precondition', precondition: 'precondition',
        '操作步骤': 'steps', '步骤': 'steps', steps: 'steps',
        '预期结果': 'expected', expected: 'expected',
        '状态': 'status', status: 'status',
        '脚本状态': 'scriptStatus', scriptStatus: 'scriptStatus',
    };
    const norm = {};
    for (const [k, v] of Object.entries(row)) {
        const key = ALIAS[k] ?? k;
        if (norm[key] === undefined && v !== undefined && v !== '')
            norm[key] = v;
    }
    let steps = [];
    const rawSteps = norm.steps;
    if (Array.isArray(rawSteps)) {
        steps = rawSteps.map(String);
    }
    else if (typeof rawSteps === 'string' && rawSteps.trim()) {
        const s = rawSteps.trim();
        if (s.startsWith('[')) {
            try {
                const parsed = JSON.parse(s);
                steps = Array.isArray(parsed) ? parsed.map(String) : [s];
            }
            catch {
                steps = s.split(/\n|；|;/).map((x) => x.trim()).filter(Boolean);
            }
        }
        else {
            steps = s.split(/\n/).map((x) => x.trim()).filter(Boolean);
        }
    }
    const get = (key) => (norm[key] === undefined ? undefined : String(norm[key]));
    return {
        caseNo: get('caseNo'), name: get('name'), source: get('source'), precondition: get('precondition'),
        steps, expected: get('expected'), status: get('status'), scriptStatus: get('scriptStatus'),
    };
}
function mapPlan(row) {
    return {
        id: row.id, planNo: row.plan_no, name: row.name, type: row.type, cron: row.cron,
        scope: JSON.parse(row.scope || '{"libraryIds":[],"caseIds":[]}'),
        deviceIds: JSON.parse(row.device_ids || '[]'),
        status: row.status, failPolicy: row.fail_policy,
        scriptMode: row.script_mode ?? '',
        baselineId: row.baseline_id ?? null,
        baselineMode: row.baseline_mode ?? 'latest',
        error: row.error ?? '',
        progress: Number(row.progress ?? 0) || 0,
        progressNote: row.progress_note ?? '',
        lastRunAt: row.last_run_at,
        createdAt: row.created_at, updatedAt: row.updated_at,
    };
}
function mapExecution(row) {
    return {
        id: row.id, planId: row.plan_id, caseId: row.case_id, libraryId: row.library_id, deviceId: row.device_id,
        status: row.status, steps: parseStepsStored(row.steps), thinking: row.thinking, logs: row.logs,
        testRunId: row.test_run_id ?? null,
        runItemId: row.run_item_id ?? null,
        baselineId: row.baseline_id ?? null,
        caseVersion: row.case_version ?? null,
        libraryVersion: row.library_version ?? '',
        commitSha: row.commit_sha ?? '',
        actualJson: row.actual_json ?? null,
        startedAt: row.started_at, finishedAt: row.finished_at,
        caseNo: row.case_no, caseName: row.case_name, libraryName: row.library_name, deviceSerial: row.device_serial,
    };
}
async function getCaseOr404(db, id) {
    const row = await db.prepare('SELECT * FROM cases WHERE id = ?').get(id);
    if (!row)
        throw Object.assign(new Error('用例不存在'), { statusCode: 404 });
    return row;
}
async function getModelOr404(db, id) {
    const row = await db.prepare('SELECT * FROM models WHERE id = ?').get(id);
    if (!row)
        throw Object.assign(new Error('模型不存在'), { statusCode: 404 });
    return row;
}
async function getPromptOr404(db, id) {
    const row = await db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
    if (!row)
        throw Object.assign(new Error('模板不存在'), { statusCode: 404 });
    return row;
}
async function nextTaskNo() {
    const db = getDb();
    const row = (await db.prepare(`SELECT MAX(CAST(SUBSTRING(task_no, 3) AS UNSIGNED)) AS m FROM tasks`).get()) ?? { m: null };
    return `T-${(row.m ?? 2400) + 1}`;
}
async function nextPlanNo() {
    const db = getDb();
    const row = (await db.prepare(`SELECT MAX(CAST(SUBSTRING(plan_no, 3) AS UNSIGNED)) AS m FROM plans`).get()) ?? { m: null };
    return `P-${(row.m ?? 1000) + 1}`;
}
/** 宽容解析 JSON 列（历史数据/手改数据可能为空或损坏，返回 null 由前端兜底显示）。 */
function safeParseJson(v) {
    if (v === null || v === undefined)
        return null;
    try {
        return JSON.parse(String(v));
    }
    catch {
        return null;
    }
}
