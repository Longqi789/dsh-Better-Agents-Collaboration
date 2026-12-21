# Changelog

本文件记录 dsh-Better-Agents-Collaboration 的版本变更（Markdown 链接在 GitHub 上自动渲染）。

## 版本规则（2026-12-16 起生效）

- 当前版本为 **1.0.2**（2026-12-21 GitHub 发布口径；此前未发布的草稿标号已统一回拨为本版本）。
- **小更新**（修复缺陷、小改进）：修订位 +1 → 1.0.1、1.0.2……依次递增。
- **大更新**（架构改动或其他重大更新）：次版本位 +1 → 1.1.0，其后小更新依次 1.1.1、1.1.2……
- **显示规则**：版本号一律完整显示「主版本.次版本.修订号」三段（如 1.0.0、1.0.1、1.1.0、1.1.1），保留两个小数点，**不得省略第二个点**；不再使用 1.00、1.01、1.1、1.11 之类的压缩写法。
- 此前使用的 1.1.x–1.3.x 均为开发期内部迭代编号（未正式发布），自本版本起全部并入 1.0.0 基线；下方「开发期迭代记录」仅作历史留档。

## [1.0.2] - 2026-12-21

> 版本说明：本版为面向 GitHub 发布的 1.0.2。发布前按用户口径将草稿版本统一回拨为 1.0.2，并把原先重复的 1.0.2 草稿与未发布修复记录合并到本条目，历史改动保留在下方。本次回拨只同步版本、文档与发布前验证，不包含提交、打 tag、推送或重载；这些发布操作由后续分工执行。

### 新增（2026-12-21 定稿）

- **独立实验记录（`experimentRecord`，默认关闭）**：配置 schema 新增布尔热更新字段 `experimentRecord`（默认 `false`），设置页新增「实验记录（独立文件）」开关，保存后生效。开启后主会话任务在固定共享文件 `<本工作区 cwd>/.agent-team/EXPERIMENT-LOG.md` 记录实验，不按会话拆分、无路径输入、不写入共享进度文件；不设开关以外的配置。首次开启状态下的主会话任务幂等初始化表头（递归建目录、`wx` 排他新建；已有文件不动），热开启时规则立即刷新但文件要到下一次主会话任务才初始化；关闭时不创建、不注入规则、不占上下文，已有文件不删除，旧进度中的实验段落不迁移。主会话模型（lead）负责写/整理，子 Agent 只回报数字与证据；固定七列表格（时间、编号、目的/假设、条件/改动、结果关键数值、结论、证据），成功/失败/作废均如实记录，`E01` 起递增不复用，无实际实验不写行，优先精确 `edit` 追加/订正。L2 实际注入规则与上下文仅在开启且非子 Agent 时附加实验记录，路径仍按调用会话 cwd 精确校验；初始化异常只调试记录、不阻塞会话。
- **子 Agent 实验记录直写保护**：当插件启用且会话 `origin=subagent` 时，独立检查声明式 `write` / `edit` / `apply_patch` 的显式目标（含绝对/相对路径、`..`、Windows 大小写变体及补丁 Add/Update/Delete/Move 头）；命中本子会话 cwd 对应的固定实验记录路径即拒绝整个调用。保护**与 `experimentRecord` 开关无关**（关闭也拒绝），不影响修改代码、其它文件、共享 `PROGRESS.md` 或主会话；不拦截 `pwsh` / `run_code` 任意写、不硬拦子 Agent `read`（仅提示词约束），不声称防符号链接/硬链接/畸形别名。

### 改进（2026-12-21 定稿）

