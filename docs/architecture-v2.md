# Flint V2 架构设计与演进路线 — 多 Harness 全工作台版

> **阶段定位**：V2 是 Flint 在 V1（[docs/architecture-v1.md](./architecture-v1.md)）核心 Agent 架构、黑板信息边界与实锤验证闭环充分打磨成熟后的**产品化与生态演进架构**。
>
> V2 全面吸收 **Multica、T3 Code、Paseo** 的多机控制面与多 Harness 编排范式：**彻底消除“内置引擎 vs 外部外挂”的割裂**，将 `Pi`、`Claude Code`、`Codex` 及通用 `ACP` 底座全部作为平等的 `HarnessAdapter` 接入，提供 7 页克制 Web 工作台、端到端最小修复闭环、定时/PR 持续巡检与多机/微虚拟机生产隔离。

---

## 1. V2 核心跃迁：从单底座核心到“安全原生多 Harness 控制面”

V1 专注用 `Pi` SDK 把审计内核本身做锋利；V2 解决的是**团队协作、全生态 Harness 红利吃透与大规模持续防守**三个进阶命题：

1. **不仅吃模型月更红利，连 Harness 月更红利一起白嫖**：
   * `Claude Code`（Anthropic 官方调优）、`Codex`（OpenAI 官方调优）、`Pi`（任意 API Key / 中转 / 本地模型全能通用）、以及所有支持 **ACP（Agent Client Protocol）** 的开源/商业 CLI（OpenCode、Gemini CLI 及未来一切新 Harness）一律平等接入；
   * 直接复用团队已有 Claude / ChatGPT 订阅与任意 API Key；同时天然免疫单厂内容风控（若某商业 Harness 在红队 PoC 验证上过度拒答，角色一键切给 `Pi + 开放/私有模型` 即可无痛绕过）。
2. **控制面与执行面彻底分离（吸收 Multica + Paseo）**：
   * 服务端控制面（`apps/server`）只管项目、任务台账、黑板视图与实时事件流；
   * 执行面通过本地或远端守护进程（Host Daemon，带 `{ serverId, agentId }` 精确寻址）落地沙箱与 Harness 进程，支持单机平滑扩展到多机/云端集群。
3. **按钮给效率，嵌入对话给灵气，专家能力渐进披露**：
   * 高频 80% 审计靠按钮/PR/定时一键自动触发、结论先行；
   * 关键 20% 人工纠偏与质询靠“实况台三档插话 + 漏洞卡片原地追问”无缝协同；
   * 角色自定义、Harness × 模型混编、可选技能库与全局专家命令行收进渐进披露层。

---

## 2. 从 V1 平滑演进到 V2 的三条物理接缝（零推倒重构）

V1 预留了三条极简、零额外复杂度的边界，使 V2 成为“向外长出壳层与适配器”，而非推翻重写：

```mermaid
flowchart LR
    subgraph V1["V1 已验证核心（零重写保留）"]
        ORCH["反应式调度器 + 并发槽位队列<br/>(waiting_for_children · queue/steer/interrupt)"]
        BB["/audit 三分区黑板 + events.jsonl<br/>(防冲突只增 / 不可变 claims / 私有 notes)"]
        HND["纯逻辑 Tool Handlers<br/>(spawn / send_prompt / inspect / cancel / sandbox_prepare)"]
        SBOX["沙箱引擎 + 独立 PoC 确定性复跑"]
    end

    subgraph V2["V2 增量扩展层"]
        MCP["Flint MCP Server<br/>(50行外包纯逻辑 Tool Handlers)"]
        ADAPT["平等 Harness 适配层<br/>Pi · Claude Code · Codex · 通用 ACP"]
        SRV["apps/server 控制面 + 多机 Host Daemon<br/>(WebSocket + SQLite 跨项目台账)"]
        WEB["apps/web 7 页克制工作台<br/>+ GitHub PR / Schedule / Heartbeat"]
        EXT["按需外挂角色 & 生产沙箱<br/>Patcher · Reflector · gVisor / Firecracker"]
    end

    HND --> MCP --> ADAPT
    ORCH --> ADAPT
    BB --> SRV --> WEB
    SBOX --> EXT
```

