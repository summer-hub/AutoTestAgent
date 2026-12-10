// AI 任务执行器：AI 调用经 LlmCall 注入（独立服务器用 llmDirect 适配）
// write_cases / explore_cases / update_cases / to_script 为真实 LLM 调用；
// pull_repo / update_repo 走真实 git CLI（clone/pull + 变更解析）。
// 用例生成统一走「Prompt 管理」的用例生成 Agent（content + 绑定 skill），并带自审进化循环：
// 评审 Agent 按「真实可操作 / 逻辑合理 / 预期明确清晰」标准挑毛病 → 直接修订 → 教训沉淀到 agent-memory 供后续生成规避。
import fs from 'node:fs';
import path from 'node:path';
import { getDb, now } from '../db/connection.js';
import { ensureLibraryByRepoUrl, inspectRepo, pullRepo, recentChanges, refreshPackageInfo, updateRepo, workspaceConfigured, workspaceDir, workspaceNotice, withGitSignal, type RepoLib } from './gitRepo.js';
import { getSetting } from './settings.js';
import { ApprovalPendingError } from './approvals.js';
import { llmJson, type LlmCall } from './llmCore.js';
import { exploreApp, ensureDeviceOnline, saveExploreReport, type ExploreResult, type ExploredPage } from './uiExplorer.js';
import { hypiumProjectDir } from './hypiumGen.js';
import { dryRunCase, mergeFailureBriefs } from './dryRun.js';
import { guessBundleFor, listTargets } from './hdc.js';
import { planLibraryCases, samplePlan } from './casePlan.js';
import { buildCoverageMatrix, loadTraversalEvidence } from './coverageMatrix.js';
import { linkCasesForLibrary, linkCaseToSymbols, loadLinksBySymbol, renderLinkReport, isDraftCase } from './caseLink.js';
import { validateOracles, type Oracle } from './oracle.js';
import { formatCaseNo, isUniqueViolation, nextCaseSeq } from './caseNumbering.js';
import { bindCaseScript, markBindingStaleOnCaseBump } from './scriptBinding.js';
import { injectForStage } from './knowledge.js';
import { bindingTraceLine, resolveBinding } from './agentBinding.js';
import { appendTrace } from './taskEvents.js';
import {
  buildIssueContext, analyzeWithLlm,
  loadTicket, setTicketStatus, saveTicketRootCause, saveTicketVerification,
} from './issueRoot.js';
import { generateIssueReport } from './analysisReport.js';

// ---------- 定向用例设计（write_cases）辅助 ----------

const normKey = (s: string): string => s.toLowerCase().replace(/[\s_\-./\\()（）]/g, '');

/** 从任务输入提取关键词（中英文词元）。 */
function inputTerms(input: string): string[] {
  return input
    .split(/[^\w\u4e00-\u9fa5]+/)
    .map((t) => normKey(t))
    .filter((t) => t.length >= 2);
}