- **PROGRESS 进度区滑动保留（提示词与模板约定）**：L2 实际注入指令与新建进度模板约定，进度区任一时刻只保留所有仍在运行的子 Agent 的 `[subagent/start]` 加最近一条终态（`[subagent/end]` 或 lead 最新一条【最新进展】快照）；只有 lead 清理，先写新记录、读回确认，再以当前正文唯一连续字面片段精确 `edit` 清旧；只清进度区 `###` 条目，不动头部、说明、元信息、分工表、产物索引与插件标记，运行中的 start 永不删除。子 Agent 只回报、最终回复 ≤220 字符，插件对自动 `[subagent/end]` 摘要仍截 220；lead 快照摘要 ≤300 字符、带时区和证据路径；需留档时由 lead 委派子 Agent 写同会话 `archive/` 并核对，lead 自身不读写 `archive/`（L2 闸门拒绝）。原 `compactProgressFile` / 阈值自动归档算法及 `progressMaxChars` / `progressMaxEntries` 默认值不变；不自动清理已有进度文件，属模型遵循约定而非自动截断。
- **设置页五个开关统一为 `button[role="switch"]`**：原四个 checkbox 与新增实验记录开关共五个行为开关（启用、显示完整评审结论、自动写共享进度文件、实验记录、断点续接恢复），统一受控按钮、`aria-checked`、点击/Enter/Space 切换、忽略 `e.repeat`、禁用态与焦点样式、内层仅「开/关」文字色块，无勾选图形；编辑仍只进草稿，保存才提交。
- **修正设置页修改处数计数与保存文案**：设置表单 15 个逻辑控件对应 18 个保存字段，三行角色模型各计 1 处，其余 12 控件各 1 处；`experimentRecord` 只在变化时提交，`toDraft` 缺省为 false。按钮按状态显示「保存设置」「保存设置（N 处修改）」「保存设置（仅自动规范化）」「保存中…」；仅失效 `workerReasoningEffort` 被自动规范化时不再显示「保存设置（0 处修改）」或错误计数，且不计入 N；与真实修改并存也不计入 N。成功文案按处数输出「已保存 N 处修改：标签。」或仅规范化的「已保存。」加重置说明；部分失败按真实字段区分 `savedFields` 与未保存字段、后续未提交字段并显示原因，沿用「字段」口径。L2 硬闸门白名单扩展为当前会话进度文件或开启时的固定实验记录精确路径（`path.resolve` 归一化、Windows 大小写不敏感）；`archive/` 所有路径与其它越界路径仍拒绝，PTC 内层 `tools.*` 同样过闸。文档同步：README 功能/配置/开关计数/进度与实验记录章节/测试命令与版本，`docs/DETAIL.md` 第 17 节，`package.json` 1.0.2。

### 发布前清理（历史说明）

- 早期草稿曾包含同步 A/B 实验专用的测试旁路 `testOverrideOff`（以 `.agent-team/collab-test-off.json` 存在为触发条件）。该后门只存在于未发布的草稿工作树，**已在 1.0.2 发布前连同三处调用、相关注释、专属测试与夹具全部移除；当前版本不存在此开关，也不提供任何测试旁路**。停用/`mode: off`、取消、新人类输入与热更新等正常失效机制保留。

### 验证

- **最终发布前回归（2026-12-21，清理后实测，Node v24.21.0）**：`node --check index.mjs`、`node --check client.js` 均通过；`git diff --check` 通过；`node --test test/host.test.mjs test/client.test.mjs test/resume.test.mjs test/usage.test.mjs` 实测 **115/115** 通过（Client 26 项，其余为 Host、resume、usage；fail 0、cancelled 0、skipped 0、todo 0）。相对清理前草稿的旧总数（其中包含已移除的后门专属用例），本次净减 3 个独立测试与 1 个子用例，共 4 项；旧总数不再作为本版结论。初版独立复核定位的 4 个问题（L2 非严格白名单、子 Agent 实验记录未硬拒、热开启规则措辞、仅自动规范化文案）均已关闭。
- **历史草稿验证快照（仅留档，已被上项取代）**：以下未发布修复与 2026-12-18 草稿中的 103/103、102/102 等数字是当时阶段的记录，不代表最终版本；最终范围、总数与结果以本项上一条为准。

### 已知边界

- 本版仅完成离线测试与独立复核；真实 DSH Desktop / Chromium 中五个开关的视觉、键盘与焦点、真实保存/部分失败提示/热重载未验收；真实模型是否遵循滑动清理、留档委派、实验记录写法未做端到端；非 Windows 未实跑，多进程并发追加未验证。子 Agent 直写保护只拦 `write` / `edit` / `apply_patch` 的显式目标，不拦 `pwsh` / `run_code`（PTC 完整 Node 可绕过工具层），不硬拦 `read`，不防符号链接/硬链接/畸形别名。L2 硬闸门仍不宣称安全隔离。

### 发布前草案：陈旧锚点修复（2026-12-18，并入 1.0.2）

> 历史草稿说明：该修复原记录在未发布草稿中，现随版本回拨并入 1.0.2；以下测试数字仅代表当时的草稿阶段。

#### 修复

