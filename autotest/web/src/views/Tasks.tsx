import { useCallback, useEffect, useRef, useState } from 'react';
import type { Task, TaskType } from 'shared';
import { api } from '../api';
import { taskWs } from '../ws';
import RepoBrowser from '../components/RepoBrowser';
import { Icon, type IconName } from '../components/Icon';

const PRESETS: Array<{ type: TaskType; icon: IconName; title: string; desc: string }> = [
  { type: 'pull_repo', icon: 'box', title: '拉取仓库代码', desc: '拉取三方库最新代码' },
  { type: 'update_repo', icon: 'refresh', title: '更新仓库代码', desc: '同步到指定版本' },
  {
    type: 'write_cases',
    icon: 'checklist',
    title: '编写测试用例（定向）',
    desc: '指定页面/场景/功能深挖设计；自动读取命中页面源码与真机遍历控件清单',
  },
  {
    type: 'explore_cases',
    icon: 'search',
    title: '真机遍历生成用例',
    desc: '真机 BFS 遍历页面 → 用例生成 Agent（Prompt+skill）设计用例 → 自审进化后入库（来源=AI 生成）',
  },
  {
    type: 'matrix_cases',
    icon: 'grid',
    title: '矩阵驱动生成用例（P4）',
    desc: '按覆盖矩阵 + 适用性规则逐条生成四类场景用例（正向/空值/边界/大数据），生成后自动重算覆盖率',
  },
  {
    type: 'integrate_cases',
    icon: 'layers',
    title: '整合初版用例为正式用例（P11）',
    desc: '把初版用例关联到接口 → 结合真机控件与接口契约升级为正式用例（补可机器校验判据）→ 接口无用例的按计划补生成 → 重算覆盖率',
  },
];

const STATUS_TAG: Record<string, string> = {
  pending: 'gray',
  running: 'blue',
  done: 'green',
  failed: 'red',
  cancelled: 'amber',
  stopped: 'gray',
};

