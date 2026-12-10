import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import ApiKeyManager from '../components/ApiKeyManager';

interface SettingItem { key: string; value: string | number | boolean | null; updatedAt: string | null }
interface ShardStat { shard: number; libraries: number; cases: number }

const SECTIONS: Array<{ title: string; desc: string; fields: Array<{ key: string; label: string; type: 'text' | 'number' | 'bool'; hint?: string }> }> = [
  {
    title: '通用', desc: '基础工作区与默认规模', fields: [
      { key: 'app.workspace', label: '工作区路径', type: 'text', hint: '仓库 / 脚本 / 遍历报告统一存放处 · 留空 = 启动目录下的 workspace（不推荐）' },
      { key: 'libraries.xlsxPath', label: '三方库测试表路径', type: 'text', hint: '人维护的 xlsx（库清单 + 仓库地址），库管理页「从表同步」读它 · 留空 = 插件 data 目录下的「三方库测试表.xlsx」' },
    ],
  },
  {
    title: 'Agent 与任务', desc: 'AI 任务执行参数', fields: [
      { key: 'agent.defaultModel', label: '默认模型', type: 'text', hint: '留空 = 跟随 DSH 当前默认模型' },
      { key: 'agent.maxCasesPerTask', label: '单任务用例上限', type: 'number' },
      { key: 'agent.maxTokensPerTask', label: '单任务 token 上限', type: 'number', hint: '成本闸门：单任务累计 tokens_in+out 达到即中止后续模型调用，0=不限制，默认 300000' },
      { key: 'agent.caseReviewRounds', label: '用例自审进化轮次', type: 'number', hint: '0-4，生成后评审 Agent 自动修订（真实可操作/逻辑合理/预期清晰），教训沉淀复用' },
      { key: 'exec.llmTemperature', label: 'LLM 温度（0-1）', type: 'number' },
      { key: 'exec.llmTimeoutMs', label: 'LLM 超时（毫秒）', type: 'number' },
    ],
  },
  {
    title: '执行计划', desc: '各类型计划的单次执行规模上限（防止误触发全量跑批）', fields: [
      { key: 'exec.planSampleFull', label: '全量计划抽样', type: 'number' },
      { key: 'exec.planSampleBatch', label: '批量计划抽样', type: 'number' },
      { key: 'exec.planSampleSingle', label: '单独计划抽样', type: 'number' },
    ],
  },
  {
    title: '数据与缓存（M7）', desc: 'Redis 缓存与分表', fields: [
      { key: 'data.redisCache', label: '启用 Redis 缓存', type: 'bool' },
      { key: 'data.redisUrl', label: 'Redis URL（留空走内存 LRU）', type: 'text' },
      { key: 'data.cacheTtlSeconds', label: '缓存 TTL（秒）', type: 'number' },
      { key: 'data.shardCount', label: '用例分表数', type: 'number' },
    ],
  },
  {
    title: '设备与执行', desc: '真机识别与应用启动映射（执行一律走真机，无在线设备直接失败）', fields: [
      { key: 'device.autoScanInterval', label: '设备自动检测间隔（秒）', type: 'number', hint: '0=关闭；启动时立即检测一次，此后按间隔自动维护在线状态' },
      { key: 'device.appAbilities', label: '应用启动映射（JSON）', type: 'text', hint: '{"时钟":"com.xx/.MainAbility"}' },
    ],
  },
  {
    title: '真机遍历', desc: 'UI 遍历引擎参数（任务页「真机遍历生成用例」执行时生效）', fields: [
      { key: 'explore.maxDepth', label: '遍历深度安全上限', type: 'number', hint: 'BFS 最大层级，1-20。仅作安全上限，真正限流靠下面三项预算' },
      { key: 'explore.maxPages', label: '页面数上限', type: 'number', hint: '最多收录页面数，1-200，默认 40' },
      { key: 'explore.maxMinutes', label: '遍历时长上限（分钟）', type: 'number', hint: '单次遍历到点即停，停止原因写入覆盖率报告，默认 20' },
      { key: 'explore.maxClicksPerPage', label: '单页点击上限', type: 'number', hint: '防止异常页面把预算耗在一页，1-500，默认 100' },
      { key: 'explore.controlsPerPage', label: '每页控件清单上限', type: 'number', hint: '可交互控件 + 展示文本，1-300，默认 60（对所有页面统一生效）' },
      { key: 'explore.maxSwipePerPage', label: '单页滑动次数上限', type: 'number', hint: '为看全越界动画/内容最多滑动次数，0-20，默认 5' },
      { key: 'explore.signatureIncludesLayout', label: '页面签名含布局', type: 'bool', hint: '开启后坐标参与去重（对布局敏感）；动画页建议关闭，默认关' },
      { key: 'explore.statusBarFilter', label: '状态栏过滤', type: 'bool', hint: '按系统 bundleName 子树丢弃 + 高度阈值兜底' },
      { key: 'explore.systemBundles', label: '系统窗口包名清单', type: 'text', hint: '逗号分隔，追加到内置清单（sceneboard/systemui 等）' },
    ],
  },
  {
    title: '服务器化', desc: '业务数据库（MySQL / 本地 SQLite 降级）', fields: [
      { key: 'db.mysqlUrl', label: 'MySQL 连接串', type: 'text', hint: 'mysql://用户:密码@127.0.0.1:3306/autotest · 留空时自动降级为本地 SQLite（data/autotest.sqlite3）' },
    ],
  },
];

