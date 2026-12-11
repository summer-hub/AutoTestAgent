# 独立版（纯 Web）与桌面端 — 部署与运维手册

本手册覆盖**不依赖 DeepSeek Harness（DSH）**的两条交付链路：

- **纯 Web 独立版**：`node lib/standalone.js` 起服务，浏览器直接访问（任何人、任何机器，只要 Node ≥ 20）；
- **桌面端**：Tauri v2 外壳（Windows），内置随包分发的 Node + 独立服务器，双击即用。

两条链路共用同一套后端源码（`autotest/autotest-server/src`），差异只在宿主：

| | 纯 Web 独立版 | 桌面端 |
|---|---|---|
| 入口 | `lib/standalone.js` | `lib/standalone.js`（被 Rust 托管） |
| HTTP | 自带 `node:http` | 同独立版（127.0.0.1 随机端口） |
| LLM | `models` 表（OpenAI 兼容） | 同独立版 |
| 前端 | `/`（站点根 SPA） | WebView 指向本地服务器 |
| 数据 | `AUTOTEST_DATA_DIR` 或安装根 `autotest-data` | 应用数据目录 |

---

## 一、纯 Web 独立版

### 1. 构建

```bash
cd autotest
npm run build:standalone
# 产物：
#   autotest-server/dist/web/   独立版前端（含 .gz 预压缩伴生文件）
#   autotest-server/lib/        服务端编译产物（含 lib/standalone.js）
```

### 2. 启动

```bash
npm start                    # = cd autotest-server && node lib/standalone.js
# 默认只监听 127.0.0.1:3280（对外需显式 AUTOTEST_HOST=0.0.0.0，且必须先开认证）
# 打开 http://127.0.0.1:3280/
```

常用环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `AUTOTEST_HOST` | `127.0.0.1` | 监听地址；默认只回环，对外必须显式设 `0.0.0.0`（启动时会提示风险） |
| `AUTOTEST_PORT` | `3280` | `0` = 随机端口，并向 stdout 打印 `AUTOTEST_LISTENING=<port>`（桌面端依赖此行） |
| `AUTOTEST_DATA_DIR` | 安装根 `autotest-data` | SQLite 库 / `.mysql-url` / xlsx 落点 |
| `AUTOTEST_WORKSPACE` | 启动目录下 `workspace` | 仓库克隆 / 脚本 / 知识库根目录（**建议设固定路径**） |
| `AUTOTEST_MYSQL_URL` | — | MySQL 连接串（配了即用 MySQL，否则 SQLite 本地模式） |
| `AUTOTEST_DB_MODE` | 自动 | `sqlite` / `mysql` 强制引擎 |
| `AUTOTEST_WEB_DIR` | `dist/web` | 前端产物目录（自己托管前端时用） |
| `AUTOTEST_WORKERS` | MySQL→auto、SQLite→1 | 进程数：`1`/`auto`/`N` |
| `AUTOTEST_ALLOW_SQLITE_CLUSTER` | — | `=1` 允许 SQLite 模式多进程（写会串行，默认禁止） |
| `AUTOTEST_ALLOW_CROSS_ORIGIN` | — | `=1` 关闭同源闸门（默认开启，防 CSRF） |

健康检查：`GET /healthz`（不碰 DB，LB 探活用）；业务健康：`GET /api/autotest/health`。

### 3. 前端开发模式

```bash
npm run dev:web              # Vite dev server（:5173），/api 代理并改写前缀到 3280
npm run start:dev            # 免构建直接跑 TS 服务端（tsx）
```

### 4. 配置模型（独立版第一次必做）

独立版没有 DSH 的模型设置，LLM 走**系统配置里的 `models` 表**（OpenAI 兼容协议）：

1. 打开页面 → 左下角「设置 / 自定义模型」（或「系统配置」页）；
2. 添加模型：`name`、`baseUrl`（如 `https://api.deepseek.com/v1`）、`modelId`、`apiKey`；
3. 「系统配置 → 默认模型」可指定 `agent.defaultModel`（按 modelId 匹配）；
4. 连通性测试按钮会真实发一次请求（计入 LLM 限流）。

> 种子库里预置了一个本地示例 `http://localhost:11434/v1`（ollama），本地跑模型的话装上 ollama 即可用。

### 5. 高并发部署

**单机多核（集群）**：

```bash
AUTOTEST_WORKERS=auto npm start        # 或显式 N
```

