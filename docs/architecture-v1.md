# Flint V1 架构设计与规划 — Pi-Native 极简核心版

> **阶段定位**：V1 是 Flint 当前立刻落地的核心架构——**全栈 TypeScript、单包清爽工程、零数据库、零重前端**。基于 `@mariozechner/pi-coding-agent` SDK（底层 `pi-agent-core` + `pi-ai`）直连多厂商模型，彻底省去重复造轮子的工程税，把 100% 精力聚焦在 AI-Native 最具壁垒的内核上：**Agent 角色拓扑、反应式多 Agent 调度、物理信息边界隔离、实锤动态验证与实时人机 Steer 交互**。
>
> 后续向多 Harness（Claude Code / Codex / ACP）与 Web 工作台的演进蓝图见：[docs/architecture-v2.md](./architecture-v2.md)。

---

## 1. 设计公理与“去工程惯性”边界

### 1.1 五条不可动摇的公理

1. **控制权归模型，物理边界归代码**：绝不为静态审计引入 LSP、向量库 RAG、预建调用图、硬编码多阶段切片状态机或正则拼链词表。
2. **绝不人为阉割强模型能力**：模型输出 Token 长度透传不设低上限；取消抠门的小步数死限，改用全场总预算/墙钟 + 单子代理软水位兜底；工具超长输出无损落盘按需查阅；容器内给足内存与合理超时。
3. **把自由留给单 Agent 探索，把纪律钉死在 Agent 间信息边界**：单 Agent 查代码、追链、写临时分析脚本完全自由；Agent 之间**严禁自由私聊（Zero Free A2A）**，通过物理分区黑板与零历史异构证伪隔绝错误放大与阴性传染。
4. **验证必须诚实三态 + 确定性验真**：严格输出 `CONFIRMED` / `REFUTED` / `ENV_BLOCKED`，严禁把环境受阻当误报静默删洞；实锤结论必须通过 Flint 引擎独立断网复跑 PoC 验真。
5. **只造安全独有的护城河，绝不重造通用基础轮子**：直接复用 `pi-coding-agent` SDK 原生基础工具与多模型网关，只做薄层沙箱 `operations` 守卫与安全原生编排。

### 1.2 V1 明确砍掉的 7 处“工程惯性”

| 砍掉的过早工程化 | V1 的极简 AI-Native 替代方案 |
| :--- | :--- |
| 开局建 8 包 Monorepo + SQLite + 7 页 Web | **单包 TypeScript 工程**；`/audit` 目录 + `events.jsonl` 本身就是持久化存储；先用低噪交互终端 TUI 把核心交互磨利 |
| 一上来塞 7 个预定义角色（含修复官/复盘官） | **极简 4 角色**：`Lead` / `Investigator` / `Adversary` / `Verifier`；`Patcher` 与 `Reflector` 归 V2 |
| 写死“Tier 2 筑巢 → Tier 3 容器”固定双段流水线 | **轻量优先、按需升重**：局部脚本能在断网容器秒验就直接打；真需装依赖起服务才按需调 `sandbox_prepare` 一次出快照 |
| 重造 `read/grep/find/write/edit/bash` 基础工具 | 直接复用 `pi-coding-agent` 原生工具工厂，仅注入薄层 `operations` 沙箱与黑板守卫 |
| 造阻塞式 `await_agents` 与轮询循环 | 直接吸收 **T3 Code + Paseo 反应式唤醒**：子代理异步运行，Lead 结束本轮进入 `waiting_for_children`，有事件或人类 `Steer` 立即唤醒 |
| 造 AST 代码覆盖率评分器与 20 字段重黑板 Schema | 黑板全是**自由 Markdown**（只要求真实 `file:line` 锚点）；覆盖率仅用轻量 `Set` 统计，每轮附 **3 行零触达目录与预算事实** |
| 把“有界答辩”写成硬编码状态机 | 证伪官只输出 `PASS / REJECT / NEED_EVIDENCE`，由 Lead 结合预算自主决定是否补查；代码只硬锁**单条 claim 最多重提交 1 次** |

