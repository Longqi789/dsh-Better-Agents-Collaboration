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

function loadClient() {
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
