import { useCallback, useEffect, useRef, useState } from 'react';
import type { Baseline, Library, Plan, TestCase } from 'shared';
import { api } from '../api';
import { Icon, type IconName } from '../components/Icon';

const TYPE_OPTIONS: Array<{ v: string; icon: IconName; label: string; desc: string }> = [
  { v: 'immediate', icon: 'bolt', label: '立即执行', desc: '创建后马上执行' },
  { v: 'scheduled', icon: 'calendar', label: '定时执行', desc: 'Cron 表达式周期执行' },
  { v: 'single', icon: 'flag', label: '单独执行', desc: '单个用例 / 单个库' },
  { v: 'batch', icon: 'box', label: '批量执行', desc: '多个用例 / 多个库' },
  { v: 'full', icon: 'grid', label: '全量执行', desc: '全部库用例（按系统配置抽样执行）' },
];

/** B1：基线模式选项（设计 §11.5）。pr 需要 B4 的 PR 同步，暂不可选但透出存在。 */
const BASELINE_MODES: Array<{ v: 'latest' | 'fixed' | 'pr'; icon: IconName; label: string; desc: string; disabled?: boolean }> = [
  { v: 'latest', icon: 'refresh', label: '最新可用', desc: '运行时取库最新基线；没有则按当前 HEAD 自动创建' },
  { v: 'fixed', icon: 'lock', label: '固定基线', desc: '每次都跑同一份代码（可复现回归）' },
  { v: 'pr', icon: 'branch', label: 'PR 合入基线', desc: '按 PR 合入提交建基线（需 PR 同步，暂未开放）', disabled: true },
];

const TYPE_TAG: Record<string, string> = { immediate: 'amber', scheduled: 'blue', single: 'green', batch: 'cyan', full: 'purple' };
const STATUS_TAG: Record<string, string> = { draft: 'gray', running: 'blue', done: 'green', failed: 'red', stopped: 'gray', cancelled: 'gray' };