/** 任务输入 → 命中的页面文件列表（按匹配度排序，最多 2 个）。 */
function pickTargetPages(input: string, pages: string[]): Array<{ file: string; score: number }> {
  const terms = inputTerms(input);
  if (terms.length === 0 || pages.length === 0) return [];
  return pages
    .map((file) => {
      const pn = normKey(path.basename(file, '.ets'));
      let score = 0;
      for (const t of terms) {
        if (pn === t) score += 5;
        else if (pn.includes(t) || t.includes(pn)) score += 2;
      }
      return { file, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 2);
}

/** 最新一次真机遍历报告（无则 null，不强制要求设备/遍历过）。 */
function latestExploreResult(libName: string): ExploreResult | null {
  try {
    const dir = path.join(workspaceDir(), 'explore', libName.replace(/[^\w.-]/g, '_'));
    const files = fs.readdirSync(dir).filter((f) => /^explore_\d+\.json$/.test(f)).sort();
    if (files.length === 0) return null;
    return JSON.parse(fs.readFileSync(path.join(dir, files[files.length - 1]), 'utf8')) as ExploreResult;
  } catch { return null; }
}

interface TaskRow {
  id: number; task_no: string; type: string; title: string;
  library_id: number | null; input: string; status: string;
  progress: number; result_summary: string | null; error: string | null;
  trace_id: string; created_at: string; updated_at: string;
}

/** 生成 LLM 调用 span 元数据：taskId + spanId（traceId 派生，贯穿任务 → LLM 调用）。 */
function spanMeta(task: { id: number; trace_id?: string }, kind: string): { taskId: number; spanId: string; kind: string } {
  return {
    taskId: task.id,
    spanId: `${task.trace_id || task.id}:${Date.now()}-${Math.floor(Math.random() * 10000)}`,
    kind,
  };
}

/** 往任务的 AI 执行轨迹追加一条（append-only 事件流 + 快照刷新，调用点零改动）。 */
async function traceTask(taskId: number, title: string, detail = ''): Promise<void> {
  await appendTrace(taskId, title, detail);
}

export async function runTask(taskId: number, llm: LlmCall, signal?: AbortSignal): Promise<void> {
  const db = getDb();
  const task = await db.prepare('SELECT * FROM tasks WHERE id = ?').get<TaskRow>(taskId);
  if (!task) return;

  // 原子占位：只有把 status 从非 running 改成 running 的这一次调用才真正执行。
  // 否则重试接口与并发创建（或 lane 重复入队）会让同一任务跑两份，trace 交错、结果互相覆盖。
  const claim = await db.prepare(
    `UPDATE tasks SET status='running', progress=10, error=NULL, updated_at=? WHERE id=? AND status <> 'running'`,
  ).run(now(), taskId);
  if (!Number(claim.changes)) {
    console.warn(`[task #${taskId}] 已有实例在执行中，本次触发跳过`);
    return;
  }

  const set = async (patch: Partial<TaskRow>): Promise<void> => {
    const fields = Object.entries(patch).filter(([k]) => k !== 'id');
    const sets = fields.map(([k]) => `${k} = ?`).join(', ');
    // 终态守卫：取消/中断已把行置为终态时，迟到的执行结果不得覆盖（status='running' 才允许写）
    await db.prepare(`UPDATE tasks SET ${sets}, updated_at = ? WHERE id = ? AND status = 'running'`)
      .run(...fields.map(([, v]) => v), now(), taskId);
  };

  // 任务级取消信号注入每一次 LLM 调用（llmJson/llm 全部经这个包装器，调用点零改动）
  const scopedLlm: LlmCall = signal
    ? (input) => llm({ ...input, signal })
    : llm;

  try {
    await traceTask(taskId, '任务开始', `${task.title}（${task.type}）`);
    // 未配置工作区路径 → 明确提示（仍按回退目录继续执行）
    const wn = workspaceNotice();
    if (wn) await traceTask(taskId, '工作区提示', wn);
    const result = await execute(task, scopedLlm, signal);
    await set({ status: 'done', progress: 100, result_summary: result });
    await traceTask(taskId, '任务完成', result);
  } catch (e) {
    const msg = (e as Error).message.slice(0, 500);
    // 取消路径：用户取消时终态已是 cancelled（守卫命中 0 行不覆盖）；
    // 插件卸载 abort 时无人置位，这里落 failed 收尾，避免留给 reaper 30 分钟盲扫。
    await set({ status: 'failed', error: signal?.aborted ? `已取消：${msg}` : msg, result_summary: null });
    await traceTask(taskId, signal?.aborted ? '任务已取消' : '任务失败', msg);
  }
}

async function execute(task: TaskRow, llm: LlmCall, signal?: AbortSignal): Promise<string> {
  const db = getDb();
  const lib = task.library_id
    ? (await db.prepare('SELECT * FROM libraries WHERE id = ?').get<{ id: number; name: string; description: string; current_version: string; repo_url: string; repo_subpath: string; last_commit: string }>(task.library_id))
    : undefined;
  if (!lib && task.library_id !== null && task.library_id !== undefined) {
    throw new Error(`三方库 #${task.library_id} 不存在`);
  }

  switch (task.type) {
    case 'pull_repo':
    case 'update_repo':
      return await repoTask(task, lib, signal);
    case 'write_cases':
      return await writeCases(task, lib!, llm, signal);
    case 'explore_cases':
      return await exploreCases(task, lib!, llm, signal);
    case 'update_cases':
      return await updateCases(task, lib!, llm);
    case 'to_script':
      return await toScript(task, lib!, llm);
    case 'matrix_cases':
      return await matrixCases(task, lib!, llm);
    case 'integrate_cases':
      return await integrateCases(task, lib!, llm);
    case 'analyze_issue':
      // R5：问题现象驱动的根因定位 + 自测试验证。
      // lib 可空（工单自带 library_id），所以这里自己按工单取库。
      return await analyzeIssue(task, llm, signal);
    default:
      throw new Error(`未知任务类型：${task.type}`);
  }
}

async function repoTask(task: TaskRow, lib?: { id: number; name: string; repo_url: string; current_version: string; last_commit: string }, signal?: AbortSignal): Promise<string> {
  const db = getDb();
  const url = (task.input || '').trim();
  const looksLikeUrl = /^(https?:\/\/|git@|ssh:\/\/|git:\/\/)/i.test(url);
  let target = lib;
  await traceTask(task.id, '解析仓库', target ? `库：${target.name}` : url || '（未指定）');
  if (!target && looksLikeUrl) {
    target = await ensureLibraryByRepoUrl(url);
    await db.prepare('UPDATE tasks SET library_id = ? WHERE id = ?').run(target.id, task.id);
    await traceTask(task.id, '自动创建三方库', `${target.name}（${url}）`);
  } else if (target && !target.repo_url && looksLikeUrl) {
    await db.prepare('UPDATE libraries SET repo_url = ?, updated_at = ? WHERE id = ?').run(url, now(), target.id);
    target = { ...target, repo_url: url };
  }
  if (!target) throw new Error('请选择三方库，或输入仓库地址（http/https/git/ssh URL）后重试。');
  const [r] = await withProgress(task.id, [
    [25, async () => withGitSignal(signal, () => (task.type === 'pull_repo' ? pullRepo(target) : updateRepo(target)))],
  ]);
  await traceTask(task.id, task.type === 'pull_repo' ? 'git clone/pull 完成' : 'git 更新完成', r.summary);
  return r.summary;
}

/**
 * R5：问题现象驱动的根因定位 + 自测试验证。
 *
 * 流程（对应用户需求"AI 根据用户更新的问题来克隆工程分析问题，定位根因并自测试，
 * 最后人类进行验收"）：
 *   ① 取工单 → 确保仓库已 clone（buildIssueContext 内部处理，非 git 目录不阻断）
 *   → 组装上下文（用例/oracle/页面源码/遍历 dump/符号/执行日志）
 *   ② LLM 根因分析（LLM 不可用直接失败并写明原因，不降级为规则分析）
 *   ③ 自测试验证：有真机则跑 hypium 验证，**无真机则置失败并写明原因，不回退模拟**
 *      （既有纪律：假通过比失败更糟）
 *   ④ 写回工单（root_caused → verifying），等人类验收
 *
 * 输入约定：task.input 为工单 id（数字字符串）。工单自带 library_id，
 * 所以 lib 参数可空。
 */
async function analyzeIssue(task: TaskRow, llm: LlmCall, signal?: AbortSignal): Promise<string> {
  const db = getDb();
  const ticketId = Number(String(task.input ?? '').trim());
  if (!Number.isFinite(ticketId) || ticketId <= 0) {
    throw new Error('请提供工单 id（task.input 为 issue_tickets.id）');
  }
  const ticket = await loadTicket(ticketId);
  if (!ticket) throw Object.assign(new Error(`工单 #${ticketId} 不存在`), { statusCode: 404 });
  if (!ticket.symptom.trim()) throw new Error('该工单没有问题现象（symptom 为空），无法分析');

  const lib = await db.prepare('SELECT * FROM libraries WHERE id = ?').get<Record<string, unknown>>(ticket.libraryId);
  if (!lib) throw new Error(`三方库 #${ticket.libraryId} 不存在`);

  await setTicketStatus(ticketId, 'analyzing');
  await traceTask(task.id, '开始根因定位', `工单 ${ticket.ticketNo} · 用例 #${ticket.caseId} · 现象：${ticket.symptom.slice(0, 80)}`);

  // ① + ② 组装上下文并分析
  const ctx = await buildIssueContext(ticketId);
  if (ctx.repoNote) await traceTask(task.id, '仓库状态', ctx.repoNote);
  await traceTask(task.id, '上下文组装',
    `目标页：${ctx.targetScope} · 源码 ${ctx.targetCode.length} 字符 · 遍历 ${ctx.exploreCtx ? '有' : '无'} · 相关符号 ${ctx.relatedSymbols.length} · 执行日志 ${ctx.lastExecutionLog ? '有' : '无'}`);

  // ② LLM 根因分析：LLM 不可用（未配模型 / 连续失败 / 输出不合法）直接失败，
  //    不降级为规则分析。规则兜底只会罗列上下文里已有的线索，看着像结论其实没有任何推断，
  //    却和真正的根因存在同一张工单列表里，人分不出哪条是猜的（见 issueRoot.ts 纪律 2）。
  //    工单必须先落到 failed 再抛错——否则它会永远停在 analyzing，人不知道该重试还是该配模型。
  let verdict;
  try {
    verdict = await analyzeWithLlm(ctx, llm);
  } catch (e) {
    const msg = (e as Error).message;
    await setTicketStatus(ticketId, 'failed', `根因分析失败：${msg}`);
    await traceTask(task.id, '根因分析失败', msg.slice(0, 200));
    throw e;
  }
  await traceTask(task.id, '根因分析完成', `LLM · 置信度 ${verdict.confidence} · 证据 ${verdict.evidence.length} 条`);
  await saveTicketRootCause(ticketId, verdict);
  await traceTask(task.id, '根因结论', verdict.rootCause.slice(0, 200));

  // ③ 自测试验证
  await setTicketStatus(ticketId, 'verifying');
  const verification = await verifyIssue(ctx, verdict, signal);
  await saveTicketVerification(ticketId, verification.record, verification.ok ? 'verifying' : 'failed', verification.error);
  await traceTask(task.id, verification.ok ? '自测试验证通过' : '自测试验证失败',
    verification.ok ? verification.summary : `${verification.summary}（${verification.error}）`);

  // ③.5 B3：生成 Markdown 分析报告（设计 §9.6 —— 分析完成后生成）。
  //   报告必须在「验证未通过也照常生成」：无真机时报告 §7 写「未验证：无在线真机」，
  //   不伪造通过。开关关闭时跳过（不写文件）；生成失败不吞 —— 任务明确 failed 比静默缺报告好，
  //   工单里根因/验证已落库，人可通过重生成路由补报告。
  if (getSetting('feature.mdReport', true)) {
    try {
      const report = await generateIssueReport(ticketId, { createdBy: 'analyze_issue' });
      await traceTask(task.id, '分析报告已生成', `${report.reportNo}（${report.mdPath}）`);
    } catch (e) {
      const msg = `分析报告生成失败：${(e as Error).message}`;
      await traceTask(task.id, '分析报告生成失败', msg.slice(0, 200));
      throw new Error(msg);
    }
  }

  // ★ 自测试没做成（无真机 / 无判据 / 执行未通过）→ 任务必须失败并写明原因。
  //   绝不能 return 摘要让任务变成 done——那会让看任务列表的人以为一切顺利，
  //   而实际上什么都没验证过（假通过比失败更糟，既有纪律）。
  //   根因与验证记录已落库到工单，人可从工单继续处理。
  if (!verification.ok) {
    throw new Error(`自测试未通过：${verification.summary}${verification.error ? `（${verification.error}）` : ''}`);
  }

  // analysisBy 恒为 'llm'（LLM 不可用时本函数已在上面抛错，不会走到这里）
  return `工单 ${ticket.ticketNo}：${verdict.rootCause.slice(0, 160)}\n根因置信度 ${verdict.confidence}（LLM）· 证据 ${verdict.evidence.length} 条\n自测试：${verification.summary}\n状态：待人工验收`;
}

/**
 * 自测试验证：在真机上复现问题现象，用 hypium 跑该用例并核对判据。
 *
 * **无真机时直接失败并写明原因，绝不回退模拟**——模拟执行出来的"通过"
 * 无法证明根因判断，是比失败更糟的假通过（既有纪律）。
 */
async function verifyIssue(ctx: import('./issueRoot.js').IssueContext, verdict: import('./issueRoot.js').RootCauseVerdict, signal?: AbortSignal): Promise<{
  ok: boolean; summary: string; error: string; record: Record<string, unknown>;
}> {
  const steps: string[] = ctx.steps;
  const record: Record<string, unknown> = {
    verifiedAt: new Date().toISOString(),
    mode: 'device',
    steps: steps.length,
  };

  // 无步骤则无从验证（不是失败，是"这条用例没有可执行步骤"）
  if (steps.length === 0) {
    return { ok: false, summary: '该用例没有可执行步骤，无法自测试', error: '用例 steps 为空', record: { ...record, mode: 'skipped' } };
  }

  // 真机检查：无设备直接失败，不回退模拟
  let serial = '';
  try {
    const targets = await listTargets();
    if (targets.length === 0) {
      return {
        ok: false, summary: '无在线真机，未做自测试', error: 'hdc list targets 为空',
        record: { ...record, mode: 'skipped_no_device' },
      };
    }
    serial = targets[0];
  } catch (e) {
    return {
      ok: false, summary: '未检测到 hdc，未做自测试', error: (e as Error).message,
      record: { ...record, mode: 'skipped_no_hdc' },
    };
  }
  record.serial = serial;

  // 无判据则验证无意义：跑完也不知道对错
  if (ctx.oracles.length === 0) {
    return {
      ok: false, summary: '该用例没有机器判据（oracle），自测试无法判定对错',
      error: 'oracle 为空', record: { ...record, mode: 'skipped_no_oracle' },
    };
  }

  // 真机 dry-run：逐步执行并核对判据（复用 dryRunCase，含取消信号与逐步埋点）
  try {
    const r = await dryRunCase(ctx.caseNo, ctx.caseName, steps, serial, {
      perStepTimeoutMs: 15000,
      trace: { taskId: undefined, spanId: undefined },
      signal,
    });
    record.execution = {
      passed: r.passed,
      stepCount: r.steps.length,
      passedSteps: r.steps.filter((s) => s.status === 'passed').length,
      failedSteps: r.steps.filter((s) => s.status === 'failed').length,
      failureBrief: r.failureBrief ?? '',
    };
    const ok = r.passed === true;
    const passCount = r.steps.filter((s) => s.status === 'passed').length;
    return {
      ok,
      summary: ok
        ? `真机复现通过（${passCount}/${r.steps.length} 步）`
        : `真机复现未通过（${passCount}/${r.steps.length} 步）：${(r.failureBrief ?? '').slice(0, 120)}`,
      error: ok ? '' : (r.failureBrief || 'dry-run 未通过'),
      record,
    };
  } catch (e) {
    return {
      ok: false, summary: '自测试执行异常', error: (e as Error).message,
      record: { ...record, execution: { error: (e as Error).message } },
    };
  }
}

async function promptFor(role: string, fallback: string): Promise<string> {
  const db = getDb();
  const row = await db.prepare(`SELECT content FROM prompts WHERE role = ? ORDER BY id LIMIT 1`).get<{ content: string }>(role);
  return row?.content ?? fallback;
}

/** 读取 Prompt 模板内容 + 绑定技能（用户可在 Prompt 管理中自定义技能说明）。 */
async function promptBundle(role: string, fallback: string): Promise<{ content: string; skill: string }> {
  const db = getDb();
  const row = await db.prepare(`SELECT content, skill FROM prompts WHERE role = ? ORDER BY id LIMIT 1`).get<{ content: string; skill: string }>(role);
  return { content: row?.content ?? fallback, skill: row?.skill ?? '' };
}

async function withProgress<T>(taskId: number, steps: Array<[number, () => Promise<T>]>): Promise<T[]> {
  const db = getDb();
  const out: T[] = [];
  for (const [pct, fn] of steps) {
    await db.prepare('UPDATE tasks SET progress = ?, updated_at = ? WHERE id = ?').run(pct, now(), taskId);
    out.push(await fn());
  }
  return out;
}

// ---------- 用例生成公共层：归一化 / 自审进化 / 经验记忆 / 入库 ----------

export interface DraftCase {
  name: string; source: string; precondition: string; steps: string[]; expected: string; pagePath?: string;
  /** P4：溯源到接口符号与场景维度（覆盖矩阵据此把用例算成"这个接口测过了"） */
  apiSymbolId?: number;
  scenarioKind?: string;
  priority?: string;
  /** P6：机器可校验判据（硬门槛 —— 没有它的用例不允许入库） */
  oracles?: Oracle[];
}

/** 用例生成 Agent 的内置兜底 Prompt（Prompt 管理里 role=用例生成 可覆盖）。 */
const CASE_GEN_FALLBACK = `你是鸿蒙三方库 UI 测试用例设计 Agent。基于已下载仓库的真实工程代码设计用例：
1. 解析 bundleName / mainAbility 与 entry/src/main/ets/pages 真实页面与控件；
2. 操作步骤必须是真实界面可触发的动作（打开应用 / 点击 / 输入 / 滑动 / 等待 / 验证文本或动画），严禁臆造；
3. 预期结果写明具体动画（Lottie json 名）、UI 表现与 hilog 日志；
4. 来源固定为 AI 生成；
5. 输出 JSON 数组：{ name, precondition, steps[], expected }，覆盖正向/边界/异常。
只输出 JSON，不要任何解释。`;

/** 自审评审标准（真实可操作 / 逻辑合理 / 预期明确清晰 / 覆盖完整）。 */
export const REVIEW_RUBRIC = `评审标准（逐条对照）：
1. 真实可操作：每个步骤在真实鸿蒙界面可触发，引用的控件/页面必须来自给定的界面数据，严禁臆造不存在的按钮、菜单或跳转；
2. 逻辑合理：步骤顺序符合真实用户操作路径，前置条件完整，无跳步、无重复步骤、场景间互不矛盾；
3. 预期结果明确清晰：可观察、可验证——具体到动画名/控件文本/回调 JSON 字段/hilog 日志内容，禁止「显示正常」「工作正常」等空泛描述；
4. 覆盖完整：对照给定界面数据逐个核对——目标范围内的主要可交互元素（按钮/开关/输入项/异常输入）都应有用例覆盖；预期证据在首屏之下（scrolls>0 或源码含滚动容器）而步骤没有「向上滑动查看输出区域」的，视为问题并在修订中补上。`;

/** 预期证据强化规则（动画/视频/图片等媒体类库必须落到可断言的具体证据），注入所有用例生成/优化场景。 */
/** P6：Oracle 强制规则（追加到用例生成/优化类 Agent 的系统提示里）。 */
export const ORACLE_RULE = `

【oracle 强制规则（硬门槛，不满足的用例会被直接丢弃）】
每条用例必须给出**可机器校验**的判据 oracles（数组，至少一条），取值域：
- control_text    界面出现/消失指定控件文本  {"type":"control_text","control":"实际结果：","expect":"appear"}
- text_value      指定控件文本等于/包含某值  {"type":"text_value","control":"实际结果：","op":"contains","value":"true"}
- hilog_keyword   hilog 出现关键字（含错误码）{"type":"hilog_keyword","keyword":"jsonschema"}
- state_flag      控件勾选/开关状态          {"type":"state_flag","control":"自动播放","state":true}
- no_crash        执行期间无 E 级日志/无崩溃  {"type":"no_crash"}
- screenshot_diff 截图像素差异在阈值内        {"type":"screenshot_diff","threshold":0.05}
- script_assert   脚本断言                  {"type":"script_assert","expr":"expect(result.valid).assertTrue()"}
禁止：期望值写成「正常/成功/符合预期/功能正常」这类无法核对的词（会被判为伪判据）；
禁止 assert true 这类恒真断言；value 必须是界面上真正会出现的文本。
每个 oracle 请附 note 说明它在核对什么。`;

export const EVIDENCE_RULE = `

【预期证据强化 · 媒体类库专项】动画、视频、图片类库的预期结果禁止「播放正常」「加载成功」式描述，必须给出至少一个可断言的具体证据：
- 从 demo 源码提取资源名（如 lottie json 文件名、图片 URL/base64 标识）、加载成功/失败回调的字段名与取值、hilog 关键字；
- 图片类：写明来源形态（base64/URL/文件路径）与成功回调 JSON 字段（如 code=0/message）或失败态文案；
- 动画类：写明资源文件、循环/进度表现、播放完成回调字段；
- 视频类：写明起播/暂停/完成的状态回调或日志标记；
- 每条 expected 至少包含一个可在界面文本或 hilog 中断言的具体字符串；对应自动化脚本将生成 assert_component_exist 断言。`;

/** 步骤句式契约：与 hypiumGen.stepToPython 的确定性映射一一对应，注入所有用例生成/优化场景。 */
export const STEP_CONTRACT = `

【步骤句式契约】操作步骤必须逐字使用以下句式之一（自动化脚本按句式确定性映射为 Hypium 调用，其他措辞将无法执行）：
- 打开应用
- 点击「控件文本」
- 输入「内容」到「控件文本」
- 等待 N 秒（N 为数字）
- 上滑 / 下滑
- 返回
- 验证「预期出现的控件文本或输出文本」
「控件文本」必须逐字来自给定页面的控件清单；不要发明其他动词句式、不要省略「」引用。`;

/** 归一化 LLM 输出（兼容 title/preconditions/testCases 包装等自然形态）。 */
function normalizeDraftCases(parsed: unknown): DraftCase[] {
  const rawList: Array<Record<string, unknown>> = Array.isArray(parsed)
    ? parsed as Array<Record<string, unknown>>
    : parsed && Array.isArray((parsed as { testCases?: unknown }).testCases)
      ? ((parsed as { testCases: unknown }).testCases as Array<Record<string, unknown>>)
      : parsed
        ? [parsed as Record<string, unknown>]
        : [];
  return rawList.map((r) => {
    const pre = r.preconditions ?? r.precondition ?? '';
    const exp = r.expected ?? '';
    const pp = r.pagePath ?? r.page_path;
    const rawSteps = Array.isArray(r.steps) ? (r.steps as unknown[]) : [];
    const steps = rawSteps
      .map((s) => (typeof s === 'string' ? s : String((s as { step?: unknown })?.step ?? (s as { text?: unknown })?.text ?? (s as { expected?: unknown })?.expected ?? '')))
      .filter(Boolean);
    return {
      name: String(r.name ?? r.title ?? r.id ?? '未命名用例'),
      source: String(r.source ?? 'AI 生成'),
      precondition: Array.isArray(pre) ? (pre as string[]).join('；') : String(pre ?? ''),
      steps: steps.length > 0 ? steps : ['步骤待细化'],
      expected: typeof exp === 'string' ? exp : exp ? JSON.stringify(exp) : '',
      pagePath: Array.isArray(pp) ? (pp as string[]).join(' → ') : pp ? String(pp) : undefined,
    };
  });
}

/** 库级经验教训文件（自审发现的问题沉淀于此，后续生成时注入规避 → 自我进化）。 */
function lessonsFile(libName: string): string {
  return path.join(workspaceDir(), 'agent-memory', `${libName.replace(/[^\w.-]/g, '_')}_lessons.json`);
}

// ---------- 确定性校验（guardrail）：纯代码可判定，先于 LLM 自审 ----------

const normLabel = (s: string): string => s.replace(/\s+/g, '').toLowerCase();

/** 提取动作步骤中「」引用的控件文本（仅点击/输入类需要存在于控件清单；验证类豁免——输出/日志文本不要求是控件）。 */
function stepControlRefs(step: string): string[] {
  const d = step.trim();
  if (!/^(点击|单击|选择|选中|切换|勾选|长按|输入|键入|填写|滚动到)/.test(d)) return [];
  // 二段式「输入「内容」到「控件」」：只有后半段是控件引用，前半段是输入文本，不能参与控件校验
  const twoPart = d.match(/^(?:输入|键入|填写)\s*[「"](.+?)[」"]\s*(?:到|至|进入|在)\s*[「"](.+?)[」"]/);
  if (twoPart) return [twoPart[2].trim()].filter(Boolean);
  return [...d.matchAll(/「([^「」]{1,40})」/g)].map((m) => m[1].trim()).filter(Boolean);
}

/**
 * 校验草稿用例的控件引用真实性：点击/输入类步骤引用的「控件文本」必须存在于对应页 controls 清单
 * （支持子串双向匹配，容忍「播放」vs「播放按钮」这类前缀差异）。违规用例丢弃并返回原因。
 */
export function validateDraftsAgainstPages(
  rows: DraftCase[],
  pagesByPath: Map<string, { controls: string[] }>,
): { kept: DraftCase[]; dropped: Array<{ row: DraftCase; name: string; reason: string }> } {
  const kept: DraftCase[] = [];
  const dropped: Array<{ row: DraftCase; name: string; reason: string }> = [];
  for (const r of rows) {
    const page = r.pagePath ? pagesByPath.get(r.pagePath) : undefined;
    if (!page) { kept.push(r); continue; } // 无页面上下文（非遍历来源）不做控件校验
    const controls = page.controls.map(normLabel);
    const bad: string[] = [];
    for (const step of r.steps) {
      for (const ref of stepControlRefs(step)) {
        const key = normLabel(ref);
        // 全等 = 强证据（真机上确实存在该文案的控件，单字符如「1」「×」也接受）；
        // 子串匹配 = 弱证据，必须「两侧都 ≥2 字」—— 任一侧是单字符时 includes 极易恒真
        // （引用「1」会命中「10 秒后关闭」、控件「1」会命中引用「100 元」），校验将形同虚设。
        const hit = !!key && controls.some((c) => c === key || (key.length >= 2 && c.length >= 2 && (c.includes(key) || key.includes(c))));
        if (!hit) bad.push(`步骤「${step.slice(0, 30)}」引用的控件「${ref}」不在页面控件清单`);
      }
    }
    if (bad.length > 0) dropped.push({ row: r, name: r.name, reason: bad.join('；') });
    else kept.push(r);
  }
  return { kept, dropped };
}

/**
 * 违规用例定向修复：把 guardrail 检出的用例连同「该页真实控件清单」回灌 LLM 重写一次，
 * 复检后仍不合格才丢弃 —— 既保住数量，又不留不可执行的用例。
 */
async function repairDrafts(
  taskId: number,
  llm: LlmCall,
  offenders: Array<{ row: DraftCase; reason: string }>,
  pagesByPath: Map<string, { controls: string[] }>,
): Promise<{ kept: DraftCase[]; dropped: Array<{ row: DraftCase; name: string; reason: string }> }> {
  if (offenders.length === 0) return { kept: [], dropped: [] };
  const payload = offenders.map(({ row, reason }, i) => ({
    index: i + 1,
    name: row.name,
    precondition: row.precondition,
    pagePath: row.pagePath ?? '',
    steps: row.steps,
    expected: row.expected,
    问题: reason,
    该页真实控件清单: (row.pagePath ? pagesByPath.get(row.pagePath)?.controls : undefined) ?? [],
  }));
  const sys = `你是测试用例修复 Agent。下列用例存在「引用了界面上根本不存在的控件」的问题，请依据每条给出的【该页真实控件清单】重写 steps。
${STEP_CONTRACT}
【硬性要求】
1. steps 中所有「控件文本」必须逐字来自对应的控件清单，禁止沿用不存在的控件名；
2. 保持原用例的测试意图与覆盖目标不变，只替换控件引用；清单中确无可替代控件时删除该步骤；
3. pagePath 必须原样保留；steps 可为空数组（表示整条无法修复）。
只输出一个 JSON 数组，每项：{ index, name, precondition, steps[], expected, pagePath }，不要解释。`;
  try {
    const { data } = await llmJson<unknown>(llm, { system: sys, user: JSON.stringify(payload, null, 1), maxTokens: 4000, meta: { taskId, kind: 'repair_drafts' } });
    const rawArr = Array.isArray(data) ? data as Array<Record<string, unknown>> : [];
    const norm = normalizeDraftCases(rawArr);
    const byIndex = new Map<number, DraftCase>();
    rawArr.forEach((r, i) => {
      const idx = Number(r.index ?? i + 1);
      if (!Number.isFinite(idx) || !norm[i]) return;
      byIndex.set(idx, { ...norm[i], pagePath: norm[i].pagePath ?? offenders[idx - 1]?.row.pagePath });
    });
    const repaired: DraftCase[] = [];
    for (let i = 0; i < offenders.length; i++) {
      const cand = byIndex.get(i + 1);
      // 修复后步骤为空 = 模型判定无法修复，视为丢弃
      if (cand && cand.steps.length > 0 && cand.steps[0] !== '步骤待细化') repaired.push(cand);
    }
    const recheck = validateDraftsAgainstPages(repaired, pagesByPath);
    await traceTask(taskId, '违规用例定向修复', `提交 ${offenders.length} 条，重写后复检通过 ${recheck.kept.length} 条，仍不合格 ${recheck.dropped.length} 条（丢弃）`);
    return { kept: recheck.kept, dropped: recheck.dropped };
  } catch (e) {
    await traceTask(taskId, '违规用例定向修复异常', `${(e as Error).message.slice(0, 200)}（按原判定丢弃）`);
    return { kept: [], dropped: offenders.map((o) => ({ row: o.row, name: o.row.name, reason: o.reason })) };
  }
}

function loadLessons(libName: string): string[] {
  try {
    const raw = JSON.parse(fs.readFileSync(lessonsFile(libName), 'utf8')) as unknown;
    return Array.isArray(raw) ? raw.map(String).filter(Boolean).slice(-20) : [];
  } catch { return []; }
}

function appendLessons(libName: string, issues: string[]): number {
  if (issues.length === 0) return 0;
  try {
    const file = lessonsFile(libName);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const prev = loadLessons(libName);
    const merged = [...prev, ...issues].filter((x, i, a) => a.indexOf(x) === i).slice(-20);
    fs.writeFileSync(file, JSON.stringify(merged, null, 2), 'utf8');
    return merged.length - prev.length;
  } catch { return 0; }
}

/**
 * 自审进化循环（增量合并版）：评审 Agent 只输出需要修订的条目（带 1-based index），
 * 按 index 替换对应草稿；解析失败或 revised 无合法 index 时保留原稿——绝不整表替换，
 * 从机制上消灭「评审输出截断 → 残缺列表覆盖完整草稿」的丢用例问题。
 * 发现的问题写入 agent-memory。轮次上限读系统配置 agent.caseReviewRounds（默认 2，0 = 关闭）。
 */
async function reviewAndRefine(
  taskId: number,
  llm: LlmCall,
  libName: string,
  cases: DraftCase[],
  sceneCtx: string,
): Promise<{ cases: DraftCase[]; fixedRounds: number }> {
  const maxRounds = Math.max(0, Math.min(4, Number(getSetting('agent.caseReviewRounds', 2)) || 0));
  let cur = cases;
  let fixed = 0;
  for (let round = 1; round <= maxRounds; round++) {
    const sys = `你是测试用例评审 Agent。逐条审查草稿，只输出需要修订的条目。
${REVIEW_RUBRIC}
输出 JSON：{ "pass": true|false, "issues": ["问题描述"], "revised": [ { "index": 草稿序号(从1开始), "name": "...", "precondition": "...", "steps": ["..."], "expected": "..." } ] }
revised 只包含有问题的条目；pass 的条目不要重复输出。只输出 JSON，不要解释。`;
    const user = `${sceneCtx}
用例草稿（共 ${cur.length} 条；revised.index 对应下方序号）：
${cur.map((c, i) => `${i + 1}. ${JSON.stringify({ name: c.name, precondition: c.precondition, steps: c.steps, expected: c.expected, pagePath: c.pagePath })}`).join('\n')}
历史教训（修订时务必规避）：
${loadLessons(libName).map((l, i) => `${i + 1}. ${l}`).join('\n') || '（暂无）'}`;
    try {
      const { data } = await llmJson<{ pass?: boolean; issues?: unknown; revised?: unknown }>(llm, { system: sys, user, maxTokens: 6000, meta: { taskId, kind: 'review_refine' } });
      const issues = Array.isArray(data.issues) ? data.issues.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 10) : [];
      const passed = data.pass === true || issues.length === 0;
      // 增量合并：只按 index 替换对应条目
      const revisedItems = Array.isArray(data.revised) ? data.revised as Array<Record<string, unknown>> : [];
      let merged = 0;
      const next = [...cur];
      for (const item of revisedItems) {
        const idx = Number(item.index);
        if (!Number.isInteger(idx) || idx < 1 || idx > cur.length) continue;
        const norm = normalizeDraftCases([item])[0];
        if (!norm || norm.steps.length === 0) continue;
        norm.pagePath = cur[idx - 1].pagePath; // 溯源字段不随评审丢失
        next[idx - 1] = norm;
        merged++;
      }
      await traceTask(taskId, `AI 自审 · 第 ${round} 轮`, passed
        ? '通过：未发现真实性问题'
        : `发现 ${issues.length} 处问题，增量修订 ${merged} 条：\n${issues.map((s) => `· ${s}`).join('\n')}`);
      appendLessons(libName, issues);
      if (passed) break;
      if (merged > 0) { cur = next; fixed++; }
    } catch (e) {
      await traceTask(taskId, `AI 自审 · 第 ${round} 轮异常`, `${(e as Error).message.slice(0, 200)}（保留当前草稿继续，不整表替换）`);
      break;
    }
  }
  return { cases: cur, fixedRounds: fixed };
}

/** 草稿入库：来源统一 AI 生成，V1 快照入 case_versions（含 pagePath 溯源），返回创建的用例行（供绑定脚本）。
 * maxOverride：遍历场景按「页数×每页配额」计算的动态上限，避免固定 20 条硬截断。 */
export async function insertDraftCases(libraryId: number, rows: DraftCase[], note: string, maxOverride?: number): Promise<Array<{ id: number; caseNo: string; name: string; steps: string[] }>> {
  const db = getDb();
  const t = now();
  const created: Array<{ id: number; caseNo: string; name: string; steps: string[] }> = [];
  await db.transaction(async () => {
    const maxCases = maxOverride ?? getSetting('agent.maxCasesPerTask', 20);
    // 序号按「已有 C-AI-* 的最大序号 + 1」算，而不是 COUNT(*) + 1：
    // 删过用例后 COUNT 会回退，导致新编号复用旧编号、撞 UNIQUE(library_id, case_no) 整批回滚。
    const existingNos = (await db.prepare('SELECT case_no FROM cases WHERE library_id = ?').all<{ case_no: string }>(libraryId))
      .map((r) => r.case_no);
    let seq = nextCaseSeq(existingNos, 'C-AI-');
    for (const r of rows.slice(0, maxCases)) {
      let caseNo = formatCaseNo('C-AI-', seq++);
      // 并发/历史脏数据下仍可能撞键：重算一次再插，最多 3 次
      let res: { lastInsertRowid: number | bigint } | null = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          res = await db.prepare(`INSERT INTO cases (library_id, case_no, name, source, precondition, steps, expected, status, script_status, current_version, api_symbol_id, scenario_kind, priority, oracle_json, demo_patch_json, symptom, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, '待确认', '未绑定', 1, ?, ?, ?, ?, '[]', '', ?, ?)`).run(
            libraryId, caseNo, r.name, r.source || 'AI 生成', r.precondition, JSON.stringify(r.steps), r.expected,
            r.apiSymbolId ?? null, r.scenarioKind ?? 'happy', r.priority ?? 'P1', JSON.stringify(r.oracles ?? []), t, t,
          );
          break;
        } catch (e) {
          if (!isUniqueViolation(e) || attempt === 2) throw e;
          const again = (await db.prepare('SELECT case_no FROM cases WHERE library_id = ?').all<{ case_no: string }>(libraryId))
            .map((x) => x.case_no);
          caseNo = formatCaseNo('C-AI-', nextCaseSeq(again, 'C-AI-'));
        }
      }
      const caseId = Number(res!.lastInsertRowid);
      await db.prepare(`INSERT INTO case_versions (case_id, version, snapshot, change_note, author, author_type, created_at)
        VALUES (?, 1, ?, ?, 'AI 用例生成 Agent', 'ai', ?)`).run(caseId, JSON.stringify({
        id: caseId, libraryId, caseNo, name: r.name, source: r.source || 'AI 生成',
        precondition: r.precondition, steps: r.steps, expected: r.expected,
        pagePath: r.pagePath ?? '',  // 溯源：本用例来自哪个遍历页面（优化 Agent 据此定向取上下文）
        apiSymbolId: r.apiSymbolId ?? null, scenarioKind: r.scenarioKind ?? 'happy', priority: r.priority ?? 'P1',
        oracles: r.oracles ?? [],
        status: '待确认', scriptStatus: '未绑定', currentVersion: 1, createdAt: t, updatedAt: t,
      }), note, t);
      created.push({ id: caseId, caseNo, name: r.name, steps: r.steps });
    }
  });
  return created;
}

