# 仓库协作

- 本目录是可公开源码的维护入口；上级目录及个人部署目录不属于本仓库。
- 私有配置、凭据、聊天、运行报告、任务状态、截图和安装事务不得提交。仅放行 `extension/images/` 下的虚构数据扩展市场素材与 `docs/assets/community-(qq|wechat).png` 交流群二维码，`check-public.py` 对这些目录仅放行不超过 512 KiB 的 PNG。
- 测试和性能脚本留在本地开发目录，不加入公开仓库或发布包。验证使用隔离数据；真实账号验收须单独说明。
- 核心桥接不依赖任何特定可选 MCP。新增工具应在接入模块维护权限与生命周期。
- 任何发布前运行 `python scripts/check.py`、`python scripts/check-public.py --staged` 并审阅 staged diff。
- 不能将源码或隔离测试通过写成当前桌面已激活；不能声称任意宿主版本或所有原生 Claude 配置兼容。
- 在 VPS 上执行维护命令时，把脚本写在单引号 here-string 里，经标准输入交给 `` ssh <host> "tr -d '\r' | bash -s" ``（PowerShell 管道会补 CRLF，必须在远端去掉），不要在一行里嵌套多层引号。
- 提交使用不泄露私人邮箱的作者标识；发布范围以用户当前授权为准。
