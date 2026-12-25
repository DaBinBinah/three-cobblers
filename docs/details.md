# 详细说明

[← 回到首页](../README.md)

## 为什么放心

| 担心什么 | 怎么处理 |
| --- | --- |
| 做坏了怎么办 | 每次派活前后自动存档，一键换回旧版，换错了还能撤销。不碰你自己的 git |
| 它骗我说做完了 | 指挥给的检查命令由工具自己跑，不过就不算完成。一个文件都没改也会指出来 |
| 两个 AI 改乱了 | 同一个文件夹同时只让一个改，后来的排队 |
| 偷偷提交、发布 | 默认拦住干活的 AI 用 git 提交和推送 |
| 动了别的文件 | 默认限制在项目文件夹。这一点靠各家 AI 自己的权限系统来执行，强弱不一样，见[权限](#权限) |
| 数据会不会外传 | 记录都在你电脑的 `~/.three-cobblers`，没有统计，没有服务器。派给哪家 AI 的内容，会发给那家 AI |

存档不包含被 `.gitignore` 忽略的文件，例如 `node_modules` 和 `.env`。文件夹里嵌套的其他 git 仓库也不包含，遇到会提示。

## 工作原理

```mermaid
flowchart LR
  You["你<br/>控制台里拍板"]
  Brain["指挥<br/>Claude Code · Antigravity · Cursor · 网页版 AI"]
  Core["三个臭皮匠（MCP）<br/>分工 · 排队 · 存档 · 验收 · 记账"]
  W["干活的 AI<br/>agy · dsh · codex · claude · pi · opencode · gemini · ACP"]
  Repo["项目文件夹"]
  Brain -->|"cli_worker_run"| Core
  Core -->|"任务书"| W
  W <-->|"读写、跑测试"| Repo
  W -.->|"[ASK_MAIN] 有问题<br/>[ESCALATE_TO_MAIN] 搞不定"| Brain
  Core -->|"成品卡片、问题"| You
  You -->|"通过 / 退回 / 换回旧版"| Core
```

- **没有第三方依赖**：纯 Node.js，没有 `node_modules`。
- **同一批活用同一个会话**：退回时带着原来的 `sessionId`，它记得上下文，还能用上缓存价。中途换引擎，前面积累的缓存就全没了。
- **断线自动接着做**：遇到 502、503、连接重置会用原会话续跑；401、402、403、404 这类重试也没用的错误，直接报告。
- **老项目用旧版 Node 也不冲突**：终端停在 Node 10 也能启动，会自动找到本机的新版本来跑。

## 支持的 AI

| 引擎 | 调用方式 | 说明 |
| --- | --- | --- |
| Antigravity CLI `agy` | `agy --output-format stream-json` | 画面默认。建议 1.6.2 以上，更早的版本有卡住的报告 |
| DeepSeek Harness `dsh` | `dsh --profile headless --json` | 代码默认。支持思考档位和换模型 |
| Codex `codex` | `codex exec --json` | 自带沙箱 |
| Claude Code `claude` | `claude -p --output-format stream-json` | 也支持第三方网关 |
| Pi `pi` | `pi -p --mode json` | 轻、启动快 |
| OpenCode `opencode` | `opencode run --format json` | 不支持强制只读 |
| Gemini CLI `gemini` | `gemini --output-format stream-json` | 没装 `agy` 时，画面活自动用它 |
| ACP | JSON-RPC over stdio | `kimi`、`qwen`、`codebuddy`、`hermes`、`grok`，或自定义命令 |

## 权限

| 档位 | 能做什么 | `agy` 对应 |
| --- | --- | --- |
| `read-only` | 只看不改 | `--mode plan` |
| `workspace-write`（默认） | 改项目文件夹 | `--mode auto`，拿不准的操作它会自己拒绝 |
| `full-access` | 改整台电脑 | `--dangerously-skip-permissions` |

Gemini 总说权限不够时，可以在控制台“分工设置”里放宽。放宽后它相当于 `full-access`，不再限制在项目文件夹里。

`cmd::` 自定义命令和 `verify` 命令会直接在你电脑上运行，权限和你本人一样。

## 给指挥用的工具（MCP）

| 工具 | 做什么 |
| --- | --- |
| `cli_worker_run` | 派活、返工、等结果。常用参数：`cwd` `prompt` `role` `tier`（look / heavy / fast）`verify` `permission` `sessionId` |
| `cli_workspace_diff` | 看改了什么，包括新建的文件 |
| `cobblers_plan` | 登记项目名、目标、批次 |
| `cobblers_review` | 把成品做成一张卡片，请用户拍板 |
| `cobblers_ask` | 请用户拿主意 |
| `cobblers_dashboard` | 打开控制台 |
| `cli_list_engines` | 装了哪些 AI、现在的分工、用量 |
| `cli_worker_stop` | 停下 |
| `cli_sync_dsh_config` | 改分工和模型 |

给 Cursor 或其他支持 MCP 的软件用，把路径换成实际位置：

```json
{
  "mcpServers": {
    "three-cobblers": {
      "command": "node",
      "args": ["/你的路径/three-cobblers/scripts/cli-bridge-mcp.mjs"]
    }
  }
}
```

## 给网页版 AI 用

想用 ChatGPT、Gemini 网页版当指挥，直接用网页会员额度：

1. 装浏览器扩展 [MCP-SuperAssistant-G](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/releases/latest)（针对中文网页改进过），或者商店原版 MCP SuperAssistant。这两个都是别人的项目，装之前自己看一下。
2. 控制台最下面“给网页版 AI 用”，选文件夹，点“打开”。
3. 把那行地址填进扩展。**地址里有钥匙，别发给别人。**
4. 在“完整数据面板”点“指令”，复制协作指令，发给网页版 AI。

网页版只能碰你选的文件夹，不能改设置，也拿不到整台电脑的权限。用完点“关闭”。第一次打开要联网下载一个官方文件服务，版本已固定。

## 命令行

```bash
cobblers                      # 打开控制台
cobblers engines              # 装了哪些 AI
cobblers run --cwd ./我的项目 --tier heavy --prompt "补上登录页的测试" --verify "npm test"
cobblers review --cwd ./我的项目  # 让另一个模型只读审查改动
cobblers diff --cwd ./我的项目
cobblers web --workspace ./我的项目
```

## 能省多少

看项目，也看你怎么用，没法打包票。有一份实际记录供参考：用早期流程做过一个火锅网页，日志记录 Claude 用了 3319 万 Token，Gemini 用了 2.29 亿，Claude 约占 13%。没有做“全让 Claude 写”的对照，所以只能说明活确实派出去了，不能证明省了多少钱。过程和教训见 [案例](../skills/three-cobblers/references/case-hotpot.md)。

最管用的省法是**对话要短**：每一批开新会话，用一页交接说明接手。

## 测试情况

| 测了什么 | 结果 |
| --- | --- |
| Linux 上的自检（37 项）、流程测试、网页接口安全测试 | 通过 |
| 真的 `dsh` 程序接假模型：写代码、提问、断线、停止、排队、拦提交 | 通过 |
| 控制台每个按钮，在真浏览器里点过 | 通过 |
| `agy` | 只用按官方协议写的假程序测过，**没有用真账号跑过** |
| macOS（Node 24）上的自检（37 项）、流程和网页接口测试（18 项） | 通过 |
| Windows | 只靠 GitHub 自动测试，**没有在真电脑上试过** |

自己跑一遍：

```bash
npm test
npm run self-test
```

## 遇到问题

- **控制台说要重新登录**：运行 `cobblers`，它会给一个新链接。
- **DeepSeek 说没配置模型**：先运行 `dsh web` 配好，再到“完整数据面板”点“同步”。
- **agy 没反应**：先单独运行 `agy`，确认已经登录，再运行 `agy --version` 看版本。
- **额度显示“查不到”**：只有 `agy` 能在本机查额度，其他的要去官网看。
- **想全部删掉**：在 Claude Code 里运行 `/plugin uninstall three-cobblers@three-cobblers`，再删掉 `~/.gemini/config/plugins/three-cobblers`、`~/.three-cobblers`，以及 `cobblers` 命令文件（安装时显示过位置）。
