<div align="center">

<img src="plugin/icon.svg" width="84" height="84" alt="Claude VPS Bridge">

<h1 align="center">Claude VPS Bridge</h1>

<p align="center">
  <strong>给官方 Claude Code 提供固定、隔离的海外 VPS 运行环境，把代码、终端与开发工具留在 Windows 本机。</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Plugin-v0.17.0-0f766e?style=flat-square" alt="Plugin v0.17.0">
  <img src="https://img.shields.io/badge/Extension-v0.5.0-c2410c?style=flat-square" alt="Extension v0.5.0">
  <img src="https://img.shields.io/badge/Host-CodexHost%200.20%2B-1e293b?style=flat-square" alt="CodexHost 0.20+">
  <img src="https://img.shields.io/badge/License-LGPL--3.0-475569?style=flat-square" alt="LGPL-3.0">
  <a href="https://qm.qq.com/q/o5UsgAevde"><img src="https://img.shields.io/badge/QQ%E4%BA%A4%E6%B5%81%E7%BE%A4-868912164-12b7f5?style=flat-square&logo=tencentqq&logoColor=white" alt="QQ交流群 868912164"></a>
</p>

<p align="center">
  <a href="#为什么需要-claude-vps-bridge">为什么用它</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="docs/VPS_ENVIRONMENT.md">VPS 隔离建议</a> ·
  <a href="docs/CONFIGURATION.md">配置说明</a> ·
  <a href="#文档地图">文档地图</a> ·
  <a href="#交流与反馈">交流群</a>
</p>

</div>

---

