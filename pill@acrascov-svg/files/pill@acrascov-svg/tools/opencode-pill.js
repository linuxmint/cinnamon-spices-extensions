// OpenCode 2 plugin: tells the Pill when the AI works, waits for you or is finished.
// Copy to ~/.config/opencode/plugins/ . It stores only a name and a state, never chat text.
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const NAME = "OpenCode"
const folder = join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, "pill", "agents")
const file = join(folder, `opencode-${process.pid}.json`)

export default {
  id: "pill-status",
  setup(ctx) {
    const abort = new AbortController()
    const active = new Set()
    const waiting = new Set()
    let started = 0

    const write = (state) => {
      const time = Math.floor(Date.now() / 1000)
      if (!started) started = time
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      writeFileSync(file + ".part", JSON.stringify({ name: NAME, state, since: state === "working" ? started : time, wm_class: "opencode" }))
      renameSync(file + ".part", file)
    }
    const show = () => write(waiting.size ? "needs" : "working")
    const finish = (id, state) => {
      active.delete(id)
      if (active.size) return
      waiting.clear()
      if (state) write(state)
      else rmSync(file, { force: true })
      started = 0
    }

    const handle = (event) => {
      const data = event.data ?? {}
      switch (event.type) {
        case "session.execution.started": active.add(data.sessionID); return show()
        case "session.execution.succeeded": return finish(data.sessionID, "done")
        case "session.execution.failed": return finish(data.sessionID, "needs")
        case "session.execution.interrupted": return finish(data.sessionID, null)
        case "permission.asked": waiting.add(data.id); return show()
        case "form.created": waiting.add(data.form?.id ?? data.id); return show()
        case "permission.replied":
        case "form.replied":
        case "form.cancelled":
          waiting.delete(data.requestID ?? data.id ?? data.formID)
          if (active.size) show()
      }
    }

    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: abort.signal })) {
          try { handle(event) } catch {}
        }
      } catch {}
    })()
    return () => { abort.abort(); rmSync(file, { force: true }) }
  },
}
