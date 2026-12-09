import { useCallback, useEffect, useState } from 'react';
import type { Library, Page } from 'shared';
import { api } from '../api';
import { Icon } from '../components/Icon';

/**
 * 待办工作台（R8 Phase 5 重写）—— 从"统计数字堆砌"改为"待办驱动"。
 *
 * 产品动机（重构方案 §3.3）：老首页铺一排 KPI 卡片，用户看完只知道"有 348 个库、
 * 覆盖率 12%"，然后不知道该干什么——数字不等于行动。待办工作台的每一项都回答
 * "现在该做什么"，而且是**可点的、带筛选条件的跳转**：点"12 个库没环境画像" * 直接跳到库工作区的环境 Tab 并定位到这些库。
 *
 * 视觉层（ToolKnit 皮肤）：编辑部式版式——大标题 + 编号小节 + 发丝线待办行。
 * 待办是主区（一条条可读的行动），指标退到右侧窄栏，不抢视线。
 *
 * 设计约束：
 *   · 零后端改动，全部复用现有 API（libraries / caseOverview / catalog / surveyStats / issues）；
 *   · 待办按"卡住的程度"排序——最该先处理的排最前；
 *   · 待办行必须整行可点，且箭头/底色反馈明确（这里用 <a> 而不是 div + onClick）。
 */

interface TodoItem {
  id: string;
  /** 待办标题（动词开头，让人知道要做什么） */
  title: string;
  /** 数量；0 表示无待办（不渲染） */
  count: number;
  /** 为什么这件事重要（一句话） */
  why: string;
  /** 跳转目标：库工作区的哪个 Tab */
  target: { page: string; sub?: string };
  /** 严重度：影响排序与配色 */
  severity: string;
}

const SEVERITY_LABEL: Record<string, string> = { high: '阻塞', medium: '待办', low: '清理' };

