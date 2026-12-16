import test from 'node:test'
import assert from 'node:assert/strict'
import { usageProjection, tokenTotal } from '../lib/usage.js'

const PREFIX = 'BA_COLLAB_ROUTE_V1 '
const ROUTE_NAME = 'better-agents-collaboration:route'

function record(extra = {}) {
  return {
    v: 1,
    id: 'route-1',
    at: 1,
    mode: 'auto',
    status: 'ok',
    level: 'L2',
    reason: 'r',
    plan: [{ role: '架构师', task: '设计' }, { role: '测试者', task: '验收' }],
    target: 'org/pro',
    worker: 'work/flash',
    resumed: false,
    ...extra,
  }
}

function routeEvent(seq, rec, opts = {}) {
  const sectionText = opts.routeText !== undefined
    ? opts.routeText
    : '[插件]\n' + PREFIX + JSON.stringify(rec)
  const sections = [
    { name: 'working-directory:current', text: 'cwd' },
    { name: ROUTE_NAME, text: sectionText },
  ]
  return {
    type: 'user/message',
    seq,
    time: seq,
    surfaceOp: 'append',
    data: { source: { kind: 'runtime-context', form: 'snapshot', sections } },
  }
}

function assistant(seq, source, usage, opts = {}) {
  return {
    type: 'assistant/message',
    seq,
    time: seq,
    surfaceOp: 'append',
    data: {
      message: { role: 'assistant', source: { kind: 'model', provider: source.provider, model: source.model } },
      usage,
      ...(opts.data || {}),
    },
  }
}

function catalog(seq, childId) {
  return { type: 'subagent/catalog', seq, time: seq, data: { childId, version: 3, mode: 'continuable', label: 'x', name: 'y' } }
}

function turnEnd(seq, kind = 'completed') {
  return { type: 'turn/end', seq, time: seq, data: { turn: 1, reason: { kind } } }
}

function requestContext(seq, provider, model) {
  return { type: 'request/context', seq, time: seq, data: { provider, model } }
}

function foldAll(header, events) {
  let state = usageProjection.init(header, header.inheritedEventCount ?? 0)
  for (const event of events) state = usageProjection.apply(state, event)
  return state
}

const rootHeader = { id: 'root', origin: 'root', createdAt: 0, isSeeded: false }
const childHeader = { id: 'child', origin: 'subagent', createdAt: 0, isSeeded: false }

test('tokenTotal：优先 totalTokens，缺缓存分量按 0，推理量不重复加', () => {
  const cached = { inputTokens: 10, cacheReadTokens: 80, cacheWriteTokens: 5, outputTokens: 8, reasoningTokens: 3 }
  assert.equal(tokenTotal({ usage: cached }), 103)
  assert.equal(tokenTotal({ totalTokens: 200, inputTokens: 1, outputTokens: 2 }), 200)
  assert.equal(tokenTotal({ inputTokens: 5, outputTokens: 7 }), 12)
  assert.equal(tokenTotal({ inputTokens: 5 }), null)
  assert.equal(tokenTotal(null), null)
  assert.equal(tokenTotal({}), null)
})

test('根会话：路由快照开始任务，模型回复累计并去重，目录记录子会话', () => {
  const rec = record()
  const events = [
    routeEvent(1, rec),
    requestContext(2, 'org', 'pro'),
    assistant(3, { provider: 'org', model: 'pro' }, { totalTokens: 120 }),
    assistant(3, { provider: 'org', model: 'pro' }, { totalTokens: 120 }), // 重复 seq，不计
    assistant(4, { provider: 'org', model: 'pro' }, { inputTokens: 10, outputTokens: 8 }),
    catalog(5, 'child-a'),
    catalog(5, 'child-a'), // 重复 childId 不重复
    catalog(6, 'child-b'),
    turnEnd(7, 'completed'),
  ]
  const state = foldAll(rootHeader, events)
  assert.equal(state.view.kind, 'task')
  assert.equal(state.view.id, 'route-1')
  assert.equal(state.view.level, 'L2')
  assert.deepEqual(state.view.childIds, ['child-a', 'child-b'])
  assert.equal(state.view.models.length, 1)
  assert.equal(state.view.models[0].model, 'org/pro')
  assert.equal(state.view.models[0].total, 138)
  assert.equal(state.view.end, 'completed')
})

