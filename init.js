// OpenCode Desktop GUI plugin (Psychoscript, contract 1.0).
//
// Shows the used share of the three OpenCode Go windows (5-hour, weekly,
// monthly) in the session header, coloured at 70% / 90%. Clicking opens the
// app's own Usage dialog, falling back to the Console.
//
// Data comes from the server's usage limits endpoint, the same numbers the
// Console and the built-in Usage dialog show:
//   GET /api/experimental/usage/limits?location[directory]=...
//     -> { location, data: { workspace, go: { rolling, weekly, monthly }, budgets } }
// Each Go window is { percent, resetsAt, limited }.

const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

const WINDOW_ORDER = [
  { key: "rolling", fallback: "label.rolling" },
  { key: "weekly", fallback: "label.weekly" },
  { key: "monthly", fallback: "label.monthly" },
]

const DEFAULT_REFRESH_SECONDS = 60
const MIN_REFRESH_SECONDS = 30
const MAX_REFRESH_SECONDS = 3600
const TICK_SECONDS = 30
const USAGE_COMMAND = "usage.view"
const CONSOLE_URL = "https://opencode.ai/console"

const COPY = {
  en: {
    "label.go": "Go",
    "label.rolling": "5h",
    "label.weekly": "Week",
    "label.monthly": "Month",
    "label.usage": "Usage",
    "aria": "OpenCode Go usage",
    "title": "OpenCode Go usage · Click for details",
  },
  zh: {
    "label.go": "Go",
    "label.rolling": "5h",
    "label.weekly": "周",
    "label.monthly": "月",
    "label.usage": "用量",
    "aria": "OpenCode Go 已用额度",
    "title": "OpenCode Go 已用额度 · 点击查看详情",
  },
  zht: {
    "label.go": "Go",
    "label.rolling": "5h",
    "label.weekly": "週",
    "label.monthly": "月",
    "label.usage": "用量",
    "aria": "OpenCode Go 已用額度",
    "title": "OpenCode Go 已用額度 · 點擊查看詳情",
  },
}

const LANGUAGE_ALIASES = {
  "zh-cn": "zh",
  "zh-hans": "zh",
  "zh-sg": "zh",
  "zh-tw": "zht",
  "zh-hk": "zht",
  "zh-hant": "zht",
}

function refreshSeconds(value) {
  const seconds = Number(value)
  if (!Number.isFinite(seconds)) return DEFAULT_REFRESH_SECONDS

  return Math.min(MAX_REFRESH_SECONDS, Math.max(MIN_REFRESH_SECONDS, Math.round(seconds)))
}

function customLabel(value) {
  if (typeof value !== "string") return undefined

  const label = value.trim().slice(0, 12)
  return label || undefined
}

function normalizeLocale(raw) {
  const value = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/_/g, "-")
  if (!value) return "en"
  if (LANGUAGE_ALIASES[value]) return LANGUAGE_ALIASES[value]
  if (value === "zht") return "zht"
  if (value.startsWith("zh")) {
    return value.indexOf("hant") >= 0 ||
      value.indexOf("tw") >= 0 ||
      value.indexOf("hk") >= 0 ||
      value.indexOf("mo") >= 0
      ? "zht"
      : "zh"
  }
  return COPY[value] ? value : "en"
}

function translator(options, I18n) {
  const forced = typeof options.language === "string" ? options.language.trim().toLowerCase() : ""

  if (forced && forced !== "auto") {
    const locale = LANGUAGE_ALIASES[forced] || normalizeLocale(forced)
    const table = COPY[locale] || COPY.en
    return (key) => (table[key] !== undefined ? table[key] : COPY.en[key] !== undefined ? COPY.en[key] : key)
  }

  const table = COPY[normalizeLocale(I18n.Locale().id)] || COPY.en
  return (key) => (table[key] !== undefined ? table[key] : COPY.en[key] !== undefined ? COPY.en[key] : key)
}

