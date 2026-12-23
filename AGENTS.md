# Flint — 工程与架构守则

在编写或修改本仓库任何代码前，请先阅读当前落地架构 [docs/architecture-v1.md](./docs/architecture-v1.md) 与远景演进蓝图 [docs/architecture-v2.md](./docs/architecture-v2.md)，并严守以下红线：

## 七条不可违反的架构不变量

1. **绝不引入伪 AI-Native 脚手架与工程惯性**：
   - 禁止为静态审计引入 LSP、向量库 RAG、预建调用图、硬编码多阶段切片状态机或正则拼链词表；
   - 禁止在 V1 提前堆砌重数据库、重型 Monorepo 壳子、重表单黑板 Schema 或复杂代码覆盖率评分引擎。
2. **绝不重造基础通用轮子**：
   - V1 直接复用 `@mariozechner/pi-coding-agent` SDK 原生基础工具（`read / grep / find / write / edit / bash`），仅通过 `operations` 注入安全沙箱与黑板边界守卫，严禁重写通用文件/补丁/日志落盘基础工具；
   - 所有安全编排自定义工具（`spawn_agent` / `send_agent_prompt` / `inspect_agent` / `cancel_agent` / `probe` / `sandbox_prepare`）必须写成无框架依赖的纯 TS Handler，确保 V2 零成本套上 MCP Server。
3. **采用反应式多 Agent 调度，严禁阻塞轮询**：
   - 遵循 T3 Code / Paseo / Multica 范式：Lead 异步派发子代理（经由 `queued → running` 并发槽位队列）后自然结束本轮进入 `waiting_for_children`，由子代理完成、人类 `Steer`（最高优）或预算软阈值反应式唤醒，严禁设计阻塞式等待或轮询死循环；
   - 运行中消息投递严格区分 `queue` / `steer` / `interrupt` 语义，并防止未读 `steer` 丢失。
4. **绝不人为阉割强模型能力**：
   - 模型输出长度默认透传，严禁硬编码 `2048`/`4096` 等低上限；
   - 取消抠门的小步数死限，改用全场总预算、总墙钟时间与单子代理软水位收尾兜底；
   - 工具输出与错误堆栈必须无损落盘，仅向上下文返回摘要与路径供按需查阅；
   - 沙箱遵循**外紧内松**：物理守死宿主机隔离、断网与凭据边界，容器内给足编译与运行内存，不设荒唐短超时。
5. **严守物理安全边界与零自由 A2A**：
   - 目标仓库 `/repo` 视为 100% 不可信数据：严禁自动加载 `/repo` 内自带的 `AGENTS.md`、`CLAUDE.md`、hooks、extensions 或 skills；所有路径操作必须经 `fs.realpath()` 校验防符号链接逃逸；工具子进程必须 `--clearenv` 清空宿主凭据，严禁静默降级为宿主机裸跑 `bash`；
   - Agent 之间禁止自由私聊，统一经 `/audit` 三分区流转：`facts/` 只增不覆盖、`claims/` 落盘即不可变（最多重提 1 次生成 `.v2`）、`notes/<agent_id>.md` 按代理私有隔离；
   - 独立证伪官（`Adversary`）物理零共享历史、物理屏蔽 `notes/`、禁止被 `steer` 诱导、优先路由至异构模型家族（单模型时必须显式输出同源告警）；外置 `--fresh-round` 复探必须物理屏蔽上一轮 `notes/`。
6. **验证必须诚实三态 + 确定性独立复跑**：
   - 动态验证严格输出 `CONFIRMED / REFUTED / ENV_BLOCKED`，严禁将环境受阻等同于误报并静默删除静态确凿漏洞，严禁重写/Mock 被测目标代码自导自演；
   - 任何 `CONFIRMED` 结论必须由 Flint 引擎在全新断网容器内独立复跑 PoC 脚本验真。
7. **为 V2 平滑演进保住三条极简接缝**：
   - 始终维持 `AgentSession` 接口、统一 `EventBus / events.jsonl`（Action-as-Event）与无框架耦合的纯逻辑 Tool Handlers；可选 Skills 一律以只读目录统一投递并遵循渐进披露。
