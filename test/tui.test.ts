import assert from "node:assert/strict"
import { test, type TestContext } from "node:test"
import { registerHooks } from "node:module"
import type { Plugin } from "@opencode/plugin/tui"
import { Herdr } from "../src/herdr.ts"
import { Manager, newState, type Pane } from "../src/manager.ts"
import { FocusGuard } from "../src/focus.ts"

// Plugin.define is an identity function. Stub only the host entrypoint, whose
// Solid peer is supplied by OpenCode rather than this dependency-free test run.
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@opencode/plugin/tui") return {
      url: "data:text/javascript,export const Plugin = { define: plugin => plugin }", shortCircuit: true,
    }
    return next(specifier, context)
  },
})
const plugin = (await import("../src/tui.ts")).default
hook.deregister()

const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
type Command = { id: string; slash?: { name: string; aliases?: string[] }; run(input?: string): unknown }
type Route = ReturnType<Plugin.Context["ui"]["router"]["current"]>

function harness(t: TestContext, options: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = {},
  durable: Record<string, string[]> = {}) {
  const original = { ...process.env }
  Object.assign(process.env, { HERDR_ENV: "1", HERDR_SOCKET_PATH: "/nonexistent-autopanes-test-socket",
    HERDR_PANE_ID: "owner-pane", HERDR_WORKSPACE_ID: "workspace", OPENCODE_HERDR_VIEWER: "0",
    OPENCODE_HERDR_SESSION_ID: "", ...env })
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key]
    Object.assign(process.env, original)
  })
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 100000 })
  const commands: Command[] = []
  const messages: string[] = []
  const handlers = new Map<string, (event: { data: Record<string, unknown> }) => void>()
  const state = newState()
  let route: Route = { type: "session", sessionID: "ses_owner" }
  const navigations: Route[] = []
  const family: string[] = []
  const ctx = {
    options,
    keymap: { layer: (factory: () => { commands: Command[] }) => { commands.push(...factory().commands) } },
    storage: {
      memory: () => [{ state }],
      store: () => [durable, async (mutation: (draft: typeof durable) => void) => { mutation(durable) }],
    },
    data: { session: { family: () => family }, on: (type: string, handler: (event: { data: Record<string, unknown> }) => void) => {
      handlers.set(type, handler)
      return () => { handlers.delete(type) }
    } },
    ui: {
      router: { current: () => route, navigate: (value: Route) => {
        navigations.push(value)
        route = value
      } },
      toast: { show: ({ message }: { message: string }) => { messages.push(message) } },
      dialog: { confirm: async () => true },
    },
    client: {
      session: {
        get: async ({ sessionID }: { sessionID: string }) => ({
          id: sessionID, parentID: sessionID === "ses_owner" ? undefined : "ses_owner",
          title: "Task", location: { directory: "/project" },
          time: { idle: 2, busy: 1 }, outcome: "succeeded",
        }),
        active: async () => ({}),
      },
      shell: { list: async () => ({ data: [] }) },
      permission: { request: { list: async () => ({ data: [] }) } },
      form: { list: async () => ({ data: [] }) },
    },
  }
  t.mock.method(Herdr.prototype, "describeOwner", async () => {})
  t.mock.method(Herdr.prototype, "check", async () => {})
  return { ctx: ctx as unknown as Plugin.Context, commands, messages, handlers, state, family, navigations,
    setRoute: (value: Route) => { route = value },
    run: (suffix: string, input?: string) => {
      const command = commands.find((c) => c.id === `herdr-autopanes.${suffix}`)
      assert.ok(command, `missing command ${suffix}`)
      return command.run(input)
    },
    emit: (type: string, data: Record<string, unknown>) => {
      assert.ok(handlers.has(type), `missing handler ${type}`)
      handlers.get(type)!({ data })
    },
  }
}

