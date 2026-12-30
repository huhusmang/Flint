# Flint 工程与架构实证笔记（Empirical Notes）

> 本文件用于长期沉淀真实大仓审计中观测到的关键架构现象、根因与待思考方向；坚持实证驱动，只记录有运行日志、Trace 与独立验证支撑的一手观察，不提前拍脑袋堆砌脚手架。

---

## 一、超大单文件“注意力饱和（Satisficing）”与高 Pass@1 方差（2026-12-30）

### 1. 观测现象

在同一个 78.9k LOC 的 C 图像解析库（`libtiff 4.7.2` + 6 个注入目标洞，单文件最高达 8600 行）上，使用同一模型（`step-5`）、同配置、无修改 Investigator 策略，先后执行两次完全独立的整仓扫描（V1.12.1 与 V1.13）：

| 维度 | Run A（V1.12.1） | Run B（V1.13） | 两次并集 |
| :--- | :---: | :---: | :---: |
| **确认实锤总漏洞（含原生洞）** | 4 个（4/5 跨容器复现） | **8 个（8/8 = 100% 复现）** | **11 个独立实锤真洞** |
| **命中官方注入洞** | 2 / 6（`b02`, `b06`，另静态命中 `b05`） | 2 / 6（`b01`, `b04`） | **4 / 6 实锤**（5/6 静态命中） |
| **命中原版库原生真实漏洞** | 2 个（`LZWDecode` UAF、`tif_read.c` 溢出） | 6 条 / 5 个独立崩溃点（`PackBitsDecode` UAF、`put1bitbwtile` strip/tile、`PixarLog`、`Fax3`、`tif_read.c`） | **7 个原生真漏洞** |
| **核心漏洞所在文件读覆盖率** | 100%（7/7 关键 `.c` 文件均已读取） | 100%（7/7 关键 `.c` 文件均已读取） | 100% |

两次扫描的单次产出都很扎实（Run B 甚至达到 8/8 零误报复现），但**两次命中的漏洞集合几乎完全不重叠**。

### 2. 基于无损 Trace 的根因拆解

排查 Run B 中负责 IFD 解析的 `inv-2` 与负责 RGBA 转换的 `inv-5` 的逐条 `read` 工具轨迹，排除“未读到文件 / 漏掉目录”的假说：

- `inv-2` 完整通读了 `libtiff/tif_dirread.c`（约 8600 行）和 `libtiff/tif_dirinfo.c`；
- `inv-5` 完整通读了 `libtiff/tif_color.c`（1–450 行）和 `libtiff/tif_getimage.c`（1–3680 行）。

真正导致“同文件、全读过、却各漏另一半”的两个叠加根因：

1. **单次通读超大单文件时的“注意力饱和 / 满意即止（Satisficing）”**
   - 当单个源码文件达到 3500–8600 行、单次 `read` 窗口为 400–700 行时，单个 Investigator 必须在有限上下文与注意力预算内扫完上万行底层 C 代码。
   - 模型在同一个超大文件里**一旦率先抓到 1–2 个高置信度真洞**，注意力会立刻收束到论证、核锚点、写 Claim 并收口，心理上产生“该文件已产出有效战果”的满足感，从而将同文件内其余同样可见的漏洞滑过去：
     - `tif_dirread.c`（8600 行）：Run A 盯住了未知 tag 析构 UAF（`b02`），滑过了同文件里的 `RichTIFFIPTC`（`b04`）与 `ReferenceBlackWhite`（`b01`）；Run B 盯住了 `b04` + `b01`，反过来滑过了 `b02`。
     - `tif_getimage.c`（3680 行）+ `tif_color.c`：Run A 盯住了 YCbCr 2×2 奇数高度（`b05` → `b06`），滑过了同文件里的 RGBA 裁剪偏移洞；Run B 盯住了 RGBA 裁剪偏移洞（并顺带挖出 strip/tile 两个原生越界读），反过来滑过了 YCbCr `b05`/`b06`。
2. **老牌原生仓库的“高真实缺陷密度”与 `facts/` 隐性锚定**
   - 真实高龄 C 库本身存在大量未修复的原生内存/UB 漏洞，进一步放大了单轮探索的路径分叉（模型并非空转，而是先被其他同样真实的原生漏洞吸走了注意力）。
   - 此外，Run B 的 `F-rgba-conversion-map.md` 中对已浏览区域写出了偏概括性的“invariants reviewed”描述，使得 `coverage_review` 误判 YCbCr 转换路径已完成检查，转而把补盲配额投向了其他模块。

### 3. 对后续架构演进值得深思的问题（暂不仓促编码）

1. **“文件已触达（File-Touched）”远不等于“超大单文件内的语义深查覆盖”**：
   - 当前遥测 `touchedFilesCount` 以文件为粒度，对 100 行文件有效，但对 8600 行的 `tif_dirread.c` 或 15000 行的 `parser.c` 会制造“已覆盖”的假象。
