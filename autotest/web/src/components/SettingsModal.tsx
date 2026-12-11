import { useCallback, useEffect, useMemo, useState } from 'react';
import type { EffectiveModelConfig, ModelConfig, ModelTestResult, Prompt } from 'shared';
import { api } from '../api';
import { Icon, type IconName } from './Icon';
import { sectionFields, sectionSchema, type CfgField } from '../settingsSchema';

const PROVIDERS = [
  { v: 'deepseek', l: 'DeepSeek (OpenAI 兼容)' },
  { v: 'openai', l: 'OpenAI' },
  { v: 'ollama', l: 'Ollama 本地' },
  { v: 'custom', l: '自定义 OpenAI 兼容端点' },
];

// 调用协议（参考 publishhar-tool 的 [llm] protocol）：openai = POST {base_url}/chat/completions，
// anthropic = POST {base_url}/v1/messages（x-api-key）。选错协议的报错通常是 404/401，很难自查。
const PROTOCOLS = [
  { v: 'openai', l: 'OpenAI 兼容（/chat/completions）' },
  { v: 'anthropic', l: 'Anthropic 兼容（/v1/messages）' },
];

interface FormState {
  name: string;
  provider: string;
  baseUrl: string;
  modelId: string;
  apiKey: string;
  protocol: string;
}
const EMPTY: FormState = { name: '', provider: 'custom', baseUrl: '', modelId: '', apiKey: '', protocol: 'openai' };

/** 模型弹框状态：新增（无 id）或编辑（带 id）。表单复用同一份，切换时重置。 */
type ModelDialog = { mode: 'add' } | { mode: 'edit'; id: number; name: string };

