import { useEffect, useState } from 'react';
import { api } from './api';
import HomePage from './views/Home';
import TasksPage from './views/Tasks';
import PlansPage from './views/Plans';
import AnalysisPage from './views/Analysis';
import DebugPage from './views/Debug';
import DevicesPage from './views/Devices';
import PromptsPage from './views/Prompts';
import SettingsPage from './views/Settings';
import KnowledgePage from './views/Knowledge';
import AgentBindingsPage from './views/AgentBindings';
import LibraryWorkspace from './pages/LibraryWorkspace';
import AssetsPage from './pages/Assets';
import ExecutionPage from './pages/Execution';
import ConfigPage from './pages/Config';
import SettingsModal from './components/SettingsModal';
import LoginScreen from './components/LoginScreen';
import TabBar from './components/TabBar';
import ThemeSwitch from './components/ThemeSwitch';
import { Icon, type IconName } from './components/Icon';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ROLE_LABEL, setRole } from './authState';

export type PageKey = 'home' | 'workspace' | 'assets' | 'execution' | 'config' | 'tasks' | 'libraries' | 'api' | 'coverage' | 'human' | 'knowledge' | 'cases' | 'scripts' | 'plans' | 'analysis' | 'attribution' | 'debug' | 'devices' | 'prompts' | 'agents' | 'env' | 'survey' | 'issues' | 'settings';

interface NavItem { key: PageKey; icon: IconName; label: string; badge?: string }

const NAV: Array<{ group: string; items: NavItem[] }> = [
  {
    group: '工作台',
    items: [
      { key: 'home', icon: 'home', label: '首页' },
      { key: 'workspace', icon: 'layers', label: '库工作区' },
      { key: 'assets', icon: 'box', label: '资产' },
      { key: 'execution', icon: 'bolt', label: '执行' },
      { key: 'config', icon: 'sliders', label: '配置' },
    ],
  },
];

const TITLES: Record<PageKey, string> = {
  home: '首页', tasks: '任务管理', libraries: '库管理', api: '接口清单', coverage: '覆盖矩阵', human: '人工队列', knowledge: '知识库', cases: '测试用例', scripts: '自动化脚本', plans: '执行计划', analysis: '数据分析',
  attribution: '归因分析', debug: '调试会话', devices: '设备管理', prompts: 'Prompt 管理', agents: 'Agent 绑定', env: '环境准备', survey: '全量分析', issues: '问题归因', workspace: '库工作区', assets: '资产', execution: '执行', config: '配置', settings: '系统配置',
};

/** 英文副标题：编辑部式排版里那一行 9px 大写等宽小字。 */
const TITLE_EN: Record<PageKey, string> = {
  home: 'Overview', tasks: 'Tasks', libraries: 'Libraries', api: 'API Catalog', coverage: 'Coverage',
  human: 'Human Queue', knowledge: 'Knowledge', cases: 'Test Cases', scripts: 'Scripts', plans: 'Plans',
  analysis: 'Analysis', attribution: 'Attribution', debug: 'Debug', devices: 'Devices', prompts: 'Prompts',
  agents: 'Agents', env: 'Environment', survey: 'Survey', issues: 'Issues', workspace: 'Library Workspace',
  assets: 'Assets', execution: 'Execution', config: 'Config', settings: 'Settings',
};

/** 页面 → 编号（NAV 展平后的序号，01、02……）；不在导航里的深层页面返回 null。 */
const NAV_INDEX: Partial<Record<PageKey, string>> = (() => {
  const m: Partial<Record<PageKey, string>> = {};
  let n = 0;
  for (const g of NAV) for (const it of g.items) m[it.key] = String(++n).padStart(2, '0');
  return m;
})();

/** 深层页面（不在侧栏）归属的分组：面包屑的父级，避免出现「/ 任务管理」这种空父级。 */
const DEEP_GROUP: Partial<Record<PageKey, string>> = {
  tasks: '执行', plans: '执行', devices: '执行', debug: '执行', analysis: '配置',
  cases: '库工作区', scripts: '库工作区', env: '库工作区', survey: '库工作区',
  issues: '库工作区', human: '库工作区', attribution: '库工作区', libraries: '库工作区',
  api: '库工作区', coverage: '库工作区', knowledge: '资产', prompts: '配置', agents: '配置',
  settings: '系统',
};

