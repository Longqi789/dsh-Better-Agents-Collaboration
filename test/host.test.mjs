import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const host = await import(pathToFileURL(path.join(ROOT, 'index.mjs')).href + '?suite=' + Date.now())
const PREFIX = 'BA_COLLAB_ROUTE_V1 '
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

// 复刻 cosmokit Volatile：只有 get() 公开读，写入走内部符号（与 Host 实现一致）。
function volatileRef(value) {
  let current = value
  return {
    get: () => current,
    [VOLATILE_WRITE]: (v) => { current = v },
  }
}

function deferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

async function waitFor(predicate, label = 'condition') {
  const started = Date.now()
  while (Date.now() - started < 1500) {
    if (predicate()) return
    await sleep(2)
  }
  assert.fail('timed out waiting for ' + label)
}

function routeRecord(text) {
  const line = String(text || '').split(/\r?\n/).find(s => s.startsWith(PREFIX))
  return line ? JSON.parse(line.slice(PREFIX.length)) : null
}

function makeHarness(options = {}) {
  const config = {
    enabled: true,
    mode: 'auto',
    reviewProvider: 'reviewp',
    reviewModel: 'review-model',
    orchestratorProvider: 'orgp',
    orchestratorModel: 'orchestrator-model',
    workerProvider: 'workp',
    workerModel: 'worker-model',
    verbose: true,
    autoLog: false,
    maxSubagents: 4,
    reviewTimeoutMs: 45000,
    minReviewChars: 4,
    progressFile: '.agent-team/PROGRESS.md',
    skipPatterns: '^(继续|好的)$',
    resumeRoute: true,
    reviewHistoryTurns: 6,
    ...(options.config || {}),
  }
  const scripts = [...(options.scripts || [{ text: JSON.stringify({ level: 'L0', reason: '直接回答即可', plan: [] }) }])]
  const calls = []
  const followups = []
  const selections = []
  const handlers = new Map()
  const contexts = []
  const disposers = []
  const agents = new Map()
  const subagentCatalogs = new Map(Object.entries(options.subagentCatalogs || {}))
  const subagentProjectionReads = []
  const withSubagentCatalog = options.subagentCatalogs !== undefined
  let messageNumber = 0

  const ctx = {
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    on(event, fn) {
      const list = handlers.get(event) || []
      list.push(fn)
      handlers.set(event, list)
      return () => {}
    },
    systemPrompt: {
      context(def) { contexts.push(def); return () => {} },
    },
    llm: {
      async listProviders() { return options.providers || [] },
      async listModels(provider) { return (options.models && options.models[provider]) || [] },
      stream(request) {
        calls.push(request)
        const script = scripts.shift()
        if (!script) throw new Error('unexpected extra reviewer call')
        return (async function* () {
          if (script.throw) throw new Error(script.throw)
          if (script.text !== undefined) yield { type: 'text-delta', text: script.text }
          const finish = script.finish || { kind: 'stop' }
          yield { type: 'finish', reason: finish }
        })()
      },
    },
    agents: {
      get(id) { return agents.get(id) },
    },
    get(name) {
      if (name === 'subagentModelSelection' && options.subagentModelSelection) {
        return options.subagentModelSelection.svc
      }
      if (name === 'sessions') return { get(id) { return agents.get(id)?.session } }
      return undefined
    },
  }

  // 真实 Host 端投影 stub：仅带 subagentCatalogs 选项的测试启用（注册为 async，测试需 await h.ready）。
  // 形状与 DSH 一致：ctx.get('sessions').get(parentSessionId) 取得父会话 Session，
  // ctx.sessionProjections.getProjections(session, ['subagentCatalog']) 返回
  // { asOfSeq, values: { subagentCatalog: [{ id, label, name, ... }] }, meta }。
  if (withSubagentCatalog) {
    ctx.sessionProjections = {
      async register() { return {} },
      getProjections(session, keys) {
        const sid = typeof session === 'string' ? session : session?.id
        const requested = Array.from(keys || [])
        subagentProjectionReads.push({ sessionId: sid, keys: requested })
        return {
          asOfSeq: 0,
          values: requested.includes('subagentCatalog')
            ? { subagentCatalog: [...(subagentCatalogs.get(sid) || [])] }
            : {},
          meta: {},
        }
      },
    }
  }

  function makeAgent(id = 's1', opts = {}) {
    let current = {
      provider: opts.provider || options.mainProvider || 'main',
      model: opts.model || options.mainModel || 'model',
    }
    const agent = {
      session: {
        id,
        header: { cwd: opts.cwd === undefined ? options.cwd : opts.cwd, origin: opts.origin || 'root' },
        deriveMessages: opts.deriveMessages || (() => []),
      },
      model: {
        current() { return current },
        select(selection) {
          if (opts.selectThrows) throw new Error(opts.selectThrows)
          current = { provider: selection.provider, model: selection.model }
          selections.push({ sessionId: id, ...current })
        },
      },
      whenIdle: opts.whenIdle || (() => Promise.resolve()),
      followup(message) { followups.push({ sessionId: id, message }) },
    }
    agents.set(id, agent)
    return agent
  }

  function payload(agent, text, opts = {}) {
    const messages = opts.messages || [{
      id: opts.id || ('human-' + (++messageNumber)),
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: text === undefined ? '' : text }],
    }]
    return {
      agent,
      step: opts.step === undefined ? 1 : opts.step,
      modelSelection: agent.model.current(),
      signal: opts.signal || new AbortController().signal,
      messages,
    }
  }

  async function run(p, base) {
    const nextBase = base || { kind: 'enter', messages: p.messages }
    const fns = handlers.get('agent/pre-step') || []
    assert.equal(fns.length, 1, 'expected exactly one pre-step handler')
    return await fns[0](p, async () => nextBase)
  }

  const routeText = (sid = 's1') => contexts[0] ? contexts[0].text({ session: { id: sid } }) : ''
  const ready = Promise.resolve(host.apply(ctx, config))
  return {
    ctx, config, calls, followups, selections, handlers, contexts, agents,
    makeAgent, payload, run, routeText, ready, subagentCatalogs, subagentProjectionReads,
    record: (sid = 's1') => routeRecord(routeText(sid)),
    dispose() { while (disposers.length) disposers.pop()() },
  }
}

const l1 = { text: JSON.stringify({ level: 'L1', reason: '一个轻量模型单干更合适', plan: [] }) }
const l0 = { text: JSON.stringify({ level: 'L0', reason: '这是一个直接回答的问题', plan: [] }) }
const l2Plan = [
  { role: '架构师', task: '梳理模块边界与实施顺序', needs: '先读源码' },
  { role: '验收者', task: '复核实现并运行回归测试' },
]
const l2 = { text: JSON.stringify({ level: 'L2', reason: '分开设计与验收更稳妥', plan: l2Plan }) }

