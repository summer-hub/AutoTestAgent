// P10：Agent 绑定与替换 —— 让"用哪个 agent 实现某个阶段"变成可切换、可追溯的配置。
//
// 动机来自你的要求：**全部以内置 agent 完成，或让用户自写 agent，所以要有 agent 绑定/换 agent 功能。**
//
// 关键设计（设计 §8.1）：**阶段即接口**。每个 stage 的输入输出是结构化约定，
// 与"用哪个 agent 实现"解耦：
//   - 内置 agent = 随插件发布的 prompt（role 与 stage 一一对应）
//   - 自写 agent = 「Prompt 管理」里自建模板，或 skills/ 下的 SKILL.md
//   - 外部 agent = 命令行/HTTP（如 devecocli、deveco-code），走同一份输入输出约定
//
// 一条纪律：**绑定必须可追溯**。历史任务要能回答"这条用例是哪个 agent 生成的"，
// 所以每次运行都会把当时的生效绑定写进任务轨迹。
import fs from 'node:fs';
import path from 'node:path';
import { getDb, now } from '../db/connection.js';
import { getSetting } from './settings.js';

export type AgentKind = 'builtin' | 'prompt' | 'skill' | 'external';

export const AGENT_KIND_LABEL: Record<AgentKind, string> = {
  builtin: '内置 Agent', prompt: '自写 Prompt', skill: '自写 Skill', external: '外部 Agent',
};

export interface StageDef {
  stage: string;
  /** 面向人的名字 */
  label: string;
  /** 内置 prompt 的 role（与 prompts 表对应） */
  builtinRole: string;
  /** 输入约定（人读 + 外部 agent 契约共用） */
  input: string;
  /** 输出约定（Schema 名） */
  output: string;
  /** 该阶段可用的知识种类（P9 注入用，见设计 §7.5） */
  knowledgeKinds: string[];
  knowledgeBudget: number;
}

/**
 * 阶段清单（设计 §8.1）。外部 agent 也按这份约定接，避免为每个工具写适配。
 */
export const STAGES: StageDef[] = [
  { stage: 'api_extract', label: '接口面提取', builtinRole: '接口提取', input: '仓库路径 / HAR 产物路径', output: 'ApiSymbol[]', knowledgeKinds: [], knowledgeBudget: 0 },
  { stage: 'demo_parse', label: 'demo 资产解析', builtinRole: 'demo 解析', input: 'demo 工程路径', output: 'DemoAsset[]', knowledgeKinds: [], knowledgeBudget: 0 },
  { stage: 'matrix_build', label: '覆盖矩阵构建', builtinRole: '覆盖矩阵', input: 'symbols + assets + 遍历报告', output: 'MatrixRow[]', knowledgeKinds: ['traversal_quirk'], knowledgeBudget: 800 },
  { stage: 'case_draft', label: '用例生成（四类场景）', builtinRole: '用例生成', input: '矩阵切片（接口 + 场景 + 页面 + 控件）', output: 'DraftCase[]（含 scenario_kind、oracle、priority）', knowledgeKinds: ['oracle_recipe', 'demo_patch'], knowledgeBudget: 1500 },
  { stage: 'case_optimize', label: '用例优化（补缺）', builtinRole: '用例优化', input: '现有用例 + 未覆盖项 + oracle 规则', output: 'DraftCase[]（改写 + 新增）', knowledgeKinds: ['oracle_recipe', 'demo_patch', 'human_verdict'], knowledgeBudget: 1500 },
  { stage: 'testability', label: '可测性判定', builtinRole: '可测性判定', input: '用例 + demo 资产', output: 'TestabilityVerdict（A/B/C/D + 理由）', knowledgeKinds: ['blocked_reason'], knowledgeBudget: 800 },
  { stage: 'demo_patch', label: 'demo 补丁草案', builtinRole: 'demo 补丁', input: 'C 类判定 + demo 源码 + 接口签名', output: 'PatchDraft[]', knowledgeKinds: ['demo_patch', 'special_handling'], knowledgeBudget: 1200 },
  { stage: 'triage', label: '可行性分流', builtinRole: '可行性分流', input: '用例 + 判定规则', output: 'Auto|Manual + 阻塞类别', knowledgeKinds: ['blocked_reason', 'special_handling'], knowledgeBudget: 800 },
  { stage: 'script_gen', label: '脚本生成', builtinRole: '脚本生成', input: '用例 + oracle + 句式契约', output: 'Hypium 脚本 + 映射记录', knowledgeKinds: ['oracle_recipe'], knowledgeBudget: 1200 },
];

