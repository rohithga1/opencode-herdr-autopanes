export type Session = {
  id: string
  parentID?: string
  title?: string
  location: { directory: string; workspaceID?: string }
}
export type Pane = {
  pane_id: string; label?: string | null; focused?: boolean; agent_status?: string
  tokens?: Record<string, string>
}
export type CloseSkipReason =
  | "currently inspected"
  | "explicitly pinned"
  | "inspection unavailable"
  | "ownership or session identity uncertain"
  | "native work still running or blocked"
  | "completion state uncertain"
  | "viewer changed or ownership became uncertain"
  | "state/API could not be verified"
export type CloseSummary = {
  closed: number
  skipped: Record<string, number>
  failed: number
}
export const owns = (pane: Pane, prefix: string) =>
  pane.tokens?.ocap_owner === prefix || pane.label?.startsWith(prefix) === true
export const paneSession = (pane: Pane, prefix: string) =>
  pane.tokens?.ocap_owner === prefix ? pane.tokens.ocap_session :
    pane.label?.startsWith(prefix) ? pane.label.slice(prefix.length).split(" ")[0] : undefined
// A class stays opaque in Solid storage; nested plain objects are readonly proxies.
export class State {
  tail = Promise.resolve()
  seen = new Set<string>()
  owner?: string
  pending = new Map<string, number>()
  completed = new Map<string, number>()
  retryAt = new Map<string, number>()
}
export const newState = () => new State()

export function enabled(env: NodeJS.ProcessEnv) {
  return env.HERDR_ENV === "1" && !!env.HERDR_SOCKET_PATH &&
    !!env.HERDR_PANE_ID && env.OPENCODE_HERDR_VIEWER !== "1"
}

export class Manager {
  private disposed = false
  private readonly state: State
  private readonly io: {
    get(id: string): Promise<Session>
    list(): Promise<Pane[]>
    prefix: string
    max: number
    launch(session: Session, label: string): Promise<void>
    close(id: string): Promise<void>
    report(message: string): void
    isDismissed?(id: string): boolean
    setDismissed?(id: string, value: boolean): Promise<void>
    safeToClose?(id: string): Promise<boolean>
    canClosePane?(pane: Pane): true | CloseSkipReason
  }
  constructor(state: State, io: Manager["io"]) {
    this.state = state
    this.state.retryAt ??= new Map()
    this.io = io
  }

  // Shared across reload generations: old in-flight layout work finishes first.
  private enqueue(work: () => Promise<void>) {
    this.state.tail = this.state.tail.then(work).catch((error) => {
      this.io.report(`Herdr autopanes: ${error instanceof Error ? error.message : String(error)}`)
    })
    return this.state.tail
  }

  private async get(id: string) {
    const session = await this.io.get(id)
    if (session.id !== id) throw new Error("Session identity mismatch; refusing viewer launch")
    return session
  }

  async descendant(id: string) {
    const visited = new Set<string>()
    while (id && !visited.has(id)) {
      if (id === this.state.owner) return true
      visited.add(id)
      const session = await this.get(id)
      id = session.parentID ?? ""
    }
    return false
  }

