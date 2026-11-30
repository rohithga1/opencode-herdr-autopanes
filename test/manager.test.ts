import assert from "node:assert/strict"
import { test } from "node:test"
import { execFileSync } from "node:child_process"
import { Manager, closeSummaryMessage, enabled, newState, owns, type Pane, type Session } from "../src/manager.ts"
import { quote } from "../src/herdr.ts"

function harness(max = 4) {
  const state = newState()
  state.owner = "root"
  const sessions = new Map<string, Session>()
  for (const [id, parentID] of [
    ["root", undefined], ["a", "root"], ["b", "root"], ["nested", "a"],
    ["other", undefined], ["outsider", "other"], ["cycle", "cycle"],
  ]) sessions.set(id!, { id: id!, parentID, location: { directory: "/project" } })
  let panes: Pane[] = []
  const launches: string[] = []
  const reports: string[] = []
  const dismissed = new Set<string>()
  let fail = false
  let active = 0
  let peak = 0
  const io = {
    prefix: "ocap:owner:",
    max,
    get: async (id: string) => {
      const session = sessions.get(id)
      if (!session) throw new Error("missing session")
      return session
    },
    list: async () => panes,
    launch: async (session: Session, label: string) => {
      peak = Math.max(peak, ++active)
      await new Promise<void>((resolve) => setImmediate(resolve))
      active--
      if (fail) throw new Error("launch failed")
      launches.push(session.id)
      panes.push({ pane_id: `pane-${session.id}`, label: label.slice(label.indexOf(" ") + 1),
        tokens: { ocap_owner: io.prefix, ocap_session: session.id, ocap_status: "working" } })
    },
    close: async (id: string) => { panes = panes.filter((p) => p.pane_id !== id) },
    report: (message: string) => { reports.push(message) },
    isDismissed: (id: string) => dismissed.has(id),
    setDismissed: async (id: string, value: boolean) => {
      if (value) dismissed.add(id)
      else dismissed.delete(id)
    },
  }
  const manager = new Manager(state, io)
  return { state, io, manager, sessions, launches, reports, dismissed, panes: () => panes,
    closeAll: () => { panes = [] }, setFail: (value: boolean) => { fail = value }, peak: () => peak }
}

test("only direct/deep descendants; unrelated, owner and cyclic sessions excluded", async () => {
  const h = harness()
  await Promise.all(["root", "a", "nested", "outsider", "other", "cycle"].map((id) => h.manager.consider(id)))
  assert.deepEqual(h.launches, ["a", "nested"])
})

test("cleanup, close-completed and automatic closure remain dismissed after a fresh process state", async (t) => {
  for (const action of ["cleanup", "closeCompleted", "sweep"] as const) {
    await t.test(action, async () => {
      const h = harness()
      await h.manager.consider("a")
      h.panes()[0]!.tokens!.ocap_status = "done"
      const manager = new Manager(h.state, { ...h.io, safeToClose: async () => true })
      if (action === "sweep") await manager.sweep(0)
      else await manager[action]()
      assert.equal(h.panes().length, 0)
      assert.equal(h.dismissed.has("a"), true)
      manager.dispose()
      const fresh = newState()
      fresh.owner = "root"
      const reopened = new Manager(fresh, h.io)
      await reopened.consider("a")
      assert.deepEqual(h.launches, ["a"], "dismissed child must not reopen after restart")
      await reopened.consider("b")
      assert.deepEqual(h.launches, ["a", "b"], "new children still open normally")
      await reopened.retry(["a"])
      assert.equal(h.dismissed.has("a"), false)
      assert.deepEqual(h.launches, ["a", "b", "a"])
    })
  }
})

test("dismissal is saved before closure and storage failures keep the pane open", async () => {
  const h = harness()
  await h.manager.consider("a")
  h.panes()[0]!.tokens!.ocap_status = "done"
  let closes = 0
  const manager = new Manager(h.state, { ...h.io, safeToClose: async () => true,
    setDismissed: async () => { throw new Error("Could not save dismissal") },
    close: async () => { closes++ },
  })
  assert.deepEqual(await manager.closeCompleted(), { closed: 0, skipped: {}, failed: 1 })
  assert.equal(closes, 0)
  assert.equal(h.panes().length, 1)
  assert.match(h.reports[0]!, /Could not save dismissal/)
})

