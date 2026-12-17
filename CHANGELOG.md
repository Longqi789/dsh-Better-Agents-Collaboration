# Changelog

本文件记录 dsh-Better-Agents-Collaboration 的版本变更（Markdown 链接在 GitHub 上自动渲染）。

## 版本规则（2026-12-16 起生效）

- 项目尚未正式发布，当前版本为 **1.0.1**。
- **小更新**（修复缺陷、小改进）：修订位 +1 → 1.0.1、1.0.2……依次递增。
- **大更新**（架构改动或其他重大更新）：次版本位 +1 → 1.1.0，其后小更新依次 1.1.1、1.1.2……
- **显示规则**：版本号一律完整显示「主版本.次版本.修订号」三段（如 1.0.0、1.0.1、1.1.0、1.1.1），保留两个小数点，**不得省略第二个点**；不再使用 1.00、1.01、1.1、1.11 之类的压缩写法。
- 此前使用的 1.1.x–1.3.x 均为开发期内部迭代编号（未正式发布），自本版本起全部并入 1.0.0 基线；下方「开发期迭代记录」仅作历史留档。

## [1.0.1] - 2026-12-18

### 修复

- **子 Agent 模型白名单自动同步**：Host「子智能体模型选择」的 `allowedModels` 不再需要人工维护。插件加载后及每次模型预步前自动读取「设置里已配置的全部 provider / 模型」写入该白名单并强制开启 `enabled`，实现「配置完成的模型即已自动在白名单内」，切换官方 / API 中转站 / 其他渠道后可随时切换，子 Agent 显式路由不再报 `child LLM route "…" is not allowed`。目录为空时保留既有白名单、服务未挂载时安全跳过。

### 验证

- 离线回归：63 项全部通过（0 fail、0 cancelled）；新增 2 项白名单同步测试（官方/中转站混合去重同步、空目录保留既有白名单与服务未挂载安全跳过）。

## [1.0.0] - 2026-12-16

首个版本基线（开发期全部迭代合并）：多 Agent 路由评审（L0 沿用 / L1 工作模型单干 / L2 编排协作）、只读评审结果卡与动态路由上下文、断点续接与历史感知评审、右侧边栏多 Agent 分工面板（分工表、子 Agent 实时状态、任务用量自动补齐、三态刷新状态机）、共享进度文件自动同步与真实事件契约行状态更新、子 Agent 模型路由修复（工作模型 deepseek-flash）。

- **2026-12-16 修订（未升版本号）**：侧边栏评审分工表只展示「当前这一轮」——L0/L1、尚未评审、评审失败、目标不可用或仅建议的新一轮不再回显共享进度文件里上一轮 L2 的分工表与「已完成」状态，改为按当前回合给出空态说明（未进行评审分工）；共享进度文件的 meta 信息卡与子 Agent 列表同样只随当前回合展示。同会话开启新一轮 L2（非续接）时，进度文件分工表按当前计划重建为「进行中」，只有「继续任务」续接才保留已写状态。
## 开发期迭代记录（未正式发布，已并入 1.0.0）

> 以下条目为开发期内部迭代明细，编号不再对外使用。

## [1.3.6] - 2026-12-16

### 修复

- **分工表角色与真实派发对不上**：面板行此前以路由记录 `task.plan` 为准，主编排改名/重排分工后与子 Agent 的「[分工N] 角色名」无法关联，行内显示「未关联」、状态不更新。现同一会话且进度文件分工表非空时，面板行以文件分工表为准（跨会话仍回落路由记录）。
- **子 Agent 开始/结束事件不携带角色**：实测 DSH 内核 `subagent/start`、`subagent/end` 事件仅含 `runId/provider/parentSessionId/id/local`（end 追加 `stopReason/lastAssistantMessage`），角色标签只存在父会话 `subagentCatalog` 投影条目的 `label`（来源为 subagent 工具的 description 参数）。Host 端新增 `roleInfoFromCatalog`/`resolveRoleOf`：按 childId 从父会话投影取 label 再解析「[分工N] 角色名」，投影缺失/异常时回退旧字段扫描。
- **结束状态映射不全**：`subagent/end` 的真实 `stopReason` 枚举为 `completed/aborted/error/max-tokens/refusal`。新增 `END_STATUS_MAP`：aborted→已中断、error→失败、max-tokens→失败、refusal→已中断，旧键名（failed/cancelled/canceled/interrupted）继续兼容；分工表行现在会随真实事件自动从「进行中」变为「已完成/已中断/失败」。
- **子 Agent 模型路由配置**：profile 的 `subagent-model-selection-settings.allowedModels` 使用了过期 provider id `ds4`（运行中注册的 provider 为 `deepseek-official`），导致 subagent 工具拒绝 provider/model 参数、所有子 Agent 退回主会话 Pro 模型。已把 profile 补丁（`cordis.patch.yml:429-442`）改为 `deepseek-official` 的 flash 与 pro 两条路由；实机验证 `list_subagent_models` 已返回目标模型。
- **面板精简**：按用户要求移除侧边栏「产物索引」与「进度区」两张卡，面板只保留评审分工表、子 Agent 状态与共享进度文件信息卡（解析逻辑保留，供其他引用）。

