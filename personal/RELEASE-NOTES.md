个人维护版，保留已有应用标识与账户数据位置。

- 包含 Codex/Gemini 工具 Schema、完整说明、工具模式与调用签名兼容。
- 网关地址和密钥仅从本机配置读取，安装包不携带账户数据。
- 包含独立兼容服务、登录启动和异常恢复。
- 禁用上游应用内自动更新，后续从本仓库 Releases 安装个人版。
- Claude Code 可配置 Anthropic、OpenAI Responses、Chat Completions 或 Gemini 原生协议；只适用于支持对话与工具调用的模型。

macOS Apple Silicon。DMG 中运行 Install.command 可备份替换现有 CC Switch 并注册兼容服务。也提供应用 ZIP。软件使用临时本地签名，未经过 Apple Developer ID 签名或公证；首次安装可能需要在系统隐私与安全性设置中批准打开。

安装前校验 SHA256SUMS.txt。已有聊天如果缓存了旧工具模式，需重新选模型或新建聊天。