- 调度器 / 每日归档 / 统计预热 / 设备扫描 / 启动清理**只在 worker 1** 运行（多节点语义与插件一致）；
- worker 异常退出自动重启（1 分钟 10 次熔断，超过则主进程退出交给进程管理器）；
- **SQLite 模式默认单进程**（WAL 下多进程写退化）；MySQL 模式无此限制；
- 多进程未配 Redis 时，LLM 限流与缓存按进程生效（上限 ≈ 配置值 × worker 数）——**生产建议接 Redis**。

**多机水平扩展**：所有节点共享 MySQL（`db.mysqlUrl`）+ Redis（`data.redisUrl` + `data.redisCache=true`），仅一个节点开调度（其余设 `exec.schedulerEnabled=false`）。API 无状态，前面挂 LB 即可。

**进程管理**（任选其一）：

```bash
pm2 start autotest-server/lib/standalone.js --name autotest -i max   # pm2 集群模式亦可（此时 AUTOTEST_WORKERS=1）
systemd / docker restart=always                                      # 或容器编排
```

**连接与超时已按高并发调优**：keep-alive 65s、`requestTimeout=0`（AI 分析类接口合法运行数分钟，不能被 Node 默认 300s 掐断）、静态资源构建期 `.gz` 预压缩 + hashed 资产 `immutable` 缓存（运行时零压缩 CPU）。

### 6. 压测

```bash
# 先起服务，然后：
node scripts/bench-standalone.mjs 2000 50 http://127.0.0.1:3280
# 参数：总请求数 并发数 baseUrl；输出 RPS / avg / P50 / P99 / 错误率
```

### 7. 数据迁移（SQLite → MySQL）

复用插件自带的迁移脚本（独立版同样适用）：

```bash
# 1. MySQL 建库 autotest；配置连接串（环境变量或启动后在系统配置里填 db.mysqlUrl）
# 2. 执行迁移（保留原 id，行数校验，可重复执行）
cd autotest-server && npx tsx scripts/migrate-sqlite-to-mysql.ts
# 3. 重启服务，即从 MySQL 读写
```

多机共享时只需共享这一份 MySQL 数据（含 `.mysql-url` 引导文件的约定一致）。

### 8. 安全说明

- API **无账号体系**（打开即用，与插件一致），依赖同源闸门防跨站写入：`Origin`/`Sec-Fetch-Site` 与 Host 不一致 → 403；`Content-Type` 必须 `application/json`；请求体上限 2MB；
- 绑定 `0.0.0.0` 时上述闸门是主要防线，**不要**再叠一层匿名可写的反向代理而不做访问控制；默认就是 `AUTOTEST_HOST=127.0.0.1`（只回环），对外必须显式设置并在启动日志里确认告警；
- **反向代理场景**：`auth.allowLocalBypass` 的回环豁免只对「本机直连」生效 —— 请求只要带 `X-Forwarded-For` / `X-Real-IP` / `Forwarded` 等任一代理头，就不再享受豁免，必须携带 API Key（fail closed）。所以 nginx/网关放在同一台机器上反代时，外部用户不会被当成 admin；但也因此**开启认证后必须给调用方发 Key**。
- **危险操作审批**：批量删用例 / 批量改状态 / 写工程脚本 / 真机执行 / 删分析结果 / 打开工作区路径都在分发器统一过闸（`exec.autoApprove=false` 时进人工队列）；审批只能由 **admin** 决策，且**发起人不能自己批自己**。
- 模型端点限定 http(s)，拒绝链路本地/云元数据地址（防密钥外泄）；
- `GET /settings` 的 MySQL/Redis 连接串、`GET /models` 的 API Key 均脱敏返回。

---

## 二、桌面端（Tauri v2）

### 1. 它是什么

一个 ~10MB 级的 Windows 桌面应用：

- **外壳**：Tauri v2（系统 WebView2，非 Electron——包体与内存占用低一个量级）；
- **内核**：随包分发 Node 22 sidecar + 上面的独立服务器（`lib/standalone.js`）；
- **数据**：隔离在应用数据目录（`%APPDATA%/com.autotest.platform`），不碰开发机；
- **体验**：托盘驻留；点关闭 = 隐藏到托盘（服务器继续跑）；托盘「退出」才停服务器；单实例。

### 2. 开发

```bash
cd autotest/desktop
npm run dev          # tauri dev：编译 debug + 拉起服务器 + 开窗口
```

开发模式服务器目录解析顺序：`AUTOTEST_SERVER_DIR` → exe 相对路径回溯（`target/debug` → 仓库 `autotest-server`），零配置直接跑。

### 3. 构建发布包

