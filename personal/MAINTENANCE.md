# 维护与升级

## 源码入口

| 内容 | 位置 |
|---|---|
| 应用完整源码 | `src/`、`src-tauri/` |
| 已应用的 Gemini 补丁 | `personal/patches/01-04` |
| 独立兼容代理、守护与安装器 | `personal/compat-service/` |
| 官方版本、提交与原始 tree | `personal/UPSTREAM.json` |
| 关键文件哈希 | `personal/source-manifest.json` |
| 2026-12-11 本机验收记录 | `personal/evidence/2026-12-11/` |
| 原项目说明 | `README_UPSTREAM.md`、`CONTRIBUTING.md` |

版本 `v4.0.32-yang.1` 对应已验证的应用改装与保活服务。`upstream-v4.0.31-import` 是官方 1964 个文件的完整导入，Git tree 与官方提交一致；随后一条提交集中保存个人差异。

## 四项兼容

1. `01-gemini-schema.patch`：仅安全展开工具 Schema 的 `additionalProperties` 局部引用，保留循环、外部和作用域限制。
2. `02-gemini-tool-limit.patch`：授权网关 Gemini 目录启用代码工具模式，保留完整工具集，避免超过 512 个独立声明。
3. `03-gemini-description-transport.patch`：超长工具说明完整迁入 instructions，原字段保留摘要与定位，保持 UTF-8 和幂等性。
4. `04-gemini-call-id-roundtrip.patch`：缩短客户端 call_id，保留原 item.id，从标准历史恢复完整签名；覆盖通用 JSON/SSE 和 NewAPI 原生 SSE 分支。

独立服务迁移了同等协议处理，和应用内补丁可同时使用。CC Switch 常规升级不替换用户 Library 下的服务；监测器修复模型目录并检查本机健康，不定时调用付费模型。目录修复前有短暂窗口，已缓存旧工具模式的聊天仍可能需要重新选模型。

## 日常修改

```bash
git pull --ff-only origin main
python3 personal/verify_repo.py
node --no-warnings --test personal/compat-service/compat.test.mjs
```

修改兼容模块后同步更新 source-manifest.json、补丁和相关记录。`verify_repo.py` 会检验关键文件哈希、补丁逆向及重新应用的一致性，并检查常见私有文件；它不证明上游渠道可用。

部署独立服务：

```bash
cd personal/compat-service
python3 install.py
```

安装器使用当前用户自己的凭据和路径，备份目标账户，再注册 LaunchAgent。此前安装的运行文件不会随 Git pull 自动替换。涉及账户入口变化时，按安装输出重启一次 CC Switch。

## 更新上游版本

1. `git remote add upstream https://github.com/farion1231/cc-switch.git`，已有则跳过；获取目标标签后先比较相关源码和目录生成逻辑。
2. 将上游版本变化与本人的 Gemini 适配分别审查。此仓库从源码快照导入，原始 Git 历史未复制，不能直接假设与上游有共同提交祖先。
3. 按函数迁移四份补丁，优先检查 `apply_native_responses_request_compat`、目录生成、通用响应和 `codex_native_responses_stream`。不能只对旧源码行号打补丁。
4. 更新来源、补丁和哈希，运行直接相关的 Rust/前端检查及独立服务协议测试。只有客户端或协议相关变化才重跑 530 工具验收和精确渠道检查。
5. 如需部署应用，按 CONTRIBUTING.md 构建，备份并验证应用后安装。当前保留现有应用标识和数据位置，延续已验证的账户与代理配置。

个人版已关闭上游应用内自动覆盖更新。安装包由本仓库 macOS 构建流程产生，放在 Releases；未配置 Developer ID 或公证。

## CI 与手动验收

`.github/workflows/compat.yml` 只运行仓库一致性和隔离协议测试，不需要密钥。上游原发布、镜像和 Claude 工作流保存在 `personal/upstream-workflows/`，个人仓库不会自动运行它们。

真实网关验收运行 `verify_codex.py`，使用隔离 Codex 与模拟 MCP，不调用业务工具；会消耗自己的网关额度。`verify_keepalive.py` 会主动挂起/终止代理和重启 CC Switch，应在无模型任务时手动运行。本仓库中的本机验收记录是既往实测，不代替升级后的重新验证。


## 仅更新独立服务

`personal/repack-services.py` 可复用已验证的原生安装包。它强制检查原生构建输入未变化、校验基础 ZIP 哈希，并在重新签名后核对全部 Mach-O 代码段，记录原生与服务各自的源码提交。原生源码有改动时必须重新构建。
