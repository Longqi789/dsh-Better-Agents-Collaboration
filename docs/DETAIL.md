# dsh-Better-Agents-Collaboration · 技术细节（DETAIL）

> **版本说明（2026-12-16）**：项目当时尚未正式发布，版本统一重置为 1.0.0。本文 §10.6–§10.10 及后续章节标题中的 v1.3.1–v1.3.6 为开发期内部迭代编号，已全部并入 1.0.0 基线，仅作留档。之后小更新修订位 +1（1.0.1、1.0.2…），大更新（架构改动等）次版本位 +1（1.1.0，其后 1.1.1、1.1.2…）。版本号一律完整显示三段并保留两个小数点，不省略第二个点。

面向维护者：本文档保留 v1.0.0 的历史实现依据、关键时序、实测情况与限制，并记录 v1.01 的独立评审结果卡与动态路由上下文。运行环境：DeepSeek Harness Desktop 0.3.0-rc.2（Electron 44），实现核对的内核源码位于安装包 `resources/app.asar/dsh/node_modules/@deepseek-ai/`。

**当前实现以 §13 为准。** §1–§4、§6 中关于向对话追加 `role=user` notice/instruction 的描述是 v1.0.0 的历史方案，已被 v1.01 的动态运行时上下文与只读结果卡取代。

## 1. 组成（v1.01）

- **Host 半侧 `index.mjs`**（纯 ESM，零构建）：`export const inject = ['agents', 'llm', 'systemPrompt']`、`export const Config = z.object({...})`（`@deepseek-ai/schemastery`，全部 `.volatile()` 热更新字段）、`export function apply(ctx, config)`。监听 `agent/pre-step`（waterfall）、`subagent/start`、`subagent/end`，并通过 `ctx.systemPrompt.context` 发布按会话隔离的动态路由上下文。
- **浏览器半侧 `client.js`**：`window.__ModuleLoader__.load({ id: 'dsh-Better-Agents-Collaboration', factory(require) { ... } })`，只 `require('react')`。注册只读评审结果卡（`uiConversation.events.register` + `conversation.chat.node` 槽位）、`settings.section` 设置页与右侧边栏分工面板。
- 清单 `package.json`：`dsh.bundle.patch: ["./cordis.patch.yml"]`、`dsh.client: { platform: "web", inject: ["@deepseek-ai/dsh-client-locale", "@deepseek-ai/dsh-client-ui-settings", "@deepseek-ai/dsh-api-remotes"] }`、依赖 `@deepseek-ai/schemastery ^3.19.0`。测试脚本 `npm test` 运行 `node --test test/host.test.mjs test/client.test.mjs`。

## 2. 为什么用「reject + 重投」切模型（内核依据）

`dsh-agent-loop/src/agent.ts`（0.3.0-rc.2）：

- `preStep()`（约 L286-312）：先 `claimed = this.inbox.claim(target, turn)`，再 `selection = this.model.current()`，然后 `dispatch.waterfall('agent/pre-step', { messages: claimed, turn, step, signal, modelSelection: selection }, default → { kind:'enter', messages: claimed(+context) })`。`modelSelection` 在进入 waterfall 之前就已捕获，**在 pre-step 内调用 `model.select()` 只影响下一步，不会改变本轮**；因此要切换模型必须让本轮结束并重新发起。
- `turn()`（约 L336-339）：`decision.kind === 'reject'` → `turnEnds = { kind: 'blocked' }` 并 `return false`。被 claim 的原始人类消息**不会**写入 `user/message`（写回只发生在 `step()` 的 `firstAttempt`，约 L445-456），且 reject 路径不会调用 `returnClaims()`（只有 catch 异常分支才回滚 inbox）。
- `kick()`（约 L271-284）：`while (await this.turn()) {}`，`finally` 中把 phase 置为 idle。因为 reject 后 inbox 里已没有被 claim 的消息（`inbox.hasPending === false`），driver 自然收敛到 idle。
- `PreStepDecision`（`dsh-agent/src/runtime-types.ts` L139-146）：`{ kind: 'reject' } | { kind: 'enter', messages: UserMessage[], startsRequestSeries?: true }`。
- `AgentModel`（`dsh-agent/src/model-selection.ts`）：`current()` 同步读；`select({ provider, model, reasoningEffort? })` 同步 `session.append('model/selection', ...)`（约 L113-116）。内置的 `installModelSelection` 会在检测到本轮路由相对上一条 `request/header` 变化时自动插入一条 `[model changed: ...]` notice（约 L160-180）。
- `Agent` API（`agent.ts` L168-262）：`followup(msg)` = `send(msg, 'next-turn', true)`；`steer` = next-step+wakeup；`inject` = next-step 不唤醒；`whenIdle()` 等待当前 driver `activityDone`；`wakeDriver()` 在 idle 时直接开启新 phase（running）。

### 路由时序（v1.01）

1. 新的合格人类输入到达 `step=1` 的 `pre-step`。`handlePreStep` 先清除本会话上一任务的动态路由记录，再调用评审模型；`publishRoute(sid, record, instruction)` 把结构化记录与模型专用指令写入 `state.reviews`，由 `ctx.systemPrompt.context({ name: ROUTE_CONTEXT_NAME, order: 130, interpolate: false })` 按会话返回。此时不向 `base.messages` 追加任何结论或指令。
2. L0、advice、评审失败、无可用目标模型，或 L1/L2 的目标模型与当前模型相同：直接沿用 `base` 的 `enter`。loop 随后刷新上下文，在**同一步**生成含路由段落的 `runtime-context` snapshot，模型与 Client 都从该快照读取本轮结果。
3. L1/L2 需要切换模型：`scheduleRedrive(...)` 后同步返回 `{ kind: 'reject' }`。本轮 blocked，不调用目标模型，不把 claimed 的人类消息写入 `user/message`，也不生成对话快照。
4. `run()` 在微任务中等待 `agent.whenIdle()` 和一个 `setTimeout(0)`，检查插件未 dispose、原 `payload.signal` 未中止，且 `state.reviews.get(sid).record.id === plan.recordId`（防止过期任务切走后来任务的模型）。通过后才构造保留 `content`/`source`、使用新 `randomUUID()` id 的重投消息，执行 `agent.model.select(...)`、`state.redrive.set(newId, { createdAt, recordId })` 与 `agent.followup(message)`。原轮次被中止时只撤回该记录对应的上下文；followup 前的失败会清掉本次重投映射与上下文。
5. 新 turn 的 `step=1` `pre-step` 命中 `state.redrive`：删除映射后直接返回 `base`，**不再评审、不清空刚发布的上下文**。loop 刷新 `systemPrompt.context`，生成同一条路由记录的 `runtime-context` snapshot（持久化到会话历史并供模型读取）；Client 以稳定 record id 将同一张卡更新到首条快照的锚点。`payload.step >= 2` 的工具续步不评审。
6. 每个新的 fresh 人类输入先 `forgetRoute(session.id)`；若随后命中跳过规则或文本为空，provider 返回空文本，后续刷新撤回旧任务的路由卡与内部指令。配置热更新为 `enabled=false` 时，`handlePreStep` 与 provider 也会清除/撤回记录；重新启用不会复活已清掉的旧记录。重投轮与无 fresh 输入的步骤不会误清当前上下文。

切换模型只在 `target != current` 时发生，同模型直接进入下一步，不 reject、不 select。

### 消息形态（v1.01）

- Host 不调用 `session.append(...)` 手写消息，不给 `decision.messages` 塞 runtime-context；只更新 `systemPrompt.context` 的状态，由运行时生成 `user/message` surfaceOp=`append`、`source.kind='runtime-context'`、`source.form='snapshot'` 的快照。模型看到的内容由系统上下文负责；它不是 `role=user, source.kind=user` 的人工输入。
- `publishRoute` 的 section 文本以内部说明开头，随后是一行 `BA_COLLAB_ROUTE_V1 <JSON>`，再接仅模型需要执行的路由指令。记录含 `v/id/at/mode/status/level/reason/error/plan/selection/roleName/target/worker/same/switched/progressPath/showPlan`；`showPlan` 已按 `verbose` 处理，模型指令仍携带完整编排信息。
- 无记录或 provider 返回空文本时不留下旧路由指令；同文本在相邻步骤去重，只有 snapshot 的 sections 变化才追加新事件。Client 通过稳定 record id 合并同一张卡。

## 3. 评审调用

`ctx.llm.stream({ provider, model, system, messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }], maxTokens: 4096, signal, sessionId: agent.session.id })`，`signal = AbortSignal.any([agentSignal, AbortSignal.timeout(timeoutMs)])`，默认超时 45000ms。流式汇聚 `text-delta`；`finish` chunk 的 `reason.kind` 非 `stop` / `tool-calls` / `max-tokens` 视为失败（`aborted` 时区分「评审被中止」与「评审超时（Nms）」）。`maxTokens` 截断导致 JSON 不完整时走解析兜底或失败放行。

> **预算调整记录**：v1.0.0 首次实现使用 `maxTokens: 800`、超时 15000ms。实机首次触发时评审模型（自动识别的 Pro 级推理模型）未产出任何正文 `text-delta`，插件按 fail-open 提示「评审未完成 · 原因：评审模型未返回文本」。推理模型的思考过程与正文共享输出预算，800 token 会被思考耗尽，因此后续将 `maxTokens` 调整为 4096、默认超时调整为 45000ms，并在无文本错误中附带 `finish` 与 `outputTokens` 便于诊断。若所选评审模型思考链很长，请在设置页调高「评审超时」或手动指定更快的评审模型。

