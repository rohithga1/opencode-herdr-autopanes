import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtemp, readFile, writeFile, rm, chmod, stat, readdir } from "node:fs/promises"
import { join } from "node:path"
import { Herdr } from "../src/herdr.ts"

test("Herdr argv, private auth file, failed run cleanup and late startup", async () => {
  const dir = await mkdtemp("/tmp/opencode/autopanes-test-")
  const original = { ...process.env }
  const pending = new Map<string, number>()
  const reports: string[] = []
  try {
    const binary = join(dir, "herdr")
    await writeFile(binary, `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(dir, "calls"))}, JSON.stringify(args)+'\\n');
if(args[1]==='run' && process.env.FAIL_RUN==='1') process.exit(1);
if(['run','close'].includes(args[1])) process.exit(0);
console.log(JSON.stringify({result: args[1]==='list' ? {panes:[]} : {pane:{pane_id:'w1:p2'}}}));
`)
    await chmod(binary, 0o700)
    Object.assign(process.env, {
      PATH: `${dir}:${original.PATH}`, HERDR_SOCKET_PATH: "/caller/socket",
      HERDR_PANE_ID: "w1:p1", HERDR_WORKSPACE_ID: "w1",
      OPENCODE_CLI_CONFIG_CONTENT: JSON.stringify({
        animations: false, tabs: { enabled: true, layout: "vertical" }, plugins: ["./example"],
      }),
    })
    const session = { id: "ses_actual", title: "subagent", location: { directory: "/project with 'quotes'" } }
    const endpoint = { url: "http://localhost:4096", auth: { type: "basic" as const, username: "opencode", password: "secret-not-in-argv" } }
    const h = new Herdr((m) => reports.push(m), pending, "split")
    await h.launch(session, "ocap:owner:ses_actual subagent", endpoint)
    const calls = (await readFile(join(dir, "calls"), "utf8")).trim().split("\n").map((s) => JSON.parse(s) as string[])
    assert.deepEqual(calls[0], ["pane", "split", "--pane", "w1:p1", "--direction", "right",
      "--cwd", session.location.directory, "--env", "OPENCODE_HERDR_VIEWER=1", "--no-focus"])
    assert.deepEqual(calls[1], ["pane", "rename", "w1:p2", "subagent"])
    assert.ok(calls[2]!.includes("ocap_owner=ocap:owner:"))
    assert.equal(calls[3]![1], "run")
    assert.equal(JSON.stringify(calls).includes(endpoint.auth.password), false)
    const launchDir = [...pending.keys()][0]!
    assert.equal((await stat(launchDir)).mode & 0o777, 0o700)
    assert.equal((await stat(join(launchDir, "launch.json"))).mode & 0o777, 0o600)
    const config = JSON.parse(await readFile(join(launchDir, "launch.json"), "utf8"))
    assert.equal(config.executable, process.execPath)
    assert.deepEqual(config.args, ["--server", endpoint.url, "--session", session.id, session.location.directory])
    assert.equal(config.env.OPENCODE_HERDR_VIEWER, "1")
    assert.equal(config.env.OPENCODE_HERDR_SESSION_ID, session.id)
    assert.equal(config.env.OPENCODE_HERDR_OWNER_PANE_ID, "w1:p1")
    assert.deepEqual(JSON.parse(config.env.OPENCODE_CLI_CONFIG_CONTENT), {
      animations: false, tabs: { enabled: false, layout: "vertical" }, plugins: ["./example"],
    })
    assert.equal(config.env.OPENCODE_PASSWORD, endpoint.auth.password)
    pending.set(launchDir, Date.now() - 31000)
    await h.check()
    assert.equal(pending.size, 0)
    assert.match(reports[0]!, /did not acknowledge startup/)
    const beforeTabs = calls.length
    const tabs = new Herdr((m) => reports.push(m), pending)
    await tabs.launch(session, "ocap:owner:ses_actual Read license", endpoint)
    const tabCalls = (await readFile(join(dir, "calls"), "utf8")).trim().split("\n")
      .map((s) => JSON.parse(s) as string[]).slice(beforeTabs)
    assert.deepEqual(tabCalls[0], ["tab", "create", "--workspace", "w1", "--label", "Read license",
      "--cwd", session.location.directory, "--env", "OPENCODE_HERDR_VIEWER=1", "--no-focus"])
    assert.ok(tabCalls.every((args) => !(args[0] === "pane" && ["split", "zoom", "focus", "resize"].includes(args[1]!))))
    assert.ok(tabCalls[2]!.includes("hs_parent=w1:p1"))
    for (const path of pending.keys()) await rm(path, { recursive: true, force: true })
    pending.clear()
    process.env.FAIL_RUN = "1"
    const failed = new Herdr((m) => reports.push(m), pending)
    await assert.rejects(failed.launch(session, "ocap:owner:ses_actual subagent", endpoint), /Herdr pane run failed/)
    assert.equal(pending.size, 0)
    const all = await readFile(join(dir, "calls"), "utf8")
    assert.ok(all.includes('["pane","close","w1:p2"]'))
    process.env.PATH = dir + "/missing"
    await assert.rejects(new Herdr(() => {}).list(), /Herdr pane list failed/)
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key]
    Object.assign(process.env, original)
    for (const path of pending.keys()) await rm(path, { recursive: true, force: true })
    await rm(dir, { recursive: true, force: true })
  }
})