/**
 * 为一批新建用例生成并写入 Hypium（Python）绑定脚本。
 *
 * 走 `bindCaseScript` 而不是直接 writeCaseScript：这样才会**带上 oracle 断言**、
 * 记录 `case_script_bindings`（版本联动的基础），并且未映射步骤/空断言会被如实拦下。
 */
async function bindHypiumScripts(
  lib: RepoLib & { description: string },
  packageName: string,
  created: Array<{ id: number; caseNo: string; name: string; steps: string[] }>,
): Promise<number> {
  if (created.length === 0) return 0;
  void packageName;
  let bound = 0;
  for (const c of created) {
    try {
      const r = await bindCaseScript(c.id);
      if (r.ok) bound++;
      else console.warn(`[hypium] ${c.caseNo} 未绑定：${r.reason}`);
    } catch (e) {
      // 待审批不是失败：autoApprove 关闭时该用例的脚本生成已入队，批准后重试本任务即放行
      if (e instanceof ApprovalPendingError) {
        console.warn(`[hypium] ${c.caseNo} 脚本生成待人工审批（#${e.approvalId}）：批准后重试本任务即放行`);
      } else {
        console.warn(`[hypium] 绑定脚本失败 ${c.caseNo}:`, (e as Error).message);
      }
    }
  }
  void lib;
  return bound;
}

// ---------- dry-run 闭环（execution as ground truth） ----------