```bash
cd autotest/desktop
npm run build
# 内部步骤：
#   1. build:web        构建独立版前端（dist/web）
#   2. stage:server     把 lib/dist/生产 node_modules/纳管技能装进 src-tauri/resources/server
#                        —— 用随包的 node 执行 npm install，保证 better-sqlite3 ABI 一致
#                        —— 技能只复制 skills-lock.json 里的纳管技能（本地额外的技能包不进安装包）
#   3. clean-staged-server  清掉 target/<profile>/server（tauri 资源复制是覆盖不是镜像，
#                        不清会残留上一次构建的文件，比如已删掉的技能包）
#   4. tauri build      release 编译 + NSIS 打包
# 产物：src-tauri/target/release/bundle/nsis/AutoTest_1.0.0-rc.1_x64-setup.exe
```

**构建前置**（缺一不可）：

1. **Node ≥ 20**（构建脚本与前端）；
2. **Rust 工具链**：rustup + MSVC 目标（`winget install Rustlang.Rustup && rustup default stable-msvc`）；
   `tauri build` 依赖 `cargo`/`rustc`，缺失时会在 `cargo metadata` 处直接失败；
3. **MSVC C++ 生成工具**（Visual Studio Build Tools 的「使用 C++ 的桌面开发」工作负载）；
4. Node 22 sidecar：`node scripts/fetch-node.mjs`（下载 Node 22 到 `src-tauri/bin/`；重装环境时需重跑）。

只做冒烟（不打包 NSIS）：`npm run build:fast`（同上前 3 步 + `tauri build --no-bundle`，产出 `target/release/autotest-desktop.exe`）。

### 4. 安装（两个必须知道的坑）

**① 安装包不能在工作区目录里就地双击。**
本仓库开发机（DSH 会话）对「位于工作区内的可执行文件」有写入限制：从
`autotest/desktop/src-tauri/target/release/bundle/nsis/` 里直接运行安装包，会在写
`<安装目录>\autotest-desktop.exe` 时弹：

```
Error opening file for writing:
D:\Programs\AutoTest\autotest-desktop.exe
```

同一份文件复制到 TEMP / 桌面 / 其它盘就正常（实测：工作区内失败、复制到 `D:\AutoTest-dist` 后成功）。

```bash
cd autotest/desktop
npm run build:dist     # build + 自动把安装包拷到 <桌面>/AutoTest-dist（可用 AUTOTEST_DIST_DIR 覆盖）
```

**② 同版本再次安装会进入「维护」页，不是直接覆盖。**
安装器检测到 `1.0.0-rc.1` 已安装时会显示：

```
Already Installed — Choose the maintenance option to perform.
  ◉ Add/Reinstall components
  ○ Uninstall AutoTest
```

选 **Add/Reinstall components** → Next → 确认安装目录 → Next 才会真正覆盖文件。
静默安装（`/S`）在维护模式下**不会**重装，适合首次安装或卸载后重装。

> 验证是否真的装上了：比时间戳，别只看"文件存在"——
> `Get-Item <安装目录>\autotest-desktop.exe` 的 LastWriteTime 应该等于本次构建时间。


### 4. 分发注意

- **代码签名**：未签名安装包会被 SmartScreen 拦截，建议购买 OV/EV 证书后 `tauri build --config` 配 `bundle.windows.certificateThumbprint`（占位，未配）；
- **自动更新**：未接入（占位）。可后续加 `tauri-plugin-updater` + 静态 JSON manifest；
- **其他平台**：`fetch-node.mjs` 目前只下 Windows x64；macOS/Linux 需按 `TAURI_ENV_TARGET_TRIPLE` 各下一份 node 并重新 staging（脚本结构已支持，改平台参数即可）；
- **卸载**：NSIS 卸载不会删应用数据目录（数据库/仓库/知识库在那里），需要的话手动删 `%APPDATA%/com.autotest.platform`。

### 5. 排障

| 症状 | 排查 |
|---|---|
| 启动即弹「未找到 Node.js 运行时」 | sidecar 丢失/被安全软件杀；重装或设 `AUTOTEST_NODE` 指向 node ≥ 20 |
| 窗口白屏/转圈 | 看 `<数据目录>/server.log`（桌面端会把服务器 stdout/stderr 全量落盘在那里） |
| 端口冲突 | 桌面端用随机端口（`AUTOTEST_PORT=0`），不会冲突；纯 Web 版改 `AUTOTEST_PORT` |
| 数据库损坏 | SQLite WAL 崩溃安全；真损坏就换 MySQL（见 §一.7） |
| 想看服务器在干什么 | 托盘「打开数据目录」→ `server.log`；或直接 `node lib/standalone.js` 同数据目录跑一份看输出 |

