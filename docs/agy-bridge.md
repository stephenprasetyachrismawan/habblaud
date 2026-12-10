# Habblaud AGY Bridge — Architecture, Setup & Operations

> Branch: `feat/agy-bridge` · Fork: `stephenprasetyachrismawan/habblaud` · Upstream: `marmottajr/habblaud`

## 1. Architecture Map

### 1.1 Source Discovery (`/api/health` → `sources`)
- **`server/config.ts`**: loads `claudeDirs` via `discoverObservedClaudeDirs()`, plus `agy` (`HABBLAUD_AGY=0` to disable) and `feed` (`HABBLAUD_FEED=0` to disable).
- **`server/wsl.ts`**: `isWsl()` checks `WSL_DISTRO_NAME` and falls back to `os.release()` (`/microsoft|wsl/i`) when running under a systemd user service. `windowsPathToWsl()` normalizes both `C:\...` → `/mnt/c/...` and `\\wsl.localhost\<distro>\...` / `\\wsl$\<distro>\...` → `/...`.
- **`server/model/rooms.ts`**: `normalizeCwd()` normalizes `\\wsl.localhost\...`, `\\wsl$\...`, `file://wsl.localhost/...`, `file:///...`, and drive letters so Windows and WSL sessions in the same folder share one room.
- **`server/accounts/detect.ts`**: discovers WSL `~/.claude*` (`.claude`) and Windows `/mnt/c/Users/<user>/.claude*` (`.claude~2`).
- **`server/sources/agy/`**: discovers WSL `~/.gemini/antigravity` (`agy-wsl`) and Windows `/mnt/c/Users/<user>/.gemini/antigravity` (`agy-win`).

### 1.2 Antigravity Local Storage Findings
- `conversations/*.pb`: **encrypted/opaque binary** (not plain protobuf) — intentionally not decoded.
- `conversation_summaries.db`: SQLite database opened read-only via Node 22 built-in `node:sqlite` (`DatabaseSync` with `mode=ro&immutable=1` for safe cross-filesystem reads over WSL `/mnt/c`). Provides `conversation_id`, `title`, `preview`, `workspace_uris`, `status`, `project_id`, `not_fully_idle`, `killed`, and timestamps.
- `../config/projects/<project_id>.json`: maps `project_id` to project name (e.g. `Indocasa` → `/home/steve/projects/odoo/custom/Indocasa`).
- `brain/<uuid>/.system_generated/logs/transcript.jsonl`: plain JSONL with `USER_INPUT`, `PLANNER_RESPONSE` (model, token counts, thinking, tool calls, response text), and timestamps.
- `brain/<uuid>/*.md` (`task.md`, `implementation_plan.md`, `walkthrough.md`): fallback for older conversations without `transcript.jsonl`.
- `presence/<uuid>.lock`: indicates an actively open Antigravity conversation.

### 1.3 Messaging Across Windows & WSL
- **Claude Code (WSL & Windows, CLI & Desktop)**: uses the `habblaud-mensagens` plugin (`mod/habblaud-mensagens/hooks/register.ts`), which polls `POST http://127.0.0.1:4747/api/mod/inbox` every 2 s (including `CLAUDE_CODE_ENTRYPOINT=claude-desktop`).
  - `server/messages/registry.ts` matches both exact account IDs and disambiguated WSL+Windows suffixes (`.claude` ↔ `.claude~2`).
  - Windows installer: `scripts/install-windows-mod.ps1` (`npm run mod:install:windows`) copies `.claude-plugin/` and `mod/` to `C:\Users\<user>\.habblaud\mod` so Windows Claude loads them natively without `\\wsl.localhost` issues.
- **Antigravity (AGY)**: messages sent from the Habblaud office are queued in `MessageRegistry` and drained when Antigravity calls the `habblaud_inbox()` MCP tool (labeled in the UI: *"Queued — delivered when agy next acts"*).