`parseVerdict`：去 ```json 代码块 → 取首 `{` 到末 `}` → `JSON.parse`；失败时用 `"(level)":"L1"` 正则兜底并提取 reason；`level` 必须 ∈ `{L0, L1, L2}`；`plan` 最多 6 条，规范化为 `{ role, task, needs }`（容忍中文键名 角色/任务/依赖/说明 与纯字符串条目）。

评审系统提示明确规定 L0/L1/L2 定义与严格 JSON 输出格式，要求 L2 给出 2~5 条具体分工。

失败策略（fail-open）：任何异常/超时/无文本 → 不切换、不 reject，沿用当前模型直接进入本轮；发布 `status: 'failed'` 的路由记录，由结果卡显示「评审未完成」及原因与保守策略说明。

## 4. 结果卡与模型上下文（v1.01）

Host 不再生成面向用户的 notice 文案，`formatL0Notice` / `formatRouteNotice` / `formatAdviceNotice` 等旧函数已移除。`publishRoute` 生成的动态上下文含内部标题、`BA_COLLAB_ROUTE_V1 <JSON>` 与模型专用指令，不直接显示给用户。Client 的 `parseReviewRecord` 校验记录，`reviewPresentation` / `ReviewResultCard` 组织只读展示：

- **L0**：徽标「L0 · 无需协作」，标题「无需多 Agent：沿用当前模型」，显示当前模型；若评审理由非空则显示「评审理由：…」。
- **L1**：徽标「L1 · 单干」，标题「不启用多 Agent：由工作模型单干」，显示执行模型与角色、切换来源/目标或「与当前模型相同，沿用当前模型」，并显示理由。
- **L2**：徽标「L2 · 多 Agent 协作」，标题「启用多 Agent 协作」，显示编排模型与切换状态、理由、`showPlan=true` 时的「建议分工」（最多 6 项：角色、任务、依赖/说明）、子 Agent 建议工作模型与共享进度文件路径。
- **advice**：徽标带「仅建议」，显示建议等级、建议角色模型（标记未切换/相同）、理由与可选分工，注明未切换、未注入执行指令；L0 advice 只显示无需协作建议。
- **fail-open / 无目标模型**：danger 样式。「评审未完成：沿用当前模型」固定说明 fail-open 并附加 `r.error` 原因；无目标时说明建议等级、目标角色不可用、当前模型沿用。原始路由指令不会作为用户可见卡片正文出现。
- **只读与安全边界**：`client.js` 的卡片只展示通过 `__test` 暴露的纯函数解析出的字段与文本，不使用 `dangerouslySetInnerHTML`，无发送、切换模型、编辑或启动子 Agent 的交互入口；仅使用主题 token/内联样式，无外部值导入。

L1 执行指令要求：直接独立完成、不要调用 subagent / subagent_fork、保持精简。L2 编排指令要求：参考结论与分工建议；先读共享进度文件；使用 `subagent` 工具分派（可并行时并行、避免 `subagent_fork`）；**若支持 model/provider 参数则统一使用工作模型 provider/model**；任务描述自包含并附共享进度规则；最多并行 `maxSubagents` 个；收尾核对进度与产物索引并交付；声明该提示为插件注入，非用户原文。

## 5. 共享进度文件

- 路径：`progressFile` 相对 `agent.session.header.cwd` 解析（或绝对路径）。
- L2 准备阶段调用 `ensureProgressFile` 一次（已存在则不覆盖）。
- 初始内容含：标题、约定说明、会话 ID、创建时间、主编排模型、建议工作模型、任务摘要、「一、分工表」（由评审 plan 渲染）、「二、产物索引」、「三、进度区（追加记录）」。
- `autoLog=true` 时：`subagent/start` 追加 `### [subagent/start] 子Agent <shortId>`、runId、provider、local、开始时间；`subagent/end` 追加 `### [subagent/end] 子Agent <shortId>`、结束状态（`stopReason`）、provider、结束时间、摘要（从 `lastAssistantMessage` 文本块或 `lastAssistantText` 提取，截断 220 字）。
- 父会话 cwd 解析：`ctx.agents.get(parentSessionId)?.session?.header?.cwd`，查不到时回退 `state.cwdBySession`（pre-step 与 subagent/start 时记录 parentSessionId/子 id → cwd）。
- 所有 fs 操作 try/catch；写入失败不影响主流程。

## 6. 设置页（client.js）

- 模块级：`exports.inject = ['slots', 'configForms', 'remote', 'remote.models', 'remote.workspaceFiles', 'sidebarRightTabs', 'uiConversation']`（`uiConversation` 用于 v1.01 的评审结果卡，见 §13.2）。
- `apply(ctx)`：`form = ctx.configForms.get('dsh-Better-Agents-Collaboration')`；face 注入 `{ hooks: { configForm: form }, pluginCtx: ctx, saveChanges }`；`ctx.effect(() => ctx.configForms.whileServed([NS], () => ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: 'dsh-Better-Agents-Collaboration', order: 90, label: () => '多Agent协作增强', inject: face }, SettingsSection))))`。`apply` 还注册评审结果卡与分工面板，分别在 §13.2 与 §10 说明。
- 组件：`props.useConfigForm(v => v)` 得到快照（`status` / `value` / `writable`）；内部 `draft` 与基线 `toDraft(snapshot.value)` 做差异比较，只提交变更字段；`saveChanges(patch)` 顺序调用 `form.set(key, value)`，返回 `false` 视为字段被拒并抛错汇总（成功 `{ok:true}`；失败 `{ok:false,error,saved,field}`，错误信息会说明「已保存 N 项；字段 X 未被接受…，后续字段未提交」）。
- 模型下拉：`remote.models.catalog()`；`resolveModelsApi()` 兼容 `ctx.remote.models` 与 `ctx['remote.models']` 两种挂载；响应兼容 `{ok,value:{groups}}` 与直接 `{groups}`；`value` 采用 `provider + ' :: ' + model` 编码；空串 = 自动识别（推荐）；当前值不在目录时保留一个「当前配置（不在目录中）」选项。目录加载失败只降级为提示，不影响保存自动识别。
- 校验：并行上限 1~12 整数；超时 2000~120000ms；最小字数 0~500。
- 样式全部内联 + DSH 主题变量 `--dsw-alias-*`（跟随深浅色），不引入官方 primitives 依赖。高级选项折叠区可编辑 `skipPatterns`（提示：清空保存后 Host 使用默认规则；写 `(?!)` 可禁用跳过）。

## 7. 配置解析与自动识别

`rf(config, key, fallback)` 兼容 schemastery `Volatile` 的 `.get()` 读取与普通值。`resolveRoles(selection)` 用 `ctx.llm.listProviders()` + 逐个 `ctx.llm.listModels(pid)` 构造缓存 60s 的目录；`pickRoleModel` 打分：评审/编排优先 `deepseek-v4-pro`(130) > pro 类(110/80/75)，扣分 flash/mini/small/lite/haiku/nano/tiny；工作优先 flash(100/90) > mini/small/lite/haiku/air/nano(45)，扣分 pro/opus/max/reasoner/thinking。显式配置的 provider+model 两者都非空才使用；否则自动识别；识别不到时回退当前会话模型。

## 8. 安装与排障记录（2026-12-15，v1.0.0 历史实测）

- `plugin_manager install_bundle(target=<仓库目录>)` 会把 profile 的 `package.json` 写成 `"dsh-Better-Agents-Collaboration": "link:<仓库绝对路径>"`，并在 profile 的 `node_modules` 建立 Junction；同时加入 `dsh.profile.bundles`。
- **首装报错** `ERR_MODULE_NOT_FOUND: Cannot find package '@deepseek-ai/schemastery' imported from <仓库目录>\index.mjs`：Junction 的真实路径在工作区，Node 解析不会回到 profile 的 `node_modules`。解决：在仓库里执行 `pnpm install`（用 DSH 自带 pnpm + node；`@deepseek-ai/schemastery@3.20.0` 安装到仓库 `node_modules`，该目录已在 `.gitignore`），然后 `plugin_manager({action:'set_plugin', target:'include:dsh-Better-Agents-Collaboration', enabled:true})` → `application: "applied"`。
- 已安装后再次 `install_bundle` 会返回 `already-installed`；重载用 `set_plugin`。`target` 必须是精确 entryId `include:dsh-Better-Agents-Collaboration`（用包名会 `unknown-plugin`）。
- 验证：`plugin_manager list_plugins` 显示条目 `enabled:true, fiberPhase:"active"`；`cordis_inspect Config.listConfigs {entry:"include:dsh-Better-Agents-Collaboration"}` 返回 `status:"schema"`，15 个字段全部带 `x-cordis.volatile` 与预期默认值。
- 日志：插件调试输出走 `console.log('[dsh-Better-Agents-Collaboration]', ...)`（宿主 stdout）；`%USERPROFILE%\.dsh\logs` 下未发现落盘日志文件。

## 9. v1.0.0 历史自测（临时脚本，交付前已删除）

### Host 逻辑（`_test_boost.mjs`，假 ctx/agent/llm，24 项断言全过）

- T1 L1 不同模型：首轮 reject → 评审用 Pro → select Flash → followup 新 id 消息保留原文 → 重投轮 enter 且模型为 Flash，消息含原文+路由结论+L1 指令，2 条注入 notice 的 source.kind=better-agents-collaboration → 不生成进度文件。
- T2 L2 当前已是 Pro：直接 enter 不 select；结论含理由与分工建议；指令含 subagent/工作模型/并行上限；进度文件初始化且含分工表/产物索引/进度区；模拟 subagent/start、subagent/end 后进度文件追加记录与摘要。
- T3 L0：enter、模型不变、无 select/followup；结论 notice 文案正确；评审模型仍为 Pro。
- T4 advice：enter、不切换、不含编排指令、含「仅建议」。
- T5 评审抛错：enter 原模型 + 「评审未完成」notice 含错误信息。
- T6 enabled=false 完全透明（无 review 调用、无 notice）；minReviewChars 跳过短消息。
- T7 origin=subagent 不再评审。
- T8 代码块包裹 JSON 可解析；显式 workerProvider/workerModel 生效。

### 客户端（`_test_boost_client.mjs`，极简 React/Ctx 仿真，15 项断言全过）