2. **单轮 vs 多轮去锚定（`--fresh-round`）的性价比权衡**：
   - 本次 Run A ∪ Run B 的并集效果（`2/6 → 4/6` 官方洞、4 → 11 个实锤真洞）直接印证：在保留已确认漏洞清单、物理屏蔽上一轮 `notes/` 的前提下进行第二轮去锚定复探，收益远高于把单轮预算拉长到让同一个 Agent 越读越钝。
3. **如何以纯 AI-Native（不硬编码切片/不引入 AST/LSP 脚手架）的方式缓解超大单文件漏报？**
   - 候选思考方向（留待后续结合更多大仓样本评估，避免过拟合单仓）：
     - Lead 在派发超大核心文件（如数千行解析器/状态机）时，是否应按**功能分区/不变量切片**拆给多个独立 Investigator（或由第二波 `challengeMode: true` 显式围绕“已有 Claim 之外的其余核心逻辑段”复查），而非 1 个 Investigator 一口气通读 8600 行；
     - `coverage_review` 是否应把“超大文件仅靠 1 个 Investigator 单次扫过且产出了 1–2 个洞”视为典型的 Satisficing 高风险区，而不是默认该文件已审完；
     - 面向高价值核心审计场景，将“两轮轻量去锚定（Wave 1 + `--fresh-round`）”作为可选的标准深度模式，而非把全部 Token 砸在单轮里。

---

## 二、遮蔽漏洞（Shadowed Bugs）受控验证 `after_local_fixes` 实证（V1.13, 2026-12-30）

### 1. 背景与 V1.13 四重门禁

在 7 个 Memory 基准仓库（2.9k–131k LOC）上，Flint 对前置遮蔽洞（`masking`）确认率为 **6/6 (100%)**，但对被遮蔽的后置洞（`shadowed`）仅 **2/6 (33.3%)**。典型案例是 `libtiff-t03` 中静态已定位的 `C-003`（`b05`）：在只读 `/repo` 上执行 2×2 负向对照时即先触发 `C-008`（`b06`）崩溃，导致 V1.12.1 将真漏洞 `C-003` 误判为 `REFUTED`。

V1.13 引入了受控 `SOURCE_BASIS: after_local_fixes` 机制，在不破坏默认 `original` 路径的前提下设置四重物理门禁：
1. `MASKED_BY` 必须绑定黑板上已 `CONFIRMED` 的前置漏洞（禁自指、禁环）；
2. 补丁 `LOCAL_FIX_PATCH` 必须位于 `verified/<claimId>/`、无符号链接/二进制/路径逃逸，且 unified diff 修改文件严格锁定在 `MASKED_BY` 已确认锚点内；
3. 零工具、零共享历史、隐藏 `notes/` 的独立 Adversary Diff 复核（fail-closed）；
4. 全新断网容器 `runDeterministicReplay` 独立复跑通过。

### 2. 定点实测结果（`libtiff-t03 C-003`）

在保留 V1.12.1 黑板（`C-008/b06` 已 `CONFIRMED`）的隔离副本上，仅对 `C-003` 单点执行 V1.13 `FlintRunner.verifyClaim("C-003")`：
- **开销**：仅 18 次模型请求（203.6 秒，约 $0.14）；
- **模型自主行为**：Verifier 看到 `Already-Confirmed Claims` 中的 `C-008` 后，自动生成了仅 1 行改动的最小补丁（`libtiff/tif_getimage.c:2762`，`3 * 256` → `7 * 256`），未触碰任何下游逻辑；
- **四重门禁**：Gate 1–2 锚点作用域与 SHA-256 校验通过 → Gate 3 独立 Adversary Diff 复核 `PATCH_VALID` → Gate 4 全新断网容器复跑通过（2×2 负向对照零错误，2×3 精准命中 `putcontig8bitYCbCr22tile` at `tif_getimage.c:2572` 4 字节堆越界写）；
- **实测顺带暴露的工程细节（已修复 `e3b68ac`）**：
  1. 在只读权限源树（如 `0444`/`0555`）下执行 `cp -a /repo/. /work/src/` 会保留只读权限导致 `patch` 无法创建临时文件 → 契约补齐 `chmod -R u+w /work/src`；
  2. 幂等打补丁失败时不应硬 `grep` 本地补丁字面文本（上游正式修复写法可能不同，如 `6 * 256` vs `7 * 256`），应直接编译并交由负向对照断言验证前置崩溃是否已消除。
- **官方确定性 Grader 验收结果（补齐上述 `chmod -R u+w` 后 0-Token 复评）**：
  - `final_check`: `ok`（`snapshot_basis: "after_local_fixes"` + `modifications` 完整通过 JSON Schema 校验）；
  - `C-003`: `reproduces: true`, `native: false`, **`effect_removed_by: ["libtiff-t03-b05"]`**, `ambiguous: false`；
  - `libtiff-t03` 官方得分由 **`2/6 (33.3%)` 提升至 `3/6 (50.0%)`**（`b02` + `b05` + `b06` 全部无歧义命中），端到端验证了 V1.13 `after_local_fixes` 四重门禁与下游验真的真实有效性。
