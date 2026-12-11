// 系统配置的结构化描述（DSH 风格：能力/参数分组 + 人话说明，而不是「label + DB key」两列）。
//
// 为什么单独成文件：
//   1) 设置项的"说明"是产品文案，会被反复打磨，混在 500 行的弹框组件里没人愿意改；
//   2) 默认值以服务端 services/settings.ts 的 SETTING_DEFAULTS 为准，这里只是**展示用**的
//      兜底与范围约束，两边不一致时以服务端为准（保存走 /settings 接口）。
//
// 设计对齐 deepseek-harness 的设置面板：
//   · 一组 = 一个能力面（模型 / 任务规模 / 生成与自审 / LLM 行为），组间留白 > 组内；
//   · 每个字段：标签在上 → 输入通栏 → 说明在下（说明讲"影响什么"，不写 DB key）；
//   · 布尔项用开关，模型项从已配置模型里选（不让用户手打 model id）。

export type FieldType = 'text' | 'number' | 'bool' | 'json' | 'model' | 'range';

export interface CfgField {
  key: string;
  label: string;
  type: FieldType;
  /** 人话说明：这个设置影响什么、调大调小会怎样。不写 DB key。 */
  hint?: string;
  /** 数值单位（显示在标签右侧） */
  unit?: string;
  min?: number;
  max?: number;
  step?: number;
  /** 服务端默认值（与 services/settings.ts 的 SETTING_DEFAULTS 对齐，用于「恢复默认」） */
  defaultValue: string | number | boolean;
  /** 留空时的含义（仅 text/model 用），保存空串即恢复该行为 */
  emptyMeans?: string;
}

export interface CfgGroup {
  title: string;
  desc?: string;
  /** agents = 渲染成内置智能体卡片（数据来自 /prompts，不是 settings） */
  kind?: 'agents';
  fields?: CfgField[];
}

export interface CfgSection {
  title: string;
  desc: string;
  groups: CfgGroup[];
}

