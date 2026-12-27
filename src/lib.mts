// Pure helpers shared by rank.mts (node) and plugin/index.ts (opencode/bun). No dependencies.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

// The install directory is wherever these files live (install.sh copies them there);
// FREE_ROUTER_DIR overrides it, e.g. for an isolated test copy.
export const DIR = process.env.FREE_ROUTER_DIR || path.dirname(fileURLToPath(import.meta.url))

export interface ModelRef {
  providerID: string
  modelID: string
}

export const VIRTUAL: ModelRef = { providerID: "free", modelID: "auto" }
export const isVirtual = (m: ModelRef) => m.providerID === VIRTUAL.providerID && m.modelID === VIRTUAL.modelID

// A model as decodeModel reads it from opencode's model list; only what the router needs.
export interface ModelInfo {
  id: string
  providerID: string
  name?: string | undefined
  status?: string | undefined
  enabled?: boolean | undefined
  release_date?: string | undefined
  cost?: { input: number; output: number } | undefined
  limit?: { context: number } | undefined
  capabilities?: { toolcall: boolean } | undefined
}

// ---------- JSON ----------

// Files and API responses are parsed as unknown and narrowed field by field, so a hand-edited or
// truncated file degrades to defaults instead of reaching the code in the wrong shape.
export type JsonObject = Record<string, unknown>
export const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v)
export const isArray = (v: unknown): v is unknown[] => Array.isArray(v)
export const asObject = (v: unknown): JsonObject => (isObject(v) ? v : {})
export const asArray = (v: unknown): unknown[] => (isArray(v) ? v : [])
export const optString = (v: unknown) => (typeof v === "string" ? v : undefined)
export const optNumber = (v: unknown) => (typeof v === "number" ? v : undefined)
export const optBoolean = (v: unknown) => (typeof v === "boolean" ? v : undefined)
export const stringList = (v: unknown) => asArray(v).filter((x) => typeof x === "string")

// The items of a JSON array that decode; the others are dropped.
export function list<T>(v: unknown, decode: (x: unknown) => T | undefined): T[] {
  const out: T[] = []
  for (const x of asArray(v)) {
    const d = decode(x)
    if (d !== undefined) out.push(d)
  }
  return out
}

// The entries of a JSON object whose values decode; the others are dropped.
export function entries<T>(v: unknown, decode: (x: unknown) => T | undefined): Record<string, T> {
  const out: Record<string, T> = {}
  for (const [k, x] of Object.entries(asObject(v))) {
    const d = decode(x)
    if (d !== undefined) out[k] = d
  }
  return out
}

// A model has one price per context tier. It counts as free only when every tier is zero, cache
// prices included: the highest-priced tier is reported, so a paid long-context tier is never mistaken
// for free. No tiers, or one that does not decode, leaves the cost unknown (not free). `cost` is only
// read by the free check, so the cache prices are folded into `input` rather than carried on.
function decodeCost(v: unknown) {
  const tiers = asArray(v).map((x) => {
    const c = asObject(x)
    // An absent cache is 0 prices; one that is present but no object makes the tier unknown.
    const cache = c.cache === undefined ? {} : isObject(c.cache) ? c.cache : undefined
    const input = optNumber(c.input)
    const output = optNumber(c.output)
    // Likewise an absent cache price is 0 and a present one that is not a number makes the tier unknown.
    const read = cache?.read === undefined ? 0 : optNumber(cache.read)
    const write = cache?.write === undefined ? 0 : optNumber(cache.write)
    return cache === undefined || input === undefined || output === undefined || read === undefined || write === undefined ? undefined : { input: input + read + write, output }
  })
  const priced = tiers.filter((t) => t !== undefined)
  if (!priced.length || priced.length < tiers.length) return undefined
  return priced.reduce((a, b) => (b.input + b.output > a.input + a.output ? b : a))
}

// opencode reports the release time in milliseconds.
function decodeReleased(v: unknown) {
  const released = optNumber(v)
  const date = released ? new Date(released) : undefined
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined
}