test('子会话：从自身事件累计，缺用量标记未上报，turn/end 结束', () => {
  const events = [
    requestContext(1, 'work', 'flash'),
    assistant(2, { provider: 'work', model: 'flash' }, { totalTokens: 40 }),
    assistant(3, { provider: 'work', model: 'flash' }, undefined),
    turnEnd(4, 'completed'),
  ]
  const state = foldAll(childHeader, events)
  assert.equal(state.view.kind, 'agent')
  assert.equal(state.view.models.length, 1)
  assert.equal(state.view.models[0].total, 40)
  assert.equal(state.view.models[0].missing, 1)
  assert.equal(state.view.end, 'completed')
})

test('续接：同 from 且同等级的任务沿用上一轮的评审、模型与分工子会话', () => {
  const first = record({ id: 'r1', level: 'L2', review: { model: 'rv/reviewer', total: 33 } })
  const events = [
    routeEvent(1, first),
    assistant(2, { provider: 'org', model: 'pro' }, { totalTokens: 100 }),
    catalog(3, 'child-a'),
  ]
  const before = foldAll(rootHeader, events)
  const resumed = record({ id: 'r2', level: 'L2', from: 'r1', resumed: true, review: { model: '', total: null } })
  const state = usageProjection.apply(before, routeEvent(4, resumed))
  assert.equal(state.view.id, 'r2')
  assert.equal(state.view.review.model, 'rv/reviewer')
  assert.equal(state.view.review.total, 33)
  assert.deepEqual(state.view.childIds, ['child-a'])
  assert.equal(state.view.models[0].total, 100)
  assert.equal(state.previous, null)
})

test('非续接的新任务重置统计，但保留上一轮可恢复任务', () => {
  const first = record({ id: 'r1', level: 'L1', plan: [] })
  const state = foldAll(rootHeader, [routeEvent(1, first), assistant(2, { provider: 'w', model: 'm' }, { totalTokens: 50 })])
  const second = record({ id: 'r2', level: 'L0', plan: [] })
  const next = usageProjection.apply(state, routeEvent(3, second))
  assert.equal(next.view.id, 'r2')
  assert.equal(next.view.models.length, 0)
  assert.equal(next.previous.id, 'r1')
  assert.equal(next.previous.models[0].total, 50)
})

test('不含路由区段的完整快照停止记账，保留当前视图', () => {
  const state = foldAll(rootHeader, [
    routeEvent(1, record()),
    assistant(2, { provider: 'org', model: 'pro' }, { totalTokens: 10 }),
  ])
  const snapshotWithoutRoute = {
    type: 'user/message', seq: 3, time: 3, surfaceOp: 'append',
    data: { source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'sandbox:policy', text: 'x' }] } },
  }
  const next = usageProjection.apply(state, snapshotWithoutRoute)
  assert.equal(next.active, false)
  assert.equal(next.view.id, 'route-1')
})

test('旧序号事件不倒退，非数字序号忽略', () => {
  const events = [routeEvent(5, record()), assistant(6, { provider: 'a', model: 'b' }, { totalTokens: 7 })]
  const state = foldAll(rootHeader, events)
  const replay = usageProjection.apply(state, assistant(4, { provider: 'a', model: 'b' }, { totalTokens: 999 }))
  assert.equal(replay, state)
  const bad = usageProjection.apply(state, assistant(-1, { provider: 'a', model: 'b' }, { totalTokens: 999 }))
  assert.equal(bad, state)
})
