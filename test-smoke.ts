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

const client = new Client({ name: "ocs-smoke-client", version: "1.0.0" })
await client.connect(transport)

try {
  const tools = await client.listTools()
  console.log("Registered ocs tools:", tools.tools.map((t) => t.name))
  assert.equal(tools.tools.length, 14)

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

  const agentsRes = await client.callTool({
    name: "ocs_agent_list",
    arguments: { directory: import.meta.dir },
  })
  assert.notEqual(agentsRes.isError, true)
  console.log("ocs_agent_list: OK")
  assert.ok(tools.tools.some((t) => t.name === "ocs_session_messages"))
  assert.ok(tools.tools.some((t) => t.name === "ocs_session_abort"))

  console.log("\nALL OPENCODE-SERVE-MCP SMOKE TESTS PASSED!")
} finally {
  await client.close()
}