export default function SettingsModal({
  open,
  onClose,
  version,
}: {
  open: boolean;
  onClose: () => void;
  /** 后端真实版本（来自 /health）；没传时组件自己拉一次，避免写死版本号与后端脱节 */
  version?: string;
}) {
  const [sec, setSec] = useState('models');
  const [models, setModels] = useState<ModelConfig[]>([]);
  const [effective, setEffective] = useState<EffectiveModelConfig | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY);
  const [testing, setTesting] = useState<number | null>(null);
  const [testResults, setTestResults] = useState<Record<number, ModelTestResult>>({});
  const [msg, setMsg] = useState('');
  const [dlgMsg, setDlgMsg] = useState('');
  const [cfg, setCfg] = useState<Record<string, string | number | boolean>>({});
  const [ver, setVer] = useState(version ?? '');
  const [dialog, setDialog] = useState<ModelDialog | null>(null);
  const [prompts, setPrompts] = useState<Prompt[]>([]);
  const [agentView, setAgentView] = useState<Prompt | null>(null);
  const [saving, setSaving] = useState(false);
  /** 已保存的基线：用来算"有几项改动未保存"，避免用户以为已经生效。 */
  const [baseline, setBaseline] = useState<Record<string, string | number | boolean>>({});

  const load = useCallback(() => {
    api
      .models()
      .then(setModels)
      .catch((e) => setMsg(String((e as Error).message)));
    api
      .effectiveModel()
      .then(setEffective)
      .catch(() => setEffective(null));
    api
      .prompts()
      .then(setPrompts)
      .catch(() => setPrompts([]));
    api
      .settings()
      .then((rows) => {
        const m: Record<string, string | number | boolean> = {};
        for (const r of rows) if (r.value !== null) m[r.key] = r.value as string | number | boolean;
        setCfg(m);
        setBaseline(m);
      })
      .catch((e) => setMsg(String((e as Error).message)));
    // 版本号只有一个事实来源：后端 /health（package.json 的 version）。写死在前端必然对不上。
    if (!version) {
      api
        .health()
        .then((h) => setVer(String((h as { version?: string }).version ?? '')))
        .catch(() => setVer(''));
    }
  }, [version]);

  useEffect(() => {
    if (open) {
      load();
      setMsg('');
    }
  }, [open, load]);

  useEffect(() => {
    if (version) setVer(version);
  }, [version]);

  const sections: Array<{ key: string; icon: IconName; label: string }> = [
    { key: 'general', icon: 'sliders', label: '通用' },
    { key: 'models', icon: 'box', label: '模型' },
    { key: 'agent', icon: 'agents', label: 'Agent 与任务' },
    { key: 'data', icon: 'layers', label: '数据与缓存' },
    { key: 'device', icon: 'device', label: '设备与执行' },
    { key: 'about', icon: 'book', label: '关于' },
  ];
  const titles: Record<string, string> = {
    general: '通用',
    models: '模型',
    agent: 'Agent 与任务',
    data: '数据与缓存',
    device: '设备与执行',
    about: '关于',
  };

  /** 打开弹框：新增（空表单）或编辑（回填既有配置，密钥回填的是掩码，后端识别为"不改动"）。 */
  const openDialog = (m?: ModelConfig) => {
    if (m) {
      setForm({
        name: m.name,
        provider: m.provider,
        baseUrl: m.baseUrl,
        modelId: m.modelId,
        apiKey: m.apiKey ?? '',
        protocol: m.protocol ?? 'openai',
      });
      setDialog({ mode: 'edit', id: m.id, name: m.name });
    } else {
      setForm(EMPTY);
      setDialog({ mode: 'add' });
    }
    setMsg('');
    setDlgMsg('');
  };

  const closeDialog = () => {
    setDialog(null);
    setForm(EMPTY);
    setDlgMsg('');
  };

  const submitModel = async () => {
    if (!form.name || !form.baseUrl || !form.modelId) {
      setDlgMsg('名称 / Base URL / 模型 ID 必填');
      return;
    }
    try {
      if (dialog?.mode === 'edit') {
        await api.updateModel(dialog.id, {
          ...form,
          provider: form.provider as ModelConfig['provider'],
          protocol: form.protocol as ModelConfig['protocol'],
        });
        setMsg(`模型「${form.name}」已更新`);
      } else {
        await api.addModel({
          ...form,
          provider: form.provider as ModelConfig['provider'],
          protocol: form.protocol as ModelConfig['protocol'],
        });
        setMsg('模型已添加');
      }
      closeDialog();
      load();
    } catch (e) {
      setDlgMsg((e as Error).message);
    }
  };

  const testModel = async (m: ModelConfig) => {
    setTesting(m.id);
    setTestResults((r) => ({ ...r, [m.id]: { ok: false, latencyMs: null, message: '测试中…' } }));
    try {
      const r = await api.testModel(m.id);
      setTestResults((prev) => ({ ...prev, [m.id]: r }));
    } finally {
      setTesting(null);
    }
  };

  const setDefault = async (m: ModelConfig) => {
    try {
      await api.updateModel(m.id, { isDefault: true });
      load();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };

  const remove = async (m: ModelConfig) => {
    try {
      await api.deleteModel(m.id);
      load();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };

  const saveSection = async (sectionKey: string) => {
    const fields = sectionFields(sectionKey);
    setSaving(true);
    try {
      for (const f of fields) {
        let value = cfg[f.key];
        if (f.type === 'json' && typeof value === 'string' && value.trim()) {
          JSON.parse(value); // 校验 JSON，非法则抛错
        }
        await api.updateSetting(f.key, (value ?? '') as string | number | boolean);
      }
      setMsg('配置已保存，立即生效');
      setBaseline({ ...cfg });
      load();
    } catch (e) {
      setMsg(`保存失败：${(e as Error).message}`);
    } finally {
      setSaving(false);
    }
  };

  /** 恢复默认：只把表单改回服务端默认值（仍需点保存才落库，避免误触直接改生产配置）。 */
  const resetSection = (sectionKey: string) => {
    const next = { ...cfg };
    for (const f of sectionFields(sectionKey)) next[f.key] = f.defaultValue;
    setCfg(next);
    setMsg('已恢复默认值，点「保存」后生效');
  };

  /** 当前分区有几项与已保存基线不一致。 */
  const dirtyCount = useMemo(() => {
    const fields = sectionFields(sec);
    return fields.filter((f) => {
      const now = cfg[f.key];
      const base = baseline[f.key];
      return String(now ?? '') !== String(base ?? '');
    }).length;
  }, [sec, cfg, baseline]);

  return (
    <div className="s-overlay" style={{ display: open ? 'flex' : 'none' }}>
      {' '}
      <div className="s-mask" onClick={onClose} />{' '}
      <div className="s-panel">
        {' '}
        <nav className="s-nav">
          {' '}
          <div className="s-navTitle">设置</div>{' '}
          <div className="s-navList">
            {' '}
            {sections.map((s) => (
              <button
                key={s.key}
                className={`s-navCell ${sec === s.key ? 'active' : ''}`}
                onClick={() => setSec(s.key)}
              >
                {' '}
                <span className="s-navIcon">
                  <Icon name={s.icon} size={14} />
                </span>{' '}
                {s.label}
              </button>
            ))}
          </div>{' '}
          <div className="s-navFoot">AutoTest 平台 · v{ver || '—'}</div>{' '}
        </nav>{' '}
        <div className="s-content">
          {' '}
          <div className="s-header">
            {' '}
            <div className="t">{titles[sec]}</div>{' '}
            <button className="x" onClick={onClose}>
              ✕
            </button>{' '}
          </div>{' '}
          <div className="s-options">
            {' '}
            {sec === 'models' && (
              <div className="s-section">
                {' '}
                <div className="s-title">模型</div>{' '}
                <p className="s-intro">
                  配置大模型服务。凭据状态点：绿 = 已配置可用，红 = 缺失。可自由添加自定义端点，支持 OpenAI 兼容与
                  Anthropic 兼容两种协议。
                </p>{' '}
                {msg && <p className="s-notice">{msg}</p>}
                {effective && effective.source === 'env' && (
                  <p className="s-notice" style={{ color: 'var(--amber)' }}>
                    {' '}
                    环境变量覆盖生效中：AUTOTEST_LLM_BASE_URL / AUTOTEST_LLM_MODEL 命中，当前首选为{' '}
                    {effective.modelId}（{effective.protocol}）。
                    下面列表仅作备用候选，改这里不会改变首选；取消环境变量后恢复按列表顺序选择。
                  </p>
                )}
                {effective && effective.source === 'none' && (
                  <p className="s-notice" style={{ color: 'var(--red)' }}>
                    {' '}
                    尚未配置任何可用模型：数据分析/归因在 LLM
                    不可用时会直接红色告警（不再降级为规则分析），请先在下面添加模型，或设置 AUTOTEST_LLM_BASE_URL /
                    AUTOTEST_LLM_MODEL 环境变量。
                  </p>
                )}
                <div className="s-rows">
                  {' '}
                  {models.map((m) => (
                    <div key={m.id} className="s-rowCard">
                      {' '}
                      <div className="s-rowHead">
                        {' '}
                        {/* hasApiKey 是新后端的字段；兼容尚未重启的旧后端（那边 apiKey 是明文） */}
                        <span className={`s-cred ${(m.hasApiKey ?? Boolean(m.apiKey)) ? 'ok' : 'miss'}`} />{' '}
                        <span className="s-rowName">{m.name}</span> <span className="s-rowTag">{m.provider}</span>{' '}
                        <span className="s-rowTag">{m.protocol ?? 'openai'}</span>{' '}
                        {m.isDefault && (
                          <span className="s-rowTag" style={{ borderColor: 'var(--green)', color: 'var(--green)' }}>
                            默认
                          </span>
                        )}
                        <span className="s-rowActions">
                          {' '}
                          <button className="s-btn link" onClick={() => testModel(m)}>
                            {' '}
                            {testing === m.id ? '⏳ 测试中…' : '测试连通性'}
                          </button>{' '}
                          {/* 编辑：任何条目都能改（默认模型也能改，只是不能删） */}
                          <button className="s-btn link" onClick={() => openDialog(m)}>
                            编辑
                          </button>{' '}
                          {!m.isDefault && (
                            <button className="s-btn link" onClick={() => setDefault(m)}>
                              设为默认
                            </button>
                          )}
                          {!m.isDefault && (
                            <button className="s-btn link" style={{ color: 'var(--red)' }} onClick={() => remove(m)}>
                              删除
                            </button>
                          )}
                        </span>{' '}
                      </div>{' '}
                      <p className="s-rowDesc">
                        {' '}
                        {m.baseUrl} · 模型 {m.modelId} · {m.protocol ?? 'openai'}
                        {m.source === 'env' && (
                          <span style={{ marginLeft: 6, color: 'var(--amber)' }}>（环境变量覆盖，优先）</span>
                        )}
                        {testResults[m.id] && (
                          <span style={{ marginLeft: 8, color: testResults[m.id].ok ? 'var(--green)' : 'var(--red)' }}>
                            {' '}
                            {testResults[m.id].ok ? '✓' : '✗'} {testResults[m.id].message}
                            {testResults[m.id].responsePreview ? ` · ${testResults[m.id].responsePreview}` : ''}
                          </span>
                        )}
                      </p>{' '}
                    </div>
                  ))}
                </div>{' '}
                {/* 新增/编辑模型统一走弹框：表单有 5 个字段，铺在列表下面会把整页撑得很长 */}
                <div style={{ marginTop: 12 }}>
                  <button className="s-btn primary" onClick={() => openDialog()}>
                    ＋ 添加自定义模型
                  </button>
                </div>{' '}
              </div>
            )}
            {(sec === 'general' || sec === 'agent' || sec === 'data' || sec === 'device') && (
              <CfgSectionView
                schemaKey={sec}
                cfg={cfg}
                models={models}
                prompts={prompts}
                msg={msg}
                onChange={(key, value) => setCfg((v) => ({ ...v, [key]: value }))}
                onSave={() => void saveSection(sec)}
                onReset={() => void resetSection(sec)}
                dirtyCount={dirtyCount}
                saving={saving}
                onViewAgent={setAgentView}
              />
            )}
            {sec === 'about' && (
              <div className="s-section">
                {' '}
                <div className="s-title">关于</div>{' '}
                <p className="s-intro">AutoTest 平台 — 鸿蒙三方库自动化测试平台。</p>{' '}
                <div className="s-rows">
                  {' '}
                  <div className="s-rowCard">
                    {' '}
                    <div className="s-rowHead">
                      {' '}
                      <span className="s-rowName">AutoTest 平台</span>{' '}
                      <span className="s-rowTag">v{ver || '—'}</span>{' '}
                    </div>{' '}
                    <p className="s-rowDesc">
                      {' '}
                      架构：围绕 DeepSeek Harness 架构理念二次开发 · 独立 Web 应用
                      <br />
                      功能：AI 用例生成与版本化维护 · 执行计划 · 数据分析 · 多粒度归因 · 调试会话 · 设备管理
                    </p>{' '}
                  </div>{' '}
                </div>{' '}
              </div>
            )}
          </div>{' '}
        </div>{' '}
      </div>{' '}
      {/* 模型新增/编辑弹框（放在设置面板之上，z-index 更高）*/}
      {dialog && (
        <div className="s-overlay s-overlay-nested" style={{ display: 'flex' }}>
          {' '}
          <div className="s-mask" onClick={closeDialog} />{' '}
          <div className="s-panel s-panel-sm">
            {' '}
            <div className="s-content">
              {' '}
              <div className="s-header">
                {' '}
                <div className="t">
                  {dialog.mode === 'add' ? '添加自定义模型' : `编辑模型 · ${dialog.name}`}
                </div>{' '}
                <button className="x" onClick={closeDialog}>
                  ✕
                </button>{' '}
              </div>{' '}
              <div className="s-options">
                {' '}
                {dlgMsg && <p className="s-notice" style={{ color: 'var(--red)' }}>{dlgMsg}</p>}
                <div className="s-field">
                  {' '}
                  <div className="fl">
                    <div className="ft">名称</div>
                  </div>{' '}
                  <input
                    className="input"
                    style={{ width: 220 }}
                    placeholder="如 本地 GLM"
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                  />{' '}
                </div>{' '}
                <div className="s-field">
                  {' '}
                  <div className="fl">
                    <div className="ft">服务商</div>
                  </div>{' '}
                  <select
                    className="select"
                    style={{ width: 220 }}
                    value={form.provider}
                    onChange={(e) => setForm({ ...form, provider: e.target.value })}
                  >
                    {' '}
                    {PROVIDERS.map((p) => (
                      <option key={p.v} value={p.v}>
                        {p.l}
                      </option>
                    ))}
                  </select>{' '}
                </div>{' '}
                <div className="s-field">
                  {' '}
                  <div className="fl">
                    <div className="ft">API Base URL</div>
                  </div>{' '}
                  <input
                    className="input mono"
                    style={{ flex: 1 }}
                    placeholder="https://api.deepseek.com/v1"
                    value={form.baseUrl}
                    onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
                  />{' '}
                </div>{' '}
                <div className="s-field">
                  {' '}
                  <div className="fl">
                    <div className="ft">模型 ID</div>
                  </div>{' '}
                  <input
                    className="input mono"
                    style={{ flex: 1 }}
                    placeholder="deepseek-chat / deepseek-flash / glm-4-flash"
                    value={form.modelId}
                    onChange={(e) => setForm({ ...form, modelId: e.target.value })}
                  />{' '}
                </div>{' '}
                <div className="s-field">
                  {' '}
                  <div className="fl">
                    <div className="ft">调用协议</div>
                  </div>{' '}
                  <select
                    className="select"
                    style={{ width: 260 }}
                    value={form.protocol}
                    onChange={(e) => setForm({ ...form, protocol: e.target.value })}
                  >
                    {' '}
                    {PROTOCOLS.map((p) => (
                      <option key={p.v} value={p.v}>
                        {p.l}
                      </option>
                    ))}
                  </select>{' '}
                </div>{' '}
                <div className="s-field">
                  {' '}
                  <div className="fl">
                    <div className="ft">API Key</div>
                    <div className="fd">
                      {dialog.mode === 'edit' ? '留空或保持掩码不变；输入新值则覆盖' : '留空则未配置'}
                    </div>
                  </div>{' '}
                  <input
                    className="input mono"
                    style={{ flex: 1 }}
                    type="password"
                    placeholder="sk-…"
                    value={form.apiKey}
                    onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
                  />{' '}
                </div>{' '}
                <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 12 }}>
                  {' '}
                  <button className="s-btn" onClick={closeDialog}>
                    取消
                  </button>{' '}
                  <button className="s-btn primary" onClick={submitModel}>
                    {dialog.mode === 'add' ? '保存模型' : '保存修改'}
                  </button>{' '}
                </div>{' '}
              </div>{' '}
            </div>{' '}
          </div>{' '}
        </div>
      )}{' '}
      {/* 智能体详情（只读）：把提示词原文放在独立弹层里，列表里只留一句摘要 */}
      {agentView && (
        <div className="s-overlay s-overlay-nested" style={{ display: 'flex' }}>
          {' '}
          <div className="s-mask" onClick={() => setAgentView(null)} />{' '}
          <div className="s-panel s-panel-sm">
            {' '}
            <div className="s-content">
              {' '}
              <div className="s-header">
                {' '}
                <div className="t">{agentView.name}</div>{' '}
                <button className="x" onClick={() => setAgentView(null)}>
                  ✕
                </button>{' '}
              </div>{' '}
              <div className="s-options">
                {' '}
                <div className="agent-meta">
                  <span className="s-rowTag">{agentView.role}</span>{' '}
                  {agentView.skill && <span className="s-rowTag">技能：{agentView.skill}</span>}{' '}
                  {agentView.builtin && <span className="s-rowTag">内置</span>}{' '}
                  <span className="s-rowTag">v{agentView.version}</span>
                </div>{' '}
                <pre className="agent-prompt">{agentView.content}</pre>{' '}
                <p className="set-hint" style={{ marginTop: 12 }}>
                  提示词在「资产 → Prompt」里维护；这里是只读预览。
                </p>{' '}
              </div>{' '}
            </div>{' '}
          </div>{' '}
        </div>
      )}{' '}
    </div>
  );
}