- C1/C2 `__ModuleLoader__.load` 注册 id 正确、factory 只依赖 react、inject 含 4 个服务。
- C3-C5 whileServed→settings.section 注册、id/label 正确、face 提供 hooks.configForm/saveChanges/pluginCtx。
- C6-C11 首次渲染含标题/三档模型行/模式下拉；等待 catalog 后显示「可选模型 2 个」、共 4 个 select（模式 + 3 模型）、含自动识别与 Pro/Flash 选项、≥6 个输入控件。
- C12 saveChanges 逐字段调用 form.set（enabled/workerProvider/workerModel）并返回 ok。
- C13 form.set 返回 false 时返回 ok:false 且报出字段名。
- C14 只读快照显示只读提示；C15 unavailable 快照显示不可用提示。

### v1.0.0 未完成项 / 环境限制

- 真实桌面端 UI 截图：`cua.getApp('DeepSeek Harness')` 两次请求各在 120s / 60s 超时（getState/listApps 正常）；未取得窗口句柄，设置页的真实浏览器渲染与点击保存未做实机点击验证。
- **实机触发记录（2026-12-15）**：插件激活后的下一条用户消息触发了 `agent/pre-step` 评审，对话中出现 `【多Agent协作增强 · 评审未完成】原因：评审模型未返回文本；已按保守策略沿用当前模型 … 继续执行` 的 notice，证明 Host hook、模型解析与 fail-open 路径在真实 DSH 中生效。随后按上文「预算调整记录」调整了 `maxTokens` 与超时。**其后真实会话完成了端到端复测**：一条验证请求被评审为 **L2**——`[model changed]` 提示从 `deepseek-account/deepseek-flash` 切换到 `deepseek-official/deepseek-v4-pro`，注入编排指令并初始化 `.agent-team/PROGRESS.md`，主编排随即派发 3 个子 Agent，进度文件自动出现 3 组 `subagent/start` / `subagent/end`（含状态与摘要）；随后一条「修复问题并保持版本 1.0」的请求被评审为 **L1**——从 Pro 切换为 Flash 并注入单干指令。会话级 `agent/pre-step` 重投、模型切换、编排注入、进度文件与自动日志均得到实机验证。
- `subagent` 工具是否接受 model/provider 参数依赖具体安装版本；插件只做提示词级指定，不直接调用 subagent 服务。

## 10. 右侧边栏「多Agent分工面板」

### 10.1 接入方式（内核依据）

- 右侧边栏标签由 `dsh-client-ui-sidebar-right` 的 `sidebarRightTabs` 服务管理：调用 `ctx.sidebarRightTabs.register(definition)` 注册一个标签页类型，返回 disposer；定义字段见 `tab-registry.ts`：`id`、`kind`、`priority`（`'extension' | 'builtin'`，扩展用默认 `'extension'`）、`title: () => string`、可选 `guide: [{ id, order?, title: () => string, description?: () => string }]`。`guide` 条目会出现在右侧边栏引导页（新建标签入口），每个条目是一个提供者的卡片。
- 标签正文注册到键控槽位 `sidebar.right.pane.tab`（`scope: 'session'`）：`ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: definition.id, inject: face }, BoardTab))`。该槽位由 `rightbar.session` 中的条目声明，以 `tab.kind` 对应的注册 `id` 分发；正文接收标准会话 props（`sessionId`、`useSessions`、`useSession`、`useProjection`、`useResource` 等）以及插件 `inject` 提供的额外 hooks。
- 参考实现：官方 `dsh-client-ui-subagent/src/client/sidebar-chat/index.tsx` 使用同一对 API；官方 `dsh-client-ui-sidebar-files` 的 `definition.tsx` 展示了带 `guide` 卡片的标准定义写法。

### 10.2 本插件的注册（`client.js`）

- 常量：`TAB_ID = 'dsh-Better-Agents-Collaboration'`、`TAB_KIND = 'betteragentscollaboration'`、`PROGRESS_FALLBACK = '.agent-team/PROGRESS.md'`、`PROGRESS_MAX_LINES = 400`、`PANEL_POLL_MS = 4000`。
- 本面板涉及的服务：`slots`、`configForms`、`remote`、`remote.models`、`remote.workspaceFiles`、`sidebarRightTabs`（模块完整 inject 列表另含 `uiConversation`，见 §6）。
- `apply(ctx)` 内与本面板相关的两段 `ctx.effect`：
  1. `ctx.sidebarRightTabs.register({ id: TAB_ID, kind: TAB_KIND, priority: 'extension', title: () => '多Agent分工面板', guide: [{ id: 'multi-agent-board', order: 40, title: () => '多Agent分工面板', description: () => '查看评审分工表、子 Agent 实时状态与共享进度' }] })`；
  2. `ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID, inject: boardFace }, BoardTab))`。
- `boardFace = () => ({ hooks: { configForm: form }, pluginCtx: ctx })`，其中 `form = ctx.configForms.get(SETTINGS_NS)`；面板组件通过 `props.useConfigForm(v => v)` 读取最新的 `progressFile`（热更新）。

### 10.3 数据源与解析

| 区域 | 来源 | 说明 |
|---|---|---|
| 元信息、评审分工表、产物索引、进度区 | `remote.workspaceFiles.read(sessionId, progressFile, { offset: 1, limit: 400 })` | 相对路径按当前会话工作目录解析；返回 `stat + { offset, text, lines, eof }`；`eof=false` 时显示“仅显示前 400 行”提示 |
| 子 Agent 实时状态 | `props.useSessions(s => s)` 中的 `projectionsBySession[id].values.subagentCatalog`（回退 `byId[id].projectionValues.subagentCatalog`） | 深度优先拍平（`seen` 防环、外部代理不递归、最多 4 层 `depth`），合并 `byId[id].running` 得到运行状态；`mode` 映射：`one-shot` 一次性、`continuable` 可续聊、`external` 外部 |
| 自动刷新 | `setInterval` 每 4000ms 静默重读进度文件 | 组件卸载或会话切换时清理；「刷新」按钮用 `setTick(n => n + 1)` 触发立即重读 |

解析函数（纯函数，挂于 `exports.__test` 便于离线自测）：

- `parseProgress(text)` → `{ meta, plan, artifacts, progress }`：按二级标题关键词（分工/产物/进度）分节；`meta` 从 `- 键：值` 列表提取；分工表列 `{ index, role, task, status }`；产物索引列 `{ name, path, role, status }`；过滤「待主 Agent 补充 / 待补充 / 待填写」占位行；兼容 CRLF。
- `parseTableRows(lines)` / `parseTableLine(line)`：跳过表头与分隔行，遇到非表格行停止。
- `flattenSubagents(state, rootId)`：返回 `{ id, label, mode, depth, running, external, known, createdAt }[]`。
- `describeMode(mode)`、`subStatusOf(sub)`、`toneOfStatus(raw)`、`fmtClock(ts)`、`shortLabel(text, max)`：展示辅助。
- `resolveFilesApi(pluginCtx)`：兼容 `ctx.remote.workspaceFiles` 与 `ctx['remote.workspaceFiles']` 两种挂载方式。

容错：读取返回 `ok:false` 且错误码/消息匹配 `ENOENT|not found|no such file|不存在` 时进入「尚未生成共享进度文件」空态；其他错误保留旧内容并显示错误横幅；同步抛错与 promise 拒绝都被捕获；`form` 快照未就绪时回退默认进度文件路径。

### 10.4 自测（临时脚本 `_test_boost_client2.mjs`，交付前已删除，12 项全过）

- 模块仅 `require('react')`；`apply` 注册 side tab 类型、guide 条目、tab body 与设置页。
- `parseProgress` 正常、占位行跳过、CRLF、空/乱文本容错、无表头表格行容错；`parseTableRows` 边界；状态与模式辅助函数。
- `flattenSubagents` 遍历嵌套目录、防环、标记 running/external；`resolveFilesApi` 两种挂载方式。
- `BoardTab`：就绪渲染分工表/产物/元信息/进度区；缺文件、通用错误、非 ok 返回、自定义 progressFile；子 Agent 实时状态渲染；手动刷新触发二次读取；空态渲染。

### 10.5 实机核验与限制

- `plugin_manager set_plugin({ target: 'include:dsh-Better-Agents-Collaboration', enabled: true })` 热重载成功（`application: "applied"`）。
- `cordis_inspect({ platform: 'client', provider: 'Slots', method: 'listSubTree', input: { root: 'sidebar.right.pane.tab' } })` 返回的 `selected.occupants` 包含 `{ registrant: 'Nv', key: 'dsh-Better-Agents-Collaboration', priority: 0, active: true }`，说明浏览器端正文槽位已注册并激活。
- 尚未完成：真实界面中打开右侧边栏并截图确认引导卡片、面板排版、点击刷新与实时状态刷新（本会话 CUA `getApp` 超时限制仍未解除）；因此面板的真实视觉与交互手感需要用户首次打开时确认。若未看到引导卡片，请先确认插件已重载（插件管理中对条目重新启用或重启 DSH Desktop）。

### 10.6 v1.3.1：分工状态语义与进度文件同步

