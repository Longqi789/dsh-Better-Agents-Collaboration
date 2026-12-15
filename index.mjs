// index.mjs — dsh-Better-Agents-Collaboration Host 半侧（纯 ESM，零构建）
//
// 能力：
//   1. 每一轮新的用户输入先用「评审模型」（默认自动识别 Pro 级模型）评审是否需要多 Agent 协作；
//   2. L0 无需多Agent → 沿用当前模型直接执行，只给对话里追加一条结论 notice；
//   3. L1 简单任务 → 切到「工作模型」（默认自动识别 Flash 级）单干；
//   4. L2 复杂任务 → 切到「编排模型」（默认自动识别 Pro 级），注入编排指令 + 共享进度文件；
//   5. 自动记录子 Agent 生命周期到共享进度文件。
//
// 机制：监听 agent/pre-step waterfall；对需要切换模型的轮次返回 reject（本轮自然 blocked 结束、
// 原消息不会被写入会话），等 agent idle 后用 agent.model.select() 切模型 + agent.followup() 重投
// 原始用户消息，并在重投轮的 pre-step 再追加路由结论 + 执行指令两条 notice 消息。

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import z from '@deepseek-ai/schemastery'

export const name = 'better-agents-collaboration'
export const inject = ['agents', 'llm']

const LOG_PREFIX = '[dsh-Better-Agents-Collaboration]'
const DEFAULT_SKIP_PATTERNS = '^(hi|hello|hey|你好|您好|嗨|在吗|谢谢|感谢|多谢|thanks|thank you|thx|ok|okay|好的|好|嗯|嗯嗯|行|可以|收到|明白|了解|继续|继续吧|继续执行|go on|continue)[!！。.~～,，?？\\s]*$'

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

function makeNotice(text, summary) {
  const brief = clip(oneLine(summary || text), 110)
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: String(text) }],
    source: { kind: 'better-agents-collaboration', form: 'notice', summary: brief },
  }
}

// ────────────────────────────── 插件入口 ──────────────────────────────