/** 一个设置分区的渲染：分组卡片 + 垂直字段（标签→输入→说明）+ 底部保存条。 */
function CfgSectionView({
  schemaKey,
  cfg,
  models,
  prompts,
  msg,
  onChange,
  onSave,
  onReset,
  dirtyCount,
  saving,
  onViewAgent,
}: {
  schemaKey: string;
  cfg: Record<string, string | number | boolean>;
  models: ModelConfig[];
  prompts: Prompt[];
  msg: string;
  onChange: (key: string, value: string | number | boolean) => void;
  onSave: () => void;
  onReset: () => void;
  dirtyCount: number;
  saving: boolean;
  onViewAgent: (p: Prompt) => void;
}) {
  const schema = sectionSchema(schemaKey);
  if (!schema) return null;
  return (
    <div className="s-section set-section">
      {' '}
      <div className="s-title">{schema.title}</div>{' '}
      <p className="s-intro">{schema.desc}</p>{' '}
      {msg && <p className="s-notice">{msg}</p>}{' '}
      {schema.groups.map((g) => (
        <section className="set-group" key={g.title}>
          {' '}
          <header className="set-group-head">
            {' '}
            <h3 className="set-group-title">{g.title}</h3>{' '}
            {g.desc && <p className="set-group-desc">{g.desc}</p>}{' '}
          </header>{' '}
          {g.kind === 'agents' ? (
            <AgentCards prompts={prompts} onView={onViewAgent} />
          ) : (
            <div className="set-fields">
              {(g.fields ?? []).map((f) => (
                <CfgFieldRow
                  key={f.key}
                  field={f}
                  value={cfg[f.key]}
                  models={models}
                  onChange={(v) => onChange(f.key, v)}
                />
              ))}
            </div>
          )}
        </section>
      ))}{' '}
      <div className="set-savebar">
        {' '}
        <span className={`set-dirty ${dirtyCount > 0 ? 'on' : ''}`}>
          {dirtyCount > 0 ? `有 ${dirtyCount} 项改动未保存` : '全部已保存'}
        </span>{' '}
        <button className="s-btn" onClick={onReset}>
          恢复默认
        </button>{' '}
        <button className="s-btn primary" disabled={saving || dirtyCount === 0} onClick={onSave}>
          {saving ? '保存中…' : '保存'}
        </button>{' '}
      </div>{' '}
    </div>
  );
}