---

## 2. 深度吸收前沿开源设计：Multica × T3 Code × Paseo

Flint V1 的多 Agent 调度与交互内核不拍脑袋发明，直接吸收当前最前沿通用 Agent 编排项目已经打磨成熟的 5 项机制：

| 前沿项目 | 吸收的核心调度/协作机制 | 在 Flint V1 中的精确落地 |
| :--- | :--- | :--- |
| **T3 Code** | **父生命周期三态**（`working` / `waiting_for_children` / `result_available`）+ **异步委托禁轮询**（`delegate_task` 异步派发、`task_status` 仅按需查、`task_cancel` 止损） | Lead 派发并发子代理后自然结束本轮并进入 `waiting_for_children`（零 Token 消耗、不占阻塞工具帧）；**绝不循环轮询**，子代理完成或人类发 `Steer` 时由调度器立即唤醒新轮次 |
| **Paseo** | **反应式完成通知（`notifyOnFinish`）** + **三档运行中消息投递（`queue` / `steer` / `interrupt`）** + **双层确定性验证（Loop `--verify-check` + 异构 Committee）** | `spawn_agent` 默认 `notifyOnFinish: true`；`send_agent_prompt` 支持 `queue / steer / interrupt` 精确语义（含未读 `steer` 防丢失处理）；`Verifier` 产出 PoC 后先跑 Flint 确定性断网复跑检查 |
| **Multica** | **显式任务队列状态机**（`queued → running → completed / failed / cancelled`）+ **并发槽位上限（`max_concurrent_agents`）自动回填** | Lead 可一轮同时派发多路调查，超并发上限自动入队 `queued`、绝不把 API 打成 429；任一槽位释放或被取消瞬间自动补位 |
| **Paseo + T3 Code** | **Profile 启动配置集与动态能力发现** | 角色身份与模型解耦：用声明式配置绑定 `model / thinking / skills`，启动时做异构模型家族校验 |
| **Pi (`pi-coding-agent`)** | **工具定义与执行操作分离（`create*Tool(..., { operations })`）+ `ResourceLoader` + `transformContext`** | 零重写基础工具，薄换 `operations` 实现沙箱与黑板边界；自定义 `ResourceLoader` 物理屏蔽 `/repo` 恶意 `AGENTS.md` |

---

## 3. 核心 4 角色体系与契约红线

每个角色只因为**不可合并的物理权限边界或对立认知立场**而存在，系统提示词控制在 200~400 字终态契约：

| 角色 | 生命周期与并发 | 默认模型路由 | 物理权限边界 | 核心职责与禁区 |
| :--- | :--- | :--- | :--- | :--- |
| **1. Lead（总审计官）** | 全程 1 个，长生命周期（上下文达 70% 时基于黑板无损检查点重载） | 强全局推理模型 | 只读 `/repo`；可读本轮全黑板；仅写 `/audit/facts` 与自身 `notes/lead.md`；**独占子代理控制原语** | 制定探索策略、盯 3 行遥测、吸收人类 `Steer` 并级联控子代理、做根因去重、动态派发调查/证伪/验证、决定收兵。**绝不亲自深潜读大源码文件**。 |
| **2. Investigator（通用调查员）** | 按需并发（受 `max_concurrent_agents` 调度），交卷即焚 | 高性价比长上下文强模型 | 只读 `/repo` 与 `/audit/facts`；追加 `/audit/claims`；**仅读写自身私有 `notes/<agent_id>.md`**（物理不可见他人笔记） | 不设漏洞类型头衔；领 3 行简报跨文件深挖到底；发现客观机制/破口写 `facts/`，发现完整可达漏洞投 `claims/`，交 3 行回执退出。 |
| **3. Adversary（独立证伪官）** | 每条候选 claim 独立拉起 1 个，零共享历史 | **强制优先异构模型家族**（单模型时显式标同源告警） | 只读 `/repo`、`/audit/facts` 与目标单条 `claim`；**物理不暴露 `/audit/notes/`**；仅写单条裁决结果 | **怀疑论防守立场**：默认假设调查员错了，从零读源码查前置校验/中间件/框架默认防护；输出 `PASS` / `REJECT(附反证锚点)` / `NEED_EVIDENCE(附精确缺口)`。 |
| **4. Verifier（实战验证官）** | 每条穿过 `Adversary` 的高危洞独立拉起 1 个 | 强编码与调试模型 | Docker 隔离容器（`/repo` 只读、`/work` 可写、PoC 执行强制 `--network none` 或 `--internal` 无外网） | **红队攻击手立场**：轻量局部验证优先，必要时按需 `sandbox_prepare` 建快照复跑；交付可独立重跑 PoC 并经 Flint 确定性复跑验真；**强制诚实三态**。 |