### 验证

- 离线回归：56 项全部通过（0 fail、0 cancelled）；新增 3 项事件契约健壮性测试（投影抛错/API 缺失/条目延迟出现），5 项旧用例按真实事件形状改写。
- 实机：子 Agent 派发已按真实「[分工N] 角色名」分工，profile 模型路由修复后子 Agent 全部使用 flash 工作模型。

## [1.3.5] - 2026-12-16

### 修复

- **L2 只生成分工表而不实际派发**：此前 L2 编排指令允许主 Agent「简单子任务自己直接完成」，主 Agent 常独自做完所有角色任务，分工表模型列显示「模型未记录」、用量未上报，多 Agent 协作空转。现改写 L2 编排指令：必须使用 `subagent` 工具实际分派、禁止主 Agent 代做分工表中的角色任务、每个子 Agent 必须指定工作模型（工具不支持 provider/model 参数时去参重试后继续派发，不得退回自做）、一律禁用 `subagent_fork`；分工可微调（合并/细分/新增）但必须先同步分工表、先编号再分派，不得先派发后补表；主 Agent 仅保留「汇总整合 + 共享进度文件维护」两项职责；新增 worker 兜底（`wm = worker?.provider && worker?.model ? worker : target`），避免注入 `provider=-，model=-` 占位值。

### 验证

- 离线回归：`node --test test/host.test.mjs test/client.test.mjs test/resume.test.mjs test/usage.test.mjs` **46 项全部通过**（0 fail、0 cancelled）。
- 新增用例：L2 指令强制派发断言（`/必须使用 subagent 工具实际分派/`、`/不得代做/`）。
- 本轮由主编排真实派发 3 个子 Agent（指令强化审查员 / 回归测试员 / 面板联调走查员）复核修复。

## [1.3.4] - 2026-12-16

### 修复

- **刷新按钮卡死（根治）**：v1.3.3 只修了挂载标志的置位时机，但「初始加载置忙碌态 + 收尾判断读取渲染闭包里的旧 phase」仍然存在——初始加载把按钮置为「刷新中…」后，读取回调里的 phase 还是旧渲染的 idle，收尾提前返回，忙碌态永不落地；按钮被禁用（点击、右键均无反应），且每次挂载/重启 DSH 都重复同一序列。现将三态重构为纯状态机 `createRefreshMachine`：权威状态放在 box 镜像里（跨闭包读到的始终是最新值），忙碌态只由手动点击进入，初始加载与自动轮询不再置忙碌态，任何误置都会无条件回落 idle，从源头消除卡死。

### 验证

- 离线回归：`node --test test/host.test.mjs test/client.test.mjs test/resume.test.mjs test/usage.test.mjs` **46 项全部通过**（0 fail、0 cancelled）。
- 新增用例：刷新状态机全链路（busy→done→idle）、防重入、无手动起点的 finish 自愈回落、dispose 后计时器不落地。

## [1.3.3] - 2026-12-16

### 修复

- **刷新按钮卡死「刷新中…」**：v1.3.2 的挂载标志被放在读取 effect 的清理函数上，手动刷新一触发依赖变化就被置 false 且无人复位，后续「刷新完毕」计时器全部不落地，按钮永远停在「刷新中…」。改为仅在组件真正卸载时置位（独立 `[]` 依赖 effect），读取 effect 的清理只停轮询。