/** 依据 dry-run 真机失败证据重写用例：保持测试意图，只改在真机上跑不通的步骤，并重新绑定脚本 + 记新版本。 */
async function repairFromDryRun(
  taskId: number,
  llm: LlmCall,
  lib: RepoLib & { description: string },
  packageName: string,
  brief: string,
  offenders: Array<{ id: number; caseNo: string; name: string }>,
): Promise<number> {
  const sys = `你是测试用例修复 Agent。下列用例已在鸿蒙设备/模拟器上真实执行，部分步骤执行失败。
${STEP_CONTRACT}
【硬性要求】
1. 依据每条失败步骤给出的【当时界面实际可见控件】重写步骤，禁止引用界面上不存在的控件；
2. 从可见控件推断不出等价操作时，删除该步骤，而不是臆造控件或跳转；
3. 保持原用例的测试意图与覆盖目标不变；
4. 验证类步骤的断言对象必须是真实会出现在界面或 hilog 中的文本。
只输出一个 JSON 数组，每项：{ caseNo, name, precondition, steps[], expected }，不要解释。`;
  let parsed: unknown = null;
  try {
    const { data } = await llmJson<unknown>(llm, { system: sys, user: brief, maxTokens: 4000, meta: { taskId, kind: 'repair_dry_run' } });
    parsed = data;
  } catch (e) {
    await traceTask(taskId, 'dry-run 回灌修订失败', (e as Error).message.slice(0, 200));
    return 0;
  }
  const rawArr = Array.isArray(parsed) ? parsed as Array<Record<string, unknown>> : [];
  const norm = normalizeDraftCases(rawArr);
  const byCaseNo = new Map<string, DraftCase>();
  rawArr.forEach((r, i) => {
    const no = String(r.caseNo ?? r.case_no ?? '').trim();
    if (no && norm[i]) byCaseNo.set(no, norm[i]);
  });

  const db = getDb();
  const t = now();
  const hlib = { name: lib.name, packageName: packageName || lib.name };
  let n = 0;
  for (const o of offenders) {
    const fix = byCaseNo.get(o.caseNo);
    if (!fix || fix.steps.length === 0 || fix.steps[0] === '步骤待细化') continue;
    const cur = await db.prepare('SELECT * FROM cases WHERE id = ?').get<Record<string, unknown>>(o.id);
    if (!cur) continue;
    const next = Number(cur.current_version ?? 1) + 1;
    const name = fix.name || String(cur.name ?? o.name);
    const precondition = fix.precondition || String(cur.precondition ?? '');
    const expected = fix.expected || String(cur.expected ?? '');
    const steps = fix.steps;
    const snapshot = {
      id: o.id, libraryId: cur.library_id, caseNo: o.caseNo, name, source: cur.source ?? 'AI 生成',
      precondition, steps, expected, status: cur.status ?? '待确认', scriptStatus: '已绑定',
      currentVersion: next, createdAt: cur.created_at, updatedAt: t,
    };
    await db.transaction(async () => {
      await db.prepare(`UPDATE cases SET name=?, precondition=?, steps=?, expected=?, current_version=?, script_status=?, updated_at=? WHERE id=?`)
        .run(name, precondition, JSON.stringify(steps), expected, next, '已绑定', t, o.id);
      await db.prepare(`INSERT INTO case_versions (case_id, version, snapshot, change_note, author, author_type, created_at)
        VALUES (?, ?, ?, ?, 'AI dry-run 回灌 Agent', 'ai', ?)`)
        .run(o.id, next, JSON.stringify(snapshot), `【dry-run 回灌】依据真机执行失败证据重写步骤（自 v${next - 1}），脚本已重新绑定。`, t);
    });
    try {
      // 重写后重新绑定（带 oracle、记录版本）；失败不影响用例修订本身
      const rb = await bindCaseScript(o.id);
      if (!rb.ok) console.warn(`[hypium] ${o.caseNo} 回灌后未绑定：${rb.reason}`);
    } catch { /* 绑脚本失败不影响用例修订 */ }
    void hlib;
    n++;
  }
  return n;
}

/**
 * 入库用例在设备上真跑一遍，把失败证据（含当时界面真实控件清单）回灌 LLM 重写。
 * harness 核心：执行器为真 —— 真机执行结果比任何 LLM 自审都硬。
 */
async function dryRunAndRepair(
  taskId: number,
  llm: LlmCall,
  lib: RepoLib & { description: string },
  created: Array<{ id: number; caseNo: string; name: string; steps: string[] }>,
  packageName: string,
  signal?: AbortSignal,
): Promise<{ ran: number; passed: number; repaired: number }> {
  const none = { ran: 0, passed: 0, repaired: 0 };
  if (getSetting('agent.dryRunEnabled', true) !== true || created.length === 0) return none;
  const maxCases = Math.max(1, Number(getSetting('agent.dryRunMaxCases', 5)) || 5);
  const perStep = Math.max(3000, Number(getSetting('agent.dryRunPerStepTimeoutMs', 15000)) || 15000);
  const streakStop = Math.max(1, Number(getSetting('agent.dryRunFailStreakStop', 2)) || 2);

  let serial = '';
  try {
    serial = (await listTargets())[0] ?? '';
  } catch { /* 无 hdc 或设备离线 */ }
  if (!serial) {
    await traceTask(taskId, 'dry-run 跳过', '未检测到在线设备（hdc list targets 为空），用例按生成结果入库');
    return none;
  }

  const batch = created.slice(0, maxCases);
  await getDb().prepare('UPDATE tasks SET progress = 85, updated_at = ? WHERE id = ?').run(now(), taskId);
  await traceTask(taskId, 'dry-run 开始', `设备 ${serial} · 对 ${batch.length}/${created.length} 条入库用例执行真机试跑`);

  type Item = { c: (typeof created)[number]; brief: string; passed: boolean };
  const results: Item[] = [];
  let passed = 0;
  for (const c of batch) {
    try {
      const r = await dryRunCase(c.caseNo, c.name, c.steps, serial, {
        launch: packageName || lib.name,
        perStepTimeoutMs: perStep,
        failStreakStop: streakStop,
        trace: { taskId, spanId: `${taskId}:dryrun-${Date.now()}-${Math.floor(Math.random() * 10000)}` },
        signal,
      });
      if (r.passed) passed++;
      results.push({ c, brief: r.failureBrief, passed: r.passed });
      await traceTask(taskId, r.passed ? `dry-run 通过 · ${c.caseNo}` : `dry-run 失败 · ${c.caseNo}`, r.logs.join('\n').slice(-1500));
    } catch (e) {
      results.push({ c, brief: '', passed: false });
      await traceTask(taskId, `dry-run 异常 · ${c.caseNo}`, (e as Error).message.slice(0, 200));
    }
  }

  const failedCases = results.filter((r) => !r.passed);
  const brief = mergeFailureBriefs(failedCases.map((r) => ({ caseNo: r.c.caseNo, name: r.c.name, brief: r.brief })));
  if (!brief) {
    await traceTask(taskId, 'dry-run 闭环完成', `${batch.length} 条试跑全部通过，无需回灌修订`);
    return { ran: batch.length, passed, repaired: 0 };
  }
  const repaired = await repairFromDryRun(taskId, llm, lib, packageName, brief, failedCases.map((r) => r.c));
  await traceTask(taskId, 'dry-run 闭环完成', `${batch.length} 条试跑：${passed} 条通过，${failedCases.length} 条失败，依据真机证据重写 ${repaired} 条（脚本已重新绑定）`);
  return { ran: batch.length, passed, repaired };
}

async function writeCases(task: TaskRow, lib: RepoLib & { description: string }, llm: LlmCall, signal?: AbortSignal): Promise<string> {
  // 确保仓库已下载到本地（真实代码上下文）
  const insp0 = inspectRepo(lib);
  if (!fs.existsSync(path.join(insp0.dir, '.git')) && lib.repo_url) {
    await withGitSignal(signal, () => pullRepo(lib));
    await traceTask(task.id, '拉取仓库', lib.repo_url);
  }
  const insp = inspectRepo(lib);
  await traceTask(task.id, '解析仓库工程', `bundleName=${insp.bundleName || '—'} · mainAbility=${insp.abilityName || 'EntryAbility'} · 页面=${insp.pages.join(', ') || '—'}`);

  // 定向目标：任务输入 → 命中页面文件（读真实源码）+ 命中遍历报告页（拿真实控件清单）
  const targets = pickTargetPages(task.input, insp.pages);
  let targetCode = '';
  for (const t of targets) {
    try {
      targetCode += `\n── 页面源码 ${t.file} ──\n${fs.readFileSync(path.join(insp.dir, 'entry', 'src', 'main', 'ets', 'pages', t.file), 'utf8').slice(0, 12000)}\n`;
    } catch { /* 忽略不可读文件 */ }
  }
  if (targetCode.length > 24000) targetCode = targetCode.slice(0, 24000) + '\n（源码过长已截断）';
  const exploreReport = latestExploreResult(lib.name);
  const terms = inputTerms(task.input);
  let hitExplorePages: ExploredPage[] = (exploreReport?.pages ?? [])
    .filter((pg) => terms.some((t) => normKey(pg.path.join('')).includes(t)))
    .slice(0, 3);
  // 关键词命中不了页面路径时（如中文功能描述 vs 英文页面名）→ 注入全部遍历页的紧凑清单，保证 AI 看得到真实控件
  let uiCtxScope = '命中目标页';
  if (hitExplorePages.length === 0 && (exploreReport?.pages.length ?? 0) > 0) {
    hitExplorePages = exploreReport!.pages.slice(0, 12);
    uiCtxScope = '全部遍历页（未命中具体页，供对照真实控件）';
  }
  const uiCtx = hitExplorePages.length > 0
    ? `【真机遍历对照数据 · ${uiCtxScope}】（最近一次真机遍历的真实 dump；步骤引用的控件文本必须来自这里或页面源码；scrolls>0 表示内容超一屏、预期证据可能要滑动后才可见）：
${JSON.stringify(hitExplorePages.map((pg) => ({ path: pg.path.join(' → '), controls: pg.controls.map((c) => (c.text || c.desc).trim()).filter(Boolean), scrolls: pg.scrolls ?? 0 })))}`
    : '';

  if (targets.length > 0) {
    await traceTask(task.id, '定位目标页面', `${targets.map((t) => t.file).join('、')}（按任务输入关键词命中，已读取真实源码）`);
  } else {
    await traceTask(task.id, '定向范围', `任务输入未命中具体页面文件，按通用工程结构设计（页面清单：${insp.pages.join(', ') || '—'}）`);
  }
  if (hitExplorePages.length > 0) {
    await traceTask(task.id, '关联真机遍历数据', `命中 ${hitExplorePages.length} 个遍历页，真实控件清单已注入上下文`);
  }

  const repoContext = insp.bundleName || insp.pages.length > 0
    ? `已下载仓库目录：${insp.dir}
bundleName：${insp.bundleName || '（未解析到，尝试 AppScope/app.json5）'}
mainAbility：${insp.abilityName || '（未解析到，默认 EntryAbility）'}
全部页面文件：${insp.pages.join(', ') || '（未找到 entry/src/main/ets/pages）'}
${targets.length > 0 ? `\n定向命中的目标页面源码：\n${targetCode}` : `\n入口页代码（截取前 8000 字符）：\n${insp.entryDemo || '（无）'}`}
${uiCtx}`
    : '仓库未下载或未解析到工程结构，请基于库简介合理设计通用用例。';

  const sceneCtx = `三方库：${lib.name}
库版本：${lib.current_version}
库简介：${lib.description}
用户指定的测试目标：${task.input || '（未指定，请围绕工程核心功能面设计）'}
${repoContext}`;

  const tpl = await promptBundle('用例生成', CASE_GEN_FALLBACK);
  const directedAddendum = `

【定向用例设计模式】
1. 聚焦「用户指定的测试目标」深挖，不要发散到无关页面；目标未指明时围绕给定代码中最核心的功能面展开并说明选择理由；
2. 先枚举目标页面的全部可交互元素（源码中 ForEach/循环生成的按钮列表要逐项展开，对照真机遍历对照数据核对真实控件文本），再设计场景——严禁只挑前几个按钮；
3. 对目标做场景矩阵拆解后取 4-12 条：正向主流程 / 边界值 / 异常输入与状态（null/空串/非法值/超大数据）/ 交互组合 / 连续重复操作；
4. 页面内容超过一屏（scrolls>0 或源码含可滚动容器）时：涉及回调输出、日志区、动画状态等预期证据的用例，操作步骤必须包含「向上滑动查看输出区域」，预期结果写明滑动后应看到的证据内容（如回调 JSON 字段、日志文本）；
5. 预期结果写具体证据：动画名 / 控件文本 / 回调 JSON 字段 / hilog 日志内容，禁止空泛描述。`;
  const sys = `${tpl.content}${tpl.skill ? `\n\n【绑定技能】\n${tpl.skill}` : ''}${directedAddendum}${STEP_CONTRACT}${EVIDENCE_RULE}`;
  const user = `${sceneCtx}
历史教训（生成时务必规避）：
${loadLessons(lib.name).map((l, i) => `${i + 1}. ${l}`).join('\n') || '（暂无）'}`;
  // LLM 解析失败重试：同要求重试（仅强化「只输出 JSON」指令），不降级用例数量
  const sysStrict = `${sys}\n\n严格只输出一个 JSON 数组（首字符必须是 [），不要围栏、不要解释、不要多余字段。`;
  let parsed: unknown = null;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
    try {
      const { data, text, provider, model } = await llmJson<unknown>(llm, attempt === 0
        ? { system: sys, user, maxTokens: 6000, meta: spanMeta(task, 'write_cases') }
        : { system: sysStrict, user, maxTokens: 6000, meta: spanMeta(task, 'write_cases') });
      await traceTask(task.id, `AI 返回（${text.length} 字符 · ${provider}/${model}）`, text.slice(0, 600));
      parsed = data;
    } catch (e) {
      lastErr = e;
    }
  }
  if (!parsed) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  await getDb().prepare('UPDATE tasks SET progress = 35, updated_at = ? WHERE id = ?').run(now(), task.id);

  let rows = normalizeDraftCases(parsed);
  if (rows.length === 0) throw new Error('AI 未返回有效用例（JSON 解析失败）');
  await traceTask(task.id, '草稿解析完成', `${rows.length} 条草稿，进入自审进化循环`);

  // 自审进化：按「真实可操作 / 逻辑合理 / 预期明确清晰」修订，教训沉淀 agent-memory
  const reviewed = await reviewAndRefine(task.id, llm, lib.name, rows, sceneCtx);
  rows = reviewed.cases;
  if (rows.length === 0) throw new Error('自审后无有效用例');
  await getDb().prepare('UPDATE tasks SET progress = 70, updated_at = ? WHERE id = ?').run(now(), task.id);

  // 入库（来源=AI 生成）+ 同步绑定 Hypium(Python) 脚本
  const created = await insertDraftCases(lib.id, rows, reviewed.fixedRounds > 0 ? `AI 生成（经 ${reviewed.fixedRounds} 轮自审修订）` : 'AI 生成初始创建');
  const bound = await bindHypiumScripts(lib, insp.bundleName || '', created);
  await traceTask(task.id, '写入用例库', `生成 ${rows.length} 条（自审修订 ${reviewed.fixedRounds} 轮），入库 ${created.length} 条，绑定 Python 脚本 ${bound} 条（V1，状态：待确认）`);
  return `AI 已生成 ${rows.length} 条用例${reviewed.fixedRounds > 0 ? `（自审自动修订 ${reviewed.fixedRounds} 轮）` : ''}，入库 ${created.length} 条并绑定 Hypium 脚本 ${bound} 条（V1）。`;
}

