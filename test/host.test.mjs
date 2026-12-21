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

function sessionProgress(tmp, sid = 's1') {
  return path.join(tmp, '.agent-team', 'sessions', encodeURIComponent(sid), 'PROGRESS.md')
}

function sessionRouteState(tmp, sid = 's1') {
  return path.join(path.dirname(sessionProgress(tmp, sid)), 'route-state.json')
}

function sessionActiveRoute(tmp, sid = 's1') {
  return path.join(path.dirname(sessionProgress(tmp, sid)), 'active-route.json')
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
    workerReasoningEffort: '',
    verbose: true,
    autoLog: false,
    maxSubagents: 4,
    reviewTimeoutMs: 45000,
    minReviewChars: 4,
    progressFile: '.agent-team/sessions/{sessionId}/PROGRESS.md',
    progressMaxChars: 60000,
    progressMaxEntries: 24,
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
      async resolveModelInfo(provider, model) {
        if (typeof options.resolveModelInfo === 'function') return options.resolveModelInfo(provider, model)
        return options.modelInfo?.[provider]?.[model] || {}
      },
      stream(request) {
        calls.push(request)
        const script = scripts.shift()
        if (!script) throw new Error('unexpected extra reviewer call')
        return (async function* () {
          if (script.wait) await script.wait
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

  const routeText = (sid = 's1', cwd = options.cwd) => contexts[0]
    ? contexts[0].text({ session: { id: sid, header: { cwd } } })
    : ''
  // 模拟 dsh-tools 的 tools/pre-execute waterfall：缺省下一环放行，可验证硬闸门。
  async function preTool(exec, next) {
    const fns = handlers.get('tools/pre-execute') || []
    assert.equal(fns.length, 1, 'expected exactly one pre-tool handler')
    const e = exec && exec.name ? exec : { name: exec.name, arguments: exec.arguments, agent: exec.agent }
    return await fns[0](e, next || (async () => ({ kind: 'allow' })))
  }
  const ready = Promise.resolve(host.apply(ctx, config))
  return {
    ctx, config, calls, followups, selections, handlers, contexts, agents,
    makeAgent, payload, run, routeText, preTool, ready, subagentCatalogs, subagentProjectionReads,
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
  const expectedPath = sessionProgress(tmp, 's-l2')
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
  // 活跃路由现在独立于真实进度文件持久化，供热重载/重启后的硬闸门立即使用；建议模式仍不得创建进度文件或续接状态。
  assert.equal(fs.existsSync(path.join(tmp, '.agent-team')), true)
  assert.equal(fs.existsSync(sessionActiveRoute(tmp, 's1')), true)
  assert.equal(fs.existsSync(sessionProgress(tmp, 's1')), false)
  assert.equal(fs.existsSync(path.join(tmp, '.agent-team', 'PROGRESS.md')), false)
  assert.equal(fs.existsSync(sessionRouteState(tmp, 's1')), false)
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
  assert.equal(rec.progressPath, sessionProgress(tmp, 's-resume'))
  const text = h.routeText('s-resume')
  assert.match(text, /\[编排指令 · L2 多Agent协作模式/)
  assert.match(text, /恢复中断前/)
  assert.match(text, /架构师/)
  assert.equal(h.selections.length, 0)
  assert.equal(h.followups.length, 0)
  assert.equal(fs.existsSync(sessionRouteState(tmp, 's-resume')), true)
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
  assert.equal(rec.progressPath, sessionProgress(tmp, 's-restart'))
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

test('进度文件按会话隔离：同一 cwd 的新会话不覆盖旧会话，产物索引与进度互不可见', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-sync-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const h = makeHarness({ cwd: tmp, scripts: [l2] })
  t.after(() => h.dispose())
  const agent = h.makeAgent('s-old')
  await h.run(h.payload(agent, '请团队并行梳理、实现并验收这个多模块改动'))
  const file = sessionProgress(tmp, 's-old')
  let text = fs.readFileSync(file, 'utf8')
  assert.match(text, /会话 ID：s-old/)
  assert.match(text, /\| 1 \| 架构师 \| [^|]* \| 进行中 \|/, '初始化即进行中')

  // 模拟子 Agent 在旧任务里改状态、补产物与进度记录
  text = text
    .replace(/\| 1 \| 架构师 \| [^|]* \| [^|]* \|/, '| 1 | 架构师 | 梳理模块边界与实施顺序 | 已完成 |')
    .replace('| （待主 Agent 补充） | | | |', '| 设计文档 | docs/design.md | 架构师 | 已完成 |')
    + '\n- 架构师：模块边界设计完成\n'
  fs.writeFileSync(file, text, 'utf8')

  // 同 cwd 的新会话发布新 L2 路由 → 写它自己的进度文件，旧会话文件保持原样
  const h2 = makeHarness({ cwd: tmp, scripts: [l2] })
  t.after(() => h2.dispose())
  const agent2 = h2.makeAgent('s-new')
  await h2.run(h2.payload(agent2, '请团队并行梳理、实现并验收这个多模块改动'))
  const newFile = sessionProgress(tmp, 's-new')
  assert.notEqual(newFile, file, '同 cwd 不同会话必须使用不同进度文件')
  const updated = fs.readFileSync(newFile, 'utf8')
  assert.match(updated, /会话 ID：s-new/)
  assert.doesNotMatch(updated, /会话 ID：s-old/)
  assert.match(updated, /\| 1 \| 架构师 \| 梳理模块边界与实施顺序 \| 进行中 \|/, '新会话从进行中开始')
  assert.match(updated, /\| 2 \| 验收者 \| 复核实现并运行回归测试 \| 进行中 \|/)
  assert.doesNotMatch(updated, /设计文档/, '旧会话的产物索引对新会话不可见')
  assert.doesNotMatch(updated, /架构师：模块边界设计完成/, '旧会话的进度记录对新会话不可见')
  const oldAfter = fs.readFileSync(file, 'utf8')
  assert.equal(oldAfter, text, '旧会话文件必须原样保留，不被新会话改写')
  assert.match(oldAfter, /会话 ID：s-old/)
  assert.match(oldAfter, /设计文档/, '旧会话产物索引保留')
  assert.match(oldAfter, /架构师：模块边界设计完成/, '旧会话进度区保留')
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
  const file = sessionProgress(tmp, 's-keep')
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
  const file = sessionProgress(tmp, 's-round')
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
  const file = sessionProgress(tmp, 's-parent')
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
  const file = sessionProgress(tmp, 's-parent')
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
  const file = sessionProgress(tmp, 's-parent')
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
  const file = sessionProgress(tmp, 's-parent')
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
  const file = sessionProgress(tmp, 's-parent')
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
  const file = sessionProgress(tmp, 's-parent')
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
  const file = sessionProgress(tmp, 's-parent')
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
  const file = sessionProgress(tmp, 's-parent')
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


// ───────── L2 硬闸门 / 思考等级 / 进度归档 新增回归 ─────────

// 激活当前会话的 L2/auto/ok 路由，返回真实 tools/pre-execute 闸门可用的 agent 与进度路径。
async function activateL2(t, options = {}) {
  const { config, sid = 's-gate', ...rest } = options
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-gate-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const h = makeHarness({
    cwd: tmp, scripts: [l2],
    mainProvider: 'orgp', mainModel: 'orchestrator-model',
    config, ...rest,
  })
  t.after(() => h.dispose())
  const agent = h.makeAgent(sid)
  await h.ready // 带 subagentCatalogs 时 apply 会异步注册会话投影，先等插件就绪再走 pre-step。
  await h.run(h.payload(agent, '请团队并行梳理、实现并验收这个多模块改动'))
  await waitFor(() => h.record(sid)?.level === 'L2', 'L2 route record')
  return { tmp, h, agent, sid, file: sessionProgress(tmp, sid) }
}

test('L2 硬闸门：除 PTC 根载体外所有执行类工具与越界路径被 deny，仅协作工具和当前会话进度读写放行', async (t) => {
  const { tmp, h, agent, sid, file } = await activateL2(t)
  const at = (name, args = {}) => ({ name, arguments: args, agent })

  const denied = [
    ['read', { file_path: path.join(tmp, 'secret.txt') }],
    ['edit', { file_path: path.join(tmp, 'src.js'), old_string: 'a', new_string: 'b' }],
    ['write', { file_path: path.join(tmp, 'src.js'), content: 'x' }],
    ['grep', { pattern: 'secret' }],
    ['glob', { pattern: '**/*' }],
    ['pwsh', { command: 'Get-ChildItem' }],
    ['apply_patch', { input: '*** Begin Patch' }],
    ['web_search', { queries: ['x'] }],
    ['web_fetch', { url: 'https://example.com' }],
    ['mcp_demo', {}],
  ]
  for (const [name, args] of denied) {
    const decision = await h.preTool(at(name, args))
    assert.equal(decision.kind, 'deny', name + ' 应被 L2 硬闸门拒绝')
    assert.match(decision.reason, /L2 编排者（老板）.*请用 subagent 派给 worker.*只允许读写本会话 PROGRESS\.md/s)
  }
  // PTC 的最外层 run_code 是承载桥；程序内带 parent 的 run_code 仍不是白名单执行工具。
  assert.equal((await h.preTool(at('run_code', { code: 'await tools.list_agents({})' }))).kind, 'allow', '无 parent 的 run_code 根调用应作为 PTC 载体放行')
  const innerCode = await h.preTool({
    ...at('run_code', { code: '1' }),
    parent: { token: { owner: 'ptc-owner' }, host: undefined }, rootCallId: 'outer-run-code-1',
  })
  assert.equal(innerCode.kind, 'deny', '带 parent 的内层 run_code 仍被拒绝')

  // 当前会话 PROGRESS.md：绝对路径与相对会话 cwd 的路径都按归一化结果精确放行。
  const rel = path.relative(tmp, file)
  for (const [name, args] of [
    ['read', { file_path: file }],
    ['read', { file_path: rel }],
    ['edit', { file_path: file, old_string: 'a', new_string: 'b' }],
    ['write', { file_path: file, content: 'x' }],
  ]) {
    assert.equal((await h.preTool(at(name, args))).kind, 'allow', name + ' 读写当前进度应放行')
  }

  // 其它会话的合法进度文件、路径遍历、同 sid 的其它 cwd 都不得放行。
  const other = sessionProgress(tmp, 'other-session')
  const traversal = '.agent-team/sessions/' + encodeURIComponent(sid) + '/../other-session/PROGRESS.md'
  const otherCwd = path.join(tmp, 'other-cwd', '.agent-team', 'sessions', encodeURIComponent(sid), 'PROGRESS.md')
  for (const target of [other, traversal, otherCwd]) {
    assert.equal((await h.preTool(at('read', { file_path: target }))).kind, 'deny', '越界路径应拒绝：' + target)
  }

  // 协作工具全放行（空思考等级配置下，调用 subagent 要省略 reasoning_effort）。
  const sub = { description: '[分工1] 架构师', prompt: '梳理模块边界', provider: 'workp', model: 'worker-model' }
  for (const [name, args] of [
    ['subagent', sub],
    ['send_message', { agent: 'worker-1', message: '请汇报进度' }],
    ['list_agents', {}],
    ['ask_user_question', { questions: [] }],
    ['wait_agent', { timeout_ms: 10000 }],
    ['timeline_list', {}],
    ['timeline_queue', { prompt: 'x' }],
  ]) {
    assert.equal((await h.preTool(at(name, args))).kind, 'allow', name + ' 属编排协作工具')
  }
  const wrongDefault = await h.preTool(at('subagent', { ...sub, reasoning_effort: 'high' }))
  assert.equal(wrongDefault.kind, 'deny', '配置为空时必须省略 reasoning_effort')
  assert.match(wrongDefault.reason, /请省略 reasoning_effort 参数/)

  // 下游拒绝原样传递；判定自身异常 fail-open，不能弄坏正常工具链。
  assert.deepEqual(
    await h.preTool(at('send_message', { agent: 'worker-1', message: 'x' }), async () => ({ kind: 'deny', reason: 'downstream' })),
    { kind: 'deny', reason: 'downstream' },
  )
  const broken = { name: 'read', arguments: {}, get agent() { throw new Error('gate boom') } }
  assert.equal((await h.preTool(broken)).kind, 'allow', '闸门异常必须 fail-open')
})

test('L2 硬闸门只作用于当前 L2/auto 编排会话：L0、L1、advice、worker 子会话与无记录会话均放行', async (t) => {
  {
    const h = makeHarness({
      mainProvider: 'workp', mainModel: 'worker-model', scripts: [l1],
      config: { workerReasoningEffort: 'high' },
    })
    t.after(() => h.dispose())
    const agent = h.makeAgent('s-l1')
    await h.run(h.payload(agent, '请直接完成这个中等复杂度的改动'))
    assert.equal(h.record('s-l1').level, 'L1')
    assert.equal((await h.preTool({ name: 'pwsh', arguments: { command: 'echo ok' }, agent })).kind, 'allow')
    assert.equal((await h.preTool({ name: 'run_code', arguments: { code: '1' }, agent })).kind, 'allow')
    assert.doesNotMatch(h.routeText('s-l1'), /你是老板|reasoning_effort|tools\/pre-execute/)
  }
  {
    const h = makeHarness({ scripts: [l0], config: { workerReasoningEffort: 'high' } })
    t.after(() => h.dispose())
    const agent = h.makeAgent('s-l0')
    await h.run(h.payload(agent, '请解释事件循环，不要修改任何文件'))
    assert.equal(h.record('s-l0').level, 'L0')
    assert.equal((await h.preTool({ name: 'read', arguments: { file_path: 'anything.txt' }, agent })).kind, 'allow')
    assert.equal((await h.preTool({ name: 'run_code', arguments: { code: '1' }, agent })).kind, 'allow')
  }
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-gate-advice-'))
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
    const h = makeHarness({ cwd: tmp, scripts: [l2], config: { mode: 'advice', workerReasoningEffort: 'high' } })
    t.after(() => h.dispose())
    const agent = h.makeAgent('s-advice')
    await h.run(h.payload(agent, '请团队并行梳理、实现并验收这个多模块改动'))
    assert.equal(h.record('s-advice').mode, 'advice')
    assert.equal((await h.preTool({ name: 'pwsh', arguments: { command: 'echo ok' }, agent })).kind, 'allow')
    assert.equal((await h.preTool({ name: 'run_code', arguments: { code: '1' }, agent })).kind, 'allow')
    assert.equal((await h.preTool({ name: 'subagent', arguments: {}, agent })).kind, 'allow')
  }
  {
    const h = makeHarness()
    t.after(() => h.dispose())
    const agent = h.makeAgent('s-none')
    assert.equal((await h.preTool({ name: 'read', arguments: { file_path: 'x' }, agent })).kind, 'allow')
    assert.equal((await h.preTool({ name: 'run_code', arguments: { code: '1' }, agent })).kind, 'allow')
  }
  {
    const { tmp, h, sid } = await activateL2(t)
    const child = { session: { id: sid, header: { cwd: tmp, origin: 'subagent' } } }
    assert.equal((await h.preTool({ name: 'read', arguments: { file_path: path.join(tmp, 'child.txt') }, agent: child })).kind, 'allow')
    assert.equal((await h.preTool({ name: 'pwsh', arguments: { command: 'echo child' }, agent: child })).kind, 'allow')
    assert.equal((await h.preTool({ name: 'run_code', arguments: { code: '1' }, agent: child })).kind, 'allow')
    const childAgent = h.makeAgent('worker-child-other-id', { cwd: tmp, origin: 'subagent' })
    assert.equal((await h.preTool({ name: 'pwsh', arguments: { command: 'echo child' }, agent: childAgent })).kind, 'allow')
    assert.equal((await h.preTool({ name: 'run_code', arguments: { code: '1' }, agent: childAgent })).kind, 'allow')
  }
  {
    const { h, tmp } = await activateL2(t)
    h.config.enabled = false
    assert.equal((await h.preTool({ name: 'read', arguments: { file_path: path.join(tmp, 'x') }, agent: h.agents.get('s-gate') })).kind, 'allow')
    assert.equal((await h.preTool({ name: 'run_code', arguments: { code: '1' }, agent: h.agents.get('s-gate') })).kind, 'allow')
  }
})

// 动态能力为 supported 的 worker 目录；思考等级 high 由权威 resolver 明确给出。
const reasoningWorkerCatalog = {
  providers: [{ id: 'workp', name: '工作模型供应商' }],
  models: { workp: [{ id: 'worker-model', name: 'Worker Model' }] },
  modelInfo: {
    workp: {
      'worker-model': {
        id: 'worker-model', provider: 'workp', name: 'Worker Model',
        reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
      },
    },
  },
}

test('PTC 外层 run_code 仅作承载桥：根放行，内层 tools.* 仍逐次受白名单、当前进度与思考等级硬约束', async (t) => {
  const { tmp, h, agent, file } = await activateL2(t, {
    config: { workerReasoningEffort: 'high' }, ...reasoningWorkerCatalog,
  })
  const root = await h.preTool({ name: 'run_code', arguments: { code: 'await tools.list_agents({})' }, agent })
  assert.equal(root.kind, 'allow', '有效 L2 路由下最外层 run_code 应作为 PTC 传输载体放行')
  assert.equal((await h.preTool({ name: 'run_code', arguments: { code: '1' }, agent, parent: null })).kind, 'deny',
    '只有真正的根调用（parent === undefined）才可走载体放行，带 parent 字段的伪造值不行')

  // 与 dsh-tool-registry-ptc 的真实内层调用同形：真实工具名、同一 agent、parent 存在、共享 rootCallId。
  const inner = (name, args = {}) => ({
    name, arguments: args, agent,
    parent: { token: { owner: 'ptc-owner' }, host: undefined },
    rootCallId: 'outer-run-code-1',
  })
  const read = (file_path) => inner('read', { file_path })
  const write = (file_path) => inner('write', { file_path, content: 'x' })
  const edit = (file_path) => inner('edit', { file_path, old_string: 'a', new_string: 'b' })
  const sub = (extra = {}) => inner('subagent', {
    description: '[分工1] 架构师', prompt: '梳理模块边界', provider: 'workp', model: 'worker-model', ...extra,
  })

  for (const exec of [
    inner('list_agents', {}), inner('send_message', { agent: 'worker-1', message: '进度' }),
    inner('ask_user_question', { questions: [] }), inner('wait_agent', { timeout_ms: 10000 }),
    inner('timeline_list', {}), inner('timeline_queue', { prompt: 'x' }),
    read(file), edit(file), write(file), sub({ reasoning_effort: 'high' }),
  ]) {
    assert.equal((await h.preTool(exec)).kind, 'allow', '内层白名单/当前 PROGRESS 应放行：' + exec.name)
  }
  for (const exec of [
    inner('run_code', { code: '1' }), inner('pwsh', { command: 'Get-ChildItem' }), inner('grep', { pattern: 'secret' }),
    inner('glob', { pattern: '**/*' }), inner('apply_patch', { input: '*** Begin Patch' }),
    inner('web_search', { queries: ['x'] }), inner('mcp_demo', {}),
    read(path.join(tmp, 'secret.txt')), write(path.join(tmp, 'src.js')), edit(path.join(tmp, 'src.js')),
    read(sessionProgress(tmp, 'other-session')), write(sessionProgress(tmp, 'other-session')),
    sub(), sub({ reasoning_effort: 'low' }), sub({ reasoning_effort: '' }),
  ]) {
    const decision = await h.preTool(exec)
    assert.equal(decision.kind, 'deny', '内层不放宽执行类工具/越界进度/错误思考等级：' + exec.name)
  }
})

test('活跃路由持久化：插件实例重建后不发消息/不跑 pre-step，直接调用工具闸门仍按原 L2 规则判定并恢复完整指令', async (t) => {
  const options = {
    mainProvider: 'orgp', mainModel: 'orchestrator-model',
    config: { workerReasoningEffort: 'high' }, ...reasoningWorkerCatalog,
  }
  const { tmp, h: oldHost, sid } = await activateL2(t, options)
  const originalText = oldHost.routeText(sid)
  assert.equal(oldHost.record(sid).level, 'L2')
  assert.match(originalText, /reasoning_effort=high/)
  oldHost.dispose()

  const h = makeHarness({ cwd: tmp, ...options })
  t.after(() => h.dispose())
  await h.ready
  assert.equal(h.calls.length, 0, '恢复不得触发评审')
  const activeFile = sessionActiveRoute(tmp, sid)
  const persisted = JSON.parse(fs.readFileSync(activeFile, 'utf8'))
  assert.equal(persisted.active, true)
  assert.equal(persisted.sessionId, sid)
  assert.equal(persisted.record.level, 'L2')

  // 新的插件实例：这里第一次操作就是 tools/pre-execute。没有新用户消息，也没有先调用上下文读取。
  const agent = h.makeAgent(sid)
  const at = (name, args = {}, who = agent) => ({ name, arguments: args, agent: who })
  const file = sessionProgress(tmp, sid)
  for (const [name, args] of [
    ['read', { file_path: path.join(tmp, 'secret.txt') }],
    ['edit', { file_path: path.join(tmp, 'src.js'), old_string: 'a', new_string: 'b' }],
    ['write', { file_path: path.join(tmp, 'src.js'), content: 'x' }],
    ['grep', { pattern: 'secret' }],
    ['glob', { pattern: '**/*' }],
    ['pwsh', { command: 'Get-ChildItem' }],
    ['apply_patch', { input: '*** Begin Patch' }],
    ['web_search', { queries: ['x'] }],
    ['web_fetch', { url: 'https://example.com' }],
    ['mcp_remote', {}],
  ]) {
    assert.equal((await h.preTool(at(name, args))).kind, 'deny', '重启/热重载后 ' + name + ' 仍应被 deny')
  }
  assert.equal((await h.preTool(at('run_code', { code: 'await tools.list_agents({})' }))).kind, 'allow', '重载后 PTC 根 run_code 仍作为载体放行')
  for (const [name, args] of [
    ['read', { file_path: file }],
    ['read', { file_path: path.relative(tmp, file) }],
    ['edit', { file_path: file, old_string: 'a', new_string: 'b' }],
    ['write', { file_path: file, content: 'x' }],
  ]) {
    assert.equal((await h.preTool(at(name, args))).kind, 'allow', '恢复后仅当前会话 PROGRESS 的读写放行：' + name)
  }
  for (const target of [sessionProgress(tmp, 'other-session'), path.join(tmp, 'secret.txt')]) {
    assert.equal((await h.preTool(at('read', { file_path: target }))).kind, 'deny')
  }

  const subagentArgs = { description: '[分工1] 架构师', prompt: '梳理模块边界', provider: 'workp', model: 'worker-model' }
  for (const supplied of [undefined, '', 'low', 'max']) {
    const decision = await h.preTool(at('subagent', { ...subagentArgs, ...(supplied === undefined ? {} : { reasoning_effort: supplied }) }))
    assert.equal(decision.kind, 'deny', '重载后缺参/错参仍 deny：' + String(supplied))
    assert.match(decision.reason, /reasoning_effort=high/)
  }
  for (const [name, args] of [
    ['subagent', { ...subagentArgs, reasoning_effort: 'high' }],
    ['send_message', { agent: 'worker-1', message: '请汇报进度' }],
    ['list_agents', {}],
    ['ask_user_question', { questions: [] }],
    ['wait_agent', { timeout_ms: 10000 }],
    ['timeline_list', {}],
    ['timeline_queue', { prompt: 'x' }],
  ]) {
    assert.equal((await h.preTool(at(name, args))).kind, 'allow', '重载后协作工具仍放行：' + name)
  }

  // 在闸门已完成惰性恢复之后，路由上下文也必须完整回来（同一份老板契约、当前会话路径、动态等级）。
  assert.equal(h.routeText(sid), originalText)
  assert.match(h.routeText(sid), /你是老板/)
  assert.match(h.routeText(sid), /tools\/pre-execute/)
  assert.match(h.routeText(sid), /reasoning_effort=high/)
  assert.ok(h.routeText(sid).includes(file))

  // 同 cwd 的其它会话以及 worker 子会话不受这份持久化 L2 路由影响。
  const other = h.makeAgent('s-other-session')
  assert.equal((await h.preTool(at('read', { file_path: path.join(tmp, 'secret.txt') }, other))).kind, 'allow')
  assert.equal(h.routeText('s-other-session'), '')
  const child = h.makeAgent('s-child-session', { cwd: tmp, origin: 'subagent' })
  assert.equal((await h.preTool(at('read', { file_path: path.join(tmp, 'secret.txt') }, child))).kind, 'allow')
  assert.equal((await h.preTool(at('pwsh', { command: 'echo child' }, child))).kind, 'allow')
})
test('L2 老板契约措辞完整：职责、强制派发、硬拦截、只读当前进度与强制约束声明', async (t) => {
  const { h, file } = await activateL2(t, { config: { workerReasoningEffort: '' } })
  const text = h.routeText('s-gate')
  for (const phrase of [
    '你是老板，是本任务的 L2 编排者',
    '理解需求、定分工、派工、验收整合和维护进度',
    '必须先把调整写入本会话 PROGRESS.md',
    '每个分工用一个子 Agent',
    'subagent 工具每次调用同时传 provider=',
    '必须使用 subagent 工具实际分派',
    '用 send_message、list_agents 跟进 worker',
    '验收并整合',
    '维护本会话进度',
    '禁止亲自调用 read、grep、glob、pwsh、edit、write、apply_patch、web 搜索/抓取、MCP',
    '插件已注册 tools/pre-execute 硬闸门',
    '原生工具直调（非 PTC）',
    'PTC（模型直接只能看见 run_code）',
    'run_code 是插件认可的承载桥',
    '只可在程序中通过 SDK 调用 tools.subagent',
    'tools.read 并指定上方给出的本会话绝对路径',
    '禁止借 run_code 使用任何直接文件、进程、网络或代码 API',
    'import("node:fs")、child_process、process、fetch、eval',
    'read/edit/write 当前会话 PROGRESS.md；实验记录开关开启时，还允许 read/edit/write 上方注入的本会话实验记录文件',
    '你是 L2 lead，自身只读写本会话 PROGRESS.md 与实验记录开关开启时的本会话实验记录文件',
    'L2 lead 自身不得读写 archive/',
    '需留档的旧进度记录应委派子 Agent 写入同会话 archive/ 并核对',
    '再由 lead 用精确 edit 清理进度区',
    '实验记录开关开启时，还允许 read/edit/write 上方注入的本会话实验记录文件',
    '每次调用必须省略 reasoning_effort 参数',
    '不得代做',
    '不要使用 subagent_fork',
    '9. 本指令是插件对编排者的强制约束（不是用户需求正文），必须无条件遵守；用户需求以上方用户消息为准。',
    // 子 Agent 结束后的自动更新与陈旧锚点恢复：这些规则必须出现在真实注入的 L2 指令中，而不是只写在文档里。
    'worker 完成后先重新读取本会话最新 PROGRESS.md',
    '子 Agent 开始/结束后插件会自动把分工表对应角色状态更新',
    '收到子 Agent 完成通知后，必须先重新读取本会话最新 PROGRESS.md，再决定是否需要编辑',
    '若状态已自动正确，不要重复 edit，直接继续派工/验收',
    'old_string 必须取刚读到的当前正文中唯一、连续、逐字一致的字面片段',
    'new_string 必须与 old_string 不同',
    '若 tools.edit 返回 old_string was not found（FS_EDIT_NOT_FOUND / ToolCallError）',
    '此次 edit 未修改文件（原子拒绝）',
    '这不是 L2 闸门误拒，也不是权限问题',
    '重新 read 最新正文、更新锚点，只对仍需要的独立步骤重试',
    '已自动完成或已自动更新的状态直接跳过',
    '不得改用模糊替换，也不得用 write 重写整份 PROGRESS 来绕过',
    '不要把分工表状态更新和派发 subagent、写文件等有副作用的操作绑在同一个无异常处理的 PTC 脚本里',
    '终止整段 run_code、阻断整个派发',
    '请把状态更新独立调用，或在确认可恢复的条件下做局部防护',
    '不要盲目整段重跑已产生副作用的脚本',
    '权限拒绝等其它错误必须如实上报，不得吞掉',
  ]) assert.ok(text.includes(phrase), 'L2 指令缺少：' + phrase)
  assert.ok(!text.includes('当前会话 archive/ 下直接留档文件'), 'L2 指令不得再允许 lead 自己读写 archive/')
  assert.ok(text.includes(file), '指令必须给出当前会话进度绝对路径')
  assert.doesNotMatch(text, /reasoning_effort=default/)
})

// 测试内的最小字面编辑模型：模拟 DSH tools.edit 的 old_string 字面匹配语义（必须唯一、连续、逐字出现；
// 0 次匹配即 not found；失败不产生新正文）。它不是 DSH 的真实 edit handler，也不是 Electron/真实会话端到端测试。
function literalEditOrThrow(text, oldString, newString) {
  assert.equal(typeof oldString, 'string')
  assert.equal(typeof newString, 'string')
  assert.notEqual(oldString, newString, 'old_string 与 new_string 必须不同')
  const at = text.indexOf(oldString)
  if (at < 0) {
    const err = new Error('old_string was not found in PROGRESS.md')
    err.name = 'ToolCallError'
    err.code = 'FS_EDIT_NOT_FOUND'
    throw err
  }
  assert.equal(text.indexOf(oldString, at + oldString.length), -1, 'old_string 必须在当前正文中唯一')
  return text.slice(0, at) + newString + text.slice(at + oldString.length)
}

test('陈旧锚点回归：子Agent结束后插件自动更新分工表，旧行字面不可用且不写入；重读后已自动完成则跳过重复编辑，新锚点仍可完成独立编辑', async (t) => {
  const { h, agent, file } = await activateL2(t, {
    config: { autoLog: true },
    subagentCatalogs: {
      's-gate': [{ id: 'sub-aaa', label: '[分工1] 架构师', name: 'architect', mode: 'spawn' }],
    },
  })
  const template = fs.readFileSync(file, 'utf8')
  assert.ok(template.includes('提示（状态自动更新）'), '新建 PROGRESS 模板顶部必须有状态自动更新与先重读提示')
  assert.match(template, /编辑前先重新读取本文件最新正文/)
  assert.match(template, /状态已自动正确就不要重复 edit/)
  assert.match(template, /old_string was not found 表示未写入（不是闸门误拒）/)

  const start = h.handlers.get('subagent/start')[0]
  const end = h.handlers.get('subagent/end')[0]
  // 父编排派工前读到的旧快照：row1 仍是「进行中」。
  const staleBefore = fs.readFileSync(file, 'utf8')
  const staleAnchor = '| 1 | 架构师 | 梳理模块边界与实施顺序 | 进行中 |'
  assert.ok(staleBefore.includes(staleAnchor), '旧快照应包含派工前的进行中行')
  start(subStartInfo('sub-aaa', { runId: 'r1', parentSessionId: 's-gate' }))
  end(subEndInfo('sub-aaa', 'completed', { runId: 'r1', parentSessionId: 's-gate', lastAssistantMessage: [{ type: 'text', text: '方案已交付' }] }))
  const autoUpdated = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(autoUpdated, '架构师'), '已完成', 'onSubEnd 自动把分工表 row1 改为已完成')
  assert.ok(autoUpdated.includes('### [subagent/end]'), 'onSubEnd 自动追加 end 记录')
  assert.match(autoUpdated, /- 提示：插件已自动把对应角色状态更新为「已完成」；编排者请先重读最新 PROGRESS\.md，状态已自动正确则跳过重复 edit/)
  assert.equal(autoUpdated.includes(staleAnchor), false, '自动更新后旧行已不在当前正文中')

  // 1) 旧快照直接 edit：字面 0 次匹配 → 抛 FS_EDIT_NOT_FOUND；原子不写，磁盘保持自动更新后的正文。
  assert.throws(
    () => literalEditOrThrow(fs.readFileSync(file, 'utf8'), staleAnchor, '| 1 | 架构师 | 梳理模块边界与实施顺序 | 已完成 | 修订备注 |'),
    (err) => err.name === 'ToolCallError' && err.code === 'FS_EDIT_NOT_FOUND' && /old_string was not found/.test(err.message),
  )
  assert.equal(fs.readFileSync(file, 'utf8'), autoUpdated, 'not found 时不得写入任何内容')
  // 陈旧锚点的 edit 仍被 L2 闸门放行：拒写来自 edit 的字面匹配，不是 L2 误拒或权限问题。
  const gate = await h.preTool({
    name: 'edit',
    arguments: { file_path: file, old_string: staleAnchor, new_string: '| 1 | 架构师 | 梳理模块边界与实施顺序 | 已完成 | 修订备注 |' },
    agent,
  })
  assert.equal(gate.kind, 'allow', '当前会话 PROGRESS 的 edit 仍被 L2 白名单放行，not found 与闸门无关')

  // 2) 收到完成通知后先重读最新正文：row1 已被插件自动改为已完成，重复编辑应跳过，正文保持不变。
  const reread = fs.readFileSync(file, 'utf8')
  assert.equal(rowStatusOf(reread, '架构师'), '已完成')
  assert.equal(reread, autoUpdated, '已自动正确时跳过重复 edit，正文与事件条目均不重复')
  assert.equal((reread.match(/\| 1 \| 架构师 \|/g) || []).length, 1, '分工表不重复')
  assert.equal((reread.match(/^### \[subagent\/end\]/gm) || []).length, 1, 'end 记录只有一条')

  // 3) 仍需要的独立步骤：用刚重读到的唯一、连续、逐字一致锚点，新锚点编辑成功且不破坏自动更新的状态。
  const freshArtifactAnchor = '| （待主 Agent 补充） | | | |'
  assert.ok(reread.includes(freshArtifactAnchor), '重读后的当前正文仍包含待补充的产物索引占位行')
  const edited = literalEditOrThrow(reread, freshArtifactAnchor, '| 架构方案 | out/arch.md | 架构师 | 已完成 |')
  fs.writeFileSync(file, edited, 'utf8')
  const finalText = fs.readFileSync(file, 'utf8')
  assert.match(finalText, /\| 架构方案 \| out\/arch\.md \| 架构师 \| 已完成 \|/, '重读并用新锚点可完成仍需要的独立编辑')
  assert.equal(rowStatusOf(finalText, '架构师'), '已完成', '自动更新的分工表状态保持不变')
  assert.equal(finalText.includes(freshArtifactAnchor), false)
  assert.equal(rowStatusOf(finalText, '验收者'), '进行中', '其他分工行不受影响')
})

test('子 Agent 思考等级取模型目录动态能力：L2 指令真实带值，漏传/错传被 deny，非法配置不生效', async (t) => {
  const { h, agent } = await activateL2(t, {
    config: { workerReasoningEffort: 'high' },
    providers: [{ id: 'workp', name: '工作模型供应商' }],
    models: { workp: [{ id: 'worker-model', name: 'Worker Model' }] },
    modelInfo: {
      workp: {
        'worker-model': {
          reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
        },
      },
    },
  })
  const text = h.routeText('s-gate')
  assert.match(text, /provider=workp/)
  assert.match(text, /model=worker-model/)
  assert.match(text, /和 reasoning_effort=high（用户在设置中选择的子 Agent 思考等级，每次调用必须原样传入/)
  assert.doesNotMatch(text, /必须省略 reasoning_effort 参数/)

  const call = (effort) => ({
    name: 'subagent',
    arguments: {
      description: '[分工1] 架构师', prompt: '梳理模块边界', provider: 'workp', model: 'worker-model',
      ...(effort === undefined ? {} : { reasoning_effort: effort }),
    },
    agent,
  })
  for (const supplied of [undefined, '', 'low', 'max']) {
    const decision = await h.preTool(call(supplied))
    assert.equal(decision.kind, 'deny', '非 high 或缺省都应拒绝：' + String(supplied))
    assert.match(decision.reason, /reasoning_effort=high/)
    assert.match(decision.reason, /请补上或改正后重试/)
  }
  assert.equal((await h.preTool(call('high'))).kind, 'allow', '传入用户选择的 high 应放行')

  h.config.workerReasoningEffort = 'max'
  assert.equal((await h.preTool(call(undefined))).kind, 'allow', '目录不支持的等级不得生效')
  assert.equal((await h.preTool(call('max'))).kind, 'deny', '非法配置不得成为可用等级')
  h.config.workerReasoningEffort = 'low'
  assert.equal((await h.preTool(call('low'))).kind, 'allow')
  assert.equal((await h.preTool(call('high'))).kind, 'deny')
})

test('思考等级能力三态：明确非推理与未知都不生成等级，指令与闸门统一要求省略 reasoning_effort', async (t) => {
  const workerCatalog = {
    providers: [{ id: 'workp', name: '工作模型供应商' }],
    models: { workp: [{ id: 'worker-model', name: 'Worker Model' }] },
  }
  const checkOmitted = async (h, agent, sid = 's-gate') => {
    const text = h.routeText(sid)
    assert.ok(text.includes('必须省略 reasoning_effort 参数'), '未知/不支持时指令必须要求省略')
    assert.doesNotMatch(text, /必须原样传入|reasoning_effort=(?:minimal|low|medium|high|max|default)/)
    const args = { description: '[分工1] 架构师', prompt: '梳理模块边界', provider: 'workp', model: 'worker-model' }
    assert.equal((await h.preTool({ name: 'subagent', arguments: args, agent })).kind, 'allow', '省略 reasoning_effort 才允许')
    for (const effort of ['', 'high', 'max', 'low']) {
      const decision = await h.preTool({ name: 'subagent', arguments: { ...args, reasoning_effort: effort }, agent })
      assert.equal(decision.kind, 'deny', '不得为未知/不支持能力接受自造等级：' + effort)
      assert.match(decision.reason, /请省略 reasoning_effort 参数/)
    }
  }

  // ② 明确不支持：resolveModelInfo 成功且返回真实模型信息，但没有 reasoning 能力。
  const plainInfo = { id: 'worker-model', provider: 'workp', name: 'Worker Model' }
  {
    const { h, agent, sid } = await activateL2(t, {
      config: { workerReasoningEffort: 'high' }, ...workerCatalog,
      modelInfo: { workp: { 'worker-model': plainInfo } },
    })
    await checkOmitted(h, agent, sid)
  }
  // ② 明确不支持：reasoning 元数据存在，但可选等级为空。
  {
    const { h, agent, sid } = await activateL2(t, {
      config: { workerReasoningEffort: 'max' }, ...workerCatalog,
      modelInfo: { workp: { 'worker-model': { ...plainInfo, reasoning: { efforts: [] } } } },
    })
    await checkOmitted(h, agent, sid)
  }

  // ③ 未知：目录可读但没有逐模型元数据（resolver 返回空对象）。
  {
    const { h, agent, sid } = await activateL2(t, { config: { workerReasoningEffort: 'high' }, ...workerCatalog })
    await checkOmitted(h, agent, sid)
  }
  // ③ 未知：resolver 明确返回 null / 抛异常。
  for (const [, resolveModelInfo] of [
    ['null', async () => null],
    ['throw', async () => { throw new Error('catalog temporarily unavailable') }],
  ]) {
    const { h, agent, sid } = await activateL2(t, {
      config: { workerReasoningEffort: 'high' }, ...workerCatalog, resolveModelInfo,
    })
    await checkOmitted(h, agent, sid)
  }
  // ③ 未知：当前运行版本没有 resolveModelInfo；模型目录列表本身不声明能力。
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-effort-noresolver-'))
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
    const h = makeHarness({
      cwd: tmp, scripts: [l2], mainProvider: 'orgp', mainModel: 'orchestrator-model',
      config: { workerReasoningEffort: 'high' }, ...workerCatalog,
    })
    t.after(() => h.dispose())
    await h.ready
    delete h.ctx.llm.resolveModelInfo
    const agent = h.makeAgent('s-gate')
    await h.run(h.payload(agent, '请团队并行梳理、实现并验收这个多模块改动'))
    await waitFor(() => h.record('s-gate')?.level === 'L2', 'L2 route without resolver')
    await checkOmitted(h, agent, 's-gate')
  }
  // ③ 未知：模型目录里找不到配置的 worker（listModels 未返回该模型）。
  {
    const { h, agent, sid } = await activateL2(t, {
      config: { workerReasoningEffort: 'high' },
      providers: [{ id: 'workp', name: '工作模型供应商' }], models: { workp: [] },
    })
    await checkOmitted(h, agent, sid)
  }
})

test('Config 暴露 workerReasoningEffort：默认空字符串可保存明确等级', async () => {
  const value = (x) => x && typeof x.get === 'function' ? x.get() : x
  const defaults = host.Config({})
  const saved = host.Config({ workerReasoningEffort: 'high' })
  assert.equal(value(defaults.workerReasoningEffort), '')
  assert.equal(value(saved.workerReasoningEffort), 'high')
  assert.equal(value(defaults.progressMaxChars), 60000)
  assert.equal(value(defaults.progressMaxEntries), 24)
  assert.equal(host.Config.dict.workerReasoningEffort.type, 'string')
  assert.equal(host.Config.dict.workerReasoningEffort.meta.volatile, true)
})

test('旧版共享 .agent-team/PROGRESS.md 原样保留：新会话只写自己的文件，不覆盖、不迁移旧档', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-legacy-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const legacy = path.join(tmp, '.agent-team', 'PROGRESS.md')
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  const legacyText = progressBody('s-shared', [
    { no: 1, role: '旧角色', task: '旧共享任务', status: '已完成' },
  ]) + '### 旧版共享进度\n- LEGACY_ONLY_MARKER_7c1\n'
  fs.writeFileSync(legacy, legacyText, 'utf8')
  const h = makeHarness({ cwd: tmp, scripts: [l2] })
  t.after(() => h.dispose())
  const agent = h.makeAgent('s-fresh')
  await h.run(h.payload(agent, '请团队并行梳理、实现并验收这个多模块改动'))
  const rec = h.record('s-fresh')
  assert.equal(rec.progressPath, sessionProgress(tmp, 's-fresh'))
  assert.notEqual(rec.progressPath, legacy)
  assert.equal(fs.readFileSync(legacy, 'utf8'), legacyText, 'legacy 文件必须原样保留')
  const fresh = fs.readFileSync(rec.progressPath, 'utf8')
  assert.match(fresh, /会话 ID：s-fresh/)
  assert.doesNotMatch(fresh, /LEGACY_ONLY_MARKER_7c1|旧角色|旧共享任务/, '新会话不得读到旧共享档内容')
})

test('progressFile 配置兼容：显式固定共享路径（无 {sessionId}）仍可被多个会话使用', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-fixed-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const fixed = path.join(tmp, '.agent-team', 'manual-shared', 'PROGRESS.md')
  const h = makeHarness({
    cwd: tmp, scripts: [l2, l2],
    mainProvider: 'orgp', mainModel: 'orchestrator-model',
    config: { progressFile: '.agent-team/manual-shared/PROGRESS.md' },
  })
  t.after(() => h.dispose())
  const a = h.makeAgent('s-fixed-a')
  await h.run(h.payload(a, '请团队并行梳理、实现并验收这个多模块改动'))
  const b = h.makeAgent('s-fixed-b')
  await h.run(h.payload(b, '请团队并行梳理、实现并验收另一个多模块改动'))
  assert.equal(h.record('s-fixed-a').progressPath, fixed)
  assert.equal(h.record('s-fixed-b').progressPath, fixed)
  assert.equal(fs.existsSync(fixed), true)
  assert.match(fs.readFileSync(fixed, 'utf8'), /会话 ID：s-fixed-b/)
  assert.equal(fs.existsSync(sessionProgress(tmp, 's-fixed-a')), false, '固定路径模式不应同时写默认会话路径')
})

test('同会话进度区条目超上限：最旧条目只移不删归档，主文件有界且保留头部/分工表/产物索引/最新条目', async (t) => {
  const { h, file } = await activateL2(t)
  assert.match(fs.readFileSync(file, 'utf8'), /## 三、进度区（追加记录）/)
  fs.appendFileSync(file, '### 手动记录\n- MANUAL_KEEP_MARKER_82f 用户手写内容\n\n', 'utf8')
  h.config.autoLog = true
  h.config.progressMaxEntries = 3
  h.config.progressMaxChars = 60000
  const start = h.handlers.get('subagent/start')[0]
  for (const id of ['entryAAA-old1', 'entryBBB-old2', 'entryCCC-new3']) start(subStartInfo(id, { runId: 'run-' + id, parentSessionId: 's-gate' }))
  const after = fs.readFileSync(file, 'utf8')
  assert.match(after, /会话 ID：s-gate/)
  assert.match(after, /## 一、分工表/)
  assert.match(after, /\| 1 \| 架构师 \|/)
  assert.match(after, /## 二、产物索引/)
  assert.match(after, /## 三、进度区/)
  assert.match(after, /> \[插件归档\] 本会话较早的 3 条记录已只移不删地归档到 archive\/PROGRESS-[^\s]+\.md/)
  assert.match(after, /entryCCC/, '最新条目留在主文件')
  assert.doesNotMatch(after, /MANUAL_KEEP_MARKER_82f|entryAAA|entryBBB/, '旧条目已从主文件移出')
  assert.equal((after.match(/^### /gm) || []).length, 1, '主文件最多保留半量即 1 条（maxEntries=3）')
  assert.ok(after.length <= h.config.progressMaxChars, '主文件必须满足字符硬上限')

  const archiveDir = path.join(path.dirname(file), 'archive')
  const names = fs.readdirSync(archiveDir).filter((n) => n.endsWith('.md'))
  assert.equal(names.length, 1)
  assert.match(names[0], /^PROGRESS-.*\.md$/)
  assert.ok(after.includes('archive/' + names[0]), '指针必须指向实际归档文件')
  const archived = fs.readFileSync(path.join(archiveDir, names[0]), 'utf8')
  assert.match(archived, /# 多 Agent 协作进度归档/)
  assert.match(archived, /条目数：3/)
  for (const id of ['entryAAA', 'entryBBB']) assert.ok(archived.includes(id), '旧事件必须在归档中：' + id)
  assert.ok(archived.includes('MANUAL_KEEP_MARKER_82f'), '用户手写内容不得丢失')
  assert.doesNotMatch(archived, /entryCCC/, '最新条目不应被错误归档')
  assert.equal((archived.match(/^### /gm) || []).length + (after.match(/^### /gm) || []).length, 4, '归档前后进度条目总数守恒')
})

test('同会话进度区超字符阈值：自动归档且主文件长度有界，归档内容包含被移出的旧条目', async (t) => {
  const { h, file } = await activateL2(t)
  const initial = fs.readFileSync(file, 'utf8').length
  h.config.autoLog = true
  h.config.progressMaxEntries = 100
  h.config.progressMaxChars = initial + 300
  const start = h.handlers.get('subagent/start')[0]
  const ids = ['charAAA01', 'charBBB02', 'charCCC03', 'charDDD04']
  for (const id of ids) start(subStartInfo(id, { runId: 'run-' + id, parentSessionId: 's-gate' }))

  const after = fs.readFileSync(file, 'utf8')
  assert.match(after, /> \[插件归档\] 本会话较早的/, '字符阈值应触发归档')
  assert.ok(after.length <= h.config.progressMaxChars, '主文件长度必须不超过 progressMaxChars')
  const archiveDir = path.join(path.dirname(file), 'archive')
  assert.ok(fs.existsSync(archiveDir))
  const names = fs.readdirSync(archiveDir).filter((n) => n.endsWith('.md'))
  assert.ok(names.length >= 1)
  const archived = names.map((n) => fs.readFileSync(path.join(archiveDir, n), 'utf8')).join('\n')
  const countEntries = (s) => (s.match(/^### /gm) || []).length
  assert.ok(countEntries(archived) >= 1, '至少移出一条旧记录')
  assert.equal(countEntries(archived) + countEntries(after), ids.length, '所有事件条目必须保留在归档或主文件')
  const all = after + '\n' + archived
  for (const id of ids) assert.ok(all.includes(id.slice(0, 8)), '条目不得丢失：' + id)
  assert.match(after, /会话 ID：s-gate/)
  assert.match(after, /## 一、分工表/)
})

// 失效链：评审结果被新的确定结果覆盖后，活跃路由与可续接指针都不能把旧 L2 带回来。
// 每个子用例都从同一个已持久化的 L2 开始，再经历“新消息 → dispose → 新实例直接调用工具”。
test('失效：新 L0/L1/advice/failed/no-target 覆盖旧 L2 后，重载只恢复最新结果且不会复活旧 L2', async (t) => {
  const base = { mainProvider: 'orgp', mainModel: 'orchestrator-model' }
  const cases = [
    {
      label: 'L0', scripts: [l0],
      matches: (r) => r.status === 'ok' && r.level === 'L0',
    },
    {
      label: 'L1', scripts: [l1],
      matches: (r) => r.status === 'ok' && r.level === 'L1',
      restorable: true,
    },
    {
      label: 'advice', scripts: [l2], config: { mode: 'advice' },
      matches: (r) => r.mode === 'advice' && r.status === 'ok' && r.level === 'L2',
    },
    {
      label: 'failed', scripts: [{ text: '不是 JSON' }],
      matches: (r) => r.status === 'failed' && r.level === null,
    },
    {
      label: 'no-target', scripts: [l2],
      config: { orchestratorProvider: '', orchestratorModel: '' },
      noSelection: true,
      matches: (r) => r.status === 'no-target' && r.level === 'L2',
    },
  ]

  for (const c of cases) {
    await t.test(c.label, async (t) => {
      const first = await activateL2(t, { ...base, config: { workerReasoningEffort: 'high' }, ...reasoningWorkerCatalog })
      const tmp = first.tmp
      const sid = first.sid
      assert.equal(first.h.record(sid).level, 'L2')
      const oldText = first.h.routeText(sid)
      assert.match(oldText, /你是老板/)
      assert.equal(JSON.parse(fs.readFileSync(sessionActiveRoute(tmp, sid), 'utf8')).active, true)
      first.h.dispose()

      const h2 = makeHarness({
        cwd: tmp, ...base, scripts: c.scripts,
        config: { workerReasoningEffort: 'high', ...(c.config || {}) }, ...reasoningWorkerCatalog,
      })
      t.after(() => h2.dispose())
      await h2.ready
      const a2 = h2.makeAgent(sid)
      if (c.noSelection) a2.model.current = () => undefined
      await h2.run(h2.payload(a2, '请根据这个新的普通请求重新选择执行方式'))
      await waitFor(() => h2.record(sid) && c.matches(h2.record(sid)), c.label + ' route record')

      const latest = h2.record(sid)
      const latestText = h2.routeText(sid)
      assert.equal(latestText, h2.routeText(sid))
      assert.match(latestText, /不是用户原文/, '新结果仍应带插件路由记录')
      assert.doesNotMatch(latestText, /你是老板/, '最新结果不是旧 L2 指令')
      assert.equal((await h2.preTool({ name: 'read', arguments: { file_path: path.join(tmp, 'secret.txt') }, agent: a2 })).kind, 'allow', '最新结果不是 L2/auto，不再硬拦')
      const active = JSON.parse(fs.readFileSync(sessionActiveRoute(tmp, sid), 'utf8'))
      assert.equal(active.active, true)
      assert.equal(active.record.id, latest.id)

      // 只有最新 L1 留下可续接指针；其它新结果必须把旧 L2 的续接指针写成 tombstone。
      const saved = JSON.parse(fs.readFileSync(sessionRouteState(tmp, sid), 'utf8'))
      if (c.restorable) {
        assert.equal(saved.sessionId, sid)
        assert.equal(saved.record.id, latest.id)
        assert.equal(saved.record.level, 'L1')
      } else {
        assert.equal(saved.active, false)
        assert.equal(saved.sessionId, sid)
      }
      h2.dispose()

      // 新实例不跑 pre-step、不先取上下文：第一次动作就是工具闸门，仍只按最新记录放行。
      const h3 = makeHarness({
        cwd: tmp, ...base, scripts: [],
        config: { workerReasoningEffort: 'high', ...(c.config || {}) }, ...reasoningWorkerCatalog,
      })
      t.after(() => h3.dispose())
      await h3.ready
      const a3 = h3.makeAgent(sid)
      assert.equal((await h3.preTool({ name: 'read', arguments: { file_path: path.join(tmp, 'secret.txt') }, agent: a3 })).kind, 'allow', '重载后不得以旧 L2 拦截')
      assert.equal(h3.routeText(sid), latestText, '重载恢复完整的最新指令，而不是旧老板契约')
      assert.equal(h3.record(sid).id, latest.id)
      assert.doesNotMatch(h3.routeText(sid), /你是老板/)
    })
  }
})

// 不经过新消息/pre-step，直接调用工具：停用、off 都必须先清落盘记录（含旧版可续接指针），
// 重新启用以及再次 reload 后都不复活。每个子用例使用独立临时 cwd 与 session，不串用。
test('失效：停用/off 即使无新消息也清活跃与可续接指针，恢复开关及 reload 后旧 L2 不复活', async (t) => {
  for (const c of ['disabled', 'off']) {
    await t.test(c, async (t) => {
      const first = await activateL2(t, {
        config: { workerReasoningEffort: 'high' }, mainProvider: 'orgp', mainModel: 'orchestrator-model',
        ...reasoningWorkerCatalog,
      })
      const { tmp, sid, h: h1 } = first
      const sidDir = path.dirname(sessionProgress(tmp, sid))
      const legacyRouteState = path.join(tmp, '.agent-team', 'route-state.json')
      assert.equal(JSON.parse(fs.readFileSync(sessionRouteState(tmp, sid), 'utf8')).sessionId, sid)
      // 模拟旧版本留下的共享可变续接文件；它属于同一 sessionId，失效时也须一起写 tombstone。
      fs.copyFileSync(sessionRouteState(tmp, sid), legacyRouteState)
      h1.dispose()

      const h2 = makeHarness({
        cwd: tmp, scripts: [], mainProvider: 'orgp', mainModel: 'orchestrator-model',
        config: { workerReasoningEffort: 'high', ...(c === 'disabled' ? { enabled: false } : { mode: 'off' }) },
        ...reasoningWorkerCatalog,
      })
      t.after(() => h2.dispose())
      await h2.ready
      const a2 = h2.makeAgent(sid)
      const readSecret = () => h2.preTool({ name: 'read', arguments: { file_path: path.join(tmp, 'secret.txt') }, agent: a2 })
      assert.equal((await readSecret()).kind, 'allow')
      for (const stateFile of [sessionActiveRoute(tmp, sid), sessionRouteState(tmp, sid), legacyRouteState]) {
        const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
        assert.equal(raw.active, false, '无新消息直接调用闸门也必须写 tombstone：' + path.basename(stateFile))
        assert.equal(raw.sessionId, sid)
      }
      assert.equal(h2.routeText(sid), '')

      // 恢复开关：没有重新评审就允许旧内存记录复活是不允许的，旧上下文也不能重新出现。
      if (c === 'disabled') h2.config.enabled = true
      else h2.config.mode = 'auto'
      assert.equal((await readSecret()).kind, 'allow')
      assert.equal(h2.routeText(sid), '')
      assert.equal(JSON.parse(fs.readFileSync(sessionActiveRoute(tmp, sid), 'utf8')).active, false)
      h2.dispose()

      // 再 reload 成默认启用/auto：第一次动作仍直接过闸门；「继续」不得捕获旧 L2 或触发新评审。
      const h3 = makeHarness({
        cwd: tmp, scripts: [], mainProvider: 'orgp', mainModel: 'orchestrator-model',
        config: { workerReasoningEffort: 'high' }, ...reasoningWorkerCatalog,
      })
      t.after(() => h3.dispose())
      await h3.ready
      const a3 = h3.makeAgent(sid)
      assert.equal((await h3.preTool({ name: 'read', arguments: { file_path: path.join(tmp, 'secret.txt') }, agent: a3 })).kind, 'allow')
      assert.equal(h3.routeText(sid), '')
      const p3 = h3.payload(a3, '继续')
      await h3.run(p3)
      assert.equal(h3.calls.length, 0, '失效后「继续」不能抓回旧 L2 或重新评审')
      assert.equal(h3.record(sid), null)
      assert.equal(JSON.parse(fs.readFileSync(sessionActiveRoute(tmp, sid), 'utf8')).active, false)
    })
  }
})

test('失效：signal 中止取消重投时同步清落盘活跃与可续接指针，reload 后旧 L2 不复活', async (t) => {
  const gate = deferred()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-abort-persist-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const sid = 's-abort-persist'
  const h1 = makeHarness({
    cwd: tmp, scripts: [l2], mainProvider: 'main', mainModel: 'model',
    config: { workerReasoningEffort: 'high' }, ...reasoningWorkerCatalog,
  })
  t.after(() => h1.dispose())
  const a1 = h1.makeAgent(sid)
  a1.whenIdle = () => gate.promise
  const controller = new AbortController()
  const p1 = h1.payload(a1, '请团队并行梳理、实现并验收这个多模块改动', { signal: controller.signal })
  assert.equal((await h1.run(p1)).kind, 'reject', '目标模型不同应等待重投')
  assert.equal(h1.record(sid).level, 'L2')
  assert.equal(JSON.parse(fs.readFileSync(sessionActiveRoute(tmp, sid), 'utf8')).active, true)
  assert.equal(JSON.parse(fs.readFileSync(sessionRouteState(tmp, sid), 'utf8')).sessionId, sid)

  controller.abort()
  gate.resolve()
  await waitFor(() => h1.routeText(sid) === '', 'aborted route cleanup')
  for (const stateFile of [sessionActiveRoute(tmp, sid), sessionRouteState(tmp, sid)]) {
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    assert.equal(raw.active, false, '中止后必须落盘失效：' + path.basename(stateFile))
    assert.equal(raw.sessionId, sid)
  }
  assert.equal(h1.selections.length, 0)
  assert.equal(h1.followups.length, 0)
  h1.dispose()

  const h2 = makeHarness({
    cwd: tmp, scripts: [], mainProvider: 'main', mainModel: 'model',
    config: { workerReasoningEffort: 'high' }, ...reasoningWorkerCatalog,
  })
  t.after(() => h2.dispose())
  await h2.ready
  const a2 = h2.makeAgent(sid)
  assert.equal((await h2.preTool({ name: 'read', arguments: { file_path: path.join(tmp, 'secret.txt') }, agent: a2 })).kind, 'allow')
  assert.equal(h2.routeText(sid), '')
  await h2.run(h2.payload(a2, '继续'))
  assert.equal(h2.routeText(sid), '', '中止后的旧路由不得被「继续」复活')
  assert.equal(h2.calls.length, 0)
})

test('释放竞态：旧实例评审挂起时 dispose，新实例发布新 L0 后放行旧成功不得覆盖，reload 直接 read 仍放行', async (t) => {
  const gate = deferred()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-disposed-review-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const sid = 's-disposed-old-review'
  // 旧实例当前模型与 L2 目标不同：若不设防，晚到成功还会继续调度切换/重投。
  const h1 = makeHarness({
    cwd: tmp, scripts: [{ wait: gate.promise, text: l2.text }],
    mainProvider: 'main', mainModel: 'model',
  })
  t.after(() => h1.dispose())
  await h1.ready
  const a1 = h1.makeAgent(sid)
  const oldRun = h1.run(h1.payload(a1, '旧实例里那条很慢的 L2 评审请求'))
  await waitFor(() => h1.calls.length === 1, '旧实例评审进入暂停流')
  h1.dispose()

  const h2 = makeHarness({ cwd: tmp, scripts: [l0], mainProvider: 'orgp', mainModel: 'orchestrator-model' })
  t.after(() => h2.dispose())
  await h2.ready
  const a2 = h2.makeAgent(sid)
  await h2.run(h2.payload(a2, '新实例里这条直接回答的新任务'))
  assert.equal(h2.record(sid).level, 'L0')
  assert.doesNotMatch(h2.routeText(sid), /你是老板/)

  gate.resolve()
  await oldRun
  assert.equal(h2.record(sid).level, 'L0', '旧实例晚到成功不得覆盖新实例内存路由')
  const onDisk = JSON.parse(fs.readFileSync(sessionActiveRoute(tmp, sid), 'utf8'))
  assert.equal(onDisk.record.level, 'L0', '旧实例晚到成功不得覆盖新实例落盘路由')
  assert.equal(onDisk.active, true)
  assert.equal(h1.selections.length, 0, '已释放实例不得再调度模型切换')
  assert.equal(h1.followups.length, 0, '已释放实例不得再重投旧消息')
  h2.dispose()

  const h3 = makeHarness({ cwd: tmp, scripts: [], mainProvider: 'orgp', mainModel: 'orchestrator-model' })
  t.after(() => h3.dispose())
  await h3.ready
  const a3 = h3.makeAgent(sid)
  assert.equal((await h3.preTool({ name: 'read', arguments: { file_path: path.join(tmp, 'secret.txt') }, agent: a3 })).kind, 'allow')
  assert.match(h3.routeText(sid), /评审判定为 L0/)
  assert.doesNotMatch(h3.routeText(sid), /你是老板/)
  assert.equal(h3.record(sid).level, 'L0')
})

test('释放竞态：旧实例评审挂起 → dispose → 新实例发布新 L2 → 放行旧异常不得以 failed/tombstone 覆盖', async (t) => {
  const gate = deferred()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-disposed-failure-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const sid = 's-disposed-old-failure'
  const h1 = makeHarness({ cwd: tmp, scripts: [{ wait: gate.promise, throw: '旧实例评审晚到异常' }], mainProvider: 'orgp', mainModel: 'orchestrator-model' })
  t.after(() => h1.dispose())
  await h1.ready
  const a1 = h1.makeAgent(sid)
  const oldRun = h1.run(h1.payload(a1, '旧实例里那条最终异常的评审请求'))
  await waitFor(() => h1.calls.length === 1, '旧实例异常评审进入暂停流')
  h1.dispose()

  const h2 = makeHarness({ cwd: tmp, scripts: [l2], mainProvider: 'orgp', mainModel: 'orchestrator-model' })
  t.after(() => h2.dispose())
  await h2.ready
  const a2 = h2.makeAgent(sid)
  await h2.run(h2.payload(a2, '新实例里这条需要团队并行完成的新任务'))
  assert.equal(h2.record(sid).level, 'L2')
  assert.equal(h2.record(sid).status, 'ok')

  gate.resolve()
  await oldRun
  assert.equal(h2.record(sid).level, 'L2', '旧实例晚到异常不得把新 L2 改成 failed')
  assert.equal(h2.record(sid).status, 'ok')
  assert.match(h2.routeText(sid), /你是 L2 编排者（老板）|你是老板/)
  const onDisk = JSON.parse(fs.readFileSync(sessionActiveRoute(tmp, sid), 'utf8'))
  assert.equal(onDisk.active, true)
  assert.equal(onDisk.record.level, 'L2')
  assert.equal(onDisk.record.status, 'ok')
  assert.equal((await h2.preTool({ name: 'read', arguments: { file_path: path.join(tmp, 'secret.txt') }, agent: a2 })).kind, 'deny')
  h2.dispose()

  const h3 = makeHarness({ cwd: tmp, scripts: [], mainProvider: 'orgp', mainModel: 'orchestrator-model' })
  t.after(() => h3.dispose())
  await h3.ready
  const a3 = h3.makeAgent(sid)
  assert.equal((await h3.preTool({ name: 'read', arguments: { file_path: path.join(tmp, 'secret.txt') }, agent: a3 })).kind, 'deny')
  assert.match(h3.routeText(sid), /你是 L2 编排者（老板）|你是老板/)
  assert.equal(h3.record(sid).level, 'L2')
})

test('尝试令牌：同一实例旧评审晚到的成功或异常，均不得覆盖新人类输入发布的路由', async (t) => {
  for (const variant of ['旧成功', '旧异常']) {
    await t.test(variant, async (t2) => {
      const gate = deferred()
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-stale-attempt-'))
      t2.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
      const sid = 's-stale-attempt-' + (variant === '旧成功' ? 'ok' : 'fail')
      const first = variant === '旧成功'
        ? { wait: gate.promise, text: l2.text }
        : { wait: gate.promise, throw: '同一实例的旧评审晚到异常' }
      const h = makeHarness({
        cwd: tmp, scripts: [first, l0],
        mainProvider: 'orgp', mainModel: 'orchestrator-model',
      })
      t2.after(() => h.dispose())
      await h.ready
      const a = h.makeAgent(sid)
      const oldRun = h.run(h.payload(a, '同一实例旧评审挂起的首次请求'))
      await waitFor(() => h.calls.length === 1, '同实例旧评审进入暂停流')
      await h.run(h.payload(a, '同一实例中稍后到达并先完成的新人类请求'))
      assert.equal(h.record(sid).level, 'L0', '新尝试先发布 L0')
      gate.resolve()
      await oldRun
      assert.equal(h.record(sid).level, 'L0', variant + '：旧尝试晚到不得覆盖内存新结果')
      assert.equal(JSON.parse(fs.readFileSync(sessionActiveRoute(tmp, sid), 'utf8')).record.level, 'L0', variant + '：旧尝试晚到不得覆盖落盘新结果')
      assert.equal(h.followups.length, 0, variant + '：旧尝试晚到不得重投旧消息')
      h.dispose()
      const h2 = makeHarness({ cwd: tmp, scripts: [], mainProvider: 'orgp', mainModel: 'orchestrator-model' })
      t2.after(() => h2.dispose())
      await h2.ready
      const a2 = h2.makeAgent(sid)
      assert.equal((await h2.preTool({ name: 'read', arguments: { file_path: path.join(tmp, 'secret.txt') }, agent: a2 })).kind, 'allow')
      assert.equal(h2.record(sid).level, 'L0')
    })
  }
})

test('释放竞态：旧实例已中止的 pre-step 晚到，不得给新实例的新 L2 写 tombstone', async (t) => {
  const gate = deferred()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-stale-prestep-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const sid = 's-stale-prestep'
  const h1 = makeHarness({ cwd: tmp, scripts: [l2], mainProvider: 'orgp', mainModel: 'orchestrator-model' })
  t.after(() => h1.dispose())
  await h1.ready
  const a1 = h1.makeAgent(sid)
  const aborted = new AbortController()
  aborted.abort()
  const pOld = h1.payload(a1, '旧实例中一个已经取消的全新人类请求', { signal: aborted.signal })
  let enteredNext = false
  const handler = h1.handlers.get('agent/pre-step')[0]
  const pending = handler(pOld, async () => {
    enteredNext = true
    await gate.promise
    return { kind: 'enter', messages: pOld.messages }
  })
  await waitFor(() => enteredNext, '旧实例 pre-step 已停在 next')
  h1.dispose()

  const h2 = makeHarness({ cwd: tmp, scripts: [l2], mainProvider: 'orgp', mainModel: 'orchestrator-model' })
  t.after(() => h2.dispose())
  await h2.ready
  const a2 = h2.makeAgent(sid)
  await h2.run(h2.payload(a2, '新实例里这条需要团队并行完成的新任务'))
  assert.equal(h2.record(sid).level, 'L2')
  gate.resolve()
  await pending
  assert.equal(h2.record(sid).level, 'L2', '已释放旧 pre-step 不得清除新实例路由')
  const onDisk = JSON.parse(fs.readFileSync(sessionActiveRoute(tmp, sid), 'utf8'))
  assert.equal(onDisk.active, true)
  assert.equal(onDisk.record.level, 'L2')
  assert.equal((await h2.preTool({ name: 'read', arguments: { file_path: path.join(tmp, 'secret.txt') }, agent: a2 })).kind, 'deny')
})

test('失效：已 aborted 且带 fresh 人类输入的 pre-step 立即清旧 L2；重复消息不误清，reload 后直接 read 放行', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-aborted-fresh-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const sid = 's-aborted-fresh-human'
  const h1 = makeHarness({ cwd: tmp, scripts: [l2], mainProvider: 'orgp', mainModel: 'orchestrator-model' })
  t.after(() => h1.dispose())
  await h1.ready
  const a1 = h1.makeAgent(sid)
  const first = h1.payload(a1, '请团队并行梳理、实现并验收这个多模块改动', { id: 'human-first-reviewed' })
  await h1.run(first)
  assert.equal(h1.record(sid).level, 'L2')
  assert.equal(h1.calls.length, 1)

  // 边界：同一已评审消息的重入不是 fresh 人类输入，即使 signal 已中止也不能清当前 L2。
  const abortedDuplicate = new AbortController()
  abortedDuplicate.abort()
  await h1.run({ ...first, signal: abortedDuplicate.signal })
  assert.equal(h1.record(sid).level, 'L2', '重复消息不得误清当前 L2')
  assert.equal(h1.calls.length, 1, '重复消息不得重新评审')

  // 全新的用户消息一进入就带已 aborted 的信号：不能再沿用旧 L2（含硬闸门与续接指针）。
  const abortedFresh = new AbortController()
  abortedFresh.abort()
  const fresh = h1.payload(a1, '这是已经取消的全新人类任务，不应继续沿用旧老板路由', { id: 'human-fresh-aborted', signal: abortedFresh.signal })
  await h1.run(fresh)
  assert.equal(h1.record(sid), null, '旧 L2 内存路由必须立即失效')
  assert.equal(h1.routeText(sid), '', '旧老板指令不得继续注入')
  assert.equal(h1.calls.length, 1, '已中止的 fresh 输入不应启动新评审')
  for (const stateFile of [sessionActiveRoute(tmp, sid), sessionRouteState(tmp, sid)]) {
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    assert.equal(raw.active, false, '已中止 fresh 输入必须在任何早退前写 tombstone：' + path.basename(stateFile))
    assert.equal(raw.sessionId, sid)
  }
  h1.dispose()

  const h2 = makeHarness({ cwd: tmp, scripts: [], mainProvider: 'orgp', mainModel: 'orchestrator-model' })
  t.after(() => h2.dispose())
  await h2.ready
  const a2 = h2.makeAgent(sid)
  assert.equal((await h2.preTool({ name: 'read', arguments: { file_path: path.join(tmp, 'secret.txt') }, agent: a2 })).kind, 'allow', '刷新后旧 L2 必须不再拦截')
  assert.equal(h2.routeText(sid), '')
  await h2.run(h2.payload(a2, '继续'))
  assert.equal(h2.routeText(sid), '', '已中止 fresh 输入后「继续」不得复活旧 L2')
  assert.equal(h2.calls.length, 0)
})

test('竞态：同实例旧 pre-step 晚到且 signal 已中止，不得清除新人类输入发布的 L2', async (t) => {
  const gate = deferred()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-same-instance-prestep-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const sid = 's-same-instance-stale-prestep'
  const h = makeHarness({ cwd: tmp, scripts: [l2, l2], mainProvider: 'orgp', mainModel: 'orchestrator-model' })
  t.after(() => h.dispose())
  await h.ready
  const agent = h.makeAgent(sid)
  await h.run(h.payload(agent, '第一轮需要团队并行完成的任务', { id: 'human-first-same-instance' }))
  assert.equal(h.record(sid).level, 'L2')
  assert.equal(h.calls.length, 1)

  // 较旧的一次 fresh 人类输入在 next() 挂起且已中止；与此同时较新的输入在同一实例完成评审。
  const aborted = new AbortController()
  aborted.abort()
  const oldPayload = h.payload(agent, '同实例中一个已经取消的较早新任务', { id: 'human-old-aborted-same-instance', signal: aborted.signal })
  let entered = false
  const handler = h.handlers.get('agent/pre-step')[0]
  const pending = handler(oldPayload, async () => {
    entered = true
    await gate.promise
    return { kind: 'enter', messages: oldPayload.messages }
  })
  await waitFor(() => entered, '旧 pre-step 已停在 next')
  await h.run(h.payload(agent, '第二轮需要团队协作的新任务', { id: 'human-new-same-instance' }))
  assert.equal(h.calls.length, 2)
  const newRecord = h.record(sid)
  assert.equal(newRecord.level, 'L2')

  gate.resolve()
  await pending
  assert.equal(h.record(sid).id, newRecord.id, '旧 pre-step 的已中止信号不得清除新 L2')
  const onDisk = JSON.parse(fs.readFileSync(sessionActiveRoute(tmp, sid), 'utf8'))
  assert.equal(onDisk.active, true)
  assert.equal(onDisk.record.id, newRecord.id)
  assert.equal((await h.preTool({ name: 'read', arguments: { file_path: path.join(tmp, 'secret.txt') }, agent })).kind, 'deny')
})
test('重放幂等：已中止的 fresh 消息先记为已见，重放同 ID 不得清掉后续新 L2；reload 直接 read 仍 deny 并恢复完整老板契约', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-aborted-replay-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const sid = 's-aborted-replay-idempotent'
  const options = {
    mainProvider: 'orgp', mainModel: 'orchestrator-model',
    config: { workerReasoningEffort: 'high' }, ...reasoningWorkerCatalog,
  }
  const h1 = makeHarness({ cwd: tmp, scripts: [l2, l2], ...options })
  t.after(() => h1.dispose())
  await h1.ready
  const a1 = h1.makeAgent(sid)
  await h1.run(h1.payload(a1, '第一轮需要团队并行完成的任务', { id: 'human-before-aborted-replay' }))
  assert.equal(h1.record(sid).level, 'L2')
  assert.equal(h1.calls.length, 1)

  const aborted = new AbortController()
  aborted.abort()
  const cancelled = h1.payload(a1, '这是已经取消的全新人类任务，后续会被重放', { id: 'human-aborted-replay-same-id', signal: aborted.signal })
  await h1.run(cancelled)
  assert.equal(h1.record(sid), null, '已中止的 fresh 输入必须清掉旧 L2')
  assert.equal(h1.calls.length, 1, '已中止的 fresh 输入不应启动评审')

  await h1.run(h1.payload(a1, '后来发布的新任务需要新的团队协作', { id: 'human-after-aborted-replay' }))
  assert.equal(h1.calls.length, 2)
  const newRecord = h1.record(sid)
  assert.equal(newRecord.level, 'L2')
  const textBeforeReplay = h1.routeText(sid)
  assert.match(textBeforeReplay, /你是老板/)
  assert.match(textBeforeReplay, /reasoning_effort=high/)
  assert.ok(textBeforeReplay.includes(sessionProgress(tmp, sid)), '完整老板契约应包含当前会话 PROGRESS 路径')
  const activeBefore = JSON.parse(fs.readFileSync(sessionActiveRoute(tmp, sid), 'utf8'))
  assert.equal(activeBefore.active, true)
  assert.equal(activeBefore.record.id, newRecord.id)

  // 完全相同的已中止 payload（同消息 ID）迟到重放：已记为已见，不能再次按 fresh 清路由。
  await h1.run(cancelled)
  assert.equal(h1.calls.length, 2, '重放不得调用评审')
  assert.equal(h1.record(sid).id, newRecord.id, '重放同 ID 不得清掉后来发布的新 L2')
  assert.equal(h1.record(sid).level, 'L2')
  assert.equal(h1.routeText(sid), textBeforeReplay, '重放不得改动当前 L2 指令')
  const activeAfter = JSON.parse(fs.readFileSync(sessionActiveRoute(tmp, sid), 'utf8'))
  assert.equal(activeAfter.active, true, '重放不得写 tombstone')
  assert.equal(activeAfter.record.id, newRecord.id)
  // 同一消息 ID 后来解除 signal 再重试仍是已见 no-op：不能因 signal 不再中止就重新评审或清路由。
  await h1.run({ ...cancelled, signal: new AbortController().signal })
  assert.equal(h1.calls.length, 2, '解除 signal 后同 ID 重试不得重新评审')
  assert.equal(h1.record(sid).id, newRecord.id, '解除 signal 后同 ID 重试不得改写当前 L2')
  assert.equal(h1.routeText(sid), textBeforeReplay, '解除 signal 后同 ID 重试不得改动当前 L2 指令')
  assert.equal(JSON.parse(fs.readFileSync(sessionActiveRoute(tmp, sid), 'utf8')).active, true)
  h1.dispose()

  const h2 = makeHarness({ cwd: tmp, scripts: [], ...options })
  t.after(() => h2.dispose())
  await h2.ready
  const a2 = h2.makeAgent(sid)
  assert.equal(h2.calls.length, 0)
  const denied = await h2.preTool({ name: 'read', arguments: { file_path: path.join(tmp, 'secret.txt') }, agent: a2 })
  assert.equal(denied.kind, 'deny', '重载后直接 read 仍应按重放后保留的新 L2 deny')
  assert.match(denied.reason, /L2 编排者/)
  assert.equal(h2.routeText(sid), textBeforeReplay, '重载后必须恢复完整的新 L2 老板契约')
  assert.match(h2.routeText(sid), /你是老板/)
  assert.match(h2.routeText(sid), /reasoning_effort=high/)
})

test('竞态：L2 subagent 闸门等待目录期间路由变成 L0，旧调用 fail-open；当前同一 L2 仍严格校验思考等级', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-stale-gate-catalog-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const sid = 's-stale-gate-catalog-wait'
  let releaseCatalog
  let catalogRequested = false
  const catalogGate = new Promise(resolve => { releaseCatalog = resolve })
  const options = {
    cwd: tmp,
    scripts: [l2, l0, l2],
    mainProvider: 'orgp', mainModel: 'orchestrator-model',
    config: { workerProvider: 'workp', workerModel: 'worker-model', workerReasoningEffort: 'high' },
    providers: [],
    models: reasoningWorkerCatalog.models,
    modelInfo: reasoningWorkerCatalog.modelInfo,
  }
  const h = makeHarness(options)
  t.after(() => h.dispose())
  await h.ready
  await sleep(0)
  const agent = h.makeAgent(sid)
  const subagentArgs = { description: '[分工1] 架构师', prompt: '梳理模块边界', provider: 'workp', model: 'worker-model' }

  // 初始目录为空（无能力信息），仍可凭显式角色配置发布 L2；此时不知道等级，不会用旧目录。
  await h.run(h.payload(agent, '第一轮需要团队并行完成的任务', { id: 'human-first-stale-catalog' }))
  assert.equal(h.calls.length, 1)
  assert.equal(h.record(sid).level, 'L2')

  // 下一次目录加载故意挂起，旧 subagent 调用已带着这个 L2 快照进入闸门等待。
  options.providers = {
    then(resolve, reject) {
      catalogRequested = true
      return catalogGate.then(resolve, reject)
    },
  }
  const oldCall = h.preTool({ name: 'subagent', arguments: subagentArgs, agent })
  await waitFor(() => catalogRequested, '旧 subagent 闸门已进入目录加载')
  assert.equal(h.calls.length, 1, '闸门等待目录不应调用评审')

  // 目录仍挂起时来了新的有效人类输入，并已发布为 L0；新 pre-step 的目录查询立即返回空。
  options.providers = []
  await h.run(h.payload(agent, '新的人类输入改为直接回答即可，不需要团队', { id: 'human-l0-during-stale-catalog' }))
  assert.equal(h.calls.length, 2)
  assert.equal(h.record(sid).level, 'L0')

  // 放宽目录加载：旧调用的 L2 快照已过期，应 fail-open，不得按旧 L2 的 high 要求误 deny。
  releaseCatalog([{ id: 'workp', name: '工作模型供应商' }])
  const staleDecision = await oldCall
  assert.equal(staleDecision.kind, 'allow', '旧 subagent 调用不得继续按已被 L0 替换的 L2 快照判定')
  assert.equal(h.record(sid).level, 'L0')
  assert.equal(h.calls.length, 2)

  // 当前路由重新是 L2，且目录已明确支持 high：原来的漏传/错传硬拦与正确值放行保持不变。
  await h.run(h.payload(agent, '下一轮重新需要团队并行完成的工作', { id: 'human-l2-after-stale-catalog' }))
  assert.equal(h.calls.length, 3)
  assert.equal(h.record(sid).level, 'L2')
  for (const supplied of [undefined, 'low', 'max']) {
    const args = supplied === undefined ? subagentArgs : { ...subagentArgs, reasoning_effort: supplied }
    const decision = await h.preTool({ name: 'subagent', arguments: args, agent })
    assert.equal(decision.kind, 'deny', '当前同一 L2 漏传/错传仍应 deny：' + String(supplied))
    assert.match(decision.reason, /reasoning_effort=high/)
  }
  assert.equal((await h.preTool({ name: 'subagent', arguments: { ...subagentArgs, reasoning_effort: 'high' }, agent })).kind, 'allow', '当前 L2 传正确等级仍放行')

  // 配置为空时必须真正省略；当前同一 L2 显式传任何等级（含 high）仍拒绝。
  h.config.workerReasoningEffort = ''
  assert.equal((await h.preTool({ name: 'subagent', arguments: subagentArgs, agent })).kind, 'allow', '配置为空时省略参数应放行')
  const explicit = await h.preTool({ name: 'subagent', arguments: { ...subagentArgs, reasoning_effort: 'high' }, agent })
  assert.equal(explicit.kind, 'deny')
  assert.match(explicit.reason, /请省略 reasoning_effort 参数/)
})

test('并发重放：晚到的旧 aborted fresh 先记已见，原样重放同 ID 不得清后续新 L2；signal 解除重试仍为幂等 no-op', async (t) => {
  const gate = deferred()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-stale-aborted-replay-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const sid = 's-stale-aborted-replay-idempotent'
  const options = {
    mainProvider: 'orgp', mainModel: 'orchestrator-model',
    config: { workerReasoningEffort: 'high' }, ...reasoningWorkerCatalog,
  }
  const h1 = makeHarness({ cwd: tmp, scripts: [l2], ...options })
  t.after(() => h1.dispose())
  await h1.ready
  const agent = h1.makeAgent(sid)

  // 较早的新人类输入已 aborted，却停在 next()；较新的有效输入可先完成评审并发布新 L2。
  const aborted = new AbortController()
  aborted.abort()
  const cancelled = h1.payload(agent, '较早但已取消的新任务，稍后会原样重放', { id: 'r5-late-aborted-id', signal: aborted.signal })
  let entered = false
  const handler = h1.handlers.get('agent/pre-step')[0]
  const pending = handler(cancelled, async () => {
    entered = true
    await gate.promise
    return { kind: 'enter', messages: cancelled.messages }
  })
  await waitFor(() => entered, '旧 aborted fresh pre-step 已停在 next')

  await h1.run(h1.payload(agent, '较新的有效任务需要团队并行完成', { id: 'r5-newer-human' }))
  assert.equal(h1.calls.length, 1)
  const newRecord = h1.record(sid)
  assert.equal(newRecord.level, 'L2')
  const textBefore = h1.routeText(sid)
  assert.match(textBefore, /你是老板/)
  assert.match(textBefore, /tools\/pre-execute/)
  assert.match(textBefore, /reasoning_effort=high/)
  assert.ok(textBefore.includes(sessionProgress(tmp, sid)), '完整老板契约应包含当前会话 PROGRESS 路径')
  const activeBefore = JSON.parse(fs.readFileSync(sessionActiveRoute(tmp, sid), 'utf8'))
  assert.equal(activeBefore.active, true)
  assert.equal(activeBefore.record.id, newRecord.id)
  const recoverBefore = JSON.parse(fs.readFileSync(sessionRouteState(tmp, sid), 'utf8'))
  assert.equal(recoverBefore.record.id, newRecord.id)
  const followupsBeforeReplay = h1.followups.length
  const selectionsBeforeReplay = h1.selections.length

  // 放行旧调用：它因到达序号过期而丢弃，没有任何路由副作用，但必须先把 fresh ID 记为已见。
  gate.resolve()
  await pending
  assert.equal(h1.calls.length, 1, '晚到的旧 pre-step 不得评审')
  assert.equal(h1.record(sid).id, newRecord.id, '晚到旧 pre-step 不得清除较新输入发布的 L2')
  assert.equal(h1.routeText(sid), textBefore)
  const activeAfterStale = JSON.parse(fs.readFileSync(sessionActiveRoute(tmp, sid), 'utf8'))
  assert.equal(activeAfterStale.active, true)
  assert.equal(activeAfterStale.record.id, newRecord.id)

  // 原样重放完全相同的 aborted payload（同消息 ID）：此前已被 stale 分支记为已见，必须完全 no-op。
  await h1.run(cancelled)
  assert.equal(h1.calls.length, 1, '重放不得调用评审')
  assert.equal(h1.record(sid).id, newRecord.id, '原样重放不得清掉后来的新 L2')
  assert.equal(h1.record(sid).level, 'L2')
  assert.equal(h1.routeText(sid), textBefore, '重放不得改动新 L2 的完整老板指令')
  const activeAfterReplay = JSON.parse(fs.readFileSync(sessionActiveRoute(tmp, sid), 'utf8'))
  assert.equal(activeAfterReplay.active, true, '重放不得写 tombstone')
  assert.equal(activeAfterReplay.record.id, newRecord.id)
  const recoverAfterReplay = JSON.parse(fs.readFileSync(sessionRouteState(tmp, sid), 'utf8'))
  assert.equal(recoverAfterReplay.record.id, newRecord.id, '重放不得改写可续接状态')
  assert.notEqual(recoverAfterReplay.active, false, '可续接状态不得被重放标记失效')
  assert.equal(h1.followups.length, followupsBeforeReplay, '重放不得安排重投')
  assert.equal(h1.selections.length, selectionsBeforeReplay, '重放不得切换模型')

  // 同一消息 ID 后来解除 signal 再重试也仍是已见 no-op：不重新评审，不改新 L2。
  await h1.run({ ...cancelled, signal: new AbortController().signal })
  assert.equal(h1.calls.length, 1, '解除 signal 后同 ID 重试不得重新评审')
  assert.equal(h1.record(sid).id, newRecord.id, '解除 signal 后同 ID 重试不得改写当前 L2')
  assert.equal(h1.routeText(sid), textBefore)
  assert.equal(h1.followups.length, followupsBeforeReplay)
  assert.equal(h1.selections.length, selectionsBeforeReplay)
  h1.dispose()

  // 新实例无新消息直接使用闸门：磁盘恢复的仍是该新 L2，完整老板契约/思考等级/进度路径都在。
  const h2 = makeHarness({ cwd: tmp, scripts: [], ...options })
  t.after(() => h2.dispose())
  await h2.ready
  const a2 = h2.makeAgent(sid)
  assert.equal(h2.calls.length, 0)
  const denied = await h2.preTool({ name: 'read', arguments: { file_path: path.join(tmp, 'secret.txt') }, agent: a2 })
  assert.equal(denied.kind, 'deny', '重载后直接 read 仍应按保留的新 L2 deny')
  assert.match(denied.reason, /L2 编排者/)
  assert.equal(h2.routeText(sid), textBefore, '重载后必须恢复完整的新 L2 老板契约')
  assert.match(h2.routeText(sid), /你是老板/)
  assert.match(h2.routeText(sid), /tools\/pre-execute/)
  assert.match(h2.routeText(sid), /reasoning_effort=high/)
  assert.ok(h2.routeText(sid).includes(sessionProgress(tmp, sid)), '重载后必须恢复当前会话 PROGRESS 路径')
})

test('Config 暴露 experimentRecord：默认 false、布尔、volatile，可保存 true', () => {
  const value = (x) => x && typeof x.get === 'function' ? x.get() : x
  const defaults = host.Config({})
  const saved = host.Config({ experimentRecord: true })
  assert.equal(value(defaults.experimentRecord), false)
  assert.equal(value(saved.experimentRecord), true)
  assert.equal(host.Config.dict.experimentRecord.type, 'boolean')
  assert.equal(host.Config.dict.experimentRecord.meta.volatile, true)
})

test('实验记录默认关闭：主会话任务不创建文件、不注入规则，原路由行为不变', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-exp-off-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const h = makeHarness({
    cwd: tmp, scripts: [l1],
    mainProvider: 'workp', mainModel: 'worker-model',
  })
  t.after(() => h.dispose())
  const agent = h.makeAgent('s-exp-off')
  await h.ready
  await h.run(h.payload(agent, '做一组对照实验，记录缓存命中率变化'))
  const exp = path.join(tmp, '.agent-team', 'EXPERIMENT-LOG.md')
  assert.equal(fs.existsSync(exp), false, '默认关闭时不得创建实验记录文件')
  const text = h.routeText('s-exp-off')
  assert.match(text, /\[执行指令 · L1 单干模式/)
  assert.ok(!text.includes('[实验记录 · 独立文件'), '默认关闭时不得注入实验记录规则')
  assert.equal(h.record('s-exp-off')?.level, 'L1', '原路由结果保持不变')
})

test('实验记录开启：L0 主会话任务开始时初始化固定紧凑表头，仅向主模型 lead 注入规则', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-exp-l0-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const h = makeHarness({ cwd: tmp, scripts: [l0], config: { experimentRecord: true } })
  t.after(() => h.dispose())
  const agent = h.makeAgent('s-exp-l0')
  await h.ready
  await h.run(h.payload(agent, '运行对照实验，记录命中率的关键数值和证据'))

  const exp = path.join(tmp, '.agent-team', 'EXPERIMENT-LOG.md')
  assert.ok(fs.existsSync(exp), '开关开启后应在首次主会话任务开始时创建固定路径')
  const content = fs.readFileSync(exp, 'utf8')
  assert.ok(content.startsWith('# 实验记录\n\n- 项目：……\n- 开始时间：'))
  assert.match(content, /^- 开始时间：\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/m)
  const tableHead = '| 时间 | 编号 | 目的/假设 | 条件/改动 | 结果（关键数值） | 结论 | 证据 |'
  const tableSep = '|---|---|---|---|---|---|---|'
  assert.ok(content.includes(tableHead + '\n'))
  assert.ok(content.includes(tableSep + '\n'))
  assert.equal((content.match(/^\|/gm) || []).length, 2, '只建表头与分隔行，没有实验就不写数据行')

  const text = h.routeText('s-exp-l0')
  assert.ok(text.includes('[实验记录 · 独立文件 · 多Agent协作增强插件注入]'))
  assert.ok(text.includes(exp), '注入的应是当前 cwd 下固定的实验记录绝对路径')
  for (const phrase of [
    '只由你（本会话主模型 lead）读、写、整理此文件，不得通过 subagent/subagent_fork 交给子 Agent',
    '不要给子 Agent 增加“写/整理实验记录”任务，子 Agent 只在回执中提供关键数值和证据，不读写此文件',
    '没有实际实验就不写行，未发生的计划不算实验',
    '插件将在本工作区首次主会话任务自动初始化该文件',
    '热开启后若该文件尚未创建，不要假定文件已存在，也不要手动创建',
    '一行一个实验，成功、失败、作废都记，全部写已发生的事实；时间用带时区的 ISO 8601',
    '只写关键数值与结论，不搬完整日志、过程长文；证据给路径（可带行号）',
    '表头与分隔行保持不动',
    '每行按以上 7 列填写，编号从 E01 递增，不复用已作废编号',
    '实验明细只写本文件，不要写进 PROGRESS.md；进度区只留简要进展与证据指针',
    '优先用精确 edit 追加或更正表格行，不要覆盖、删除或重写已有实验',
    '复盘照常进行，不依赖本开关',
  ]) {
    assert.ok(text.includes(phrase), 'L0/L1 主模型 lead 注入缺失：' + phrase)
  }
  assert.ok(!text.includes('文件由插件在本工作区首次主会话任务开始时初始化'), '规则不得在热开启时宣称文件已存在')
  assert.ok(!text.includes('L2 工具权限：'), '非 L2 编排者不应收到 L2 闸门权限说明')
  const subContextText = h.contexts[0].text({
    session: { id: 's-exp-l0', header: { cwd: tmp, origin: 'subagent' } },
  })
  assert.ok(!subContextText.includes('[实验记录 · 独立文件'), '子 Agent 上下文不得追加实验记录规则')
})

test('experimentRecord 开启覆盖 L1、L2、advice 与续接：均初始化同一工作区实验记录且规则随角色区分', async (t) => {
  const branches = [
    { label: 'L1', sid: 's-exp-l1', script: l1, mainProvider: 'workp', mainModel: 'worker-model', level: 'L1' },
    { label: 'L2', sid: 's-exp-l2', script: l2, mainProvider: 'orgp', mainModel: 'orchestrator-model', level: 'L2' },
    {
      label: 'advice', sid: 's-exp-advice', script: l2, mainProvider: 'orgp', mainModel: 'orchestrator-model',
      level: 'L2', config: { mode: 'advice' },
    },
  ]
  for (const b of branches) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-exp-branch-'))
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
    const h = makeHarness({
      cwd: tmp, scripts: [b.script], mainProvider: b.mainProvider, mainModel: b.mainModel,
      config: { experimentRecord: true, ...(b.config || {}) },
    })
    t.after(() => h.dispose())
    const agent = h.makeAgent(b.sid)
    await h.ready
    await h.run(h.payload(agent, `${b.label} 分支执行实际实验并记录数值与证据`))
    const exp = path.join(tmp, '.agent-team', 'EXPERIMENT-LOG.md')
    assert.ok(fs.existsSync(exp), b.label + ' 分支也应在主会话任务开始时创建实验记录')
    const rec = h.record(b.sid)
    assert.equal(rec?.level, b.level, b.label + ' 路由级别')
    const text = h.routeText(b.sid)
    assert.ok(text.includes('[实验记录 · 独立文件'), b.label + ' 应注入实验记录规则')
    assert.ok(text.includes(exp), b.label + ' 应指向当前工作区的固定文件')
    if (b.label === 'L2') {
      assert.ok(text.includes('只由你（本会话主模型、当前 L2 编排者 lead）读、写、整理此文件'))
      assert.ok(text.includes('具体实验交给 worker，但不得给子 Agent 增加“写/整理实验记录”任务'))
      assert.ok(text.includes('L2 工具权限：硬闸门仅放行本会话实验记录文件与当前会话 PROGRESS.md 的 read/edit/write；archive/ 一律拒绝读写'))
      assert.ok(text.includes('你是 L2 lead，自身只读写本会话 PROGRESS.md 与实验记录开关开启时的本会话实验记录文件'))
      assert.ok(text.includes('需留档的旧进度记录应委派子 Agent 写入同会话 archive/ 并核对'))
      assert.ok(!text.includes('以及本会话 archive/ 下直接留档文件'))
    } else {
      assert.ok(text.includes('只由你（本会话主模型 lead）读、写、整理此文件'))
      assert.ok(!text.includes('L2 工具权限：'), b.label + ' 不应收到 L2 编排权限说明')
    }
  }

  // 续接：上一轮默认关闭未创建；热开启后「继续」恢复旧 L2 时也应幂等初始化，再回到原任务。
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-exp-resume-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const h = makeHarness({ cwd: tmp, scripts: [l2], mainProvider: 'orgp', mainModel: 'orchestrator-model' })
  t.after(() => h.dispose())
  const agent = h.makeAgent('s-exp-resume')
  await h.ready
  await h.run(h.payload(agent, '先完成一组缓存实验并总结关键数值'))
  const exp = path.join(tmp, '.agent-team', 'EXPERIMENT-LOG.md')
  assert.equal(h.record('s-exp-resume')?.level, 'L2')
  assert.equal(fs.existsSync(exp), false, '关闭状态的第一次任务不得预先创建')
  h.config.experimentRecord = true
  await h.run(h.payload(agent, '继续'))
  assert.ok(fs.existsSync(exp), '续接恢复的主会话任务也应初始化实验记录')
  assert.equal(h.record('s-exp-resume')?.level, 'L2', '续接仍恢复原 L2 路由')
  assert.ok(h.routeText('s-exp-resume').includes('[实验记录 · 独立文件'))
})

test('实验记录已有内容绝不覆盖、同工作区跨会话共用；关闭后只撤回规则不删除文件', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-exp-existing-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const exp = path.join(tmp, '.agent-team', 'EXPERIMENT-LOG.md')
  fs.mkdirSync(path.dirname(exp), { recursive: true })
  const original = '# 已有实验记录\n- KEEP_MY_EXACT_CONTENT_7d31\n| 2026-01-01T00:00:00+08:00 | E01 | 旧实验 | 不改 | 42 | 保留 | a.md |\n'
  fs.writeFileSync(exp, original, 'utf8')
  const h = makeHarness({ cwd: tmp, scripts: [l0, l0], config: { experimentRecord: true } })
  t.after(() => h.dispose())
  const a = h.makeAgent('s-exp-first')
  const b = h.makeAgent('s-exp-second')
  await h.ready
  await h.run(h.payload(a, '第一个会话做缓存实验并记录命中率'))
  assert.equal(fs.readFileSync(exp, 'utf8'), original, '已有实验记录必须逐字保留，不写表头覆盖')
  await h.run(h.payload(b, '第二个会话继续做实验，复用同一工作区记录文件'))
  assert.equal(fs.readFileSync(exp, 'utf8'), original, '另一会话也不得覆盖已有内容')
  assert.ok(h.routeText('s-exp-first').includes(exp))
  assert.ok(h.routeText('s-exp-second').includes(exp))

  h.config.experimentRecord = false
  assert.ok(fs.existsSync(exp), '关闭开关不得删除已有实验记录')
  assert.equal(fs.readFileSync(exp, 'utf8'), original)
  assert.ok(!h.routeText('s-exp-first').includes('[实验记录 · 独立文件'))
  assert.ok(!h.routeText('s-exp-second').includes('[实验记录 · 独立文件'))
  assert.equal(h.record('s-exp-first')?.level, 'L0', '关闭后路由记录仍可解析，原行为不变')
})

test('experimentRecord 热开启：立即注入规则，下一次主会话任务才初始化；再关闭只撤回规则', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-exp-hot-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const h = makeHarness({ cwd: tmp, scripts: [l0, l0] })
  t.after(() => h.dispose())
  const agent = h.makeAgent('s-exp-hot')
  await h.ready
  await h.run(h.payload(agent, '先完成第一组缓存对照实验并给出结果'))
  const exp = path.join(tmp, '.agent-team', 'EXPERIMENT-LOG.md')
  assert.equal(fs.existsSync(exp), false)
  assert.ok(!h.routeText('s-exp-hot').includes('[实验记录 · 独立文件'))

  h.config.experimentRecord = true
  const hotText = h.routeText('s-exp-hot')
  assert.ok(hotText.includes('[实验记录 · 独立文件'), '热开启后活跃主会话的路由上下文立即带上规则')
  assert.ok(hotText.includes('插件将在本工作区首次主会话任务自动初始化该文件'))
  assert.ok(hotText.includes('热开启后若该文件尚未创建，不要假定文件已存在，也不要手动创建'))
  assert.ok(!hotText.includes('文件由插件在本工作区首次主会话任务开始时初始化'), '热开启时不得宣称实验记录文件已经存在')
  assert.equal(fs.existsSync(exp), false, '仅上下文刷新不创建文件，仍由下一次主会话任务初始化')
  await h.run(h.payload(agent, '运行第二组实验并记录命中率与证据'))
  assert.ok(fs.existsSync(exp), '热开启后的下一次主会话任务应初始化文件')
  assert.ok(h.routeText('s-exp-hot').includes(exp))
  const content = fs.readFileSync(exp, 'utf8')

  h.config.experimentRecord = false
  assert.ok(!h.routeText('s-exp-hot').includes('[实验记录 · 独立文件'), '热关闭后下一次上下文刷新立即撤回规则')
  assert.ok(!h.routeText('s-exp-hot').includes('只由你（本会话主模型'))
  assert.ok(fs.existsSync(exp), '热关闭不删除已有实验记录')
  assert.equal(fs.readFileSync(exp, 'utf8'), content)
})

test('L2 实验记录闸门：仅精确放行当前会话实验记录与 PROGRESS，archive 一律拒绝且受开关约束', async (t) => {
  const { tmp, h, agent, sid, file } = await activateL2(t, {
    config: { experimentRecord: true, workerReasoningEffort: '' },
  })
  const at = (name, args = {}) => ({ name, arguments: args, agent })
  const exp = path.join(tmp, '.agent-team', 'EXPERIMENT-LOG.md')
  const relExp = path.relative(tmp, exp)
  const archiveDir = path.join(path.dirname(file), 'archive')
  const archiveRelDir = path.relative(tmp, archiveDir)
  const archiveFile = path.join(archiveDir, 'PROGRESS-keep.md')
  assert.ok(fs.existsSync(exp), 'L2 闸门测试的前置：任务开始时应已初始化实验记录')
  const route = h.routeText(sid)
  assert.ok(route.includes('[实验记录 · 独立文件'))
  assert.ok(route.includes(exp))
  assert.ok(route.includes('只由你（本会话主模型、当前 L2 编排者 lead）读、写、整理此文件'))
  assert.ok(route.includes('L2 工具权限：硬闸门仅放行本会话实验记录文件与当前会话 PROGRESS.md 的 read/edit/write；archive/ 一律拒绝读写'))
  assert.ok(route.includes('你是 L2 lead，自身只读写本会话 PROGRESS.md 与实验记录开关开启时的本会话实验记录文件'))
  assert.ok(route.includes('需留档的旧进度记录应委派子 Agent 写入同会话 archive/ 并核对'))
  assert.ok(!route.includes('archive/ 下直接留档文件'), 'L2 规则不得再允许 lead 自己读写 archive/')
  assert.ok(!route.includes('硬闸门已放行本会话实验记录文件'), '不得再宣称放行 archive 留档')

  async function expectKind(target, kind, label) {
    for (const name of ['read', 'edit', 'write']) {
      const args = name === 'edit'
        ? { file_path: target, old_string: 'a', new_string: 'b' }
        : name === 'write' ? { file_path: target, content: 'x' } : { file_path: target }
      const decision = await h.preTool(at(name, args))
      assert.equal(decision.kind, kind, `${label}：${name} ${target} -> ${decision.kind}`)
      if (kind === 'deny') assert.match(decision.reason, /PROGRESS\.md 与实验记录文件/)
    }
  }

  // 开关开启时：实验记录的绝对/相对路径、正常大小写及 Windows 大小写变体均精确放行。
  const expTargets = [
    exp, relExp, '.agent-team/EXPERIMENT-LOG.md',
    ...(process.platform === 'win32'
      ? ['.AGENT-TEAM/experiment-log.MD', exp.toUpperCase()]
      : []),
  ]
  for (const target of expTargets) await expectKind(target, 'allow', '开关开启的实验记录')

  // 严格白名单：当前会话 archive/ 的真实旧档、不存在文件、大小写变体、相对路径与子目录全部拒绝。
  fs.mkdirSync(archiveDir, { recursive: true })
  fs.writeFileSync(archiveFile, 'OLD_ARCHIVE_MUST_STAY_READONLY_TO_LEAD\n', 'utf8')
  const archiveFileRel = archiveRelDir + '/PROGRESS-keep.md'
  const archiveTargets = [
    archiveFile, archiveRelDir + '\\PROGRESS-keep.md', archiveFileRel, archiveRelDir + '/PROGRESS-2026-12-21.md',
    path.join(archiveDir, 'PROGRESS-missing.md'), path.join(archiveDir, 'sub', 'old.md'), archiveDir,
    ...(process.platform === 'win32' ? [archiveFile.toUpperCase(), path.relative(tmp, archiveFile).toUpperCase()] : []),
  ]
  for (const target of archiveTargets) await expectKind(target, 'deny', '当前会话 archive 一律拒绝（存在旧档/不存在/大小写/子目录）')

  const traversalToSecret = '.agent-team/sessions/' + encodeURIComponent(sid) + '/archive/../../../../secret.txt'
  const deniedTargets = [
    path.join(tmp, 'secret.txt'),
    path.join(tmp, 'other-workspace', '.agent-team', 'EXPERIMENT-LOG.md'),
    path.join(tmp, '.agent-team', 'EXPERIMENT-LOG.md.bak'),
    path.join(tmp, '.agent-team', 'experiments', 'EXPERIMENT-LOG.md'),
    path.join(archiveDir, 'sub', 'old.md'),
    path.join(path.dirname(file), '..', 'other-session', 'archive', 'PROGRESS-keep.md'),
    path.join(path.dirname(file), '..', 'other-session', 'PROGRESS.md'),
    traversalToSecret,
  ]
  for (const target of deniedTargets) await expectKind(target, 'deny', '越界路径')

  // 实验记录不是通用可执行入口：仅 read/edit/write 放行；grep/pwsh/apply_patch 等仍须派给 worker。
  for (const [name, args] of [
    ['grep', { pattern: 'E01', path: exp }],
    ['glob', { pattern: '**/*.md', path: archiveDir }],
    ['pwsh', { command: 'Get-Content .agent-team/EXPERIMENT-LOG.md' }],
    ['apply_patch', { input: '*** Begin Patch' }],
  ]) {
    const decision = await h.preTool(at(name, args))
    assert.equal(decision.kind, 'deny', name + ' 不应因实验记录或 archive 路径获得执行权限')
    assert.match(decision.reason, /PROGRESS\.md 与实验记录文件/)
  }

  // 热关闭：实验记录立即拒绝且规则撤回，但文件保留；PROGRESS 仍可用，archive 仍一律拒绝。
  h.config.experimentRecord = false
  const offDecision = await h.preTool(at('write', { file_path: exp, content: 'x' }))
  assert.equal(offDecision.kind, 'deny', '关闭后实验记录不再放行')
  assert.match(offDecision.reason, /PROGRESS\.md 与实验记录文件/)
  for (const target of expTargets) await expectKind(target, 'deny', '开关关闭的实验记录')
  assert.ok(!h.routeText(sid).includes('[实验记录 · 独立文件'), '热关闭后实验记录规则必须撤回')
  assert.ok(fs.existsSync(exp), '关闭开关不删除已有实验记录')
  await expectKind(file, 'allow', '关闭实验记录后当前进度仍放行')
  for (const target of archiveTargets) await expectKind(target, 'deny', '关闭实验记录后 archive 仍一律拒绝')

  // 再热开启：恢复实验记录放行与注入，无需重启或新建会话；archive 仍不放行。
  h.config.experimentRecord = true
  await expectKind(exp, 'allow', '再次热开启的实验记录')
  assert.ok(h.routeText(sid).includes('[实验记录 · 独立文件'))
  await expectKind(archiveFile, 'deny', '再次热开启后 archive 仍拒绝')
  assert.equal(fs.readFileSync(archiveFile, 'utf8'), 'OLD_ARCHIVE_MUST_STAY_READONLY_TO_LEAD\n', '拒绝期间旧档不得被改动')
})

test('子 Agent 写保护：write/edit/apply_patch 对解析后的实验记录精确路径硬拒，代码、其他文件与共享 PROGRESS 不受影响', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-sub-exp-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  const exp = path.join(tmp, '.agent-team', 'EXPERIMENT-LOG.md')
  fs.mkdirSync(path.dirname(exp), { recursive: true })
  const original = '# 实验记录\n- 子 Agent 不得改写\n'
  fs.writeFileSync(exp, original, 'utf8')
  const h = makeHarness({ cwd: tmp, config: { experimentRecord: true } })
  t.after(() => h.dispose())
  await h.ready
  const child = h.makeAgent('s-child-exp', { cwd: tmp, origin: 'subagent' })
  const at = (name, args = {}) => ({ name, arguments: args, agent: child })
  const relExp = path.relative(tmp, exp)
  const traversal = path.join(tmp, 'scratch') + path.sep + '..' + path.sep + path.join('.agent-team', 'EXPERIMENT-LOG.md')
  const expTargets = [
    exp, relExp, '.agent-team/EXPERIMENT-LOG.md', traversal,
    ...(process.platform === 'win32' ? [exp.toUpperCase(), '.AGENT-TEAM/experiment-log.MD'] : []),
  ]
  const codeFile = path.join(tmp, 'src.js')
  const assertDenied = (decision, label) => {
    assert.equal(decision.kind, 'deny', label)
    assert.match(decision.reason, /子 Agent 不得写入本会话实验记录文件/)
    assert.match(decision.reason, /只回报数字\/证据/)
  }
  for (const target of expTargets) {
    assertDenied(await h.preTool(at('write', { file_path: target, content: 'overwrite' })), '子 Agent write 实验记录：' + target)
    assertDenied(await h.preTool(at('edit', { file_path: target, old_string: 'a', new_string: 'b' })), '子 Agent edit 实验记录：' + target)
    for (const patch of [
      '*** Begin Patch\n*** Add File: ' + target + '\n+x\n*** End Patch',
      '*** Begin Patch\n*** Update File: ' + target + '\n@@\n-a\n+b\n*** End Patch',
      '*** Begin Patch\n*** Delete File: ' + target + '\n*** End Patch',
    ]) {
      assertDenied(await h.preTool(at('apply_patch', { input: patch })), '子 Agent apply_patch 实验记录：' + target)
    }
  }
  // 多文件补丁或改名目标命中实验记录，同样整次拒绝。
  for (const patch of [
    '*** Begin Patch\n*** Update File: ' + codeFile + '\n@@\n-a\n+b\n*** Update File: ' + exp + '\n@@\n-old\n+new\n*** End Patch',
    '*** Begin Patch\n*** Update File: ' + codeFile + '\n*** Move to: ' + exp + '\n@@\n-a\n+b\n*** End Patch',
  ]) {
    assertDenied(await h.preTool(at('apply_patch', { input: patch })), '含实验记录目标的多文件/移动补丁应拒绝')
  }
  assert.equal(fs.readFileSync(exp, 'utf8'), original, '被拒绝的调用不得改动真实实验记录')

  // 同样的落盘工具对代码、其他同名文件、其他目录同名文件与共享 PROGRESS 都放行；命令/PTC 根不加额外阻断。
  const sibling = path.join(tmp, '.agent-team', 'EXPERIMENT-LOG.md.bak')
  const nested = path.join(tmp, 'work', '.agent-team', 'EXPERIMENT-LOG.md')
  const sharedProgress = sessionProgress(tmp, 's-lead')
  for (const [name, args, label] of [
    ['write', { file_path: codeFile, content: 'x' }, 'write 代码'],
    ['edit', { file_path: codeFile, old_string: 'a', new_string: 'b' }, 'edit 代码'],
    ['apply_patch', { input: '*** Begin Patch\n*** Update File: ' + codeFile + '\n@@\n-a\n+b\n*** End Patch' }, 'apply_patch 代码'],
    ['write', { file_path: sibling, content: 'x' }, 'write 同前缀备份文件'],
    ['write', { file_path: nested, content: 'x' }, 'write 其他目录同名文件'],
    ['write', { file_path: sharedProgress, content: 'x' }, 'write 共享 PROGRESS'],
    ['edit', { file_path: sharedProgress, old_string: 'a', new_string: 'b' }, 'edit 共享 PROGRESS'],
    ['pwsh', { command: 'git status --short' }, 'pwsh'],
    ['run_code', { code: '1' }, 'run_code'],
  ]) {
    const decision = await h.preTool(at(name, args))
    assert.equal(decision.kind, 'allow', label + ' 不应受子 Agent 实验记录写保护影响：' + JSON.stringify(decision))
  }

  // 开关关闭时，固定实验记录仍不是子 Agent 的写入入口；主会话（非 subagent）不受这条子 Agent 写保护限制。
  h.config.experimentRecord = false
  assertDenied(await h.preTool(at('apply_patch', { input: '*** Begin Patch\n*** Delete File: ' + exp + '\n*** End Patch' })), '开关关闭时子 Agent 仍不得写实验记录')
  const mainAgent = h.makeAgent('s-main-exp', { cwd: tmp })
  assert.equal((await h.preTool({ name: 'write', arguments: { file_path: exp, content: 'x' }, agent: mainAgent })).kind, 'allow', '写保护仅针对 origin=subagent，不阻断主会话')
})

test('计划一契约：PROGRESS 模板与 L2 注入均包含滑动保留、lead-only 清理、先写后删与短回报', async (t) => {
  const { h, file, sid } = await activateL2(t, { config: { workerReasoningEffort: '' } })
  const progress = fs.readFileSync(file, 'utf8')
  for (const phrase of [
    '> 约定（进度区滑动保留）',
    '所有仍在运行的子 Agent 的 [subagent/start] 条目 + 最近一条终态记录',
    '只有 lead 负责清理：先写新记录并读回确认，再用精确 edit 删除更早的终态记录',
    '仍在运行的其他子 Agent 的 start 不得删除',
    '只清理「## 三、进度区」下的 ### 条目；H1、开头说明、元信息、分工表、产物索引与插件标记一律不动',
    '需留档的旧进度记录应委派子 Agent 写入同会话 archive/ 并核对，之后由 lead 用精确 edit 从进度区删旧（仅 lead 清理进度）',
    'lead 不亲自读写 archive/',
    '原超限自动归档算法不变',
    '进度区不是实验记录区',
    '未启用实验记录时不得写',
  ]) {
    assert.ok(progress.includes(phrase), 'PROGRESS 模板滑动保留约定缺失：' + phrase)
  }
  assert.equal((progress.match(/^## /gm) || []).length, 3, '模板仍只保留分工表、产物索引、进度区三个二级标题')
  assert.match(progress, /^## 一、分工表$/m)
  assert.match(progress, /^## 二、产物索引$/m)
  assert.match(progress, /^## 三、进度区（追加记录）$/m)
  assert.match(progress, /^\| # \| 角色 \| 子任务 \| 状态 \|$/m)

  const text = h.routeText(sid)
  for (const phrase of [
    '进度区滑动保留：任一时刻只保留「所有仍在运行的子 Agent 的 [subagent/start] 条目 + 最近一条终态记录」',
    '分工表与产物索引是长期信息，一律保留',
    '只有 lead 清理进度区；子 Agent 只做任务并回报，不删记录',
    '最终回复会在 [subagent/end] 自动摘要并截到 220 字符',
    '不要求它写长篇进度报告',
    '最终回复必须极简（≤220 字符，说清结论、产物、验证与风险）',
    '- 摘要：≤300 字符，只写结论与关键数字',
    '时间用带时区的 ISO 8601',
    '写完新快照才能删旧快照，不删其他活跃记录',
    '清理顺序：先写新记录，读回确认，再删除旧记录',
    'old_string',
    '不得用整文件 write 覆盖 PROGRESS，不得模糊替换',
    '清理范围仅限「## 三、进度区（追加记录）」下的 ### 条目；H1、开头说明、元信息、## 一、分工表、## 二、产物索引、插件标记一律不动',
    '需留档的旧进度记录应委派子 Agent 写入同会话 archive/ 并核对，之后由 lead 用精确 edit 从进度区删旧（仅 lead 清理进度）',
    '你是 L2 lead，自身只读写本会话 PROGRESS.md 与实验记录开关开启时的本会话实验记录文件',
    '进度区不是实验记录区，不要把实验日志写进 PROGRESS',
  ]) {
    assert.ok(text.includes(phrase), 'L2 注入的计划一约定缺失：' + phrase)
  }
  assert.ok(!progress.includes('要留档的旧记录先移到同会话 archive/'), '模板不得再指示 lead 自己写 archive/')
  assert.ok(!text.includes('要留档的旧记录先移到同会话 archive/'), 'L2 指令不得再指示 lead 自己写 archive/')
  assert.ok(!text.includes('当前会话 archive/ 下直接留档文件'), 'L2 指令不得再允许 lead 直接读写 archive/')
})