test("Herdr metadata round-trips, status updates are selective, and launch failures clean up", async (t) => {
  const dir = await mkdtemp("/tmp/opencode/herdr-metadata-test-")
  const original = { ...process.env }
  const stateFile = join(dir, "state.json")
  const callsFile = join(dir, "calls")
  const pending = new Map<string, number>()
  t.after(async () => {
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key]
    Object.assign(process.env, original)
    await rm(dir, { recursive: true, force: true })
  })
  await writeFile(join(dir, "herdr"), `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const path = ${JSON.stringify(stateFile)};
const state = JSON.parse(fs.readFileSync(path, "utf8"));
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + "\\n");
if (state.fail === args.slice(0, 2).join(" ")) {
  console.error("private-secret-never-report");
  process.exit(1);
}
let result;
if (args[1] === "create" || args[1] === "split") {
  state.panes.push({pane_id: "viewer", label: args[args.indexOf("--label") + 1], tokens: {}});
  result = {root_pane: {pane_id: "viewer"}};
}
if (args[1] === "rename") state.panes.find(p => p.pane_id === args[2]).label = args[3];
if (args[1] === "report-metadata") {
  const tokens = state.panes.find(p => p.pane_id === args[2]).tokens;
  args.forEach((arg, i) => {
    if (arg !== "--token") return;
    const token = args[i + 1], index = token.indexOf("=");
    tokens[token.slice(0, index)] = token.slice(index + 1);
  });
}
if (args[1] === "list") result = state.malformed ? {panes: {}} : {panes: state.panes};
fs.writeFileSync(path, JSON.stringify(state));
console.log(JSON.stringify({result}));
`)
  await chmod(join(dir, "herdr"), 0o700)
  Object.assign(process.env, { PATH: `${dir}:${original.PATH}`, OPENCODE_TMP_DIR: dir,
    HERDR_WORKSPACE_ID: "w1", HERDR_PANE_ID: "owner" })
  const setState = (state: object) => writeFile(stateFile, JSON.stringify(state))
  const calls = async () => (await readFile(callsFile, "utf8")).trim().split("\n").map((s) => JSON.parse(s) as string[])
  const session = { id: "ses_child", location: { directory: "/project" } }
  const endpoint = { url: "http://localhost:4096" }
  const h = new Herdr(() => {}, pending)
  await setState({ panes: [] })
  await h.launch(session, "ocap:owner:ses_child Read code", endpoint)
  const [pane] = await h.list()
  assert.equal(pane!.label, "Read code")
  assert.equal(pane!.tokens!.ocap_owner, "ocap:owner:")
  assert.equal(pane!.tokens!.ocap_session, "ses_child")

  await t.test("no writes or status computation for missing/matching panes", async () => {
    const before = (await calls()).length
    const unexpected = async (): Promise<string> => { throw new Error("should not compute status") }
    await h.status("ocap:other:", session.id, unexpected)
    await h.status("ocap:owner:", "ses_other", unexpected)
    await h.status("ocap:owner:", session.id, "working")
    assert.deepEqual((await calls()).slice(before).map((args) => args.slice(0, 2)),
      Array.from({ length: 3 }, () => ["pane", "list"]))
  })
  await t.test("changed status survives optional refresh failure and preserves ownership", async () => {
    await setState({ panes: [pane], fail: "plugin action" })
    await h.status("ocap:owner:", session.id, async () => "done")
    const [current] = await h.list()
    assert.equal(current!.tokens!.ocap_status, "done")
    assert.equal(current!.tokens!.ocap_owner, "ocap:owner:")
    assert.equal(current!.tokens!.ocap_session, session.id)
    assert.ok((await calls()).some((args) => args.includes("ocap_status=done")))
  })
  await t.test("malformed list responses are rejected", async () => {
    await setState({ panes: [], malformed: true })
    await assert.rejects(h.list(), /Unexpected Herdr pane list response/)
  })
  // Remove the successful launch's private directory before checking failure cleanup.
  for (const path of pending.keys()) await rm(path, { recursive: true, force: true })
  pending.clear()
  await t.test("failure before pane creation removes private config without closing another pane", async () => {
    await setState({ panes: [], fail: "tab create" })
    const before = (await calls()).length
    await assert.rejects(h.launch(session, "ocap:owner:ses_child title", endpoint), (error: Error) => {
      assert.equal(error.message, "Herdr tab create failed (missing binary, unavailable socket, timeout, or CLI error).")
      return true
    })
    assert.equal(pending.size, 0)
    assert.deepEqual((await readdir(dir)).filter((name) => name.startsWith("herdr-viewer-")), [])
    assert.equal((await calls()).slice(before).some((args) => args[1] === "close"), false)
  })
  await t.test("remote workspace refusal happens before calling Herdr", async () => {
    const before = (await calls()).length
    await assert.rejects(h.launch({ ...session, location: { ...session.location, workspaceID: "remote" } },
      "ocap:owner:ses_child title", endpoint), /Remote workspace locations are not supported/)
    assert.equal((await calls()).length, before)
    assert.equal(pending.size, 0)
  })
  await t.test("malformed inherited CLI settings fail without disclosing their contents or creating panes", async () => {
    const before = (await calls()).length
    for (const value of ['{"private-secret":', "null", "[]", '{"tabs":"invalid"}']) {
      process.env.OPENCODE_CLI_CONFIG_CONTENT = value
      await assert.rejects(new Herdr(() => {}, pending).launch(session, "ocap:owner:ses_child title", endpoint),
        { message: "Invalid inherited CLI configuration; refusing viewer launch" })
    }
    assert.equal((await calls()).length, before)
    assert.equal(pending.size, 0)
    assert.deepEqual((await readdir(dir)).filter((name) => name.startsWith("herdr-viewer-")), [])
  })
})