/**
 * 真机遍历生成用例（explore_cases）：真机 BFS 遍历 → 遍历数据交给「用例生成 Agent」（Prompt 管理 content+skill）
 * 设计用例 → 自审进化循环修订 → 入库（来源=AI 生成）→ 同步产出遍历报告与 Hypium 工程。
 */
async function exploreCases(task: TaskRow, lib: RepoLib & { description: string }, llm: LlmCall, signal?: AbortSignal): Promise<string> {
  const db = getDb();
  // 1. 设备与启动入口
  const online = await db.prepare(`SELECT serial FROM devices WHERE status = 'online' ORDER BY id LIMIT 1`).get<{ serial: string }>();
  const serial = online?.serial ?? '';
  if (!serial) throw new Error('没有在线真机，请先在设备管理页「识别设备」连接真机');
  if (!(await ensureDeviceOnline(serial))) throw new Error(`设备 ${serial} 不在线`);
  const libFull = await db.prepare('SELECT package_name, main_ability FROM libraries WHERE id = ?').get<{ package_name: string; main_ability: string }>(lib.id);
  let launchAbility = '';
  let pkg = String(libFull?.package_name ?? '').trim();
  let ability = String(libFull?.main_ability ?? '').trim();
  // 包名缺失时先自动识别再启动。
  // 旧逻辑直接退化用库名当 bundle（如 "json-schema"），aa start 必然失败 → 设备停在桌面 →
  // 遍历把 launcher 当目标应用，最后返回 0 页 0 控件。真机上就是这么踩的。
  if (!pkg) {
    const candidates = await guessBundleFor(serial, lib.name);
    if (candidates.length === 1) {
      pkg = candidates[0].bundleName;
      ability = ability || candidates[0].mainAbility;
      await db.prepare('UPDATE libraries SET package_name = ?, main_ability = ?, updated_at = ? WHERE id = ?')
        .run(pkg, ability, now(), lib.id);
      await traceTask(task.id, '自动识别包名', `${lib.name} → ${pkg}${ability ? `（入口 ${ability}）` : ''}，已回写库管理`);
    } else if (candidates.length > 1) {
      throw new Error(`库「${lib.name}」未填包名，设备上按库名匹配到多个应用：${candidates.map((c) => c.bundleName).join(' / ')}。请到「库管理」选定包名后重试`);
    } else {
      throw new Error(`库「${lib.name}」未填包名，且设备上按库名匹配不到已安装应用。请到「库管理」填写包名（可点「识别包名」），或确认对应 demo 已安装到设备`);
    }
  }
  if (pkg) launchAbility = ability && !ability.includes('.') ? `${pkg}/${ability}` : pkg;
  if (!launchAbility) {
    try {
      const map = JSON.parse(String(getSetting('device.appAbilities', '{}') || '{}')) as Record<string, string>;
      launchAbility = map[lib.name] ?? '';
    } catch { /* 忽略 */ }
  }
  if (!launchAbility) launchAbility = lib.name;
  const bundle = pkg.split('/')[0] || launchAbility.split('/')[0] || lib.name;
  await traceTask(task.id, '真机遍历开始', `设备 ${serial} · bundle=${bundle} · 入口=${launchAbility} · 参数读系统配置 explore.*`);

  // 2. 真机 BFS 遍历（含双向滚动探索、状态栏过滤）
  const result = await exploreApp(serial, bundle, { launchAbility, trace: spanMeta(task, 'explore_app'), signal });
  // 遍历可能被取消中途收手：partial 结果不再送往生成/入库，直接让上层走取消收尾
  if (signal?.aborted) throw new Error('任务已取消（真机遍历中断）');
  saveExploreReport(lib.name, result);
  await refreshPackageInfo(lib);
  await getDb().prepare('UPDATE tasks SET progress = 40, updated_at = ? WHERE id = ?').run(now(), task.id);
  await traceTask(task.id, '遍历完成', `${result.pages.length} 个页面 · 去重页 ${result.visitedCount} · 耗时 ${Math.round(result.durationMs / 1000)}s\n报告已存 workspace/explore/${lib.name}/`);
  // 硬性异常必须显式上报：否则「0 个页面」会被当成"这个 demo 没什么可测的"
  if (result.warnings?.length) {
    await traceTask(task.id, '遍历告警（结果可能不可信）', result.warnings.join('\n'));
  }
  // 真机操作序列摘要（最近 100 条；完整轨迹随报告文件留存，可在任务卡片「操作日志」查看）
  if (result.ops?.length) {
    const digest = result.ops.slice(-100).map((o) => `${o.at} ${o.action}${o.detail ? ` · ${o.detail}` : ''}`).join('\n');
    await traceTask(task.id, `真机操作序列（共 ${result.ops.length} 条，显示最近 100 条）`, digest);
  }

  // 3. 遍历数据 → 分片生成（map-reduce：每片独立调用，输出永不超限；单片失败只重试该片，不全局降级）
  //
  // 关键改进：区分「可交互控件」与「纯展示文本」，并带上控件类别。
  // 旧版把所有文本混成一个数组喂给模型，模型看不出哪个能点、哪个是输入框/下拉框，
  // 于是只能写出"点击「某文本」"这一种步骤 —— 输入/下拉/开关类控件永远进不了用例。
  const pagesCompact = result.pages.map((p) => {
    const actionable = p.controls.filter((c) => c.clickable || c.longClickable || c.checkable);
    const displays = p.controls.filter((c) => !(c.clickable || c.longClickable || c.checkable));
    // 控件标签：无文本控件用 `#节点ID` 兜底 —— 这样图标按钮**可以被用例引用**，
    // 也才能通过后面的控件引用校验（旧版根本没有它们，用例不可能覆盖到）
    const label = (c: (typeof p.controls)[number]): string =>
      (c.text || c.desc).trim() || (c.id ? `#${c.id}` : `[${c.kind}]`);
    return {
      path: p.path.join(' → '),
      // controls 保持"原文标签清单"语义：guardrail（validateDraftsAgainstPages）按它校验引用真实性
      controls: [...actionable, ...displays].map(label).filter(Boolean).slice(0, 50),
      // actions 供模型判断"这个控件该怎么操作"，避免一律写成点击
      actions: actionable.map((c) => `${c.kind}:${label(c)}${c.checked ? '(当前已选中)' : ''}`).slice(0, 30),
      // 纯展示文本：预期结果的可观察证据来源（控件文本/日志区文本）
      texts: displays.map(label).filter(Boolean).slice(0, 20),
      swipes: p.swipes,
      scrolls: p.scrolls ?? 0,
      animation: Boolean(p.animation),
    };
  });
  const pagesByPath = new Map(pagesCompact.map((p) => [p.path, p]));
  const sceneCtx = `三方库：${lib.name}（${lib.current_version}）
库简介：${lib.description}`;
  const exploreAddendum = `

【真机遍历数据驱动补充规则】
1. 只能基于本批【真机遍历数据】中出现的页面与控件设计用例；步骤引用的按钮/文本必须原样出现在对应页面的 controls 清单中；
   注意 actions 字段给出了每个可交互控件的类别（button/input/dropdown/checkbox/switch），请据此选择正确的交互动词：
   输入框用「输入…」、下拉/选择器用「点击」后选择、开关/复选框用「点击」并验证状态切换，不要一律写成点击；
2. 每个遍历到的页面至少 1 条正向用例（按 path 导航路径进入）；controls 数量多或 scrolls>0 的页面说明内容超一屏——涉及回调输出/日志区/动画状态的预期证据，步骤必须包含「上滑」后「验证「输出区域文本」」，预期写明滑动后应看到的证据；
3. 预期结果写明具体控件文本与动画表现（越界动画页注明"滑动后完整可见"），可结合 hilog 日志断言；
4. 来源固定为 AI 生成；每条用例必须带 pagePath 字段（值 = 该用例所属页面的 path 原文）。`;

  const tpl = await promptBundle('用例生成', CASE_GEN_FALLBACK);
  const sys = `${tpl.content}${tpl.skill ? `\n\n【绑定技能】\n${tpl.skill}` : ''}${exploreAddendum}${STEP_CONTRACT}${EVIDENCE_RULE}`;

  // 分片：agent.genPagesPerShard（默认 2 页/片）；每页配额按丰富度分配（富页面 2 条，普通 1 条）
  const shardSize = Math.max(1, Math.min(6, Number(getSetting('agent.genPagesPerShard', 2)) || 2));
  const shards: Array<typeof pagesCompact> = [];
  for (let i = 0; i < pagesCompact.length; i += shardSize) shards.push(pagesCompact.slice(i, i + shardSize));

  const lessonsText = loadLessons(lib.name).map((l, i) => `${i + 1}. ${l}`).join('\n') || '（暂无）';
  const allRows: DraftCase[] = [];
  let shardFail = 0;
  // 单片处理：一次 llmJson（内部含严格 JSON 指令 + 解析失败回灌修复），失败返回 fail
  const processShard = async (si: number): Promise<{ si: number; drafts: DraftCase[]; fail: string | null }> => {
    const shard = shards[si];
    const quota = shard.map((p) => (p.controls.length > 8 || p.scrolls > 0 ? 2 : 1));
    const quotaTotal = quota.reduce((a, b) => a + b, 0);
    const user = `${sceneCtx}
【真机遍历数据 · 本批第 ${si + 1}/${shards.length} 批，共 ${shard.length} 页】（真实 dump，唯一事实来源）：
${JSON.stringify(shard)}
任务要求：${task.input || '基于遍历数据为每个页面设计可执行用例，交互丰富的页面补边界/异常场景。'}
本批配额：共 ${quotaTotal} 条（${shard.map((p, i) => `${p.path} × ${quota[i]}`).join('；')}）。
每条用例必须带 pagePath 字段（值 = 所属页面的 path 原文）。
历史教训（生成时务必规避）：
${lessonsText}`;
    try {
      const { data, text, provider, model } = await llmJson<unknown>(llm, { system: sys, user, maxTokens: 6000, meta: spanMeta(task, 'explore_cases') });
      await traceTask(task.id, `AI 返回 · 第 ${si + 1}/${shards.length} 批（${text.length} 字符 · ${provider}/${model}）`, text.slice(0, 600));
      const drafts = normalizeDraftCases(data);
      // pagePath 归属兜底：模型漏填/写偏时按批次上下文修正（单页批直接归属；多页批按末段路径匹配）
      for (const d of drafts) {
        if (!d.pagePath || !pagesByPath.has(d.pagePath)) {
          const lastSeg = d.pagePath?.split(' → ').pop();
          const hit = shard.length === 1 ? shard[0] : shard.find((p) => (lastSeg ? p.path.endsWith(lastSeg) : false));
          if (hit) d.pagePath = hit.path;
        }
      }
      await getDb().prepare('UPDATE tasks SET progress = ?, updated_at = ? WHERE id = ?').run(40 + Math.round(((si + 1) / shards.length) * 25), now(), task.id);
      return { si, drafts, fail: null };
    } catch (e) {
      return { si, drafts: [], fail: e instanceof Error ? e.message : String(e) };
    }
  };

  // 并发执行（限流 agent.genShardConcurrency，默认 3）
  const genConcurrency = Math.max(1, Math.min(4, Number(getSetting('agent.genShardConcurrency', 3)) || 3));
  const results: Array<{ si: number; drafts: DraftCase[]; fail: string | null }> = [];
  for (let i = 0; i < shards.length; i += genConcurrency) {
    const batch = Array.from({ length: Math.min(genConcurrency, shards.length - i) }, (_, k) => processShard(i + k));
    results.push(...(await Promise.all(batch)));
  }
  // 失败片自动补跑一轮（首次失败多为偶发解析问题，补跑命中率高）
  const failSis = results.filter((r) => r.fail).map((r) => r.si);
  if (failSis.length > 0) {
    await traceTask(task.id, '分片补跑', `${failSis.length}/${shards.length} 批首次失败，自动补跑一轮`);
    const retried = await Promise.all(failSis.map((si) => processShard(si)));
    for (const r of retried) {
      const idx = results.findIndex((x) => x.si === r.si);
      if (idx >= 0) results[idx] = r;
    }
  }
  for (const r of results) {
    if (r.fail) {
      shardFail++;
      await traceTask(task.id, `第 ${r.si + 1}/${shards.length} 批生成失败（补跑后仍失败）`, `${r.fail.slice(0, 200)}（跳过该批，不影响其他批次）`);
    } else {
      allRows.push(...r.drafts);
    }
  }
  if (allRows.length === 0) throw new Error(`分片生成全部失败（${shardFail}/${shards.length} 批）`);
  await traceTask(task.id, '草稿解析完成', `${shards.length} 批中成功 ${shards.length - shardFail} 批，共 ${allRows.length} 条草稿，进入确定性校验`);

  // 确定性校验（guardrail）：点击/输入类步骤的控件引用必须真实存在于该页遍历清单，先于 LLM 自审
  const verdict = validateDraftsAgainstPages(allRows, pagesByPath);
  let checked = verdict.kept;
  if (verdict.dropped.length > 0) {
    appendLessons(lib.name, verdict.dropped.map((d) => `用例「${d.name}」控件引用越界：${d.reason}`));
    await traceTask(task.id, '确定性校验', `保留 ${verdict.kept.length} 条，${verdict.dropped.length} 条控件引用不在遍历清单，进入定向修复：\n${verdict.dropped.map((d) => `· ${d.name}：${d.reason}`).join('\n').slice(0, 800)}`);
    const repaired = await repairDrafts(task.id, llm, verdict.dropped, pagesByPath);
    checked = [...verdict.kept, ...repaired.kept];
    if (repaired.dropped.length > 0) {
      await traceTask(task.id, '修复后仍不合格（丢弃）', `${repaired.dropped.length} 条：\n${repaired.dropped.map((d) => `· ${d.name}`).join('\n').slice(0, 400)}`);
    }
  }
  if (checked.length === 0) throw new Error('确定性校验后无有效用例（控件引用均不在遍历清单且修复失败）');

  // 4. 自审进化循环（增量合并，不丢用例）
  const reviewed = await reviewAndRefine(task.id, llm, lib.name, checked, sceneCtx);
  const rows = reviewed.cases;
  if (rows.length === 0) throw new Error('自审后无有效用例');
  await getDb().prepare('UPDATE tasks SET progress = 80, updated_at = ? WHERE id = ?').run(now(), task.id);

  // 5. 入库（来源=AI 生成，上限按页配额动态计算）+ 绑定 Python 脚本
  const pageQuotaCap = Math.max(Number(getSetting('agent.maxCasesPerTask', 20)) || 20, result.pages.length * 2);
  const created = await insertDraftCases(lib.id, rows, `真机遍历 + 用例生成 Agent（分片生成，自审修订 ${reviewed.fixedRounds} 轮）`, pageQuotaCap);
  const bound = await bindHypiumScripts(lib, bundle, created);
  await traceTask(task.id, '写入用例库', `入库 ${created.length} 条（上限按页配额=${pageQuotaCap}），绑定 Hypium 脚本 ${bound} 条（V1，状态：待确认，来源=AI 生成）`);

  // 6. dry-run 闭环：真机/模拟器试跑 → 失败证据回灌重写（执行器为真）
  let dr = { ran: 0, passed: 0, repaired: 0 };
  try {
    dr = await dryRunAndRepair(task.id, llm, lib, created, bundle, signal);
  } catch (e) {
    await traceTask(task.id, 'dry-run 闭环异常', `${(e as Error).message.slice(0, 200)}（用例已按生成结果入库，不受影响）`);
  }
  const drText = dr.ran > 0 ? `；dry-run 试跑 ${dr.ran} 条（通过 ${dr.passed}），回灌重写 ${dr.repaired} 条` : '';
  return `真机遍历 ${result.pages.length} 页 → 分片生成 ${shards.length} 批（成功 ${shards.length - shardFail}），确定性校验+修复后 ${checked.length} 条，AI 自审修订 ${reviewed.fixedRounds} 轮，入库 ${created.length} 条并绑定 Python 脚本 ${bound} 条${drText}。工程：${hypiumProjectDir(lib.name)}`;
}

