import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Library, Prompt } from 'shared';
import { api } from '../api';
import { Icon } from '../components/Icon';

/**
 * 智能体（原「Agent 绑定」，P10）—— 按 deepseek-harness 的列表页信息设计重做。
 *
 * 设计取舍（与旧版"阶段表格"的差别）：
 *   · 旧版是一张极密表格（阶段/输入输出/生效/来源/操作 五列），扫读成本高，
 *     而且"看某库的生效情况"和"改绑定的作用域"挤在同一个库下拉里，容易误操作；
 *   · 新版按 DSH 的能力列表来：一张卡 = 一个阶段（智能体角色），
 *     卡片上只放「是什么 + 现在用谁 + 被谁覆盖」这三件事，
 *     配置收进抽屉（作用域 / 实现方式 / 模型 / 温度），一屏只回答一个问题。
 *
 * 关键概念（设计 §8.1）：**阶段即接口**。阶段的输入输出是固定约定，
 * 用哪个 agent 实现可随时切换；切换即生效，历史任务的轨迹里记录了当时的绑定。
 */
interface Binding {
  stage: string; kind: string; source: string; scope: string; libraryId: number | null;
  promptId: number | null; skillPath: string; model: string; params: Record<string, unknown>; externalCmd: string;
  def: { stage: string; label: string; builtinRole: string; input: string; output: string; knowledgeKinds: string[]; knowledgeBudget: number };
  raw: Record<string, unknown> | null;
  /** 最近一次变更（谁、什么时候、从什么改成什么）；内置默认且没被改过时为 null */
  lastChange: { actor: string; action: string; at: string; summary: string } | null;
}

interface Snapshot {
  kind: string; promptId: number | null; skillPath: string; model: string;
  externalCmd: string; params: Record<string, unknown>; enabled: boolean;
}

interface AuditEntry {
  id: number; stage: string; scope: 'global' | 'library'; libraryId: number | null;
  action: string; actor: string; before: Snapshot | null; after: Snapshot | null; createdAt: string;
}

/** 两个快照的差异，人读一句话（与后端 diffSnapshots 同规则，前端只用于展示）。 */
function diffLabel(a: Snapshot | null, b: Snapshot | null): string {
  if (!a) return '新建绑定';
  if (!b) return '删除绑定';
  const parts: string[] = [];
  if (a.kind !== b.kind) parts.push(`实现 ${a.kind} → ${b.kind}`);
  if (a.promptId !== b.promptId) parts.push(`prompt ${a.promptId ?? '无'} → ${b.promptId ?? '无'}`);
  if (a.skillPath !== b.skillPath) parts.push(`skill ${a.skillPath || '无'} → ${b.skillPath || '无'}`);
  if (a.model !== b.model) parts.push(`model ${a.model || '默认'} → ${b.model || '默认'}`);
  if (a.externalCmd !== b.externalCmd) parts.push(`cmd ${a.externalCmd || '无'} → ${b.externalCmd || '无'}`);
  if (a.enabled !== b.enabled) parts.push(b.enabled ? '启用' : '停用');
  if (JSON.stringify(a.params ?? {}) !== JSON.stringify(b.params ?? {})) parts.push('参数变化');
  return parts.length > 0 ? parts.join('；') : '无实质变更';
}

interface Override {
  id: number; stage: string; scope: 'global' | 'library'; libraryId: number | null; libraryName: string;
  kind: string; promptId: number | null; skillPath: string; model: string;
  externalCmd: string; updatedAt: string; enabled: boolean;
}

const KIND_LABEL: Record<string, string> = {
  builtin: '内置 Agent', prompt: '自写 Prompt', skill: '自写 Skill', external: '外部 Agent',
};

type Filter = 'all' | 'overridden' | 'builtin';

interface EditState {
  stage: string;
  label: string;
  scope: 'global' | 'library';
  libraryId: number | '';
  kind: string;
  promptId: string;
  skillPath: string;
  model: string;
  externalCmd: string;
  temperature: string;
}