export function decodeModel(v: unknown): ModelInfo | undefined {
  const m = asObject(v)
  const id = optString(m.id)
  const providerID = optString(m.providerID)
  if (id === undefined || providerID === undefined) return undefined
  const context = optNumber(asObject(m.limit).context)
  const toolcall = optBoolean(asObject(m.capabilities).tools)
  return {
    id,
    providerID,
    name: optString(m.name),
    status: optString(m.status),
    enabled: optBoolean(m.enabled),
    release_date: decodeReleased(asObject(m.time).released),
    cost: decodeCost(m.cost),
    limit: context === undefined ? undefined : { context },
    capabilities: toolcall === undefined ? undefined : { toolcall },
  }
}

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

// ---------- files ----------

// undefined when the file is missing or not JSON.
export function readJSON(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch {
    return undefined
  }
}

export function writeJSONAtomic(file: string, data: unknown) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 })
  fs.renameSync(tmp, file)
}

export type CooldownClass = "quota" | "rate" | "server" | "unavailable"

export interface Config {
  minContext: number
  freeTier: Record<string, string[]>
  excludeProviders: string[]
  // On Artificial Analysis's scale. Unset: stealth models rank with the other unscored ones.
  stealthScore?: number | undefined
  unscoredBase: number
  unscoredRecencyMax: number
  smallPenalty: number
  cooldownMinutes: Record<CooldownClass, number>
  maxSwitchesPerTurn: number
  autoContinue: boolean
  refreshHours: number
}

// User config overrides defaults key by key; the nested maps merge one level deep. A value of the
// wrong type keeps the default.
export function mergeConfig(user: unknown): Config {
  const u = asObject(user)
  const d = DEFAULT_CONFIG
  return {
    minContext: optNumber(u.minContext) ?? d.minContext,
    freeTier: { ...d.freeTier, ...entries(u.freeTier, (x) => (isArray(x) ? stringList(x) : undefined)) },
    excludeProviders: isArray(u.excludeProviders) ? stringList(u.excludeProviders) : d.excludeProviders,
    stealthScore: optNumber(u.stealthScore),
    unscoredBase: optNumber(u.unscoredBase) ?? d.unscoredBase,
    unscoredRecencyMax: optNumber(u.unscoredRecencyMax) ?? d.unscoredRecencyMax,
    smallPenalty: optNumber(u.smallPenalty) ?? d.smallPenalty,
    cooldownMinutes: { ...d.cooldownMinutes, ...entries(u.cooldownMinutes, optNumber) },
    maxSwitchesPerTurn: optNumber(u.maxSwitchesPerTurn) ?? d.maxSwitchesPerTurn,
    autoContinue: optBoolean(u.autoContinue) ?? d.autoContinue,
    refreshHours: optNumber(u.refreshHours) ?? d.refreshHours,
  }
}

export function loadConfig(dir = DIR) {
  return mergeConfig(readJSON(path.join(dir, "config.json")))
}

export interface Pins {
  pin: string[]
  ban: string[]
  alias: Record<string, string>
}

export function loadPins(dir = DIR): Pins {
  const p = asObject(readJSON(path.join(dir, "pins.json")))
  return { pin: stringList(p.pin), ban: stringList(p.ban), alias: entries(p.alias, optString) }
}

export const DEFAULT_CONFIG: Config = {
  minContext: 64000,
  // The only providers treated as free, with model-id globs. "$zero" = models priced 0 there.
  // A price of 0 alone is not trusted: coding/token plans, gateways and local servers report 0 too.
  freeTier: {
    // Priced 0 by the provider itself: Zen and OpenRouter ":free" slugs, NVIDIA's free
    // endpoints, Z.AI's free GLM Flash models and ModelScope's free inference.
    opencode: ["$zero"],
    openrouter: ["$zero"],
    nvidia: ["$zero"],
    zai: ["$zero"],
    zhipuai: ["$zero"],
    modelscope: ["$zero"],
    // Priced, but free on a free-plan account (models.dev lists paid prices). Only the models
    // the free tier actually covers: Mistral's Experiment plan (Devstral Small, Codestral,
    // Mistral Small), Groq and Cerebras everything, Google Flash and Gemma.
    mistral: ["$zero", "devstral-small*", "codestral*", "mistral-small*"],
    groq: ["*"],
    cerebras: ["*"],
    google: ["*flash*", "*gemma*"],
  },
  excludeProviders: [],
  stealthScore: undefined,
  unscoredBase: 0.25,
  unscoredRecencyMax: 0.1,
  smallPenalty: 0.15,
  cooldownMinutes: { quota: 360, rate: 10, server: 5, unavailable: 1440 },
  maxSwitchesPerTurn: 3,
  autoContinue: true,
  refreshHours: 6,
}

