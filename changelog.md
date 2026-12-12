# Changelog

All notable changes to the **CodeLens Graph** extension will be documented in this file.

---

## [Unreleased]

### Added
- **`.cjs` files are indexed, and `.mjs` is now part of the default extension list.** CommonJS projects that use the `.cjs` extension now show their functions, imports and call links like `.js` files do, so those calls no longer disappear from the graph; `require('./lib/db')` finds `lib/db.cjs`, and `*.config.cjs` counts as a config file. `.mjs` was already parsed as JavaScript, but it was missing from the default `supportedExtensions`, so it was skipped unless you added it by hand (#47).

### Fixed
- **Call statements are no longer listed as methods in C#, C++, C, Ruby, PHP, Swift and Kotlin files.** An indented line like `  render();` or `  start()` is a call, but the fallback parser for those languages indexed it as a method, so the graph and the file's symbol list showed functions that don't exist. Method declarations are still found, including Ruby `def`, Swift `func` and Kotlin `fun` (#44).
- **Parameters with non-ASCII names are kept.** A function like `café(ñame: number)` no longer looks parameterless, and those parameters are no longer reported as undefined. Names using any script (e.g. `función`, `значение`) are recognized (#43).
- **Scanning no longer rewrites the dependency manifest when nothing changed.** Package names such as `JSONStream` and `axios` sort differently in the database and in JavaScript, so the index compared them out of order and rewrote the file on every scan (#32).
- **Regex searches with bounded repeats** like `\d{1,3}` work instead of falling back to plain-text search (#34, thanks @anubhavaanand in #55).
- **Text search treats `_` and `%` as ordinary characters.** Searching for `user_id` no longer also finds `userXid`, and `100%` no longer matches every line that contains `100` (#30, thanks @NartanNaik in #61).
- **The stats sidebar ignores commands it does not recognise.** A message whose command is not one of the sidebar's own buttons (for example `toString` or `constructor`) no longer runs anything in the extension; unknown commands are ignored as they were meant to be (#45).
- **Symbol search treats `_` and `%` as ordinary characters.** Searching for `get_user` no longer also finds `getXuser`, and `100%` no longer matches `100x` (#63).
- **Unchecking a selected folder spelled with a different letter case works on Windows.** With `includeFolders: ["Src"]`, unchecking `src` removes the folder instead of selecting its subfolders (#36).
- **Snippets stop at a one-line symbol's end.** A function or method that fits on one line no longer pulls the declarations that follow it into the snippet agents see (#25).

---

## [0.4.0] - 2026-11-07

### Fixed
- **CommonJS `require()` is understood as an import** (#8, thanks @Sebxxs004 in #9). `const { dbAll } = require('./db')`, `const db = require('./db')` and renamed forms like `const { dbAll: myDb } = require('./db')` no longer cause false "undefined" warnings on the functions that use them, calls link to the required file even when another file has a function with the same name, and CommonJS files now show which files they import. Nodes named after the pattern (`{ dbAll, dbGet }`) are gone.
- **Calls into npm packages and Node built-ins** are no longer linked to an unrelated workspace symbol that happens to share the name (e.g. `path.normalize()` or `fast-deep-equal`'s `equal()`). Packages count as external when installed in `node_modules` or declared in `package.json`; workspace packages (symlinked or `workspace:`/`file:`/`link:`) and path aliases such as `@/utils` still link into the workspace.
- **Import hints match the project's module system**: CommonJS files get `const { x } = require(…)` instead of an ES-module `import`. "Import as" paths are now relative to the workspace root (they were relative to the symbol's own folder), and `codelens_node` no longer suggests a JavaScript import for Java, Go, C# and other languages.
- **Arrow functions are now real symbols.** `const f = () => {}`, `const f = function () {}` and class fields like `handler = () => {}` were indexed as variables (or not at all), so the calls inside them were lost. They are now functions and methods with parameters, return types and call links, which adds a lot of call links in modern TypeScript and React code.
- **Fewer false "undefined" warnings**: default, rest and destructured parameters in JavaScript (`function f({ items }, ...rest)`) are recognized, and HTML tags in JSX (`<div>`) and standard globals (`Uint8Array`, `TextEncoder`, `setImmediate`, …) are no longer flagged. Missing components like `<Missing />` still are.
- **The MCP server could index a second workspace without its call graph.** Only the first parser in a process worked properly; later ones silently fell back to regex parsing, which finds no calls or parameters.
- **Importing a folder now links to its index file** (`require('./lib')` → `lib/index.js`, Python packages → `__init__.py`). Previously no link was created.
- **Calls through an aliased import keep their link** when the imported file is edited (`import { helper as h }`). Previously the link was lost until a full rebuild.
- **CodeLens no longer damages your files when updating its section**: front matter in `CLAUDE.md` and similar files is kept, a leftover CodeLens marker no longer causes the text after it to be deleted, and removing the CodeLens block from `.gitignore` no longer merges the lines around it.
- `codelens_clear_config` no longer recreates `.codelens` and starts re-indexing right after clearing it.
- **The graph panel no longer freezes VS Code on large repos.** It built its data with two queries per symbol and drew every symbol, which on a 100k-symbol monorepo blocked the extension host for minutes. It now loads in about a second, and above 1,000 symbols it shows the most connected ones with their neighbours. Search and the filter buttons still find any symbol in the index.

### Security
- `codelens_dependencies` no longer reads type definition files outside the workspace, which a pre-built index could point it at.
- Updated `@modelcontextprotocol/sdk`, `zod` and other dependencies; `npm audit` reports 0 known vulnerabilities in production dependencies.

### Changed
- **Agent MCP configs keep working across extension updates.** Configs ran the server from the versioned install folder (`…/pranaydas.codelens-graph-<version>/dist/mcp.js`), which the next update deletes, so agents configured outside the workspace (`~/.claude.json`, `~/.cursor/mcp.json`, Windsurf) silently lost CodeLens after every update. Generated configs now run a stable launcher, `~/.codelens/mcp.js`, that starts the newest CodeLens version installed in any editor (VS Code, Insiders, Cursor, Windsurf, Antigravity, …). On startup, existing configs that point at a versioned folder are switched to the launcher automatically; only that path changes, and configs pointing anywhere else (e.g. a development build) are left alone.
- **Existing indexes are re-parsed once after an update that changes parsing**, so fixes like the ones above apply to files that haven't changed since they were indexed. Previously those kept their old results until edited or rebuilt with **CodeLens: Force Rebuild Graph**.

---

## [0.3.1] - 2026-10-06

### Changed
- Release notes: the packaged changelog now includes the full 0.3.0 notes (per-workspace opt-in details and release date). No code changes from 0.3.0.

---

## [0.3.0] - 2026-10-06

### Added
- **Per-workspace opt-in**: the first time a folder is opened, CodeLens asks "Use CodeLens Graph in this workspace?" (after startup settles). Nothing is parsed, indexed or written before **Yes**; **No** keeps it off for that workspace only, without affecting other folders or other open windows. The choice is stored privately in VS Code's workspace state and can be changed from the sidebar or with **CodeLens: Turn On / Turn Off for This Workspace**. Workspaces that already have an index are treated as on. The standalone MCP server answers "off" for a turned-off workspace instead of indexing it (explicit "off" choices are mirrored to the per-user `~/.codelens/disabled-workspaces.json`, never into the project).
- **Choose which folders are indexed**: new **Indexed Folders** sidebar view (checkboxes, file counts) and **CodeLens: Select Indexed Folders…** picker, backed by the `codeLensGraph.includeFolders` setting in `.vscode/settings.json`. Files in the workspace root are always indexed; an explicitly selected folder is indexed even if its name is normally skipped. Changing the selection only parses added folders and drops removed ones.
- **Large-workspace guard**: a never-indexed workspace above `codeLensGraph.largeWorkspaceThreshold` (default 5000 files) waits for a folder selection instead of indexing everything.
- **Dependency manifest**: direct dependencies declared in workspace `package.json` files (version, entry points, type definitions, readme). `codelens_dependencies` lists exports on demand from type definitions, and `dependents` now returns the files that import a package.
- **Single agent-setup prompt** shown after the first index finishes; nothing outside `.codelens/` is written until you choose.
- **Commands**: `CodeLens: Select Indexed Folders…`, `CodeLens: Index Entire Workspace`, `CodeLens: Turn On for This Workspace`, `CodeLens: Turn Off for This Workspace`.

### Changed
- **Non-blocking startup**: activation returns immediately; indexing starts after the workspace is turned on and trusted and VS Code has settled, and never waits on user input.
- The global active-workspace registry only lists windows where CodeLens is turned on.
- **Responsiveness**: scans, file-change batches and relationship resolution yield to the extension host; file events are batched (one resolve and one save per batch); an unchanged startup rescan skips the resolve and the save. Worst extension-host freeze on a 1,180-file workspace: first index 61 s → under 1 s, 100-file change 390 s → 0.25 s.
- **Compact storage**: integer keys and workspace-relative paths (≈5× smaller DB, ≈7× faster saves). Indexes from older versions are rebuilt automatically once.
- **No node_modules indexing**: dependencies come from the manifest instead of walking and parsing `node_modules`.
- Generated agent rule files no longer embed live symbol counts and are only rewritten when their content changes; the index is ignored via `.codelens/.gitignore` instead of editing the root `.gitignore`.
- `packages/` folders (JS monorepos) are no longer skipped.
- The standalone MCP server honors `includeFolders` and the large-workspace threshold, and does not index a workspace that VS Code has open.

### Fixed
- **Ghost and duplicate nodes** after deleting, moving or renaming a folder (folder-level watcher events were never received).
- `**` glob patterns in `excludePatterns` and file filters never matched.
- The extension adopted DB files written by other processes (e.g. an MCP server from another CodeLens version).
- The stats panel buttons were blocked by its content security policy; graph panel "Build Graph Now" button did nothing.
- The "Symbol Explorer" view had no data provider (replaced by Indexed Folders).

### Security
- MCP `workspace` overrides are limited to known CodeLens workspaces; `codelens_clear_config` can no longer delete files elsewhere.
- File reads for snippets and text search are confined to the workspace (symlink-aware).
- Backtracking-prone search regexes fall back to literal search.
- Webview data is escaped, D3 is bundled locally, and both webviews use a nonce-based content security policy.
- Production dependencies: 0 known vulnerabilities (`npm audit`).

### Removed
- `codeLensGraph.indexDependencySymbols` setting.

---

## [0.2.4] - 2026-07-10

### Added
- **Dependency Symbols Configuration Option**: Added `codeLensGraph.indexDependencySymbols` setting to allow users to toggle indexing of internal symbols (classes, methods, functions, variables) from dependencies in `node_modules`. Disabling this reduces SQLite database size and scanner memory overhead on large codebases.

### Changed
- **Optimized Text Search Index**: Refactored the line-by-line text index storage inside `graphDB.ts` from a flat `text_index` table to a relational `files` and `file_lines` schema, reducing duplication.
- **Improved Undefined References Filtering**: Optimized `getNodesWithUndefinedRefs` to filter out references that are already defined as symbols within the workspace.

### Fixed
- **VS Code Watcher Auto-reinit Fix**: Reset `this.db = undefined` inside the `close()` method in `graphDB.ts` to ensure that `isInitialized()` returns `false` after database closure. This prevents the VS Code file watcher or sidebar from automatically re-initializing the database and recreating the `.codelens` folder/files on subsequent file events.
- **Robust Configuration Reset (`clearConfig`)**:
  - Automatically removes the `.codelens/` ignore section from `.gitignore` on reset.
  - Replaced hardcoded file unlinking fallback with a dynamic directory scanner (`fs.readdirSync`), ensuring transient SQLite files are fully cleaned up.
  - Recursively removes empty parent directories (`.codelens`, `.agents`, `.cursor/rules`, etc.) when empty.

---

## [0.2.3] - 2026-07-04

### Added
- **Multi-Token Search Support**: Added pipe-delimited (`|`) search parsing to `codelens_search` (dynamic SQLite LIKE query OR groups with priority ordering).
- **Unified Glob Matching**: Integrated a unified glob matcher (`matchPathFilter`) for consistent exclusions across background scanning, text indexing, and extension watcher.

### Changed
- **Context Bloat Prevention**: Capped output size for `codelens_files` (max 30), `codelens_relations` (max 30), `codelens_impact` (max 50), `codelens_dependencies` types (max 10), and prompt-injected workspace files (max 15) to prevent context bloating.
- **Node Format Cleanup**: Removed verbose `[undef:...]` list tags from `fmtNode` signature representations to keep agent context clean.

### Fixed
- **Watcher Exclusions**: Fixed VS Code watcher exclusions to correctly ignore compiler output directories (`out/`, `output/`) and respect user-configured `excludePatterns`.
- **MCP Suggestions**: Fixed `codelens_node` callers/callees tool recommendations to suggest `codelens_relations` instead of non-existent legacy endpoints.

---

## [0.2.2] - 2026-07-01

### Added
- **Two-Phase Database Scanning**: Graph building now scans workspace files first (excluding `node_modules`), rendering the UI immediately, then parses dependencies in the background.
- **Pre-scan IDE Configuration Onboarding**: Prompts for and generates IDE configurations before scanning begins.
- **Manual Configuration & Reset Actions**: Added "Add Configuration to IDE" and "Clear Configuration Files" buttons in the side panel Actions section.
- **Active Webview Loader**: The Graph Panel now listens to scanning status and displays a spinner during graph generation.

---

## [0.2.1] - 2026-06-29

### Added
- **Asynchronous DB Initialization**: Defer database loading and sql.js WASM compilation to background promises, reducing extension host activation block to under 30ms.
- **DB Access Guards**: Integrated `ensureInit()` awaiters across all commands, watchers, and views to handle lazy database loading safely.
- **WASM Lazy Loading**: Moved the heavy `sql.js` require block to only load when the database is first initialized, reducing bundle load latency.
- **Database Corruption Recovery**: Added try-catch fallbacks to reload and initialization code; if the database file gets corrupted on disk, it falls back to a clean DB instead of crashing.
- **Keyword Guards for Regex Fallback**: Implemented a negative lookahead guard (`(?!(?:if|for|while|switch|catch...)\b)`) in the fallback parser method regex to prevent control flow statements from being matched as symbols.
- **Command Error Handlers**: Wrapped user-facing commands (`manualBuild`, `showContextPreview`, `searchSymbol`) in try-catch wrappers to display friendly VS Code error alerts on failure.
- **Text Indexing & Fuzzy Search**: Implemented a lightweight line-based fuzzy text index and search (`codelens_text_search` MCP tool) to find comments, string literals, and arbitrary text mentions.
- **Unified Call Relations Tool**: Combined callers and callees queries into a single, unified `codelens_relations` tool supporting custom direction queries.
- **In-Memory Version Tracking**: Replaced slow disk file stat checks with instant, zero-I/O in-memory version increments to detect graph mutations.
- **Live UI Syncing**: Wired a unified `refreshAll` callback into all file system watchers and scanner events to refresh both the sidebar stats and the graph explorer UI synchronously.
- **Custom Markdown Visibility**: Treated non-generated workspace `.md` files as configuration paths to make them easily discoverable in agent configuration queries.

### Removed
- **Redundant Startup DB Write**: Removed the slow, redundant `this.persist()` write from database startup sequence.

---

## [0.2.0] - 2026-06-27

### Added
- **Dependency & Config Indexing**: CodeLens Graph now indexes generic configuration files (e.g. `package.json`, `tsconfig.json`, `.yml`, `.md`) and selectively indexes third-party dependencies from `node_modules` (entry point `.d.ts` type definitions, `package.json`, `README.md`). Capped at depth 3 inside dependencies to avoid recursive scanner bloat.
- **`codelens_dependencies` MCP Tool**: A new MCP tool allowing AI agents to query third-party packages, configuration files, package exports, and package types, as well as finding which files in the workspace import or depend on them.
- **`short` and `deep` Context Modes**:
  - `short` (default): Returns the file map and symbol signatures, keeping context retrieval extremely token-efficient.
  - `deep`: Includes inline code snippets for resolved symbols, allowing agents to read necessary code details without accessing the file system file-by-file.
- **New Dependency Edges**: Integrated `depends-on` and `peer-dependency` edge types in the graph DB to represent package dependencies and relationships.
- **D3 Webview UI Filters & Styling**:
  - Added a filter tab for "Configs".
  - Implemented specific edge rendering and arrow styling for `depends_on` and `peer_dependency` relationships.
  - Pre-warmed graph simulation layout (up to 90 ticks) for larger codebases (200+ nodes) to prevent initial webview loading lag.

### Changed
- **Completely Excluded `node_modules` from Graph Panel**: Excluded all `node_modules` files and symbols from entering the D3 webview payload, and removed the "Node Modules" filter button from the UI toolbar. Dependencies remain fully accessible to AI agents via the MCP tools (like `codelens_dependencies` or `scope: "deps"`).
- **MCP Rules Protocol**: Updated default agent instruction rules in `skillGenerator.ts` (Rules 1, 2, 3, and 6) to guide agents on utilizing `mode: "deep"` and query dependencies via `codelens_dependencies` or `scope: "deps"`.
- **Changed Files Filtering**: Optimized the background post-agent-run scanning (`backgroundScanner.ts`) to filter changed files against user and system exclusion patterns before updating the database.
- **Ignore AST Keywords**: The regex parser fallback now ignores common programming language keywords (e.g., `if`, `for`, `class`, `import`) to prevent symbol naming noise.

### Fixed
- Fixed VS Code FileSystemWatcher delete callback logic to return early for paths matching fast exclusion patterns, avoiding unnecessary database deletion attempts.
- Updated file finding patterns on background changed files detection to correctly ignore large folders like `node_modules`, `dist`, and `build`.

---

## [0.1.0] - 2026-06-26

### Added
- Initial release of CodeLens Graph extension.
- Background indexing using Tree-sitter WASM grammars and SQLite WASM database (`sql.js`).
- 9 MCP Tools (triage, search, context, callers, callees, impact, node, files, status).
- Sidebar Stats view and interactive D3 force-directed graph webview.
- Automatic AI assistant skill file generator for Claude, Cursor, Antigravity, Windsurf, and Copilot.