export default function SettingsPage() {
  const [values, setValues] = useState<Record<string, string | number | boolean>>({});
  const [loaded, setLoaded] = useState(false);
  const [shards, setShards] = useState<ShardStat[]>([]);
  const [dshDefault, setDshDefault] = useState<{ provider: string; model: string } | null>(null);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  // 工作区辅助
  const [wsInfo, setWsInfo] = useState<{ configured: boolean; effective: string; notice?: string | null } | null>(null);
  // 从后端加载到的原始工作区值 —— 必须单独存：save() 里再读 values 拿到的是用户改后的值，
  // 拿它自己跟自己比永远相等，"工作区变更后自动刷新"就成了永不触发的死代码。
  const [loadedWorkspace, setLoadedWorkspace] = useState('');

  useEffect(() => {
    api.workspaceInfo().then(setWsInfo).catch(() => {});
  }, []);

  const load = useCallback(() => {
    api.settings()
      .then((rows) => {
        const map: Record<string, string | number | boolean> = {};
        for (const r of rows) if (r.value !== null) map[r.key] = r.value as string | number | boolean;
        setValues(map);
        setLoadedWorkspace(String(map['app.workspace'] ?? '').trim());
        setLoaded(true);
      })
      .catch((e) => setError(String((e as Error).message)));
    api.sharding().then(setShards).catch(() => {});
    api.dshDefaultModel().then((r) => setDshDefault(r.dshDefault)).catch(() => {});
  }, []);

  useEffect(() => { load(); }, [load]);

  const save = async () => {
    setSaving(true); setMsg(''); setError('');
    const newWorkspace = String(values['app.workspace'] ?? '').trim();
    try {
      for (const [key, value] of Object.entries(values)) {
        if (value === '') continue;   // 被清空的字段视为"不改动"，避免写入空串/0
        await api.updateSetting(key, value);
      }
      if (newWorkspace !== loadedWorkspace) {
        // 工作区变更：仓库/脚本/遍历报告全部换目录 → 整页刷新让所有页面立即读取新目录数据
        setMsg('配置已保存 · 检测到工作区路径变更，正在刷新全平台数据…');
        setTimeout(() => window.location.reload(), 900);
        return;
      }
      setMsg('配置已保存，立即生效');
      setLoadedWorkspace(newWorkspace);
      load();
    } catch (e) {
      setError(String((e as Error).message));
    } finally {
      setSaving(false);
    }
  };

  const openWsDir = async (): Promise<void> => {
    try {
      const p = String(values['app.workspace'] ?? '').trim();
      const r = await api.openWorkspace(p || undefined);
      setMsg(`已在资源管理器打开：${r.opened}`);
      api.workspaceInfo().then(setWsInfo).catch(() => {});
    } catch (e) {
      setError(String((e as Error).message));
    }
  };

  if (!loaded) return <div className="card muted" style={{ padding: 28 }}>加载配置中…</div>;

  return (
    <>
      <div className="page-head">
        <div className="page-head-main">
          <h1 className="page-title">系统配置</h1>
          <div className="page-desc">
            AI 任务 / 执行计划 / 数据缓存与分表 / 设备执行（模型在弹窗「设置 → 模型」里管理）
          </div>
        </div>
        <div className="page-head-actions">
          <button className="btn primary" disabled={saving} onClick={save}>{saving ? '保存中…' : '保存全部配置'}</button>
        </div>
      </div>

      {error && <div className="error">{error}</div>}
      {msg && <div className="ok">✓ {msg}</div>}

      <ApiKeyManager />

      {SECTIONS.map((sec, i) => (
        <section key={sec.title} className="tk-panel">
          <div className="tk-panel-head">
            <span className="label">{String(i + 2).padStart(2, '0')} / Settings</span>
            <span className="t">{sec.title}</span>
            <span className="aside">{sec.desc}</span>
          </div>
          <div className="tk-panel-body">
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 12 }}>
            {sec.fields.map((f) => (
              <label className="tk-field" key={f.key}>
                <span className="muted" style={{ fontSize: 12 }}>
                  {f.label}
                  <span style={{ color: 'var(--text3)' }}> · {f.key}</span>
                </span>
                {f.type === 'bool' ? (
                  <select
                    className="select"
                    value={values[f.key] === true ? 'true' : 'false'}
                    onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value === 'true' }))}
                  >
                    <option value="true">开启</option>
                    <option value="false">关闭</option>
                  </select>
                ) : (
                  <input
                    className="input"
                    type={f.type}
                    value={String(values[f.key] ?? '')}
                    onChange={(e) => setValues((v) => ({
                      ...v,
                      // 数字字段清空时保持空串，不要 Number('')=0 —— 否则"清空"会变成"写入 0"
                      // （LLM 温度、抽样条数等被悄悄写成 0）；空值在保存时被跳过。
                      [f.key]: f.type === 'number' ? (e.target.value === '' ? '' : Number(e.target.value)) : e.target.value,
                    }))}
                  />
                )}
                {f.key === 'app.workspace' && (
                  <>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button className="btn sm" type="button" title="在服务器本机打开（不存在则创建）该目录" onClick={() => void openWsDir()}>打开 / 创建目录</button>
                      <button className="btn sm" type="button" disabled={!wsInfo} title="把当前实际生效的工作区路径填入输入框" onClick={() => wsInfo && setValues((v) => ({ ...v, 'app.workspace': wsInfo.effective }))}>↙ 填入生效路径</button>
                    </div>
                    {wsInfo && (
                      <span className="muted" style={{ fontSize: 11, wordBreak: 'break-all' }}>
                        当前生效：{wsInfo.effective}{wsInfo.configured ? ' · 已配置' : ' · 未配置（回退启动目录，使用任务时会提示）'}
                      </span>
                    )}
                    {wsInfo?.notice && (
                      <span className="s-notice" style={{ wordBreak: 'break-all' }}>{wsInfo.notice.replace(/^[\u26A0\uFE0F]+\s*/u, '')}</span>
                    )}
                  </>
                )}
              </label>
            ))}
            </div>
            {sec.title === 'Agent 与任务' && dshDefault && (
              <div className="muted" style={{ fontSize: 11.5, marginTop: 10 }}>
                回退用的默认模型：{dshDefault.provider}/{dshDefault.model}（默认模型留空时自动用它）
              </div>
            )}
          </div>
        </section>
      ))}

      <div className="card">
        <div className="card-h">
          <span className="t">分表统计（M7 · library_id % {values['data.shardCount'] ?? 16}）</span>
          <span className="sub">生产 MySQL 按 cases_{'{'}shard{'}'} 物理分表，SQLite 开发单表但路由一致</span>
        </div>
        <div style={{ maxHeight: 260, overflowY: 'auto' }}>
          <table>
            <thead><tr><th>分片</th><th>库数</th><th>用例数</th></tr></thead>
            <tbody>
              {shards.map((s) => (
                <tr key={s.shard}><td>shard-{s.shard}</td><td>{s.libraries}</td><td>{s.cases}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