- **背景问题**：打断后续接（尤其跨会话续接）时，`ensureProgressFile` 对已存在的 `PROGRESS.md` 直接返回（只初始化不更新），新会话的分工从未写入文件；面板读到的「会话 ID」仍是旧会话，`boardPlan` 不合并文件分工，所有行回落到「待分派」。同时进度文件内容从不变化，「刷新」按钮虽然每按一次都真实重读文件与用量投影，界面却毫无变化，造成「按钮没接线」的观感。
- **Host 侧同步（`index.mjs`）**：发布 L2 路由（新任务与续接恢复）时，若进度文件已存在且包含插件标记 `dsh-Better-Agents-Collaboration`，调用 `syncExistingProgressFile`：更新 meta（会话 ID / 主编排模型 / 建议子 Agent 工作模型 / 任务摘要），重建「一、分工表」表格；「会话 ID」相同视为同会话续接，按「角色 + 子任务」保留已写状态（如「已完成」），跨会话或无法判定则全部重建为「进行中」；产物索引与进度区保留；缺失的 meta 行插入到第一个二级标题前。新建文件的初始行状态由「⏳ 待开始」改为「进行中」。非插件创建的同名文件不做任何改动。
- **客户端状态映射（`client.js`）**：`boardPlan` 为来自当前路由分工的行打 `assigned: true`；`rowStatus` 依次判定：有子 Agent 证据 → 实时状态（运行中蓝 / 已完成绿 / 失败红）；文件中有真实进展（已完成 / 失败 / 阻塞等，`isPendingStatus` 排除「⏳ 待开始 / 待定 / 待分派 / 未开始」等占位词）→ 直接展示；已分派但无进展 → **蓝框蓝字「进行中」**（`tone: 'brand'`）；无法唯一关联的子 Agent 证据 → 灰字「未关联」；纯文件行无进展 → 灰字「待分派」。
- **刷新反馈**：面板新增 `idle → busy → done` 三态。初始读取与手动刷新期间按钮显示「刷新中…」并禁用；手动刷新读取结束后保证「刷新中…」可见至少 `REFRESH_MIN_BUSY_MS`（900ms），随后显示「刷新完毕」`REFRESH_DONE_MS`（1500ms）再恢复为「刷新」，避免快速读取时反馈一闪而过；读取成功、失败、文件缺失均走同一节奏。自动轮询与初始挂载不触发「刷新完毕」阶段，避免每 4 秒闪字。组件卸载或再次点击时清理未决计时器。

### 10.7 v1.3.3：刷新按钮卡死、「未开始」状态与用量自动补齐

- **背景问题**：v1.3.2 的三态刷新把挂载标志 `mounted` 放在 `[sessionId, progressFile, tick]` 依赖的读取 effect 清理函数里置 false；手动刷新触发 tick 变化即置 false 且无人复位，`finishRefresh` 的两个计时器全部 no-op，按钮永远停在「刷新中…」。同时分工行没有子 Agent 证据时模型列显示「模型未记录」而状态却显示蓝色「进行中」；任务结束后缺量（用量未上报）不再补读，模型与用量不自行落地。
- **刷新修复（`client.js`）**：`mounted` 改为 `unmounted`，由独立 `React.useEffect(() => () => { unmounted = true; clearRefreshTimers() }, [])` 在组件真正卸载时置位；读取 effect 的清理仅 `alive = false; clearInterval(timer)`。三态节奏不变（「刷新中…」≥900ms →「刷新完毕」1500ms → 恢复）。
- **状态映射**：`rowStatus` 无子 Agent 证据时，文件中的品牌色声明（进行中 / 运行中）不再直显；来自当前路由分工但尚无派发证据的行 → 「未开始」（`notStarted`，zh 未开始 / en Not started，中性灰），纯文件行 → 「待分派」。有子 Agent 证据仍按实时状态（运行中蓝 / 已完成绿 / 失败红）。
- **用量自动补齐**：投影补读 effect 在 `projected === undefined || missingIds.length`（仍有缺量）时按 `PANEL_POLL_MS` 持续重试 `refreshProjections`，补齐后自动停止轮询；手动刷新（tick>0）时该轮首补强制刷新全部子会话，之后只补缺量。

### 10.8 v1.3.4：刷新状态机重构（根治按钮卡死）

- **根因（10.7 修复后仍复现）**：v1.3.3 只修了挂载标志的置位时机，但「初始加载置忙碌态 + 收尾判断读取渲染闭包里的 phase」仍然存在——初始加载把按钮置为「刷新中…」后，读取回调闭包里的 `phase` 还是旧渲染的 `'idle'`，`finishRefresh` 提前返回，忙碌态永不收尾；按钮被禁用（点击、右键均无反应），且每次挂载/重启 DSH 都重复同一序列，所以重启后依然卡在「刷新中…」。
- **修复（`client.js`）**：三态逻辑抽为顶层纯状态机 `createRefreshMachine(setPhase, opts)`（离线可测）：
  - `box.current` 是权威状态镜像，与 React 状态同步；跨渲染闭包一律读 box，不再读渲染期 phase；
  - `start()` 只在 idle/done → busy（防重入），**忙碌态只由手动点击进入**——初始加载与自动轮询不再置 busy，从源头消除「挂载即卡死」路径；
  - `finish()` 无手动起点时无条件回落 idle（任何误置 busy 都能自愈）；有手动起点时保证「刷新中…」≥900ms →「刷新完毕」1500ms → 恢复；
  - `dispose()` 清空未决计时器，卸载后状态不再变化。
- **回归**：新增状态机测试（全链路 / 防重入 / 自愈回落 / dispose 停止），46 项全部通过。

### 10.9 v1.3.5：L2 编排指令强制实际派发（2026-12-16）

- **背景**：用户实测反馈——L2 生成评审分工表后，主 Agent 独自完成全部角色任务、从不调用 `subagent`，分工表模型列显示「模型未记录」、用量未上报，多 Agent 协作名存实亡。
- **根因**：L2 编排指令第 3/5 条存在「若支持则指定模型」「简单子任务可以自己直接完成」等非强制措辞，主 Agent 可以合法地全部代做。
- **修复（`index.mjs` buildInstruction，采纳本轮 [分工1] 审查员的全部建议）**：第 3 条改为无条件强制——「必须使用 subagent 工具实际分派子 Agent，分工表中的每一项角色任务都对应一个子 Agent…禁止主 Agent 代做任何分工表中的角色任务…每个子 Agent 都必须指定工作模型…若工具调用因不接受这两个参数而失败，去掉参数重试一次后继续派发，不得因此改为主 Agent 自己执行。统一使用 subagent 工具，不要使用 subagent_fork」；第 1 条与 695 行堵住侧门——分工可微调（合并、细分、新增）但「任何调整都必须先同步更新共享进度文件中的『分工表』，随后按表中序号分派，不得先派发后补表」；第 5 条只保留「汇总整合与共享进度文件维护两项纯主编排职责」；另新增 worker 兜底 `const wm = worker && worker.provider && worker.model ? worker : target`（消除 `resolveRole` 返回 null 时注入 `provider=-，model=-` 占位值的缺陷）。
- **配套语义（v1.3.3 已落地）**：分工行无派发证据时显示「未开始」（中性灰）而非「进行中」——若主 Agent 未派发，面板直接呈现空转事实，不再虚标进度。
- **回归**：新增 L2 指令强制派发断言（46 项全部通过）；本轮由主编排真实派发 3 个子 Agent（指令强化审查员 / 回归测试员 / 面板联调走查员）复核修复。

### 10.10 v1.3.6：事件契约适配、分工表数据源与子 Agent 模型路由（2026-12-16）

- **分工表数据源（`client.js` boardPlan）**：`plan = task ? (filePlan.length ? filePlan : task.plan) : filePlan`——同一会话且进度文件「一、分工表」非空时以文件为准（主编排改名/重排分工后仍能与派发的「[分工N] 角色名」关联）；跨会话 filePlan 为空，回落路由记录。
- **真实事件契约（`index.mjs`）**：实测内核 `subagent/start|end` 事件不含 label/name/description；「[分工N] 角色名」只存在于父会话 `subagentCatalog` 投影条目 `{id, createdAt, mode, label, name}` 的 `label`（由 subagent 工具 `label: args.description` 写入，见 `@deepseek-ai/dsh-tool-subagent/src/index.ts:350-357`）。新增 `roleInfoFromCatalog`（`ctx.get('sessions').get(parentSessionId)`，回退 `ctx.agents.get(...).session`；`getProjections(session, ['subagentCatalog'])` 同步返回，取 `values.subagentCatalog` 按 `entry.id === info.id` 匹配）与 `resolveRoleOf`（catalog 优先、旧字段扫描回退）。
- **结束状态**：`END_STATUS_MAP` 覆盖真实枚举 `completed/aborted/error/max-tokens/refusal` 与旧键名；`onSubStart`/`onSubEnd` 经 `updateTableRow` 按「[分工N]」行号或角色名定位行，仅替换状态列单元格（保留 CRLF 与其余内容），meta 会话 ID 不符、无插件标记或状态未变时不写。
- **模型路由（profile 补丁）**：`subagent-model-selection-settings.allowedModels` 由过期 provider id `ds4` 改为运行中注册的 `deepseek-official`（flash + pro）；根因是 `@deepseek-ai/dsh-llm-deepseek-api-key/src/index.ts:20` 的 `PROVIDER='deepseek-official'` 与旧配置不一致。修复后 subagent 工具接受 provider/model 参数，子 Agent 用 flash 工作模型，主会话保持 Pro。
- **面板精简**：移除「产物索引」「进度区」两张卡；信息卡在路由存在时也显示（原 `!task` 条件删除），并新增「会话」元信息行。
- **回归**：56 项全部通过；新增投影抛错/API 缺失/条目延迟 3 项健壮性测试，5 项旧用例改写为真实事件形状。

### 10.11 2026-12-16 修订（版本号维持 1.0.0）：侧边栏分工表只展示当前这一轮

- **现象**：上一轮 L2 结束后，同一会话开启新一轮（例如本轮路由为 L1 单干），侧边栏「评审分工表」仍显示上一轮 L2 的分工表与「已完成」状态；共享进度文件的 meta 卡（编排模型/任务摘要）也还是上一轮的。原因是面板按会话读共享进度文件 `.agent-team/PROGRESS.md`，上一轮 L2 留在文件里的分工表即便本轮不是 L2 也会被展示（`boardPlan` 在 `task` 存在时优先取文件分工表，`task` 为 L1 时 `task.plan` 为空仍回退文件；`task` 为空时更是直接显示文件分工表）。
- **修复（`client.js`）**：
  - `boardPlan` 增加回合门槛：只有当前任务投影 `task.status === 'ok'` 且 `task.plan` 非空（即本轮评审通过且确有分工计划，L2 自动模式）时才生成行；L0/L1、未评审、`failed`、`no-target`、仅建议（`advice`）或 `task` 为空一律返回空表，不再回退历史文件分工表。L2 新一轮仍以同会话文件分工表为准（保留主编排改名/重排后的行）。
  - 新增 `planEmptyNote(task)` 空态文案：未评审→「当前会话还没有进行评审，未进行评审分工。」；L1→「当前会话不需要使用多 Agent（L1 工作模型单干），未进行评审分工。」；L0 / failed / no-target / advice 各有对应说明。
  - 共享进度文件 meta 卡仅在当前回合有分工表（`plan.length > 0`）时展示；子 Agent 列表严格取本轮任务投影登记的 `childIds`（无任务投影时传空数组，不回退到会话历史目录）——与「子 Agent 实时状态」原本的按轮展示保持一致。
