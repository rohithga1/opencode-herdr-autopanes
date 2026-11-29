import assert from "node:assert/strict"
import { test } from "node:test"
import { createServer } from "node:http"
import { Service } from "@opencode/client/service"
import type { Plugin } from "@opencode/plugin/tui"
import { connection } from "../src/connection.ts"

test("discovery follows the connected server version and still rejects a different server", async (t) => {
  const info = { version: "2.4.3", pid: 1234, hostname: "dev-server" }
  let response = { ...info }
  const server = createServer((_request, res) => {
    res.setHeader("content-type", "application/json")
    res.end(JSON.stringify(response))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  try {
    const address = server.address()
    assert.ok(address && typeof address !== "string")
    const endpoint = { url: `http://127.0.0.1:${address.port}` }
    t.mock.method(Service, "discover", async (options: { version: string }) => {
      assert.equal(options.version, info.version)
      return options.version === info.version ? endpoint : undefined
    })
    const ctx = {
      options: {},
      client: { server: { info: async () => info } },
    } as unknown as Plugin.Context
    assert.deepEqual(await connection(ctx), endpoint)
    response = { ...info, pid: 5678 }
    await assert.rejects(connection(ctx), /Cannot reproduce/)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
