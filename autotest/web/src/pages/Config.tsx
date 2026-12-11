import { useEffect, useState } from 'react';
import SettingsPage from '../views/Settings';
import PromptsPage from '../views/Prompts';
import AgentBindingsPage from '../views/AgentBindings';
import AnalysisPage from '../views/Analysis';
import { Icon, type IconName } from '../components/Icon';
import { onConfigTabIntent, takeConfigTabIntent } from '../configTab';

/**
 * 配置页（R8 Phase 2c）—— 平台配置与跨库分析的统一入口。
 *
 * 产品动机：设置 / Prompt / Agent 绑定 / 数据分析原先散落在「资源与配置」和
 * 「智能分析」两个分组里。四者的共性都是"平台级"的——不针对某一个库，
 * 而是配置整个平台怎么工作、或从全局视角看数据。收成一个页面的 4 个 Tab。
 */
type Tab = 'settings' | 'prompts' | 'agents' | 'analysis';

const TABS: Array<{ key: Tab; label: string; icon: IconName }> = [
  { key: 'settings', label: '系统设置', icon: 'settings' },
  { key: 'prompts', label: 'Prompt', icon: 'prompt' },
  { key: 'agents', label: '智能体', icon: 'agents' },
  { key: 'analysis', label: '数据分析', icon: 'chart' },
];

export default function ConfigPage() {
  // 初始 Tab 可能来自别处的跳转意图（设置弹框 →「打开智能体页」）
  const [tab, setTab] = useState<Tab>(() => takeConfigTabIntent() ?? 'settings');

  // 已挂载时再收到跳转意图（例如从设置弹框再次点进来）→ 直接切 Tab
  useEffect(() => onConfigTabIntent((t) => setTab(t as Tab)), []);

  return (
    <>
      <div className="page-head">
        <div className="page-head-main">
          <h1 className="page-title">配置</h1>
          <div className="page-desc">
            平台级配置与全局数据分析 —— 系统设置、Agent 提示词模板、Agent 绑定，
            以及跨库的执行与用例统计。
          </div>
        </div>
      </div>

      <div className="ws-tabs" style={{ borderBottom: '1px solid var(--border)', marginBottom: 14 }}>
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            className={`ws-tab ${tab === t.key ? 'active' : ''}`}
            onClick={() => setTab(t.key)}
          >
            <span className="ico"><Icon name={t.icon} size={15} /></span>{t.label}
          </button>
        ))}
      </div>

      <div className="page-tab-body">
        {tab === 'settings' && <SettingsPage />}
        {tab === 'prompts' && <PromptsPage />}
        {tab === 'agents' && <AgentBindingsPage />}
        {tab === 'analysis' && <AnalysisPage />}
      </div>
    </>
  );
}