export default function PlansPage() {
  const [plans, setPlans] = useState<Array<Plan & { typeLabel?: string; execStats?: { passed: number; failed: number; total: number } | null }>>([]);
  const [libs, setLibs] = useState<Library[]>([]);
  const [error, setError] = useState('');
  const [modal, setModal] = useState(false);
  const [form, setForm] = useState({ name: '', type: 'immediate', cron: '0 2 * * *', libraryId: 0, deviceIds: [1] as number[], failPolicy: 'continue', baselineMode: 'latest' as 'latest' | 'fixed' | 'pr', baselineLibId: 0, baselineId: 0 });
  // B1：固定基线选择 —— 选了库后加载该库 ready 基线列表
  const [baselineOptions, setBaselineOptions] = useState<Baseline[]>([]);
  const [baselineLoading, setBaselineLoading] = useState(false);
  // 跨库用例多选
  const [selCases, setSelCases] = useState<Map<number, { caseNo: string; name: string; libraryName: string }>>(new Map());
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerLib, setPickerLib] = useState(0);
  const [pickerCases, setPickerCases] = useState<TestCase[]>([]);
  const [pickerLoading, setPickerLoading] = useState(false);

  const load = useCallback(() => {
    api.plans().then(setPlans).catch((e) => setError(String((e as Error).message)));
  }, []);

  useEffect(() => {
    load();
    api.librariesAll().then((r) => setLibs(r.items)).catch(() => {});
  }, [load]);

  // 有运行中的计划时每 2 秒轮询刷新进度
  useEffect(() => {
    const anyRunning = plans.some((p) => p.status === 'running');
    if (!anyRunning) return;
    const timer = setInterval(load, 2000);
    return () => clearInterval(timer);
  }, [plans, load]);

  // B1：fixed 模式下按所选库加载基线选项（切库/切模式时清空已选基线）
  useEffect(() => {
    setBaselineOptions([]);
    if (form.baselineMode !== 'fixed' || !form.baselineLibId) return;
    setBaselineLoading(true);
    api.baselines(form.baselineLibId)
      .then((r) => setBaselineOptions(r.filter((b) => b.status === 'ready')))
      .catch(() => setBaselineOptions([]))
      .finally(() => setBaselineLoading(false));
  }, [form.baselineMode, form.baselineLibId]);

  const create = async () => {
    setError('');
    try {
      const scope = form.type === 'full'
        ? { libraryIds: [], caseIds: [] }
        : selCases.size > 0
          ? { libraryIds: [], caseIds: [...selCases.keys()] }
          : { libraryIds: form.libraryId ? [form.libraryId] : [], caseIds: [] };
      await api.createPlan({
        name: form.name || '未命名计划',
        type: form.type as 'immediate' | 'scheduled' | 'single' | 'batch' | 'full',
        cron: form.type === 'scheduled' ? form.cron : undefined,
        scope,
        deviceIds: form.deviceIds,
        failPolicy: form.failPolicy as Plan['failPolicy'],
        baselineMode: form.baselineMode,
        baselineId: form.baselineMode === 'fixed' ? form.baselineId : null,
      });
      setModal(false);
      setSelCases(new Map());
      load();
    } catch (e) { setError((e as Error).message); }
  };

  const openPicker = () => {
    setPickerOpen(true);
    const first = libs[0]?.id ?? 0;
    setPickerLib(first);
    if (first) loadPickerCases(first);
  };

  const loadPickerCases = (libraryId: number) => {
    setPickerLoading(true);
    api.cases(libraryId, { page: 1, pageSize: 200 })
      .then((r) => { setPickerCases(r.items); })
      .catch((e) => setError(String((e as Error).message)))
      .finally(() => setPickerLoading(false));
  };

  const toggleCase = (c: TestCase, libName: string) => {
    setSelCases((prev) => {
      const next = new Map(prev);
      if (next.has(c.id)) next.delete(c.id);
      else next.set(c.id, { caseNo: c.caseNo, name: c.name, libraryName: libName });
      return next;
    });
  };

  const runNow = async (id: number) => {
    setError('');
    try {
      await api.runPlan(id);
      load();
      void pollRunning(id);
    } catch (e) { setError((e as Error).message); }
  };

  // 取消执行（批次 4）：请求落库，执行器处理完当前用例后停止并把计划置为「已取消」
  const cancelRun = async (id: number) => {
    setError('');
    try {
      await api.cancelPlan(id);
      load();
    } catch (e) { setError((e as Error).message); }
  };

  // 点击立即执行后短周期轮询（即使列表暂无 running 状态也先拉几次）
  const pollRunning = async (id: number): Promise<void> => {
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      try { await api.plans().then(setPlans); } catch { /* 忽略 */ }
      const p = plansRef.current.find((x) => x.id === id);
      if (!p || p.status !== 'running') break;
    }
    load();
  };

  const plansRef = useRef(plans);
  useEffect(() => { plansRef.current = plans; }, [plans]);

  const remove = async (id: number) => {
    try { await api.deletePlan(id); load(); } catch (e) { setError((e as Error).message); }
  };

  return (
    <>
      <div className="page-head">
        <div className="page-head-main">
          <div className="page-title">执行计划</div>
          <div className="page-desc">严格真机执行绑定脚本：直接运行用例绑定的 Python/Hypium 自动化脚本，未绑定脚本的用例自动跳过；设备未连接时计划失败并提示原因</div>
        </div>
        <div className="page-head-actions">
          <button className="btn primary" onClick={() => setModal(true)}>＋ 新建执行计划</button>
        </div>
      </div>

      {error && <div className="error">{error}</div>}

      <section className="tk-panel">
        <div className="tk-panel-head">
          <span className="label">01 / Plans</span>
          <span className="t">执行计划</span>
          <span className="aside">{plans.length} 个计划 · 真机执行</span>
        </div>
        {plans.length === 0 ? (
          <div className="loading">暂无执行计划</div>
        ) : (
          <div className="tk-list">
            {plans.map((p, i) => (
              <div key={p.id} className="tk-row">
                <span className="no">{String(i + 1).padStart(2, '0')}</span>
                <div className="body">
                  <b>
                    {p.name}
                    <span className="tag" style={{ marginLeft: 8 }}>{p.typeLabel ?? p.type}</span>
                  </b>
                  <div className="meta">
                    {p.planNo} · {p.type === 'full' ? '全量' : p.type === 'scheduled' ? `cron ${p.cron}` : p.type}
                    {p.scriptMode ? ` · ${p.scriptMode === 'script' ? '绑定脚本' : '用例步骤'}` : ''}
                    {' · 基线 '}{p.baselineMode === 'fixed' ? `固定 ${p.baselineId ? `#${p.baselineId}` : ''}` : (p.baselineMode ?? 'latest') === 'latest' ? '最新可用' : p.baselineMode}
                    · 创建于 {p.createdAt}
                  </div>
                  {p.status === 'failed' && p.error && (
                    <div className="note" style={{ color: 'var(--red)' }}>{p.error}</div>
                  )}
                  {(p.status === 'running' || (typeof p.progress === 'number' && p.progress > 0 && p.progress < 100)) && (
                    <div style={{ marginTop: 10, padding: '8px 10px', background: 'var(--tk-hover)', border: '1px solid var(--tk-hairline)' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 11.5 }}>
                        <span className={`tk-status ${p.status === 'running' ? 'is-warn live' : 'is-mute'}`}>{p.progress ?? 0}%</span>
                        <span className="muted" style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {p.progressNote || (p.status === 'running' ? '执行中…' : '')}
                        </span>
                        {p.status === 'running' && <span className="ana-spinner" />}
                      </div>
                      <div className="progress" style={{ height: 4, marginTop: 7 }}>
                        <i style={{ display: 'block', height: '100%', width: `${Math.max(2, Math.min(100, p.progress ?? 0))}%`, background: p.status === 'failed' ? 'var(--red)' : 'var(--tk-ink)', transition: 'width .5s' }} />
                      </div>
                    </div>
                  )}
                </div>
                <div className="side">
                  {p.execStats && (
                    <span style={{ display: 'inline-flex', gap: 10 }}>
                      <span className="tk-status is-ok">通过 {p.execStats.passed}</span>
                      <span className="tk-status is-bad">失败 {p.execStats.failed}</span>
                      <span className="tk-status is-mute">共 {p.execStats.total}</span>
                    </span>
                  )}
                  <span className="tk-status is-mute">{p.status === 'cancelled' ? '已取消' : p.status}</span>
                  <span style={{ display: 'inline-flex', gap: 6 }}>
                    {p.status === 'running' ? (
                      <button className="btn sm ghost" onClick={() => void cancelRun(p.id)}>■ 取消执行</button>
                    ) : (
                      <button className="btn sm" onClick={() => runNow(p.id)}>▶ 立即执行</button>
                    )}
                    <button className="btn sm ghost" onClick={() => remove(p.id)}>删除</button>
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {modal && (
        <div className="drawer-mask show" onClick={(e) => { if (e.target === e.currentTarget) setModal(false); }}>
          <div className="drawer" style={{ width: 720 }}>
            <div className="drawer-h">
              <span style={{ fontWeight: 600, fontSize: 14.5 }}>新建执行计划</span>
              <span className="x" onClick={() => setModal(false)}>✕</span>
            </div>
            <div className="drawer-b">
              <div className="s-field" style={{ marginBottom: 12 }}>
                <div className="fl"><div className="ft">计划名称</div></div>
                <input className="input" style={{ flex: 1 }} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="如 clock-ohos 回归执行" />
              </div>
              <div className="s-field" style={{ marginBottom: 12, alignItems: 'flex-start' }}>
                <div className="fl"><div className="ft">执行类型</div></div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8, flex: 1 }}>
                  {TYPE_OPTIONS.map((t) => (
                    <div
                      key={t.v}
                      style={{ border: `1px solid ${form.type === t.v ? 'var(--accent)' : 'var(--border2)'}`, background: form.type === t.v ? 'var(--accent-dim)' : 'transparent', borderRadius: 2, padding: '10px 12px', cursor: 'pointer' }}
                      onClick={() => setForm({ ...form, type: t.v })}
                    >
                      <div style={{ fontWeight: 600, fontSize: 12.3, display: 'flex', alignItems: 'center', gap: 6 }}>
                        <Icon name={t.icon} size={13} />{t.label}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 3 }}>{t.desc}</div>
                    </div>
                  ))}
                </div>
              </div>
              {form.type === 'scheduled' && (
                <div className="s-field" style={{ marginBottom: 12 }}>
                  <div className="fl"><div className="ft">Cron 表达式</div></div>
                  <input className="input mono" style={{ flex: 1 }} value={form.cron} onChange={(e) => setForm({ ...form, cron: e.target.value })} />
                </div>
              )}
              {form.type !== 'full' && (
                <div className="s-field" style={{ marginBottom: 12 }}>
                  <div className="fl"><div className="ft">选择范围</div></div>
                  <select className="select" style={{ flex: 1 }} value={form.libraryId} onChange={(e) => setForm({ ...form, libraryId: Number(e.target.value) })}>
                    <option value={0}>全部库</option>
                    {libs.map((l) => <option key={l.id} value={l.id}>{l.name}（{l.caseCount} 用例）</option>)}
                  </select>
                </div>
              )}
              {form.type !== 'full' && (
                <div className="s-field" style={{ marginBottom: 12, alignItems: 'flex-start' }}>
                  <div className="fl"><div className="ft">指定用例（可跨库多选）</div></div>
                  <div style={{ flex: 1 }}>
                    <button className="btn sm" onClick={openPicker}>选择用例{selCases.size > 0 ? `（已选 ${selCases.size} 条）` : ''}</button>
                    {selCases.size > 0 && (
                      <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 140, overflowY: 'auto' }}>
                        {[...selCases.entries()].map(([id, c]) => (
                          <div key={id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, border: '1px solid var(--border)', borderRadius: 2, padding: '4px 8px' }}>
                            <span className="muted" style={{ flexShrink: 0 }}>{c.libraryName}</span>
                            <span className="mono" style={{ color: 'var(--accent2)', flexShrink: 0 }}>{c.caseNo}</span>
                            <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.name}</span>
                            <span className="link" style={{ color: 'var(--red)' }} onClick={() => setSelCases((prev) => { const n = new Map(prev); n.delete(id); return n; })}>移除</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
              <div className="s-field" style={{ marginBottom: 12 }}>
                <div className="fl"><div className="ft">失败处理</div></div>
                <select className="select" style={{ flex: 1 }} value={form.failPolicy} onChange={(e) => setForm({ ...form, failPolicy: e.target.value })}>
                  <option value="continue">停止当前用例，继续后续</option>
                  <option value="abort_library">整库失败即中止</option>
                  <option value="retry_twice">失败自动重试 2 次</option>
                </select>
              </div>
              <div className="s-field" style={{ marginBottom: 12, alignItems: 'flex-start' }}>
                <div className="fl"><div className="ft">测试基线</div></div>
                <div style={{ flex: 1 }}>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 8 }}>
                    {BASELINE_MODES.map((m) => (
                      <div
                        key={m.v}
                        title={m.disabled ? '需要 PR 同步能力（B4 阶段），当前版本暂未开放' : m.desc}
                        style={{
                          border: `1px solid ${form.baselineMode === m.v ? 'var(--accent)' : 'var(--border2)'}`,
                          background: form.baselineMode === m.v ? 'var(--accent-dim)' : 'transparent',
                          opacity: m.disabled ? 0.45 : 1,
                          cursor: m.disabled ? 'not-allowed' : 'pointer',
                          borderRadius: 2, padding: '9px 11px',
                        }}
                        onClick={() => { if (!m.disabled) setForm({ ...form, baselineMode: m.v, baselineId: 0 }); }}
                      >
                        <div style={{ fontWeight: 600, fontSize: 12.2, display: 'flex', alignItems: 'center', gap: 6 }}>
                          <Icon name={m.icon} size={13} />{m.label}
                        </div>
                        <div style={{ fontSize: 10.8, color: 'var(--text3)', marginTop: 3 }}>{m.disabled ? '（暂未开放）' : m.desc}</div>
                      </div>
                    ))}
                  </div>
                  {form.baselineMode === 'fixed' && (
                    <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                      <select className="select" style={{ flex: 1 }} value={form.baselineLibId} onChange={(e) => setForm({ ...form, baselineLibId: Number(e.target.value), baselineId: 0 })}>
                        <option value={0}>选择库…</option>
                        {libs.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                      </select>
                      <select
                        className="select"
                        style={{ flex: 1.4 }}
                        value={form.baselineId}
                        onChange={(e) => setForm({ ...form, baselineId: Number(e.target.value) })}
                        disabled={!form.baselineLibId || baselineLoading}
                      >
                        <option value={0}>{baselineLoading ? '加载基线…' : !form.baselineLibId ? '先选择库' : baselineOptions.length === 0 ? '该库暂无可用基线（可先到「测试基线」创建）' : '选择基线…'}</option>
                        {baselineOptions.map((b) => (
                          <option key={b.id} value={b.id}>{b.baselineNo} · {b.versionLabel || b.commitSha.slice(0, 8)}</option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>
              </div>
              <div className="s-field" style={{ marginBottom: 12 }}>
                <div className="fl"><div className="ft">脚本绑定</div></div>
                <div className="muted" style={{ fontSize: 11.8, lineHeight: 1.7 }}>
                  计划只执行<b>已绑定自动化脚本（Python/Hypium）</b>的用例，未绑定的自动跳过。
                  绑定方式：任务页「用例转自动化脚本」批量生成，或「自动化脚本」页手工新建 &lt;用例编号&gt;.py。
                  脚本经 xdevice 在真机执行，结果从 Hypium 报告解析回填。
                </div>
              </div>
              <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 16 }}>
                <button className="btn" onClick={() => setModal(false)}>取消</button>
                {/* fixed 模式必须选好基线才可提交（后端同样强校验，这里前置拦截避免报错弹条） */}
                <button
                  className="btn primary"
                  disabled={form.baselineMode === 'fixed' && !form.baselineId}
                  title={form.baselineMode === 'fixed' && !form.baselineId ? '固定基线模式需先选择库与基线' : ''}
                  onClick={create}
                >
                  创建计划
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {pickerOpen && (
        <div className="drawer-mask show" onClick={(e) => { if (e.target === e.currentTarget) setPickerOpen(false); }}>
          <div className="drawer" style={{ width: 680 }}>
            <div className="drawer-h">
              <span style={{ fontWeight: 600, fontSize: 14.5 }}>选择用例（可跨库多选，勾选后加入执行范围）</span>
              <span className="x" onClick={() => setPickerOpen(false)}>✕</span>
            </div>
            <div className="drawer-b">
              <div style={{ display: 'flex', gap: 10, marginBottom: 10, alignItems: 'center' }}>
                <select
                  className="select"
                  style={{ width: 260 }}
                  value={pickerLib}
                  onChange={(e) => { const id = Number(e.target.value); setPickerLib(id); loadPickerCases(id); }}
                >
                  {libs.map((l) => <option key={l.id} value={l.id}>{l.name}（{l.caseCount} 用例）</option>)}
                </select>
                <span className="muted" style={{ fontSize: 12 }}>已选 {selCases.size} 条</span>
                <div style={{ flex: 1 }} />
                <button className="btn primary sm" onClick={() => setPickerOpen(false)}>完成</button>
              </div>
              {pickerLoading ? (
                <div className="loading">加载用例…</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 380, overflowY: 'auto' }}>
                  {pickerCases.map((c) => {
                    const libName = libs.find((l) => l.id === c.libraryId)?.name ?? '';
                    const checked = selCases.has(c.id);
                    return (
                      <div
                        key={c.id}
                        onClick={() => toggleCase(c, libName)}
                        style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', borderRadius: 2, border: `1px solid ${checked ? 'var(--accent)' : 'var(--border)'}`, background: checked ? 'var(--accent-dim)' : 'transparent', cursor: 'pointer', fontSize: 12.5 }}
                      >
                        <span style={{ width: 18, textAlign: 'center', color: checked ? 'var(--accent2)' : 'var(--text3)' }}>{checked ? '✓' : ''}</span>
                        <span className="mono" style={{ color: 'var(--accent2)', width: 90, flexShrink: 0 }}>{c.caseNo}</span>
                        <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{c.name}</span>
                        <span className={`tag ${c.source === '真机遍历' ? 'green' : 'plain'}`}>{c.source}</span>
                      </div>
                    );
                  })}
                  {pickerCases.length === 0 && <div className="muted" style={{ fontSize: 12.5, padding: 12 }}>该库暂无用例</div>}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