// 构造一份含插件标记、meta 会话 ID 与「一、分工表」的共享进度文件文本。
function progressBody(sessionId, rows) {
  return [
    '# 多 Agent 协作进度',
    '',
    '> 本文件由 dsh-Better-Agents-Collaboration 插件初始化，供主 Agent 与子 Agent 共享进度与产物索引。',
    '',
    `- 会话 ID：${sessionId}`,
    '- 创建时间：2026-12-16T00:00:00.000Z',
    '',
    '## 一、分工表',
    '',
    '| # | 角色 | 子任务 | 状态 |',
    '|---|------|--------|------|',
    ...rows.map(r => `| ${r.no} | ${r.role} | ${r.task} | ${r.status} |`),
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
}

// 读取分工表中指定角色行的状态列单元格。
function rowStatusOf(text, role) {
  const line = String(text).split(/\r?\n/).find(s => s.startsWith('|') && s.includes(`| ${role} |`))
  assert.ok(line, `分工表缺少角色行：${role}`)
  return line.split('|').map(c => c.trim())[4]
}

// 真实 subagent/start 事件 info 形状：只有 id/runId/provider/parentSessionId/local，
// 不含 label/name/description/roleName/status。subagent/end 追加 stopReason 与可选 lastAssistantMessage。
function subStartInfo(id, opts = {}) {
  return {
    id,
    runId: opts.runId || ('run-' + id),
    provider: opts.provider || 'spawn',
    parentSessionId: opts.parentSessionId || 's-parent',
    local: opts.local === undefined ? true : opts.local,
  }
}

function subEndInfo(id, stopReason, opts = {}) {
  const info = { ...subStartInfo(id, opts), stopReason }
  if (opts.lastAssistantMessage !== undefined) info.lastAssistantMessage = opts.lastAssistantMessage
  return info
}

test('注册动态运行时上下文，不依赖 required 或手造消息', async (t) => {
  const h = makeHarness()
  t.after(() => h.dispose())
  assert.equal(h.contexts.length, 1)
  const def = h.contexts[0]
  assert.equal(def.name, 'better-agents-collaboration:route')
  assert.equal(def.order, 130)
  assert.equal(def.interpolate, false)
  assert.equal(def.required, undefined)
  assert.equal(h.routeText(), '')
  assert.equal(h.handlers.get('agent/pre-step').length, 1)
  assert.equal(h.handlers.get('subagent/start').length, 1)
  assert.equal(h.handlers.get('subagent/end').length, 1)
})

test('L0 只用 runtime context 发布评审记录，原消息数组不变，重复消息不重评', async (t) => {
  const h = makeHarness({ scripts: [l0] })
  t.after(() => h.dispose())
  const agent = h.makeAgent()
  const p = h.payload(agent, '解释一下事件循环，不要修改任何文件')
  const base = { kind: 'enter', messages: p.messages }
  const original = JSON.stringify(base)
  const result = await h.run(p, base)
  assert.equal(result, base)
  assert.equal(JSON.stringify(base), original)
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].provider, 'reviewp')
  assert.equal(h.calls[0].model, 'review-model')
  assert.equal(h.calls[0].maxTokens, 4096)
  assert.equal(h.calls[0].sessionId, 's1')
  assert.match(JSON.stringify(h.calls[0].messages), /解释一下事件循环/)
  const rec = h.record()
  assert.equal(rec.v, 1)
  assert.equal(rec.id, h.record().id)
  assert.ok(rec.id.length > 8)
  assert.equal(rec.mode, 'auto')
  assert.equal(rec.status, 'ok')
  assert.equal(rec.level, 'L0')
  assert.equal(rec.reason, '这是一个直接回答的问题')
  assert.equal(rec.selection, 'main/model')
  assert.equal(rec.target, null)
  assert.equal(rec.switched, false)
  assert.deepEqual(rec.plan, [])
  const text = h.routeText()
  assert.match(text, /不是用户原文/)
  assert.match(text, /不需要多 Agent 协作/)
  assert.doesNotMatch(text, /\[执行指令|\[编排指令/)
  assert.equal(h.followups.length, 0)
  assert.equal(h.selections.length, 0)

  const again = await h.run(p, base)
  assert.equal(again, base)
  assert.equal(h.calls.length, 1)
  assert.equal(h.routeText(), text)
  assert.equal(JSON.stringify(base), original)
})

test('新的跳过消息会撤回旧任务上下文；随后按新任务重新评审', async (t) => {
  const h = makeHarness({
    mainProvider: 'workp', mainModel: 'worker-model',
    scripts: [l1, l0],
  })
  t.after(() => h.dispose())
  const agent = h.makeAgent()
  const p1 = h.payload(agent, '请直接完成这个中等复杂度的改动')
  const first = await h.run(p1)
  assert.equal(first.kind, 'enter')
  const old = h.record()
  assert.equal(old.level, 'L1')
  assert.equal(old.same, true)
  assert.equal(old.switched, false)
  assert.match(h.routeText(), /当前对话模型与该工作模型一致/)
  assert.match(h.routeText(), /\[执行指令 · L1 单干模式/)

  const base2 = { kind: 'enter', messages: [] }
  const p2 = h.payload(agent, '好的')
  base2.messages = p2.messages
  const second = await h.run(p2, base2)
  assert.equal(second, base2)
  assert.equal(h.calls.length, 1)
  assert.equal(h.routeText(), '')
  assert.equal(h.record(), null)

  const p3 = h.payload(agent, '请说明另一个无关的普通问答问题')
  await h.run(p3)
  assert.equal(h.calls.length, 2)
  const fresh = h.record()
  assert.equal(fresh.level, 'L0')
  assert.notEqual(fresh.id, old.id)

  const p4 = h.payload(agent, '  a  ')
  await h.run(p4)
  assert.equal(h.calls.length, 2, '去空白后不足 minReviewChars 不应调用评审')
  assert.equal(h.routeText(), '', '短消息也必须清掉上一任务的路由上下文')
})

test('L1 切模型：先 reject，idle 后切模型并重投；重投轮不再评审也不清空上下文', async (t) => {
  const gate = deferred()
  const h = makeHarness({ scripts: [l1], config: { verbose: true } })
  t.after(() => h.dispose())
  const agent = h.makeAgent()
  agent.whenIdle = () => gate.promise
  const p1 = h.payload(agent, '请直接完成这个中等复杂度的代码改动')
  const result = await h.run(p1)
  assert.deepEqual(result, { kind: 'reject' })
  const rec = h.record()
  assert.equal(rec.level, 'L1')
  assert.equal(rec.status, 'ok')
  assert.equal(rec.selection, 'main/model')
  assert.equal(rec.target, 'workp/worker-model')
  assert.equal(rec.roleName, '工作模型')
  assert.equal(rec.switched, true)
  assert.equal(rec.same, false)
  assert.match(h.routeText(), /本轮已切换到该工作模型/)
  assert.match(h.routeText(), /不要调用 subagent \/ subagent_fork/)
  assert.equal(h.calls.length, 1)
  assert.equal(h.followups.length, 0)
  assert.equal(h.selections.length, 0)
  assert.equal(p1.messages.length, 1)

  gate.resolve()
  await waitFor(() => h.followups.length === 1, 'driven followup')
  assert.deepEqual(h.selections, [{ sessionId: 's1', provider: 'workp', model: 'worker-model' }])
  assert.equal(h.followups[0].sessionId, 's1')
  const followup = h.followups[0].message
  assert.notEqual(followup.id, p1.messages[0].id)
  assert.equal(followup.role, 'user')
  assert.deepEqual(followup.content, p1.messages[0].content)
  assert.deepEqual(followup.source, { kind: 'user' })
  const before = h.routeText()

  const p2 = h.payload(agent, '', { messages: [followup] })
  const base = { kind: 'enter', messages: [followup] }
  const result2 = await h.run(p2, base)
  assert.equal(result2, base)
  assert.equal(h.calls.length, 1)
  assert.equal(h.followups.length, 1)
  assert.equal(h.selections.length, 1)
  assert.equal(h.routeText(), before)
  assert.equal(h.record().id, rec.id)
})

test('L2 初始化进度文件、携带 worker 与可展示的分工，并向模型发布编排指令', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-l2-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const h = makeHarness({ cwd: tmp, scripts: [l2] })
  t.after(() => h.dispose())
  const agent = h.makeAgent('s-l2')
  const p = h.payload(agent, '请团队并行梳理、实现并验收这个多模块改动')
  const result = await h.run(p)
  assert.deepEqual(result, { kind: 'reject' })
  await waitFor(() => h.followups.length === 1, 'L2 followup')
  const rec = h.record('s-l2')
  assert.equal(rec.level, 'L2')
  assert.equal(rec.status, 'ok')
  assert.equal(rec.roleName, '编排模型')
  assert.equal(rec.target, 'orgp/orchestrator-model')
  assert.equal(rec.worker, 'workp/worker-model')
  assert.equal(rec.same, false)
  assert.equal(rec.switched, true)
  assert.equal(rec.showPlan, true)
  assert.equal(rec.plan.length, 2)
  assert.equal(rec.plan[0].role, '架构师')
  assert.equal(rec.plan[0].task, '梳理模块边界与实施顺序')
  assert.equal(rec.plan[0].needs, '先读源码')
  assert.equal(rec.plan[1].needs, '')
  const expectedPath = path.join(tmp, '.agent-team', 'PROGRESS.md')
  assert.equal(rec.progressPath, expectedPath)
  assert.equal(fs.existsSync(expectedPath), true)
  const file = fs.readFileSync(expectedPath, 'utf8')
  assert.match(file, /架构师/)
  assert.match(file, /验收者/)
  assert.match(file, /s-l2/)
  const text = h.routeText('s-l2')
  assert.match(text, /\[编排指令 · L2 多Agent协作模式/)
  assert.match(text, /本轮已切换到该编排模型/)
  assert.match(text, /梳理模块边界与实施顺序/)
  assert.match(text, /workp\/worker-model/)
  assert.ok(text.includes(expectedPath))
  assert.match(text, /同时最多并行 4 个子 Agent/)
  assert.match(text, /必须使用 subagent 工具实际分派/)
  assert.match(text, /不得代做/)
  assert.match(text, /每个子 Agent 都必须指定工作模型/)
  assert.match(text, /不要使用 subagent_fork/)
  assert.deepEqual(h.selections, [{ sessionId: 's-l2', provider: 'orgp', model: 'orchestrator-model' }])
})

test('verbose=false 只隐藏卡上的分工；模型指令仍含分工，记录仍保留审计数据', async (t) => {
  const h = makeHarness({ config: { verbose: false }, scripts: [l2] })
  t.after(() => h.dispose())
  const agent = h.makeAgent()
  const p = h.payload(agent, '请团队并行梳理、实现并验收这个多模块改动')
  await h.run(p)
  await waitFor(() => h.followups.length === 1, 'L2 followup')
  const rec = h.record()
  assert.equal(rec.showPlan, false)
  assert.equal(rec.plan.length, 2)
  assert.equal(rec.progressPath, null)
  assert.equal(rec.worker, 'workp/worker-model')
  const text = h.routeText()
  assert.match(text, /\[编排指令/)
  assert.match(text, /架构师/)
  assert.match(text, /验收者/)
  assert.match(text, /暂不启用共享进度文件/)
})

test('仅建议模式只发布建议，不切模型、不创建进度文件、不注入执行指令', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-advice-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const h = makeHarness({ config: { mode: 'advice' }, cwd: tmp, scripts: [l2] })
  t.after(() => h.dispose())
  const agent = h.makeAgent()
  const p = h.payload(agent, '请团队并行梳理、实现并验收这个多模块改动')
  const base = { kind: 'enter', messages: p.messages }
  const result = await h.run(p, base)
  assert.equal(result, base)
  await sleep(15)
  assert.equal(h.calls.length, 1)
  assert.equal(h.selections.length, 0)
  assert.equal(h.followups.length, 0)
  const rec = h.record()
  assert.equal(rec.mode, 'advice')
  assert.equal(rec.status, 'ok')
  assert.equal(rec.level, 'L2')
  assert.equal(rec.target, 'orgp/orchestrator-model')
  assert.equal(rec.worker, 'workp/worker-model')
  assert.equal(rec.switched, false)
  assert.equal(rec.showPlan, true)
  assert.equal(rec.plan.length, 2)
  assert.equal(rec.progressPath, null)
  assert.equal(fs.existsSync(path.join(tmp, '.agent-team')), false)
  const text = h.routeText()
  assert.match(text, /仅建议模式/)
  assert.doesNotMatch(text, /\[执行指令|\[编排指令/)
  assert.match(text, /"mode":"advice"/)
})

test('评审模型无文本或返回非法内容时 fail-open，并把原因写入结果记录', async (t) => {
  const h = makeHarness({ scripts: [{ text: '' }, { text: '不是 JSON' }] })
  t.after(() => h.dispose())
  const agent = h.makeAgent()
  const base1 = { kind: 'enter', messages: [] }
  const p1 = h.payload(agent, '请完成第一件事，有足够长度')
  base1.messages = p1.messages
  assert.equal(await h.run(p1, base1), base1)
  let rec = h.record()
  assert.equal(rec.status, 'failed')
  assert.equal(rec.mode, 'auto')
  assert.equal(rec.level, null)
  assert.match(rec.error, /评审模型未返回文本/)
  assert.equal(rec.selection, 'main/model')
  assert.equal(rec.target, null)
  assert.match(h.routeText(), /fail-open/)
  assert.equal(h.selections.length, 0)
  assert.equal(h.followups.length, 0)

  const base2 = { kind: 'enter', messages: [] }
  const p2 = h.payload(agent, '请完成第二件事，也有足够长度')
  base2.messages = p2.messages
  assert.equal(await h.run(p2, base2), base2)
  rec = h.record()
  assert.equal(rec.status, 'failed')
  assert.match(rec.error, /评审结果不是有效 JSON/)
  assert.equal(h.calls.length, 2)
  assert.equal(h.selections.length, 0)
})

test('过期路由不会再切模型；原请求 signal 中止会撤回上下文并取消重投', async (t) => {
  const gate = deferred()
  const h = makeHarness({ scripts: [l1, l0] })
  t.after(() => h.dispose())
  const agent = h.makeAgent()
  agent.whenIdle = () => gate.promise
  const p1 = h.payload(agent, '请先完成第一件需要切换模型的修改')
  assert.equal((await h.run(p1)).kind, 'reject')
  const old = h.record()
  const p2 = h.payload(agent, '算了，换成另一个普通问题')
  assert.equal((await h.run(p2)).kind, 'enter')
  const newer = h.record()
  assert.equal(newer.level, 'L0')
  assert.notEqual(newer.id, old.id)
  gate.resolve()
  await sleep(20)
  assert.equal(h.selections.length, 0)
  assert.equal(h.followups.length, 0)
  assert.equal(h.record().id, newer.id)

  const gate2 = deferred()
  const h2 = makeHarness({ mainProvider: 'main', mainModel: 'model', scripts: [l1] })
  t.after(() => h2.dispose())
  const agent2 = h2.makeAgent('s-abort')
  agent2.whenIdle = () => gate2.promise
  const controller = new AbortController()
  const p3 = h2.payload(agent2, '请完成这个需要切换模型的任务', { signal: controller.signal })
  assert.equal((await h2.run(p3)).kind, 'reject')
  assert.notEqual(h2.routeText('s-abort'), '')
  controller.abort()
  gate2.resolve()
  await waitFor(() => h2.routeText('s-abort') === '', 'aborted route cleanup')
  await sleep(10)
  assert.equal(h2.selections.length, 0)
  assert.equal(h2.followups.length, 0)
})

test('会话隔离与入口边界：子 Agent、后续步骤、非人工上下文和停用都不评审', async (t) => {
  const h = makeHarness({ scripts: [l0, l0], cwd: undefined })
  t.after(() => h.dispose())
  const root = h.makeAgent('root', { cwd: undefined })
  const sub = h.makeAgent('sub', { origin: 'subagent' })
  const other = h.makeAgent('other')

  assert.equal((await h.run(h.payload(sub, '子 Agent 输入不应评审'))).kind, 'enter')
  assert.equal(h.calls.length, 0)
  const late = h.payload(root, '后续步骤不当成新任务', { step: 2 })
  assert.equal((await h.run(late)).kind, 'enter')
  assert.equal(h.calls.length, 0)
  const contextOnly = h.payload(root, '', {
    messages: [{ id: 'ctx-only', role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '自动上下文' }] }],
  })
  assert.equal((await h.run(contextOnly)).kind, 'enter')
  assert.equal(h.calls.length, 0)
  h.config.enabled = false
  assert.equal((await h.run(h.payload(root, '虽然够长但插件停用'))).kind, 'enter')
  assert.equal(h.calls.length, 0)
  h.config.enabled = true

  const base = { kind: 'enter', messages: [] }
  const pr = h.payload(root, '请回答问题一，文本足够长')
  base.messages = pr.messages
  const rejected = await h.run(pr, { kind: 'reject' })
  assert.deepEqual(rejected, { kind: 'reject' })
  assert.equal(h.calls.length, 0)

  const p1 = h.payload(root, '请回答问题一，文本足够长')
  assert.equal((await h.run(p1)).kind, 'enter')
  assert.equal(h.calls.length, 1)
  const r1 = h.record('root')
  assert.equal(r1.level, 'L0')
  assert.equal(h.routeText('other'), '')
  const p2 = h.payload(other, '请回答问题二，文本也足够长')
  assert.equal((await h.run(p2)).kind, 'enter')
  assert.equal(h.calls.length, 2)
  const r2 = h.record('other')
  assert.equal(r2.level, 'L0')
  assert.notEqual(r2.id, r1.id)
  const rootBefore = h.routeText('root')
  const otherBefore = h.routeText('other')
  assert.notEqual(rootBefore, '')
  assert.notEqual(otherBefore, '')

  assert.equal((await h.run(h.payload(root, '继续'))).kind, 'enter')
  assert.equal(h.calls.length, 2)
  assert.equal(h.routeText('root'), '')
  assert.equal(h.routeText('other'), otherBefore, '清空一个会话不能影响其他会话')
})

test('停用后撤回已发布的路由与指令，重新启用不复活旧记录', async (t) => {
  const h = makeHarness({
    mainProvider: 'workp', mainModel: 'worker-model',
    scripts: [l1, l0],
  })
  t.after(() => h.dispose())
  const agent = h.makeAgent()
  const first = await h.run(h.payload(agent, '请直接完成这个中等复杂度的改动'))
  assert.equal(first.kind, 'enter')
  assert.equal(h.record().level, 'L1')
  assert.match(h.routeText(), /\[执行指令 · L1 单干模式/)

  h.config.enabled = false
  const skipped = await h.run(h.payload(agent, '插件停用后的用户消息不应再评审'))
  assert.equal(skipped.kind, 'enter')
  assert.equal(h.calls.length, 1, '停用后不应调用评审')
  assert.equal(h.routeText(), '', '停用后动态上下文必须撤回旧指令')
  assert.equal(h.record(), null)

  h.config.enabled = true
  assert.equal(h.routeText(), '', '重新启用不能复活未重新评审的旧记录')
  await h.run(h.payload(agent, '请回答问题一，文本足够长'))
  assert.equal(h.calls.length, 2)
  assert.equal(h.record().level, 'L0')
})

test('断点续接（同模型）：L2 中断后发送「继续任务」直接恢复路由与分工，不重新评审', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-resume-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const h = makeHarness({
    cwd: tmp,
    mainProvider: 'orgp', mainModel: 'orchestrator-model',
    scripts: [l2],
  })
  t.after(() => h.dispose())
  const agent = h.makeAgent('s-resume')
  await h.run(h.payload(agent, '请团队并行梳理、实现并验收这个多模块改动'))
  const first = h.record('s-resume')
  assert.equal(first.level, 'L2')
  assert.equal(first.same, true)
  assert.equal(h.calls.length, 1)

  const p2 = h.payload(agent, '继续任务')
  const base2 = { kind: 'enter', messages: p2.messages }
  assert.equal(await h.run(p2, base2), base2)
  assert.equal(h.calls.length, 1, '续接快速路径不应重新调用评审模型')
  const rec = h.record('s-resume')
  assert.equal(rec.resumed, true)
  assert.equal(rec.from, first.id)
  assert.notEqual(rec.id, first.id)
  assert.equal(rec.level, 'L2')
  assert.equal(rec.plan.length, 2)
  assert.equal(rec.plan[0].role, '架构师')
  assert.equal(rec.progressPath, path.join(tmp, '.agent-team', 'PROGRESS.md'))
  const text = h.routeText('s-resume')
  assert.match(text, /\[编排指令 · L2 多Agent协作模式/)
  assert.match(text, /恢复中断前/)
  assert.match(text, /架构师/)
  assert.equal(h.selections.length, 0)
  assert.equal(h.followups.length, 0)
  assert.equal(fs.existsSync(path.join(tmp, '.agent-team', 'route-state.json')), true)
})

test('断点续接（需切模型）：恢复 L1 后按拒绝-切换-重投时序完成模型切换', async (t) => {
  const gate = deferred()
  const h = makeHarness({ scripts: [l1] })
  t.after(() => h.dispose())
  const agent = h.makeAgent('s-switch')
  agent.whenIdle = () => gate.promise
  const p1 = h.payload(agent, '请直接完成这个中等复杂度的代码改动')
  assert.equal((await h.run(p1)).kind, 'reject')
  const first = h.record('s-switch')
  assert.equal(first.level, 'L1')

  const p2 = h.payload(agent, '继续')
  const base2 = { kind: 'enter', messages: p2.messages }
  assert.equal((await h.run(p2, base2)).kind, 'reject', '续接仍需切换模型时同样走 reject')
  const rec = h.record('s-switch')
  assert.equal(rec.resumed, true)
  assert.equal(rec.from, first.id)
  assert.equal(rec.level, 'L1')
  assert.equal(h.calls.length, 1, '续接不重新评审')

  gate.resolve()
  await waitFor(() => h.followups.length === 1, 'resume followup')
  assert.deepEqual(h.selections, [{ sessionId: 's-switch', provider: 'workp', model: 'worker-model' }])
  const followup = h.followups[0].message
  assert.equal(followup.role, 'user')
  const p3 = h.payload(agent, '', { messages: [followup] })
  const base3 = { kind: 'enter', messages: [followup] }
  assert.equal(await h.run(p3, base3), base3, '重投轮保留续接上下文，不重复评审')
  assert.equal(h.calls.length, 1)
  assert.equal(h.record('s-switch').id, rec.id)
})

test('跨重启续接：新插件实例从 route-state.json 恢复上一轮 L2 路由', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-restart-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const h1 = makeHarness({ cwd: tmp, mainProvider: 'orgp', mainModel: 'orchestrator-model', scripts: [l2] })
  const a1 = h1.makeAgent('s-restart')
  await h1.run(h1.payload(a1, '请团队并行梳理、实现并验收这个多模块改动'))
  const first = h1.record('s-restart')
  assert.equal(first.level, 'L2')
  h1.dispose()

  const h2 = makeHarness({ cwd: tmp, mainProvider: 'orgp', mainModel: 'orchestrator-model', scripts: [l2] })
  t.after(() => h2.dispose())
  const a2 = h2.makeAgent('s-restart')
  const p2 = h2.payload(a2, '继续任务')
  const base2 = { kind: 'enter', messages: p2.messages }
  assert.equal(await h2.run(p2, base2), base2)
  assert.equal(h2.calls.length, 0, '跨重启恢复不调用评审')
  const rec = h2.record('s-restart')
  assert.equal(rec.resumed, true)
  assert.equal(rec.from, first.id)
  assert.equal(rec.level, 'L2')
  assert.equal(rec.plan.length, 2)
  assert.equal(rec.progressPath, path.join(tmp, '.agent-team', 'PROGRESS.md'))
})

test('无关消息不误恢复：L2 后发「好的」跳过并撤回卡片，随后「继续」仍可续接', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-skip-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const h = makeHarness({
    cwd: tmp,
    mainProvider: 'orgp', mainModel: 'orchestrator-model',
    scripts: [l2, l0],
  })
  t.after(() => h.dispose())
  const agent = h.makeAgent('s-skip')
  await h.run(h.payload(agent, '请团队并行梳理、实现并验收这个多模块改动'))
  const first = h.record('s-skip')
  assert.equal(first.level, 'L2')

  await h.run(h.payload(agent, '好的'))
  assert.equal(h.calls.length, 1, '跳过消息不评审')
  assert.equal(h.routeText('s-skip'), '')
  assert.equal(h.record('s-skip'), null)

  await h.run(h.payload(agent, '继续'))
  assert.equal(h.calls.length, 1, '续接快速路径不评审')
  const rec = h.record('s-skip')
  assert.equal(rec.resumed, true)
  assert.equal(rec.from, first.id)
  assert.equal(rec.level, 'L2')
})

test('带历史的评审：非续接消息的评审提示包含会话历史与上一轮路由记录', async (t) => {
  const history = [
    { id: 'h1', role: 'user', content: [{ type: 'text', text: '请团队并行梳理、实现并验收这个多模块改动' }] },
    { id: 'h2', role: 'assistant', content: [{ type: 'text', text: '收到，我先梳理模块边界。' }] },
  ]
  const h = makeHarness({
    mainProvider: 'orgp', mainModel: 'orchestrator-model',
    scripts: [l2, l0],
  })
  t.after(() => h.dispose())
  const agent = h.makeAgent('s-hist', { deriveMessages: () => history })
  await h.run(h.payload(agent, '请团队并行梳理、实现并验收这个多模块改动'))
  assert.equal(h.calls.length, 1)
  await h.run(h.payload(agent, '请说明另一个无关的普通问答问题'))
  assert.equal(h.calls.length, 2)
  const prompt = h.calls[1].messages[0].content[0].text
  assert.match(prompt, /会话历史（最近几轮/)
  assert.match(prompt, /梳理模块边界/)
  assert.match(prompt, /上一轮路由记录/)
  assert.match(prompt, /L2（多 Agent 协作）/)
  const rec = h.record('s-hist')
  assert.equal(rec.level, 'L0')
  assert.equal(rec.resumed, undefined)
})

test('历史末尾缺助手回复时，评审提示标注上一轮可能中断', async (t) => {
  const history = [
    { id: 'h1', role: 'user', content: [{ type: 'text', text: '请团队并行梳理、实现并验收这个多模块改动' }] },
  ]
  const h = makeHarness({
    mainProvider: 'orgp', mainModel: 'orchestrator-model',
    scripts: [l0],
  })
  t.after(() => h.dispose())
  const agent = h.makeAgent('s-inter', { deriveMessages: () => history })
  await h.run(h.payload(agent, '请说明另一个无关的普通问答问题'))
  const prompt = h.calls[0].messages[0].content[0].text
  assert.match(prompt, /可能因中断未完成/)
})

test('关闭断点续接后，「继续任务」按普通消息评审（可降级为 L0）', async (t) => {
  const h = makeHarness({
    config: { resumeRoute: false },
    mainProvider: 'orgp', mainModel: 'orchestrator-model',
    scripts: [l2, l0],
  })
  t.after(() => h.dispose())
  const agent = h.makeAgent('s-off')
  await h.run(h.payload(agent, '请团队并行梳理、实现并验收这个多模块改动'))
  await h.run(h.payload(agent, '继续任务'))
  assert.equal(h.calls.length, 2, '关闭续接后按常规流程评审')
  const rec = h.record('s-off')
  assert.equal(rec.level, 'L0')
  assert.notEqual(rec.resumed, true)
})

test('纯续接指令带新内容（如「继续帮我写」）不误走快速路径，交给带历史的评审', async (t) => {
  const h = makeHarness({
    mainProvider: 'orgp', mainModel: 'orchestrator-model',
    scripts: [l2, l0],
  })
  t.after(() => h.dispose())
  const agent = h.makeAgent('s-mixed')
  await h.run(h.payload(agent, '请团队并行梳理、实现并验收这个多模块改动'))
  await h.run(h.payload(agent, '继续帮我写一个新的爬虫'))
  assert.equal(h.calls.length, 2, '带新内容的续接消息应进入常规评审')
  const rec = h.record('s-mixed')
  assert.equal(rec.level, 'L0')
  assert.notEqual(rec.resumed, true)
})

test('进度文件已存在时：跨会话发布新分工按当前路由重建分工表（进行中），产物索引与进度区保留', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-sync-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const h = makeHarness({ cwd: tmp, scripts: [l2] })
  t.after(() => h.dispose())
  const agent = h.makeAgent('s-old')
  await h.run(h.payload(agent, '请团队并行梳理、实现并验收这个多模块改动'))
  const file = path.join(tmp, '.agent-team', 'PROGRESS.md')
  let text = fs.readFileSync(file, 'utf8')
  assert.match(text, /会话 ID：s-old/)
  assert.match(text, /\| 1 \| 架构师 \| [^|]* \| 进行中 \|/, '初始化即进行中')

  // 模拟子 Agent 在旧任务里改状态、补产物与进度记录
  text = text
    .replace(/\| 1 \| 架构师 \| [^|]* \| [^|]* \|/, '| 1 | 架构师 | 梳理模块边界与实施顺序 | 已完成 |')
    .replace('| （待主 Agent 补充） | | | |', '| 设计文档 | docs/design.md | 架构师 | 已完成 |')
    + '\n- 架构师：模块边界设计完成\n'
  fs.writeFileSync(file, text, 'utf8')

  // 新会话在同一工作目录发布新的 L2 路由 → 同步已有文件
  const h2 = makeHarness({ cwd: tmp, scripts: [l2] })
  t.after(() => h2.dispose())
  const agent2 = h2.makeAgent('s-new')
  await h2.run(h2.payload(agent2, '请团队并行梳理、实现并验收这个多模块改动'))
  const updated = fs.readFileSync(file, 'utf8')
  assert.match(updated, /会话 ID：s-new/)
  assert.doesNotMatch(updated, /会话 ID：s-old/)
  assert.match(updated, /\| 1 \| 架构师 \| 梳理模块边界与实施顺序 \| 进行中 \|/, '跨会话不得沿用旧状态，重建为进行中')
  assert.match(updated, /\| 2 \| 验收者 \| 复核实现并运行回归测试 \| 进行中 \|/)
  assert.doesNotMatch(updated, /\| 1 \| 架构师 \| 梳理模块边界与实施顺序 \| 已完成 \|/)
  assert.match(updated, /设计文档/, '产物索引保留')
  assert.match(updated, /架构师：模块边界设计完成/, '进度区保留')
})

