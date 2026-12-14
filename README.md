# `opencode-serve-mcp` (Mode 2 Bridge)

> **Unofficial / Community Project:** Independent MCP adapter for `opencode serve`. Not affiliated with or endorsed by Anomaly / OpenCode.

Model Context Protocol (MCP) adapter that connects MCP clients or [`winhelm-console-gateway`](https://github.com/incognitums/winhelm-console-gateway) (`18788`) to a local **`opencode serve`** daemon (default port `4096`) with automatic daemon startup, `/openapi.json` route discovery, interactive persistent PTY sessions, bounded auto-detach delegation, permission replies, and Git worktree management.

---

## Features & Tools (`ocs_*`)

| Tool | Endpoint | Description |
| :--- | :--- | :--- |
| **`ocs_status`** | `GET /api/info` | Checks `opencode serve` health, version, PID, `persistentPty` capability, and route count (auto-starts `opencode serve` if not running). |
| **`ocs_openapi_sync`** | `GET /openapi.json` | Refreshes the OpenAPI schema from `opencode serve` whenever OpenCode updates so new endpoints are immediately visible. |
| **`ocs_api_call`** | Any route | Dynamic OpenAPI caller (`method`, `path`, `query`, `body`, `directory`) — invoke any new OpenCode REST endpoint without modifying bridge code. |
| **`ocs_pty_list` / `ocs_pty_create` / `ocs_pty_remove`** | `/api/pty` | Manage persistent pseudo-terminal sessions that stay alive across chat turns. |
| **`ocs_pty_read`** | `GET /api/pty/:id/connect` (WS) / snapshot | Read trailing buffered output (`tail_lines`, default `100`, max `500`) from a persistent PTY session. |
| **`ocs_pty_write`** | `GET /api/pty/:id/connect?cursor=-1` (WS) | Write stdin text or control sequences (e.g. `"\n"`, `"\u0003"`) to a persistent PTY session. |
| **`ocs_worktree_list` / `ocs_worktree_create` / `ocs_worktree_remove`** | `/api/project`, `/api/worktree` | List projects, spin up isolated Git worktrees (`omit branch` to auto-create), and clean up worktrees (`DELETE /api/worktree`). |
| **`ocs_fs_find`** | `GET /api/fs/find` | Ranked filesystem search powered by OpenCode Server. |
| **`ocs_agent_list`** | `GET /api/agent`, `GET /api/provider` | List available agents and configured AI providers/models in `opencode serve`. |
| **`ocs_delegate`** | `POST /api/session`, `/prompt`, `/wait` | Delegate a task to a worker session; waits up to `waitTimeoutMs` (default `15000ms`, max `18000ms`) and auto-detaches without aborting if still running. |
| **`ocs_session_wait`** | `POST /api/experimental/session/:id/wait` | Bounded wait (`timeoutMs` default `15000ms`, max `18000ms`) returning session status (`idle`/`busy`/`retry`), `pendingPermission`, and latest message summary. |
| **`ocs_session_list`** | `GET /api/session`, `GET /api/session/active` | List recent sessions sorted newest first merged with live `busy`/`idle` status. |
| **`ocs_session_diff`** | `GET /api/session/:id/diff` | Inspect file diffs and status produced by a delegated worker session. |
| **`ocs_session_messages`** | `GET /api/session/:id/message`, `/permission` | Read trailing session messages (condensing tool outputs by default via `includeToolOutputs=false`, `maxCharsPerMessage=2000`) plus `pendingPermission`. |
| **`ocs_session_reply`** | `POST /api/session/:id/permission/:reqId/reply` | Approve (`once` / `always`) or `reject` a pending permission request on a worker session. |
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
