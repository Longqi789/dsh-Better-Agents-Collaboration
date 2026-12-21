# 多Agent协作增强 · dsh-Better-Agents-Collaboration

![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)
![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-0.3.0--rc.4-1f6feb)
![Version](https://img.shields.io/badge/version-v1.0.2-success)
[![GitHub](https://img.shields.io/badge/GitHub-Longqi789%2Fdsh--Better--Agents--Collaboration-181717?logo=github)](https://github.com/Longqi789/dsh-Better-Agents-Collaboration)

> 让 DeepSeek Harness Desktop 的多 Agent 协作从「不主动、不明显」变成「每个任务先评审并及时调用」。

**English overview** — A plugin for DeepSeek Harness Desktop that reviews every new user task with a Pro-tier model, routes it across three tiers (L0: keep the current model / L1: switch to a worker model such as Flash and solve solo / L2: switch to an orchestrator model and dispatch subagents with a per-session progress file), and shows the verdict and proposed division of work as a read-only result card in the conversation, without adding user messages or interrupting the session. Three role models and the child-agent reasoning effort are configurable from a dedicated Settings page; all options use explicit on/off switches or inputs, stay in an unsaved draft and only apply after Save. An optional per-workspace experiment log (off by default) records experiments separately from the progress file. A right-sidebar **Multi-Agent Board** shows the plan, live subagent statuses and token usage.

---

## 为什么需要它

DSH Desktop 已内置 `subagent`、`agent-team` 等多 Agent 能力，但何时使用、用哪个模型、怎么分工，默认既不主动也不显眼。本插件把它做成一条自动链路：

1. **省 Token**：琐碎任务直接放行，简单任务切 Flash 级模型单干，复杂任务由 Pro 级模型编排、子 Agent 执行；
2. **主动协作**：每个新任务开始时先评审，评审结论（需不需要多 Agent、理由、分工建议、实际使用模型）以只读结果卡显示在对话里，不追加用户消息，透明可控；
3. **分工可配**：评审 / 编排 / 工作三档角色模型和子 Agent 思考等级都可以在设置页下拉选择；角色模型也可以留空让插件从 DSH 实时模型目录自动识别。

## 路由一览

| 等级 | 含义 | 执行模型 | 插件做什么 |
|---|---|---|---|
| **L0** | 不需要多 Agent | 你当前设置的模型（不切换） | 发布最新路由记录供结果卡展示，原消息原样继续 |
| **L1** | 简单任务，单模型可完成 | 工作模型（默认自动识别 Flash 级） | 切换到工作模型，注入「直接完成、不要调用 subagent」的执行指令 |
| **L2** | 复杂任务，需要分工/并行 | 编排模型（默认自动识别 Pro 级） | 切换到编排模型，向其提供分工建议与「老板契约」：编排者只理解需求、确定/调整分工、实际派发与验收整合，严禁亲自读写项目文件、跑命令或改代码；插件按当前会话初始化独立进度文件（可选独立实验记录，默认关闭），并用 `tools/pre-execute` 硬闸门只放行协作工具、当前会话进度文件读写，以及开启实验记录时当前工作区固定实验记录文件的精确路径；`archive/` 与其它路径一律拒绝；PTC 模式下仅额外放行最外层 `run_code` 作为承载桥，程序内层 `tools.*` 仍逐次过闸（完整 Node 可直接绕过工具层，非安全隔离）。每个分工用 `subagent` 实际派发并指定工作模型（配置了思考等级时同时传 `reasoning_effort`）；结果卡展示建议分工 |

特殊模式与兜底：

- **`mode=advice`（仅建议）**：只给出评审建议与推荐模型，不切换模型、不注入执行指令。
- **fail-open**：评审超时、抛错、输出无法解析或评审模型未返回正文时，不阻塞任务，沿用当前模型继续执行，并在结果卡中显示【评审未完成】及原因。
- **跳过**：去除空白后短于 `minReviewChars` 的纯文本、命中 `skipPatterns` 正则的消息（默认包含常见寒暄与确认）、由子 Agent 发起的轮次和工具续步不会触发评审；被跳过的新用户消息不会沿用上一任务的评审卡或内部指令。
- **断点续接**：会话因余额不足、断网等中断后，发送「继续 / 接着 / 接续」等续接指令时，自动恢复中断前的路由等级与子 Agent 分工继续推进，而不是按孤立短消息重新评审；与任务无关的新消息（如「你好」）仍会正常重新评审。详见下方「断点续接」一节。

## 功能特性

- **每个新任务主动评审**：监听 `agent/pre-step`（waterfall），仅对 `step=1` 的新用户输入生效，不干扰工具调用续步。
- **三档模型自动分流**：L0 / L1 / L2 规则写在评审系统提示与路由逻辑中。
- **设置页可配置**：`设置 → 多Agent协作增强`，21 个配置字段均为热更新字段；其中设置页保存表单的 18 个字段折叠为 15 个逻辑控件（三行角色模型各计 1 处），编辑先进入未保存的草稿，点击「保存设置」后才生效。五个行为开关统一使用 `button[role=switch]`（点击、`Enter`、`Space` 切换，无复选框勾选图形）。三行角色模型下方还有「子 Agent 思考等级」下拉（可留空跟随模型默认，或从模型目录动态取可选等级）。详见下文「设置页开关与修改处数计数」。
- **断点续接恢复**：上一轮 L1/L2 路由落盘到当前会话目录的 `route-state.json`（与当前会话进度文件同目录）；会话中断或 DSH 重启后发送续接指令，无需重新评审即可恢复原路由、分工与本会话进度文件，结果卡以「L2 · 续接」标识。续接状态按会话 ID 校验，新会话不会读取其他会话的进度。
- **只读评审结果卡**：对话中以独立卡片显示是否选择多 Agent、评审理由、实际/建议执行模型；L2 另显示建议分工、子 Agent 建议工作模型与当前会话进度文件路径。卡片不追加 `role=user` 的结论或指令，不承担输入、发送、切换模型或启动子 Agent 等操作。
- **按会话隔离的进度文件**：L2 任务默认在会话工作目录下创建 `.agent-team/sessions/<sessionId>/PROGRESS.md`，含分工表、产物索引、进度区；`autoLog=true` 时自动记录每个子 Agent 的启动、结束状态与最后摘要，并同步把分工表对应角色状态更新为「进行中 / 已完成 / 已中断 / 失败」（未列出的结束原因不改表）。L2 编排指令因此要求：收到子 Agent 完成通知后先重读最新正文，状态已自动正确就跳过重复 edit；确需编辑时只用当前正文里唯一、连续、逐字一致的字面片段。进度区超过字符或条数阈值时，最旧记录只移不删地归档到同会话 `archive/`，主文件保持有界。详见下方「进度文件：会话隔离与归档」。
- **进度区滑动保留（提示词与模板约定）**：L2 提示词与新建进度模板约定，每个仍在运行的子 Agent 只保留 `[subagent/start]` 与最近一条终态（`[subagent/end]` 或 lead 最新一条【最新进展】快照）；只有 lead 清理，先写新记录、读回确认，再对当前正文精确 `edit` 删旧，只清 `###` 条目。子 Agent 只回报，最终回复 ≤220 字符（插件自动终态摘要同样截 220）。需留档时由 lead 委派子 Agent 写入同会话 `archive/` 并核对，lead 自身不读写 `archive/`。原有超阈值自动归档算法不变。详见下文「进度区滑动保留」。
- **实验记录（独立文件，默认关闭）**：`experimentRecord` 默认 `false`；在设置页开启并保存后，本工作区主会话使用独立 `.agent-team/EXPERIMENT-LOG.md` 记录实验，由主会话模型（lead）写入和整理，子 Agent 只回报数字与证据。关闭时不建文件、不注入规则、不占上下文，已有文件不删。详见下文「实验记录：独立文件」。
- **L2 硬闸门**：对已激活的 L2 编排会话，`tools/pre-execute` 只允许协作/派工类工具、当前会话 `PROGRESS.md` 与开启实验记录时当前工作区固定 `.agent-team/EXPERIMENT-LOG.md` 的 `read` / `edit` / `write`（两文件均按调用会话 cwd 规范化后精确比较，Windows 大小写不敏感）；`archive/`（旧档、本轮留档、目录本身、子目录及大小写/斜杠变体）与其它路径一律拒绝，lead 需留档时委派子 Agent；常规 `read` / `grep` / `glob` / `pwsh` / `edit` / `write` / `apply_patch` / Web / MCP 等执行类工具会被明确拒绝。PTC 工具呈现下唯一直接入口 `run_code` 仅在最外层（`exec.parent === undefined`）作为传输载体放行；程序内每次 `tools.*` 仍带 `parent` 再次进入同一闸门，执行类内层工具、越界进度路径与不合规的 `reasoning_effort` 仍被拒绝。**边界**：PTC runtime 是完整 Node 环境，直接使用 `node:fs`、`child_process`、`process` 等原生 API 可绕过工具层；本插件只能硬拦 DSH 工具调用，不宣称安全隔离，需绝对隔离应使用受限运行时或非 PTC 原生工具模式。L0/L1、advice 与无路由记录会话不受 L2 闸门影响；子 Agent 会话不启用 L2 闸门，但另有独立的实验记录直写保护（见下文）。
- **右侧边栏分工面板**：右侧边栏引导页新增「多Agent分工面板」入口，集中展示评审分工表与子 Agent 实时状态（运行中 / 等待启动 / 已结束），按用户要求精简（不再展示产物索引与进度区卡片）；每 4 秒自动刷新，支持手动刷新、嵌套子 Agent 与空态提示。评审分工表只展示当前这一轮：仅本轮评审通过且确有分工计划（L2 自动模式）时才显示；L0/L1、尚未评审、评审失败、目标不可用或仅建议的新一轮不回显历史分工表，而是按当前回合给出空态说明（如 L1 显示「当前会话不需要使用多 Agent（L1 工作模型单干），未进行评审分工。」）。分工状态三色区分：已分派未完成 = 蓝框蓝字「进行中」，已完成 = 绿框绿字「已完成」，失败 / 阻塞 = 红框红字，未分派 = 灰字「待分派」。
- **模型与 Token 用量**：分工面板顶部按「评审 / 编排（或主会话）」分列实际执行的模型与累计 Token 消耗（含缓存输入与输出，以「Token / 万 Token」展示，不做金额换算、不发起额外计费查询）；每个分工名称下方以小字显示该分工实际使用的模型，完成后显示其累计 Token；数据来自 DSH 会话事件（`assistant/message` 的 usage），子 Agent 按子会话独立累计，并行完成顺序不同也不会串账。
- **中英文元数据与图标**：`locale/zh.json`、`locale/en.json`、`icon.svg`。

## 环境要求与兼容性

| 项目 | 要求 |
|---|---|
| 宿主 | DeepSeek Harness Desktop `0.3.0-rc.4`（本版本实测环境；`tools/pre-execute` 硬闸门所需接口已核对） |
| 运行环境 | Electron 44 桌面端；已在 Windows 上安装验证 |
| 依赖安装 | Node.js ≥ 18 与 pnpm（或使用 DSH 自带的 Node / pnpm 运行时） |
| 模型 | 评审/编排建议使用 Pro 级（或同档推理模型）；工作模型建议 Flash 级；也可手动指定任意已配置的 provider/model |

> 本插件依赖 DSH 的插件 Host API、`agent/pre-step` / `subagent/*` 事件、动态 `systemPrompt.context`，以及浏览器端 `settings.section`、`uiConversation` 事件与 `conversation.chat.node` 插槽。DSH 处于快速迭代期，其他版本的兼容性未经实测，欢迎反馈问题。

## 安装与启用

1. **获取源码并进入仓库目录**

   ```powershell
   git clone https://github.com/Longqi789/dsh-Better-Agents-Collaboration.git
   cd dsh-Better-Agents-Collaboration
   # 或直接下载 ZIP 并解压
   ```

2. **安装依赖**（Host 半侧使用 `@deepseek-ai/schemastery` 定义可热更新的配置）

   ```powershell
   pnpm install
   ```

3. **在 DSH Desktop 中安装并启用插件**
   - 通过插件管理界面选择本地插件目录 / 目录型 bundle 进行安装并启用；
   - 或在 DSH 0.3.0-rc.4 中调用插件管理工具：

     ```text
     plugin_manager({ action: "install_bundle", target: "<本仓库目录的绝对路径>" })
     plugin_manager({ action: "set_plugin", target: "include:dsh-Better-Agents-Collaboration", enabled: true })
     ```

   - 安装后确认条目为已启用（`enabled: true`，`fiberPhase: "active"`）。

4. **打开设置页**：`设置 → 多Agent协作增强`，按需调整（推荐先保持三档模型为「自动识别」）。

5. **打开分工面板**：在右侧边栏点击顶部的标签引导/新建标签按钮，选择「多Agent分工面板」。没有子 Agent 或尚未生成进度文件时，面板会给出对应空态说明。

6. **发送一条新消息**：插件会在合格的新任务入口评审，并在对话中显示只读评审结果卡（确认/寒暄等被跳过时不评，也不显示新卡）。

### 修改源码后重载

- Host 端代码（`index.mjs`）与浏览器端代码（`client.js`）在插件重新加载后生效：在插件管理中对条目禁用再启用（若条目已经启用，单次 `set_plugin enabled:true` 可能返回 `changed: false` 而不重载），或重启 DSH Desktop。
- 仅修改 `client.js` 时，普通 Web 构建环境可能由 HMR 接收端免刷新更新；桌面端最稳妥的方式仍是重载插件。

### 常见问题排查

| 现象 | 处理 |
|---|---|
| 启用时报 `ERR_MODULE_NOT_FOUND: Cannot find package '@deepseek-ai/schemastery'` | 说明依赖未安装：在仓库目录执行 `pnpm install`，然后重新启用插件 |
| `set_plugin` 提示 `unknown-plugin` | `target` 需使用精确条目 id `include:dsh-Better-Agents-Collaboration`，而不是包名 |
| 已安装后再次 `install_bundle` 返回 `already-installed` | 属正常；要重载请用 `set_plugin` 并 `enabled: true` |
| 结果卡显示【评审未完成】并附「评审模型未返回文本」等原因 | 评审模型（多为推理模型）思考耗尽输出预算或超时；已默认 `maxTokens=4096`、45000ms。可在设置页调高「评审超时」，或手动固定一个响应更快的评审模型；任务本身不受影响（fail-open） |
| 设置页没有出现「多Agent协作增强」 | 先确认插件条目 `active`，然后重载插件或重启 DSH Desktop；仍异常请附 DSH 版本与日志反馈 |
| 想临时关闭 | 设置页关闭「启用」总开关，或在插件管理中禁用该条目；关闭后插件完全透明放行 |
| 派发子 Agent 报 `child LLM route "…" is not allowed by the current subagent model selection setting`，或 `list_subagent_models` 返回 `(no LLM providers)` | Host 的「子 Agent 模型选择」设置未授权工作模型路由（常见原因：授权列表里的 provider id 已过时，如旧的 `ds4`）。按下方「子 Agent 模型路由配置」小节开启并勾选与 `workerProvider` / `workerModel` 一致的路由后保存，立即生效 |
| L2 编排中 `tools.edit` 报 `old_string was not found`（`FS_EDIT_NOT_FOUND` / `ToolCallError`） | 这是**陈旧锚点**：`old_string` 在当前正文中字面 0 次匹配，DSH edit handler 原子拒绝，文件未被修改；**不是 L2 闸门误拒，也不是权限问题**。最常见于子 Agent 刚结束：插件 `onSubEnd` 已自动把分工表对应行从「进行中」改为「已完成」并追加 `[subagent/end]`，而编排者仍拿着完成前的旧快照。处理：先重新 `read` 本会话最新 `PROGRESS.md`；若状态已自动正确，**不要重复 edit**，直接继续派工/验收；确需编辑时，`old_string` 取刚读到的当前正文中唯一、连续、逐字一致的字面片段，新旧必须不同，只对仍需要的独立步骤重试。见下方「进度文件：会话隔离与归档」。 |

### 子 Agent 模型路由配置

DSH 0.3.x 起，`subagent` 工具是否接受显式 `provider` / `model` 入参由 Host 的「子智能体模型选择」设置控制（内核服务 `@deepseek-ai/dsh-tool-subagent/model-selection-settings`，命名空间 `subagent-model-selection-settings`）。设置关闭或未授权该路由时：

- 带 `provider` / `model` 的派发报错 `child LLM route "<provider>/<model>" is not allowed by the current subagent model selection setting`；
- `list_subagent_models` 无参调用返回 `(no LLM providers)`；
- 子 Agent 只能沿用父 Agent 模型，L2 的工作模型失效、Token 消耗翻倍。

配置步骤（DSH Desktop，立即生效、无需重启）：

1. 打开 `设置 → 子智能体`，找到「模型选择」卡片。
2. 打开「允许 Agent 为子智能体选择模型」开关。
3. 在「Agent 可选择的模型」中勾选与本插件 `workerProvider` / `workerModel` 一致的提供方与模型（DeepSeek API 渠道的 provider id 为 `deepseek-official`，常用模型 `deepseek-v4-pro`、`deepseek-flash`）。
4. 保存。修改立即对所有会话生效。

等价配置（profile 组成行，编辑后重启 DSH Desktop 生效）——`$DSH_HOME\profiles\<profile>\cordis.patch.yml`：

```yaml
- id: subagent-model-selection-settings
  name: "@deepseek-ai/dsh-tool-subagent/model-selection-settings"
  config:
    enabled: true
    allowedModels:
      - provider: deepseek-official
        model: deepseek-v4-pro
      - provider: deepseek-official
        model: deepseek-flash
```

注意：`allowedModels` 里的 provider id 必须与运行中注册的渠道一致，过期 id（如旧的 `ds4`）会造成「(no LLM providers)」与派发报错；L2 编排指令传给 `subagent` 的 `provider` / `model`（来自 `workerProvider` / `workerModel`）必须落在该允许列表内。仅当当前工作模型能力明确支持且有效 `workerReasoningEffort` 非空（属于真实 `reasoning.efforts`）时，`reasoning_effort=<等级>`（参数名是下划线写法）与 `provider` / `model` 一起属于同一次显式子 Agent 路由，必须由 L2 编排者原样传入；不支持、暂不可知、配置非法或旧值失效时不生成默认等级，指令与硬闸门均要求真正省略该参数（显式空串也会被拒）。DSH 要求 `reasoning_effort` 同时带 `provider` 和 `model`。`enabled: false` 时显式选择仅允许父 Agent 当前路由，其余路由同样报错。

> **本插件会自动维护该白名单（1.0.1 起）**：插件加载后、以及每次模型预步前，会读取「设置里已配置的所有 provider / 模型」并自动写入 Host 的「子智能体模型选择」白名单（`allowedModels`），同时强制开启 `enabled` 开关。因此切换 API key / 中转站后**无需**再回到「设置 → 子智能体」手工勾选——配置完成的模型就已自动在白名单内，官方 / 中转站 / 其他渠道随时可切换，子 Agent 显式路由不再报 `child LLM route "…" is not allowed`。上方的 yaml 仅作为「首启种子」，仍需保证 `allowedModels` 非空；运行期以插件自动同步为准（只在进程内存生效、不落盘，DSH 重启后插件会自动重新同步）。

## 快速上手

1. 启用插件并保持默认配置，发送一个普通任务（例如「你好」会被跳过；试试「帮我调研三个开源方案并对比，最后写一份报告」）。
2. 观察对话中出现的只读「协作路由评审」结果卡：
   - `L0 · 无需协作`：不需要多 Agent，沿用当前模型；
   - `L1 · 单干`：由工作模型单干（换用模型时显示切换来源/目标）；
   - `L2 · 多 Agent 协作`：启用多 Agent，展示编排模型、理由（及响应中的分工建议）、建议工作模型与当前会话进度文件。
3. 打开当前会话的进度文件 `.agent-team/sessions/<sessionId>/PROGRESS.md`（结果卡会给出完整路径）查看分工表、产物索引与子 Agent 自动记录；不要读取其它会话的进度或 `archive/` 旧档。
   子 Agent 开始/结束时插件会自动更新分工表对应角色状态并追加 `[subagent/start]` / `[subagent/end]`；编排者收到完成通知后应先重读最新正文再决定是否编辑，状态已自动正确就跳过重复 edit，不要用派工前的旧行当 `old_string`。
4. 打开右侧边栏 →「多Agent分工面板」：查看解析后的分工表、子 Agent 实时状态（每 4 秒刷新，也可手动刷新）；面板顶部的「任务用量」卡分列评审与编排（或主会话）的模型与 Token 消耗，分工行下方显示各分工的模型与用量。
5. 如需固定模型与子 Agent 思考等级：进入 `设置 → 多Agent协作增强`，在「模型分工」卡为评审 / 编排 / 工作分别选择 provider 与模型，并在三行下方选择「子 Agent 思考等级」（默认「跟随所选模型默认（不传）」），保存即可。

> 说明：`model.select` 是 DSH 的会话级持久选择（原生 `model/selection` 事件），会显示 DSH 自带的 `[model changed: ...]` 提示；后续轮次沿用该选择，直到你手动换模型或下一次路由再次切换。

## 配置项

所有 21 个字段均在 Host 侧通过 `@deepseek-ai/schemastery` 的 `.volatile()` 声明为可热更新配置。设置页保存表单可见 18 个字段（下方表格除 `progressMaxChars`、`progressMaxEntries`、`reviewHistoryTurns` 外的字段），编辑先进入草稿，点击「保存设置」后生效；`progressMaxChars`、`progressMaxEntries`、`reviewHistoryTurns` 为 Host 配置字段，本版设置表单不渲染。

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关；关闭后完全透明放行 |
| `mode` | `'auto'` | `auto` 自动分流并切换；`advice` 仅评审建议（不切换、不注入执行指令） |
| `reviewProvider` / `reviewModel` | `''` | 评审模型；两者都非空才生效，否则按规则自动识别 Pro 级 |
| `orchestratorProvider` / `orchestratorModel` | `''` | L2 编排模型；两者都非空才生效，否则自动识别 Pro 级 |
| `workerProvider` / `workerModel` | `''` | L1 执行模型与 L2 子 Agent 工作模型；两者都非空才生效，否则自动识别 Flash 级 |
| `workerReasoningEffort` | `''` | 仅用于 L2 通过 `subagent` 派发给子 Agent 的思考等级；空 = 不传 `reasoning_effort`（跟随模型默认）。只有模型元数据明确给出非空 `reasoning.efforts` 时才列出真实等级并允许保存；明确不支持（元数据成功但无 reasoning 能力/可选等级为空）或暂不可知（解析器缺失/异常/无元数据/模型不在目录/仍在加载）时不提供任何自造等级，设置页禁用选择并把旧非空值规范为省略值。Host 运行期同源，对不支持、未知或非法配置一律省略且闸门拒绝显式传值。不会改动 L0/L1 主会话的思考等级 |
| `verbose` | `true` | 是否在结果卡中展示 L2 的完整分工建议；不改变给模型的编排指令，也不删减持久化的路由记录 |
| `autoLog` | `true` | 是否自动维护共享进度文件：子 Agent 开始/结束时追加生命周期记录，并将分工表对应角色状态更新为「进行中 / 已完成 / 已中断 / 失败」（未列出的结束原因只追加记录、不改表）；关闭后只能由编排者手工维护进度 |
| `experimentRecord` | `false` | 独立实验记录开关（默认关闭）：开启后由主会话模型（lead）在固定共享文件 `<本工作区 cwd>/.agent-team/EXPERIMENT-LOG.md` 记录实验，不写入进度文件；关闭时不创建文件、不注入规则、不占上下文，已有文件不删除。不按会话拆分，无路径输入框。首次主会话任务在开启状态下幂等建表头，已有内容不动；热开启后规则立即刷新，但文件要等下一次主会话任务才初始化。子 Agent 只回报数字与证据，不能通过 `write` / `edit` / `apply_patch` 直写该文件；`read` 为提示词约束，未做工具硬拦。详见下文「实验记录：独立文件」 |
| `maxSubagents` | `4` | 写入 L2 编排指令的并行子 Agent 上限（1~12 的整数） |
| `reviewTimeoutMs` | `45000` | 评审超时（毫秒，2000~120000）；超时视为失败并 fail-open |
| `minReviewChars` | `4` | 去除首尾空白后短于该长度的消息跳过评审（0~500） |
| `progressFile` | `'.agent-team/sessions/{sessionId}/PROGRESS.md'` | 当前会话进度文件路径模板（相对会话工作目录或绝对路径）。`{sessionId}` 会展开为当前会话 ID；兼容不含占位符的固定路径（此时仍为共享文件）。旧的 `.agent-team/PROGRESS.md` 不迁移、不写入 |
| `progressMaxChars` | `60000` | 进度区字符阈值；超过时把最旧记录只移不删地归档到同会话 `archive/`，主文件保留最近记录 |
| `progressMaxEntries` | `24` | 进度区条目数阈值；超过时同样归档旧记录，默认目标约保留最近半数（至少最新一条，旧条目过多时会继续缩减到字符阈值以内） |
| `skipPatterns` | 内置寒暄正则 | 每行一条 / `\|\|` 分隔的正则，命中即跳过评审；写 `(?!)` 可禁用跳过（清空保存则恢复默认） |
| `resumeRoute` | `true` | 断点续接恢复总开关：续接指令命中且存在可恢复路由时，直接恢复中断前的等级与分工，不重新评审 |
| `reviewHistoryTurns` | `6` | 评审提示词中携带的最近历史轮数（0~20）；非续接消息评审时附带上轮路由与对话历史，避免把续接误判为 L0 |

### 设置页开关与修改处数计数

- **统一开关**：五个行为开关——启用多 Agent 协作增强、对话中显示完整评审结论、自动写共享进度文件、实验记录（独立文件）、断点续接恢复——统一使用 `button[type="button"][role="switch"]`，`aria-checked` 表示状态；鼠标点击、`Enter`、`Space` 均可切换（忽略 `e.repeat`），内层仅显示「开 / 关」文字与色块，没有 checkbox 或勾选图形。禁用时设置原生 `disabled` 属性并阻止切换。
- **草稿与保存**：所有设置修改先进入未保存草稿，不直接写配置；点击「保存设置」才提交。改回基线值会清除对应待保存项；保存成功、重置或部分失败后只保留未保存的草稿。
- **修改处数口径**：设置表单共 15 个逻辑控件（保存 18 个字段）；三行角色模型各计 1 处（一次保存该行 provider 与 model 两个字段），其余 12 个逻辑控件各计 1 处（含 `mode`、`workerReasoningEffort`、两个路径/规则输入等，`maxSubagents`、`reviewTimeoutMs` 等数字控件各 1 处）。保存后返回 `savedFields` 的真实字段名，用于失败提示，不把字段个数当作处数。
- **按钮与特殊态**：无待保存项显示禁用的「保存设置」；有修改显示 `保存设置（N 处修改）`。当唯一待保存变化只是把失效的 `workerReasoningEffort` 自动规范化为跟随模型默认时，显示「保存设置（仅自动规范化）」并保持可点击，下方提示「保存时将失效的思考等级重置为跟随模型默认（自动规范化，不计入修改处数）。」；若同时有真实用户修改，自动规范化仍不计入 `N`。保存中按钮显示「保存中…」并禁用。
- **结果文案**：成功且 `N>0` 显示 `已保存 N 处修改：<改动控件标签>。`；仅自动规范化成功显示 `已保存。` 再附「同时将失效的思考等级重置为跟随模型默认。」，不会出现「已保存 0 处修改」。成功文案末尾附「新设置立即生效，用于之后的评审与路由。」；失败显示 `保存失败：…`，逐字段报告「已保存字段：…」「尚未保存任何字段」「未保存字段：…，原因」「后续未提交字段：…」「请检查后重试」，沿用「字段」口径，不冒充已保存或已完成处数。

### L2 编排硬闸门与子 Agent 思考等级

- 当前会话生效路由（内存，或按会话持久化恢复的记录）为 `status=ok`、`level=L2`、`mode=auto` 时启用 `tools/pre-execute` 闸门。白名单：`subagent`、`send_message`、`list_agents`、`ask_user_question`、`wait_agent` 与 `timeline_*`；此外只允许对**本会话当前进度文件**，以及**开启 `experimentRecord` 时当前工作区固定实验记录文件 `.agent-team/EXPERIMENT-LOG.md`**（两者均按调用会话 cwd 用 `path.resolve` 归一化后精确比较，Windows 大小写不敏感，防路径遍历）执行 `read` / `edit` / `write`。`archive/`（旧档、本轮留档、目录本身、子目录、大小写/斜杠变体）一律拒绝；子 Agent 需留档时由 lead 委派写入，lead 只核对归档结果并清理进度区。**子 Agent 硬拒绝边界**：仅当插件启用且会话 `origin=subagent` 时，对声明式 `write` / `edit` / `apply_patch` 中解析出的每个显式目标路径做同一精确比较，命中固定实验记录路径（含绝对/相对路径、`..`、Windows 大小写变体及补丁 `Add File` / `Update File` / `Delete File` / `Move to` 头）即拒绝整个调用；该保护与 `experimentRecord` 开关无关（关闭时也拒绝）。它不拦截修改代码或其它文件、不拦截共享 `PROGRESS.md`，也不拦截主会话；不解析 `pwsh` / `run_code` 内的任意文件写入，不硬拦子 Agent 对实验记录的 `read`（仅提示词约束），也不声称防符号链接/硬链接/畸形别名。读取实验记录内容的规则约束见「实验记录：独立文件」。除下述 PTC 根载体外，其余工具一律返回 deny 与明确原因：你是 L2 编排者（老板），只能理解需求、分工、派工、验收和整合，不能亲自执行。
- **PTC 承载桥**：在 PTC 工具呈现下模型只能直接调用 `run_code`。闸门仅对满足当前活跃路由 `status=ok / level=L2 / mode=auto`、插件已启用且非 worker 子会话的 `exec.name === "run_code" && exec.parent === undefined` 最外层调用放行；内层 `tools.subagent` / `list_agents` / `timeline_*` 以及对当前 `PROGRESS.md`、开启实验记录时固定实验记录文件的 `tools.read/edit/write` 仍逐次进入同一闸门，内层执行类工具、`archive/` 及其他路径与错误 `reasoning_effort` 继续被硬拒。L0/L1、advice、停用、无记录或 worker 会话的 `run_code` 不受该 L2 限制。
- **真实边界（不宣称安全隔离）**：根 `run_code` 放行是 PTC 唯一直接入口所必需的传输载体，不是允许老板亲自执行。PTC runtime 是完整 Node 环境，L2 程序可直接用 `import("node:fs")`、`child_process`、`process`、`fetch`、`eval` 等原生 API 绕过 `tools/pre-execute`；本插件只能在 DSH 工具调用层硬拦 `tools.*`，无法在该层阻止上述绕过。指令已明确禁止此类绕过；需要绝对隔离时应使用受限运行时，或改用非 PTC 的原生工具直调模式（该模式每次调用都过 `tools/pre-execute`）。
- 活跃路由按会话持久化到 `.agent-team/sessions/<sessionId>/active-route.json`（该路径独立于固定共享的 `progressFile` 兼容配置，始终按 sessionId 隔离），保存完整 `record` 与 `modelText`。插件热重载/重启后，闸门和动态上下文都会按当前 sessionId 惰性恢复，**不需要新用户消息或新的 pre-step**；不会用别的会话，也不把旧 `route-state.json` 直接当活跃状态。
- 失效时机：新的确定路由结果（L0、L1、L2、advice、failed、no-target）覆盖活跃文件，其中非「auto + ok + L1/L2」结果还会使旧可续接指针失效；停用、`mode: off` 和中止取消重投即便没有新 pre-step，也会在首次闸门判定或上下文读取时写 `active:false` tombstone。当前最新的 fresh 人类输入（包括入口 `signal` 已 aborted 的）在确认后、处理级早退前立即清理旧活跃与可续接指针；因到达序号落后而被丢弃的旧 pre-step 不产生任何路由副作用。纯闲聊跳过（如「好的」）仅撤本轮硬闸门/卡片，保留可续接指针供随后「继续」，其余新输入/停用等则一起失效（新 L1/L2 成功发布时再写最新指针）。同一插件实例内，fresh 人类消息 ID 一经确认即先记入已见集合：包括入口已 aborted 的（随后才清旧路由且不启动评审），以及因到达序号落后而被丢弃的 stale 输入（只记已见，不写路由/续接状态、不评审）。此后同一 ID 的迟到重放或解除 `signal` 后的重试均为幂等 no-op，既不重新评审，也不得清掉后来新任务发布的 L2。已评审消息的重复 pre-step 不是新输入，不误清当前路由。失效同时核对当前会话 `route-state.json` 和只读兼容的旧 `.agent-team/route-state.json`（仅 sessionId 相同才清），只写 tombstone，不删除文件；重新启用或再次重载不会复活旧 L2。
- 释放与竞态：每个会话的评审尝试带代次令牌，新人类输入启动新尝试后，旧尝试晚到的成功或异常都不能发布内存/落盘记录、写 tombstone 或安排重投；`signal.aborted` 只能撤销仍属于当前实例当前尝试的路由。插件实例释放（dispose）后，旧异步评审、失败分支、续接、重投和进度写入一律失效。同实例按 fresh 人类输入的到达顺序判定，晚到的旧 pre-step 即使 signal 已中止，也不能清除较新输入已发布的路由；它在被序号守卫丢弃前也已先把 fresh 消息 ID 记为已见（只记已见，不改路由），因此解除 signal 后同 ID 重试也不重新评审。`subagent` 闸门等待模型目录期间会重新核对当前活跃记录：若等待期间已变成 L0/L1/advice/failed/无记录或另一条 L2，旧调用 fail-open 返回，不沿用旧 L2 的思考等级要求；仍在当前同一 L2 时才按原规则校验。
- L2 闸门只针对当前编排会话，不影响 L0/L1、advice、停用插件或无路由记录的会话；L2 闸门判断异常时 fail-open（记录后继续原工具链），避免正常工具链被插件故障卡死。子 Agent 会话不套用 L2 闸门，但另受上文「子 Agent 硬拒绝边界」的独立实验记录直写保护；该保护仅针对 `write` / `edit` / `apply_patch` 的显式目标，不宣称阻止所有写入路径。
- 「设置 → 多Agent协作增强 → 模型分工」卡的三行模型选择下方新增「子 Agent 思考等级」：首项为「跟随所选模型默认（不传）」，只有模型元数据明确返回非空 `reasoning.efforts` 时才列出真实可选等级（保留真实 id/name，去重）。能力分三态：**supported**（成功解析且有非空可选等级）才可选；**unsupported**（成功解析但目录明确没有 reasoning 能力或可选等级为空）与 **unknown**（解析器缺失/异常/空或无法判断、目录/能力仍在加载或查询失败、找不到模型）都禁用下拉，旧非空值规范化为省略值并说明原因；自动识别 worker 时按与 Host 相同的评分逻辑解析实际模型后再取它的真实能力，解析不到仍按 unknown，不回退任何等级。它只作用于 L2 的 `subagent` 调用，不会修改 L0/L1 主会话或评审/编排模型的思考设置。
- 非空配置必须与 L2 的每次 `subagent` 调用同时传入：`provider`、`model`、`reasoning_effort=<配置值>`；为空时 L2 指令明确要求省略该参数，不能传空串或自行猜等级。配置非空但调用漏传/传错 `reasoning_effort` 时会被硬闸门 deny 并提示应传值；配置为空（含能力 unknown/unsupported、配置非法或旧值失效）时，L2 指令要求省略，闸门对任何显式 `reasoning_effort`（连空串也算显式传入）都拒绝。切换工作模型后若当前等级不在新模型能力内，设置页显示失效原因并允许保存为省略值；Host 运行期与注入/闸门同源。

### 进度文件：会话隔离与归档

- 默认 `progressFile` 为 `.agent-team/sessions/{sessionId}/PROGRESS.md`：主会话用 `session.id`，`subagent/start`、`subagent/end` 用事件里的 `parentSessionId` 定位同一会话文件；不同会话路径不同，互不可见。`route-state.json` 随进度文件放在同一会话目录，旧 `.agent-team/route-state.json` 仅在会话 ID 匹配时只读兼容。
- 旧的共享 `.agent-team/PROGRESS.md` 原样保留为 legacy，不删除、不迁移、不被新会话读取。显式把 `progressFile` 设为不含 `{sessionId}` 的路径（如旧默认值）时仍保持共享文件兼容。
- 同一会话的进度区超过 `progressMaxChars` 或 `progressMaxEntries` 时，插件把最旧条目写入同会话 `archive/PROGRESS-<时间戳>.md`（重名自动加序号），再重写主文件为最近条目加归档指针；头部、分工表、产物索引保留。归档写入失败则不改主文件；归档只移动不删除。
- L2 编排指令要求只读写当前会话的 `PROGRESS.md` 与开启实验记录时的固定实验记录文件，只查看当前进度区与最新记录，不读取其它会话或 `archive/` 旧档；lead 自身不读写 `archive/`。插件内部同步与压缩也只操作当前会话路径。
- **子 Agent 自动更新（`autoLog=true`，默认）**：`subagent/start` 把对应角色行标为「进行中」并追加 `[subagent/start]`；`subagent/end` 按结束原因更新对应行（completed→已完成、aborted/refusal→已中断、error/max-tokens→失败；未列出的原因不改表）并追加 `[subagent/end]` 与轻量提示。自动更新会改变分工表正文，因此编排者不能假设派工前读到的行仍然存在。
- **陈旧锚点与编辑安全**：收到子 Agent 完成通知后，编排者必须先重新读取本会话最新 `PROGRESS.md`，再决定是否需要编辑；状态已自动正确就不要重复 `edit`，直接继续派工/验收。确需编辑时，`old_string` 取刚读到的当前正文中**唯一、连续、逐字一致**的字面片段，`new_string` 必须与它不同。若 `tools.edit` 返回 `old_string was not found`（`FS_EDIT_NOT_FOUND` / `ToolCallError`），表示当前正文不含该旧锚点，此次调用没有修改文件（原子拒绝），不是 L2 闸门误拒：重新 `read` 最新正文、更新锚点，只对仍需要的独立步骤重试；已自动完成或已更新的状态直接跳过。插件只把上述流程写入 L2 实际注入指令与进度模板提示，**不修改** DSH edit 的字面匹配语义，不代替 edit 重试，也不做相似替换、模糊匹配、整份覆盖或放宽 L2 白名单。
- **PTC 编排防阻断**：不要把分工表状态更新与派发 `subagent`、写文件等有副作用的操作绑在同一个无异常处理的 PTC 脚本里；一次陈旧 edit 失败会终止整段 `run_code`，使后面的派发根本不执行。建议把状态更新独立调用，或在确认可恢复的条件下局部防护（只捕获该 not-found，重读最新正文后按需重试或跳过），不要盲目整段重跑。不得用模糊替换或 `write` 重写整份 `PROGRESS.md`，也不得吞掉权限拒绝等其它错误。

### 进度区滑动保留（提示词与模板约定）

- **目标与范围**：仅改 L2 实际注入的指令与新建进度模板的提示词约定；不改 DSH 编辑语义，不改 `PROGRESS.md` 的头部、说明、元信息、分工表、产物索引或插件标记。已有进度文件不会被插件自动清理，旧的阈值归档机制照常工作。
- **保留规则**：进度区任一时刻只保留所有仍在运行的子 Agent 的 `[subagent/start]` + 最近一条终态（`[subagent/end]` 或 lead 最新一条【最新进展】快照）。仍在运行的 start 永不删除；同一子 Agent 的旧终态或旧快照由 lead 清理。`[subagent/end]` 由插件按既有规则追加并截断为最多 220 字符的摘要；子 Agent 的规则是只回报、不清理、不写长报告，最终回复 ≤220 字符；需要里程碑时使用短模板 `### 【最新进展】<角色>`（时间、状态、摘要 ≤300 字符、证据路径、可选下一步），不要每个子 Agent 另写一条长进度。
- **只有 lead 清理**：lead 先写新快照/记录并读回确认，再对**当前正文**中唯一、连续、逐字一致的字面片段执行精确 `edit` 删除旧条目；只清理进度区的 `###` 条目，不整文件覆盖。自动生成的 start/end 块保持既定格式，不能改成其它标题冒充。
- **留档委派**：需要保留已滑出进度区的记录时，由 lead 委派子 Agent 将归档内容写入同会话 `archive/` 并核对，lead 自身不读取、不写入 `archive/`（L2 白名单硬拒）；归档核对完成后再由 lead 清理进度区旧条目。插件自身的超阈值自动归档仍写同会话 `archive/PROGRESS-<时间戳>.md`，只移不删；归档写入失败则不改主文件。该算法与 `progressMaxChars` / `progressMaxEntries` 默认值均未变。
- **边界**：滑动保留是提示词和模板约定，不是插件对模型文本的自动截断或强制保底；真实模型是否每次都按约定清理、委派留档或写实验记录，尚待真实端到端验收。

### 实验记录：独立文件（默认关闭）

- **开关与生命周期**：`experimentRecord` 默认 `false`。在 `设置 → 多Agent协作增强` 打开并点击保存后生效；关闭时不创建文件、不注入记录规则、不占上下文，已有文件不删除。该开关仅控制实验记录，评审、路由、共享进度与复盘照常工作。启用后规则在之后的上下文刷新时注入；插件在主会话任务 `pre-step` 调用幂等初始化，**首次实际主会话任务**才创建表头。热开启后若文件尚未创建，规则会提醒模型不要假定其存在，也不要手动创建；下一次主会话任务会初始化。子 Agent 轮次、被跳过的新消息（如寒暄）不创建文件，也不注入该规则。
- **文件位置与共享**：固定为本工作区 cwd 下的 `.agent-team/EXPERIMENT-LOG.md`；同一工作区跨会话共用、不按 `sessionId` 拆分，设置页没有路径输入框。初始化先递归建父目录，再用排他新建（`wx`）写入表头；已存在则原样保留、不改写。初始化异常只记录调试信息，不阻塞会话；尚无文件时不能假定已初始化。旧进度文件里的实验段落不会自动迁移。
- **写入者**：只由主会话模型 lead 读取、写入和整理；子 Agent 只回报关键数字与证据，不写实验记录（规则约束，且另有独立直写硬保护）。系统/插件维护表头、时间和基础格式，实验事实由模型在任务中如实填写。
- **表头与列**：`# 实验记录`、项目路径、开始时间（ISO 8601，含时区；表头用新文件创建时的 UTC `Z` 表示）；表格固定七列：`| 时间 | 编号 | 目的/假设 | 条件/改动 | 结果（关键数值） | 结论 | 证据 |`。每次实验一行，成功、失败、作废都如实记录，没有实际实验就不写行，未发生的计划不算实验。`E01` 起递增编号，作废编号不复用；写记实际时间（含时区）、当时已知的关键数值/结论与证据路径，不灌长日志；A/B 对照只改一个变量以保留归因。优先用精确 `edit` 追加或订正，不覆盖、不删除已有实验；关闭开关不删除文件。
- **报告位置与边界**：实验细节只写实验记录，不写进共享 `PROGRESS.md`；复盘照常进行，不依赖该开关。开启时 L2 lead 也仅能读写当前会话进度文件与本工作区固定实验记录文件，`archive/` 仍拒绝。子 Agent 的 `write` / `edit` / `apply_patch` 对该实验记录的直写被硬拒，且**无论开关是否开启都拒绝**；但 `pwsh`、`run_code`（含直接 Node API）等未在工具层被拦截，子 Agent 对实验记录的 `read` 也只由提示词约束。并发追加/编辑、符号链接、非 Windows 平台未验证。

### 自动识别模型的规则

- 从 `ctx.llm.listProviders()` 与 `ctx.llm.listModels(provider)` 实时读取模型目录（缓存 60 秒）。
- **评审 / 编排**：优先 `deepseek-v4-pro`（得分最高），其次名称含 `pro`、`opus`、`reasoner`、`thinking`、`max` 等；含 `flash` / `mini` / `small` / `lite` / `haiku` / `nano` / `tiny` 的模型会被降权。
- **工作**：优先名称含 `flash`，其次 `mini` / `small` / `lite` / `haiku` / `air` / `nano`；含 `pro` / `opus` / `max` / `reasoner` / `thinking` 的被降权。
- 显式配置优先于自动识别；目录为空或未命中时回退到当前会话模型。

## 工作方式（简版）

```
新用户消息 → agent/pre-step (step=1)
   ├─ 跳过规则命中 / enabled=false / 子 Agent 会话 / 工具续步 → 不评审，新任务入口先撤回该会话旧路由上下文
   ├─ 纯续接指令（继续/接着/接续…）且存在可恢复路由（L1/L2）→ 恢复路由与分工（重新解析角色模型、
   │     复用原 plan 与进度文件；目标模型不同则 reject + 重投切换），结果卡标记「续接」
   ├─ 调用评审模型（独立 ctx.llm.stream）→ 解析 JSON {level, reason, plan}
   │    （提示词附带最近几轮会话历史与上一轮路由记录，续接语义不会被当成孤立短消息降级）
   ├─ 写入按会话隔离的动态 systemPrompt.context 段落（供模型使用的内部指令 + 结构化评审记录）
   │    → runtime-context snapshot 持久化；浏览器端以只读结果卡展示，不追加 role=user 消息
   ├─ L0 / advice / 评审失败 / 目标模型不可用 → 当前模型继续本轮
   ├─ L1 / L2 且目标角色模型 == 当前模型 → 本轮继续；L2 同时初始化当前会话进度文件
   └─ L1 / L2 且目标角色模型 != 当前模型
         → 同步返回 reject（本轮不产生模型请求、不写入用户消息）
         → 等待 idle → model.select(目标模型) → 用新 id 重投同一条用户消息
         → 新 turn step=1：按重投 id 命中 → enter，不再评审；刷新运行时上下文快照
                 → 本轮由目标模型执行；L2 已初始化当前会话进度文件
```

- 评审与切换的依据、内核源码行号、边界情况与自测细节见 [docs/DETAIL.md](docs/DETAIL.md)。
- `pre-step` 中 `modelSelection` 在本轮进入 waterfall 前已捕获，因此切模型必须「reject + 重投」；被 reject 的 claimed 消息不会自动回滚，插件通过保留 `content` 与 `source`、仅生成新 `id` 的重投消息来保证不丢输入。
- 进度文件与子 Agent 日志均使用 `node:fs` 同步追加；追加后按阈值在同会话内归档并裁剪主文件，所有失败都被捕获，不影响主流程。
- 插件只读取与写入会话工作目录下的进度文件；不发起额外网络请求、不收集遥测。评审调用复用 DSH 已配置的模型渠道（`ctx.llm.stream`）。

## 断点续接（会话中断后恢复）

**问题**：多 Agent 任务（L2）通常由编排模型先分派子 Agent。如果会话因余额不足、断网等原因中断，用户重新进入后发送「继续任务」——旧版插件会把这条短消息当作孤立输入，直接跳过或评审为 L0，中断前的子 Agent 分工与进度全部失效。

**v1.2.0 起的恢复机制**（三层来源，取最新）：

1. **内存**：同一 DSH 进程内，上一轮发布的路由记录直接可用；
2. **状态文件**：可恢复路由（auto 模式、`status=ok`、L1/L2）随发布写入当前会话的 `route-state.json`（位于当前 `progressFile` 同目录，默认 `.agent-team/sessions/<sessionId>/route-state.json`），DSH 重启后仍可读取；旧 `.agent-team/route-state.json` 只在 sessionId 匹配时作只读兜底；
3. **会话历史兜底**：扫描会话消息历史中的最后一条路由记录（`BA_COLLAB_ROUTE_V1` 前缀）。

**行为规则**：

- 纯续接指令（如「继续」「继续任务」「接着干」「接续」「continue」，词尾只允许语气词与标点）命中且存在可恢复路由时：**不重新评审**，直接恢复原等级、分工计划与共享进度文件；目标角色模型与当前模型不同时按常规「reject → 切模型 → 重投」时序切换。结果卡显示「L2 · 续接 / L1 · 续接」与中断前理由。
- 带新内容的续接消息（如「继续帮我写个爬虫」）、与任务无关的新消息（如「你好」）：不走快速路径，按常规流程评审；此时评审提示词附带最近几轮会话历史与上一轮路由记录，续接语义不会被误判为 L0，无关新话题才会按新任务降级。
- 恢复后当前会话的 `PROGRESS.md` 按当前路由自动同步：同会话续接（`resumed=true`）保留各分工已写状态（含「已完成」）与进度区；同一会话开启新一轮 L2（新的路由记录、非续接）按当前分工重建分工表并置为「进行中」，上一轮的「已完成」不会带入本轮，产物索引与进度区保留。续接路由只按会话 ID 恢复，新会话使用新进度文件，不会读取旧会话或 legacy 共享进度。
- 设置页「断点续接恢复」开关（`resumeRoute`）可关闭该行为；`reviewHistoryTurns` 控制评审提示词携带的历史轮数。

> 注意：会话目录下的 `active-route.json` 与 `route-state.json` 都是插件内部状态文件，随任务路由更新，请勿手工修改或删除；失效只写 tombstone、不删档。旧 `.agent-team/route-state.json` 不再写入新路由，只在 sessionId 匹配时只读兼容；对同一会话失效时也会同步写 tombstone。

## 仓库结构

| 路径 | 作用 |
|---|---|
| `index.mjs` | Host 半侧（纯 ESM）：`Config`、评审调用、路由决策、重投调度、模型解析、动态路由上下文、进度文件、subagent 日志 |
| `lib/resume.js` | 断点续接纯逻辑（无 DSH 依赖）：续接指令识别、可恢复记录判定、历史路由扫描、评审历史上下文、route-state 文件读写 |
| `lib/usage.js` | 用量统计纯逻辑：`usageProjection`（DSH `sessionProjections` 投影定义，按会话事件累计评审 / 编排 / 子 Agent 模型与 Token）与 `tokenTotal` 口径 |
| `client.js` | 浏览器半侧：`window.__ModuleLoader__.load` lazy-CJS 工厂，注册只读评审结果卡、`settings.section` 设置页与右侧边栏「多Agent分工面板」（仅依赖 `react`） |
| `test/host.test.mjs` / `test/client.test.mjs` / `test/resume.test.mjs` / `test/usage.test.mjs` | 使用 `node:test` 的离线回归测试；Host 使用假 ctx/agent/llm，Client 使用极简 React/slot 仿真，resume 与 usage 为纯函数单测 |
| `package.json` / `pnpm-lock.yaml` | 包清单与依赖锁定（`@deepseek-ai/schemastery`、`zod`） |
| `cordis.patch.yml` | bundle 声明：`insert` 一行 `dsh-Better-Agents-Collaboration` |
| `icon.svg` | 插件图标（中心编排节点 + 三个子节点） |
| `locale/zh.json` / `locale/en.json` | 插件详情元数据（标题 / 描述 / 详情） |
| `docs/DETAIL.md` | 技术细节：内核依据、时序、配置解析、自测与限制 |
| `docs/开发计划-v1.md` | 开发计划（历史决策记录） |
| `CHANGELOG.md` | 版本变更记录 |
| `LICENSE` | MIT 许可证 |
| `README.md` | 本文件 |

## 已知限制

- **2026-12-21 三项修改（v1.0.2）与发布前清理的验证边界**：发布前已移除同步 A/B 实验专用测试后门及其专属测试、夹具，当前版本不提供测试旁路。发布前最终实测（Node v24.21.0）：`node --check index.mjs`、`node --check client.js` 通过，四文件 `node --test test/host.test.mjs test/client.test.mjs test/resume.test.mjs test/usage.test.mjs` 实测 **115/115** 通过（Client 26 项，其余为 Host、resume、usage；pass 115、fail 0、cancelled 0、skipped 0、todo 0），`git diff --check` 通过。**未验收**：真实 DSH Desktop / Chromium 中五个 `role=switch` 的视觉、鼠标与键盘焦点、真实配置保存/部分失败提示/热重载；真实模型是否会遵守滑动清理与留档委派、是否按规则写实验记录；非 Windows 实跑及并发追加。子 Agent 实验记录直写硬拒只覆盖 `write` / `edit` / `apply_patch` 的显式目标，不是全文件系统安全隔离（见上文）。早期草稿的旧总数含已移除的后门用例，不作为本版结果。本版文档与版本已统一为 1.0.2；提交、打标签、推送与重载由后续发布分工执行，真实界面与端到端验收待做。
- **子 Agent 的模型与思考等级**：DSH 0.3.x 的 `subagent` 工具接受 `provider` / `model` / `reasoning_effort` 入参（`reasoning_effort` 需同时带前两者），但显式路由必须经过 Host 的「子智能体模型选择」设置授权；未授权时报 `child LLM route "…" is not allowed by the current subagent model selection setting`，`list_subagent_models` 返回 `(no LLM providers)`。前提与配置步骤见「子 Agent 模型路由配置」。`workerReasoningEffort` 只影响 L2 编排者派出的 `subagent`，不改主会话思考等级；只有模型目录明确支持且列出真实可选等级时才生效，不支持或暂不可知（含目录无元数据）不生成任何默认等级，指令与闸门统一要求省略 `reasoning_effort`。
- **L1 / L2 判定质量**依赖评审模型的输出稳定性；解析器容忍 ```json 代码块与前后解释文字，并对 `"level":"L1"` 做兜底正则；仍失败则 fail-open 并提示。
- **评审是独立模型调用**：默认 `maxTokens: 4096`、超时 45000ms；原始评审响应不写入对话历史。插件只把结构化路由记录与模型专用指令放进动态运行时上下文；记录随 runtime-context snapshot 持久化，并由客户端渲染为只读结果卡。推理模型的思考过程会占用输出预算，若所选模型思考链很长，结果卡仍可能显示「评审未完成」，可调高超时或改选评审模型。
- **切模型只在目标角色模型与当前会话模型不同时发生**，且选择是会话级持久的（见「快速上手」说明）。
- **断点续接的跨重启恢复依赖会话目录下的 `route-state.json`**（默认 `.agent-team/sessions/<sessionId>/route-state.json`）：仅 L1/L2 且 auto 模式的路由会落盘；会话没有可用工作目录时不写文件（同进程内恢复不受影响）。旧 `.agent-team/route-state.json` 仅在同 sessionId 时只读兼容。历史兜底扫描依赖运行时把路由上下文写入会话消息，个别版本可能不含该内容，属可接受的降级。**当前活跃路由**另存为同目录的 `active-route.json`，用于热重载/重启后无需 pre-step 即恢复闸门与完整指令；仅 auto/ok/L2 受硬拦，失效时会落盘 tombstone，历史兜底不能复活已失效的旧 L2。
- **侧边栏分工面板的数据来源**：分工表只在「当前这一轮」评审通过且确有分工计划（任务投影 `status=ok` 且 `plan` 非空）时才展示，内容来自当前会话工作目录下的 `progressFile`（同一会话且文件分工表非空时以文件为准、否则回落本轮路由记录）；L0/L1、尚未评审、评审失败、目标不可用或仅建议的新一轮不回显历史分工表，而由 `planEmptyNote` 给出对应当前回合的空态说明；共享进度文件的 meta 信息卡与子 Agent 列表（严格取本轮任务投影登记的 `childIds`）同样只随当前回合展示；面板已按用户要求移除产物索引 / 进度区卡片（最多显示前 400 行，每 4 秒轮询一次，可点「刷新」；手动刷新带三态反馈——「刷新中…」至少 0.9 秒 →「刷新完毕」1.5 秒 → 恢复，自动轮询不触发该节奏；三态由纯状态机驱动，「刷新中…」只由手动点击进入，初始加载与自动轮询不置忙碌态，任何误置都会自动回落，不会卡死）；子 Agent 实时状态来自浏览器端 `useSessions` 中的 `subagentCatalog` 投影与会话运行状态。面板按 Markdown 标题关键词与表格解析进度文件，手工改写成非标准格式的内容可能只显示在进度区。分工行状态与颜色：文件中有真实进展（已完成 / 失败 / 阻塞等）时直接展示；有子 Agent 证据时按实时状态显示（运行中蓝 / 已完成绿 / 失败红）；来自当前路由分工但尚无派发证据（无子 Agent、模型未记录）的行显示灰字「未开始」；纯文件行且无进展时显示灰字「待分派」；文件里的「进行中 / 运行中」声明若无子 Agent 证据支撑也按「未开始」展示，不会虚标进展。
- **用量统计的数据来源与边界**：模型与 Token 来自 DSH 会话事件的 `assistant/message`（`message.source` 与 `usage`），由 Host 侧 `sessionProjections` 投影按会话累计后经 `useProjection` 推到面板；不发起额外网络或计费请求。面板在存在缺量（「用量未上报」）时会按面板节奏自动补读投影、补齐后自动停止，任务结束后模型与用量自行落地。v1.2.0 之前的历史任务没有评审用量记录，显示「用量未上报」而非 0；被中断的回复按已上报部分累计；子 Agent 未上报用量的回复只标记缺失。分工行的模型归属按「[分工N] 角色名」严格匹配（编排指令已要求这样命名子 Agent），无法唯一关联时显示「未关联，见下方子 Agent」，不会猜测归属；外部/一次性子 Agent 或旧版本历史按实际可见数据展示。父会话用量读取失败时显示重试提示。
- **界面与端到端验证程度**：v1.0.0 的历史实测已完成 L0/L1/L2 评审、模型切换、子 Agent 委派、进度文件与 fail-open；当时设置页、侧边栏分工面板及更新后的路由结论的桌面端视觉验收受 CUA `getApp` 超时限制。v1.01 已用 `node --test test/host.test.mjs test/client.test.mjs` 验证 18 项 Host/Client 回归测试全部通过，并在真实 DSH Desktop 中热重载为 `enabled: true`、`fiberPhase: active`；新结果卡的真实桌面端视觉与交互走查仍未完成，见 [docs/DETAIL.md](docs/DETAIL.md) 第 13 节。如果遇到界面或行为异常，请带 DSH 版本与复现步骤反馈。
- 本插件使用非公开稳定性承诺的 DSH 插件接口（`agent/pre-step` waterfall、`tools/pre-execute` waterfall、`systemPrompt.context`、`uiConversation` 事件定义、`conversation.chat.node` 插槽、`configForms`、`settings.section`、`window.__ModuleLoader__` 等），DSH 升级后可能需要适配。

## 贡献

- 欢迎提交 Issue 反馈兼容性问题、评审提示词改进建议与新功能想法；PR 请保持改动聚焦，并同步更新相关文档。
- 开发时请保留 `docs/DETAIL.md` 中记录的时序约束：`pre-step` 内 `model.select` 不改变当前轮；reject 后需自行重投原消息。
- 提交前请执行 `npm test`（或 `node --test test/host.test.mjs test/client.test.mjs test/resume.test.mjs test/usage.test.mjs`），并确保未包含 `node_modules/`、`.agent-team/`、日志或任何密钥（`.gitignore` 已排除常见项）。v1.0.2 在本地 Node v24.21.0 下四文件共 115/115 通过。

## 许可证

[MIT](LICENSE) © 2026 dsh-Better-Agents-Collaboration contributors

## 版本记录

详见 [CHANGELOG.md](CHANGELOG.md)。当前版本：`v1.0.2`（2026-12-21；开发期 1.1.x–1.3.x 迭代编号已全部并入 1.0.0 基线）。

**版本规则**（2026-12-16 起）：小更新（修复、小改进）修订位 +1 —— 1.0.1、1.0.2……；大更新（架构改动或其他重大更新）次版本位 +1 —— 1.1.0，其后的小更新依次 1.1.1、1.1.2……。**显示规则**：版本号一律完整写成三段「主版本.次版本.修订号」，保留两个小数点，不省略第二个点，不写成 1.00、1.01、1.1、1.11 之类的压缩形式。
