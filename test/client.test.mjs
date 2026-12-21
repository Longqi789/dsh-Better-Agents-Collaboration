import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const NS = 'dsh-Better-Agents-Collaboration'
const ROUTE_NAME = 'better-agents-collaboration:route'
const PREFIX = 'BA_COLLAB_ROUTE_V1 '
const REVIEW_KIND = 'better-agents-collaboration-review'

function loadClient(extraHooks = {}) {
  const code = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')
  let moduleDef
  const window = { __ModuleLoader__: { load(def) { moduleDef = def } } }
  vm.runInNewContext(code, { window, console, setTimeout, clearTimeout, setInterval, clearInterval })
  assert.ok(moduleDef, 'client module did not register')
  assert.equal(moduleDef.id, NS)
  const React = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(Infinity) }
    },
    ...extraHooks,
  }
  const exports = moduleDef.factory(id => {
    if (id === 'react') return React
    throw new Error('unexpected client dependency: ' + id)
  })
  return { exports, api: exports.__test, React }
}

const client = loadClient()
const api = client.api
const plain = value => JSON.parse(JSON.stringify(value))
assert.ok(api, 'client should expose its __test hooks')

function record(extra = {}) {
  return {
    v: 1,
    id: 'review-1',
    at: 0,
    mode: 'auto',
    status: 'ok',
    level: 'L1',
    reason: '一个模型就能完成',
    error: '',
    plan: [],
    selection: 'main/model',
    roleName: '工作模型',
    target: 'workp/worker-model',
    worker: null,
    same: false,
    switched: true,
    progressPath: null,
    showPlan: false,
    resumed: false,
    from: null,
    prevReason: '',
    ...extra,
  }
}

function eventFor(rec, opts = {}) {
  const routeText = opts.routeText !== undefined ? opts.routeText : '[插件内部上下文]\n' + PREFIX + JSON.stringify(rec)
  const sections = [
    { name: 'working-directory:current', text: '工作目录：D:\\work\\demo' },
    { name: ROUTE_NAME, text: routeText },
    { name: 'sandbox:policy', text: 'sandbox=workspace-write' },
    ...(opts.sections || []),
  ]
  return {
    type: 'user/message',
    seq: opts.seq === undefined ? 42 : opts.seq,
    time: opts.time === undefined ? 1000 : opts.time,
    surfaceOp: opts.surfaceOp === undefined ? 'append' : opts.surfaceOp,
    data: {
      id: 'ctx-' + (opts.seq || 42),
      role: 'user',
      source: { kind: 'runtime-context', form: opts.form === undefined ? 'snapshot' : opts.form, sections: opts.sectionsRaw || sections },
      content: [{ type: 'text', text: '<system-reminder>内部上下文</system-reminder>' }],
    },
  }
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object' && Array.isArray(node.children)) return textOf(node.children)
  return ''
}

function walk(node, visit) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) { for (const item of node) walk(item, visit); return }
  visit(node)
  if (node.children) walk(node.children, visit)
}

function cardFor(rec, stateExtra = {}) {
  const definition = api.reviewConversationDefinition
  const snap = api.reviewSnapshotFromEvent(eventFor(rec))
  assert.ok(snap)
  const state = definition.start({}, { event: eventFor(rec) })
  const node = definition.buildViewNode({ key: 'node-key', id: 'node-id', state: { ...state, ...stateExtra } })
  return client.exports.__test.ReviewResultCard({ node })
}

test('解析有效评审记录、截断展示字段，并拒绝损坏或不完整的记录', () => {
  const rec = record({
    mode: 'advice', status: 'ok', level: 'L2', at: 1700000000000,
    reason: '需要分工', roleName: '编排模型', target: 'orgp/pro', worker: 'workp/flash',
    same: false, switched: false, progressPath: 'D:\\work\\PROGRESS.md', showPlan: true,
    plan: [{ role: '架构师', task: '设计模块', needs: '读代码' }, { role: '测试者', task: '验收', needs: '' }],
  })
  const parsed = api.parseReviewRecord('前置说明\n' + PREFIX + JSON.stringify(rec) + '\n后置说明')
  assert.deepEqual(plain(parsed), rec)
  assert.equal(api.parseReviewRecord('[没有记录]'), null)
  assert.equal(api.parseReviewRecord(null), null)
  assert.equal(api.parseReviewRecord(PREFIX + '{bad json'), null)
  assert.equal(api.parseReviewRecord(PREFIX + JSON.stringify({ ...rec, v: 2 })), null)
  assert.equal(api.parseReviewRecord(PREFIX + JSON.stringify({ ...rec, status: 'unknown' })), null)
  assert.equal(api.parseReviewRecord(PREFIX + JSON.stringify({ ...rec, level: 'L9' })), null)
  assert.equal(api.parseReviewRecord(PREFIX + JSON.stringify({ ...rec, id: '' })), null)
  assert.equal(api.parseReviewRecord(PREFIX + JSON.stringify({ ...rec, id: 'x'.repeat(161) })), null)
  assert.equal(api.parseReviewRecord(PREFIX + JSON.stringify({ ...rec, status: 'failed', level: 'bad' })).level, null,
    '失败记录没有等级也应展示失败状态')
  assert.equal(api.parseReviewRecord(PREFIX + '[]'), null)

  const long = record({
    id: 'id-ok', reason: '理'.repeat(500), error: '错'.repeat(900), selection: '模'.repeat(500),
    target: '目'.repeat(500), worker: '工'.repeat(500), progressPath: 'p'.repeat(1500),
    from: 'f'.repeat(300), prevReason: 'p'.repeat(500),
    plan: [
      { role: '角'.repeat(100), task: '任'.repeat(500), needs: '需'.repeat(300) },
      null, 'not-an-object', ['not-an-object'],
      ...Array.from({ length: 8 }, (_, i) => ({ role: 'r' + i, task: 't' + i })),
    ],
  })
  const clipped = api.parseReviewRecord(PREFIX + JSON.stringify(long))
  assert.equal(clipped.reason.length, 320)
  assert.equal(clipped.error.length, 600)
  assert.equal(clipped.selection.length, 220)
  assert.equal(clipped.target.length, 220)
  assert.equal(clipped.worker.length, 220)
  assert.equal(clipped.progressPath.length, 1000)
  assert.equal(clipped.from.length, 160)
  assert.equal(clipped.prevReason.length, 320)
  assert.equal(clipped.plan.length, 6)
  assert.equal(clipped.plan[0].role.length, 80)
  assert.equal(clipped.plan[0].task.length, 300)
  assert.equal(clipped.plan[0].needs.length, 200)
  assert.equal(clipped.plan[1].role, 'r0', '损坏项应被跳过，后续有效分工保留')
  assert.equal(clipped.plan[5].role, 'r4')
  assert.equal(clipped.at, 0, '无效时间回退为 0')
})

test('仅匹配 append 的 runtime-context snapshot，并把其他 sections 作为残余上下文保留', () => {
  const rec = record()
  const event = eventFor(rec, { seq: 77, time: 4321 })
  const snap = api.reviewSnapshotFromEvent(event)
  assert.equal(snap.record.id, rec.id)
  assert.equal(snap.seq, 77)
  assert.equal(snap.time, 4321)
  assert.deepEqual(Array.from(snap.residual, s => s.name), ['working-directory:current', 'sandbox:policy'])
  assert.equal(JSON.stringify(snap).includes('BA_COLLAB_ROUTE_V1'), false, '路由内部指令不能进入卡片文本')
  assert.equal(api.reviewSnapshotFromEvent({ ...event, surfaceOp: 'replace' }), null)
  assert.equal(api.reviewSnapshotFromEvent({ ...event, type: 'assistant/message' }), null)
  assert.equal(api.reviewSnapshotFromEvent({ ...event, data: { ...event.data, source: { ...event.data.source, kind: 'user' } } }), null)
  assert.equal(api.reviewSnapshotFromEvent({ ...event, data: { ...event.data, source: { ...event.data.source, form: 'other' } } }), null)
  assert.equal(api.reviewSnapshotFromEvent({ ...event, data: { ...event.data, source: { ...event.data.source, sections: 'bad' } } }), null)
  assert.equal(api.reviewSnapshotFromEvent(eventFor(rec, { routeText: 'missing record' })), null)
  assert.equal(api.reviewSnapshotFromEvent(eventFor(rec, { sectionsRaw: [{ name: 'other', text: 'x' }] })), null)

  const withMeta = eventFor(rec, {
    sections: [{ name: 'empty:context', text: '' }, { name: 'x'.repeat(200), text: 'x'.repeat(30010) }, null, { bad: true }],
  })
  const snapMeta = api.reviewSnapshotFromEvent(withMeta)
  assert.equal(snapMeta.residual.length, 3, '默认两个上下文和有效长文本保留；空正文与损坏项跳过')
  assert.equal(snapMeta.residual[2].name.length, 160)
  assert.equal(snapMeta.residual[2].text.length, 30000)
})

test('会话定义以 exclusive 方式接管快照，同 id 更新复用首条锚点与位置', () => {
  const def = api.reviewConversationDefinition
  assert.equal(def.kind, REVIEW_KIND)
  assert.equal(def.target, 'chat')
  const rec = record({ id: 'review-abc' })
  const firstEvent = eventFor(rec, { seq: 42, time: 1000 })
  const match = def.match(firstEvent)
  assert.deepEqual(plain(match), { id: 'ba-review-review-abc', role: 'start', exclusive: true })
  assert.equal(def.match(eventFor(rec, { surfaceOp: 'replace' })), null)

  const context = { key: 'ctx-key', id: match.id, start: { event: firstEvent, location: { kind: 'step', step: { step: 1 } } }, matches: [{ event: firstEvent }] }
  const state = def.start(context, { event: firstEvent })
  assert.equal(state.record.id, rec.id)
  assert.equal(state.anchorSeq, 42)
  assert.equal(state.seq, 42)
  assert.equal(state.residual.length, 2)
  context.state = state
  let node = def.buildViewNode(context)
  assert.equal(node.key, 'ctx-key')
  assert.equal(node.kind, REVIEW_KIND)
  assert.equal(node.id, match.id)
  assert.equal(node.target, 'chat')
  assert.equal(node.anchorSeq, 42)
  assert.equal(node.visibility, 'visible')
  assert.deepEqual(node.location, context.start.location)
  assert.equal(node.data.record.id, rec.id)
  assert.equal(node.data.residual.length, 2)
  assert.equal(node.data.snapshotSeq, 42)

  const nextEvent = eventFor(record({ ...rec, reason: '上下文变化后仍显示同一张卡' }), { seq: 55, time: 2000 })
  const nextMatch = def.match(nextEvent)
  assert.equal(nextMatch.id, match.id, '同一评审 id 才能在 UI 中更新原卡片')
  assert.equal(nextMatch.role, 'start')
  const updated = def.update({ state }, { event: nextEvent })
  assert.notEqual(updated, state)
  assert.equal(updated.anchorSeq, 42)
  assert.equal(updated.seq, 55)
  assert.equal(updated.time, 2000)
  assert.equal(updated.record.reason, '上下文变化后仍显示同一张卡')
  assert.equal(state.record.reason, '一个模型就能完成', 'update 不修改旧 state')
  const otherEvent = eventFor(record({ id: 'review-other' }), { seq: 60 })
  assert.equal(def.update({ state: updated }, { event: otherEvent }), updated, '不同记录不得覆盖当前卡片')

  const noStartLocation = { ...context, start: undefined, matches: [{ event: firstEvent, location: { kind: 'message', seq: 42 } }], state: updated }
  node = def.buildViewNode(noStartLocation)
  assert.deepEqual(node.location, { kind: 'message', seq: 42 })
  const unresolved = { ...context, start: undefined, matches: [], state: updated }
  assert.deepEqual(plain(def.buildViewNode(unresolved).location), { kind: 'unresolved' })
  assert.equal(def.buildViewNode({ state: undefined }), null)
})