---

## 四、企业级能力快速开启

以下能力默认均为「兼容模式」（既有部署行为不变），按需显式开启：

### 1. 认证 + RBAC（P0-1）

```bash
# 开启认证（系统配置页「API Key 与访问控制」一键操作，或 API）：
curl -X PUT http://127.0.0.1:3280/api/autotest/auth/settings \
  -H 'Content-Type: application/json' -d '{"enabled":true}'
# 创建 Key（明文仅此一次返回，库内只存 SHA-256）：
curl -X POST http://127.0.0.1:3280/api/autotest/auth/keys \
  -H 'Content-Type: application/json' -d '{"name":"ci-runner","role":"operator"}'
# 之后所有业务请求带：Authorization: Bearer at_xxx
```

- 角色：`viewer`（只读）/ `operator`（写操作）/ `admin`（系统配置/模型/Key 管理）；
- `auth.allowLocalBypass`（默认 true）：本机回环免 Key——**桌面端与本机开发零感知**；收紧设 false；
- Web 端无 Key 时展示登录门（Key 存 sessionStorage，关标签页即失效）；
- ⚠️ 开启前先确认手里有 admin Key（或保持回环豁免），否则把自己锁在门外。

### 2. 凭据加密（P0-2）

自动生效，无需配置。models 的 API Key 与 settings 的 MySQL/Redis 连接串**落库即密文**（AES-256-GCM）：

- 主密钥优先级：`AUTOTEST_MASTER_KEY` 环境变量（企业推荐，hex 64 位 / base64 / 任意串 SHA-256 派生）> 数据目录 `.master-key`（首次自动生成，POSIX 0600 / Windows icacls 收敛 ACL）；
- **备份纪律**：丢失主密钥 = 库内凭据无法解密；跨机迁移数据目录时须一并拷贝 `.master-key` 或显式带上 `AUTOTEST_MASTER_KEY`；
- 旧明文数据懒迁移（下次写该键时自动转密文），启动不阻塞；解密失败只告警不崩。

### 3. 可观测（P0-3）

```bash
# Prometheus 指标（认证开启时限 admin）：
curl http://127.0.0.1:3280/api/autotest/metrics
# 结构化 JSON 日志（请求行直接进 ELK/Loki）：
AUTOTEST_LOG_FORMAT=json node lib/standalone.js
```

指标：`autotest_http_requests_total`（method/route/status）、`autotest_http_request_duration_seconds`（直方图）、`autotest_llm_calls_total` / `autotest_llm_tokens_total`、`autotest_task_lane_*`（深度/事件）、`autotest_process_uptime_seconds`。集群模式下各 worker 独立计数（需全集群精确值时从 LB 侧聚合或接 Redis）。

### 4. 危险操作审批（P0-4）

```bash
# 关闭自动放行（系统配置 exec.autoApprove=false，或 API）：
curl -X PUT http://127.0.0.1:3280/api/autotest/settings/exec.autoApprove \
  -H 'Content-Type: application/json' -d '{"value":false}'
```

之后拉取/更新仓库、生成/删除脚本、删库/删用例/删任务都会进入「人工队列」页的审批区；批准 = 一次性放行令牌，**发起方重试同一操作即放行**；operator+ 可决策，viewer 只读。

### 5. 技能供应链锁（P1-2）

```bash
# 技能升级后必须重跑并提交（仓库根）：
node scripts/gen-skills-lock.mjs
# 启动时自动校验（桌面端随包分发自带锁）；强执模式拒绝加载被篡改技能：
#   系统配置 skills.lockEnforce = true
```

### 6. 架构治理（P1-1）

```bash
cd autotest/autotest-server && npm run verify:architecture
```

`autotest/architecture-policy.yaml` 固化六条约束（DSH 解耦白名单 / shared 仅类型 / web 隔离 / desktop 隔离 / 分层顺序 / 例外登记），CI 门禁执行，改规则需同步 YAML 与审计脚本（漂移即 FAIL）。

---

## 五、历史：DSH 插件版已移除（2026-12）

- 插件版（`lib/index.js` / `lib/client.js` / `/autotest-web/` iframe 嵌入）已从仓库与交付物中整体移除，本手册不再覆盖；
- 从旧插件部署迁移：把数据目录（默认 `<DSH profile>/autotest-data`）整体拷到 `AUTOTEST_DATA_DIR`，或按 §一.7 迁到 MySQL 后多端共享即可；
- 插件时代的业务代码与 `verify-*` 自检全部保留，只是入口换成 `lib/standalone.js`。
