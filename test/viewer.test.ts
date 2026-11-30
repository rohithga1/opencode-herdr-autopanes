import assert from "node:assert/strict"
import { test } from "node:test"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { createServer } from "node:http"
import { mkdtemp, readFile, writeFile, rm, stat } from "node:fs/promises"
import { join } from "node:path"
import { viewerPath } from "../src/herdr.ts"

const exec = promisify(execFile)

test("viewer verifies an existing session before spawning and deletes one-use credentials", async (t) => {
  const dir = await mkdtemp("/tmp/opencode/viewer-test-")
  let responseCode = 200
  const requests: { url?: string; authorization?: string }[] = []
  const session = {
    id: "ses_child", projectID: "proj_test", cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 }, location: { directory: dir },
  }
  const server = createServer((request, response) => {
    requests.push({ url: request.url, authorization: request.headers.authorization })
    response.writeHead(responseCode, { "content-type": "application/json" })
      .end(JSON.stringify(responseCode === 200 ? session : { error: "session unavailable" }))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  })
  const address = server.address()
  assert.ok(address && typeof address !== "string")
  const endpoint = { url: `http://127.0.0.1:${address.port}`,
    auth: { type: "basic", username: "opencode", password: "synthetic-viewer-secret" } }
  const configPath = join(dir, "launch.json")
  const statusPath = join(dir, "status.json")
  const marker = join(dir, "spawned")
  const run = async (overrides: object = {}) => {
    await rm(statusPath, { force: true })
    await rm(marker, { force: true })
    await writeFile(configPath, JSON.stringify({
      endpoint, sessionID: session.id, status: statusPath, executable: process.execPath,
      args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, process.env.OPENCODE_HERDR_VIEWER)`],
      env: { OPENCODE_HERDR_VIEWER: "1" }, ...overrides,
    }), { mode: 0o600 })
    const result = await exec(process.execPath, [viewerPath, configPath], { timeout: 15000 })
      .then(({ stderr }) => ({ code: 0, stderr }),
        (error) => ({ code: error.code as number, stderr: error.stderr as string }))
    await assert.rejects(stat(configPath), { code: "ENOENT" })
    assert.equal((await stat(statusPath)).mode & 0o777, 0o600)
    assert.doesNotMatch(result.stderr, /synthetic-viewer-secret/)
    return { ...result, status: JSON.parse(await readFile(statusPath, "utf8")) }
  }

  await t.test("missing or malformed private config fails without spawning", async () => {
    for (const malformed of [false, true]) {
      if (malformed) await writeFile(configPath, "{invalid")
      const error = await exec(process.execPath, [viewerPath, configPath], { timeout: 15000 })
        .then(() => assert.fail("viewer should fail"), (error) => error)
      assert.equal(error.code, 1)
      assert.match(error.stderr, /could not read private launch configuration/)
      await assert.rejects(stat(configPath), { code: "ENOENT" })
      await assert.rejects(stat(statusPath), { code: "ENOENT" })
    }
    assert.equal(requests.length, 0)
  })
  await t.test("missing session refuses to spawn and writes a terminal error", async () => {
    responseCode = 404
    const result = await run()
    assert.equal(result.code, 1)
    assert.deepEqual(result.status, { done: true,
      error: "Existing child session could not be verified; refusing to create a session" })
    await assert.rejects(stat(marker), { code: "ENOENT" })
    assert.equal(requests.at(-1)!.url, "/api/session/ses_child")
    assert.equal(requests.at(-1)!.authorization,
      `Basic ${Buffer.from(`opencode:${endpoint.auth.password}`).toString("base64")}`)
  })
  await t.test("invalid endpoint is refused without making an HTTP request", async () => {
    const before = requests.length
    const result = await run({ endpoint: { url: "http://remote.example" } })
    assert.equal(result.code, 1)
    assert.equal(result.status.done, true)
    assert.equal(requests.length, before)
    await assert.rejects(stat(marker), { code: "ENOENT" })
  })
  await t.test("verified session spawns with viewer environment and exits successfully", async () => {
    responseCode = 200
    const result = await run()
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(result.status, { done: true })
    assert.equal(await readFile(marker, "utf8"), "1")
  })
  await t.test("nonzero process exit is recorded and propagated", async () => {
    const result = await run({ args: ["-e", "process.exit(3)"] })
    assert.equal(result.code, 3, result.stderr)
    assert.deepEqual(result.status, { done: true, error: "OpenCode exited (3)" })
  })
  await t.test("spawn failure writes a terminal error without leaking config", async () => {
    const result = await run({ executable: join(dir, "missing-executable") })
    assert.equal(result.code, 1)
    assert.deepEqual(result.status, { done: true, error: "OpenCode executable could not start" })
  })
})