  consider(id: string) {
    return this.enqueue(async () => {
      if (this.disposed) return
      if (!this.state.owner) {
        this.state.retryAt.set(id, 0)
        return
      }
      if (this.io.isDismissed?.(id)) {
        this.state.seen.add(id)
        this.state.retryAt.delete(id)
        return
      }
      if (this.state.retryAt.has(id)) {
        if (Date.now() < this.state.retryAt.get(id)!) return
        this.state.retryAt.delete(id)
        this.state.seen.delete(id)
      }
      if (id === this.state.owner || this.state.seen.has(id)) return
      try {
        const session = await this.get(id)
        if (!session.parentID || !await this.descendant(session.parentID) || this.disposed) return
        // Claim before touching Herdr so concurrent events still deduplicate.
        this.state.seen.add(id)
        const panes = (await this.io.list()).filter((p) => owns(p, this.io.prefix))
        if (panes.some((p) => paneSession(p, this.io.prefix) === id)) return
        if (panes.length >= this.io.max) {
          this.io.report(`Herdr autopanes: pane limit ${this.io.max}; no viewer for ${id}. Agent continues normally. Retained panes count; use /herdr-autopanes-close-completed, then /herdr-autopanes-retry.`)
          return
        }
        const title = (session.title ?? "subagent").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, 60)
        if (!this.disposed) await this.io.launch(session, `${this.io.prefix}${id} ${title}`)
      } catch (error) {
        this.state.seen.add(id)
        this.state.retryAt.set(id, Date.now() + 5000)
        throw error
      }
    })
  }

  recover() {
    return Promise.all([...this.state.retryAt.keys()].map((id) => this.consider(id))).then(() => {})
  }

  private async closeViewer(pane: Pane, verify?: () => Promise<boolean>) {
    const id = paneSession(pane, this.io.prefix)
    const remember = !!id && !this.io.isDismissed?.(id)
    // Save before closing so exiting immediately cannot resurrect the viewer.
    // If saving fails, keep the pane open rather than claim a durable closure.
    if (remember) await this.io.setDismissed?.(id, true)
    let closed = false
    try {
      if (verify && !await verify()) return false
      await this.io.close(pane.pane_id)
      closed = true
      if (id) {
        this.state.seen.add(id)
        this.state.retryAt.delete(id)
      }
      return true
    } finally {
      if (!closed && remember) await this.io.setDismissed?.(id, false)
    }
  }

  cleanup() {
    return this.enqueue(async () => {
      // Ownership metadata (or legacy labels) includes the owning terminal context.
      for (const pane of await this.io.list()) {
        if (!owns(pane, this.io.prefix)) continue
        try { await this.closeViewer(pane) }
        catch (error) { this.io.report(`Could not close ${pane.pane_id}: ${String(error)}`) }
      }
      this.io.report("Viewer tabs closed. Conversations preserved; any active work continues.")
    })
  }

  private async closeEligible(delayMs: number, now: number, summary?: CloseSummary) {
    if (this.disposed || !this.io.safeToClose) return
    const skip = (reason: CloseSkipReason) => {
      if (summary) summary.skipped[reason] = (summary.skipped[reason] ?? 0) + 1
    }
    const safe = async (id: string): Promise<boolean | undefined> => {
      try { return await this.io.safeToClose!(id) }
      catch { return undefined }
    }
    for (const pane of await this.io.list()) {
      if (!owns(pane, this.io.prefix)) continue
      const id = paneSession(pane, this.io.prefix)
      if (!id) {
        skip("ownership or session identity uncertain")
        this.state.completed.delete(pane.pane_id)
        continue
      }
      if (pane.focused) {
        skip("currently inspected")
        this.state.completed.delete(pane.pane_id)
        continue
      }
      const block = this.io.canClosePane?.(pane)
      if (block !== undefined && block !== true) {
        skip(block)
        this.state.completed.delete(pane.pane_id)
        continue
      }
      const status = pane.tokens?.ocap_status ?? pane.agent_status ?? ""
      if (!["idle", "done"].includes(status)) {
        skip(status === "working" ? "native work still running or blocked" : "completion state uncertain")
        this.state.completed.delete(pane.pane_id)
        continue
      }
      const safeState = await safe(id)
      if (safeState === undefined) {
        skip("state/API could not be verified")
        this.state.completed.delete(pane.pane_id)
        continue
      }
      if (!safeState) {
        skip("native work still running or blocked")
        this.state.completed.delete(pane.pane_id)
        continue
      }
      const since = this.state.completed.get(pane.pane_id) ?? now
      this.state.completed.set(pane.pane_id, since)
      if (now - since < delayMs) continue
      try {
        const closed = await this.closeViewer(pane, async () => {
          // Recheck after the durable write, which may have waited for a file lock.
          if (this.disposed) return false
          let current: Pane | undefined
          try { current = (await this.io.list()).find((p) => p.pane_id === pane.pane_id) }
          catch {
            skip("state/API could not be verified")
            return false
          }
          if (!current || !owns(current, this.io.prefix) || paneSession(current, this.io.prefix) !== id) {
            skip("viewer changed or ownership became uncertain")
            this.state.completed.delete(pane.pane_id)
            return false
          }
          if (current.focused) {
            skip("currently inspected")
            return false
          }
          const currentBlock = this.io.canClosePane?.(current)
          if (currentBlock !== undefined && currentBlock !== true) {
            skip(currentBlock)
            return false
          }
          const currentStatus = current.tokens?.ocap_status ?? current.agent_status ?? ""
          const currentSafe = await safe(id)
          if (!["idle", "done"].includes(currentStatus)) {
            skip(currentStatus === "working" ? "native work still running or blocked" : "completion state uncertain")
            return false
          }
          if (currentSafe === undefined) {
            skip("state/API could not be verified")
            return false
          }
          if (!currentSafe) {
            skip("native work still running or blocked")
            return false
          }
          return !this.disposed
        })
        if (this.disposed) return
        if (!closed) continue
        if (summary) summary.closed++
      } catch (error) {
        if (summary) summary.failed++
        this.io.report(`Could not close ${pane.pane_id}: ${String(error)}`)
        continue
      }
      this.state.completed.delete(pane.pane_id)
    }
  }

  sweep(delayMs: number, now = Date.now()) {
    return this.enqueue(() => this.closeEligible(delayMs, now))
  }

  closeCompleted() {
    const summary: CloseSummary = { closed: 0, skipped: {}, failed: 0 }
    return this.enqueue(async () => {
      try {
        await this.closeEligible(0, Date.now(), summary)
      } catch (error) {
        summary.skipped["state/API could not be verified"] =
          (summary.skipped["state/API could not be verified"] ?? 0) + 1
        this.io.report(`Herdr autopanes: ${error instanceof Error ? error.message : String(error)}`)
      }
    }).then(() => summary)
  }

  retry(ids: string[]) {
    return this.enqueue(async () => {
      for (const id of ids) {
        await this.io.setDismissed?.(id, false)
        this.state.seen.delete(id)
        this.state.retryAt.delete(id)
      }
    }).then(() => Promise.all(ids.map((id) => this.consider(id)))).then(() => {})
  }

  dispose() { this.disposed = true }
}

export function closeSummaryMessage(summary: CloseSummary) {
  const entries = Object.entries(summary.skipped)
  const skipped = entries.reduce((total, [, count]) => total + count, 0)
  const reasons = entries.length ? entries.map(([reason, count]) => `${reason}: ${count}`).join(", ") : "none"
  return `Closed ${summary.closed} completed viewer tab${summary.closed === 1 ? "" : "s"}; ` +
    `skipped ${skipped} (${reasons}); closure failures: ${summary.failed}. ` +
    "Conversations preserved; any active work continues."
}
