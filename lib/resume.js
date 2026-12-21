// lib/resume.js — dsh-Better-Agents-Collaboration 断点续接纯逻辑
//
// 不依赖任何 DSH 运行时与外部包（仅 node:fs / node:path），可独立单元测试。
// 职责：
//   1. 识别「纯续接指令」（继续 / 接着 / 接续 / continue …），区分于无关新消息；
//   2. 判断一条路由记录是否可恢复（status=ok 且 L1/L2）；
//   3. 从会话消息历史中扫描最后一条插件路由记录（兜底来源）；
//   4. 为评审模型构建「会话历史 + 上一轮路由记录」上下文；
//   5. route-state.json 状态文件的读写（跨 DSH 重启恢复）。

import fs from 'node:fs'
import path from 'node:path'

export const ROUTE_RECORD_PREFIX = 'BA_COLLAB_ROUTE_V1 '
export const ROUTE_STATE_FILENAME = 'route-state.json'

// 续接指令词表：长词在前，避免被短词提前截断；整体以 ^…$ 锚定，
// 词尾只允许语气词与标点/空白，因此「继续帮我写个爬虫」这类带新内容的
// 消息不会被当成纯续接指令，而是走「带历史的常规评审」。
const RESUME_WORDS = [
  '继续完成上面的任务', '继续完成之前的任务', '继续完成刚才的任务',
  '继续上面的任务', '继续之前的任务', '继续刚才的任务',
  '继续完成任务', '继续做任务',
  '继续执行', '继续完成', '继续任务', '继续工作', '继续上面', '继续之前', '继续刚才',
  '继续接着', '继续做', '继续干', '继续来', '继续吧', '继续啊', '继续呀', '继续',
  '接着继续', '接着上面的任务', '接着之前的任务', '接着上面的', '接着之前的',
  '接着做', '接着干', '接着来', '接着任务', '接着',
  '接续任务', '接续',
  'continue the task', 'continue please', 'please continue', 'go on', 'keep going',
  'continue', 'resume',
]
const RESUME_SUFFIX = '(?:吧|啊|呀)?'
const RESUME_TAIL = '[!！。.~～,，?？\\s\'’"”“‘’「」『』…]*'

export const RESUME_PATTERN = new RegExp(
  '^(?:' + RESUME_WORDS.join('|') + ')' + RESUME_SUFFIX + RESUME_TAIL + '$',
  'i',
)

export function isPureResumeText(text) {
  const s = String(text ?? '').trim()
  if (!s) return false
  return RESUME_PATTERN.test(s)
}

export function isRestorableRecord(record) {
  return !!record
    && record.v === 1
    && record.status === 'ok'
    && (record.level === 'L1' || record.level === 'L2')
}

export function clip(text, max) {
  const s = String(text ?? '')
  if (s.length <= max) return s
  return `${s.slice(0, Math.max(0, max - 1))}…`
}

// 兼容用户消息 content 的两种形态：标准块数组（TextBlock[]）与纯字符串。
export function msgText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter(b => b && b.type === 'text' && typeof b.text === 'string')
      .map(b => b.text)
      .join('\n')
  }
  return ''
}

export function parseRouteRecordLine(line) {
  const s = String(line ?? '')
  if (!s.startsWith(ROUTE_RECORD_PREFIX)) return null
  try {
    return JSON.parse(s.slice(ROUTE_RECORD_PREFIX.length))
  } catch {
    return null
  }
}

// 从消息列表（任意角色）中扫描最后一条路由记录，按 at 取最新。
export function findLatestRouteRecord(messages, prefix = ROUTE_RECORD_PREFIX) {
  let best = null
  for (const m of Array.isArray(messages) ? messages : []) {
    const text = msgText(m)
    if (!text) continue
    for (const line of text.split(/\r?\n/)) {
      if (prefix && !line.startsWith(prefix)) continue
      const rec = parseRouteRecordLine(line)
      if (rec && rec.id && (!best || Number(rec.at || 0) > Number(best.at || 0))) best = rec
    }
  }
  return best
}

// 为评审器构建历史上下文文本；无历史且无上一轮路由时返回空字符串。
export function buildReviewerHistory(messages, opts = {}) {
  const maxTurns = Math.max(0, Math.round(Number(opts.maxTurns ?? 6)))
  const excludeIds = opts.excludeIds instanceof Set ? opts.excludeIds : new Set()
  const clipLen = Math.max(40, Math.round(Number(opts.clipLen ?? 300)))
  const prevRecord = opts.prevRecord || null

  const kept = []
  for (const m of Array.isArray(messages) ? messages : []) {
    const id = m?.id
    if (typeof id === 'string' && excludeIds.has(id)) continue
    const role = m?.role
    if (role !== 'user' && role !== 'assistant') continue
    const text = msgText(m).trim()
    if (!text) continue
    kept.push({ role, text })
  }
  if (!kept.length && !prevRecord) return ''

  const lines = []
  const tail = kept.slice(-maxTurns)
  if (tail.length) {
    lines.push('【会话历史（最近几轮，用于理解上下文；不改变对用户当前消息的评审）】')
    for (const k of tail) {
      lines.push(`- [${k.role}] ${clip(k.text, clipLen)}`)
    }
    const last = tail[tail.length - 1]
    if (last && last.role === 'user') {
      lines.push('- （注意：最后一条用户消息之后没有助手回复，上一轮可能因中断未完成。）')
    }
  }
  if (prevRecord && isRestorableRecord(prevRecord)) {
    lines.push('', renderPrevRecordBlock(prevRecord))
  }
  return lines.join('\n')
}