test('展示模型准确区分 L0/L1/L2、仅建议、失败和目标不可用', () => {
  const cases = [
    [record({ status: 'failed', error: '评审模型超时', level: null, target: null }), ['评审未完成', '沿用当前模型', 'main/model', '原因：评审模型超时']],
    [record({ level: 'L0', target: null }), ['L0 · 无需协作', '无需多 Agent', 'main/model']],
    [record({ mode: 'advice', level: 'L0', target: null }), ['仅建议', '无需多 Agent（仅建议）', '不切换模型']],
    [record({ mode: 'advice', level: 'L1' }), ['L1 · 仅建议', '仅建议：由工作模型单干', '建议工作模型：workp/worker-model', '未切换']],
    [record({ mode: 'advice', level: 'L2', target: 'orgp/pro', worker: 'workp/flash', roleName: '编排模型' }), ['L2 · 仅建议', '仅建议：启用多 Agent 协作', 'orgp/pro', '未切换']],
    [record({ mode: 'advice', level: 'L2', target: null, roleName: '编排模型' }), ['未找到可用的建议编排模型', '保持当前模型']],
    [record({ status: 'no-target', level: 'L1', target: null }), ['L1 · 目标不可用', '但目标模型不可用', '沿用', 'fail-open']],
    [record({ status: 'no-target', level: 'L2', target: null }), ['L2 · 目标不可用', '建议启用多 Agent，但目标模型不可用']],
    [record({ level: 'L1', switched: true }), ['L1 · 单干', '不启用多 Agent：由工作模型单干', '已从当前模型 main/model 切换']],
    [record({ level: 'L1', switched: false, same: true }), ['与当前模型相同，沿用当前模型']],
    [record({ level: 'L2', target: 'orgp/pro', switched: true }), ['L2 · 多 Agent 协作', '启用多 Agent 协作', 'orgp/pro（编排模型）', '已从当前模型 main/model 切换']],
    [record({ level: 'L2', target: 'orgp/pro', switched: false, same: true }), ['与当前模型相同，沿用当前模型']],
    [record({ level: 'L2', mode: 'auto', status: 'ok', roleName: '编排模型' }), ['L2 · 多 Agent 协作']],
    [record({ status: 'ok', level: null }), ['未识别', '评审记录不完整']],
    [record({ level: 'L2', resumed: true, from: 'prev-id', prevReason: '原任务需要多角色协作', target: 'orgp/pro' }), ['L2 · 续接', '恢复多 Agent 协作与分工', '已恢复中断前', '原任务需要多角色协作']],
    [record({ level: 'L1', resumed: true, target: 'workp/worker-model' }), ['L1 · 续接', '恢复工作模型单干']],
  ]
  for (const [rec, expected] of cases) {
    const view = api.reviewPresentation(rec)
    const all = [view.badge, view.title, ...(view.lines || []), view.note].join('\n')
    for (const piece of expected) assert.ok(all.includes(piece), 'missing ' + piece + ' in ' + all)
  }
  const advice = api.reviewPresentation(record({ mode: 'advice', level: 'L2' }))
  assert.equal(advice.tone, 'brand')
  const failed = api.reviewPresentation(record({ status: 'failed', error: 'x' }))
  assert.equal(failed.tone, 'danger')
})

test('结果卡显示结论、执行模型、理由与 L2 分工；其他 runtime context 折叠保留且无交互写入口', () => {
  const rec = record({
    id: 'card-1', at: 1700000000000, level: 'L2', reason: '分开设计与验收更稳妥',
    target: 'orgp/pro', worker: 'workp/flash', switched: true,
    plan: [{ role: '架构师', task: '梳理接口与边界', needs: '先读源码' }, { role: '验收者', task: '执行回归测试', needs: '' }],
    progressPath: 'D:\\work\\demo\\.agent-team\\PROGRESS.md', showPlan: true,
  })
  const card = cardFor(rec)
  const text = textOf(card)
  for (const piece of [
    '协作路由评审', 'L2 · 多 Agent 协作', '启用多 Agent 协作',
    '执行模型：orgp/pro（编排模型）', '已从当前模型 main/model 切换',
    '评审理由：分开设计与验收更稳妥', '建议分工', '架构师', '梳理接口与边界',
    '依赖 / 说明：先读源码', '验收者', '执行回归测试',
    '子 Agent 建议工作模型：workp/flash', '共享进度文件：',
    'D:\\work\\demo\\.agent-team\\PROGRESS.md',
    '展开同一上下文快照中的其他 2 项', 'working-directory:current', '工作目录：D:\\work\\demo', 'sandbox:policy', 'sandbox=workspace-write',
  ]) assert.ok(text.includes(piece), 'missing ' + piece)
  assert.equal(text.includes('BA_COLLAB_ROUTE_V1'), false, '内部指令不得显示在卡片里')
  assert.equal(text.includes('插件内部上下文'), false)

  const nodes = []
  walk(card, n => nodes.push(n))
  assert.equal(nodes.some(n => n.type === 'button'), false)
  assert.equal(nodes.some(n => n.props && (n.props.onClick || n.props.onChange || n.props.onSubmit)), false)
  const details = nodes.filter(n => n.type === 'details')
  assert.equal(details.length, 1)
  assert.equal(Object.prototype.hasOwnProperty.call(details[0].props || {}, 'open'), false, '其他上下文默认折叠，仍可展开')
  assert.match(textOf(details[0]), /sandbox:policy/)
})

test('showPlan=false 时不展示分工，失败时显示错误但仍不泄漏原始路由指令', () => {
  const rec = record({ level: 'L2', roleName: '编排模型', target: 'orgp/pro', showPlan: false, plan: [{ role: '不应显示的角色', task: '不应显示的任务', needs: '' }], worker: 'workp/flash', progressPath: null, switched: true })
  const text = textOf(cardFor(rec))
  assert.equal(text.includes('建议分工'), false)
  assert.equal(text.includes('不应显示的角色'), false)
  assert.equal(text.includes('不应显示的任务'), false)
  assert.ok(text.includes('子 Agent 建议工作模型：workp/flash'))
  assert.ok(text.includes('与当前模型相同') === false)

  const failed = record({ status: 'failed', level: null, target: null, error: '评审模型返回空文本', mode: 'auto', plan: [] })
  const failText = textOf(cardFor(failed))
  for (const piece of ['评审未完成：沿用当前模型', '评审未完成', 'main/model', '原因：评审模型返回空文本', 'fail-open']) {
    assert.ok(failText.includes(piece), 'missing ' + piece)
  }
  assert.equal(failText.includes('BA_COLLAB_ROUTE_V1'), false)

  const noResidual = client.exports.__test.ReviewResultCard({
    node: { data: { record: record({ level: 'L0', target: null }), residual: [] } },
  })
  const noResNodes = []
  walk(noResidual, n => noResNodes.push(n))
  assert.equal(noResNodes.some(n => n.type === 'details'), false)
  assert.equal(client.exports.__test.ReviewResultCard({ node: { data: null } }), null)
  assert.equal(client.exports.__test.ReviewResultCard(null), null)
})

test('客户端 apply 注册 uiConversation 事件定义和 chat node 渲染器，并保留清理句柄', () => {
  const def = api.reviewConversationDefinition
  const events = []
  const slotRegistrations = []
  const disposers = []
  const ctx = {
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    configForms: {
      get(namespace) { assert.equal(namespace, NS); return {} },
      whileServed(namespaces, fn) { assert.deepEqual(Array.from(namespaces), [NS]); return fn() },
    },
    uiConversation: {
      events: {
        register(definition) { events.push(definition); return () => {} },
      },
    },
    slots: {
      inject(name, fn) { return fn() },
      register(descriptor, component) {
        slotRegistrations.push({ descriptor, component })
        return () => {}
      },
    },
    sidebarRightTabs: {
      register(descriptor) { assert.equal(descriptor.id, NS); return () => {} },
    },
  }
  client.exports.apply(ctx)
  assert.equal(client.exports.inject.includes('uiConversation'), true)
  assert.equal(events.length, 1)
  assert.equal(events[0], def)
  const chatNode = slotRegistrations.find(s => s.descriptor.name === 'conversation.chat.node')
  assert.ok(chatNode, 'chat node renderer must be registered')
  assert.equal(chatNode.descriptor.key, REVIEW_KIND)
  assert.equal(chatNode.component, client.exports.__test.ReviewResultCard)
  assert.ok(disposers.length >= 4)
  for (const dispose of disposers) assert.doesNotThrow(() => dispose())
})

// ───────── 分工面板状态映射（v1.3.1） ─────────

const PROGRESS_TEXT = [
  '# 多 Agent 协作进度',
  '',
  '> 本文件由 dsh-Better-Agents-Collaboration 插件初始化，供主 Agent 与子 Agent 共享进度与产物索引。',
  '',
  '- 会话 ID：other-session',
  '- 创建时间：2026-12-16T00:00:00.000Z',
  '- 主编排模型：orgp/orchestrator-model',
  '- 建议子 Agent 工作模型：workp/worker-model',
  '- 任务摘要：测试任务',
  '',
  '## 一、分工表',
  '',
  '| # | 角色 | 子任务 | 状态 |',
  '|---|------|--------|------|',
  '| 1 | 架构师 | 设计模块 | 已完成 |',
  '| 2 | 验收者 | 跑回归 | 进行中 |',
  '',
  '## 二、产物索引',
  '',
  '| 产物 | 路径 | 负责角色 | 状态 |',
  '|------|------|----------|------|',
  '| 设计文档 | docs/design.md | 架构师 | 已完成 |',
  '',
  '## 三、进度区（追加记录）',
  '',
  '- 架构师：设计完成',
].join('\n')

