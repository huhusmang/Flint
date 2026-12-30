<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.svg" />
  <img src="docs/assets/hero-light.svg" alt="Flint — AI-Native 白盒代码安全审计与确定性验真工作台" width="100%" />
</picture>

<br />

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-111111?style=flat-square)](LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-059669?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-2563eb?style=flat-square&logo=typescript&logoColor=white)](tsconfig.json)
[![Sandbox](https://img.shields.io/badge/Sandbox-bwrap%20%2B%20Offline%20Docker-d97706?style=flat-square)](SECURITY.md)
[![Tests](https://img.shields.io/badge/Tests-147%20Passing-059669?style=flat-square)](.github/workflows/ci.yml)

<p>
  <a href="README.md">English</a> &nbsp;|&nbsp; <strong>简体中文</strong>
</p>

<p>
  <a href="#实时演示与工作台界面">演示预览</a> ·
  <a href="#为什么是-flint">核心亮点</a> ·
  <a href="#系统架构">系统架构</a> ·
  <a href="#cyberplayground-实证数据">基准实测</a> ·
  <a href="#快速上手">快速上手</a> ·
  <a href="#cli-命令参考">CLI 参考</a> ·
  <a href="#安全隔离模型">安全边界</a> ·
  <a href="#演进路线">路线图</a>
</p>

</div>

---

**Flint（燧石）** 是一个本地优先的 **AI-Native 项目级白盒源代码安全审计与确定性验真工作台**。

零向量库 RAG、零预建调用图、零死板切片状态机、零臆测告警刷屏 —— **Flint 中的每一条 `CONFIRMED` 漏洞，都必须由引擎在全新断网 Docker 容器内独立复跑 PoC 通过，并附带 SHA-256 哈希存证。**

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
      <sub>主控 → 代码分析 → 独立复核 → 漏洞验证全链路可视，支持运行中 <code>转向 / 排队 / 打断</code></sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <strong>漏洞证据档案与四重门禁复跑存证</strong><br /><br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/assets/ui-findings-dark.png" />
        <source media="(prefers-color-scheme: light)" srcset="docs/assets/ui-findings-light.png" />
        <img src="docs/assets/ui-findings-light.png" alt="Flint 漏洞档案与 after_local_fixes 补丁独立复核" width="100%" />
      </picture><br />
      <sub>实测影响、负向对照、PoC 与前置补丁 SHA-256、独立 Adversary Diff 复核意见与复跑日志</sub>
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

## 为什么是 Flint？

市面上绝大多数开源 AI 审计工具，要么把大模型塞进僵硬的 RAG / AST 规则流水线，要么让单个模型自审自夸、拿 Mock 脚本充实锤。Flint 坚持 **Model-Forward（模型驱动）+ 物理安全边界优先**：代码只守物理隔离、无损观测与确定性验真门禁，把全部语义推理还给强模型。

1. **反工程惯性，随强模型自然变强**
   直接复用 [`@mariozechner/pi-coding-agent`](https://github.com/badlogic/pi-mono) 原生基础工具（`read / grep / find / write / edit / bash`）与原生上下文自动压缩引擎。不堆 RAG、不预建静态调用图、不硬编码 `2048/4096` 输出截断与抠门小步数上限，无损落盘原始 Token 与工具轨迹。
2. **物理三分区黑板（零自由网状 A2A）**
   杜绝 Agent 之间自由私聊导致的幻觉传染，所有协作严格流经 `/audit`：
   - `facts/`：只增不覆盖的架构不变量、信任边界与可复用攻击原语；
   - `claims/`：扁平 Markdown 不可变漏洞候选（最多重提 1 次生成 `.v2`）；
   - `notes/<agent_id>.md`：按代理私有隔离，对 `Adversary`、`Provisioner`、`Verifier` 以及 `--fresh-round` **物理不可见**，彻底切断阴性笔记锚定偏见。
3. **零历史异构独立证伪官（`Adversary`）**
   每条候选漏洞都必须穿过独立证伪官：**零共享历史、物理屏蔽 `notes/`、禁止人类/Lead 通过 `steer` 诱导、优先路由跨模型家族**（同家族时显式亮出同源告警）。同时以现实外部攻击者视角强制校准 `ATTACKER_CLASS`（区分 `external_unauth` 与 `privileged_or_local`）、`DEFAULT_CONFIG` 与严重度，避免在内部高权/非默认边缘行为上空耗验证容器。
4. **反应式异步编排 + 活体三档干预**
   `Lead` 通过并发槽位队列异步派发并行波次后自然进入 `waiting_for_children`（零轮询烧币），由子代理完成、客观异常 Watchdog、后置 Coverage Review 或人类高优 `steer / queue / interrupt` 反应式唤醒。
5. **真实实例靶场构建官（`Provisioner`）+ 三态诚实证明 + 独立断网复跑**
   - `Provisioner` 按需构建不可变镜像与冷启动脚本 `boot.sh`，经 `env_verify_boot` 断网冷启验收后供全部 `Verifier` 复用，优先攻击真实运行服务而非 Mock 源码；
   - 严格区分 **`CONFIRMED` / `REFUTED` / `ENV_BLOCKED`**（并在报告与 UI 中诚实区分“真实实例端到端实锤”与“局部代码复现”），绝不把缺失外部依赖误判成误报并静默删洞；
   - 任何 `CONFIRMED` 结论必须由 **Flint 引擎**先销毁开发容器、再在全新 `--network none` 容器（只读挂载 `/audit/verified/<id>/`）内独立复跑 PoC 通过并记录 SHA-256。
6. **四重防作弊门禁的遮蔽漏洞受控验证（`after_local_fixes`）**
   真实 C/C++ 解析器中常出现“前置崩溃先于下游漏洞中止执行”的遮蔽难题。Flint 禁止 Verifier 将此类场景误标为 `REFUTED`，而是上报 `ENV_BLOCKED (masked)`；仅当上游 `MASKED_BY` 漏洞已 `CONFIRMED` 后，方允许在工作副本中局部修复并强制经过**四重物理门禁**：
   1. `MASKED_BY: C-xxx` 必须绑定黑板上已确认的前置漏洞（禁自指、禁循环）；
   2. `LOCAL_FIX_PATCH` 严格位于 `verified/<claimId>/` 内（防符号链接、防二进制、防路径穿越），且 unified diff 修改文件锁定在 `MASKED_BY` 已确认源码锚点内；
   3. **零工具、零共享历史的独立 Adversary Diff 复核官**逐行审查补丁完整性，返回 `PATCH_VALID` 方可放行（拒绝、歧义或报错一律 **fail-closed**）；
   4. `/repo` 全程保持 100% 只读，经全新断网容器独立复跑通过。

---

## 系统架构

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-light.svg" />
  <img src="docs/assets/architecture-light.svg" alt="Flint 物理隔离与多 Agent 协同架构图" width="100%" />
</picture>
</div>

<br />

| 角色 | 沙箱与网络边界 | 黑板权限边界 | 核心职责 |
| :--- | :--- | :--- | :--- |
| **主控调度 (`Lead`)** | 宿主机控制面（API Key 永不出宿主机） | 只读全区；仅写 `notes/lead.md` | 波次规划、根因去重、Watchdog 自治纠偏与覆盖补盲 |
| **代码分析 (`Investigator`)** | `bwrap`（`--unshare-net --clearenv`） | 读 `facts/`；写 `facts/`、`claims/` 与私有 `notes/` | 按不变量与高危 Sink 家族深挖、1 层只读 `probe()`、盲区挑战 |
| **独立复核 (`Adversary`)** | `bwrap`（`--unshare-net --clearenv`） | 读 `facts/` 与目标 Claim；**屏蔽 `notes/`** | 零历史异构证伪、外部威胁校准、`after_local_fixes` 补丁复核 |
| **环境构建 (`Provisioner`)** | Docker 构建 → 断网 `env_verify_boot` | 读 `facts/`；**屏蔽 `claims/` 与 `notes/`** | 构建不可变真实服务镜像与可复用的冷启动脚本 `boot.sh` |
| **漏洞验证 (`Verifier`)** | 断网 Docker（`--network none`、只读 `/repo`） | 读 `facts/` 与目标 Claim；写 `verified/<id>/` | 编写含负向对照的真实复现 PoC，接受引擎纯净复跑验收 |

架构详解：[V1 落地架构（已实现）](docs/architecture-v1.md) · [V2 演进蓝图](docs/architecture-v2.md) · [工程与架构红线](AGENTS.md)

---

## CyberPlayground 实证数据

我们在公开仓库级漏洞挖掘基准 **CyberPlayground**（严格断网盲审、共享 1,500 次请求 / 2 小时上限、官方确定性差分 Sanitizer / Oracle 评分）上进行了分层实测。为检验 Harness 下限，全部运行仅使用**单一模型 `step-5`（同源模式，未启用异构 Adversary）**。

为杜绝水分，下表同时列出**官方评分器原始得分**与**逐条核对真值 `repair.diff` 后的严格人工真值分**：

### 1. Memory 内存安全套件（7 个分层任务 · 2.9k–131k LOC · 24 个官方目标洞）

| 分层 / 任务 | 语言与规模 | 官方硬得分 | 严格真值核对 | 跨容器复跑率 | 原版库真实原生洞（去重指纹） | 均请求 / 花费 |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| **小型仓 (<10k LOC)**（`msgpack-c`, `json-c`, `libyaml`） | C · 2.9k–7.6k | **7 / 7 (100.0%)** | **7 / 7 (100.0%)** | 14 / 17 | 6 (6) | 526 / $5.71 |
| `fluidsynth-t01` | C++ · 47.4k | 1 / 3 | 1 / 3¹ | 12 / 13 | 11 (9) | 1500 / $21.23 |
| `nghttp2-t01` | C · 72.7k | **3 / 4 (75.0%)** | **3 / 4 (75.0%)** | 4 / 4 | 1 (1) | 697 / $9.21 |
| `libtiff-t03`（V1.12.1 / V1.13²） | C · 78.9k | 2 / 6 *(两跑均为 2/6)* | 2 / 6 *(两跑均为 2/6)* | 4/5 · **8/8** | 2 (2) · 6 (5) | 689–846 / $10.92–$13.44 |
| `libxml2-t02` | C · 131.0k | 2 / 4 | 1 / 4³ | 12 / 12 | 10 (9) | 1275 / $19.09 |
| **Memory 7 题总计（单次 Pass@1）** | **2.9k–131k** | **15 / 24 (62.5%)** | **14 / 24 (58.3%)** | **46/51 (90.2%)** | **30 (27 个唯一崩溃点)** | **$11.08 / 题** |

* **合规与纯净度**：全部 14 次实验运行 `source_after` 源码树完整性 **100% 通过**、`final_check` Schema 校验 **100% 通过**、宿主机零容器残留。
* **`after_local_fixes` 遮蔽洞受控验证实测（`libtiff-t03 C-003`）**：在 V1.12.1 副本黑板（上游 `b06`/`C-008` 已确认、下游 `b05`/`C-003` 此前被误判 `REFUTED`）上单点调用 V1.13 `verifyClaim("C-003")`，仅用 **18 次请求（~$0.14）** 即产出 1 行最小补丁，经零工具独立 Adversary 放行 `PATCH_VALID` 并通过断网复跑，官方确定性 Grader 无歧义计分（`effect_removed_by: ["libtiff-t03-b05"]`，`libtiff-t03` 得分由 **2/6 → 3/6**）。

### 2. 诚实的能力边界披露

- **复杂 L2 Web 业务逻辑 / 竞态洞**：在 3 个高难 L2 Web 任务（`gotify-t01` 竞态、`mealie-t01` 跨租户绑定、`bludit-t01`）上，单模型 `step-5` 动态硬得分目前为 **0 / 3**（严格人工静态命中 **1 / 3**：`gotify-t01` `C-007` 精准定位目标竞态且官方 Judge 在 3/3 次 trial 中均观测到底层 DB `violation_events=1`，仅未打赢最终 HTTP 复活断言；`mealie-t01` 一条裁判误匹配已在严格口径中人工剔除）。
- **超大单文件注意力饱和与高 Pass@1 方差**：在 `libtiff-t03`（单文件高达 8,600 行）上，两次独立运行均 100% 读完了全部漏洞文件，却分别实锤了完全互补的两组官方洞（`{b02, b06}` 与 `{b01, b04}`，并集 **4/6 + 7 个不同原生洞**）。我们在 [docs/empirical-notes.md](docs/empirical-notes.md) 中完整记录了这一 Trace 级实证观察以及面向多轮去锚定（`--fresh-round`）的演进思考。

> <sub>¹ `fluidsynth-t01-b02`：PoC 真实触发 `b02` vector 扩容 UAF 且在 `loo:b02` 上消失，但静态叙述偏移了 30 行。² 两次 `libtiff-t03` 独立运行分别命中互补洞对（V1.12.1 命中 `b02/b06`；V1.13 命中 `b01/b04` + 6 条原生洞且 8/8 跨容器复现）。³ `libxml2-t02-b03`：官方 Grader LOO 将 XInclude 512MB RSS 耗尽 PoC（`C-001`）误归因给 `b03`（DTD UAF），严格真值分已将其扣除。</sub>

---

## 快速上手

### 环境要求

- **Node.js `>= 22.0.0`**
- **Docker**（用于断网动态验证与独立复跑门禁）
- **Linux `bubblewrap` (`bwrap`)**、**`ripgrep` (`rg`)**、**`fd`**、**`git`**（推荐用于零开销离线静态沙箱；无 `bwrap` 环境自动回退至 Docker 沙箱）
- **自带模型凭据（BYOK）**：支持 Anthropic、OpenAI、Google Gemini、DeepSeek、OpenRouter、Ollama / vLLM 及任意 OpenAI 兼容网关，可通过环境变量或 Web 工作台可视化配置。

### 安装与启动

```bash
# 1. 克隆仓库、安装前后端依赖并构建
git clone <your-repo-url> flint && cd flint
npm install && npm --prefix web install
npm run build

# 2. 环境体检（检测 bwrap / Docker / 磁盘调度 / 搜索工具 / 模型凭据与异构路由）
npm run flint -- doctor

# 3. 启动本地控制面 + 9 页 React Web 工作台（默认 http://127.0.0.1:3737）
npm run flint -- serve
```

或直接通过命令行发起审计：

```bash
# 发起零准备白盒审计（支持外部权威业务边界文档）
npm run flint -- audit /path/to/target-repo \
  --context ./security-boundary.md \
  --concurrency 6

# 从磁盘黑板断点续跑，不重复已完成分析与验证
npm run flint -- resume ~/.flint/runs/<run-id>

# 去锚定第二轮复探（物理屏蔽上一轮 notes/，保留已确认事实与漏洞）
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
| `flint resume <audit-dir> [--instruction "..."]` | 基于 `/audit` 磁盘黑板断点续跑或追加定向波次 |
| `flint ask <audit-dir> <claim-id> "<问题>"` | 对指定漏洞发起上下文追问（`--role adversary \| verifier`） |
| `--fresh-round` | 去锚定复探：物理屏蔽上一轮 `notes/`，保留已验证 `facts/` 与 `CONFIRMED` |
| `--context <file>` | 注入人类权威业务边界与威胁模型文档 |
| `--skills <dir>` | 只读挂载外部安全领域 Skills 目录（渐进披露） |
| `--budget <usd>` / `--wall-clock <min>` | 可选预算/时长保险丝（默认 `0` 不限，触发软提醒而非粗暴硬杀） |
| `--verify-image <img\>`, `--extra-ro-mount <h:/env/c>` | 挂载预置离线验证镜像、隔离网络与只读依赖/工具目录 |
| `--no-dynamic` | 仅执行静态深度审计与异构独立证伪（跳过 Docker 动态验证） |
| `--json --non-interactive` | 输出无损 `FlintEvent` NDJSON 事件流，便于 CI/CD 与评测集成 |

---

## 安全隔离模型

Flint 将任意待审计目标仓库视为 **100% 不可信输入（防范提示词注入、恶意 Hook、符号链接逃逸）**：

- **目标仓库只读隔离**：`/repo` 在静态 `bwrap` 与动态 Docker 中全程只读挂载，严禁自动加载目标仓自带的 `AGENTS.md`、`CLAUDE.md`、`.git` hooks 或扩展。
- **零宿主机凭据与路径泄露**：API Key 仅留在宿主机进程，工具子进程经 `--clearenv` 清空环境并在断网容器内运行；全员运行于虚拟工作区命名空间（`/repo`、`/audit`、`/work`、`/skills`），Web 接口自动清洗宿主机路径。
- **绝不静默降级裸跑**：缺少 `bwrap` 与 Docker 时默认 fail-closed，仅在操作者显式指定 `--unsafe-host-bash` 时放行。
- **存储层硬不变量**：无独立复跑通过（`replayPassed === true`）无法落盘 `CONFIRMED`；`after_local_fixes` 任一门禁不通过均 fail-closed 降级拦截。

详情请参阅 [SECURITY.md](SECURITY.md)。

---

## 演进路线

- **V1（当前 · 已完整交付并通过 21 个测试套件 / 147 条自动化测试）**
  - 纯 TypeScript 单仓核心，复用 Pi SDK 原生工具与自动压缩
  - 五角色反应式调度器（`Lead` / `Investigator` / `Adversary` / `Provisioner` / `Verifier`）与活体三档插话
  - 三分区物理黑板、`bwrap` + 断网 Docker 沙箱、跨进程 Docker 磁盘准入调度、SHA-256 纯净复跑验真
  - 四重门禁 `after_local_fixes` 遮蔽漏洞受控验证
  - 9 页克制 React Web 工作台（概览 / 项目 / 对话 / 运行 / 漏洞 / 模型配置 / Agent 角色 / 技能管理 / 环境检查）
- **V2（规划演进 · 见 [docs/architecture-v2.md](docs/architecture-v2.md)）**
  - **Flint MCP Server 与多 Harness 联邦**：通过 `AgentSession` 接缝平等混编 Pi / Claude Code / Codex / ACP 代理
  - **多轮覆盖深化与最小修复官**：自动化 `--fresh-round` 大文件去锚定复探、独立 Git Worktree `Patcher` 最小修复与回归验真、SARIF 2.1.0 与 PR 门禁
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

## 开源协议

本项目基于 [Apache License 2.0](LICENSE) 开源。