test("viewer launch status reports terminal errors once, cleans done directories, and tolerates startup", async (t) => {
  const root = await mkdtemp("/tmp/opencode/herdr-status-test-")
  t.after(() => rm(root, { recursive: true, force: true }))
  const pending = new Map<string, number>()
  const reports: string[] = []
  const h = new Herdr((message) => reports.push(message), pending)
  const dir = await mkdtemp(join(root, "launch-"))
  pending.set(dir, Date.now())
  await h.check()
  assert.deepEqual(reports, [])
  assert.equal(pending.has(dir), true)
  await writeFile(join(dir, "status.json"), "{malformed")
  await h.check()
  assert.deepEqual(reports, ["Could not read viewer launch status."])
  assert.equal(pending.has(dir), true)
  await writeFile(join(dir, "status.json"), JSON.stringify({ started: true }))
  await h.check()
  assert.equal(reports.length, 1)
  assert.equal(pending.has(dir), true)
  await writeFile(join(dir, "status.json"), JSON.stringify({ done: true, error: "test failure" }))
  await h.check()
  await h.check()
  assert.equal(reports.length, 2)
  assert.match(reports[1]!, /Herdr viewer failed: test failure/)
  assert.equal(pending.size, 0)
  await assert.rejects(stat(dir), { code: "ENOENT" })
  const success = await mkdtemp(join(root, "success-"))
  pending.set(success, Date.now())
  await writeFile(join(success, "status.json"), JSON.stringify({ done: true }))
  await h.check()
  assert.equal(pending.size, 0)
  assert.equal(reports.length, 2)
  await assert.rejects(stat(success), { code: "ENOENT" })
})