test('分工表状态：无派发证据（模型未记录）→「未开始」，运行中→蓝色，已完成→绿色，未分派→待分派', () => {
  const t = api.defaultCopy
  const assignedEmpty = api.rowStatus({ agents: [], status: '', assigned: true, unassigned: false }, t)
  assert.equal(assignedEmpty.text, '未开始')
  assert.equal(assignedEmpty.tone, 'neutral')
  const assignedPending = api.rowStatus({ agents: [], status: '⏳ 待开始', assigned: true }, t)
  assert.equal(assignedPending.text, '未开始')
  assert.equal(assignedPending.tone, 'neutral')
  const brandClaim = api.rowStatus({ agents: [], status: '进行中', assigned: true }, t)
  assert.equal(brandClaim.text, '未开始', '文件「进行中」声明无子 Agent 证据支撑时按未开始展示')
  assert.equal(brandClaim.tone, 'neutral')
  const done = api.rowStatus({ agents: [], status: '已完成', assigned: true }, t)
  assert.equal(done.text, '已完成')
  assert.equal(done.tone, 'success')
  const failed = api.rowStatus({ agents: [], status: '阻塞：缺少设计文档', assigned: true }, t)
  assert.equal(failed.tone, 'danger')
  const unassignedRow = api.rowStatus({ agents: [], status: '', assigned: false }, t)
  assert.equal(unassignedRow.text, '待分派')
  assert.equal(unassignedRow.tone, 'neutral')
  const withAgent = api.rowStatus({ agents: [{ running: true }], status: '', assigned: true }, t)
  assert.equal(withAgent.text, '运行中')
  assert.equal(withAgent.tone, 'brand')
})

test('boardPlan：当前分工行带 assigned；跨会话以 task.plan 为准不合并文件状态，同会话以文件分工表为准', () => {
  const task = { kind: 'task', id: 'r1', status: 'ok', level: 'L2', advice: false, plan: [{ role: '架构师', task: '设计模块' }, { role: '验收者', task: '跑回归' }], childIds: [] }
  const cross = api.parseProgress(PROGRESS_TEXT)
  const rowsCross = api.boardPlan(task, cross, 'current-session', [])
  assert.equal(rowsCross.length, 2)
  assert.equal(rowsCross[0].assigned, true)
  assert.equal(rowsCross[0].status, '', '跨会话不合并文件状态')
  assert.equal(rowsCross[1].status, '')
  const stCross = api.rowStatus(rowsCross[0], api.defaultCopy)
  assert.equal(stCross.text, '未开始')
  assert.equal(stCross.tone, 'neutral')

  const same = api.parseProgress(PROGRESS_TEXT.replace('other-session', 'current-session'))
  const rowsSame = api.boardPlan(task, same, 'current-session', [])
  assert.equal(rowsSame.length, 2)
  assert.equal(rowsSame[0].assigned, true, '同会话文件分工表行仍带 assigned 标志')
  assert.equal(rowsSame[0].status, '已完成')
  assert.equal(rowsSame[1].status, '进行中')
  const stSame = api.rowStatus(rowsSame[0], api.defaultCopy)
  assert.equal(stSame.text, '已完成')
  assert.equal(stSame.tone, 'success')

  // 没有本轮任务投影（未评审 / 投影未到）时，不回退到共享进度文件里的历史分工表。
  const fileRows = api.boardPlan(null, same, 'current-session', [])
  assert.equal(fileRows.length, 0, '无本轮任务投影时不展示历史文件分工表')
  assert.match(api.planEmptyNote(null), /还没有进行评审/)
})

test('boardPlan：同会话文件分工表非空时以文件为准（主编排改名重排后行来自文件、assigned 保持）', () => {
  const task = {
    kind: 'task',
    status: 'ok',
    level: 'L2',
    advice: false,
    plan: [
      { role: '架构师', task: '设计模块' },
      { role: '验收者', task: '跑回归' },
    ],
    childIds: ['sub-1', 'sub-2'],
  }
  // 主编排调整后的分工：角色改名重排；被派发子 Agent 的标签与文件分工表一致，与路由记录 task.plan 不一致。
  const adjustedText = [
    '# 多 Agent 协作进度',
    '',
    '- 会话 ID：current-session',
    '',
    '## 一、分工表',
    '',
    '| # | 角色 | 子任务 | 状态 |',
    '|---|------|--------|------|',
    '| 1 | 面板显示修复员 | 修复面板分工表数据源并隐藏产物索引与进度区 | 已完成 |',
    '| 2 | 回归测试员 | 执行全量回归 | 进行中 |',
  ].join('\n')
  const parsed = api.parseProgress(adjustedText)
  const agents = [
    { id: 'sub-1', depth: 0, label: '[分工1] 面板显示修复员', name: 'panel-display-fix', usage: { kind: 'agent', models: [{ model: 'workp/flash', total: 100 }], end: 'completed' }, running: false, external: false, known: true, createdAt: 1 },
    { id: 'sub-2', depth: 0, label: '[分工2] 回归测试员', name: 'regression-tester', usage: { kind: 'agent', models: [], end: '' }, running: true, external: false, known: true, createdAt: 2 },
  ]
  const rows = api.boardPlan(task, parsed, 'current-session', agents)
  assert.equal(rows.length, 2)
  // 行以文件分工表为准：角色来自文件（含主编排改过的角色名），状态随文件行携带。
  assert.equal(rows[0].role, '面板显示修复员')
  assert.equal(rows[0].status, '已完成')
  assert.equal(rows[1].role, '回归测试员')
  assert.equal(rows[1].status, '进行中')
  assert.equal(rows[0].assigned, true, 'task 存在时行仍带 assigned 标志')
  assert.equal(rows[1].assigned, true)
  // roleIndex 基于文件分工表匹配被派发子 Agent，消除「未关联/未分发」误报。
  assert.deepEqual(Array.from(rows[0].agents, a => a.id), ['sub-1'])
  assert.deepEqual(Array.from(rows[1].agents, a => a.id), ['sub-2'])
  assert.equal(rows.some(r => r.unassigned), false)
  const st0 = api.rowStatus(rows[0], api.defaultCopy)
  assert.equal(st0.text, '已完成')
  assert.equal(st0.tone, 'success')
  const st1 = api.rowStatus(rows[1], api.defaultCopy)
  assert.equal(st1.text, '运行中')
  assert.equal(st1.tone, 'brand')
})

test('boardPlan：同会话文件分工表为空时回落 task.plan，跨会话仍以 task.plan 为准', () => {
  const task = {
    kind: 'task',
    status: 'ok',
    level: 'L2',
    advice: false,
    plan: [{ role: '架构师', task: '设计模块' }],
    childIds: [],
  }
  const emptyPlanText = [
    '# 多 Agent 协作进度',
    '',
    '- 会话 ID：current-session',
    '',
    '## 一、分工表',
    '',
    '（待主 Agent 补充）',
  ].join('\n')
  const parsedEmpty = api.parseProgress(emptyPlanText)
  assert.equal(parsedEmpty.plan.length, 0)
  const rowsEmpty = api.boardPlan(task, parsedEmpty, 'current-session', [])
  assert.equal(rowsEmpty.length, 1)
  assert.equal(rowsEmpty[0].role, '架构师', '文件分工表为空时回落路由记录 task.plan')
  assert.equal(rowsEmpty[0].status, '')
  assert.equal(rowsEmpty[0].assigned, true)

  const cross = api.parseProgress(PROGRESS_TEXT)
  const rowsCross = api.boardPlan(task, cross, 'current-session', [])
  assert.equal(rowsCross.length, 1)
  assert.equal(rowsCross[0].role, '架构师', '跨会话仍以 task.plan 为准，不受文件影响')
  assert.equal(rowsCross[0].status, '')
  assert.equal(rowsCross[0].assigned, true)
})

test('boardPlan：新一轮为 L1/L0/评审失败/目标不可用/仅建议时不回显上一轮 L2 的分工表（按当前回合展示）', () => {
  const sameFile = api.parseProgress(PROGRESS_TEXT.replace('other-session', 'current-session'))
  const l1Task = { kind: 'task', id: 'r2', status: 'ok', level: 'L1', advice: false, plan: [], childIds: [] }
  assert.equal(api.boardPlan(l1Task, sameFile, 'current-session', []).length, 0, 'L1 新一轮不得显示上一轮 L2 留在进度文件里的分工表')
  assert.match(api.planEmptyNote(l1Task), /L1/)
  assert.match(api.planEmptyNote(l1Task), /未进行评审分工/)

  const l0Task = { kind: 'task', id: 'r3', status: 'ok', level: 'L0', advice: false, plan: [], childIds: [] }
  assert.equal(api.boardPlan(l0Task, sameFile, 'current-session', []).length, 0)
  assert.match(api.planEmptyNote(l0Task), /L0/)

  const failedTask = { kind: 'task', id: 'r4', status: 'failed', level: '', advice: false, plan: [], childIds: [] }
  assert.equal(api.boardPlan(failedTask, sameFile, 'current-session', []).length, 0)
  assert.match(api.planEmptyNote(failedTask), /评审未完成/)

  const noTarget = { kind: 'task', id: 'r5', status: 'no-target', level: 'L2', advice: false, plan: [{ role: '架构师', task: '设计模块' }], childIds: [] }
  assert.equal(api.boardPlan(noTarget, sameFile, 'current-session', []).length, 0, '目标不可用未真正分派，不展示分工表')
  assert.match(api.planEmptyNote(noTarget), /目标模型不可用/)

  const advice = { kind: 'task', id: 'r6', status: 'ok', level: 'L2', advice: true, plan: [{ role: '架构师', task: '设计模块' }], childIds: [] }
  assert.equal(api.boardPlan(advice, sameFile, 'current-session', []).length, 0, '仅建议模式未启多 Agent，即使带建议分工也不展示历史文件分工表')
  assert.match(api.planEmptyNote(advice), /仅提供协作建议/)

  // 同一文件回到真正的 L2 新一轮（路由记录带计划）仍正常展示当前计划，而不是被隐藏。
  const l2Task = { kind: 'task', id: 'r7', status: 'ok', level: 'L2', advice: false, plan: [{ role: '架构师', task: '设计模块' }], childIds: [] }
  const rowsL2 = api.boardPlan(l2Task, sameFile, 'current-session', [])
  assert.equal(rowsL2.length, 2, '同会话 L2 新一轮且文件分工表非空时仍以文件为准')
  assert.equal(rowsL2[0].assigned, true)
})

// ───────── 刷新反馈节奏（v1.3.2） ─────────

test('刷新反馈：文案与节奏常量（刷新中至少 0.8s，随后刷新完毕至少 1.2s）', () => {
  const t = api.defaultCopy
  assert.equal(t('refreshing'), '刷新中…')
  assert.equal(t('refreshDone'), '刷新完毕')
  assert.equal(t('notStarted'), '未开始')
  const c = api.constants
  assert.ok(c.REFRESH_MIN_BUSY_MS >= 800, '「刷新中…」最短可见时长应 ≥ 0.8s，避免一闪而过')
  assert.ok(c.REFRESH_DONE_MS >= 1200, '「刷新完毕」停留时长应 ≥ 1.2s，保证可感知')
})

// ───────── 刷新状态机（v1.3.4） ─────────