**角色契约三条红线（防提示词退化为死板状态机）**：
1. **反检查清单**：严禁在 Lead 提示词里写死“第一步列目录、第二步扫 OWASP Top 10”等固定剧本，只声明终态目标与预算意识；
2. **宁缺毋滥**：Investigator 投进 `claims/` 的每条声明必须给出**端到端可达路径（入口 → 信任边界跨越 → 汇点，全带 `file:line`）+ 明确攻击前提与收益**，禁止投递“建议加固/潜在代码异味”；
3. **源码举证责任**：Adversary 严禁凭空猜“框架可能默认有保护”就 `REJECT`，必须给出源码或配置的真实 `file:line` 反证。

---

## 4. 反应式多 Agent 调度与交互架构

```mermaid
flowchart TD
    USER["人（启动 / 运行中实时 Steer / 事后单洞追问）"]

    subgraph SCHED["Flint 反应式调度器 (Scheduler & EventBus)"]
        Q["任务队列 (queued → running → done/cancelled)<br/>并发槽位上限 + 429 指数退避 + 双层预算守护"]
        WAKE["四源反应式唤醒引擎<br/>1. 子代理完成/报错/新Claim · 2. 人类Steer(最高优)<br/>3. 预算/墙钟软阈值 · 4. 异常超时"]
    end

    LEAD["Lead 总审计官<br/>状态: working ⇄ waiting_for_children → completed"]

    subgraph BB["/audit 物理三分区黑板（防冲突 · 防污染 · 零重 Schema）"]
        FACTS["facts/ F-xxx.md<br/>只增不覆盖 · 全局可读"]
        CLAIMS["claims/ C-xxx.md (.v2上限)<br/>落盘不可变 + 阳性标题索引"]
        NOTES["notes/{agent_id}.md<br/>按代理私有隔离 · Adversary与下轮物理屏蔽"]
        VER["verified/ C-xxx/<br/>三态裁决 + PoC + 独立复跑日志"]
        LOG["events.jsonl + logs/<br/>全事件追加 + 工具输出无损落盘"]
    end

    INV["Investigator 池 (Pi SDK + bwrap/只读Docker)"]
    ADV["Adversary 池 (异构模型 + 零历史 + 无notes)"]
    EXP["Verifier 池 (Pi SDK + Docker断网 + 独立复跑)"]

    USER <-->|"queue / steer / interrupt"| WAKE
    WAKE <--> LEAD
    LEAD -->|"spawn / send_prompt / inspect / cancel"| Q
    Q --> INV & ADV & EXP
    INV & ADV & EXP -->|"notifyOnFinish 事件"| WAKE

    INV --> FACTS & CLAIMS & NOTES
    FACTS -.->|"跨模块异步拼链"| INV
    CLAIMS --> ADV
    ADV -->|"PASS / REJECT / NEED_EVIDENCE"| WAKE
    EXP --> VER
```

### 4.1 调度器关键机制（防止实战翻车）