- **子 Agent 结束后旧快照编辑报 `old_string was not found`（陈旧锚点冲突）**：子 Agent 完成时 `onSubEnd` 会自动把分工表对应角色状态改为已完成并追加 `[subagent/end]`，父编排仍拿完成前的旧行做 `old_string`，DSH `edit` 按字面 0 次匹配原子拒绝并报 `FS_EDIT_NOT_FOUND` / `ToolCallError`，文件未写；这是旧锚点失效，不是 L2 闸门误拒或权限问题。现把恢复契约放进真实注入的 L2 `buildInstruction` 第 6、7 条：收到完成通知后先重新读取最新 `PROGRESS.md` 再决定是否编辑；状态已自动正确则跳过重复 edit、直接继续派工/验收；确需编辑时 `old_string` 取刚读到的当前正文中唯一、连续、逐字一致的片段且新旧不同；遇 not-found 先重读更新锚点，只对仍需要的独立步骤重试，已自动完成的状态跳过；不要把状态更新和派发/写文件等有副作用操作绑在同一个无异常处理的 PTC 脚本里，避免一次陈旧编辑失败终止整段 `run_code`、阻断整个派发，应独立调用或在确认可恢复下局部防护，不盲目整段重跑，不吞掉权限等其它错误。同步在新建进度模板顶部与 `subagent/end` 追加记录中给出轻提示，并在 README 的功能说明、常见问题排查、快速上手、配置与进度安全章节补充处理方法。
- **修复边界**：不修改 DSH 内核/其 `edit` 字面匹配语义，不做相似即替换、模糊匹配、全量 `replace_all` 或整文件覆盖；`tools/pre-execute` 不改写 `edit` 参数也不代替重试；不删除 `onSubEnd` 自动更新状态的既有行为，不改 L2 现有硬闸门白名单。不得用模糊替换或 `write` 重写整份 `PROGRESS.md` 绕过，也不得吞掉权限等其它错误。

#### 测试（历史草稿，非最终结果）

- `test/host.test.mjs`：扩展「L2 老板契约措辞完整」的注入短语断言，锁定完成通知后先重读、自动更新则跳过重复 edit、字面唯一/连续/逐字一致且新旧不同、not-found 未写入/新锚点只重试仍需要的独立步骤、PTC 不把状态更新与有副作用操作绑在同一无异常处理脚本、不盲目整段重跑、不吞其它错误等要点。
- 新增 1 项 Host 陈旧锚点回归（`陈旧锚点回归：子Agent结束后插件自动更新分工表，旧行字面不可用且不写入；重读后已自动完成则跳过重复编辑，新锚点仍可完成独立编辑`）：通过真实插件 `onSubStart`/`onSubEnd` handler 修改当前会话进度文件，确定性验证旧行字面不可用；用测试本地的最小字面编辑模型复现 0 次匹配抛 `ToolCallError` / `FS_EDIT_NOT_FOUND` 且磁盘未变（并确认 L2 pre-tool 对同调用放行，排除闸门误拒）；重读后已自动完成则跳过重复编辑，仍需要的独立步骤用当前正文新锚点可完成，原有状态不回退。该模型与 harness 不是真实 DSH edit handler、真实 Electron 或真实会话端到端测试。
- 验证（2026-12-18，Node v24.21.0）：`node --check index.mjs`、`node --check test/host.test.mjs` 通过；`node --test test/host.test.mjs test/client.test.mjs test/resume.test.mjs test/usage.test.mjs` 实测 **103/103** 通过（Host 70、Client 19、resume 7、usage 7；0 fail、0 cancelled、0 skipped、0 todo）；`git diff --check` 通过。未升版本、未提交、未发布、未热重载。

### 1.0.2 基础改动（2026-12-18 草稿，并入本版）

> 历史草稿说明：该批改动原为 2026-12-18 的本地 1.0.2 草稿，从未上传或发布到远端；现与 2026-12-21 三项修改合并为唯一 1.0.2 条目。以下保留原始改动说明，其中涉及测试旁路的失效枚举已按发布前清理修正。

#### 新增