const CASE_OPT_FALLBACK = `你是鸿蒙三方库测试用例优化 Agent。在保持原用例测试意图与覆盖目标不变的前提下提升质量：
1. 真实可操作——步骤引用的控件必须来自给定上下文，删除或修正臆造的按钮与跳转；
2. 逻辑合理——补全前置条件，理顺操作顺序，拆分过长组合步骤，去除重复；
3. 预期结果明确清晰——具体到控件文本/动画名/回调 JSON 字段/hilog 日志，禁止空泛描述；超一屏内容补「向上滑动查看输出区域」步骤。
只输出 JSON：{ name, precondition, steps[], expected }。`;

/**
 * 单条用例 AI 优化：用例优化 Agent（Prompt 管理 content+skill）重写 → 版本 +1，
 * changeNote 以【AI优化】前缀落库（前端蓝色徽标标识）。
 */
export async function optimizeCaseById(
  caseId: number,
  llm: LlmCall,
): Promise<{ caseNo: string; name: string; version: number; addedCases?: string[]; rejectedAdditions?: string[] }> {
  const db = getDb();
  const c = await db.prepare(
    `SELECT c.*, l.name AS library_name, l.description AS library_desc, l.package_name
     FROM cases c JOIN libraries l ON l.id = c.library_id WHERE c.id = ?`,
  ).get<{ id: number; library_id: number; case_no: string; name: string; precondition: string; steps: string; expected: string; current_version: number; library_name: string; library_desc: string; package_name: string }>(caseId);
  if (!c) throw Object.assign(new Error('用例不存在'), { statusCode: 404 });

  // 用例溯源：从最新版本快照读取 pagePath（生成时记录），据此定向注入「所属页面」的控件清单
  let pagePath = '';
  try {
    const ver = await db.prepare('SELECT snapshot FROM case_versions WHERE case_id = ? AND version = ?')
      .get<{ snapshot: string }>(c.id, c.current_version);
    pagePath = String((JSON.parse(ver?.snapshot ?? '{}') as { pagePath?: string }).pagePath ?? '');
  } catch { /* 快照缺失/损坏时不影响优化 */ }

  // 真机对照数据：有 pagePath 时只注入所属页面（定向），否则回退前 10 页紧凑清单
  const report = latestExploreResult(c.library_name);
  let uiCtx = '';
  if (report && report.pages.length > 0) {
    const allPages = report.pages.map((pg) => ({
      path: pg.path.join(' → '),
      controls: pg.controls.map((x) => (x.text || x.desc).trim()).filter(Boolean).slice(0, 30),
      scrolls: pg.scrolls ?? 0,
    }));
    const own = pagePath ? allPages.find((p) => p.path === pagePath) : undefined;
    uiCtx = own
      ? `【真机遍历对照数据 · 本用例所属页面】（pagePath=${own.path}；步骤只能引用这里出现的控件文本）：\n${JSON.stringify(own)}`
      : `【真机遍历对照数据】（真实 dump 控件清单，步骤只能引用这里出现的控件文本）：\n${JSON.stringify(allPages.slice(0, 10))}`;
  }

  // P6 补缺：把「本库覆盖矩阵里还没覆盖的接口」一并给 Agent，允许它**新增**用例（不只是改写）
  const uncovered = await db.prepare(
    `SELECT s.name, s.kind, m.status, m.status_reason FROM coverage_matrix m
     JOIN api_symbols s ON s.id = m.symbol_id
     WHERE m.library_id = ? AND m.status <> 'covered' ORDER BY m.status, s.id LIMIT 20`,
  ).all<{ name: string; kind: string; status: string; status_reason: string }>(c.library_id);
  const gapCtx = uncovered.length > 0
    ? `\n【本库尚未覆盖的接口（如能补充用例请在 additions 里给出，最多 3 条；不要重复已有用例）】\n${uncovered.map((u) => `- ${u.name}（${u.kind}，${u.status}）：${u.status_reason.slice(0, 80)}`).join('\n')}`
    : '';

  // P9：优化阶段注入经验（oracle_recipe + demo_patch + human_verdict），并把注入清单写进场景上下文
  const inject = injectForStage('case_optimize', { library: c.library_name });
  const knowledgeCtx = inject.text ? `\n${inject.text}` : '';

  const sceneCtx = `三方库：${c.library_name}（bundle=${c.package_name || '—'}）库简介：${c.library_desc ?? ''}
${uiCtx}
待优化用例 ${c.case_no}${pagePath ? `（所属页面：${pagePath}）` : ''}：
名称：${c.name}
前置条件：${c.precondition}
步骤：${JSON.stringify(JSON.parse(c.steps || '[]'))}
预期结果：${c.expected}
${gapCtx}${knowledgeCtx}`;

  const tpl = await promptBundle('用例优化', CASE_OPT_FALLBACK);
  const sys = `${tpl.content}${tpl.skill ? `\n\n【绑定技能】\n${tpl.skill}` : ''}${STEP_CONTRACT}${EVIDENCE_RULE}${ORACLE_RULE}`;
  let parsed: unknown = null;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2 && !parsed; attempt++) {
    try {
      const { data } = await llmJson<unknown>(llm, attempt === 0
        ? { system: sys, user: sceneCtx, maxTokens: 3000, meta: spanMeta(c, 'optimize_case') }
        : { system: `${sys}\n\n严格只输出一个 JSON 对象（首字符必须是 {），不要围栏、不要解释。`, user: sceneCtx, maxTokens: 3000, meta: spanMeta(c, 'optimize_case') });
      parsed = data;
    } catch (e) { lastErr = e; }
  }
  if (!parsed) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  const rows = normalizeDraftCases(parsed);
  if (rows.length === 0) throw new Error('AI 未返回有效优化结果');
  const r = rows[0];

  // 优化后自动重新生成 Hypium 脚本（先落盘，成功则置「已绑定」，失败保留「未绑定」待 to_script 补）
  let rebound = false;
  try {
    const rb = await bindCaseScript(c.id);
    rebound = rb.ok;
    if (!rb.ok) console.warn(`[hypium] 优化后未重绑 ${c.case_no}：${rb.reason}`);
  } catch (e) {
    console.warn(`[hypium] 优化后重绑脚本失败 ${c.case_no}:`, (e as Error).message);
  }

  const next = c.current_version + 1;
  const t = now();
  const snapshot = {
    id: c.id, libraryId: c.library_id, caseNo: c.case_no, name: r.name || c.name,
    source: 'AI 生成', precondition: r.precondition, steps: r.steps,
    expected: r.expected, pagePath, status: '待确认',
    scriptStatus: rebound ? '已绑定' : '未绑定',
    currentVersion: next, createdAt: t, updatedAt: t,
  };
  await db.transaction(async () => {
    await db.prepare(`UPDATE cases SET name=?, precondition=?, steps=?, expected=?, current_version=?, script_status=?, updated_at=? WHERE id=?`)
      .run(snapshot.name, snapshot.precondition, JSON.stringify(snapshot.steps), snapshot.expected, next, snapshot.scriptStatus, t, c.id);
    await db.prepare(`INSERT INTO case_versions (case_id, version, snapshot, change_note, author, author_type, created_at)
      VALUES (?, ?, ?, ?, 'AI 用例优化 Agent', 'ai', ?)`)
      .run(c.id, next, JSON.stringify(snapshot), `【AI优化】按用例优化 Agent 重写：步骤对齐真实控件、预期落到可验证证据${pagePath ? `（所属页面 ${pagePath}）` : ''}（自 v${c.current_version}）${rebound ? '，脚本已重新绑定' : ''}。`, t);
  });
  // 用例升版后，其他读同一绑定的视图要能看出"脚本基于旧版本"（这里重新绑定则状态已刷新）
  if (!rebound) await markBindingStaleOnCaseBump(c.id, next);
  // P6 补缺：Agent 可以针对"未覆盖接口"新增用例（不只是改写当前这条）。
  // 新增的用例同样过 oracle 硬门槛 —— 补缺不是放宽标准的理由。
  const additions = Array.isArray((parsed as { additions?: unknown }).additions)
    ? ((parsed as { additions: Array<{ name?: string; precondition?: string; steps?: string[]; expected?: string; oracles?: unknown; symbol?: string }> }).additions).slice(0, 3)
    : [];
  const addDrafts: DraftCase[] = [];
  const addRejected: string[] = [];
  for (const a of additions) {
    const steps = Array.isArray(a.steps) ? a.steps.map(String).filter(Boolean) : [];
    if (steps.length === 0) { addRejected.push(`「${String(a.name ?? '').slice(0, 24)}」步骤为空`); continue; }
    const problems = validateOracles(a.oracles);
    if (problems.length > 0) { addRejected.push(`「${String(a.name ?? '').slice(0, 24)}」oracle 不达标：${problems.map((p) => p.reason).join('；').slice(0, 100)}`); continue; }
    addDrafts.push({
      name: String(a.name ?? '补缺用例').slice(0, 120), source: 'AI 生成',
      precondition: String(a.precondition ?? ''), steps, expected: String(a.expected ?? ''),
      scenarioKind: 'happy', priority: 'P1', oracles: a.oracles as Oracle[],
    });
  }
  const added = addDrafts.length > 0
    ? await insertDraftCases(c.library_id, addDrafts, `P6 补缺（针对未覆盖接口，由优化 Agent 提出，共 ${uncovered.length} 个未覆盖项）`)
    : [];
  if (addRejected.length > 0) console.warn(`[autotest] 补缺用例被拒：${addRejected.join('；')}`);

  return {
    caseNo: c.case_no, name: snapshot.name, version: next,
    ...(added.length > 0 ? { addedCases: added.map((x) => x.caseNo) } : {}),
    ...(addRejected.length > 0 ? { rejectedAdditions: addRejected } : {}),
  } as { caseNo: string; name: string; version: number };
}

async function updateCases(task: TaskRow, lib: RepoLib & { current_version: string }, llm: LlmCall): Promise<string> {
  const db = getDb();
  const samples = await db.prepare(`SELECT case_no, name FROM cases WHERE library_id = ? ORDER BY id LIMIT 10`).all<{ case_no: string; name: string }>(lib.id);
  const changes = recentChanges(lib);
  const changeCtx = changes.length > 0
    ? `自上次同步以来的仓库变更文件（前 20）：\n${changes.slice(0, 20).join('\n')}`
    : '（未检测到仓库变更，按版本号变更更新）';
  const tplUpd = await promptBundle('用例更新', `你是鸿蒙三方库测试用例更新 Agent。
根据三方库版本变更，迭代更新给定用例，输出 JSON 数组，每项包含：
caseNo(原用例编号), name(新名称), expected(更新后的预期), changeNote(更新点说明)。
只输出 JSON。`);
  const sys = tplUpd.skill ? `${tplUpd.content}\n\n【绑定技能】\n${tplUpd.skill}` : tplUpd.content;
  const user = `三方库：${lib.name}（${lib.current_version}）
${changeCtx}
现有用例：${JSON.stringify(samples)}
任务要求：${task.input || '根据最新版本变更更新上述用例（版本自动递增）。'}`;
  // 与 write_cases 相同的健壮性：首次解析失败用「精简模式」重试一次
  const sysCompactUpd = `只输出一个 JSON 数组，不要任何解释、围栏或多余字段。4 条精简建议，每项仅：{ caseNo, reason, suggestedAction, newExpected }，文本简洁。`;
  let updates: Array<{ caseNo: string; name?: string; expected?: string; changeNote?: string }> | null = null;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2 && !updates; attempt++) {
    try {
      const { data, text, provider, model } = await llmJson<Array<{ caseNo: string; name?: string; expected?: string; changeNote?: string }>>(llm, attempt === 0
        ? { system: sys, user, meta: spanMeta(task, 'update_cases') }
        : { system: sysCompactUpd, user: `三方库：${lib.name}（${lib.current_version}）\n${changeCtx}\n现有用例：${JSON.stringify(samples)}`, meta: spanMeta(task, 'update_cases') });
      await traceTask(task.id, `AI 返回（${text.length} 字符 · ${provider}/${model}）`, text.slice(0, 600));
      updates = data;
    } catch (e) {
      lastErr = e;
    }
  }
  if (!updates) throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  await getDb().prepare('UPDATE tasks SET progress = 40, updated_at = ? WHERE id = ?').run(now(), task.id);
  const t = now();
  let updated = 0;
  await db.transaction(async () => {
    for (const u of (Array.isArray(updates) ? updates : [])) {
      const row = await db.prepare('SELECT * FROM cases WHERE case_no = ? AND library_id = ?').get<{ id: number; current_version: number; name: string; expected: string; steps: string }>(u.caseNo, lib.id);
      if (!row) continue;
      const next = row.current_version + 1;
      const snapshot = {
        id: row.id, libraryId: lib.id, caseNo: u.caseNo, name: u.name ?? row.name,
        source: '问题单跟踪', precondition: '', steps: JSON.parse(row.steps),
        expected: u.expected ?? row.expected, status: '待确认', scriptStatus: '未绑定',
        currentVersion: next, createdAt: t, updatedAt: t,
      };
      await db.prepare(`UPDATE cases SET name=?, expected=?, current_version=?, updated_at=? WHERE id=?`).run(snapshot.name, snapshot.expected, next, t, row.id);
      await db.prepare(`INSERT INTO case_versions (case_id, version, snapshot, change_note, author, author_type, created_at)
        VALUES (?, ?, ?, ?, 'AI 用例更新 Agent', 'ai', ?)`).run(row.id, next, JSON.stringify(snapshot), u.changeNote ?? 'AI 自动更新：版本自动递增。', t);
      updated++;
    }
  });
  await traceTask(task.id, '写入用例库', `更新 ${updated} 条用例（版本自动递增）`);
  return `AI 已更新 ${updated} 条用例（版本自动递增，时间线完整）。`;
}

