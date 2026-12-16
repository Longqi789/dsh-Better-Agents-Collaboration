import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  isPureResumeText,
  isRestorableRecord,
  msgText,
  findLatestRouteRecord,
  buildReviewerHistory,
  renderPrevRecordBlock,
  loadRouteState,
  saveRouteState,
  ROUTE_RECORD_PREFIX,
} from '../lib/resume.js'

const restorable = (extra = {}) => ({
  v: 1,
  id: 'route-1',
  at: 1000,
  status: 'ok',
  level: 'L2',
  reason: '需要多角色协作',
  plan: [{ role: '架构师', task: '设计模块', needs: '' }],
  ...extra,
})

test('纯续接指令识别：命中典型续接词，拒绝带新内容的消息', () => {
  const yes = [
    '继续', '继续吧', '继续啊', '继续！', '继续……', '继续任务', '继续任务吧', '继续工作',
    '继续上面的任务', '继续之前的任务', '继续刚才的任务', '继续完成任务', '继续做任务',
    '继续执行', '继续完成', '继续做', '继续干', '继续来', '继续，', '继续上面', '继续之前', '继续刚才',
    '接着', '接着做', '接着干', '接着来', '接着继续', '接着上面的任务', '接着之前的',
    '接续', '接续任务',
    'go on', 'continue', 'continue the task', 'please continue', 'continue please',
    'keep going', 'resume', 'Continue...',
  ]
  for (const s of yes) assert.equal(isPureResumeText(s), true, '应识别为纯续接：' + s)
  const no = [
    '', '你好', '继续吗？', '继续帮我写一个爬虫', '继续完成剩下的翻译', '接着奏乐接着舞',
    '帮我继续任务', '任务继续', '继续 好吗', '好的继续', '然后继续',
  ]
  for (const s of no) assert.equal(isPureResumeText(s), false, '不应识别为纯续接：' + s)
})

test('可恢复记录判定：仅 status=ok 且 L1/L2 可恢复', () => {
  assert.equal(isRestorableRecord(restorable()), true)
  assert.equal(isRestorableRecord(restorable({ level: 'L1' })), true)
  assert.equal(isRestorableRecord(restorable({ level: 'L0' })), false)
  assert.equal(isRestorableRecord(restorable({ status: 'failed' })), false)
  assert.equal(isRestorableRecord(restorable({ status: 'no-target' })), false)
  assert.equal(isRestorableRecord(restorable({ v: 2 })), false)
  assert.equal(isRestorableRecord(null), false)
  assert.equal(isRestorableRecord({ level: 'L2', status: 'ok' }), false)
})

test('消息文本提取兼容字符串与块数组', () => {
  assert.equal(msgText({ content: '纯文本' }), '纯文本')
  assert.equal(msgText({ content: [{ type: 'text', text: 'a' }, { type: 'image', text: 'x' }, { type: 'text', text: 'b' }] }), 'a\nb')
  assert.equal(msgText({ content: [] }), '')
  assert.equal(msgText({}), '')
})

test('从消息历史扫描最新路由记录', () => {
  const messages = [
    { id: 'm1', role: 'system', content: '杂项\n' + ROUTE_RECORD_PREFIX + JSON.stringify(restorable({ id: 'old', at: 100 })) },
    { id: 'm2', role: 'assistant', content: '没有记录' },
    { id: 'm3', role: 'system', content: ROUTE_RECORD_PREFIX + JSON.stringify(restorable({ id: 'new', at: 200, level: 'L1' })) },
  ]
  const rec = findLatestRouteRecord(messages)
  assert.equal(rec.id, 'new')
  assert.equal(rec.level, 'L1')
  assert.equal(findLatestRouteRecord([]), null)
  assert.equal(findLatestRouteRecord(null), null)
  assert.equal(findLatestRouteRecord([{ role: 'assistant', content: '无' }]), null)
})

test('评审历史上下文：截断、排除当前消息、标注中断、附带上一轮路由记录', () => {
  const history = [
    { id: 'h1', role: 'user', content: '请做一件大事' },
    { id: 'h2', role: 'assistant', content: '收到' },
    { id: 'h3', role: 'user', content: '请团队并行梳理' },
  ]
  const prev = restorable({ progressPath: 'D:\\work\\.agent-team\\PROGRESS.md', plan: [{ role: '架构师', task: '设计', needs: '' }] })
  const text = buildReviewerHistory(history, { maxTurns: 6, excludeIds: new Set(['h3']), prevRecord: prev })
  assert.match(text, /会话历史（最近几轮/)
  assert.match(text, /\[user\] 请做一件大事/)
  assert.match(text, /\[assistant\] 收到/)
  assert.equal(text.includes('请团队并行梳理'), false, '当前消息应被排除')
  assert.match(text, /上一轮路由记录/)
  assert.match(text, /L2（多 Agent 协作）/)
  assert.match(text, /D:\\work\\\.agent-team\\PROGRESS\.md/)
  assert.match(text, /续接规则/)

  const interrupted = buildReviewerHistory([{ id: 'h1', role: 'user', content: '请做一件大事' }], { maxTurns: 6, excludeIds: new Set() })
  assert.match(interrupted, /可能因中断未完成/)

  assert.equal(buildReviewerHistory([], { maxTurns: 6, excludeIds: new Set() }), '')
  const noPrev = buildReviewerHistory([{ id: 'h1', role: 'user', content: '你好' }], { maxTurns: 6, excludeIds: new Set(), prevRecord: { level: 'L0', status: 'ok', v: 1, id: 'x' } })
  assert.equal(noPrev.includes('上一轮路由记录'), false, 'L0 记录不构成可恢复的上一轮路由')
})

test('上一轮路由记录块包含等级、理由、分工与进度文件', () => {
  const text = renderPrevRecordBlock(restorable({
    reason: '任务复杂需要分工',
    plan: [{ role: '需求', task: '梳理' }, { role: '开发', task: '实现' }],
    progressPath: 'C:\\tmp\\PROGRESS.md',
  }))
  assert.match(text, /L2（多 Agent 协作）/)
  assert.match(text, /任务复杂需要分工/)
  assert.match(text, /1\. 需求：梳理；2\. 开发：实现/)
  assert.match(text, /C:\\tmp\\PROGRESS\.md/)
})

test('route-state 文件读写往返与损坏容错', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-collab-state-'))
  const file = path.join(tmp, '.agent-team', 'route-state.json')
  const rec = restorable({ id: 'r1' })
  assert.equal(saveRouteState(file, 'session-a', rec), true)
  assert.equal(fs.existsSync(file), true)
  const loaded = loadRouteState(file)
  assert.equal(loaded.sessionId, 'session-a')
  assert.equal(loaded.record.id, 'r1')
  assert.equal(loaded.record.level, 'L2')
  assert.equal(typeof loaded.at, 'number')

  assert.equal(loadRouteState(path.join(tmp, 'missing.json')), null)
  fs.writeFileSync(path.join(tmp, 'broken.json'), '{bad json', 'utf8')
  assert.equal(loadRouteState(path.join(tmp, 'broken.json')), null)
  fs.writeFileSync(path.join(tmp, 'empty.json'), JSON.stringify({ record: { id: 'x' } }), 'utf8')
  assert.equal(loadRouteState(path.join(tmp, 'empty.json')), null, '缺 sessionId 应判无效')
  assert.equal(saveRouteState(null, 's', rec), false)
  assert.equal(saveRouteState(file, '', rec), false)
  fs.rmSync(tmp, { recursive: true, force: true })
})