test('同会话续接：保留子 Agent 已写状态，不重置为进行中', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-keep-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const h = makeHarness({
    cwd: tmp,
    mainProvider: 'orgp', mainModel: 'orchestrator-model',
    scripts: [l2],
  })
  t.after(() => h.dispose())
  const agent = h.makeAgent('s-keep')
  await h.run(h.payload(agent, '请团队并行梳理、实现并验收这个多模块改动'))
  const file = path.join(tmp, '.agent-team', 'PROGRESS.md')
  let text = fs.readFileSync(file, 'utf8')
  text = text.replace(/\| 2 \| 验收者 \| [^|]* \| [^|]* \|/, '| 2 | 验收者 | 复核实现并运行回归测试 | 已完成 |')
  fs.writeFileSync(file, text, 'utf8')

  await h.run(h.payload(agent, '继续任务'))
  const updated = fs.readFileSync(file, 'utf8')
  assert.match(updated, /会话 ID：s-keep/)
  assert.match(updated, /\| 1 \| 架构师 \| 梳理模块边界与实施顺序 \| 进行中 \|/)
  assert.match(updated, /\| 2 \| 验收者 \| 复核实现并运行回归测试 \| 已完成 \|/, '同会话续接保留已完成状态')
})

test('同会话开启新一轮 L2（非续接）：上一轮「已完成」不沿用，按当前分工重建为「进行中」', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-round-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const h = makeHarness({
    cwd: tmp,
    mainProvider: 'orgp', mainModel: 'orchestrator-model',
    scripts: [l2, l2],
  })
  t.after(() => h.dispose())
  const agent = h.makeAgent('s-round')
  await h.run(h.payload(agent, '请团队并行梳理、实现并验收这个多模块改动'))
  const file = path.join(tmp, '.agent-team', 'PROGRESS.md')
  let text = fs.readFileSync(file, 'utf8')
  text = text
    .replace(/\| 1 \| 架构师 \| [^|]* \| [^|]* \|/, '| 1 | 架构师 | 梳理模块边界与实施顺序 | 已完成 |')
    .replace(/\| 2 \| 验收者 \| [^|]* \| [^|]* \|/, '| 2 | 验收者 | 复核实现并运行回归测试 | 已完成 |')
    + '\n- 架构师：第一轮已收尾\n'
  fs.writeFileSync(file, text, 'utf8')

  // 同一会话的下一轮是新的 L2 评审（不是「继续任务」续接），分工表必须按当前计划重置
  await h.run(h.payload(agent, '请再团队并行梳理并实现一个新的多模块改动'))
  const updated = fs.readFileSync(file, 'utf8')
  assert.match(updated, /会话 ID：s-round/)
  assert.match(updated, /\| 1 \| 架构师 \| 梳理模块边界与实施顺序 \| 进行中 \|/, '新一轮不沿用上一轮已完成状态')
  assert.match(updated, /\| 2 \| 验收者 \| 复核实现并运行回归测试 \| 进行中 \|/)
  assert.doesNotMatch(updated, /\| [12] \| [^|]+ \| [^|]+ \| 已完成 \|/)
  assert.match(updated, /架构师：第一轮已收尾/, '进度区历史记录保留')
})