- **修复（`index.mjs` syncExistingProgressFile）**：保留已写状态的条件由「同会话」收紧为「同会话且 `info.resumed === true`」；`tryResumeRoute` 续接路径传入 `resumed: true`。同会话开启新一轮 L2（新路由记录）时，进度文件分工表按当前计划重建为「进行中」，不再把上一轮同名角色的「已完成」带入本轮；跨会话、无法判定同样重建。
- **验证**：`node --check client.js index.mjs` 通过；`node --test test/host.test.mjs test/client.test.mjs test/resume.test.mjs test/usage.test.mjs` 全部通过（新增 host 用例「同会话新一轮 L2 重置状态」与 client 用例「L1/L0/失败/目标不可用/仅建议不回显历史分工表」）。
- **版本**：项目未正式发布，按 2026-12-16 版本规则版本号维持 1.0.0，不升 1.0.1。

## 11. 验证后修复（2026-12-15，并入 v1.0.0 的历史记录）

第二轮独立审查（需求梳理 + Host/客户端代码审查）后修复并回归：

- 临时回归脚本 `_test_boost_fix.mjs`（Host 8 项 + 客户端 11 项断言）全部通过，交付前已删除；`node --check` 通过。
- `buildRedriveMessage`（`index.mjs`）：新增 `contentBlocksOf()`，重投消息的 `content` 同时兼容标准块数组与纯字符串（字符串会被包装为 `[{type:'text',text}]`），避免未来内核改用字符串型 content 时正文丢失。
- 客户端 `inject` 增加 `remote.workspaceFiles`（与官方右侧边栏文件面板声明一致），保证打开分工面板前文件读取服务已就绪；`resolveFilesApi` 双挂载兼容与不可用错误横幅保留作为降级路径。
- `saveChanges`（`client.js`）：逐字段 `form.set` 中途被拒时，错误信息改为「已保存 N 项；字段 X 未被接受…，后续字段未提交，请检查后重试」，并在返回值附 `saved` / `field`，不再让用户误以为一项都没保存。
- 文档修正：§6 的 inject 列表补全、§9 实机记录补上 L1/L2 端到端结果、§10 去掉版本标注。
- 保留为设计行为：`debug()` 仍输出到宿主 stdout（不受 `verbose` 控制，`verbose` 仅控制对话结论中的 L2 分工建议详略）；重投取消判定继续使用本轮 `payload.signal`——2026-12-15 实机 L2 与 L1 切换均成功，未发现误取消。

## 12. 后续（可选项）

- 统计卡（评审次数、L0/L1/L2 分布、最近路由记录）——需要持久化少量统计状态（建议存 profile storage 或工作区 `.agent-team/`）。
- 真实 UI 走查后微调配色与文案；评估在面板中支持点击子 Agent 跳转其会话。

## 13. v1.01：独立评审结果卡与动态路由上下文（2026-12-15）

### 13.1 需求与 Host 设计

v1.0.0 把路由结论/执行指令作为两条 `role=user, source.kind=better-agents-collaboration` 的 notice 消息放进对话。内容能看到，但会作为用户发言打断会话，且 L0/L1 没有统一的结果卡。v1.01 的目标是：评审后向用户展示「是否选择多 Agent、理由、执行模型、L2 建议分工」，同时把模型专用指令保留在模型上下文而不当成用户消息。

- **状态**：`state.reviews` 按 `session.id` 保存 `{ modelText, record }`；`state.redrive` 仅保存 `newId -> { createdAt, recordId }`，不再携带 notice/instruction/carry。`publishRoute(sid, record, instruction)` 生成模型文本并记住记录，无 message id、无 `role`。
- **动态上下文**：`ctx.systemPrompt.context({ name: 'better-agents-collaboration:route', order: 130, interpolate: false, text })`。record 含 `v:1, id, at, mode, status, level, reason, error, plan, selection, roleName, target, worker, same, switched, progressPath, showPlan`。其中 section 以 `BA_COLLAB_ROUTE_V1 <JSON>` 编码结构化记录，随后是内部执行指令。模型读取的是完整动态上下文；用户卡片只取校验后的字段。
- **不追加用户消息**：`publishRoute` 后 L0/advice/failed/no-target/同模型 enter 都直接返回原 `base`，`base.messages` 不变；不同模型仍按 §2 的 reject → idle → select → followup 重投，但重投轮只返回 `base`。不手造 runtime-context 消息，也不以 `session.append` 写历史。运行时在 `pre-step` 后刷新上下文，将段落发成 `runtime-context` snapshot（`user/message` surfaceOp=`append`、`source.form='snapshot'`）。
- **同一步展示**：enter 情况在同一步生成快照；切换模型时第一次 reject 不入历史，重投后的新 step=1 生成快照。重投按 `state.redrive` 的 id 命中，只删映射不再评审，避免重复评审与重复卡片。
- **判定与发布顺序**：先按跳过条件过滤；L0/advice/failed/no-target/同模型 L1/L2 都在评审或解析后产生对应记录。`verbose` 只影响记录里的 `showPlan`（进而影响 Client 是否显示 L2 建议分工），不影响模型编排指令里的分工内容。
- **撤回与隔离**：每个新的 fresh 人类输入在 `forgetRoute(session.id)` 后再决定是否跳过，因此「继续/好的」等短消息或空文本会撤回上一任务的路由卡和内部指令；`enabled=false` 时 `handlePreStep` 对所有带 `session.id` 的入口执行撤回，provider 同时 `state.reviews.clear()` 并返回空文本，重启用不复活旧记录。`enabled=false`、子 Agent、工具续步、非 fresh 输入均不调用评审。重投等待期间若原 `payload.signal.aborted` 或当前 reviews 的 record id 已变化，会取消切模型/重投并只清理对应记录。
- **边界**：路由状态在 Host 进程内存中；已生成的评审卡与 runtime-context snapshot 随会话事件持久化。v1.0.0 遗留的旧 notice/指令仍是历史消息，不回溯转换或删除。

### 13.2 Client 只读结果卡

- **inject 与注册**：`client.js` 的 `exports.inject` 新增 `uiConversation`。`apply` 以 `ctx.effect` 调用 `ctx.uiConversation.events.register(reviewConversationDefinition)`，并用 `ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({ name: 'conversation.chat.node', key: REVIEW_KIND }, ReviewResultCard))` 注册渲染器。已有设置页、侧边栏注册保留；卸载时 dispose。
- **快照识别**：`reviewSnapshotFromEvent(event)` 只接受 `type==='user/message'`、`surfaceOp==='append'`、`source.kind==='runtime-context'`、`source.form==='snapshot'` 且 `sections` 为数组的事件。它寻找名称为 `better-agents-collaboration:route` 的 section，`parseReviewRecord` 校验版本 1、id、status 与必要 level 等。其余非空 section 一并保留为 `residual`（名称截 160 字符、正文截 30000 字符），避免独占渲染导致同一快照的其他运行时上下文消失。
- **解析容错**：非法 JSON/版本/必填字段、缺记录的 section 被忽略（不注册卡片）；展示用字符串有上限截断。`plan` 先跳过 null/非对象等损坏项再取至多 6 项，坏项不会挤掉后续有效分工；`showPlan` 控制是否显示分工。
- **会话事件与稳定 id**：`reviewConversationDefinition = { kind: REVIEW_KIND, target: 'chat', match, start, update, buildViewNode }`。`match` 为含有效记录的 snapshot 返回 `{ id: REVIEW_ID_PREFIX + record.id, role: 'start', exclusive: true }`；同 record id 的后续快照经 `update` 刷新记录、残余上下文与序号，沿用首条锚点；`buildViewNode` 产出 `kind: REVIEW_KIND, visibility: 'visible'` 的 chat 节点。`exclusive` 让该记录不再由通用 `context` 行重复显示原始内部指令；非本插件的普通 chat 事件不受影响。
- **视觉与内容**：`ReviewResultCard` 为只读、纯展示的内联样式卡片（见 `client.js` 约 L766–878），使用 `--dsw-alias-*` 主题 token 并带 fallback。显示徽标、标题、实际/建议模型、切换状态、评审理由；L2 按 `showPlan` 展示建议分工（角色/任务/依赖说明），并显示建议工作模型与共享进度文件路径。失败卡标「评审未完成」并固定说明 fail-open 与原因；advice 显示仅建议且未切换；无目标模型有单独 danger 状态。普通/失败卡的正文都不含原始执行指令；残余上下文若有则由 `<details>` 折叠呈现。
- **只读边界**：卡片没有发送消息、改模型、编辑或派发子 Agent 的按钮/回调，不使用 `dangerouslySetInnerHTML`，不依赖外部 client 包（仅 `react`）；结果来自事件解析的纯文本字段。

### 13.3 自动回归与实机核验（2026-12-15）

