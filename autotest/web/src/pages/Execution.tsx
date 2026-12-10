import { useState } from 'react';
import PlansPage from '../views/Plans';
import TasksPage from '../views/Tasks';
import DevicesPage from '../views/Devices';
import DebugPage from '../views/Debug';
import BaselinesPage from '../views/Baselines';
import { Icon, type IconName } from '../components/Icon';

/**
 * 执行页（R8 Phase 2b）—— 「现在什么在跑」的统一视图。
 *
 * 产品动机：执行相关的四个页面（计划/任务/设备/调试）原先散落在两个导航分组里，
 * 用户的真实任务是"发起一次执行 → 看它跑到哪 → 失败了看轨迹 → 换台设备重跑"，
 * 这条路被切成 4 个页面。这里收成一个页面的 4 个 Tab。
 *
 * 调试会话（Debug）由此从独立页面降级为页内视图——它的定位本来就是
 * "某次执行的轨迹与 AI 思考"，不该占据一级导航。
 *
 * B1 新增「测试基线」Tab（设计 §11.4）：基线是执行的锚点——先有可复现的代码基线，
 * 执行记录才能追溯（BL-… / commit / 用例版本 chips 见「调试会话」）。
 */
type Tab = 'plans' | 'baselines' | 'tasks' | 'devices' | 'debug';

const TABS: Array<{ key: Tab; label: string; icon: IconName }> = [
  { key: 'plans', label: '执行计划', icon: 'calendar' },
  { key: 'baselines', label: '测试基线', icon: 'flag' },
  { key: 'tasks', label: '任务', icon: 'checklist' },
  { key: 'devices', label: '设备', icon: 'device' },
  { key: 'debug', label: '调试会话', icon: 'bug' },
];

export default function ExecutionPage() {
  const [tab, setTab] = useState<Tab>('plans');

  return (
    <>
      <div className="page-head">
        <div className="page-head-main">
          <h1 className="page-title">执行</h1>
          <div className="page-desc">
            执行计划、测试基线、AI 任务、真机设备与调试轨迹。严格真机执行——设备未连接时计划直接失败并写明原因，
            不会回退模拟。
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
        {tab === 'plans' && <PlansPage />}
        {tab === 'baselines' && <BaselinesPage />}
        {tab === 'tasks' && <TasksPage />}
        {tab === 'devices' && <DevicesPage />}
        {tab === 'debug' && <DebugPage />}
      </div>
    </>
  );
}
