import path from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { z } from "zod"
import { callOpenCodeApi, getServerState, readPtyOutput, syncOpenApi, writePtyInput } from "./serve-client.js"

const server = new McpServer({
  name: "opencode-serve-mcp",
  version: "1.3.0",
})

function ok(data: unknown) {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2)
  return { content: [{ type: "text" as const, text }] }
}

function err(error: unknown) {
  const message = error instanceof Error ? error.message : String(error)
  return { isError: true, content: [{ type: "text" as const, text: message }] }
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}... [truncated]`
}

function extractMessagesChronological(raw: unknown, maxItems: number): any[] {
  const list = Array.isArray(raw) ? raw : Array.isArray((raw as any)?.data) ? (raw as any).data : []
  const copy = [...list]
  if (copy.length >= 2) {
    const firstCreated = Number(copy[0]?.time?.created ?? 0)
    const lastCreated = Number(copy[copy.length - 1]?.time?.created ?? 0)
    if (firstCreated > lastCreated) {
      copy.reverse()
    }
  }
  return copy.slice(-maxItems)
}

function condenseMessage(
  msg: any,
  options: { includeToolOutputs: boolean; maxCharsPerMessage: number },
): any {
  if (!msg || typeof msg !== "object") return msg
  const { includeToolOutputs, maxCharsPerMessage } = options
  const clone: Record<string, any> = { ...msg }

  if (clone.type === "assistant" && Array.isArray(clone.content)) {
    clone.content = clone.content.map((part: any) => {
      if (!part || typeof part !== "object") return part
      if (part.type === "text" && typeof part.text === "string") {
        return { ...part, text: truncateText(part.text, maxCharsPerMessage) }
      }
      if (part.type === "reasoning" && typeof part.text === "string") {
        return { ...part, text: truncateText(part.text, maxCharsPerMessage) }
      }
      if (part.type === "tool") {
        if (!includeToolOutputs) {
          const state = part.state || {}
          const status = String(state.status || "unknown")
          const contentArr = Array.isArray(state.content) ? state.content : []
          let outputChars = 0
          for (const item of contentArr) {
            if (item && typeof item.text === "string") outputChars += item.text.length
            else if (item) outputChars += JSON.stringify(item).length
          }
          const inputKeys =
            state.input && typeof state.input === "object" && !Array.isArray(state.input)
              ? Object.keys(state.input)
              : []
          const errorMsg = state.error?.message ? truncateText(String(state.error.message), 250) : null
          return {
            type: "tool",
            id: part.id,
            name: part.name,
            status,
            summary: errorMsg
              ? `error: ${errorMsg}`
              : `${status} (output: ${outputChars} chars${inputKeys.length ? `, args: ${inputKeys.join(",")}` : ""})`,
          }
        }
        if (part.state && Array.isArray(part.state.content)) {
          return {
            ...part,
            state: {
              ...part.state,
              content: part.state.content.map((item: any) =>
                item && typeof item.text === "string"
                  ? { ...item, text: truncateText(item.text, maxCharsPerMessage) }
                  : item,
              ),
            },
          }
        }
      }
      return part
    })
  }

  if (clone.type === "shell" && clone.output && typeof clone.output === "object") {
    if (!includeToolOutputs) {
      clone.output = {
        size: clone.output.size,
        truncated: clone.output.truncated,
        preview: truncateText(String(clone.output.output ?? ""), Math.min(300, maxCharsPerMessage)),
      }
    } else if (typeof clone.output.output === "string") {
      clone.output = {
        ...clone.output,
        output: truncateText(clone.output.output, maxCharsPerMessage),
      }
    }
  }

  if (typeof clone.text === "string") {
    clone.text = truncateText(clone.text, maxCharsPerMessage)
  }
  if (typeof clone.summary === "string") {
    clone.summary = truncateText(clone.summary, maxCharsPerMessage)
  }

  if (!includeToolOutputs && Array.isArray(clone.content)) {
    const serializedLen = JSON.stringify(clone).length
    if (serializedLen > maxCharsPerMessage) {
      const budget = Math.max(200, Math.floor(maxCharsPerMessage / Math.max(clone.content.length, 1)))
      clone.content = clone.content.map((part: any) =>
        part && typeof part.text === "string" ? { ...part, text: truncateText(part.text, budget) } : part,
      )
    }
  }

  return clone
}

function extractAssistantText(msg: any): string {
  if (!msg || typeof msg !== "object") return ""
  if (typeof msg.text === "string") return msg.text
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((p: any) => p && p.type === "text" && typeof p.text === "string")
      .map((p: any) => p.text)
      .join("\n")
  }
  return ""
}

async function fetchPendingPermissions(sessionID: string, directory?: string): Promise<any[] | null> {
  try {
    const res = await callOpenCodeApi({
      method: "GET",
      path: `/api/session/${encodeURIComponent(sessionID)}/permission`,
      directory,
      timeoutMs: 3000,
    })
    const raw = res.data as any
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : []
    return list.length > 0 ? list : null
  } catch {
    return null
  }
}

async function waitForSessionBounded(
  sessionID: string,
  directory: string | undefined,
  timeoutMs: number,
  options: { expectTurnStart?: boolean; priorMessageCount?: number } = {},
): Promise<{ timedOut: boolean }> {
  const sid = encodeURIComponent(sessionID)
  const bounded = Math.min(Math.max(timeoutMs, 200), 18_000)
  const deadline = Date.now() + bounded

  while (true) {
    const remaining = deadline - Date.now()
    if (remaining <= 50) {
      return { timedOut: true }
    }
    const started = Date.now()
    try {
      await callOpenCodeApi({
        method: "POST",
        path: `/api/experimental/session/${sid}/wait`,
        directory,
        timeoutMs: remaining,
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (
        Date.now() >= deadline - 100 ||
        /timeout|aborted|TimeoutError|AbortError/i.test(msg)
      ) {
        return { timedOut: true }
      }
      throw error
    }

    // Guard against immediate return right after prompt enqueue before worker starts
    if (options.expectTurnStart && Date.now() - started < 250 && deadline - Date.now() > 250) {
      const [activeRes, msgRes] = await Promise.all([
        callOpenCodeApi({ method: "GET", path: "/api/session/active", directory, timeoutMs: 2000 }).catch(() => ({
          data: null,
        })),
        callOpenCodeApi({
          method: "GET",
          path: `/api/session/${sid}/message`,
          directory,
          query: { limit: "5", order: "desc" },
          timeoutMs: 2000,
        }).catch(() => ({ data: null })),
      ])
      const activeMap = ((activeRes.data as any)?.data ?? activeRes.data ?? {}) as Record<string, unknown>
      const msgs = extractMessagesChronological(msgRes.data, 5)
      const hasAssistantOrIdleAfter =
        msgs.length > (options.priorMessageCount ?? 0) &&
        msgs.some((m) => m?.type === "assistant" || m?.type === "idle")
      if (!activeMap[sessionID] && !hasAssistantOrIdleAfter) {
        await new Promise((r) => setTimeout(r, Math.min(200, Math.max(50, deadline - Date.now()))))
        continue
      }
    }

    return { timedOut: false }
  }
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
  "ocs_pty_read",
  {
    description:
      "Read recent buffered output from a persistent PTY session via snapshot or WebSocket `/api/pty/{ptyID}/connect`, returning up to `tail_lines` trailing lines.",
    inputSchema: {
      ptyID: z.string().min(1).describe("PTY session ID (e.g. 'pty_...')"),
      directory: z.string().optional().describe("Project directory path"),
      tail_lines: z
        .number()
        .int()
        .positive()
        .max(500)
        .optional()
        .describe("Number of trailing lines to return (default: 100, max: 500)"),
    },
  },
  async ({ ptyID, directory, tail_lines }) => {
    try {
      const result = await readPtyOutput(ptyID, {
        directory,
        tailLines: tail_lines ?? 100,
      })
      return ok(result)
    } catch (error) {
      return err(error)
    }
  },
)

server.registerTool(
  "ocs_pty_write",
  {
    description:
      "Send text or control sequences (such as '\\n' or '\\u0003' for Ctrl+C) to a persistent PTY session's stdin via WebSocket `/api/pty/{ptyID}/connect?cursor=-1`.",
    inputSchema: {
      ptyID: z.string().min(1).describe("PTY session ID (e.g. 'pty_...')"),
      input: z.string().describe("Text or control sequence to write to PTY stdin"),
      directory: z.string().optional().describe("Project directory path"),
    },
  },
  async ({ ptyID, input, directory }) => {
    try {
      const result = await writePtyInput(ptyID, input, { directory })
      return ok(result)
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
  "ocs_worktree_remove",
  {
    description:
      "Remove a Git worktree created via `opencode serve` (`DELETE /api/worktree`). Automatically resolves `projectID` from `/api/project` if omitted.",
    inputSchema: {
      directory: z.string().min(1).describe("Absolute directory path of the Git worktree to remove"),
      projectID: z.string().optional().describe("Optional projectID; auto-resolved from GET /api/project if omitted"),
      force: z.boolean().optional().describe("Force removal even with uncommitted changes (default: false)"),
    },
  },
  async ({ directory, projectID, force }) => {
    try {
      const resolvedDir = path.resolve(directory.trim())
      let resolvedProjectID = projectID?.trim() || ""

      if (!resolvedProjectID) {
        const projectsRes = await callOpenCodeApi({ method: "GET", path: "/api/project" })
        const raw = projectsRes.data as any
        const projects: any[] = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : []
        const normalize = (p: string) =>
          process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p)
        const targetNorm = normalize(resolvedDir)
        const matched = projects.find(
          (proj) =>
            (Array.isArray(proj?.sandboxes) && proj.sandboxes.some((s: string) => normalize(s) === targetNorm)) ||
            (typeof proj?.canonical === "string" && normalize(proj.canonical) === targetNorm),
        )
        if (!matched?.id) {
          throw new Error(
            `Could not auto-resolve projectID for worktree directory '${resolvedDir}'. Pass projectID explicitly.`,
          )
        }
        resolvedProjectID = String(matched.id)
      }

      const forceFlag = force ?? false
      await callOpenCodeApi({
        method: "DELETE",
        path: "/api/worktree",
        body: {
          projectID: resolvedProjectID,
          directory: resolvedDir,
          force: forceFlag,
        },
      })
      return ok({
        removed: true,
        projectID: resolvedProjectID,
        directory: resolvedDir,
        force: forceFlag,
      })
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

server.registerTool(
  "ocs_agent_list",
  {
    description:
      "List available agents and configured AI providers/models in `opencode serve` so the coordinator can pick a local or remote worker model.",
    inputSchema: {
      directory: z.string().optional().describe("Project directory path"),
    },
  },
  async ({ directory }) => {
    try {
      const [agentsRes, providersRes] = await Promise.all([
        callOpenCodeApi({ method: "GET", path: "/api/agent", directory }).catch(() => ({ data: [] })),
        callOpenCodeApi({ method: "GET", path: "/api/provider", directory }).catch(() => ({ data: null })),
      ])
      return ok({
        agents: agentsRes.data,
        providers: providersRes.data,
      })
    } catch (error) {
      return err(error)
    }
  },
)

server.registerTool(
  "ocs_delegate",
  {
    description:
      "Delegate a coding or analysis task to a sub-session in `opencode serve`. When `wait` is true (default), waits up to `waitTimeoutMs` (default 15000ms) and auto-detaches without aborting if still running.",
    inputSchema: {
      prompt: z.string().min(1).describe("Task instructions for the worker agent"),
      directory: z.string().optional().describe("Target project or worktree directory"),
      sessionID: z.string().optional().describe("Existing session ID to continue; omit to create a new session"),
      title: z.string().optional().describe("Optional title when creating a new session"),
      agent: z.string().optional().describe("Optional OpenCode agent name (from ocs_agent_list)"),
      providerID: z.string().optional().describe("Optional provider ID (e.g. 'ollama', 'openrouter')"),
      modelID: z.string().optional().describe("Optional model ID (e.g. 'qwen2.5-coder:14b')"),
      wait: z.boolean().optional().describe("Wait up to waitTimeoutMs for completion before auto-detaching (default: true)"),
      waitTimeoutMs: z
        .number()
        .int()
        .positive()
        .max(18000)
        .optional()
        .describe("Max milliseconds to wait when wait=true before auto-detaching (default: 15000, max: 18000)"),
    },
  },
  async ({ prompt, directory, sessionID, title, agent, providerID, modelID, wait, waitTimeoutMs }) => {
    try {
      let sid = sessionID?.trim()
      let priorMessageCount = 0

      if (!sid) {
        const createBody: Record<string, unknown> = {}
        if (title) createBody.title = title
        if (agent) createBody.agent = agent
        if (providerID && modelID) createBody.model = { providerID, id: modelID }
        if (directory && directory.trim()) {
          createBody.location = { directory: path.resolve(directory.trim()) }
        }
        const created = await callOpenCodeApi({
          method: "POST",
          path: "/api/session",
          directory,
          body: createBody,
        })
        const info = created.data as Record<string, unknown>
        sid = String(info?.id || (info?.data as Record<string, unknown>)?.id || "")
        if (!sid) throw new Error("Failed to obtain sessionID from POST /api/session")
      } else {
        const encoded = encodeURIComponent(sid)
        const existingMsgs = await callOpenCodeApi({
          method: "GET",
          path: `/api/session/${encoded}/message`,
          directory,
          query: { limit: "50" },
          timeoutMs: 3000,
        }).catch(() => ({ data: [] }))
        priorMessageCount = extractMessagesChronological(existingMsgs.data, 50).length

        if (agent) {
          await callOpenCodeApi({
            method: "POST",
            path: `/api/session/${encoded}/agent`,
            directory,
            body: { agent },
          })
        }
        if (providerID && modelID) {
          await callOpenCodeApi({
            method: "POST",
            path: `/api/session/${encoded}/model`,
            directory,
            body: { model: { providerID, id: modelID } },
          })
        }
      }

      const encodedSid = encodeURIComponent(sid)
      await callOpenCodeApi({
        method: "POST",
        path: `/api/session/${encodedSid}/prompt`,
        directory,
        body: { text: prompt },
      })

      if (wait === false) {
        return ok({ sessionID: sid, status: "submitted_async" })
      }

      const boundedWaitMs = Math.min(Math.max(waitTimeoutMs ?? 15_000, 200), 18_000)
      const waitRes = await waitForSessionBounded(sid, directory, boundedWaitMs, {
        expectTurnStart: true,
        priorMessageCount,
      })

      if (waitRes.timedOut) {
        const pendingPermission = await fetchPendingPermissions(sid, directory)
        return ok({
          sessionID: sid,
          status: "running",
          ...(pendingPermission ? { pendingPermission } : {}),
          hint: "Worker still running. Call ocs_session_wait or ocs_session_messages to monitor.",
        })
      }

      const [msgRes, pendingPermission] = await Promise.all([
        callOpenCodeApi({
          method: "GET",
          path: `/api/session/${encodedSid}/message`,
          directory,
          query: { limit: "10", order: "desc" },
        }),
        fetchPendingPermissions(sid, directory),
      ])

      const recent = extractMessagesChronological(msgRes.data, 10)
      const latestAssistant = [...recent].reverse().find((m) => m?.type === "assistant") ?? recent[recent.length - 1] ?? null
      const condensed = latestAssistant
        ? condenseMessage(latestAssistant, { includeToolOutputs: false, maxCharsPerMessage: 4000 })
        : null
      const text = extractAssistantText(condensed)

      return ok({
        sessionID: sid,
        status: "completed",
        pendingPermission,
        ...(text ? { text } : {}),
        response: condensed,
      })
    } catch (error) {
      return err(error)
    }
  },
)

server.registerTool(
  "ocs_session_wait",
  {
    description:
      "Wait up to `timeoutMs` (default 15000ms, max 18000ms) for a worker session to finish or pause, returning current status (`idle`/`busy`/`retry`), `pendingPermission`, and latest message summary.",
    inputSchema: {
      sessionID: z.string().min(1).describe("Worker session ID to wait for"),
      directory: z.string().optional().describe("Target project or worktree directory"),
      timeoutMs: z
        .number()
        .int()
        .positive()
        .max(18000)
        .optional()
        .describe("Max milliseconds to wait (default: 15000, max: 18000)"),
    },
  },
  async ({ sessionID, directory, timeoutMs }) => {
    try {
      const bounded = Math.min(Math.max(timeoutMs ?? 15_000, 200), 18_000)
      await waitForSessionBounded(sessionID, directory, bounded)

      const encodedSid = encodeURIComponent(sessionID)
      const [activeRes, sessionRes, pendingPermission, msgRes] = await Promise.all([
        callOpenCodeApi({ method: "GET", path: "/api/session/active", directory, timeoutMs: 3000 }).catch(() => ({
          data: null,
        })),
        callOpenCodeApi({ method: "GET", path: `/api/session/${encodedSid}`, directory, timeoutMs: 3000 }).catch(
          () => ({ data: null }),
        ),
        fetchPendingPermissions(sessionID, directory),
        callOpenCodeApi({
          method: "GET",
          path: `/api/session/${encodedSid}/message`,
          directory,
          query: { limit: "10", order: "desc" },
          timeoutMs: 4000,
        }).catch(() => ({ data: [] })),
      ])

      const activeMap = ((activeRes.data as any)?.data ?? activeRes.data ?? {}) as Record<string, unknown>
      const sessionInfo = ((sessionRes.data as any)?.data ?? sessionRes.data ?? null) as Record<string, any> | null
      const recent = extractMessagesChronological(msgRes.data, 10)
      const latestRaw =
        [...recent].reverse().find((m) => m?.type === "assistant") ?? recent[recent.length - 1] ?? null
      const latestMessage = latestRaw
        ? condenseMessage(latestRaw, { includeToolOutputs: false, maxCharsPerMessage: 2000 })
        : null

      let status: "idle" | "busy" | "retry" = "idle"
      if (activeMap && activeMap[sessionID]) {
        status = latestRaw?.retry ? "retry" : "busy"
      }

      return ok({
        sessionID,
        status,
        outcome: sessionInfo?.outcome ?? null,
        pendingPermission,
        latestMessage,
      })
    } catch (error) {
      return err(error)
    }
  },
)

server.registerTool(
  "ocs_session_list",
  {
    description:
      "List recent sessions in `opencode serve` sorted newest first, merged with active execution status (`idle` / `busy`).",
    inputSchema: {
      directory: z.string().optional().describe("Optional project directory path to filter sessions"),
      limit: z.number().int().positive().max(100).optional().describe("Max sessions to return (default: 20)"),
    },
  },
  async ({ directory, limit }) => {
    try {
      const maxItems = Math.min(Math.max(limit ?? 20, 1), 100)
      const query: Record<string, string> = {
        limit: String(maxItems),
        order: "desc",
      }
      if (directory && directory.trim()) {
        query.directory = path.resolve(directory.trim())
      }

      const [sessionsRes, activeRes] = await Promise.all([
        callOpenCodeApi({ method: "GET", path: "/api/session", directory, query }),
        callOpenCodeApi({ method: "GET", path: "/api/session/active", directory }).catch(() => ({ data: null })),
      ])

      const sRaw = sessionsRes.data as any
      const list: any[] = Array.isArray(sRaw) ? sRaw : Array.isArray(sRaw?.data) ? sRaw.data : []
      const activeMap = ((activeRes.data as any)?.data ?? activeRes.data ?? {}) as Record<string, unknown>

      const sorted = [...list]
        .sort((a, b) => Number(b?.time?.updated ?? b?.time?.created ?? 0) - Number(a?.time?.updated ?? a?.time?.created ?? 0))
        .slice(0, maxItems)
        .map((s) => ({
          id: s.id,
          title: s.title ?? null,
          parentID: s.parentID ?? null,
          agent: s.agent ?? null,
          model: s.model ?? null,
          status: activeMap && activeMap[s.id] ? "busy" : "idle",
          outcome: s.outcome ?? null,
          directory: s.location?.directory ?? null,
          time: s.time ?? null,
        }))

      return ok({
        count: sorted.length,
        sessions: sorted,
      })
    } catch (error) {
      return err(error)
    }
  },
)

server.registerTool(
  "ocs_session_diff",
  {
    description:
      "Inspect file diffs and session status produced by a delegated worker session in `opencode serve`.",
    inputSchema: {
      sessionID: z.string().min(1).describe("Worker session ID returned by ocs_delegate"),
      directory: z.string().optional().describe("Target project or worktree directory"),
    },
  },
  async ({ sessionID, directory }) => {
    try {
      const [diffRes, activeRes] = await Promise.all([
        callOpenCodeApi({
          method: "GET",
          path: `/api/session/${encodeURIComponent(sessionID)}/diff`,
          directory,
        }),
        callOpenCodeApi({
          method: "GET",
          path: "/api/session/active",
          directory,
        }).catch(() => ({ data: null })),
      ])
      return ok({
        sessionID,
        status: activeRes.data,
        diff: diffRes.data,
      })
    } catch (error) {
      return err(error)
    }
  },
)

server.registerTool(
  "ocs_session_messages",
  {
    description:
      "Read recent messages, pending permissions, and active status from a worker session in `opencode serve` (condenses tool outputs by default to avoid huge payloads).",
    inputSchema: {
      sessionID: z.string().min(1).describe("Worker session ID returned by ocs_delegate"),
      directory: z.string().optional().describe("Target project or worktree directory"),
      limit: z.number().int().positive().max(200).optional().describe("Max number of trailing messages to return (default: 20)"),
      includeToolOutputs: z
        .boolean()
        .optional()
        .describe("Include full tool call inputs and outputs (default: false — summarizes tool payloads)"),
      maxCharsPerMessage: z
        .number()
        .int()
        .positive()
        .max(20000)
        .optional()
        .describe("Max characters per message before truncation (default: 2000)"),
    },
  },
  async ({ sessionID, directory, limit, includeToolOutputs, maxCharsPerMessage }) => {
    try {
      const sid = encodeURIComponent(sessionID)
      const maxItems = limit ?? 20
      const includeTools = includeToolOutputs === true
      const maxChars = maxCharsPerMessage ?? 2000

      const [msgRes, activeRes, pendingPermission] = await Promise.all([
        callOpenCodeApi({
          method: "GET",
          path: `/api/session/${sid}/message`,
          directory,
          query: { limit: String(maxItems), order: "desc" },
        }),
        callOpenCodeApi({
          method: "GET",
          path: "/api/session/active",
          directory,
        }).catch(() => ({ data: null })),
        fetchPendingPermissions(sessionID, directory),
      ])

      const sliced = extractMessagesChronological(msgRes.data, maxItems)
      const formatted = sliced.map((m) =>
        condenseMessage(m, { includeToolOutputs: includeTools, maxCharsPerMessage: maxChars }),
      )

      return ok({
        sessionID,
        activeSessions: activeRes.data,
        pendingPermission,
        count: formatted.length,
        messages: formatted,
      })
    } catch (error) {
      return err(error)
    }
  },
)

server.registerTool(
  "ocs_session_reply",
  {
    description:
      "Reply to a pending permission request on a session in `opencode serve` (`once`, `always`, or `reject`).",
    inputSchema: {
      sessionID: z.string().min(1).describe("Worker session ID owning the pending permission request"),
      permissionID: z.string().min(1).describe("Permission request ID (e.g. 'per_...')"),
      response: z.enum(["once", "always", "reject"]).describe("Permission decision: 'once', 'always', or 'reject'"),
      directory: z.string().optional().describe("Target project or worktree directory"),
    },
  },
  async ({ sessionID, permissionID, response, directory }) => {
    try {
      const res = await callOpenCodeApi({
        method: "POST",
        path: `/api/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(permissionID)}/reply`,
        directory,
        body: { decision: response },
      })
      return ok({
        replied: true,
        sessionID,
        permissionID,
        response,
        result: res.data,
      })
    } catch (error) {
      return err(error)
    }
  },
)

server.registerTool(
  "ocs_session_abort",
  {
    description:
      "Interrupt and stop an active or stuck delegated worker session in `opencode serve`.",
    inputSchema: {
      sessionID: z.string().min(1).describe("Worker session ID to interrupt"),
      directory: z.string().optional().describe("Target project or worktree directory"),
    },
  },
  async ({ sessionID, directory }) => {
    try {
      const sid = encodeURIComponent(sessionID)
      const res = await callOpenCodeApi({
        method: "POST",
        path: `/api/session/${sid}/interrupt`,
        directory,
      })
      return ok({
        aborted: true,
        sessionID,
        result: res.data,
      })
    } catch (error) {
      return err(error)
    }
  },
)

const transport = new StdioServerTransport()
await server.connect(transport)