- **测试命令**：在仓库运行 `npm test`（等价于 `node --test test/host.test.mjs test/client.test.mjs`），结果 **18 tests / 18 pass / 0 fail / 0 cancelled**；`node --check index.mjs client.js test/host.test.mjs test/client.test.mjs` 全部通过（exit 0）。测试源码随仓库交付，使用假 ctx/agent/llm 与极简 React/slot 仿真，不访问真实会话或网络。
- **Host（11 项）**：注册动态运行时上下文（不依赖 required、不手造消息）；L0 保持原消息数组且重复 id 不重评；被跳过的 fresh 消息撤回旧任务上下文、下一条合格消息重建；L1 reject→idle→select→followup 且重投不重复评审、不清空新上下文；L2 初始化进度文件、携带 worker/可展示分工并向模型发布编排指令；`verbose=false` 仅隐藏卡上分工，模型指令与记录仍完整；advice 不切换、不建进度文件、不注入执行指令；评审无文本/非法输出 fail-open 并写错误原因；过期路由不切模型、原 signal 中止会撤上下文并取消重投；子 Agent/后续 step/非人工上下文/停用入口隔离；停用撤回已发布的路由与指令、重启用不复活。
- **Client（7 项）**：解析及截断展示字段、拒绝损坏或不完整记录；只匹配 append 的 runtime-context snapshot 并收集残余 sections；exclusive 会话定义按 stable id 复用首条锚点；L0/L1/L2、仅建议、失败与目标不可用的展示模型；结果卡内容/折叠残余上下文/无交互写入口；`showPlan=false` 隐藏分工、失败卡带 fallback 原因且不泄漏原始路由指令；`apply` 注册 uiConversation 事件定义与 chat node 渲染器并在 dispose 时清理。
- **真实宿主重载**：最终版本先在安装的 DSH 会话里调用 `plugin_manager set_plugin enabled:true`，得到 `application: applied, changed:false`（条目已启用，属于 no-op，不能据此声称代码已重载）；随后执行 `enabled:false` → `enabled:true`，两次均返回 `application: applied, changed:true` 强制重载。遍历 `list_plugins` 得到该条 `enabled: true, fiberPhase: active`。本轮没有改 profile 配置或用脚本伪造历史事件。
- **未完成的验证**：真实桌面窗口的视觉/交互走查未完成。CUA `getCapabilities`（Windows，sessionLocked=false）与 `getState/listApps` 可用，但 `getApp` 两次等待超时（120s/60s）未取得窗口句柄，未取得截图或进行点击检查；调用返回的 401 也未通过寻找 token 等方式绕过。没有把客户端离线仿真或 Host 热重载写成真实 UI 走查。重启/重载前的既有会话仍保留旧版本已写入的历史 notice；新数据需等新任务入口触发评审并生成新快照后才会出现新卡。

### 13.4 版本与文件

- `package.json` 升级为 `1.01`，新增 `scripts.test`，发布文件包含 `test/`；`pnpm-lock.yaml` 不需要因 scripts 变更重写。
- 代码改动位于 `index.mjs`、`client.js`；回归测试位于 `test/host.test.mjs`、`test/client.test.mjs`；改进说明与版本记录位于 `README.md`、`CHANGELOG.md`、`docs/DETAIL.md` 及 `locale/zh.json`、`locale/en.json`。
- v1.0.0 历史内容（§8–§11 中的旧 notice、24/15/12 项临时断言与配置记录）保留作归档，不是 v1.01 的验证结果。

## 14. v1.2.0：断点续接与历史感知评审（2026-12-16）

### 14.1 需求

会话因余额不足、断网等原因中断后，用户重新进入并发送「继续任务」：旧版只看到一条孤立短消息，命中跳过规则或评审为 L0，中断前的 L2 子 Agent 分工与进度全部失效。期望：纯续接指令命中且存在可恢复路由时，直接恢复中断前的等级与分工；与任务无关的新消息（如「你好」）仍按新任务评审；非续接消息评审时携带最近历史与上一轮路由记录，避免把续接语义误判为 L0。

### 14.2 设计

- **三层恢复来源**（按 `at` 取最新）：内存 `state.reviews`（同一 DSH 进程）→ `.agent-team/route-state.json`（跨 DSH 重启；与 `progressFile` 同目录、按 `sessionId` 归属，仅 `mode!=='advice'` 且 L1/L2、`status='ok'` 的路由随发布落盘）→ `session.deriveMessages()` 历史扫描兜底（按行找 `BA_COLLAB_ROUTE_V1` 前缀的评审记录段，个别运行时若不把路由上下文写入会话消息则此层自然缺失，属可接受降级）。新增配置 `resumeRoute`（默认 true）与 `reviewHistoryTurns`（默认 6，0~20）。
- **handlePreStep 新顺序**：取 text → 空/停用 → `shouldSkip` 预判 → `isPureResumeText` 预判 → `capturePreviousRoute`（仅当续接候选或需评审时）→ `forgetRoute` → 续接快速路径（`tryResumeRoute`，null 则落到常规评审）→ 跳过返回 → 常规评审（`buildReviewerHistory` 附历史）。
- **tryResumeRoute**：重新 `resolveRoles`；advice 模式发布仅建议的 resumed 记录（不切换、不建进度文件）；auto 模式复用原 `plan` 与 `progressPath`（`ensureProgressFile` 不覆盖已有文件）、`buildInstruction` 重建执行指令、记录加 `resumed/from/prevReason`；目标角色模型与当前模型相同直接恢复，不同则沿用 §2 的「reject → whenIdle → model.select → followup」重投时序。
- **历史感知评审**：`reviewerSystemPrompt` 新增「续接与历史规则」；`reviewerUserPrompt` 附 `buildReviewerHistory` 输出——尾部最多 `reviewHistoryTurns` 轮 user/assistant 消息（单条截 300 字符）、上一轮路由记录块（等级/理由/分工/进度文件）、末条为 user 且无助手回复时标注「上一轮可能因中断未完成」。
- **纯续接判定**（`lib/resume.js`，无 DSH 依赖）：`^(词表)(吧|啊|呀)?[标点空白]*$`（i），词表约 40 个「继续/接着/接续/continue…」变体；词尾出现新内容即不命中（「继续帮我写一个爬虫」走常规评审）。

### 14.3 验证（2026-12-16）

- `node --test --test-isolation=none test/host.test.mjs test/client.test.mjs test/resume.test.mjs` → **33 pass / 0 fail**（Host 19、Client 7、resume 纯函数 7）；`node --check index.mjs client.js lib/resume.js` 通过。
- 用例覆盖：同模型续接（不重评、写 route-state.json）；需切模型的续接（reject-重投时序、过期 redrive 取消）；跨重启恢复（新实例从 route-state.json 读回、`calls.length===0`）；跳过消息撤回卡片后「继续」仍可续接；带历史评审提示（含会话历史、上一轮路由记录）；历史末尾缺助手回复的中断标注；`resumeRoute=false` 时「继续任务」走常规评审；「继续帮我写一个新的爬虫」不误走快速路径；Client 续接徽标（`L2 · 续接`/`L1 · 续接`）与 `from`/`prevReason` 截断。
- 沙箱注意：Windows 沙箱内 `node --test` 因子进程 spawn 触发 EPERM（命名管道边界），需 `--test-isolation=none`；沙箱外 `npm test` 正常。

## 15. v1.3.0：侧边栏模型与 Token 用量（2026-12-16）

### 15.1 需求与口径

用户希望在同一侧边栏面板看到：① 模型在评审与编排中各消耗了多少 Token（分列展示）；② 每个分工名称下方以小字显示该分工实际使用的模型；③ 分工完成后以小字显示其 Token 消耗。允许在「换算金额」与「万 Token」两种展示中选更省钱的方案——选用万 Token 格式：金额换算需要模型计费表与外部查询，万 Token 直接读 DSH 已上报的 usage，零额外开销、零网络请求。

统计口径（依据 `@deepseek-ai/dsh-llm/src/types.ts:174–196` 的 `TokenUsage`）：`inputTokens` 只含未缓存输入，缓存输入分列在 `cacheReadTokens` / `cacheWriteTokens`，`reasoningTokens` 不与输出重复计。总量优先采用渠道上报的 `totalTokens`，缺失时按「inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens」合计，仍缺则记为「未上报」。

### 15.2 Host：`lib/usage.js` 投影

- **投影定义**：`usageProjection = { key: 'betterAgentsUsage', stateVersion: 1, stateSchema, init, apply, wire: { viewSchema, summary: false, view } }`，注册在 `index.mjs` 的 `apply` 开头（`await ctx.sessionProjections.register(usageProjection)`，`inject` 增加 `'sessionProjections'`）。状态为纯 JSON，`apply` 同步且对无关事件返回同一引用；`wire.summary=false` 表示列表行不携带该键。
- **fold 规则**（均以 `event.seq` 为水印，`seq <= state.seq` 忽略，防重复投递与回退）：
  - 根会话：`user/message` + `surfaceOp='append'` + `source.kind='runtime-context'` + `form='snapshot'` 时扫描 section 名 `better-agents-collaboration:route` 的文本，按 `BA_COLLAB_ROUTE_V1 ` 前缀解析评审记录：新 `id` 开新任务（重置 models/childIds，restorable 旧任务存入 `previous`）；`resumed:true` 且 `from`/`level` 与 `previous` 匹配时沿用其 `review`、`models`、`childIds`（续接不重复计费）。不含路由 section 的完整快照置 `active=false`（无评审的空会话停账）。
  - 模型回复：`assistant/message` 按 `data.message.source.{provider,model}` 累计 `tokenTotal(data.usage)`；`total=null` 的回复计 `missing+1`。
  - 选择与子会话：`request/context` 记当前实际路由模型；`subagent/catalog` 在 L2 任务下收集 `childId`（去重）。
  - 子会话（`header.origin==='subagent'`）：init 即 `{kind:'agent'}`，只累计自身 `assistant/message`；`turn/end` 记 `end=reason.kind`（completed / error / aborted 等）。
  - `init(header, inheritedEventCount)`：子会话以 `inheritedEventCount` 为初始水印，fork 继承的前缀不重复计；历史回放不依赖 deprecated 的 `ownEvents()`。