/** 单个字段：标签在上、输入通栏、说明在下（对齐 DSH 配置表单的纵向排版）。 */
function CfgFieldRow({
  field: f,
  value,
  models,
  onChange,
}: {
  field: CfgField;
  value: string | number | boolean | undefined;
  models: ModelConfig[];
  onChange: (v: string | number | boolean) => void;
}) {
  const common = 'input';
  return (
    <div className="set-field">
      {' '}
      <div className="set-label-row">
        {' '}
        <label className="set-label" htmlFor={`set-${f.key}`}>
          {f.label}
        </label>{' '}
        {f.unit && <span className="set-unit">{f.unit}</span>}{' '}
        {f.type === 'range' && <b className="set-readout">{String(value ?? f.defaultValue)}</b>}{' '}
      </div>{' '}
      {f.type === 'bool' ? (
        <button
          id={`set-${f.key}`}
          type="button"
          role="switch"
          aria-checked={value === true}
          className={`set-switch ${value === true ? 'on' : ''}`}
          onClick={() => onChange(value !== true)}
        >
          <i />
          <span>{value === true ? '开启' : '关闭'}</span>
        </button>
      ) : f.type === 'model' ? (
        <select
          id={`set-${f.key}`}
          className="select"
          value={String(value ?? '')}
          onChange={(e) => onChange(e.target.value)}
        >
          {' '}
          <option value="">{f.emptyMeans ?? '（未指定）'}</option>{' '}
          {models.map((m) => (
            <option key={m.id} value={m.name}>
              {m.name} · {m.provider}
              {m.isDefault ? ' · 默认' : ''}
            </option>
          ))}
        </select>
      ) : f.type === 'range' ? (
        <div className="set-range">
          {' '}
          <input
            id={`set-${f.key}`}
            type="range"
            min={f.min ?? 0}
            max={f.max ?? 1}
            step={f.step ?? 0.05}
            value={Number(value ?? f.defaultValue)}
            onChange={(e) => onChange(Number(e.target.value))}
          />{' '}
        </div>
      ) : (
        <input
          id={`set-${f.key}`}
          className={f.type === 'number' || f.type === 'json' ? `${common} mono` : common}
          type={f.type === 'number' ? 'number' : 'text'}
          min={f.min}
          max={f.max}
          step={f.step}
          placeholder={f.emptyMeans ?? ''}
          value={String(value ?? '')}
          onChange={(e) => onChange(f.type === 'number' ? Number(e.target.value) : e.target.value)}
        />
      )}{' '}
      {f.hint && <p className="set-hint">{f.hint}</p>}{' '}
    </div>
  );
}

