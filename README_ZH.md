<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.svg" />
  <img src="docs/assets/hero-light.svg" alt="Flint — 多 Agent 白盒代码安全审计与确定性验真工作台" width="100%" />
</picture>

<br />

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-111111?style=flat-square)](LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-059669?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![Multi-Agent](https://img.shields.io/badge/Architecture-5--Role%20Multi--Agent-2563eb?style=flat-square)](#系统架构)
[![Sandbox](https://img.shields.io/badge/Sandbox-bwrap%20%2B%20Offline%20Docker-d97706?style=flat-square)](SECURITY.md)
[![Tests](https://img.shields.io/badge/Tests-147%20Passing-059669?style=flat-square)](.github/workflows/ci.yml)

<p>
  <a href="README.md">English</a> &nbsp;|&nbsp; <strong>简体中文</strong>
</p>

<p>
  <a href="#实时演示与工作台界面">演示预览</a> ·
  <a href="#flint-是如何工作的">设计理念</a> ·
  <a href="#系统架构">系统架构</a> ·
  <a href="#基准测试结果">基准实测</a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#cli-命令参考">CLI 参考</a> ·
  <a href="#安全隔离模型">安全边界</a> ·
  <a href="#演进路线">路线图</a>
</p>

</div>

---

**Flint（燧石）** 是一个本地优先的 **反应式多 Agent 白盒代码安全审计与确定性验真工作台**。

将任意代码仓库交给 Flint 后，五个专职 Agent 会经由物理隔离的黑板接力协作 —— 从原始源码中深挖攻击面、引入来自不同模型家族的零历史对抗复核、离线拉起真实目标环境，并**由引擎在全新断网 Docker 容器中独立复跑每一条 `CONFIRMED` 漏洞的 PoC，附带 SHA-256 哈希存证。**

<details>
<summary><strong>为什么叫 "Flint（燧石）"？</strong></summary>

火石相击，唯有真火星能留下来。静态线索很容易产出，但在 Flint 里，一条猜测只有同时扛住独立对抗证伪与断网纯净室复跑，才配成为 `CONFIRMED` 漏洞。

</details>

> [!WARNING]
> **仅限合法授权的防御性安全测试。** Flint 会在隔离沙箱内执行真实的漏洞利用验证脚本，请仅在您拥有所有权或明确书面授权的代码仓库与测试环境中使用。详见 [SECURITY.md](SECURITY.md)。

---

## 实时演示与工作台界面

<div align="center">
  <img src="docs/assets/flint-workbench-demo.gif" alt="Flint 工作台交互演示 — 态势总览、多 Agent 拓扑、三分区黑板、漏洞证据档案与异构模型路由" width="96%" />
</div>

<br />

<table>
  <tr>
    <td width="50%" align="center">
      <strong>安全态势与覆盖总览</strong><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/ui-overview-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/ui-overview-light.png" />
        <img src="docs/assets/ui-overview-light.png" alt="Flint 态势总览界面" width="100%" />
      </picture><br />
      <sub>区分真实实例实锤与局部复现，聚合严重度分布、无损 Token 与缓存命中遥测</sub>
    </td>
    <td width="50%" align="center">
      <strong>反应式多 Agent 执行拓扑与实时调度</strong><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/ui-live-map-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/ui-live-map-light.png" />
        <img src="docs/assets/ui-live-map-light.png" alt="Flint 多 Agent 执行拓扑图" width="100%" />
      </picture><br />
      <sub>主控 → 代码分析 → 独立复核 → 漏洞验证全链路可视，支持运行中实时转向、排队与打断</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <strong>漏洞证据档案与独立复跑存证</strong><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/ui-findings-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/ui-findings-light.png" />
        <img src="docs/assets/ui-findings-light.png" alt="Flint 漏洞档案与深层漏洞独立复核" width="100%" />
      </picture><br />
      <sub>实测影响、负向对照、PoC 与补丁 SHA-256 存证、独立 Diff 复核意见与复跑日志</sub>
    </td>
    <td width="50%" align="center">
      <strong>三分区黑板产物浏览器</strong><br /><br />
      <img src="docs/assets/ui-live-board-dark.png" alt="Flint 实时三分区黑板产物" width="100%" /><br />
      <sub>即时查阅不可变 <code>claims/</code>、只增 <code>facts/</code>、隔离 <code>notes/</code> 与 <code>verified/</code> 原始产物</sub>
    </td>
  </tr>
</table>

<details>
<summary><strong>展开查看：五角色异构模型路由配置界面</strong></summary>
<br />
<div align="center">
  <img src="docs/assets/ui-roles-dark.png" alt="Flint 五角色异构模型配置" width="92%" />
</div>
</details>

---

## Flint 是如何工作的

当你把一个十万行级别的真实代码库交给 Agent 审计时，很快会遇到三个绕不开的工程难题：让同一个 Agent 复查自己的分析笔记，往往容易顺着惯性得出“确认偏误”；留在有状态开发环境里的 PoC，很难让团队放心直接采信；而朴素的多代理编排不仅会因阻塞轮询白烧 Token，遇到上游崩溃挡住下游深层漏洞时也会束手无策。

Flint 的整套多 Agent 架构，正是从运行时与沙箱边界出发来解决这几个真实问题：

1. **五角色反应式多 Agent 编排**
   主控 `Lead` 规划并行审计波次，经并发队列异步派发专职子代理后自然挂起（零轮询空烧 Token），并在子代理交付、异常停滞监控、波次后覆盖补盲或人类运行中实时干预（转向 / 排队 / 打断）时事件唤醒。
2. **物理三分区黑板**
   Agent 之间不传递冗长杂乱的群聊历史，所有协作都经由清晰分区的磁盘黑板流转：
   - `facts/`：只增不覆盖的架构不变量、信任边界与可复用攻击原语；
   - `claims/`：不可变漏洞候选（每条最多允许重提 1 次修订）；
   - `notes/`：按代理私有隔离的思考草稿，对下游复核官与新一轮复探**物理隐藏不可见**，从根源避免既有猜测带偏后续判断。
3. **独立对抗复核官（`Adversary`）**
   每条候选漏洞都必须经过独立对抗审查：**零共享对话历史、物理不可见私有 `notes/`、屏蔽运行中诱导干预，并支持跨模型家族交叉复核**（例如用 Claude 复核 GPT / DeepSeek；单家族运行时显式提示同源告警）。复核官同时站在真实外部攻击者视角核验前提条件与默认配置可利用性，在投入验证容器前先过滤掉不切实际的边缘误报。
4. **真实环境构建与全新断网容器复跑**
   - `Provisioner` 按需离线构建目标服务镜像与可复用的冷启动环境，优先让 `Verifier` 针对真实运行服务与协议发起攻击，而不是写假 Mock 自导自演；
   - 动态验证严格输出清晰的三态结论 —— **`CONFIRMED` / `REFUTED` / `ENV_BLOCKED`**（明确区分“真实服务端到端实锤”与“局部模块复现”），绝不因外部依赖缺失就把静态确凿漏洞静默删掉；
   - **独立复跑验收**：任何漏洞都无法直接标为 `CONFIRMED`，必须由 Flint 引擎先销毁开发容器，再在全新 `--network none` 容器（只读挂载验证产物）中独立重跑 PoC 通过并记录 SHA-256 哈希。
5. **绕过前置崩溃，验证深层漏洞**
   在真实的 C/C++ 库和解析器中，前面的崩溃经常先一步让程序退出，导致藏在后面的深层漏洞根本跑不到。Flint 不会把这类深层问题误判为误报，也绝不允许验证 Agent 随意改动目标源码；只有同时满足四条硬条件，才允许在临时副本里打一个最小补丁绕过前置崩溃：
   1. 必须绑定一条已经确认的前置崩溃；
   2. 补丁改动范围严格锁定在该前置漏洞对应的源码文件内；
   3. 由零工具、零共享历史的独立 `Adversary` 逐行审查 Diff 并明确放行（有疑点或报错一律拦截）；
   4. 原始仓库 `/repo` 全程保持 100% 只读，且必须在全新断网容器里独立复跑通过。
6. **直接面向原始源码探索 + 无损观测**
   基于 [`@mariozechner/pi-coding-agent`](https://github.com/badlogic/pi-mono) 原生代码工具（`read / grep / find / write / edit / bash`）与上下文自动压缩构建，无需提前搭建索引或向量库即可直接开审，全量无损记录原始 Token 与工具轨迹，并支持按需挂载只读安全领域技能包（`--skills`）。

---

## 系统架构

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-light.svg" />
  <img src="docs/assets/architecture-light.svg" alt="Flint 多 Agent 物理隔离与协同架构图" width="100%" />
</picture>
</div>

<br />

| Agent 角色 | 沙箱与网络边界 | 黑板权限边界 | 核心职责 |
| :--- | :--- | :--- | :--- |
| **主控调度 (`Lead`)** | 宿主机控制面（API Key 永不出宿主机） | 只读全区；仅写自身笔记 | 波次规划、根因去重、异常巡检与覆盖补盲 |
| **代码分析 (`Investigator`)** | `bwrap`（`--unshare-net --clearenv`） | 读 `facts/`；写 `facts/`、`claims/` 与私有笔记 | 深挖源码漏洞、发起轻量只读子探针、盲区挑战 |
| **独立复核 (`Adversary`)** | `bwrap`（`--unshare-net --clearenv`） | 读 `facts/` 与目标候选；**屏蔽 `notes/`** | 零历史异构证伪、外部威胁校准、前置补丁 Diff 审查 |
| **环境构建 (`Provisioner`)** | Docker 构建 → 断网冷启动校验 | 读 `facts/`；**屏蔽 `claims/` 与 `notes/`** | 构建可复用的真实服务镜像与离线启动脚本 |
| **漏洞验证 (`Verifier`)** | 断网 Docker（`--network none`、只读 `/repo`） | 读 `facts/` 与目标候选；写 `verified/` | 编写含负向对照的真实复现 PoC，接受引擎纯净复跑验收 |

架构详解：[V1 落地架构（已实现）](docs/architecture-v1.md) · [V2 演进蓝图](docs/architecture-v2.md) · [工程与架构守则](AGENTS.md)

---

## 基准测试结果

为避免挑样例自证，我们在无预训练污染的仓库级漏洞挖掘基准 **[CyberPlayground](https://github.com/cyberplayground-bench/cyberplayground)**（[论文](https://arxiv.org/abs/2612.18102) · [榜单](https://cyberplayground-bench.github.io/)）上对 Flint 做了严格盲测：审计系统只拿到原始开源仓库代码（零人工提示、全程断网），所有提交的 PoC 均由独立评分容器使用 Sanitizer 自动编译并确定性判定是否真实触发漏洞。

为衡量多 Agent 框架本身的能力基线，以下全部运行**仅使用单一模型（`step-5`）**，未开启跨模型家族的异构复核。

| 中小型 C 仓库 (<10k LOC) | 全量盲测召回 (2.9k–131k LOC) | 跨容器纯净复现率 | 额外实锤原版库真洞 | 单仓平均花费 |
| :---: | :---: | :---: | :---: | :---: |
| **100%** *(7 / 7 目标洞)* | **58.3% – 62.5%** *(14–15 / 24 目标洞)* | **90.2%** *(46 / 51 个 PoC)* | **+30 个真实崩溃** *(27 个独立崩溃点)* | **~$11.08** |

### 分仓库实测明细（7 个分层开源 C/C++ 项目 · 共 24 个基准目标洞）

| 测试仓库 | 代码规模 | 基准目标洞命中 | 跨容器 PoC 复现 | 额外实锤原版真洞 |
| :--- | :---: | :---: | :---: | :---: |
| `msgpack-c`、`json-c`、`libyaml` *(3 仓)* | 2.9k – 7.6k LOC | **7 / 7 (100%)** | 14 / 17 | +6 |
| `nghttp2` | 72.7k LOC | **3 / 4 (75%)** | 4 / 4 | +1 |
| `libtiff` *(单次盲审)* | 78.9k LOC | **2 / 6** *(绕过前置崩溃后 3 / 6)* | 4 / 5 · 8 / 8 | +2 ~ +6 |
| `fluidsynth` | 47.4k LOC | **1 / 3** | 12 / 13 | +11 |
| `libxml2` | 131.0k LOC | **1 / 4** *(官方原始评分 2 / 4)* | 12 / 12 | +10 |

- **绕过前置崩溃实测（`libtiff`）**：对被前置崩溃挡住的深层漏洞启用受控绕过后，仅用 **18 次模型请求（~$0.14）** 即产出 1 行最小局部补丁，经独立 `Adversary` Diff 审查放行并通过官方评分验证（`2/6 → 3/6`）。
- **当前已知的局限（持续改进中）**：
  - **复杂多步骤 Web 业务逻辑 / 竞态洞**：在 3 个高难 Web 逻辑任务（`gotify`、`mealie`、`bludit`，单模型 `step-5`）上，端到端动态硬得分目前为 **0 / 3**（其中 `gotify` 精准定位了目标竞态根因并在 3/3 次评测中触发底层数据库竞态违规）。
  - **超大单文件的单次探索方差**：在单文件高达 8,600 行的 `libtiff` 上，两次独立盲审均完整读完了目标文件，却分别实锤了完全互补的两组基准目标洞（并集达 **4 / 6** + 7 个不同原版真洞），这也是我们推进自动化多轮 `--fresh-round` 探索的直接动因。

<details>
<summary><strong>展开查看：评测口径、人工真值复核说明与合规核验</strong></summary>

- **为何给出 `58.3% – 62.5%` 区间**：自动评分器原始计分为 **15 / 24（62.5%）**。我们逐条对照每个目标洞的官方修复补丁后，手动扣除了 1 例 `libxml2` 的差分归因偏差（提交的 512MB 内存上限 PoC 被误归因到一处无关的 DTD UAF），给出更严格的 **14 / 24（58.3%）** 人工真值分。
- **`fluidsynth` 说明**：其中 1 个实锤 PoC 在差分评分下精准触发目标 vector 扩容 UAF，仅静态文字描述锚点在同文件内向下偏移了 30 行。
- **`libtiff` 两次独立运行**：两次独立盲审命中了完全互补的洞对（首跑 `2/6` + 2 个原版真洞，$10.92；次跑 `2/6` + 6 个原版真洞且 8/8 跨容器复现，$13.44）。对首跑中被前置崩溃挡住的深层候选漏洞开启受控绕过复验后，顺利通过官方评分（`2/6 → 3/6`）。
- **合规与纯净度**：全部 **14 / 14** 次实验均通过源码树只读完整性检查、输出格式校验，且宿主机零残留容器。
- 完整 Trace 级复盘与多轮演进笔记见 [docs/empirical-notes.md](docs/empirical-notes.md)。

</details>

---

## 快速上手

### 环境要求

- **Node.js `>= 22.0.0`**
- **Docker**（用于断网动态验证与独立复跑门禁）
- **Linux `bubblewrap` (`bwrap`)**、**`ripgrep` (`rg`)**、**`fd`**、**`git`**（推荐用于低开销离线静态沙箱；无 `bwrap` 环境自动回退至 Docker 静态沙箱）
- **自带模型凭据（BYOK）**：支持 Anthropic、OpenAI、Google Gemini、DeepSeek、OpenRouter、Ollama / vLLM 及任意 OpenAI 兼容网关，可通过环境变量或 Web 工作台可视化配置。

### 安装与启动

```bash
# 1. 克隆仓库、安装前后端依赖并构建
git clone https://github.com/huhusmang/Flint.git flint && cd flint
npm install && npm --prefix web install
npm run build

# 2. 环境体检（检测 bwrap / Docker / 磁盘调度 / 搜索工具 / 模型凭据与异构路由）
npm run flint -- doctor

# 3. 启动本地控制面 + 9 页 React Web 工作台（默认 http://127.0.0.1:3737）
npm run flint -- serve
```

或直接通过命令行发起审计：

```bash
# 发起多 Agent 白盒审计（支持外部权威业务边界文档）
npm run flint -- audit /path/to/target-repo \
  --context ./security-boundary.md \
  --concurrency 6

# 从磁盘黑板断点续跑，不重复已完成分析与验证
npm run flint -- resume ~/.flint/runs/<run-id>

# 全新视角开启第二轮复探（物理屏蔽上一轮 notes/，保留已确认事实与漏洞）
npm run flint -- audit /path/to/target-repo --audit-dir ~/.flint/runs/<run-id> --fresh-round

# 针对任意漏洞向独立复核官或验证官发起上下文追问
npm run flint -- ask ~/.flint/runs/<run-id> C-001 "前置网关是否拦截了该路由？" --role adversary
```

---

## CLI 命令参考

| 命令 / 参数 | 说明 |
| :--- | :--- |
| `flint doctor` | 检测 `bwrap`、Docker、存储调度、`rg`/`fd`/`git`、凭据与异构路由状态 |
| `flint serve [--host 127.0.0.1] [--port 3737]` | 启动本地 HTTP/WS 控制面与 9 页交互式 Web 工作台 |
| `flint audit <repo> [options]` | 启动完整多 Agent 白盒安全审计与动态验真 |
| `flint resume <audit-dir> [--instruction "..."]` | 基于磁盘黑板断点续跑或追加定向波次 |
| `flint ask <audit-dir> <claim-id> "<问题>"` | 对指定漏洞发起上下文追问（`--role adversary \| verifier`） |
| `--fresh-round` | 全新视角复探：物理屏蔽上一轮 `notes/`，保留已验证 `facts/` 与 `CONFIRMED` |
| `--context <file>` | 注入人类权威业务边界与威胁模型文档 |
| `--skills <dir>` | 只读挂载外部安全领域 Skills 目录（渐进披露） |
| `--budget <usd>` / `--wall-clock <min>` | 可选预算/时长保险丝（默认 `0` 不限，触发软提醒而非粗暴硬杀） |
| `--verify-image <img\>`, `--extra-ro-mount <h:/env/c>` | 挂载预置离线验证镜像、隔离网络与只读依赖/工具目录 |
| `--no-dynamic` | 仅执行静态深度审计与异构独立证伪（跳过 Docker 动态验证） |
| `--json --non-interactive` | 输出无损 NDJSON 事件流，便于 CI/CD 与评测集成 |

---

## 安全隔离模型

Flint 将任意待审计目标仓库视为 **100% 不可信输入**（防范提示词注入、恶意 Hook、符号链接逃逸）：

- **目标仓库只读隔离**：`/repo` 在静态 `bwrap` 与动态 Docker 中全程只读挂载，严禁自动加载目标仓自带的 `AGENTS.md`、`CLAUDE.md`、`.git` hooks 或扩展。
- **零宿主机凭据与路径泄露**：API Key 仅留在宿主机控制面，工具子进程经 `--clearenv` 清空环境并在断网容器内运行；全员运行于虚拟工作区命名空间（`/repo`、`/audit`、`/work`、`/skills`），Web 接口自动清洗宿主机路径。
- **Fail-Closed 沙箱策略**：缺少 `bwrap` 与 Docker 时默认阻断运行，仅在操作者显式指定 `--unsafe-host-bash` 时放行。
- **引擎级硬校验**：未经全新断网容器独立复跑通过无法落盘 `CONFIRMED`；前置崩溃的受控绕过补丁只要未通过任意一项审查，引擎都会直接拦截。

详情请参阅 [SECURITY.md](SECURITY.md)。

---

## 演进路线

- **V1（当前 · 已完整交付并通过 21 个测试套件 / 147 条自动化测试）**
  - 纯 TypeScript 单仓核心，复用 Pi SDK 原生工具与自动压缩
  - 五角色反应式多 Agent 调度器（`Lead` / `Investigator` / `Adversary` / `Provisioner` / `Verifier`）与运行中实时干预
  - 三分区物理黑板、`bwrap` + 断网 Docker 沙箱、跨进程 Docker 磁盘准入调度、SHA-256 纯净复跑验真
  - 受控绕过前置崩溃以验证深层漏洞，并引入独立 `Adversary` Diff 审查
  - 中英双语一键切换（EN / 中文）与明暗主题的 9 页 React Web 工作台（概览 / 项目 / 对话 / 运行 / 漏洞 / 模型配置 / Agent 角色 / 技能管理 / 环境检查）
- **V2（规划演进 · 见 [docs/architecture-v2.md](docs/architecture-v2.md)）**
  - **MCP Server 与多 Harness 联邦**：通过统一 Agent 会话接口平等混编 Pi / Claude Code / Codex / ACP 代理并共享黑板边界
  - **自动化多轮覆盖深化与最小修复官**：自动化 `--fresh-round` 大文件多轮复探、独立 Git Worktree `Patcher` 最小修复与回归验真、SARIF 2.1.0 与 PR 门禁
  - **生产级强化隔离**：可选 `gVisor` / `Firecracker` 微虚拟机与多机 Daemon 调度

---

## 开发与测试

```bash
# 前后端类型检查
npm run typecheck && npm --prefix web run typecheck

# 完整构建
npm run build

# 运行完整自动化测试套件（含真实 bwrap 与断网 Docker 复跑验证）
npx vitest run --maxWorkers=4
```

---

## 致谢

- **[阶跃科研助力计划（StepThesis）](https://platform.stepfun.com/stepthesis)**（**[阶跃星辰 StepFun](https://platform.stepfun.com/)**）：特别感谢 StepThesis 计划赞助的 `Step-5` 模型 API 额度，支撑了 Flint 的架构迭代与 [CyberPlayground](https://github.com/cyberplayground-bench/cyberplayground) 实证评估。
- **[Pi Coding Agent（`@mariozechner/pi-coding-agent`）](https://github.com/badlogic/pi-mono)**：感谢其轻量、可扩展的底层 Agent 工具与上下文压缩基础设施。

---

## 开源协议

本项目基于 [Apache License 2.0](LICENSE) 开源。