- **评审用量入记录**：`callReviewer` 捕捉流内 `type==='usage'` 块，经 `tokenTotal` 得到 `review.total`；`reviewedRecord` 为常规评审（含 fail-open / L0 / advice / no-target）的记录追加 `review: { model: 评审角色模型, total }`。续接快速路径的 `makeRouteRecord` 不带 `review`，由投影从上一轮沿用。
- **编排命名约定**：L2 `buildInstruction` 的「建议分工」后追加一行——按表分派时 subagent 的 `description` 写成「[分工N] 角色名」（N 为表中序号，如 `[分工2] 测试员`），供侧栏把子会话用量关联到分工行；新增分工不加编号。

### 15.3 Client：面板接入

- **inject 与服务**：`client.js` 的 `inject` 增加 `'sessions'`、`'locale'`。`apply` 内若 `ctx.locale` 存在则注册 `USAGE_COPY`（`zh` / `en` 两份）并 `usageText = ctx.locale.bind(USAGE_NS)`；文案不依赖文案服务时回退 `defaultCopy`。
- **读取**：`BoardTab` 用 `props.useProjection('betterAgentsUsage')` 订阅父会话用量（Host 投影直接推送到 Client，无轮询）；`props.useSessions` 提供 `projectionsBySession[id].values['betterAgentsUsage']`（子 Agent）与 `state`（error / migration-required 时显示重试卡）。挂载、手动刷新、出现新子会话时通过 `props.pluginCtx.sessions.refreshProjections(id)` 补读缺失会话。
- **分工行**：`roleIndex` 严格匹配 `[分工N] 角色名`（或全量唯一匹配的 label/name/task），重名或无一返回 -1；`boardPlan` 以本轮任务 `plan` 为准（会话 ID 匹配时继承进度文件状态），无法关联的子 Agent 标「未关联，见下方子 Agent」不猜归属。行内小字：实际模型 + 累计用量（`formatTokens`：<10000 精确 Token，否则两位小数万 Token）；未启动分工显示「建议 + 工作模型」；无用量显示「用量未上报 / 等待上报」。
- **任务用量卡**：`taskUsageCard` 位于面板 header 之后、分工表之前：评审行（失败显示「评审失败」，续接显示「原评审」并沿用上一轮 `review`）→ 编排（L2 非仅建议）或主会话（L1/L0）标题 → `modelLines`（每个实际模型一行「模型 + 累计 Token + 未上报次数」，切换前的等待行「等待上报」）。`scope` 说明「按模型累计输入和输出，含缓存。编排不含子 Agent。」作为悬停提示。

### 15.4 验证与限制（2026-12-16）

- 离线回归：`node --test --test-isolation=none test/host.test.mjs test/client.test.mjs test/resume.test.mjs test/usage.test.mjs` → **40 pass / 0 fail**（Host 19、Client 7、resume 7、usage 7）；`node --check index.mjs client.js lib/resume.js lib/usage.js` 通过。
- 用例：`tokenTotal` 缓存分量与总量优先；根会话建任务/累计/同 seq 同 childId 去重；子会话独立累计与 `missing`；续接沿用 `previous` 的 review/models/childIds；新任务重置但保留 `previous`；无路由快照停账；旧 seq/负数不回退。
- 已知限制：v1.2.0 及更早任务没有 `review` 用量（显示「未上报」）；`assistant/attempt` 与流内 usage 不计入（与 DSH 事件口径一致）；子 Agent 显示依赖父会话 `subagentCatalog` 投影与子会话 `betterAgentsUsage` 投影，历史旧会话由投影按日志回放补齐；窄栏下模型名可换行，长名截断在组件层处理。

## 16. 子 Agent 模型路由配置（2026-12-16，[分工3] 模型分配修复员）

### 16.1 现象与根因

- **现象**：主 Agent 用 `subagent(provider=deepseek-official, model=deepseek-flash)` 派发子 Agent 报错 `child LLM route "deepseek-official/deepseek-flash" is not allowed by the current subagent model selection setting`；`list_subagent_models` 无参调用返回 `(no LLM providers)`；去掉参数后子 Agent 沿用父模型（deepseek-v4-pro），Token 消耗翻倍。
- **内核判断链**（DSH 0.3.0-rc.3，`@deepseek-ai/dsh-tool-subagent`，路径前缀 `…\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-tool-subagent\`）：
  - `src/model-selection-settings.ts:33-71`：Host 设置所有者 `SubagentModelSelectionConfig`（服务名 `subagent-model-selection-settings`，`Config` 三个字段全部 `.volatile()`，`enabled` 默认 `false`、`allowedModels` 默认 `[]`、`defaultModel` 默认省略）；`allowedRoutes()` 每次调用实时采样——`enabled=false` 直接返回 `undefined`，开启但列表为空/格式错/重复抛 `INVALID_MODEL_SELECTION_SETTINGS`（:52-60）。
  - `src/index.ts:298-300`：委派工具在 `modelSelection: true` 且携带显式路由字段时才读 `ctx.get('subagentModelSelection')?.allowedRoutes()`。
  - `src/model-selection.ts:126-175`：`requestedAgentOptions` / `assertAllowedModelSelection`——设置关闭（`policy === undefined`）时显式选择仅允许父 Agent 当前路由，报错附加 `; while subagent model selection is disabled, explicit selection is limited to the parent route`；设置开启时要求 `provider`+`model` 精确落在 `allowedRoutes()` 内，否则抛 `MODEL_ROUTE_NOT_ALLOWED`（报错文案出处 `:170-174`，附 `ROUTE_DISCOVERY_HINT`，定义在 `:110`）。
  - `src/list-models.ts:64-69`：无参发现取 `llm.listProviders()` 与策略路由的交集，交集为空返回 `(no LLM providers)`；`list-models.ts:74/87` 提供者/路由级同文案报错。
- **根因**：`$DSH_HOME\profiles\desktop\cordis.patch.yml`（旧 430-440 行）的 `subagent-model-selection-settings` 行虽已 `enabled: true`，但 `allowedModels` 的 provider 是过期 id `ds4`；运行中 DeepSeek API 渠道注册的 provider id 是 `deepseek-official`（`@deepseek-ai\dsh-llm-deepseek-api-key\src\index.ts:20` `const PROVIDER = 'deepseek-official'`，经 `registerConfigurableProviders` 注册），且注册模型为 `deepseek-flash` / `deepseek-v4-pro`（profile 同文件 llm-deepseek 条目 `models`）。策略路由与注册提供方无交集 → 上述两个症状同时出现。

### 16.2 修复与生效方式

- **A（已落地）**：修改 profile 组成行——provider 由 `ds4` 改为 `deepseek-official`，模型对齐为 `deepseek-v4-pro` 与 `deepseek-flash`；`enabled: true` 不变，未加 `defaultModel`（缺省仍继承父路由）。改前已备份为 `cordis.patch.yml.bak-subagent-model-fix-20261216`。**编辑 profile 组成行需重启 DSH Desktop 生效**（组成在启动时加载）。
- **B（UI 等价路径，立即生效）**：`设置 → 子智能体 → 模型选择`——打开「允许 Agent 为子智能体选择模型」，在「Agent 可选择的模型」勾选 `deepseek-official` 的 `deepseek-v4-pro` 与 `deepseek-flash`，保存。UI 通过 revision 守卫的设置文档写入（`@deepseek-ai\dsh-client-ui-settings-subagent\src\client\subagent-model-selection-card-controller.ts`，命名空间 `subagent-model-selection-settings`，`save()` 里 `scope.mutate`），覆盖组成默认（服务 Config 注释「inherited when the user document does not override it」），修改立即对所有会话生效，无需重启。
- **C（附加建议，未实现）**：插件可在 L2 激活时校验 `workerProvider` / `workerModel` 是否落在 `ctx.get('subagentModelSelection')?.allowedRoutes()` 内，不在则把「先用 `list_subagent_models` 确认可用路由，不可用则去掉 provider/model 参数派发」写进结果卡提示；或在 `buildInstruction` 的 L2 指令里按路由可用性措辞。当前 DSH 报错信息本身已足够定位，故仅作建议。

### 16.3 对本插件的含义与验证

- L2 编排指令（`index.mjs:826`）要求主 Agent 以 `workerProvider` / `workerModel`（profile 现配置 `deepseek-official` / `deepseek-flash`）显式派发；Host 设置开启且列表包含这两个值后，子 Agent 才真正使用轻量工作模型，Token 消耗回到预期。
- 验证方式（重启 DSH Desktop 后）：主会话调用 `list_subagent_models` 应列出 `deepseek-official — DeepSeek API`；`list_subagent_models(provider=deepseek-official)` 应列出 `deepseek-v4-pro` 与 `deepseek-flash`；L2 派发不再报 `MODEL_ROUTE_NOT_ALLOWED`。
- 约束备忘：`allowedModels` 的 provider id 必须与运行中注册的渠道 id 精确一致；渠道 id 变更（如 `ds4` → `deepseek-official`）后此设置会静默失效，表现为上述两个症状而非配置报错。

## 17. v1.0.2：进度区滑动保留、独立实验记录与设置页开关/处数计数（2026-12-21）

### 17.1 版本与范围

- 本轮把 2026-12-21 批准的三项修改落到插件工作副本并纳入 1.0.2 发布；发布前草稿版本已统一回拨为 **1.0.2**（三段号；增量功能与交互修复，无架构改动），早期草稿的错误标号不再使用。本次文档回拨未修改真实配置，也未提交、打 tag、推送或重载；这些发布操作由后续发布分工执行。
- 实现与测试由实施/复核分工完成；文档登记同步 README、CHANGELOG、`package.json` 与本文件。新增测试均在既有 `test/host.test.mjs`、`test/client.test.mjs` 中，没有新增依赖或锁文件变更。

### 17.2 进度区滑动保留（约定，不是插件自动截断）

- `ensureProgressFile`（`index.mjs:630-658`）在新建进度模板中写入滑动保留提示；`buildInstruction`（`:1251-1312`）把规则放入真实注入的 L2 指令。L2 提示词约定：进度区任一时刻只保留仍在运行的子 Agent 的 `[subagent/start]` 加最近一条终态（`[subagent/end]` 或 lead 最新一条【最新进展】快照）；运行中的 start 永不删除。
- 只有 lead 执行清理：先用精确 `edit` 写入新记录/快照并读回确认，再对当前正文中唯一、连续、逐字一致的字面片段清理旧条目；只清进度区的 `###` 条目，不改进度文件头部、说明、元信息、分工表、产物索引或插件归档标记。确需留档时由 lead 委派子 Agent 写入同会话 `archive/` 并核对，lead 自身不读写 `archive/`（L2 闸门硬拒）。
- 子 Agent 任务描述要求只回报、不清理、不写长报告；需要里程碑用短模板 `### 【最新进展】<角色>`（时间、状态、摘要 ≤300 字符、证据、可选下一步），最终回复 ≤220 字符；插件 `onSubEnd` 自动追加的 `[subagent/end]` 摘要仍截 220 字符。lead 快照含带时区的 ISO 8601 时间、状态、≤300 字摘要、证据路径。
- 未改 `compactProgressFile` / 阈值归档行为与 `progressMaxChars`（60000）/ `progressMaxEntries`（24）默认值；已有 `PROGRESS.md` 不会被插件自动清理。该约定是否被真实模型稳定执行需端到端验收。