export function stageDef(stage: string): StageDef | undefined {
  return STAGES.find((s) => s.stage === stage);
}

export interface ResolvedBinding {
  stage: string;
  kind: AgentKind;
  /** 生效来源说明（人读；可追溯） */
  source: string;
  scope: 'global' | 'library' | 'default';
  libraryId: number | null;
  promptId: number | null;
  skillPath: string;
  model: string;
  params: Record<string, unknown>;
  externalCmd: string;
  /** 最近一次变更（谁、什么时候、从什么改成什么）。没变更过则为 null。 */
  lastChange: { actor: string; action: string; at: string; summary: string } | null;
}

/** 一条审计记录。 */
export interface BindingAuditRow {
  id: number;
  stage: string;
  scope: 'global' | 'library';
  libraryId: number | null;
  action: string;
  actor: string;
  before: BindingSnapshot | null;
  after: BindingSnapshot | null;
  createdAt: string;
}

/** 绑定的可比较快照（审计里存的就是这个：既够人读，也够算 diff）。 */
export interface BindingSnapshot {
  kind: string;
  promptId: number | null;
  skillPath: string;
  model: string;
  externalCmd: string;
  params: Record<string, unknown>;
  enabled: boolean;
}

function snapshotOf(row: Record<string, unknown> | null | undefined): BindingSnapshot | null {
  if (!row) return null;
  return {
    kind: String(row.kind ?? 'builtin'),
    promptId: row.prompt_id === null || row.prompt_id === undefined ? null : Number(row.prompt_id),
    skillPath: String(row.skill_path ?? ''),
    model: String(row.model ?? ''),
    externalCmd: String(row.external_cmd ?? ''),
    params: (() => { try { return JSON.parse(String(row.params_json || '{}')) as Record<string, unknown>; } catch { return {}; } })(),
    enabled: Number(row.enabled ?? 1) === 1,
  };
}

function parseSnapshot(raw: unknown): BindingSnapshot | null {
  try {
    const v = JSON.parse(String(raw ?? 'null'));
    return v && typeof v === 'object' ? (v as BindingSnapshot) : null;
  } catch {
    return null;
  }
}

/** 两个快照之间的差异（人读一句话，写进审计与任务轨迹）。 */
export function diffSnapshots(a: BindingSnapshot | null, b: BindingSnapshot | null): string {
  if (!a) return '新建绑定';
  if (!b) return '删除绑定';
  const parts: string[] = [];
  if (a.kind !== b.kind) parts.push(`实现 ${a.kind} → ${b.kind}`);
  if (a.promptId !== b.promptId) parts.push(`prompt ${a.promptId ?? '无'} → ${b.promptId ?? '无'}`);
  if (a.skillPath !== b.skillPath) parts.push(`skill ${a.skillPath || '无'} → ${b.skillPath || '无'}`);
  if (a.model !== b.model) parts.push(`model ${a.model || '默认'} → ${b.model || '默认'}`);
  if (a.externalCmd !== b.externalCmd) parts.push(`cmd ${a.externalCmd || '无'} → ${b.externalCmd || '无'}`);
  if (a.enabled !== b.enabled) parts.push(b.enabled ? '启用' : '停用');
  const pa = JSON.stringify(a.params ?? {});
  const pb = JSON.stringify(b.params ?? {});
  if (pa !== pb) parts.push(`params ${pa} → ${pb}`);
  return parts.length > 0 ? parts.join('；') : '无实质变更';
}

/**
 * 写一条审计。
 *
 * 为什么不放 DB 触发器：需要 actor（谁改的），触发器拿不到请求身份；
 * 而"改了哪些字段"用业务层快照 diff 更准确，也跨 SQLite/MySQL 一致。
 */
