// DSH 按会话回放已提交的事件。只把当前任务和子会话各自的统计送往侧栏。
import { z } from 'zod'
import { parseRouteRecordLine, ROUTE_RECORD_PREFIX } from './resume.js'

export const ROUTE_CONTEXT_NAME = 'better-agents-collaboration:route'
const valid = n => Number.isSafeInteger(n) && n >= 0
const text = (s, max = 320) => typeof s === 'string' ? s.trim().slice(0, max) : ''

// DSH 的 inputTokens 只含未缓存输入。推理量已经包含在输出中。
export function tokenTotal(raw) {
  const u = raw?.usage ?? raw
  if (valid(u?.totalTokens)) return u.totalTokens
  const parts = [u?.inputTokens, u?.cacheReadTokens ?? 0, u?.cacheWriteTokens ?? 0, u?.outputTokens]
  if (!parts.every(valid)) return null
  const total = parts.reduce((a, b) => a + b, 0)
  return valid(total) ? total : null
}

const count = z.number().int().nonnegative()
const model = z.string()
const usage = z.object({ model, total: count.nullable() })
const execution = z.object({
  models: z.array(usage.extend({ missing: count })), selected: model, end: z.string(),
})
const task = execution.extend({
  kind: z.literal('task'), id: z.string(), level: z.string(), status: z.string(),
  advice: z.boolean(), resumed: z.boolean(), review: usage, target: model, worker: model,
  plan: z.array(z.object({ role: z.string(), task: z.string() })), childIds: z.array(z.string()),
})
const viewSchema = z.union([task, execution.extend({ kind: z.literal('agent') })]).nullable()
const stateSchema = z.object({
  seq: z.number().int(), active: z.boolean(), view: viewSchema,
  // 与续接逻辑一致，保留最近可恢复任务，允许中间出现寒暄或一次失败评审。
  previous: task.nullable(),
})

function emptyExecution() {
  return { models: [], selected: '', end: '' }
}

function modelOf(source) {
  const provider = text(source?.provider), id = text(source?.model)
  return id && provider ? `${provider}/${id}` : id
}

function addReply(view, data) {
  const name = modelOf(data?.message?.source) || view.selected
  const n = tokenTotal(data?.usage)
  const models = view.models.slice()
  const index = models.findIndex(m => m.model === name)
  const old = models[index] || { model: name, total: null, missing: 0 }
  const total = n === null ? old.total : (old.total ?? 0) + n
  models[index < 0 ? models.length : index] = {
    model: name, total: valid(total) ? total : null, missing: old.missing + (n === null ? 1 : 0),
  }
  return { ...view, models, selected: name, end: '' }
}

function routeFrom(source) {
  const section = source.sections?.find?.(s => s?.name === ROUTE_CONTEXT_NAME)
  if (typeof section?.text !== 'string') return null
  const line = section.text.split(/\r?\n/).find(s => s.startsWith(ROUTE_RECORD_PREFIX))
  const r = parseRouteRecordLine(line)
  if (r?.v !== 1 || !text(r.id) || !['ok', 'failed', 'no-target'].includes(r.status)) return null
  if (r.status !== 'failed' && !['L0', 'L1', 'L2'].includes(r.level)) return null
  return r
}

function restorable(view) {
  return view && !view.advice && view.status === 'ok' && ['L1', 'L2'].includes(view.level)
}

function beginTask(state, record, seq) {
  const { view } = state
  if (view?.id === record.id) return state.active ? state : { ...state, seq, active: true }
  const previous = restorable(view) ? view : state.previous
  const resumed = record.resumed === true
  const prior = resumed && previous && previous.id === record.from && previous.level === record.level
    ? previous : null
  const next = {
    ...emptyExecution(), kind: 'task', id: text(record.id), level: text(record.level),
    status: record.status, advice: record.mode === 'advice', resumed,
    review: prior?.review ?? { model: text(record.review?.model), total: valid(record.review?.total) ? record.review.total : null },
    target: text(record.target), worker: text(record.worker),
    plan: Array.isArray(record.plan) ? record.plan.slice(0, 6).map(p => ({ role: text(p?.role, 80), task: text(p?.task) })) : [],
    childIds: prior?.childIds ?? [], models: prior?.models ?? [],
  }
  return { seq, active: true, view: next, previous: restorable(next) ? null : previous }
}

function fold(state, event) {
  const { seq, type, data } = event
  if (!valid(seq) || seq <= state.seq) return state
  const view = state.view
  if (type === 'user/message' && view?.kind !== 'agent' && event.surfaceOp === 'append') {
    const source = data?.source
    if (source?.kind !== 'runtime-context' || source.form !== 'snapshot') return state
    const record = routeFrom(source)
    if (record) return beginTask(state, record, seq)
    // 完整快照撤回插件区段时停止记账，保留最近一次任务供查看和续接。
    return state.active ? { ...state, seq, active: false } : state
  }
  if (!view || !state.active) return state
  let next
  if (type === 'assistant/message') {
    next = addReply(view, data)
  } else if (type === 'request/context') {
    const selected = modelOf(data)
    if (!selected || (view.selected === selected && !view.end)) return state
    next = { ...view, selected, end: '' }
  } else if (type === 'turn/start' && view.kind === 'agent') {
    next = { ...view, end: '' }
  } else if (type === 'turn/end') {
    next = { ...view, end: text(data?.reason?.kind) }
  } else if (type === 'subagent/catalog' && view.kind === 'task' && view.level === 'L2') {
    const id = text(data?.childId)
    if (!id || view.childIds.includes(id)) return state
    next = { ...view, childIds: [...view.childIds, id] }
  } else return state
  return { ...state, seq, view: next }
}

export const usageProjection = {
  key: 'betterAgentsUsage', stateVersion: 1, stateSchema,
  init(header, inheritedEventCount = 0) {
    const child = header.origin === 'subagent'
    return { seq: inheritedEventCount - 1, active: child, previous: null,
      view: child ? { kind: 'agent', ...emptyExecution() } : null }
  },
  apply: fold,
  wire: { viewSchema, summary: false, view: state => state.view },
}