- **L2 编排硬闸门（`tools/pre-execute`）**：对当前会话在 `state.reviews` 中 `status=ok`、`level=L2`、`mode=auto` 的编排会话，只放行协作工具（`subagent`、`send_message`、`list_agents`、`ask_user_question`、`wait_agent`、`timeline_*`）以及对本会话当前 `PROGRESS.md` 的 `read` / `edit` / `write`；PTC 呈现下仅额外放行满足活跃 L2 条件的最外层 `run_code`（`exec.parent === undefined`）作为传输载体，内层 `tools.*` 仍逐次过闸。除该载体外，其他执行、读写、命令、联网与 MCP 工具均被 deny 并给出明确原因；PTC runtime 的完整 Node API 可直接绕过工具层，插件不宣称安全隔离。路径经 `path.resolve` 归一化精确比较，防其它会话路径与路径遍历绕过。闸门异常时 fail-open；L0/L1、advice、子 Agent 会话、停用插件与无记录会话完全不受影响。活跃路由按会话持久化到 `.agent-team/sessions/<sessionId>/active-route.json`，保存完整 `record` 与 `modelText`；插件热重载/重启后无需新消息或新 pre-step 即恢复闸门与完整指令。新确定路由结果、停用/`mode: off`、中止取消都会写失效 tombstone（同一 session 的旧 `.agent-team/route-state.json` 同步失效），重新启用或重载不复活旧 L2。
- **L2 老板契约指令**：重写 L2 编排指令为「你是老板」九条约束：只理解需求、确定/调整分工并先更新本会话进度、每个分工必须实际用 `subagent` 派发、用协作工具跟进、验收整合、维护进度；明确两条合规路径：非 PTC 原生直调只用协作/时间线与当前进度，PTC 下 `run_code` 仅是承载桥、只可在程序内调用 `tools.*` 白名单与当前进度，严禁使用 `import("node:fs")`、`child_process`、`process`、`fetch`、`eval` 等直接 API 自行干活；保留必须实际派发、禁止主 Agent 代做、禁止用 `subagent_fork`。
- **子 Agent 思考等级配置 `workerReasoningEffort`**：默认 `''`（不传 `reasoning_effort`，跟随模型默认）。设置页「模型分工」卡三行模型下方新增「子 Agent 思考等级」一行，含「跟随所选模型默认（不传）」；只有 `resolveModelInfo` 成功且 `reasoning.efforts` 非空（supported）时列出真实 id/name；成功解析但无 reasoning 能力/可选等级为空为明确不支持（unsupported），解析器缺失/异常/空元数据/模型不在目录/目录加载或查询失败为未知（unknown），后两者禁用下拉并显示原因，旧非空值规范化为省略值，不提供任何自造等级。自动识别 worker 时先按与 Host 相同评分逻辑解析实际 worker，再取它的真实能力，解析不到仍按 unknown。仅作用于 L2 派发的 worker，不改 L0/L1 主会话或评审/编排模型的思考等级。Host 运行期同源：仅 supported 的真实等级可生效，不支持、未知或非法配置一律省略并在指令中要求省略 `reasoning_effort`（硬闸门对任何显式值含空串都拒绝）。
- **L2 指令与硬闸门联动思考等级**：配置非空时，L2 每个 `subagent` 调用必须同时传 `provider`、`model`、`reasoning_effort=<用户选择>`；漏传或传错会被 deny 并提示应传值，配置为空（含 unsupported/unknown 或旧值失效）却自传等级也会被拒；为空时指令明确要求真正省略该参数，显式空串同样拒绝。参数名按当前 DSH `subagent` 工具的实际 schema（snake_case）。
- **会话进度隔离与归档**：默认 `progressFile` 改为 `.agent-team/sessions/{sessionId}/PROGRESS.md`，主会话用 `session.id`，子 Agent 生命周期事件用 `parentSessionId` 定位父会话文件；不同会话的文件互不可见。新增 `progressMaxChars`（默认 60000）与 `progressMaxEntries`（默认 24），超阈值时把最旧记录只移不删地归档到同会话 `archive/PROGRESS-<时间戳>.md`，主文件保留最近条目与归档指针，头部、分工表、产物索引保留；归档写入失败不改主文件。

#### 修复

