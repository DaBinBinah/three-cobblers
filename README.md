<div align="center">
  <img src="./assets/logo.svg" width="72" height="72" alt="三个臭皮匠" />
  <h1>三个臭皮匠 · Three Cobblers</h1>
  <p><strong>贵的 AI 当老板，便宜的 AI 当员工。</strong></p>
  <p><strong>简体中文</strong> · <a href="./README_EN.md">English</a></p>
</div>

最聪明的 AI 往往最贵，让它一行行写代码太浪费。

所以分工：**贵的只管想和检查，便宜的动手干活，最后你来拍板。** 这个项目把这套流程做成了一个工具，装上就能用。

<p align="center"><img src="./assets/console.png" width="820" alt="控制台：左边是等你回答的问题，右边是成品的前后对比，下面是三个 AI 的状态" /></p>
<p align="center"><sub>截图里是演示数据</sub></p>

## 谁干什么

| | 默认是谁 | 做什么 |
| --- | --- | --- |
| 老板 | Claude | 拆任务、写任务书、检查，不合格就退回 |
| 员工 | Gemini（`agy`） | 网页外观、配图、动画 |
| 员工 | DeepSeek（`dsh`） | 写代码、跑测试、整理数据 |
| 你 | 你 | 说要什么，看成品，拍板 |

每个位置都能换人，例如换成 Codex、Cursor、Kimi、Qwen。

## 工作流

```mermaid
flowchart LR
  A["你<br/>说要什么"] --> B["老板<br/>拆任务"] --> C["员工<br/>动手做"] --> D["老板<br/>检查"] --> E["你<br/>拍板"]
  D -.->|不合格| C
  E -.->|退回| C
```

- 先做一小块样品，你点头了再做下一批。
- 每次动手前自动存档，做坏了能一键换回旧版。
- 测试由工具自己跑，员工说“做完了”不算数。

## 装起来

先装好 [Node.js](https://nodejs.org) 20 以上、[Git](https://git-scm.com)、Claude Code，再至少装一个员工：

| | macOS / Linux | Windows（PowerShell） | 装完 |
| --- | --- | --- | --- |
| Gemini | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | `irm https://antigravity.google/cli/install.ps1 \| iex` | 运行一次 `agy`，登录 |
| DeepSeek（要 Node 24.22.3 以上） | `npm install -g @deepseek-ai/dsh` | 同左 | 运行 `dsh web`，配好模型 |

然后装三个臭皮匠：

```bash
git clone https://github.com/DaBinBinah/three-cobblers.git
cd three-cobblers
bash ./install.sh
```

Windows 把最后一行换成：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

## 怎么用

重新打开 Claude Code，直接说：

> 用三个臭皮匠帮我做一个活动报名页，手机上也能用。先做一小块样品给我看。

想看进度、拍板，运行 `cobblers` 打开控制台。

## 先知道这几点

- 这是 1.0 版。Gemini（`agy`）这条线只用模拟程序测过，**还没用真账号跑过**。
- 能省多少看项目，没法打包票。
- 没有统计，也没有我们的服务器。但派给哪家 AI 的内容，会发给那家 AI。

权限、命令行、支持的 AI、网页版接入、测试情况和常见问题，见 [详细说明](./docs/details.md)。

## 许可证

[MIT](./LICENSE) · [更新日志](./CHANGELOG.md)
