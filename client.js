// client.js — dsh-Better-Agents-Collaboration 浏览器半侧：
//   1) 「设置 → 多Agent协作增强」设置页（模型分工、行为选项）；
//   2) 右侧边栏「多Agent分工面板」（评审分工表、子 Agent 实时状态、产物索引、进度区）。
//   3) 对话内的评审结果卡：从运行时上下文快照提取结构化评审，展示路由与分工，不追加用户消息。
// DSH 客户端模块系统的 lazy-CJS factory 格式；只用 React 内置能力，不引入其他插件的值。
window.__ModuleLoader__.load({
  id: 'dsh-Better-Agents-Collaboration',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    var React = require('react')
    var h = React.createElement

    var NS = 'dsh-Better-Agents-Collaboration'
    var inject = ['slots', 'configForms', 'remote', 'remote.models', 'remote.workspaceFiles', 'sidebarRightTabs', 'uiConversation', 'sessions', 'locale']
    // remote.workspaceFiles 已列入 inject（官方文件面板同样如此声明），确保挂载面板前服务已就绪；
    // 读取处仍保留 resolveFilesApi 双挂载兼容 + 不可用提示，精简客户端缺该服务时面板降级为错误横幅。
    var h0 = NS

    // 右侧边栏页签身份（id 全局唯一，也是 sidebar.right.pane.tab 槽位的业务 key）
    var TAB_ID = 'dsh-Better-Agents-Collaboration'
    var TAB_KIND = 'betteragentscollaboration'
    // 与 Host 的默认 progressFile 模板一致；写入配置后按当前会话展开，不会读取同工作区其它会话的进度。
    var PROGRESS_FALLBACK = '.agent-team/sessions/{sessionId}/PROGRESS.md'
    var PROGRESS_MAX_LINES = 400
    var PANEL_POLL_MS = 4000
    // 手动刷新反馈节奏：「刷新中…」至少停留 0.9 秒，之后显示「刷新完毕」1.5 秒再恢复，避免一闪而过。
    var REFRESH_MIN_BUSY_MS = 900
    var REFRESH_DONE_MS = 1500
    // 刷新三态状态机（纯逻辑，供组件与离线测试共用）：
    // - start()：idle/done → busy 并记录手动起点；已 busy 返回 false（防重入）。
    // - finish()：读取结束统一走这里。有手动起点 → busy 至少可见 minBusyMs，随后 done 停留 doneMs 再回 idle；
    //   无手动起点 → 无条件回落 idle（任何路径误置 busy 都能自愈，杜绝卡死）。
    // - dispose()：清理未决计时器，卸载后状态不再变化。
    function createRefreshMachine(setPhase, opts) {
      var o = opts || {}
      var minBusyMs = (typeof o.minBusyMs === 'number' && isFinite(o.minBusyMs)) ? o.minBusyMs : REFRESH_MIN_BUSY_MS
      var doneMs = (typeof o.doneMs === 'number' && isFinite(o.doneMs)) ? o.doneMs : REFRESH_DONE_MS
      var box = { current: 'idle' }
      var timers = { busy: null, done: null }
      var manualStartedAt = 0
      function setBoth(next) { box.current = next; setPhase(next) }
      function clearTimers() {
        if (timers.busy) { clearTimeout(timers.busy); timers.busy = null }
        if (timers.done) { clearTimeout(timers.done); timers.done = null }
      }
      function start() {
        if (box.current === 'busy') return false
        clearTimers()
        manualStartedAt = Date.now()
        setBoth('busy')
        return true
      }
      function finish() {
        if (!manualStartedAt) { clearTimers(); if (box.current === 'busy') setBoth('idle'); return }
        clearTimers()
        var elapsed = Date.now() - manualStartedAt
        timers.busy = setTimeout(function () {
          timers.busy = null
          manualStartedAt = 0
          setBoth('done')
          timers.done = setTimeout(function () { timers.done = null; setBoth('idle') }, doneMs)
        }, Math.max(0, minBusyMs - elapsed))
      }
      function dispose() { clearTimers() }
      return { box: box, start: start, finish: finish, dispose: dispose }
    }
    var USAGE_KEY = 'betterAgentsUsage'
    var USAGE_NS = NS + '.usage'
    var USAGE_COPY = {
      zh: {
        title: '任务用量', review: '评审', previous: '原评审', lead: '编排', main: '主会话',
        failed: '评审失败', resumed: '续接', advice: '仅建议', unknown: '模型未记录', suggested: '建议',
        pending: '待分派', waiting: '等待上报', missing: '用量未上报', partial: '部分上报',
        inProgress: '进行中', notStarted: '未开始', refreshing: '刷新中…', refreshDone: '刷新完毕',
        done: '已完成', running: '运行中', stopped: '已中断', error: '失败', external: '外部',
        noPlan: '本次评审未生成分工。', tokens: 'Token', unit: '万 Token',
        guide: '查看评审、编排和各分工的模型、Token 用量与进度', refresh: '刷新用量和共享进度',
        scope: '按模型累计输入和输出，含缓存。编排不含子 Agent。', unavailable: '用量暂不可用',
        unlinked: '未关联，见下方子 Agent', retry: '用量暂不可用，点击「刷新」重试',
      },
      en: {
        title: 'Task usage', review: 'Review', previous: 'Original review', lead: 'Orchestration', main: 'Main session',
        failed: 'Review failed', resumed: 'Resumed', advice: 'Advice only', unknown: 'Model unavailable', suggested: 'Suggested',
        pending: 'Unassigned', waiting: 'Awaiting usage', missing: 'Usage not reported', partial: 'Partial usage',
        inProgress: 'In progress', notStarted: 'Not started', refreshing: 'Refreshing…', refreshDone: 'Refreshed',
        done: 'Completed', running: 'Running', stopped: 'Interrupted', error: 'Failed', external: 'External',
        noPlan: 'No roles in this review.', tokens: 'tokens', unit: '× 10,000 tokens',
        guide: 'View models, token usage and progress for each role, review and orchestration', refresh: 'Refresh usage and shared progress',
        scope: 'Input including cache, plus output. Orchestration excludes child agents.', unavailable: 'Usage unavailable',
        unlinked: 'Unassigned, see agents below', retry: 'Usage unavailable, press Refresh to retry',
      },
    }
    function defaultCopy(key) { return USAGE_COPY.zh[key] }
    // 与 Host 侧 index.mjs 对齐：评审记录编码在动态运行时上下文的一个 section 内。
    var ROUTE_CONTEXT_NAME = 'better-agents-collaboration:route'
    var ROUTE_RECORD_PREFIX = 'BA_COLLAB_ROUTE_V1 '
    var REVIEW_KIND = 'better-agents-collaboration-review'
    var REVIEW_ID_PREFIX = 'ba-review-'

    var ROLE_DEFS = [
      { key: 'review', label: '评审模型', desc: '每个新任务先由它评审「是否需要多 Agent 协作」。留空 = 自动识别 Pro 级模型（如 deepseek-v4-pro）。' },
      { key: 'orchestrator', label: '编排模型', desc: 'L2 复杂任务的主编排者：读需求、拆分任务、分派子 Agent 并收尾。留空 = 自动识别 Pro 级模型。' },
      { key: 'worker', label: '工作模型', desc: 'L1 简单任务的执行模型，也是 L2 中子 Agent 建议使用的模型。留空 = 自动识别 Flash 级模型（如 deepseek-v4-flash）。' },
    ]

    // ───────────── 小工具 ─────────────
    function modelKey(provider, model) {
      if (!provider || !model) return ''
      return provider + ' :: ' + model
    }
    function parseModelKey(value) {
      var s = String(value || '')
      var i = s.indexOf(' :: ')
      if (i < 0) return ['', '']
      return [s.slice(0, i), s.slice(i + 4)]
    }

    function numOr(v, fallback) {
      var n = Number(v)
      return Number.isFinite(n) ? n : fallback
    }

    // 与 Host 的 progressPathForSession 相同：只把占位符展开为一个安全的目录段。
    // 固定路径（不含 {sessionId}）保持兼容，仍是用户显式配置的共享文件。
    function expandProgressFile(template, sessionId) {
      var value = String(template == null || String(template).trim() === '' ? PROGRESS_FALLBACK : template).trim()
      if (value.indexOf('{sessionId}') < 0) return value
      var raw = String(sessionId == null ? '' : sessionId).trim()
      if (!raw) return value
      var encoded = encodeURIComponent(raw)
      if (raw === '.' || raw === '..') encoded = encoded.replace(/\./g, '%2E')
      if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(raw)) {
        var hex = raw.charCodeAt(0).toString(16).toUpperCase()
        if (hex.length < 2) hex = '0' + hex
        encoded = '%' + hex + encoded.slice(1)
      }
      if (raw.charAt(raw.length - 1) === '.') encoded = encoded.slice(0, -1) + '%2E'
      return value.split('{sessionId}').join(encoded)
    }

    function toDraft(value) {
      var v = value || {}
      return {
        enabled: v.enabled !== false,
        mode: v.mode === 'advice' ? 'advice' : 'auto',
        review: modelKey(v.reviewProvider, v.reviewModel),
        orchestrator: modelKey(v.orchestratorProvider, v.orchestratorModel),
        worker: modelKey(v.workerProvider, v.workerModel),
        workerReasoningEffort: typeof v.workerReasoningEffort === 'string' ? v.workerReasoningEffort.trim() : '',
        verbose: v.verbose !== false,
        autoLog: v.autoLog !== false,
        experimentRecord: v.experimentRecord === true,
        resumeRoute: v.resumeRoute !== false,
        maxSubagents: numOr(v.maxSubagents, 4),
        reviewTimeoutMs: numOr(v.reviewTimeoutMs, 45000),
        minReviewChars: numOr(v.minReviewChars, 4),
        progressFile: v.progressFile === undefined || v.progressFile === null ? PROGRESS_FALLBACK : String(v.progressFile),
        skipPatterns: v.skipPatterns === undefined || v.skipPatterns === null ? '' : String(v.skipPatterns),
      }
    }

    // 只提交发生变化的字段（返回 Host 字段名 → 值）
    function buildPatch(draft, baseline) {
      var patch = {}
      if (draft.enabled !== baseline.enabled) patch.enabled = !!draft.enabled
      if (draft.mode !== baseline.mode) patch.mode = draft.mode === 'advice' ? 'advice' : 'auto'
      for (var i = 0; i < ROLE_DEFS.length; i++) {
        var role = ROLE_DEFS[i].key
        if (draft[role] !== baseline[role]) {
          var pair = parseModelKey(draft[role])
          patch[role + 'Provider'] = pair[0]
          patch[role + 'Model'] = pair[1]
        }
      }
      if (draft.workerReasoningEffort !== baseline.workerReasoningEffort) patch.workerReasoningEffort = String(draft.workerReasoningEffort || '').trim()
      if (draft.verbose !== baseline.verbose) patch.verbose = !!draft.verbose
      if (draft.autoLog !== baseline.autoLog) patch.autoLog = !!draft.autoLog
      if (!!draft.experimentRecord !== !!baseline.experimentRecord) patch.experimentRecord = !!draft.experimentRecord
      if (draft.resumeRoute !== baseline.resumeRoute) patch.resumeRoute = !!draft.resumeRoute
      if (Number(draft.maxSubagents) !== Number(baseline.maxSubagents)) patch.maxSubagents = Number(draft.maxSubagents)
      if (Number(draft.reviewTimeoutMs) !== Number(baseline.reviewTimeoutMs)) patch.reviewTimeoutMs = Number(draft.reviewTimeoutMs)
      if (Number(draft.minReviewChars) !== Number(baseline.minReviewChars)) patch.minReviewChars = Number(draft.minReviewChars)
      if (String(draft.progressFile) !== String(baseline.progressFile)) patch.progressFile = String(draft.progressFile || '').trim() || PROGRESS_FALLBACK
      if (String(draft.skipPatterns) !== String(baseline.skipPatterns)) patch.skipPatterns = String(draft.skipPatterns || '')
      return patch
    }

    // 数值校验：返回错误字符串或 ''
    function validateDraft(draft, catalog) {
      var maxSub = Number(draft.maxSubagents)
      if (!Number.isFinite(maxSub) || maxSub < 1 || maxSub > 12 || Math.round(maxSub) !== maxSub) return '最大并行子 Agent 数需为 1~12 的整数'
      var timeout = Number(draft.reviewTimeoutMs)
      if (!Number.isFinite(timeout) || timeout < 2000 || timeout > 120000) return '评审超时需为 2000~120000 之间的毫秒数'
      var minChars = Number(draft.minReviewChars)
      if (!Number.isFinite(minChars) || minChars < 0 || minChars > 500) return '最小评审长度需为 0~500 之间的数字'
      var effort = String(draft.workerReasoningEffort || '').trim()
      if (effort) {
        var reasoning = workerReasoningState(catalog, draft.worker)
        var allowed = reasoning.options.map(function (e) { return e.id })
        if (reasoning.status !== 'supported' || allowed.indexOf(effort) < 0) {
          var why = reasoning.status !== 'supported' ? reasoning.reason : ('当前工作模型只支持 ' + allowed.join(' / ') + '；请重新选择或跟随模型默认。')
          return '子 Agent 思考等级不可用：' + why
        }
      }
      return ''
    }

    // ───────────── 样式（使用 DSH 主题变量，跟随深/浅色） ─────────────
    var C = {
      label: 'var(--dsw-alias-label-primary, inherit)',
      secondary: 'var(--dsw-alias-label-secondary, #8a8f98)',
      border: 'var(--dsw-alias-border-l2, rgba(128,128,128,.25))',
      borderStrong: 'var(--dsw-alias-border-l3, rgba(128,128,128,.4))',
      bg: 'var(--dsw-alias-bg-layer-1, transparent)',
      brand: 'var(--dsw-alias-brand-primary, #4d6bfe)',
      danger: 'var(--dsw-alias-state-danger-primary, #d14343)',
      success: 'var(--dsw-alias-state-success-primary, #2f9e5f)',
      radius: 12,
    }
    var S = {
      page: { maxWidth: 820, margin: '0 auto', padding: '8px 4px 56px', display: 'flex', flexDirection: 'column', gap: 16, color: C.label, fontSize: 14, lineHeight: '20px' },
      h1: { fontSize: 20, fontWeight: 650, lineHeight: '28px', margin: 0 },
      lead: { color: C.secondary, fontSize: 13, lineHeight: '20px', margin: 0 },
      card: { border: '1px solid ' + C.border, borderRadius: C.radius, background: C.bg, padding: '4px 18px' },
      cardTitle: { fontSize: 13, fontWeight: 600, color: C.secondary, padding: '12px 0 2px', letterSpacing: 0.2 },
      row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 20, padding: '14px 0', borderTop: '1px solid ' + C.border },
      rowFirst: { borderTop: 'none' },
      rowText: { minWidth: 0, flex: '1 1 260px' },
      rowTitle: { fontSize: 14, lineHeight: '20px' },
      rowDesc: { fontSize: 12, lineHeight: '18px', color: C.secondary, marginTop: 3 },
      control: { flex: '0 0 auto', width: 300, maxWidth: '100%' },
      select: { width: '100%', boxSizing: 'border-box', padding: '7px 9px', borderRadius: 8, border: '1px solid ' + C.borderStrong, background: C.bg, color: C.label, fontSize: 13, colorScheme: 'light dark' },
      input: { width: '100%', boxSizing: 'border-box', padding: '7px 9px', borderRadius: 8, border: '1px solid ' + C.borderStrong, background: C.bg, color: C.label, fontSize: 13 },
      textarea: { width: '100%', boxSizing: 'border-box', minHeight: 96, padding: '8px 10px', borderRadius: 8, border: '1px solid ' + C.borderStrong, background: C.bg, color: C.label, fontSize: 12, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', lineHeight: '18px', resize: 'vertical' },
      switchControl: { display: 'inline-flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minWidth: 68, height: 30, padding: '4px 10px 4px 8px', boxSizing: 'border-box', borderRadius: 8, border: '1px solid ' + C.borderStrong, background: 'transparent', color: C.secondary, fontSize: 12, fontWeight: 550, lineHeight: '18px', fontFamily: 'inherit', cursor: 'pointer', marginLeft: 'auto', outline: 'none', userSelect: 'none', transition: 'background-color .15s ease, border-color .15s ease, color .15s ease' },
      switchOn: { background: C.brand, borderColor: C.brand, color: '#fff' },
      switchThumb: { display: 'inline-block', width: 12, height: 12, borderRadius: 3, background: 'currentColor', flex: '0 0 auto', opacity: 0.55, transition: 'opacity .15s ease' },
      switchThumbOn: { opacity: 1 },
      switchStateText: { minWidth: '1em', textAlign: 'center' },
      switchDisabled: { opacity: 0.45, cursor: 'not-allowed' },
      switchFocus: { outline: '2px solid ' + C.brand, outlineOffset: 2 },
      actions: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 2 },
      btnPrimary: { padding: '7px 18px', borderRadius: 8, border: 'none', background: C.brand, color: '#fff', fontSize: 13, fontWeight: 550, cursor: 'pointer' },
      btnGhost: { padding: '7px 14px', borderRadius: 8, border: '1px solid ' + C.borderStrong, background: 'transparent', color: C.label, fontSize: 13, cursor: 'pointer' },
      btnDisabled: { opacity: 0.45, cursor: 'not-allowed' },
      ok: { color: C.success, fontSize: 12, lineHeight: '18px' },
      err: { color: C.danger, fontSize: 12, lineHeight: '18px' },
      hint: { color: C.secondary, fontSize: 12, lineHeight: '18px', marginTop: 6 },
      badge: { display: 'inline-block', padding: '1px 8px', borderRadius: 999, border: '1px solid ' + C.border, fontSize: 11, color: C.secondary, marginLeft: 6 },
    }

    // ───────────── 用户可见修改：按“处”计数 ─────────────
    // 一处 = 一个用户可见的逻辑控件。角色模型在请求里仍是 provider + model 两个字段，但只算一处。
    // 字段顺序与 buildPatch 的插入顺序一致，保存失败提示也按这个顺序报告实际字段。
    var PLACE_DEFS = [
      { key: 'enabled', label: '启用多Agent协作增强', fields: ['enabled'] },
      { key: 'mode', label: '工作模式', fields: ['mode'] },
      { key: 'review', label: '评审模型', fields: ['reviewProvider', 'reviewModel'] },
      { key: 'orchestrator', label: '编排模型', fields: ['orchestratorProvider', 'orchestratorModel'] },
      { key: 'worker', label: '工作模型', fields: ['workerProvider', 'workerModel'] },
      { key: 'workerReasoningEffort', label: '子 Agent 思考等级', fields: ['workerReasoningEffort'] },
      { key: 'verbose', label: '对话中显示完整评审结论', fields: ['verbose'] },
      { key: 'autoLog', label: '自动写共享进度文件', fields: ['autoLog'] },
      { key: 'experimentRecord', label: '实验记录（独立文件）', fields: ['experimentRecord'] },
      { key: 'resumeRoute', label: '断点续接恢复', fields: ['resumeRoute'] },
      { key: 'maxSubagents', label: '最大并行子 Agent 数', fields: ['maxSubagents'] },
      { key: 'reviewTimeoutMs', label: '评审超时（毫秒）', fields: ['reviewTimeoutMs'] },
      { key: 'minReviewChars', label: '最小评审字数', fields: ['minReviewChars'] },
      { key: 'progressFile', label: '会话进度文件路径', fields: ['progressFile'] },
      { key: 'skipPatterns', label: '跳过评审的文本规则', fields: ['skipPatterns'] },
    ]

    // 面向保存失败提示的字段级名称：角色模型的 provider 与 model 必须能区分“哪半”未保存。
    var FIELD_DISPLAY = {
      enabled: '启用多Agent协作增强（enabled）',
      mode: '工作模式（mode）',
      reviewProvider: '评审模型的提供方（reviewProvider）',
      reviewModel: '评审模型的模型名（reviewModel）',
      orchestratorProvider: '编排模型的提供方（orchestratorProvider）',
      orchestratorModel: '编排模型的模型名（orchestratorModel）',
      workerProvider: '工作模型的提供方（workerProvider）',
      workerModel: '工作模型的模型名（workerModel）',
      workerReasoningEffort: '子 Agent 思考等级（workerReasoningEffort）',
      verbose: '对话中显示完整评审结论（verbose）',
      autoLog: '自动写共享进度文件（autoLog）',
      experimentRecord: '实验记录（独立文件）（experimentRecord）',
      resumeRoute: '断点续接恢复（resumeRoute）',
      maxSubagents: '最大并行子 Agent 数（maxSubagents）',
      reviewTimeoutMs: '评审超时（reviewTimeoutMs）',
      minReviewChars: '最小评审字数（minReviewChars）',
      progressFile: '会话进度文件路径（progressFile）',
      skipPatterns: '跳过评审的文本规则（skipPatterns）',
    }

    function hasOwn(obj, key) { return Object.prototype.hasOwnProperty.call(obj || {}, key) }
    function fieldDisplayName(key) { return FIELD_DISPLAY[key] || String(key) }

    function rawReasoningEffort(draft) {
      return String((draft && draft.workerReasoningEffort) || '').trim()
    }

    // 界面上实际生效的思考等级：只有当前工作模型明确支持该等级时才保留，否则显示/提交为“跟随模型默认”。
    function effectiveReasoningEffort(draft, catalog) {
      var raw = rawReasoningEffort(draft)
      if (!raw) return ''
      var state = workerReasoningState(catalog, draft && draft.worker)
      if (state.status !== 'supported') return ''
      return state.options.some(function (e) { return e.id === raw }) ? raw : ''
    }

    // 旧值失效（或切换工作模型后失效）触发的自动规范化不改变草稿里的原始字段，因此不算用户修改。
    // 只有用户真的通过思考等级控件选了一个不同的可见值（含显式选回“跟随模型默认”）才算一处。
    function isEffortUserChange(current, baseline, catalog, patch) {
      if (!hasOwn(patch, 'workerReasoningEffort')) return false
      var rawCurrent = rawReasoningEffort(current)
      var rawBaseline = rawReasoningEffort(baseline)
      if (rawCurrent === rawBaseline) return false
      var effectiveCurrent = effectiveReasoningEffort(current, catalog)
      var effectiveBaseline = effectiveReasoningEffort(baseline, catalog)
      if (effectiveCurrent === effectiveBaseline) return false
      // 清空只有在用户显式把草稿选成空值（而不是值随模型失效）时才算用户修改。
      if (effectiveCurrent === '') return rawCurrent === ''
      return true
    }

    // 返回 [{ key, label, fields }]：fields 是实际请求 patch 中属于这一处的字段（角色模型为成对的提供方+模型）。
    function describeChangedPlaces(patch, effortIsUserChange) {
      var p = patch || {}
      var places = []
      for (var i = 0; i < PLACE_DEFS.length; i++) {
        var def = PLACE_DEFS[i]
        if (def.key === 'workerReasoningEffort') {
          if (effortIsUserChange && hasOwn(p, 'workerReasoningEffort')) places.push({ key: def.key, label: def.label, fields: ['workerReasoningEffort'] })
          continue
        }
        var fields = []
        for (var j = 0; j < def.fields.length; j++) if (hasOwn(p, def.fields[j])) fields.push(def.fields[j])
        if (fields.length) places.push({ key: def.key, label: def.label, fields: fields })
      }
      return places
    }

    // 共享开关控件：受控 button[role=switch]，不画勾；开/关同时用底色与「开/关」文字表达。
    // props: { checked, onChange(nextChecked), disabled, label }。只调用 onChange，不自行保存，draft 语义由设置页负责。
    function Switch(props) {
      var checked = !!props.checked
      var disabled = !!props.disabled
      var focusState = React.useState(false)
      var focused = focusState[0]
      var setFocused = focusState[1]
      function activate() {
        if (disabled) return
        if (typeof props.onChange === 'function') props.onChange(!checked)
      }
      function onClick(e) {
        if (e && typeof e.preventDefault === 'function') e.preventDefault()
        activate()
      }
      function onKeyDown(e) {
        var key = e && e.key
        if (key !== ' ' && key !== 'Spacebar' && key !== 'Space' && key !== 'Enter') return
        if (typeof e.preventDefault === 'function') e.preventDefault()
        if (e.repeat) return
        activate()
      }
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked,
        'aria-label': props.label,
        disabled: disabled,
        onClick: onClick,
        onKeyDown: onKeyDown,
        onFocus: function () { setFocused(true) },
        onBlur: function () { setFocused(false) },
        style: Object.assign({}, S.switchControl, checked ? S.switchOn : null, disabled ? S.switchDisabled : null, focused ? S.switchFocus : null),
      },
        h('span', { 'aria-hidden': true, style: Object.assign({}, S.switchThumb, checked ? S.switchThumbOn : null) }),
        h('span', { 'aria-hidden': true, style: S.switchStateText }, checked ? '开' : '关')
      )
    }

    function Row(props) {
      // props: { title, desc, control, first, hint }
      return h('div', { style: props.first ? Object.assign({}, S.row, S.rowFirst) : S.row },
        h('div', { style: S.rowText },
          h('div', { style: S.rowTitle }, props.title, props.badge ? h('span', { style: S.badge }, props.badge) : null),
          props.desc ? h('div', { style: S.rowDesc }, props.desc) : null,
          props.hint ? h('div', { style: S.hint }, props.hint) : null
        ),
        props.control ? h('div', { style: S.control }, props.control) : null
      )
    }

    // ───────────── 模型目录 ─────────────
    // 兼容两种服务挂载方式：ctx.remote.models 或 ctx['remote.models']
    function resolveModelsApi(pluginCtx) {
      if (!pluginCtx) return null
      var remote = null
      try { remote = pluginCtx.remote } catch (e) { remote = null }
      if (remote && remote.models && typeof remote.models.catalog === 'function') return remote.models
      var dotted = null
      try { dotted = pluginCtx['remote.models'] } catch (e) { dotted = null }
      if (dotted && typeof dotted.catalog === 'function') return dotted
      return null
    }

    function useCatalog(pluginCtx) {
      var state = React.useState({ status: 'loading', groups: [], error: '' })
      var cat = state[0]
      var setCat = state[1]
      React.useEffect(function () {
        var alive = true
        var models = resolveModelsApi(pluginCtx)
        if (!models) {
          setCat({ status: 'error', groups: [], error: '当前客户端未提供远程模型目录（remote.models 不可用）' })
          return
        }
        Promise.resolve().then(function () { return models.catalog() }).then(function (res) {
          if (!alive) return
          if (res && res.ok === false) {
            var emsg = res.error && (res.error.message || res.error.code)
            setCat({ status: 'error', groups: [], error: String(emsg || '加载模型目录失败') })
            return
          }
          var value = (res && res.value) ? res.value : res
          var groups = (value && Array.isArray(value.groups)) ? value.groups : []
          setCat({ status: 'ready', groups: groups, error: '' })
        }, function (err) {
          if (alive) setCat({ status: 'error', groups: [], error: String(err && err.message || err) })
        })
        return function () { alive = false }
      }, [])
      return cat
    }

    function flattenModels(groups) {
      var out = []
      var gs = Array.isArray(groups) ? groups : []
      for (var i = 0; i < gs.length; i++) {
        var g = gs[i] || {}
        var ms = Array.isArray(g.models) ? g.models : []
        for (var j = 0; j < ms.length; j++) {
          var m = ms[j] || {}
          if (!m.id || !g.id) continue
          out.push({
            groupId: g.id,
            groupName: g.name || g.id,
            id: m.id,
            name: m.name || m.id,
            value: modelKey(g.id, m.id),
            reasoning: m.reasoning && typeof m.reasoning === 'object' ? m.reasoning : null,
          })
        }
      }
      return out
    }

    // 读模型目录的 reasoning.efforts；只返回真实声明并去重的 id，不制造任何默认等级。
    function reasoningOptionsForModel(model) {
      var reasoning = model && model.reasoning
      var out = []
      var seen = {}
      if (reasoning && Array.isArray(reasoning.efforts)) {
        for (var i = 0; i < reasoning.efforts.length; i++) {
          var effort = reasoning.efforts[i]
          var id = typeof effort === 'string' ? effort : (effort && effort.id)
          id = String(id || '').trim()
          if (!id || seen[id]) continue
          seen[id] = true
          var name = typeof effort === 'object' && effort.name ? String(effort.name) : id
          out.push({ id: id, name: name, description: effort && effort.description ? String(effort.description) : '' })
        }
      }
      return out
    }

    // 与 Host pickRoleModel(role=worker) 保持同一评分规则，仅为“自动识别”时解析实际轻量模型。
    function pickAutoWorker(flat) {
      var best = null
      var bestScore = 0
      for (var i = 0; i < flat.length; i++) {
        var e = flat[i]
        var id = String(e.id || '').toLowerCase()
        var nm = String(e.name || '').toLowerCase()
        var score = 0
        if (/flash/.test(id)) score = 100
        else if (/flash/.test(nm)) score = 90
        else if (/(mini|small|lite|haiku|air|nano)/.test(id) || /(mini|small|lite|haiku|air|nano)/.test(nm)) score = 45
        if (/(\bpro\b|opus|max\b|reasoner|thinking)/.test(id)) score -= 60
        if (/(\bpro\b|opus|max\b|reasoner|thinking)/.test(nm)) score -= 30
        if (score > bestScore) { bestScore = score; best = e }
      }
      return best
    }

    // 三态能力：只有 supported 才能选择/保存；unsupported（目录成功解析但该模型无 reasoning）
    // 与 unknown（目录加载失败/找不到/自动识别无法解析）都只能省略 reasoning_effort。
    function workerReasoningState(catalog, workerValue) {
      function state(status, options, reason) { return { status: status, options: options || [], reason: reason || '' } }
      if (!catalog || typeof catalog !== 'object') return state('unknown', [], '模型目录尚未加载，无法确认当前工作模型的思考等级。')
      if (catalog.status === 'loading') return state('unknown', [], '模型目录正在加载，暂时无法确认当前工作模型的思考等级。')
      if (catalog.status === 'error') return state('unknown', [], '模型目录加载失败，无法确认当前工作模型的思考等级。')
      if (catalog.status !== undefined && catalog.status !== 'ready') return state('unknown', [], '模型目录尚未就绪，无法确认当前工作模型的思考等级。')
      if (!Array.isArray(catalog.groups)) return state('unknown', [], '模型目录信息不完整，无法确认当前工作模型的思考等级。')
      var flat = flattenModels(catalog.groups)
      var pair = parseModelKey(workerValue)
      var picked = pair[0] && pair[1] ? null : pickAutoWorker(flat)
      if (!pair[0] && !pair[1]) {
        if (!picked) return state('unknown', [], '工作模型为「自动识别」，但当前目录没有可解析的轻量工作模型，无法确认其思考等级。')
      } else if (!pair[0] || !pair[1]) {
        return state('unknown', [], '当前工作模型配置不完整，无法确认其思考等级。')
      } else {
        for (var i = 0; i < flat.length; i++) {
          if (flat[i].groupId === pair[0] && flat[i].id === pair[1]) { picked = flat[i]; break }
        }
        if (!picked) return state('unknown', [], '模型目录中找不到当前工作模型，无法确认其思考等级。')
      }
      if (!picked.reasoning) return state('unsupported', [], '当前工作模型明确不支持思考等级，不能传入 reasoning_effort。')
      if (!Array.isArray(picked.reasoning.efforts)) return state('unknown', [], '模型目录中的思考等级信息不完整，无法确认可用等级。')
      var opts = reasoningOptionsForModel(picked)
      if (!opts.length) return state('unsupported', [], '当前工作模型没有可选的思考等级，不能传入 reasoning_effort。')
      return state('supported', opts, '')
    }

    function workerReasoningOptions(catalog, workerValue) {
      return workerReasoningState(catalog, workerValue).options
    }
    function ModelSelect(props) {
      // props: { value, onChange, catalog, disabled }
      var value = props.value || ''
      var catalog = props.catalog
      var flat = flattenModels(catalog.groups)
      var groups = []
      var index = {}
      for (var i = 0; i < flat.length; i++) {
        var e = flat[i]
        if (!index[e.groupId]) {
          index[e.groupId] = { id: e.groupId, name: e.groupName, items: [] }
          groups.push(index[e.groupId])
        }
        index[e.groupId].items.push(e)
      }
      var known = false
      for (var k = 0; k < flat.length; k++) if (flat[k].value === value) { known = true; break }
      if (value && !known) {
        var p = parseModelKey(value)
        groups.push({ id: '__current__', name: '当前配置（不在目录中）', items: [{ value: value, name: p[0] + ' / ' + p[1] }] })
      }
      var options = [h('option', { key: '__auto__', value: '' }, '自动识别（推荐）')]
      for (var gi = 0; gi < groups.length; gi++) {
        var g = groups[gi]
        options.push(h('optgroup', { key: g.id, label: g.name },
          g.items.map(function (it) {
            return h('option', { key: it.value, value: it.value }, it.name + '（' + it.id + '）')
          })
        ))
      }
      return h('select', {
        value: value,
        disabled: !!props.disabled,
        onChange: function (e) { props.onChange(e.target.value) },
        style: S.select,
        'aria-label': props.ariaLabel,
      }, options)
    }

    // ───────────── 主页面 ─────────────
    function SettingsSection(props) {
      var snapshot = props.useConfigForm(function (value) { return value })
      var cat = useCatalog(props.pluginCtx)
      var draftState = React.useState(null)
      var draft = draftState[0]
      var setDraft = draftState[1]
      var busyState = React.useState(false)
      var busy = busyState[0]
      var setBusy = busyState[1]
      var statusState = React.useState(null)
      var status = statusState[0]
      var setStatus = statusState[1]
      var moreState = React.useState(false)
      var showMore = moreState[0]
      var setShowMore = moreState[1]

      var ready = !!snapshot && snapshot.status === 'ready'
      var writable = ready && snapshot.writable === true
      var baseline = toDraft(snapshot && snapshot.value)
      var current = draft || baseline
      var reasoningState = workerReasoningState(cat, current.worker)
      var savedReasoning = String(current.workerReasoningEffort || '').trim()
      var normalizedEffort = effectiveReasoningEffort(current, cat)
      // 页面从不展示/保存旧的非空失效值：保存任何修改都会把它规范化为“省略”。
      var currentForSave = Object.assign({}, current, { workerReasoningEffort: normalizedEffort })
      var patch = buildPatch(currentForSave, baseline)
      var hasPendingChanges = Object.keys(patch).length > 0
      var effortUserChanged = isEffortUserChange(current, baseline, cat, patch)
      var dirtyPlaces = describeChangedPlaces(patch, effortUserChanged)
      var dirtyCount = dirtyPlaces.length
      // 实际 patch 会提交 workerReasoningEffort（清空失效值），但这不是用户修改，不混进处数。
      var autoNormalizesEffort = hasOwn(patch, 'workerReasoningEffort') && !effortUserChanged
      var onlyAutoNormalizesEffort = hasPendingChanges && dirtyCount === 0 && autoNormalizesEffort
      var disabled = !writable || busy

      function update(fields) {
        setDraft(Object.assign({}, current, fields))
        if (status) setStatus(null)
      }
      function setFlag(key) {
        return function (next) { update({ [key]: typeof next === 'boolean' ? next : !current[key] }) }
      }
      function num(key) {
        return function (e) {
          var raw = e.target.value
          update({ [key]: raw === '' ? '' : Number(raw) })
        }
      }

      function onSave() {
        var verr = validateDraft(currentForSave, cat)
        if (verr) { setStatus({ kind: 'error', message: verr }); return }
        var p = buildPatch(currentForSave, baseline)
        if (!Object.keys(p).length) { setStatus({ kind: 'info', message: '没有需要保存的修改。' }); return }
        var savedPlaces = dirtyPlaces
        var normalizesEffort = autoNormalizesEffort
        setBusy(true)
        setStatus(null)
        Promise.resolve().then(function () { return props.saveChanges(p) }).then(function (res) {
          setBusy(false)
          if (res && res.ok) {
            setDraft(null)
            var okMessage = savedPlaces.length > 0
              ? '已保存 ' + savedPlaces.length + ' 处修改：' + savedPlaces.map(function (place) { return place.label }).join('、') + '。'
              : '已保存。'
            if (normalizesEffort) okMessage += '同时将失效的思考等级重置为跟随模型默认。'
            okMessage += '新设置立即生效，用于之后的评审与路由。'
            setStatus({ kind: 'ok', message: okMessage })
          } else {
            setStatus({ kind: 'error', message: '保存失败：' + String(res && res.error || '未知错误') })
          }
        }, function (err) {
          setBusy(false)
          setStatus({ kind: 'error', message: '保存失败：' + String(err && err.message || err) })
        })
      }
      function onReset() {
        setDraft(null)
        setStatus(null)
      }

      var modeOptions = [
        { value: 'auto', label: '自动分流（推荐）· 评审后按 L0/L1/L2 自动切换模型' },
        { value: 'advice', label: '仅评审建议 · 只给结论，不切换模型' },
      ]

      var head = h('div', { key: 'head' },
        h('h1', { style: S.h1 }, '多Agent协作增强'),
        h('p', { style: S.lead }, '每个新任务先由评审模型（默认 Pro 级）判断是否需要多 Agent：无需协作时沿用当前模型；简单任务交给工作模型（默认 Flash 级）单干；复杂任务交给编排模型（默认 Pro 级）拆分并分派子 Agent。评审结论与分工以独立结果卡显示在对话中，不以用户消息或额外执行指令打断会话。')
      )

      if (!ready) {
        var msg = snapshot && snapshot.status === 'unavailable'
          ? '当前无法读取该插件的配置（插件可能未启用或配置服务不可用）。'
          : '正在加载插件配置…'
        return h('div', { style: S.page }, head, h('div', { style: S.card }, h('div', { style: { padding: '16px 0', color: C.secondary, fontSize: 13 } }, msg)))
      }

      var modelRows = ROLE_DEFS.map(function (r, idx) {
        return h(Row, {
          key: r.key,
          title: r.label,
          desc: r.desc,
          first: idx === 0,
          control: h(ModelSelect, {
            value: current[r.key],
            disabled: disabled,
            catalog: cat,
            ariaLabel: r.label,
            onChange: function (v) { update({ [r.key]: v }) },
          }),
        })
      })

      // 仅子 Agent（worker）的思考等级：位于「模型分工」卡片三行模型选择下方，不改 L0/L1 主会话。
      var reasoningChoices = reasoningState.options
      var reasoningEffort = normalizedEffort
      var reasoningSelectOptions = [h('option', { key: '__model_default__', value: '' }, '跟随所选模型默认（不传）')]
      reasoningSelectOptions = reasoningSelectOptions.concat(reasoningChoices.map(function (e) {
        var label = e.name && e.name !== e.id ? e.name + '（' + e.id + '）' : e.id
        return h('option', { key: e.id, value: e.id }, label)
      }))
      var reasoningDesc = '用于 L2 编排者通过 subagent 派发给子 Agent（worker）的调用，不改变 L0/L1 主会话的思考等级。只有当前工作模型明确返回可选思考等级时才启用；未知或不支持时不传 reasoning_effort，跟随模型默认。'
      if (reasoningState.status !== 'supported') reasoningDesc += ' ' + reasoningState.reason
      else if (savedReasoning && normalizedEffort !== savedReasoning) reasoningDesc += ' 已保存的「' + savedReasoning + '」当前不可用，保存后将清空为跟随模型默认（不传）。'
      var workerReasoningRow = h(Row, {
        key: 'worker-reasoning',
        title: '子 Agent 思考等级',
        desc: reasoningDesc,
        control: h('select', {
          value: reasoningEffort,
          disabled: disabled || reasoningState.status !== 'supported',
          onChange: function (e) { update({ workerReasoningEffort: e.target.value }) },
          style: S.select,
          'aria-label': '子 Agent 思考等级',
        }, reasoningSelectOptions),
      })

      var catalogHint
      if (cat.status === 'loading') catalogHint = '正在加载可用模型列表…'
      else if (cat.status === 'error') catalogHint = '模型目录加载失败（' + cat.error + '）。仍可保留「自动识别」，或稍后重新打开此页面重试。'
      else catalogHint = '可选模型 ' + flattenModels(cat.groups).length + ' 个；「自动识别」会按能力自动挑 Pro 级（评审/编排）与 Flash 级（工作）模型。'

      var cardBasics = h('div', { key: 'basics', style: S.card },
        h(Row, {
          title: '启用多Agent协作增强',
          desc: '关闭后插件完全透明放行：不评审、不切换模型、不注入任何内容。',
          first: true,
          control: h(Switch, { checked: !!current.enabled, disabled: disabled, label: '启用多Agent协作增强', onChange: setFlag('enabled') }),
        }),
        h(Row, {
          title: '工作模式',
          desc: '自动模式会实际切换模型并自动编排；仅建议模式只在结果卡显示评审结论与建议，不改变当前模型，也不注入执行指令。',
          control: h('select', {
            value: current.mode,
            disabled: disabled,
            onChange: function (e) { update({ mode: e.target.value }) },
            style: S.select,
            'aria-label': '工作模式',
          }, modeOptions.map(function (o) { return h('option', { key: o.value, value: o.value }, o.label) })),
        })
      )

      var cardModels = h('div', { key: 'models', style: S.card },
        h('div', { style: S.cardTitle }, '模型分工'),
        modelRows,
        workerReasoningRow,
        h('div', { style: S.hint }, catalogHint)
      )

      var cardBehavior = h('div', { key: 'behavior', style: S.card },
        h('div', { style: S.cardTitle }, '行为选项'),
        h(Row, {
          title: '对话中显示完整评审结论',
          desc: '开启时在评审结果卡中附上评审给出的分工建议（L2）；关闭时只显示等级、理由与路由，减少对话噪音。',
          first: true,
          control: h(Switch, { checked: !!current.verbose, disabled: disabled, label: '对话中显示完整评审结论', onChange: setFlag('verbose') }),
        }),
        h(Row, {
          title: '自动写共享进度文件',
          desc: '开启时自动把子 Agent 的启动 / 结束与结果摘要追加到共享进度文件，便于主编排者与子 Agent 共享进度；不改变子 Agent 的提示词。',
          control: h(Switch, { checked: !!current.autoLog, disabled: disabled, label: '自动写共享进度文件', onChange: setFlag('autoLog') }),
        }),
        h(Row, {
          title: '实验记录（独立文件）',
          desc: '开启后仅由主会话模型（lead）在独立文件 .agent-team/EXPERIMENT-LOG.md 记录实验，不写入共享进度文件；关闭时不创建文件、不注入记录规则、不占上下文，已有文件不会删除。同一工作区共用一份，不按会话拆分，也没有路径输入框。',
          control: h(Switch, { checked: !!current.experimentRecord, disabled: disabled, label: '实验记录（独立文件）', onChange: setFlag('experimentRecord') }),
        }),
        h(Row, {
          title: '断点续接恢复',
          desc: '会话因余额不足、断网等中断后，发送「继续 / 接着 / 接续」等续接指令时，自动恢复中断前的路由等级与子 Agent 分工继续推进，而不是按孤立短消息重新评审；与任务无关的新消息（如「你好」）仍会正常重新评审。',
          control: h(Switch, { checked: !!current.resumeRoute, disabled: disabled, label: '断点续接恢复', onChange: setFlag('resumeRoute') }),
        }),
        h(Row, {
          title: '最大并行子 Agent 数',
          desc: '写入 L2 编排指令中的并行上限（1~12）。',
          control: h('input', { type: 'number', min: 1, max: 12, step: 1, value: current.maxSubagents, disabled: disabled, onChange: num('maxSubagents'), style: S.input, 'aria-label': '最大并行子 Agent 数' }),
        }),
        h(Row, {
          title: '评审超时（毫秒）',
          desc: '评审调用超过该时间即视为失败并保守放行（沿用当前模型），范围 2000~120000。',
          control: h('input', { type: 'number', min: 2000, max: 120000, step: 1000, value: current.reviewTimeoutMs, disabled: disabled, onChange: num('reviewTimeoutMs'), style: S.input, 'aria-label': '评审超时（毫秒）' }),
        }),
        h(Row, {
          title: '最小评审字数',
          desc: '用户消息（去除空白后）短于该长度时跳过评审直接放行，范围 0~500。',
          control: h('input', { type: 'number', min: 0, max: 500, step: 1, value: current.minReviewChars, disabled: disabled, onChange: num('minReviewChars'), style: S.input, 'aria-label': '最小评审字数' }),
        }),
        h(Row, {
          title: '会话进度文件路径',
          desc: '相对工作目录的路径（或绝对路径）。默认模板含 {sessionId}：每个主会话各有独立进度文件，不读取其它会话；删掉占位符可显式设回固定共享路径。L2 任务开始时初始化，超过 Host 的 progressMaxChars / progressMaxEntries 时则仅把最旧记录移入同会话 archive。',
          control: h('input', { type: 'text', value: current.progressFile, disabled: disabled, onChange: function (e) { update({ progressFile: e.target.value }) }, style: S.input, spellCheck: false, 'aria-label': '会话进度文件路径' }),
        })
      )

      var details = h('div', { key: 'more' },
        h('div', { style: S.actions },
          h('button', { type: 'button', style: S.btnGhost, onClick: function () { setShowMore(!showMore) } }, showMore ? '收起高级选项' : '展开高级选项（跳过评审规则）')
        ),
        showMore ? h('div', { style: Object.assign({}, S.card, { marginTop: 10 }) },
          h(Row, {
            title: '跳过评审的文本规则（每行一条正则）',
            desc: '命中任意一条正则的用户消息不调用评审器，直接由当前模型处理，例如 hi / 谢谢。续接指令（继续/接着/接续）会先进入断点续接恢复，只有不存在可恢复路由时才受本规则影响。留空 = 不使用自定义规则。注意：若清空并保存，Host 端会使用其默认跳过规则；如需完全禁用跳过，可填写一个不可能匹配的正则如 (?!) 。',
            first: true,
            control: h('div', { style: { width: 360 } }, h('textarea', {
              value: current.skipPatterns,
              disabled: disabled,
              onChange: function (e) { update({ skipPatterns: e.target.value }) },
              style: S.textarea,
              spellCheck: false,
              'aria-label': '跳过评审的文本规则',
            })),
          })
        ) : null
      )

      var statusNode = null
      if (status) {
        statusNode = h('div', { role: 'status', style: status.kind === 'error' ? S.err : (status.kind === 'ok' ? S.ok : S.hint) }, status.message)
      }

      var actions = h('div', { key: 'actions' },
        h('div', { style: S.actions },
          h('button', {
            type: 'button',
            disabled: disabled || !hasPendingChanges,
            onClick: onSave,
            style: (disabled || !hasPendingChanges) ? Object.assign({}, S.btnPrimary, S.btnDisabled) : S.btnPrimary,
          }, busy ? '保存中…' : (!hasPendingChanges ? '保存设置' : (onlyAutoNormalizesEffort ? '保存设置（仅自动规范化）' : '保存设置（' + dirtyCount + ' 处修改）'))),
          h('button', {
            type: 'button',
            disabled: disabled || !draft,
            onClick: onReset,
            style: (disabled || !draft) ? Object.assign({}, S.btnGhost, S.btnDisabled) : S.btnGhost,
          }, '重置未保存的修改'),
          !writable ? h('span', { style: S.hint }, '当前配置为只读，无法修改。') : null
        ),
        autoNormalizesEffort ? h('div', { style: S.hint }, '保存时将失效的思考等级重置为跟随模型默认（自动规范化，不计入修改处数）。') : null,
        statusNode
      )

      return h('div', { style: S.page }, head, cardBasics, cardModels, cardBehavior, details, actions)
    }

    // ───────────── 侧边栏：多Agent分工面板 ─────────────
    // 兼容两种服务挂载方式：ctx.remote.workspaceFiles 或 ctx['remote.workspaceFiles']
    function resolveFilesApi(pluginCtx) {
      if (!pluginCtx) return null
      var remote = null
      try { remote = pluginCtx.remote } catch (e) { remote = null }
      if (remote && remote.workspaceFiles && typeof remote.workspaceFiles.read === 'function') return remote.workspaceFiles
      var dotted = null
      try { dotted = pluginCtx['remote.workspaceFiles'] } catch (e) { dotted = null }
      if (dotted && typeof dotted.read === 'function') return dotted
      return null
    }

    function parseTableLine(line) {
      var s = String(line || '').trim()
      if (!s || s.charAt(0) !== '|') return null
      var body = s.replace(/^\|/, '').replace(/\|$/, '')
      var parts = body.split('|')
      var cells = []
      for (var i = 0; i < parts.length; i++) cells.push(parts[i].trim())
      var isSep = true
      for (var j = 0; j < cells.length; j++) {
        if (!/^:?-{1,}:?$/.test(cells[j].replace(/\s+/g, ''))) { isSep = false; break }
      }
      return { cells: cells, separator: isSep }
    }

    // 解析一段 markdown 里的第一张表：跳过表头（后随分隔行）与分隔行，返回数据行数组。
    function parseTableRows(lines) {
      var raw = []
      for (var i = 0; i < lines.length; i++) {
        var p = parseTableLine(lines[i])
        if (!p) { if (raw.length) break; else continue }
        raw.push(p)
      }
      var rows = []
      for (var k = 0; k < raw.length; k++) {
        if (raw[k].separator) continue
        var next = raw[k + 1]
        if (next && next.separator) continue
        rows.push(raw[k].cells)
      }
      return rows
    }

    // 解析共享进度文件（Host 端 ensureProgressFile 生成的结构；Agent 追加的内容容错处理）。
    function parseProgress(text) {
      var src = String(text == null ? '' : text).replace(/\r\n?/g, '\n')
      var lines = src.split('\n')
      var meta = {}
      var buckets = { plan: [], artifacts: [], progress: [], other: [] }
      var current = 'meta'
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i]
        var hm = /^\s{0,3}##\s+(.+?)\s*$/.exec(line)
        if (hm) {
          var title = hm[1]
          if (title.indexOf('分工') >= 0) current = 'plan'
          else if (title.indexOf('产物') >= 0) current = 'artifacts'
          else if (title.indexOf('进度') >= 0) current = 'progress'
          else current = 'other'
          continue
        }
        if (current === 'meta') {
          var mm = /^\s*[-*]\s*([^：:]+)[：:]\s*(.*)$/.exec(line)
          if (mm) meta[mm[1].trim()] = mm[2].trim()
        } else {
          buckets[current].push(line)
        }
      }
      var plan = parseTableRows(buckets.plan).map(function (cells) {
        return { index: cells[0] || '', role: cells[1] || '', task: cells[2] || '', status: cells[3] || '' }
      }).filter(function (row) { return row.role || row.task })
      var artifacts = parseTableRows(buckets.artifacts).map(function (cells) {
        return { name: cells[0] || '', path: cells[1] || '', role: cells[2] || '', status: cells[3] || '' }
      }).filter(function (row) {
        if (!row.name && !row.path) return false
        if (/待主\s*Agent|待补充|待填写/.test(row.name) && !row.path) return false
        return true
      })
      var progress = buckets.progress.join('\n').replace(/^\s+|\s+$/g, '')
      return { meta: meta, plan: plan, artifacts: artifacts, progress: progress }
    }

    // 把当前会话及其后代子 Agent 拍平成列表（广度/深度优先，防环，最多 4 层）。
    function flattenSubagents(sessionsState, rootId, childIds) {
      var out = []
      if (!sessionsState || !rootId) return out
      var byId = sessionsState.byId || {}
      var projs = sessionsState.projectionsBySession || {}
      var seen = Object.create(null)
      seen[rootId] = true
      function catalogOf(id) {
        var p = projs[id]
        var list = p && p.values && p.values.subagentCatalog
        if (!list && byId[id] && byId[id].projectionValues) list = byId[id].projectionValues.subagentCatalog
        return Array.isArray(list) ? list : []
      }
      function walk(parentId, depth) {
        var list = catalogOf(parentId)
        for (var i = 0; i < list.length; i++) {
          var e = list[i]
          if (!e || !e.id || seen[e.id]) continue
          if (!depth && childIds && !childIds.includes(e.id)) continue
          seen[e.id] = true
          var s = byId[e.id]
          var external = e.mode === 'external'
          var running = !external && !!(s && s.running === true)
          var snapshot = projs[e.id]
          var usage = !external && snapshot && snapshot.values && snapshot.values[USAGE_KEY]
          out.push({
            id: e.id,
            label: e.label || e.name || '',
            name: e.name || '',
            usage: usage && usage.kind === 'agent' ? usage : null,
            unavailable: !!(snapshot && (snapshot.state === 'error' || snapshot.state === 'migration-required')),
            mode: e.mode || '',
            depth: depth,
            running: running,
            external: external,
            known: !!s,
            createdAt: e.createdAt || 0,
          })
          if (!external && depth < 4) walk(e.id, depth + 1)
        }
      }
      walk(rootId, 0)
      return out
    }

    function describeMode(mode) {
      if (mode === 'one-shot') return '一次性'
      if (mode === 'continuable') return '可续聊'
      if (mode === 'external') return '外部'
      return String(mode || '子Agent')
    }

    function subStatusOf(sub, t) {
      t = t || defaultCopy
      if (sub.external) return { text: t('external'), tone: 'neutral' }
      if (sub.running) return { text: t('running'), tone: 'brand' }
      var end = sub.usage && sub.usage.end
      if (end === 'completed') return { text: t('done'), tone: 'success' }
      if (end) return { text: t(end === 'error' ? 'error' : 'stopped'), tone: 'danger' }
      if (!sub.known) return { text: '等待启动', tone: 'neutral' }
      return { text: '已结束 / 空闲', tone: 'neutral' }
    }

    // 只在本次目录内解析分工。显式序号必须和角色名吻合，旧记录仅接受唯一的完整标签。
    function roleIndex(plan, agent) {
      if (agent.depth) return -1
      var label = (agent.label || '').trim()
      var tag = /^\[分工(\d+)\]\s*(.*)$/.exec(label)
      if (tag) {
        var i = Number(tag[1]) - 1
        return plan[i] && plan[i].role === tag[2] ? i : -1
      }
      var found = -1
      for (var n = 0; n < plan.length; n++) {
        var p = plan[n]
        if ((p.role && (p.role === label || p.role === agent.name)) || (p.task && p.task === label)) {
          if (found !== -1) return -1
          found = n
        }
      }
      return found
    }

    function boardPlan(task, parsed, sessionId, agents) {
      var owner = parsed.meta['会话 ID']
      var sameSession = !owner || owner === '-' || owner === sessionId
      // 只按「当前这一轮」展示：本轮评审通过且确有分工计划时才渲染评审分工表。
      // 新一轮是 L0/L1、尚未评审、评审失败或目标不可用（no-target）时，共享进度文件里
      // 可能还留着上一轮 L2 的分工表与「已完成」状态——那是历史，不能冒充本轮分工，必须返回空表。
      var taskPlan = task && Array.isArray(task.plan) ? task.plan : []
      // 仅建议模式（advice）只给建议、不启多 Agent，同样不算本轮评审分工。
      var roundPlan = task && task.status === 'ok' && !task.advice && taskPlan.length ? taskPlan : []
      if (!roundPlan.length) return []
      var filePlan = sameSession ? parsed.plan : []
      // 数据源修复：同一会话且共享进度文件里的「一、分工表」非空时，以文件分工表为准
      // （主编排可能已改名/重排角色，路由记录里的 task.plan 与被派发子 Agent 的
      // 「[分工N] 角色名」对不上，导致 roleIndex 匹配失败）；否则回落本轮路由记录的 task.plan。
      // 跨会话（sameSession 假）filePlan 为空，保持 task.plan 不受影响。
      var plan = filePlan.length ? filePlan : roundPlan
      var rows = plan.map(function (p, i) {
        var saved = filePlan.find(function (r) { return r.role === p.role && r.task === p.task })
        return { index: p.index || String(i + 1), role: p.role, task: p.task, status: saved ? saved.status : '', agents: [], assigned: true }
      })
      // 无本次路由证据时不把历史子会话的消耗分摊进文件。
      var mapped = new Set()
      if (task) agents.forEach(function (agent) {
        if (!task.childIds.includes(agent.id)) return
        var i = roleIndex(plan, agent)
        if (i >= 0) { rows[i].agents.push(agent); mapped.add(agent.id) }
      })
      var unassigned = !!task && agents.some(function (agent) {
        return task.childIds.includes(agent.id) && !mapped.has(agent.id)
      })
      rows.forEach(function (row) {
        // 已有证据但无法唯一关联的子 Agent 不猜归属，用提示引导到下方实时列表。
        if (!row.agents.length && !row.status && unassigned) row.unassigned = true
      })
      return rows
    }

    // 评审分工表空态文案：按当前这一轮的真实状态说明为何没有分工表，不回显历史分工。
    function planEmptyNote(task) {
      if (!task) return '当前会话还没有进行评审，未进行评审分工。'
      if (task.status === 'no-target') return '本轮目标模型不可用，未启用多 Agent，未进行评审分工。'
      if (task.status === 'failed') return '本轮评审未完成，未启用多 Agent，未进行评审分工。'
      if (task.advice) return '当前会话仅提供协作建议，未启用多 Agent，未进行评审分工。'
      if (task.level === 'L1') return '当前会话不需要使用多 Agent（L1 工作模型单干），未进行评审分工。'
      if (task.level === 'L0') return '当前会话无需多 Agent 协作（L0），未进行评审分工。'
      return '当前会话还没有生成评审分工，未进行评审分工。'
    }

    // 占位/未开始类状态不视作有意义的进展；文件里出现真实进展时才直接展示。
    function isPendingStatus(raw) {
      return /待开始|待定|待分派|待启动|未开始|等待|pending|todo|⏳/i.test(String(raw || ''))
    }

    function rowStatus(row, t) {
      var list = row.agents
      if (!list.length) {
        if (row.status && !isPendingStatus(row.status)) {
          var tone = toneOfStatus(row.status)
          // 文件里的「进行中/运行中」类声明（brand 色）若无子 Agent 证据（模型未记录）支撑，按未开始/待分派展示。
          if (tone !== 'brand') return { text: row.status, tone: tone }
        }
        if (row.unassigned) return { text: t('unlinked'), tone: 'neutral' }
        // 来自当前路由分工但尚无派发证据（无子 Agent、模型未记录）→ 未开始；纯文件行 → 待分派。
        if (row.assigned) return { text: t('notStarted'), tone: 'neutral' }
        return { text: t('pending'), tone: 'neutral' }
      }
      var states = list.map(function (a) { return subStatusOf(a, t) })
      return states.find(function (s) { return s.tone === 'brand' }) ||
        states.find(function (s) { return s.tone === 'danger' }) ||
        states.find(function (s) { return s.tone !== 'success' }) || states[0]
    }

    function formatTokens(n, t) {
      t = t || defaultCopy
      if (!Number.isSafeInteger(n) || n < 0) return t('missing')
      return n < 10000 ? n.toLocaleString('en-US') + ' ' + t('tokens') : (n / 10000).toFixed(2) + ' ' + t('unit')
    }

    function modelLines(view, suggested, t) {
      var lines = []
      if (view && view.models) view.models.forEach(function (m) {
        var label = m.model || t('unknown')
        var suffix = m.missing && m.total != null ? ' · ' + t('partial') : ''
        lines.push({ model: label, value: formatTokens(m.total, t) + suffix,
          title: label + ' · ' + (m.total == null ? t('missing') : m.total.toLocaleString('en-US') + ' ' + t('tokens')) + suffix })
      })
      if (view && view.selected && !view.end && !lines.some(function (line) { return line.model === view.selected })) {
        lines.push({ model: view.selected, value: t('waiting') })
      }
      if (!lines.length) {
        var fallback = view && view.selected || (suggested ? t('suggested') + ' ' + suggested : t('unknown'))
        lines.push({ model: fallback, value: view && !view.end ? t('waiting') : t('missing') })
      }
      return lines
    }

    function usageLine(line, key) {
      return h('div', { key: key, style: B.usage, title: line.title },
        h('span', { style: { minWidth: 0, overflowWrap: 'anywhere' } }, line.model),
        line.value ? h('span', { style: B.amount }, line.value) : null)
    }

    function agentLines(agent, t) {
      if (!agent.usage) return usageLine({ model: t('unknown'), value: t(agent.unavailable ? 'unavailable' :
        agent.running ? 'waiting' : 'missing') }, agent.id)
      return modelLines(agent.usage, '', t).map(function (line, i) { return usageLine(line, agent.id + ':' + i) })
    }

    function taskUsageCard(task, t) {
      if (!task) return null
      var lead = task.level === 'L2' && task.status === 'ok' && !task.advice
      var review = task.status === 'failed' ? 'failed' : task.resumed ? 'previous' : 'review'
      var badge = [task.level, task.resumed ? t('resumed') : '', task.advice ? t('advice') : ''].filter(Boolean).join(' · ')
      return h('div', { style: B.card },
        h('div', { style: B.cardTitle, title: t('scope') }, t('title'), h('span', { style: B.sub }, badge)),
        h('div', { style: B.role }, t(review)),
        usageLine(modelLines({ models: [task.review] }, '', t)[0], 'review'),
        h('div', { style: Object.assign({}, B.role, { borderTop: '1px solid ' + C.border, paddingTop: 6 }) }, t(lead ? 'lead' : 'main')),
        modelLines(task, !task.advice && task.target, t).map(usageLine))
    }

    function taskUnavailableCard(parentSnapshot, t) {
      var failed = parentSnapshot && (parentSnapshot.state === 'error' || parentSnapshot.state === 'migration-required')
      if (!failed) return null
      return h('div', { style: Object.assign({}, B.card, { borderColor: C.danger }) },
        h('div', { style: B.cardTitle }, t('title'), h('span', { style: B.sub }, '!')),
        h('div', { style: B.empty }, t('retry')))
    }

    function toneOfStatus(raw) {
      var s = String(raw || '')
      if (/待开始|待定|未开始|等待|pending|todo/i.test(s)) return 'neutral'
      if (/阻塞|失败|取消|错误|blocked|fail|error|❌/i.test(s)) return 'danger'
      if (/完成|已验收|通过|成功|done|success|✅/i.test(s)) return 'success'
      if (/进行|运行|启动|处理中|running|active|🔄/i.test(s)) return 'brand'
      return 'neutral'
    }

    function toneColor(tone) {
      if (tone === 'success') return C.success
      if (tone === 'danger') return C.danger
      if (tone === 'brand') return C.brand
      return C.secondary
    }

    function fmtClock(ts) {
      if (!ts) return ''
      try {
        var d = new Date(ts)
        if (isNaN(d.getTime())) return ''
        function pad(n) { return (n < 10 ? '0' : '') + n }
        return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds())
      } catch (e) { return '' }
    }

    function shortLabel(text, max) {
      var s = String(text == null ? '' : text)
      if (s.length <= max) return s
      return s.slice(0, max - 1) + '…'
    }

    // ───────── 对话内评审结果卡（非侵入式、只读的结果展示） ─────────
    function clipField(value, max) {
      var s = String(value == null ? '' : value)
      return s.length <= max ? s : s.slice(0, max)
    }

    function parseReviewRecord(sectionText) {
      if (typeof sectionText !== 'string') return null
      var lines = sectionText.split(/\r?\n/)
      var payload = null
      for (var i = 0; i < lines.length; i++) {
        if (lines[i].indexOf(ROUTE_RECORD_PREFIX) === 0) {
          payload = lines[i].slice(ROUTE_RECORD_PREFIX.length)
          break
        }
      }
      if (!payload) return null
      var raw
      try { raw = JSON.parse(payload) } catch (e) { return null }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.v !== 1) return null
      if (typeof raw.id !== 'string' || !raw.id || raw.id.length > 160) return null
      if (raw.status !== 'ok' && raw.status !== 'failed' && raw.status !== 'no-target') return null
      var level = (raw.level === 'L0' || raw.level === 'L1' || raw.level === 'L2') ? raw.level : null
      if (raw.status !== 'failed' && !level) return null
      var plan = []
      if (Array.isArray(raw.plan)) {
        // 先跳过损坏项再截到 6 项：坏数据不应挤掉后续有效分工。
        for (var pi = 0; pi < raw.plan.length && plan.length < 6; pi++) {
          var item = raw.plan[pi]
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue
          plan.push({ role: clipField(item.role, 80), task: clipField(item.task, 300), needs: clipField(item.needs, 200) })
        }
      }
      return {
        v: 1,
        id: raw.id,
        at: (typeof raw.at === 'number' && isFinite(raw.at)) ? raw.at : 0,
        mode: raw.mode === 'advice' ? 'advice' : 'auto',
        status: raw.status,
        level: level,
        reason: clipField(raw.reason, 320),
        error: clipField(raw.error, 600),
        plan: plan,
        selection: clipField(raw.selection || '（未知模型）', 220),
        roleName: typeof raw.roleName === 'string' ? clipField(raw.roleName, 40) : null,
        target: typeof raw.target === 'string' ? clipField(raw.target, 220) : null,
        worker: typeof raw.worker === 'string' ? clipField(raw.worker, 220) : null,
        same: typeof raw.same === 'boolean' ? raw.same : null,
        switched: raw.switched === true,
        progressPath: typeof raw.progressPath === 'string' ? clipField(raw.progressPath, 1000) : null,
        showPlan: raw.showPlan === true,
        resumed: raw.resumed === true,
        from: typeof raw.from === 'string' ? clipField(raw.from, 160) : null,
        prevReason: typeof raw.prevReason === 'string' ? clipField(raw.prevReason, 320) : '',
      }
    }

    // 仅识别 append 的 runtime-context snapshot；同一记录仍可随其他上下文变化更新同一张卡。
    function reviewSnapshotFromEvent(event) {
      if (!event || event.type !== 'user/message' || event.surfaceOp !== 'append') return null
      var source = event.data && event.data.source
      if (!source || source.kind !== 'runtime-context' || source.form !== 'snapshot' || !Array.isArray(source.sections)) return null
      var route = null
      var residual = []
      for (var i = 0; i < source.sections.length; i++) {
        var section = source.sections[i]
        if (!section || typeof section.name !== 'string' || typeof section.text !== 'string') continue
        if (section.name === ROUTE_CONTEXT_NAME) {
          if (!route) route = section
          continue
        }
        if (section.text) residual.push({ name: clipField(section.name, 160), text: clipField(section.text, 30000) })
      }
      if (!route) return null
      var record = parseReviewRecord(route.text)
      if (!record) return null
      return {
        record: record,
        residual: residual,
        seq: (typeof event.seq === 'number' && isFinite(event.seq)) ? event.seq : 0,
        time: (typeof event.time === 'number' && isFinite(event.time)) ? event.time : 0,
      }
    }

    function reviewContextLocation(context) {
      if (context && context.start && context.start.location) return context.start.location
      if (context && Array.isArray(context.matches) && context.matches[0] && context.matches[0].location) return context.matches[0].location
      return { kind: 'unresolved' }
    }

    var reviewConversationDefinition = {
      kind: REVIEW_KIND,
      target: 'chat',
      match: function (event) {
        var snapshot = reviewSnapshotFromEvent(event)
        if (!snapshot) return null
        // 独占该快照的 chat 渲染，避免同一份内部路由指令被通用上下文行显示；
        // 同快照内的其他运行时上下文由结果卡的可折叠区保留展示。
        return { id: REVIEW_ID_PREFIX + snapshot.record.id, role: 'start', exclusive: true }
      },
      start: function (context, match) {
        var snapshot = reviewSnapshotFromEvent(match.event)
        if (!snapshot) throw new Error('评审结果卡缺少可解析的运行时上下文记录')
        return { record: snapshot.record, residual: snapshot.residual, anchorSeq: snapshot.seq, seq: snapshot.seq, time: snapshot.time }
      },
      update: function (context, match) {
        var snapshot = reviewSnapshotFromEvent(match.event)
        if (!snapshot || snapshot.record.id !== context.state.record.id) return context.state
        return Object.assign({}, context.state, { record: snapshot.record, residual: snapshot.residual, seq: snapshot.seq, time: snapshot.time })
      },
      buildViewNode: function (context) {
        var state = context && context.state
        if (!state || !state.record) return null
        return {
          key: context.key,
          kind: REVIEW_KIND,
          id: context.id,
          target: 'chat',
          anchorSeq: state.anchorSeq,
          location: reviewContextLocation(context),
          visibility: 'visible',
          groupTree: undefined,
          data: { record: state.record, residual: state.residual || [], snapshotSeq: state.seq, snapshotTime: state.time },
        }
      },
    }

    function reviewPresentation(record) {
      var r = record || {}
      var selection = r.selection || '（未知模型）'
      var target = r.target || ''
      if (r.resumed && (r.level === 'L1' || r.level === 'L2')) {
        var resumeRole = r.level === 'L2' ? '编排模型' : '工作模型'
        var resumeLine = r.switched
          ? ('已从当前模型 ' + selection + ' 切换')
          : (r.same === true ? '与当前模型相同，沿用当前模型' : '保持当前模型（未切换）')
        return {
          badge: r.level + ' · 续接',
          tone: 'brand',
          title: r.level === 'L2' ? '续接：恢复多 Agent 协作与分工' : '续接：恢复工作模型单干',
          lines: ['执行模型：' + (target || selection) + (target ? ('（' + resumeRole + '）') : ''), resumeLine],
          note: '检测到续接指令，已恢复中断前的路由与分工。' + (r.prevReason ? ' 原任务理由：' + r.prevReason : ''),
        }
      }
      if (r.status === 'failed') {
        var failureNote = '评审调用失败，已按 fail-open 策略沿用当前模型，未切换。'
        if (r.error) failureNote += ' 原因：' + r.error
        return { badge: '评审未完成', tone: 'danger', title: '评审未完成：沿用当前模型', lines: ['当前模型：' + selection], note: failureNote }
      }
      if (r.mode === 'advice') {
        if (r.level === 'L0') {
          return { badge: 'L0 · 仅建议', tone: 'neutral', title: '无需多 Agent（仅建议）', lines: ['当前模型：' + selection], note: '仅建议模式：不切换模型，不注入执行指令。' }
        }
        var roleWord = r.roleName || (r.level === 'L2' ? '编排模型' : '工作模型')
        var adviceLines = ['当前模型：' + selection]
        adviceLines.push(target ? ('建议' + roleWord + '：' + target + (r.same === true ? '（与当前相同）' : '（未切换）')) : ('未找到可用的建议' + roleWord + '，保持当前模型'))
        return { badge: r.level + ' · 仅建议', tone: 'brand', title: r.level === 'L2' ? '仅建议：启用多 Agent 协作' : '仅建议：由工作模型单干', lines: adviceLines, note: '仅建议模式：不切换模型，不注入执行指令。' }
      }
      if (r.level === 'L0') {
        return { badge: 'L0 · 无需协作', tone: 'neutral', title: '无需多 Agent：沿用当前模型', lines: ['当前模型：' + selection], note: '' }
      }
      if (r.status === 'no-target') {
        return { badge: r.level + ' · 目标不可用', tone: 'danger', title: r.level === 'L2' ? '建议启用多 Agent，但目标模型不可用' : '建议由工作模型单干，但目标模型不可用', lines: ['当前模型：' + selection + '（沿用）', r.roleName ? ('目标角色：' + r.roleName) : ''].filter(Boolean), note: '未切换模型；已按 fail-open 策略继续当前模型。' }
      }
      if (r.level === 'L1') {
        return { badge: 'L1 · 单干', tone: 'brand', title: '不启用多 Agent：由工作模型单干', lines: ['执行模型：' + target + '（工作模型）', r.switched ? ('已从当前模型 ' + selection + ' 切换') : '与当前模型相同，沿用当前模型'], note: '' }
      }
      if (r.level === 'L2') {
        return { badge: 'L2 · 多 Agent 协作', tone: 'brand', title: '启用多 Agent 协作', lines: ['执行模型：' + target + '（编排模型）', r.switched ? ('已从当前模型 ' + selection + ' 切换') : '与当前模型相同，沿用当前模型'], note: '' }
      }
      return { badge: '未识别', tone: 'danger', title: '评审记录不完整，沿用当前模型', lines: ['当前模型：' + selection], note: '' }
    }

    var RS = {
      root: { border: '1px solid ' + C.border, borderRadius: C.radius, background: 'var(--dsw-alias-bg-layer-1, transparent)', padding: '11px 13px', display: 'flex', flexDirection: 'column', gap: 6, color: C.label, fontSize: 13, lineHeight: '19px', boxSizing: 'border-box', minWidth: 0, width: '100%' },
      head: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      kicker: { fontSize: 11.5, fontWeight: 650, letterSpacing: 0.2, color: C.secondary },
      time: { marginLeft: 'auto', fontSize: 11.5, color: C.secondary },
      title: { fontSize: 14, lineHeight: '21px', fontWeight: 650, wordBreak: 'break-word' },
      model: { fontSize: 12.5, lineHeight: '19px', color: C.label, wordBreak: 'break-word' },
      reason: { fontSize: 12.5, lineHeight: '19px', color: C.label, wordBreak: 'break-word' },
      reasonLabel: { color: C.secondary },
      sectionTitle: { fontSize: 11.5, fontWeight: 650, color: C.secondary, marginTop: 2, letterSpacing: 0.2 },
      planRow: { display: 'flex', gap: 7, alignItems: 'flex-start', paddingTop: 6, marginTop: 6, borderTop: '1px solid ' + C.border },
      planIndex: { flex: '0 0 auto', minWidth: 18, height: 18, lineHeight: '18px', textAlign: 'center', borderRadius: 5, background: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,.16))', fontSize: 11, color: C.secondary },
      planMain: { flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 },
      role: { fontWeight: 650, fontSize: 12.5 },
      task: { fontSize: 12.5, lineHeight: '19px', whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      needs: { fontSize: 11.5, lineHeight: '18px', color: C.secondary, wordBreak: 'break-word' },
      meta: { fontSize: 11.5, lineHeight: '18px', color: C.secondary, wordBreak: 'break-word' },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 11.5, wordBreak: 'break-all' },
      note: { fontSize: 11.5, lineHeight: '18px', color: C.secondary, whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      error: { fontSize: 11.5, lineHeight: '18px', color: C.danger, whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      details: { borderTop: '1px solid ' + C.border, paddingTop: 6, marginTop: 2 },
      summary: { cursor: 'pointer', fontSize: 11.5, color: C.secondary, lineHeight: '18px', outline: 'none' },
      ctx: { marginTop: 6 },
      ctxName: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 10.5, color: C.secondary, marginBottom: 3, wordBreak: 'break-all' },
      pre: { margin: 0, maxHeight: 180, overflowY: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 11, lineHeight: '17px', color: C.label, background: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,.08))', borderRadius: 7, padding: '6px 8px' },
    }

    function ReviewResultCard(props) {
      var data = props && props.node && props.node.data
      if (!data || !data.record) return null
      var r = data.record
      var view = reviewPresentation(r)
      var plan = Array.isArray(r.plan) ? r.plan : []
      var residual = Array.isArray(data.residual) ? data.residual : []
      var time = fmtClock(r.at)
      var children = [
        h('div', { key: 'head', style: RS.head },
          h('span', { style: RS.kicker }, '协作路由评审'),
          pill(view.badge, view.tone),
          time ? h('span', { style: RS.time }, time) : null
        ),
        h('div', { key: 'title', style: RS.title }, view.title),
      ]
      view.lines.forEach(function (line, i) { children.push(h('div', { key: 'line' + i, style: RS.model }, line)) })
      if (r.reason) {
        children.push(h('div', { key: 'reason', style: RS.reason }, h('span', { style: RS.reasonLabel }, '评审理由：'), r.reason))
      }
      if (r.showPlan && plan.length) {
        children.push(h('div', { key: 'plan-title', style: RS.sectionTitle }, '建议分工'))
        plan.forEach(function (p, i) {
          children.push(h('div', { key: 'plan' + i, style: RS.planRow },
            h('span', { style: RS.planIndex }, String(i + 1)),
            h('div', { style: RS.planMain },
              h('div', { style: RS.role }, p.role || '子任务'),
              p.task ? h('div', { style: RS.task }, p.task) : null,
              p.needs ? h('div', { style: RS.needs }, '依赖 / 说明：' + p.needs) : null
            )
          ))
        })
      }
      if (r.level === 'L2' && r.worker) {
        children.push(h('div', { key: 'worker', style: RS.meta }, '子 Agent 建议工作模型：' + r.worker))
      }
      if (r.level === 'L2' && r.progressPath) {
        children.push(h('div', { key: 'progress', style: RS.meta }, '共享进度文件：', h('span', { style: RS.mono }, r.progressPath)))
      }
      if (view.note) children.push(h('div', { key: 'note', style: r.status === 'failed' ? RS.error : RS.note }, view.note))
      if (residual.length) {
        children.push(h('details', { key: 'context', style: RS.details },
          h('summary', { style: RS.summary }, '展开同一上下文快照中的其他 ' + residual.length + ' 项'),
          residual.map(function (section, i) {
            return h('div', { key: 'ctx' + i, style: RS.ctx },
              h('div', { style: RS.ctxName }, section.name),
              h('pre', { style: RS.pre }, section.text)
            )
          })
        ))
      }
      return h('div', { style: RS.root, 'data-better-agents-review': r.id }, children)
    }

    // 面板样式
    var B = {
      root: { display: 'flex', flexDirection: 'column', gap: 12, padding: '12px 12px 28px', color: C.label, fontSize: 13, lineHeight: '19px', boxSizing: 'border-box', height: '100%', overflowY: 'auto' },
      head: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
      title: { margin: 0, fontSize: 16, fontWeight: 650, lineHeight: '24px' },
      sub: { color: C.secondary, fontSize: 11.5, lineHeight: '17px', wordBreak: 'break-word' },
      usage: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '1px 8px', color: C.secondary, fontSize: 11.5, lineHeight: '17px', minWidth: 0 },
      amount: { marginLeft: 'auto', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' },
      card: { border: '1px solid ' + C.border, borderRadius: C.radius, background: C.bg, padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6 },
      cardTitle: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12, fontWeight: 600, color: C.secondary, letterSpacing: 0.2 },
      empty: { color: C.secondary, fontSize: 12, lineHeight: '18px', padding: '2px 0', whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
      planRow: { borderTop: '1px solid ' + C.border, paddingTop: 7, display: 'flex', alignItems: 'flex-start', gap: 7 },
      index: { flex: '0 0 auto', minWidth: 18, height: 18, lineHeight: '18px', textAlign: 'center', borderRadius: 5, background: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,.16))', fontSize: 11, color: C.secondary },
      planMain: { flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 },
      roleLine: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
      role: { fontWeight: 600, fontSize: 12.5 },
      task: { fontSize: 12.5, lineHeight: '18.5px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: C.label },
      item: { borderTop: '1px solid ' + C.border, paddingTop: 7, display: 'flex', flexDirection: 'column', gap: 3 },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 11.5, lineHeight: '18px', wordBreak: 'break-all' },
      pre: { margin: 0, maxHeight: 240, overflowY: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 11.5, lineHeight: '18px', color: C.label, background: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,.08))', borderRadius: 8, padding: '8px 9px' },
      btn: { padding: '3px 10px', borderRadius: 7, border: '1px solid ' + C.borderStrong, background: 'transparent', color: C.label, fontSize: 11.5, lineHeight: '18px', cursor: 'pointer', flex: '0 0 auto' },
      warn: { color: C.danger, fontSize: 11.5, lineHeight: '17px', wordBreak: 'break-word' },
      metaRow: { display: 'flex', flexWrap: 'wrap', gap: '2px 12px', color: C.secondary, fontSize: 11.5, lineHeight: '17px' },
    }

    function pill(text, tone) {
      var color = toneColor(tone)
      return h('span', { style: { display: 'inline-block', padding: '0 7px', borderRadius: 999, fontSize: 10.5, lineHeight: '17px', whiteSpace: 'nowrap', border: '1px solid ' + color, color: color } }, text)
    }

    function BoardTab(props) {
      var cfgSnap = (typeof props.useConfigForm === 'function') ? props.useConfigForm(function (v) { return v }) : null
      var cfgValue = (cfgSnap && cfgSnap.status === 'ready' && cfgSnap.value) ? cfgSnap.value : null
      var sessionId = props.sessionId
      var progressTemplate = (cfgValue && typeof cfgValue.progressFile === 'string' && cfgValue.progressFile.trim()) ? cfgValue.progressFile.trim() : PROGRESS_FALLBACK
      var progressFile = expandProgressFile(progressTemplate, sessionId)
      var t = props.usageText || defaultCopy
      var sessionsState = (typeof props.useSessions === 'function') ? props.useSessions(function (s) { return s }) : null
      var projected = (typeof props.useProjection === 'function') ? props.useProjection(USAGE_KEY) : null
      var task = projected && projected.kind === 'task' ? projected : null
      var parentSnapshot = sessionsState && sessionsState.projectionsBySession && sessionsState.projectionsBySession[sessionId]
      // 子 Agent 列表只取本轮任务投影登记的 childIds；没有任务投影时不回退到会话历史目录。
      var subagents = flattenSubagents(sessionsState, sessionId, task && task.childIds ? task.childIds : [])
      var runningCount = 0
      for (var r = 0; r < subagents.length; r++) if (subagents[r].running) runningCount++

      var fileState = React.useState({ status: 'loading', text: '', abs: '', version: '', error: '', at: 0, truncated: false })
      var file = fileState[0]
      var setFile = fileState[1]
      var tickState = React.useState(0)
      var tick = tickState[0]
      var setTick = tickState[1]
      // 刷新反馈三态：idle → busy（「刷新中…」）→ done（「刷新完毕」）→ idle。状态机本体见
      // createRefreshMachine（顶层纯函数）；busy 只由手动点击进入，初始加载与自动轮询不置 busy。
      // 之前把「置 busy 后如何收尾」的判断放在渲染闭包的 phase 上：初始加载置 busy 后，读取回调
      // 拿到的是旧渲染的 phase('idle')，finishRefresh 提前返回，按钮从此永远卡在「刷新中…」且被
      // 禁用（每次挂载/重启都重复同一序列）。现改为机器内部 box 镜像，跨闭包读到的始终是最新值。
      var phaseState = React.useState('idle')
      var phase = phaseState[0]
      var setPhase = phaseState[1]
      var machine = React.useMemo(function () { return createRefreshMachine(setPhase) }, [])
      React.useEffect(function () { return function () { machine.dispose() } }, [])
      function startManualRefresh() {
        if (!machine.start()) return
        setTick(function (n) { return n + 1 })
      }

      // 挂载/新子会话/手动刷新时补读缺少的投影；仍有缺量（用量未上报）时按面板节奏持续补读，
      // 补齐后自动停止轮询，任务结束后最终用量能自行落到面板上。
      var missingIds = subagents.filter(function (a) { return !a.external && !a.usage && !a.unavailable }).map(function (a) { return a.id })
      var missingKey = JSON.stringify(missingIds)
      React.useEffect(function () {
        var api = props.pluginCtx && props.pluginCtx.sessions
        if (!api || !sessionId || typeof api.refreshProjections !== 'function') return
        var alive = true
        var forced = tick > 0
        function refresh(id) {
          try { Promise.resolve(api.refreshProjections(id)).catch(function () {}) } catch (e) { /* 旧客户端降级 */ }
        }
        function refreshAll() {
          var first = forced
          forced = false
          if (projected === undefined || first) refresh(sessionId)
          subagents.forEach(function (a) { if (!a.external && !a.unavailable && (first || !a.usage)) refresh(a.id) })
        }
        refreshAll()
        var timer = null
        function schedule() {
          if (!alive) return
          if (projected !== undefined && !missingIds.length) return
          timer = setTimeout(function () { refreshAll(); schedule() }, PANEL_POLL_MS)
        }
        schedule()
        return function () { alive = false; if (timer) clearTimeout(timer) }
      }, [sessionId, tick, missingKey])

      React.useEffect(function () {
        var alive = true
        function load(initial) {
          var api = resolveFilesApi(props.pluginCtx)
          if (!api) {
            if (alive) machine.finish()
            if (alive) setFile(function (prev) { return Object.assign({}, prev, { status: 'error', error: '当前客户端未提供文件读取服务（remote.workspaceFiles 不可用）。' }) })
            return
          }
          if (!sessionId) {
            if (alive) machine.finish()
            if (alive) setFile(function (prev) { return Object.assign({}, prev, { status: 'error', error: '未找到当前会话，无法定位工作目录。' }) })
            return
          }
          if (initial && alive) {
            setFile(function (prev) { return Object.assign({}, prev, { status: prev.text ? prev.status : 'loading', error: '' }) })
          }
          var pending
          try {
            pending = Promise.resolve(api.read(sessionId, progressFile, { offset: 1, limit: PROGRESS_MAX_LINES }))
          } catch (err) {
            if (alive) machine.finish()
            if (alive) setFile(function (prev) { return Object.assign({}, prev, { status: 'error', error: String(err && err.message || err) }) })
            return
          }
          pending.then(function (res) {
            if (!alive) return
            machine.finish()
            if (res && res.ok === false) {
              var e = res.error || {}
              var code = String(e.code || '')
              var msg = String(e.message || code || '读取失败')
              if (/ENOENT|not[\s_-]*found|no such file|不存在/i.test(msg + ' ' + code)) {
                setFile(function (prev) { return Object.assign({}, prev, { status: 'missing', text: '', abs: '', error: '', at: Date.now(), truncated: false }) })
              } else {
                setFile(function (prev) { return Object.assign({}, prev, { status: prev.text ? 'ready' : 'error', error: msg, at: Date.now() }) })
              }
              return
            }
            var v = (res && res.value) ? res.value : (res || {})
            setFile({ status: 'ready', text: String(v.text || ''), abs: String(v.absolutePath || ''), version: String(v.version || ''), error: '', at: Date.now(), truncated: v.eof === false })
          }, function (err) {
            if (!alive) return
            machine.finish()
            setFile(function (prev) { return Object.assign({}, prev, { status: prev.text ? 'ready' : 'error', error: String(err && err.message || err), at: Date.now() }) })
          })
        }
        load(true)
        var timer = setInterval(function () { load(false) }, PANEL_POLL_MS)
        return function () { alive = false; clearInterval(timer) }
      }, [sessionId, progressFile, tick])

      var parsed = parseProgress(file.text)
      var plan = boardPlan(task, parsed, sessionId, subagents)
      var unavailable = taskUnavailableCard(task ? null : parentSnapshot, t)
      var sameFile = !parsed.meta['会话 ID'] || parsed.meta['会话 ID'] === sessionId || parsed.meta['会话 ID'] === '-'

      var header = h('div', { style: B.head },
        h('h1', { style: B.title }, '多Agent分工面板'),
        h('button', { type: 'button', style: B.btn, title: t('refresh'), disabled: phase === 'busy', onClick: startManualRefresh }, phase === 'busy' ? t('refreshing') : (phase === 'done' ? t('refreshDone') : '刷新'))
      )

      var sourceInfo = h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
        h('div', { style: B.sub }, '当前会话进度文件：', h('span', { style: B.mono }, progressFile)),
        (file.abs && file.abs !== progressFile) ? h('div', { style: B.sub }, '实际路径：', h('span', { style: B.mono }, file.abs)) : null,
        h('div', { style: B.sub },
          '子 Agent 状态实时来自会话投影；进度文件 ' + Math.round(PANEL_POLL_MS / 1000) + ' 秒自动刷新'
          + (file.at && (file.status === 'ready' || file.status === 'missing') ? '（上次 ' + fmtClock(file.at) + '）' : '')
          + (file.truncated ? ' · 仅显示前 ' + PROGRESS_MAX_LINES + ' 行' : '')
        )
      )

      var banner = null
      if (file.status === 'missing') {
        banner = h('div', { style: Object.assign({}, B.card, { borderStyle: 'dashed' }) },
          h('div', { style: B.empty }, '尚未生成当前会话进度文件「' + progressFile + '」。'),
          h('div', { style: B.empty }, '它在 L2 复杂任务开始时由编排模型自动初始化（或由主 Agent 按需创建）；L0/L1 任务、仅建议模式不会创建它。')
        )
      } else if (file.status === 'error' || (file.error && !file.text)) {
        banner = h('div', { style: Object.assign({}, B.card, { borderColor: C.danger }) },
          h('div', { style: B.warn }, '读取进度文件失败：' + (file.error || '未知错误')),
          h('div', { style: B.empty }, '请确认当前会话有可用工作目录，且进度文件位于工作目录内（或为绝对路径）；面板会持续自动重试。')
        )
      } else if (file.error && file.text) {
        banner = h('div', { style: B.warn }, '最近一次刷新失败：' + file.error + '（以下显示的是上一次成功读取的内容）')
      }

      var metaBits = []
      var metaModel = parsed.meta['主编排模型']
      var metaWorker = parsed.meta['建议子 Agent 工作模型']
      var metaCreated = parsed.meta['创建时间']
      var metaSession = parsed.meta['会话 ID']
      if (metaSession && metaSession !== '-') metaBits.push('会话：' + shortLabel(metaSession, 18))
      if (metaModel && metaModel !== '-') metaBits.push('编排模型：' + metaModel)
      if (metaWorker && metaWorker !== '-') metaBits.push('工作模型：' + metaWorker)
      if (metaCreated && metaCreated !== '-') metaBits.push('创建：' + metaCreated)
      var metaSummary = parsed.meta['任务摘要']
      var metaCard = null
      // 进度文件的 meta 只属于当前这一轮的 L2 协作；空表（L0/L1/未评审）时不展示历史 meta。
      if (plan.length && sameFile && (metaBits.length || (metaSummary && metaSummary !== '（由主 Agent 补充）'))) {
        metaCard = h('div', { style: B.card },
          metaBits.length ? h('div', { style: B.metaRow }, metaBits.map(function (m, i) { return h('span', { key: 'm' + i }, m) })) : null,
          metaSummary ? h('div', { style: B.empty }, '任务摘要：' + metaSummary) : null
        )
      }

      // 一、分工表
      var planChildren = [h('div', { key: 'title', style: B.cardTitle },
        h('span', null, '评审分工表'),
        h('span', { style: B.sub }, plan.length ? plan.length + ' 项' : '')
      )]
      if (!plan.length) {
        planChildren.push(h('div', { key: 'empty', style: B.empty }, planEmptyNote(task)))
      } else {
        plan.forEach(function (row, i) {
          var status = rowStatus(row, t)
          var suggested = task ? task.worker : metaWorker
          var pending = status.tone === 'neutral' && suggested && suggested !== '-'
          planChildren.push(h('div', { key: 'p' + i, style: Object.assign({}, B.planRow, i === 0 ? { borderTop: 'none', paddingTop: 0 } : null) },
            h('span', { style: B.index }, row.index || String(i + 1)),
            h('div', { style: B.planMain },
              h('div', { style: B.roleLine },
                h('span', { style: B.role }, row.role || '未命名角色'),
                pill(status.text, status.tone)
              ),
              row.agents.length ? row.agents.map(function (a) { return agentLines(a, t) }) :
                usageLine({ model: pending ? t('suggested') + ' ' + suggested : t('unknown'),
                  value: status.tone === 'neutral' ? '' : t('missing') }, 'suggestion'),
              row.task ? h('div', { style: B.task }, row.task) : null
            )
          ))
        })
      }
      var planCard = h('div', { key: 'plan', style: B.card }, planChildren)

      // 二、子 Agent 实时状态
      var subChildren = [h('div', { key: 'title', style: B.cardTitle },
        h('span', null, '子 Agent 实时状态'),
        h('span', { style: B.sub }, subagents.length ? ('共 ' + subagents.length + ' 个 · ' + runningCount + ' 个运行中') : '')
      )]
      if (!subagents.length) {
        subChildren.push(h('div', { key: 'empty', style: B.empty }, '当前会话还没有子 Agent。L2 任务由编排模型分派 subagent 后，会实时显示在这里。'))
      } else {
        subagents.forEach(function (sb, i) {
          var st = subStatusOf(sb, t)
          var name = sb.label ? sb.label : ('子Agent ' + shortLabel(sb.id, 8))
          subChildren.push(h('div', { key: 's' + i, style: Object.assign({}, B.item, i === 0 ? { borderTop: 'none', paddingTop: 0 } : null, { marginLeft: sb.depth * 14 }), title: String(sb.id) },
            h('div', { style: B.roleLine },
              h('span', { style: B.role }, name),
              pill(st.text, st.tone),
              h('span', { style: B.sub }, describeMode(sb.mode))
            ),
            agentLines(sb, t),
            h('div', { style: B.sub },
              h('span', { style: Object.assign({}, B.mono, { color: C.secondary }) }, shortLabel(sb.id, 18)),
              sb.createdAt ? ' · 创建于 ' + fmtClock(sb.createdAt) : ''
            )
          ))
        })
      }
      var subCard = h('div', { key: 'sub', style: B.card }, subChildren)

      // 按用户要求精简面板：不再渲染「产物索引」与「进度区」两张卡（parseProgress 的解析逻辑
      // 与 USAGE_COPY 相关文案键保留，供其他引用使用），面板只保留评审分工表、子 Agent 状态
      // 与共享进度文件信息卡。

      var loadingNode = (file.status === 'loading' && !file.text) ? h('div', { style: B.empty }, '正在读取共享进度文件…') : null

      return h('div', { style: B.root },
        header,
        taskUsageCard(task, t),
        unavailable,
        metaCard,
        loadingNode,
        planCard,
        subCard,
        sourceInfo,
        banner
      )
    }

    // ───────────── 插件入口 ─────────────
    function apply(ctx) {
      var form = ctx.configForms.get(NS)
      var usageText = defaultCopy
      if (ctx.locale) {
        ctx.effect(function () { return ctx.locale.register(USAGE_NS, USAGE_COPY) })
        usageText = ctx.locale.bind(USAGE_NS)
      }

      function saveChanges(patch) {
        var keys = Object.keys(patch || {})
        var savedFields = []
        var chain = Promise.resolve(true)
        keys.forEach(function (key, index) {
          chain = chain.then(function () {
            return Promise.resolve().then(function () { return form.set(key, patch[key]) }).then(function (res) {
              if (res === false) {
                var e = new Error('未被接受，可能配置为只读或校验未通过')
                e.field = key
                e.reason = e.message
                throw e
              }
              savedFields.push(key)
            }, function (err) {
              var thrown = new Error(String(err && err.message || err || '未知错误'))
              thrown.field = key
              thrown.reason = '保存时出错：' + thrown.message
              throw thrown
            })
          })
        })
        return chain.then(function () {
          return { ok: true, saved: savedFields.length, savedFields: savedFields.slice() }
        }, function (err) {
          var saved = savedFields.slice()
          var failedField = err && typeof err.field === 'string' ? err.field : null
          if (!failedField) {
            return { ok: false, error: String(err && err.message || err || '未知错误'), saved: saved.length, savedFields: saved, field: null, pendingFields: keys.slice(saved.length) }
          }
          var failedIndex = keys.indexOf(failedField)
          var pendingFields = failedIndex >= 0 ? keys.slice(failedIndex + 1) : []
          var sections = []
          sections.push(saved.length ? '已保存字段：' + saved.map(fieldDisplayName).join('、') : '尚未保存任何字段')
          sections.push('未保存字段：' + fieldDisplayName(failedField) + '，' + String(err.reason || '保存失败'))
          if (pendingFields.length) sections.push('后续未提交字段：' + pendingFields.map(fieldDisplayName).join('、'))
          sections.push('请检查后重试')
          return { ok: false, error: sections.join('；'), saved: saved.length, savedFields: saved, field: failedField, pendingFields: pendingFields }
        })
      }

      var face = function () {
        return {
          hooks: { configForm: form },
          pluginCtx: ctx,
          saveChanges: saveChanges,
        }
      }

      var boardFace = function () {
        return {
          hooks: { configForm: form },
          pluginCtx: ctx,
          usageText: usageText,
        }
      }

      // 对话内评审结果卡：只读展示运行时上下文中的路由记录，不写入会话、不发消息、不改变模型。
      ctx.effect(function () {
        return ctx.uiConversation.events.register(reviewConversationDefinition)
      })
      ctx.effect(function () {
        return ctx.slots.inject('conversation.chat.node', function () {
          return ctx.slots.register({ name: 'conversation.chat.node', key: REVIEW_KIND }, ReviewResultCard)
        })
      })

      // 右侧边栏「多Agent分工面板」：① 注册页签类型（同时决定引导页入口） ② 注册该类型的正文
      ctx.effect(function () {
        return ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: TAB_KIND,
          priority: 'extension',
          title: function () { return '多Agent分工面板' },
          guide: [{
            id: 'multi-agent-board',
            order: 40,
            title: function () { return '多Agent分工面板' },
            description: function () { return usageText('guide') },
          }],
        })
      })

      ctx.effect(function () {
        return ctx.slots.inject('sidebar.right.pane.tab', function () {
          return ctx.slots.register({
            name: 'sidebar.right.pane.tab',
            key: TAB_ID,
            inject: boardFace,
          }, BoardTab)
        })
      })

      ctx.effect(function () {
        return ctx.configForms.whileServed([NS], function () {
          return ctx.slots.inject('settings.section', function () {
            return ctx.slots.register({
              name: 'settings.section',
              id: 'dsh-Better-Agents-Collaboration',
              order: 90,
              label: function () { return '多Agent协作增强' },
              inject: face,
            }, SettingsSection)
          })
        })
      })
    }

    exports.inject = inject
    exports.apply = apply
    // 仅用于离线自测（不参与运行时行为）
    exports.__test = {
      parseProgress: parseProgress,
      parseTableRows: parseTableRows,
      parseTableLine: parseTableLine,
      flattenSubagents: flattenSubagents,
      boardPlan: boardPlan,
      planEmptyNote: planEmptyNote,
      rowStatus: rowStatus,
      createRefreshMachine: createRefreshMachine,
      expandProgressFile: expandProgressFile,
      flattenModels: flattenModels,
      workerReasoningState: workerReasoningState,
      workerReasoningOptions: workerReasoningOptions,
      toDraft: toDraft,
      buildPatch: buildPatch,
      validateDraft: validateDraft,
      formatTokens: formatTokens,
      modelLines: modelLines,
      defaultCopy: defaultCopy,
      taskUsageCard: taskUsageCard,
      toneOfStatus: toneOfStatus,
      describeMode: describeMode,
      subStatusOf: subStatusOf,
      BoardTab: BoardTab,
      ReviewResultCard: ReviewResultCard,
      reviewPresentation: reviewPresentation,
      parseReviewRecord: parseReviewRecord,
      reviewSnapshotFromEvent: reviewSnapshotFromEvent,
      reviewConversationDefinition: reviewConversationDefinition,
      SettingsSection: SettingsSection,
      Switch: Switch,
      describeChangedPlaces: describeChangedPlaces,
      isEffortUserChange: isEffortUserChange,
      fieldDisplayName: fieldDisplayName,
      resolveFilesApi: resolveFilesApi,
      constants: { TAB_ID: TAB_ID, TAB_KIND: TAB_KIND, PROGRESS_FALLBACK: PROGRESS_FALLBACK, PROGRESS_MAX_LINES: PROGRESS_MAX_LINES, PANEL_POLL_MS: PANEL_POLL_MS, REFRESH_MIN_BUSY_MS: REFRESH_MIN_BUSY_MS, REFRESH_DONE_MS: REFRESH_DONE_MS, ROUTE_CONTEXT_NAME: ROUTE_CONTEXT_NAME, ROUTE_RECORD_PREFIX: ROUTE_RECORD_PREFIX, REVIEW_KIND: REVIEW_KIND, REVIEW_ID_PREFIX: REVIEW_ID_PREFIX },
    }
    return module.exports
  },
})
