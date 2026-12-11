import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { z } from "zod"
import { callOpenCodeApi, getServerState, syncOpenApi } from "./serve-client.js"

const server = new McpServer({
  name: "opencode-serve-mcp",
  version: "1.0.0",
})

function ok(data: unknown) {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2)
  return { content: [{ type: "text" as const, text }] }
}

function err(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return { isError: true, content: [{ type: "text" as const, text: message }] }
}

server.registerTool(
  "ocs_status",
  {
    description:
      "Inspect the running OpenCode Server (`opencode serve`) status, version, PID, persistent PTY capability, and discovered OpenAPI route count.",
    inputSchema: {},
  },
  async () => {
    try {
      const state = await getServerState()
      return ok({
        baseUrl: state.baseUrl,
        running: state.running,
        version: state.version,
        pid: state.pid,
        capabilities: state.capabilities,
        openApiVersion: state.openApiVersion,
        discoveredRoutes: state.routeCount,
      })
    } catch (error) {
      return err(error)
    }
  },
)

server.registerTool(
  "ocs_openapi_sync",
  {
    description:
      "Fetch and refresh `/openapi.json` from `opencode serve` so newly added endpoints after an OpenCode update are discovered immediately. Optionally filter routes by substring.",
    inputSchema: {
      filter: z.string().optional().describe("Optional substring filter for route path or operationId (e.g. 'pty', 'worktree', 'fs')"),
      force: z.boolean().optional().describe("Force re-fetching /openapi.json even if version is unchanged (default: true)"),
    },
  },
  async ({ filter, force }) => {
    try {
      const spec = await syncOpenApi(undefined, force !== false)
      const q = (filter || "").trim().toLowerCase()
      const matched = q
        ? spec.routes.filter((r) => r.path.toLowerCase().includes(q) || r.operationId.toLowerCase().includes(q))
        : spec.routes
      return ok({
        version: spec.version,
        openApiVersion: spec.openApiVersion,
        totalRoutes: spec.routeCount,
        shownRoutes: matched.length,
        routes: matched.slice(0, 80),
      })
    } catch (error) {
      return err(error)
    }
  },
)

server.registerTool(
  "ocs_api_call",
  {
    description:
      "Call any REST endpoint exposed by `opencode serve` (discovered via `ocs_openapi_sync`), automatically attaching `x-opencode-directory` and Basic auth when configured.",
    inputSchema: {
      method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).describe("HTTP method"),
      path: z.string().describe("API path on opencode serve (e.g. '/api/project', '/api/pty', '/api/fs/list')"),
      directory: z.string().optional().describe("Target project directory for x-opencode-directory location context"),
      query: z.record(z.union([z.string(), z.number(), z.boolean()])).optional().describe("Optional query parameters"),
      body: z.unknown().optional().describe("Optional JSON request payload"),
    },
  },
  async ({ method, path: apiPath, directory, query, body }) => {
    try {
      const res = await callOpenCodeApi({ method, path: apiPath, directory, query, body })
      return ok(res.data)
    } catch (error) {
      return err(error)
    }
  },
)

server.registerTool(
  "ocs_pty_list",
  {
    description: "List persistent PTY terminal sessions managed by `opencode serve` for a project directory.",
    inputSchema: {
      directory: z.string().optional().describe("Project directory path"),
    },
  },
  async ({ directory }) => {
    try {
      const res = await callOpenCodeApi({ method: "GET", path: "/api/pty", directory })
      return ok(res.data)
    } catch (error) {
      return err(error)
    }
  },
)

server.registerTool(
  "ocs_pty_create",
  {
    description: "Create a persistent PTY terminal session in `opencode serve` that survives across chat turns.",
    inputSchema: {
      directory: z.string().optional().describe("Project directory path"),
      command: z.string().optional().describe("Executable command to run (defaults to system shell)"),
      args: z.array(z.string()).optional().describe("Command arguments"),
      cwd: z.string().optional().describe("Working directory inside the PTY"),
      title: z.string().optional().describe("Display title for the PTY session"),
    },
  },
  async ({ directory, command, args, cwd, title }) => {
    try {
      const res = await callOpenCodeApi({
        method: "POST",
        path: "/api/pty",
        directory: directory || cwd,
        body: { command, args, cwd, title },
      })
      return ok(res.data)
    } catch (error) {
      return err(error)
    }
  },
)

server.registerTool(
  "ocs_pty_remove",
  {
    description: "Close and remove a persistent PTY terminal session by ptyID.",
    inputSchema: {
      ptyID: z.string().describe("PTY session ID (e.g. 'pty_...')"),
      directory: z.string().optional().describe("Project directory path"),
    },
  },
  async ({ ptyID, directory }) => {
    try {
      await callOpenCodeApi({ method: "DELETE", path: `/api/pty/${encodeURIComponent(ptyID)}`, directory })
      return ok({ removed: true, ptyID })
    } catch (error) {
      return err(error)
    }
  },
)

server.registerTool(
  "ocs_worktree_list",
  {
    description: "List known OpenCode projects and Git worktrees for a projectID.",
    inputSchema: {
      projectID: z.string().optional().describe("Optional projectID; omit to list all known projects first"),
    },
  },
  async ({ projectID }) => {
    try {
      if (!projectID) {
        const projects = await callOpenCodeApi({ method: "GET", path: "/api/project" })
        return ok(projects.data)
      }
      const worktrees = await callOpenCodeApi({
        method: "GET",
        path: "/api/worktree",
        query: { projectID },
      })
      return ok(worktrees.data)
    } catch (error) {
      return err(error)
    }
  },
)

server.registerTool(
  "ocs_worktree_create",
  {
    description:
      "Create an isolated Git worktree via `opencode serve` for safe parallel refactoring or experimentation. Omit `branch` to let OpenCode auto-create a new branch (passing a non-existent branch name fails because `branch` expects an existing Git ref).",
    inputSchema: {
      projectID: z.string().describe("Target OpenCode projectID with vcs='git' (from ocs_worktree_list)"),
      name: z.string().optional().describe("Worktree name (auto-creates a matching branch when `branch` is omitted)"),
      branch: z.string().optional().describe("Existing Git branch/ref to check out from; omit to auto-create a new branch"),
      directory: z.string().optional().describe("Optional parent directory for the worktree"),
    },
  },
  async ({ projectID, name, branch, directory }) => {
    try {
      const res = await callOpenCodeApi({
        method: "POST",
        path: "/api/worktree",
        body: { projectID, name, branch, directory },
      })
      return ok(res.data)
    } catch (error) {
      return err(error)
    }
  },
)

server.registerTool(
  "ocs_fs_find",
  {
    description: "Search ranked filesystem entries in a project directory using `opencode serve` (`/api/fs/find`).",
    inputSchema: {
      query: z.string().describe("File search query"),
      directory: z.string().optional().describe("Project directory path"),
      type: z.enum(["file", "directory"]).optional().describe("Filter by file or directory"),
      limit: z.number().int().positive().max(200).optional().describe("Max results to return"),
    },
  },
  async ({ query, directory, type, limit }) => {
    try {
      const res = await callOpenCodeApi({
        method: "GET",
        path: "/api/fs/find",
        directory,
        query: { query, ...(type ? { type } : {}), ...(limit ? { limit } : {}) },
      })
      return ok(res.data)
    } catch (error) {
      return err(error)
    }
  },
)

const transport = new StdioServerTransport()
await server.connect(transport)