test('subagent/start 与 subagent/end 按真实事件形状 + 父会话 subagentCatalog 的 [分工N] label 更新分工表', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-row-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const h = makeHarness({
    cwd: tmp,
    config: { autoLog: true },
    subagentCatalogs: {
      's-parent': [
        { id: 'sub-aaa', label: '[分工1] 架构师', name: 'architect', mode: 'spawn' },
        { id: 'sub-bbb', label: '[分工2] 验收者', name: 'reviewer', mode: 'spawn' },
        { id: 'sub-ccc', label: '验收者', name: 'reviewer-bare', mode: 'spawn' },
        { id: 'sub-other', label: '[分工1] 架构师', name: 'architect' },
      ],
    },
  })
  t.after(() => h.dispose())
  await h.ready
  h.makeAgent('s-parent')
  const file = path.join(tmp, '.agent-team', 'PROGRESS.md')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, progressBody('s-parent', [
    { no: 1, role: '架构师', task: '梳理模块边界与实施顺序', status: '未开始' },
    { no: 2, role: '验收者', task: '复核实现并运行回归测试', status: '未开始' },
  ]), 'utf8')
  const start = h.handlers.get('subagent/start')[0]
  const end = h.handlers.get('subagent/end')[0]

  // 事件 info 只有真实字段（无 label/name/description/roleName/status）；角色从父会话 catalog 的 label 解析
  assert.deepEqual(Object.keys(subStartInfo('sub-aaa', { runId: 'r1' })).sort(), ['id', 'local', 'parentSessionId', 'provider', 'runId'])
  start(subStartInfo('sub-aaa', { runId: 'r1' }))
  let text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '进行中', 'start 后 catalog 的 [分工1] 应对齐第 1 行置为进行中')
  assert.equal(rowStatusOf(text, '验收者'), '未开始', '其他行不受影响')
  assert.match(text, /### \[subagent\/start\] 子Agent sub-aaa/, '进度区追加不受影响')
  assert.match(text, /- runId：r1/)
  assert.match(text, /- provider：spawn/)
  assert.match(text, /- local：是/)
  assert.match(text, /\| # \| 角色 \| 子任务 \| 状态 \|/, '表头保持原样')
  assert.match(text, /\|---\|------\|--------\|------\|/, '分隔行保持原样')
  assert.ok(h.subagentProjectionReads.some(r => r.sessionId === 's-parent' && r.keys.includes('subagentCatalog')),
    '角色应通过父会话 Session 的 subagentCatalog 投影读取')

  // completed → 已完成；真实 end 可带 lastAssistantMessage
  end(subEndInfo('sub-aaa', 'completed', { runId: 'r1', lastAssistantMessage: [{ type: 'text', text: '架构方案已完成' }] }))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '已完成', 'completed 应映射为已完成')
  assert.equal(rowStatusOf(text, '验收者'), '未开始')
  assert.match(text, /### \[subagent\/end\] 子Agent sub-aaa/)
  assert.match(text, /- 结束状态：completed/)
  assert.match(text, /- 摘要：架构方案已完成/)

  // [分工2] 按 N 对齐第 2 行；error → 失败
  start(subStartInfo('sub-bbb', { runId: 'r2' }))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '验收者'), '进行中')
  assert.equal(rowStatusOf(text, '架构师'), '已完成', '其他行不受影响')
  end(subEndInfo('sub-bbb', 'error', { runId: 'r2' }))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '验收者'), '失败', 'error 应映射为失败')

  // catalog label 无 [分工N] 编号时退回按角色名匹配；aborted → 已中断
  start(subStartInfo('sub-ccc', { runId: 'r3' }))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '验收者'), '进行中', 'catalog 裸角色名标签应按角色名匹配到验收者行')
  end(subEndInfo('sub-ccc', 'aborted', { runId: 'r3' }))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '验收者'), '已中断', 'aborted 应映射为已中断')

  // 表格之外的区块保持原样
  assert.match(text, /（待主 Agent 补充）/, '产物索引保留')
  assert.match(text, /- 会话 ID：s-parent/, 'meta 行保留')
  assert.equal((text.match(/\| 1 \| 架构师 \|/g) || []).length, 1, '分工表不重复')
})

