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
  loadRouteState,
  saveRouteState,
} from './lib/resume.js'

export const name = 'better-agents-collaboration'
export const inject = ['agents', 'llm', 'systemPrompt', 'sessionProjections']

const LOG_PREFIX = '[dsh-Better-Agents-Collaboration]'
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
  verbose: z.boolean().default(true).volatile(),
  autoLog: z.boolean().default(true).volatile(),
  maxSubagents: z.number().default(4).volatile(),
  reviewTimeoutMs: z.number().default(45000).volatile(),
  minReviewChars: z.number().default(4).volatile(),
  progressFile: z.string().default('.agent-team/PROGRESS.md').volatile(),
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

// ────────────────────────────── 插件入口 ──────────────────────────────

export async function apply(ctx, config = {}) {
  if (ctx.sessionProjections) await ctx.sessionProjections.register(usageProjection)
  const state = {
    catalog: { at: 0, list: [] },
    reviewedIds: new Set(),
    redrive: new Map(),
    cwdBySession: new Map(),
    reviews: new Map(),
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
            list.push({
              provider: pid,
              model: mid,
              modelName: m?.name || mid,
              providerName: prov?.name || pid,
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
      if (!getBool('enabled', true)) return false
      const catalog = await loadCatalog()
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

  async function resolveRoles(selection) {
    const catalog = await loadCatalog()
    return {
      review: resolveRole('review', selection, catalog),
      orchestrator: resolveRole('orchestrator', selection, catalog),
      worker: resolveRole('worker', selection, catalog),
    }
  }

  // ───────── 共享进度文件 ─────────
  function progressRel() {
    const rel = String(rf(config, 'progressFile', '.agent-team/PROGRESS.md') ?? '').trim()
    return rel || '.agent-team/PROGRESS.md'
  }

  function progressPathForCwd(cwd) {
    if (!cwd) return null
    const rel = progressRel()
    return path.isAbsolute(rel) ? rel : path.resolve(cwd, rel)
  }

  function progressPathForAgent(agent) {
    return progressPathForCwd(agent?.session?.header?.cwd)
  }

  // 续接状态文件与共享进度文件同目录（默认 .agent-team/route-state.json）。
  function routeStatePathFor(progressPath) {
    if (!progressPath) return null
    return path.join(path.dirname(progressPath), ROUTE_STATE_FILENAME)
  }

  function routeStatePathForCwd(cwd) {
    return routeStatePathFor(progressPathForCwd(cwd))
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
      if (!file) return false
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
        '> 约定：各 Agent 只追加/更新自己的段落，不删除他人记录。',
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

  function appendProgress(file, text) {
    try {
      if (!file) return
      fs.appendFileSync(file, text, 'utf8')
    } catch (err) {
      debug(`追加进度文件失败（${file}）：${err?.message || err}`)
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
      if (!file || !role || !status) return false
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
    if (!info) return
    const cwd = cwdForParent(info.parentSessionId)
    if (cwd) {
      rememberMap(state.cwdBySession, info.id, cwd)
      rememberMap(state.cwdBySession, info.parentSessionId, cwd)
    }
    if (!getBool('autoLog', true)) return
    const file = progressPathForCwd(cwd)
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
    if (!info) return
    const cwd = cwdForParent(info.parentSessionId) || state.cwdBySession.get(info.id) || null
    if (!getBool('autoLog', true)) return
    const file = progressPathForCwd(cwd)
    if (!file) return
    ensureProgressFile(file, { sessionId: info.parentSessionId })
    // 分工表行状态同步：completed→已完成、aborted/refusal→已中断、error/max-tokens→失败
    //（旧键名 failed/cancelled/canceled/interrupted 继续兼容）；其余值不更新。
    const status = END_STATUS_MAP[String(info.stopReason || info.status || '').trim().toLowerCase()]
    if (status) {
      const roleInfo = resolveRoleOf(info)
      if (roleInfo?.role) {
        updateTableRow(file, roleInfo.role, status, {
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

  function buildInstruction({ verdict, target, worker, same, progressPath, maxSubagents }) {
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
      `你是本任务的主编排者，当前编排模型为 ${labelOf(target)}。${roleLabel}请按以下流程执行用户任务：`,
      '',
      '1. 读取上方插件路由记录中的 reason 与 plan，确定各分工。可微调建议分工（合并、细分、新增），但任何调整都必须先同步更新共享进度文件中的「分工表」，随后按表中序号分派，不得先派发后补表。',
    ]
    if (verdict.plan.length) lines.push('   建议分工：', ...planLines(verdict.plan),
      '   按表分派时，subagent 的 description 写成「[分工N] 角色名」（N 为表中序号，如 [分工2] 测试员），供侧栏关联用量。新增或调整的分工同样先写入分工表并取得序号，再分派。')
    if (progressPath) {
      lines.push(
        `2. 共享进度文件（绝对路径）：${progressPath}`,
        '   - 插件已初始化该文件（若不存在则由你创建）；开工前请先读取，不要覆盖已有内容；',
        '   - 分工表、产物索引与各 Agent 的进度都记录在该文件中，所有 Agent 以它为准。',
      )
    } else {
      lines.push('2. 本会话无法确定工作目录，暂不启用共享进度文件；请直接在对话中汇总各子 Agent 的进度与产出。')
    }
    lines.push(
      `3. 必须使用 subagent 工具实际分派子 Agent，分工表中的每一项角色任务都对应一个子 Agent，全部任务都必须实际派发；分工互不依赖时并行分派，有依赖时按依赖顺序分派。禁止主 Agent 代做任何分工表中的角色任务——L2 模式的意义就是真实的多模型协作，只生成分工表而不派发等于空转。每个子 Agent 都必须指定工作模型（subagent 工具的 provider / model 参数）：provider=${wm?.provider || '-'}，model=${wm?.model || '-'}${wm ? `（${labelOf(wm)}）` : ''}；若工具调用因不接受这两个参数而失败，去掉参数重试一次后继续派发，不得因此改为主 Agent 自己执行。统一使用 subagent 工具，不要使用 subagent_fork。`,
      '4. 每个子 Agent 的任务描述必须自包含：任务目标、输入与文件路径、验收标准、可用工具，以及以下共享进度规则：',
      progressPath
        ? `   - 开工前先读取 ${progressPath}；完成里程碑后把进展追加到「进度区」中以自己角色命名的段落；需要其他 Agent 的产物时先查「产物索引」；完成后写入结果摘要与产物路径。`
        : '   - 完成后向主编排者汇报结果摘要与产物路径。',
      `5. 同时最多并行 ${max} 个子 Agent；超出并行上限的分工排队分派。只有汇总整合与共享进度文件维护两项纯主编排职责由主 Agent 亲自完成；分工表中的角色任务（包括你新增或调整出的分工）必须全部实际派发，不得代做。`,
      '6. 收尾时读取共享进度文件与产物索引，核对验收标准，给出完整、可交付的最终结果。',
      '7. 本提示是插件注入的编排指令，不是用户原文；用户任务以上方对话中的用户消息为准。',
    )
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

  function forgetRoute(sid, recordId) {
    const entry = state.reviews.get(sid)
    if (entry && (!recordId || entry.record.id === recordId)) state.reviews.delete(sid)
  }

  function publishRoute(sid, record, instruction, cwd) {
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
    rememberMap(state.reviews, sid, { modelText: lines.join('\n'), record })
    // 可恢复路由（auto 模式、status=ok、L1/L2）落盘一份状态文件，供会话中断或 DSH 重启后续接。
    if (record.mode !== 'advice' && isRestorableRecord(record) && cwd) {
      const statePath = routeStatePathForCwd(cwd)
      if (statePath && !saveRouteState(statePath, sid, record)) {
        debug(`续接状态文件写入失败：${statePath}`)
      }
    }
    debug(`路由评审已发布：session=${shortId(sid)} id=${shortId(record.id)} status=${record.status} level=${record.level || '-'}`)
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
      const statePath = routeStatePathForCwd(session?.header?.cwd)
      const file = loadRouteState(statePath)
      if (file && file.sessionId === session?.id && isRestorableRecord(file.record)) {
        if (!best || Number(file.record.at || 0) > Number(best.at || 0)) best = file.record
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
  async function tryResumeRoute({ payload, agent, session, previous, fresh, text, rawMode, base }) {
    const mode = rawMode === 'advice' ? 'advice' : 'auto'
    const selection = payload.modelSelection ?? agent.model?.current?.()
    const level = previous.level === 'L1' ? 'L1' : 'L2'
    const roleName = level === 'L1' ? '工作模型' : '编排模型'
    let roles = null
    try {
      roles = await resolveRoles(selection)
    } catch { /* ignore */ }
    if (!roles) return null
    const target = level === 'L1' ? roles.worker : roles.orchestrator
    if (!target?.provider || !target?.model) return null

    let progressPath = null
    if (level === 'L2') {
      progressPath = progressPathForAgent(agent)
        || (typeof previous.progressPath === 'string' ? previous.progressPath : null)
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
      publishRoute(session.id, record)
      return base
    }

    const instruction = buildInstruction({
      verdict: { level, reason: '', plan },
      target,
      worker: roles.worker,
      same,
      progressPath,
      maxSubagents: getNum('maxSubagents', 4),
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
    publishRoute(session.id, record, instruction, session.header?.cwd)
    if (same) return base

    // 恢复后目标模型与当前不同：与常规 L1/L2 流程一致，reject 本轮 → idle 后切模型重投。
    scheduleRedrive({ agent, signal: payload.signal, fresh, target, sessionId: session.id, recordId: record.id })
    return { kind: 'reject' }
  }

async function handlePreStep(payload, base) {
  if (base?.kind === 'reject') return base
  const agent = payload?.agent
  const session = agent?.session
  if (!getBool('enabled', true)) {
    // 停用后不留下上一任务的路由/指令；重新启用也不应让旧记录复活。
    if (session?.id) forgetRoute(session.id)
    return base
  }
  if (payload?.signal?.aborted) return base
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
    for (const m of fresh) remember(state.reviewedIds, m.id)
    if (!fresh.length) return base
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
    forgetRoute(session.id)

    // C. 续接快速路径：纯续接指令且存在可恢复的上一轮路由 → 直接恢复，不重新评审；
    //    恢复失败（如角色模型不可用）则退回常规评审流程。
    if (resumeCandidate && previous) {
      const restored = await tryResumeRoute({ payload, agent, session, previous, fresh, text, rawMode, base })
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

    if (reviewError || !verdict) {
      const message = String(reviewError?.message || reviewError || '未知错误')
      const record = reviewedRecord({
        mode,
        status: 'failed',
        error: clip(message, 300),
        selection: labelOf(selection),
      })
      publishRoute(session.id, record)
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
      publishRoute(session.id, record)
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
      publishRoute(session.id, record)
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
      publishRoute(session.id, record)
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
    publishRoute(session.id, record, instruction, session.header?.cwd)
    if (progressError) debug(`${progressError}，保留 L2 路由但按无共享进度文件处理`)
    if (same) return base

    // 需要切换模型：本轮 reject（不产生任何模型调用、已 claim 的消息不会被写入会话），
    // 等 driver 自然收敛到 idle 后 select + 重投原始用户消息。
    scheduleRedrive({ agent, signal: payload.signal, fresh, target, sessionId: session.id, recordId: record.id })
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
    const run = async () => {
      let handedOff = false
      try {
        await plan.agent.whenIdle()
        await new Promise(resolve => setTimeout(resolve, 0))
        if (state.disposed) return
        if (plan.signal?.aborted) {
          forgetRoute(plan.sessionId, plan.recordId)
          debug('原轮次已被中止，取消模型切换与重投')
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
        if (!handedOff) {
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
    const base = await next()
    try {
      if (state.disposed) return base
      await syncAllowlistFromCatalog()
      const sid = payload?.agent?.session?.id
      const cwd = payload?.agent?.session?.header?.cwd
      if (sid && cwd) rememberMap(state.cwdBySession, sid, cwd)
      return await handlePreStep(payload, base)
    } catch (err) {
      debug(`pre-step 处理异常（已放行）：${err?.stack || err}`)
      return base
    }
  }

  function routeContextText(context) {
    // 配置热更新停用插件时，下一次上下文刷新撤回此前发布的指令与记录。
    if (!getBool('enabled', true)) {
      state.reviews.clear()
      return ''
    }
    const sid = context?.session?.id || context?.sessionId || context?.agent?.session?.id
    if (!sid) return ''
    return state.reviews.get(sid)?.modelText || ''
  }

  // ───────── 注册事件与生命周期 ─────────
  // 评审结果和内部指令随运行时上下文交给模型，不写成用户消息；无评审时返回空文本会撤回旧上下文。
  ctx.effect(() => ctx.systemPrompt.context({
    name: ROUTE_CONTEXT_NAME,
    order: 130,
    interpolate: false,
    text: (context) => routeContextText(context),
  }))


  ctx.on('agent/pre-step', onPreStep)
  ctx.on('subagent/start', (info) => {
    try { onSubStart(info) } catch (err) { debug(`subagent/start 处理异常：${err?.message || err}`) }
  })
  ctx.on('subagent/end', (info) => {
    try { onSubEnd(info) } catch (err) { debug(`subagent/end 处理异常：${err?.message || err}`) }
  })
  ctx.effect(() => () => {
    state.disposed = true
  })
  // 应用加载后立即补一次白名单，避免首轮极早期委派读到旧名单。
  Promise.resolve().then(() => syncAllowlistFromCatalog())
  debug(`已加载：enabled=${getBool('enabled', true)} mode=${getStr('mode', 'auto')}`)
}
