# Changelog

## 0.19.0

### Added

- Quota-balanced routing: besides the kind of work, its difficulty and your profile, each model is scored by the room its plan has left in its tightest window (5h, week or month): plenty (60% or more), some (25 to 59%) or tight (under 25%). A plan with plenty gains points and one below 50% loses them, so an idle Codex or Gemini goes ahead of a free model and of Claude. Quota left at its reset is lost, so plans are used evenly, and a free model wins when the plans run low.
- The newest version of each model line goes ahead of older ones that are still listed.
- Running agents cost their provider points, so parallel parts spread over several providers.
- `delegate` without `provider` lets Orchestra choose. A provider you name always wins; to name a model, name its provider too.

### Changed

- In the Claude Code mod, Claude's own 5h and weekly limits count in routing. Small tasks stay in the chat, except when its own plan is tight.

### Fixed

- Most Gemini models were classed as small because `mini` matched inside "gemini", so they rarely got medium work.
- Codex readings from its session log count up to 6 hours old instead of 30 minutes.

## 0.18.0

### Added

- Several accounts per provider (Codex, Claude, Copilot, Kimi, Antigravity). Each one has its own sign-in, models, quota and limits. `node orchestra.mjs account add|use|remove|list`, an account picker in the web panel, and `account` in `delegate`, `chat` and `route`. Orchestra does not change accounts by itself when one runs out.
- `handoff`: continue in one agent what you started in another (Codex, Antigravity, Claude Code), with a checkpoint or the last session's requests, answers, changed files and git state. At most 6 KB, secrets removed, no model call.
- A delegated task that runs out of quota can continue on another provider with what the first one had done.
- `timeoutMinutes` (1 to 240, default 30) for portable runs.

### Changed

- New panel in the web, the terminal and the MCP reply: the same order and words in the three, in English and Spanish. `panel --watch` redraws without flicker.
- MCP replies cost less: `panel` is short Markdown of at most 2 KB instead of 28 KB of JSON, and `doctor` lists ids only.
- The skill went from 8 KB to 4.5 KB.
- `install-orchestra.sh` without a project registers Orchestra for every folder in Antigravity, Copilot, OpenCode, Junie and Kimi too, as it did in Codex.
- The `personal` profile follows the newest listed model of each line instead of fixed ids.

### Fixed

- The Claude Code mod and the MCP server now share file claims and notes on disk. Claude Code refuses an edit to a file another host holds, and the other way round. External CLIs still edit outside the guard; their files are claimed for them.
- Several MCP servers in one folder no longer lose each other's notes, groups, settings or claims.
- Relative paths given to `delegate` are guarded too.
- A malformed request no longer ends the web and MCP process.
- Files claimed while a run was editing are released when it ends.
- A chat keeps its account, and a second message works on models without effort levels.
- The replacement for a refused model respects the profile and the billing rules.
- Outcomes and feedback after a fallback count for the model that did the work.
- An Antigravity run stopped by a denied tool is reported as failed, with the reason.

## 0.17.0

### Fixed

- Junie, Gemini CLI and Qwen Code now enter the Claude Code catalog; before, their loaders were never called.
- Junie: the final answer is read from `result` and tokens from `llmUsage`; `custom:<profile>` model IDs are kept. A Lite-only refusal blocks every listed model except `junie-lite` and retries there.
- Qwen Code output is parsed as Claude-style stream-json. Gemini CLI write runs pass `--approval-mode auto_edit`.
- AGY models without an effort suffix take `--effort` again. Codex `exec resume` keeps the sandbox and fast tier.
- Refusal parsing is shared by the mod and the portable runtime (`runtime/text.ts`), so both recognize the same refusals.
- File claims: a dead run's claim goes to exactly one taker, claim keys ignore case on macOS and Windows, and a stale claim is no longer deleted by a read.
- Portable runtime: concurrency slots are reserved before launch, a run ends when its CLI exits even if a child keeps stdout open, queued runs of a dead host show as interrupted, a missing config file no longer stops the server, a probe clears only its model's block, and output is capped while it streams.
- MCP server answers JSON-RPC batches with `-32600` instead of hanging the client.
- Installing the Codex SessionStart hook for one project keeps the hooks of other projects.
- Routing lists only the newest open Codex model per line, rejects an unusable reviewer before the task runs, and names models skipped for their tier.

### Added

- Codex CLI registra un hook de inicio para activar Orchestra al abrir o reanudar una sesión.
- Portable Orchestra CLI and MCP server with a shared terminal panel for Codex, Antigravity and other MCP hosts.
- Discovery for Junie, Qwen Code and Gemini CLI alongside the existing providers.
- Routing by task type, difficulty, account quota, available effort, profile preferences and prior outcomes. API quotes include their price source.
- Optional Laya shadow mode for route comparisons using a short task summary.
- Read-only comparison with official upstream main via `update-check`.

### Changed

- Claude Code retains its native pane, roles, file guard, board, relay and background agents. Its delegate tool also offers a route recommendation.
- Explicit models and effort are validated. Copilot's auto-only adapter rejects conflicting overrides. Alternate-model retries require automatic selection or explicit permission.
- AGY uses its sandbox with native approval modes. Unknown context lengths appear as unknown. Haiku relay reports characters removed and preserves recognized paths, identifiers and numbers in reports.