1. **零阻塞反应式唤醒（取代笨重 `await` 与轮询）**：
   * Lead 在一轮内可连续调用多次 `spawn_agent` 并行派出多路任务，随后自然结束本轮思考；
   * 调度器检测到仍有活跃子代理，将 Lead 置为 `waiting_for_children`（不结束整场审计，不烧任何 Token）；
   * 只要发生以下任一事件，调度器立即开启 Lead 的新一轮并注入结构化事件摘要 + 最新 3 行物理遥测：
     1. 任意子代理进入终态（`completed` / `failed` / `cancelled`）或投递新 `claim`；
     2. **人类实时 `Steer` 到达（最高优先级）**——Lead 瞬间醒来，可直接调用 `cancel_agent` 止损或 `send_agent_prompt(behavior: "steer")` 级联转向正在跑的子代理；
     3. 全场或子代理触及预算/墙钟软警告阈值（80%）。
2. **消息投递三语义（吸收 Paseo）**：
   * `queue`（默认）：等目标 Agent 本轮结束再送达，保证送达；
   * `steer`：在目标 Agent 下一次工具执行结束后、下次调 LLM 前插入转向指令（不丢已做工作）；若目标 turn 在读到 steer 前恰好结束，调度器自动将其转为 `queue` 投递防消息丢失；
   * `interrupt`：立刻中断当前 turn 与正在执行的子进程，带新指令开启新 turn；
   * **信息边界铁律**：对 `Adversary` **禁止 `steer` 诱导**，只允许 `cancel_agent` 止损，死守独立反方纯粹性。
3. **黑板防竞态与防污染规则**：
   * `facts/`：自动递增分配 `F-001-<slug>.md`，禁止覆盖已有文件；
   * `claims/`：自动递增分配 `C-001.md`，落盘即物理不可变；Lead 结合 `NEED_EVIDENCE` 决定补证时仅允许提交 `C-001.v2.md`（硬锁最多 1 次重提）；同时自动维护极简阳性标题索引（仅 ID + 标题 + 锚点）供 Lead 做同根因去重；
   * `notes/`：按 `agent_id` 命名（`notes/<agent_id>.md`），`FlintReadOperations` 阻止任何 Investigator 读取其他 Investigator 的笔记，彻底消灭同轮阴性偏见传染；
   * `events.jsonl`：每次派生、落盘、裁决、费用与人类指令实时追加写入，天然支持 **`flint resume <audit-dir>` 零数据库断点续跑**（扫描磁盘现存产物生成精简恢复简报，直接唤醒新 Lead 接续）。
4. **双层预算守护与单模型诚实降级**：
   * 全场总预算 + 总墙钟时间 + 单子代理软水位（达 80% 发软提醒要求落盘交卷，100% 优雅终止并保留其已写黑板产出）；
   * 配置 ≥2 个模型家族时强制 `Adversary` 走异构家族；仅配置单模型时允许运行，但终端与报告头显式输出**同源证伪告警**，同时依然严格执行零历史与屏蔽 `notes/`。

---

## 5. 工具体系：100% 复用 Pi 原生基础工具 + 仅写 6 个安全编排 `customTools`

V1 直接基于 `@mariozechner/pi-coding-agent` SDK（`createAgentSession`），**绝不重复造基础文件与命令工具**，仅通过 Pi 原生 `operations` 注入薄层安全与遥测守卫：

### 5.1 复用 Pi 原生 6 个基础工具 + 薄层 `operations` 守卫

| Pi 原生工具工厂 | 注入的薄层 `FlintOperations` | 解决的安全与工程痛点 |
| :--- | :--- | :--- |
| `createReadTool`<br>`createGrepTool`<br>`createFindTool` | `FlintReadOperations` | ① 所有路径强制 `fs.realpath()` 校验，严防仓库内软链接逃逸到宿主敏感文件或越权读 `notes/`；<br>② 自动记录已触达源文件路径集合（零解析成本驱动 3 行遥测）；<br>③ 复用 Pi 原生行号切片、二进制检测与安全截断。 |
| `createWriteTool`<br>`createEditTool` | `FlintBlackboardOperations` | ① 静态角色物理禁止写 `/repo`；<br>② 强制 `facts/` 只增、`claims/` 不可变、`notes/` 仅写自身 `<agent_id>.md`；<br>③ `Verifier` 自动路由至 Docker 容器内 `/work`（写 PoC）及宿主机 `/audit/verified/`（写结论）。 |
| `createBashTool` | `FlintSandboxBashOperations` | ① 复用 Pi 原生流式输出、超长日志无损落盘与取消时整棵进程树清理；<br>② **静态角色**：走 `bwrap`（首选）或长驻只读断网 Docker 容器（自动回退，严禁静默宿主机裸跑），强制 `--unshare-net` + `--clearenv`（宿主 LLM API Key 永不进子进程）；<br>③ **`Verifier`**：直接走断网 Docker 容器执行，模型使用最熟悉的原生 `bash` 即可操控隔离靶场。 |