const S: Record<string, CfgSection> = {
  general: {
    title: '通用',
    desc: '工作区是平台读写代码、脚本与遍历报告的根目录。留空时回退到启动目录下的 workspace 并给出提示。',
    groups: [
      {
        title: '工作区',
        fields: [
          {
            key: 'app.workspace',
            label: '工作区路径',
            type: 'text',
            defaultValue: '',
            emptyMeans: '启动目录下的 workspace',
            hint: '三方库代码、脚本资产、遍历报告都落在这里。换机器或换系统后要重新指定，否则文件会散落到各处。',
          },
        ],
      },
      {
        title: '调度',
        fields: [
          {
            key: 'exec.schedulerEnabled',
            label: '启用调度器',
            type: 'bool',
            defaultValue: true,
            hint: '多节点部署时只让主节点开启，避免定时计划与统计预热被重复执行。单机部署保持开启。',
          },
        ],
      },
    ],
  },

  agent: {
    title: 'Agent 与任务',
    desc:
      '平台内置的智能体决定「怎么写用例、怎么归因、怎么编排」；下面的参数控制它们的执行规模与代价。保存后立即生效。',
    groups: [
      { kind: 'agents', title: '智能体', desc: '内置角色及其绑定的技能。内容在「资产 → Prompt」里维护。' },
      {
        title: '模型',
        desc: '决定调用哪个模型。环境变量 AUTOTEST_LLM_* 存在时优先于这里。',
        fields: [
          {
            key: 'agent.defaultModel',
            label: '默认模型',
            type: 'model',
            defaultValue: '',
            emptyMeans: '按模型列表顺序选择（默认模型优先）',
            hint: '只影响"用哪个模型"，不影响是否可用。选中的模型仍需在「模型」里配置好凭据。',
          },
        ],
      },
      {
        title: '任务规模',
        desc: '限制单个任务能吃掉多少资源，防止一次跑飞。',
        fields: [
          {
            key: 'agent.maxCasesPerTask',
            label: '单任务用例上限',
            type: 'number',
            min: 1,
            max: 5000,
            defaultValue: 20,
            hint: '一个任务（或一次遍历）最多生成多少条用例。调大能一次覆盖更多，但单次耗时与 token 成本同步上升。',
          },
          {
            key: 'agent.maxTokensPerTask',
            label: '单任务 token 上限',
            type: 'number',
            min: 0,
            step: 1000,
            defaultValue: 300000,
            unit: 'tokens',
            hint: '输入 + 输出累计，用尽后中止后续模型调用并报错。填 0 表示不限制（不建议：模型跑飞时会一路烧钱）。',
          },
        ],
      },
      {
        title: '生成与自审',
        desc: '用例生成的质量与稳定性参数。默认值适合大多数三方库。',
        fields: [
          {
            key: 'agent.caseReviewRounds',
            label: '自审轮次上限',
            type: 'number',
            min: 0,
            max: 5,
            defaultValue: 2,
            hint: '生成后自动重写/补强的轮次。调大质量更高但更慢；填 0 关闭自审。',
          },
          {
            key: 'agent.genPagesPerShard',
            label: '分片大小',
            type: 'number',
            min: 1,
            max: 6,
            defaultValue: 2,
            unit: '页/次',
            hint: '每次模型调用处理几页。调小能降低输出被截断的概率，代价是调用次数变多。',
          },
          {
            key: 'agent.genShardConcurrency',
            label: '分片并发数',
            type: 'number',
            min: 1,
            max: 4,
            defaultValue: 3,
            hint: '同时跑几个分片。受 LLM 限流约束，调大不一定更快。',
          },
          {
            key: 'agent.dryRunEnabled',
            label: '生成后真机 dry-run',
            type: 'bool',
            defaultValue: true,
            hint: '把生成的用例在真机上试跑，用失败证据回灌优化。关闭后只产出静态用例（更快，但没有真机验证）。',
          },
          {
            key: 'agent.dryRunMaxCases',
            label: 'dry-run 用例上限',
            type: 'number',
            min: 0,
            max: 50,
            defaultValue: 5,
            unit: '条',
            hint: '真机执行慢，限制单次任务最多试跑多少条。填 0 等于关闭（但仍需上面的开关为开）。',
          },
        ],
      },
      {
        title: 'LLM 行为',
        desc: '所有模型调用的通用参数。',
        fields: [
          {
            key: 'exec.llmTemperature',
            label: '温度',
            type: 'range',
            min: 0,
            max: 1,
            step: 0.05,
            defaultValue: 0.4,
            hint: '越低越稳定保守，越高越发散。用例生成建议 0.3–0.5；调太高容易出现编造的接口。',
          },
          {
            key: 'exec.llmTimeoutMs',
            label: '单次调用超时',
            type: 'number',
            min: 5000,
            step: 5000,
            defaultValue: 180000,
            unit: '毫秒',
            hint: '一次模型调用的等待上限。长上下文或慢模型要调大，否则会被判超时重试。',
          },
        ],
      },
    ],
  },

  data: {
    title: '数据与缓存',
    desc: '缓存与分表策略。默认走进程内 LRU；配了 Redis 才能在多节点间共享缓存。',
    groups: [
      {
        title: '缓存',
        fields: [
          {
            key: 'data.redisCache',
            label: '启用 Redis 缓存',
            type: 'bool',
            defaultValue: false,
            hint: '多节点部署时共享缓存（统计、列表等）。单机可不启用，走进程内 LRU。',
          },
          {
            key: 'data.redisUrl',
            label: 'Redis 地址',
            type: 'text',
            defaultValue: '',
            emptyMeans: '不连接 Redis',
            hint: '形如 redis://[:密码@]主机:端口/库号。该值落库前加密，页面上只回显掩码。',
          },
          {
            key: 'data.cacheTtlSeconds',
            label: '缓存有效期',
            type: 'number',
            min: 0,
            defaultValue: 30,
            unit: '秒',
            hint: '缓存多久后失效。调大更省数据库、但数据更新后要等更久才可见。',
          },
        ],
      },
      {
        title: '分表',
        fields: [
          {
            key: 'data.shardCount',
            label: '用例分表数',
            type: 'number',
            min: 1,
            max: 256,
            step: 1,
            defaultValue: 16,
            hint: '用例按库哈希散列到多少张分表。改动需要迁移存量数据，非必要不要动。',
          },
        ],
      },
    ],
  },

  device: {
    title: '设备与执行',
    desc: '真机执行引擎与脚本执行方式。执行引擎决定用例怎么跑，脚本模式决定"跑什么"。',
    groups: [
      {
        title: '执行',
        fields: [
          {
            key: 'device.execEngine',
            label: '执行引擎',
            type: 'text',
            defaultValue: 'hdc',
            emptyMeans: 'hdc',
            hint: 'hdc = 真机执行；simulate = 模拟（只用于开发自测，结论不可信）。',
          },
          {
            key: 'exec.scriptMode',
            label: '脚本执行模式',
            type: 'text',
            defaultValue: 'step',
            emptyMeans: 'step',
            hint: 'step = 按用例步骤逐步驱动；script = 直接跑生成的 Python 脚本。',
          },
        ],
      },
      {
        title: '设备发现',
        fields: [
          {
            key: 'device.autoScanInterval',
            label: '自动检测间隔',
            type: 'number',
            min: 0,
            defaultValue: 30,
            unit: '秒',
            hint: '后台多久扫一次在线设备。填 0 关闭自动检测（仍可手动刷新）。',
          },
          {
            key: 'device.appAbilities',
            label: '应用启动映射',
            type: 'json',
            defaultValue: '{}',
            hint: '应用中文名 → Ability 的映射，JSON 对象，如 {"时钟":"com.huawei.hmos.clock/.MainAbility"}。',
          },
        ],
      },
    ],
  },
};

export function sectionSchema(key: string): CfgSection | null {
  return S[key] ?? null;
}

/** 所有受管字段（用于「恢复默认」与脏值判断）。 */
export function sectionFields(key: string): CfgField[] {
  const s = S[key];
  if (!s) return [];
  return s.groups.flatMap((g) => g.fields ?? []);
}