### 1.4 Shared Reading Channel (`habblaud-mcp`) & Handoff
- **`scripts/habblaud-mcp.mjs`**: zero-dependency Node stdio MCP server talking only to `http://127.0.0.1:4747`.
  - Tools: `list_sessions(provider?, cwd?)`, `read_session(id, mode)`, `send_message(id, text)`, `habblaud_inbox(session_id?)`, `handoff(id, to)`.
- **Bridge HTTP API** (loopback-only): `GET /api/bridge/sessions`, `GET /api/bridge/sessions/:id`, `POST /api/bridge/handoff`, `POST /api/agy/inbox`.
- **AGY → Claude handoff**: writes `<uuidv5>.jsonl` into the target Claude account's `projects/<encoded-cwd>/` using real Claude Code 2.1.x record shapes, text-summarized tools, masked secrets, and `"habblaudMirror"` marker. Resumable via `claude --resume <uuid>`.
- **Claude → AGY handoff**: writes `brain/<uuidv5>/handoff.md` (secrets masked) + readable via `habblaud-mcp`.
- **Mirror loop prevention**: `server/sources/history.ts`, `server/bridge/handoff.ts`, and `server/feed/indocasa.ts` skip any JSONL containing `"habblaudMirror"`.

### 1.5 Assistant Feed (Indocasa Only)
- **`server/feed/indocasa.ts`**: incrementally mirrors ONLY sessions whose normalized `cwd` is `~/projects/odoo/custom/Indocasa` (or a subfolder) from WSL Claude + Windows/WSL AGY into `C:\Users\steph\.claude\projects\habblaud-feed-Indocasa\`.
- Windows Claude sessions are NOT copied (the Assistant already reads them directly).
- Folder name `habblaud-feed-Indocasa` does not match `harvest.py`'s `AUTOMATIC` regex.

## 2. Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `HABBLAUD_PORT` | `4747` | HTTP port (loopback `127.0.0.1` only for actions) |
| `HABBLAUD_CLAUDE_DIRS` | auto (WSL + Windows) | Comma-separated override of Claude config dirs |
| `HABBLAUD_AGY` | `1` | Set `0` to disable Antigravity provider |
| `HABBLAUD_AGY_DIRS` | auto (WSL + Windows) | Comma-separated override of Antigravity data dirs |
| `HABBLAUD_FEED` | `1` | Set `0` to disable the Indocasa Assistant feed |
| `HABBLAUD_FEED_CWD` | `~/projects/odoo/custom/Indocasa` | Comma-separated allow-list of project root folders |
| `HABBLAUD_FEED_DIR` | `/mnt/c/Users/<user>/.claude/projects/habblaud-feed-Indocasa` | Output folder for mirrored Assistant feed files |

## 3. Setup Commands

```bash
# In WSL (/home/steve/projects/habblaud-fork)
npm install
npm run build
npm run mod:install
npm run service:install

# On Windows (PowerShell)
powershell -NoProfile -ExecutionPolicy Bypass -File \\wsl.localhost\Ubuntu-24.04\home\steve\projects\habblaud-fork\scripts\install-windows-mod.ps1
```

## 4. Uninstall Steps

1. Stop & remove the WSL user service: `npm run service:uninstall`
2. Uninstall Claude mods:
   - WSL: `npm run mod:uninstall`
   - Windows: `claude plugin uninstall habblaud@habblaud habblaud-permissoes@habblaud habblaud-mensagens@habblaud --scope user` and remove `C:\Users\<user>\.habblaud\mod`
3. Remove MCP registrations:
   - WSL Claude: `claude mcp remove --scope user habblaud`
   - Windows Claude: `claude mcp remove --scope user habblaud`
   - Antigravity (Windows & WSL): remove `"habblaud"` from `~/.gemini/config/mcp_config.json` and `~/.gemini/antigravity/mcp_config.json` (or restore `.bak-*` backups)
4. Remove the Assistant feed folder: delete `C:\Users\<user>\.claude\projects\habblaud-feed-Indocasa\`
