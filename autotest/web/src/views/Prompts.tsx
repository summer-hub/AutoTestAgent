import { useCallback, useEffect, useState } from 'react';
import type { Prompt } from 'shared';
import { api } from '../api';

export default function PromptsPage() {
  const [prompts, setPrompts] = useState<Prompt[]>([]);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<Prompt | null>(null);
  const [form, setForm] = useState({ name: '', role: '', content: '', skill: '' });

  const load = useCallback(() => {
    api.prompts().then(setPrompts).catch((e) => setError(String((e as Error).message)));
  }, []);

  useEffect(() => { load(); }, [load]);

  const openEdit = (p: Prompt) => {
    setEditing(p);
    setForm({ name: p.name, role: p.role, content: p.content, skill: p.skill ?? '' });
  };

  const save = async () => {
    setError('');
    try {
      // 判 id 而不是判对象真值：新建用的是 { id: 0 } 哨兵对象，
      // 只判 `if (editing)` 会走更新分支 → PUT /prompts/0 → 404，模板根本建不出来。
      if (editing && editing.id > 0) {
        await api.updatePrompt(editing.id, form);
      } else {
        await api.addPrompt(form);
      }
      setEditing(null);
      load();
    } catch (e) { setError((e as Error).message); }
  };

  const remove = async (p: Prompt) => {
    try { await api.deletePrompt(p.id); load(); } catch (e) { setError((e as Error).message); }
  };

  return (
    <>
      <div className="page-head">
        <div className="page-head-main">
          <h1 className="page-title">Prompt 管理</h1>
          <div className="page-desc">预设 Agent 的提示词模板 · 支持变量注入（{"{library}"} {"{version}"} 等）· 任务执行时按角色自动选用</div>
        </div>
        <div className="page-head-actions">
          <button className="btn primary" onClick={() => { setEditing(null); setForm({ name: '', role: '', content: '', skill: '' }); setEditing({ id: 0, name: '', role: '', content: '', skill: '', variables: [], builtin: false, version: 0, updatedAt: '' }); }}>
            ＋ 新建模板
          </button>
        </div>
      </div>
      <div className="tk-note" style={{ marginBottom: 14 }}>
        每个模板可绑定一个「技能」：执行对应 Agent 任务时，技能说明会注入提示词。你可以自定义技能内容。
      </div>

      {error && <div className="error">{error}</div>}

      <div className="tk-eyebrow" style={{ marginBottom: 10 }}>
        <span>01 / Templates</span>
        <span style={{ marginLeft: 'auto' }}>共 {prompts.length} 个模板</span>
      </div>

      <div className="grid grid-3">
        {prompts.map((p, i) => (
          <div key={p.id} className="tk-tile" style={{ cursor: 'pointer' }} onClick={() => openEdit(p)}>
            <div className="tk-eyebrow" style={{ justifyContent: 'space-between' }}>
              <span>{String(i + 1).padStart(2, '0')} / Prompt</span>
              <span>{p.builtin ? '内置' : '自定义'} · v{p.version}</span>
            </div>
            <b className="name">{p.name}</b>
            <div className="body" style={{ maxHeight: 96, overflow: 'hidden' }}>{p.content ?? ''}</div>
            <div style={{ marginTop: 10, display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span className="tag gray">角色 {p.role || '—'}</span>
              {p.skill && <span className="tag" title={p.skill}>技能</span>}
              {(p.variables ?? []).map((v) => <span key={v} className="tag">{`{${v}}`}</span>)}
              <span style={{ flex: 1 }} />
              {!p.builtin && (
                <span className="link" style={{ color: 'var(--red)', fontSize: 11.5 }} onClick={(e) => { e.stopPropagation(); remove(p); }}>删除</span>
              )}
            </div>
          </div>
        ))}
      </div>

      {editing && (
        <div className="drawer-mask show" onClick={(e) => { if (e.target === e.currentTarget) setEditing(null); }}>
          <div className="drawer">
            <div className="drawer-h">
              <span style={{ fontWeight: 600, fontSize: 14.5 }}>{editing.id ? '编辑模板' : '新建模板'}</span>
              <span className="x" onClick={() => setEditing(null)}>✕</span>
            </div>
            <div className="drawer-b">
              <div className="s-field" style={{ marginBottom: 12 }}>
                <div className="fl"><div className="ft">名称</div></div>
                <input className="input" style={{ flex: 1 }} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
              </div>
              <div className="s-field" style={{ marginBottom: 12 }}>
                <div className="fl"><div className="ft">角色（任务执行时按角色选用）</div></div>
                <input className="input" style={{ flex: 1 }} placeholder="用例生成 / 归因分析 / 任务编排 …" value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })} />
              </div>
              <div className="s-field" style={{ marginBottom: 12, alignItems: 'flex-start' }}>
                <div className="fl"><div className="ft">提示词模板</div></div>
                <textarea
                  className="input mono"
                  style={{ flex: 1, minHeight: 260, fontSize: 12, lineHeight: 1.7, resize: 'vertical' }}
                  value={form.content}
                  onChange={(e) => setForm({ ...form, content: e.target.value })}
                />
              </div>
              <div className="s-field" style={{ marginBottom: 12, alignItems: 'flex-start' }}>
                <div className="fl">
                  <div className="ft">绑定技能（可自定义）</div>
                  <div className="fd">执行该 Agent 任务时注入提示词，如：真实工程驱动（解析 bundleName/pages、步骤可触发、预期落具体动画与日志）</div>
                </div>
                <textarea
                  className="input mono"
                  style={{ flex: 1, minHeight: 120, fontSize: 12, lineHeight: 1.6, resize: 'vertical' }}
                  placeholder="技能说明（留空则不注入）"
                  value={form.skill}
                  onChange={(e) => setForm({ ...form, skill: e.target.value })}
                />
              </div>
              <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
                <button className="btn" onClick={() => setEditing(null)}>取消</button>
                <button className="btn primary" onClick={save}>保存（版本 +1）</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
