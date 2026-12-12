# `opencode-serve-mcp` (Mode 2 Bridge)

> **Unofficial / Community Project:** Independent MCP adapter for `opencode serve`. Not affiliated with or endorsed by Anomaly / OpenCode.

Model Context Protocol (MCP) adapter that connects MCP clients or [`winhelm-console-gateway`](https://github.com/incognitums/winhelm-console-gateway) (`18788`) to a local **`opencode serve`** daemon (default port `4096`) with automatic daemon startup, `/openapi.json` route discovery, persistent PTY sessions, and Git worktree management.

---

## Features & Tools (`ocs_*`)

| Tool | Endpoint | Description |
| :--- | :--- | :--- |
| **`ocs_status`** | `GET /api/info` | Checks `opencode serve` health, version, PID, `persistentPty` capability, and route count (auto-starts `opencode serve` if not running). |
| **`ocs_openapi_sync`** | `GET /openapi.json` | Refreshes the OpenAPI schema from `opencode serve` whenever OpenCode updates so new endpoints are immediately visible. |
| **`ocs_api_call`** | Any route | Dynamic OpenAPI caller (`method`, `path`, `query`, `body`, `directory`) — invoke any new OpenCode REST endpoint without modifying bridge code. |
| **`ocs_pty_list` / `ocs_pty_create` / `ocs_pty_remove`** | `/api/pty` | Manage persistent pseudo-terminal sessions that stay alive across chat turns. |
| **`ocs_worktree_list` / `ocs_worktree_create`** | `/api/project`, `/api/worktree` | List projects and spin up isolated Git worktrees for safe parallel refactoring (omit `branch` to auto-create a new branch). |
| **`ocs_fs_find`** | `GET /api/fs/find` | Ranked filesystem search powered by OpenCode Server. |
| **`ocs_agent_list`** | `GET /api/agent`, `GET /api/provider` | List available agents and configured AI providers/models in `opencode serve`. |
| **`ocs_delegate`** | `POST /api/session`, `/message` | Delegate a coding or analysis task to a sub-session worker model and receive its output. |
| **`ocs_session_diff`** | `GET /api/session/:id/diff` | Inspect file diffs and status produced by a delegated worker session. |
| **`ocs_session_messages`** | `GET /api/session/:id/message` | Read recent messages and active status from an async worker session. |
| **`ocs_session_abort`** | `POST /api/session/:id/interrupt` | Interrupt and stop a running or stuck worker session. |

---

## Quick Start & Testing

```bash
git clone https://github.com/incognitums/opencode-serve-mcp.git
cd opencode-serve-mcp
bun install
bun run test
```

### Standalone MCP Config (`stdio`)
```json
{
  "mcpServers": {
    "opencode-serve": {
      "command": "bun",
      "args": ["run", "/path/to/opencode-serve-mcp/src/server.ts"]
    }
  }
}
```

### Environment Variables
| Variable | Default | Description |
| :--- | :--- | :--- |
| `OPENCODE_SERVE_PORT` | `4096` | Local TCP port for `opencode serve`. |
| `OPENCODE_SERVE_URL` | `http://127.0.0.1:4096` | Full base URL of the `opencode serve` instance. |
| `OPENCODE_AUTO_START` | `true` | Automatically spawns `opencode serve` hidden in the background if not already running. |
| `OPENCODE_BIN` | *(auto-detected)* | Explicit path to the `opencode` CLI binary. |
| `OPENCODE_SERVER_PASSWORD` | *(auto-generated)* | Basic Auth password (`opencode:<password>`). |
| `OPENCODE_PASSWORD_FILE` | `~/.winhelm/opencode-serve-password` | Path where the auto-generated server password is persisted across restarts. |

---

## License

Released under the [MIT License](LICENSE).