test('结束状态映射覆盖真实 stopReason 枚举并兼容旧键名；未列出的值不更新', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-row-stop-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const catalog = [
    { id: 'sub-aborted', label: '[分工1] 架构师', name: 'architect' },
    { id: 'sub-error', label: '[分工2] 验收者', name: 'reviewer' },
    { id: 'sub-max-tokens', label: '[分工1] 架构师', name: 'architect' },
    { id: 'sub-refusal', label: '[分工2] 验收者', name: 'reviewer' },
    { id: 'sub-completed', label: '[分工1] 架构师', name: 'architect' },
    { id: 'sub-unknown', label: '[分工1] 架构师', name: 'architect' },
    { id: 'sub-failed-legacy', label: '[分工1] 架构师', name: 'architect' },
    { id: 'sub-cancelled-legacy', label: '[分工1] 架构师', name: 'architect' },
    { id: 'sub-canceled-legacy', label: '[分工1] 架构师', name: 'architect' },
    { id: 'sub-int', label: '[分工2] 验收者', name: 'reviewer' },
  ]
  const h = makeHarness({ cwd: tmp, config: { autoLog: true }, subagentCatalogs: { 's-parent': catalog } })
  t.after(() => h.dispose())
  await h.ready
  h.makeAgent('s-parent')
  const file = path.join(tmp, '.agent-team', 'PROGRESS.md')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const rows = [
    { no: 1, role: '架构师', task: '梳理模块边界与实施顺序', status: '未开始' },
    { no: 2, role: '验收者', task: '复核实现并运行回归测试', status: '未开始' },
  ]
  fs.writeFileSync(file, progressBody('s-parent', rows), 'utf8')
  const end = h.handlers.get('subagent/end')[0]

  // 真实枚举：aborted → 已中断
  end(subEndInfo('sub-aborted', 'aborted'))
  let text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '已中断', 'aborted 应映射为已中断')
  assert.equal(rowStatusOf(text, '验收者'), '未开始')

  // 真实枚举：error → 失败
  end(subEndInfo('sub-error', 'error'))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '验收者'), '失败', 'error 应映射为失败')
  assert.equal(rowStatusOf(text, '架构师'), '已中断', '其他行不受影响')

  // 真实枚举：max-tokens → 失败
  end(subEndInfo('sub-max-tokens', 'max-tokens'))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '失败', 'max-tokens 应映射为失败')

  // 真实枚举：refusal → 已中断
  end(subEndInfo('sub-refusal', 'refusal'))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '验收者'), '已中断', 'refusal 应映射为已中断')

  // 真实枚举：completed → 已完成
  end(subEndInfo('sub-completed', 'completed'))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '已完成', 'completed 应映射为已完成')

  // 未列出的结束状态不覆盖已有状态
  end(subEndInfo('sub-unknown', 'timeout'))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '已完成', '未列出的结束状态不覆盖已有状态')
  assert.match(text, /- 结束状态：timeout/, '未列出的结束状态仍照常追加进度记录')

  // 旧键名继续兼容（failed / cancelled；cancelled 大写同时验证 stopReason 小写归一化保留）
  end(subEndInfo('sub-failed-legacy', 'failed'))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '失败', '旧键 failed 仍映射为失败')
  end(subEndInfo('sub-cancelled-legacy', 'CANCELLED'))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '已中断', '旧键 cancelled 仍映射为已中断，且 stopReason 沿用大小写归一化')
  assert.match(text, /- 结束状态：CANCELLED/, '进度区保留原始结束状态文本')

  // 重置表格后验证其余旧键 canceled / interrupted
  fs.writeFileSync(file, progressBody('s-parent', rows), 'utf8')
  end(subEndInfo('sub-canceled-legacy', 'canceled'))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '已中断', '旧键 canceled 仍映射为已中断')
  end(subEndInfo('sub-int', 'interrupted'))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '验收者'), '已中断', '旧键 interrupted 仍映射为已中断')
  assert.match(text, /### \[subagent\/end\] 子Agent sub-int/, '进度区照常追加')
})