### 改进

- **「未开始」状态**：来自当前路由分工但尚无派发证据（没有子 Agent、模型未记录）的行不再显示蓝色「进行中」，改为「未开始」；文件里手写的「进行中 / 运行中」等声明若无子 Agent 证据支撑同样按「未开始」展示，避免状态虚标。
- **用量自动补齐**：面板在存在缺量（「用量未上报」）时按面板节奏持续补读投影，补齐后自动停止轮询；任务结束后模型与用量能自行落到面板上，无需手动点刷新。

### 验证

- 离线回归：`node --test test/host.test.mjs test/client.test.mjs test/resume.test.mjs test/usage.test.mjs` **45 项全部通过**（0 fail、0 cancelled）。
- 更新用例：分工表状态映射（无派发证据 →「未开始」，品牌色声明被覆盖）、跨会话行状态、`notStarted` 文案。

## [1.3.2] - 2026-12-16

### 改进

- **刷新反馈节奏**：手动刷新改为三态节奏——点击后「刷新中…」至少停留 0.9 秒（读取瞬间完成也不一闪而过），随后显示「刷新完毕」1.5 秒，再恢复为「刷新」；期间按钮保持禁用、可感知刷新确实执行了。初始加载与 4 秒自动轮询不触发「刷新完毕」节奏。

### 验证

- 离线回归：`node --test --test-isolation=none test/host.test.mjs test/client.test.mjs test/resume.test.mjs test/usage.test.mjs` **45 项全部通过**（0 fail、0 cancelled）。
- 新增用例：刷新文案（`refreshDone` = 刷新完毕）与节奏常量（最短「刷新中」≥ 0.8s、「刷新完毕」≥ 1.2s）断言。

## [1.3.1] - 2026-12-16

### 修复

- **侧边栏分工表在打断续接后仍显示「待分派」**：根因是共享进度文件 `PROGRESS.md` 只在不存在时初始化（`ensureProgressFile` 存在即返回），打断后新会话发布的路由不会把分工与「会话 ID」写进已有文件，面板因此读不到本会话的分工行，全部回落到「待分派」。现在发布 L2 路由（含续接恢复）时会同步已有进度文件：更新「会话 ID / 主编排模型 / 建议子 Agent 工作模型 / 任务摘要」，并按当前路由重建分工表；同会话续接保留子 Agent 已写状态（如「已完成」），跨会话则重建为「进行中」，产物索引与进度区保留。新建文件的初始状态同步由「⏳ 待开始」改为「进行中」。
- **刷新按钮“点不动”**：按钮本身已接线（重读进度文件与用量投影），但此前文件内容从不变化，界面永远不变；数据同步修复后，另为按钮增加「刷新中…」忙碌态（读取期间禁用），使手动刷新有可见反馈。

### 改进

- 新增「进行中」状态定义：来自当前路由分工、尚无进展（无子 Agent 状态、无真实文件状态）的行显示**蓝框蓝字「进行中」**；「已完成」保持绿框绿字；失败 / 阻塞红框红字；未分派灰字「待分派」。占位状态（「⏳ 待开始」「待定」等）不再冒充进展。

### 验证

- 离线回归：`node --test --test-isolation=none test/host.test.mjs test/client.test.mjs test/resume.test.mjs test/usage.test.mjs` **44 项全部通过**（0 fail、0 cancelled）。
- 新增用例覆盖：已有进度文件跨会话发布时重建分工表为「进行中」且保留产物索引 / 进度区；同会话续接保留「已完成」状态；`boardPlan` 的 `assigned` 标志与跨会话不合并文件状态；`rowStatus` 状态→颜色映射（进行中 brand、已完成 success、失败 danger、待分派 neutral、占位状态不冒充进展）。

## [1.3.0] - 2026-12-16

### 新增

