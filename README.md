# 多Agent协作增强 · dsh-Better-Agents-Collaboration

![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)
![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-0.3.0--rc.2-1f6feb)
![Version](https://img.shields.io/badge/version-v1.0.1-success)
[![GitHub](https://img.shields.io/badge/GitHub-Longqi789%2Fdsh--Better--Agents--Collaboration-181717?logo=github)](https://github.com/Longqi789/dsh-Better-Agents-Collaboration)

> 让 DeepSeek Harness Desktop 的多 Agent 协作从「不主动、不明显」变成「每个任务先评审并及时调用」。

**English overview** — A plugin for DeepSeek Harness Desktop that reviews every new user task with a Pro-tier model, routes it across three tiers (L0: keep the current model / L1: switch to a worker model such as Flash and solve solo / L2: switch to an orchestrator model and dispatch subagents with a shared progress file), and shows the verdict and proposed division of work as a read-only result card in the conversation, without adding user messages or interrupting the session. Three role models are configurable from a dedicated Settings page, and a right-sidebar **Multi-Agent Board** shows the plan, live subagent statuses, the artifact index and the shared progress log.

---

## 为什么需要它

DSH Desktop 已内置 `subagent`、`agent-team` 等多 Agent 能力，但何时使用、用哪个模型、怎么分工，默认既不主动也不显眼。本插件把它做成一条自动链路：

1. **省 Token**：琐碎任务直接放行，简单任务切 Flash 级模型单干，复杂任务由 Pro 级模型编排、子 Agent 执行；
2. **主动协作**：每个新任务开始时先评审，评审结论（需不需要多 Agent、理由、分工建议、实际使用模型）以只读结果卡显示在对话里，不追加用户消息，透明可控；
3. **分工可配**：评审 / 编排 / 工作三档角色模型都可以在设置页下拉选择，也可以留空让插件从 DSH 实时模型目录自动识别。

## 路由一览

| 等级 | 含义 | 执行模型 | 插件做什么 |
|---|---|---|---|
| **L0** | 不需要多 Agent | 你当前设置的模型（不切换） | 发布最新路由记录供结果卡展示，原消息原样继续 |
| **L1** | 简单任务，单模型可完成 | 工作模型（默认自动识别 Flash 级） | 切换到工作模型，注入「直接完成、不要调用 subagent」的执行指令 |
| **L2** | 复杂任务，需要分工/并行 | 编排模型（默认自动识别 Pro 级） | 切换到编排模型，向其提供分工建议与编排指令，初始化共享进度文件，编排指令要求主 Agent 必须用 `subagent` 实际分派各分工（禁止代做；支持 model/provider 时强制指定工作模型）；结果卡展示建议分工 |

特殊模式与兜底：

- **`mode=advice`（仅建议）**：只给出评审建议与推荐模型，不切换模型、不注入执行指令。
- **fail-open**：评审超时、抛错、输出无法解析或评审模型未返回正文时，不阻塞任务，沿用当前模型继续执行，并在结果卡中显示【评审未完成】及原因。
- **跳过**：去除空白后短于 `minReviewChars` 的纯文本、命中 `skipPatterns` 正则的消息（默认包含常见寒暄与确认）、由子 Agent 发起的轮次和工具续步不会触发评审；被跳过的新用户消息不会沿用上一任务的评审卡或内部指令。
- **断点续接**：会话因余额不足、断网等中断后，发送「继续 / 接着 / 接续」等续接指令时，自动恢复中断前的路由等级与子 Agent 分工继续推进，而不是按孤立短消息重新评审；与任务无关的新消息（如「你好」）仍会正常重新评审。详见下方「断点续接」一节。

## 功能特性

- **每个新任务主动评审**：监听 `agent/pre-step`（waterfall），仅对 `step=1` 的新用户输入生效，不干扰工具调用续步。
- **三档模型自动分流**：L0 / L1 / L2 规则写在评审系统提示与路由逻辑中。
- **设置页可配置**：`设置 → 多Agent协作增强`，17 个配置字段全部热更新，保存即生效。
- **断点续接恢复**：上一轮 L1/L2 路由落盘 `.agent-team/route-state.json`（与共享进度文件同目录）；会话中断或 DSH 重启后发送续接指令，无需重新评审即可恢复原路由、分工与进度文件，结果卡以「L2 · 续接」标识。
- **只读评审结果卡**：对话中以独立卡片显示是否选择多 Agent、评审理由、实际/建议执行模型；L2 另显示建议分工、子 Agent 建议工作模型与共享进度文件路径。卡片不追加 `role=user` 的结论或指令，不承担输入、发送、切换模型或启动子 Agent 等操作。
- **共享进度**：L2 任务在会话工作目录下创建 `progressFile`（默认 `.agent-team/PROGRESS.md`），含分工表、产物索引、进度区；`autoLog=true` 时自动记录每个子 Agent 的启动、结束状态与最后摘要。
- **右侧边栏分工面板**：右侧边栏引导页新增「多Agent分工面板」入口，集中展示评审分工表与子 Agent 实时状态（运行中 / 等待启动 / 已结束），按用户要求精简（不再展示产物索引与进度区卡片）；每 4 秒自动刷新，支持手动刷新、嵌套子 Agent 与空态提示。评审分工表只展示当前这一轮：仅本轮评审通过且确有分工计划（L2 自动模式）时才显示；L0/L1、尚未评审、评审失败、目标不可用或仅建议的新一轮不回显历史分工表，而是按当前回合给出空态说明（如 L1 显示「当前会话不需要使用多 Agent（L1 工作模型单干），未进行评审分工。」）。分工状态三色区分：已分派未完成 = 蓝框蓝字「进行中」，已完成 = 绿框绿字「已完成」，失败 / 阻塞 = 红框红字，未分派 = 灰字「待分派」。
- **模型与 Token 用量**：分工面板顶部按「评审 / 编排（或主会话）」分列实际执行的模型与累计 Token 消耗（含缓存输入与输出，以「Token / 万 Token」展示，不做金额换算、不发起额外计费查询）；每个分工名称下方以小字显示该分工实际使用的模型，完成后显示其累计 Token；数据来自 DSH 会话事件（`assistant/message` 的 usage），子 Agent 按子会话独立累计，并行完成顺序不同也不会串账。
- **中英文元数据与图标**：`locale/zh.json`、`locale/en.json`、`icon.svg`。

## 环境要求与兼容性

| 项目 | 要求 |
|---|---|
| 宿主 | DeepSeek Harness Desktop `0.3.0-rc.2`（本版本实测环境） |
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
   - 或在 DSH 0.3.0-rc.2 中调用插件管理工具：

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

注意：`allowedModels` 里的 provider id 必须与运行中注册的渠道一致，过期 id（如旧的 `ds4`）会造成「(no LLM providers)」与派发报错；L2 编排指令传给 `subagent` 的 `provider` / `model`（来自 `workerProvider` / `workerModel`）必须落在该允许列表内。`enabled: false` 时显式选择仅允许父 Agent 当前路由，其余路由同样报错。

> **本插件会自动维护该白名单（1.0.1 起）**：插件加载后、以及每次模型预步前，会读取「设置里已配置的所有 provider / 模型」并自动写入 Host 的「子智能体模型选择」白名单（`allowedModels`），同时强制开启 `enabled` 开关。因此切换 API key / 中转站后**无需**再回到「设置 → 子智能体」手工勾选——配置完成的模型就已自动在白名单内，官方 / 中转站 / 其他渠道随时可切换，子 Agent 显式路由不再报 `child LLM route "…" is not allowed`。上方的 yaml 仅作为「首启种子」，仍需保证 `allowedModels` 非空；运行期以插件自动同步为准（只在进程内存生效、不落盘，DSH 重启后插件会自动重新同步）。

## 快速上手

1. 启用插件并保持默认配置，发送一个普通任务（例如「你好」会被跳过；试试「帮我调研三个开源方案并对比，最后写一份报告」）。
2. 观察对话中出现的只读「协作路由评审」结果卡：
   - `L0 · 无需协作`：不需要多 Agent，沿用当前模型；
   - `L1 · 单干`：由工作模型单干（换用模型时显示切换来源/目标）；
   - `L2 · 多 Agent 协作`：启用多 Agent，展示编排模型、理由（及响应中的分工建议）、建议工作模型与共享进度文件。
3. 打开工作目录下的 `.agent-team/PROGRESS.md` 查看分工表、产物索引与子 Agent 自动记录。
4. 打开右侧边栏 →「多Agent分工面板」：查看解析后的分工表、子 Agent 实时状态（每 4 秒刷新，也可手动刷新）；面板顶部的「任务用量」卡分列评审与编排（或主会话）的模型与 Token 消耗，分工行下方显示各分工的模型与用量。
5. 如需固定模型：进入 `设置 → 多Agent协作增强`，为评审 / 编排 / 工作分别选择 provider 与模型后保存。

> 说明：`model.select` 是 DSH 的会话级持久选择（原生 `model/selection` 事件），会显示 DSH 自带的 `[model changed: ...]` 提示；后续轮次沿用该选择，直到你手动换模型或下一次路由再次切换。

## 配置项

所有字段均在 Host 侧通过 `@deepseek-ai/schemastery` 的 `.volatile()` 声明为可热更新配置，可在设置页即时修改。

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关；关闭后完全透明放行 |
| `mode` | `'auto'` | `auto` 自动分流并切换；`advice` 仅评审建议（不切换、不注入执行指令） |
| `reviewProvider` / `reviewModel` | `''` | 评审模型；两者都非空才生效，否则按规则自动识别 Pro 级 |
| `orchestratorProvider` / `orchestratorModel` | `''` | L2 编排模型；两者都非空才生效，否则自动识别 Pro 级 |
| `workerProvider` / `workerModel` | `''` | L1 执行模型与 L2 子 Agent 建议模型；两者都非空才生效，否则自动识别 Flash 级 |
| `verbose` | `true` | 是否在结果卡中展示 L2 的完整分工建议；不改变给模型的编排指令，也不删减持久化的路由记录 |
| `autoLog` | `true` | 是否把子 Agent 生命周期自动追加到共享进度文件 |
| `maxSubagents` | `4` | 写入 L2 编排指令的并行子 Agent 上限（1~12 的整数） |
| `reviewTimeoutMs` | `45000` | 评审超时（毫秒，2000~120000）；超时视为失败并 fail-open |
| `minReviewChars` | `4` | 去除首尾空白后短于该长度的消息跳过评审（0~500） |
| `progressFile` | `'.agent-team/PROGRESS.md'` | 共享进度文件路径（相对会话工作目录或绝对路径） |
| `skipPatterns` | 内置寒暄正则 | 每行一条 / `\|\|` 分隔的正则，命中即跳过评审；写 `(?!)` 可禁用跳过（清空保存则恢复默认） |
| `resumeRoute` | `true` | 断点续接恢复总开关：续接指令命中且存在可恢复路由时，直接恢复中断前的等级与分工，不重新评审 |
| `reviewHistoryTurns` | `6` | 评审提示词中携带的最近历史轮数（0~20）；非续接消息评审时附带上轮路由与对话历史，避免把续接误判为 L0 |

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
   ├─ L1 / L2 且目标角色模型 == 当前模型 → 本轮继续；L2 同时初始化共享进度文件
   └─ L1 / L2 且目标角色模型 != 当前模型
         → 同步返回 reject（本轮不产生模型请求、不写入用户消息）
         → 等待 idle → model.select(目标模型) → 用新 id 重投同一条用户消息
         → 新 turn step=1：按重投 id 命中 → enter，不再评审；刷新运行时上下文快照
                → 本轮由目标模型执行；L2 已初始化共享进度文件
```

- 评审与切换的依据、内核源码行号、边界情况与自测细节见 [docs/DETAIL.md](docs/DETAIL.md)。
- `pre-step` 中 `modelSelection` 在本轮进入 waterfall 前已捕获，因此切模型必须「reject + 重投」；被 reject 的 claimed 消息不会自动回滚，插件通过保留 `content` 与 `source`、仅生成新 `id` 的重投消息来保证不丢输入。
- 进度文件与子 Agent 日志均使用 `node:fs` 同步追加，所有失败都被捕获，不影响主流程。
- 插件只读取与写入会话工作目录下的进度文件；不发起额外网络请求、不收集遥测。评审调用复用 DSH 已配置的模型渠道（`ctx.llm.stream`）。

## 断点续接（会话中断后恢复）

**问题**：多 Agent 任务（L2）通常由编排模型先分派子 Agent。如果会话因余额不足、断网等原因中断，用户重新进入后发送「继续任务」——旧版插件会把这条短消息当作孤立输入，直接跳过或评审为 L0，中断前的子 Agent 分工与进度全部失效。

**v1.2.0 起的恢复机制**（三层来源，取最新）：

1. **内存**：同一 DSH 进程内，上一轮发布的路由记录直接可用；
2. **状态文件**：可恢复路由（auto 模式、`status=ok`、L1/L2）随发布写入 `.agent-team/route-state.json`（与 `progressFile` 同目录，按会话 ID 归属），DSH 重启后仍可读取；
3. **会话历史兜底**：扫描会话消息历史中的最后一条路由记录（`BA_COLLAB_ROUTE_V1` 前缀）。

**行为规则**：

- 纯续接指令（如「继续」「继续任务」「接着干」「接续」「continue」，词尾只允许语气词与标点）命中且存在可恢复路由时：**不重新评审**，直接恢复原等级、分工计划与共享进度文件；目标角色模型与当前模型不同时按常规「reject → 切模型 → 重投」时序切换。结果卡显示「L2 · 续接 / L1 · 续接」与中断前理由。
- 带新内容的续接消息（如「继续帮我写个爬虫」）、与任务无关的新消息（如「你好」）：不走快速路径，按常规流程评审；此时评审提示词附带最近几轮会话历史与上一轮路由记录，续接语义不会被误判为 L0，无关新话题才会按新任务降级。
- 恢复后共享进度文件 `PROGRESS.md` 按当前路由自动同步：同会话续接（`resumed=true`）保留各分工已写状态（含「已完成」）；跨会话（含打断后新会话续接）以及同一会话开启新一轮 L2（新的路由记录、非续接）都按当前分工重建分工表并置为「进行中」，上一轮的「已完成」不会带入本轮；产物索引与进度区内容保留，主 Agent 可无缝接续。
- 设置页「断点续接恢复」开关（`resumeRoute`）可关闭该行为；`reviewHistoryTurns` 控制评审提示词携带的历史轮数。

> 注意：`.agent-team/route-state.json` 是插件内部状态文件，随任务路由更新，请勿手工修改；删除它只影响跨重启续接，不影响插件运行。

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

- **子 Agent 的模型指定**：DSH 0.3.x 的 `subagent` 工具接受 `provider` / `model` 入参，但显式路由必须经过 Host 的「子智能体模型选择」设置授权；未授权时报 `child LLM route "…" is not allowed by the current subagent model selection setting`，`list_subagent_models` 返回 `(no LLM providers)`。前提与配置步骤见「子 Agent 模型路由配置」。
- **L1 / L2 判定质量**依赖评审模型的输出稳定性；解析器容忍 ```json 代码块与前后解释文字，并对 `"level":"L1"` 做兜底正则；仍失败则 fail-open 并提示。
- **评审是独立模型调用**：默认 `maxTokens: 4096`、超时 45000ms；原始评审响应不写入对话历史。插件只把结构化路由记录与模型专用指令放进动态运行时上下文；记录随 runtime-context snapshot 持久化，并由客户端渲染为只读结果卡。推理模型的思考过程会占用输出预算，若所选模型思考链很长，结果卡仍可能显示「评审未完成」，可调高超时或改选评审模型。
- **切模型只在目标角色模型与当前会话模型不同时发生**，且选择是会话级持久的（见「快速上手」说明）。
- **断点续接的跨重启恢复依赖 `.agent-team/route-state.json`**：仅 L1/L2 且 auto 模式的路由会落盘；会话没有可用工作目录时不写文件（同进程内恢复不受影响）。历史兜底扫描依赖运行时把路由上下文写入会话消息，个别版本可能不含该内容，属可接受的降级。
- **侧边栏分工面板的数据来源**：分工表只在「当前这一轮」评审通过且确有分工计划（任务投影 `status=ok` 且 `plan` 非空）时才展示，内容来自当前会话工作目录下的 `progressFile`（同一会话且文件分工表非空时以文件为准、否则回落本轮路由记录）；L0/L1、尚未评审、评审失败、目标不可用或仅建议的新一轮不回显历史分工表，而由 `planEmptyNote` 给出对应当前回合的空态说明；共享进度文件的 meta 信息卡与子 Agent 列表（严格取本轮任务投影登记的 `childIds`）同样只随当前回合展示；面板已按用户要求移除产物索引 / 进度区卡片（最多显示前 400 行，每 4 秒轮询一次，可点「刷新」；手动刷新带三态反馈——「刷新中…」至少 0.9 秒 →「刷新完毕」1.5 秒 → 恢复，自动轮询不触发该节奏；三态由纯状态机驱动，「刷新中…」只由手动点击进入，初始加载与自动轮询不置忙碌态，任何误置都会自动回落，不会卡死）；子 Agent 实时状态来自浏览器端 `useSessions` 中的 `subagentCatalog` 投影与会话运行状态。面板按 Markdown 标题关键词与表格解析进度文件，手工改写成非标准格式的内容可能只显示在进度区。分工行状态与颜色：文件中有真实进展（已完成 / 失败 / 阻塞等）时直接展示；有子 Agent 证据时按实时状态显示（运行中蓝 / 已完成绿 / 失败红）；来自当前路由分工但尚无派发证据（无子 Agent、模型未记录）的行显示灰字「未开始」；纯文件行且无进展时显示灰字「待分派」；文件里的「进行中 / 运行中」声明若无子 Agent 证据支撑也按「未开始」展示，不会虚标进展。
- **用量统计的数据来源与边界**：模型与 Token 来自 DSH 会话事件的 `assistant/message`（`message.source` 与 `usage`），由 Host 侧 `sessionProjections` 投影按会话累计后经 `useProjection` 推到面板；不发起额外网络或计费请求。面板在存在缺量（「用量未上报」）时会按面板节奏自动补读投影、补齐后自动停止，任务结束后模型与用量自行落地。v1.2.0 之前的历史任务没有评审用量记录，显示「用量未上报」而非 0；被中断的回复按已上报部分累计；子 Agent 未上报用量的回复只标记缺失。分工行的模型归属按「[分工N] 角色名」严格匹配（编排指令已要求这样命名子 Agent），无法唯一关联时显示「未关联，见下方子 Agent」，不会猜测归属；外部/一次性子 Agent 或旧版本历史按实际可见数据展示。父会话用量读取失败时显示重试提示。
- **界面与端到端验证程度**：v1.0.0 的历史实测已完成 L0/L1/L2 评审、模型切换、子 Agent 委派、进度文件与 fail-open；当时设置页、侧边栏分工面板及更新后的路由结论的桌面端视觉验收受 CUA `getApp` 超时限制。v1.01 已用 `node --test test/host.test.mjs test/client.test.mjs` 验证 18 项 Host/Client 回归测试全部通过，并在真实 DSH Desktop 中热重载为 `enabled: true`、`fiberPhase: active`；新结果卡的真实桌面端视觉与交互走查仍未完成，见 [docs/DETAIL.md](docs/DETAIL.md) 第 13 节。如果遇到界面或行为异常，请带 DSH 版本与复现步骤反馈。
- 本插件使用非公开稳定性承诺的 DSH 插件接口（`agent/pre-step` waterfall、`systemPrompt.context`、`uiConversation` 事件定义、`conversation.chat.node` 插槽、`configForms`、`settings.section`、`window.__ModuleLoader__` 等），DSH 升级后可能需要适配。

## 贡献

- 欢迎提交 Issue 反馈兼容性问题、评审提示词改进建议与新功能想法；PR 请保持改动聚焦，并同步更新相关文档。
- 开发时请保留 `docs/DETAIL.md` 中记录的时序约束：`pre-step` 内 `model.select` 不改变当前轮；reject 后需自行重投原消息。
- 提交前请执行 `npm test`（或 `node --test test/host.test.mjs test/client.test.mjs`），并确保未包含 `node_modules/`、`.agent-team/`、日志或任何密钥（`.gitignore` 已排除常见项）。

## 许可证

[MIT](LICENSE) © 2026 dsh-Better-Agents-Collaboration contributors

## 版本记录

详见 [CHANGELOG.md](CHANGELOG.md)。当前版本：`v1.0.1`（2026-12-18；项目尚未正式发布，开发期 1.1.x–1.3.x 迭代编号已全部并入 1.0.0 基线）。

**版本规则**（2026-12-16 起）：小更新（修复、小改进）修订位 +1 —— 1.0.1、1.0.2……；大更新（架构改动或其他重大更新）次版本位 +1 —— 1.1.0，其后的小更新依次 1.1.1、1.1.2……。**显示规则**：版本号一律完整写成三段「主版本.次版本.修订号」，保留两个小数点，不省略第二个点，不写成 1.00、1.01、1.1、1.11 之类的压缩形式。