export default function AgentBindingsPage() {
  const [libs, setLibs] = useState<Library[]>([]);
  const [models, setModels] = useState<Array<{ id: number; name: string; provider: string; isDefault: boolean }>>([]);
  const [prompts, setPrompts] = useState<Prompt[]>([]);
  /** 正在预览的内置提示词（只读） */
  const [viewPrompt, setViewPrompt] = useState<Prompt | null>(null);
  /** 「以哪个库的视角看生效绑定」——只影响读，不影响写（写在抽屉里显式选作用域）。 */
  const [viewLib, setViewLib] = useState<number | null>(null);
  const [bindings, setBindings] = useState<Binding[]>([]);
  const [overrides, setOverrides] = useState<Override[]>([]);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [showAudit, setShowAudit] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [q, setQ] = useState('');
  const [edit, setEdit] = useState<EditState | null>(null);

  useEffect(() => {
    api.librariesAll().then((r) => setLibs(r.items)).catch(() => {});
    api.models().then((r) => setModels(r.map((m) => ({ id: m.id, name: m.name, provider: m.provider, isDefault: m.isDefault })))).catch(() => {});
    api.prompts().then(setPrompts).catch(() => {});
  }, []);

  const load = useCallback((libId: number | null) => {
    setLoading(true);
    setError('');
    Promise.all([api.agentBindings(libId ?? undefined), api.agentOverrides(), api.agentAudit({ limit: 30 })])
      .then(([b, o, a]) => {
        setBindings(b.bindings);
        setOverrides(o.bindings);
        setAudit(a.entries);
      })
      .catch((e) => setError(String((e as Error).message)))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => { load(viewLib); }, [viewLib, load]);

  /** 某阶段的覆盖情况：全局有没有、哪些库覆盖了。 */
  const overridesByStage = useMemo(() => {
    const m = new Map<string, { global: Override | null; libraries: Override[] }>();
    for (const o of overrides) {
      const cur = m.get(o.stage) ?? { global: null, libraries: [] };
      if (o.scope === 'global') cur.global = o;
      else cur.libraries.push(o);
      m.set(o.stage, cur);
    }
    return m;
  }, [overrides]);

  const rows = useMemo(() => {
    const kw = q.trim().toLowerCase();
    return bindings
      .map((b) => {
        const ov = overridesByStage.get(b.stage);
        const overridden = Boolean(ov && (ov.global || ov.libraries.length > 0));
        return { b, ov, overridden };
      })
      .filter(({ b, overridden }) => {
        if (filter === 'overridden' && !overridden) return false;
        if (filter === 'builtin' && b.kind !== 'builtin') return false;
        if (!kw) return true;
        return (
          b.def.label.toLowerCase().includes(kw) ||
          b.stage.toLowerCase().includes(kw) ||
          b.def.builtinRole.toLowerCase().includes(kw)
        );
      });
  }, [bindings, overridesByStage, filter, q]);

  const overriddenCount = useMemo(
    () => bindings.filter((b) => {
      const ov = overridesByStage.get(b.stage);
      return Boolean(ov && (ov.global || ov.libraries.length > 0));
    }).length,
    [bindings, overridesByStage],
  );

  const openEdit = (b: Binding) => {
    setMsg('');
    setError('');
    const ov = overridesByStage.get(b.stage);
    // 优先编辑"当前视角"下的那条：选了库就先给库覆盖，否则给全局覆盖，再否则新建
    const target =
      (viewLib && ov?.libraries.find((x) => x.libraryId === viewLib)) ||
      ov?.global ||
      null;
    setEdit({
      stage: b.stage,
      label: b.def.label,
      scope: target?.scope ?? (viewLib ? 'library' : 'global'),
      libraryId: target?.libraryId ?? viewLib ?? '',
      kind: target?.kind ?? b.kind,
      promptId: target?.promptId ? String(target.promptId) : b.promptId ? String(b.promptId) : '',
      skillPath: target?.skillPath ?? b.skillPath,
      model: target?.model ?? b.model,
      externalCmd: target?.externalCmd ?? b.externalCmd,
      temperature: String((b.params.temperature as number | undefined) ?? ''),
    });
  };

  const save = async () => {
    if (!edit) return;
    if (edit.scope === 'library' && edit.libraryId === '') {
      setError('按库绑定必须选择一个库');
      return;
    }
    setBusy(true);
    setError('');
    setMsg('');
    try {
      const params: Record<string, unknown> = {};
      if (edit.temperature.trim()) params.temperature = Number(edit.temperature);
      await api.upsertAgentBinding({
        stage: edit.stage,
        scope: edit.scope,
        libraryId: edit.scope === 'library' ? Number(edit.libraryId) : undefined,
        kind: edit.kind as 'builtin' | 'prompt' | 'skill' | 'external',
        promptId: edit.promptId ? Number(edit.promptId) : undefined,
        skillPath: edit.skillPath,
        model: edit.model,
        externalCmd: edit.externalCmd,
        params,
      });
      setMsg(`已保存：${edit.label} → ${KIND_LABEL[edit.kind]}（下一个任务即生效）`);
      setEdit(null);
      load(viewLib);
    } catch (e) {
      setError(String((e as Error).message));
    } finally {
      setBusy(false);
    }
  };

  const removeOverride = async (id: number, label: string) => {
    setError('');
    setMsg('');
    try {
      await api.deleteAgentBinding(id);
      setMsg(`已删除「${label}」的覆盖，回到上一级默认`);
      load(viewLib);
    } catch (e) {
      setError(String((e as Error).message));
    }
  };

  const checkExternal = async (cmd: string) => {
    setError('');
    setMsg('');
    try {
      const r = await api.externalCmdCheck(cmd);
      setMsg(r.available ? `命令可用：${r.reason}` : r.reason);
    } catch (e) {
      setError(String((e as Error).message));
    }
  };

  return (
    <>
      <div className="page-head">
        <div className="page-head-main">
          <h1 className="page-title">智能体</h1>
          <div className="page-desc">
            阶段即接口：每个阶段的输入输出是固定约定，用哪个智能体实现可随时切换。
            优先级 <b>按库绑定 &gt; 全局绑定 &gt; 内置默认</b>，切换即生效，历史任务可追溯到当时的绑定。
          </div>
        </div>
        <div className="page-head-actions">
          <select
            className="input"
            style={{ width: 200 }}
            value={viewLib ?? ''}
            onChange={(e) => setViewLib(e.target.value === '' ? null : Number(e.target.value))}
            title="切换视角：看某个库时，生效绑定会叠加该库的覆盖"
          >
            <option value="">视角：全局</option>
            {libs.map((l) => (
              <option key={l.id} value={l.id}>视角：{l.name}</option>
            ))}
          </select>
        </div>
      </div>

      {error && <div className="error">{error}</div>}
      {msg && <div className="ok">✓ {msg}</div>}

      {/* 筛选行：分段 + 搜索（对齐 DSH 自动化任务页的页内筛选） */}
      <div className="ag-toolbar">
        <div className="ag-seg" role="tablist">
          {([
            ['all', '全部', bindings.length],
            ['overridden', '已覆盖', overriddenCount],
            ['builtin', '仅内置', bindings.length - overriddenCount],
          ] as Array<[Filter, string, number]>).map(([k, label, n]) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={filter === k}
              className={filter === k ? 'on' : ''}
              onClick={() => setFilter(k)}
            >
              {label}
              <span className="ag-count">{n}</span>
            </button>
          ))}
        </div>
        <div className="ag-search">
          <Icon name="search" size={13} />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="搜索阶段 / 角色…"
            aria-label="搜索智能体阶段"
          />
        </div>
      </div>

      {loading ? (
        <div className="loading">加载中…</div>
      ) : rows.length === 0 ? (
        <div className="ag-empty">
          <Icon name="agents" size={26} />
          <b>{filter === 'overridden' ? '还没有任何覆盖' : '没有匹配的阶段'}</b>
          <p>
            {filter === 'overridden'
              ? '所有阶段都在用内置智能体。需要为某个库换实现时，点开任意一张卡配置「按库绑定」。'
              : '换个关键词，或切回「全部」看看。'}
          </p>
          {filter === 'overridden' && (
            <button className="btn" type="button" onClick={() => setFilter('all')}>看全部阶段</button>
          )}
        </div>
      ) : (
        <div className="ag-list">
          {rows.map(({ b, ov, overridden }) => {
            const builtinPrompt = prompts.find((p) => p.builtin && p.role === b.def.builtinRole);
            return (
            <article className={`ag-card ${overridden ? 'is-over' : ''}`} key={b.stage}>
              <div className="ag-card-main">
                <div className="ag-card-head">
                  <h3 className="ag-card-title">{b.def.label}</h3>
                  <span className="ag-stage mono">{b.stage}</span>
                  <span className="ag-role">内置角色：{b.def.builtinRole}</span>
                </div>
                <p className="ag-io">
                  {b.def.input}
                  <span className="ag-arrow">→</span>
                  <span className="mono">{b.def.output}</span>
                </p>
                {/* 内置 prompt 的一句话摘要：让"这个阶段默认交给谁"可读，不用跳去 Prompt 页 */}
                {builtinPrompt && (
                  <p className="ag-prompt-line">
                    {firstSentence(builtinPrompt.content)}
                    <button
                      className="link ag-prompt-link"
                      type="button"
                      onClick={() => setViewPrompt(builtinPrompt)}
                    >
                      看提示词
                    </button>
                  </p>
                )}
                {/* 谁把它改成现在这样：出问题时这是第一手线索 */}
                {b.lastChange && (
                  <p className="ag-change" title={b.lastChange.summary}>
                    <Icon name="activity" size={11} />
                    最近变更 {b.lastChange.actor} · {b.lastChange.at} · {b.lastChange.summary}
                  </p>
                )}
                <div className="ag-card-meta">
                  <span className={`ag-kind ${b.kind}`}>{KIND_LABEL[b.kind] ?? b.kind}</span>
                  <span className="ag-source">{b.source}</span>
                  {b.promptId ? <span className="ag-chip mono">prompt #{b.promptId}</span> : null}
                  {b.model ? <span className="ag-chip mono">{b.model}</span> : null}
                  {b.externalCmd ? <span className="ag-chip mono">{b.externalCmd}</span> : null}
                  {b.def.knowledgeBudget > 0 && (
                    <span className="ag-chip">知识注入 {b.def.knowledgeBudget} 字</span>
                  )}
                </div>
              </div>
              <div className="ag-card-side">
                {/* 覆盖情况一眼可见：全局 1 条 + 若干库 */}
                <div className="ag-over">
                  {ov?.global && (
                    <span className="ag-over-global" title={`全局绑定：${KIND_LABEL[ov.global.kind] ?? ov.global.kind}`}>
                      全局已覆盖
                    </span>
                  )}
                  {ov && ov.libraries.length > 0 && (
                    <span
                      className="ag-over-libs"
                      title={ov.libraries.map((x) => `${x.libraryName || `库 #${x.libraryId}`}：${KIND_LABEL[x.kind] ?? x.kind}`).join('\n')}
                    >
                      {ov.libraries.length} 个库覆盖
                    </span>
                  )}
                  {!overridden && <span className="ag-over-none">未覆盖</span>}
                </div>
                <button className="btn" type="button" onClick={() => openEdit(b)}>
                  配置
                </button>
                {ov && (ov.global || ov.libraries.length > 0) && (
                  <button
                    className="link ag-restore"
                    type="button"
                    onClick={() => {
                      const target = ov.global ?? ov.libraries[0];
                      if (target) void removeOverride(target.id, b.def.label);
                    }}
                  >
                    恢复默认
                  </button>
                )}
              </div>
            </article>
            );
          })}
        </div>
      )}

      {/* 变更记录：默认收起，需要追"谁改的"时展开 */}
      <section className="ag-audit">
        <button className="ag-audit-head" type="button" onClick={() => setShowAudit((v) => !v)} aria-expanded={showAudit}>
          <Icon name="activity" size={13} />
          <b>变更记录</b>
          <span className="ag-count">{audit.length}</span>
          <span className="ag-audit-hint">谁在什么时候把哪个阶段从什么改成了什么</span>
          <span className="ag-audit-toggle">{showAudit ? '收起' : '展开'}</span>
        </button>
        {showAudit &&
          (audit.length === 0 ? (
            <p className="set-hint" style={{ padding: '10px 14px' }}>
              还没有任何绑定变更。所有阶段都在用内置智能体。
            </p>
          ) : (
            <ul className="ag-audit-list">
              {audit.map((e) => (
                <li key={e.id} className="ag-audit-item">
                  <span className={`ag-audit-action ${e.action}`}>{e.action === 'create' ? '新建' : e.action === 'delete' ? '删除' : '修改'}</span>
                  <span className="ag-audit-stage">{e.stage}</span>
                  <span className="ag-audit-what">{diffLabel(e.before, e.after)}</span>
                  <span className="ag-audit-by">
                    {e.actor}
                    {e.scope === 'library' ? ` · 库 #${e.libraryId}` : ' · 全局'}
                  </span>
                  <span className="ag-audit-time mono">{e.createdAt}</span>
                </li>
              ))}
            </ul>
          ))}
      </section>

      {/* 内置提示词预览（只读）：列表里只放一句摘要，长文本不挤压卡片 */}
      {viewPrompt && (
        <div className="drawer-mask show" onClick={(e) => { if (e.target === e.currentTarget) setViewPrompt(null); }}>
          <div className="drawer" style={{ maxWidth: 640 }}>
            <div className="drawer-h">
              <b>{viewPrompt.name}</b>
              <span className="mono" style={{ marginLeft: 8, fontSize: 11, opacity: 0.7 }}>{viewPrompt.role}</span>
              <span className="x" onClick={() => setViewPrompt(null)}>✕</span>
            </div>
            <div className="drawer-b">
              <div className="agent-meta">
                <span className="s-rowTag">v{viewPrompt.version}</span>
                {viewPrompt.builtin && <span className="s-rowTag">内置</span>}
                {viewPrompt.skill && <span className="s-rowTag">{truncate(viewPrompt.skill, 40)}</span>}
              </div>
              <pre className="agent-prompt">{viewPrompt.content}</pre>
              <p className="set-hint" style={{ marginTop: 12 }}>
                提示词在「配置 → Prompt」里维护；这里是只读预览。想给某个库换实现，用卡片上的「配置」。
              </p>
            </div>
          </div>
        </div>
      )}

      {edit && (
        <div className="drawer-mask show" onClick={(e) => { if (e.target === e.currentTarget) setEdit(null); }}>
          <div className="drawer" style={{ maxWidth: 640 }}>
            <div className="drawer-h">
              <b>{edit.label}</b>
              <span className="mono" style={{ marginLeft: 8, fontSize: 11, opacity: 0.7 }}>{edit.stage}</span>
              <span className="x" onClick={() => setEdit(null)}>✕</span>
            </div>
            <div className="drawer-b">
              <div className="set-field">
                <div className="set-label-row"><label className="set-label">作用范围</label></div>
                <select
                  className="select"
                  value={edit.scope}
                  onChange={(e) => setEdit({ ...edit, scope: e.target.value as 'global' | 'library' })}
                >
                  <option value="global">全局（所有库的默认实现）</option>
                  <option value="library">按库（只对某个库生效，优先级更高）</option>
                </select>
                <p className="set-hint">按库绑定会盖住全局与内置；想撤销就把作用范围改回"回到默认"或点卡片上的「恢复默认」。</p>
              </div>

              {edit.scope === 'library' && (
                <div className="set-field">
                  <div className="set-label-row"><label className="set-label">目标库</label></div>
                  <select
                    className="select"
                    value={edit.libraryId}
                    onChange={(e) => setEdit({ ...edit, libraryId: e.target.value === '' ? '' : Number(e.target.value) })}
                  >
                    <option value="">请选择库…</option>
                    {libs.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                  </select>
                </div>
              )}

              <div className="set-field">
                <div className="set-label-row"><label className="set-label">实现方式</label></div>
                <select className="select" value={edit.kind} onChange={(e) => setEdit({ ...edit, kind: e.target.value })}>
                  <option value="builtin">内置 Agent（随包发布的 prompt）</option>
                  <option value="prompt">自写 Prompt（从 Prompt 管理里选）</option>
                  <option value="skill">自写 Skill（skills/ 下的 SKILL.md）</option>
                  <option value="external">外部 Agent（命令行 / MCP）</option>
                </select>
                <p className="set-hint">四种实现共用同一个输入输出约定，所以可以随时互换而不影响上下游。</p>
              </div>

              {edit.kind === 'prompt' && (
                <div className="set-field">
                  <div className="set-label-row"><label className="set-label">Prompt 模板</label></div>
                  <select className="select" value={edit.promptId} onChange={(e) => setEdit({ ...edit, promptId: e.target.value })}>
                    <option value="">请选择…</option>
                    {prompts.map((p) => <option key={p.id} value={p.id}>{p.name}（{p.role}）</option>)}
                  </select>
                </div>
              )}

              {edit.kind === 'skill' && (
                <div className="set-field">
                  <div className="set-label-row"><label className="set-label">Skill 路径</label></div>
                  <input
                    className="input mono"
                    value={edit.skillPath}
                    placeholder="skills/my-stage/SKILL.md"
                    onChange={(e) => setEdit({ ...edit, skillPath: e.target.value })}
                  />
                  <p className="set-hint">相对于技能根目录。技能锁启用时，被篡改或未纳管的技能会被拒绝加载。</p>
                </div>
              )}

              {edit.kind === 'external' && (
                <div className="set-field">
                  <div className="set-label-row"><label className="set-label">外部命令</label></div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      className="input mono"
                      style={{ flex: 1 }}
                      value={edit.externalCmd}
                      placeholder="devecocli …"
                      onChange={(e) => setEdit({ ...edit, externalCmd: e.target.value })}
                    />
                    <button className="btn" type="button" onClick={() => void checkExternal(edit.externalCmd)}>检测</button>
                  </div>
                  <p className="set-hint">平台把本阶段的输入交给它，并对输出做 Schema 校验；「检测」只确认命令在 PATH 里，不会真调用。</p>
                </div>
              )}

              <div className="set-field">
                <div className="set-label-row"><label className="set-label">模型</label></div>
                <select className="select" value={edit.model} onChange={(e) => setEdit({ ...edit, model: e.target.value })}>
                  <option value="">跟随默认（系统配置里的默认模型）</option>
                  {models.map((m) => (
                    <option key={m.id} value={m.name}>
                      {m.name} · {m.provider}{m.isDefault ? ' · 默认' : ''}
                    </option>
                  ))}
                </select>
                <p className="set-hint">只改这个阶段用哪个模型，不影响全局配置。</p>
              </div>

              <div className="set-field">
                <div className="set-label-row"><label className="set-label">温度</label></div>
                <input
                  className="input mono"
                  style={{ maxWidth: 160 }}
                  value={edit.temperature}
                  placeholder="留空=跟随默认"
                  onChange={(e) => setEdit({ ...edit, temperature: e.target.value })}
                />
                <p className="set-hint">0–1。留空则用系统配置里的全局温度。</p>
              </div>

              <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                <button className="btn primary" disabled={busy} type="button" onClick={() => void save()}>
                  {busy ? '保存中…' : '保存（下一个任务即生效）'}
                </button>
                <button className="btn" type="button" onClick={() => setEdit(null)}>取消</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/** 取提示词第一句（列表里只放一句，避免长文本挤压卡片）。 */
function firstSentence(text: string): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '（空提示词）';
  const first = clean.split(/[。；;!！?？]/)[0].trim();
  return first.length > 58 ? `${first.slice(0, 58)}…` : `${first}。`;
}

/** 截断到 n 个字符。 */
function truncate(text: string, n: number): string {
  const s = String(text ?? '');
  return s.length > n ? `${s.slice(0, n)}…` : s;
}