test("TUI recursion/context gates and invalid options register status only", async (t) => {
  for (const [options, env, expected] of [
    [{}, { OPENCODE_HERDR_VIEWER: "1" }, "Viewer: recursive pane creation disabled."],
    [{}, { HERDR_ENV: "0" }, "Inactive: not in a Herdr pane."],
    [{}, { HERDR_WORKSPACE_ID: "" }, "Missing caller workspace context"],
    [{ mode: "grid" }, {}, "Invalid mode"],
    [{ closeOnCompletion: "yes" }, {}, "Invalid mode"],
    ...[NaN, -1, Infinity].map((value) => [{ closeDelaySeconds: value }, {}, "Invalid mode"]),
    ...[0, 1.5, 1e21].map((value) => [{ maxPanes: value }, {}, "maxPanes must be a positive integer"]),
  ] as [Record<string, unknown>, NodeJS.ProcessEnv, string][]) {
    await t.test(JSON.stringify([options, env]), async (t) => {
      const h = harness(t, options, env)
      assert.equal(await plugin.setup(h.ctx), undefined)
      assert.equal(h.commands.length, 1)
      assert.equal(h.handlers.size, 0)
      await h.run("status")
      assert.ok(h.messages.some((m) => m.includes(expected)), h.messages.join("\n"))
    })
  }
})

test("close commands persist dismissals and a new TUI does not recreate cached closed children", async (t) => {
  for (const command of ["cleanup", "close-completed"]) {
    await t.test(command, async (t) => {
      let durable: Record<string, string[]> = { ses_elsewhere: ["ses_foreign"] }
      let panes: Pane[] = []
      let prefix = ""
      await t.test("close and save", async (t) => {
        const h = harness(t, {}, {}, durable)
        t.mock.method(Herdr.prototype, "list", async () => panes)
        t.mock.method(Herdr.prototype, "close", async (id: string) => {
          assert.deepEqual(durable.ses_owner, ["ses_child"], "dismissal must already be on disk")
          panes = panes.filter((p) => p.pane_id !== id)
        })
        t.mock.method(Herdr.prototype, "status", async (owner: string) => { prefix = owner })
        const stop = await plugin.setup(h.ctx)
        t.after(() => stop?.())
        h.emit("permission.asked", { sessionID: "ses_child" })
        panes = [{ pane_id: "owned", tokens: {
          ocap_owner: prefix, ocap_session: "ses_child", ocap_status: "done",
        } }]
        await h.run(command)
        assert.deepEqual(panes, [])
        assert.deepEqual(durable.ses_owner, ["ses_child"])
        assert.deepEqual(durable.ses_elsewhere, ["ses_foreign"])
        // Simulate a disk round-trip, not a reused in-memory State.
        durable = JSON.parse(JSON.stringify(durable))
      })
      await t.test("fresh process", async (t) => {
        const h = harness(t, {}, {}, durable)
        const list = t.mock.method(Herdr.prototype, "list", async () => panes)
        const stop = await plugin.setup(h.ctx)
        t.after(() => stop?.())
        h.family.push("ses_owner", "ses_child")
        t.mock.timers.tick(5000)
        await settle()
        await h.state.tail
        assert.deepEqual(panes, [])
        assert.equal(h.state.retryAt.size, 0, "dismissed discovery must not attempt a launch")
        assert.equal(list.mock.callCount(), 1, "only the periodic refresh should list panes")
        let retried: string[] = []
        const retry = t.mock.method(Manager.prototype, "retry", async (ids: string[]) => { retried = ids })
        await h.run("retry", " ")
        assert.deepEqual(retried, ["ses_child"], "explicit retry must include persisted dismissals")
        retry.mock.restore()
        panes = [{ pane_id: "retained", tokens: { ocap_owner: prefix, ocap_session: "ses_child" } }]
        await h.run("retry", "ses_child")
        assert.equal(durable.ses_owner, undefined, "retry removes the saved dismissal")
        assert.deepEqual(durable.ses_elsewhere, ["ses_foreign"], "other conversations remain unchanged")
      })
    })
  }
})

test("viewer help names the owner and actual conversation without enabling owner controls", async (t) => {
  const h = harness(t, {}, { OPENCODE_HERDR_VIEWER: "1",
    OPENCODE_HERDR_SESSION_ID: "ses_child", OPENCODE_HERDR_OWNER_PANE_ID: "original-owner" })
  const stop = await plugin.setup(h.ctx)
  t.after(() => stop?.())
  await h.run("status")
  assert.match(h.messages[0]!, /Intended child: ses_child; showing: ses_child/)
  assert.match(h.messages[0]!, /owner terminal: original-owner/)
  assert.match(h.messages[0]!, /Return to the parent row.*\/herdr-autopanes-cleanup there/)
  assert.match(h.messages[0]!, /Conversations are preserved/)
  assert.deepEqual(h.commands.map((c) => c.id), ["herdr-autopanes.status"])
  assert.deepEqual(h.commands[0]!.slash!.aliases, ["herdr-autopanes-help"])
  assert.deepEqual([...h.handlers.keys()], ["session.deleted"])
})

