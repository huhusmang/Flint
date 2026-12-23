# Flint

**Strike real proof from raw source code.**

Flint（燧石）是一个纯 TypeScript 的 **AI-Native 项目级白盒源代码安全审计与实锤验证平台**——零环境预处理、零死板状态机、随前沿大模型与底层 Harness 进化自动变强。

> 像燧石一样，用最克制的底层原语与严密的物理信息边界，从任意陌生、多语言混编的源码仓库中直接擦出**看得见、可独立复跑的真火（实锤 PoC）**。

---

## 双轨演进架构文档

Flint 坚持“先把核心 Agent 架构与交互磨到锋利，再平滑放大到多 Harness 生态与团队工作台”，两版架构边界清晰、通过极薄接缝实现零推倒演进：

* **[docs/architecture-v1.md](./docs/architecture-v1.md) — V1：Pi-Native 极简核心版（当前立刻落地）**
  * 单包清爽 TypeScript 工程、零数据库、零重前端；
  * 直接复用 `@mariozechner/pi-coding-agent` SDK 原生基础工具（`read / grep / find / write / edit / bash`）并注入薄层 `operations` 沙箱与黑板守卫，仅编写 6 个安全编排 `customTools`；
  * 吸收 **T3 Code / Paseo / Multica** 精髓：反应式唤醒（`waiting_for_children` + `notifyOnFinish`）、并发槽位队列、`queue / steer / interrupt` 三档投递、防冲突防污染 `/audit` 三分区黑板、异构零历史证伪、断网 Docker 验证与确定性 PoC 独立复跑。
* **[docs/architecture-v2.md](./docs/architecture-v2.md) — V2：多 Harness 全工作台版（后续演进）**
  * 通过 `Flint MCP Server` 与 `AgentSession` 接缝平滑扩展为平等接入 **Pi / Claude Code / Codex / 通用 ACP** 的安全原生控制面；
  * 补齐 7 页克制 Web 工作台、独立 Git Worktree 最小修复官（`Patcher`）、离线复盘审批流（`Reflector`）、PR/定时/心跳巡检以及多机 Daemon 与 `gVisor` / `Firecracker` 生产隔离。

---

## 核心设计理念

1. **Model-Forward，拒绝工程惯性**：不引入 LSP、向量库 RAG、预建调用图、硬编码切片状态机或正则拼链；不重造通用基础工具，只造安全审计独有的核心壁垒。
2. **外紧内松，绝不锁死上限**：物理守死宿主机只读隔离、断网与凭据边界（API Key 永不进工具子进程、严禁加载目标仓不可信配置）；内部彻底放开输出 Token 长度、取消死板小步数截杀、超长日志无损落盘按需查阅。
3. **反应式中心调度 + 物理三分区黑板**：严禁自由网状 A2A 私聊；Lead 掌控并发队列与 `queue / steer / interrupt` 生命周期控制，Agent 之间仅经 `/audit`（只增 `facts/`、不可变 `claims/`、按代理私有隔离的 `notes/`）协作，独立证伪官零历史且优先异构模型家族。
4. **诚实三态 + 确定性验真**：动态验证严格输出 `CONFIRMED` / `REFUTED` / `ENV_BLOCKED`，严禁把环境受阻当误报静默删洞；实锤结论必须经 Flint 引擎独立断网复跑 PoC 验真。

---

## 演进路线概览

* **V1（已实现 · 完整前后端交付）**：单包 TS 核心（Pi SDK 原生工具复用 + `FlintOperations` 物理沙箱/黑板守卫 + `bwrap`/Docker 断网沙箱与独立 PoC 确定性复跑 + 反应式 `waiting_for_children` 调度器 + 低噪交互 CLI）+ 本地 HTTP/WebSocket 控制面 + 6 页交互式 React Web 工作台（态势总览 / 发起审计 / 实时工作台与三档插话 / 漏洞收件箱与原地追问 / 角色模型技能配置 / 环境体检）
* **V2（后续演进）**：`Flint MCP Server` + 多 Harness（Claude Code / Codex / ACP）平等混编 → 多机 Daemon 控制面 → `Patcher` / `Reflector` / PR 巡检 / `gVisor` & `Firecracker` 生产隔离

---

## 快速上手（V1）

```bash
# 1. 安装依赖并构建前后端
npm install && npm --prefix web install
npm run build

# 2. 环境体检（检测 bwrap / Docker / rg / fd / 模型凭据与异构路由）
npm run flint -- doctor

# 3. 启动完整 Web 工作台 + 本地 HTTP/WS 控制面（默认 http://127.0.0.1:3737）
npm run flint -- serve

# 4. 或直接通过 CLI 发起零准备白盒审计（支持运行中 Steer 插话 / resume / fresh-round / ask）
npm run flint -- audit /path/to/target-repo --budget 5 --context ./my-boundary.md
npm run flint -- resume ~/.flint/runs/<run-id>
npm run flint -- ask ~/.flint/runs/<run-id> C-001 "前置网关是否拦截了该路由？"

# 5. 运行完整自动化测试套件
npm test
```