**额外硬防线（`ResourceLoader`）**：向 `createAgentSession` 传入自定义 `ResourceLoader`，**彻底禁读 `/repo` 内自带的任何 `AGENTS.md` / `CLAUDE.md` / hooks / extensions / skills**（防恶意目标仓提示词注入）；仅加载 Flint 角色契约、审计者显式传入的外部业务边界文件，以及按渐进披露原则注入目录索引的可选只读 Skills。

### 5.2 Flint 独有的 6 个纯业务逻辑 `customTools`

所有工具处理器均写成无框架依赖的纯 TypeScript Handler + JSON Schema（为 V2 直接套 MCP Server 留好零成本接缝）：

| 工具名 | 所属角色 | 参数与行为 |
| :--- | :---: | :--- |
| **`spawn_agent`** | Lead | `{ role, brief, factPaths?, claimId?, profile?, model?, mode?: "async" \| "wait" }` — 默认异步 `notifyOnFinish: true` 入队调度，立刻返回 `{ agentId, status: "queued" \| "running" }`。 |
| **`send_agent_prompt`** | Lead | `{ agentId, message, behavior?: "queue" \| "steer" \| "interrupt" }` — 运行中纠偏或续问子代理；对 `Adversary` 禁止 `steer`。 |
| **`inspect_agent`** | Lead | `{ agentId, includeRecentEvents? }` — 按需查看状态、已花费用、耗时、近期动作与最终回执（契约明确禁止轮询，静待反应式唤醒）。 |
| **`cancel_agent`** | Lead | `{ agentId, reason }` — 取消排队任务或立刻中断运行中代理并清理沙箱子进程树。 |
| **`probe`** | Investigator | `{ question, scopePaths? }` — 限 1 层的极轻只读同步小探针，用于深追跨文件辅助函数时的上下文折叠，防无限套娃。 |
| **`sandbox_prepare`** | Verifier | `{ baseImage, setupScript, useInternalNetwork? }` — 仅当需要拉依赖/编项目/起服务时按需调用 1 次：受控联网完成构建并 `docker commit` 为只读快照镜像（同次审计内跨 Verifier 复用），随后强制切回 `--network none`（或 `--internal` 无外网多容器）打 PoC。 |

---

## 6. 实战验证闭环（Verifier）与确定性复跑

1. **两级按需验证梯队**：
   * **L1 局部代码级秒验（优先）**：Verifier 自选对应语言官方镜像（如 `node:22-slim`、`python:3.12-slim`、`golang:1.23`），只读挂载 `/repo`，直接 `--network none` 运行局部导入/测试触发真实目标代码；
   * **L2 按需一次性筑巢（Web / 完整服务洞）**：调用 `sandbox_prepare` 固化运行快照并复用，在 `--network none`（或需本地 DB/Redis 时的 `--internal` 无外网桥接）里起服务发真实请求。
2. **反作弊与确定性独立复跑（Deterministic Replay）**：
   * 严禁把漏洞逻辑抄进假服务自导自演（仅允许对外部不可达第三方 API 做最小桩）；
   * Verifier 提交 `CONFIRMED` 时必须落盘独立脚本 `/audit/verified/<claim-id>/poc.<ext>` 及复现命令；**Flint 运行时自动在全新断网容器里独立重跑一遍该脚本**，只有客观退出码与断言输出通过验真才正式晋升 `CONFIRMED`。
