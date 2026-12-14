import assert from "node:assert/strict"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

const transport = new StdioClientTransport({
  command: "bun",
  args: ["run", "src/server.ts"],
  cwd: import.meta.dir,
  env: {
    ...process.env,
    OPENCODE_SERVE_PORT: "4096",
    OPENCODE_AUTO_START: "true",
  },
})

const client = new Client({ name: "ocs-smoke-client", version: "1.3.0" })
await client.connect(transport)

let createdPtyId = ""
let createdSessionId = ""

try {
  const tools = await client.listTools()
  const toolNames = tools.tools.map((t) => t.name)
  console.log("Registered ocs tools:", toolNames)
  assert.equal(tools.tools.length, 20)

  const expectedTools = [
    "ocs_status",
    "ocs_openapi_sync",
    "ocs_api_call",
    "ocs_pty_list",
    "ocs_pty_create",
    "ocs_pty_read",
    "ocs_pty_write",
    "ocs_pty_remove",
    "ocs_worktree_list",
    "ocs_worktree_create",
    "ocs_worktree_remove",
    "ocs_fs_find",
    "ocs_agent_list",
    "ocs_delegate",
    "ocs_session_wait",
    "ocs_session_list",
    "ocs_session_diff",
    "ocs_session_messages",
    "ocs_session_reply",
    "ocs_session_abort",
  ]
  for (const name of expectedTools) {
    assert.ok(toolNames.includes(name), `Missing expected tool: ${name}`)
  }

  const statusRes = await client.callTool({ name: "ocs_status", arguments: {} })
  assert.notEqual(statusRes.isError, true)
  const statusObj = JSON.parse((statusRes.content as any)[0].text)
  console.log("ocs_status:", statusObj)
  assert.equal(statusObj.running, true)
  assert.ok(statusObj.discoveredRoutes > 20, "Expected OpenAPI routes > 20")

  const syncRes = await client.callTool({
    name: "ocs_openapi_sync",
    arguments: { filter: "pty", force: true },
  })
  assert.notEqual(syncRes.isError, true)
  const syncObj = JSON.parse((syncRes.content as any)[0].text)
  console.log("ocs_openapi_sync (pty):", syncObj.shownRoutes, "routes")
  assert.ok(syncObj.shownRoutes >= 4)

  const ptyListRes = await client.callTool({
    name: "ocs_pty_list",
    arguments: { directory: import.meta.dir },
  })
  assert.notEqual(ptyListRes.isError, true)
  console.log("ocs_pty_list: OK")

  // D1: Test PTY create -> write -> read -> remove
  const ptyCreateRes = await client.callTool({
    name: "ocs_pty_create",
    arguments: {
      directory: import.meta.dir,
      ...(process.platform === "win32" ? { command: "cmd.exe" } : {}),
      title: "ocs-smoke-pty",
    },
  })
  assert.notEqual(ptyCreateRes.isError, true)
  const ptyCreatedRaw = JSON.parse((ptyCreateRes.content as any)[0].text)
  const ptyData = ptyCreatedRaw?.data ?? ptyCreatedRaw
  createdPtyId = String(ptyData?.id || "")
  assert.ok(createdPtyId.startsWith("pty"), `Expected ptyID starting with 'pty', got: ${createdPtyId}`)

  await new Promise((r) => setTimeout(r, 400))

  const ptyWriteRes = await client.callTool({
    name: "ocs_pty_write",
    arguments: {
      ptyID: createdPtyId,
      directory: import.meta.dir,
      input: "echo OCS_PTY_SMOKE_OK\r\n",
    },
  })
  assert.notEqual(ptyWriteRes.isError, true)
  const writeObj = JSON.parse((ptyWriteRes.content as any)[0].text)
  assert.equal(writeObj.ok, true)
  assert.ok(writeObj.bytesWritten > 0)

  let readObj: any = null
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 400))
    const ptyReadRes = await client.callTool({
      name: "ocs_pty_read",
      arguments: {
        ptyID: createdPtyId,
        directory: import.meta.dir,
        tail_lines: 50,
      },
    })
    assert.notEqual(ptyReadRes.isError, true)
    readObj = JSON.parse((ptyReadRes.content as any)[0].text)
    if (readObj.output.includes("OCS_PTY_SMOKE_OK")) break
  }
  assert.equal(readObj.ptyID, createdPtyId)
  assert.ok(readObj.output.includes("OCS_PTY_SMOKE_OK"), `Expected PTY output to contain marker, got: ${readObj.output}`)
  console.log("ocs_pty_create -> write -> read: OK")

  const ptyRemoveRes = await client.callTool({
    name: "ocs_pty_remove",
    arguments: { ptyID: createdPtyId, directory: import.meta.dir },
  })
  assert.notEqual(ptyRemoveRes.isError, true)
  createdPtyId = ""
  console.log("ocs_pty_remove: OK")

  const agentsRes = await client.callTool({
    name: "ocs_agent_list",
    arguments: { directory: import.meta.dir },
  })
  assert.notEqual(agentsRes.isError, true)
  console.log("ocs_agent_list: OK")

  // D2: Test ocs_session_list
  const sessionListRes = await client.callTool({
    name: "ocs_session_list",
    arguments: { directory: import.meta.dir, limit: 10 },
  })
  assert.notEqual(sessionListRes.isError, true)
  const sessionListObj = JSON.parse((sessionListRes.content as any)[0].text)
  assert.ok(Array.isArray(sessionListObj.sessions))
  console.log("ocs_session_list: OK (", sessionListObj.count, "sessions )")

  // D2 & D3: Create temporary session and verify ocs_session_messages (condensed mode) + ocs_session_wait
  const createSessRes = await client.callTool({
    name: "ocs_api_call",
    arguments: {
      method: "POST",
      path: "/api/session",
      directory: import.meta.dir,
      body: { title: "ocs-v1.3.0-smoke" },
    },
  })
  assert.notEqual(createSessRes.isError, true)
  const sessCreatedRaw = JSON.parse((createSessRes.content as any)[0].text)
  const sessData = sessCreatedRaw?.data ?? sessCreatedRaw
  createdSessionId = String(sessData?.id || "")
  assert.ok(createdSessionId.startsWith("ses"), `Expected sessionID starting with 'ses', got: ${createdSessionId}`)

  const waitRes = await client.callTool({
    name: "ocs_session_wait",
    arguments: { sessionID: createdSessionId, directory: import.meta.dir, timeoutMs: 500 },
  })
  assert.notEqual(waitRes.isError, true)
  const waitObj = JSON.parse((waitRes.content as any)[0].text)
  assert.equal(waitObj.sessionID, createdSessionId)
  assert.equal(waitObj.status, "idle")
  assert.ok("pendingPermission" in waitObj)
  console.log("ocs_session_wait: OK")

  const msgsRes = await client.callTool({
    name: "ocs_session_messages",
    arguments: {
      sessionID: createdSessionId,
      directory: import.meta.dir,
      limit: 5,
      includeToolOutputs: false,
      maxCharsPerMessage: 500,
    },
  })
  assert.notEqual(msgsRes.isError, true)
  const msgsObj = JSON.parse((msgsRes.content as any)[0].text)
  assert.equal(msgsObj.sessionID, createdSessionId)
  assert.ok("pendingPermission" in msgsObj)
  assert.ok(Array.isArray(msgsObj.messages))
  console.log("ocs_session_messages (condensed): OK")

  console.log("\nALL OPENCODE-SERVE-MCP SMOKE TESTS PASSED!")
} finally {
  if (createdPtyId) {
    await client.callTool({ name: "ocs_pty_remove", arguments: { ptyID: createdPtyId } }).catch(() => {})
  }
  if (createdSessionId) {
    await client
      .callTool({
        name: "ocs_api_call",
        arguments: { method: "DELETE", path: `/api/session/${encodeURIComponent(createdSessionId)}` },
      })
      .catch(() => {})
  }
  await client.close()
}