- **热重载/重启后 L2 硬闸门失效（P0/P1）**：活跃路由原先只在插件实例内存 `state.reviews` 中，重载重建后无记录即放行；现已按会话落盘并在每次闸门/上下文判定前惰性恢复完整记录和老板指令。失效规则涵盖新 L0/L1/advice/failed/no-target 结果、停用/off、中止取消及新人类输入；纯闲聊跳过仅撤当前闸门/卡片并保留可续接指针。旧可续接状态以 sessionId 精确匹配并写 tombstone，不跨会话、不删除文件、不借历史兜底复活旧 L2。
- **非推理或目录未知模型被错误提供思考等级（P1）**：删除 `DEFAULT_WORKER_REASONING_EFFORTS` 与客户端 `WORKER_REASONING_FALLBACK` 的 `medium` / `high` / `max` 兜底。`unsupported`/`unknown` 不再可选，旧非空值保存时规范化为省略值；Host 注入、有效等级和闸门判定同源，不能为不支持的 worker 生成默认等级或接受自造等级。
- **同工作区多会话共享进度导致串档与无限膨胀**：主会话与子 Agent 事件统一写入按会话 ID 生成的文件；`route-state.json` 随当前进度文件放到同会话目录，旧 `.agent-team/route-state.json` 仅在 sessionId 匹配时只读兜底。旧 `.agent-team/PROGRESS.md` 原样保留为 legacy，不删除、不迁移、不被新会话读取；显式填写不含 `{sessionId}` 的固定 `progressFile` 仍保留共享路径兼容。L2 指令要求只读写当前会话进度，不读其它会话或 `archive/` 旧档。
- **活跃路由生命周期竞态（P0/P1）**：释放插件实例后旧异步评审、失败分支、续接与重投不再能写内存/落盘状态或调度后续；同一实例的评审尝试按会话使用代次令牌，新输入开始后旧成功/异常不得覆盖新结果或写 tombstone。`forgetRoute`、`invalidateRecoverableRouteState`、`scheduleRedrive`、进度更新等副作用入口均加释放/令牌守卫。当前最新的 fresh 人类输入即使入口 `signal` 已 aborted，也会先记入已见集合，再在处理级早退前清理旧 L2 及可续接指针，且不启动评审；同一已中止消息的迟到重放是幂等 no-op，不得再次清掉后来新任务发布的 L2，已评审消息重复和前一轮重投仍不误清。同实例按 fresh 输入到达序号拦截晚到的旧 pre-step，旧调用不能用已中止信号清掉新输入刚发布的路由。fresh 消息 ID 在序号比较前先记为已见（含因序号落后被丢弃的 stale 输入，该分支只记已见、不写路由/续接状态、不评审）；同一插件实例内同一 ID 的迟到重放或解除 `signal` 后重试均幂等 no-op，不重新评审。
- **L2 `subagent` 闸门等待目录期间的陈旧路由判定（低危）**：`await loadCatalog()` 返回后重新核对当前活跃记录及其 `record.id` / `status=ok` / `level=L2` / `mode=auto`。若等待期间人类输入已发布 L0/L1/advice/failed、路由被撤销或换成另一条 L2，旧调用直接 fail-open 返回，不再沿用 await 前 L2 的思考等级要求；仍在当前同一 L2 时，漏传/错传 `reasoning_effort` 的硬拦及正确值/省略规则保持不变。
- **PTC 工具呈现下 L2 硬闸门死锁与指令矛盾**：PTC 只暴露根 `run_code`，旧闸门将其拒绝导致程序及内层工具均无法启动；现仅对活跃 L2/auto/enabled 非 worker 且 `exec.name === "run_code" && exec.parent === undefined` 的最外层放行，内层 `tools.*` 仍逐次校验，未放宽任何内层执行工具、当前进度路径或 `reasoning_effort` 规则。重写 L2 第 8 条为原生直调/PTC 承载两条合规路径，明确禁止用 `import("node:fs")`、`child_process`、`process`、`fetch`、`eval` 等绕过。同步澄清：插件硬闸门仅作用于 DSH 工具调用层，PTC 是完整 Node，直接原生 API 可绕过，不宣称安全隔离。

#### 历史草稿验证（非最终结果）