/** 页面 → 所属分组（面包屑第一段，如「执行 / 执行计划」）。 */
const GROUP_OF: Record<PageKey, string> = (() => {
  const m = {} as Record<PageKey, string>;
  for (const g of NAV) for (const it of g.items) m[it.key] = g.group;
  return Object.assign(m, DEEP_GROUP);
})();

// 嵌入 DSH GUI 时由构建注入 VITE_EMBED=1：隐藏独立侧边栏/顶栏，改用紧凑导航；
// 模型管理不再提供自建入口（直接复用 DSH 设置 → 模型）。
const EMBED = import.meta.env.VITE_EMBED === '1';

// 兼容 '#cases' 与 '#/cases' 两种 hash 写法（深链接 / DSH iframe 内嵌）
// 必须用 Object.hasOwn：`h in TITLES` 会命中 Object.prototype 的继承键，
// '#constructor' / '#toString' 之类会被当成合法页面 → page 变成非法值 → 内容区全白。
/** R8：老页面 hash 已并入库工作区，旧链接友好跳转（不留白屏）。 */
const LEGACY_REDIRECT: Record<string, PageKey> = {
  "cases": "workspace",
  "scripts": "workspace",
  "api": "workspace",
  "coverage": "workspace",
  "human": "workspace",
  "env": "workspace",
  "survey": "workspace",
  "issues": "workspace",
  "attribution": "workspace",
  "libraries": "workspace"
};