3. **快速止损与诚实三态**：
   * 环境搭建连续硬阻断（如缺私有库、闭源驱动、外部云密钥）立即退出并标为 **`ENV_BLOCKED`**（保留静态实锤地位 + 附缺失清单与 3 行研发自检命令）；
   * 若真实跑通代码但被运行时框架/校验彻底挡死，附日志标为 **`REFUTED`** 直接推翻静态误报。

---

## 7. 遥测感知、终端交互体验与单洞追问

* **每轮 3 行无侵入物理遥测（`transformContext`）**：绝不改动顶部静态 System Prompt（保 95%+ 前缀缓存），仅在最新消息末尾附 3 行客观事实：
  `[Telemetry] cost=$1.42/$5.00 | elapsed=4m12s | active=2 queued=1 | untouched_dirs=[webhooks/, pkg/crypto/] | claims=5(pass=2, reject=2, pending=1) confirmed=1`
* **低噪交互终端 TUI（解决多 Agent 刷屏灾难）**：
  * **顶栏（固定 2 行）**：总费用/预算、耗时、活跃/排队子代理数、`facts / claims / confirmed / env_blocked` 实时计数；
  * **主屏（折叠里程碑事件树）**：默认只打印结构化关键节点（派生、黑板落盘、证伪裁决、验证复跑结果），按键可随时切进看任意子代理的详细实时流；非交互/CI 环境自动降级为干净日志或 `--json`；
  * **底栏（常驻 `Steer >` 输入框）**：人类随时敲字回车实时转向 `Lead`，立即唤醒 `waiting_for_children` 并级联操控子代理。
* **核心 CLI 命令面**：
  * `flint doctor` — 一键自检 `bwrap` / Docker 沙箱可用性与已配置模型/异构状态；
  * `flint audit <repo> [--budget 5] [--context ./boundary.md] [--skills ./skills/]` — 零准备开扫，结束生成决策级 `/audit/REPORT.md`；
  * `flint audit <repo> --audit-dir <dir> --fresh-round --models ...` — 去锚定换模型复探（物理屏蔽旧 `notes/`，继承 `facts/` 与 `verified/`）；
  * `flint resume <audit-dir>` — 零数据库崩溃/中断续跑；
  * `flint ask <audit-dir> <claim-id> "<问题>"` — 带着单条漏洞上下文原地唤醒 `Adversary` / `Verifier` 追问复核。

---

## 8. 单包清爽目录结构与 V1 → V2 三条零负担接缝

```text
Flint/
├── docs/
│   ├── architecture-v1.md       # 本文档：V1 Pi-Native 极简核心架构
│   └── architecture-v2.md       # V2 多 Harness 全工作台演进架构
├── src/
│   ├── session/
│   │   ├── types.ts             # [接缝1] 极薄 AgentSession 接口（run/prompt/steer/interrupt/abort/subscribe）
│   │   └── pi-session.ts        # Pi SDK 实现（createAgentSession + 自定义 ResourceLoader + transformContext）
│   ├── scheduler/
│   │   ├── queue.ts             # Multica 风格任务队列（queued/running/done/cancelled + 并发信号量 + 429退避）
│   │   └── orchestrator.ts      # T3 Code/Paseo 风格反应式唤醒循环（waiting_for_children + 四源唤醒 + 双层预算守护）
│   ├── blackboard/
│   │   ├── store.ts             # /audit 三分区原子落盘（只增 facts / 不可变 claims / 私有 notes / 阳性标题索引）
│   │   └── events.ts            # [接缝2] EventBus + events.jsonl 持久化 + resume 恢复扫描器
│   ├── sandbox/
│   │   ├── static.ts            # bwrap → 长驻只读断网 Docker 自动探测与 --clearenv 执行
│   │   ├── docker.ts            # Verifier Docker 断网执行、sandbox_prepare 快照缓存与独立复跑验真
│   │   └── operations.ts        # 注入 Pi 原生工具的 FlintRead / FlintBlackboard / FlintBash Operations
│   ├── tools/
│   │   └── handlers.ts          # [接缝3] 6 个纯业务逻辑 Tool Handlers（V1 直挂 Pi customTools，V2 50行套 MCP Server）
│   ├── roles/                   # Lead / Investigator / Adversary / Verifier 终态契约与可选 Skills 渐进索引
│   ├── telemetry.ts             # 轻量文件触达 Set + 成本/时间聚合 + 3 行快照生成
│   ├── report.ts                # 决策级 REPORT.md 生成器
│   ├── config.ts                # 声明式角色/模型/异构策略配置加载
│   └── cli/                     # flint doctor / audit / resume / ask 与低噪固定栏交互终端
└── package.json
```