### 17.3 独立实验记录与白名单/硬拒绝边界

- **配置与路径**：`Config`（`index.mjs:49-72`）共 21 个 `.volatile()` 字段，新增 `experimentRecord: z.boolean().default(false)`（`:61`）；固定相对路径 `EXPERIMENT_LOG_REL='.agent-team/EXPERIMENT-LOG.md'`（`:43`），按工作区 cwd 解析、不含 sessionId，无设置项路径输入。
- **生命周期**：`ensureExperimentLogFile`（`:669-695`）在开关开启时由主会话 `handlePreStep`（`:1689-1693`）调用；已有文件原样返回；否则递归 `mkdirSync` 后以 `writeFileSync(..., { flag: 'wx' })` 排他新建表头（`# 实验记录`、项目路径、UTC ISO 开始时间、七列表头与分隔行）。`EEXIST` 视为已存在，其他异常被捕获并记录调试信息，不阻塞会话；子 Agent 或被跳过的消息不创建文件。热开启时规则可在后续上下文刷新立即出现，但文件在下一次主会话任务才初始化，规则提醒模型不要假定尚未存在的文件已创建。
- **规则注入**：`experimentRuleText`（`:1316-1335`）只在开启且非子 Agent 的模型上下文拼接；`routeContextText`（`:1929-1960`）附加到 L2 lead 或普通 lead 上下文，不原地改写或持久化 `entry.modelText`；关闭后停止附加，不创建/注入/占上下文，已有文件不删。
- **表头/记录口径**：表头七列 `时间 | 编号 | 目的/假设 | 条件/改动 | 结果（关键数值） | 结论 | 证据`；实际实验每次一行，成功/失败/作废均如实记，未做实验不写行；`E01` 起递增，作废编号不复用；时间含时区（表头由创建时的 UTC `Z` 表示）；只记关键数值、结论、证据路径，不灌长日志；A/B 对照只改一个变量。实验细节只写本文件，优先精确追加/订正，不覆盖删除旧实验，不写入共享进度；旧 `PROGRESS.md` 中实验段不自动迁移。开关只管实验记录，复盘照常。
- **L2 严格白名单**：`resolveL2AllowedTarget`（`:1984-1998`）只接受当前会话 `progressPath`，以及开启 `experimentRecord` 时 cwd 对应的固定实验记录路径；均用 `path.resolve(cwd, target)` 归一化后精确比较（Windows 下经 `sameResolvedPath` 忽略大小写）。没有 `archive/` 分支——旧档、本轮留档、目录/子目录、大小写/斜杠/路径遍历变体全部回落到拒绝。闸门在 `onToolsPreExecute`（`:2095-2099`）按上述函数判定，拒绝原因 `L2_DENY_REASON`（`:1973`）说明仅允许当前 `PROGRESS.md` 与开启时的实验记录。PTC 最外层 `run_code` 仍只作承载桥，内层 `tools.*` 重新过同一闸门；根 `run_code` 的完整 Node 能绕过工具层，不是安全隔离，闸门异常仍 fail-open。
- **子 Agent 直写硬保护（独立于 L2 与开关）**：`onToolsPreExecute` 先走 L2 判定（子 Agent 返回 null），再走 `subagentExperimentWriteDecision`（`:2020-2035`）。仅当插件启用、会话 `header.origin === 'subagent'` 且工具为 `write` / `edit` / `apply_patch` 时检查：`write` / `edit` 取 `args.file_path`；`apply_patch` 从 `args.input`（缺省取 `args.patch`）解析 `*** Add File:`、`*** Update File:`、`*** Delete File:`、`*** Move to:` 的全部头（`resolvedWriteTargets`，`:2003-2018`）；按该子会话 cwd 归一化并与固定实验记录精确比较，任一目标命中即 hard deny **整个调用**（`:1971-1972` 定义工具集/原因，`:2102-2106` 调用顺序）。保护**在 `experimentRecord=false` 时也生效**，所以子 Agent 无法借插件开关关闭直写实验记录；不影响主会话、代码或其他文件、共享 `PROGRESS.md`。
- **边界**：直写保护只覆盖上述三个声明式工具的显式目标，不解析/拦截 `pwsh`、`run_code`（包括直接 Node API 写文件），不硬拦子 Agent 的 `read`（仅提示词要求只回报、不读写），不防符号链接/硬链接/畸形别名；并发追加未验证。README 同时记录开关默认值、开启方法、文件位置、写法与这些限制。

### 17.4 设置页统一开关与保存处数计数（`client.js`）

- 21 个 Config 字段中，设置页保存表单可见 18 个字段：三行角色模型各折叠 provider+model 为 1 处，共 3 处；其余 12 个逻辑控件各 1 处，共 15 个逻辑控件。`progressMaxChars`、`progressMaxEntries`、`reviewHistoryTurns` 为 Host 字段，不在表单渲染。`PLACE_DEFS`（`client.js:257-273`）按控件列标签；`toDraft`（`:154`）把 `experimentRecord` 缺省为 `false`，`buildPatch`（`:180`）仅在其布尔值变化时提交。
- `Switch`（`:347-383`）统一为受控 `button[type="button"][role="switch"]`，设置 `aria-checked`、`aria-label`、原生 `disabled`，点击/Enter/Space（忽略 repeat）切换，带焦点样式，内层仅色块与「开/关」文字，无勾选图形。五个实例在 `:719`（启用）、`:747`（显示完整评审结论）、`:752`（自动写共享进度文件）、`:757`（实验记录）、`:762`（断点续接恢复）；所有编辑仍先入草稿，点「保存设置」才写入。
- 脏状态计数（`:594-603`、`:625-641`）：`buildPatch(currentForSave, baseline)` 生成真实变化；`describeChangedPlaces` 把角色模型的 provider/model 半项合计为 0 或 1 处（故每行最多 1 处），其余控件每个 1 处，合计最多 15 处；`effortUserChanged` 跟踪用户是否实际改过 `workerReasoningEffort`。若仅失效等级会被自动规范化，则它不计处数；用户同时改了其它项时，规范化也不计入 N。
- 按钮文案（`:819`）：无待保存项 → 禁用的「保存设置」；仅自动规范化 → 可点击的「保存设置（仅自动规范化）」并提示「保存时将失效的思考等级重置为跟随模型默认（自动规范化，不计入修改处数）。」；其他待保存 → 「保存设置（N 处修改）」；提交中 → 「保存中…」。保存成功文案（`:629-638`）：真实改动 `N>0` 显示 `已保存 N 处修改：<标签>。`，仅规范化显示 `已保存。` 加「同时将失效的思考等级重置为跟随模型默认。」，末尾附「新设置立即生效，用于之后的评审与路由。」。
- 失败文案：`saveChanges`（`:1704-1742`）逐字段 `form.set`，失败时返回 `{ ok:false, error, saved, savedFields, field, pendingFields }`；界面按真实字段名输出 `已保存字段：…` 或 `尚未保存任何字段`、`未保存字段：字段名，原因`、可选 `后续未提交字段：…`、`请检查后重试`，不再把 3 个字段称作 3 处。改回基线值后该字段清除待保存态；保存成功或失败后草稿以未提交字段为准。

### 17.5 验证、修复闭环与残余未测（2026-12-21）

- 初版独立复核定位 4 个具体问题：① `archive/` 旧分支导致 L2 白名单不严格；② 子 Agent 可直写实验记录；③ 热开启时规则误称文件已创建；④ 仅自动规范化仍显示「保存设置（0 处修改）」。修复后独立复核复验全部关闭：白名单严格精确、子 Agent 直写声明式工具硬拒并明示边界、热开启措辞与下一次主会话任务初始化一致、仅自动规范化按钮专用文案且不计处数。
- 本地 Node v24.21.0 发布前最终复验（清理后）：`node --check index.mjs`、`node --check client.js` 通过；`node --test test/host.test.mjs test/client.test.mjs test/resume.test.mjs test/usage.test.mjs` → **tests 115 / pass 115 / fail 0 / cancelled 0 / skipped 0 / todo 0**（Client 26 项，其余为 Host、resume、usage）；`git diff --check` 通过。同步 A/B 实验专用的测试后门及其专属测试、夹具已在发布前移除，当前版本不提供测试旁路；早期草稿的旧总数包含该后门用例，已作废，最终以本节的 115 项为准。无新增依赖、锁文件或产物；本次文档回拨只改文档与清单，未提交、未打 tag、未推送、未重载。
- 残余未测：真实 DSH Desktop / Chromium 下五个 `role=switch` 的视觉、鼠标与键盘焦点、真实配置保存/部分失败提示/热重载；真实模型对滑动清理、留档委派、实验记录写法的遵循；非 Windows 实跑；多子 Agent/多进程并发追加与编辑。子 Agent 直写保护明确不是全文件系统隔离（见 §17.3）。以上需用户重载插件后在真实界面与真实任务中验收。
