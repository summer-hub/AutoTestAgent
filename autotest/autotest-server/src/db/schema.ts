// ============================================================
// AutoTest 平台 — 业务库 Schema（MySQL 8，服务器化）
//  - 时间戳由应用层写入 ISO-8601 字符串（VARCHAR(32)）
//  - MySQL 8 TEXT 列不允许 DEFAULT，带默认值的用 VARCHAR
//  - 用例主表预留 cases_0..15 分片（repository 层路由），当前单表
// ============================================================

export const SCHEMA = `
-- 三方库（400 个）
CREATE TABLE IF NOT EXISTS libraries (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(128) NOT NULL,
  repo_url VARCHAR(512) NOT NULL DEFAULT '',
  repo_subpath VARCHAR(512) NOT NULL DEFAULT '',
  description MEDIUMTEXT NOT NULL,
  current_version VARCHAR(64) NOT NULL DEFAULT 'v0.0.0',
  last_commit VARCHAR(64) NOT NULL DEFAULT '',
  package_name VARCHAR(128) NOT NULL DEFAULT '',
  main_ability VARCHAR(255) NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL DEFAULT 'active',
  last_synced_at VARCHAR(32) NULL,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_libraries_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_libraries_status ON libraries(status);

-- 导出符号（接口面的最小事实单元）：P2 的产物，P3 覆盖矩阵的分母
-- 唯一键含 library_version：同一符号换版本重新采集是一条新事实，而不是覆盖历史
CREATE TABLE IF NOT EXISTS api_symbols (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  library_id BIGINT UNSIGNED NOT NULL,
  library_version VARCHAR(64) NOT NULL DEFAULT '',
  name VARCHAR(255) NOT NULL,
  kind VARCHAR(32) NOT NULL,
  signature MEDIUMTEXT NOT NULL,
  -- 签名可信度：full 定位到定义体且拿到参数或方法 / decl-only 只定位到一行声明 / name-only 没定位到定义体
  detail_level VARCHAR(16) NOT NULL DEFAULT 'name-only',
  params_json MEDIUMTEXT NOT NULL,
  returns_json MEDIUMTEXT NOT NULL,
  throws_json MEDIUMTEXT NOT NULL,
  since_version VARCHAR(32) NOT NULL DEFAULT '',
  deprecated TINYINT NOT NULL DEFAULT 0,
  source_file VARCHAR(512) NOT NULL,
  source_line INT NOT NULL DEFAULT 0,
  -- 类的方法清单：class 类符号真正可测的单元是它的方法（v.validate(...)），P3 需要它
  methods_json MEDIUMTEXT NOT NULL,
  doc_refs MEDIUMTEXT NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_api_symbols (library_id, library_version, name, kind)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_api_symbols_lib ON api_symbols(library_id);

-- demo 资产：页面与可注入参数点（接口 ↔ demo 位置的落点，P3/P5 的证据来源）
CREATE TABLE IF NOT EXISTS demo_assets (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  library_id BIGINT UNSIGNED NOT NULL,
  library_version VARCHAR(64) NOT NULL DEFAULT '',
  kind VARCHAR(24) NOT NULL,
  name VARCHAR(255) NOT NULL,
  page_path VARCHAR(512) NOT NULL DEFAULT '',
  source_file VARCHAR(512) NOT NULL DEFAULT '',
  source_line INT NOT NULL DEFAULT 0,
  snippet MEDIUMTEXT NOT NULL,
  mutability VARCHAR(16) NOT NULL DEFAULT 'none',
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_demo_assets (library_id, library_version, kind, name, source_file, source_line)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_demo_assets_lib ON demo_assets(library_id);

-- 覆盖矩阵：接口 × demo × 控件 × 场景适用性（P3 的产物）
CREATE TABLE IF NOT EXISTS coverage_matrix (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  library_id BIGINT UNSIGNED NOT NULL,
  symbol_id BIGINT UNSIGNED NOT NULL,
  demo_asset_id BIGINT UNSIGNED NULL,
  control_ref VARCHAR(255) NOT NULL DEFAULT '',
  page_path VARCHAR(512) NOT NULL DEFAULT '',
  status VARCHAR(24) NOT NULL,
  status_reason VARCHAR(255) NOT NULL DEFAULT '',
  risk_flags MEDIUMTEXT NOT NULL,
  evidence_json MEDIUMTEXT NOT NULL,
  scenario_fit MEDIUMTEXT NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_coverage (library_id, symbol_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_coverage_lib ON coverage_matrix(library_id, status);

-- 人工接管队列（P7）
CREATE TABLE IF NOT EXISTS human_queue (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  library_id BIGINT UNSIGNED NOT NULL,
  case_id BIGINT UNSIGNED NULL,
  stage VARCHAR(32) NOT NULL,
  reason VARCHAR(500) NOT NULL,
  question MEDIUMTEXT NOT NULL,
  payload_json MEDIUMTEXT NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'open',
  resolution MEDIUMTEXT NOT NULL,
  resolved_by VARCHAR(64) NOT NULL DEFAULT '',
  resolved_at VARCHAR(32) NULL,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_human_queue_lib ON human_queue(library_id, status);

-- 用例 ↔ 脚本映射（P8）
CREATE TABLE IF NOT EXISTS case_script_bindings (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  case_id BIGINT UNSIGNED NOT NULL,
  case_version INT NOT NULL,
  script_path VARCHAR(512) NOT NULL,
  script_hash VARCHAR(64) NOT NULL DEFAULT '',
  module_stem VARCHAR(128) NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL DEFAULT 'fresh',
  last_run_status VARCHAR(16) NOT NULL DEFAULT '',
  last_run_at VARCHAR(32) NULL,
  confirmed_at VARCHAR(32) NULL,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_case_script (case_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_case_script_status ON case_script_bindings(status);

-- 知识条目索引（P9）：正文在 wiki 的 .md 文件里，这里只是索引
CREATE TABLE IF NOT EXISTS knowledge_entries (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  wiki_path VARCHAR(512) NOT NULL,
  scope_kind VARCHAR(24) NOT NULL,
  scope_key VARCHAR(255) NOT NULL,
  kind VARCHAR(32) NOT NULL,
  title VARCHAR(255) NOT NULL,
  keywords VARCHAR(512) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'ai_draft',
  confidence TINYINT NOT NULL DEFAULT 50,
  evidence_json MEDIUMTEXT NOT NULL,
  content_hash VARCHAR(64) NOT NULL DEFAULT '',
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  KEY idx_knowledge_lookup (scope_kind, scope_key, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Agent 绑定（P10）
CREATE TABLE IF NOT EXISTS agent_bindings (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  stage VARCHAR(48) NOT NULL,
  scope VARCHAR(48) NOT NULL DEFAULT 'global',
  library_id BIGINT UNSIGNED NULL,
  prompt_id BIGINT UNSIGNED NULL,
  skill_path VARCHAR(512) NOT NULL DEFAULT '',
  model VARCHAR(128) NOT NULL DEFAULT '',
  params_json MEDIUMTEXT NOT NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'builtin',
  external_cmd VARCHAR(512) NOT NULL DEFAULT '',
  enabled TINYINT NOT NULL DEFAULT 1,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_agent_binding (stage, scope, library_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Agent 绑定变更审计（谁在什么时候把哪个阶段从什么改成了什么）
CREATE TABLE IF NOT EXISTS agent_binding_audit (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  stage VARCHAR(48) NOT NULL,
  scope VARCHAR(48) NOT NULL DEFAULT 'global',
  library_id BIGINT UNSIGNED NULL,
  action VARCHAR(16) NOT NULL,
  actor VARCHAR(128) NOT NULL DEFAULT '',
  before_json MEDIUMTEXT NOT NULL,
  after_json MEDIUMTEXT NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  KEY idx_agent_audit_stage (stage, id),
  KEY idx_agent_audit_time (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 用例主表（生产可拆 cases_0..cases_15，library_id % 16 路由）
CREATE TABLE IF NOT EXISTS cases (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  library_id BIGINT UNSIGNED NOT NULL,
  case_no VARCHAR(64) NOT NULL,
  name VARCHAR(255) NOT NULL,
  source VARCHAR(32) NOT NULL DEFAULT '新需求引入',
  precondition MEDIUMTEXT NOT NULL,
  steps MEDIUMTEXT NOT NULL,
  expected MEDIUMTEXT NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT '未执行',
  script_status VARCHAR(16) NOT NULL DEFAULT '未绑定',
  dts_url VARCHAR(512) NOT NULL DEFAULT '',
  current_version INT NOT NULL DEFAULT 1,
  api_symbol_id BIGINT UNSIGNED NULL,
  scenario_kind VARCHAR(16) NOT NULL DEFAULT 'happy',
  priority VARCHAR(4) NOT NULL DEFAULT 'P1',
  testability VARCHAR(8) NOT NULL DEFAULT '',
  testability_reason VARCHAR(500) NOT NULL DEFAULT '',
  demo_patch_json MEDIUMTEXT NOT NULL,
  oracle_json MEDIUMTEXT NOT NULL,
  -- R5：问题现象（人维护的疑问描述，如"点击播放后进度条不动"）。
  -- 与 oracle_json/demo_patch_json 的边界：那些是 Agent 维护的事实，这一列是人写的观察，
  -- 同步/导入绝不覆盖它（同 librarySheet 对 package_name 的边界）。
  symptom MEDIUMTEXT NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_cases_lib_no (library_id, case_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_cases_library ON cases(library_id);
CREATE INDEX idx_cases_source ON cases(source);
CREATE INDEX idx_cases_status ON cases(status);
CREATE INDEX idx_cases_name ON cases(name);

-- R5：问题归因工单。一次「人对用例有疑问」= 一张工单。
-- 与 cases.symptom 的分工：symptom 是**当前**疑问（人维护，可改）；
-- 工单是**历史档案**（每次提交一条，含 AI 根因、证据、人工结论），可追溯、可沉淀知识。
CREATE TABLE IF NOT EXISTS issue_tickets (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  ticket_no VARCHAR(64) NOT NULL,
  case_id BIGINT UNSIGNED NOT NULL,
  library_id BIGINT UNSIGNED NOT NULL,
  symptom MEDIUMTEXT NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'pending',
  root_cause_json MEDIUMTEXT NOT NULL,
  evidence_json MEDIUMTEXT NOT NULL,
  verification_json MEDIUMTEXT NOT NULL,
  verdict MEDIUMTEXT NOT NULL,
  verdict_reason VARCHAR(1000) NOT NULL DEFAULT '',
  verdict_by VARCHAR(64) NOT NULL DEFAULT '',
  verdict_at VARCHAR(32) NULL,
  knowledge_id VARCHAR(64) NOT NULL DEFAULT '',
  task_id BIGINT UNSIGNED NULL,
  execution_id BIGINT UNSIGNED NULL,
  test_run_id BIGINT UNSIGNED NULL,
  run_item_id BIGINT UNSIGNED NULL,
  baseline_id BIGINT UNSIGNED NULL,
  case_version INT NULL,
  attribution VARCHAR(24) NOT NULL DEFAULT 'unknown',
  attribution_reason VARCHAR(500) NOT NULL DEFAULT '',
  input_snapshot_json MEDIUMTEXT NULL,
  report_id BIGINT UNSIGNED NULL,
  error VARCHAR(1000) NOT NULL DEFAULT '',
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_issue_tickets_no (ticket_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_issue_tickets_case ON issue_tickets(case_id, status);
CREATE INDEX idx_issue_tickets_lib ON issue_tickets(library_id, status);
CREATE INDEX idx_issue_tickets_exec ON issue_tickets(execution_id);
CREATE INDEX idx_issue_tickets_attr ON issue_tickets(attribution);

-- 用例 ↔ 接口符号的关联（P11）：一条用例可能覆盖多个接口，一个接口也需要多条用例
-- （正向/空值/边界/大数据），单列 cases.api_symbol_id 表达不了这种多对多。
-- 每条关联必须写出**依据**与置信度：没有依据的关联等于编造，宁可不关联。
CREATE TABLE IF NOT EXISTS case_symbol_links (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  library_id BIGINT UNSIGNED NOT NULL,
  case_id BIGINT UNSIGNED NOT NULL,
  symbol_id BIGINT UNSIGNED NOT NULL,
  -- 关联依据：explicit 生成时就指定 / page 用例所属页命中该接口的 demo 调用页 /
  --           name 用例文本命中符号或方法名 / manual 人工确认（重新关联时不会被覆盖）
  basis VARCHAR(16) NOT NULL,
  -- high 直接证据（explicit/page/manual）· medium 名称命中 · low 仅弱证据（列出但不据此判 covered）
  confidence VARCHAR(8) NOT NULL DEFAULT 'medium',
  detail VARCHAR(500) NOT NULL DEFAULT '',
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_case_symbol_links (case_id, symbol_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_case_symbol_links_lib ON case_symbol_links(library_id);
CREATE INDEX idx_case_symbol_links_symbol ON case_symbol_links(symbol_id);

-- 用例版本历史（快照式；每次更新插入新版本 + 主表 current_version+1）
CREATE TABLE IF NOT EXISTS case_versions (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  case_id BIGINT UNSIGNED NOT NULL,
  version INT NOT NULL,
  snapshot MEDIUMTEXT NOT NULL,
  change_note VARCHAR(255) NOT NULL DEFAULT '',
  author VARCHAR(64) NOT NULL DEFAULT 'AI 用例更新 Agent',
  author_type VARCHAR(16) NOT NULL DEFAULT 'ai',
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_case_versions (case_id, version)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_case_versions_case ON case_versions(case_id);

-- AI 任务（对话输入 / 预置卡片）
CREATE TABLE IF NOT EXISTS tasks (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  task_no VARCHAR(64) NOT NULL,
  type VARCHAR(32) NOT NULL,
  title VARCHAR(255) NOT NULL,
  library_id BIGINT UNSIGNED NULL,
  input MEDIUMTEXT NOT NULL,
  trace MEDIUMTEXT NOT NULL,
  trace_id VARCHAR(64) NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  progress INT NOT NULL DEFAULT 0,
  -- 批次 4：取消请求落库（多 worker / 重启后仍可取消）
  cancel_requested INT NOT NULL DEFAULT 0,
  result_summary TEXT NULL,
  error TEXT NULL,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_tasks_no (task_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_tasks_status ON tasks(status);
CREATE INDEX idx_tasks_library ON tasks(library_id);

-- 执行计划（立即/定时/单独/批量/全量）
CREATE TABLE IF NOT EXISTS plans (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  plan_no VARCHAR(64) NOT NULL,
  name VARCHAR(255) NOT NULL,
  type VARCHAR(16) NOT NULL,
  cron VARCHAR(64) NULL,
  scope MEDIUMTEXT NOT NULL,
  device_ids VARCHAR(2000) NOT NULL DEFAULT '[]',
  status VARCHAR(16) NOT NULL DEFAULT 'draft',
  fail_policy VARCHAR(16) NOT NULL DEFAULT 'continue',
  script_mode VARCHAR(16) NOT NULL DEFAULT '',
  progress INT NOT NULL DEFAULT 0,
  progress_note VARCHAR(300) NOT NULL DEFAULT '',
  error VARCHAR(500) NOT NULL DEFAULT '',
  -- 批次 4：取消请求落库（多 worker / 重启后仍可取消）
  cancel_requested INT NOT NULL DEFAULT 0,
  -- 批次 4：运行中再收到触发时排队一次（完成后自动补跑，不并发）
  pending_run INT NOT NULL DEFAULT 0,
  baseline_id BIGINT UNSIGNED NULL,
  baseline_mode VARCHAR(16) NOT NULL DEFAULT 'latest',
  last_run_at VARCHAR(32) NULL,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_plans_no (plan_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_plans_status ON plans(status);

-- 执行记录（含调试轨迹 / AI 思考）
-- B1 追溯列：test_run_id/run_item_id/baseline_id/case_version/case_snapshot_json/library_version/commit_sha/actual_json。
-- 旧数据允许 NULL（UI 显示「未知（历史数据）」，绝不反推伪造）。
CREATE TABLE IF NOT EXISTS executions (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  plan_id BIGINT UNSIGNED NULL,
  case_id BIGINT UNSIGNED NOT NULL,
  library_id BIGINT UNSIGNED NOT NULL,
  device_id BIGINT UNSIGNED NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  steps MEDIUMTEXT NOT NULL,
  trace_id VARCHAR(64) NOT NULL DEFAULT '',
  test_run_id BIGINT UNSIGNED NULL,
  run_item_id BIGINT UNSIGNED NULL,
  baseline_id BIGINT UNSIGNED NULL,
  case_version INT NULL,
  case_snapshot_json MEDIUMTEXT NULL,
  library_version VARCHAR(64) NOT NULL DEFAULT '',
  commit_sha VARCHAR(64) NOT NULL DEFAULT '',
  actual_json MEDIUMTEXT NULL,
  thinking MEDIUMTEXT NULL,
  logs MEDIUMTEXT NULL,
  started_at VARCHAR(32) NULL,
  finished_at VARCHAR(32) NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_executions_plan ON executions(plan_id);
CREATE INDEX idx_executions_case ON executions(case_id);
CREATE INDEX idx_executions_status ON executions(status);
-- 批次 7：执行列表按库过滤 + id 倒序翻页，缺这个索引会全表扫
CREATE INDEX idx_executions_library ON executions(library_id);
CREATE INDEX idx_executions_baseline ON executions(baseline_id);
CREATE INDEX idx_executions_run ON executions(test_run_id);

-- 执行归档（旧记录按月归档，主表保持小；由 scheduler 每日触发）
-- ⚠️ 列必须与 executions 一一对应：归档用列名显式 INSERT..SELECT，
--    缺列会直接报错（历史上漏过 trace_id，导致归档静默失效）。
CREATE TABLE IF NOT EXISTS executions_archive (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  plan_id BIGINT UNSIGNED NULL,
  case_id BIGINT UNSIGNED NOT NULL,
  library_id BIGINT UNSIGNED NOT NULL,
  device_id BIGINT UNSIGNED NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  steps MEDIUMTEXT NOT NULL,
  trace_id VARCHAR(64) NOT NULL DEFAULT '',
  env_run_id BIGINT UNSIGNED NULL,
  resource_set_id BIGINT UNSIGNED NULL,
  test_run_id BIGINT UNSIGNED NULL,
  run_item_id BIGINT UNSIGNED NULL,
  baseline_id BIGINT UNSIGNED NULL,
  case_version INT NULL,
  case_snapshot_json MEDIUMTEXT NULL,
  library_version VARCHAR(64) NOT NULL DEFAULT '',
  commit_sha VARCHAR(64) NOT NULL DEFAULT '',
  actual_json MEDIUMTEXT NULL,
  thinking MEDIUMTEXT NULL,
  logs MEDIUMTEXT NULL,
  started_at VARCHAR(32) NULL,
  finished_at VARCHAR(32) NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_exa_started ON executions_archive(started_at);

-- 设备（单/多设备、识别、历史设备）
CREATE TABLE IF NOT EXISTS devices (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  serial VARCHAR(64) NOT NULL,
  model VARCHAR(128) NOT NULL DEFAULT '',
  os_version VARCHAR(64) NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL DEFAULT 'offline',
  battery INT NULL,
  memory_usage INT NULL,
  last_seen_at VARCHAR(32) NULL,
  -- 批次 4：设备执行租约（同一台真机同一时刻只允许一个执行）
  exec_lease_owner VARCHAR(64) NOT NULL DEFAULT '',
  exec_lease_until VARCHAR(32) NULL,
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_devices_serial (serial)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_devices_status ON devices(status);

-- Prompt 模板（预设 Agent 提示词）
CREATE TABLE IF NOT EXISTS prompts (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(128) NOT NULL,
  role VARCHAR(32) NOT NULL DEFAULT '',
  content MEDIUMTEXT NOT NULL,
  skill VARCHAR(255) NOT NULL DEFAULT '',
  variables VARCHAR(2000) NOT NULL DEFAULT '[]',
  builtin TINYINT NOT NULL DEFAULT 0,
  version INT NOT NULL DEFAULT 1,
  updated_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 系统配置（键值，value 为 JSON）
CREATE TABLE IF NOT EXISTS settings (
  \`key\` VARCHAR(64) PRIMARY KEY,
  value VARCHAR(4000) NOT NULL DEFAULT 'null',
  updated_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- API Key（认证 + RBAC）：只存 SHA-256 哈希，明文仅在创建响应里展示一次
CREATE TABLE IF NOT EXISTS api_keys (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(128) NOT NULL,
  key_hash CHAR(64) NOT NULL,
  role VARCHAR(16) NOT NULL DEFAULT 'viewer',
  enabled TINYINT NOT NULL DEFAULT 1,
  expires_at VARCHAR(32) NOT NULL DEFAULT '',
  last_used_at VARCHAR(32) NOT NULL DEFAULT '',
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_api_keys_hash (key_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 危险操作审批队列（P0-4）：exec.autoApprove=false 时危险操作先入队；
-- approve = 签发一次性放行令牌（consumed 标记），调用方重试同一 (kind,target) 时消费放行。
CREATE TABLE IF NOT EXISTS approvals (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  kind VARCHAR(64) NOT NULL,
  target VARCHAR(255) NOT NULL,
  payload_json VARCHAR(4000) NOT NULL DEFAULT '{}',
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  requested_by VARCHAR(128) NOT NULL DEFAULT '',
  decided_by VARCHAR(128) NOT NULL DEFAULT '',
  reason VARCHAR(500) NOT NULL DEFAULT '',
  consumed TINYINT NOT NULL DEFAULT 0,
  created_at VARCHAR(32) NOT NULL,
  decided_at VARCHAR(32) NOT NULL DEFAULT '',
  KEY idx_approvals_status (status, kind, target)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 大模型配置（可在设置中自定义添加）
CREATE TABLE IF NOT EXISTS models (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(128) NOT NULL,
  provider VARCHAR(32) NOT NULL DEFAULT 'custom',
  base_url VARCHAR(512) NOT NULL DEFAULT '',
  model_id VARCHAR(128) NOT NULL DEFAULT '',
  api_key VARCHAR(512) NOT NULL DEFAULT '',
  protocol VARCHAR(16) NOT NULL DEFAULT 'openai',
  is_default TINYINT NOT NULL DEFAULT 0,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_models_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_models_default ON models(is_default);

-- 分析/归因结果
CREATE TABLE IF NOT EXISTS analyses (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  kind VARCHAR(32) NOT NULL,
  granularity VARCHAR(16) NOT NULL DEFAULT 'single',
  library_id BIGINT UNSIGNED NULL,
  case_id BIGINT UNSIGNED NULL,
  title VARCHAR(255) NOT NULL DEFAULT '',
  content MEDIUMTEXT NOT NULL,
  round VARCHAR(48) NOT NULL DEFAULT '',
  pr_id BIGINT UNSIGNED NULL,
  baseline_id BIGINT UNSIGNED NULL,
  execution_ids_json MEDIUMTEXT NULL,
  report_id BIGINT UNSIGNED NULL,
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_analyses_kind ON analyses(kind, granularity);

-- 链路追踪事件（追加式：LLM 调用 / 遍历 op / dry-run 步骤等，全链 traceId 的地基）
CREATE TABLE IF NOT EXISTS agent_events (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  task_id BIGINT UNSIGNED NULL,
  span_id VARCHAR(64) NOT NULL DEFAULT '',
  parent_id VARCHAR(64) NOT NULL DEFAULT '',
  kind VARCHAR(64) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'ok',
  provider VARCHAR(64) NOT NULL DEFAULT '',
  model VARCHAR(128) NOT NULL DEFAULT '',
  tokens_in INT NULL,
  tokens_out INT NULL,
  latency_ms INT NULL,
  prompt_chars INT NULL,
  output_chars INT NULL,
  detail TEXT NULL,
  error TEXT NULL,
  created_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_agent_events_task ON agent_events(task_id, created_at);
CREATE INDEX idx_agent_events_kind ON agent_events(kind, created_at);

-- 任务轨迹事件流（append-only）：tasks.trace 只是它物化出来的快照
--  - seq 每任务从 1 递增，由 INSERT..SELECT MAX(seq)+1 一条语句原子分配（不读改写整个 JSON 列）
--  - 唯一键 (task_id, seq) 兜底：并发追加撞键时报错，而不是静默丢一条轨迹
--  - 前端可 ?afterSeq= 增量拉取（SSE 的地基）；快照丢了可随时从事件流重建
CREATE TABLE IF NOT EXISTS task_events (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  task_id BIGINT UNSIGNED NOT NULL,
  seq INT NOT NULL,
  type VARCHAR(64) NOT NULL DEFAULT 'trace',
  title VARCHAR(255) NOT NULL,
  detail MEDIUMTEXT NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_task_events (task_id, seq)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_task_events_task ON task_events(task_id, seq);

-- 场景级覆盖度（Demo 场景 × Demo 代码）：行 = 场景（P01/N07…），由
-- workspace/coverage/<库>/<库>Demo场景.md 与 <库>Demo场景覆盖率报告.md 解析而来。
-- md 是唯一事实来源，本表只是可查询的快照（先删后插，可随时重建）。
CREATE TABLE IF NOT EXISTS demo_scenario_coverage (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  library_id BIGINT UNSIGNED NOT NULL,
  library_version VARCHAR(64) NOT NULL DEFAULT '',
  scenario_no VARCHAR(16) NOT NULL,
  name VARCHAR(255) NOT NULL DEFAULT '',
  kind VARCHAR(16) NOT NULL DEFAULT 'positive',
  module VARCHAR(128) NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL,
  api_covered INT NOT NULL DEFAULT 0,
  api_total INT NOT NULL DEFAULT 0,
  evidence VARCHAR(512) NOT NULL DEFAULT '',
  gap VARCHAR(512) NOT NULL DEFAULT '',
  note VARCHAR(256) NOT NULL DEFAULT '',
  scenario_doc VARCHAR(512) NOT NULL DEFAULT '',
  report_doc VARCHAR(512) NOT NULL DEFAULT '',
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_demo_scenario (library_id, library_version, scenario_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_demo_scenario_lib ON demo_scenario_coverage(library_id, status);

-- 目录引导导入记录（R0）：随包「三方库测试表.xlsx」→ 业务库的每次导入留痕。
-- 为什么单独一张表而不复用 settings：导入是**批量事件**，需要可回溯"哪一份表、什么哈希、
-- 导进了多少行、哪些行有问题"。sha256 是幂等键——同一份表重复导入不重复写库。
-- 只追加不更新：人改表 → 重新导入 → 新一条记录，历史永远看得见。
CREATE TABLE IF NOT EXISTS library_catalog_imports (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  source VARCHAR(16) NOT NULL DEFAULT 'bundled',
  file_path VARCHAR(512) NOT NULL DEFAULT '',
  file_sha256 CHAR(64) NOT NULL DEFAULT '',
  total INT NOT NULL DEFAULT 0,
  added INT NOT NULL DEFAULT 0,
  updated INT NOT NULL DEFAULT 0,
  unchanged INT NOT NULL DEFAULT 0,
  db_only INT NOT NULL DEFAULT 0,
  problems INT NOT NULL DEFAULT 0,
  problems_json MEDIUMTEXT NOT NULL,
  applied TINYINT NOT NULL DEFAULT 0,
  created_at VARCHAR(32) NOT NULL,
  KEY idx_catalog_sha (file_sha256),
  KEY idx_catalog_at (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- R1：脚本资产库（deveco-cli 成熟脚本的契约化形态）。
-- 为什么必须契约化而不是散落 .sh/.ps1：脚本库是企业级资产，半年后没人敢改；
-- 契约把「输入/输出/适用条件/失败分类/幂等/超时/审批等级/哈希」固化成可校验数据，
-- runner 才能统一做参数校验、产物采集、退出码归一与失败归类。
CREATE TABLE IF NOT EXISTS script_library (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  summary VARCHAR(255) NOT NULL,
  version VARCHAR(32) NOT NULL DEFAULT '1.0.0',
  contract_json MEDIUMTEXT NOT NULL,
  entry_json MEDIUMTEXT NOT NULL,
  sha256 CHAR(64) NOT NULL DEFAULT '',
  approval VARCHAR(16) NOT NULL DEFAULT 'operator',
  enabled TINYINT NOT NULL DEFAULT 1,
  builtin TINYINT NOT NULL DEFAULT 1,
  updated_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 脚本资产版本史：升级可追溯、可回退（与 case_versions 同思路，快照式）
CREATE TABLE IF NOT EXISTS script_library_versions (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  script_id VARCHAR(64) NOT NULL,
  version VARCHAR(32) NOT NULL,
  sha256 CHAR(64) NOT NULL,
  contract_json MEDIUMTEXT NOT NULL,
  note VARCHAR(255) NOT NULL DEFAULT '',
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_script_ver (script_id, version)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- R1：环境画像（一个库在什么工具链/依赖/配置下才测得动）
-- 一份库可有多份画像（如 debug/release、不同 ABI），uk 含 name 便于区分。
CREATE TABLE IF NOT EXISTS env_profiles (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  library_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(128) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'draft',
  preset_kind VARCHAR(32) NOT NULL DEFAULT '',
  toolchain_json MEDIUMTEXT NOT NULL,
  components_json MEDIUMTEXT NOT NULL,
  source VARCHAR(24) NOT NULL DEFAULT 'ai_draft',
  confidence TINYINT NOT NULL DEFAULT 50,
  knowledge_refs MEDIUMTEXT NOT NULL,
  confirmed_by VARCHAR(64) NOT NULL DEFAULT '',
  confirmed_at VARCHAR(32) NULL,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_env_profile (library_id, name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_env_profiles_lib ON env_profiles(library_id, status);

-- 环境画像的步骤序列（模板即 env_profile_steps 的数据源，presets/*/steps.yaml）
CREATE TABLE IF NOT EXISTS env_profile_steps (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  profile_id BIGINT UNSIGNED NOT NULL,
  seq INT NOT NULL,
  script_id VARCHAR(64) NOT NULL,
  params_json MEDIUMTEXT NOT NULL,
  required TINYINT NOT NULL DEFAULT 1,
  skip_if VARCHAR(255) NOT NULL DEFAULT '',
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_env_step (profile_id, seq)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 环境准备运行记录：一次「从克隆到装包」的完整执行
-- fingerprint 命中则走缓存（cached_from 指向被复用的那次运行），不重跑 —— 这是幂等与提速的关键
CREATE TABLE IF NOT EXISTS env_runs (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  run_no VARCHAR(64) NOT NULL,
  profile_id BIGINT UNSIGNED NOT NULL,
  library_id BIGINT UNSIGNED NOT NULL,
  trigger VARCHAR(24) NOT NULL DEFAULT 'manual',
  status VARCHAR(24) NOT NULL DEFAULT 'pending',
  fingerprint VARCHAR(64) NOT NULL DEFAULT '',
  cached_from BIGINT UNSIGNED NULL,
  duration_ms INT NOT NULL DEFAULT 0,
  error VARCHAR(500) NOT NULL DEFAULT '',
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_env_runs_no (run_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_env_runs_lib ON env_runs(library_id, status);
CREATE INDEX idx_env_runs_fp ON env_runs(fingerprint);

-- 环境运行的步骤明细：每步独立可重试、有日志、有产物、有失败分类
CREATE TABLE IF NOT EXISTS env_run_steps (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  run_id BIGINT UNSIGNED NOT NULL,
  seq INT NOT NULL,
  script_id VARCHAR(64) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'pending',
  exit_code INT NULL,
  failure_kind VARCHAR(32) NOT NULL DEFAULT '',
  artifacts_json MEDIUMTEXT NOT NULL,
  log_path VARCHAR(512) NOT NULL DEFAULT '',
  duration_ms INT NOT NULL DEFAULT 0,
  started_at VARCHAR(32) NULL,
  finished_at VARCHAR(32) NULL,
  UNIQUE KEY uk_env_run_step (run_id, seq)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_env_run_steps_run ON env_run_steps(run_id, seq);

-- R2：全量库静态画像（L0 采集的产物，零 LLM 确定性）。
-- 这是全量规模化的地基：348 个库逐个问 LLM 成本不可控，而同一类库的事实高度同构，
-- 所以先用确定性采集把"客观事实"拿到手（类别/构建目标/依赖/二进制/资源候选），
-- LLM 只在差异库上工作（R3 的 L2）。
CREATE TABLE IF NOT EXISTS library_facts (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  library_id BIGINT UNSIGNED NOT NULL,
  last_commit VARCHAR(64) NOT NULL DEFAULT '',
  kind VARCHAR(32) NOT NULL DEFAULT 'unknown',
  kind_reason VARCHAR(500) NOT NULL DEFAULT '',
  confidence TINYINT NOT NULL DEFAULT 0,
  build_target VARCHAR(24) NOT NULL DEFAULT '',
  has_submodules TINYINT NOT NULL DEFAULT 0,
  has_binary TINYINT NOT NULL DEFAULT 0,
  binary_kinds VARCHAR(255) NOT NULL DEFAULT '',
  has_demo TINYINT NOT NULL DEFAULT 0,
  entry_file VARCHAR(512) NOT NULL DEFAULT '',
  readme_chars INT NOT NULL DEFAULT 0,
  facts_json MEDIUMTEXT NOT NULL,
  resource_candidates_json MEDIUMTEXT NOT NULL,
  readme_intel_json MEDIUMTEXT NOT NULL,
  survey_run_id BIGINT UNSIGNED NULL,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_library_facts (library_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_library_facts_kind ON library_facts(kind, confidence);

-- R2：单库采集记录（断点续跑的单位：重跑只补未完成/失败的）
CREATE TABLE IF NOT EXISTS library_survey_runs (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  library_id BIGINT UNSIGNED NOT NULL,
  batch_id BIGINT UNSIGNED NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'pending',
  last_commit VARCHAR(64) NOT NULL DEFAULT '',
  duration_ms INT NOT NULL DEFAULT 0,
  failure_kind VARCHAR(32) NOT NULL DEFAULT '',
  failure_what VARCHAR(500) NOT NULL DEFAULT '',
  needs_llm TINYINT NOT NULL DEFAULT 0,
  llm_reason VARCHAR(500) NOT NULL DEFAULT '',
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_survey_run_lib (library_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_survey_runs_batch ON library_survey_runs(batch_id, status);

-- R2：采集批次（一个批次 = N 个库的 L0→L1；进度与指标的可观测单位）
CREATE TABLE IF NOT EXISTS library_survey_batches (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  batch_no VARCHAR(64) NOT NULL,
  scope VARCHAR(24) NOT NULL DEFAULT 'all',
  library_ids VARCHAR(4000) NOT NULL DEFAULT '[]',
  total INT NOT NULL DEFAULT 0,
  done INT NOT NULL DEFAULT 0,
  failed INT NOT NULL DEFAULT 0,
  skipped INT NOT NULL DEFAULT 0,
  needs_llm INT NOT NULL DEFAULT 0,
  status VARCHAR(24) NOT NULL DEFAULT 'pending',
  concurrency INT NOT NULL DEFAULT 4,
  started_at VARCHAR(32) NULL,
  finished_at VARCHAR(32) NULL,
  error VARCHAR(500) NOT NULL DEFAULT '',
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_survey_batch_no (batch_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_survey_batch_status ON library_survey_batches(status);

-- R2：测试资源登记（模板 + 生成器 + 版本，全部带 sha256 与 schema 校验）。
-- 核心纪律：资源绝不现场编——三类来源（仓库检出/上游 canonical/程序合成）全部登记，
-- 可复现、可回归、复用次数可度量。构造失败率是 R2 的验收指标之一。
CREATE TABLE IF NOT EXISTS test_resources (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  resource_id VARCHAR(128) NOT NULL,
  kind VARCHAR(32) NOT NULL,
  origin VARCHAR(24) NOT NULL,
  scope_kind VARCHAR(24) NOT NULL DEFAULT 'global',
  scope_key VARCHAR(128) NOT NULL DEFAULT '',
  library_id BIGINT UNSIGNED NULL,
  generator VARCHAR(128) NOT NULL DEFAULT '',
  schema_kind VARCHAR(64) NOT NULL DEFAULT '',
  schema_version VARCHAR(32) NOT NULL DEFAULT '',
  file_path VARCHAR(512) NOT NULL DEFAULT '',
  file_sha256 CHAR(64) NOT NULL DEFAULT '',
  file_size BIGINT NOT NULL DEFAULT 0,
  validated TINYINT NOT NULL DEFAULT 0,
  valid_problems MEDIUMTEXT NOT NULL,
  intent VARCHAR(500) NOT NULL DEFAULT '',
  reuse_count INT NOT NULL DEFAULT 0,
  expires_at VARCHAR(32) NULL,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_test_resource (resource_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_test_resources_scope ON test_resources(scope_kind, scope_key, kind);
CREATE INDEX idx_test_resources_lib ON test_resources(library_id, kind);

-- 资源版本史（升级可追溯；与 script_library_versions 同思路）
CREATE TABLE IF NOT EXISTS test_resource_versions (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  resource_id VARCHAR(128) NOT NULL,
  version VARCHAR(32) NOT NULL,
  file_sha256 CHAR(64) NOT NULL DEFAULT '',
  note VARCHAR(255) NOT NULL DEFAULT '',
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_resource_ver (resource_id, version)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- README 情报（L0 采集的产物，供 L2 与人工队列消费）
CREATE TABLE IF NOT EXISTS readme_intel (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  library_id BIGINT UNSIGNED NOT NULL,
  kind VARCHAR(32) NOT NULL,
  text MEDIUMTEXT NOT NULL,
  line INT NOT NULL DEFAULT 0,
  status VARCHAR(24) NOT NULL DEFAULT 'open',
  created_at VARCHAR(32) NOT NULL,
  KEY idx_readme_intel_lib (library_id, kind, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ============================================================
-- B1/B2/B3/B4：测试基线与执行追溯（设计：docs/设计-独立版产品化与测试基线追溯.md）
-- 全部为增量表：CREATE IF NOT EXISTS；旧版本二进制可忽略。
-- ============================================================

-- B4：需求主档（OneBox / 手工 / 导入）。只存 external_id + url + 验收点，不复制外部系统全文。
CREATE TABLE IF NOT EXISTS requirements (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  requirement_no VARCHAR(64) NOT NULL,
  external_id VARCHAR(128) NOT NULL DEFAULT '',
  source VARCHAR(24) NOT NULL DEFAULT 'manual',
  title VARCHAR(255) NOT NULL,
  url VARCHAR(1024) NOT NULL DEFAULT '',
  primary_library_id BIGINT UNSIGNED NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'active',
  priority VARCHAR(8) NOT NULL DEFAULT 'P1',
  acceptance_md MEDIUMTEXT NOT NULL,
  owner VARCHAR(64) NOT NULL DEFAULT '',
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_requirements_no (requirement_no),
  -- 需求唯一键（批次 3）：空 external_id 不参与唯一（函数索引，MySQL 8.0.13+）
  UNIQUE KEY uk_requirements_ext (source, (IF(external_id = '', NULL, external_id)))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_requirements_lib ON requirements(primary_library_id);
CREATE INDEX idx_requirements_status ON requirements(status);

-- B4：需求 ↔ 用例多对多
CREATE TABLE IF NOT EXISTS requirement_cases (
  requirement_id BIGINT UNSIGNED NOT NULL,
  case_id BIGINT UNSIGNED NOT NULL,
  relation VARCHAR(16) NOT NULL DEFAULT 'covers',
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_requirement_cases (requirement_id, case_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_requirement_cases_case ON requirement_cases(case_id);

-- B4：PR 实体（状态、分支、head/merge commit）。merge_commit_sha 是基线创建的关键。
CREATE TABLE IF NOT EXISTS pull_requests (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  provider VARCHAR(16) NOT NULL,
  repo_url VARCHAR(512) NOT NULL,
  number INT NOT NULL,
  library_id BIGINT UNSIGNED NULL,
  title VARCHAR(512) NOT NULL DEFAULT '',
  state VARCHAR(16) NOT NULL DEFAULT 'unknown',
  url VARCHAR(1024) NOT NULL DEFAULT '',
  base_branch VARCHAR(128) NOT NULL DEFAULT '',
  head_branch VARCHAR(128) NOT NULL DEFAULT '',
  head_sha VARCHAR(64) NOT NULL DEFAULT '',
  merge_commit_sha VARCHAR(64) NOT NULL DEFAULT '',
  merged_at VARCHAR(32) NULL,
  author VARCHAR(128) NOT NULL DEFAULT '',
  body_excerpt MEDIUMTEXT NOT NULL,
  files_json MEDIUMTEXT NOT NULL,
  synced_at VARCHAR(32) NULL,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_pull_requests (provider, repo_url, number)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_pr_library_state ON pull_requests(library_id, state);
CREATE INDEX idx_pr_merge_sha ON pull_requests(merge_commit_sha);

-- B4：PR ↔ 受影响库（单体仓一个 PR 影响多个库）
CREATE TABLE IF NOT EXISTS pr_libraries (
  pr_id BIGINT UNSIGNED NOT NULL,
  library_id BIGINT UNSIGNED NOT NULL,
  relation VARCHAR(16) NOT NULL DEFAULT 'affects',
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_pr_libraries (pr_id, library_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- B4：PR ↔ 需求
CREATE TABLE IF NOT EXISTS pr_requirements (
  pr_id BIGINT UNSIGNED NOT NULL,
  requirement_id BIGINT UNSIGNED NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_pr_requirements (pr_id, requirement_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- B4：PR ↔ 受影响用例（basis：file=按 PR 改动文件覆盖 / manual=人工关联）
CREATE TABLE IF NOT EXISTS pr_cases (
  pr_id BIGINT UNSIGNED NOT NULL,
  case_id BIGINT UNSIGNED NOT NULL,
  basis VARCHAR(16) NOT NULL DEFAULT 'manual',
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_pr_cases (pr_id, case_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_pr_cases_case ON pr_cases(case_id);

-- B1：物理快照 —— 每仓库每 commit 一份只读检出（git worktree --detach）。
-- ready 后只读不变量：任何构建/补丁/场景资源写入 runs 副本，绝不写基线。
CREATE TABLE IF NOT EXISTS repo_snapshots (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  repo_url VARCHAR(512) NOT NULL,
  commit_sha VARCHAR(64) NOT NULL,
  rel_dir VARCHAR(512) NOT NULL,
  version_label VARCHAR(64) NOT NULL DEFAULT '',
  source VARCHAR(16) NOT NULL,
  source_pr_id BIGINT UNSIGNED NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'creating',
  size_bytes BIGINT NOT NULL DEFAULT 0,
  metadata_json MEDIUMTEXT NOT NULL,
  error VARCHAR(1000) NOT NULL DEFAULT '',
  created_by VARCHAR(64) NOT NULL DEFAULT '',
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_repo_snapshots (repo_url, commit_sha)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_repo_snapshots_status ON repo_snapshots(status);
CREATE INDEX idx_repo_snapshots_pr ON repo_snapshots(source_pr_id);

-- B1：逻辑基线 —— 每库引用一个物理快照 + repo_subpath。
-- 单体仓同一 commit 下 N 个库 = 1 份物理目录 + N 条逻辑基线。
CREATE TABLE IF NOT EXISTS test_baselines (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  baseline_no VARCHAR(64) NOT NULL,
  snapshot_id BIGINT UNSIGNED NOT NULL,
  library_id BIGINT UNSIGNED NOT NULL,
  repo_subpath VARCHAR(512) NOT NULL DEFAULT '',
  version_label VARCHAR(64) NOT NULL DEFAULT '',
  source VARCHAR(16) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'creating',
  note VARCHAR(500) NOT NULL DEFAULT '',
  created_by VARCHAR(64) NOT NULL DEFAULT '',
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_test_baselines_no (baseline_no),
  UNIQUE KEY uk_test_baselines (snapshot_id, library_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_test_baselines_lib ON test_baselines(library_id, status);

-- B1：基线包含的 PR（主 PR source / 批量合入 included）
CREATE TABLE IF NOT EXISTS baseline_prs (
  baseline_id BIGINT UNSIGNED NOT NULL,
  pr_id BIGINT UNSIGNED NOT NULL,
  relation VARCHAR(16) NOT NULL DEFAULT 'source',
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_baseline_prs (baseline_id, pr_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- B1：一次计划运行的快照（test_runs + test_run_items + executions 快照三层之一）
CREATE TABLE IF NOT EXISTS test_runs (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  run_no VARCHAR(64) NOT NULL,
  plan_id BIGINT UNSIGNED NULL,
  trigger_kind VARCHAR(16) NOT NULL DEFAULT 'manual',
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  device_id BIGINT UNSIGNED NULL,
  env_run_id BIGINT UNSIGNED NULL,
  resource_set_id BIGINT UNSIGNED NULL,
  manifest_json MEDIUMTEXT NOT NULL,
  error VARCHAR(1000) NOT NULL DEFAULT '',
  started_at VARCHAR(32) NULL,
  finished_at VARCHAR(32) NULL,
  created_by VARCHAR(64) NOT NULL DEFAULT '',
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_test_runs_no (run_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_test_runs_plan ON test_runs(plan_id, status);
CREATE INDEX idx_test_runs_created ON test_runs(created_at);

-- B1：一次运行中每库的目标（基线、用例版本快照、运行副本目录）
CREATE TABLE IF NOT EXISTS test_run_items (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  run_id BIGINT UNSIGNED NOT NULL,
  library_id BIGINT UNSIGNED NOT NULL,
  baseline_id BIGINT UNSIGNED NOT NULL,
  commit_sha VARCHAR(64) NOT NULL DEFAULT '',
  repo_subpath VARCHAR(512) NOT NULL DEFAULT '',
  workspace_rel_dir VARCHAR(512) NOT NULL DEFAULT '',
  case_versions_json MEDIUMTEXT NOT NULL,
  resource_set_id BIGINT UNSIGNED NULL,
  env_run_id BIGINT UNSIGNED NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  error VARCHAR(1000) NOT NULL DEFAULT '',
  started_at VARCHAR(32) NULL,
  finished_at VARCHAR(32) NULL,
  UNIQUE KEY uk_test_run_items (run_id, library_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_test_run_items_lib ON test_run_items(library_id, baseline_id);

-- B2：场景扩展资产（OneBox 链接 / 本地 .ets 页面 / fixture / 配置指导 / 组合）
CREATE TABLE IF NOT EXISTS scenario_assets (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  asset_no VARCHAR(64) NOT NULL,
  library_id BIGINT UNSIGNED NOT NULL,
  title VARCHAR(255) NOT NULL,
  kind VARCHAR(24) NOT NULL,
  scenario_kind VARCHAR(16) NOT NULL DEFAULT 'general',
  uri VARCHAR(1024) NOT NULL DEFAULT '',
  rel_dir VARCHAR(512) NOT NULL DEFAULT '',
  entry_hint VARCHAR(512) NOT NULL DEFAULT '',
  config_guide_md MEDIUMTEXT NOT NULL,
  compat_json MEDIUMTEXT NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'draft',
  version VARCHAR(32) NOT NULL DEFAULT '1',
  sha256 CHAR(64) NOT NULL DEFAULT '',
  validation_json MEDIUMTEXT NOT NULL,
  validated_at VARCHAR(32) NULL,
  created_by VARCHAR(64) NOT NULL DEFAULT '',
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_scenario_assets_no (asset_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_scenario_assets_lib ON scenario_assets(library_id, kind, scenario_kind);
CREATE INDEX idx_scenario_assets_status ON scenario_assets(status);

-- B2：场景资产 ↔ 用例
CREATE TABLE IF NOT EXISTS scenario_asset_cases (
  asset_id BIGINT UNSIGNED NOT NULL,
  case_id BIGINT UNSIGNED NOT NULL,
  role VARCHAR(16) NOT NULL DEFAULT 'precondition',
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_scenario_asset_cases (asset_id, case_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- B2：场景资产 ↔ 需求
CREATE TABLE IF NOT EXISTS scenario_asset_requirements (
  asset_id BIGINT UNSIGNED NOT NULL,
  requirement_id BIGINT UNSIGNED NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_scenario_asset_reqs (asset_id, requirement_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- B2：本地资产文件清单（带 sha256；上传安全：路径逐段剔除 ..）
CREATE TABLE IF NOT EXISTS scenario_asset_files (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  asset_id BIGINT UNSIGNED NOT NULL,
  rel_path VARCHAR(512) NOT NULL,
  sha256 CHAR(64) NOT NULL DEFAULT '',
  size BIGINT NOT NULL DEFAULT 0,
  role VARCHAR(16) NOT NULL DEFAULT 'page',
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_scenario_asset_files (asset_id, rel_path)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- B2：资产版本史
CREATE TABLE IF NOT EXISTS scenario_asset_versions (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  asset_id BIGINT UNSIGNED NOT NULL,
  version VARCHAR(32) NOT NULL,
  sha256 CHAR(64) NOT NULL DEFAULT '',
  manifest_json MEDIUMTEXT NOT NULL,
  note VARCHAR(500) NOT NULL DEFAULT '',
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_scenario_asset_versions (asset_id, version)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- B2：资源集合 —— 一次运行使用的资源（fixture / 场景资产）整体版本化
CREATE TABLE IF NOT EXISTS test_resource_sets (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  set_no VARCHAR(64) NOT NULL,
  library_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(255) NOT NULL,
  manifest_json MEDIUMTEXT NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  updated_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_test_resource_sets (set_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- B2：资源集合明细。kind：test_resource（现有 fixture）/ scenario_asset
CREATE TABLE IF NOT EXISTS test_resource_set_items (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  set_id BIGINT UNSIGNED NOT NULL,
  kind VARCHAR(24) NOT NULL,
  ref_id BIGINT UNSIGNED NOT NULL,
  version VARCHAR(32) NOT NULL DEFAULT '',
  role VARCHAR(16) NOT NULL DEFAULT '',
  sha256 CHAR(64) NOT NULL DEFAULT '',
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_test_resource_set_items (set_id, kind, ref_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- B2：运行副本实际应用的资产/版本（回查"这次失败是不是资源换了版本"）
CREATE TABLE IF NOT EXISTS run_item_assets (
  run_item_id BIGINT UNSIGNED NOT NULL,
  asset_id BIGINT UNSIGNED NOT NULL,
  version VARCHAR(32) NOT NULL DEFAULT '',
  apply_status VARCHAR(16) NOT NULL DEFAULT 'pending',
  manifest_json MEDIUMTEXT NOT NULL,
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_run_item_assets (run_item_id, asset_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- B3：Markdown 分析报告索引（正文同时入库；文件在 workspace/reports/<lib>/<reportNo>.md）
CREATE TABLE IF NOT EXISTS analysis_reports (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  report_no VARCHAR(64) NOT NULL,
  kind VARCHAR(24) NOT NULL,
  issue_id BIGINT UNSIGNED NULL,
  execution_id BIGINT UNSIGNED NULL,
  test_run_id BIGINT UNSIGNED NULL,
  library_id BIGINT UNSIGNED NULL,
  case_id BIGINT UNSIGNED NULL,
  baseline_id BIGINT UNSIGNED NULL,
  title VARCHAR(255) NOT NULL,
  md_path VARCHAR(1024) NOT NULL,
  content_hash CHAR(64) NOT NULL,
  content MEDIUMTEXT NOT NULL,
  created_by VARCHAR(64) NOT NULL DEFAULT '',
  created_at VARCHAR(32) NOT NULL,
  UNIQUE KEY uk_analysis_reports_no (report_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_analysis_reports_lib ON analysis_reports(library_id, created_at);

-- 批次 5：跨进程协调
-- runtime_locks：DB 级互斥锁（task lane / 归档 / 扫描等"同一时刻只能一个进程做"的动作）。
-- 不用 Redis 也能工作；expires_at 兜底进程被强杀（持有者不再续期即自动失效）。
CREATE TABLE IF NOT EXISTS runtime_locks (
  name VARCHAR(191) NOT NULL PRIMARY KEY,
  owner VARCHAR(128) NOT NULL,
  acquired_at VARCHAR(32) NOT NULL,
  expires_at VARCHAR(32) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- rate_counters：多 worker 共享的固定窗口计数（LLM 限流在无 Redis 时的兜底）。
CREATE TABLE IF NOT EXISTS rate_counters (
  bucket VARCHAR(191) NOT NULL PRIMARY KEY,
  window_start BIGINT NOT NULL,
  cnt INT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 批次 6：缓存世代号。写操作 bump 一次，各 worker 的读缓存 key 带世代号 →
-- 其它 worker 1 秒内自动失效重读，不再出现「改完仍看到旧数据」的 TTL 窗口。
CREATE TABLE IF NOT EXISTS cache_epoch (
  name VARCHAR(64) NOT NULL PRIMARY KEY,
  v BIGINT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
`;

/** 建表语句拆分（MySQL 不允许一条 query 跑多语句）。 */
export function schemaStatements(): string[] {
  // 保留注释行（MySQL 会忽略 -- 行注释），只过滤空串
  return SCHEMA.split(';').map((s) => s.trim()).filter((s) => s.length > 0);
}