const parseHash = (): PageKey => {
  const h = location.hash.replace(/^#\/?/, '');
  // 老页面并入工作区：跳到工作区，而不是留一个空内容区
  if (h && Object.hasOwn(LEGACY_REDIRECT, h)) return LEGACY_REDIRECT[h];
  return Object.hasOwn(TITLES, h) ? (h as PageKey) : 'home';
};

export default function App() {
  const [page, setPage] = useState<PageKey>(() => parseHash());
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [backend, setBackend] = useState<{ version: string; db: string } | null>(null);
  const [booting, setBooting] = useState(true);
  // 嵌入模式的手动收起状态（只影响导航轨宽度）；用 localStorage 记住，刷新后保持
  const [navCollapsed, setNavCollapsed] = useState<boolean>(() => {
    try { return localStorage.getItem('autotest.navCollapsed') === '1'; } catch { return false; }
  });
  // 认证态势（P0-1）：checked=已问过服务端；enabled=服务端开启认证；role=当前身份（null=待登录）
  const [auth, setAuth] = useState<{ checked: boolean; enabled: boolean; role: string | null }>({ checked: false, enabled: false, role: null });
  // 标签栏「刷新当前页」用：bump 这个 key 会让内容区整棵子树 remount（等价于重新进页面），
  // 比 window.location.reload() 轻——不掉 hash、不重连 WS、不重新走登录门。
  const [contentKey, setContentKey] = useState(0);

  useEffect(() => {
    try { localStorage.setItem('autotest.navCollapsed', navCollapsed ? '1' : '0'); } catch { /* 忽略（隐私模式等） */ }
  }, [navCollapsed]);

  const goto = (p: PageKey) => {
    setPage(p);
    try { location.hash = p; } catch { /* noop */ }
  };

  // hash 路由监听（必须位于任何条件 return 之前 —— Hooks 规则）
  useEffect(() => {
    const onHash = () => {
      const h = location.hash.replace(/^#\/?/, '');
      // R8：老页面已并入库工作区，旧链接跳转到工作区（不留白屏）。
      // 这里必须自己判断而不能只依赖 parseHash——parseHash 只在初始挂载时用一次，
      // 后续 hashchange 全走 onHash；漏了这段就会"首次进去正常、点旧链接白屏"。
      if (h && Object.hasOwn(LEGACY_REDIRECT, h)) {
        setPage(LEGACY_REDIRECT[h]);
        try { location.hash = LEGACY_REDIRECT[h]; } catch { /* noop */ }
        return;
      }
      // `#settings` 就是「系统配置」页面本身。原先这里额外把设置弹窗也打开，
      // 导致点侧栏「系统配置」时 SettingsPage 与 SettingsModal 叠加成两套界面；
      // 弹窗现在只由侧栏底部「设置」按钮显式打开（不写 hash）。
      if (Object.hasOwn(TITLES, h)) setPage(h as PageKey);
    };
    onHash();
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // 挂载后：拉取后端版本信息
  useEffect(() => {
    let cancelled = false;
    api.health().then((h) => {
      if (!cancelled) setBackend({ version: String((h as { version?: string }).version ?? '?'), db: String((h as { db?: string }).db ?? '?') });
    }).catch(() => {}).finally(() => { if (!cancelled) setBooting(false); });
    return () => { cancelled = true; };
  }, []);

  // 认证态势（P0-1）：问一次免鉴权的 /auth/status；401 广播（key 失效）→ 掉回登录门
  useEffect(() => {
    let cancelled = false;
    api.authStatus().then((s) => {
      if (cancelled) return;
      const role = s.enabled ? s.role : null;
      setRole(role);
      setAuth({ checked: true, enabled: !!s.enabled, role });
    }).catch(() => {
      if (cancelled) return;
      // 旧后端无 /auth/status 或后端未就绪：按未开启处理，不锁门（兼容优先）
      setAuth({ checked: true, enabled: false, role: null });
    });
    const on401 = () => { setRole(null); setAuth((a) => ({ ...a, role: null })); };
    window.addEventListener('autotest:unauthorized', on401);
    return () => { cancelled = true; window.removeEventListener('autotest:unauthorized', on401); };
  }, []);

  const renderPage = () => (
    <ErrorBoundary resetKey={page} key={`${page}:${contentKey}`}>
      {page === 'home' && <HomePage />}
      {page === 'tasks' && <TasksPage />}
      {page === 'knowledge' && <KnowledgePage />}
      {page === 'plans' && <PlansPage />}
      {page === 'analysis' && <AnalysisPage />}
      {page === 'debug' && <DebugPage />}
      {page === 'devices' && <DevicesPage />}
      {page === 'prompts' && <PromptsPage />}
      {page === 'agents' && <AgentBindingsPage />}
      {page === 'workspace' && <LibraryWorkspace />}
      {page === 'assets' && <AssetsPage />}
      {page === 'execution' && <ExecutionPage />}
      {page === 'config' && <ConfigPage />}
      {page === 'settings' && <SettingsPage />}
    </ErrorBoundary>
  );

  // 登录门（P0-1）：认证开启且当前无有效身份时，只渲染登录页（hooks 均已在上方，规则安全）
  if (auth.checked && auth.enabled && !auth.role) {
    return (
      <LoginScreen
        onLogin={(role) => {
          setRole(role);
          setAuth((a) => ({ ...a, role }));
        }}
      />
    );
  }

  // 顶栏/角标文本：后端版本 + 库引擎 + （认证开启时的）当前角色
  const pillText = `${backend ? `v${backend.version} · ${backend.db}` : '连接中'}${auth.enabled && auth.role ? ` · ${ROLE_LABEL[auth.role] ?? auth.role}` : ''}`;
  // 嵌入布局的侧栏只有 190px，底栏还要并排两个主题按钮 + 收起按钮：
  // 完整胶囊会被裁成「0.0-rc.1 …」。这里只保留版本号，db/角色放 title 里。
  const embedPillText = backend ? `v${backend.version}` : '连接中';

  if (EMBED) {
    // 嵌入 DSH 主区的布局：左侧导航栏 + 右侧页面详情（面包屑 + 内容）。
    // 导航支持手动收起为图标轨道（窄宽度下由 CSS 媒体查询自动收起）。
    return (
      <div className={`app embed ${navCollapsed ? 'nav-collapsed' : ''}`}>
        <aside className="embed-side">
          <div className="embed-brand">
            <span className="embed-logo">A</span>
            <span className="embed-brand-text">
              <span className="embed-brand-name">AutoTest 平台</span>
              <span className="embed-brand-sub">鸿蒙三方库自动化测试</span>
            </span>
          </div>
          <nav className="embed-nav" aria-label="主导航">
            {NAV.map((g, gi) => (
              <div key={g.group} className="embed-nav-group">
                <div className="embed-nav-group-title">{String(gi + 1).padStart(2, '0')} / {g.group}</div>
                {g.items.map((it) => (
                  <button
                    key={it.key}
                    type="button"
                    title={it.label}
                    aria-current={page === it.key ? 'page' : undefined}
                    className={`embed-nav-item ${page === it.key ? 'active' : ''}`}
                    onClick={() => goto(it.key)}
                  >
                    <span className="ico"><Icon name={it.icon} size={15} /></span>
                    <span className="lbl">{it.label}</span>
                  </button>
                ))}
              </div>
            ))}
          </nav>
          <div className="embed-side-foot">
            <span className="tb-pill" title={backend ? `后端版本 ${backend.version} · ${backend.db}${auth.enabled && auth.role ? ` · ${ROLE_LABEL[auth.role] ?? auth.role}` : ''}` : '加载中'}>
              <span className="dot green" /> {embedPillText}
            </span>
            <ThemeSwitch />
            <button
              type="button"
              className="embed-collapse"
              aria-label={navCollapsed ? '展开导航' : '收起导航'}
              title={navCollapsed ? '展开导航' : '收起导航'}
              onClick={() => setNavCollapsed((v) => !v)}
            >
              {navCollapsed ? '»' : '«'}
            </button>
          </div>
        </aside>
        <main className="embed-main">
          <nav className="embed-crumb" aria-label="当前位置">
            {NAV_INDEX[page] && <span className="tb-index">{NAV_INDEX[page]}</span>}
            <span className="crumb-group">{GROUP_OF[page]}</span>
            <span className="crumb-sep">/</span>
            <b>{TITLES[page]}</b>
            <span className="tb-en">{TITLE_EN[page]}</span>
          </nav>
          <TabBar active={page} titles={TITLES} onNavigate={goto} onRefresh={() => setContentKey((k) => k + 1)} compact />
          <div className="embed-content">
            <div className="content-inner">{renderPage()}</div>
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-logo">A</div>
          <div className="brand-text">
            <div className="brand-name">AutoTest</div>
            <div className="brand-sub">HarmonyOS Testing</div>
          </div>
        </div>
        <div className="side-caption">鸿蒙三方库自动化测试平台</div>

        <nav className="nav" aria-label="主导航">
          {NAV.map((g) => (
            <div key={g.group} className="nav-group-wrap">
              <div className="nav-group">
                <span>{g.group}</span>
              </div>
              {g.items.map((it) => (
                <button
                  key={it.key}
                  type="button"
                  aria-current={page === it.key ? 'page' : undefined}
                  className={`nav-item ${page === it.key ? 'active' : ''}`}
                  onClick={() => goto(it.key)}
                >
                  <span className="ico"><Icon name={it.icon} size={16} /></span>
                  <span className="lbl">{it.label}</span>
                  {it.badge && <span className="badge">{it.badge}</span>}
                  <span className="idx" aria-hidden="true">{NAV_INDEX[it.key]}</span>
                </button>
              ))}
            </div>
          ))}
        </nav>

        <div className="side-foot">
          <button type="button" className="set-trigger" onClick={() => setSettingsOpen(true)}>
            <Icon name="sliders" size={14} />
            设置
            <span className="hint">MODEL</span>
          </button>
          <div className="side-foot-row">
            <span className={`dot ${backend ? 'green' : ''}`} />
            <span className="side-version" title={backend ? `后端版本 ${backend.version} · ${backend.db}` : '正在连接后端'}>
              {backend ? `v${backend.version} · ${backend.db}` : '连接中'}
            </span>
          </div>
        </div>
      </aside>

      <div className="main">
        <header className="topbar">
          <div className="tb-crumb">
            {NAV_INDEX[page] && <span className="tb-index">{NAV_INDEX[page]}</span>}
            <span className="crumb-group">{GROUP_OF[page]}</span>
            <span className="tb-sep">/</span>
            <b>{TITLES[page]}</b>
            <span className="tb-en">{TITLE_EN[page]}</span>
          </div>
          <div className="tb-spacer" />
          <ThemeSwitch />
          <div className="tb-pill" title={backend ? `后端版本 ${backend.version} · ${backend.db}` : '加载中'}>
            <span className="dot green" /> {pillText}
          </div>
        </header>
        <TabBar active={page} titles={TITLES} onNavigate={goto} onRefresh={() => setContentKey((k) => k + 1)} />
        <div className="content">
          <div className="content-inner">{renderPage()}</div>
        </div>
      </div>

      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </div>
  );
}