export function renderPrevRecordBlock(record) {
  const levelLabel = record.level === 'L2' ? 'L2（多 Agent 协作）' : 'L1（工作模型单干）'
  const lines = [
    '【上一轮路由记录（中断前由插件发布，供续接判断参考）】',
    `- 等级：${levelLabel}`,
  ]
  if (record.reason) lines.push(`- 评审理由：${clip(String(record.reason), 200)}`)
  if (Array.isArray(record.plan) && record.plan.length) {
    lines.push('- 分工建议：' + record.plan.slice(0, 5)
      .map((p, i) => `${i + 1}. ${p?.role || '子任务'}：${p?.task || ''}`)
      .join('；'))
  }
  if (record.progressPath) lines.push(`- 共享进度文件：${record.progressPath}`)
  lines.push('- 续接规则：若用户新消息是「继续/接着/接续」等续接指令，应恢复上述等级与分工，接续原任务继续推进（通常仍评原等级）；若用户消息是与上述任务完全无关的新话题（如「你好」或全新任务），才按新任务独立评审。')
  return lines.join('\n')
}

// ────────────────────────────── route-state.json ──────────────────────────────
// 一个 cwd 一份；按 sessionId 归属，避免同目录多会话串用；写入失败静默降级。

export function loadRouteState(file) {
  try {
    if (!file || !fs.existsSync(file)) return null
    const raw = fs.readFileSync(file, 'utf8')
    const obj = JSON.parse(raw)
    if (!obj || typeof obj !== 'object') return null
    if (typeof obj.sessionId !== 'string' || !obj.sessionId) return null
    if (!obj.record || typeof obj.record !== 'object' || !obj.record.id) return null
    return {
      sessionId: obj.sessionId,
      record: obj.record,
      at: typeof obj.at === 'number' && Number.isFinite(obj.at) ? obj.at : 0,
    }
  } catch {
    return null
  }
}

export function saveRouteState(file, sessionId, record) {
  try {
    if (!file || !sessionId || !record) return false
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ sessionId, record, at: Date.now() }), 'utf8')
    return true
  } catch {
    return false
  }
}

// ────────────────────────────── active-route.json ──────────────────────────────
// 当前生效（不只是“可续接”）的路由上下文。所有评审结果（含 L0/advice/failed/no-target）
// 都要覆盖它；失效时必须写 active:false tombstone，不能靠删除文件清状态（本插件只移不删）。
// 读取视为缓存缺失：格式错误、sessionId 不匹配或 tombstone 都返回 null。
export const ACTIVE_ROUTE_FILENAME = 'active-route.json'

export function loadActiveRouteState(file) {
  try {
    if (!file || !fs.existsSync(file)) return null
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!obj || typeof obj !== 'object' || obj.v !== 1 || obj.active !== true) return null
    if (typeof obj.sessionId !== 'string' || !obj.sessionId) return null
    if (!obj.record || typeof obj.record !== 'object' || !obj.record.id) return null
    if (typeof obj.modelText !== 'string') return null
    return {
      sessionId: obj.sessionId,
      modelText: obj.modelText,
      record: obj.record,
      at: typeof obj.at === 'number' && Number.isFinite(obj.at) ? obj.at : 0,
    }
  } catch {
    return null
  }
}

function writeStateFileAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(36).slice(2) + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(value), 'utf8')
  fs.renameSync(tmp, file)
}

// 只有仍属于该会话的“可续接”指针才失效；写 tombstone，不删除。用于新的确定路由结果
// 不是可续接的 L1/L2（L0/advice/failed/no-target）时，避免以后“继续”复活旧任务。
export function clearRouteState(file, sessionId) {
  try {
    const current = loadRouteState(file)
    if (!file || !sessionId || !current || current.sessionId !== sessionId) return false
    writeStateFileAtomic(file, { v: 1, active: false, sessionId, at: Date.now() })
    return true
  } catch {
    return false
  }
}

export function saveActiveRouteState(file, sessionId, modelText, record) {
  try {
    if (!file || !sessionId || !record || typeof record !== 'object' || !record.id) return false
    if (typeof modelText !== 'string') return false
    writeStateFileAtomic(file, {
      v: 1, active: true, sessionId, modelText, record, at: Date.now(),
    })
    return true
  } catch {
    return false
  }
}

export function clearActiveRouteState(file, sessionId) {
  try {
    if (!file || !sessionId) return false
    // tombstone 先于内存遗忘落盘；写失败返回 false，由调用方记录。不删除文件。
    writeStateFileAtomic(file, { v: 1, active: false, sessionId, at: Date.now() })
    return true
  } catch {
    return false
  }
}
