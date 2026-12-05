# VPS 纯净运行环境与隔离建议

把官方 Claude Code 运行在海外 Linux VPS、把代码与工具留在 Windows 本机，核心目的之一是**建立固定、干净、与本机网络解耦的运行环境**，减少本机代理节点频繁切换、系统时区或区域环境混杂带来的断连与异常风控风险。

本文档如实区分**插件本身已经做到的隔离**和**建议你在 VPS 上自行核对的配置**。

---

## 一、插件已经为你做到的隔离

1. **进程与凭据留存 VPS**
   - 官方 Claude Code 只安装在 VPS 并由 VPS 发起模型请求，登录凭据（`~/.claude`）与原生会话记录集中保存在 VPS，Windows 本机无需安装或登录 Claude Code。
2. **传输线路与模型出口彻底解耦**
   - Windows 连接 VPS 支持配置多条 SSH 线路（直连、本机 SOCKS5 代理、Cloudflare Tunnel），支持并发测速、一键切首选与断线自动容灾（见 [配置说明](CONFIGURATION.md#ssh-线路)）。
   - 无论本机这边怎么切换 SSH 通道，**VPS 上 Claude Code 访问官方服务的出口 IP 和系统环境始终固定不变**。
3. **SSH 环境变量剥离（防止本机特征透传）**
   - 所有发起 SSH 连接的入口（持久化传输、安装器、诊断与会话管理）在启动 `ssh.exe` 前，都会主动清除 Windows 本机的敏感凭据变量（`ANTHROPIC*`、`CLAUDE*`、`API_KEY`、`TOKEN`、`SECRET` 等）以及本机区域/时区变量（`LANG`、`LANGUAGE`、`TZ`、`LC_*`）。
   - 即使本机 SSH 配置了 `SendEnv LANG LC_*`，也不会把 Windows 的中文区域或东八区变量带进 VPS 会话，远端进程将自然沿用 VPS 自身的系统时区与语言设置。
4. **本机 Claude 配置边界隔离**
   - 插件读取本机项目规则、Skills 与兼容的权限/Hooks，但本机 `.claude/settings.json` 中的认证、模型、接口地址等私有设置明确留在本地，不会导入 VPS。

---

## 二、建议在 VPS 上自行检查的 5 件事

插件以普通用户权限运行，**不会擅自修改你的 VPS 系统全局时区、语言或 SSH 服务配置**。新购或初次使用 VPS 时，建议登录 VPS 核对以下几项：

### 1. 尽量使用固定、干净的海外独立 IP
- 优先选择信誉良好的独立 IP 海外 VPS，避免高频多人共用的廉价代理或频繁更换出口 IP。
- 如果本机直连 VPS 延迟高或偶发丢包，**不要在 VPS 上叠挂杂乱代理**，而是在 Windows 侧给本插件配置 `sshRoutes`（例如 `cloudflared` 或本机 `socks5` 仅用来连 VPS 的 SSH）。

### 2. 核对 VPS 系统时区（不要默认以为会跟着机房走）
很多云服务器镜像出厂默认是 `Etc/UTC`，部分国内云厂商的海外机房镜像甚至可能预装了 `Asia/Shanghai`。登录 VPS 检查当前时区：

```bash
timedatectl
```

建议将时区保持为 `UTC` 或**与 VPS 机房所在地区一致的时区**（避免海外 VPS 挂着中国大陆时区）：

```bash
# 示例：设为 UTC，或与机房地区一致的时区（如 America/Los_Angeles、Asia/Tokyo、Asia/Singapore）
sudo timedatectl set-timezone UTC
```

### 3. 核对 VPS 系统语言环境（Locale）
登录 VPS 查看当前非交互与交互环境下的语言设置：

```bash
locale
```

建议使用常见的英文 UTF-8 环境（如 `en_US.UTF-8` 或 `C.UTF-8`），避免 VPS 镜像预装 `zh_CN.UTF-8`：

```bash
# Debian / Ubuntu 示例
sudo locale-gen en_US.UTF-8
sudo update-locale LANG=en_US.UTF-8
```

### 4. 检查 VPS 的 SSH `AcceptEnv`（双保险）
插件本身发起 SSH 时已经剥离了 Windows 本机的 `LANG`、`LC_*` 与 `TZ`。如果你平时也会在终端里直接手动 `ssh` 登录这台 VPS 跑 `claude auth login` 或维护命令，建议顺手检查本机 `~/.ssh/config`（不要主动 `SendEnv LANG LC_* TZ`）或 VPS `/etc/ssh/sshd_config` 的 `AcceptEnv` 配置。

### 5. 登录授权与日常习惯
- 按 [安装指南](SETUP.md#3-在-vps-登录-claude-code) 在 VPS 交互终端运行 `claude auth login`；如在浏览器完成授权，尽量使用与 VPS 地区合理一致、稳定的网络环境。
- 避免同一账号在短时间内频繁在多个不同地区、多台设备上反复登录切换。

---

## 三、安装与诊断时的自动只读自检

安装脚本 `install.ps1` 在校验阶段以及日常运行诊断命令时，会自动执行一次**只读**的 VPS 环境自检（不收集 IP、主机名或用户名，也不修改 VPS 设置）：

```powershell
node .\plugin\diagnose.mjs
```

查看 `vps-environment` 项：
- **状态 `ok`**：已读取到 VPS 时区与语言环境，未发现明显异常。
- **状态 `advisory`**：例如检测到 VPS 处于中国大陆时区（如 `Asia/Shanghai`）或 `zh_CN` 语言环境，会在安装结束与诊断输出中给出非阻断提示（不影响安装与使用，方便你决定是否调整）。

---

## 四、边界与合规声明

- **不修改官方客户端**：本插件通过官方适配器调用官方 Claude Code，不篡改客户端行为、不伪造设备指纹，也不提供账号、中转或代理服务。
- **不构成零风控承诺**：环境隔离与一致性有助于降低因网络抖动或环境混杂带来的异常风控风险，但是否触发平台风控仍取决于账号本身状态、VPS IP 质量以及是否遵守服务条款。
- **明确数据边界**：源码文件留在 Windows 本机，但你允许 Claude 读取的文件内容、Windows 路径上下文、工具结果和附件会发送到远端会话及模型服务（详见 [架构与数据边界](ARCHITECTURE.md#数据会去哪里)）。