1. **接缝 1（`tools/handlers.ts` → `packages/mcp-bridge`）**：V1 已经将 `spawn_agent / send_agent_prompt / inspect_agent / cancel_agent / sandbox_prepare` 写成无框架依赖的纯 TS Handler，V2 只需外包一层标准 **Flint MCP Server**，即可让 Claude Code、Codex、OpenCode 等任意外部 Harness 原样获得跨 Harness 派单、实时遥测与断网靶场操控能力；
2. **接缝 2（`session/types.ts` → `packages/harness`）**：在 `AgentSession` 接口旁平行新增 `ClaudeCodeSession`、`CodexSession`、`ACPSession` 与能力自报 `CapabilityDescriptor`；
3. **接缝 3（`blackboard/events.ts` → `apps/server` + `apps/web`）**：V1 全部动作与遥测已沉淀为统一的 Action-as-Event 与 `events.jsonl`，V2 直接挂载 WebSocket 实时推送、SQLite 跨项目索引与 7 页 Web UI。

---

## 3. 多 Harness 平等适配层与角色解耦配置

### 3.1 平等 Harness 适配器矩阵

| Harness 适配器 | 底层通信方式 | 核心优势 | 能力自报要点 |
| :--- | :--- | :--- | :--- |
| **Pi** | `pi-coding-agent` SDK / RPC | 开箱零外部安装、全模型直连（DeepSeek/GLM/Qwen/私有部署）、原生 `operations` 沙箱嵌入 | 全模型列表、thinking 档位、原生 `steer / followUp / abort` |
| **Claude Code** | Claude Agent SDK / Stream-JSON | 官方深度调优的长程推理与缓存管理、直接复用现有订阅 | 模型选项、权限模式、原生 `steer` 与 MCP 挂载 |
| **Codex** | Codex App-Server / JSON-RPC | 官方深度调优的代码分析与补丁生成、直接复用现有订阅 | 模型、推理强度、`fast_mode` 等特性开关与 MCP 挂载 |
| **通用 ACP** | Agent Client Protocol (JSON-RPC over stdio) | 一套开放标准接入 OpenCode、Gemini CLI 及未来一切新 CLI | 按协议动态发现模型、能力开关与会话控制 |

### 3.2 四级动态级联配置（借鉴 Paseo Profiles + T3 Code 能力驱动 UI）

「角色身份」只定义逻辑立场、沙箱档位与黑板分区权限；运行配置完全解耦并按以下四级动态级联生效，前端绝不写死模型厂商名单：

`执行节点（本地 / 远端 Host） → 底层 Harness → 动态上报模型 → 思考强度 / 特性开关`

* **命名启动配置集（Profiles）**：像 Paseo 一样支持把常用组合存为带说明笔记（`notes`）的 Profile（如 `deep-hunter`、`claude-skeptic`、`local-verifier`），启动时具象化为底层运行参数，无隐藏隐式状态；
* **单角色多槽位策略**：支持“异构交叉（调查员与证伪官自动分属不同模型家族）”、“按轮换脑（外置去锚定循环自动切换模型家族）”与“运行时临时覆盖”；
* **跨底座统一可选 Skills**：默认可为空（零强制负担）；勾选后不把全文硬塞进系统提示词，而是统一以**只读目录映射到沙箱标准路径 + 上下文仅注入几行渐进披露目录索引**，一份 Skill 资产在 Pi / Claude Code / Codex / ACP 间 100% 通用。

---

## 4. 外部 Harness 与物理沙箱的协同架构（破解联网与断网悖论）

外部商业 CLI（如 Claude Code / Codex）自身需要联网连模型 API，但被审计代码与 PoC 执行必须与宿主机及外网严格隔离。V2 按沙箱档位精准切开边界：

```mermaid
flowchart LR
    subgraph T1["Tier 1: 静态探索隔离 (Bubblewrap / 轻容器)"]
        A1["角色: Lead / Investigator / Adversary"]
        A2["文件系统: /repo 只读 · /audit 按角色物理挂载(证伪官无 notes/) · 隐藏宿主敏感目录"]
        A3["网络与凭据: 仅放行本地 LLM Egress Proxy（沙箱内零真实 API Key）"]
    end

    subgraph T2["Tier 2: 靶场构建沙箱 (Docker · 按需仅跑1次)"]
        B1["受控出网（仅包源/依赖镜像）· 4~8GB 内存 · 宽松构建时长"]
        B2["产出: 固化只读运行快照 + 托管启动脚本与健康检查 (/audit/env/)"]
    end

    subgraph T3["Tier 3: 实战验证与修复沙箱 (Docker + gVisor / Firecracker)"]
        C1["角色: Verifier / Patcher（独立 Git Worktree）"]
        C2["完全断网（--network none 或容器间 --internal，零外网、零 API Key）"]
        C3["任意外部 Harness 经 Flint Sandbox MCP 远程操控，日志全量无损落盘"]
    end

    T1 -->|"穿过异构证伪的高危候选"| T2
    T2 -->|"复用到手活快照"| T3
    T3 -.->|"Patcher 写最小补丁 → Verifier 复跑原 PoC + 单测"| T3
```

