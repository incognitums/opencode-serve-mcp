# `opencode-serve-mcp` (Mode 2 Bridge)

Model Context Protocol (MCP) adapter that connects **`winhelm-console-gateway`** (`18788`) to a running **`opencode serve`** daemon (default port `4096`) and auto-discovers routes from **`/openapi.json`**.

---

## Features & Tools (`ocs_*`)

| Tool | Endpoint | Description |
| :--- | :--- | :--- |
| **`ocs_status`** | `GET /api/info` | Checks `opencode serve` health, version, PID, `persistentPty` capability, and route count (auto-starts `opencode serve` if not running). |
| **`ocs_openapi_sync`** | `GET /openapi.json` | Refreshes the OpenAPI schema from `opencode serve` whenever OpenCode updates so new endpoints are immediately visible. |
| **`ocs_api_call`** | Any route | Dynamic OpenAPI caller (`method`, `path`, `query`, `body`, `directory`) — invoke any new OpenCode REST endpoint without modifying bridge code. |
| **`ocs_pty_list` / `ocs_pty_create` / `ocs_pty_remove`** | `/api/pty` | Manage persistent pseudo-terminal sessions that stay alive across chat turns. |
| **`ocs_worktree_list` / `ocs_worktree_create`** | `/api/project`, `/api/worktree` | List projects and spin up isolated Git worktrees for safe parallel refactoring. |
| **`ocs_fs_find`** | `GET /api/fs/find` | Ranked filesystem search powered by OpenCode Server. |