// ---------- merge-on-write state ----------

export interface Cooldown {
  until: number
  klass?: string | undefined
  reason?: string | undefined
}

export interface SessionPick {
  model: string
  at: number
}

export interface State {
  cooldowns: Record<string, Cooldown>
  sessions: Record<string, SessionPick>
}

export function decodeState(v: unknown): State {
  const s = asObject(v)
  return {
    cooldowns: entries(s.cooldowns, (x) => {
      const c = asObject(x)
      const until = optNumber(c.until)
      return until === undefined ? undefined : { until, klass: optString(c.klass), reason: optString(c.reason) }
    }),
    sessions: entries(s.sessions, (x) => {
      const p = asObject(x)
      const model = optString(p.model)
      return model === undefined ? undefined : { model, at: optNumber(p.at) ?? 0 }
    }),
  }
}

export function mergeState(disk: State, mine: State): State {
  const out: State = { cooldowns: { ...disk.cooldowns }, sessions: { ...disk.sessions } }
  for (const [k, v] of Object.entries(mine.cooldowns)) {
    const cur = out.cooldowns[k]
    if (!cur || cur.until < v.until) out.cooldowns[k] = v
  }
  for (const [k, v] of Object.entries(mine.sessions)) {
    const cur = out.sessions[k]
    if (!cur || cur.at <= v.at) out.sessions[k] = v
  }
  const now = Date.now()
  for (const [k, v] of Object.entries(out.cooldowns)) if (v.until < now) delete out.cooldowns[k]
  for (const [k, v] of Object.entries(out.sessions)) if (v.at < now - 30 * 864e5) delete out.sessions[k]
  return out
}

// ---------- eligibility ----------

function glob(pattern: string, s: string) {
  const re = new RegExp("^" + pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$", "i")
  return re.test(s)
}

export const key = (m: ModelInfo) => `${m.providerID}/${m.id}`

export function isFree(model: ModelInfo, cfg: Config) {
  const provider = model.providerID
  if (cfg.excludeProviders.includes(provider)) return false
  const c = model.cost
  const zero = !!c && c.input === 0 && c.output === 0
  return (cfg.freeTier[provider] ?? []).some((p) => (p === "$zero" ? zero : glob(p, model.id)))
}

const NON_CHAT = /content-safety|guard|lyria|tts|whisper|embed|rerank|image|audio|music|transcri|-live\b/i

export function isEligible(model: ModelInfo, cfg: Config, pins: Pick<Pins, "ban"> = { ban: [] }) {
  const id = key(model)
  if (isVirtual({ providerID: model.providerID, modelID: model.id })) return false
  // OpenRouter's own routers (auto, free, fusion, ...) report cost 0 but pick per request, possibly paid models.
  // A "~" id is an alias of another listed model, and its name can match a newer one that is not free.
  if (model.providerID === "openrouter" && /^(openrouter\/|~)/.test(model.id)) return false
  if (pins.ban.includes(id)) return false
  if (NON_CHAT.test(model.id)) return false
  if (model.status === "deprecated" || model.enabled === false) return false
  if (!model.capabilities?.toolcall) return false
  if ((model.limit?.context ?? 0) < cfg.minContext) return false
  return isFree(model, cfg)
}

// ---------- name matching ----------

const EFFORT = new Set(["max", "high", "medium", "low", "xhigh", "minimal", "thinking", "instant", "reasoning", "preview", "free", "exp", "latest", "nvfp4", "fp8", "fp4", "bf16", "it", "instruct", "chat", "harness", "codex"])
// Tokens that denote a different model variant: present on one side only means no match.
const QUALIFIERS = new Set(["small", "mini", "nano", "lite", "flash", "pro", "ultra", "super", "plus", "turbo", "air", "omni", "next", "code", "coder", "vl", "fin", "sante", "contributor", "lightning", "note", "xs", "s"])
const SIZE = /^\d+(\.\d+)?[bm]$/

export function tokens(name: string) {
  let s = name.toLowerCase()
  s = s.replace(/:free$/, "")
  if (s.includes("/")) s = s.slice(s.lastIndexOf("/") + 1)
  s = s.replace(/\(([^)]*)\)/g, " $1 ")
  s = s.replace(/(\d)-(\d{1,2})(?![\d.a-z])/g, "$1.$2") // AA slugs: muse-spark-1-3 -> 1.3 (not gemma-4-26b)
  s = s.replace(/([a-z]{2,})(\d)/g, "$1 $2") // qwen3.8 -> qwen 3.8, but keep a55b / k2 style
  s = s.replace(/\bv(\d)/g, "$1")
  return s
    .split(/[\s_\-/]+/)
    .filter(Boolean)
    .map((t) => t.replace(/^(\d+)\.0$/, "$1"))
    .filter((t) => !EFFORT.has(t) && !/^\d{4}$|^\d{8}$/.test(t))
}