> **为什么 V1 升级到 V2 不需要推倒重写？**
> 1. `session/types.ts` 抽象好了 `AgentSession`，V2 在旁边加 `ClaudeCodeSession` / `CodexSession` / `ACPSession` 即可；
> 2. `blackboard/events.ts` 统一了 Action-as-Event 与 `events.jsonl`，V2 直接套 `apps/server` WebSocket 与 Web 工作台；
> 3. `tools/handlers.ts` 把 6 个安全编排工具做成纯 TS Handler，V2 套 50 行 `@modelcontextprotocol/sdk` MCP Server 就能让任意外部 Harness 原样调用！

---

## 9. V1 分期落地规划（3 个紧凑里程碑）

| 里程碑 | 核心交付 | 明确验收靶心 |
| :--- | :--- | :--- |
| **V1.1：极简内核、物理边界与反应式静态证伪** | • 单包 TS 工程 + `pi-coding-agent` SDK 封装（自定义 `ResourceLoader` + 复用原生 6 工具注入 `FlintOperations`）<br>• `bwrap` / 只读 Docker 静态沙箱 + `flint doctor`<br>• `/audit` 防冲突防污染三分区黑板 + `events.jsonl`<br>• 反应式调度器（`waiting_for_children` + 并发槽位队列 + `spawn / send_prompt / inspect / cancel`）<br>• `Lead` / `Investigator` / `Adversary` 契约 + 3 行遥测 | 一条 `flint audit <repo>` 零准备开扫真实多语言仓库，能稳定看到并发探索、跨文件 `facts/` 拼链、异构零历史 `Adversary` 精准杀误报、无轮询反应式唤醒与零触达目录补盲。 |
| **V1.2：人机 Steer 交互、断点续跑与去锚定复探** | • 低噪交互终端 TUI（固定状态条 + 折叠事件树 + 底部常驻 `Steer >` 随时唤醒 Lead 并级联控子代理）<br>• `flint resume` 零数据库中断续跑<br>• `--fresh-round` 屏蔽旧 `notes/` 异构复探<br>• 外部业务边界文件 + 可选只读 Skills 渐进披露<br>• 决策级 `REPORT.md` + `flint ask` 单洞原地追问 | 运行中发 `Steer` 能立刻唤醒挂起中的 Lead 并秒杀冗余子代理；中途 `Ctrl+C` 后 `resume` 无损接续；第 2 轮换模型家族能抓出第 1 轮漏洞；可针对单条结论原地追问源码依据。 |
| **V1.3：实战动态验证闭环与确定性复跑** | • Docker 断网验证器（L1 局部代码秒验 + L2 `sandbox_prepare` 快照复用 + `--internal` 多容器无外网）<br>• `Verifier` 角色契约 + 反作弊硬纪律 + 环境快速止损<br>• Flint 引擎独立断网复跑 PoC 确定性验真<br>• 严格三态落盘（`CONFIRMED` / `REFUTED` / `ENV_BLOCKED`） | 在真实开源漏洞项目上端到端跑通“零准备发现 → 静态证伪过关 → 断网打出 PoC → Flint 独立复跑验真”；同时验证强外部依赖真洞诚实输出 `ENV_BLOCKED` 绝不被误删。 |