async function writeAudit(args: {
  stage: string;
  scope: 'global' | 'library';
  libraryId: number | null;
  action: 'create' | 'update' | 'delete';
  actor: string;
  before: BindingSnapshot | null;
  after: BindingSnapshot | null;
}): Promise<void> {
  try {
    await getDb()
      .prepare(`INSERT INTO agent_binding_audit (stage, scope, library_id, action, actor, before_json, after_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        args.stage, args.scope, args.libraryId, args.action, args.actor,
        JSON.stringify(args.before ?? null), JSON.stringify(args.after ?? null), now(),
      );
  } catch (e) {
    // 审计写失败不能阻断绑定本身（配置变更比留痕重要），但要吵一声
    console.warn('[autotest] Agent 绑定审计写入失败：', (e as Error).message);
  }
}

/** 某阶段最近一条审计（卡片与任务轨迹显示「谁改的」）。 */
export async function lastAuditOf(stage: string, libraryId?: number | null): Promise<BindingAuditRow | null> {
  const rows = await getDb()
    .prepare(`SELECT * FROM agent_binding_audit WHERE stage = ?
      AND ((scope = 'library' AND library_id = ?) OR scope = 'global' OR library_id IS NULL)
      ORDER BY id DESC LIMIT 1`)
    .all<Record<string, unknown>>(stage, libraryId ?? null);
  const r = rows[0];
  return r ? mapAudit(r) : null;
}

/** 审计列表（Agent 页的「变更记录」）。 */
export async function listAudit(opts: { stage?: string; limit?: number } = {}): Promise<BindingAuditRow[]> {
  const limit = Math.min(200, Math.max(1, Number(opts.limit ?? 50)));
  const db = getDb();
  const rows = opts.stage
    ? await db.prepare('SELECT * FROM agent_binding_audit WHERE stage = ? ORDER BY id DESC LIMIT ?')
      .all<Record<string, unknown>>(opts.stage, limit)
    : await db.prepare('SELECT * FROM agent_binding_audit ORDER BY id DESC LIMIT ?').all<Record<string, unknown>>(limit);
  return rows.map(mapAudit);
}

function mapAudit(r: Record<string, unknown>): BindingAuditRow {
  return {
    id: Number(r.id),
    stage: String(r.stage),
    scope: String(r.scope) === 'library' ? 'library' : 'global',
    libraryId: r.library_id === null || r.library_id === undefined ? null : Number(r.library_id),
    action: String(r.action ?? ''),
    actor: String(r.actor ?? ''),
    before: parseSnapshot(r.before_json),
    after: parseSnapshot(r.after_json),
    createdAt: String(r.created_at ?? ''),
  };
}

/**
 * 解析某个阶段在某库下**实际生效**的绑定。
 *
 * 优先级：按库绑定 > 全局绑定 > 内置默认。
 * 这样"默认全用内置、个别库换自写 agent"是最省事的用法，也支持全局替换。
 */
export async function resolveBinding(stage: string, libraryId?: number | null): Promise<ResolvedBinding> {
  const db = getDb();
  const def = stageDef(stage);
  const rows = await db.prepare(`SELECT * FROM agent_bindings WHERE stage = ? AND enabled = 1
    AND ((scope = 'library' AND library_id = ?) OR scope = 'global') ORDER BY (scope = 'library') DESC, id DESC`)
    .all<Record<string, unknown>>(stage, libraryId ?? null);
  const hit = rows[0];
  if (hit) {
    const last = await lastAuditOf(stage, libraryId ?? null);
    return {
      stage,
      kind: String(hit.kind ?? 'prompt') as AgentKind,
      source: hit.scope === 'library' ? `按库绑定（库 #${String(hit.library_id)}）` : '全局绑定',
      scope: String(hit.scope) === 'library' ? 'library' : 'global',
      libraryId: hit.library_id === null || hit.library_id === undefined ? null : Number(hit.library_id),
      promptId: hit.prompt_id === null || hit.prompt_id === undefined ? null : Number(hit.prompt_id),
      skillPath: String(hit.skill_path ?? ''),
      model: String(hit.model ?? ''),
      params: (() => { try { return JSON.parse(String(hit.params_json || '{}')) as Record<string, unknown>; } catch { return {}; } })(),
      externalCmd: String(hit.external_cmd ?? ''),
      lastChange: last
        ? { actor: last.actor, action: last.action, at: last.createdAt, summary: diffSnapshots(last.before, last.after) }
        : null,
    };
  }
  return {
    stage, kind: 'builtin', source: `内置默认（${def?.builtinRole ?? stage}）`,
    scope: 'default', libraryId: null, promptId: null, skillPath: '',
    model: String(getSetting('agent.defaultModel', '') || ''), params: {}, externalCmd: '',
    lastChange: null,
  };
}