// Returns extra-token count when `cand` tokens fit inside `board` tokens, else -1.
export function fit(cand: string[], board: string[]) {
  if (cand.length === 0) return -1
  const b = new Set(board)
  const c = new Set(cand)
  for (const t of c) if (!b.has(t)) return -1
  for (const t of b) if (!c.has(t) && QUALIFIERS.has(t)) return -1
  const cs = cand.filter((t) => SIZE.test(t))
  const bs = board.filter((t) => SIZE.test(t))
  if (cs.length && bs.length && !cs.some((t) => bs.includes(t))) return -1
  return [...b].filter((t) => !c.has(t)).length
}

// A leaderboard entry. bestMatch caches tokens(name) in `tokens`.
export interface Row {
  name: string
  value: number | undefined
  tokens?: string[] | undefined
}

// names: candidate name variants. Picks fewest extra tokens, then highest value.
export function bestMatch<R extends Row>(names: string[], rows: R[]) {
  let best: { row: R; extra: number } | undefined
  for (const n of names) {
    const ct = tokens(n)
    for (const r of rows) {
      const extra = fit(ct, r.tokens ?? (r.tokens = tokens(r.name)))
      if (extra < 0) continue
      const higher = r.value !== undefined && (best?.row.value === undefined || r.value > best.row.value)
      if (!best || extra < best.extra || (extra === best.extra && higher)) best = { row: r, extra }
    }
  }
  return best?.row
}

const SMALL = /\b(nano|mini|lite|small|xs|lightning|tiny)\b/i

export function looksSmall(name: string) {
  if (SMALL.test(name.replace(/[-_]/g, " "))) return true
  const m = name.toLowerCase().match(/(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)b(?![a-z0-9])/g)
  if (!m) return false
  const sizes = m.map((x) => parseFloat(x.replace(/[^0-9.]/g, "")))
  return Math.max(...sizes) < 40
}

// ---------- scoring ----------

export interface SourceHit {
  as: string
  value: number
  aa: number // `value` on Artificial Analysis's scale
}

export interface Scored {
  id: string
  score: number
  reason: string
  sources: Record<string, SourceHit>
  release_date: string | null
}

// The board every other one is converted to: Artificial Analysis's general index.
export const REFERENCE = "aa_intelligence"
// A board converts with enough models in common with AA, and an error under this share of AA's own spread
// (0.7 means it explains about half of the variance).
const MIN_PAIRS = 10
const MAX_ERROR = 0.7

type Pair = [value: number, aa: number]