test('刷新状态机：busy→done→idle 全链路、防重入、无起点 finish 自愈、dispose 停止', async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const calls = []
  const m = api.createRefreshMachine((p) => calls.push(p), { minBusyMs: 5, doneMs: 5 })
  assert.equal(m.box.current, 'idle')
  assert.equal(m.start(), true)
  assert.equal(m.box.current, 'busy')
  assert.equal(m.start(), false, 'busy 期间重复 start 被拒绝（防重入）')
  m.finish()
  assert.equal(m.box.current, 'busy', '最短展示期内仍为 busy')
  await sleep(10)
  assert.equal(m.box.current, 'done')
  await sleep(10)
  assert.equal(m.box.current, 'idle')
  assert.deepEqual(calls, ['busy', 'done', 'idle'])
  // 卡死回归：任何路径误置 busy（无手动起点）时 finish 必须无条件回落 idle——
  // v1.3.2/v1.3.3 的缺陷正是「初始加载置 busy 后读取回调拿旧 phase 提前返回，永不收尾」。
  const m2 = api.createRefreshMachine((p) => calls.push(p), { minBusyMs: 5000, doneMs: 5000 })
  m2.box.current = 'busy' // 模拟初始加载误置 busy（旧缺陷路径）
  m2.finish()
  assert.equal(m2.box.current, 'idle', '无手动起点的 finish 必须强制回落 idle')
  // dispose 后未决计时器被清理，状态不再变化（防卸载后回调落地）。
  const m3 = api.createRefreshMachine((p) => calls.push(p), { minBusyMs: 20, doneMs: 20 })
  m3.start()
  m3.finish()
  m3.dispose()
  await sleep(60)
  assert.equal(m3.box.current, 'busy', 'dispose 后计时器不落地，状态不再变化')
})

// ───────── 会话隔离进度路径与子 Agent 思考等级设置 ─────────

test('会话进度模板按 sessionId 展开，不同会话路径不同；空会话和固定路径保持兼容', () => {
  const tpl = '.agent-team/sessions/{sessionId}/PROGRESS.md'
  assert.equal(api.expandProgressFile(tpl, 's-one'), '.agent-team/sessions/s-one/PROGRESS.md')
  assert.equal(api.expandProgressFile(tpl, 's-two'), '.agent-team/sessions/s-two/PROGRESS.md')
  assert.notEqual(api.expandProgressFile(tpl, 's-one'), api.expandProgressFile(tpl, 's-two'))
  assert.equal(api.expandProgressFile(tpl, 's/1 a?'), '.agent-team/sessions/s%2F1%20a%3F/PROGRESS.md')
  assert.equal(api.expandProgressFile(tpl, ''), tpl, '空 sid 不产生共享或越界路径')
  assert.equal(api.expandProgressFile('.agent-team/custom.md', 's-one'), '.agent-team/custom.md', '固定兼容路径不展开')
  assert.ok(api.constants.PROGRESS_FALLBACK.indexOf('{sessionId}') >= 0, '默认模板必须按会话隔离')
})

function makeSettingsHarness(cat, rawConfig, options = {}) {
  const states = [cat]
  let cursor = 0
  let saved = null
  const calls = []
  const hooks = {
    useState(initial) {
      const i = cursor++
      if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial
      return [states[i], (next) => { states[i] = typeof next === 'function' ? next(states[i]) : next }]
    },
    useEffect() {},
    useMemo(fn) { return fn() },
  }
  const hooked = loadClient(hooks)
  const snapshot = { status: 'ready', writable: options.writable !== false, value: rawConfig }
  function render() {
    cursor = 0
    return hooked.api.SettingsSection({
      useConfigForm(selector) { return selector(snapshot) },
      pluginCtx: { remote: { models: { catalog: async () => ({ value: { groups: cat.groups || [] } }) } } },
      saveChanges: async (patch) => {
        saved = patch
        calls.push(patch)
        if (typeof options.save === 'function') return options.save(patch)
        return { ok: true }
      },
    })
  }
  function rows(root) {
    const cards = root.children.filter((n) => n && n.type === 'div' && Array.isArray(n.children) && n.children.some((c) => c && c.type === 'div' && Array.isArray(c.children) && c.children.includes('模型分工')))
    assert.equal(cards.length, 1, '应只有一张「模型分工」卡')
    return cards[0].children.filter((c) => c && c.props && typeof c.props.title === 'string')
  }
  return { render, rows, saved: () => saved, calls, hooked, snapshot }
}

function collectButtons(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (node.type === 'button') out.push(node)
  if (Array.isArray(node.children)) for (const child of node.children) collectButtons(child, out)
  return out
}

function collectSwitches(hooked, node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const child of node) collectSwitches(hooked, child, out); return out }
  if (node.type === hooked.api.Switch) out.push(node)
  if (Array.isArray(node.children)) for (const child of node.children) collectSwitches(hooked, child, out)
  // Row 是函数组件，假 React 不展开它；开关等控件位于 Row 元素的 props.control 中。
  if (node.props && node.props.control) collectSwitches(hooked, node.props.control, out)
  return out
}

function buttonByText(root, text) {
  return collectButtons(root).find((b) => textOf(b).includes(text))
}

function statusNode(root) {
  let found = null
  walk(root, (n) => { if (n.props && n.props.role === 'status') found = n })
  return found
}

function rowByTitle(root, title) {
  let found = null
  walk(root, (n) => {
    if (n.props && n.props.title === title && n.props.control && typeof n.props.desc === 'string') found = n
  })
  return found
}

function cardRows(root, title) {
  const card = root.children.find((c) => c && Array.isArray(c.children) && c.children.some((x) => x && Array.isArray(x.children) && x.children.includes(title)))
  assert.ok(card, '应存在「' + title + '」卡')
  return card.children.filter((c) => c && c.props && typeof c.props.title === 'string')
}

function makeSwitchHarness() {
  const states = []
  let cursor = 0
  const hooks = {
    useState(initial) {
      const i = cursor++
      if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial
      return [states[i], (next) => { states[i] = typeof next === 'function' ? next(states[i]) : next }]
    },
  }
  const hooked = loadClient(hooks)
  function render(props) {
    cursor = 0
    return hooked.api.Switch(props)
  }
  return { render }
}

function settingsCatalog() {
  return { status: 'ready', groups: [
    { id: 'revp', name: 'Review Provider', models: [
      { id: 'review-main', name: 'Review Main' },
      { id: 'review-next', name: 'Review Next' },
    ] },
    { id: 'orgp', name: 'Orchestrator Provider', models: [
      { id: 'orch-main', name: 'Orch Main' },
      { id: 'orch-next', name: 'Orch Next' },
    ] },
    { id: 'prov', name: 'Worker Provider', models: [
      { id: 'dyn', name: 'Dynamic', reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }] } },
      { id: 'plain', name: 'Plain' },
    ] },
  ] }
}

function settingsConfig(extra = {}) {
  return {
    enabled: true,
    mode: 'auto',
    reviewProvider: 'revp', reviewModel: 'review-main',
    orchestratorProvider: 'orgp', orchestratorModel: 'orch-main',
    workerProvider: 'prov', workerModel: 'dyn', workerReasoningEffort: '',
    verbose: true, autoLog: true, resumeRoute: true,
    maxSubagents: 4, reviewTimeoutMs: 45000, minReviewChars: 4,
    skipPatterns: '',
    ...extra,
  }
}

function settle() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

// 通过真实的 apply() 取得客户端闭包里的 saveChanges，仅注入假的 form.set；不接触真实配置。
function makeSaveChangesFace(handler) {
  const registrations = []
  const ctx = {
    effect(fn) { return fn() },
    configForms: {
      get(namespace) {
        assert.equal(namespace, NS)
        return { set(key, value) { return handler(key, value) } }
      },
      whileServed(namespaces, fn) { assert.deepEqual(Array.from(namespaces), [NS]); return fn() },
    },
    uiConversation: { events: { register() { return () => {} } } },
    slots: {
      inject(name, fn) { return fn() },
      register(descriptor, component) { registrations.push({ descriptor, component }); return () => {} },
    },
    sidebarRightTabs: { register() { return () => {} } },
  }
  client.exports.apply(ctx)
  const section = registrations.find((r) => r.descriptor.name === 'settings.section' && r.descriptor.id === NS)
  assert.ok(section, '应注册设置节')
  return section.descriptor.inject()
}

test('模型目录保留 reasoning 能力：只信真实声明，三态不制造默认等级', () => {
  const catalog = { status: 'ready', groups: [{ id: 'prov', name: 'Provider', models: [
    { id: 'dyn', name: 'Dynamic', reasoning: { efforts: [{ id: 'low', name: '低', description: '低档' }, { id: 'high', name: '高' }, 'high'] } },
    { id: 'plain', name: 'Plain' },
    { id: 'odd', name: 'Odd', reasoning: { efforts: 'bad' } },
  ] }] }
  const flat = api.flattenModels(catalog.groups)
  assert.ok(flat[0].reasoning, 'flattenModels 不得丢弃 reasoning')
  assert.deepEqual(plain(flat.map((m) => m.value)), ['prov :: dyn', 'prov :: plain', 'prov :: odd'])
  assert.deepEqual(plain(api.workerReasoningOptions(catalog, 'prov :: dyn')), [
    { id: 'low', name: '低', description: '低档' }, { id: 'high', name: '高', description: '' },
  ])
  assert.equal(api.workerReasoningState(catalog, 'prov :: dyn').status, 'supported')
  const unsupported = api.workerReasoningState(catalog, 'prov :: plain')
  assert.equal(unsupported.status, 'unsupported')
  assert.deepEqual(plain(unsupported.options), [])
  assert.match(unsupported.reason, /明确不支持/)
  assert.equal(api.workerReasoningState(catalog, 'prov :: odd').status, 'unknown')
  assert.equal(api.workerReasoningState(catalog, 'prov :: missing').status, 'unknown', '显式模型不在目录中也是未知，不能套用其他模型的等级')
  for (const [label, cat] of [
    ['null', null], ['loading', { status: 'loading', groups: [] }], ['error', { status: 'error', groups: [] }],
    ['未就绪', { status: 'idle', groups: [] }], ['缺少 groups', { status: 'ready' }],
    ['目录找不到', { status: 'ready', groups: [] }],
  ]) {
    const state = api.workerReasoningState(cat, 'prov :: plain')
    assert.equal(state.status, 'unknown', label + ' 应为 unknown')
    assert.deepEqual(plain(state.options), [], label + ' 不得给出自造等级')
    assert.ok(state.reason.length > 0, label + ' 应解释不可用原因')
  }
  assert.deepEqual(plain(api.workerReasoningOptions(null, '').map((e) => e.id)), [])
  const autoCatalog = { status: 'ready', groups: [{ id: 'workp', name: 'Work', models: [
    { id: 'orch-pro', name: 'Orchestrator Pro' },
    { id: 'worker-flash', name: 'Worker Flash', reasoning: { efforts: [{ id: 'minimal', name: '极简' }] } },
  ] }] }
  const auto = api.workerReasoningState(autoCatalog, '')
  assert.equal(auto.status, 'supported', '自动识别按与 Host 相同规则解析出轻量工作模型')
  assert.deepEqual(plain(auto.options.map((e) => e.id)), ['minimal'], '只能保留该模型声明的真实 id')
  assert.equal(api.workerReasoningState({ status: 'ready', groups: [{ id: 'p', models: [{ id: 'only-pro', name: 'Only Pro' }] }] }, '').status, 'unknown')
})