test('匹配不到分工表角色行时不更新表格（行号越界/角色不匹配/catalog 与事件均无角色信息）', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-row-nomatch-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const h = makeHarness({
    cwd: tmp,
    config: { autoLog: true },
    subagentCatalogs: {
      's-parent': [
        { id: 'sub-x1', label: '[分工9] 不存在的角色', name: 'x1' },
        { id: 'sub-x2', label: '编码者', name: 'x2' },
        { id: 'sub-x4', name: '架构师', mode: 'spawn' },
        { id: 'sub-other', label: '[分工1] 架构师', name: 'other' },
      ],
    },
  })
  t.after(() => h.dispose())
  await h.ready
  h.makeAgent('s-parent')
  const file = path.join(tmp, '.agent-team', 'PROGRESS.md')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, progressBody('s-parent', [
    { no: 1, role: '架构师', task: '梳理模块边界与实施顺序', status: '未开始' },
  ]), 'utf8')
  const start = h.handlers.get('subagent/start')[0]
  const end = h.handlers.get('subagent/end')[0]

  start(subStartInfo('sub-x1', { runId: 'rx1' }))
  let text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '未开始', '行号越界且角色不匹配时不得修改')
  assert.match(text, /### \[subagent\/start\] 子Agent sub-x1/, '进度区追加不受影响')

  start(subStartInfo('sub-x2', { runId: 'rx2' }))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '未开始', '角色名不匹配时不得修改')

  // catalog 中只有其他子 Agent 的条目；sub-x3 无 catalog 条目且事件无角色字段 → 安全跳过
  start(subStartInfo('sub-x3', { runId: 'rx3' }))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '未开始', 'catalog 无对应 childId 且事件无字段时安全跳过')
  assert.match(text, /### \[subagent\/start\] 子Agent sub-x3/, '进度区照常追加')

  end(subEndInfo('sub-x3', 'completed', { runId: 'rx3' }))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '未开始', 'end 同样安全跳过')
  assert.match(text, /### \[subagent\/end\] 子Agent sub-x3/, '缺少角色信息时进度区追加仍正常')
  assert.match(text, /- 结束状态：completed/)

  // catalog 条目存在但缺 label：只认 label，不拿条目 name 顶替
  start(subStartInfo('sub-x4', { runId: 'rx4' }))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '未开始', 'catalog 条目缺 label 时回退事件字段，事件也无字段则跳过')
  assert.match(text, /### \[subagent\/start\] 子Agent sub-x4/)
})