test("dedicated viewers recover parent/home navigation and stop after deletion or unload", async (t) => {
  for (const action of ["delete", "unload"]) {
    await t.test(action, async (t) => {
      const h = harness(t, {}, { OPENCODE_HERDR_VIEWER: "1", OPENCODE_HERDR_SESSION_ID: "ses_child" })
      const stop = await plugin.setup(h.ctx)
      t.after(() => stop?.())
      assert.deepEqual(h.ctx.ui.router.current(), { type: "session", sessionID: "ses_child" })
      const initial = h.navigations.length
      t.mock.timers.tick(1000)
      assert.equal(h.navigations.length, initial, "correct child route must not be remounted")
      const inspector: Route = { type: "plugin", id: "inspector", name: "diff" }
      h.setRoute(inspector)
      t.mock.timers.tick(1000)
      assert.deepEqual(h.ctx.ui.router.current(), inspector, "plugin inspectors must remain usable")
      for (const route of [{ type: "session" as const, sessionID: "ses_owner" }, { type: "home" as const }]) {
        h.setRoute(route)
        t.mock.timers.tick(250)
        assert.deepEqual(h.ctx.ui.router.current(), { type: "session", sessionID: "ses_child" })
      }
      h.emit("session.deleted", { sessionID: "ses_other" })
      if (action === "delete") {
        h.emit("session.deleted", { sessionID: "ses_child" })
        assert.match(h.messages.at(-1)!, /Child session was deleted/)
      } else stop?.()
      const count = h.navigations.length
      h.setRoute({ type: "home" })
      t.mock.timers.tick(1000)
      assert.equal(h.navigations.length, count)
      assert.equal(h.handlers.size, 0)
      assert.equal(h.state.seen.size, 0)
    })
  }
})

test("unverified or mismatched viewer sessions never force navigation", async (t) => {
  for (const failure of ["lookup", "identity"]) {
    await t.test(failure, async (t) => {
      const h = harness(t, {}, { OPENCODE_HERDR_VIEWER: "1", OPENCODE_HERDR_SESSION_ID: "ses_child" })
      const other = await h.ctx.client.session.get({ sessionID: "ses_other" })
      t.mock.method(h.ctx.client.session, "get", async () => {
        if (failure === "lookup") throw new Error("unavailable")
        return other
      })
      const stop = await plugin.setup(h.ctx)
      t.after(() => stop?.())
      await settle()
      t.mock.timers.tick(1000)
      assert.equal(h.navigations.length, 0)
      assert.match(h.messages[0]!, /Could not verify the child viewer session/)
    })
  }
})

test("unloading before viewer verification settles never installs a late navigation timer", async (t) => {
  const h = harness(t, {}, { OPENCODE_HERDR_VIEWER: "1", OPENCODE_HERDR_SESSION_ID: "ses_child" })
  const session = await h.ctx.client.session.get({ sessionID: "ses_child" })
  let release!: () => void
  t.mock.method(h.ctx.client.session, "get", () => new Promise<typeof session>((resolve) => {
    release = () => resolve(session)
  }))
  const stop = await plugin.setup(h.ctx)
  stop?.()
  release()
  await settle()
  t.mock.timers.tick(1000)
  assert.equal(h.navigations.length, 0)
  assert.equal(h.handlers.size, 0)
})

test("invalid viewer targets are refused before any session lookup", async (t) => {
  const h = harness(t, {}, { OPENCODE_HERDR_VIEWER: "1", OPENCODE_HERDR_SESSION_ID: "--prompt=bad" })
  const get = t.mock.method(h.ctx.client.session, "get")
  assert.equal(await plugin.setup(h.ctx), undefined)
  assert.equal(get.mock.callCount(), 0)
  assert.equal(h.navigations.length, 0)
  assert.match(h.messages[0]!, /Invalid child viewer session/)
})