export default function TasksPage() {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  const [repoDialog, setRepoDialog] = useState<
    | null
    | { mode: 'input'; type: 'pull_repo' | 'update_repo' }
    | { mode: 'browse'; libId?: number; tab?: 'repos' | 'scripts' }
  >(null);
  const [libTask, setLibTask] = useState<null | {
    type: 'write_cases' | 'explore_cases' | 'matrix_cases' | 'integrate_cases';
  }>(null);
  const [libs, setLibs] = useState<Array<{ id: number; name: string; caseCount?: number }>>([]);
  const [libSel, setLibSel] = useState<number | ''>('');
  const [libPrompt, setLibPrompt] = useState('');
  const [libSaving, setLibSaving] = useState(false);
  const [traceView, setTraceView] = useState<Task | null>(null);
  const [traceTab, setTraceTab] = useState<'trace' | 'events'>('trace');
  const [eventsData, setEventsData] = useState<Array<Record<string, unknown>> | null>(null);
  const [opsView, setOpsView] = useState<null | { libId: number; title: string }>(null);
  const [opsData, setOpsData] = useState<null | {
    file: string;
    ops: Array<{ at: string; action: string; detail?: string }>;
  }>(null);
  const [opsQ, setOpsQ] = useState('');
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // B4：WS 实时通道状态（open 时事件驱动刷新，断开自动回退轮询）
  const [wsOpen, setWsOpen] = useState(false);
  const wsDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 拉取最新遍历报告的操作轨迹
  const openOps = async (libId: number, title: string): Promise<void> => {
    setOpsView({ libId, title });
    setOpsData(null);
    setOpsQ('');
    try {
      const list = await api.exploreReports(libId);
      if (list.items.length === 0) {
        setOpsData({ file: '', ops: [] });
        return;
      }
      const latest = list.items[0];
      const content = await api.exploreReportContent(libId, latest.file);
      setOpsData({ file: latest.file, ops: content.ops ?? [] });
    } catch (e) {
      setError(String((e as Error).message));
      setOpsData({ file: '', ops: [] });
    }
  };

  const load = useCallback(() => {
    api
      .tasks()
      .then((r) => setTasks(r.items))
      .catch((e) => setError(String((e as Error).message)));
  }, []);

  useEffect(() => {
    load();
    api
      .librariesAll()
      .then((r) => setLibs(r.items))
      .catch(() => {});
    // B4：连接 WS 并订阅全局频道——任务轨迹事件实时驱动刷新（debounce 300ms 防连续追加打爆）
    taskWs.connect();
    const offMsg = taskWs.onMessage(() => {
      if (wsDebounceRef.current) clearTimeout(wsDebounceRef.current);
      wsDebounceRef.current = setTimeout(load, 300);
    });
    const offStatus = taskWs.onStatus((s) => setWsOpen(s === 'open'));
    taskWs.subscribe('global');
    return () => {
      offMsg();
      offStatus();
      taskWs.unsubscribe('global');
      if (wsDebounceRef.current) clearTimeout(wsDebounceRef.current);
    };
  }, [load]);

  // 轮询兜底：WS 断开时恢复 3s 轮询；WS 在线时纯事件驱动（零无效请求）
  useEffect(() => {
    if (wsOpen) return;
    pollRef.current = setInterval(load, 3000);
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [wsOpen, load]);

  const submit = async (type: TaskType, title: string, text?: string) => {
    setError('');
    try {
      await api.createTask({ type, input: text || undefined, title });
      setInput('');
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const submitRepoUrl = async (info: { type: 'pull_repo' | 'update_repo'; url: string; title: string }) => {
    await api.createTask({ type: info.type, input: info.url, title: info.title });
    setRepoDialog(null);
    load();
  };

  const onPreset = (p: { type: TaskType; title: string }) => {
    if (p.type === 'pull_repo' || p.type === 'update_repo') {
      setRepoDialog({ mode: 'input', type: p.type });
    } else if (
      p.type === 'write_cases' ||
      p.type === 'explore_cases' ||
      p.type === 'matrix_cases' ||
      p.type === 'integrate_cases'
    ) {
      setLibTask({ type: p.type });
      setLibSel('');
      setLibPrompt('');
    } else {
      void submit(p.type, p.title, input);
    }
  };

  const retry = async (id: number) => {
    try {
      await api.retryTask(id);
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const cancel = async (t: Task) => {
    if (!window.confirm(`确认取消任务 ${t.taskNo}（${t.title}）？`)) return;
    try {
      await api.cancelTask(t.id);
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const removeTask = async (t: Task) => {
    if (!window.confirm(`确认删除任务 ${t.taskNo}（${t.title}）？`)) return;
    try {
      await api.deleteTask(t.id);
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const submitLibTask = async () => {
    if (!libTask || libSel === '') {
      setError('请选择三方库');
      return;
    }
    setLibSaving(true);
    setError('');
    try {
      const titles: Record<string, string> = {
        write_cases: '编写测试用例（定向）',
        explore_cases: '真机遍历生成用例',
        matrix_cases: '矩阵驱动生成用例',
        integrate_cases: '整合初版用例为正式用例',
      };
      await api.createTask({
        type: libTask.type,
        libraryId: libSel,
        input: libPrompt.trim() || undefined,
        title: titles[libTask.type],
      });
      setLibTask(null);
      load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLibSaving(false);
    }
  };

  return (
    <>
      {' '}
      <div className="page-title">
        任务管理
        <span
          className="tb-pill"
          style={{ marginLeft: 10, fontSize: 11, verticalAlign: 'middle' }}
          title={wsOpen ? 'WebSocket 实时通道已连接：任务轨迹事件实时推送' : 'WebSocket 未连接：已自动回退为轮询模式'}
        >
          {' '}
          <span className="dot" style={{ background: wsOpen ? '#34d399' : '#f59e0b' }} /> {wsOpen ? '实时' : '轮询'}
        </span>{' '}
      </div>{' '}
      <div className="page-desc">给 AI 配置任务：支持自然语言对话输入，或通过预置卡片快速创建（真实调用大模型）</div>{' '}
      {error && <div className="error">{error}</div>}
      <div className="card" style={{ marginBottom: 14, padding: '14px 16px 12px' }}>
        {' '}
        <textarea
          className="input"
          style={{
            width: '100%',
            minHeight: 52,
            resize: 'none',
            background: 'transparent',
            border: 'none',
            outline: 'none',
            fontSize: 13.5,
            lineHeight: 1.6,
          }}
          placeholder="输入任务描述，例如：针对 lottie_turbo 的 ImageLoadCallback 页面设计边界场景用例…"
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />{' '}
        <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          {' '}
          {PRESETS.map((p) => (
            <button key={p.type} className="btn sm" title={p.desc} onClick={() => onPreset(p)}>
              {' '}
              <Icon name={p.icon} size={13} /> {p.title}
            </button>
          ))}
          <button
            className="btn sm"
            title="查看服务器工作区已拉取的仓库本地目录"
            onClick={() => setRepoDialog({ mode: 'browse' })}
          >
            {' '}
            <Icon name="box" size={13} /> 仓库目录
          </button>{' '}
          <button
            className="btn sm"
            title="查看用例转自动化脚本的落盘目录"
            onClick={() => setRepoDialog({ mode: 'browse', tab: 'scripts' })}
          >
            {' '}
            <Icon name="terminal" size={13} /> 脚本目录
          </button>{' '}
          <div style={{ flex: 1 }} />{' '}
          <button className="btn primary" onClick={() => submit('write_cases', '编写测试用例', input)}>
            {' '}
            发送 <Icon name="arrow-right" size={13} />{' '}
          </button>{' '}
        </div>{' '}
      </div>{' '}
      <div className="card">
        {' '}
        <div className="card-h">
          {' '}
          <span className="t">任务列表</span> <span className="sub">3 秒自动刷新 · AI 任务真实执行</span>{' '}
        </div>{' '}
        {tasks.length === 0 ? (
          <div className="loading">暂无任务，使用上方输入框或预置卡片创建</div>
        ) : (
          tasks.map((t) => (
            <div
              key={t.id}
              className="task-row"
              style={{
                display: 'flex',
                gap: 12,
                padding: '11px 4px',
                borderBottom: '1px solid var(--border)',
                alignItems: 'flex-start',
              }}
            >
              {' '}
              <div
                style={{
                  width: 26,
                  height: 26,
                  borderRadius: 8,
                  background: 'var(--accent-dim)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                  color: 'var(--text2)',
                }}
              >
                {' '}
                <Icon name={PRESETS.find((p) => p.type === t.type)?.icon ?? 'agents'} size={14} />{' '}
              </div>{' '}
              <div style={{ flex: 1, minWidth: 0 }}>
                {' '}
                <div style={{ fontSize: 13, fontWeight: 550 }}>
                  {' '}
                  {t.title}{' '}
                  <span className="mono muted" style={{ fontSize: 11 }}>
                    {t.taskNo}
                  </span>{' '}
                </div>{' '}
                <div style={{ fontSize: 11.5, color: 'var(--text3)', marginTop: 3 }}>
                  {' '}
                  {t.createdAt} · {t.input || '（无补充描述）'}
                </div>{' '}
                {t.resultSummary && (
                  <div style={{ fontSize: 12, color: 'var(--text2)', marginTop: 5, lineHeight: 1.6 }}>
                    {t.resultSummary}
                  </div>
                )}
                {t.error && (
                  <div style={{ fontSize: 12, color: 'var(--red)', marginTop: 5, lineHeight: 1.6 }}>✗ {t.error}</div>
                )}
                {t.status !== 'done' && (
                  <div
                    className="progress"
                    style={{ height: 3, background: 'var(--tk-control)', borderRadius: 4, marginTop: 8, overflow: 'hidden' }}
                  >
                    {' '}
                    <i
                      style={{
                        display: 'block',
                        height: '100%',
                        width: `${t.progress}%`,
                        background: t.status === 'failed' ? 'var(--red)' : 'var(--tk-ink)',
                        borderRadius: 4,
                      }}
                    />{' '}
                  </div>
                )}{' '}
              </div>{' '}
              <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6, flexShrink: 0 }}>
                {' '}
                <span className={`tag ${STATUS_TAG[t.status] ?? 'gray'}`}>
                  {t.status === 'running' ? `运行中 ${t.progress}%` : t.status}
                </span>{' '}
                {(t.type === 'pull_repo' || t.type === 'update_repo') && t.status === 'done' && t.libraryId && (
                  <span
                    className="link"
                    style={{ fontSize: 12 }}
                    onClick={() => setRepoDialog({ mode: 'browse', libId: t.libraryId ?? undefined })}
                  >
                    查看目录
                  </span>
                )}
                {t.type === 'to_script' && t.status === 'done' && t.libraryId && (
                  <span
                    className="link"
                    style={{ fontSize: 12 }}
                    onClick={() => setRepoDialog({ mode: 'browse', libId: t.libraryId ?? undefined, tab: 'scripts' })}
                  >
                    查看脚本
                  </span>
                )}
                {t.type === 'explore_cases' && t.status === 'done' && t.libraryId && (
                  <span
                    className="link"
                    style={{ fontSize: 12 }}
                    onClick={() => void openOps(t.libraryId!, `${t.title} · 真机操作轨迹`)}
                  >
                    {' '}
                    操作日志
                  </span>
                )}
                {(t.trace?.length ?? 0) > 0 && (
                  <span
                    className="link"
                    style={{ fontSize: 12 }}
                    onClick={() => {
                      setTraceTab('trace');
                      setEventsData(null);
                      setTraceView(t);
                      void api
                        .events(t.id)
                        .then((r) => setEventsData(r.rows))
                        .catch(() => setEventsData([]));
                    }}
                  >
                    查看轨迹
                  </span>
                )}
                {(t.status === 'failed' || t.status === 'cancelled') && (
                  <button className="btn sm" onClick={() => retry(t.id)}>
                    重试
                  </button>
                )}
                {(t.status === 'pending' || t.status === 'running') && (
                  <button className="btn sm" onClick={() => void cancel(t)}>
                    取消
                  </button>
                )}
                <span className="link" style={{ fontSize: 12, color: 'var(--red)' }} onClick={() => void removeTask(t)}>
                  删除
                </span>{' '}
              </div>{' '}
            </div>
          ))
        )}
      </div>{' '}
      {traceView && (
        <div className="s-overlay show">
          {' '}
          <div className="s-mask" onClick={() => setTraceView(null)} />{' '}
          <div
            style={{
              position: 'relative',
              zIndex: 1,
              width: 760,
              maxWidth: 'calc(100vw - 40px)',
              maxHeight: 'calc(100vh - 40px)',
              background: 'var(--panel)',
              border: '1px solid var(--border2)',
              borderRadius: 16,
              boxShadow: '0 24px 80px rgba(0,0,0,.55)',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            }}
          >
            {' '}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                padding: '14px 18px',
                borderBottom: '1px solid var(--border)',
              }}
            >
              {' '}
              <span style={{ fontSize: 15, fontWeight: 600 }}>
                {' '}
                {traceView.taskNo} · {traceView.title} 执行轨迹
              </span>{' '}
              <span
                className={`tag ${traceView.status === 'done' ? 'green' : traceView.status === 'failed' ? 'red' : traceView.status === 'cancelled' ? 'amber' : 'blue'}`}
              >
                {traceView.status}
              </span>{' '}
              <span style={{ marginLeft: 12, display: 'flex', gap: 4 }}>
                {' '}
                {(['trace', 'events'] as const).map((t) => (
                  <button
                    key={t}
                    className={`btn sm ${traceTab === t ? 'primary' : ''}`}
                    style={{ padding: '3px 10px' }}
                    onClick={() => setTraceTab(t)}
                  >
                    {' '}
                    {t === 'trace' ? '执行轨迹' : `事件时间线${eventsData ? `（${eventsData.length}）` : ''}`}
                  </button>
                ))}
              </span>{' '}
              <div style={{ flex: 1 }} />{' '}
              <button
                className="s-header x"
                onClick={() => setTraceView(null)}
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: 28,
                  border: 'none',
                  background: 'none',
                  color: 'var(--text2)',
                  cursor: 'pointer',
                  fontSize: 14,
                }}
              >
                ✕
              </button>{' '}
            </div>{' '}
            <div
              style={{
                flex: 1,
                minHeight: 0,
                overflowY: 'auto',
                padding: '16px 18px',
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              {' '}
              {traceTab === 'trace' && traceView.trace && traceView.trace.length > 0 ? (
                traceView.trace.map((e) => (
                  <div key={e.seq} style={{ display: 'flex', gap: 10 }}>
                    {' '}
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', flexShrink: 0 }}>
                      {' '}
                      <span
                        style={{
                          width: 22,
                          height: 22,
                          borderRadius: '50%',
                          background: 'var(--accent-dim)',
                          color: 'var(--accent2)',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          fontSize: 11,
                          fontWeight: 600,
                        }}
                      >
                        {e.seq}
                      </span>{' '}
                      {e.seq < (traceView.trace?.length ?? 0) && (
                        <span style={{ width: 2, flex: 1, background: 'var(--border2)' }} />
                      )}
                    </div>{' '}
                    <div style={{ flex: 1, minWidth: 0, paddingBottom: 4 }}>
                      {' '}
                      <div style={{ fontSize: 12.5, color: 'var(--text2)' }}>
                        {' '}
                        <b style={{ color: 'var(--text)' }}>{e.title}</b>{' '}
                        <span className="muted" style={{ fontSize: 11, marginLeft: 8 }}>
                          {e.at}
                        </span>{' '}
                      </div>{' '}
                      {e.detail && (
                        <pre
                          className="mono"
                          style={{
                            marginTop: 6,
                            fontSize: 11.5,
                            lineHeight: 1.6,
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-word',
                            background: 'var(--bg2)',
                            border: '1px solid var(--border)',
                            borderRadius: 8,
                            padding: '8px 10px',
                            maxHeight: 160,
                            overflowY: 'auto',
                            color: 'var(--text2)',
                          }}
                        >
                          {e.detail}
                        </pre>
                      )}
                    </div>{' '}
                  </div>
                ))
              ) : traceTab === 'trace' ? (
                <div className="muted" style={{ fontSize: 12.5 }}>
                  该任务暂无轨迹记录
                </div>
              ) : null}
              {traceTab === 'events' &&
                (eventsData === null ? (
                  <div className="loading">加载事件时间线…</div>
                ) : eventsData.length === 0 ? (
                  <div className="muted" style={{ fontSize: 12.5 }}>
                    该任务暂无埋点事件（agent_events）
                  </div>
                ) : (
                  eventsData.map((ev, i) => {
                    const kind = String(ev.kind ?? '');
                    const status = String(ev.status ?? 'ok');
                    const evIcon: IconName = kind.startsWith('llm')
                      ? 'agents'
                      : kind === 'explore_op'
                        ? 'device'
                        : kind.startsWith('dry_run')
                          ? 'flask'
                          : 'bolt';
                    return (
                      <div key={i} style={{ display: 'flex', gap: 10 }}>
                        {' '}
                        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', flexShrink: 0 }}>
                          {' '}
                          <span
                            style={{
                              width: 24,
                              height: 24,
                              borderRadius: '50%',
                              background:
                                status === 'error' ? 'var(--red-dim, rgba(255,80,80,.15))' : 'var(--accent-dim)',
                              color: status === 'error' ? 'var(--red)' : 'var(--accent2)',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              fontSize: 11,
                            }}
                          >
                            {evIcon ? <Icon name={evIcon} size={12} /> : null}
                          </span>{' '}
                          {i < eventsData.length - 1 && (
                            <span style={{ width: 2, flex: 1, background: 'var(--border2)' }} />
                          )}
                        </div>{' '}
                        <div style={{ flex: 1, minWidth: 0, paddingBottom: 4 }}>
                          {' '}
                          <div style={{ fontSize: 12.3, color: 'var(--text2)' }}>
                            {' '}
                            <b style={{ color: 'var(--text)' }}>{kind}</b>{' '}
                            <span className={`tag ${status === 'error' ? 'red' : 'green'}`} style={{ marginLeft: 6 }}>
                              {status}
                            </span>{' '}
                            <span className="muted" style={{ fontSize: 11, marginLeft: 8 }}>
                              {String(ev.created_at ?? '').slice(0, 19)}
                            </span>{' '}
                          </div>{' '}
                          <div className="muted" style={{ fontSize: 11.5, marginTop: 3 }}>
                            {' '}
                            {String(ev.model ?? '') && <span>{String(ev.model)} · </span>}
                            {ev.latency_ms !== null && ev.latency_ms !== undefined && (
                              <span>延迟 {String(ev.latency_ms)}ms · </span>
                            )}
                            {ev.tokens_in !== null && ev.tokens_in !== undefined && (
                              <span>
                                入 {String(ev.tokens_in)} / 出 {String(ev.tokens_out ?? 0)} tokens ·{' '}
                              </span>
                            )}
                            {ev.span_id ? <span className="mono">span {String(ev.span_id).slice(0, 28)}</span> : null}
                          </div>{' '}
                          {ev.detail ? (
                            <pre
                              className="mono"
                              style={{
                                marginTop: 5,
                                fontSize: 11.2,
                                lineHeight: 1.6,
                                whiteSpace: 'pre-wrap',
                                wordBreak: 'break-word',
                                background: 'var(--bg2)',
                                border: '1px solid var(--border)',
                                borderRadius: 8,
                                padding: '7px 9px',
                                maxHeight: 110,
                                overflowY: 'auto',
                                color: 'var(--text2)',
                              }}
                            >
                              {String(ev.detail)}
                            </pre>
                          ) : ev.error ? (
                            <div style={{ fontSize: 11.3, color: 'var(--red)', marginTop: 4 }}>
                              {String(ev.error).slice(0, 240)}
                            </div>
                          ) : null}
                        </div>{' '}
                      </div>
                    );
                  })
                ))}
            </div>{' '}
          </div>{' '}
        </div>
      )}
      {libTask && (
        <div className="s-overlay show">
          {' '}
          <div className="s-mask" onClick={() => setLibTask(null)} />{' '}
          <div
            style={{
              position: 'relative',
              zIndex: 1,
              width: 620,
              maxWidth: 'calc(100vw - 40px)',
              background: 'var(--panel)',
              border: '1px solid var(--border2)',
              borderRadius: 16,
              boxShadow: '0 24px 80px rgba(0,0,0,.55)',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            }}
          >
            {' '}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                padding: '14px 18px',
                borderBottom: '1px solid var(--border)',
              }}
            >
              {' '}
              <span style={{ fontSize: 15, fontWeight: 600 }}>
                {' '}
                {libTask.type === 'write_cases'
                  ? '️ 编写测试用例（定向）'
                  : libTask.type === 'matrix_cases'
                    ? ' 矩阵驱动生成用例（四类场景）'
                    : libTask.type === 'integrate_cases'
                      ? ' 整合初版用例为正式用例'
                      : ' 真机遍历生成用例'}
              </span>{' '}
              <span className="muted" style={{ fontSize: 12 }}>
                选择三方库并给 Agent 预置提示词
              </span>{' '}
              <div style={{ flex: 1 }} />{' '}
              <button
                className="s-header x"
                onClick={() => setLibTask(null)}
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: 28,
                  border: 'none',
                  background: 'none',
                  color: 'var(--text2)',
                  cursor: 'pointer',
                  fontSize: 14,
                }}
              >
                ✕
              </button>{' '}
            </div>{' '}
            <div style={{ padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: 14 }}>
              {' '}
              <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {' '}
                <span className="muted" style={{ fontSize: 12 }}>
                  三方库 *
                </span>{' '}
                <select
                  className="select"
                  value={libSel}
                  onChange={(e) => setLibSel(e.target.value === '' ? '' : Number(e.target.value))}
                >
                  {' '}
                  <option value="">请选择三方库…</option>{' '}
                  {libs.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                      {l.caseCount ? `（${l.caseCount} 用例）` : ''}
                    </option>
                  ))}
                </select>{' '}
              </label>{' '}
              <label style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                {' '}
                <span className="muted" style={{ fontSize: 12 }}>
                  给 Agent 的提示词（可空）
                </span>{' '}
                <textarea
                  className="input"
                  style={{ minHeight: 90, resize: 'vertical', lineHeight: 1.6 }}
                  placeholder={
                    libTask.type === 'write_cases'
                      ? '写明目标页面/场景/功能点，越具体越准。如：针对 TextLayer 页面的文本动态属性切换设计边界用例；或：柱状图数据为空/超大值时的异常表现'
                      : libTask.type === 'matrix_cases'
                        ? '可空。生成什么由覆盖矩阵与适用性规则决定（正向/空值/边界/大数据），这里只补充偏好，如：优先补边界异常；跳过大数据场景'
                        : libTask.type === 'integrate_cases'
                          ? '可空。会先把初版用例关联到接口，再结合该页真机控件与接口契约逐条升级为正式用例（补可机器校验判据）；接口无用例的按计划补生成'
                          : '如：重点为动画子页面补充边界场景；需真机在线，遍历数据将交给用例生成 Agent 设计并自审后入库'
                  }
                  value={libPrompt}
                  onChange={(e) => setLibPrompt(e.target.value)}
                />{' '}
              </label>{' '}
              {error && (
                <div className="error" style={{ marginBottom: 0 }}>
                  {error}
                </div>
              )}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                {' '}
                <button className="btn" onClick={() => setLibTask(null)}>
                  取消
                </button>{' '}
                <button
                  className="btn primary"
                  disabled={libSaving || libSel === ''}
                  onClick={() => void submitLibTask()}
                >
                  {' '}
                  {libSaving ? '创建任务中…' : '创建任务'}
                </button>{' '}
              </div>{' '}
            </div>{' '}
          </div>{' '}
        </div>
      )}
      {opsView && (
        <div className="s-overlay show">
          {' '}
          <div className="s-mask" onClick={() => setOpsView(null)} />{' '}
          <div
            style={{
              position: 'relative',
              zIndex: 1,
              width: 900,
              maxWidth: 'calc(100vw - 40px)',
              maxHeight: 'calc(100vh - 40px)',
              background: 'var(--panel)',
              border: '1px solid var(--border2)',
              borderRadius: 16,
              boxShadow: '0 24px 80px rgba(0,0,0,.55)',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
            }}
          >
            {' '}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                padding: '14px 18px',
                borderBottom: '1px solid var(--border)',
              }}
            >
              {' '}
              <span style={{ fontSize: 15, fontWeight: 600 }}> {opsView.title}</span>{' '}
              {opsData && opsData.file && (
                <span className="mono muted" style={{ fontSize: 11 }}>
                  {opsData.file}
                </span>
              )}
              <div style={{ flex: 1 }} />{' '}
              <input
                className="input"
                style={{ width: 200 }}
                placeholder="筛选动作/详情…"
                value={opsQ}
                onChange={(e) => setOpsQ(e.target.value)}
              />{' '}
              <button
                className="s-header x"
                onClick={() => setOpsView(null)}
                style={{
                  width: 28,
                  height: 28,
                  borderRadius: 28,
                  border: 'none',
                  background: 'none',
                  color: 'var(--text2)',
                  cursor: 'pointer',
                  fontSize: 14,
                }}
              >
                ✕
              </button>{' '}
            </div>{' '}
            <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '12px 18px' }}>
              {' '}
              {!opsData ? (
                <div className="loading">加载操作轨迹…</div>
              ) : opsData.ops.length === 0 ? (
                <div className="loading">该报告无操作轨迹（旧版生成的报告不含 ops 字段，重新遍历一次即可）</div>
              ) : (
                <table>
                  {' '}
                  <thead>
                    <tr>
                      <th style={{ width: 110 }}>时间</th>
                      <th style={{ width: 170 }}>动作</th>
                      <th>详情</th>
                    </tr>
                  </thead>{' '}
                  <tbody>
                    {' '}
                    {opsData.ops
                      .filter(
                        (o) => !opsQ || `${o.action} ${o.detail ?? ''}`.toLowerCase().includes(opsQ.toLowerCase()),
                      )
                      .map((o, i) => (
                        <tr key={i}>
                          {' '}
                          <td className="mono muted">{o.at}</td>{' '}
                          <td>
                            <span
                              className={`tag ${/点击|启动/.test(o.action) ? 'blue' : /判定|收录/.test(o.action) ? 'green' : /滑|返回|强杀|重启/.test(o.action) ? 'amber' : 'plain'}`}
                            >
                              {o.action}
                            </span>
                          </td>{' '}
                          <td className="muted" style={{ wordBreak: 'break-all' }}>
                            {o.detail ?? ''}
                          </td>{' '}
                        </tr>
                      ))}
                  </tbody>{' '}
                </table>
              )}
            </div>{' '}
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                padding: '10px 18px',
                borderTop: '1px solid var(--border)',
                fontSize: 11.5,
              }}
              className="muted"
            >
              {' '}
              <span>完整报告文件位于 workspace/explore/&lt;库名&gt;/ 目录</span>{' '}
              <button className="btn" onClick={() => setOpsView(null)}>
                关闭
              </button>{' '}
            </div>{' '}
          </div>{' '}
        </div>
      )}
      {repoDialog && (
        <RepoBrowser
          mode={repoDialog.mode}
          taskType={repoDialog.mode === 'input' ? repoDialog.type : undefined}
          targetLibId={repoDialog.mode === 'browse' ? repoDialog.libId : undefined}
          initialTab={repoDialog.mode === 'browse' ? repoDialog.tab : undefined}
          onClose={() => setRepoDialog(null)}
          onCreated={submitRepoUrl}
        />
      )}
    </>
  );
}