/** 一条原始绑定记录（不解析、不合并），供「哪些库覆盖了哪些阶段」的概览用。 */
export interface BindingRow {
  id: number;
  stage: string;
  scope: 'global' | 'library';
  libraryId: number | null;
  libraryName: string;
  kind: AgentKind;
  promptId: number | null;
  skillPath: string;
  model: string;
  params: Record<string, unknown>;
  externalCmd: string;
  enabled: boolean;
  updatedAt: string;
}

/**
 * 列出全部覆盖记录（含已禁用的）。
 *
 * 为什么不复用 listResolvedBindings：那个是把"每个阶段最终生效哪条"解析出来的结果，
 * 拿不到"别的库还覆盖了哪些阶段"。而 Agent 页要回答的正是后者
 * （所以才有"默认全用内置、个别库换 agent"这种用法）。
 */
export async function listAllBindings(): Promise<BindingRow[]> {
  const rows = await getDb()
    .prepare(`SELECT b.*, l.name AS library_name FROM agent_bindings b
      LEFT JOIN libraries l ON l.id = b.library_id
      ORDER BY b.stage, (b.scope = 'global') DESC, b.id`)
    .all<Record<string, unknown>>();
  return rows.map((r) => ({
    id: Number(r.id),
    stage: String(r.stage),
    scope: String(r.scope) === 'library' ? 'library' : 'global',
    libraryId: r.library_id === null || r.library_id === undefined ? null : Number(r.library_id),
    libraryName: String(r.library_name ?? ''),
    kind: String(r.kind ?? 'builtin') as AgentKind,
    promptId: r.prompt_id === null || r.prompt_id === undefined ? null : Number(r.prompt_id),
    skillPath: String(r.skill_path ?? ''),
    model: String(r.model ?? ''),
    params: (() => { try { return JSON.parse(String(r.params_json || '{}')) as Record<string, unknown>; } catch { return {}; } })(),
    externalCmd: String(r.external_cmd ?? ''),
    enabled: Number(r.enabled ?? 1) === 1,
    updatedAt: String(r.updated_at ?? ''),
  }));
}

/** 全部阶段的生效绑定（Agent 绑定页用）。 */export async function listResolvedBindings(libraryId?: number | null): Promise<Array<ResolvedBinding & { def: StageDef; raw: Record<string, unknown> | null }>> {
  const db = getDb();
  const raw = await db.prepare('SELECT * FROM agent_bindings ORDER BY stage, scope').all<Record<string, unknown>>();
  return Promise.all(STAGES.map(async (def) => ({
    ...(await resolveBinding(def.stage, libraryId)),
    def,
    raw: raw.find((r) => r.stage === def.stage && (libraryId ? (String(r.scope) === 'library' && Number(r.library_id) === libraryId) : String(r.scope) === 'global'))
      ?? raw.find((r) => r.stage === def.stage && String(r.scope) === 'global') ?? null,
  })));
}