function remaining(resetsAt, now) {
  if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt)) return undefined

  const minutes = Math.floor(Math.max(0, resetsAt - now) / 60_000)
  if (minutes < 1) return "0m"
  if (minutes < 60) return `${minutes}m`

  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`

  return `${Math.floor(hours / 24)}d`
}

function tone(percent) {
  if (typeof percent !== "number") return "normal"
  if (percent >= 90) return "danger"
  if (percent >= 70) return "warning"
  return "normal"
}

function parseGo(raw) {
  const data = raw && typeof raw === "object" && raw.data !== undefined ? raw.data : raw
  if (!data || typeof data !== "object") return null

  const go = data.go
  if (!go || typeof go !== "object") return null
  if (!go.rolling || !go.weekly || !go.monthly) return null

  return go
}

module.exports = plugin.defineWindow((ctx) => {
  const I18n = ctx.GetService("I18n")
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Commands = ctx.GetService("Commands")
  const System = ctx.GetService("System")

  const intervalMs = refreshSeconds(ctx.options && ctx.options.refreshSeconds) * 1000
  const label = customLabel(ctx.options && ctx.options.label)
  const t = translator(ctx.options || {}, I18n)
  const changed = ctx.CreateSignal()

  const cache = new Map()
  const lastSync = new Map()
  const inFlight = new Set()

  function cacheKey(serverKey, directory) {
    return `${serverKey || ""}\n${directory || ""}`
  }

  function sync(serverKey, directory) {
    if (!Server.IsLive()) return

    const key = cacheKey(serverKey, directory)
    const now = System.Now()
    if (inFlight.has(key)) return
    if (now - (lastSync.get(key) || 0) < intervalMs * 0.8) return

    lastSync.set(key, now)
    inFlight.add(key)

    const path = `/api/experimental/usage/limits?location%5Bdirectory%5D=${Server.EncodeUri(directory)}`
    const options = serverKey ? { server: serverKey } : undefined

    task.spawn(async () => {
      try {
        const res = await Server.RequestAsync("GET", path, null, options)
        if (res && res.ok) {
          cache.set(key, { go: parseGo(res.json) })
        } else {
          lastSync.delete(key)
        }
      } catch {
        lastSync.delete(key)
      } finally {
        inFlight.delete(key)
        changed.Fire()
      }
    })
  }

  function openUsage() {
    try {
      // Third-party plugins cannot run the bundled usage plugin's command; keep the
      // built-in dialog when the host allows it, otherwise fall back to the Console.
      if (Commands.Run(USAGE_COMMAND)) return
    } catch {
      // Commands.Run throws when the host denies a command owned by another plugin.
    }
    System.OpenExternal(CONSOLE_URL)
  }

  function paint(go, compact, now) {
    const children = [
      ui.text(label || t("label.go"), {
        key: "name",
        size: 13,
        color: "text-muted",
        opacity: 0.7,
        noWrap: true,
      }),
    ]

    let windows = WINDOW_ORDER.map((item) => {
      const meter = go[item.key]
      const left = remaining(meter && meter.resetsAt, now)

      return {
        label: left !== undefined ? left : t(item.fallback),
        percent: meter ? meter.percent : undefined,
      }
    })

    // Narrow headers keep only the fullest window, so the title does not lose its room.
    if (compact) {
      let worst = { label: t("label.usage"), percent: undefined }

      for (const item of windows) {
        if (typeof item.percent !== "number") continue
        if (worst.percent === undefined || item.percent > worst.percent) worst = item
      }

      windows = [worst]
    }

    for (let index = 0; index < windows.length; index++) {
      const win = windows[index]

      if (index > 0) {
        children.push(
          ui.text("·", {
            key: `sep-${index}`,
            size: 13,
            color: "text-muted",
            opacity: 0.35,
            noWrap: true,
          })
        )
      }

      const tval = tone(win.percent)
      const valueColor =
        tval === "danger" ? "status-danger" : tval === "warning" ? "status-warning" : "text-base"

      children.push(
        ui.row({ key: `win-${index}`, gap: 3, align: "center" }, [
          ui.text(win.label, {
            key: "label",
            size: 13,
            color: "text-muted",
            opacity: 0.7,
            noWrap: true,
          }),
          ui.text(typeof win.percent === "number" ? `${Math.round(win.percent)}%` : "—", {
            key: "value",
            size: 13,
            color: valueColor,
            weight: "medium",
            tabular: true,
            noWrap: true,
          }),
        ])
      )
    }

    return ui.row(
      {
        h: 26,
        mx: 2,
        px: 8,
        gap: 6,
        radius: 6,
        align: "center",
        hover: "surface-hover",
        press: "surface-press",
        focusable: true,
        role: "button",
        label: t("aria"),
        help: t("title"),
        onPress: openUsage,
      },
      children
    )
  }

  ctx.AddSlot({
    id: "quota",
    at: "session.header",
    order: -100,
    render: (view, props) => {
      const session = props.sessionId ? Sessions.Get(props.sessionId) : null
      const directory = props.directory || (session && session.directory)
      if (!directory) return null

      const serverKey = session && session.serverId
      const key = cacheKey(serverKey, directory)
      const now = System.Now()

      sync(serverKey, directory)

      const entry = cache.get(key)
      const go = entry ? entry.go : null
      const minute = Math.floor(now / 60_000)
      const localeId = I18n.Locale().id
      const version = `${changed.Version()}:${minute}:${props.compact === true ? 1 : 0}:${localeId}:${
        go ? JSON.stringify(go) : "none"
      }`

      return view.Memo("quota-header", version, () => {
        if (!go) return null
        return paint(go, props.compact === true, now)
      })
    },
  })

  Server.Connected.Connect(() => {
    cache.clear()
    lastSync.clear()
    changed.Fire()
  })

  let stopped = false
  let timer = null

  function tick() {
    if (stopped) return
    changed.Fire()
    timer = task.delay(TICK_SECONDS, tick)
  }

  timer = task.delay(TICK_SECONDS, tick)

  ctx.Disposing.Connect(() => {
    stopped = true
    if (timer != null) {
      try {
        task.cancel(timer)
      } catch {
        // Already settled.
      }
    }
  })
})