/**
 * P4：矩阵驱动用例生成。
 *
 * 与 explore_cases 的本质区别：**生成什么由覆盖矩阵 + 适用性规则决定，不由 LLM 自由发挥**。
 * LLM 只负责把每条计划写成具体可执行、带断言意图的用例；"该不该有这条、该有几条"
 * 已经由 casePlan 的纯函数算好了（那里可离线核对）。
 *
 * 顺带把开源闭环做上：生成后重建覆盖矩阵，任务轨迹里给出覆盖率的前后对比 ——
 * 否则"生成了 20 条用例"和"覆盖了多少接口"之间没有可见的联系。
 */
async function matrixCases(task: TaskRow, lib: RepoLib & { description: string }, llm: LlmCall): Promise<string> {
  const db = getDb();
  // P10：把本次实际生效的 agent 绑定写进轨迹（可追溯"这条用例是哪个 agent 生成的"）
  const binding = await resolveBinding('case_draft', lib.id);
  await traceTask(task.id, '生效的 Agent 绑定', bindingTraceLine(binding));
  await traceTask(task.id, '读取覆盖矩阵与适用性', `库 ${lib.name}`);
  const plan = await planLibraryCases(lib.id, {
    maxTriggersPerSymbol: Number(getSetting('explore.matrixMaxTriggers', 3)) || 3,
    maxCasesPerSymbol: Number(getSetting('explore.matrixMaxCasesPerSymbol', 12)) || 12,
  });
  const budget = Math.max(1, Number(getSetting('agent.maxCasesPerTask', 20)) || 20);
  const sampled = samplePlan(plan.plans, budget);
  await traceTask(task.id, '数量报告（可解释）', [
    `导出符号 ${plan.summary.symbols} 个 → 计划 ${plan.summary.planned} 条`,
    `场景分布：${Object.entries(plan.summary.byScenario).map(([k, v]) => `${k} ${v}`).join(' · ')}`,
    `优先级：${Object.entries(plan.summary.byPriority).map(([k, v]) => `${k} ${v}`).join(' · ')}`,
    sampled.report,
    plan.summary.skippedSymbols.length > 0 ? `不可测被跳过 ${plan.summary.skippedSymbols.length} 个符号（类型/废弃）` : '',
  ].filter(Boolean).join('\n'));
  if (sampled.selected.length === 0) return '没有可生成的用例计划（所有符号都被判定为不可测）。';

  // 按符号分片调用：每片独立、单片失败只重试该片，避免一次超长调用被截断
  const bySymbol = new Map<number, typeof sampled.selected>();
  for (const c of sampled.selected) {
    const list = bySymbol.get(c.symbolId) ?? [];
    list.push(c);
    bySymbol.set(c.symbolId, list);
  }
  const shards = [...bySymbol.entries()];
  await traceTask(task.id, '开始生成', `${shards.length} 个符号 · ${sampled.selected.length} 条用例`);

  // P9：注入该库的经验（设计 §7.5：生成阶段注入 oracle_recipe + demo_patch，预算 1500 字）。
  // 注入清单必须进轨迹 —— 否则"为什么这次生成得好/不好"无从追溯。
  const inject = injectForStage('case_draft', { library: lib.name });
  if (inject.picked.length > 0) {
    await traceTask(task.id, '注入了知识条目', inject.picked.map((p) => `· ${p.title}（${p.why}）`).join('\n')
      + (inject.truncated > 0 ? `\n（因预算截断 ${inject.truncated} 条）` : ''));
  }

  const drafts: DraftCase[] = [];
  const failures: string[] = [];
  await generateDraftsForPlan(task, llm, sampled.selected, inject.text, drafts, failures);
  if (failures.length > 0) await traceTask(task.id, '生成中的问题', failures.slice(0, 20).join('\n'));

  const before = await buildCoverageMatrix(lib.id);
  const created = await insertDraftCases(lib.id, drafts, `P4 矩阵驱动生成（库版本 ${plan.version}）`, budget);
  await db.prepare('UPDATE tasks SET progress = 70, updated_at = ? WHERE id = ?').run(now(), task.id);
  const after = await buildCoverageMatrix(lib.id);
  await traceTask(task.id, '覆盖率变化（生成前 → 生成后）', [
    `接口覆盖率 ${before.summary.apiCoverage}% → ${after.summary.apiCoverage}%`,
    `已覆盖 ${before.summary.covered} → ${after.summary.covered} · 部分覆盖 ${before.summary.partial} → ${after.summary.partial}`,
    `未覆盖 ${before.summary.notCovered} → ${after.summary.notCovered}`,
  ].join('\n'));
  return [
    `矩阵驱动生成完成：入库 ${created.length} 条用例（计划 ${sampled.selected.length} 条，其中 ${sampled.skipped.length} 条因预算未生成）`,
    `接口覆盖率 ${before.summary.apiCoverage}% → ${after.summary.apiCoverage}%`,
    failures.length > 0 ? `有 ${failures.length} 个符号/条目未成功（见轨迹"生成中的问题"）` : '',
  ].filter(Boolean).join('；');
}

/**
 * 按用例计划逐符号生成草稿（矩阵驱动生成与 P11 整合任务的"补缺口"共用同一段逻辑）。
 *
 * 抽出来的原因：两个任务都要"给定一批已算好的计划 → 调 LLM 写成用例 → 过 oracle 硬门禁"，
 * 抄一份就会出现"两处门禁不一致"的风险 —— 那等于给假通过留后门。
 */
async function generateDraftsForPlan(
  task: TaskRow,
  llm: LlmCall,
  plans: Array<{ symbolId: number; symbolName: string; symbolKind: string; priority: string; scenario: string; title: string; purpose: string; because: string; inputPlan: string; assertionPlan: string; triggerPage: string; triggerControl: string; needsPatchHint: string }>,
  injectText: string,
  drafts: DraftCase[],
  failures: string[],
): Promise<void> {
  const bySymbol = new Map<number, typeof plans>();
  for (const c of plans) {
    const list = bySymbol.get(c.symbolId) ?? [];
    list.push(c);
    bySymbol.set(c.symbolId, list);
  }
  for (const [symbolId, cases] of bySymbol) {
    const first = cases[0];
    const symName = first.symbolName;
    try {
      const res = await llmJson<{ cases?: Array<{ name?: string; precondition?: string; steps?: string[]; expected?: string }> }>(
        llm,
        {
          system: MATRIX_CASE_SYSTEM,
          user: `【本次要覆盖的接口】\n${symName}（${first.symbolKind}）\n` +
            `【已算好的用例计划（逐条写出来，不要增删维度）】\n` +
            cases.map((c, i) => `${i + 1}. [${c.priority}/${c.scenario}] ${c.title}\n   目的：${c.purpose}\n   依据：${c.because}\n   输入设计：${c.inputPlan}\n   断言要点：${c.assertionPlan}\n   触发入口：${c.triggerPage || '（demo 中无现成入口）'}${c.triggerControl ? ` · 控件「${c.triggerControl}」` : ''}\n   可测性初判：${c.needsPatchHint}`).join('\n')
            + (injectText ? `\n\n${injectText}` : ''),
          meta: { taskId: task.id, spanId: `matrix_cases:${symName}`, kind: 'matrix_cases' },
        },
      );
      const rows = Array.isArray(res.data?.cases) ? res.data.cases : [];
      if (rows.length === 0) { failures.push(`${symName}：模型未返回用例`); continue; }
      rows.slice(0, cases.length).forEach((r: { name?: string; precondition?: string; steps?: string[]; expected?: string; oracles?: unknown }, i: number) => {
        const planRow = cases[Math.min(i, cases.length - 1)];
        const steps = Array.isArray(r.steps) ? r.steps.map(String).filter(Boolean) : [];
        if (steps.length === 0) { failures.push(`${symName}#${i + 1}：步骤为空，已丢弃（不做假用例）`); return; }
        // ★ P6 硬门槛：没有可机器校验的 oracle 就不允许入库。
        // 放行一条"断言为空"的用例，等于把"没测"变成"测过了" —— 这正是假通过（R12）。
        const oracleProblems = validateOracles(r.oracles);
        if (oracleProblems.length > 0) {
          failures.push(`${symName}#${i + 1}「${String(r.name ?? planRow.title).slice(0, 30)}」：因 oracle 不达标未入库 —— ${oracleProblems.map((p) => p.reason).join('；').slice(0, 160)}`);
          return;
        }
        drafts.push({
          name: String(r.name || planRow.title).slice(0, 120),
          source: 'AI 生成',
          precondition: String(r.precondition || `已启动 demo 并进入 ${planRow.triggerPage || '相关页面'}`),
          steps,
          expected: String(r.expected || planRow.assertionPlan),
          pagePath: planRow.triggerPage,
          apiSymbolId: symbolId, scenarioKind: planRow.scenario, priority: planRow.priority,
          oracles: r.oracles as Oracle[],
        });
      });
    } catch (e) {
      failures.push(`${symName}：${(e as Error).message.slice(0, 120)}`);
    }
  }
}

/**
 * P11 整合任务：**初版用例草稿 + 真机遍历 → 正式用例**。
 *
 * 补的是这条断链：真机遍历生成的"初版用例"此前既不与接口挂钩，也没有可机器校验的判据，
 * 于是既进不了覆盖矩阵，也判不了通过。本任务按四步走：
 *
 *   ① 关联：把初版用例挂到接口上（caseLink 的确定性规则，每条都带依据）；
 *   ② 升级：对每条"还没有可机器校验判据"的用例，连同**该页真机控件清单**与**它关联到的接口
 *      签名/参数/异常**回灌 LLM 重写 —— 补 oracle、控件逐字对齐真机、写清场景类型与优先级；
 *   ③ 补缺：接口上一个用例都没有的，按 P4 的用例计划生成（复用同一段生成逻辑与同一道门禁）；
 *   ④ 复算：重建矩阵，给出接口覆盖率与"未关联用例数"的前后对比。
 *
 * 全程硬门禁：oracle 不达标不入库（假通过 = 0）、控件引用必须真实存在于该页（guardrail）。
 */