test("failed closes roll back only newly recorded dismissals", async () => {
  for (const alreadyDismissed of [false, true]) {
    const h = harness()
    await h.manager.consider("a")
    h.panes()[0]!.tokens!.ocap_status = "done"
    if (alreadyDismissed) h.dismissed.add("a")
    let savedBeforeClose = false
    const manager = new Manager(h.state, { ...h.io, safeToClose: async () => true,
      close: async () => {
        savedBeforeClose = h.dismissed.has("a")
        throw new Error("Herdr unavailable")
      },
    })
    assert.deepEqual(await manager.closeCompleted(), { closed: 0, skipped: {}, failed: 1 })
    assert.equal(savedBeforeClose, true, "persist before sending close")
    assert.equal(h.dismissed.has("a"), alreadyDismissed)
    assert.equal(h.panes().length, 1)
  }
})

test("completion closing rechecks safety after saving a dismissal and rolls it back if state changed", async () => {
  for (const change of ["working", "focused", "owner", "session", "native", "list"]) {
    const h = harness()
    await h.manager.consider("a")
    const pane = h.panes()[0]!
    pane.tokens!.ocap_status = "done"
    let safe = true
    let available = true
    const manager = new Manager(h.state, { ...h.io, safeToClose: async () => safe,
      list: async () => {
        if (!available) throw new Error("Herdr unavailable")
        return h.io.list()
      },
      setDismissed: async (id, value) => {
        await h.io.setDismissed(id, value)
        if (!value) return
        if (change === "working") pane.tokens!.ocap_status = "working"
        if (change === "focused") pane.focused = true
        if (change === "owner") pane.tokens!.ocap_owner = "ocap:other:"
        if (change === "session") pane.tokens!.ocap_session = "b"
        if (change === "native") safe = false
        if (change === "list") available = false
      },
    })
    const summary = await manager.closeCompleted()
    assert.equal(summary.closed, 0, change)
    assert.equal(summary.failed, 0, change)
    assert.equal(Object.values(summary.skipped).reduce((sum, n) => sum + n, 0), 1, change)
    assert.equal(h.panes().length, 1, change)
    assert.equal(h.dismissed.has("a"), false, change)
  }
})

test("concurrent duplicates deduplicate by identity and serialize layout", async () => {
  const h = harness()
  await Promise.all(Array.from({ length: 30 }, (_, i) => h.manager.consider(i % 2 ? "a" : "b")))
  assert.deepEqual(h.launches, ["b", "a"])
  assert.equal(h.peak(), 1)
})

test("retained panes count, overflow reports without stopping work", async () => {
  const h = harness(1)
  await h.manager.consider("a")
  await h.manager.consider("b")
  assert.deepEqual(h.launches, ["a"])
  assert.match(h.reports[0]!, /pane limit 1.*Agent continues normally/)
  h.closeAll()
  await h.manager.retry(["b"])
  assert.deepEqual(h.launches, ["a", "b"])
})

test("manual close does not cause automatic reopen", async () => {
  const h = harness()
  await h.manager.consider("a")
  h.closeAll()
  await h.manager.consider("a")
  assert.equal(h.launches.length, 1)
  await h.manager.consider("b")
  assert.equal(h.panes().length, 1)
})

test("targeted recovery reopens only the requested closed viewer", async () => {
  const h = harness()
  await h.manager.consider("a")
  await h.manager.consider("b")
  await h.io.close("pane-a")
  await h.manager.retry(["a"])
  assert.deepEqual(h.launches, ["a", "b", "a"])
  assert.equal(h.state.seen.has("b"), true)
  assert.equal(h.panes().filter((p) => p.pane_id === "pane-b").length, 1)
})

test("metadata ownership survives readable labels; cleanup isolates terminal groups", async () => {
  const h = harness()
  h.panes().push(
    { pane_id: "owned", label: "Read license", tokens: { ocap_owner: h.io.prefix, ocap_session: "a" } },
    { pane_id: "other", label: "Read license", tokens: { ocap_owner: "ocap:other:", ocap_session: "a" } },
  )
  assert.equal(owns(h.panes()[0]!, h.io.prefix), true)
  await h.manager.consider("a")
  assert.deepEqual(h.launches, [])
  await h.manager.cleanup()
  assert.deepEqual(h.panes().map((p) => p.pane_id), ["other"])
})