- **侧边栏模型与 Token 用量**：右侧「多Agent分工面板」新增「任务用量」卡，把评审（含断点续接时的原评审）与编排（或主会话）的 Token 消耗分开统计并分列展示；每个分工名称下方以小字显示该分工实际使用的模型，完成后显示其累计 Token 消耗。以「Token / 万 Token」展示（万 Token 保留两位小数），不做金额换算、不发起额外计费查询。
  - 数据来源：Host 侧新增 `lib/usage.js` 的 DSH `sessionProjections` 投影 `betterAgentsUsage`，按会话事件（`assistant/message` 的 `message.source` 与 `usage`、`request/context`、`subagent/catalog`、`turn/end`）累计；浏览器经 `useProjection` 读取，父会话与子 Agent 用量独立累计，并行完成顺序不同不串账。
  - 统计口径：优先渠道上报的 `totalTokens`，否则按未缓存输入 + 缓存读 + 缓存写 + 输出合计，推理量不重复计；旧任务缺评审用量显示「用量未上报」。
  - 分工归属：L2 编排指令新增要求——按表分派时子 Agent 的 description 写成「[分工N] 角色名」；面板按该前缀与角色名严格匹配，无法唯一关联的子 Agent 标「未关联，见下方子 Agent」，不猜测归属。
  - 容错：父会话用量读取失败显示「用量暂不可用，点击刷新重试」；断点续接的用量沿用中断前统计，不重复计费。
- **新增 `lib/usage.js`**：纯逻辑模块（投影定义、`tokenTotal` 口径），可独立单元测试；`package.json` 新增 `zod@4.6.6` 依赖（与 DSH 会话投影校验库一致）。

### 验证

- 离线回归：`node --test --test-isolation=none test/host.test.mjs test/client.test.mjs test/resume.test.mjs test/usage.test.mjs` **40 项全部通过**（0 fail、0 cancelled）。
- 新增用例覆盖：`tokenTotal` 口径（缓存分量、总量优先、缺项）、根会话建任务/累计/同 seq 与同 childId 去重、子会话独立累计与缺失标记、续接沿用上一轮统计、新任务重置但保留上一轮、无路由快照停账、旧序号不回退。

## [1.2.0] - 2026-12-16

### 新增

- **断点续接恢复**：会话因余额不足、断网等原因中断后，用户发送「继续 / 接着 / 接续」等纯续接指令时，插件不再把这条短消息当作孤立输入评审为 L0，而是直接恢复中断前的路由等级与子 Agent 分工（结果卡标记「L2 · 续接 / L1 · 续接」）。
  - 三层恢复来源：内存路由记录（同进程）→ `.agent-team/route-state.json` 状态文件（跨 DSH 重启，与 `progressFile` 同目录、按会话 ID 归属）→ 会话消息历史扫描兜底（`BA_COLLAB_ROUTE_V1` 前缀）。
  - 恢复时重新解析三档角色模型并复用原分工计划与共享进度文件（`PROGRESS.md` 保留原内容）；目标角色模型与当前模型不同时沿用「reject → idle 切模型 → 重投」时序。
  - 纯续接指令判定收敛在 `lib/resume.js`（词尾只允许语气词与标点），带新内容的消息（如「继续帮我写个爬虫」）不误走快速路径。
- **历史感知评审**：非续接消息进入常规评审时，评审提示词附带最近几轮会话历史与上一轮路由记录；评审系统提示新增续接规则，续接语义不再被降级为 L0，无关新话题才按新任务独立评审。历史末尾缺助手回复时提示「上一轮可能因中断未完成」。
- **新配置项**：`resumeRoute`（断点续接恢复开关，默认开）、`reviewHistoryTurns`（评审提示词携带的历史轮数，默认 6，0~20），设置页「行为选项」同步提供开关。
- **新增 `lib/resume.js`**：无 DSH 依赖的纯逻辑模块（续接识别、路由扫描、历史构建、状态文件读写），可独立单元测试。

### 改进

- 默认跳过正则不再包含「继续 / 继续吧 / 继续执行 / go on / continue」：续接指令由断点续接恢复逻辑优先接管，不存在可恢复路由时才落入跳过规则或常规评审。
- 评审结果卡新增「续接」徽标、原任务理由展示；设置页跳过规则说明同步更新。

### 验证

- 离线回归：`node --test --test-isolation=none test/host.test.mjs test/client.test.mjs test/resume.test.mjs` **33 项全部通过**（Host 19、Client 7、resume 纯函数 7；0 fail、0 cancelled）；`node --check` 检查 `index.mjs`、`lib/resume.js` 通过。
- 新增用例覆盖：同模型续接、需切模型的续接（reject-重投时序）、跨重启状态文件恢复、跳过消息不误恢复、带历史的评审提示、关闭开关降级、带新内容的续接消息不误判等。

