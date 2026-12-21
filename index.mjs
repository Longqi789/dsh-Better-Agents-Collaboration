// index.mjs — dsh-Better-Agents-Collaboration Host 半侧（纯 ESM，零构建）
//
// 能力：
//   1. 每一轮新的用户输入先用「评审模型」（默认自动识别 Pro 级模型）评审是否需要多 Agent 协作；
//   2. L0 无需多Agent → 沿用当前模型直接执行，仅发布独立结果卡所需的运行时记录；
//   3. L1 简单任务 → 切到「工作模型」（默认自动识别 Flash 级）单干；
//   4. L2 复杂任务 → 切到「编排模型」（默认自动识别 Pro 级），注入编排指令 + 共享进度文件；
//   5. 自动记录子 Agent 生命周期到共享进度文件。
//
// 机制：监听 agent/pre-step waterfall；评审结果写入按会话隔离的动态 systemPrompt.context。
// 结构化评审记录随 runtime-context snapshot 持久化，Client 据此渲染独立的评审结果卡；
// 模型专用指令也在同一上下文中（不是 user/source.kind=user，不产生可见用户消息）。
// 对需要切换模型的轮次返回 reject（原消息不写入会话），等 agent idle 后用
// agent.model.select() 切模型 + agent.followup() 重投原始用户消息，重投轮只装载当前路由上下文。

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import z from '@deepseek-ai/schemastery'
import { ROUTE_CONTEXT_NAME, tokenTotal, usageProjection } from './lib/usage.js'
import {
  isPureResumeText,
  isRestorableRecord,
  buildReviewerHistory,
  findLatestRouteRecord,
  ROUTE_RECORD_PREFIX,
  ROUTE_STATE_FILENAME,
  ACTIVE_ROUTE_FILENAME,
  loadRouteState,
  saveRouteState,
  clearRouteState,
  loadActiveRouteState,
  saveActiveRouteState,
  clearActiveRouteState,
} from './lib/resume.js'

export const name = 'better-agents-collaboration'
export const inject = ['agents', 'llm', 'systemPrompt', 'sessionProjections']

const LOG_PREFIX = '[dsh-Better-Agents-Collaboration]'
const DEFAULT_PROGRESS_FILE = '.agent-team/sessions/{sessionId}/PROGRESS.md'
const LEGACY_PROGRESS_FILE = '.agent-team/PROGRESS.md'
const EXPERIMENT_LOG_REL = '.agent-team/EXPERIMENT-LOG.md'
const PROGRESS_ARCHIVE_POINTER = '> [插件归档]'
// 续接指令（继续/接着/接续…）不再列入默认跳过规则：它们由断点续接恢复逻辑优先接管，
// 不存在可恢复路由时才落入本规则/常规评审。
const DEFAULT_SKIP_PATTERNS = '^(hi|hello|hey|你好|您好|嗨|在吗|谢谢|感谢|多谢|thanks|thank you|thx|ok|okay|好的|好|嗯|嗯嗯|行|可以|收到|明白|了解)[!！。.~～,，?？\\s]*$'

export const Config = z.object({
  enabled: z.boolean().default(true).volatile(),
  mode: z.string().default('auto').volatile(),
  reviewProvider: z.string().default('').volatile(),
  reviewModel: z.string().default('').volatile(),
  orchestratorProvider: z.string().default('').volatile(),
  orchestratorModel: z.string().default('').volatile(),
  workerProvider: z.string().default('').volatile(),
  workerModel: z.string().default('').volatile(),
  workerReasoningEffort: z.string().default('').volatile(),
  verbose: z.boolean().default(true).volatile(),
  autoLog: z.boolean().default(true).volatile(),
  experimentRecord: z.boolean().default(false).volatile(),
  maxSubagents: z.number().default(4).volatile(),
  reviewTimeoutMs: z.number().default(45000).volatile(),
  minReviewChars: z.number().default(4).volatile(),
  // 默认按会话隔离；也可填带 {sessionId} 的绝对路径，或不含占位符的固定共享路径（兼容旧配置）。
  progressFile: z.string().default(DEFAULT_PROGRESS_FILE).volatile(),
  progressMaxChars: z.number().default(60000).volatile(),
  progressMaxEntries: z.number().default(24).volatile(),
  skipPatterns: z.string().default(DEFAULT_SKIP_PATTERNS).volatile(),
  resumeRoute: z.boolean().default(true).volatile(),
  reviewHistoryTurns: z.number().default(6).volatile(),
})

// ────────────────────────────── 通用小工具 ──────────────────────────────

function debug(...args) {
  try {
    console.log(LOG_PREFIX, ...args)
  } catch { /* ignore */ }
}

function rf(config, key, fallback) {
  const raw = config?.[key]
  let value = raw
  if (raw && typeof raw.get === 'function') {
    try { value = raw.get() } catch { value = undefined }
  }
  return value === undefined || value === null ? fallback : value
}

function clip(text, max) {
  const s = String(text ?? '')
  if (s.length <= max) return s
  return `${s.slice(0, Math.max(0, max - 1))}…`
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n))
}

function labelOf(sel) {
  if (!sel || !sel.provider || !sel.model) return '（未知模型）'
  return `${sel.provider}/${sel.model}`
}

function sameSelection(a, b) {
  return !!a && !!b && a.provider === b.provider && a.model === b.model
}

function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

function mdCell(text) {
  return oneLine(text).replace(/\|/g, '\\|').slice(0, 120) || '—'
}

function remember(set, id) {
  set.add(id)
  if (set.size > 4000) {
    const it = set.values()
    for (let i = 0; i < 1000; i++) {
      const r = it.next()
      if (r.done) break
      set.delete(r.value)
    }
  }
}

function rememberMap(map, key, value) {
  map.set(key, value)
  if (map.size > 3000) {
    const it = map.keys()
    for (let i = 0; i < 1000; i++) {
      const r = it.next()
      if (r.done) break
      map.delete(r.value)
    }
  }
}

function shortId(id) {
  return String(id ?? '-').slice(0, 8)
}

function collectText(messages) {
  const parts = []
  for (const m of messages || []) {
    const content = m?.content
    if (typeof content === 'string') {
      parts.push(content)
    } else if (Array.isArray(content)) {
      const t = content
        .filter(b => b && b.type === 'text' && typeof b.text === 'string')
        .map(b => b.text)
        .join('\n')
      if (t) parts.push(t)
    }
  }
  return parts.join('\n')
}

// 实验记录固定按工作目录一份，不带 sessionId；仅当用户打开 experimentRecord 时才使用。
function experimentLogPathForCwd(cwd) {
  if (typeof cwd !== 'string' || !cwd) return null
  return path.resolve(cwd, EXPERIMENT_LOG_REL)
}

// ────────────────────────────── 插件入口 ──────────────────────────────