test("auto-close delay resets while inspected; active/blocked/unknown or unsafe sessions never close", async () => {
  const h = harness()
  const p: Pane = { pane_id: "viewer", label: "Task", agent_status: "done",
    tokens: { ocap_owner: h.io.prefix, ocap_session: "a" } }
  h.panes().push(p)
  let safe = true
  const manager = new Manager(h.state, { ...h.io, safeToClose: async () => safe })
  await manager.sweep(1000, 0)
  await manager.sweep(1000, 500)
  assert.equal(h.panes().length, 1)
  p.focused = true
  await manager.sweep(1000, 2000)
  p.focused = false
  await manager.sweep(1000, 3000)
  assert.equal(h.panes().length, 1)
  safe = false
  await manager.sweep(1000, 5000)
  safe = true
  for (const status of ["working", "blocked", "unknown"]) {
    p.agent_status = status
    await manager.sweep(0, 6000)
    assert.equal(h.panes().length, 1)
  }
  p.agent_status = "done"
  await manager.sweep(1000, 7000)
  await manager.sweep(1000, 8000)
  assert.equal(h.panes().length, 0)
})

test("auto-close rechecks focus and native safety immediately before closing", async () => {
  const h = harness()
  const pane: Pane = { pane_id: "viewer", agent_status: "done",
    tokens: { ocap_owner: h.io.prefix, ocap_session: "a" } }
  h.panes().push(pane)
  let reads = 0
  const manager = new Manager(h.state, { ...h.io, list: async () => {
    if (++reads === 2) pane.focused = true
    return h.panes()
  }, safeToClose: async () => true })
  await manager.sweep(0)
  assert.equal(h.panes().length, 1)
})

test("unloading during the final completion check leaves the viewer intact", async () => {
  const h = harness()
  h.panes().push({ pane_id: "viewer", agent_status: "done",
    tokens: { ocap_owner: h.io.prefix, ocap_session: "a" } })
  let checks = 0
  const manager = new Manager(h.state, { ...h.io, safeToClose: async () => {
    if (++checks === 2) manager.dispose()
    return true
  } })
  await manager.sweep(0)
  assert.equal(checks, 2)
  assert.equal(h.panes().length, 1)
})
test("mismatched server session identity is refused", async () => {
  const h = harness()
  h.sessions.set("a", { id: "b", parentID: "root", location: { directory: "/project" } })
  await h.manager.consider("a")
  assert.deepEqual(h.launches, [])
  assert.match(h.reports[0]!, /identity mismatch/)
})

test("titles have terminal controls removed and remain data, not shell commands", async () => {
  const h = harness()
  h.sessions.get("a")!.title = "\x1b\u009b$(echo not-executed) 'title'"
  await h.manager.consider("a")
  assert.match(h.panes()[0]!.label!, /\$\(echo not-executed\)/)
  assert.doesNotMatch(h.panes()[0]!.label!, /[\x00-\x1f\x7f-\x9f]/)
})
test("launch and lookup failures are contained; explicit retry works", async () => {
  const h = harness()
  h.setFail(true)
  await Promise.all([h.manager.consider("a"), h.manager.consider("a"), h.manager.consider("missing")])
  assert.equal(h.reports.length, 2)
  h.setFail(false)
  await h.manager.retry(["a"])
  assert.deepEqual(h.launches, ["a"])
})

test("missing Herdr discovery is reported only once for concurrent duplicate events", async () => {
  const h = harness()
  h.io.list = async () => { throw new Error("Herdr unavailable") }
  await Promise.all(Array.from({ length: 20 }, () => h.manager.consider("a")))
  assert.equal(h.reports.length, 1)
  assert.deepEqual(h.launches, [])
})

test("child events before owner capture are deferred rather than lost", async () => {
  const h = harness()
  h.state.owner = undefined
  await Promise.all([h.manager.consider("a"), h.manager.consider("root")])
  assert.deepEqual(h.launches, [])
  assert.equal(h.state.seen.has("a"), false)
  h.state.owner = "root"
  await h.manager.recover()
  assert.deepEqual(h.launches, ["a"])
  assert.equal(h.state.retryAt.size, 0)
})