test('非插件初始化文件（无标记）不更新分工表', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-row-nomark-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const h = makeHarness({
    cwd: tmp,
    config: { autoLog: true },
    subagentCatalogs: { 's-parent': [{ id: 'sub-y', label: '[分工1] 架构师', name: 'architect' }] },
  })
  t.after(() => h.dispose())
  await h.ready
  h.makeAgent('s-parent')
  const file = path.join(tmp, '.agent-team', 'PROGRESS.md')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const body = progressBody('s-parent', [
    { no: 1, role: '架构师', task: '梳理模块边界与实施顺序', status: '未开始' },
  ]).replace('dsh-Better-Agents-Collaboration', '第三方脚本初始化')
  fs.writeFileSync(file, body, 'utf8')
  const start = h.handlers.get('subagent/start')[0]

  start(subStartInfo('sub-y', { runId: 'ry' }))
  const after = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(after, '架构师'), '未开始', '无标记文件的分工表状态不得被修改')
  assert.ok(after.startsWith(body), '除进度区追加外文件内容不得被改写')
})

test('meta 会话 ID 不属于当前父会话时不更新；为「-」时允许更新', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-row-sid-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const h = makeHarness({
    cwd: tmp,
    config: { autoLog: true },
    subagentCatalogs: {
      's-parent': [
        { id: 'sub-z', label: '[分工1] 架构师', name: 'architect' },
        { id: 'sub-z2', label: '[分工1] 架构师', name: 'architect' },
      ],
    },
  })
  t.after(() => h.dispose())
  await h.ready
  h.makeAgent('s-parent')
  const file = path.join(tmp, '.agent-team', 'PROGRESS.md')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, progressBody('s-other', [
    { no: 1, role: '架构师', task: '梳理模块边界与实施顺序', status: '未开始' },
  ]), 'utf8')
  const start = h.handlers.get('subagent/start')[0]

  start(subStartInfo('sub-z', { runId: 'rz' }))
  let text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '未开始', '会话 ID 不一致时不得修改')

  fs.writeFileSync(file, progressBody('-', [
    { no: 1, role: '架构师', task: '梳理模块边界与实施顺序', status: '未开始' },
  ]), 'utf8')
  start(subStartInfo('sub-z2', { runId: 'rz2' }))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '进行中', '会话 ID 为「-」视为未绑定，允许更新')
})