/** 内置智能体卡片（数据来自 /prompts，builtin=1）。 */
function AgentCards({ prompts, onView }: { prompts: Prompt[]; onView: (p: Prompt) => void }) {
  const list = prompts.filter((p) => p.builtin);
  if (list.length === 0) {
    return (
      <p className="set-hint">
        {' '}
        还没有内置智能体。它们在首次启动时由种子数据写入；如果这里是空的，说明数据库未初始化完成。
      </p>
    );
  }
  return (
    <div className="agent-cards">
      {' '}
      {list.map((p) => (
        <article className="agent-card" key={p.id}>
          {' '}
          <div className="agent-card-head">
            {' '}
            <span className="agent-card-name">{p.name}</span>{' '}
            <span className="agent-card-role">{p.role}</span>{' '}
          </div>{' '}
          <p className="agent-card-desc">{firstLine(p.content)}</p>{' '}
          <div className="agent-card-foot">
            {' '}
            {p.skill ? (
              <span className="agent-chip" title={p.skill}>
                {truncate(p.skill, 38)}
              </span>
            ) : (
              <span className="agent-chip muted">未绑定技能</span>
            )}{' '}
            <button className="s-btn link" onClick={() => onView(p)}>
              查看提示词
            </button>{' '}
          </div>{' '}
        </article>
      ))}{' '}
    </div>
  );
}

/** 截断到 n 个字符（超长时补省略号）。 */
function truncate(text: string, n: number): string {
  const s = String(text ?? '');
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/** 取提示词的第一句做摘要（DSH 卡片列表也是「名称 + 一句说明」）。 */function firstLine(text: string): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '（空提示词）';
  // 按中文句读切第一句；英文句点不可靠（Agent. / HarmonyOS）会误切
  const first = clean.split(/[。；;!！?？]/)[0].trim();
  const s = first.length > 56 ? `${first.slice(0, 56)}…` : `${first}。`;
  return s;
}
