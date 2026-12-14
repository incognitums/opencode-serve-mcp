import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

export interface OpenApiRouteSummary {
  method: string
  path: string
  operationId: string
  summary: string
}

export interface OpenCodeServerState {
  baseUrl: string
  running: boolean
  version: string
  pid: number
  capabilities: Record<string, unknown>
  openApiVersion: string
  routeCount: number
  routes: OpenApiRouteSummary[]
}

const DEFAULT_PORT = process.env.OPENCODE_SERVE_PORT || "4096"
const DEFAULT_URL = (process.env.OPENCODE_SERVE_URL || ["http://127.0.0.1", DEFAULT_PORT].join(":")).replace(/\/+$/, "")
const AUTO_START = process.env.OPENCODE_AUTO_START !== "false"

let cachedVersion = ""
let cachedOpenApiVersion = ""
let cachedRoutes: OpenApiRouteSummary[] = []
let spawnedChild: ReturnType<typeof spawn> | null = null

export function findOpenCodeBinary(): string | null {
  if (process.env.OPENCODE_BIN && existsSync(process.env.OPENCODE_BIN)) {
    return process.env.OPENCODE_BIN
  }
  const home = os.homedir()
  const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local")
  const candidates = [
    path.join(home, ".opencode", "native", "opencode.exe"),
    path.join(home, ".opencode", "bin", "opencode.exe"),
    path.join(localAppData, "Programs", "@opencode-aidesktop", "resources", "opencode-cli.exe"),
  ]
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return null
}

const PASSWORD_FILE = process.env.OPENCODE_PASSWORD_FILE || path.join(os.homedir(), ".winhelm", "opencode-serve-password")

function getOrCreateServerPassword(): string {
  const envPass = process.env.OPENCODE_SERVER_PASSWORD || process.env.OPENCODE_PASSWORD || ""
  if (envPass.trim()) return envPass.trim()
  try {
    if (existsSync(PASSWORD_FILE)) {
      const saved = readFileSync(PASSWORD_FILE, "utf8").trim()
      if (saved) return saved
    }
  } catch {}
  const generated = randomBytes(24).toString("base64url")
  try {
    mkdirSync(path.dirname(PASSWORD_FILE), { recursive: true })
    writeFileSync(PASSWORD_FILE, `${generated}\n`, "utf8")
  } catch {}
  return generated
}

export function buildAuthHeaders(directory?: string): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/json",
  }
  const password = getOrCreateServerPassword()
  if (password) {
    const token = Buffer.from(`opencode:${password}`, "utf8").toString("base64")
    headers.authorization = `Basic ${token}`
  }
  if (directory && directory.trim()) {
    headers["x-opencode-directory"] = encodeURIComponent(path.resolve(directory.trim()))
  }
  return headers
}

async function probeInfo(baseUrl: string): Promise<{
  ok: boolean
  version: string
  pid: number
  capabilities: Record<string, unknown>
}> {
  try {
    const res = await fetch(`${baseUrl}/api/info`, {
      headers: buildAuthHeaders(),
      signal: AbortSignal.timeout(2500),
    })
    if (!res.ok) return { ok: false, version: "unknown", pid: 0, capabilities: {} }
    const data = (await res.json()) as Record<string, unknown>
    return {
      ok: true,
      version: typeof data.version === "string" ? data.version : "unknown",
      pid: typeof data.pid === "number" ? data.pid : 0,
      capabilities: (data.capabilities as Record<string, unknown>) || {},
    }
  } catch {
    return { ok: false, version: "unknown", pid: 0, capabilities: {} }
  }
}

export async function ensureServerRunning(baseUrl = DEFAULT_URL): Promise<void> {
  const initial = await probeInfo(baseUrl)
  if (initial.ok) return
  if (!AUTO_START) {
    throw new Error(`opencode serve is not reachable at ${baseUrl} (OPENCODE_AUTO_START=false)`)
  }
  const bin = findOpenCodeBinary()
  if (!bin) {
    throw new Error(`opencode serve is not running at ${baseUrl} and no opencode binary was found on disk`)
  }
  const parsed = new URL(baseUrl)
  const hostname = parsed.hostname || "127.0.0.1"
  const port = parsed.port || DEFAULT_PORT

  if (!spawnedChild || spawnedChild.killed) {
    const password = getOrCreateServerPassword()
    spawnedChild = spawn(bin, ["serve", "--hostname", hostname, "--port", port], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: {
        ...process.env,
        OPENCODE_SERVER_PASSWORD: password,
        OPENCODE_PASSWORD: password,
      },
    })
    spawnedChild.unref()
  }

  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 400))
    const check = await probeInfo(baseUrl)
    if (check.ok) return
  }
  throw new Error(`Timed out waiting for opencode serve to listen on ${baseUrl}`)
}

