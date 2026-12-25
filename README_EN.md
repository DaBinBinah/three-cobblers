<div align="center">
  <img src="./assets/logo.svg" width="72" height="72" alt="Three Cobblers" />
  <h1>Three Cobblers · 三个臭皮匠</h1>
  <p><strong>The expensive AI is the boss. The cheaper AIs are the staff.</strong></p>
  <p><a href="./README.md">简体中文</a> · <a href="./README_EN.md"><strong>English</strong></a></p>
</div>

The smartest AI is usually the most expensive one. Three Cobblers lets it do only what it is best at: planning, the hardest parts, and checking the result. Most of the hands-on work goes to a cheaper AI on your own computer. You look at the result in a plain-language console and click accept, send back, or restore.

The name comes from a Chinese saying: three humble cobblers together match one mastermind. The console interface is in Chinese for now.

<p align="center"><img src="./assets/console.png" width="920" alt="The console: questions waiting for you, a before/after comparison, and the status of each AI" /></p>
<p align="center"><sub>Demo data</sub></p>

## Who does what

| | Who it can be | Job |
| --- | --- | --- |
| Boss | Claude (default) or Antigravity | Splits the work, does the hardest parts, checks every batch |
| Worker | Google AI (`agy`), or DeepSeek, Hunyuan Hy4 and others through `dsh` | Does most of the work |
| You | You | Say what you want, look at the result, decide |

You pick the boss and the worker for each project when it starts, and can change them later. If the worker cannot generate images, image jobs go to Google AI.

## Install

You need Node.js 20+ (24.22.3+ for `dsh`), Git, one boss, and at least one worker.

```bash
git clone https://github.com/DaBinBinah/three-cobblers.git
cd three-cobblers
# macOS / Linux
bash ./install.sh
```
```powershell
# Windows
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

The installer adds the plugin to Claude Code and Antigravity, installs a `cobblers` command, and lists what is still missing. No admin rights, no `npm install`.

Run `cobblers` to open the console. Then tell Claude Code: "Use three-cobblers to build a sign-up page. Show me a small sample first."

## What it adds

- **Checkpoints**: a snapshot before and after every job. Restore with one click, and undo the restore. Your own git history is untouched.
- **Real acceptance**: the tool runs your `verify` command itself. The worker saying "done" does not count.
- **Project lock**: only one AI edits a folder at a time. Later jobs queue.
- **No commits by workers** by default.
- **Human in the loop**: `cobblers_plan`, `cobblers_review`, and `cobblers_ask` put progress, before/after cards, and questions in the console.

## MCP config for other clients

```json
{
  "mcpServers": {
    "three-cobblers": {
      "command": "node",
      "args": ["/your/path/three-cobblers/scripts/cli-bridge-mcp.mjs"]
    }
  }
}
```

## Test status

Tested on macOS (Node 24): the 26-part self-test, 20 flow and tool tests, and the main console buttons in a real browser. Google AI (`agy`) ran one small job with a real account: dispatch, automatic check, and rework. No full project has been run end to end yet. DeepSeek (`dsh`) was tested with its real program against a fake model in 1.0, and has not been retested since the 1.1 rewrite. Hunyuan Hy4 and other models through `dsh` are untested. Linux and Windows are covered only by the GitHub Actions workflow.

```bash
npm test
npm run self-test
```

## License

MIT. Copyright notices are in [LICENSE](./LICENSE). See [CHANGELOG.md](./CHANGELOG.md) for release notes.
