# Changelog

本文件记录 dsh-Better-Agents-Collaboration 的版本变更（Markdown 链接在 GitHub 上自动渲染）。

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