test("transient launch/discovery/lookup failures retry after cooldown, without reopening manually closed viewers", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 100000 })
  for (const failure of ["launch", "list", "get"]) {
    const h = harness()
    const list = h.io.list
    const get = h.io.get
    if (failure === "launch") h.setFail(true)
    if (failure === "list") h.io.list = async () => { throw new Error("Herdr unavailable") }
    if (failure === "get") h.io.get = async () => { throw new Error("Session not projected yet") }
    await Promise.all(Array.from({ length: 10 }, () => h.manager.consider("a")))
    assert.equal(h.reports.length, 1, failure)
    assert.deepEqual(h.launches, [])
    h.setFail(false)
    h.io.list = list
    h.io.get = get
    await h.manager.recover()
    assert.deepEqual(h.launches, [])
    t.mock.timers.tick(5000)
    await h.manager.recover()
    assert.deepEqual(h.launches, ["a"], failure)
    assert.equal(h.state.retryAt.size, 0)
    h.closeAll()
    t.mock.timers.tick(5000)
    await h.manager.recover()
    await h.manager.consider("a")
    assert.deepEqual(h.launches, ["a"], "manual closure must not reopen")
  }
})

test("retry recovery rechecks owned panes after an ambiguous launch failure and survives reload", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 100000 })
  const h = harness()
  const manager = new Manager(h.state, { ...h.io, launch: async () => {
    h.panes().push({ pane_id: "existing", label: "Task",
      tokens: { ocap_owner: h.io.prefix, ocap_session: "a" } })
    throw new Error("run acknowledgement lost")
  } })
  await manager.consider("a")
  manager.dispose()
  t.mock.timers.tick(5000)
  await new Manager(h.state, h.io).recover()
  assert.equal(h.state.retryAt.size, 0)
  assert.equal(h.panes().length, 1)
  assert.deepEqual(h.launches, [])
})

test("reload generations share queue and claims; disposed queued work does not launch", async () => {
  const h = harness()
  const one = h.manager.consider("a")
  await one
  h.manager.dispose()
  const next = new Manager(h.state, h.io)
  await Promise.all([h.manager.consider("b"), next.consider("a"), next.consider("b")])
  assert.deepEqual(h.launches, ["a", "b"])
  assert.equal(h.peak(), 1)
})

test("retained ownership tokens deduplicate after a fresh TUI state", async () => {
  const h = harness()
  await h.manager.consider("a")
  assert.equal(h.panes()[0]!.label, "subagent")
  assert.deepEqual(h.panes()[0]!.tokens, {
    ocap_owner: h.io.prefix, ocap_session: "a", ocap_status: "working",
  })
  const fresh = newState()
  fresh.owner = "root"
  await new Manager(fresh, h.io).consider("a")
  assert.equal(h.launches.length, 1)
})

test("legacy prefixed labels still deduplicate without metadata", async () => {
  const h = harness()
  h.panes().push({ pane_id: "legacy", label: `${h.io.prefix}a subagent` })
  await h.manager.consider("a")
  assert.deepEqual(h.launches, [])
})

test("completion closing refuses changed ownership or session identity on the final listing", async () => {
  for (const tokens of [
    { ocap_owner: "ocap:owner:", ocap_session: "b" },
    { ocap_owner: "ocap:other:", ocap_session: "a" },
    { ocap_owner: "ocap:owner:", ocap_session: "" },
  ]) {
    const h = harness()
    const pane: Pane = { pane_id: "viewer", tokens: {
      ocap_owner: h.io.prefix, ocap_session: "a", ocap_status: "done",
    } }
    h.panes().push(pane)
    let reads = 0
    const manager = new Manager(h.state, { ...h.io, list: async () => {
      if (++reads === 2) pane.tokens = { ...tokens, ocap_status: "done" }
      return h.panes()
    }, safeToClose: async () => true })
    const summary = await manager.closeCompleted()
    assert.equal(h.panes().length, 1)
    assert.equal(summary.skipped["viewer changed or ownership became uncertain"], 1)
    assert.equal(h.state.completed.has("viewer"), false)
  }
})