* **静态探索（Tier 1）**：通过本地 **零凭据 LLM Egress Proxy**（真实 Key 留在宿主机代理，沙箱内只有哑 Token，仅转发指定 LLM API 域名，拒绝一切其他外联）+ 只读挂载 `/repo` + 按角色挂载 `/audit`，让外部 Harness 既能发挥原生 `rg`/Read 的极速，又物理杜绝代码注入窃取凭据或越界读 `notes/`；
* **动态验证与修复（Tier 2 / Tier 3）**：容器生命周期由 Flint Sandbox 引擎独立托管，**容器内零 API Key、Tier 3 彻底断网**；无论 Verifier / Patcher 绑定哪个 Harness，均经 `Flint Sandbox MCP` 操控容器执行命令与起停托管服务（借鉴 Paseo `workspace scripts` 托管端口与健康检查），命令输出由 Flint 侧无损落盘，绕过各 CLI 截断限制；云端多租户场景平滑切换 `gVisor (runsc)` 或 `Firecracker` 微虚拟机。

---

## 5. V2 新增的两枚按需外挂角色 & 自动化巡检

在 V1 的 4 个核心角色（`Lead / Investigator / Adversary / Verifier`）之外，V2 按真实研发交付闭环按需开放 **2 个独立物理权限的外挂角色**：

1. **最小修复官（Patcher）**：
   * **唯一拥有目标仓源码写权限的角色**，运行在独立隔离的 **Git Worktree**（吸收 T3 Code + Paseo Workspace 机制），绝不污染主工作区；
   * 针对实锤洞编写最小修复补丁后，**自动回流给 `Verifier` 重跑原 PoC（证明攻击彻底失效）+ 运行项目单测（证明业务无回归）**，交付可直接审阅合并的 Diff/PR；若同一处最小补丁同时封死多条告警，天然形成零误判的根因归并证据。
2. **离线复盘官（Reflector）**：
   * 脱离扫描热路径、低频离线运行；专吃历史实锤/运行时证伪日志与人工裁决反馈，生成项目攻略（业务边界与靶场避坑经验）的 **更新草案 Diff**；
   * **严禁自动生效**，必须经人类在「技能与边界」页审阅 Diff 审批后才生效。

**持续巡检自动化（吸收 Multica Autopilot + Paseo Schedules vs Heartbeats）**：
* **定时巡检（Schedule）**：每次触发**新开干净会话**，适合周度/版本发布前的全仓深度审计与异构复探；
* **持续跟进（Heartbeat）**：按周期**唤醒同一个长会话**，适合 PR 增量防守与修复分支回归跟踪；
* **Webhook / PR 联动**：GitHub/GitLab PR 自动触发聚焦变更边界的增量审计与实锤验证。

---

## 6. 前端 7 页克制 Web 工作台设计

底层统一遵守 **动作皆事件（Action-as-Event）**：页面按钮点击、实况台插话、漏洞卡片追问、专家全局对话与 CLI 命令在后端完全走同一套控制面事件总线。