export async function syncOpenApi(baseUrl = DEFAULT_URL, force = false): Promise<{
  version: string
  openApiVersion: string
  routeCount: number
  routes: OpenApiRouteSummary[]
  refreshed: boolean
}> {
  await ensureServerRunning(baseUrl)
  const info = await probeInfo(baseUrl)
  if (!force && cachedRoutes.length > 0 && cachedVersion === info.version) {
    return {
      version: info.version,
      openApiVersion: cachedOpenApiVersion,
      routeCount: cachedRoutes.length,
      routes: cachedRoutes,
      refreshed: false,
    }
  }

  const res = await fetch(`${baseUrl}/openapi.json`, {
    headers: buildAuthHeaders(),
    signal: AbortSignal.timeout(8000),
  })
  if (!res.ok) {
    throw new Error(`Failed to fetch /openapi.json: HTTP ${res.status}`)
  }
  const spec = (await res.json()) as {
    info?: { version?: string }
    paths?: Record<string, Record<string, { operationId?: string; summary?: string }>>
  }
  const routes: OpenApiRouteSummary[] = []
  for (const [routePath, methods] of Object.entries(spec.paths || {})) {
    if (!methods || typeof methods !== "object") continue
    for (const [method, op] of Object.entries(methods)) {
      const upper = method.toUpperCase()
      if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(upper)) continue
      routes.push({
        method: upper,
        path: routePath,
        operationId: String(op?.operationId || `${upper.toLowerCase()}_${routePath}`),
        summary: String(op?.summary || ""),
      })
    }
  }
  routes.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method))
  cachedVersion = info.version
  cachedOpenApiVersion = String(spec.info?.version || info.version)
  cachedRoutes = routes

  return {
    version: info.version,
    openApiVersion: cachedOpenApiVersion,
    routeCount: routes.length,
    routes,
    refreshed: true,
  }
}

export async function getServerState(baseUrl = DEFAULT_URL): Promise<OpenCodeServerState> {
  await ensureServerRunning(baseUrl)
  const info = await probeInfo(baseUrl)
  const spec = await syncOpenApi(baseUrl, false)
  return {
    baseUrl,
    running: info.ok,
    version: info.version,
    pid: info.pid,
    capabilities: info.capabilities,
    openApiVersion: spec.openApiVersion,
    routeCount: spec.routeCount,
    routes: spec.routes,
  }
}

export async function callOpenCodeApi(options: {
  method: string
  path: string
  query?: Record<string, string | number | boolean>
  body?: unknown
  directory?: string
  baseUrl?: string
  timeoutMs?: number
}): Promise<{ status: number; data: unknown }> {
  const baseUrl = (options.baseUrl || DEFAULT_URL).replace(/\/+$/, "")
  await ensureServerRunning(baseUrl)
  const cleanPath = options.path.startsWith("/") ? options.path : `/${options.path}`
  const url = new URL(`${baseUrl}${cleanPath}`)
  if (options.query) {
    for (const [k, v] of Object.entries(options.query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v))
    }
  }
  const headers = buildAuthHeaders(options.directory)
  let payload: string | undefined
  if (options.body !== undefined) {
    headers["content-type"] = "application/json"
    payload = typeof options.body === "string" ? options.body : JSON.stringify(options.body)
  }
  const res = await fetch(url.href, {
    method: options.method.toUpperCase(),
    headers,
    body: payload,
    signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
  })
  const text = await res.text()
  let data: unknown = text
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = text
  }
  if (!res.ok) {
    throw new Error(`OpenCode API ${options.method.toUpperCase()} ${cleanPath} failed (${res.status}): ${typeof data === "string" ? data : JSON.stringify(data)}`)
  }
  return { status: res.status, data }
}

function buildPtyWsUrl(
  ptyID: string,
  options: { directory?: string; cursor?: string; baseUrl?: string },
): string {
  const baseUrl = (options.baseUrl || DEFAULT_URL).replace(/\/+$/, "")
  const wsBase = baseUrl.replace(/^http/i, "ws")
  const url = new URL(`${wsBase}/api/pty/${encodeURIComponent(ptyID)}/connect`)
  if (options.directory && options.directory.trim()) {
    url.searchParams.set("location[directory]", path.resolve(options.directory.trim()))
  }
  if (options.cursor !== undefined) {
    url.searchParams.set("cursor", options.cursor)
  }
  return url.href
}

async function decodeWsFrame(data: unknown): Promise<string | null> {
  if (typeof data === "string") {
    if (data.length > 0 && data.charCodeAt(0) === 0) return null
    return data
  }
  let bytes: Uint8Array | null = null
  if (data instanceof ArrayBuffer) {
    bytes = new Uint8Array(data)
  } else if (ArrayBuffer.isView(data)) {
    bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  } else if (typeof Blob !== "undefined" && data instanceof Blob) {
    bytes = new Uint8Array(await data.arrayBuffer())
  }
  if (!bytes) return null
  if (bytes.length > 0 && bytes[0] === 0x00) return null
  return new TextDecoder().decode(bytes)
}

