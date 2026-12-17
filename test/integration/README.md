# Integration tests for the extension (proposal for #48)

`src/extension.ts` has no automated coverage: activation, the opt-in prompt, Turn On/Off,
the file/folder watchers, the MCP launcher and agent-config migration were checked by hand
in isolated VS Code windows. `test/ui/_vscode.ts` stubs the `vscode` module for the views,
so it never runs `activate`, never touches a real `workspaceState`, and never executes a
command through the real registry.

**This folder is a proposal, not a harness.** Nothing here runs today, and adding the
runner is a dependency + CI decision for a maintainer (CONTRIBUTING: "talk to a
maintainer first if you need one").

## What the repo has now

- `npm test` — Node's test runner through `ts-node`, `node:test` + `node:assert/strict`:
  811 tests, 146 suites, 765 pass, 42 `todo` (known bugs, failing on purpose), 4 skipped.
- CI (`.github/workflows/ci.yml`) runs `npx tsc --noEmit` and `npm test` on Ubuntu, Windows
  and macOS. No display, no VS Code download, no extension host.
- No `@vscode/test-electron`, `@vscode/test-cli`, `test/runTest.ts` or `vscode-test` script.
  `.gitignore` and `tsconfig.json` already exclude `.vscode-test/`.

## Runner

`@vscode/test-electron` plus a launcher (`test/integration/runTest.ts`) and an
extension-host entry (`test/integration/suite/index.ts`) that runs the existing `node:test`
files with `run()` from `node:test` and exits non-zero on failure. That is ~60 lines of
glue and keeps one runner and one assertion library across the repo.

The alternative is `@vscode/test-cli` with a `.vscode-test.mjs`; it is less glue but brings
Mocha in as a second runner and a second assertion style. Both end up on
`@vscode/test-electron` underneath.

What the harness needs:

- **A VS Code build.** Pin `1.95.0`, the `engines` floor, so the API under test is what
  users can install. Downloaded on first run (~120 MB) into `.vscode-test/`.
- **Isolated state.** `--user-data-dir` and `--extensions-dir` under a temp directory,
  `--disable-extensions` so only the development extension loads, and
  `--disable-workspace-trust` so the trust path is deterministic.
- **A fake home.** Point `HOME`/`USERPROFILE` at a temp directory for the child process:
  activation writes `~/.codelens/active-workspaces.json` when a workspace is registered.
  `refreshMcpLauncher` is a no-op in development mode (`extensionMode`).
- **A fixture workspace** (`test/integration/fixture/`, a few TypeScript files). With no
  folder open, `startup()` returns at its first line and nothing else happens.
- **A display.** Windows and macOS use the desktop session; Linux CI needs `xvfb-run -a`
  and `--no-sandbox`. One new job, separate from `test`, which must stay display-free and
  fast on all three operating systems.
- **Polling, not sleeping.** Activation is `onStartupFinished` and returns before indexing
  (`void startup(context)`), the prompt waits `STARTUP_SETTLE_MS` (4 s) plus window focus,
  and indexing runs in the background. Every assertion needs a deadline (20 s), and the
  job timeout has to cover a cold extension-host boot.

## The three cases worth pinning

### 1. Activation registers every contributed command and does not block

- Every id in `package.json` → `contributes.commands` resolves in
  `vscode.commands.getCommands(true)`. This catches a throw halfway through `activate`,
  which today leaves a half-registered extension and no failing test.
- `codelens-graph.showGraph` completes within a couple of seconds during the first seconds
  after activation, while the settle timer is still pending: the window stays responsive
  instead of waiting on the scan.
- Second launch with no folder open: activation does not throw and the commands are still
  registered. `workspaceFolders?.[0].uri.fsPath` (extension.ts:71, 106, 864, 906) is the
  shape that breaks when `activate` grows a line that assumes a folder.

### 2. The opt-in state machine

Fresh fixture workspace, nothing in `workspaceState`:

- Before any choice: `codelens.workspaceEnabled` is `false` and no
  `.codelens/codelens-graph.db` appears. Off means nothing is read, parsed or written.
- `codelens-graph.enableWorkspace`: the context key flips to `true`,
  `.codelens/codelens-graph.db` is created, and the stats provider posts a non-zero symbol
  count once indexing settles.
- `codelens-graph.disableWorkspace`: the key flips back to `false` and the DB file stops
  changing.

The prompt text itself (`showInformationMessage`, extension.ts:888) is not observable from
inside the extension host without patching `vscode.window`. Leave that to manual QA, or add
a deliberate one-line seam when this becomes a harness.

### 3. The stats sidebar command map reaches the real registry

- Focus `codelens-graph.statsView` so `StatsViewProvider` resolves, then `executeCommand`
  every id in the provider's map (statsView.ts:37-48). `_vscode.ts` accepts any id, so only
  the real registry catches a map entry that is no longer contributed.
- `codelens-graph.showGraph` leaves a webview tab named `CodeLens Graph` in
  `vscode.window.tabGroups`, which exercises the panel path end to end.

Not pinnable headlessly: the activity-bar icon, webview rendering (the d3 canvas), the
order of the notifications, and Marketplace install. Those stay manual.

## When this becomes a harness

```bash
npm run test:integration   # new script: node ./test/integration/runTest.ts
xvfb-run -a npm run test:integration   # Linux CI
```

Unrelated to this issue, noticed while reading: `codelens-graph.viewMcpUsage`
(extension.ts:282) is registered but not contributed in `package.json` and referenced
nowhere else, so it has no menu entry and no caller of its own.
