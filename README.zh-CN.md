# opencode-trae-cli-auth

[English](README.md)

用自己的 TRAE 账号，在 Magpie 或 OpenCode 中使用 TRAE CN 的模型。这是 GitHub 上的非官方插件，通过 GitHub 插件入口安装，不属于 Magpie 的「社区推荐」。插件启动官方 TRAE CLI 的 `traecli acp serve`，通过标准输入输出使用 Agent Client Protocol（ACP），不自行实现 TRAE 的私有 API。

## 安装

> **首次登录需要下载数百 MB。** 仅安装或加载插件不会下载 CLI。首次登录或使用已恢复的账号发起请求时，插件才会在运行 Magpie 或 OpenCode 的机器上安装一份独立的官方 CLI。多个账号共用程序，登录信息相互隔离。已有独立安装时不会重复下载。

[在 Magpie 中打开插件](https://usemagpie.ai/p/github/jdfsdy24/opencode-trae-cli-auth)，确认安装后，在服务商列表中选择 **TRAE CLI**。如果已经安装，请先检查插件更新。也可以在终端运行：

```sh
magpie plugin add github:jdfsdy24/opencode-trae-cli-auth
magpie plugin login traecli
```

如果使用本地仓库，把本地目录传给 `magpie plugin add` 即可。在 OpenCode 中加载插件后，选择 `traecli` 服务商和所需模型。

插件会在后台安装[官方 TRAE CN CLI](https://docs.trae.cn/cli_get-started-with-trae-cli)。Linux 和 macOS 使用[官方 Shell 安装脚本](https://trae.cn/trae-cli/install.sh)，需要 `sh`。Linux 另需 `script`。若提示仍在安装，请等安装完成后再登录。安装卡住时，查看 `<Magpie 配置目录>/trae-cli-provider/install.log`。

## 登录与语言

选择**企业 SSO** 或**个人账号**（手机号或邮箱），然后打开授权链接。仅在界面提示时粘贴授权码。两种账号可以同时使用：在 Magpie 的服务商卡片中添加另一个账号即可。企业账号使用组织给该账号分配的 TRAE 额度。

从 v0.2.8 起，Magpie 按当前界面语言显示企业和个人登录按钮。安装、授权说明和常见错误默认中英双语显示，系统语言决定先后顺序。想手动指定时，请在启动宿主前设置 `TRAECLI_LANG=zh`（简体中文）或 `TRAECLI_LANG=en`（英文）。这个设置不会改变 Magpie 界面语言，也不负责翻译 TRAE 授权网页或 CLI 原始输出。

### 同一手机号、同一用户名，加入两家企业

从 v0.2.10 起，在 Magpie 的 **TRAE CLI → 添加账号 → 企业登录** 中先选企业 A。完成后记下 `Enterprise-xxxxxxxx` 短标签，再点一次**添加账号**，在官方授权页选企业 B。标签是本地随机代号，不含姓名、手机号或公司名，也不代表插件已核实企业身份。两次都选同一家也会保存两条记录。

两个账号共用一份 CLI 程序，各自保存登录状态、工作目录和会话。**需要严格区分公司时，不要依赖默认路由。** 在 Magpie 中为每个网关密钥只授权对应账号，或从 `GET /v1/magpie/accounts?provider=traecli` 取该账号的 `pin`，用 `X-Magpie-Account` 请求头指定它。切换公司时请新建对话，避免客户端把历史消息一起发过去。

旧版已保存的账号可以继续用；若之前发生合并，需要重新添加缺失的企业。企业授权过期时，请添加新账号，核对企业、更新固定账号或密钥授权后，再移除旧记录。插件不会按同名自动覆盖旧账号。以上多账号功能针对 Magpie。

### macOS

从 v0.2.9 起，插件用官方 CLI 的 `app-server` 协议获取授权链接，不再要求终端。请在运行插件的同一台 Mac 上用浏览器登录。本机回调不适用于没有本地浏览器的远程 Mac。`TRAECLI_LOGIN_MODE=cli` 只用于 Windows 回退。

### Windows 与远程主机

在 Windows 上可以直接通过 Magpie 或 OpenCode 使用插件，不需要 WSL、Git Bash 或单独安装 CLI。插件用 Windows PowerShell 5.1 运行[官方 Windows 安装脚本](https://trae.cn/trae-cli/install.ps1)，把 CLI 装到专用目录。它不修改现有命令或用户的 `PATH`，并直接启动 `traex.exe`。Windows 上的工具桥接使用经过身份验证的本机回环连接，不对外网开放。

Windows 默认由插件向 `traex app-server` 获取授权链接，再由宿主应用打开，最多打开一次。企业与个人登录都走本机回调。请在同一台 Windows 电脑的浏览器中完成登录；如果关闭了自动打开，请手动打开界面给出的链接。

远程 Windows 主机，或不支持该浏览器登录协议的旧版 CLI，可以在启动宿主前设置 `TRAECLI_LOGIN_MODE=cli`，使用 CLI 原有登录流程。CLI 可能会在远程主机上打开网页。如果流程要求输入授权码，请在自己的浏览器中打开显示的链接，再把授权码粘贴到登录提示中。插件不会自动启动第二套登录流程。

Windows 安装卡住时，查看 `%USERPROFILE%\.config\magpie\trae-cli-provider\install.log`；设置了 `XDG_CONFIG_HOME` 时，查看 `%XDG_CONFIG_HOME%\magpie\trae-cli-provider\install.log`。确认 PowerShell 策略允许执行安装脚本，且主机可以访问官方下载地址。远程使用时，请把 Magpie 配置目录放在持久存储上，重启后才能保留 CLI 和登录状态。未设置 `XDG_CONFIG_HOME` 时，默认目录为 `~/.config/magpie`。

## 使用服务商

在 Magpie 中，使用 `traecli/MiniMax-M4-Highspeed` 这类模型 ID，以及自己配置的网关地址和凭据。Magpie 提供 `/v1/chat/completions`（支持流式和非流式）、`/v1/responses` 和 `/v1/messages`。插件本身实现 Chat Completions，其余两种 API 格式由 Magpie 转接。

可继续的对话会复用 ACP 会话。可以用 `x-traecli-session` 请求头指定会话；未指定时，插件根据前两条消息生成会话 ID。

### 工具与权限

如果请求提供了工具，插件会通过当前会话中的 `agent` MCP 服务把它们交给 TRAE。使用 Chat Completions 时，MCP 工具调用以 `tool_calls` 返回。是否执行由发起请求的编程助手按自己的权限决定。助手随后用 `role: "tool"` 消息返回结果，插件再把结果送回等待中的 MCP 调用。

桥接层不声明 ACP 文件读写或终端能力，也会拒绝相应请求。收到 ACP 权限请求时，只有 CLI 标记为 MCP 工具调用且请求提供允许选项，插件才会自动批准；其余请求会被拒绝或取消。这只允许 MCP 调用转交给发起请求的助手，不会授予助手执行该工具的权限。

### 隐私与凭据

提示词和返回给模型的工具结果会通过官方 CLI 发给 TRAE。请只发送账号和所在组织允许共享的数据。每个登录账号都在 `<Magpie 配置目录>/trae-cli-provider/` 下使用独立的 CLI 主目录，不会使用你原有的 `~/.trae`；Windows 上也会使用单独的 `USERPROFILE`。宿主保存的登录状态可以恢复 CLI 凭据；在 Magpie 中，刷新后的凭据也会保存回账号。请把保存的登录状态及其备份视为凭据，不要分享授权链接、授权码或账号密钥。分享日志前请检查其中是否有敏感信息。

## 模型

插件列出 28 个基础模型和两个别名。`MiniMax-M4-Highspeed-Max` 和 `Kimi-K3.1-Pro-Highspeed-Max` 分别使用对应的基础模型，并将推理强度设为 CLI 的最高档 `high`。

| 系列 | 模型 ID |
| --- | --- |
| 豆包 | `Doubao-Seed-2.2-Turbo`（默认）、`Doubao-Seed-Evolving`、`Doubao-Seed-2.1-Pro-0915`、`Doubao-Seed-2.1-Turbo`、`Doubao-Seed-Code` |
| Coze | `Coze-2.2-Turbo` |
| Kimi | `Kimi-K3.2-Flash`、`Kimi-K3.1-Pro-Highspeed`、`Kimi-K3.1-Pro-Highspeed-Max`、`Kimi-K3.1-Pro`、`Kimi-K3`、`Kimi-K2.8-Preview` |
| GLM | `GLM-5.4`、`GLM-5.3-FlashX`、`GLM-5.3-Flash`、`GLM-5.3` |
| DeepSeek | `DeepSeek-V4.1-Flash-1214`、`DeepSeek-V4.1-Flash-1017`、`DeepSeek-V4.1-Flash`、`DeepSeek-V4-Pro` |
| MiniMax | `MiniMax-M4-Highspeed`、`MiniMax-M4-Highspeed-Max`、`MiniMax-M4`、`MiniMax-M3.1-Flash` |
| MiMo | `MiMo-V2.6-Pro`、`MiMo-V2.6-Flash` |
| Step | `Step-5`、`Step-5-Preview` |
| Qwen | `Qwen4-Max`、`Qwen3.8-Max` |

Magpie 默认列表不显示 Step 和 Qwen 的四个模型。可以直接使用它们的 ID，也可以在 Magpie 的模型设置中添加。每个账号能用哪些模型由 TRAE 决定。如果该账号的 CLI 不提供某个模型，桥接层会返回 `model_not_found`。

## 限制

- 冷启动时，CLI 可能要约 30 秒，建立会话还要约 15～20 秒。同一会话的后续轮次曾测得约 5～10 秒。这些是参考耗时，并非保证。
- CLI 每轮都会附带自己的系统提示词，约 1.6 万～1.7 万 token。TRAE 的内容安全规则仍然生效，适用时也包括企业策略。
- 是否发起工具调用由模型决定。此前的冒烟测试覆盖了 `DeepSeek-V4-Pro` 和 `MiniMax-M4-Highspeed` 的工具调用，不保证每次请求或每个模型都会调用工具。
- 每个登录账号使用一个活跃的 CLI 进程，最多同时处理四个请求，超出则排队。同一对话中的请求按顺序处理。

## 测试

以下离线测试不需要账号：

```sh
node --test test/bridge.test.mjs test/platform.test.mjs test/browser.test.mjs test/i18n.test.mjs test/unix.test.mjs test/accounts.test.mjs
```

Linux 测试使用模拟 CLI 验证 `script`。macOS CI 会安装并启动官方 CLI，检查企业与个人登录回调的监听和取消、初始化 ACP；不完成 SSO，也不调用模型。

在干净的 Windows 测试环境中，`node test/windows-smoke.mjs` 会下载官方 CLI，检查两种登录链接、回调监听、清理和 ACP 启动。托管的 Windows 流程还会检查浏览器复用。这些检查不会提交授权码，也不会调用模型。

手动集成脚本 `test/local.mjs` 和 `test/tools.mjs` 需要预先在插件的独立主目录中准备 CLI 登录状态，并能够访问 TRAE。可以用 `MODEL` 指定模型。

## 许可证

MIT。