/** 写入/更新绑定（切换即生效：下一次任务就按新绑定跑）。 */
export async function upsertBinding(b: {
  stage: string; scope: 'global' | 'library'; libraryId?: number | null; kind: AgentKind;
  promptId?: number | null; skillPath?: string; model?: string; params?: Record<string, unknown>;
  externalCmd?: string; enabled?: boolean;
  /** 变更人（key#1 / via:127.0.0.1 / web）；路由层用 requesterOf(auth) 传入 */
  actor?: string;
}): Promise<ResolvedBinding> {
  if (!stageDef(b.stage)) throw Object.assign(new Error(`未知阶段：${b.stage}（可用阶段见 /agent/stages）`), { statusCode: 400 });
  if (b.scope === 'library' && !b.libraryId) throw Object.assign(new Error('按库绑定必须指定 libraryId'), { statusCode: 400 });
  if (b.kind === 'skill' && !String(b.skillPath ?? '').trim()) throw Object.assign(new Error('绑定 Skill 必须给出 skillPath'), { statusCode: 400 });
  if (b.kind === 'prompt' && !b.promptId) throw Object.assign(new Error('绑定自写 Prompt 必须给出 promptId'), { statusCode: 400 });
  if (b.kind === 'external' && !String(b.externalCmd ?? '').trim()) throw Object.assign(new Error('绑定外部 Agent 必须给出 externalCmd'), { statusCode: 400 });

  const db = getDb();
  const t = now();
  const existing = await db.prepare('SELECT * FROM agent_bindings WHERE stage = ? AND scope = ? AND library_id IS ?')
    .get<Record<string, unknown>>(b.stage, b.scope, b.scope === 'library' ? b.libraryId ?? null : null);
  const params = JSON.stringify(b.params ?? {});
  const enabled = b.enabled === false ? 0 : 1;
  if (existing) {
    await db.prepare(`UPDATE agent_bindings SET prompt_id = ?, skill_path = ?, model = ?, params_json = ?, kind = ?, external_cmd = ?, enabled = ?, updated_at = ? WHERE id = ?`)
      .run(b.promptId ?? null, String(b.skillPath ?? ''), String(b.model ?? ''), params, b.kind, String(b.externalCmd ?? ''), enabled, t, Number(existing.id));
  } else {
    await db.prepare(`INSERT INTO agent_bindings (stage, scope, library_id, prompt_id, skill_path, model, params_json, kind, external_cmd, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(b.stage, b.scope, b.scope === 'library' ? b.libraryId ?? null : null, b.promptId ?? null,
        String(b.skillPath ?? ''), String(b.model ?? ''), params, b.kind, String(b.externalCmd ?? ''), enabled, t, t);
  }
  // 审计：记录"谁、从什么、改成什么"。放在写库之后，快照直接取最终态，避免参数归一化造成 diff 噪音。
  const afterRow = await db.prepare('SELECT * FROM agent_bindings WHERE stage = ? AND scope = ? AND library_id IS ?')
    .get<Record<string, unknown>>(b.stage, b.scope, b.scope === 'library' ? b.libraryId ?? null : null);
  await writeAudit({
    stage: b.stage,
    scope: b.scope,
    libraryId: b.scope === 'library' ? b.libraryId ?? null : null,
    action: existing ? 'update' : 'create',
    actor: String(b.actor ?? 'web'),
    before: existing ? snapshotOf(existing) : null,
    after: snapshotOf(afterRow),
  });
  return resolveBinding(b.stage, b.libraryId ?? null);
}

/** 删除绑定（回到上一级默认）。 */
export async function deleteBinding(id: number, actor = 'web'): Promise<{ ok: boolean }> {
  const db = getDb();
  const before = await db.prepare('SELECT * FROM agent_bindings WHERE id = ?').get<Record<string, unknown>>(id);
  const r = await db.prepare('DELETE FROM agent_bindings WHERE id = ?').run(id);
  const ok = (r.changes ?? 0) > 0;
  if (ok && before) {
    await writeAudit({
      stage: String(before.stage),
      scope: String(before.scope) === 'library' ? 'library' : 'global',
      libraryId: before.library_id === null || before.library_id === undefined ? null : Number(before.library_id),
      action: 'delete',
      actor,
      before: snapshotOf(before),
      after: null,
    });
  }
  return { ok };
}

/** 把生效绑定写进任务轨迹（可追溯：这条用例是哪个 agent 生成的、绑定是谁什么时候改的）。 */
export function bindingTraceLine(b: ResolvedBinding): string {
  const parts = [`阶段 ${b.stage}`, `来源 ${b.source}`, `实现 ${AGENT_KIND_LABEL[b.kind]}`];
  if (b.promptId) parts.push(`prompt #${b.promptId}`);
  if (b.skillPath) parts.push(`skill ${b.skillPath}`);
  if (b.model) parts.push(`model ${b.model}`);
  if (b.externalCmd) parts.push(`cmd ${b.externalCmd}`);
  const keys = Object.keys(b.params);
  if (keys.length > 0) parts.push(`params ${JSON.stringify(b.params)}`);
  // 谁在什么时候把这条绑定改成现在这样：出问题时这是第一手线索
  if (b.lastChange) {
    parts.push(`最近变更 ${b.lastChange.actor} @ ${b.lastChange.at}（${b.lastChange.summary}）`);
  }
  return parts.join(' · ');
}

// ---------- 外部 agent（命令行适配 + 最小 MCP 服务端） ----------

/** 外部 agent 的可用性探测（不实际调用，只看命令是否存在）。 */
export function externalCmdAvailable(cmd: string): { available: boolean; reason: string } {
  const first = String(cmd).trim().split(/\s+/)[0];
  if (!first) return { available: false, reason: '未配置命令' };
  const dirs = (process.env.PATH ?? '').split(path.delimiter);
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', '.bat', '.ps1', ''] : [''];
  for (const d of dirs) {
    for (const ext of exts) {
      try { if (d && fs.existsSync(path.join(d, first + ext))) return { available: true, reason: `${path.join(d, first + ext)}` }; } catch { /* 忽略 */ }
    }
  }
  return { available: false, reason: `在 PATH 中找不到可执行文件 ${first}` };
}

/** MCP 工具清单：把平台能力暴露给外部 agent（设计 §8.4）。 */
export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export function mcpTools(): McpTool[] {
  const obj = (props: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
    type: 'object', properties: props, required, additionalProperties: false,
  });
  return [
    {
      name: 'autotest.api_symbols',
      description: '读取某库的导出接口清单（P2 产物：符号/签名/参数/方法）',
      inputSchema: obj({ libraryId: { type: 'number', description: '库 id' }, version: { type: 'string' } }, ['libraryId']),
    },
    {
      name: 'autotest.coverage_matrix',
      description: '读取某库的覆盖矩阵（P3 产物：每个符号的覆盖状态、判定理由、风险）',
      inputSchema: obj({ libraryId: { type: 'number' }, status: { type: 'string', enum: ['covered', 'partial', 'not_covered', 'blocked'] } }, ['libraryId']),
    },
    {
      name: 'autotest.case_read',
      description: '按库读取手工用例（含场景维度、可测性判定、oracle）',
      inputSchema: obj({ libraryId: { type: 'number' }, libraryName: { type: 'string' }, limit: { type: 'number' } }),
    },
    {
      name: 'autotest.case_write',
      description: '写入一条用例（必须带 oracles，否则拒绝 —— 断言为空的用例是假通过）',
      inputSchema: obj({
        libraryId: { type: 'number' }, name: { type: 'string' }, steps: { type: 'array', items: { type: 'string' } },
        expected: { type: 'string' }, scenarioKind: { type: 'string' }, oracles: { type: 'array', items: { type: 'object' } },
      }, ['libraryId', 'name', 'steps', 'oracles']),
    },
    {
      name: 'autotest.knowledge_retrieve',
      description: '检索项目知识库（LLM wiki，无向量：作用域键 + 关键词）',
      inputSchema: obj({ library: { type: 'string' }, apiName: { type: 'string' }, scenarioKind: { type: 'string' }, budgetChars: { type: 'number' } }),
    },
    {
      name: 'autotest.human_queue',
      description: '读取人工接管队列（自动跑不了的用例及其阻塞原因）',
      inputSchema: obj({ libraryId: { type: 'number' }, status: { type: 'string' } }, ['libraryId']),
    },
    {
      name: 'autotest.quality',
      description: '读取质量硬门槛状态（断言覆盖率 / 假通过数）',
      inputSchema: obj({ libraryId: { type: 'number' } }, ['libraryId']),
    },
  ];
}

/** JSON-RPC 2.0 错误码（MCP 基于 JSON-RPC）。 */
export const JSONRPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

export interface JsonRpcRequest { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> }
export interface JsonRpcResponse { jsonrpc: '2.0'; id: unknown; result?: unknown; error?: { code: number; message: string; data?: unknown } }

/** 构造 JSON-RPC 响应（纯函数，便于自检）。 */
export function rpcResult(id: unknown, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id: id ?? null, result };
}
export function rpcError(id: unknown, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

/** MCP initialize 的结果（最小实现：协议版本 + 能力 + 服务信息）。 */
export function mcpInitializeResult(): Record<string, unknown> {
  return {
    protocolVersion: '2024-11-05',
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: 'autotest-server', version: '0.1.0' },
    instructions: '本服务暴露鸿蒙三方库测试流水线的只读查询与用例写入能力。所有写入都会过 oracle 校验（断言为空一律拒绝）。',
  };
}
