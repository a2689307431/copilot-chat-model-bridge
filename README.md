# Connect WorkBuddy + Qoder

把 WorkBuddy / CodeBuddy 和 Qoder 的模型接入 VS Code Copilot Chat。登录自己的账号后，可以在 Copilot Chat 的模型选择器里按账号选模型；聊天使用对应平台的额度。

> 非官方扩展。当前通过 GitHub Releases 分发 VSIX，未发布到 VS Code Marketplace。

[下载与版本记录](https://github.com/a2689307431/copilot-chat-model-bridge/releases) · [安装](#安装) · [常见问题](#常见问题)

## 支持什么

- **WorkBuddy / CodeBuddy**：国内站和国际站，可登录多个账号。
- **Qoder**：国内版和国际版，可用浏览器授权或 Personal Access Token 登录。
- **Copilot Chat 集成**：模型出现在同一个模型选择器中，可使用 Copilot Chat 的工作区上下文、Agent 和工具工作流。
- **账号分组与余额**：每个账号单独成组；状态栏和钱包显示账号额度。
- **模型信息**：动态模型目录、可用时的积分倍率、思考档位、图片输入和上下文用量。
- **账号兜底**：WorkBuddy 可在账号暂不可用时换到其它账号；Qoder 当前只在单次请求遇到 401/403 时尝试其它账号，并会提示实际扣费账号。

代码补全仍由 GitHub Copilot 提供。本扩展只注册聊天模型；它不会把 WorkBuddy 或 Qoder 变成 Copilot 的代码补全服务。

## 安装

需要 VS Code **1.116.0 或更高版本**，并已安装 GitHub Copilot Chat。思考档位面板需要较新的 VS Code（1.150+）；旧版本仍可使用模型，但会沿用服务端默认档位。

1. 从 [GitHub Releases](https://github.com/a2689307431/copilot-chat-model-bridge/releases) 下载最新的 `vscode-connect-workbuddy-x.y.z.vsix`。
2. 在 VS Code 命令面板运行 **Extensions: Install from VSIX...**，选择下载的文件。
3. 运行 **Developer: Reload Window**。

也可用命令行安装：

```sh
code --install-extension vscode-connect-workbuddy-x.y.z.vsix --force
```

扩展会尝试使用设置的 `connect-workbuddy.nodePath`、系统 PATH 中的 Node.js 或 VS Code 自带运行时启动本地代理。代理只监听本机回环地址。

## 首次使用

### 登录 WorkBuddy

运行 **WorkBuddy: 登录账号**，选择国内站或国际站，然后在浏览器中完成授权。WorkBuddy / CodeBuddy 的账号按区域分开保存；国际站的两种品牌入口可能需要各自登录。

### 登录 Qoder

运行 **Qoder: 登录账号**，选择国内版或国际版，再选择浏览器授权或 PAT 导入。Qoder 国际版使用 `qoder.com`，国内版使用 `qoder.com.cn`。

### 同步并选择模型

通常扩展启动时会自动同步模型分组。Qoder 分组会明确显示区域，例如：

```text
Qoder · 国内 · nick8352916579
Qoder · 国际 · name@example.com
```

如果新账号分组没有出现，运行 **模型账号: 同步模型分组**，然后重载窗口。打开 Copilot Chat 的模型选择器，选择账号组，再选模型。

## 额度、签到与设置

运行 **模型账号: 钱包（账号余额）** 查看 WorkBuddy 和 Qoder 账号额度。状态栏会跟随当前选择的模型账号；模型在本次请求内换号时，会提示实际使用的账号。

运行 **模型账号: 每日签到** 为已登录账号签到。它会尝试 WorkBuddy 和 Qoder；上游没有可领取活动、账号已签到或区域不支持时，结果会按账号分别列出。自动签到默认关闭，可在设置中开启。

常用设置：

| 设置 | 默认值 | 用途 |
|---|---:|---|
| `connect-workbuddy.autoCheckin` | `false` | 每天首次启动时尝试签到 |
| `connect-workbuddy.autoUpdate` | `true` | 每天检查一次 GitHub Release |
| `connect-workbuddy.showCreditsInStatusBar` | `true` | 显示当前账号额度 |
| `connect-workbuddy.creditsRefreshSeconds` | `300` | 额度刷新间隔，最小 60 秒 |
| `connect-workbuddy.nodePath` | 空 | 指定用于启动代理的 Node.js |
| `connect-workbuddy.proxy` | 空 | 仅供 GitHub 检查更新使用的网络代理 |
| `connect-workbuddy.proxyUrl` | 空 | 使用自定义本地兼容代理；普通用户建议留空 |
| `connect-workbuddy.debug` | `false` | 在输出面板写入详细诊断日志 |

## 命令

| 命令 | 用途 |
|---|---|
| **WorkBuddy: 登录账号** | 添加 WorkBuddy / CodeBuddy 账号 |
| **WorkBuddy: 切换账号** | 设置 WorkBuddy 默认账号 |
| **WorkBuddy: 刷新模型列表** | 重新读取 WorkBuddy 模型目录 |
| **模型账号: 钱包（账号余额）** | 查看两平台账号、额度和签到状态 |
| **模型账号: 每日签到** | 尝试为两平台账号签到 |
| **模型账号: 同步模型分组** | 重建两平台的账号模型组 |
| **Qoder: 登录账号** | 添加 Qoder 国内版或国际版账号 |
| **Qoder: 账号管理（切换 / 删除）** | 管理 Qoder 账号 |
| **Qoder: 查看额度** | 查看当前 Qoder 账号额度 |
| **WorkBuddy: 检查更新** | 手动检查 GitHub Release |
| **WorkBuddy: 显示日志** | 打开诊断输出 |

## 常见问题

### 模型组没有出现

先确认账号已登录，再运行 **模型账号: 同步模型分组** 并重载窗口。若仍为空，运行 **WorkBuddy: 显示日志**，检查代理启动、模型目录或 `[qoder]` 相关信息。

### Qoder 国际版是否支持？

支持。登录时选择国际版，使用国际版账号完成授权或导入 PAT。分组会显示 `Qoder · 国际 · 账号名`；国内版显示 `Qoder · 国内 · 账号名`。

### 签到提示没有奖励或账号已签到

签到活动由上游平台决定，可能因区域、账号或活动状态而没有可领取奖励。钱包和签到详情会按账号显示结果；签到成功不代表每个平台都会发放积分。

### 安装后改动没有生效

运行 **Developer: Reload Window**。VSIX 更新的是磁盘文件，已运行的扩展宿主需要重载。

### 检查更新连不上 GitHub

可以在 `connect-workbuddy.proxy` 中填写 HTTP 代理，或从 Releases 页面手动下载 VSIX。此设置只影响 GitHub 更新检查，不影响模型请求。

## 平台与排障

项目的离线测试和打包 CI 包含 Windows、Linux、macOS runner。Windows 是主要交互验证平台；Linux/macOS 的原生 VS Code 桌面登录、代理环境和 UI 尚需真实设备进一步验证。遇到问题时请附 VS Code 版本、**WorkBuddy: 显示日志**输出和操作系统信息；不要发送账号 token 或 PAT。

## 隐私与免责声明

- 扩展不包含遥测或埋点。模型请求会发送到用户所选的 WorkBuddy / CodeBuddy / Qoder 服务。
- 账号凭据保存在本机 VS Code 扩展数据目录；凭据文件不是加密保险库。请保护本机账户，不要公开或提交该目录。
- 为读取旧版 DSH 凭据，扩展可能只读旧数据目录；新数据写入扩展自己的数据目录。
- 本项目与腾讯、WorkBuddy、CodeBuddy、Qoder 及 GitHub Copilot 均无官方关联。非官方方式访问服务可能违反对应平台条款或导致账号受限，请自行评估并只使用自己的账号。

## 开发

```sh
npm test
npm run check:upstream
npm run package
```

`npm run package` 会生成 `dist/*.vsix` 并校验包内容。内部维护说明见 [CONTRIBUTING.md](./CONTRIBUTING.md)；第三方声明见 [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md)。

## 许可

[MIT](./LICENSE)。内嵌第三方组件按其原始许可证再分发。