test('workerReasoningEffort：草稿默认空、只提交变化、trim 后校验；未知或不支持等级不能保存/生效', () => {
  const base = api.toDraft({ workerProvider: 'prov', workerModel: 'dyn', workerReasoningEffort: '' })
  assert.equal(base.workerReasoningEffort, '')
  assert.equal(api.toDraft({ workerReasoningEffort: ' high ' }).workerReasoningEffort, 'high')
  assert.deepEqual(plain(api.buildPatch(base, base)), {}, '未修改不应提交思考等级')
  const chosen = Object.assign({}, base, { workerReasoningEffort: 'high' })
  assert.deepEqual(plain(api.buildPatch(chosen, base)), { workerReasoningEffort: 'high' })
  const cleared = Object.assign({}, base, { workerReasoningEffort: '' })
  assert.deepEqual(plain(api.buildPatch(cleared, chosen)), { workerReasoningEffort: '' }, '选回默认项提交空字符串')
  const catalog = { status: 'ready', groups: [{ id: 'prov', name: 'Provider', models: [
    { id: 'dyn', name: 'Dynamic', reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }] } },
    { id: 'plain', name: 'Plain' },
  ] }] }
  const draft = (effort, worker = 'prov :: dyn') => Object.assign({}, base, { worker, workerReasoningEffort: effort })
  assert.equal(api.validateDraft(draft(''), catalog), '', '空值=跟随模型默认，应可保存')
  assert.equal(api.validateDraft(draft('high'), catalog), '', '目录声明的等级应可保存')
  assert.match(api.validateDraft(draft('max'), catalog), /不可用/, '目录不支持的等级必须拒绝保存')
  assert.match(api.validateDraft(draft('HIGH,'), catalog), /不可用/, '非法字符串必须拒绝保存')
  assert.equal(api.validateDraft(draft(''), null), '', '未知目录仍可保存空值（省略）')
  assert.match(api.validateDraft(draft('high'), null), /不可用/, '未知目录不得保存非空等级')
  assert.match(api.validateDraft(draft('high', 'prov :: plain'), catalog), /不可用/)
  assert.match(api.validateDraft(draft('high', 'prov :: plain'), catalog), /不支持/, '应指出明确不支持的原因')
  for (const cat of [{ status: 'loading', groups: [] }, { status: 'error', groups: [] }]) {
    assert.equal(api.validateDraft(draft(''), cat), '')
    assert.match(api.validateDraft(draft('high'), cat), /不可用/)
  }
})

test('设置页「模型分工」卡：三行模型选择下方紧接子 Agent 思考等级下拉，未知时禁用且不提供自造等级', () => {
  const states = []
  let cursor = 0
  const hooks = {
    useState(initial) {
      const i = cursor++
      if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial
      return [states[i], (next) => { states[i] = typeof next === 'function' ? next(states[i]) : next }]
    },
    useEffect() {},
    useMemo(fn) { return fn() },
  }
  const hooked = loadClient(hooks)
  const value = api.toDraft({ enabled: true, mode: 'auto', workerProvider: 'workp', workerModel: 'worker-model', maxSubagents: 4, reviewTimeoutMs: 45000, minReviewChars: 4 })
  const snapshot = { status: 'ready', writable: true, value }
  const props = {
    useConfigForm(selector) { return selector(snapshot) },
    pluginCtx: { remote: { models: { catalog: async () => ({ value: { groups: [] } }) } } },
    saveChanges: async () => ({ ok: true }),
  }
  cursor = 0
  const root = hooked.api.SettingsSection(props)
  const cards = root.children.filter((n) => n && n.type === 'div' && Array.isArray(n.children) && n.children.some((c) => c && c.type === 'div' && Array.isArray(c.children) && c.children.includes('模型分工')))
  assert.equal(cards.length, 1, '应只有一张「模型分工」卡')
  const rows = cards[0].children.filter((c) => c && c.props && typeof c.props.title === 'string')
  assert.deepEqual(rows.map((r) => r.props.title), ['评审模型', '编排模型', '工作模型', '子 Agent 思考等级'])
  const workerRow = rows[3]
  assert.match(workerRow.props.desc, /L2/)
  assert.match(workerRow.props.desc, /subagent/)
  assert.match(workerRow.props.desc, /不改变 L0\/L1/)
  assert.match(workerRow.props.desc, /未知或不支持时不传 reasoning_effort/)
  assert.match(workerRow.props.desc, /无法确认|正在加载/)
  const select = workerRow.props.control
  assert.equal(select.type, 'select')
  assert.equal(select.props['aria-label'], '子 Agent 思考等级')
  assert.equal(select.props.value, '', '未知时显示空值=不传 reasoning_effort')
  assert.equal(select.props.disabled, true, '模型目录尚未就绪时禁用选择')
  const options = select.children.filter((c) => c && c.type === 'option')
  assert.equal(options.length, 1)
  assert.equal(options[0].props.value, '')
  assert.ok(options[0].children.includes('跟随所选模型默认（不传）'))
})

test('设置页子 Agent 思考等级：仅明确支持时可选真实等级；未知/不支持/旧失效值显示清空并在保存时省略', async () => {
  const supported = { status: 'ready', groups: [{ id: 'workp', name: 'Work', models: [
    { id: 'worker-model', name: 'Worker Model', reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }] } },
  ] }] }
  const config = { enabled: true, mode: 'auto', workerProvider: 'workp', workerModel: 'worker-model', workerReasoningEffort: 'high' }
  const ok = makeSettingsHarness(supported, config)
  let row = ok.rows(ok.render())[3]
  assert.equal(row.props.control.props.disabled, false)
  assert.equal(row.props.control.props.value, 'high')
  assert.deepEqual(plain(row.props.control.children.filter((c) => c.type === 'option').map((o) => o.props.value)), ['', 'low', 'high'], '只展示目录声明的真实等级')
  assert.match(row.props.desc, /只有当前工作模型明确返回可选思考等级时才启用/)
  assert.match(row.props.desc, /未知或不支持时不传 reasoning_effort/)

  const staleButSupported = { status: 'ready', groups: [{ id: 'workp', models: [{ id: 'worker-model', name: 'Worker Model', reasoning: { efforts: [{ id: 'low', name: '低' }] } }] }] }
  const plainCatalog = { status: 'ready', groups: [{ id: 'workp', models: [{ id: 'worker-model', name: 'Worker Model' }] }] }
  for (const [label, cat, pattern, disabled, expectedOptions = ['']] of [
    ['明确非推理', plainCatalog, /明确不支持/, true],
    ['加载中', { status: 'loading', groups: [] }, /正在加载/, true],
    ['目录加载失败', { status: 'error', groups: [] }, /加载失败/, true],
    ['目录找不到模型', { status: 'ready', groups: [] }, /找不到当前工作模型/, true],
    ['受支持但旧值失效', staleButSupported, /已保存的「high」当前不可用/, false, ['', 'low']],
  ]) {
    const h = makeSettingsHarness(cat, config)
    const root = h.render()
    row = h.rows(root)[3]
    const sel = row.props.control
    assert.equal(sel.props.value, '', label + '：旧非空值不得回显为可选值')
    assert.equal(sel.props.disabled, disabled, label + '：禁用状态')
    assert.match(row.props.desc, pattern)
    assert.deepEqual(plain(sel.children.filter((c) => c.type === 'option').map((o) => o.props.value)), expectedOptions, label + '：不提供自造或旧失效 option')
    const save = collectButtons(root).find((b) => b.children.filter((c) => typeof c === 'string').join('').indexOf('保存设置') >= 0)
    assert.ok(save, label + '：应能保存以清空失效旧值')
    assert.equal(save.props.disabled, false, label + '：旧非空值按省略值参与差异计算')
    save.props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(plain(h.saved()), { workerReasoningEffort: '' }, label + '：保存必须回到省略值')
  }
})