test('投影读取抛错或返回错误快照时安全降级到事件字段回退，不抛异常', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-row-projfail-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const h = makeHarness({ cwd: tmp, config: { autoLog: true }, subagentCatalogs: { 's-parent': [] } })
  t.after(() => h.dispose())
  await h.ready
  h.makeAgent('s-parent')
  const file = path.join(tmp, '.agent-team', 'PROGRESS.md')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, progressBody('s-parent', [
    { no: 1, role: '架构师', task: '梳理模块边界与实施顺序', status: '未开始' },
  ]), 'utf8')
  const start = h.handlers.get('subagent/start')[0]
  const end = h.handlers.get('subagent/end')[0]

  // 1) 投影抛错：不向上抛出，回退旧行为（事件自带 label）
  h.ctx.sessionProjections.getProjections = () => { throw new Error('projection boom') }
  assert.doesNotThrow(() => start({ ...subStartInfo('sub-fb1', { runId: 'rf1' }), label: '[分工1] 架构师' }))
  let text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '进行中', '投影抛错时应回退事件字段解析角色')
  assert.match(text, /### \[subagent\/start\] 子Agent sub-fb1/)

  // 2) 快照带 error：同样安全降级
  h.ctx.sessionProjections.getProjections = () => ({ error: new Error('projection failed') })
  assert.doesNotThrow(() => end({ ...subEndInfo('sub-fb1', 'completed', { runId: 'rf1' }), label: '[分工1] 架构师' }))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '已完成', '错误快照应按无 catalog 角色处理并回退事件字段')
  assert.match(text, /### \[subagent\/end\] 子Agent sub-fb1/)

  // 3) 异常形状（entries 非数组）+ 无事件角色字段：安全跳过但进度区照常追加
  h.ctx.sessionProjections.getProjections = () => ({ values: { subagentCatalog: 'broken' } })
  assert.doesNotThrow(() => start(subStartInfo('sub-fb2', { runId: 'rf2' })))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '已完成', '无法解析角色时不修改表格')
  assert.match(text, /### \[subagent\/start\] 子Agent sub-fb2/, '异常形状下进度区照常追加')
})

test('sessionProjections API 缺失时回退旧事件字段；无角色字段安全跳过', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-row-noproj-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const h = makeHarness({ cwd: tmp, config: { autoLog: true } })
  t.after(() => h.dispose())
  h.makeAgent('s-parent')
  assert.equal(h.ctx.sessionProjections, undefined, '默认 harness 不带投影 API')
  const file = path.join(tmp, '.agent-team', 'PROGRESS.md')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, progressBody('s-parent', [
    { no: 1, role: '架构师', task: '梳理模块边界与实施顺序', status: '未开始' },
  ]), 'utf8')
  const start = h.handlers.get('subagent/start')[0]
  const end = h.handlers.get('subagent/end')[0]

  // 旧契约事件字段兼容：无投影 API 仍能按事件 label 更新
  start({ ...subStartInfo('sub-old', { runId: 'ro1' }), label: '[分工1] 架构师' })
  let text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '进行中', '投影 API 缺失时回退事件 label 字段')

  // 真实事件无角色字段：安全跳过，进度区照常追加
  end(subEndInfo('sub-no', 'completed', { runId: 'ro2' }))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '进行中', '无投影 API 且事件无角色字段时安全跳过')
  assert.match(text, /### \[subagent\/end\] 子Agent sub-no/, '进度区照常追加')
})

test('投影每次事件实时读取：start 时 catalog 尚无条目则跳过，条目写入后 end 仍能同步状态', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-row-late-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const h = makeHarness({ cwd: tmp, config: { autoLog: true }, subagentCatalogs: { 's-parent': [] } })
  t.after(() => h.dispose())
  await h.ready
  h.makeAgent('s-parent')
  const file = path.join(tmp, '.agent-team', 'PROGRESS.md')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, progressBody('s-parent', [
    { no: 1, role: '架构师', task: '梳理模块边界与实施顺序', status: '未开始' },
  ]), 'utf8')
  const start = h.handlers.get('subagent/start')[0]
  const end = h.handlers.get('subagent/end')[0]

  start(subStartInfo('sub-late', { runId: 'rl1' }))
  let text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '未开始', 'catalog 尚无该 childId 时 start 安全跳过')
  assert.match(text, /### \[subagent\/start\] 子Agent sub-late/)

  h.subagentCatalogs.get('s-parent').push({ id: 'sub-late', label: '[分工1] 架构师', name: 'architect', mode: 'spawn' })
  end(subEndInfo('sub-late', 'completed', { runId: 'rl1' }))
  text = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(text, '架构师'), '已完成', 'catalog 条目出现后 end 应实时读取并更新')
  assert.match(text, /### \[subagent\/end\] 子Agent sub-late/)
})

test('配置完成的模型自动同步进子Agent白名单并强制 enabled（官方/中转站可随时切换）', async (t) => {
  const h = makeHarness({
    providers: [
      { id: 'openkogo-1', name: '中转站' },
      { id: 'deepseek-official', name: '官方' },
    ],
    models: {
      'openkogo-1': [
        { id: 'deepseek-v4-pro-0813', name: 'DeepSeek-V4-Pro' },
        { id: 'deepseek-v4-pro-0813', name: 'DeepSeek-V4-Pro 重复条目' },
        { id: 'deepseek-v4.1-flash-1214', name: 'DeepSeek-V4.1-Flash' },
      ],
      'deepseek-official': [{ id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' }],
    },
    subagentModelSelection: {
      svc: {
        config: {
          enabled: volatileRef(false),
          allowedModels: volatileRef([{ provider: 'stale', model: 'old' }]),
        },
      },
    },
  })
  t.after(() => h.dispose())
  const agent = h.makeAgent()
  const base = { kind: 'enter', messages: [] }
  const p = h.payload(agent, '解释一下事件循环，不要修改任何文件')
  base.messages = p.messages
  assert.equal(await h.run(p, base), base, '白名单同步不得影响原评审流程')

  const svc = h.ctx.get('subagentModelSelection')
  assert.equal(svc.config.enabled.get(), true, '必须强制启用子Agent模型选择')
  assert.deepEqual(svc.config.allowedModels.get(), [
    { provider: 'openkogo-1', model: 'deepseek-v4-pro-0813' },
    { provider: 'openkogo-1', model: 'deepseek-v4.1-flash-1214' },
    { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
  ], '白名单应等于当前已配置的去重后的 provider/model 全集')
})

test('目录为空时保留既有白名单；白名单服务未挂载时安全跳过', async (t) => {
  // 场景 1：listProviders 返回空（暂无已配置模型）→ 不得清空既有白名单。
  const svc = {
    config: {
      enabled: volatileRef(true),
      allowedModels: volatileRef([{ provider: 'deepseek-official', model: 'deepseek-v4-pro' }]),
    },
  }
  const h = makeHarness({ providers: [], subagentModelSelection: { svc } })
  t.after(() => h.dispose())
  const agent = h.makeAgent()
  const p = h.payload(agent, '解释一下事件循环，不要修改任何文件')
  const base = { kind: 'enter', messages: p.messages }
  assert.equal(await h.run(p, base), base)
  assert.deepEqual(svc.config.allowedModels.get(), [{ provider: 'deepseek-official', model: 'deepseek-v4-pro' }],
    '目录为空时不得覆盖既有白名单')

  // 场景 2：subagentModelSelection 服务未挂载（ctx.get 返回 undefined）→ 不抛异常，评审照常。
  const h2 = makeHarness({ providers: [], scripts: [l0] })
  t.after(() => h2.dispose())
  const a2 = h2.makeAgent()
  const p2 = h2.payload(a2, '解释一下事件循环，不要修改任何文件')
  const base2 = { kind: 'enter', messages: p2.messages }
  assert.equal(await h2.run(p2, base2), base2)
  assert.equal(h2.calls.length, 1, '白名单服务缺失不得影响评审流程')
})
