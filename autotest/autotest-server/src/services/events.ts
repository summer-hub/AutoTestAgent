// 链路追踪事件：追加式 agent_events 表（LLM 调用 / 遍历 op / dry-run 步骤）
//  - 全链 traceId/spanId 的地基：task_id 关联任务，span_id/parent_id 串父子
//  - 写失败不阻塞业务（fire-and-forget）
import { getDb, now } from '../db/connection.js';
import { setLlmTraceHook, type LlmTraceEvent } from './llmCore.js';

export interface AgentEvent {
  taskId?: number | null;
  spanId?: string;
  parentId?: string;
  kind: string;
  status?: 'ok' | 'error' | 'warn';
  provider?: string;
  model?: string;
  tokensIn?: number | null;
  tokensOut?: number | null;
  latencyMs?: number | null;
  promptChars?: number | null;
  outputChars?: number | null;
  detail?: string;
  error?: string;
}

/** 写入一条事件（失败仅告警，不抛错）。 */
export async function appendEvent(e: AgentEvent): Promise<void> {
  try {
    await getDb().prepare(
      `INSERT INTO agent_events (task_id, span_id, parent_id, kind, status, provider, model, tokens_in, tokens_out, latency_ms, prompt_chars, output_chars, detail, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      e.taskId ?? null, e.spanId ?? '', e.parentId ?? '', e.kind, e.status ?? 'ok',
      e.provider ?? '', e.model ?? '', e.tokensIn ?? null, e.tokensOut ?? null, e.latencyMs ?? null,
      e.promptChars ?? null, e.outputChars ?? null, e.detail ?? null, e.error ?? null, now(),
    );
  } catch (err) {
    console.warn('[autotest-server] agent_events 写入失败：', (err as Error).message);
  }
}

/** 安装 LLM 统一埋点（启动时调用一次；LLM 调用层自动写 agent_events）。 */
export function installLlmTracing(): void {
  setLlmTraceHook((e: LlmTraceEvent) => {
    void appendEvent({
      taskId: e.taskId ?? null,
      spanId: e.spanId ?? '',
      kind: e.kind,
      status: e.status,
      provider: e.provider,
      model: e.model,
      latencyMs: e.latencyMs,
      tokensIn: e.tokensIn ?? null,
      tokensOut: e.tokensOut ?? null,
      promptChars: e.promptChars,
      outputChars: e.outputChars,
      error: e.error,
    });
  });
  console.log('[autotest-server] LLM 埋点已启用（agent_events）');
}

/** 查询事件（观测用）。 */
export async function listEvents(opts: { taskId?: number; kind?: string; limit?: number } = {}): Promise<Array<Record<string, unknown>>> {
  const conds: string[] = [];
  // 上下限都要夹：SQLite 的 `LIMIT -1` 是"无限制"，只设上限会让负数参数全表返回
  const raw = Number(opts.limit);
  const limit = Number.isFinite(raw) ? Math.min(200, Math.max(1, Math.trunc(raw))) : 50;
  const p: Record<string, unknown> = { limit };
  if (opts.taskId) { conds.push('task_id = @taskId'); p.taskId = opts.taskId; }
  if (opts.kind) { conds.push('kind = @kind'); p.kind = opts.kind; }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  return getDb().prepare(
    `SELECT * FROM agent_events ${where} ORDER BY id DESC LIMIT @limit`,
  ).all<Record<string, unknown>>(p);
}
