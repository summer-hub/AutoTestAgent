# 燕云十六声 网络协议分析报告 v0.1

> 生成: 2026-11-24 | 工具: tshark 4.6.10 + Node.js | 数据: 90 秒游戏期定向抓包 (246KB) + 本地日志逆向

## 1. 基础设施地图

| 组件 | 端点 | 说明 |
|---|---|---|
| 启动器 | `C:\Program Files\yysls`, 本体 `F:\Game\yysls_medium` | 网易统一启动器 |
| 游戏主程序 | `Engine\Binaries\Win64r\yysls.exe` (59.9MB, UE5) | 有 r/rh 双构建 |
| SDK 初始化 | `https://mgb-h72.unisdk.netease.com/h72/sdk/` | UniSDK (曾用 nieapps.com 域名) |
| 服务器列表 | `https://h72.update.nieapps.com/server_list_prod_a.txt` | 明文公开, 已获取全量 |
| 账号服务 | rediris, guest 账号形如 `xxxx@netease.win.163.com` | |
| 微服务 beacon | TCP `42.186.150.22:21308` | 30 秒周期双消息 |
| 游戏网关 | TCP `101.71.45.117:10410` (示例) | 服务器列表: 42.186.0.0/16, 123.58.x, 59.111.x |
| UDP | 本地 socket 53833, 日志 `forbid_udp=0` | 用途待查 |
| 遥测 | NBS (`NBSLocalData`), HexSDK (`HexSDKSpool`) | 网易自有埋点 |

## 2. 服务器列表格式 (`server_list_prod_a.txt`)

```
正式区 1001 10001 1 3 0 服务器名 IP:PORT:类型:1 网关组ID h72-ms-prod.netease.com 1
```
- 单人服 49+ 个 (网关组 10001-10049), 大世界服 15 个 (12001-12015)
- 每服 7-9 个端口可选: 10200/10400/10600/10800/11000/11200/11400/11600/11800
- 端口族可能对应不同接入线路 (BGP/电信/联通/移动多线)

## 3. 登录状态机 (来源: game_account.log 解码)

```
InitState → on_sdk_finish_init (channel=netease, AID, sdkuid, sessionid)
  → Start-Load-LoginWindow → fetch server_list (prod_a.txt)
  → rediris 账号 (err_no=0, 账号数据: 昵称/等级/家园/头像)
  → LoginProcess: on_click_game_start → start_login
  → check_if_new_patch → real_login_connect_server (ip, port, hostnum, group_number)
  → ConnectingState → LoginState
  → Account_become_player (account_id, client_login_sn)
  → PlayerAvatar (角色列表) → login_success (is_relay, from_recon)
  → GameState → on_finish_setup_acsdk (反作弊 SDK 就绪)
```
- 登录 SDK 载荷含: sdkuid, sessionid (长 base64), device_id, uni_device_id, aid, appid, tz, country, 设备型号/GPU/分辨率/网络制式
- 断线重连: from_recon 标记, teleport 事件频繁记录 (space_no 变化)

## 4. 线缆协议 (wire protocol)

### 4.1 beacon 通道 (21308) — 结构已破译 ⭐
```
帧 = [4B nonce/key][4B BE 总长(含本头12B)][4B BE 消息ID][载荷]
```
- 实测: msgId 39(140B), 40(391B), 42(108B), 43(395B), 46(176B), 47(1251B)
- 30 秒一对消息 (keepalive + 数据上报), 每帧 nonce 不同
- 疑点: msg40 声明 391B 但 TCP 段 512B → 存在嵌套子帧或压缩块 (待解)

### 4.2 游戏网关 (10410) — 会话加密 🔒
- **非 TLS**, 纯自定义加密: 全流熵 0.98-0.99
- C2S 心跳: 24B × 109 次/90 秒 (~0.83s 间隔), 全字节变化 → 流密码/逐包 nonce
- S2C 心跳: 80B × 62 次 (~1.4s 间隔)
- 简单长度前缀假设未命中 → 帧头本身也被加密
- 握手: C2S 首包 24B → S2C 81B (推测含密钥协商材料)

## 5. 混淆/保护清单
- `game_account.log`: 全文 ROT+1 凯撒位移 (解码器: `decode_game_account.js`, 解码输出 `game_account.decoded.log`)
- 游戏 UE 日志: 加密二进制
- 传输层: web 端点 TLS; 游戏通道自有会话加密
- 反作弊: acsdk (登录末尾初始化)

## 6. "模拟服务器"可行性评估

| 层级 | 可行性 | 依赖 |
|---|---|---|
| 服务器列表/版本 mock | ✅ 高 (改 hosts/DNS 即可让客户端连假服务器) | 无 |
| beacon/ms 通道模拟 | ✅ 中 (帧结构已知) | 载荷加密细节 |
| 登录流程模拟 | ⚠️ 依赖 UniSDK 协议细节 | rediris 会话票据 |
| 游戏消息收发 | ❌ 需破会话加密 | 逆向 yysls.exe 二进制 (Ghidra/x64dbg) 或运行时 hook (Frida, 有封号风险) |

## 7. 产物清单
- `pbz-capture/` 影之刃零第一轮抓包 (9MB, 参考)
- `yysls-analysis/yysls_live_00001_*.pcapng` 游戏期定向抓包
- `yysls-analysis/packets.tsv` 逐包字段导出
- `yysls-analysis/decode_game_account.js` / `game_account.decoded.log` 日志解码
- `yysls-analysis/analyze_framing.js` / `deep_analysis.js` 流分析脚本

## 8. 待办
- [ ] 流1 的 121B 嵌套子帧
- [ ] 游戏网关握手首包 (24B) 的重放/字段定位
- [ ] UDP 53833 的对端与用途 (需抓 UDP)
- [ ] 大世界服 vs 单人服 的流量差异
- [ ] 二进制层: 定位 yysls.exe 加密实现 (IDB/Ghidra)
