# CC Switch 兼容服务保活

macOS 用户级服务，独立于 `/Applications/CC Switch.app`，常规应用升级不会替换此目录。安装位置：`~/Library/Application Support/CC-Switch-Compat`。

## 行为

- 登录自动启动兼容代理和监测器。进程退出由 launchd 拉起；连续两次本地健康检查失败时重启兼容代理，检查间隔 15 秒。
- CC Switch 代理端口连续不可达时，后台唤起 CC Switch。可在安装目录 `settings.json` 设置 `keepCCSwitchAlive: false` 单独关闭此行为。
- 仅将匹配网关专用凭据的 NewAPI Codex 账户接到 `127.0.0.1:15722/v1`；官方账号沿用原入口。网关里的非 Gemini 请求正文与响应原样转发。
- 对 Gemini 执行安全 Schema 引用展开、完整长工具说明迁移、长签名调用 ID 缩短与回传恢复。保留原始 `item.id`，不保存工具调用映射，不截掉第 512 个以后的工具。
- 监听 CC Switch 目录重建，恢复授权 Gemini 行的 `tool_mode`、`supports_search_tool`、`comp_hash` 三项。其他行和字段保持原值。
- 发现 CC Switch 版本变化后执行本地兼容模块与目录检查，记录状态。定时检查不调用网关模型，不产生模型费用。
- 只监听回环地址，凭据从 `~/.codex/gateway-auth.json` 读取；上游限定 `gateway.example.invalid`，拒绝重定向。日志不记录请求正文或密钥，事件日志自动轮换。

## 安装

接收方需有自己的网关凭据、CC Switch 原生 Responses 账户、Python 3.11+ 及 Node.js 22.13+。安装器会复制独立 Node 运行时，后续不依赖旧 nvm 版本是否保留。不要复制他人的数据库、登录文件或密钥。

```bash
node --no-warnings --test compat.test.mjs
python3 install.py
```

安装器先备份目标账户和目录，再启动代理并检查本机健康，最后调整已匹配的账户入口。安装后需重启一次 CC Switch 载入新入口；已有 Codex 聊天可能需重新选模型或新建聊天。无需重启整台电脑。

## 管理

```bash
"$HOME/Library/Application Support/CC-Switch-Compat/cc-switch-compat" status
"$HOME/Library/Application Support/CC-Switch-Compat/cc-switch-compat" restart
"$HOME/Library/Application Support/CC-Switch-Compat/cc-switch-compat" stop
"$HOME/Library/Application Support/CC-Switch-Compat/cc-switch-compat" resume
```

`stop` 会停用两个 LaunchAgent，跨登录保持停用。期间兼容入口停止服务。`resume` 恢复自动启动和保活。

状态：安装目录 `state/guard.json`。事件：`state/events.ndjson`。备份：`backups/时间戳/`，包含目标账户的私有设置，只保存在本机，禁止分发。

恢复原入口时，先运行 `stop`，再运行 `restore-routes`，然后重启 CC Switch；确认恢复后可移除两个 `~/Library/LaunchAgents/ai.ddit.cc-switch-compat.*.plist`。恢复操作仅反向替换本服务地址，保留安装后其他配置修改。

## 验证与边界

`compat.test.mjs` 检查引用作用域、说明完整性与幂等性、签名往返、Unicode/分块 SSE、压缩响应、跨域重定向拒绝及非 Gemini 透明转发。

`verify_keepalive.py` 会主动终止/挂起本服务并重启 CC Switch，必须在没有模型任务时手动执行。`verify_codex.py` 使用当前桌面内置 Codex、530 个只读模拟 MCP 工具验证尾部工具调用，并检查 GPT/Claude 简单响应；这一项会使用接收方的网关额度。

CC Switch 重写目录到监测器修复之间存在短暂窗口；Codex 启动时已缓存错误工具模式的聊天，仍需重新选模型或新建聊天。守护机制不能恢复网关撤销的凭据、失效渠道或未来不兼容的协议，也不会假称本地健康检查证明上游可用。

CC Switch 会在切换时重建目录，见[维护者说明](https://github.com/farion1231/cc-switch/issues/8304)。当前 Codex 的配置 profile 通过启动参数选择，已不支持顶层默认 profile，因此此方案不依赖该旧配置方式，见[配置说明](https://learn.chatgpt.com/docs/config-file/config-advanced)。

## 本机验收：2026-12-11

CC Switch 4.0.31，桌面内置 Codex 0.174.0-alpha.17；8 项协议测试全部通过。

| 检查 | 实测结果 |
|---|---|
| 兼容代理崩溃 | 约 0.3 秒自动恢复 |
| 兼容代理卡死 | 约 38 秒自动恢复 |
| CC Switch 退出 | 约 23 秒后台重新启动 |
| 模拟官方版本重建 Gemini 目录 | 约 0.3 秒修复，其他 64 行保持原值 |
| Codex → 独立兼容层 → 网关 | 530 个模拟工具中成功调用 `probe_529` 并取得最终结果 |
| Codex → CC Switch → 兼容层 → 网关 | 同上，Gemini 完整工具往返通过 |
| GPT、Claude 经 CC Switch 与兼容层 | 均取得预期最终响应 |
| 最终配置对比 | 69 个模型条目均与安装前一致；Codex 登录未变；NewAPI 账户仅入口地址变化 |

上游鉴权按本机实时验证使用 Bearer；此网关同时带 `x-bf-vk` 会返回 401，服务不混用两种请求头。未来网关调整鉴权时应重新核验。未执行真实的 CC Switch 版本升级或整机重启；登录启动依据已加载的 LaunchAgent 配置，升级保护依据独立安装与模拟目录重建验证。验证使用隔离聊天，未操作用户原聊天。