interface Conversion {
  convert: (value: number) => number
  weight: number
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length

// The best value of each model on a board, whatever effort level it was run at.
function byModel(rows: Row[]) {
  const best = new Map<string, number>()
  for (const r of rows) {
    if (r.value === undefined) continue
    const name = [...new Set(tokens(r.name))].sort().join(" ")
    best.set(name, Math.max(best.get(name) ?? -Infinity, r.value))
  }
  return best
}

// Quantile matching: the median of one scale becomes the median of the other, and so on in between.
function converter(pairs: Pair[]) {
  const xs = pairs.map(([x]) => x).sort((a, b) => a - b)
  const ys = pairs.map(([, y]) => y).sort((a, b) => a - b)
  return (value: number) => {
    const lo = Math.max(0, xs.findLastIndex((x) => x <= value))
    const above = xs.findIndex((x) => x >= value)
    const hi = above < 0 ? xs.length - 1 : above
    const [x0 = 0, x1 = 0, y0 = 0, y1 = 0] = [xs[lo], xs[hi], ys[lo], ys[hi]]
    return x0 === x1 ? (y0 + y1) / 2 : y0 + ((y1 - y0) * (value - x0)) / (x1 - x0)
  }
}

// Learns a board's conversion from the models AA scores too. The error is measured on each model with that
// model left out; a board that predicts AA badly is dropped, and the rest weigh more the better they do.
function calibrate(rows: Row[], aa: Map<string, number>, maxError: number): Conversion | undefined {
  const pairs = [...byModel(rows)].flatMap(([name, value]): Pair[] => {
    const y = aa.get(name)
    return y === undefined ? [] : [[value, y]]
  })
  if (pairs.length < MIN_PAIRS) return undefined
  const error = Math.sqrt(mean(pairs.map(([x, y], i) => (converter(pairs.filter((_, j) => j !== i))(x) - y) ** 2)))
  return error < maxError ? { convert: converter(pairs), weight: 1 / Math.max(error, 1e-6) ** 2 } : undefined
}

function estimate(hits: { aa: number; weight: number }[]) {
  return hits.reduce((sum, h) => sum + h.aa * h.weight, 0) / hits.reduce((sum, h) => sum + h.weight, 0)
}

// The sources of a score, in order of preference; a model uses the first tier that has it: AA's general index
// as is, AA's other indices, then everything else.
function tiers(boards: Record<string, Row[]>) {
  const general = byModel(boards[REFERENCE] ?? [])
  const values = [...general.values()]
  const maxError = MAX_ERROR * Math.sqrt(mean(values.map((v) => (v - mean(values)) ** 2)))
  const calibrated = (srcs: string[], aa: Map<string, number>) =>
    new Map(srcs.flatMap((src): [string, Conversion][] => {
      const c = calibrate(boards[src] ?? [], aa, maxError)
      return c ? [[src, c]] : []
    }))
  const others = Object.keys(boards).filter((src) => src !== REFERENCE)
  const indices = calibrated(others.filter((src) => src.startsWith("aa_")), general)

  // Few models are on both AA's general index and the smaller boards, so AA's other indices fill in for it.
  const hits = new Map<string, { aa: number; weight: number }[]>()
  for (const [src, { convert, weight }] of indices) {
    for (const [name, value] of byModel(boards[src] ?? [])) hits.set(name, [...(hits.get(name) ?? []), { aa: convert(value), weight }])
  }
  const known = new Map([...[...hits].map(([name, h]): [string, number] => [name, estimate(h)]), ...general])
  const asIs: Conversion = { convert: (v) => v, weight: 1 }
  return [new Map([[REFERENCE, asIs]]), indices, calibrated(others.filter((src) => !src.startsWith("aa_")), known)]
}

// The names to look a model up by on the boards.
export function boardNames(m: ModelInfo, pins: Pins) {
  const alias = pins.alias[key(m)]
  return alias ? [alias] : [m.id, m.name ?? ""].filter((n) => n !== "")
}

// Best first: pinned models, then those with a score on AA's scale, then the unscored ones.
// boards: {aa_intelligence: rows, ...}; stealth: names of stealth models; now: ms
export function score(cands: ModelInfo[], boards: Record<string, Row[]>, stealth: string[], cfg: Config, pins: Pins, now = Date.now()) {
  const scored: Scored[] = []
  const unscored: Scored[] = []
  const preferred = tiers(boards)
  for (const m of cands) {
    const names = boardNames(m, pins)
    const sources: Record<string, SourceHit> = {}
    const hits: { aa: number; weight: number }[] = []
    for (const tier of preferred) {
      for (const [src, { convert, weight }] of tier) {
        const hit = bestMatch(names, boards[src] ?? [])
        if (hit?.value === undefined) continue
        const aa = convert(hit.value)
        sources[src] = { as: hit.name, value: hit.value, aa: +aa.toFixed(1) }
        hits.push({ aa, weight })
      }
      if (hits.length) break
    }
    const own = [tokens(m.id), tokens(m.name ?? "")].filter((t) => t.length)
    const isStealth = !hits.length && stealth.some((n) => own.some((t) => fit(t, tokens(n)) >= 0))
    let s: number
    let reason: string
    let into = scored
    if (hits.length) {
      s = estimate(hits)
      reason = `benchmarks (${Object.keys(sources).join(", ")})`
    } else if (isStealth && cfg.stealthScore !== undefined) {
      s = cfg.stealthScore
      reason = "stealth model (no benchmarks yet)"
    } else {
      into = unscored
      const released = Date.parse(m.release_date ?? "") || 0
      const ageDays = released ? (now - released) / 864e5 : 365
      s = cfg.unscoredBase + cfg.unscoredRecencyMax * Math.max(0, 1 - ageDays / 90)
      reason = isStealth ? "unscored, stealth model" : "unscored"
      if (looksSmall(`${m.id} ${m.name ?? ""}`)) {
        s -= cfg.smallPenalty
        reason += ", small-model penalty"
      }
    }
    into.push({ id: key(m), score: +s.toFixed(4), reason, sources, release_date: m.release_date ?? null })
  }
  const best = (a: Scored, b: Scored) => b.score - a.score
  const ranked = [...scored.sort(best), ...unscored.sort(best)]
  const pinned = pins.pin.flatMap((id) => ranked.filter((m) => m.id === id).map((m) => ({ ...m, reason: "pinned" })))
  return [...pinned, ...ranked.filter((m) => !pins.pin.includes(m.id))]
}

// The model ids of a ranking.json, best first.
export const rankedIds = (ranking: unknown) => list(asObject(ranking).models, (m) => optString(asObject(m).id))

// ---------- failure classification ----------

const RE_QUOTA = /free usage exceeded|usage limit|quota|exhausted|insufficient|credits|limit reached|daily limit|per[- ]day|freeusagelimit/i
const RE_RATE = /\b429\b|rate.?limit|too many requests|rate increased too quickly/i
const RE_SERVER = /\b5\d\d\b|overloaded|unavailable|internal|server.?error|provider returned error|terminated|fetch failed|econn|etimedout|socket/i
// A request the model is not at fault for: the conversation is too long, the output was cut or a filter refused it.
// A user abort never reaches the retry hook, and a transport error that says "aborted" is a provider fault.
const RE_IGNORE = /context.?overflow|context.?(length|window)|maximum context|prompt is too long|input is too long|output.?length|content.?(filter|policy)/i
// Also "Request too large": a per-minute token cap smaller than the request never clears for this prompt.
const RE_GONE = /freetiererror|free tier can only|model.?not.?found|no such model|does not exist|unknown model|not supported|no endpoints found|decommissioned|deprecated|\b404\b|request too large/i

export type FailureClass = CooldownClass | "auth"

export interface Failover {
  action: "failover"
  klass: FailureClass
  cooldownMs: number
  // "provider": cool every model of the provider, not just this one.
  scope?: "provider"
}

export type FailureDecision = Failover | { action: "wait" } | { action: "ignore" }

// A failed model request as opencode's retry hook reports it. `attempt` counts from the last
// switch and `delay` is the wait opencode would impose before retrying (ms, 0 if it will not retry).
export interface FailureInfo {
  type: string
  message: string
  status?: number | undefined
  body?: string | undefined
  attempt: number
  delay: number
}

// What kind of fault a failure is, or undefined when nothing identifies it. `type` is only a hint:
// opencode 2.0 was seen reporting provider.auth, provider.rate-limit, provider.invalid-request,
// provider.internal and provider.transport. provider.quota, provider.timeout and provider.no-route
// are unverified, so the status and the message decide whenever the type is unknown.
function failureKind({ type, message, status, body = "" }: FailureInfo) {
  const text = `${message} ${body}`
  if (status === 401 || status === 403 || type === "provider.auth") return "auth"
  // 402: a free-plan account asking for a model it cannot pay for. Model-scoped, like a removal.
  // A removal message only counts without a status or with a client error: a retried 5xx that mentions
  // a missing model is a transient provider fault.
  const clientError = status === undefined || (status >= 400 && status < 500 && status !== 429)
  if (status === 404 || status === 402 || /payment required/i.test(text) || (clientError && RE_GONE.test(text))) return "unavailable"
  if (RE_QUOTA.test(text) || type === "provider.quota") return "quota"
  if (status === 429 || type === "provider.rate-limit" || RE_RATE.test(text)) return "rate"
  if ((status !== undefined && status >= 500 && status < 600) || /^provider\.(internal|transport|timeout|no-route)$/.test(type) || RE_SERVER.test(text)) return "server"
  return undefined
}

// Decide whether the model is to blame (switch) or not (leave opencode's own retry alone).
export function classifyFailure(f: FailureInfo, cfg: Config): FailureDecision {
  if (RE_IGNORE.test(`${f.type} ${f.message}`)) return { action: "ignore" }
  const wait = Math.max(0, f.delay) || 0
  const min = (k: CooldownClass) => cfg.cooldownMinutes[k] * 60e3
  const fail = (klass: CooldownClass): FailureDecision => ({ action: "failover", klass, cooldownMs: Math.max(wait, min(klass)) })
  switch (failureKind(f)) {
    case "auth":
      return { action: "failover", klass: "auth", scope: "provider", cooldownMs: min("unavailable") }
    case "unavailable":
      return { action: "failover", klass: "unavailable", cooldownMs: min("unavailable") }
    case "quota":
      return fail("quota")
    // A rate limit waits for opencode's retry unless the wait is long or it repeats.
    case "rate":
      return wait > 60e3 || f.attempt >= 2 ? fail("rate") : { action: "wait" }
    case "server":
      return f.attempt >= 2 ? fail("server") : { action: "wait" }
    // An error nobody recognises gives up eventually.
    default:
      return f.attempt >= 3 ? { action: "failover", klass: "server", cooldownMs: min("server") } : { action: "wait" }
  }
}

export function coolingUntil(state: Pick<State, "cooldowns">, id: string, now = Date.now()) {
  const provider = id.split("/")[0]
  const a = state.cooldowns[id]?.until ?? 0
  const b = state.cooldowns[`${provider}/*`]?.until ?? 0
  const u = Math.max(a, b)
  return u > now ? u : 0
}

// Ordered candidate ids: ranking order first, then live free models the ranking has not seen (newest first).
export function orderCandidates(ranked: readonly string[], live: ModelInfo[], cfg: Config, pins: Pins) {
  const liveEligible = new Map<string, ModelInfo>()
  for (const m of live) if (isEligible(m, cfg, pins)) liveEligible.set(key(m), m)
  const ordered = ranked.filter((id) => liveEligible.has(id))
  const rest = [...liveEligible.values()]
    .filter((m) => !ordered.includes(key(m)))
    .sort((a, b) => (b.release_date ?? "").localeCompare(a.release_date ?? ""))
    .map(key)
  return [...ordered, ...rest]
}

// Pick: first candidate not cooling; if all cooling, the one whose cooldown ends first.
export function pick(ordered: string[], state: Pick<State, "cooldowns">, exclude: string[] = [], now = Date.now()) {
  const pool = ordered.filter((id) => !exclude.includes(id))
  const free = pool.find((id) => !coolingUntil(state, id, now))
  if (free) return { id: free, allCooling: false }
  if (!pool.length) return undefined
  const soonest = pool.reduce((a, b) => (coolingUntil(state, b, now) < coolingUntil(state, a, now) ? b : a))
  return { id: soonest, allCooling: true }
}

export const split = (id: string): ModelRef => {
  const i = id.indexOf("/")
  return { providerID: id.slice(0, i), modelID: id.slice(i + 1) }
}
