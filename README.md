# CC Switch Yang

[smile199705](https://github.com/smile199705) 的 CC Switch 个人维护版，集中保存 Gemini/Codex 适配源码、兼容补丁及 macOS 独立兼容保活服务。当前源码版本：`v4.0.32-yang.1`，基于官方 `v4.0.31`。

## 已包含

- 完整 React/TypeScript 前端与 Tauri/Rust 后端源码，保留上游 MIT 许可证。
- Gemini 工具 Schema 修复、完整长说明迁移、代码工具模式及签名调用 ID 往返。
- 登录启动、崩溃拉起、卡死恢复、CC Switch 后台唤起及模型目录修复。
- 已验证的本机验收记录、轻量 CI 和给后续 AI 使用的维护约定。

## 快速使用

适用 macOS，已安装 CC Switch，具有自己的网关凭据与原生 Responses 账户。需要 Node.js 22.13+ 和 Python 3.11+。

```bash
git clone https://github.com/smile199705/cc-switch-yang.git
cd cc-switch-yang
python3 personal/verify_repo.py
node --no-warnings --test personal/compat-service/compat.test.mjs
cd personal/compat-service
python3 install.py
```

安装器从当前用户 `~/.codex/gateway-auth.json` 读取凭据，先备份、检查本机代理，再调整已匹配的账户入口；不携带他人的账户数据。安装后按输出重启一次 CC Switch。

```text
Codex → CC Switch :15721 → 独立兼容服务 :15722 → 网关
```

官方账号沿用原入口；网关非 Gemini 请求与响应原样转发。服务独立保存于用户 Library，CC Switch 应用升级不会覆盖该目录。真实协议或鉴权发生变化时仍需适配。

## 管理保活

```bash
"$HOME/Library/Application Support/CC-Switch-Compat/cc-switch-compat" status
"$HOME/Library/Application Support/CC-Switch-Compat/cc-switch-compat" restart
"$HOME/Library/Application Support/CC-Switch-Compat/cc-switch-compat" stop
"$HOME/Library/Application Support/CC-Switch-Compat/cc-switch-compat" resume
```

定时健康检查仅访问本机，不调用付费模型。目录自动修复前存在短暂窗口；旧聊天缓存工具模式时需重新选择模型。详细安装、停用及恢复入口见[保活服务说明](personal/compat-service/README.md)。

## 继续开发

| 内容 | 入口 |
|---|---|
| 完整应用源码 | `src/`、`src-tauri/` |
| 个人补丁 | [personal/patches](personal/patches) |
| 兼容服务源码 | [personal/compat-service](personal/compat-service) |
| 上游与版本记录 | [UPSTREAM.json](personal/UPSTREAM.json) |
| 升级与维护流程 | [MAINTENANCE.md](personal/MAINTENANCE.md) |
| AI 维护约定 | [AGENTS.md](AGENTS.md) |
| 本机实测记录 | [2026-12-11](personal/evidence/2026-12-11) |
| 原项目介绍 | [README_UPSTREAM.md](README_UPSTREAM.md) |

## Claude Code 终端

安装包中的 Install.command 会配置独立 Gateway Models 账户，也可在源码目录运行 `python3 personal/configure-claude-gateway.py`。保留现有默认 Claude 账户。

```bash
~/.local/bin/claude-gateway <网关模型ID>
```

该入口使用 Chat Completions 协议转换。OpenAI、Gemini、Qwen、Claude 已通过隔离工具往返验收；候选模型列表不等于全量可用性证明。

构建应用需 Rust 1.95、pnpm 10.12.3 和平台 Tauri 2 开发环境，详见 [CONTRIBUTING.md](CONTRIBUTING.md)。没有上游签名私钥时可关闭更新包签名产物：

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm tauri build -c '{"bundle":{"createUpdaterArtifacts":false}}'
```

个人版关闭上游应用内自动覆盖更新，安装包从[本仓库 Releases](https://github.com/smile199705/cc-switch-yang/releases)获取。Git pull 或 push 不会自动部署到本机。

## 验证与来源

2026-12-11 已用桌面内置 Codex `0.174.0-alpha.17` 验证独立链路和 CC Switch 集成链路：530 个模拟工具中调用末尾工具并完成结果回传；GPT/Claude 对照通过。崩溃约 0.3 秒、卡死约 38 秒恢复；最终 69 个模型条目及 Codex 登录保持原值。记录使用隔离聊天，真实版本升级和整机重启未实测。

仓库 CI 只检查源码一致性、补丁往返和隔离协议，不声称验证真实网关。未包含密钥、登录文件、本机数据库、运行日志或私有账户备份。

上游：[farion1231/cc-switch](https://github.com/farion1231/cc-switch)，官方提交 `3c76d3bda670297dd8c27d7d9be9b18a4c9143f5`。许可证：[MIT](LICENSE)。