- 离线回归：发布前全量复跑 `node --test test/host.test.mjs test/client.test.mjs test/resume.test.mjs test/usage.test.mjs`，102/102 项通过（0 fail、0 cancelled、0 skipped、0 todo；Host 69、Client 19、resume/usage 14）。
- 第二轮返工新增 13 项测试：Host 12 项（活跃路由持久化与无 pre-step 重载恢复；supported 动态等级及漏传/错传硬拦；明确无 reasoning/空 efforts/解析器缺失/异常/空结果/模型缺失三态不生成默认且闸门要求省略；新 L0/L1/advice/failed/no-target 覆盖后重载不复活旧 L2；停用/off 无新消息也同步清活跃与旧可续接指针；signal 中止取消落盘失效，含子测试）、Client 1 项（真实目录三态、自动 worker 实际能力、禁用原因、旧值规范化/校验/补丁与 UI）。连同首轮，相对改动前基线累计新增 27 项（Host 22、Client 5），并保留首轮硬闸门白名单/路径绕过/fail-open、老板契约、进度隔离与归档等断言。
- 第三轮复验返工新增 8 项 Host 测试：旧实例评审挂起 → dispose → 新实例发布新 L0/新 L2 后放行旧成功/异常，确认新结果在内存与磁盘均不被覆盖且 reload 后直接 read 符合新等级；同一实例旧评审晚到的成功/异常均不能覆盖新人类输入发布的结果（含 2 个子测试）；旧实例晚到的已中止 pre-step 不得给新实例的新 L2 写 tombstone；已 aborted 且带 fresh 人类输入的 pre-step 立即清旧 L2，重复消息不误清，reload 后「继续」不复活；同实例旧 pre-step 晚到且已中止不得清除较新人类输入发布的 L2。
- 第四轮最小返工新增 2 项 Host 测试：已中止 fresh 消息清旧路由后发布的新 L2，被完全相同消息 ID 的已中止 payload 重放时仍保留内存/磁盘记录与完整老板契约，重放不增加评审调用、重载后直接 read 仍 deny；L2 `subagent` 闸门挂起于 `loadCatalog()` 时发布新 L0，放行旧调用应 fail-open 而非被旧 L2 误 deny，并验证当前同一 L2 下漏传/错传仍拒绝、正确值放行、配置为空时省略放行而显式值拒绝。
- 第五轮最小返工新增 1 项 Host 并发重放回归：较早的 aborted fresh pre-step 停在 next() → 较新有效输入评审并发布新 L2 → 放行旧调用（仍保留新 L2）→ 原样重放同 ID（内存/盘仍新 L2、调用数不增、无重投/切模型）→ 解除 signal 后同 ID 重试仍 no-op；重载后直接 read 仍 deny 且恢复完整老板契约/思考等级/进度路径。另扩展现有重放幂等测试，锁定已中止已见消息解除 signal 后重试不重新评审。
- 第六轮针对 PTC 工具呈现修复：先新增/执行用例确认旧实现 68 pass / 1 fail（有效 L2 下根 `run_code` 被误拒），实现载体放行后四文件 102 项全部通过（Host 69、Client 19、resume/usage 14）。新增 Host 测试覆盖真实 PTC 形状的外层 `run_code`（无 `parent`）放行、带 `parent` 的内层 `run_code` 与 `pwsh`/`grep`/越界进度/错误思考等级仍拒绝、内层协作/时间线/当前进度放行；并扩展 L0/L1/advice/worker/停用/热重载后的根 `run_code` 放行及两条路径指令措辞断言。
- 真实 auto L2 验证（2026-12-18，DSH Desktop 0.3.0-rc.4，最终独立验收 PASS）：用户切回自动分流后，活跃路由为 `mode=auto`、`level=L2`、`status=ok`（路由记录 id=`2fbaa419-5916-432d-bca6-7adf9b7d343f`）。该回合中，主会话经 PTC `run_code` 的内层 `tools.read` 成功读取当前会话 `PROGRESS.md`，`tools.edit` 成功更新分工表，`tools.list_agents` 返回 `final-verifier [running]`，`tools.subagent` 实际派出 `final-verifier` 成功；所派验收员也复读了当前会话进度并成功追加验收记录，插件自动写入对应的 `subagent/start`。这是真实 auto L2 回合中的工具调用证据，不只是离线 harness，旧外层 `run_code` 被拒的死锁未复现。
- 边界：本版仍只是 DSH `tools/pre-execute` 工具调用层硬闸（含 PTC 内层 `tools.*` 的逐次校验），**不是 Node 安全隔离**。PTC runtime 是完整 Node 环境，程序可直接使用 `import("node:fs")`、`child_process`、`process`、`fetch`、`eval` 等原生 API 绕过工具层，指令仅以契约为禁止；本版不宣称能阻止此类绕过。绝对隔离仍须依赖宿主提供受限运行时，或改用非 PTC 的原生工具直调模式。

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