export default function HomePage() {
  const [libs, setLibs] = useState<Page<Library> | null>(null);
  const [overview, setOverview] = useState<{
    total: number;
    byStatus: Array<{ status: string; n: number }>;
    versioned: number;
  } | null>(null);
  const [catalog, setCatalog] = useState<Awaited<ReturnType<typeof api.catalog>> | null>(null);
  const [survey, setSurvey] = useState<Awaited<ReturnType<typeof api.surveyStats>> | null>(null);
  const [tickets, setTickets] = useState<Awaited<ReturnType<typeof api.issues>> | null>(null);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    setError('');
    api
      .librariesAll()
      .then(setLibs)
      .catch((e) => setError(String(e.message)));
    api
      .caseOverview()
      .then(setOverview)
      .catch(() => {});
    api
      .catalog()
      .then(setCatalog)
      .catch(() => {});
    api
      .surveyStats()
      .then(setSurvey)
      .catch(() => {});
    api
      .issues({ status: 'pending', limit: 100 })
      .then(setTickets)
      .catch(() => {});
    api
      .issues({ limit: 100 })
      .then(setTickets)
      .catch(() => {});
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const totalLibs = libs?.total ?? 0;
  const withCases = libs?.withCases ?? (libs?.items ?? []).filter((l) => (l.caseCount ?? 0) > 0).length;
  const passRate =
    overview && overview.total > 0
      ? (((overview.byStatus.find((s) => s.status === '通过')?.n ?? 0) / overview.total) * 100).toFixed(1)
      : '—';

  // ---- 待办计算：每一项都来自真实数据，不写死 ----
  const unprofiled = catalog?.db.unprofiled ?? 0;
  const openTickets = (tickets?.items ?? []).filter((t) => !['accepted', 'rejected'].includes(t.status)).length;
  const needsLlm = survey?.totals.needsLlm ?? 0;
  const unboundCases = overview && overview.total > 0 ? Math.max(0, overview.total - overview.versioned) : 0;
  const catalogProblems = catalog?.problems.length ?? 0;

  const todos: TodoItem[] = [
    {
      id: 'env',
      title: '个库还没有环境画像',
      count: unprofiled,
      why: '没有环境画像 = 不知道这个库在什么工具链/依赖下测得动，后续构建装包都无从下手。',
      target: { page: 'workspace', sub: 'env' },
      severity: 'high',
    },
    {
      id: 'issues',
      title: '个问题工单待人工验收',
      count: openTickets,
      why: 'AI 已定位根因并自测试，等你确认结论——确认后才会沉淀成知识，下次同类问题可直接复用。',
      target: { page: 'workspace', sub: 'issues' },
      severity: 'high',
    },
    {
      id: 'llm',
      title: '个库需要 AI 增量分析',
      count: needsLlm,
      why: '这些库的类别/依赖无法用规则判定，需要 LLM 读 README 补环境方案（会消耗 token 预算）。',
      target: { page: 'workspace', sub: 'env' },
      severity: 'medium',
    },
    {
      id: 'cases',
      title: '条用例还没绑定自动化脚本',
      count: unboundCases,
      why: '未绑定脚本的用例无法参与真机执行计划，只能手工跑。',
      target: { page: 'workspace', sub: 'cases' },
      severity: 'medium',
    },
    {
      id: 'catalog',
      title: '行目录表数据有问题',
      count: catalogProblems,
      why: '随包的三方库测试表里有脏行（缺库名/重复/地址非法），已跳过——需要回表修正后才能导入。',
      target: { page: 'workspace', sub: 'env' },
      severity: 'low',
    },
  ].filter((t: TodoItem): t is TodoItem => t.count > 0);

  const severityColor: Record<string, string> = { high: 'red', medium: 'amber', low: 'gray' };
  const blocked = todos.filter((t) => t.severity === 'high').length;

  return (
    <>
      {' '}
      {/* ---- 01 / 主视觉：标题 + 右侧指标窄栏 ---- */}
      <section className="tk-hero">
        {' '}
        <div className="tk-hero-inner">
          {' '}
          <div>
            {' '}
            <div className="tk-eyebrow">
              <span>01 / Your Workbench</span>
            </div>{' '}
            <h1 className="tk-display">
              待办
              <br />
              工作台
            </h1>{' '}
            <p className="tk-hero-sub">
              {' '}
              现在该做什么 —— 每一项都可点，直接跳到对应工作区。
              平台只做真机执行：列出的每条待办都对应一个真实缺口，桩数据不会出现在这里。
            </p>{' '}
            <div className="tk-hero-actions">
              {' '}
              <button type="button" className="btn primary" onClick={load}>
                {' '}
                <Icon name="refresh" size={14} /> 刷新待办
              </button>{' '}
              <a className="btn" href="#workspace">
                {' '}
                打开库工作区 <Icon name="arrow-up-right" size={14} />{' '}
              </a>{' '}
            </div>{' '}
            <div className="tk-meta">
              {' '}
              <span>
                <Icon name="activity" size={13} /> {backendLabel(todos.length, blocked)}
              </span>{' '}
              <span>
                <Icon name="layers" size={13} /> {totalLibs || '—'} 个三方库
              </span>{' '}
              <span>
                <Icon name="checklist" size={13} /> {overview?.total ?? '—'} 条用例
              </span>{' '}
            </div>{' '}
          </div>{' '}
          <aside className="tk-hero-aside" aria-label="关键指标">
            {' '}
            <div className="tk-hero-stat">
              {' '}
              <span className="k">三方库接入</span>{' '}
              <span>
                <span className="v">{totalLibs || '…'}</span> <span className="u">libs</span>
              </span>{' '}
            </div>{' '}
            <div className="tk-hero-stat">
              {' '}
              <span className="k">有用例</span>{' '}
              <span>
                <span className="v">{withCases}</span> <span className="u">libs</span>
              </span>{' '}
            </div>{' '}
            <div className="tk-hero-stat">
              {' '}
              <span className="k">测试用例</span>{' '}
              <span>
                <span className="v">{overview?.total ?? '…'}</span> <span className="u">cases</span>
              </span>{' '}
            </div>{' '}
            <div className="tk-hero-stat">
              {' '}
              <span className="k">执行通过率</span>{' '}
              <span>
                <span className="v">{passRate}</span> <span className="u">%</span>
              </span>{' '}
            </div>{' '}
          </aside>{' '}
        </div>{' '}
      </section>{' '}
      {error && (
        <div className="error" style={{ marginTop: 20 }}>
          {error}
        </div>
      )}
      {/* ---- 02 / 待办：一条条行动，按卡住程度排序 ---- */}
      <section className="tk-section">
        {' '}
        <div className="tk-section-head">
          {' '}
          <div>
            {' '}
            <span className="idx">02 — Next Actions</span> <h2>现在该做什么</h2>{' '}
          </div>{' '}
          <span className="aside">{todos.length} 项待办 · 按卡住程度排序</span>{' '}
        </div>{' '}
        {todos.length === 0 ? (
          <div className="empty">
            {' '}
            <div className="empty-ic">
              <Icon name="checklist" size={16} />
            </div>{' '}
            <div className="empty-t">暂无待办</div>{' '}
            <div className="empty-d">所有库都已有环境画像、问题工单已处理完、用例都已绑定脚本。</div>{' '}
          </div>
        ) : (
          <div className="tk-todo-list">
            {' '}
            {todos.map((t, i) => (
              <a key={t.id} className={`tk-todo ${t.severity}`} href={`#${t.target.page}`}>
                {' '}
                <span className="no">{String(i + 1).padStart(2, '0')}</span> <span className="count">{t.count}</span>{' '}
                <span className="body">
                  {' '}
                  <b>{t.title}</b> <em>{t.why}</em>{' '}
                </span>{' '}
                <span className="severity">
                  {' '}
                  <span className={`tag ${severityColor[t.severity] ?? 'gray'}`}>
                    {' '}
                    {SEVERITY_LABEL[t.severity] ?? t.severity}
                  </span>{' '}
                </span>{' '}
                <span className="arrow">
                  <Icon name="arrow-right" size={15} />
                </span>{' '}
              </a>
            ))}
          </div>
        )}
      </section>{' '}
      {/* ---- 03 / 指标：发丝线网格，不做卡片堆叠 ---- */}
      <section className="tk-section">
        {' '}
        <div className="tk-section-head">
          {' '}
          <div>
            {' '}
            <span className="idx">03 — Coverage</span> <h2>存量与就绪度</h2>{' '}
          </div>{' '}
          <span className="aside">Live from local database</span>{' '}
        </div>{' '}
        <div className="tk-metrics">
          {' '}
          <div className="tk-metric">
            {' '}
            <span className="k">三方库接入</span> <span className="v">{totalLibs || '…'}</span>{' '}
            <span className="d">{withCases} 个已建用例</span>{' '}
          </div>{' '}
          <div className="tk-metric">
            {' '}
            <span className="k">测试用例</span> <span className="v">{overview?.total ?? '…'}</span>{' '}
            <span className="d">{overview?.versioned ?? 0} 条已升版</span>{' '}
          </div>{' '}
          <div className="tk-metric">
            {' '}
            <span className="k">执行通过率</span> <span className="v">{passRate}</span>{' '}
            <span className="d">共 {overview?.total ?? 0} 次执行</span>{' '}
          </div>{' '}
          <div className="tk-metric">
            {' '}
            <span className="k">环境就绪库</span> <span className="v">{catalog?.db.profiled ?? 0}</span>{' '}
            <span className="d">共 {totalLibs} 个库</span>{' '}
          </div>{' '}
        </div>{' '}
      </section>{' '}
      {/* ---- 04 / 快捷入口 ---- */}
      <section className="tk-section">
        {' '}
        <div className="tk-section-head">
          {' '}
          <div>
            {' '}
            <span className="idx">04 — Shortcuts</span> <h2>去哪儿继续</h2>{' '}
          </div>{' '}
        </div>{' '}
        <div className="tk-links">
          {' '}
          <a className="tk-link" href="#workspace">
            {' '}
            <span className="ico">
              <Icon name="layers" size={16} />
            </span>{' '}
            <span>
              {' '}
              <b>库工作区</b> <em>Per-library Workspace</em>{' '}
            </span>{' '}
            <span className="go">
              <Icon name="arrow-up-right" size={14} />
            </span>{' '}
          </a>{' '}
          <a className="tk-link" href="#execution">
            {' '}
            <span className="ico">
              <Icon name="bolt" size={16} />
            </span>{' '}
            <span>
              {' '}
              <b>发起执行</b> <em>Plans &amp; Runs</em>{' '}
            </span>{' '}
            <span className="go">
              <Icon name="arrow-up-right" size={14} />
            </span>{' '}
          </a>{' '}
          <a className="tk-link" href="#assets">
            {' '}
            <span className="ico">
              <Icon name="box" size={16} />
            </span>{' '}
            <span>
              {' '}
              <b>资产沉淀</b> <em>Knowledge &amp; Presets</em>{' '}
            </span>{' '}
            <span className="go">
              <Icon name="arrow-up-right" size={14} />
            </span>{' '}
          </a>{' '}
        </div>{' '}
      </section>{' '}
      <div className="tk-footnote">
        {' '}
        <span>AutoTest · HarmonyOS Third-party Library Testing</span>{' '}
        <span>Strictly on-device · No simulation fallback</span>{' '}
      </div>{' '}
    </>
  );
}

/** 主视觉下方的一行状态摘要：待办为 0 说"清空"，否则说清最该动的方向。 */
function backendLabel(total: number, blocked: number): string {
  if (total === 0) return '待办已清空';
  if (blocked > 0) return `${blocked} 项阻塞 · 共 ${total} 项`;
  return `共 ${total} 项待办`;
}
