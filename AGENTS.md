# CC Switch Yang 维护约定

本仓库是 smile199705 的 CC Switch 个人维护版。先读 README.md、personal/UPSTREAM.json 和 personal/MAINTENANCE.md。

- 应用源码位于 src/、src-tauri/，独立兼容服务位于 personal/compat-service/。后续改动在这里维护，安装目录只是部署产物。
- 只对已授权网关的 Gemini 路径启用特殊兼容；其他模型保持原有行为。工具说明、Schema 引用和签名调用 ID 必须保留完整语义。
- 保留 NewAPI 原生 SSE 的专门入口；它可能绕过通用 response_processor。不能只凭单元测试或 HTTP 200 宣称 Codex 工具往返成功。
- 保留上游 MIT 许可证和来源记录。升级上游时迁移四份补丁并更新来源、补丁及验证记录。
- 不提交网关凭据、GitHub 令牌、Codex 登录、CC Switch 数据库、聊天记录、运行日志或账户备份。
- 普通检查：python3 personal/verify_repo.py；node --no-warnings --test personal/compat-service/compat.test.mjs。按实际变动选择检查，不因文档或归档操作重建整个应用。
- 修改应用源码时按 CONTRIBUTING.md 执行对应检查。真实网关、530 工具和故障注入分别是手动验收，不能无依据地定时运行或记作 CI 已通过。
- 用户要求安装、更新或修复本机时才部署源码；安装前备份目标账户，保留 Codex 登录和其他供应商。GitHub 推送不代表本机已更新。