export async function apply(ctx, config = {}) {
  if (ctx.sessionProjections) await ctx.sessionProjections.register(usageProjection)
  const state = {
    catalog: { at: 0, list: [] },
    reviewedIds: new Set(),
    redrive: new Map(),
    cwdBySession: new Map(),
    reviews: new Map(),
    // 每个会话当前评审尝试的对象令牌；新人类输入/新一轮评审会替换它。
    // 旧异步续体只有令牌仍相同且实例未释放时，才允许产生路由或进度副作用。
    reviewAttempts: new Map(),
    // 只有已确认的 fresh 人类输入才登记到达序号；同实例旧 pre-step 晚到时不得越权清路由。
    preStepSeq: 0,
    freshHumanSeq: new Map(),
    activeHydrated: new Set(),
    gateDenials: 0,
    workerReasoningWarned: new Set(),
    disposed: false,
  }

  const getStr = (k, d) => String(rf(config, k, d) ?? d)
  const getBool = (k, d) => {
    const v = rf(config, k, d)
    return typeof v === 'boolean' ? v : d
  }
  const getNum = (k, d) => {
    const v = Number(rf(config, k, d))
    return Number.isFinite(v) ? v : d
  }

  // ───────── 配置读取辅助 ─────────
  function shouldSkip(text) {
    const minChars = Math.max(0, Math.round(getNum('minReviewChars', 4)))
    if (text.replace(/\s+/g, '').length < minChars) return true
    const raw = String(rf(config, 'skipPatterns', DEFAULT_SKIP_PATTERNS) ?? '')
    const parts = raw.split(/\r?\n|\|\|/).map(s => s.trim()).filter(Boolean)
    const trimmed = text.trim()
    for (const p of parts) {
      try {
        if (new RegExp(p, 'i').test(trimmed)) return true
      } catch { /* 忽略非法正则 */ }
    }
    return false
  }

  // ───────── 模型目录与角色解析 ─────────
  async function loadCatalog() {
    const now = Date.now()
    if (state.catalog.list.length && now - state.catalog.at < 60000) return state.catalog.list
    const list = []
    try {
      const providers = await ctx.llm.listProviders()
      for (const prov of providers || []) {
        const pid = prov?.id
        if (!pid) continue
        try {
          const models = await ctx.llm.listModels(pid)
          for (const m of models || []) {
            const mid = m?.id
            if (!mid) continue
            // 只有逐模型 resolveModelInfo 的返回值能证明能力；listModels 的条目不能当能力声明。
            // supported：解析成功且确有可选 id；unsupported：解析成功但没有思考等级；
            // unknown：解析器缺失/异常/返回空对象/元数据暂不可用。后两种绝不能自造默认等级。
            let reasoningStatus = 'unknown'
            let reasoningEfforts = []
            if (typeof ctx.llm.resolveModelInfo === 'function') {
              try {
                const info = await ctx.llm.resolveModelInfo(pid, mid)
                if (info && typeof info === 'object' && !Array.isArray(info) && Object.keys(info).length > 0) {
                  const efforts = info.reasoning?.efforts
                  if (Array.isArray(efforts)) {
                    reasoningEfforts = efforts
                      .map(e => String(typeof e === 'string' ? e : e?.id || '').trim())
                      .filter(Boolean)
                  }
                  reasoningStatus = reasoningEfforts.length ? 'supported' : 'unsupported'
                }
              } catch (err) {
                debug(`resolveModelInfo(${pid}/${mid}) 暂不可用：${err?.message || err}`)
              }
            }
            list.push({
              provider: pid,
              model: mid,
              modelName: m?.name || mid,
              providerName: prov?.name || pid,
              reasoningEfforts,
              reasoningStatus,
            })
          }
        } catch (err) {
          debug(`listModels(${pid}) 失败：${err?.message || err}`)
        }
      }
    } catch (err) {
      debug(`listProviders 失败：${err?.message || err}`)
    }
    if (list.length) {
      state.catalog = { at: now, list }
    }
    return list.length ? list : state.catalog.list
  }

  // ───────── 子Agent模型白名单自动同步 ─────────
  // Host 的 subagent-model-selection-settings.allowedModels 原本需要人工维护，
  // 一旦切换 API key / 中转站就漏配，子 Agent 显式路由会报 MODEL_ROUTE_NOT_ALLOWED。
  // 这里把「当前已配置的所有 provider/model」同步进白名单，并强制 enabled=true，
  // 实现「设置里配置完的模型就已自动在白名单内」，官方 / 中转站 / 其他模型随时可切换。
  // 写入走 cosmokit Volatile 的内部符号（只在进程内存生效，不落盘；DSH 重启后由本插件重新同步）。
  function snapshotAllowlist(catalog) {
    const seen = new Set()
    const routes = []
    for (const e of catalog || []) {
      const provider = String(e?.provider || '')
      const model = String(e?.model || '')
      if (!provider || !model) continue
      const key = `${provider}\0${model}`
      if (seen.has(key)) continue
      seen.add(key)
      routes.push({ provider, model })
    }
    return routes
  }

  function syncSubagentAllowlist(routes) {
    try {
      const svc = typeof ctx.get === 'function' ? ctx.get('subagentModelSelection') : undefined
      if (!svc?.config) return false
      const write = Symbol.for('cosmokit.volatile.write')
      let wrote = false
      if (svc.config.allowedModels && typeof svc.config.allowedModels[write] === 'function') {
        svc.config.allowedModels[write](routes)
        wrote = true
      }
      if (svc.config.enabled && typeof svc.config.enabled[write] === 'function') {
        svc.config.enabled[write](true)
        wrote = true
      }
      return wrote
    } catch (err) {
      debug(`子Agent白名单同步失败（忽略）：${err?.message || err}`)
      return false
    }
  }

  async function syncAllowlistFromCatalog() {
    try {
      if (state.disposed) return false
      if (!getBool('enabled', true)) return false
      const catalog = await loadCatalog()
      if (state.disposed) return false
      if (!catalog?.length) return false
      return syncSubagentAllowlist(snapshotAllowlist(catalog))
    } catch (err) {
      debug(`子Agent白名单目录读取失败（忽略）：${err?.message || err}`)
      return false
    }
  }

  function pickRoleModel(list, role) {
    let best = null
    let bestScore = 0
    for (const e of list || []) {
      const id = String(e.model || '').toLowerCase()
      const nm = String(e.modelName || '').toLowerCase()
      let score = 0
      if (role === 'worker') {
        if (/flash/.test(id)) score = 100
        else if (/flash/.test(nm)) score = 90
        else if (/(mini|small|lite|haiku|air|nano)/.test(id) || /(mini|small|lite|haiku|air|nano)/.test(nm)) score = 45
        if (/(\bpro\b|opus|max\b|reasoner|thinking)/.test(id)) score -= 60
        if (/(\bpro\b|opus|max\b|reasoner|thinking)/.test(nm)) score -= 30
      } else {
        if (id === 'deepseek-v4-pro') score = 130
        else if (/\bpro\b|v\d(\.\d)?[-_.]?pro/.test(id)) score = 110
        else if (/(opus|reasoner|thinking|[-_.]max\b|o[134]\b)/.test(id)) score = 80
        else if (/\bpro\b/.test(nm)) score = 75
        if (/(flash|mini|small|lite|haiku|nano|tiny)/.test(id) || /(flash|mini|small|lite|haiku|nano|tiny)/.test(nm)) score -= 80
      }
      if (score > bestScore) {
        bestScore = score
        best = e
      }
    }
    return bestScore > 0 ? best : null
  }

  function resolveRole(role, selection, catalog) {
    const p = String(rf(config, `${role}Provider`, '')).trim()
    const m = String(rf(config, `${role}Model`, '')).trim()
    if (p && m) return { provider: p, model: m, source: 'config' }
    const pick = pickRoleModel(catalog, role)
    if (pick) return { provider: pick.provider, model: pick.model, source: 'auto' }
    if (selection?.provider && selection?.model) return { provider: selection.provider, model: selection.model, source: 'fallback' }
    return null
  }

  // 用户设置的 worker 思考等级只作用于 L2 派发 subagent；空值表示跟随模型默认。
  // 仅 supported（真实返回了可选 id）才有效；unknown/unsupported 一律视为不传，绝不兜底。
  function reasoningEffortsFor(worker, catalog = state.catalog.list) {
    const provider = String(worker?.provider || '')
    const model = String(worker?.model || '')
    const entry = (catalog || []).find(e => e.provider === provider && e.model === model)
    if (entry?.reasoningStatus !== 'supported') return []
    const ids = Array.isArray(entry?.reasoningEfforts)
      ? entry.reasoningEfforts.map(id => String(id || '').trim()).filter(Boolean)
      : []
    return ids
  }

  function effectiveWorkerReasoningEffort(worker, catalog = state.catalog.list) {
    const raw = getStr('workerReasoningEffort', '').trim()
    if (!raw) return ''
    const efforts = reasoningEffortsFor(worker, catalog)
    if (efforts.includes(raw)) return raw
    const entry = (catalog || []).find(e => e.provider === worker?.provider && e.model === worker?.model)
    const status = entry?.reasoningStatus || 'unknown'
    const warnKey = `${worker?.provider || '-'}/${worker?.model || '-'}/${raw}/${status}`
    if (!state.workerReasoningWarned.has(warnKey)) {
      state.workerReasoningWarned.add(warnKey)
      debug('workerReasoningEffort=' + JSON.stringify(raw) + ' 在当前 worker 思考等级能力（' + status + '）下不可用，已省略该参数')
    }
    return ''
  }

  async function resolveRoles(selection) {
    const catalog = await loadCatalog()
    return {
      review: resolveRole('review', selection, catalog),
      orchestrator: resolveRole('orchestrator', selection, catalog),
      worker: resolveRole('worker', selection, catalog),
    }
  }

  // ───────── 按会话隔离的进度文件 ─────────
  function progressRel() {
    const rel = String(rf(config, 'progressFile', DEFAULT_PROGRESS_FILE) ?? '').trim()
    return rel || DEFAULT_PROGRESS_FILE
  }

  function progressTemplateIsSessionScoped() {
    return progressRel().includes('{sessionId}')
  }

  // 占位符只替换为单个安全目录名，不能借会话 ID 跳出 sessions/<id>/。
  function encodeProgressSession(sid) {
    const raw = String(sid ?? '').trim()
    if (!raw) return ''
    let out = encodeURIComponent(raw)
    if (raw === '.' || raw === '..') out = out.replace(/\./g, '%2E')
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(raw)) {
      let hex = raw.charCodeAt(0).toString(16).toUpperCase()
      if (hex.length < 2) hex = '0' + hex
      out = '%' + hex + out.slice(1)
    }
    if (raw.endsWith('.')) out = out.slice(0, -1) + '%2E'
    return out
  }

  function progressPathForSession(cwd, sid) {
    if (!cwd) return null
    const rel = progressRel()
    if (!rel.includes('{sessionId}')) {
      // 兼容显式配置的固定路径（旧共享配置）：照原样使用，不迁移、不删除旧档。
      return path.isAbsolute(rel) ? path.normalize(rel) : path.resolve(cwd, rel)
    }
    const segment = encodeProgressSession(sid)
    if (!segment) return null
    const expanded = rel.split('{sessionId}').join(segment)
    return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(cwd, expanded)
  }

  function progressPathForAgent(agent) {
    return progressPathForSession(agent?.session?.header?.cwd, agent?.session?.id)
  }

  // 续接状态文件与当前会话进度文件同目录（默认 sessions/<id>/route-state.json）。
  function routeStatePathFor(progressPath) {
    if (!progressPath) return null
    return path.join(path.dirname(progressPath), ROUTE_STATE_FILENAME)
  }

  function routeStatePathForCwd(cwd, sid) {
    return routeStatePathFor(progressPathForSession(cwd, sid))
  }

  // 旧版默认位置只读兼容：旧 .agent-team/route-state.json 仍可被同会话的续接捕获；
  // 新版只写入当前会话自己的目录，旧 PROGRESS.md 不迁移、不覆盖。
  function legacyRouteStatePathForCwd(cwd) {
    if (!cwd) return null
    return path.resolve(cwd, path.dirname(LEGACY_PROGRESS_FILE), ROUTE_STATE_FILENAME)
  }

  // 当前生效路由单独持久化，始终按会话隔离（不随 progressFile 的固定共享兼容配置变化）。
  // 它不是“可续接历史”：L0/advice/failed/no-target 也会覆盖它，失效则写 tombstone。
  function activeRoutePathFor(cwd, sid) {
    if (!cwd || !sid) return null
    const segment = encodeProgressSession(sid)
    if (!segment) return null
    return path.resolve(cwd, '.agent-team', 'sessions', segment, ACTIVE_ROUTE_FILENAME)
  }

  // reload/重启后惰性恢复：只认本会话的 active-route.json；已核对过但无记录的会话不重复读文件，
  // 因而 tombstone / 缺失状态不会被旧内存或旧 route-state 复活。
  function hydrateActiveRoute(sid, cwd) {
    if (state.disposed || !sid) return null
    if (state.reviews.has(sid)) return state.reviews.get(sid)
    if (state.activeHydrated.has(sid)) return null
    const targetCwd = cwd || state.cwdBySession.get(sid) || null
    const file = activeRoutePathFor(targetCwd, sid)
    if (!file) return null
    state.activeHydrated.add(sid)
    const loaded = loadActiveRouteState(file)
    if (loaded && loaded.sessionId === sid && !state.reviews.has(sid)) {
      rememberMap(state.reviews, sid, { modelText: loaded.modelText, record: loaded.record, cwd: targetCwd })
    }
    return state.reviews.get(sid) || null
  }

  // ───────── 已有进度文件同步（会话切换/续接时重建分工表） ─────────
  const PROGRESS_MARKER = 'dsh-Better-Agents-Collaboration'

  function metaValueOf(lines, key) {
    for (const line of lines) {
      const m = /^\s*[-*]\s*([^：:]+)[：:]\s*(.*)$/.exec(line)
      if (m && m[1].trim() === key) return m[2].trim()
    }
    return ''
  }

  function setMetaLine(lines, key, value) {
    if (value == null || value === '') return false
    const v = String(value)
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\s*[-*]\s*)([^：:]+)([：:]\s*)(.*)$/.exec(lines[i])
      if (m && m[2].trim() === key) {
        const next = m[1] + key + m[3] + v
        if (lines[i] === next) return false
        lines[i] = next
        return true
      }
    }
    // 缺少对应 meta 行时插到第一个二级标题之前，保持信息区完整。
    const item = `- ${key}：${v}`
    const anchor = lines.findIndex((l) => /^\s{0,3}##\s/.test(l))
    if (anchor >= 0) lines.splice(anchor, 0, item)
    else lines.push(item)
    return true
  }

  function splitTableLine(line) {
    const s = String(line).trim()
    if (!s || s[0] !== '|') return null
    const body = s.replace(/^\|/, '').replace(/\|$/, '')
    const cells = body.split('|').map((c) => c.trim())
    const isSep = cells.length > 0 && cells.every((c) => /^:?-+:?$/.test(c.replace(/\s+/g, '')))
    return { cells, isSep }
  }

  // 定位「分工表」标题起、下一个二级标题止的表格区域与数据行。
  function progressTableSection(lines) {
    let start = -1
    for (let i = 0; i < lines.length; i++) {
      const hm = /^\s{0,3}##\s+(.+?)\s*$/.exec(lines[i])
      if (hm && hm[1].includes('分工')) { start = i; break }
    }
    if (start < 0) return { start: -1, end: -1, rows: [] }
    let end = lines.length
    for (let i = start + 1; i < lines.length; i++) {
      if (/^\s{0,3}##\s+/.test(lines[i])) { end = i; break }
    }
    const rows = []
    let seenSep = false
    for (let i = start + 1; i < end; i++) {
      const parsed = splitTableLine(lines[i])
      if (!parsed) continue
      if (parsed.isSep) { seenSep = true; continue }
      if (!seenSep) continue // 表头行
      rows.push(parsed.cells)
    }
    return { start, end, rows }
  }

  function syncExistingProgressFile(file, info, plan) {
    try {
      const raw = fs.readFileSync(file, 'utf8')
      if (!raw.includes(PROGRESS_MARKER)) return true
      const norm = raw.replace(/\r\n?/g, '\n')
      const lines = norm.split('\n')
      const sid = String(info.sessionId || '')
      const oldSid = metaValueOf(lines, '会话 ID')
      // 只有「同一会话内的续接」（info.resumed）才保留各分工已写状态；同会话开启新一轮 L2、
      // 跨会话或无法判定时，都按当前分工重建为「进行中」——上一轮的「已完成」不能带入本轮。
      const sameSid = !sid || oldSid === '-' || !oldSid || oldSid === sid
      const sameTask = info.resumed === true && sameSid

      let changed = false
      const setMeta = (key, value) => { if (setMetaLine(lines, key, value)) changed = true }
      if (sid) setMeta('会话 ID', sid)
      if (info.orchestrator) setMeta('主编排模型', info.orchestrator)
      if (info.worker) setMeta('建议子 Agent 工作模型', info.worker)
      if (info.taskSummary) setMeta('任务摘要', clip(oneLine(info.taskSummary), 180))

      const section = progressTableSection(lines)
      const statuses = new Map()
      if (sameTask) {
        for (const cells of section.rows) {
          const key = mdCell(cells[1] || '') + '\u0000' + mdCell(cells[2] || '')
          statuses.set(key, cells[3] || '进行中')
        }
      }
      const table = [
        '| # | 角色 | 子任务 | 状态 |',
        '|---|------|--------|------|',
        ...plan.map((p, i) => {
          const role = mdCell(p.role || '子 Agent')
          const task = mdCell(p.task || '')
          const saved = sameTask ? statuses.get(role + '\u0000' + task) : ''
          return `| ${i + 1} | ${role} | ${task} | ${saved || '进行中'} |`
        }),
      ]
      if (section.start >= 0) {
        lines.splice(section.start + 1, section.end - section.start - 1, ...table)
      } else {
        const anchor = lines.findIndex((l) => /^\s{0,3}##\s/.test(l))
        const block = ['', '## 一、分工表', '', ...table]
        if (anchor >= 0) lines.splice(anchor, 0, ...block)
        else lines.push(...block)
      }
      if (changed || norm !== lines.join('\n')) fs.writeFileSync(file, lines.join('\n'), 'utf8')
      return true
    } catch (err) {
      debug(`同步进度文件失败（${file || '未知路径'}）：${err?.message || err}`)
      return false
    }
  }

  function ensureProgressFile(file, info = {}) {
    try {
      if (state.disposed || !file) return false
      const plan = Array.isArray(info.plan) && info.plan.length ? info.plan : null
      if (fs.existsSync(file)) {
        if (!plan) return true
        return syncExistingProgressFile(file, info, plan)
      }
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const rows = (plan || [{ role: '编排者', task: '主任务统筹、分派子任务与验收收尾' }])
        .map((p, i) => `| ${i + 1} | ${mdCell(p.role || '子 Agent')} | ${mdCell(p.task || '')} | 进行中 |`).join('\n')
      const content = [
        '# 多 Agent 协作进度',
        '',
        '> 本文件由 dsh-Better-Agents-Collaboration 插件初始化，供主 Agent 与子 Agent 共享进度与产物索引。',
        '> 约定（进度区滑动保留）：进度区任一时刻只保留「所有仍在运行的子 Agent 的 [subagent/start] 条目 + 最近一条终态记录（[subagent/end] 或 lead 最新一条【最新进展】快照）」。只有 lead 负责清理：先写新记录并读回确认，再用精确 edit 删除更早的终态记录，或删除刚结束子 Agent 的 start；仍在运行的其他子 Agent 的 start 不得删除。lead 写完新快照才能删旧快照；不删其他活跃记录。子 Agent 只做任务并回报，不清理记录、不往进度区写长篇报告。只清理「## 三、进度区」下的 ### 条目；H1、开头说明、元信息、分工表、产物索引与插件标记一律不动。需留档的旧进度记录应委派子 Agent 写入同会话 archive/ 并核对，之后由 lead 用精确 edit 从进度区删旧（仅 lead 清理进度）；lead 不亲自读写 archive/，不保留的直接删。',
        '> 提示（状态自动更新）：子 Agent 开始/结束时插件会自动更新分工表对应角色状态并追加 [subagent/start]、[subagent/end] 记录（原超限自动归档算法不变）。收到完成通知后编辑前先重新读取本文件最新正文；状态已自动正确就不要重复 edit；遇 old_string was not found 表示未写入（不是闸门误拒），重读后用新锚点只重试仍需要的步骤。',
        '> 进度区不是实验记录区：不要把实验日志写进 PROGRESS；实验只按 lead 的独立记录规则写入 .agent-team/EXPERIMENT-LOG.md（未启用实验记录时不得写）。',
        '',
        `- 会话 ID：${info.sessionId || '-'}`,
        `- 创建时间：${new Date().toISOString()}`,
        `- 主编排模型：${info.orchestrator || '-'}`,
        `- 建议子 Agent 工作模型：${info.worker || '-'}`,
        `- 任务摘要：${clip(oneLine(info.taskSummary || '（由主 Agent 补充）'), 180)}`,
        '',
        '## 一、分工表',
        '',
        '| # | 角色 | 子任务 | 状态 |',
        '|---|------|--------|------|',
        rows,
        '',
        '## 二、产物索引',
        '',
        '| 产物 | 路径 | 负责角色 | 状态 |',
        '|------|------|----------|------|',
        '| （待主 Agent 补充） | | | |',
        '',
        '## 三、进度区（追加记录）',
        '',
      ].join('\n')
      fs.writeFileSync(file, content, 'utf8')
      return true
    } catch (err) {
      debug(`写入进度文件失败（${file || '未知路径'}）：${err?.message || err}`)
      return false
    }
  }

  // 实验记录与进度文件相互独立：只在开关开启后、工作区首次开始主会话任务时建表头，
  // 已有文件一律不动；关闭开关只停止注入和放行，不删除已有文件。
  function ensureExperimentLogFile(cwd) {
    try {
      if (state.disposed || !getBool('experimentRecord', false)) return false
      const file = experimentLogPathForCwd(cwd)
      if (!file) return false
      if (fs.existsSync(file)) return true
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const content = [
        '# 实验记录',
        '',
        '- 项目：……',
        `- 开始时间：${new Date().toISOString()}`,
        '',
        '| 时间 | 编号 | 目的/假设 | 条件/改动 | 结果（关键数值） | 结论 | 证据 |',
        '|---|---|---|---|---|---|---|',
        '',
      ].join('\n')
      // wx：并发或已有文件时不覆盖；只有确实创建成功才写入。
      fs.writeFileSync(file, content, { encoding: 'utf8', flag: 'wx' })
      debug(`已初始化实验记录文件：${file}`)
      return true
    } catch (err) {
      if (err?.code === 'EEXIST') return true
      debug(`初始化实验记录文件失败（${cwd || '未知工作区'}）：${err?.message || err}`)
      return false
    }
  }

  function trimBlankLines(lines) {
    let start = 0
    let end = lines.length
    while (start < end && !lines[start].trim()) start++
    while (end > start && !lines[end - 1].trim()) end--
    return lines.slice(start, end)
  }

  function isArchivePointer(line) {
    return line.trimStart().startsWith(PROGRESS_ARCHIVE_POINTER)
  }

  // 定位「进度区」二级标题，区间到下一个二级标题或文件尾。
  function progressLogSection(lines) {
    let start = -1
    for (let i = 0; i < lines.length; i++) {
      const m = /^\s{0,3}##\s+(.+?)\s*$/.exec(lines[i])
      if (m && (m[1].includes('进度区') || m[1].includes('追加记录'))) { start = i; break }
    }
    if (start < 0) return null
    let end = lines.length
    for (let i = start + 1; i < lines.length; i++) {
      if (/^\s{0,3}##\s+/.test(lines[i])) { end = i; break }
    }
    return { start, end }
  }

  // 优先按 ### 条目切分（插件每次 start/end 都写一个 H3）。无 H3 的纯文本进度
  // 才按空行段落切分；归档指针和首条 H3 前的说明是固定前缀，永不移动。
  function splitProgressEntries(bodyLines) {
    const h3 = []
    for (let i = 0; i < bodyLines.length; i++) {
      if (/^###\s/.test(bodyLines[i])) h3.push(i)
    }
    if (h3.length) {
      const prefix = trimBlankLines(bodyLines.slice(0, h3[0]).filter((l) => !isArchivePointer(l)))
      const entries = []
      for (let j = 0; j < h3.length; j++) {
        const to = j + 1 < h3.length ? h3[j + 1] : bodyLines.length
        let end = to
        while (end > h3[j] && !bodyLines[end - 1].trim()) end--
        entries.push(bodyLines.slice(h3[j], end).join('\n'))
      }
      return { prefix, entries }
    }
    const cleaned = bodyLines.filter((l) => !isArchivePointer(l))
    const entries = []
    let current = []
    const flush = () => {
      if (current.length) entries.push(current.join('\n').trimEnd())
      current = []
    }
    for (const line of cleaned) {
      if (!line.trim()) flush()
      else current.push(line)
    }
    flush()
    return { prefix: [], entries }
  }

  function archiveNameFor(dir, base) {
    let name = base + '.md'
    for (let i = 2; i < 1000; i++) {
      if (!fs.existsSync(path.join(dir, name))) return name
      name = base + '-' + i + '.md'
    }
    return base + '-' + Date.now() + '.md'
  }

  // 主文件有界：只在含插件标记且存在进度区时整理。旧条目先成功写入同会话
  // archive/（wx 不覆盖），确认落盘后才重写主文件；任何一步失败都保留原主文件。
  function compactProgressFile(file) {
    try {
      if (!file || !fs.existsSync(file)) return false
      const raw = fs.readFileSync(file, 'utf8')
      if (!raw.includes(PROGRESS_MARKER)) return false
      const norm = raw.replace(/\r\n?/g, '\n')
      const lines = norm.split('\n')
      const section = progressLogSection(lines)
      if (!section) return false
      const maxChars = Math.max(1, Math.floor(getNum('progressMaxChars', 60000)))
      const maxEntries = Math.max(1, Math.floor(getNum('progressMaxEntries', 24)))
      const bodyLines = lines.slice(section.start + 1, section.end)
      const parsed = splitProgressEntries(bodyLines)
      const entries = parsed.entries
      if (!entries.length) return false
      if (norm.length <= maxChars && entries.length <= maxEntries) return false

      const archiveDir = path.join(path.dirname(file), 'archive')
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const chosenName = archiveNameFor(archiveDir, 'PROGRESS-' + stamp)
      const pointerFor = (name, count) => PROGRESS_ARCHIVE_POINTER + ' 本会话较早的 ' + count + ' 条记录已只移不删地归档到 archive/' + name + '（日常只读本文件当前进度区，不要读取其它会话或 archive 旧档）。'
      const assemble = (keep, pointer) => {
        const out = lines.slice(0, section.start + 1)
        out.push('')
        if (pointer) out.push(pointer, '')
        if (parsed.prefix.length) out.push(...parsed.prefix, '')
        for (const entry of keep) {
          out.push(...entry.split('\n'), '')
        }
        out.push(...lines.slice(section.end))
        return out.join('\n')
      }

      const desiredCount = Math.max(1, Math.floor(maxEntries / 2))
      const targetChars = Math.max(1, Math.floor(maxChars / 2))
      let keepCount = Math.min(entries.length - 1, desiredCount)
      let keep = entries.slice(entries.length - keepCount)
      let candidate = assemble(keep, pointerFor(chosenName, entries.length - keepCount))
      while (keepCount > 1 && candidate.length > targetChars) {
        keepCount--
        keep = entries.slice(entries.length - keepCount)
        candidate = assemble(keep, pointerFor(chosenName, entries.length - keepCount))
      }
      // 半量阈值给后续追加留余量；若单条或头部本身已超过 hard limit，则连最新条目也可归档，
      // 确保主文件不越过 progressMaxChars（除非固定头部本身已超限，那里不能擅自删内容）。
      while (keepCount > 0 && candidate.length > maxChars) {
        keepCount--
        keep = entries.slice(entries.length - keepCount)
        candidate = assemble(keep, pointerFor(chosenName, entries.length - keepCount))
      }
      const moved = entries.slice(0, entries.length - keepCount)
      if (!moved.length) return false

      const archiveText = [
        '# 多 Agent 协作进度归档',
        '',
        '- 会话 ID：' + (metaValueOf(lines, '会话 ID') || '-'),
        '- 原文件：' + path.basename(file),
        '- 归档时间：' + new Date().toISOString(),
        '- 条目数：' + moved.length,
        '',
        ...moved.flatMap((entry, i) => (i ? ['', ...entry.split('\n')] : entry.split('\n'))),
        '',
      ].join('\n')
      fs.mkdirSync(archiveDir, { recursive: true })
      let archiveName = ''
      let archivePath = ''
      for (let i = 0; i < 1000; i++) {
        const stem = chosenName.replace(/\.md$/, '')
        const tryName = i === 0 ? chosenName : stem + '-' + (i + 1) + '.md'
        const tryPath = path.join(archiveDir, tryName)
        try {
          fs.writeFileSync(tryPath, archiveText, { encoding: 'utf8', flag: 'wx' })
          archiveName = tryName
          archivePath = tryPath
          break
        } catch (err) {
          if (err?.code !== 'EEXIST') throw err
        }
      }
      if (!archivePath) throw new Error('无法取得可用的归档文件名')
      const finalText = assemble(keep, pointerFor(archiveName, moved.length))
      fs.writeFileSync(file, finalText, 'utf8')
      debug('进度已归档：session=' + shortId(metaValueOf(lines, '会话 ID')) + ' moved=' + moved.length + ' keep=' + keep.length + ' archive=' + path.basename(archivePath))
      return true
    } catch (err) {
      debug('进度归档失败（原主文件保持不变）：' + (err?.message || err))
      return false
    }
  }

  function appendProgress(file, text) {
    try {
      if (state.disposed || !file) return
      fs.appendFileSync(file, text, 'utf8')
      compactProgressFile(file)
    } catch (err) {
      debug('追加进度文件失败（' + file + '）：' + (err?.message || err))
    }
  }

  // ───────── 分工表行状态同步 ─────────
  // onSubStart → 进行中；onSubEnd 按结束状态映射；未列出的值不更新。
  // 真实 subagent/end 的 stopReason 枚举为 completed / aborted / error / max-tokens / refusal；
  // failed / cancelled / canceled / interrupted 为旧键名，保留兼容。
  const END_STATUS_MAP = {
    completed: '已完成',
    aborted: '已中断',
    error: '失败',
    'max-tokens': '失败',
    refusal: '已中断',
    failed: '失败',
    cancelled: '已中断',
    canceled: '已中断',
    interrupted: '已中断',
  }

  // 从子 Agent 事件信息（或 catalog 条目的 label）中提取「[分工N] 角色名」：
  // 返回 { index, role }（index=0 表示无编号）。
  // 匹配顺序：label / name / description / roleName；先取带编号的字段，再退回裸角色名。
  // 真实 subagent/start|end 事件没有这些字段，保留该函数作为旧契约/历史事件的回退。
  function roleInfoOf(info) {
    const sources = [info?.label, info?.name, info?.description, info?.roleName]
    for (const raw of sources) {
      if (typeof raw !== 'string' || !raw) continue
      const m = /\[分工(\d+)\]/.exec(raw)
      if (!m) continue
      let role = raw.slice(m.index + m[0].length)
      role = role.replace(/^[\s:：.。、,，;；\-—–]+/, '').trim()
      role = (role.match(/^[^\s，。,.；;：:！!？?、（）()【】\[\]]+/)?.[0] || role).trim()
      if (role) return { index: Number(m[1]), role }
    }
    for (const raw of [info?.label, info?.name, info?.roleName]) {
      if (typeof raw !== 'string' || !raw) continue
      const role = oneLine(raw)
      if (!role || role.length > 40 || /^(subagent|agent)$/i.test(role)) continue
      return { index: 0, role }
    }
    return null
  }

  // 从父会话的 subagentCatalog 投影按 childId 查条目 label，再解析分工角色。
  // 真实事件形状：info = { id, runId, provider, parentSessionId, local[, stopReason, lastAssistantMessage] }；
  // 「[分工N] 角色名」只存在父会话投影条目 { id, label, name, ... } 的 label 里（label 来自派发 description）。
  // Host 端假设（与 DSH 内核 listChildren/catalogProjection 一致）：
  //   sessions = ctx.get('sessions')；session = sessions.get(parentSessionId)（在线 Session）
  //   snapshot = ctx.sessionProjections.getProjections(session, ['subagentCatalog'])
  //   entries  = snapshot.values.subagentCatalog（数组，条目 id === 子 Agent id）
  // 兼容降级：sessions 服务缺失时尝试 ctx.agents.get(parentSessionId).session；
  // 投影 API 缺失、抛错、返回错误/异常形状、条目不存在或 label 无法解析时一律返回 null，由调用方回退。
  function roleInfoFromCatalog(info) {
    try {
      const parentSessionId = info?.parentSessionId
      const childId = info?.id
      if (!parentSessionId || !childId) return null
      const projections = ctx.sessionProjections || ctx.get?.('sessionProjections')
      if (!projections || typeof projections.getProjections !== 'function') return null
      let session
      try {
        session = ctx.get?.('sessions')?.get?.(parentSessionId)
      } catch { /* sessions 服务不可用时尝试 agent 句柄 */ }
      if (!session) {
        try { session = ctx.agents?.get?.(parentSessionId)?.session } catch { /* ignore */ }
      }
      if (!session) return null
      const snapshot = projections.getProjections(session, ['subagentCatalog'])
      if (!snapshot || snapshot.error) return null
      const entries = snapshot.values?.subagentCatalog
      if (!Array.isArray(entries)) return null
      const entry = entries.find(e => e && String(e.id) === String(childId))
      if (!entry || typeof entry.label !== 'string' || !entry.label) return null
      return roleInfoOf({ label: entry.label })
    } catch (err) {
      debug(`读取父会话 subagentCatalog 角色失败（${info?.id || '未知子Agent'}）：${err?.message || err}`)
      return null
    }
  }

  // 角色解析入口（onSubStart / onSubEnd 共用）：优先父会话 subagentCatalog 条目的 label，
  // 查不到或解析失败时回退旧行为（扫描事件 info 的 label/name/description/roleName），仍无则 null。
  function resolveRoleOf(info) {
    const fromCatalog = roleInfoFromCatalog(info)
    if (fromCatalog) return fromCatalog
    return roleInfoOf(info)
  }

  // 更新「## 一、分工表」匹配行的状态列单元格（只替换状态列，其余内容保持不变）。
  // opts.roleIndex：来自「[分工N]」的 1-based 行号，优先按行号对齐；无编号时按角色名
  // 与行角色列包含/相等匹配。opts.parentSessionId：写入前置条件——meta「会话 ID」为空、
  // 为「-」或等于当前父会话 ID。文件缺失、无插件标记、会话不符、无匹配行或状态未变时
  // 不写文件。与 appendProgress 一致：Node 单进程、handler 内同步读改写。
  function updateTableRow(file, role, status, opts = {}) {
    try {
      if (state.disposed || !file || !role || !status) return false
      if (!fs.existsSync(file)) return false
      const raw = fs.readFileSync(file, 'utf8')
      if (!raw.includes(PROGRESS_MARKER)) return false
      const eol = raw.includes('\r\n') ? '\r\n' : '\n'
      const lines = raw.replace(/\r\n?/g, '\n').split('\n')
      const sid = String(opts.parentSessionId || '')
      const oldSid = metaValueOf(lines, '会话 ID')
      if (oldSid && oldSid !== '-' && oldSid !== sid) return false
      const section = progressTableSection(lines)
      if (section.start < 0) return false
      // 数据行（跳过表头与分隔行），记录行号。
      const data = []
      let seenSep = false
      for (let i = section.start + 1; i < section.end; i++) {
        const parsed = splitTableLine(lines[i])
        if (!parsed) continue
        if (parsed.isSep) { seenSep = true; continue }
        if (!seenSep) continue
        data.push({ i, cells: parsed.cells })
      }
      if (!data.length) return false
      let target = -1
      const roleIndex = Number(opts.roleIndex)
      if (Number.isInteger(roleIndex) && roleIndex >= 1 && roleIndex <= data.length) {
        target = data[roleIndex - 1].i
      } else {
        const want = oneLine(role)
        if (!want) return false
        for (const d of data) {
          const cell = oneLine(d.cells[1] || '')
          if (cell === want || cell.includes(want) || want.includes(cell)) { target = d.i; break }
        }
      }
      if (target < 0) return false
      const cells = splitTableLine(lines[target])?.cells || []
      if (cells.length < 4 || cells[3] === status) return false
      // 仅替换第 4 个单元格（状态列）：按未转义的管道符定位该单元格区间，保持其余字符原样。
      const line = lines[target]
      const spans = []
      let start = -1
      for (let j = 0; j < line.length; j++) {
        if (line[j] === '|' && (j === 0 || line[j - 1] !== '\\')) {
          if (start >= 0) spans.push([start, j])
          start = j + 1
        }
      }
      if (start >= 0 && start < line.length) spans.push([start, line.length])
      if (spans.length < 4) return false
      const [s, e] = spans[3]
      lines[target] = line.slice(0, s) + ` ${status} ` + line.slice(e)
      const out = lines.join(eol)
      if (out === raw) return false
      fs.writeFileSync(file, out, 'utf8')
      return true
    } catch (err) {
      debug(`更新分工表行状态失败（${file || '未知路径'}）：${err?.message || err}`)
      return false
    }
  }

  function cwdForParent(parentId) {
    if (!parentId) return null
    try {
      const a = ctx.agents?.get?.(parentId)
      const cwd = a?.session?.header?.cwd
      if (cwd) return cwd
    } catch { /* ignore */ }
    return state.cwdBySession.get(parentId) || null
  }

  function subagentSummary(info) {
    let blocks = info?.lastAssistantMessage
    if (blocks && !Array.isArray(blocks) && Array.isArray(blocks.content)) blocks = blocks.content
    let txt = ''
    if (Array.isArray(blocks)) {
      txt = blocks
        .filter(b => b && b.type === 'text' && typeof b.text === 'string')
        .map(b => b.text)
        .join(' ')
    } else if (typeof blocks === 'string') {
      txt = blocks
    } else if (typeof info?.lastAssistantText === 'string') {
      txt = info.lastAssistantText
    }
    return clip(oneLine(txt), 220)
  }

  function onSubStart(info) {
    if (state.disposed || !info) return
    const cwd = cwdForParent(info.parentSessionId)
    if (cwd) {
      rememberMap(state.cwdBySession, info.id, cwd)
      rememberMap(state.cwdBySession, info.parentSessionId, cwd)
    }
    if (!getBool('autoLog', true)) return
    const file = progressPathForSession(cwd, info.parentSessionId)
    if (!file) return
    ensureProgressFile(file, { sessionId: info.parentSessionId })
    // 分工表行状态同步：子 Agent 开始时把对应角色行标为「进行中」。
    const roleInfo = resolveRoleOf(info)
    if (roleInfo?.role) {
      updateTableRow(file, roleInfo.role, '进行中', {
        roleIndex: roleInfo.index,
        parentSessionId: info.parentSessionId,
      })
    }
    appendProgress(file, [
      '',
      `### [subagent/start] 子Agent ${shortId(info.id)}`,
      `- runId：${info.runId || '-'}`,
      `- provider：${info.provider || '-'}`,
      `- local：${info.local === true ? '是' : '否'}`,
      `- 开始时间：${new Date().toISOString()}`,
      '',
    ].join('\n'))
  }

  function onSubEnd(info) {
    if (state.disposed || !info) return
    const cwd = cwdForParent(info.parentSessionId) || state.cwdBySession.get(info.id) || null
    if (!getBool('autoLog', true)) return
    const file = progressPathForSession(cwd, info.parentSessionId)
    if (!file) return
    ensureProgressFile(file, { sessionId: info.parentSessionId })
    // 分工表行状态同步：completed→已完成、aborted/refusal→已中断、error/max-tokens→失败
    //（旧键名 failed/cancelled/canceled/interrupted 继续兼容）；其余值不更新。
    const status = END_STATUS_MAP[String(info.stopReason || info.status || '').trim().toLowerCase()]
    let rowUpdated = false
    if (status) {
      const roleInfo = resolveRoleOf(info)
      if (roleInfo?.role) {
        rowUpdated = updateTableRow(file, roleInfo.role, status, {
          roleIndex: roleInfo.index,
          parentSessionId: info.parentSessionId,
        })
      }
    }
    const summary = subagentSummary(info)
    appendProgress(file, [
      '',
      `### [subagent/end] 子Agent ${shortId(info.id)}`,
      `- 结束状态：${info.stopReason || '-'}`,
      `- provider：${info.provider || '-'}`,
      `- 结束时间：${new Date().toISOString()}`,
      `- 摘要：${summary || '（无文本输出）'}`,
      `- 提示：${rowUpdated ? `插件已自动把对应角色状态更新为「${status}」` : '插件未改动分工表'}；编排者请先重读最新 PROGRESS.md，状态已自动正确则跳过重复 edit，需修改时只用刚读到的当前正文作锚点。`,
      '',
    ].join('\n'))
  }

  // ───────── 评审提示词与结果解析 ─────────
  function reviewerSystemPrompt() {
    return [
      '你是「多Agent协作增强插件」的任务评审器，只做路由评审，不执行任务本身。',
      '根据用户任务判断是否需要多 Agent 协作，并给出最小必要的分工建议。',
      '只输出一个 JSON 对象，不要输出解释文字，不要使用 Markdown 代码块。',
      '',
      '等级定义：',
      '- L0：不需要多 Agent。纯问答、解释、闲聊、确认，或单步/很小的事实查询、一个模型少数几步即可直接完成的任务。',
      '- L1：简单到中等，可由一个更轻量的「工作模型」独立完成，不需要子 Agent、不需要并行协作（例如中等复杂度的单文件代码修改、短文本生成、单一小重构）。',
      '- L2：值得启用多 Agent 协作。任务复杂、多步骤、可拆分并行、需要多个角色/视角或多个独立产物（例如：需求分析+架构设计+编码+测试、大型调研、多文件跨模块改造、需要评审/验证/测试配合）。由主编排模型规划并分派子 Agent 可明显提速或提质。',
      '',
      '续接与历史规则：',
      '- 若用户新消息是「继续/接着/接续/继续任务」等续接指令（或与最近任务直接相关的追问），必须结合会话历史与「上一轮路由记录」评审：恢复上一轮的等级与分工继续推进，通常维持原等级（如原为 L2 则仍评 L2），不要因为续接指令本身很简短就降级为 L0。',
      '- 只有与历史完全无关的新消息（如「你好」或明确的新话题）才按孤立新消息独立评审。',
      '',
      '回答格式（严格 JSON）：',
      '{"level":"L0|L1|L2","reason":"不超过80字的中文理由","plan":[{"role":"角色名","task":"该角色负责的子任务","needs":"依赖或补充说明，可省略"}]}',
      '要求：level 与 reason 必填；plan 只在 L2 时给出 2~5 条具体分工，L0/L1 可为空数组；不要输出 JSON 以外的任何内容。',
    ].join('\n')
  }

  function reviewerUserPrompt({ text, selection, roles, historyText }) {
    const lines = [
      `【当前会话模型】${labelOf(selection)}`,
      `【可用模型】评审模型：${labelOf(roles.review)}；编排模型（Pro 级）：${labelOf(roles.orchestrator)}；工作模型（轻量）：${labelOf(roles.worker)}`,
      '【用户任务原文】',
      clip(text, 4000),
    ]
    if (historyText) {
      lines.push('', historyText)
    }
    return lines.join('\n')
  }

  async function callReviewer({ agent, signal: agentSignal, timeoutMs, text, selection, roles, historyText, review }) {
    const target = roles.review
    if (!target?.provider || !target?.model) throw new Error('未找到可用于评审的模型')
    const system = reviewerSystemPrompt()
    const prompt = reviewerUserPrompt({ text, selection, roles, historyText })
    let combined = AbortSignal.timeout(timeoutMs)
    try {
      if (agentSignal && typeof AbortSignal.any === 'function') combined = AbortSignal.any([agentSignal, combined])
    } catch { /* ignore */ }
    let raw = ''
    let finishKind = null
    let failure = null
    let usageInfo = null
    const stream = ctx.llm.stream({
      provider: target.provider,
      model: target.model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      // 评审模型多为推理模型，思考过程同样消耗输出预算；预算过低会出现「有 finish 但无正文」。
      maxTokens: 4096,
      signal: combined,
      sessionId: agent?.session?.id,
    })
    for await (const chunk of stream) {
      if (!chunk) continue
      if (chunk.type === 'text-delta') raw += String(chunk.text ?? '')
      else if (chunk.type === 'finish') {
        finishKind = chunk.reason?.kind ?? chunk.kind ?? null
        failure = chunk.reason?.failure ?? chunk.failure ?? null
      }
      else if (chunk.type === 'usage') {
        usageInfo = chunk.usage ?? null
        // usage 是一次调用的快照，后到的有效值覆盖前值，解析失败也保留已花用量。
        review.total = tokenTotal(usageInfo) ?? review.total
      }
    }
    if (finishKind && finishKind !== 'stop' && finishKind !== 'tool-calls' && finishKind !== 'max-tokens') {
      if (finishKind === 'aborted' && combined.aborted) {
        throw new Error(agentSignal?.aborted ? '评审被中止' : `评审超时（${timeoutMs}ms）`)
      }
      const detail = failure?.message ? `：${clip(failure.message, 100)}` : ''
      throw new Error(`评审调用提前结束（${finishKind}${detail}）`)
    }
    if (!raw.trim()) {
      if (combined.aborted && !agentSignal?.aborted) throw new Error(`评审超时（${timeoutMs}ms）`)
      const meta = []
      if (finishKind) meta.push(`finish=${finishKind}`)
      const outTokens = usageInfo?.outputTokens ?? usageInfo?.usage?.outputTokens
      if (outTokens != null) meta.push(`outputTokens=${outTokens}`)
      throw new Error(`评审模型未返回文本${meta.length ? `（${meta.join('，')}）` : ''}`)
    }
    return raw
  }

  function parseVerdict(raw) {
    const text = String(raw ?? '').trim()
    if (!text) throw new Error('评审返回为空')
    let source = text
    const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
    if (fence && fence[1]) source = fence[1].trim()
    let obj = null
    const a = source.indexOf('{')
    const b = source.lastIndexOf('}')
    if (a >= 0 && b > a) {
      try { obj = JSON.parse(source.slice(a, b + 1)) } catch { obj = null }
    }
    if (!obj || typeof obj !== 'object') {
      const m = text.match(/"(?:level|Level|LEVEL)"\s*:\s*"?(L[012])"?/i)
      if (!m) throw new Error('评审结果不是有效 JSON')
      const r = text.match(/"(?:reason|Reason)"\s*:\s*"([^"]*)"/)
      obj = { level: m[1], reason: r?.[1] ?? '', plan: [] }
    }
    const level = String(obj.level ?? obj.Level ?? '').trim().toUpperCase()
    if (!['L0', 'L1', 'L2'].includes(level)) {
      throw new Error(`评审结果缺少合法 level（${clip(String(obj.level ?? '空'), 20)}）`)
    }
    const reason = clip(oneLine(obj.reason ?? obj.Reason ?? '') || '评审模型未给出理由', 160)
    const plan = []
    if (Array.isArray(obj.plan)) {
      for (const item of obj.plan.slice(0, 6)) {
        if (!item) continue
        if (typeof item === 'string') {
          plan.push({ role: '子任务', task: clip(oneLine(item), 140), needs: '' })
        } else if (typeof item === 'object') {
          plan.push({
            role: clip(oneLine(item.role ?? item.角色 ?? item.name ?? '子任务'), 40),
            task: clip(oneLine(item.task ?? item.任务 ?? item.desc ?? item.description ?? ''), 160),
            needs: clip(oneLine(item.needs ?? item.依赖 ?? item.note ?? ''), 100),
          })
        }
      }
    }
    return { level, reason, plan }
  }

  // ───────── 模型专用指令 ─────────
  function planLines(plan) {
    const out = []
    plan.forEach((p, i) => {
      out.push(`  ${i + 1}. ${p.role}：${p.task}${p.needs ? `（${p.needs}）` : ''}`)
    })
    return out
  }

  function buildInstruction({ verdict, target, worker, same, progressPath, maxSubagents, reasoningEffort = '' }) {
    if (verdict.level === 'L1') {
      return [
        '[执行指令 · L1 单干模式 · 多Agent协作增强插件注入]',
        `本轮路由评审结论为 L1，由工作模型 ${labelOf(target)} 单干。${same ? '当前对话模型与该工作模型一致，沿用当前模型。' : '本轮已切换到该工作模型。'}请直接完成用户任务。`,
        '要求：',
        '1. 请直接、独立完成用户任务；不要调用 subagent / subagent_fork 等多 Agent 协作工具（除非用户明确要求）。',
        '2. 保持步骤精简，不要过度设计；完成后给出简洁、可交付的结果。',
        '3. 本提示是插件注入的执行指令，不是用户原文；用户任务以上方对话中的用户消息为准。',
      ].join('\n')
    }
    const max = Math.max(1, Math.round(maxSubagents))
    const wm = worker && worker.provider && worker.model ? worker : target
    const roleLabel = same
      ? '当前对话模型与该编排模型一致，沿用当前模型。'
      : '本轮已切换到该编排模型。'
    const lines = [
      '[编排指令 · L2 多Agent协作模式 · 多Agent协作增强插件注入]',
      `你是老板，是本任务的 L2 编排者（当前编排模型为 ${labelOf(target)}）。${roleLabel}你的唯一职责是理解需求、定分工、派工、验收整合和维护进度；具体执行全部交给 worker，你不得亲自干活。请按以下契约执行：`,
      '',
      '1. 理解用户需求：以上方用户消息为准，判断目标、约束与验收标准；确实缺少关键信息时可用 ask_user_question 询问。',
      '2. 定分工并先维护本会话进度：读取上方路由记录的 reason 与 plan，确定各分工；可合并、细分或新增，但必须先把调整写入本会话 PROGRESS.md 的「分工表」，再按表中序号派发，不得先派发后补表。',
    ]
    if (verdict.plan.length) lines.push('   建议分工：', ...planLines(verdict.plan),
      '   按表分派时，subagent 的 description 写成「[分工N] 角色名」（N 为表中序号，如 [分工2] 测试员），供侧栏关联用量。新增或调整的分工同样先写入分工表并取得序号，再分派。')
    if (progressPath) {
      lines.push(
        `   本会话进度文件（绝对路径）：${progressPath}`,
        '   你是 L2 lead，自身只读写本会话 PROGRESS.md 与实验记录开关开启时的本会话实验记录文件；进度维护只读写当前会话 PROGRESS.md，不要读取其它会话的进度文件或 archive 旧档，也不要亲自读写 archive/。先读分工表与产物索引，不要覆盖已有内容；分工表、产物索引和各 Agent 的进度都以本文件为准。',
      )
    } else {
      lines.push('   - 本会话无法确定进度文件路径，暂不启用共享进度文件；请直接在对话中汇总各子 Agent 的进度与产出。')
    }
    lines.push(
      `3. 必须使用 subagent 工具实际分派（实际派工）：每个分工用一个子 Agent，分工表里的角色任务全部都要派发；互不依赖时并行，有依赖时按依赖顺序派发。每个子 Agent 都必须指定工作模型：subagent 工具每次调用同时传 provider=${wm?.provider || '-'}、model=${wm?.model || '-'}${wm ? `（${labelOf(wm)}）` : ''}${reasoningEffort ? ` 和 reasoning_effort=${reasoningEffort}（用户在设置中选择的子 Agent 思考等级，每次调用必须原样传入，不得漏传或改成其它等级）` : '；用户选择「跟随所选模型默认（不传）」，因此每次调用必须省略 reasoning_effort 参数（不要传空字符串、default 或自行猜一个等级）'}。若工具因不接受这些参数而失败，不得省略用户指定的 reasoning_effort 或因此自己执行；请用 ask_user_question 报告配置问题并等待处理。统一使用 subagent，不要使用 subagent_fork。`,
      progressPath
        ? `4. 给子 Agent 的任务描述必须自包含：任务目标、输入与文件路径、验收标准、可用工具，并附进度规则——开工前只读本会话进度文件 ${progressPath}；需要其他 Agent 的产物时先查本会话「产物索引」。子 Agent 只做任务并向 lead 回报，不清理进度区、不写长篇报告；如必须写里程碑，只用短模板（标题「### 【最新进展】<角色>」；- 时间：带时区的 ISO 8601；- 状态：已完成 | 进行中 | 失败；- 摘要：≤300 字符，只写结论与关键数字；- 证据：产物或报告路径）。最终回复必须极简（≤220 字符，说清结论、产物、验证与风险），插件会把最后一条回复自动摘要为 ≤220 字符的 [subagent/end] 摘要。`
        : '4. 给子 Agent 的任务描述必须自包含：任务目标、输入与文件路径、验收标准、可用工具；完成后向编排者汇报结果摘要与产物路径。',
      `5. 用 send_message、list_agents 跟进 worker 的回执和状态，按需补充指令；同时最多并行 ${max} 个子 Agent，超出上限的分工排队派发。`,
      progressPath
        ? '6. 验收并整合：worker 完成后先重新读取本会话最新 PROGRESS.md（子 Agent 结束时插件可能已自动更新分工表，见第 7 条）与产物索引，核对验收标准与证据，验收、整合并给出最终答复。只有维护本会话进度、验收整合与对话整理这些纯编排职责可由你亲自完成。'
        : '6. 验收并整合：核对 worker 回报的验收标准与证据，验收、整合并给出最终答复。只有维护会话进度、验收整合与对话整理这些纯编排职责可由你亲自完成。',
      '7. 维护本会话进度：持续更新分工表状态、产物索引与进度区；不要读取其它会话或 archive 旧档。进度区不是实验记录区，不要把实验日志写进 PROGRESS。',
      ...(progressPath ? [
        '   - 进度区滑动保留：任一时刻只保留「所有仍在运行的子 Agent 的 [subagent/start] 条目 + 最近一条终态记录」（终态 = 最近一条 [subagent/end]，或你最新一条【最新进展】快照）。分工表与产物索引是长期信息，一律保留。',
        '   - 只有 lead 清理进度区；子 Agent 只做任务并回报，不删记录。子 Agent 的最终回复会在 [subagent/end] 自动摘要并截到 220 字符；派工描述要求其短汇报，不要求它写长篇进度报告。',
        '   - lead 的手写终态统一用最新快照:\n       ### 【最新进展】<角色>\n       - 时间：2026-12-21T12:30:00+08:00\n       - 状态：已完成 | 进行中 | 失败\n       - 摘要：≤300 字符，只写结论与关键数字\n       - 证据：产物或报告路径\n       - 下一步：……（没有就省略）\n     时间用带时区的 ISO 8601；长判据、完整日志放产物或独立文件，只留路径。写完新快照才能删旧快照，不删其他活跃记录。',
        '   - 清理顺序：先写新记录，读回确认，再删除旧记录。删除只能对刚读到的最新正文用精确 edit 的 old_string；匹配不到就重读再试。不得用整文件 write 覆盖 PROGRESS，不得模糊替换。子 Agent end 出现且新记录已写入后，可删除更早的终态记录，也可删除刚结束子 Agent 的 start；仍在运行的其他子 Agent 的 start 不得删除。插件自动生成的 [subagent/start]/[subagent/end] 块保持原格式，不由人工重写。',
        '   - 清理范围仅限「## 三、进度区（追加记录）」下的 ### 条目；H1、开头说明、元信息、## 一、分工表、## 二、产物索引、插件标记一律不动。需留档的旧进度记录应委派子 Agent 写入同会话 archive/ 并核对，之后由 lead 用精确 edit 从进度区删旧（仅 lead 清理进度）；lead 不亲自读写 archive/，不保留的直接删。原有超限自动归档算法保持不动。',
        '   - 状态自动更新：autoLog 开启（默认）时，子 Agent 开始/结束后插件会自动把分工表对应角色状态更新为「进行中/已完成/已中断/失败」等，并追加 [subagent/start]、[subagent/end] 记录。收到子 Agent 完成通知后，必须先重新读取本会话最新 PROGRESS.md，再决定是否需要编辑；若状态已自动正确，不要重复 edit，直接继续派工/验收。',
        '   - 确实需要编辑时：old_string 必须取刚读到的当前正文中唯一、连续、逐字一致的字面片段（不要用派工前的旧快照，不要自行省略或改写空白）；new_string 必须与 old_string 不同。',
        '   - 若 tools.edit 返回 old_string was not found（FS_EDIT_NOT_FOUND / ToolCallError）：说明当前正文不含旧锚点，此次 edit 未修改文件（原子拒绝）；这不是 L2 闸门误拒，也不是权限问题。请重新 read 最新正文、更新锚点，只对仍需要的独立步骤重试；已自动完成或已自动更新的状态直接跳过。不得改用模糊替换，也不得用 write 重写整份 PROGRESS 来绕过。',
        '   - PTC 编排：不要把分工表状态更新和派发 subagent、写文件等有副作用的操作绑在同一个无异常处理的 PTC 脚本里，否则一次陈旧 edit 失败就会终止整段 run_code、阻断整个派发。请把状态更新独立调用，或在确认可恢复的条件下做局部防护（只捕获该 not-found，重读最新正文后按需重试或跳过）；不要盲目整段重跑已产生副作用的脚本。权限拒绝等其它错误必须如实上报，不得吞掉。',
      ] : []),
      '8. 绝对禁止越权亲自执行：你是老板，不是执行者。禁止亲自调用 read、grep、glob、pwsh、edit、write、apply_patch、web 搜索/抓取、MCP 等执行类工具去查资料、读文件、跑命令、改代码或做调研；这些工作必须派给 worker。插件已注册 tools/pre-execute 硬闸门，按当前工具呈现有两条合规路径：',
      '   - 原生工具直调（非 PTC）：只能调用协作/时间线工具（subagent、send_message、list_agents、ask_user_question、wait_agent、timeline_*）以及 read/edit/write 当前会话 PROGRESS.md；实验记录开关开启时，还允许 read/edit/write 上方注入的本会话实验记录文件。其它执行类工具（包括非 PTC 的 run_code）调用会被拒绝。',
      '   - PTC（模型直接只能看见 run_code）：run_code 是插件认可的承载桥，不是让你亲自执行任务的许可。只可在程序中通过 SDK 调用 tools.subagent、tools.send_message、tools.list_agents、tools.ask_user_question、tools.wait_agent、tools.timeline_*，以及 tools.read/edit/write 当前会话 PROGRESS.md；实验记录开关开启时，还可读写上方给出的本会话实验记录文件。内层调用仍受同一白名单与 reasoning_effort 校验。读取进度只能调用 tools.read 并指定上方给出的本会话绝对路径，不要读其它会话或 archive 旧档。L2 lead 自身不得读写 archive/；需留档的旧进度记录应委派子 Agent 写入同会话 archive/ 并核对，再由 lead 用精确 edit 清理进度区。',
      '   PTC 是完整 Node 运行时，工具层硬闸门无法阻止你绕过 tools.* 直接编程；禁止借 run_code 使用任何直接文件、进程、网络或代码 API（如 import("node:fs")、child_process、process、fetch、eval 等）自己干活，这类绕过同样严重违反本契约。不得以任务简单、紧急或目标路径特殊为由绕过派工，禁止主 Agent 代做，不得代做任何分工表中的角色任务。',
      '9. 本指令是插件对编排者的强制约束（不是用户需求正文），必须无条件遵守；用户需求以上方用户消息为准。',
    )
    return lines.join('\n')
  }

  // 仅在实验记录开关开启且有主会话活跃路由时追加，不改写/不持久化旧 modelText；
  // 因而关闭开关后下次上下文刷新立即撤回规则，已有实验文件仍保留。
  function experimentRuleText(experimentPath, record) {
    const isL2Lead = record?.mode === 'auto' && record?.status === 'ok' && record?.level === 'L2'
    const lines = [
      '[实验记录 · 独立文件 · 多Agent协作增强插件注入]',
      `实验记录开关已开启。本工作区的固定实验记录文件（绝对路径）：${experimentPath}`,
      isL2Lead
        ? '- 只由你（本会话主模型、当前 L2 编排者 lead）读、写、整理此文件。具体实验交给 worker，但不得给子 Agent 增加“写/整理实验记录”任务；子 Agent 只在回执中提供关键数值和证据，不读写此文件。你是 L2 lead，自身只读写本会话 PROGRESS.md 与实验记录开关开启时的本会话实验记录文件；不要亲自读写 archive/，需留档的旧进度记录应委派子 Agent 写入同会话 archive/ 并核对。'
        : '- 只由你（本会话主模型 lead）读、写、整理此文件，不得通过 subagent/subagent_fork 交给子 Agent；不要给子 Agent 增加“写/整理实验记录”任务，子 Agent 只在回执中提供关键数值和证据，不读写此文件。',
      '- 插件将在本工作区首次主会话任务自动初始化该文件（已有内容不动）；热开启后若该文件尚未创建，不要假定文件已存在，也不要手动创建，下一次主会话任务会初始化。没有实际实验就不写行，未发生的计划不算实验。复盘照常进行，不依赖本开关。',
      '- 一行一个实验，成功、失败、作废都记，全部写已发生的事实；时间用带时区的 ISO 8601。只写关键数值与结论，不搬完整日志、过程长文；证据给路径（可带行号）。写清目的/假设、条件/改动（如 A/B 唯一差异）、结果、结论，让用户或新 Agent 能直接分析做了什么、条件、结果与依据。',
      '- 固定表格（表头与分隔行保持不动）：',
      '  | 时间 | 编号 | 目的/假设 | 条件/改动 | 结果（关键数值） | 结论 | 证据 |',
      '  |---|---|---|---|---|---|---|',
      '  每行按以上 7 列填写，编号从 E01 递增，不复用已作废编号。每个实验完成或确认失败/作废后由你亲自更新。',
      '- 实验明细只写本文件，不要写进 PROGRESS.md；进度区只留简要进展与证据指针。优先用精确 edit 追加或更正表格行，不要覆盖、删除或重写已有实验；不要读取其它会话的实验记录。',
    ]
    if (isL2Lead) {
      lines.push('- L2 工具权限：硬闸门仅放行本会话实验记录文件与当前会话 PROGRESS.md 的 read/edit/write；archive/ 一律拒绝读写（包括旧档与本轮留档），需留档的旧进度记录由你委派子 Agent 写入同会话 archive/ 并核对，再由你用精确 edit 清理进度区；其它文件仍须派给 worker。')
    }
    return lines.join('\n')
  }

  // ───────── 评审记录、上下文与预步骤主逻辑 ─────────
  function makeRouteRecord(extra) {
    return {
      v: 1,
      id: randomUUID(),
      at: Date.now(),
      mode: 'auto',
      status: 'ok',
      level: null,
      reason: '',
      error: '',
      plan: [],
      selection: '（未知模型）',
      roleName: null,
      target: null,
      worker: null,
      same: null,
      switched: false,
      progressPath: null,
      showPlan: false,
      ...extra,
    }
  }

  function beginReviewAttempt(sid) {
    if (!sid) return null
    const token = { sid, at: Date.now() }
    state.reviewAttempts.set(sid, token)
    return token
  }

  // 同一实例内新人类输入会替换令牌；释放后的实例则一律失效。
  function reviewAttemptCurrent(sid, token) {
    return !state.disposed && !!sid && !!token && state.reviewAttempts.get(sid) === token
  }

  // 只在发起该尝试的实例、且它仍是最新尝试时，才允许因 signal 中止清理路由。
  function reviewAttemptCanceled(sid, token, signal) {
    if (!reviewAttemptCurrent(sid, token)) return true
    if (signal?.aborted) {
      debug(`评审尝试已中止，撤销本轮路由并停止后续发布：session=${shortId(sid)}`)
      forgetRoute(sid)
      return true
    }
    return false
  }

  function forgetRoute(sid, recordId, cwd, invalidateRecoverable = true) {
    if (state.disposed || !sid) return
    const entry = state.reviews.get(sid)
    // 带 recordId 时沿用“只清除这一条”的语义：内存里没有或已被新结果替换，绝不误清。
    if (recordId && (!entry || entry.record.id !== recordId)) return
    // 无 recordId 的路由失效（新人类输入、停用/off 等）同时撤销在途评审尝试，
    // 防止旧评审稍后成功或失败再发布。带 recordId 的清理只针对那条已发布记录。
    if (!recordId) state.reviewAttempts.delete(sid)
    if (entry) state.reviews.delete(sid)
    state.activeHydrated.add(sid)
    const targetCwd = cwd || entry?.cwd || state.cwdBySession.get(sid) || null
    const file = activeRoutePathFor(targetCwd, sid)
    // 无文件时无需制造 tombstone；已有（含损坏）记录则同步失效落盘。
    if (file && fs.existsSync(file) && !clearActiveRouteState(file, sid)) {
      debug(`活跃路由删除标记写入失败：${file}`)
    }
    // 不只清“当前生效”文件：停用/off/中止/新输入等遗忘路由时，也不能留下
    // 可被「继续」重新捕获的旧 L1/L2 续接指针（含只读兼容的旧版共享位置）。只写 tombstone，不删档。
    if (invalidateRecoverable) invalidateRecoverableRouteState(sid, targetCwd)
  }

  function forgetAllRoutes(sid, cwd) {
    if (state.disposed) return
    const ids = new Set(state.reviews.keys())
    if (sid) ids.add(sid)
    for (const id of ids) forgetRoute(id, undefined, id === sid ? cwd : undefined)
    state.reviews.clear()
    state.reviewAttempts.clear()
  }

  function invalidateRecoverableRouteState(sid, cwd) {
    if (state.disposed) return
    const statePaths = [routeStatePathForCwd(cwd, sid)]
    // 旧版默认目录只读兼容捕获，所以失效时也要清同一 sessionId 的旧指针；绝不误清其它会话。
    if (progressTemplateIsSessionScoped()) statePaths.push(legacyRouteStatePathForCwd(cwd))
    for (const statePath of new Set(statePaths.filter(Boolean))) {
      const current = loadRouteState(statePath)
      if (current && current.sessionId === sid && !clearRouteState(statePath, sid)) {
        debug(`旧续接状态失效写入失败：${statePath}`)
      }
    }
  }

  function publishRoute(sid, record, attempt, instruction, cwd) {
    // 所有已 await 的评审分支都必须带着仍有效的尝试令牌，才能发布内存或落盘路由。
    // 这样旧实例晚到的 success/failure、以及同实例被新输入取代的旧评审都无法覆盖新结果。
    if (!reviewAttemptCurrent(sid, attempt)) return false
    const lines = [
      '[多Agent协作增强 · 插件内部上下文（不是用户原文）]',
      '以下结构化记录由插件根据本轮路由评审生成，不是用户原文；请结合它执行用户请求。',
      ROUTE_RECORD_PREFIX + JSON.stringify(record),
    ]
    if (instruction) {
      lines.push('', instruction)
    } else if (record.status === 'failed') {
      lines.push('', '评审未完成，插件已按 fail-open 策略沿用当前模型；请直接继续完成用户请求，不要因此阻塞。')
    } else if (record.mode === 'advice') {
      lines.push('', '本轮是仅建议模式：未切换模型，也没有额外执行指令；请沿用当前模型按用户请求正常执行。')
    } else if (record.status === 'no-target') {
      lines.push('', '评审建议的目标模型不可用，插件已沿用当前模型；请直接继续完成用户请求。')
    } else if (record.level === 'L0') {
      lines.push('', '评审判定为 L0：不需要多 Agent 协作，沿用当前模型直接完成用户请求。')
    }
    const routeCwd = cwd || state.cwdBySession.get(sid) || null
    const modelText = lines.join('\n')
    rememberMap(state.reviews, sid, { modelText, record, cwd: routeCwd })
    state.activeHydrated.add(sid)
    // 所有评审结果都覆盖“当前生效”文件：尤其 L0/advice/failed/no-target 不能让旧 L2 留下。
    const activePath = activeRoutePathFor(routeCwd, sid)
    if (activePath && !saveActiveRouteState(activePath, sid, modelText, record)) {
      debug(`活跃路由状态文件写入失败：${activePath}`)
    }
    // 可恢复路由（auto 模式、status=ok、L1/L2）另存供显式“继续”恢复；其它确定结果使旧续接指针失效。
    if (record.mode !== 'advice' && isRestorableRecord(record) && routeCwd) {
      const statePath = routeStatePathForCwd(routeCwd, sid)
      if (statePath && !saveRouteState(statePath, sid, record)) {
        debug(`续接状态文件写入失败：${statePath}`)
      }
    } else if (routeCwd) {
      invalidateRecoverableRouteState(sid, routeCwd)
    }
    debug(`路由评审已发布：session=${shortId(sid)} id=${shortId(record.id)} status=${record.status} level=${record.level || '-'}`)
    return true
  }

  // ───────── 中断续接：上一轮路由捕获与评审历史上下文 ─────────
  // 三层来源：内存 state.reviews（同进程）→ route-state.json 文件（跨重启）→
  // 会话消息历史扫描（兜底；依赖运行时把运行时上下文写入会话日志，找不到也无害）。
  function capturePreviousRoute(session) {
    let best = null
    try {
      const mem = state.reviews.get(session?.id)?.record
      if (isRestorableRecord(mem)) best = mem
    } catch { /* ignore */ }
    try {
      const cwd = session?.header?.cwd
      const statePaths = [routeStatePathForCwd(cwd, session?.id)]
      // 旧默认位置只读兜底：会话 ID 必须仍匹配，绝不把别人的续接记录拿来用。
      if (progressTemplateIsSessionScoped()) statePaths.push(legacyRouteStatePathForCwd(cwd))
      for (const statePath of statePaths) {
        if (!statePath) continue
        const file = loadRouteState(statePath)
        if (file && file.sessionId === session?.id && isRestorableRecord(file.record)) {
          if (!best || Number(file.record.at || 0) > Number(best.at || 0)) best = file.record
        }
      }
    } catch { /* ignore */ }
    try {
      const msgs = session?.deriveMessages?.()
      const fromHistory = findLatestRouteRecord(msgs)
      if (isRestorableRecord(fromHistory) && (!best || Number(fromHistory.at || 0) > Number(best.at || 0))) {
        best = fromHistory
      }
    } catch { /* ignore */ }
    return best
  }

  function buildHistoryForReview(session, claimed, prevRecord) {
    try {
      const msgs = session?.deriveMessages?.()
      if (!Array.isArray(msgs)) return ''
      const exclude = new Set()
      for (const m of claimed || []) {
        if (typeof m?.id === 'string') exclude.add(m.id)
      }
      const maxTurns = clamp(Math.round(getNum('reviewHistoryTurns', 6)), 0, 20)
      return buildReviewerHistory(msgs, { maxTurns, excludeIds: exclude, prevRecord })
    } catch {
      return ''
    }
  }

  // 续接快速路径：恢复上一轮 L1/L2 路由（重新解析角色模型、复用原分工与进度文件）。
  // 返回 null 表示恢复不可行（角色模型不可用等），由调用方退回常规评审流程。
  async function tryResumeRoute({ payload, agent, session, previous, fresh, text, rawMode, base, attempt }) {
    const mode = rawMode === 'advice' ? 'advice' : 'auto'
    const selection = payload.modelSelection ?? agent.model?.current?.()
    const level = previous.level === 'L1' ? 'L1' : 'L2'
    const roleName = level === 'L1' ? '工作模型' : '编排模型'
    let roles = null
    try {
      roles = await resolveRoles(selection)
    } catch { /* ignore */ }
    if (reviewAttemptCanceled(session.id, attempt, payload?.signal)) return null
    if (!roles) return null
    const target = level === 'L1' ? roles.worker : roles.orchestrator
    if (!target?.provider || !target?.model) return null

    let progressPath = null
    if (level === 'L2') {
      progressPath = progressPathForAgent(agent)
        || (progressTemplateIsSessionScoped() ? null : (typeof previous.progressPath === 'string' ? previous.progressPath : null))
      if (progressPath) {
        ensureProgressFile(progressPath, {
          sessionId: session.id,
          taskSummary: text,
          plan: previous.plan || [],
          orchestrator: labelOf(target),
          worker: labelOf(roles.worker),
          resumed: true,
        })
      }
    }
    const plan = level === 'L2' ? (previous.plan || []) : []
    const reason = `检测到续接指令（“${clip(oneLine(text), 24)}”），已恢复中断前的 ${level} 路由与分工，接续原任务继续推进。`
    const same = sameSelection(selection, target)

    if (mode === 'advice') {
      const record = makeRouteRecord({
        mode,
        status: 'ok',
        level,
        reason,
        plan,
        selection: labelOf(selection),
        roleName,
        target: labelOf(target),
        worker: level === 'L2' ? labelOf(roles.worker) : null,
        same,
        switched: false,
        progressPath: null,
        showPlan: level === 'L2' && plan.length > 0,
        resumed: true,
        from: previous.id,
        prevReason: clip(oneLine(previous.reason || ''), 160),
      })
      if (!publishRoute(session.id, record, attempt)) return null
      return base
    }

    const instruction = buildInstruction({
      verdict: { level, reason: '', plan },
      target,
      worker: roles.worker,
      same,
      progressPath,
      maxSubagents: getNum('maxSubagents', 4),
      reasoningEffort: effectiveWorkerReasoningEffort(roles.worker),
    })
    const record = makeRouteRecord({
      mode,
      status: 'ok',
      level,
      reason,
      plan,
      selection: labelOf(selection),
      roleName,
      target: labelOf(target),
      worker: level === 'L2' ? labelOf(roles.worker) : null,
      same,
      switched: !same,
      progressPath,
      showPlan: level === 'L2' && plan.length > 0 && getBool('verbose', true),
      resumed: true,
      from: previous.id,
      prevReason: clip(oneLine(previous.reason || ''), 160),
    })
    if (!publishRoute(session.id, record, attempt, instruction, session.header?.cwd)) return null
    if (same) return base

    // 恢复后目标模型与当前不同：与常规 L1/L2 流程一致，reject 本轮 → idle 后切模型重投。
    scheduleRedrive({ agent, signal: payload.signal, fresh, target, sessionId: session.id, recordId: record.id, attemptToken: attempt })
    return { kind: 'reject' }
  }

async function handlePreStep(payload, base, ingressSeq = null) {
  if (state.disposed || base?.kind === 'reject') return base
  const agent = payload?.agent
  const session = agent?.session
  if (!getBool('enabled', true)) {
    // 停用后不留下上一任务的路由/指令；重新启用也不应让旧记录复活。
    if (session?.id) forgetRoute(session.id)
    return base
  }
  if (!session?.id) return base
    const header = session.header || {}
    if (header.origin === 'subagent') return base
    if (Number(payload.step) !== 1) return base
    const claimed = Array.isArray(payload.messages) ? payload.messages : []
    if (!claimed.length) return base

    // A. 重投轮：模型已切换，保留 pre-step 生成的路由上下文；不再追加可见消息，也不再评审一次。
    let isRedrive = false
    for (const m of claimed) {
      if (state.redrive.has(m?.id)) isRedrive = true
    }
    if (isRedrive) {
      for (const m of claimed) state.redrive.delete(m?.id)
      return base
    }

    // B. 新的人类输入。先捕获上一轮路由（断点续接的基础），再清理旧上下文与分流。
    const human = claimed.filter(m => m?.role === 'user' && m?.source?.kind === 'user')
    if (!human.length) return base
    const fresh = human.filter(m => !state.reviewedIds.has(m?.id))
    if (!fresh.length) return base
    // 这些通过会话/角色/已见筛选的 fresh 人类消息一律先记为已见，再做到达序号判断：
    // 即使本次 pre-step 晚到而被丢弃，或之后 signal 解除后同 ID 重试，也不能再当新输入
    // 评审或改写路由。此处仅维护内存已见集合；过期分支不写路由/续接状态，不启动评审。
    for (const m of fresh) remember(state.reviewedIds, m.id)
    // 同一实例中，旧 pre-step 可能较晚才从 await next() 返回。只有本会话最新确认的
    // fresh 人类输入可以产生路由副作用，防止旧的已中止调用清掉新调用刚发布的路由。
    if (ingressSeq != null) {
      const latestSeq = state.freshHumanSeq.get(session.id) || 0
      if (ingressSeq < latestSeq) {
        debug('忽略晚到的旧 pre-step：已有更新的人类输入先进入处理（fresh ID 已记已见，后续重放幂等）')
        return base
      }
      state.freshHumanSeq.set(session.id, ingressSeq)
    }
    // 已中止的新人类回合也代表旧回合被取消：确认 fresh 后立即清掉旧活跃与可续接指针，
    // 不启动评审；但不能因重复消息/非新输入误清当前 L2。
    if (payload?.signal?.aborted) {
      forgetRoute(session.id)
      debug('新的用户回合在 pre-step 入口即已中止，旧活跃与可续接路由失效')
      return base
    }
    const text = collectText(fresh).trim()
    const rawMode = getStr('mode', 'auto')
    if (rawMode === 'off') {
      forgetRoute(session.id)
      return base
    }
    if (!text) {
      forgetRoute(session.id)
      return base
    }
    const skipNow = shouldSkip(text)
    // 续接指令优先于跳过规则；仅当需要续接恢复或常规评审时才读取会话历史。
    const resumeCandidate = getBool('resumeRoute', true) && isPureResumeText(text)
    const previous = (resumeCandidate || !skipNow) ? capturePreviousRoute(session) : null
    // 闲聊跳过只撤回本轮卡片/硬闸门，不毁掉可续接历史；随后「继续」仍能恢复刚才的 L1/L2。
    // 其余新输入/停用/off/中止都让旧的可续接指针一起失效。
    forgetRoute(session.id, undefined, undefined, !(skipNow && !resumeCandidate))

    if (skipNow && !(resumeCandidate && previous)) return base
    // 已确认是主会话的实质任务（含续接、advice、L0/L1/L2 与评审失败后的 fail-open）。
    // 仅在实验记录开关开启时幂等初始化按工作区共用的文件；失败不阻塞正常任务。
    if (getBool('experimentRecord', false)) {
      ensureExperimentLogFile(session.header?.cwd || state.cwdBySession.get(session.id) || null)
    }
    const attempt = beginReviewAttempt(session.id)

    // C. 续接快速路径：纯续接指令且存在可恢复的上一轮路由 → 直接恢复，不重新评审；
    //    恢复失败（如角色模型不可用）则退回常规评审流程。
    if (resumeCandidate && previous) {
      const restored = await tryResumeRoute({ payload, agent, session, previous, fresh, text, rawMode, base, attempt })
      if (reviewAttemptCanceled(session.id, attempt, payload?.signal)) return base
      if (restored !== null) return restored
    }
    if (skipNow) return base

    const mode = rawMode === 'advice' ? 'advice' : 'auto'
    const selection = payload.modelSelection ?? agent.model?.current?.()
    const timeoutMs = clamp(Math.round(getNum('reviewTimeoutMs', 45000)), 2000, 120000)
    const verbose = getBool('verbose', true)

    let roles = null
    try {
      roles = await resolveRoles(selection)
    } catch (err) {
      debug(`解析角色模型失败：${err?.message || err}`)
    }
    if (reviewAttemptCanceled(session.id, attempt, payload?.signal)) return base

    let verdict = null
    let reviewError = null
    const review = { model: configuredLabel(roles?.review) || '', total: null }
    const reviewedRecord = extra => makeRouteRecord({ ...extra, review })
    if (!roles) {
      reviewError = new Error('无法解析评审所需模型')
    } else {
      try {
        const historyText = buildHistoryForReview(session, claimed, previous)
        const raw = await callReviewer({ agent, signal: payload.signal, timeoutMs, text, selection, roles, historyText, review })
        verdict = parseVerdict(raw)
      } catch (err) {
        reviewError = err
      }
    }
    // 关键 await 之后重新核验尝试令牌与释放状态；旧尝试晚到的成功、失败或异常
    // 都在此停止，且 signal 中止仅能清理仍属于该尝试的路由。
    if (reviewAttemptCanceled(session.id, attempt, payload?.signal)) return base

    if (reviewError || !verdict) {
      const message = String(reviewError?.message || reviewError || '未知错误')
      const record = reviewedRecord({
        mode,
        status: 'failed',
        error: clip(message, 300),
        selection: labelOf(selection),
      })
      publishRoute(session.id, record, attempt)
      return base
    }

    function configuredLabel(sel) {
      return sel?.provider && sel?.model ? labelOf(sel) : null
    }

    if (mode === 'advice') {
      const suggested = verdict.level === 'L1' ? roles.worker : verdict.level === 'L2' ? roles.orchestrator : null
      const configured = suggested?.provider && suggested?.model ? suggested : null
      const record = reviewedRecord({
        mode,
        status: 'ok',
        level: verdict.level,
        reason: verdict.reason,
        plan: verdict.level === 'L2' ? verdict.plan : [],
        selection: labelOf(selection),
        roleName: verdict.level === 'L1' ? '工作模型' : verdict.level === 'L2' ? '编排模型' : null,
        target: configuredLabel(configured),
        worker: verdict.level === 'L2' ? configuredLabel(roles.worker) : null,
        same: configured ? sameSelection(selection, configured) : null,
        showPlan: verdict.level === 'L2' && verdict.plan.length > 0,
      })
      publishRoute(session.id, record, attempt)
      return base
    }

    if (verdict.level === 'L0') {
      const record = reviewedRecord({
        mode,
        status: 'ok',
        level: verdict.level,
        reason: verdict.reason,
        selection: labelOf(selection),
      })
      publishRoute(session.id, record, attempt)
      return base
    }

    // L1 / L2 → 需要选目标模型
    const target = verdict.level === 'L1' ? roles.worker : roles.orchestrator
    const roleName = verdict.level === 'L1' ? '工作模型' : '编排模型'
    if (!target?.provider || !target?.model) {
      const record = reviewedRecord({
        mode,
        status: 'no-target',
        level: verdict.level,
        reason: verdict.reason,
        plan: verdict.level === 'L2' ? verdict.plan : [],
        selection: labelOf(selection),
        roleName,
        worker: verdict.level === 'L2' ? configuredLabel(roles.worker) : null,
        showPlan: verdict.level === 'L2' && verdict.plan.length > 0,
      })
      publishRoute(session.id, record, attempt)
      return base
    }

    let progressPath = null
    let progressError = ''
    if (verdict.level === 'L2') {
      progressPath = progressPathForAgent(agent)
      if (progressPath) {
        const ok = ensureProgressFile(progressPath, {
          sessionId: session.id,
          taskSummary: text,
          plan: verdict.plan,
          orchestrator: labelOf(target),
          worker: labelOf(roles.worker),
        })
        if (!ok) {
          progressError = '共享进度文件初始化失败'
          progressPath = null
        }
      }
    }

    const same = sameSelection(selection, target)
    const instruction = buildInstruction({
      verdict,
      target,
      worker: roles.worker,
      same,
      progressPath,
      maxSubagents: getNum('maxSubagents', 4),
      reasoningEffort: effectiveWorkerReasoningEffort(roles.worker),
    })
    const record = reviewedRecord({
      mode,
      status: 'ok',
      level: verdict.level,
      reason: verdict.reason,
      plan: verdict.level === 'L2' ? verdict.plan : [],
      selection: labelOf(selection),
      roleName,
      target: labelOf(target),
      worker: verdict.level === 'L2' ? configuredLabel(roles.worker) : null,
      same,
      switched: !same,
      progressPath,
      showPlan: verdict.level === 'L2' && verdict.plan.length > 0 && verbose,
    })
    if (!publishRoute(session.id, record, attempt, instruction, session.header?.cwd)) return base
    if (progressError) debug(`${progressError}，保留 L2 路由但按无共享进度文件处理`)
    if (same) return base

    // 需要切换模型：本轮 reject（不产生任何模型调用、已 claim 的消息不会被写入会话），
    // 等 driver 自然收敛到 idle 后 select + 重投原始用户消息。
    scheduleRedrive({ agent, signal: payload.signal, fresh, target, sessionId: session.id, recordId: record.id, attemptToken: attempt })
    return { kind: 'reject' }
  }

  // 兼容内核对用户消息 content 的两种形态：标准块数组（TextBlock[]）与纯字符串（旧版/兼容路径）。
  function contentBlocksOf(content) {
    if (Array.isArray(content)) return content
    if (typeof content === 'string') return content.length > 0 ? [{ type: 'text', text: content }] : []
    return []
  }

  function buildRedriveMessage(fresh) {
    const content = fresh.flatMap(m => contentBlocksOf(m?.content))
    const src = fresh[0]?.source
    const source = src && typeof src === 'object' ? { ...src } : { kind: 'user' }
    return { id: randomUUID(), role: 'user', content, source }
  }

  function scheduleRedrive(plan) {
    // 调度本身也属于旧尝试的副作用：令牌已失效时连等待任务都不再创建。
    if (!reviewAttemptCurrent(plan.sessionId, plan.attemptToken)) return
    const run = async () => {
      let handedOff = false
      try {
        await plan.agent.whenIdle()
        await new Promise(resolve => setTimeout(resolve, 0))
        if (!reviewAttemptCurrent(plan.sessionId, plan.attemptToken)) return
        if (plan.signal?.aborted) {
          if (state.reviews.get(plan.sessionId)?.record.id === plan.recordId) {
            forgetRoute(plan.sessionId, plan.recordId)
            debug('原轮次已被中止，取消模型切换与重投')
          }
          return
        }
        if (state.reviews.get(plan.sessionId)?.record.id !== plan.recordId) {
          debug('路由结果已被新任务覆盖，取消过期的模型切换与重投')
          return
        }
        const message = buildRedriveMessage(plan.fresh)
        plan.agent.model.select({ provider: plan.target.provider, model: plan.target.model })
        state.redrive.set(message.id, { createdAt: Date.now(), recordId: plan.recordId })
        plan.agent.followup(message)
        handedOff = true
        debug(`已切换模型 ${labelOf(plan.target)} 并重投原始用户消息（id=${shortId(message.id)}）`)
      } catch (err) {
        if (!handedOff && reviewAttemptCurrent(plan.sessionId, plan.attemptToken)
          && state.reviews.get(plan.sessionId)?.record.id === plan.recordId) {
          for (const [id, entry] of state.redrive) {
            if (entry.recordId === plan.recordId) state.redrive.delete(id)
          }
          forgetRoute(plan.sessionId, plan.recordId)
        }
        debug(`重投失败：${err?.stack || err}`)
      }
    }
    Promise.resolve().then(run)
  }

  const onPreStep = async (payload, next) => {
    const ingressSeq = state.disposed ? null : ++state.preStepSeq
    const base = await next()
    try {
      if (state.disposed) return base
      await syncAllowlistFromCatalog()
      if (state.disposed) return base
      const sid = payload?.agent?.session?.id
      const cwd = payload?.agent?.session?.header?.cwd
      if (sid && cwd) rememberMap(state.cwdBySession, sid, cwd)
      return await handlePreStep(payload, base, ingressSeq)
    } catch (err) {
      debug(`pre-step 处理异常（已放行）：${err?.stack || err}`)
      return base
    }
  }

  function routeContextText(context) {
    const sid = context?.session?.id || context?.sessionId || context?.agent?.session?.id
    const cwd = context?.session?.header?.cwd || context?.agent?.session?.header?.cwd || null
    // 配置热更新停用插件时，下一次上下文刷新撤回此前发布的指令与记录。
    if (!getBool('enabled', true)) {
      forgetAllRoutes(sid, cwd)
      return ''
    }
    // 「off」模式不再生效；持久化后必须主动写 tombstone，避免 reload 时复活旧 L2。
    if (getStr('mode', 'auto') === 'off') {
      forgetAllRoutes(sid, cwd)
      return ''
    }
    if (!sid) return ''
    // 新插件实例/重启后直接读取本会话持久化的活跃路由与完整指令，不依赖新的 pre-step。
    const entry = hydrateActiveRoute(sid, cwd)
    const modelText = entry?.modelText || ''
    if (!modelText || !getBool('experimentRecord', false)) return modelText
    // 只有主会话模型（lead）拿实验记录规则；子 Agent 的上下文绝不追加，也不能被派去写记录。
    const origin = context?.session?.origin || context?.session?.header?.origin
      || context?.agent?.session?.origin || context?.agent?.session?.header?.origin || null
    if (origin === 'subagent') return modelText
    const routeCwd = cwd || entry?.cwd || state.cwdBySession.get(sid) || null
    const experimentPath = experimentLogPathForCwd(routeCwd)
    if (!experimentPath) return modelText
    return modelText + '\n\n' + experimentRuleText(experimentPath, entry?.record)
  }

 // ───────── 注册事件与生命周期 ─────────
  // ───────── L2 编排硬闸门：tools/pre-execute ─────────
  // 只拦截当前路由记录为 L2/auto/ok 的编排会话；worker 子会话、L0/L1、advice、
  // 无路由记录的会话全部放行。出错 fail-open，不阻塞正常工具链。
  const L2_COLLAB_TOOLS = new Set([
    'subagent', 'send_message', 'list_agents', 'ask_user_question', 'wait_agent',
  ])
  const L2_PROGRESS_TOOLS = new Set(['read', 'edit', 'write'])
  const SUBAGENT_FILE_WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch'])
  const SUBAGENT_EXPERIMENT_DENY_REASON = '子 Agent 不得写入本会话实验记录文件；请只回报数字/证据，由 lead 记录实验。修改代码、其他文件或本会话 PROGRESS.md 不受此限制。'
  const L2_DENY_REASON = '你是 L2 编排者（老板），只负责理解需求、分工、派工与验收，不得亲自调用工具执行任务。请用 subagent 派给 worker；只允许读写本会话 PROGRESS.md 与实验记录文件（实验记录仅在其开关开启时放行；不含 archive/，其它路径一律拒绝）。'

  function sameResolvedPath(a, b) {
    const left = path.resolve(a)
    const right = path.resolve(b)
    return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
  }

  // 放行范围：当前会话 PROGRESS.md（精确路径）与开关开启时的实验记录（固定按 cwd 一份、
  // 不带 sessionId 的精确路径）；archive/ 不放行，留档交给子 Agent。
  // path.resolve 先归一化，Windows 大小写不敏感；任何包含 .. 的越界结果都按归一化后的目标判断。
  function resolveL2AllowedTarget(agent, args) {
    const target = args && typeof args === 'object' && !Array.isArray(args) ? args.file_path : null
    if (typeof target !== 'string' || !target.trim()) return null
    const progressPath = progressPathForAgent(agent)
    if (!progressPath) return null
    const cwd = agent?.session?.header?.cwd
    // 工具 schema 的 file_path 可为相对路径，按调用会话的 cwd 解析（不是插件进程 cwd）。
    const resolved = path.resolve(cwd || '', target)
    if (sameResolvedPath(resolved, progressPath)) return { kind: 'progress', path: resolved }
    if (cwd && getBool('experimentRecord', false)) {
      const experimentPath = experimentLogPathForCwd(cwd)
      if (experimentPath && sameResolvedPath(resolved, experimentPath)) return { kind: 'experiment', path: resolved }
    }
    return null
  }

  // 子 Agent 写保护：仅识别落盘写入类工具的明确目标（file_path 或 apply_patch 的文件路径头），
  // 解析后精确命中本工作区固定实验记录才拒绝。不按命令文本或 PTC 程序正文猜测目标，
  // 因而不拦截子 Agent 改代码/其他文件/写本会话 PROGRESS，也不是对 shell/Node 任意写入的沙箱。
  function resolvedWriteTargets(toolName, args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return []
    if (toolName === 'write' || toolName === 'edit') {
      return typeof args.file_path === 'string' && args.file_path.trim() ? [args.file_path] : []
    }
    if (toolName !== 'apply_patch') return []
    const patch = typeof args.input === 'string' ? args.input : (typeof args.patch === 'string' ? args.patch : '')
    if (!patch) return []
    const targets = []
    for (const rawLine of patch.split(/\r?\n/)) {
      const line = rawLine.replace(/\r$/, '')
      const match = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/.exec(line)
      if (match && match[1].trim()) targets.push(match[1])
    }
    return targets
  }

  function subagentExperimentWriteDecision(exec) {
    const agent = exec?.agent
    const session = agent?.session
    if (session?.header?.origin !== 'subagent') return null
    const toolName = String(exec?.name || '')
    if (!SUBAGENT_FILE_WRITE_TOOLS.has(toolName) || !getBool('enabled', true)) return null
    const sid = session?.id || session?.sessionId
    const cwd = session?.header?.cwd || (sid ? state.cwdBySession.get(sid) : null) || null
    if (typeof cwd !== 'string' || !cwd.trim()) return null
    const experimentPath = experimentLogPathForCwd(cwd)
    if (!experimentPath) return null
    const hit = resolvedWriteTargets(toolName, exec?.arguments).some((target) => (
      typeof target === 'string' && target.trim() && sameResolvedPath(path.resolve(cwd, target), experimentPath)
    ))
    return hit ? { kind: 'deny', reason: SUBAGENT_EXPERIMENT_DENY_REASON } : null
  }

  async function l2PreExecuteDecision(exec) {
    const agent = exec?.agent
    const session = agent?.session
    const sid = session?.id || session?.sessionId
    if (!sid) return null
    // worker 子会话绝不受编排会话的路由记录影响。
    if (session?.header?.origin === 'subagent') return null
    const cwd = session?.header?.cwd || state.cwdBySession.get(sid) || null
    // 以下停用/off 即使没有新用户消息或 pre-step，也必须清除已落盘的活跃路由；
    // 不写 tombstone 就会在重新启用（或下次 reload）时复活旧 L2。先清再放行。
    if (!getBool('enabled', true) || getStr('mode', 'auto') === 'off') {
      forgetRoute(sid, undefined, cwd)
      return null
    }
    const entry = hydrateActiveRoute(sid, cwd)
    if (entry && cwd) rememberMap(state.cwdBySession, sid, cwd)
    const rec = entry?.record
    if (!rec || rec.status !== 'ok' || rec.level !== 'L2' || rec.mode !== 'auto') return null
    const toolName = String(exec?.name || '')
    // PTC 将模型直接工具收敛为 run_code；只放行没有 parent 的最外层调用作为传输载体。
    // 程序内 tools.* 会带 parent 再次进入本闸门，逐次走白名单、当前进度与思考等级校验。
    // 这不是对完整 Node runtime 的安全隔离：直接使用文件/进程/网络等 Node API 可绕过
    // tools/pre-execute；本插件不宣称在该层能阻止此类绕过。
    if (toolName === 'run_code' && exec?.parent === undefined) return null
    if (toolName === 'subagent') {
      // 只约束当前 L2 自动编排会话给 worker 的派工；不触碰 L0/L1 或 worker 内部的 subagent。
      // reload 后直接 gate 时后台目录可能尚未加载完成；等权威目录就绪，保证与注入同源。
      let catalog = state.catalog.list
      try { catalog = await loadCatalog() } catch (err) { debug(`L2 闸门读取模型目录失败（按未知能力处理）：${err?.message || err}`) }
      if (state.disposed) return null
      // 目录加载可能等待；期间新人类输入可以撤销或替换路由。只允许按 await 前的同一 L2
      // 快照继续校验：一旦变成 L0/L1/advice/failed/无记录或另一条 L2，这个旧调用直接
      // fail-open 结束，不能把旧老板的思考等级要求套到当前已经变化的会话上。
      const currentEntry = hydrateActiveRoute(sid, cwd)
      const currentRec = currentEntry?.record
      if (!currentRec || currentRec.id !== rec.id || currentRec.status !== 'ok' || currentRec.level !== 'L2' || currentRec.mode !== 'auto') return null
      const expected = effectiveWorkerReasoningEffort(resolveRole('worker', null, catalog), catalog)
      const args = exec?.arguments && typeof exec.arguments === 'object' && !Array.isArray(exec.arguments) ? exec.arguments : {}
      const supplied = args.reasoning_effort
      if (expected && supplied !== expected) {
        return {
          kind: 'deny',
          reason: '当前设置要求派发给子 Agent 时传 reasoning_effort=' + expected + '（子 Agent 思考等级）。每次 subagent 调用必须同时传 provider、model 和 reasoning_effort=' + expected + '；请补上或改正后重试。',
        }
      }
      if (!expected && supplied !== undefined) {
        return {
          kind: 'deny',
          reason: '当前子 Agent 思考等级为「跟随所选模型默认（不传）」，调用 subagent 时请省略 reasoning_effort 参数，不要传 ' + String(supplied) + '。',
        }
      }
      return null
    }
    if (L2_COLLAB_TOOLS.has(toolName) || toolName.startsWith('timeline_')) return null
    if (L2_PROGRESS_TOOLS.has(toolName)) {
      // 只放行对当前会话 PROGRESS.md 与（开关开启时的）实验记录的精确路径；archive/ 不放行。
      if (resolveL2AllowedTarget(agent, exec?.arguments)) return null
    }
    return { kind: 'deny', reason: L2_DENY_REASON }
  }

  async function onToolsPreExecute(exec, next) {
    let decision = null
    try {
      decision = await l2PreExecuteDecision(exec)
      if (!decision) decision = subagentExperimentWriteDecision(exec)
    } catch (err) {
      debug('工具硬闸门判定异常，fail-open 放行：' + (err?.message || err))
      decision = null
    }
    if (decision) {
      state.gateDenials++
      debug('工具硬闸门拦截：tool=' + String(exec?.name || '') + ' session=' + shortId(exec?.agent?.session?.id))
      return decision
    }
    return next()
  }

  // ───────── 注册事件与生命周期 ─────────
  // 评审结果和内部指令随运行时上下文交给模型，不写成用户消息；无评审时返回空文本会撤回旧上下文。
  ctx.effect(() => ctx.systemPrompt.context({
    name: ROUTE_CONTEXT_NAME,
    order: 130,
    interpolate: false,
    text: (context) => routeContextText(context),
  }))

  ctx.on('tools/pre-execute', onToolsPreExecute)
  ctx.on('agent/pre-step', onPreStep)
  ctx.on('subagent/start', (info) => {
    try { onSubStart(info) } catch (err) { debug(`subagent/start 处理异常：${err?.message || err}`) }
  })
  ctx.on('subagent/end', (info) => {
    try { onSubEnd(info) } catch (err) { debug(`subagent/end 处理异常：${err?.message || err}`) }
  })
  ctx.effect(() => () => {
    state.disposed = true
    state.reviewAttempts.clear()
    state.freshHumanSeq.clear()
    state.redrive.clear()
  })
  // 应用加载后立即补一次白名单，避免首轮极早期委派读到旧名单。
  Promise.resolve().then(() => syncAllowlistFromCatalog())
  debug(`已加载：enabled=${getBool('enabled', true)} mode=${getStr('mode', 'auto')}`)
}