**Claude VPS Bridge** 是一个 [CodexHost](https://github.com/BytePioneer-AI/codex-host) 插件。它让官方 **Claude Code** 长期驻留在你自己的 Linux VPS 中运行并保存登录凭据，你在 Windows 本机选择项目、发起对话，继续使用本机的代码仓库、终端、GPU、浏览器和开发工具完成任务。

## 为什么需要 Claude VPS Bridge

在本机直接跑 Claude Code，经常遇到代理节点频繁切换、本机时区/区域/环境变量与出口不一致导致断连或账号触发异常风控；而如果把整套代码搬到远程服务器开发，又用不了 Windows 本机的 IDE、GPU、浏览器和工具链。

**Claude VPS Bridge 将「Claude Code 运行环境」与「本机开发环境」彻底拆开：**

| 维度 | 本机直接运行 Claude Code | 代码搬去 VPS 远程开发 | **Claude VPS Bridge** |
|---|---|---|---|
| **出口 IP 与运行环境** | 随本机代理频繁变动，易与本地环境混杂 | 固定在 VPS，环境干净 | **固定在 VPS，与本机网络/环境变量隔离** |
| **本机 IDE / 工具 / GPU** | 原生可用 | 受限于远端 Linux，无法用本机工具 | **全部留在 Windows 本机原生执行** |
| **代码同步成本** | 无需同步 | 需要持续同步或远程挂载 | **无需整份同步，源码始终保存在本机** |
| **本机连 VPS 稳定性** | — | 单路 SSH 断线即中断 | **支持直连 / SOCKS5 / Cloudflared 多路测速与无感容灾，且不改变 VPS 出口** |

> **隔离与合规边界说明**：插件只桥接官方 Claude Code，不修改官方客户端、不伪造指纹、不提供账号或代理服务；发起 SSH 时会自动剥离本机敏感凭据以及 `LANG` / `LANGUAGE` / `TZ` / `LC_*` 等区域变量，防止污染远端环境，并在安装和诊断时提供 VPS 时区/语言只读自检。环境隔离有助于降低因网络抖动或特征混杂导致的异常风控风险，但不构成“零风控”承诺，详见 [VPS 纯净运行环境与隔离建议](docs/VPS_ENVIRONMENT.md)。

## 核心特性

### 1. 环境隔离与稳健传输
- **凭据留在 VPS，传输与出口解耦**：本机无需安装或登录 Claude Code；支持配置多条 SSH 线路（`direct`、`socks5`、`cloudflared`），断线或卡顿时自动切换线路并接回原会话，**本机换线路不影响 VPS 对外出口**。
- **SSH 区域变量隔离 + 安装自检**：连接 VPS 时自动屏蔽 Windows 本机凭据与区域/时区变量；安装和诊断时自动只读检查 VPS 时区与语言环境并给出非阻断提醒。
- **低延迟与流控协议**：基于桥接协议 3 分块流控（小请求优先插队）、会话打开与轮次收尾合并往返、只读工具权限预取、长连接预热与增量快照。

### 2. 原生级本机开发体验
- **直接使用本机项目**：读取/修改 Windows 本机文件，运行 PowerShell、构建、测试与本机程序；切换项目自动绑定独立目录，支持 Git worktree 并行开发。
- **沿用本机规则与能力**：自动加载项目 `CLAUDE.md` / `AGENTS.md`、`.claude/rules`、Skills 与受支持 Hooks，本机认证/代理设置不导入 VPS。
- **原生附件与多模态**：支持 CodexHost 原生拖入/粘贴图片（VPS 端 0.22.0+ 作为原生图片块提交）与 PDF 读取，支持按会话内容哈希复用缓存；视频等任务由 Claude 调用本机工具处理。
- **完整宿主协作**：支持冷读历史、草稿预热、多计费源与用量查询、会话续接与 fork、Agent 委派、群聊协作、原生计划面板，以及可选接入 Tavily（VPS）与 Playwright（本机隔离浏览器）。

### 3. 可选扩展：VPS 会话管理与线路测速（v0.5.0）
可选安装仓库自带的 [extension/](extension/) 扩展（支持 CodexHost Desktop 与 Web、自适应明/暗色主题，不装也不影响桥接核心功能）：
- **全线路并发测速与一键切换**：同时测出各条 SSH 线路的冷握手耗时与真实对话往返延迟（ms），一键切换首选线路。
- **VPS 会话生命周期管理**：按项目与闲置天数筛选，安全归档（带 SHA-256 清单，可恢复）、恢复与永久删除，自动清洗真实聊天标题，支持 CodexHost 原生导入。
- **存储清理与 Claude 更新**：一键预览清理 VPS 孤立桥接数据、归档残留与过期本机日志；直接查看并调用官方 `claude update` 更新 VPS 端 Claude Code。
- **零冲突悬浮连接挂件**：可拖动、可收起为极简圆点的连接状态胶囊，不占用侧栏独占槽位，与「侧栏委派树」等扩展和平共处。

<details>
<summary>点击查看扩展界面预览（示例数据截图）</summary>

<p align="center">
  <img src="extension/images/sessions.png" width="48%" alt="VPS 会话管理与线路测速">
  <img src="extension/images/storage.png" width="48%" alt="存储清理与 Relay 状态">
</p>

</details>

## 交流与反馈

CC使用配置、VPS 隔离实践、AI使用分享或问题交流，欢迎加入 **蔚灵AI交流群**，或在 [GitHub Issues](https://github.com/vv-get-ti/claude-vps-bridge/issues) 提交脱敏反馈：

<table>
  <tr>
    <td align="center" valign="top" width="450">
      <img src="docs/assets/community-qq.png" height="320" alt="蔚灵AI交流群 QQ群二维码"><br>
      <strong>QQ 交流群：868912164</strong><br>
      <a href="https://qm.qq.com/q/o5UsgAevde">点击加入群聊【蔚灵AI交流群】</a>
    </td>
    <td align="center" valign="top" width="450">
      <img src="docs/assets/community-wechat.png" height="320" alt="蔚灵AI交流群 微信群二维码"><br>
      <strong>微信交流群：蔚灵AI交流群</strong><br>
      <span>微信扫一扫加入群聊</span>
    </td>
  </tr>
</table>

## 工作原理

Windows 本机插件通过主动发起的 SSH 连接 VPS 上的官方 Claude Code（无需开启 Windows SSH 服务）。Claude 发起工具请求后，由本机在选中的项目目录内执行，并将结果传回 VPS 原会话。

<p align="center">
  <img src="docs/assets/architecture.svg" alt="Claude VPS Bridge 架构：Claude Code 在 VPS 运行，通过 SSH 调用 Windows 本机文件与工具">
</p>

项目源码与生成结果始终保存在 Windows；登录凭据与原生聊天记录保存在 VPS。更多实现细节见 [架构与数据边界](docs/ARCHITECTURE.md)。

## 快速开始

### 第 1 步：准备两端环境

| Windows 本机 | Linux x64 VPS |
|---|---|
| CodexHost `0.20.0+`、PowerShell 7、OpenSSH 客户端、Python `3.11+`、npm、ripgrep（`rg`） | Python 3、Bash、Node.js 24 / npm、官方 Claude Code |

1. 安装新版 [CodexHost](https://github.com/BytePioneer-AI/codex-host/releases/latest)。
2. 在 VPS 上安装并登录官方 [Claude Code](https://code.claude.com/docs/en/setup)（建议先对照 [VPS 纯净运行环境建议](docs/VPS_ENVIRONMENT.md) 核对时区与语言）。
3. 配置好 Windows 到 VPS 的免密 SSH 别名（详细步骤见 [安装指南](docs/SETUP.md)）。

### 第 2 步：配置并安装插件

从 [Releases](https://github.com/vv-get-ti/claude-vps-bridge/releases/latest) 下载最新版本并解压（或克隆本仓库），在包含 `install.ps1` 的目录打开 **PowerShell 7** 执行：

```powershell
python .\installer\configure.py --ssh-host my-linux-host --host-root 'D:\Apps\CodexHost'
pwsh -NoProfile -File .\install.ps1
```

> 将 `my-linux-host` 替换为你的 SSH 别名，`D:\Apps\CodexHost` 替换为实际的 CodexHost 安装目录（若 `codexhost` 已在 PATH 中可省略 `--host-root`）。安装完成时会自动执行两端校验和 VPS 时区/语言环境自检。

### 第 3 步：重启后台并开始使用

插件由 CodexHost 的共享后台进程加载，**只关闭再打开桌面窗口不会生效**。请先结束进行中的任务，再执行：

```powershell
codexhost stop
```

重新打开 CodexHost，选择任意本机项目并切换至 **Claude VPS Bridge**，可先用一句只读指令验证连通性：

```text
Report the current Windows project path. Do not modify any files.
```

安装或升级后可随时运行 `node .\plugin\diagnose.mjs` 确认 `plugin-activation` 为 `current` 并查看线路与 VPS 环境自检结果。如需安装界面管理扩展，请参考 [VPS 会话管理](docs/SESSIONS.md#安装界面扩展可选)。

## 文档地图

按使用阶段查阅文档：

| 阶段 | 文档 | 说明 |
|---|---|---|
| **部署前** | [VPS 纯净运行环境与隔离建议](docs/VPS_ENVIRONMENT.md) | 插件已实现的隔离机制、VPS 时区/语言/IP 核对清单与合规边界 |
| **部署前** | [安装与 VPS 登录](docs/SETUP.md) | 环境准备、SSH 配置、VPS 登录 Claude Code、安装与首轮验证 |
| **日常使用** | [配置说明](docs/CONFIGURATION.md) | 多 SSH 线路容灾（直连 / SOCKS5 / Cloudflared）、可选 MCP（Tavily / Playwright） |
| **日常使用** | [附件支持](docs/ATTACHMENTS.md) | 拖入/粘贴原生图片、PDF 传输与大小限制 |
| **日常使用** | [VPS 会话管理](docs/SESSIONS.md) | 可选桌面/Web 扩展安装、会话归档恢复、存储清理、挂件与管理接口 v1 |
| **维护排障** | [停用、升级、回滚与排障](docs/OPERATIONS.md) | 统一诊断、线路观测、日志清理、安全升级、回滚与停用卸载 |
| **维护排障** | [常见问题](docs/FAQ.md) | 高频使用疑问与能力边界速查 |
| **开发参考** | [架构与数据边界](docs/ARCHITECTURE.md) · [扩展接口](docs/EXTENDING.md) | 模块职责、协议流控、写锁协调、数据流向与新增工具规范 |

## 仓库结构

```text
claude-vps-bridge/
├── install.ps1          # Windows 一键安装 / 升级 / 停用入口（含安装后自检）
├── plugin/              # Windows 本机 CodexHost 插件（核心桥接、SSH 路由、诊断、管理入口）
├── remote/              # 部署到 VPS 用户目录的远端桥接与会话管理脚本
├── extension/           # 可选的 CodexHost 管理扩展（Desktop + Web 页面与悬浮状态挂件）
├── installer/           # 配置向导、依赖校验、事务部署与升级验证脚本
├── docs/                # 安装、VPS 隔离建议、配置、会话管理、架构与排障文档
├── examples/            # 脱敏配置示例（不含任何真实凭据或地址）
└── scripts/             # 语法检查（check.py）与公开源码安全检查（check-public.py）
```

## 参与贡献与许可证

- 欢迎提交 Issue、改进文档或发起 PR；提交前请阅读 [贡献指南](CONTRIBUTING.md)，安全漏洞请遵循 [安全说明](SECURITY.md)。
- 历史版本变更见 [更新记录](CHANGELOG.md)。
- 本项目采用 [LGPL-3.0-only](LICENSE) 开源许可，随附 [GPL-3.0 全文](LICENSE-GPL-3.0)；第三方组件与图标授权见 [第三方声明](THIRD_PARTY_NOTICES.md)。

感谢 [CodexHost](https://github.com/BytePioneer-AI/codex-host) 提供插件接口与官方 Claude 适配器，Clawd 图形来自 [LobeHub Icons](https://github.com/lobehub/lobe-icons)。
