# Changelog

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
