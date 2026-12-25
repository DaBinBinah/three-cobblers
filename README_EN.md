<div align="center">
  <img src="./assets/logo.svg" width="72" height="72" alt="Three Cobblers" />
  <h1>Three Cobblers · 三个臭皮匠</h1>
  <p><strong>The expensive AI is the boss. The cheaper AIs are the staff.</strong></p>
  <p><a href="./README.md">简体中文</a> · <a href="./README_EN.md"><strong>English</strong></a></p>
</div>

The smartest AI is usually the most expensive one. Three Cobblers lets it do only what it is best at: planning the work and checking the result. The hands-on work goes to cheaper AI CLIs on your own computer. You look at the result in a plain-language console and click accept, send back, or restore.

The name comes from a Chinese saying: three humble cobblers together match one mastermind. The console interface is in Chinese for now.

<p align="center"><img src="./assets/console.png" width="920" alt="The console: questions waiting for you, a before/after comparison, and the status of each AI" /></p>
<p align="center"><sub>Demo data</sub></p>

## Who does what

| | Default | Job |
| --- | --- | --- |
| Brain | Claude (Claude Code) | Splits the work, writes briefs, checks every batch |
| Visuals | Gemini (`agy`) | Page design, images, animation |
| Legwork | DeepSeek (`dsh`) | Code, tests, data cleaning, first drafts |
| You | You | Say what you want, look at the result, decide |

Every seat can be swapped. Brains: Claude Code, Antigravity, Cursor, any MCP client, or ChatGPT / Gemini on the web. Workers: `agy`, `dsh`, `codex`, `claude`, `pi`, `opencode`, `gemini`, or any ACP agent.

## Install

You need Node.js 20+ (24.22.3+ for `dsh`), Git, one brain, and at least one worker.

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
- **Web access is off by default**. When you turn it on, it needs a key and is limited to the folder you pick.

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

Tested on macOS (Node 24): the 37-section self-test and 18 flow and gateway tests. Tested on Linux: the 37-section self-test, end-to-end flow tests, web gateway security tests, and the real `dsh` program against a fake model. `agy` was only tested against a stand-in that follows its published protocol, not with a real account. Windows has only the GitHub Actions workflow, which runs the tests on all three systems; it has not been tried on a real PC.

```bash
npm test
npm run self-test
```

## License

MIT. Copyright notices are in [LICENSE](./LICENSE). See [CHANGELOG.md](./CHANGELOG.md) for release notes.