test("TUI reconciles cached native children after late owner capture and ignores the continue placeholder", async (t) => {
  const h = harness(t)
  h.setRoute({ type: "session", sessionID: "dummy" })
  const considered: string[] = []
  const consider = t.mock.method(Manager.prototype, "consider", async (id: string) => { considered.push(id) })
  const recover = t.mock.method(Manager.prototype, "recover", async () => {})
  t.mock.method(Herdr.prototype, "list", async () => [])
  const stop = await plugin.setup(h.ctx)
  t.after(() => stop?.())
  assert.equal(h.state.owner, undefined)
  h.setRoute({ type: "home" })
  t.mock.timers.tick(1000)
  await settle()
  assert.equal(h.state.owner, undefined)
  h.setRoute({ type: "session", sessionID: "ses_owner" })
  // No session.created/execution event is delivered for these cached children.
  h.family.push("ses_owner", "ses_child", "ses_nested")
  t.mock.timers.tick(4000)
  await settle()
  assert.equal(h.state.owner, "ses_owner")
  assert.deepEqual(considered, ["ses_child", "ses_nested"])
  assert.equal(recover.mock.callCount(), 1)
  stop?.()
  t.mock.timers.tick(5000)
  await settle()
  assert.equal(consider.mock.callCount(), 2)
  assert.equal(recover.mock.callCount(), 1)
})

test("TUI events update child status and commands retry the requested or seen sessions", async (t) => {
  const h = harness(t, { mode: "split", maxPanes: 1 })
  const considered: string[] = []
  const statuses: [string, string][] = []
  const retries: string[][] = []
  t.mock.method(Manager.prototype, "consider", async (id: string) => { considered.push(id) })
  t.mock.method(Manager.prototype, "retry", async (ids: string[]) => { retries.push(ids) })
  t.mock.method(Herdr.prototype, "status", async (_prefix: string, id: string, status: string | (() => Promise<string>)) => {
    statuses.push([id, typeof status === "string" ? status : await status()])
  })
  const stop = await plugin.setup(h.ctx)
  assert.equal(typeof stop, "function")
  t.after(() => stop?.())
  await h.run("status")
  assert.equal(h.messages.at(-1), "Owner terminal: owner-pane")
  h.emit("session.created", { sessionID: "ses_unrelated" })
  h.emit("session.created", { sessionID: "ses_child", parentID: "ses_owner" })
  h.emit("session.execution.started", { sessionID: "ses_child" })
  for (const suffix of ["succeeded", "failed", "interrupted"]) {
    h.emit(`session.execution.${suffix}`, { sessionID: "ses_child" })
  }
  h.emit("permission.asked", { sessionID: "ses_permission" })
  h.emit("form.created", { form: { sessionID: "ses_form" } })
  h.emit("permission.replied", { sessionID: "ses_permission" })
  h.emit("form.replied", { sessionID: "ses_form" })
  await settle()
  assert.deepEqual(considered, Array(5).fill("ses_child"))
  assert.deepEqual(statuses.filter(([id]) => id === "ses_child"),
    [["ses_child", "working"], ...Array.from({ length: 3 }, () => ["ses_child", "done"])])
  assert.deepEqual(statuses.filter(([id]) => id !== "ses_child"), [
    ["ses_permission", "blocked"], ["ses_form", "blocked"],
    ["ses_permission", "working"], ["ses_form", "working"],
  ])
  h.state.seen.add("ses_child")
  h.state.seen.add("ses_nested")
  await h.run("retry", " ses_target ")
  await h.run("retry", "  ")
  assert.deepEqual(retries, [["ses_target"], ["ses_child", "ses_nested"]])
})