test('共享 Switch：受控 button[role=switch] 明确显示开/关且无打勾框；点击、空格/回车、焦点与禁用态', () => {
  const sh = makeSwitchHarness()
  const changes = []
  const props = { checked: true, label: '启用多Agent协作增强', onChange: (v) => changes.push(v) }
  let node = sh.render(props)
  assert.equal(node.type, 'button')
  assert.equal(node.props.type, 'button')
  assert.equal(node.props.role, 'switch')
  assert.equal(node.props['aria-checked'], true)
  assert.equal(node.props['aria-label'], '启用多Agent协作增强')
  assert.equal(node.props.disabled, false)
  assert.equal(textOf(node), '开')
  assert.equal(/[✓✔√☑]/.test(textOf(node)), false, '开关不使用任何打勾图形')
  assert.equal(node.children.length, 2, '两个 aria-hidden 内层 span：色块 + 文字')
  assert.ok(node.children.every((c) => c.type === 'span' && c.props['aria-hidden'] === true))
  assert.match(node.props.style.background, /var\(--dsw-alias-brand-primary/)
  assert.equal(node.props.style.color, '#fff')
  assert.equal(node.props.style.cursor, 'pointer')
  let inputs = []
  walk(node, (n) => { if (n.type === 'input') inputs.push(n) })
  assert.equal(inputs.length, 0, '自制开关不渲染原生 checkbox')

  let prevented = 0
  node.props.onClick({ preventDefault() { prevented++ } })
  assert.deepEqual(changes, [false], '点击开→发 onChange(false)')
  assert.equal(prevented, 1)

  let off = sh.render({ checked: false, label: '自动写共享进度文件', onChange: (v) => changes.push(v) })
  assert.equal(off.props['aria-checked'], false)
  assert.equal(textOf(off), '关')
  assert.equal(off.props.style.background, 'transparent')
  assert.equal(off.props.style.borderColor, undefined)

  for (const key of ['Enter', ' ', 'Spacebar', 'Space']) {
    changes.length = 0
    prevented = 0
    off.props.onKeyDown({ key, preventDefault() { prevented++ } })
    assert.deepEqual(changes, [true], key + ' 关→发 onChange(true)')
    assert.equal(prevented, 1, key + ' 阻止页面滚动/默认行为')
  }
  changes.length = 0
  prevented = 0
  off.props.onKeyDown({ key: 'a', preventDefault() { prevented++ } })
  assert.deepEqual(changes, [], '其他按键不切换')
  assert.equal(prevented, 0)
  off.props.onKeyDown({ key: 'Enter', repeat: true, preventDefault() { prevented++ } })
  assert.deepEqual(changes, [], '按住重复事件不重复切换')
  assert.equal(prevented, 1)

  off.props.onFocus()
  let focused = sh.render({ checked: false, label: '自动写共享进度文件', onChange: (v) => changes.push(v) })
  assert.equal(focused.props.style.outline, '2px solid var(--dsw-alias-brand-primary, #4d6bfe)')
  assert.equal(focused.props.style.outlineOffset, 2)
  focused.props.onBlur()
  let blurred = sh.render({ checked: false, label: '自动写共享进度文件', onChange: (v) => changes.push(v) })
  assert.equal(blurred.props.style.outline, 'none')

  changes.length = 0
  const disabled = sh.render({ checked: true, label: '禁用开关', disabled: true, onChange: (v) => changes.push(v) })
  assert.equal(disabled.props.disabled, true)
  assert.equal(disabled.props.style.opacity, 0.45)
  assert.equal(disabled.props.style.cursor, 'not-allowed')
  disabled.props.onClick({ preventDefault() {} })
  disabled.props.onKeyDown({ key: 'Enter', preventDefault() {} })
  assert.deepEqual(changes, [], '禁用/保存中不得触发 onChange')
})

test('实验记录字段：toDraft 默认 false、仅 true 开启；buildPatch 只在布尔值变化时输出且无路径字段', () => {
  assert.equal(api.toDraft({}).experimentRecord, false)
  for (const value of [undefined, null, false, 0, 'true', 1, {}]) {
    assert.equal(api.toDraft({ experimentRecord: value }).experimentRecord, false, '非 true 一律按关闭：' + String(value))
  }
  assert.equal(api.toDraft({ experimentRecord: true }).experimentRecord, true)
  assert.equal(api.toDraft(settingsConfig({ experimentRecord: true })).experimentRecord, true)

  const off = api.toDraft(settingsConfig())
  const on = Object.assign({}, off, { experimentRecord: true })
  assert.deepEqual(plain(api.buildPatch(off, off)), {}, '未变化不提交')
  assert.deepEqual(plain(api.buildPatch(on, off)), { experimentRecord: true }, '关→开只提交一个布尔字段')
  assert.deepEqual(plain(api.buildPatch(off, on)), { experimentRecord: false }, '开→关只提交一个布尔字段')
  assert.deepEqual(Object.keys(api.buildPatch(on, off)), ['experimentRecord'])
  assert.equal(Object.keys(api.buildPatch(on, off)).some((k) => /Path|path|File|file/.test(k)), false, '不新增路径字段')
})

test('设置页五个行为开关全部复用共享 Switch；实验记录与共享进度各独立草稿，重置/保存语义正确', async () => {
  const cat = settingsCatalog()
  let h = makeSettingsHarness(cat, settingsConfig())
  let root = h.render()
  const labels = ['启用多Agent协作增强', '对话中显示完整评审结论', '自动写共享进度文件', '实验记录（独立文件）', '断点续接恢复']
  let switches = collectSwitches(h.hooked, root)
  assert.equal(switches.length, 5, '原 4 个 checkbox + 新增实验记录，共 5 个 Switch')
  assert.deepEqual(switches.map((s) => s.props.label), labels)
  assert.ok(switches.every((s) => s.type === h.hooked.api.Switch), '全部复用同一个 Switch 组件')
  assert.ok(switches.every((s) => typeof s.props.onChange === 'function'))
  const checkboxes = []
  walk(root, (n) => { if (n.type === 'input' && n.props.type === 'checkbox') checkboxes.push(n) })
  assert.equal(checkboxes.length, 0, '页面不再有原生 checkbox')

  const behaviorRows = cardRows(root, '行为选项')
  assert.deepEqual(behaviorRows.map((r) => r.props.title), [
    '对话中显示完整评审结论', '自动写共享进度文件', '实验记录（独立文件）', '断点续接恢复',
    '最大并行子 Agent 数', '评审超时（毫秒）', '最小评审字数', '会话进度文件路径',
  ])
  const expRow = rowByTitle(root, '实验记录（独立文件）')
  assert.equal(expRow.props.control.type, h.hooked.api.Switch, '实验记录行使用共享 Switch')
  for (const token of ['EXPERIMENT-LOG.md', '.agent-team/', 'lead', '不会删除', '不占上下文', '同一工作区']) {
    assert.ok(expRow.props.desc.includes(token), '实验记录说明应含：' + token)
  }
  assert.deepEqual(
    behaviorRows.filter((r) => r.props.control && r.props.control.type === 'input' && r.props.control.props.type === 'text').map((r) => r.props.title),
    ['会话进度文件路径'],
    '行为选项里唯一的文本输入仍是会话进度文件路径，实验记录没有路径输入'
  )
  assert.deepEqual(
    behaviorRows.filter((r) => r.props.control && r.props.control.type === 'input').map((r) => r.props.control.props.type),
    ['number', 'number', 'number', 'text'],
    '数值行保持数字输入，实验记录行没有 input'
  )
  const expSwitch = switches.find((s) => s.props.label === '实验记录（独立文件）')
  assert.equal(expSwitch.props.checked, false, '旧配置未设置时实验记录默认关闭')

  // 仅切换开关 → 只有草稿变化，未保存前不会调用 saveChanges。
  expSwitch.props.onChange(true)
  root = h.render()
  switches = collectSwitches(h.hooked, root)
  assert.equal(switches.find((s) => s.props.label === '实验记录（独立文件）').props.checked, true)
  assert.equal(h.snapshot.value.experimentRecord, undefined, '配置值未被界面改动')
  assert.equal(h.calls.length, 0, '切换只改草稿，不自动保存')
  let save = buttonByText(root, '保存设置（1 处修改）')
  assert.ok(save)
  assert.equal(save.props.disabled, false)

  // 重置 → 回到关闭，按钮回到禁用显示。
  buttonByText(root, '重置未保存的修改').props.onClick()
  root = h.render()
  assert.equal(collectSwitches(h.hooked, root).find((s) => s.props.label === '实验记录（独立文件）').props.checked, false)
  save = buttonByText(root, '保存设置')
  assert.equal(textOf(save), '保存设置')
  assert.equal(save.props.disabled, true)
  assert.equal(statusNode(root), null)
  assert.equal(h.calls.length, 0)

  // 再打开并保存 → 只提交 { experimentRecord: true }，成功提示按字段标签。
  collectSwitches(h.hooked, root).find((s) => s.props.label === '实验记录（独立文件）').props.onChange(true)
  root = h.render()
  save = buttonByText(root, '保存设置（1 处修改）')
  save.props.onClick()
  assert.equal(h.calls.length, 0, '保存先进入 busy，异步写配置')
  await settle()
  assert.equal(h.calls.length, 1)
  assert.deepEqual(plain(h.saved()), { experimentRecord: true })
  root = h.render()
  assert.ok(textOf(statusNode(root)).startsWith('已保存 1 处修改：实验记录（独立文件）。'))
  assert.equal(textOf(statusNode(root)).includes('项'), false)

  // 五个开关逐一验证 开→关 只提交各自一个布尔字段，且都按 1 处提示。
  const fields = [
    ['启用多Agent协作增强', 'enabled'],
    ['对话中显示完整评审结论', 'verbose'],
    ['自动写共享进度文件', 'autoLog'],
    ['实验记录（独立文件）', 'experimentRecord'],
    ['断点续接恢复', 'resumeRoute'],
  ]
  for (const [label, field] of fields) {
    const hh = makeSettingsHarness(cat, settingsConfig({ experimentRecord: true }))
    let r = hh.render()
    let sw = collectSwitches(hh.hooked, r).find((s) => s.props.label === label)
    assert.equal(sw.props.checked, true, label + ' 基线应为开')
    sw.props.onChange(false)
    r = hh.render()
    assert.equal(collectSwitches(hh.hooked, r).find((s) => s.props.label === label).props.checked, false, label + ' 关（草稿）')
    const sb = buttonByText(r, '保存设置（1 处修改）')
    assert.ok(sb, label + ' 应计 1 处修改')
    assert.equal(sb.props.disabled, false)
    assert.equal(hh.calls.length, 0)
    sb.props.onClick()
    await settle()
    assert.deepEqual(plain(hh.saved()), { [field]: false }, label + ' 只提交一个布尔字段')
    r = hh.render()
    assert.ok(textOf(statusNode(r)).startsWith('已保存 1 处修改：' + label + '。'), label + ' 成功提示含字段标签')
  }
})

test('修改处数：成对模型字段只算一处，改回原值/重置归零禁用，成功提示按实际变更字段', async () => {
  const cat = settingsCatalog()

  // 只改评审模型：provider + model 成对提交，但只算一处。
  let h = makeSettingsHarness(cat, settingsConfig())
  let root = h.render()
  assert.equal(textOf(buttonByText(root, '保存设置')), '保存设置')
  assert.equal(buttonByText(root, '保存设置').props.disabled, true, '无改动时禁用保存')
  assert.equal(buttonByText(root, '保存设置').props.disabled, true)
  h.rows(root)[0].props.control.props.onChange('revp :: review-next')
  root = h.render()
  let save = buttonByText(root, '保存设置（1 处修改）')
  assert.ok(save, '只改评审模型 = 1 处（虽然 patch 有 provider/model 两个字段）')
  assert.equal(save.props.disabled, false)
  assert.equal(h.calls.length, 0)
  save.props.onClick()
  await settle()
  assert.deepEqual(plain(h.saved()), { reviewProvider: 'revp', reviewModel: 'review-next' })
  root = h.render()
  let statusText = textOf(statusNode(root))
  assert.ok(statusText.startsWith('已保存 1 处修改：评审模型。新设置立即生效'))
  assert.equal(statusText.includes('项'), false)
  assert.equal(buttonByText(root, '保存设置').props.disabled, true)

  // 改回原值 → 归零并禁用。
  h = makeSettingsHarness(cat, settingsConfig())
  root = h.render()
  h.rows(root)[0].props.control.props.onChange('revp :: review-next')
  root = h.render()
  assert.ok(buttonByText(root, '保存设置（1 处修改）'))
  h.rows(root)[0].props.control.props.onChange('revp :: review-main')
  root = h.render()
  save = buttonByText(root, '保存设置')
  assert.equal(textOf(save), '保存设置')
  assert.equal(save.props.disabled, true)
  assert.equal(h.calls.length, 0)

  let sw = collectSwitches(h.hooked, root).find((s) => s.props.label === '启用多Agent协作增强')
  sw.props.onChange(false)
  root = h.render()
  assert.ok(buttonByText(root, '保存设置（1 处修改）'), '开关改一处 = 1 处')
  sw = collectSwitches(h.hooked, root).find((s) => s.props.label === '启用多Agent协作增强')
  sw.props.onChange(true)
  root = h.render()
  assert.equal(buttonByText(root, '保存设置').props.disabled, true)
  assert.equal(h.calls.length, 0)

  // 两个控件：评审模型 + 最大并行数 = 2 处，实际提交 3 个字段。
  h = makeSettingsHarness(cat, settingsConfig())
  root = h.render()
  h.rows(root)[0].props.control.props.onChange('revp :: review-next')
  root = h.render()
  rowByTitle(root, '最大并行子 Agent 数').props.control.props.onChange({ target: { value: '6' } })
  root = h.render()
  save = buttonByText(root, '保存设置（2 处修改）')
  assert.ok(save)
  save.props.onClick()
  await settle()
  assert.deepEqual(plain(h.saved()), { reviewProvider: 'revp', reviewModel: 'review-next', maxSubagents: 6 })
  root = h.render()
  statusText = textOf(statusNode(root))
  assert.ok(statusText.startsWith('已保存 2 处修改：评审模型、最大并行子 Agent 数。新设置立即生效'))
  assert.equal(statusText.includes('项'), false)

  // 四种不同逻辑控件（开关 / 模式 / 数字 / 路径）各算一处，共 4 处。
  h = makeSettingsHarness(cat, settingsConfig())
  root = h.render()
  collectSwitches(h.hooked, root).find((s) => s.props.label === '启用多Agent协作增强').props.onChange(false)
  root = h.render()
  rowByTitle(root, '工作模式').props.control.props.onChange({ target: { value: 'advice' } })
  root = h.render()
  rowByTitle(root, '最大并行子 Agent 数').props.control.props.onChange({ target: { value: '6' } })
  root = h.render()
  rowByTitle(root, '会话进度文件路径').props.control.props.onChange({ target: { value: 'custom/PROGRESS.md' } })
  root = h.render()
  save = buttonByText(root, '保存设置（4 处修改）')
  assert.ok(save)
  save.props.onClick()
  await settle()
  assert.deepEqual(plain(h.saved()), { enabled: false, mode: 'advice', maxSubagents: 6, progressFile: 'custom/PROGRESS.md' })
  root = h.render()
  statusText = textOf(statusNode(root))
  assert.ok(statusText.startsWith('已保存 4 处修改：启用多Agent协作增强、工作模式、最大并行子 Agent 数、会话进度文件路径。'))
})

test('修改处数映射：15 个逻辑控件覆盖全部字段，角色 provider+model 成对折叠，自动规范化不计入', () => {
  const base = api.toDraft(settingsConfig())
  const changed = Object.assign({}, base, {
    enabled: false, mode: 'advice',
    review: 'revp :: review-next', orchestrator: 'orgp :: orch-next', worker: 'prov :: plain',
    workerReasoningEffort: 'low', verbose: false, autoLog: false, experimentRecord: true, resumeRoute: false,
    maxSubagents: 6, reviewTimeoutMs: 50000, minReviewChars: 5, progressFile: 'custom.md', skipPatterns: 'secret',
  })
  const patch = api.buildPatch(changed, base)
  assert.deepEqual(Object.keys(patch), [
    'enabled', 'mode', 'reviewProvider', 'reviewModel', 'orchestratorProvider', 'orchestratorModel',
    'workerProvider', 'workerModel', 'workerReasoningEffort', 'verbose', 'autoLog', 'experimentRecord',
    'resumeRoute', 'maxSubagents', 'reviewTimeoutMs', 'minReviewChars', 'progressFile', 'skipPatterns',
  ])
  const places = api.describeChangedPlaces(patch, true)
  assert.equal(places.length, 15, '18 个实际字段折叠成 15 个用户可见逻辑控件')
  assert.deepEqual(plain(places.map((p) => p.label)), [
    '启用多Agent协作增强', '工作模式', '评审模型', '编排模型', '工作模型', '子 Agent 思考等级',
    '对话中显示完整评审结论', '自动写共享进度文件', '实验记录（独立文件）', '断点续接恢复',
    '最大并行子 Agent 数', '评审超时（毫秒）', '最小评审字数', '会话进度文件路径', '跳过评审的文本规则',
  ])
  assert.deepEqual(plain(places.find((p) => p.key === 'review').fields), ['reviewProvider', 'reviewModel'])
  assert.deepEqual(plain(places.find((p) => p.key === 'orchestrator').fields), ['orchestratorProvider', 'orchestratorModel'])
  assert.deepEqual(plain(places.find((p) => p.key === 'worker').fields), ['workerProvider', 'workerModel'])
  assert.equal(api.describeChangedPlaces(patch, false).length, 14, '非用户改动时思考等级不计入')
  assert.equal(api.describeChangedPlaces({ workerReasoningEffort: '' }, false).length, 0, '自动规范化补丁单独出现时不算修改处')
  assert.deepEqual(plain(api.describeChangedPlaces({ workerReasoningEffort: '' }, true).map((p) => p.key)), ['workerReasoningEffort'])
  assert.equal(api.fieldDisplayName('reviewProvider'), '评审模型的提供方（reviewProvider）')
  assert.equal(api.fieldDisplayName('reviewModel'), '评审模型的模型名（reviewModel）')
})

test('思考等级自动规范化不计入修改处数，成功提示另句说明；显式选择/清空各算一处', async () => {
  const cat = settingsCatalog()
  const assertNoZeroSaveButton = (page) => {
    assert.deepEqual(plain(collectButtons(page).map(textOf).filter((t) => t.includes('保存设置（0 处修改）'))), [], '不得出现 0 处修改的保存按钮')
  }

  // 旧失效值：实际只待自动规范化，按钮使用专用文案且可保存；不再出现“0 处修改”。
  let h = makeSettingsHarness(cat, settingsConfig({ workerModel: 'plain', workerReasoningEffort: 'max' }))
  let root = h.render()
  let effortRow = rowByTitle(root, '子 Agent 思考等级')
  assert.equal(effortRow.props.control.props.value, '')
  assert.equal(effortRow.props.control.props.disabled, true)
  let save = buttonByText(root, '保存设置（仅自动规范化）')
  assert.ok(save)
  assert.equal(save.props.disabled, false, '旧值待清理时仍可保存')
  assertNoZeroSaveButton(root)
  assert.ok(textOf(root).includes('自动规范化，不计入修改处数'))
  save.props.onClick()
  await settle()
  assert.deepEqual(plain(h.saved()), { workerReasoningEffort: '' })
  root = h.render()
  let statusText = textOf(statusNode(root))
  assert.equal(statusText, '已保存。同时将失效的思考等级重置为跟随模型默认。新设置立即生效，用于之后的评审与路由。')
  assert.equal(/\d+ 处修改/.test(statusText), false)

  // 旧失效值 + 用户改一个开关：只算 1 处，但实际 patch 同时带 workerReasoningEffort 的规范化。
  h = makeSettingsHarness(cat, settingsConfig({ workerModel: 'plain', workerReasoningEffort: 'max' }))
  root = h.render()
  collectSwitches(h.hooked, root).find((s) => s.props.label === '启用多Agent协作增强').props.onChange(false)
  root = h.render()
  save = buttonByText(root, '保存设置（1 处修改）')
  assert.ok(save)
  assert.equal(save.props.disabled, false)
  save.props.onClick()
  await settle()
  assert.deepEqual(plain(h.saved()), { enabled: false, workerReasoningEffort: '' })
  root = h.render()
  statusText = textOf(statusNode(root))
  assert.ok(statusText.startsWith('已保存 1 处修改：启用多Agent协作增强。同时将失效的思考等级重置为跟随模型默认。新设置立即生效'))
  assert.equal(statusText.includes('2 处修改'), false)

  // 从支持 high 的模型切到不支持 reasoning 的模型：规范化不算用户改动，只算“工作模型”1 处。
  h = makeSettingsHarness(cat, settingsConfig({ workerReasoningEffort: 'high' }))
  root = h.render()
  effortRow = rowByTitle(root, '子 Agent 思考等级')
  assert.equal(effortRow.props.control.props.value, 'high')
  assert.equal(effortRow.props.control.props.disabled, false)
  h.rows(root)[2].props.control.props.onChange('prov :: plain')
  root = h.render()
  effortRow = rowByTitle(root, '子 Agent 思考等级')
  assert.equal(effortRow.props.control.props.value, '')
  assert.equal(effortRow.props.control.props.disabled, true)
  save = buttonByText(root, '保存设置（1 处修改）')
  assert.ok(save, '切换后失效的思考等级自动规范化不计入处数')
  save.props.onClick()
  await settle()
  assert.deepEqual(plain(h.saved()), { workerProvider: 'prov', workerModel: 'plain', workerReasoningEffort: '' })
  root = h.render()
  statusText = textOf(statusNode(root))
  assert.ok(statusText.startsWith('已保存 1 处修改：工作模型。同时将失效的思考等级重置为跟随模型默认。新设置立即生效'))
  assert.equal(statusText.includes('2 处修改'), false)

  // 从失效旧值切到支持该值的模型：只改工作模型 1 处，思考等级恢复原值无需规范化说明。
  h = makeSettingsHarness(cat, settingsConfig({ workerModel: 'plain', workerReasoningEffort: 'high' }))
  root = h.render()
  assert.equal(rowByTitle(root, '子 Agent 思考等级').props.control.props.value, '')
  h.rows(root)[2].props.control.props.onChange('prov :: dyn')
  root = h.render()
  assert.equal(rowByTitle(root, '子 Agent 思考等级').props.control.props.value, 'high')
  save = buttonByText(root, '保存设置（1 处修改）')
  assert.ok(save)
  save.props.onClick()
  await settle()
  assert.deepEqual(plain(h.saved()), { workerProvider: 'prov', workerModel: 'dyn' })
  root = h.render()
  statusText = textOf(statusNode(root))
  assert.ok(statusText.startsWith('已保存 1 处修改：工作模型。新设置立即生效'))
  assert.equal(statusText.includes('同时将失效'), false)

  // 用户显式改选真实等级 / 显式选回“跟随模型默认”：各算 1 处，不附带自动规范化说明。
  for (const [from, to] of [['high', 'low'], ['high', '']]) {
    h = makeSettingsHarness(cat, settingsConfig({ workerReasoningEffort: from }))
    root = h.render()
    rowByTitle(root, '子 Agent 思考等级').props.control.props.onChange({ target: { value: to } })
    root = h.render()
    assert.equal(rowByTitle(root, '子 Agent 思考等级').props.control.props.value, to)
    save = buttonByText(root, '保存设置（1 处修改）')
    assert.ok(save, '显式选择「' + to + '」应计 1 处')
    save.props.onClick()
    await settle()
    assert.deepEqual(plain(h.saved()), { workerReasoningEffort: to })
    root = h.render()
    statusText = textOf(statusNode(root))
    assert.ok(statusText.startsWith('已保存 1 处修改：子 Agent 思考等级。新设置立即生效'))
    assert.equal(statusText.includes('同时将失效'), false)
  }

  // 显式改动后再改回原等级 → 归零禁用。
  h = makeSettingsHarness(cat, settingsConfig({ workerReasoningEffort: 'high' }))
  root = h.render()
  rowByTitle(root, '子 Agent 思考等级').props.control.props.onChange({ target: { value: 'low' } })
  root = h.render()
  assert.ok(buttonByText(root, '保存设置（1 处修改）'))
  rowByTitle(root, '子 Agent 思考等级').props.control.props.onChange({ target: { value: 'high' } })
  root = h.render()
  assert.equal(buttonByText(root, '保存设置').props.disabled, true)
  assert.equal(h.calls.length, 0)

  // 普通显式修改后点重置：回到同一基线，真正没有待保存内容，归零禁用。
  rowByTitle(root, '子 Agent 思考等级').props.control.props.onChange({ target: { value: 'low' } })
  root = h.render()
  assert.ok(buttonByText(root, '保存设置（1 处修改）'))
  buttonByText(root, '重置未保存的修改').props.onClick()
  root = h.render()
  assert.equal(buttonByText(root, '保存设置').props.disabled, true)
  assert.equal(h.calls.length, 0)

  // 旧失效值基线下临时改一项再改回：用户修改归零，但规范化仍待保存，按钮回到专用文案。
  h = makeSettingsHarness(cat, settingsConfig({ workerModel: 'plain', workerReasoningEffort: 'max' }))
  root = h.render()
  collectSwitches(h.hooked, root).find((s) => s.props.label === '启用多Agent协作增强').props.onChange(false)
  root = h.render()
  assert.ok(buttonByText(root, '保存设置（1 处修改）'))
  collectSwitches(h.hooked, root).find((s) => s.props.label === '启用多Agent协作增强').props.onChange(true)
  root = h.render()
  save = buttonByText(root, '保存设置（仅自动规范化）')
  assert.ok(save)
  assert.equal(save.props.disabled, false)
  assertNoZeroSaveButton(root)
  assert.equal(h.calls.length, 0)

  // 旧失效值基线下重置普通草稿：仅剩自动规范化，仍用专用文案可保存，不误归零或显示 0 处。
  collectSwitches(h.hooked, root).find((s) => s.props.label === '启用多Agent协作增强').props.onChange(false)
  root = h.render()
  assert.ok(buttonByText(root, '保存设置（1 处修改）'))
  buttonByText(root, '重置未保存的修改').props.onClick()
  root = h.render()
  save = buttonByText(root, '保存设置（仅自动规范化）')
  assert.ok(save)
  assert.equal(save.props.disabled, false)
  assertNoZeroSaveButton(root)
  assert.equal(h.calls.length, 0)

  // 自动规范化保存失败：专用文案与自动规范化说明保持，按钮恢复可重试。
  h = makeSettingsHarness(cat, settingsConfig({ workerModel: 'plain', workerReasoningEffort: 'max' }), {
    save: async () => ({ ok: false, error: '写入被拒绝' }),
  })
  root = h.render()
  buttonByText(root, '保存设置（仅自动规范化）').props.onClick()
  await settle()
  root = h.render()
  assert.equal(textOf(statusNode(root)), '保存失败：写入被拒绝')
  save = buttonByText(root, '保存设置（仅自动规范化）')
  assert.ok(save)
  assert.equal(save.props.disabled, false)
  assert.ok(textOf(root).includes('自动规范化，不计入修改处数'))
  assert.equal(h.calls.length, 1)

  // busy 时文案仍为“保存中…”，优先于专用文案；完成后提交规范化补丁。
  let releaseSpecial
  const specialGate = new Promise((resolve) => { releaseSpecial = resolve })
  h = makeSettingsHarness(cat, settingsConfig({ workerModel: 'plain', workerReasoningEffort: 'max' }), {
    save: () => specialGate.then(() => ({ ok: true })),
  })
  root = h.render()
  buttonByText(root, '保存设置（仅自动规范化）').props.onClick()
  root = h.render()
  assert.equal(buttonByText(root, '保存中…').props.disabled, true)
  assert.equal(buttonByText(root, '保存设置（仅自动规范化）'), undefined)
  releaseSpecial()
  await settle()
  assert.deepEqual(plain(h.saved()), { workerReasoningEffort: '' })
})

test('保存过程：busy 禁用全部控件并显示保存中；失败保留草稿，重置清空状态；saveChanges 按实际字段报告部分失败', async () => {
  // busy：保存 promise 未决时控件全部禁用，按钮显示「保存中…」。
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let h = makeSettingsHarness(settingsCatalog(), settingsConfig(), { save: () => gate.then(() => ({ ok: true })) })
  let root = h.render()
  collectSwitches(h.hooked, root).find((s) => s.props.label === '启用多Agent协作增强').props.onChange(false)
  root = h.render()
  let save = buttonByText(root, '保存设置（1 处修改）')
  assert.ok(save)
  save.props.onClick()
  root = h.render()
  let busy = buttonByText(root, '保存中…')
  assert.ok(busy)
  assert.equal(busy.props.disabled, true)
  assert.ok(collectSwitches(h.hooked, root).every((s) => s.props.disabled === true), 'busy 时全部开关禁用')
  assert.equal(rowByTitle(root, '最大并行子 Agent 数').props.control.props.disabled, true, 'busy 时数字输入禁用')
  assert.equal(rowByTitle(root, '会话进度文件路径').props.control.props.disabled, true, 'busy 时路径输入禁用')
  assert.equal(buttonByText(root, '重置未保存的修改').props.disabled, true, 'busy 时重置禁用')
  release()
  await settle()
  await settle()
  root = h.render()
  assert.ok(textOf(statusNode(root)).startsWith('已保存 1 处修改：启用多Agent协作增强。'))
  assert.equal(buttonByText(root, '保存设置').props.disabled, true)

  // 整次失败：失败文案原样展示，草稿保留可重试；重置清空状态与草稿。
  h = makeSettingsHarness(settingsCatalog(), settingsConfig(), { save: async () => ({ ok: false, error: '网络断开' }) })
  root = h.render()
  collectSwitches(h.hooked, root).find((s) => s.props.label === '启用多Agent协作增强').props.onChange(false)
  root = h.render()
  buttonByText(root, '保存设置（1 处修改）').props.onClick()
  await settle()
  root = h.render()
  assert.equal(textOf(statusNode(root)), '保存失败：网络断开')
  assert.equal(buttonByText(root, '保存设置（1 处修改）').props.disabled, false)
  assert.equal(collectSwitches(h.hooked, root).find((s) => s.props.label === '启用多Agent协作增强').props.checked, false, '失败后草稿保留')
  assert.equal(h.calls.length, 1)
  buttonByText(root, '重置未保存的修改').props.onClick()
  root = h.render()
  assert.equal(collectSwitches(h.hooked, root).find((s) => s.props.label === '启用多Agent协作增强').props.checked, true, '重置回原值')
  assert.equal(statusNode(root), null)
  assert.equal(buttonByText(root, '保存设置').props.disabled, true)

  // saveChanges 真实逻辑：第一字段成功、第二字段被拒绝 → 明确哪半已保存/未保存/后续未提交。
  let calls = []
  let face = makeSaveChangesFace((key, value) => { calls.push([key, value]); return key !== 'reviewModel' })
  let result = await face.saveChanges({ reviewProvider: 'revp', reviewModel: 'review-next', maxSubagents: 6 })
  assert.equal(result.ok, false)
  assert.equal(result.field, 'reviewModel')
  assert.equal(result.saved, 1)
  assert.deepEqual(plain(result.savedFields), ['reviewProvider'])
  assert.deepEqual(plain(result.pendingFields), ['maxSubagents'])
  assert.deepEqual(plain(calls), [['reviewProvider', 'revp'], ['reviewModel', 'review-next']], '失败字段之后的字段不得继续写')
  for (const piece of [
    '已保存字段：评审模型的提供方（reviewProvider）',
    '未保存字段：评审模型的模型名（reviewModel），未被接受',
    '后续未提交字段：最大并行子 Agent 数（maxSubagents）',
    '请检查后重试',
  ]) assert.ok(result.error.includes(piece), '部分失败说明应含：' + piece)
  assert.equal(result.error.includes('项'), false)
  assert.equal(result.error.includes('处修改'), false)

  // 第二字段抛异常 → 同样包装成字段级原因，且不继续提交后续字段。
  calls = []
  face = makeSaveChangesFace((key) => { calls.push(key); if (key === 'reviewProvider') return true; throw new Error('校验崩溃') })
  result = await face.saveChanges({ reviewProvider: 'revp', reviewModel: 'review-next', maxSubagents: 6 })
  assert.equal(result.ok, false)
  assert.equal(result.field, 'reviewModel')
  assert.deepEqual(plain(result.savedFields), ['reviewProvider'])
  assert.deepEqual(plain(result.pendingFields), ['maxSubagents'])
  assert.ok(result.error.includes('未保存字段：评审模型的模型名（reviewModel），保存时出错：校验崩溃'))
  assert.deepEqual(plain(calls), ['reviewProvider', 'reviewModel'])

  // 第一字段就失败 → 尚未保存任何字段，后续字段全部未提交。
  calls = []
  face = makeSaveChangesFace((key) => { calls.push(key); return false })
  result = await face.saveChanges({ reviewProvider: 'revp', reviewModel: 'review-next' })
  assert.equal(result.ok, false)
  assert.equal(result.field, 'reviewProvider')
  assert.equal(result.saved, 0)
  assert.deepEqual(plain(result.savedFields), [])
  assert.deepEqual(plain(result.pendingFields), ['reviewModel'])
  assert.ok(result.error.includes('尚未保存任何字段'))
  assert.ok(result.error.includes('未保存字段：评审模型的提供方（reviewProvider），未被接受'))
  assert.ok(result.error.includes('后续未提交字段：评审模型的模型名（reviewModel）'))
  assert.deepEqual(plain(calls), ['reviewProvider'])

  // 全部成功 → 正常返回值。
  calls = []
  face = makeSaveChangesFace((key) => { calls.push(key); return true })
  result = await face.saveChanges({ reviewProvider: 'revp', reviewModel: 'review-next', maxSubagents: 6 })
  assert.deepEqual(plain(result), { ok: true, saved: 3, savedFields: ['reviewProvider', 'reviewModel', 'maxSubagents'] })
  assert.deepEqual(plain(calls), ['reviewProvider', 'reviewModel', 'maxSubagents'])

  // 设置页接到真实 saveChanges 的部分失败结果：状态区展示字段级原因并保留可重试草稿；重置清空。
  const partialFace = makeSaveChangesFace((key) => key !== 'reviewModel')
  h = makeSettingsHarness(settingsCatalog(), settingsConfig(), { save: partialFace.saveChanges })
  root = h.render()
  h.rows(root)[0].props.control.props.onChange('revp :: review-next')
  root = h.render()
  rowByTitle(root, '最大并行子 Agent 数').props.control.props.onChange({ target: { value: '6' } })
  root = h.render()
  save = buttonByText(root, '保存设置（2 处修改）')
  assert.ok(save)
  save.props.onClick()
  await settle()
  root = h.render()
  let statusText = textOf(statusNode(root))
  assert.ok(statusText.startsWith('保存失败：已保存字段：评审模型的提供方（reviewProvider）；未保存字段：评审模型的模型名（reviewModel），未被接受'))
  assert.ok(statusText.includes('后续未提交字段：最大并行子 Agent 数（maxSubagents）'))
  assert.equal(statusText.includes('项'), false)
  assert.equal(statusText.includes('处修改'), false)
  assert.ok(statusText.includes('请检查后重试'))
  save = buttonByText(root, '保存设置（2 处修改）')
  assert.ok(save, '部分失败后草稿仍保留，可按原处数重试')
  assert.equal(save.props.disabled, false)
  assert.equal(h.calls.length, 1)
  buttonByText(root, '重置未保存的修改').props.onClick()
  root = h.render()
  assert.equal(statusNode(root), null)
  assert.equal(buttonByText(root, '保存设置').props.disabled, true)
})