export function apply(ctx, config = {}) {
  const state = {
    catalog: { at: 0, list: [] },
    reviewedIds: new Set(),
    redrive: new Map(),
    cwdBySession: new Map(),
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

  function ensureProgressFile(file, info = {}) {
    try {
      if (!file) return false
      if (fs.existsSync(file)) return true
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const plan = Array.isArray(info.plan) && info.plan.length
        ? info.plan
        : [{ role: '编排者', task: '主任务统筹、分派子任务与验收收尾' }]
      const rows = plan.map((p, i) => `| ${i + 1} | ${mdCell(p.role || '子 Agent')} | ${mdCell(p.task || '')} | ⏳ 待开始 |`).join('\n')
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
      '回答格式（严格 JSON）：',
      '{"level":"L0|L1|L2","reason":"不超过80字的中文理由","plan":[{"role":"角色名","task":"该角色负责的子任务","needs":"依赖或补充说明，可省略"}]}',
      '要求：level 与 reason 必填；plan 只在 L2 时给出 2~5 条具体分工，L0/L1 可为空数组；不要输出 JSON 以外的任何内容。',
    ].join('\n')
  }

  function reviewerUserPrompt({ text, selection, roles }) {
    const lines = [
      `【当前会话模型】${labelOf(selection)}`,
      `【可用模型】评审模型：${labelOf(roles.review)}；编排模型（Pro 级）：${labelOf(roles.orchestrator)}；工作模型（轻量）：${labelOf(roles.worker)}`,
      '【用户任务原文】',
      clip(text, 4000),
    ]
    return lines.join('\n')
  }

  async function callReviewer({ agent, signal: agentSignal, timeoutMs, text, selection, roles }) {
    const target = roles.review
    if (!target?.provider || !target?.model) throw new Error('未找到可用于评审的模型')
    const system = reviewerSystemPrompt()
    const prompt = reviewerUserPrompt({ text, selection, roles })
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
      else if (chunk.type === 'usage') usageInfo = chunk.usage ?? null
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

  // ───────── 结论文案 ─────────
  function planLines(plan) {
    const out = []
    plan.forEach((p, i) => {
      out.push(`  ${i + 1}. ${p.role}：${p.task}${p.needs ? `（${p.needs}）` : ''}`)
    })
    return out
  }

  function formatFailureNotice(err, selection, timeoutMs) {
    let msg = String(err?.message || err || '未知错误')
    if (err?.name === 'TimeoutError') msg = `评审超时（${timeoutMs}ms）`
    return [
      '【多Agent协作增强 · 评审未完成】',
      `原因：${clip(msg, 120)}`,
      `已按保守策略沿用当前模型 ${labelOf(selection)} 继续执行。`,
    ].join('\n')
  }

  function formatL0Notice(verdict, selection) {
    return [
      '【多Agent协作增强 · 路由结论】',
      '评审结论：不需要多Agent协作（L0 · 直接处理）',
      `理由：${verdict.reason}`,
      `执行模型：沿用当前模型 ${labelOf(selection)}`,
    ].join('\n')
  }

  function formatAdviceNotice(verdict, selection, roles) {
    const levelText = {
      L0: '不需要多Agent协作（L0 · 直接处理）',
      L1: '简单任务，建议交给工作模型单干（L1 · 单干模式）',
      L2: '需要多Agent协作（L2 · 编排模式）',
    }[verdict.level]
    const lines = [
      '【多Agent协作增强 · 路由评审（仅建议，未切换模型）】',
      `评审建议：${levelText}`,
      `理由：${verdict.reason}`,
    ]
    if (verdict.level === 'L1') {
      lines.push(`建议执行模型：工作模型 ${labelOf(roles.worker)}`)
    } else if (verdict.level === 'L2') {
      lines.push(`建议执行模型：编排模型 ${labelOf(roles.orchestrator)}；子 Agent 使用工作模型 ${labelOf(roles.worker)}`)
      if (verdict.plan.length) lines.push(`建议分工：\n${planLines(verdict.plan).join('\n')}`)
    }
    lines.push(`当前模式：仅建议（advice）。实际仍由当前模型 ${labelOf(selection)} 继续执行。`)
    return lines.join('\n')
  }

  function formatRouteNotice({ verdict, selection, target, roleName, same, worker, progressPath, verbose }) {
    let levelText
    if (verdict.level === 'L1') levelText = '简单任务，交由工作模型单干（L1 · 单干模式）'
    else levelText = '需要多Agent协作（L2 · 编排模式）'
    const lines = [
      '【多Agent协作增强 · 路由结论】',
      `评审结论：${levelText}`,
      `理由：${verdict.reason}`,
    ]
    if (same) {
      lines.push(`执行模型：沿用当前模型 ${labelOf(selection)}（${roleName}与当前模型一致）`)
    } else {
      const extra = verdict.level === 'L2' ? `；子 Agent 建议使用工作模型 ${labelOf(worker)}` : ''
      lines.push(`执行模型：已从 ${labelOf(selection)} 切换为 ${roleName} ${labelOf(target)}${extra}`)
    }
    if (verdict.level === 'L2') {
      if (verbose && verdict.plan.length) lines.push(`分工建议：\n${planLines(verdict.plan).join('\n')}`)
      lines.push(progressPath ? `共享进度文件：${progressPath}` : '共享进度文件：未启用（无法确定工作目录）')
    }
    return lines.join('\n')
  }

  function buildInstruction({ verdict, target, worker, progressPath, maxSubagents }) {
    if (verdict.level === 'L1') {
      return [
        '[执行指令 · L1 单干模式 · 多Agent协作增强插件注入]',
        `本任务经评审判定为简单任务，执行模型已切换为工作模型（${labelOf(target)}）。`,
        '要求：',
        '1. 请直接、独立完成用户任务；不要调用 subagent / subagent_fork 等多 Agent 协作工具（除非用户明确要求）。',
        '2. 保持步骤精简，不要过度设计；完成后给出简洁、可交付的结果。',
        '3. 本提示是插件注入的执行指令，不是用户原文；用户任务以对话中上方的用户消息为准。',
      ].join('\n')
    }
    const max = Math.max(1, Math.round(maxSubagents))
    const lines = [
      '[编排指令 · L2 多Agent协作模式 · 多Agent协作增强插件注入]',
      `你是本任务的主编排者，当前编排模型为 ${labelOf(target)}。请按以下流程执行用户任务：`,
      '',
      `1. 参考上方的路由结论与分工建议（可结合实际微调）。`,
    ]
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
      `3. 使用 subagent 工具分派子 Agent（可并行时尽量并行；不要使用 subagent_fork，除非确有必要）。若 subagent 工具支持指定 model / provider 参数，请让子 Agent 统一使用工作模型：provider=${worker?.provider || '-'}，model=${worker?.model || '-'}${worker ? `（${labelOf(worker)}）` : ''}。`,
      '4. 每个子 Agent 的任务描述必须自包含：任务目标、输入与文件路径、验收标准、可用工具，以及以下共享进度规则：',
      progressPath
        ? `   - 开工前先读取 ${progressPath}；完成里程碑后把进展追加到「进度区」中以自己角色命名的段落；需要其他 Agent 的产物时先查「产物索引」；完成后写入结果摘要与产物路径。`
        : '   - 完成后向主编排者汇报结果摘要与产物路径。',
      `5. 同时最多并行 ${max} 个子 Agent；简单子任务可以自己直接完成。`,
      '6. 收尾时读取共享进度文件与产物索引，核对验收标准，给出完整、可交付的最终结果。',
      '7. 本提示是插件注入的编排指令，不是用户原文；用户任务以对话中上方的用户消息为准。',
    )
    return lines.join('\n')
  }

  // ───────── 预步骤主逻辑 ─────────
  async function handlePreStep(payload, base) {
    if (base?.kind === 'reject') return base
    if (!getBool('enabled', true)) return base
    if (payload?.signal?.aborted) return base
    const agent = payload?.agent
    const session = agent?.session
    if (!session?.id) return base
    const header = session.header || {}
    if (header.origin === 'subagent') return base
    if (Number(payload.step) !== 1) return base
    const claimed = Array.isArray(payload.messages) ? payload.messages : []
    if (!claimed.length) return base

    // A. 重投轮：把路由结论文案与执行指令以 notice 附上
    let redriveEntry = null
    for (const m of claimed) {
      const e = state.redrive.get(m?.id)
      if (e) { redriveEntry = e; break }
    }
    if (redriveEntry) {
      for (const m of claimed) state.redrive.delete(m?.id)
      const messages = [...(base.messages || []), ...(redriveEntry.carry || []), redriveEntry.notice, redriveEntry.instruction]
      return { ...base, messages }
    }

    // B. 新的人类输入
    const human = claimed.filter(m => m?.role === 'user' && m?.source?.kind === 'user')
    if (!human.length) return base
    const fresh = human.filter(m => !state.reviewedIds.has(m?.id))
    for (const m of fresh) remember(state.reviewedIds, m.id)
    if (!fresh.length) return base
    const text = collectText(fresh).trim()
    if (!text) return base
    const rawMode = getStr('mode', 'auto')
    if (rawMode === 'off') return base
    if (shouldSkip(text)) return base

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
    if (!roles) {
      reviewError = new Error('无法解析评审所需模型')
    } else {
      try {
        const raw = await callReviewer({ agent, signal: payload.signal, timeoutMs, text, selection, roles })
        verdict = parseVerdict(raw)
      } catch (err) {
        reviewError = err
      }
    }

    if (reviewError || !verdict) {
      const notice = makeNotice(
        formatFailureNotice(reviewError, selection, timeoutMs),
        `评审未完成，沿用当前模型 ${labelOf(selection)}`,
      )
      return { ...base, messages: [...(base.messages || []), notice] }
    }

    if (mode === 'advice') {
      const notice = makeNotice(
        formatAdviceNotice(verdict, selection, roles),
        `路由建议（仅建议）：${verdict.level} · ${clip(verdict.reason, 70)}`,
      )
      return { ...base, messages: [...(base.messages || []), notice] }
    }

    if (verdict.level === 'L0') {
      const notice = makeNotice(
        formatL0Notice(verdict, selection),
        `路由结论：L0 无需多Agent · ${clip(verdict.reason, 70)}`,
      )
      return { ...base, messages: [...(base.messages || []), notice] }
    }

    // L1 / L2 → 需要选目标模型
    const target = verdict.level === 'L1' ? roles.worker : roles.orchestrator
    const roleName = verdict.level === 'L1' ? '工作模型' : '编排模型'
    if (!target?.provider || !target?.model) {
      const notice = makeNotice(
        [
          '【多Agent协作增强 · 路由结论】',
          `评审结论：${verdict.level === 'L1' ? '建议交由工作模型单干（L1）' : '建议启用多Agent协作（L2）'}`,
          `理由：${verdict.reason}`,
          '但当前没有可用（或无法识别）的目标模型，已沿用当前模型继续执行。',
        ].join('\n'),
        `路由结论：${verdict.level} · 未找到目标模型，沿用当前模型`,
      )
      return { ...base, messages: [...(base.messages || []), notice] }
    }

    let progressPath = null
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
        if (!ok) progressPath = null
      }
    }

    const same = sameSelection(selection, target)
    const noticeText = formatRouteNotice({
      verdict,
      selection,
      target,
      roleName,
      same,
      worker: roles.worker,
      progressPath,
      verbose,
    })
    const instructionText = buildInstruction({
      verdict,
      target,
      worker: roles.worker,
      progressPath,
      maxSubagents: getNum('maxSubagents', 4),
    })
    const notice = makeNotice(noticeText, `${noticeText.split('\n')[1] || `路由结论：${verdict.level}`} · ${clip(verdict.reason, 60)}`)
    const instruction = makeNotice(instructionText, `多Agent协作增强 · ${verdict.level === 'L1' ? 'L1 单干' : 'L2 编排'}执行指令（插件自动注入）`)

    if (same) {
      return { ...base, messages: [...(base.messages || []), notice, instruction] }
    }

    // 需要切换模型：本轮 reject（不产生任何模型调用、已 claim 的消息不会被写入会话），
    // 等 driver 自然收敛到 idle 后 select + 重投原始用户消息。
    const carry = claimed.filter(m => !(m?.role === 'user' && m?.source?.kind === 'user'))
    scheduleRedrive({ agent, signal: payload.signal, fresh, carry, target, notice, instruction })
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
      try {
        await plan.agent.whenIdle()
        await new Promise(resolve => setTimeout(resolve, 0))
        if (state.disposed) return
        if (plan.signal?.aborted) {
          debug('原轮次已被中止，取消模型切换与重投')
          return
        }
        const message = buildRedriveMessage(plan.fresh)
        plan.agent.model.select({ provider: plan.target.provider, model: plan.target.model })
        state.redrive.set(message.id, {
          notice: plan.notice,
          instruction: plan.instruction,
          carry: plan.carry,
          createdAt: Date.now(),
        })
        plan.agent.followup(message)
        debug(`已切换模型 ${labelOf(plan.target)} 并重投原始用户消息（id=${shortId(message.id)}）`)
      } catch (err) {
        debug(`重投失败：${err?.stack || err}`)
      }
    }
    Promise.resolve().then(run)
  }

  const onPreStep = async (payload, next) => {
    const base = await next()
    try {
      if (state.disposed) return base
      const sid = payload?.agent?.session?.id
      const cwd = payload?.agent?.session?.header?.cwd
      if (sid && cwd) rememberMap(state.cwdBySession, sid, cwd)
      return await handlePreStep(payload, base)
    } catch (err) {
      debug(`pre-step 处理异常（已放行）：${err?.stack || err}`)
      return base
    }
  }

  // ───────── 注册事件与生命周期 ─────────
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
  debug(`已加载：enabled=${getBool('enabled', true)} mode=${getStr('mode', 'auto')}`)
}