test("TUI refreshes only owned viewers every fifth tick and teardown stops work", async (t) => {
  const h = harness(t)
  const consider = t.mock.method(Manager.prototype, "consider", async () => {})
  const stop = await plugin.setup(h.ctx)
  assert.equal(typeof stop, "function")
  t.after(() => stop?.())
  // Capture the real prefix supplied by the TUI.
  let prefix = ""
  t.mock.method(Herdr.prototype, "status", async (owner: string) => { prefix = owner })
  h.emit("permission.asked", { sessionID: "ses_child" })
  assert.match(prefix, /^ocap:[a-f0-9]{16}:$/)
  const panes: Pane[] = [
    { pane_id: "owned", tokens: { ocap_owner: prefix, ocap_session: "ses_child" } },
    { pane_id: "foreign", tokens: { ocap_owner: "ocap:other:", ocap_session: "ses_foreign" } },
    { pane_id: "uncertain", tokens: { ocap_owner: prefix } },
  ]
  const list = t.mock.method(Herdr.prototype, "list", async () => panes)
  const status = t.mock.method(Herdr.prototype, "status", async () => {})
  const check = t.mock.method(Herdr.prototype, "check", async () => {})
  const sweep = t.mock.method(Manager.prototype, "sweep", async () => {})
  t.mock.timers.tick(4000)
  await settle()
  assert.equal(list.mock.callCount(), 0)
  t.mock.timers.tick(1000)
  await settle()
  assert.equal(list.mock.callCount(), 1)
  assert.deepEqual(status.mock.calls[0]!.arguments, [prefix, "ses_child", "done"])
  assert.equal(sweep.mock.callCount(), 0)
  const callback = h.handlers.get("session.created")!
  stop?.()
  assert.equal(h.handlers.size, 0)
  // Restore the real method to check disposal, including a queued stale callback.
  const launches = t.mock.method(Herdr.prototype, "launch", async () => { assert.fail("disposed manager launched") })
  consider.mock.restore()
  const count = check.mock.callCount()
  t.mock.timers.tick(5000)
  await settle()
  assert.equal(check.mock.callCount(), count)
  callback({ data: { sessionID: "ses_child", parentID: "ses_owner" } })
  await h.state.tail
  assert.equal(launches.mock.callCount(), 0)
  assert.equal(h.state.seen.size, 0)
})

test("automatic sweeps do not overlap, protect metadata pins, and dispose focus", async (t) => {
  const h = harness(t, { closeOnCompletion: true, closeDelaySeconds: 2 })
  // Observe the focus lifecycle; stream protocol behavior is tested separately.
  t.mock.method(FocusGuard.prototype, "canClose", () => true)
  const dispose = t.mock.method(FocusGuard.prototype, "dispose")
  const sweep = t.mock.method(Manager.prototype, "sweep")
  let release!: (panes: Pane[]) => void
  const list = t.mock.method(Herdr.prototype, "list",
    () => new Promise<Pane[]>((resolve) => { release = resolve }))
  const close = t.mock.method(Herdr.prototype, "close", async () => {})
  const stop = await plugin.setup(h.ctx)
  assert.equal(typeof stop, "function")
  t.after(() => stop?.())
  let prefix = ""
  t.mock.method(Herdr.prototype, "status", async (owner: string) => { prefix = owner })
  h.emit("permission.asked", { sessionID: "ses_child" })
  t.mock.timers.tick(1000)
  await settle()
  t.mock.timers.tick(2000)
  await settle()
  assert.equal(list.mock.callCount(), 1)
  assert.deepEqual(sweep.mock.calls[0]!.arguments, [2000])
  assert.equal(sweep.mock.callCount(), 1)
  release([{ pane_id: "pinned", tokens: {
    ocap_owner: prefix, ocap_session: "ses_child", ocap_status: "done", ocap_pin: "1",
  } }])
  await h.state.tail
  assert.equal(h.state.completed.has("pinned"), false)
  assert.equal(close.mock.callCount(), 0)
  stop?.()
  assert.equal(dispose.mock.callCount(), 1)
})

test("repeated polling failures warn once per message per 30 seconds without hiding different errors", async (t) => {
  const h = harness(t, { closeOnCompletion: true })
  let error = "Herdr pane list failed"
  t.mock.method(Herdr.prototype, "list", async () => { throw new Error(error) })
  const stop = await plugin.setup(h.ctx)
  assert.equal(typeof stop, "function")
  t.after(() => stop?.())
  for (let i = 0; i < 10; i++) {
    t.mock.timers.tick(1000)
    await settle()
  }
  assert.equal(h.messages.filter((m) => m.includes("Herdr pane list failed")).length, 1)
  error = "Different failure"
  t.mock.timers.tick(1000)
  await settle()
  assert.equal(h.messages.filter((m) => m.includes("Different failure")).length, 1)
  error = "Herdr pane list failed"
  t.mock.timers.tick(1000)
  await settle()
  assert.equal(h.messages.filter((m) => m.includes("Herdr pane list failed")).length, 1)
  t.mock.timers.tick(19000)
  await settle()
  assert.equal(h.messages.filter((m) => m.includes("Herdr pane list failed")).length, 2)
})