async function integrateCases(task: TaskRow, lib: RepoLib & { description: string }, llm: LlmCall): Promise<string> {
  const db = getDb();
  const binding = await resolveBinding('case_draft', lib.id);
  await traceTask(task.id, '生效的 Agent 绑定', bindingTraceLine(binding));

  // ---------- ① 关联（初版用例 ↔ 接口） ----------
  const before = await buildCoverageMatrix(lib.id);
  const linkRun = await linkCasesForLibrary(lib.id);
  await traceTask(task.id, '关联初版用例到接口', renderLinkReport(lib, linkRun));

  // ---------- ② 选整合目标：还没有可机器校验判据的用例 ----------
  const caseRows = await db.prepare(`
    SELECT c.id, c.case_no, c.name, c.steps, c.expected, c.oracle_json, c.scenario_kind, c.current_version,
           v.snapshot AS snapshot
      FROM cases c
      LEFT JOIN case_versions v ON v.case_id = c.id AND v.version = c.current_version
     WHERE c.library_id = ? ORDER BY c.id`).all<Record<string, unknown>>(lib.id);
  const targets = caseRows.filter((c) => isDraftCase(String(c.oracle_json ?? '[]'), validateOracles));
  const budget = Math.max(1, Number(getSetting('agent.maxCasesPerTask', 20)) || 20);
  const batch = targets.slice(0, budget);
  await traceTask(task.id, '整合目标（初版草稿 → 正式用例）', [
    `本库用例 ${caseRows.length} 条，其中 ${targets.length} 条还缺可机器校验判据（初版草稿特征）`,
    `本次整合前 ${batch.length} 条` + (targets.length > batch.length ? `（其余 ${targets.length - batch.length} 条受预算 ${budget} 限制，下次继续）` : ''),
  ].join('\n'));

  // 该库真机遍历证据：页面控件清单（用例步骤必须逐字引用真机上的控件）
  const traversal = loadTraversalEvidence(lib.name);
  const pagesByPath = new Map<string, { controls: string[] }>();
  for (const [route, entry] of traversal?.routes ?? []) {
    pagesByPath.set(entry.path.join(' → '), { controls: entry.controls });
  }
  const linksBySymbol = await loadLinksBySymbol(lib.id);
  const symRows = await db.prepare('SELECT id, name, kind, signature, params_json, returns_json, throws_json FROM api_symbols WHERE library_id = ?')
    .all<Record<string, unknown>>(lib.id);
  const symById = new Map(symRows.map((s) => [Number(s.id), s]));
  const linksByCase = new Map<number, Array<{ symbolId: number; confidence: string }>>();
  for (const [symbolId, list] of linksBySymbol) {
    for (const l of list) {
      const arr = linksByCase.get(l.caseId) ?? [];
      arr.push({ symbolId, confidence: l.confidence });
      linksByCase.set(l.caseId, arr);
    }
  }

  const inject = injectForStage('case_optimize', { library: lib.name });
  const upgraded: string[] = [];
  const failures: string[] = [];
  for (let i = 0; i < batch.length; i++) {
    const c = batch[i];
    const caseId = Number(c.id);
    const caseNo = String(c.case_no);
    try {
      const pagePath = String((JSON.parse(String(c.snapshot ?? '{}')) as { pagePath?: string }).pagePath ?? '');
      const controls = pagesByPath.get(pagePath)?.controls ?? [];
      // 关联到的接口：把签名、参数、异常摆给模型 —— 没有这份契约，模型只能写出"点了没报错"
      const syms = (linksByCase.get(caseId) ?? [])
        .map((l) => ({ l, s: symById.get(l.symbolId) }))
        .filter((x) => x.s)
        .map(({ l, s }) => {
          const params = JSON.parse(String(s!.params_json || '[]')) as Array<{ name: string; type: string; optional: boolean; doc: string }>;
          const throws = JSON.parse(String(s!.throws_json || '[]')) as unknown[];
          return `接口 ${String(s!.name)}（${String(s!.kind)}，关联依据置信度 ${l.confidence}）\n` +
            `  签名：${String(s!.signature)}\n` +
            `  参数：${params.map((p) => `${p.name}: ${p.type}${p.optional ? '（可选）' : ''}${p.doc ? ` — ${p.doc}` : ''}`).join('；') || '（无）'}\n` +
            `  声明异常：${throws.length > 0 ? JSON.stringify(throws).slice(0, 200) : '（无）'}`;
        });
      const res = await llmJson<{ name?: string; precondition?: string; steps?: string[]; expected?: string; oracles?: unknown; scenarioKind?: string; priority?: string }>(
        llm,
        {
          system: INTEGRATE_CASE_SYSTEM,
          user: [
            `【三方库】${lib.name}（${lib.current_version}）`,
            `【初版用例 ${caseNo}】${String(c.name)}`,
            `当前步骤：${String(JSON.stringify(JSON.parse(String(c.steps || '[]'))))}`,
            `当前预期：${String(c.expected)}`,
            pagePath ? `【所属页面】${pagePath}` : '【所属页面】（未知）',
            controls.length > 0
              ? `【该页在真机上的控件清单（步骤里的控件必须逐字来自这里）】\n${controls.slice(0, 50).join('、')}`
              : '【该页真机控件清单】（无遍历证据：步骤里不要臆造新控件）',
            syms.length > 0
              ? `【它关联到的接口（步骤要真正触发这些接口，判据要能证明接口行为正确）】\n${syms.join('\n')}`
              : '【关联接口】（未能关联到具体接口：只按页面可观察结果写判据）',
            '请把这条初版用例升级为**正式用例**：步骤对齐真机控件、补上可机器校验的判据、给出场景类型与优先级。',
            inject.text ? `\n${inject.text}` : '',
          ].filter(Boolean).join('\n\n'),
          meta: { taskId: task.id, spanId: `integrate:${caseNo}`, kind: 'integrate_cases' },
        },
      );
      const steps = Array.isArray(res.data?.steps) ? res.data.steps.map(String).filter(Boolean) : [];
      if (steps.length === 0) { failures.push(`${caseNo}：模型未返回步骤，保持初版不变`); continue; }
      const oracleProblems = validateOracles(res.data?.oracles);
      if (oracleProblems.length > 0) {
        failures.push(`${caseNo}：「${String(res.data?.name ?? c.name).slice(0, 30)}」判据不达标，未升级 —— ${oracleProblems.map((p) => p.reason).join('；').slice(0, 160)}`);
        continue;
      }
      // 控件 guardrail：升级后的步骤不能引用该页没有的控件
      const verdict = validateDraftsAgainstPages(
        [{ name: String(res.data?.name ?? c.name), source: 'AI 生成', precondition: '', steps, expected: '', pagePath }],
        pagesByPath,
      );
      if (verdict.dropped.length > 0) {
        failures.push(`${caseNo}：升级后引用了该页不存在的控件，未升级 —— ${verdict.dropped[0].reason.slice(0, 140)}`);
        continue;
      }
      const scenarioKind = ['happy', 'empty', 'boundary', 'bigdata'].includes(String(res.data?.scenarioKind))
        ? String(res.data?.scenarioKind) : String(c.scenario_kind || 'happy');
      const priority = ['P0', 'P1', 'P2'].includes(String(res.data?.priority)) ? String(res.data?.priority) : 'P1';
      const next = Number(c.current_version ?? 1) + 1;
      const t = now();
      const name = String(res.data?.name ?? c.name).slice(0, 120);
      const precondition = String(res.data?.precondition ?? '');
      const expected = String(res.data?.expected ?? c.expected ?? '');
      await db.prepare(`UPDATE cases SET name = ?, precondition = ?, steps = ?, expected = ?, oracle_json = ?,
        scenario_kind = ?, priority = ?, source = ?, current_version = ?, updated_at = ? WHERE id = ?`)
        .run(name, precondition, JSON.stringify(steps), expected, JSON.stringify(res.data?.oracles),
          scenarioKind, priority, '遍历初版→正式', next, t, caseId);
      await db.prepare(`INSERT INTO case_versions (case_id, version, snapshot, change_note, author, author_type, created_at)
        VALUES (?, ?, ?, ?, 'AI 整合 Agent', 'ai', ?)`).run(caseId, next, JSON.stringify({
        id: caseId, libraryId: lib.id, caseNo, name, precondition, steps, expected, pagePath,
        oracles: res.data?.oracles, scenarioKind, priority, currentVersion: next,
      }), `【P11 整合】初版草稿 → 正式用例：补可机器校验判据、步骤对齐真机控件${syms.length > 0 ? `、确认关联接口 ${syms.length} 个` : ''}（自 v${c.current_version}）`, t);
      // 整合时确认过的接口写成显式关联（人工确认过的不覆盖）
      const confirmed = steps.join('\n');
      const explicitIds = (linksByCase.get(caseId) ?? [])
        .filter((l) => l.confidence !== 'low')
        .map((l) => l.symbolId);
      await linkCaseToSymbols(caseId, explicitIds, `整合时按真机控件与接口契约确认（步骤关键字：${confirmed.slice(0, 40)}）`);
      upgraded.push(`${caseNo} → v${next}（${scenarioKind}/${priority}，判据 ${Array.isArray(res.data?.oracles) ? res.data.oracles.length : 0} 条）`);
    } catch (e) {
      failures.push(`${caseNo}：${(e as Error).message.slice(0, 140)}`);
    }
    await db.prepare('UPDATE tasks SET progress = ?, updated_at = ? WHERE id = ?')
      .run(20 + Math.round(((i + 1) / Math.max(1, batch.length)) * 55), now(), task.id);
  }
  if (upgraded.length > 0) await traceTask(task.id, '升级为正式用例', upgraded.join('\n'));
  if (failures.length > 0) await traceTask(task.id, '未升级（保持初版，原因逐条写明）', failures.slice(0, 20).join('\n'));

  // ---------- ③ 补缺：接口上一个用例都没有的，按用例计划生成 ----------
  const midLinks = await loadLinksBySymbol(lib.id);
  const coveredSymbolIds = new Set([...midLinks.entries()].filter(([, v]) => v.some((x) => x.confidence !== 'low')).map(([k]) => k));
  const plan = await planLibraryCases(lib.id, {
    maxTriggersPerSymbol: Number(getSetting('explore.matrixMaxTriggers', 3)) || 3,
    maxCasesPerSymbol: Number(getSetting('explore.matrixMaxCasesPerSymbol', 12)) || 12,
  });
  const gapPlans = plan.plans.filter((p) => !coveredSymbolIds.has(p.symbolId));
  const gapSampled = samplePlan(gapPlans, Math.max(1, budget - batch.length));
  let createdCount = 0;
  if (gapSampled.selected.length > 0) {
    await traceTask(task.id, '缺口补生成', `接口上一个用例都没有：${new Set(gapPlans.map((p) => p.symbolId)).size} 个符号 → 计划 ${gapPlans.length} 条\n${gapSampled.report}`);
    const drafts: DraftCase[] = [];
    const genFailures: string[] = [];
    await generateDraftsForPlan(task, llm, gapSampled.selected, inject.text, drafts, genFailures);
    if (genFailures.length > 0) await traceTask(task.id, '补生成中的问题', genFailures.slice(0, 20).join('\n'));
    const created = await insertDraftCases(lib.id, drafts, `P11 整合·缺口补生成（库版本 ${plan.version}）`, Math.max(1, budget - batch.length));
    createdCount = created.length;
    await traceTask(task.id, '缺口补写入库', `入库 ${created.length} 条（带 api_symbol_id，自动进入矩阵）`);
  } else {
    await traceTask(task.id, '缺口补生成', '接口粒度上没有缺口（每个可测接口都至少有一条用例关联）');
  }

  // ---------- ④ 复算矩阵 + 前后对比 ----------
  await linkCasesForLibrary(lib.id);
  const after = await buildCoverageMatrix(lib.id);
  await traceTask(task.id, '覆盖率变化（整合前 → 整合后）', [
    `接口覆盖率 ${before.summary.apiCoverage}% → ${after.summary.apiCoverage}%`,
    `已覆盖 ${before.summary.covered} → ${after.summary.covered} · 部分覆盖 ${before.summary.partial} → ${after.summary.partial}`,
    `未关联用例 ${before.summary.unlinkedCases} → ${after.summary.unlinkedCases}（共 ${after.summary.totalCases} 条用例）`,
  ].join('\n'));
  return [
    `整合完成：关联 ${linkRun.links} 条（未关联用例 ${linkRun.unlinkedCases} 条）`,
    `升级为正式用例 ${upgraded.length} 条，缺口补生成 ${createdCount} 条`,
    `接口覆盖率 ${before.summary.apiCoverage}% → ${after.summary.apiCoverage}%`,
    failures.length > 0 ? `${failures.length} 条未升级（原因见轨迹，初版保持原样）` : '',
  ].filter(Boolean).join('；');
}

const INTEGRATE_CASE_SYSTEM = `你是鸿蒙三方库的测试用例整合 Agent。你会拿到「一条真机遍历产出的初版用例 + 该页真机控件清单 + 它关联到的接口契约」。
你的任务是把这条**草稿**升级为**正式用例**。
纪律（违反即作废）：
1. steps 里所有「控件文本」必须**逐字**来自给出的真机控件清单；清单里没有的控件不许出现；
2. 句式限定为：打开应用 / 点击「X」/ 输入「X」到「Y」/ 等待 N 秒 / 上滑 / 下滑 / 返回 / 验证「X」；
3. **必须给出可机器校验的 oracle（硬门槛，不达标这条用例就不会被升级）**，取值域：
   - control_text：界面出现/消失指定控件文本 {control, expect}
   - text_value：控件文本等于/包含某值 {control, op: contains|equals|matches, value}（value 必须是界面上真正会出现的文本，禁止"正常/成功/符合预期"这类无法核对的词）
   - hilog_keyword：hilog 出现关键字 {keyword}
   - state_flag：控件勾选状态 {control, state}
   - no_crash：执行期间无崩溃 {}
   - screenshot_diff：截图像素差异 {threshold}
4. 判据要真正证明**接口行为**正确（例如校验失败场景要断言错误提示文本或错误码日志），不能只断言"界面还在"；
5. 保持原用例的测试意图，可以补步骤、补断言，但不要换掉它在测的功能点；
6. scenarioKind 取 happy|empty|boundary|bigdata，priority 取 P0|P1|P2（正向必跑用 P0，关键负向 P1，长尾 P2）。
只输出一个 JSON 对象：{ name, precondition, steps[], expected, oracles[], scenarioKind, priority }，不要解释。`;

const MATRIX_CASE_SYSTEM = `你是鸿蒙三方库的真机测试用例设计者。你会拿到「一条接口符号 + 已经算好的用例计划」。
纪律（违反即作废）：
1. 严格按计划逐条输出，**不要增删场景维度**：计划里有几条就输出几条，顺序一致；
2. 每条用例的步骤必须是**真机可操作的句式**：打开应用 / 点击「X」/ 输入「X」到「Y」/ 等待 N 秒 / 上滑 / 返回 / 验证「X」；
3. **每条用例必须给出可机器校验的 oracle（硬门槛，缺了这条用例会被直接丢弃）**，取值域：
   - control_text：界面出现/消失指定控件文本 {control, expect}
   - text_value：控件文本等于/包含某值 {control, op, value}（value 必须是界面上真正会出现的文本，禁止写"正常/成功/符合预期"这类无法核对的词）
   - hilog_keyword：hilog 出现关键字（含错误码）{keyword}
   - state_flag：控件勾选/开关状态 {control, state}
   - no_crash：执行期间无 E 级日志/无崩溃 {}
   - screenshot_diff：截图像素差异在阈值内 {threshold}（0-1）
   - script_assert：脚本断言 {expr}（禁止 assert true 这类恒真断言）
4. 用例名要能看出接口与场景（如「Validator · 边界异常：传入非法 schema 抛出 SchemaError」）；
5. 若计划标注「demo 中无现成入口」，步骤里要说明需要先补齐入口，不要假装能直接跑。
只输出 JSON：{"cases":[{"name":"...","precondition":"...","steps":["..."],"expected":"...","oracles":[{"type":"text_value","control":"实际结果：","op":"contains","value":"true"}]}]}`;

async function toScript(task: TaskRow, lib: { id: number; name: string }, llm: LlmCall): Promise<string> {
  void llm; // 确定性模板生成，不消耗 token
  const db = getDb();
  // P10：把本阶段实际生效的绑定写进轨迹 —— 手工用例转自动化脚本也是"有 agent 在干活"的一步，
  // 换了技能/外部命令之后必须能追溯（与用例生成阶段同一纪律）。
  const binding = await resolveBinding('script_gen', lib.id);
  await traceTask(task.id, '生效的 Agent 绑定', bindingTraceLine(binding));
  const cases = await db.prepare(`SELECT id, case_no, name FROM cases WHERE library_id = ? AND script_status = '未绑定' ORDER BY id LIMIT 50`).all<{ id: number; case_no: string; name: string }>(lib.id);
  if (cases.length === 0) return '没有未绑定脚本的用例，无需转换。';
  let bound = 0;
  const files: string[] = [];
  for (const c of cases) {
    // 走 bindCaseScript：带 oracle 断言、记录绑定（版本联动）、未映射步骤与空断言如实拦下
    const r = await bindCaseScript(c.id);
    if (r.ok && r.binding) {
      files.push(path.basename(r.binding.scriptPath));
      bound++;
    } else {
      await traceTask(task.id, `脚本生成失败 ${c.case_no}`, String(r.reason ?? '未知原因').slice(0, 200));
    }
  }
  await traceTask(task.id, 'Python 脚本落盘', `${bound} 个 → ${hypiumProjectDir(lib.name)}\\testcases\\${lib.name.replace(/[^\w.-]/g, '_')}`);
  return `已按 HypiumProjectTemplate 模板为 ${bound} 条用例生成 Python 脚本并绑定（含 oracle 断言；未映射步骤与无断言的用例会被拒绝绑定，原因见操作日志）。\n目录：${hypiumProjectDir(lib.name)}`;
}