## [1.01] - 2026-12-15

### 改进

- **版本号更正**：按用户指定，本轮版本号由先前提交的 `1.1.0` 统一更正为 `1.01`；功能与验证内容不变。
- **评审结论改为独立只读结果卡**：不再向会话追加 `role=user` 的路由结论与执行指令。宿主通过动态 `systemPrompt.context` 发布按会话隔离的路由上下文，浏览器侧用 `uiConversation` 事件定义与 `conversation.chat.node` 渲染只读卡片，展示是否选择多 Agent、理由、实际/建议执行模型；L2 另展示建议分工、子 Agent 建议工作模型与共享进度文件路径。
- **模型指令与用户展示分离**：结构性评审记录与模型专用指令随 `runtime-context` snapshot 交给模型；卡片只展示校验后的字段，不直接呈现内部指令，也不提供发送消息、切换模型或派发子 Agent 的交互入口。
- **全结果状态可视化**：L0、L1、L2、advice、评审失败与目标模型不可用均有明确的徽标、标题与说明；`verbose` 只控制卡片是否展示 L2 分工建议，不影响给模型的编排指令。
- **展示生命周期与容错**：新的合格任务先撤回上一任务的路由上下文；跳过消息与停用也会撤回，重新启用不复活旧记录；过期或已中止的路由不会切换模型/重投；保留同一快照中的其他运行时上下文并折叠显示。
- **文档与测试交付**：README、技术细节、中英文详情与版本号更新至 1.01；新增 `npm test` 脚本与 `test/host.test.mjs`、`test/client.test.mjs`，发布文件包含 `test/`。

### 验证

- 离线回归：`node --test test/host.test.mjs test/client.test.mjs` **18 项全部通过**（Host 11、Client 7；0 fail、0 cancelled）；`node --check` 检查实现及测试文件全部通过。
- 真实 DSH 宿主：先 `plugin_manager set_plugin enabled:false` 再 `enabled:true` 强制执行最终热重载，两步均返回 `application: applied`、`changed: true`；随后插件条目复核为 `enabled: true`、`fiberPhase: active`。仅在已启用状态下重复 `enabled:true` 会返回 `changed: false`，不能据此认为代码已刷新。
- 限制：CUA `getApp` 请求超时未能取得桌面窗口句柄，新结果卡的真实桌面端视觉、深浅色与点击走查未完成；详见 `docs/DETAIL.md` §13.3。v1.0.0 的实机报告属于历史记录。

## [1.0.0] - 2026-12-15

首个公开版本，适配 DeepSeek Harness Desktop 0.3.0-rc.2。

### 新增

- **任务入口评审**：监听 `agent/pre-step`（waterfall），每条新的用户任务先调用评审模型输出 `L0 / L1 / L2` 结论、理由与可选分工建议；评审结果以 notice 形式显示在对话中。
- **三档模型路由**：
  - `L0` 不需要多 Agent → 沿用当前模型，仅追加路由结论；
  - `L1` 简单任务 → 切换到工作模型（默认自动识别 Flash 级）单干，并注入「直接完成、不调用 subagent」的指令；
  - `L2` 复杂任务 → 切换到编排模型（默认自动识别 Pro 级），注入分工建议、编排规则与共享进度文件，由主 Agent 通过 `subagent` 工具分派子任务。