export async function readPtyOutput(
  ptyID: string,
  options: { directory?: string; tailLines?: number; timeoutMs?: number; baseUrl?: string } = {},
): Promise<{ ptyID: string; source: "snapshot" | "websocket"; lines: number; totalLines: number; output: string }> {
  const baseUrl = (options.baseUrl || DEFAULT_URL).replace(/\/+$/, "")
  await ensureServerRunning(baseUrl)
  const maxLines = Math.min(Math.max(options.tailLines ?? 100, 1), 500)

  try {
    const snapRes = await callOpenCodeApi({
      method: "GET",
      path: `/api/experimental/persistent-pty/${encodeURIComponent(ptyID)}/snapshot`,
      directory: options.directory,
      baseUrl,
      timeoutMs: 1200,
    })
    const snapData = (snapRes.data as any)?.data ?? snapRes.data
    if (snapData && typeof snapData.text === "string") {
      const normalized = snapData.text.replace(/\r\n/g, "\n")
      const allLines = normalized.endsWith("\n") ? normalized.slice(0, -1).split("\n") : normalized.split("\n")
      const tail = allLines.slice(-maxLines)
      return {
        ptyID,
        source: "snapshot",
        lines: tail.length,
        totalLines: allLines.length,
        output: tail.join("\n"),
      }
    }
  } catch {}

  const wsUrl = buildPtyWsUrl(ptyID, { directory: options.directory, baseUrl })
  const headers = buildAuthHeaders(options.directory)
  const timeoutMs = options.timeoutMs ?? 1500

  const rawOutput = await new Promise<string>((resolve, reject) => {
    let settled = false
    const chunks: string[] = []
    let overallTimer: ReturnType<typeof setTimeout> | null = null
    let idleTimer: ReturnType<typeof setTimeout> | null = null

    const ws = new WebSocket(wsUrl, { headers } as any)

    const finish = () => {
      if (settled) return
      settled = true
      if (overallTimer) clearTimeout(overallTimer)
      if (idleTimer) clearTimeout(idleTimer)
      try {
        ws.close()
      } catch {}
      resolve(chunks.join(""))
    }

    const bumpIdle = (delayMs: number) => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(finish, delayMs)
    }

    overallTimer = setTimeout(finish, timeoutMs)

    ws.addEventListener("open", () => {
      bumpIdle(450)
    })

    ws.addEventListener("message", (event) => {
      void decodeWsFrame(event.data).then((text) => {
        if (text !== null) {
          chunks.push(text)
        }
        bumpIdle(250)
      })
    })

    ws.addEventListener("error", () => {
      if (settled) return
      settled = true
      if (overallTimer) clearTimeout(overallTimer)
      if (idleTimer) clearTimeout(idleTimer)
      reject(new Error(`WebSocket connection to PTY ${ptyID} failed`))
    })

    ws.addEventListener("close", () => {
      finish()
    })
  })

  const normalized = rawOutput.replace(/\r\n/g, "\n")
  const allLines = normalized.length === 0 ? [] : normalized.endsWith("\n") ? normalized.slice(0, -1).split("\n") : normalized.split("\n")
  const tail = allLines.slice(-maxLines)
  return {
    ptyID,
    source: "websocket",
    lines: tail.length,
    totalLines: allLines.length,
    output: tail.join("\n"),
  }
}

export async function writePtyInput(
  ptyID: string,
  input: string,
  options: { directory?: string; timeoutMs?: number; baseUrl?: string } = {},
): Promise<{ ok: true; ptyID: string; bytesWritten: number }> {
  const baseUrl = (options.baseUrl || DEFAULT_URL).replace(/\/+$/, "")
  await ensureServerRunning(baseUrl)
  const wsUrl = buildPtyWsUrl(ptyID, { directory: options.directory, cursor: "-1", baseUrl })
  const headers = buildAuthHeaders(options.directory)
  const timeoutMs = options.timeoutMs ?? 3000
  const bytesWritten = Buffer.byteLength(input, "utf8")

  await new Promise<void>((resolve, reject) => {
    let settled = false
    const ws = new WebSocket(wsUrl, { headers } as any)

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        ws.close()
      } catch {}
      reject(new Error(`Timed out writing to PTY ${ptyID}`))
    }, timeoutMs)

    ws.addEventListener("open", () => {
      try {
        ws.send(input)
      } catch (err) {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          try {
            ws.close()
          } catch {}
          reject(err instanceof Error ? err : new Error(String(err)))
        }
        return
      }
      setTimeout(() => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          ws.close()
        } catch {}
        resolve()
      }, 120)
    })

    ws.addEventListener("error", () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error(`WebSocket connection to PTY ${ptyID} failed`))
    })

    ws.addEventListener("close", () => {
      if (settled) {
        settled = true
        clearTimeout(timer)
        resolve()
      }
    })
  })

  return { ok: true, ptyID, bytesWritten }
}