| 左侧导航页 | 核心定位 | 关键功能与核心交互 | 吸收的前沿基因 |
| :--- | :--- | :--- | :--- |
| **1. 态势总览**<br>*(Overview)* | 决策级驾驶舱 | 30 字 AI 态势定调（杜绝假安全分）；**严重度 × 证据确定度** 二维矩阵；盲区与环境受限诚实声明；待人工审批/处理直达队列 | 决策级安全看板 |
| **2. 项目与任务**<br>*(Projects & Runs)* | 高频一键入口 | 仓库管理（Git/PR/本地）+ **一键按钮开跑**（选深度与总预算）；定时 Schedule 与持续 Heartbeat 规则；任务历史、费用与一键中断/续跑 | Multica Work/Autopilot + Paseo Schedules |
| **3. 审计实况台**<br>*(Live Workspace)* | 运行中协同中枢 | • **左栏**：Lead 与跨 Harness 子代理派生树（点击秒切任意子流）<br>• **中栏**：活黑板实时浏览（`facts/`、`claims/`、靶场状态）<br>• **右栏**：客观遥测（费用、缓存命中、零触达目录标红）<br>• **底栏**：**`queue / steer / interrupt` 三档实时插话框** | T3 Code 工作台 + Paseo 三档投递 |
| **4. 漏洞收件箱**<br>*(Findings Inbox)* | 结论交付与追问 | 主收件箱（`CONFIRMED` > 静态高危）+ 折叠区（`ENV_BLOCKED` / 被证伪反证清单）；源码高亮证据链 + 一键复现命令 + **内置补丁 Diff 审阅器**；确定性按钮（动态验证/最小补丁/标误报/复测）+ **底部对象内嵌追问框**（原地唤醒证伪官/验证官复核） | Linear/Multica 工单 + T3 Code Diff 审阅 |
| **5. 团队与角色**<br>*(Agents & Profiles)* | 角色自定义与混编 | 开箱即用默认团队 + **可视化角色编辑器**：编辑契约、按 `节点 → Harness → 模型 → 参数` 级联选配、管理命名 Profiles、配置异构交叉与按轮换脑策略、勾选沙箱档位与可选 Skills | Multica Team + Paseo Profiles + T3 Code 能力驱动面板 |
| **6. 技能与边界**<br>*(Skills & Policies)* | 知识复利中心 | **项目业务边界（人类最高权威，机器只读）**；离线复盘官攻略演进 **Diff 审批与回滚**；团队可选 Skills 目录（显示哪些角色已挂载，跨 Harness 只读统一投递） | Multica Skills + 分层记忆审批 |
| **7. 全局对话 / 底座设置**<br>*(Chat & Infra)* | 专家入口与基建 | 全局专家对话（浮窗/独立页，面向非标专项审计）；API 凭据与单价管理；本地/远端执行节点（Host）注册与一键自检（Harness / bwrap / Docker / gVisor / Firecracker） | Paseo 多机 Host 管理 |

---

## 7. V2 Monorepo 演进骨架与三步落地路线

顺着 V1 的单包模块边界无痛拆分为清晰的 TypeScript pnpm Monorepo：

```text
Flint/
├── packages/
│   ├── protocol/      # 统一事件流 FlintEvent、能力自报、Profile、三态裁决与黑板契约
│   ├── core/          # 从 V1 整体平移：反应式调度器、/audit 三分区黑板、遥测与 4+2 角色契约
│   ├── sandbox/       # 从 V1 扩展：Tier 1 (bwrap + Egress Proxy) · Tier 2 (Docker快照) · Tier 3 (gVisor/Firecracker + Git Worktree)
│   ├── mcp-bridge/    # Flint MCP Server（外包 V1 纯逻辑 Tool Handlers + Sandbox MCP）
│   └── harness/       # 平等 Harness 适配器：Pi / Claude Code / Codex / 通用 ACP
├── apps/
│   ├── cli/           # V1 演进而来的完整 CLI + 低噪终端 TUI + Host Daemon 命令
│   ├── server/        # 控制面 + 执行面守护进程（WebSocket 实时流 + SQLite 台账 + Schedule/Heartbeat）
│   └── web/           # 7 页克制 Web 工作台
```

### V2 分期演进路线

| 里程碑 | 核心交付 | 验收目标 |
| :--- | :--- | :--- |
| **V2.1：多 Harness 编排与 Flint MCP** | 拆出 `packages/mcp-bridge` 与 `packages/harness`；平等接入 **Pi + Claude Code + Codex + 通用 ACP**；落地本地零凭据 LLM Egress Proxy 与动态能力自报 | 任意组合不同厂商 CLI（如 Claude Code 总控 → Pi 并发深潜 → Codex 异构证伪）在单条命令下丝滑协同，复用现有订阅且零凭据泄露。 |
| **V2.2：控制面服务与 7 页 Web 工作台** | 落地 `apps/server`（控制面/执行面解耦 + WebSocket + SQLite）与 `apps/web` 全套 7 页界面（按钮一键启动 + 实况台三档插话 + 收件箱 Diff 与卡片追问 + 可视化角色混编） | 普通研发零配置一键扫描与验收修复；安全专家可实时 Steer 纠偏、自由混编 Harness×模型×Skills 并原地追问任意漏洞。 |
| **V2.3：端到端修复、持续巡检与多机加固** | 挂回 `Patcher`（Git Worktree 补丁 + 回归复跑 PoC）与 `Reflector`（复盘 Diff 审批）；接入 PR Webhook / Schedule / Heartbeat；支持远端 Host Daemon 与 `gVisor` / `Firecracker` 生产隔离 | 打通“持续巡检发现 → 实锤 PoC → 回归验通最小补丁 PR → 人工审批沉淀项目攻略”的团队级防守飞轮。 |