- **模型切换机制**：目标角色模型与当前会话模型不同时，采用「reject 本轮 → 等待 idle → `model.select` → 用同一内容重投用户消息 → 新 turn 注入评审结论与指令」的时序，避免丢失原始输入。
- **仅建议模式** `mode=advice`：只给出评审建议，不切换模型、不注入执行指令。
- **共享进度文件**：L2 任务开始时初始化 `.agent-team/PROGRESS.md`（可配置路径），包含分工表、产物索引和进度区；监听 `subagent/start`、`subagent/end` 自动追加生命周期记录与摘要（`autoLog` 控制）。
- **右侧边栏「多Agent分工面板」**：通过 `sidebarRightTabs.register` 注册标签页类型 `betteragentscollaboration`，并在 `sidebar.right.pane.tab` 键 `dsh-Better-Agents-Collaboration` 挂载面板正文；右侧边栏引导页（新建标签入口）显示「多Agent分工面板」卡片。面板内容：
  - **评审分工表**：解析共享进度文件「分工表」的 Markdown 表格，展示序号、角色、子任务与状态（按状态着色）；
  - **子 Agent 实时状态**：读取当前会话的 `subagentCatalog` 投影（穿透 continuable 子 Agent 的嵌套目录、防环），结合会话运行状态显示运行中 / 等待启动 / 已结束 / 外部，并显示模式、短 id 与创建时间；
  - **产物索引**：展示产物名、负责角色、状态与完整路径；
  - **进度区**：展示追加式进度记录；
  - **空态与容错**：未生成进度文件、通用读取错误、拒绝 promise、未配置工作区文件服务、配置未就绪时都有明确提示，不阻塞页面；
  - **自动刷新**：每 4 秒轮询一次，可手动点击「刷新」；最多读取前 400 行并显示截断提示。
  - 进度文件路径来自设置表单的 `progressFile`（热更新），通过 `remote.workspaceFiles.read(sessionId, path, { offset: 1, limit: 400 })` 读取。
- **设置页**：在 DSH「设置 → 多Agent协作增强」中提供总开关、工作模式、三档模型下拉（来源为 DSH 实时模型目录，留空为自动识别）、verbose、autoLog、并行上限、评审超时、最小字数、进度文件路径与跳过规则；全部为热更新字段。
- **跳过与容错**：短消息与内置寒暄正则直接放行，不调用评审；评审超时、抛错或无法解析时 fail-open，保守沿用当前模型并在对话中告知原因。
- **插件元数据**：`locale/zh.json`、`locale/en.json`（标题/描述/详情）与 `icon.svg`。

### 自测与验证

- 临时仿真脚本覆盖 Host 逻辑 24 项断言、客户端设置页 15 项断言、侧边栏面板 12 项断言，全部通过；临时测试文件未纳入仓库。
- 在 DSH Desktop 0.3.0-rc.2 实际安装并激活（`enabled: true`、`fiberPhase: active`），15 个配置字段均注册为可热更新。
- **实机端到端**（2026-12-15）：真实会话完成 **L2**（评审 → Flash 切换为 Pro → 注入编排指令 → 初始化进度文件 → 派发 3 个子 Agent → 自动记录 `subagent/start` 与 `subagent/end`）与 **L1**（评审 → Pro 切换为 Flash 单干）的完整切换与执行；评审失败时的 fail-open 放行也已验证。
- `cordis_inspect` 实机查询客户端 `Slots.listSubTree(sidebar.right.pane.tab)`：`occupants` 中存在 `{ key: "dsh-Better-Agents-Collaboration", active: true }`，确认面板正文槽位已注册生效；`plugin_manager set_plugin` 热重载 `application: "applied"`。
- 第二轮独立审查（需求梳理 + Host/客户端代码审查）通过，发现的经验证修复的问题见下方「修复与稳健性」。真实界面截图受 CUA 能力限制未完成，详见 [docs/DETAIL.md](docs/DETAIL.md) 第 9、10 节。

### 修复与稳健性

- 评审输出预算由 800 调整为 4096 tokens，默认评审超时由 15000ms 调整为 45000ms；无正文时错误信息附带 `finish` 与 `outputTokens`，避免推理模型把预算全部用于思考导致「评审未完成」。
- `buildRedriveMessage` 新增 `contentBlocksOf()`：重投消息的 `content` 兼容标准块数组与纯字符串，避免字符串型用户消息在重投时丢失正文。
- 客户端 `inject` 增加 `remote.workspaceFiles`（与官方右侧边栏文件面板声明一致），同时保留 `resolveFilesApi` 双挂载兼容与「服务不可用」错误横幅作为降级路径。
- 设置页 `saveChanges` 在逐字段保存中途被拒时，明确提示「已保存 N 项；字段 X 未被接受…，后续字段未提交」，并返回 `saved` / `field` 便于定位。
- 文档与仓库准备：新增 `README.md`、`LICENSE`（MIT）、`CHANGELOG.md`、`.gitattributes`；更新 `docs/DETAIL.md` 并将开发计划移入 `docs/开发计划-v1.md`。

[1.0.0]: docs/DETAIL.md