test("close completed contains listing and close failures and processes remaining panes", async () => {
  const h = harness()
  for (const id of ["a", "b"]) h.panes().push({
    pane_id: id, tokens: { ocap_owner: h.io.prefix, ocap_session: id, ocap_status: "done" },
  })
  const manager = new Manager(h.state, { ...h.io, safeToClose: async () => true,
    close: async (id) => { if (id === "a") throw new Error("close failed"); await h.io.close(id) },
  })
  assert.deepEqual(await manager.closeCompleted(), { closed: 1, skipped: {}, failed: 1 })
  assert.deepEqual(h.panes().map((p) => p.pane_id), ["a"])
  assert.match(h.reports[0]!, /Could not close a/)
  const unavailable = new Manager(h.state, { ...h.io, safeToClose: async () => true,
    list: async () => { throw new Error("list failed") },
  })
  assert.deepEqual(await unavailable.closeCompleted(), {
    closed: 0, skipped: { "state/API could not be verified": 1 }, failed: 0,
  })
})

test("cleanup closes only this context's owned panes, preserves seen claims", async () => {
  const h = harness()
  h.panes().push({ pane_id: "user", label: "user" }, { pane_id: "other", label: "ocap:other:a other" })
  await h.manager.consider("a")
  await h.manager.cleanup()
  assert.deepEqual(h.panes().map((p) => p.pane_id), ["user", "other"])
  assert.match(h.reports.at(-1)!, /Viewer tabs closed\. Conversations preserved; any active work continues\./)
  await h.manager.consider("a")
  assert.equal(h.launches.length, 1)
})

test("close completed is scoped, preserves active work, inspection and pinned viewers", async () => {
  const h = harness()
  const ownDone: Pane = { pane_id: "own-done", agent_status: "done",
    tokens: { ocap_owner: h.io.prefix, ocap_session: "a", ocap_status: "done" } }
  const ownRunning: Pane = { pane_id: "own-running", agent_status: "working",
    tokens: { ocap_owner: h.io.prefix, ocap_session: "b", ocap_status: "working" } }
  const ownInspected: Pane = { pane_id: "own-inspected", focused: true, agent_status: "done",
    tokens: { ocap_owner: h.io.prefix, ocap_session: "nested", ocap_status: "done" } }
  const foreign: Pane = { pane_id: "foreign-done", agent_status: "done",
    tokens: { ocap_owner: "ocap:other:", ocap_session: "a", ocap_status: "done" } }
  h.panes().push(ownDone, ownRunning, ownInspected, foreign)
  const pinned = new Set(["own-inspected"])
  const manager = new Manager(h.state, {
    ...h.io,
    safeToClose: async (id) => id === "a" || id === "nested",
    canClosePane: (pane) => pinned.has(pane.pane_id) ? "explicitly pinned" : true,
  })
  const summary = await manager.closeCompleted()
  assert.deepEqual(h.panes().map((pane) => pane.pane_id),
    ["own-running", "own-inspected", "foreign-done"])
  assert.deepEqual(summary, {
    closed: 1,
    skipped: {
      "native work still running or blocked": 1,
      "currently inspected": 1,
    },
    failed: 0,
  })
  assert.match(closeSummaryMessage(summary),
    /Closed 1 completed viewer tab; skipped 2 \(native work still running or blocked: 1, currently inspected: 1\); closure failures: 0\./)
})

test("close completed fails closed when completion cannot be verified", async () => {
  const h = harness()
  h.panes().push({ pane_id: "uncertain", agent_status: "done",
    tokens: { ocap_owner: h.io.prefix, ocap_session: "a", ocap_status: "done" } })
  const manager = new Manager(h.state, {
    ...h.io,
    safeToClose: async () => { throw new Error("server unavailable") },
  })
  await manager.closeCompleted()
  assert.equal(h.panes().length, 1)
})

test("viewer marker prevents recursion; missing Herdr context stays inert", () => {
  const env = { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_SOCKET_PATH: "/socket" }
  assert.equal(enabled(env), true)
  assert.equal(enabled({ ...env, OPENCODE_HERDR_VIEWER: "1" }), false)
  assert.equal(enabled({}), false)
  assert.equal(enabled({ ...env, HERDR_SOCKET_PATH: "" }), false)
})

test("POSIX shell construction round-trips metacharacters without evaluation", () => {
  const input = "a 'quote'\n$(echo should-not-run); `id` \" $HOME"
  const output = execFileSync("/bin/sh", ["-c", `printf '%s' ${quote(input)}`], { encoding: "utf8" })
  assert.equal(output, input)
})
