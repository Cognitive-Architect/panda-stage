# Panda Stage · 三轮清理后的下一轮减量研究

日期：2026-12-12  
基线：[`f3e7341`](https://github.com/Cognitive-Architect/panda-stage/commit/f3e7341e983f5532c09b912633671d950fab28a7)（main，第三轮 #1689 合并后）  
状态：RESEARCH / 只读调查，未授权实施；本文单独存于 research 分支，不改变 main。

## 结论

下一轮优先退役历史验证器及其自我维持的合同，随后清除已退出 Cloud Touch 的 CSS/测试和可从 Git 历史恢复的输出。活跃产品架构减量沿用既有 C01 第二阶段 / P100，不另起重复工程。以保留真实业务能力、有效工程和安全合同为边界，不设删除数量门槛。

## 1. 当前事实

- [#1687](https://github.com/Cognitive-Architect/panda-stage/pull/1687)：删除 468 个文件，删除文件合计 87.86 MiB；保留 #767 完整基准链、许可和样例。
- [#1688](https://github.com/Cognitive-Architect/panda-stage/pull/1688)：删除 20 个文件，修改 6 个文件；旧 CSS 字节对比在基线已存在 218 条差异，改后 217 条。
- [#1689](https://github.com/Cognitive-Architect/panda-stage/pull/1689)：54 个文件，+13/-568 行；旧位置面板、启动占位、无引用导出退役。保留历史 CSS hash 合同及固定上游 parser-core；Linux 基线同样复现 19 项 unit / 6 项 integration 失败，不用清理掩盖真实失败。
- [当前 tree](https://github.com/Cognitive-Architect/panda-stage/tree/f3e7341e983f5532c09b912633671d950fab28a7/)完整递归返回 2,617 个 blob，共 123,477,374 B（117.76 MiB）。src 1,019；tests 842（unit 676、contract 29、integration 75，其余夹具、helper 等）；docs 504；scripts 214；其他 38。docs/evidence 374 文件、78,892,804 B（75.24 MiB，约占工作树 64%）。docs/research 66 文件、4,619,261 B；docs/test-receipts 32 文件、305,194 B。按 Git tree 的 size 加总，不是 .git、克隆包或安装包体积，也不是有效 LOC。
- [AGENTS.md](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/AGENTS.md) 第 8/9/10/11/12 节：正式目标为 Windows Dockview 工作台；不恢复 Cloud Touch，不擅改 main，不设额外门禁，历史文件按需通过 Git 查阅，大型验收产物放外部授权目录。

## 2. A 刀：退役历史 verifier 与失效台账（高优先）

### 已证实的事实

[package.json](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/package.json) 有 138 条 scripts，106 条 verify:*。对应 [verification-manifest.json](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/scripts/verification-manifest.json) 106 条：active 73、manual 21、needs-review 12。[实际 CI](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/.github/workflows/ci.yml) 与 [CI 规则](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/docs/ci-routing.md) 只跑 Core：typecheck/lint/unit/integration/build，旧八个 subsystem aggregator 和 Full 已退役；manifest 不负责 CI 路由。[manifest 合同](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/tests/contract/verification-manifest.test.ts#L40-L59) 强制每个命令有一条记录，且 [L141 起](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/tests/contract/verification-manifest.test.ts#L141-L156) 要求文件存在。[旧清单](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/docs/testing/ci-lean-02-inventory.md) 也明示其只做了有界盘点，不是整个 scripts 的审计。

- **明确失效候选：** `verify:issue663-dialogue-voice`：manifest 注释明确 RETIRED，旧 IPC harness 不能跑完现行桌面流程。删除旧脚本/命令/对应台账项，保留现行 trim/silence/export 等回归，并将 chooser 的未覆盖 bind/replace/unbind、History、Undo/Redo、BGM/SFX 隔离保留于 [#1514](https://github.com/Cognitive-Architect/panda-stage/issues/1514)。不能把这些覆盖标成 PASS。
- **大型候选：** [verify-issue609-character-assembly.cjs](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/scripts/verify-issue609-character-assembly.cjs) 7,566 原始行 / 432,346 B。manifest 明示其历史 fixture 缺 keywords、旧 BottomWorkspace 交互消失；[verify-r06-assembly.cjs](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/scripts/verify-r06-assembly.cjs#L133-L150) 已检查 Dockview 舞台及旧 BottomWorkspace 不存在。package 仍有主命令及 issue792、797、798、799、813、820、822 七个别名。不能直接删除整文件：逐别名核对真实尚有效的口型/表情、编辑保存重开、装配空间、导航等，将有效行为迁至现行测试/工作台；只移除旧壳和已替代部分。#1514 仍负责剩余实际验收。
- needs-review 12 项：day03/05/06/07/08/09、gate-a、issue95/99/100/101/125。不是自动删单，优先核对新测试和 CLI/发布使用；`verify:issue125` 仍调用 issue76 与 issue102-task3，不能只按是否出现在 CI 判断。
- [issue228-verifier-repair](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/tests/contract/issue228-verifier-repair.test.ts) 读取旧 issue102-task2 verifier 源码，要求保留历史 chrome 几何等。这种测试要和对应 verifier 同步退役或迁移真实仍需要的生命周期行为。

### 实施建议

把命令登记表收缩为少量真正维护的当前 verifier（包括实际 Windows Electron、发布/打包、恢复、FLA/媒体安全）。旧命令、对应脚本、专用 fixture/helper、引用文档和纯历史合同作为同一变更处理；独立保留当前业务回归与 CI 合同。不为了保持台账让不能运行的脚本常驻。不批量把 manual 或 active 当废物。

## 3. B 刀：Cloud Touch / 旧 CSS 分割合同退役（最高代码维护收益）

### 证据

- [EditorShell.tsx L3703-L3704](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/src/renderer/shell/EditorShell.tsx#L3703-L3704) 固定 device-mode/layout 为 desktop，[EditorWorkbench.tsx](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/src/renderer/shell/EditorWorkbench.tsx) 实际使用 Dockview。
- [styles.css](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/src/renderer/styles.css) 仍导入大量历史文件。styles 目录 172 文件，约 1.05 MiB；compat 11 文件、84,130 B；名字含 portrait 的 CSS 21 文件、179,337 B（与 compat 有重叠，不是可删除量）。[s07-08 portrait-dialogue](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/src/renderer/styles/compat/retained-task-surfaces/s07-08--portrait-dialogue-original.css) 的规则明确要求 cloud-touch + portrait；[s06-14 portrait-layout](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/src/renderer/styles/shell/layout/s06-14--portrait-layout.css) 使用旧 data-shell-mode='portrait'。
- [css-split-manifest.json](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/scripts/css-split-manifest.json) 159,435 B，固定 2026-09-15/16 的历史分割边界、旧 blob、hash、顺序；[verify-css-split](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/scripts/verify-css-split.cjs) 重建并逐字节核对旧 CSS。[#1688](https://github.com/Cognitive-Architect/panda-stage/pull/1688) 为删除三个只有换行符的 CSS 保留空行位置并改 verifier，仍有 217 条基线历史差异。[#1689](https://github.com/Cognitive-Architect/panda-stage/pull/1689) 明确保留受 hash 合同约束的旧 CSS。
- [issue553-ser06.test.ts](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/tests/contract/issue553-ser06.test.ts) 共 763 原始行，读取历史 map、manifest 和 hash，明确检查旧 portrait selector 与导入顺序。[vitest.config.ts](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/vitest.config.ts) 把 tests/contract 与 tests/unit 都纳入日常 unit。
- 17 个 `tests/unit/editor-issue*-portrait*.test.ts`，共 66,175 B。实例：[issue347](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/tests/unit/editor-issue347-portrait-transform.test.ts) 检查真实精度与旧 portrait CSS；[issue359](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/tests/unit/editor-issue359-portrait-timeline-polish.test.ts) 同时检查实际对白点击语义和 cloud-touch 选择器；[issue326](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/tests/unit/editor-issue326-portrait-canvas-cleanup.test.ts) 已有正式桌面单一 owner 检查。
- [PortraitPropertiesSections.tsx](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/src/renderer/shell/PortraitPropertiesSections.tsx) 仍存在；其命名不足以证明无人调用，检查当前消费者后再决定删除或改名。保留实际共享变换草稿与提交 owner。

### 实施建议

以现在的 DESIGN 和 Dockview 行为替换旧 CSS 字节等价目标。先明确废止已结束的机械拆分历史合同，将其原件交给 Git 历史；不靠修改 hash 维持无价值规则。随后从纯 Cloud Touch / portrait 条件块开始，删未命中的规则，合并同一现行面板中已被后续规则完全覆盖的样式，保留桌面窄宽、布局、键盘、焦点和有效控件样式。混合条件文件按选择器删除，不因文件名删除整文件。旧测试只迁移有效产品断言，例如精度、手势、选区、实际布局；保留有意义的 token、安全或唯一 owner 合同。按实际影响做定向桌面验证 + 自然 Core，不新设大门禁。

这刀需 Owner 明确授权废止过期合同；不能直接删测试绕过现行合同。

## 4. C 刀：验收输出离开正式工作树（最高磁盘收益）

证据目录总计 75.24 MiB。以下七组是优先核对的输出候选池，而非已证明可删：

| 路径 | 文件 | MiB（约） |
| --- | ---: | ---: |
| [issue-102](https://github.com/Cognitive-Architect/panda-stage/tree/f3e7341e983f5532c09b912633671d950fab28a7/docs/evidence/issue-102) | 21 | 4.75 |
| [issue-754](https://github.com/Cognitive-Architect/panda-stage/tree/f3e7341e983f5532c09b912633671d950fab28a7/docs/evidence/issue-754) | 15 | 4.39 |
| [issue-751](https://github.com/Cognitive-Architect/panda-stage/tree/f3e7341e983f5532c09b912633671d950fab28a7/docs/evidence/issue-751) | 19 | 4.12 |
| [issue-100](https://github.com/Cognitive-Architect/panda-stage/tree/f3e7341e983f5532c09b912633671d950fab28a7/docs/evidence/issue-100) | 4 | 3.59 |
| [gate-a](https://github.com/Cognitive-Architect/panda-stage/tree/f3e7341e983f5532c09b912633671d950fab28a7/docs/evidence/gate-a) | 11 | 3.46 |
| [issue-109](https://github.com/Cognitive-Architect/panda-stage/tree/f3e7341e983f5532c09b912633671d950fab28a7/docs/evidence/issue-109) | 11 | 3.46 |
| [issue-745](https://github.com/Cognitive-Architect/panda-stage/tree/f3e7341e983f5532c09b912633671d950fab28a7/docs/evidence/issue-745) | 6 | 2.70 |
| 合计 | 87 | 26.49 |

其中 [verify-gate-a.cjs](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/scripts/verify-gate-a.cjs#L13-L15) 定义 evidenceDirectory，并在 [L143-L144](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/scripts/verify-gate-a.cjs#L143-L144) 重建输出目录；它不是天然需要跟踪的测试输入。保留脚本的发布/真实打包功能；实施时区分同目录中现行依赖的输入与生成输出。大 JSON 例如 [#739 differential](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/docs/evidence/issue-739/issue739-open-fill-corpus-differential.json) 5.48 MiB，存在独特 FLA 研究和未定因果，[研究说明](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/docs/research/issue-739-open-fill-corpus-differential.md) 不可视为已解决，优先保留证据，或将机器明细迁至可追溯固定提交，保留结论与必要输入。

#767 U1/U2/U3 共 64 文件、约 26.53 MiB；#1687 已明确保留完整基准链。作为保留组，不纳入本刀的预计删除量；只有另行确认当前引用与基准替代后才能压缩历史运行副本。

按 Git tree 的已有 blob SHA 分组（仅利用 Git 元数据，不另跑 hash）：相同内容额外路径共 12,325,792 B（约 11.75 MiB），与上述目录重叠，不能累加。例：docs/design/huabu.png 与运行时 canvas-empty-state.png 同一 blob；Day06 与 Gate A 两张帧分别重复。删除 docs 端之前更新有效链接；保留运行时素材、独立 demo/测试夹具及不同输入身份。Git 已按对象去重，释放的是工作树路径/字节，不承诺同等克隆体积收益。

实施按现行引用分为 INPUT / CURRENT_BASELINE / GENERATED_OUTPUT / HISTORICAL_ONLY：只删除已证实后两类无现行读者的产物；历史查阅用固定提交链接。不要动 Git 历史、许可、外部源素材及未知用户文件。

## 5. D 刀：历史文档与重叠入口清理

- [docs/THIRD_PARTY_NOTICES.md](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/docs/THIRD_PARTY_NOTICES.md) 和 [docs/third-party-notices.md](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/docs/third-party-notices.md) 同职责但内容不同。前者记录 fla-viewer、d3-ease、Excalidraw、RF-P5 等，后者有 Flare Classic Motion Sync 的完整 BSD 文本和来源。建议合并到 AGENTS 链接的前者，完整保留许可文本、revision、限制与来源，更新所有链接，再移除后一入口。不能当重复字节直接删。
- [FLA-V1-POST-MERGE-HANDOFF.md](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/docs/handoff/FLA-V1-POST-MERGE-HANDOFF.md) 522 行，还将 V1.5 列为研究未来方向、引用旧切片历史回执；可把仍有价值的安全/来源/限制归并至现行 FLA 合同后退役交接。另两份 handoff 分别是 issue-713 timeline 和 [issue-260 parser policy](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/docs/handoff/issue-260-fla-parser-policy.md)；后者包含固定 parser pin、安全/升级规则，先保留或迁入正式文档，不能一刀扫掉。
- 32 份 test-receipts 优先核对 DAY-11/12/13/14/26、M1/M2/M3、GATE-A 等历史输出；最新 rig 系列与活跃票/合同有关时保留。不为删回执删真实测试。
- [CI 文档](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/docs/ci-routing.md) 保留现行规则；[development](https://github.com/Cognitive-Architect/panda-stage/blob/f3e7341e983f5532c09b912633671d950fab28a7/docs/development.md) 仍有历史 Day17/M1 命令。命令退役同时更新导航，避免为了旧链接恢复文件。

## 6. E 刀：代码/依赖定向二次清理（低于上述优先级）

现有 package 有 11 个 runtime 依赖、19 个 devDependencies（以实际文件为准），未做全项目引用图，未发现可直接宣布删除的具体依赖。实施时用既有 Knip（如环境已装）定点扫 src/tests/scripts 和所有 renderer/preload/main/worker HTML 入口；确认动态 import、IPC、配置、生成入口、固定 parser closure 与原生媒体工具。只移除无实际消费者的模块/导出/类型/依赖，同时更新 lockfile，不添加新框架或常驻工具。GitHub code search 本次对已知存在符号也返回空，不能当作“无人引用”的证据。

活跃架构不要另开同类减量计划：[C01 第一阶段 #1618](https://github.com/Cognitive-Architect/panda-stage/issues/1618) 已完成主体合流；[第二阶段 #1629](https://github.com/Cognitive-Architect/panda-stage/issues/1629) 已规划 S2-A 引用遍历归一、S2-B 角色装配双壳、S2-C 属性/生成控制器、S2-D FLA 图形解释与输出；[P100 #1615](https://github.com/Cognitive-Architect/panda-stage/issues/1615) / [#1616](https://github.com/Cognitive-Architect/panda-stage/issues/1616) 已覆盖重复求值。现行 [Genesis #1661](https://github.com/Cognitive-Architect/panda-stage/issues/1661)、[RF-P6.5 #1685](https://github.com/Cognitive-Architect/panda-stage/issues/1685)、[#1683](https://github.com/Cognitive-Architect/panda-stage/issues/1683) 等仍有开放的交付/验收义务，先核对现行 main 实际状态，避免清理抢占共同业务路径。PR 已关闭或合并不等于所有子票验收通过。

## 7. 建议执行顺序及最小交付

A（明确失效 verifier、台账/测试）→ B（旧 CSS 机械合同和纯旧壳）→ C（生成输出及重复文档素材）→ D（合并长期文档入口）→ E（有证据的小范围代码/依赖尾扫）。A/B 是本轮高维护收益，C 是高字节收益；不要求五个包独立 PR，可用一张明确授权的清理票和同一清理 PR 分批提交。C01/P100 保持原母图，不重复安排。

执行者仅对候选做最短引用核对（例如 git grep -n -F、现行测试/构建配置、活跃票），迁移有价值行为，删除已确认死路径；不全量重跑历史 verifier，不做新全量 hash，不用删除量或降低断言换 CI 绿灯。按照 AGENTS 复用自然 CI 与必要 Windows 定向运行，记录实际路径和净量。当前只是研究，不创建实施票、不修改产品代码。

## 8. 调查边界

使用 GitHub connector 的完整 tree、固定提交上的文件内容、相关 PR 和 Issue 原文；没有本地 checkout、没有运行 Knip、测试或 Electron，也没有可调度的独立后台研究 agent。因此本文是有源码依据的定向研究，不是完整可达性扫描，候选池不能作为确定删除清单。引用搜索返回空不能作为负向证明。只在独立 research 分支存放本 Markdown，不直接写 main、不开 PR、不改变现行工单。


## 9. Owner 已确认决策（Grill with Docs，Q1–Q38）

状态：五轮 Q1–Q48 全部确认；正式施工尚未开始。本节是对第 1–8 节初始建议的授权补充；冲突处以此处已确认决定为准，不代表清理已实施。

- Q1–Q8：全仓调查、退役失效合同、合并有效行为等价测试、历史资料交 Git 历史、授权自主清理、允许局部活跃减量但大型替代沿用 C01/P100、禁止过度验证、一票一共用 PR 不改写历史且不擅合 main。
- Q9：废止 #530/#553 等旧 CSS 机械分割、历史 Hash/顺序合同；现行 DESIGN 与桌面表现是依据。Q10：废止独立 verifier manifest 及自我维持合同，命令以 package.json/开发指南为准。Q11–Q15：退役过时脚本、按实际验证价值删并测试、保留独立业务边界、同步删除仅服务废弃测试的产品实现、旧路径失败可退役但当前真实缺陷正常修复。Q16–Q17：保留 Core、必要专项、真实创作验收三层；阶段验证结束后迁移有效长期回归，默认退役一次性验证器。
- Q18–Q20：退出 Cloud Touch 及旧移动布局，保留桌面窄宽能力；自由合并/删除/重命名 CSS，沿现有 base/shell/features 等实际职责收敛。Q21–Q23：旧家具与专属附属物闭包退役；移除无职责包装，保留安全/事务/生命周期/IPC 边界；递归清理本次产生的孤立依赖。Q24–Q28：保留当前有效工程、FLA/XFL 与正式合同的兼容；退役无效实验及调试入口；核对真实引用后清理依赖/lockfile；替代完成后退出双轨；不造清理管理框架。
- Q29–Q32：文档按长期规范/活跃任务/有效研究/历史资料处理，提炼已落实研究的有效结论；未验项归活跃 Issue；测试输入、研究基准、生成产物、历史证据明确区分。Q33：解除 #767 完整历史链默认保留，允许淘汰重复运行记录，保留真正必要的输入、独特证据与结论（覆盖第4节原保留建议）。Q34–Q35：合并无独立职责的重复资源，生成输出默认仓库外或已忽略目录。Q36–Q37：归并权威文档与许可，现行链接更新，历史链接指固定提交。Q38：专项自身也适用退役原则，长期规则归 AGENTS，施工史归 Issue/PR/Git。


### 最终施工与交付合同（Q39–Q48，Owner 全部确认）

- Q39：定位为正式全仓减量改造，不再重复研究或仅交候选清单。
- Q40：五刀连续施工：①解除历史合同及登记约束；②产品代码、旧 UI/CSS 与无职责兼容/包装减量；③验证脚本、测试、夹具及诊断工具减量；④文档、证据与重复素材减量；⑤递归清理孤立依赖、配置、链接及长期规则收口。按实际依赖局部调整，不逐刀重复审批。
- Q41：统一四种处置：无有效职责则删除；已完整替代则退役；部分有效则迁移后删除其余；独立有效则保留。
- Q42–Q43：局部阻塞不妨碍其他清理；无文件数、LOC、体积上下限，不追求凑数。
- Q44：授权施工 Agent 在已确认范围内自主实施、迁移、更新依赖和提交共用 PR；只有确实需要牺牲现行能力、破坏有效工程或改变已确认产品决策时才提交 Owner 决定。
- Q45：保护 Genesis、RF-P6.5、C01、P100 的真实交付、有效接口与尚未完成的验收义务；大型活跃架构替代沿用原路线图。
- Q46：复用现有 Core CI、必要定向验证及一次实际增量独立 Review，不新增门禁或全仓历史 verifier sweep。
- Q47：收尾在 AGENTS.md 沉淀长期规则：一个有效职责一套正式实现；替代完成后退役闭包；阶段验证只保留长期有效回归；历史交 Git、生成产物默认不入库；不得以过期合同保护失效实现。
- Q48：完成合同为五刀实际交付、过期合同退役、旧 UI 专属遗留退出、有效测试及专项验证保留、无价值资料和生成产物退出、孤立代码和依赖收口、保护现行产品及有效工程、Core/必要定向验证与独立 Review 完成、AGENTS.md 规则沉淀。局部尚未解决的阻塞据实记录，不虚报 PASS。

**决策状态：OWNER_CONFIRMED · Q1–Q48 全部确认，Grilling 收口。** 进入正式规格及一张自包含实施 Issue、共用 PR 的建立阶段。当前提交只记录决策，不代表清理已经实施，不改变 main，不创建额外历史归档体系。施工须刷新最新 main 与实际活跃工单；固定研究基线只作为候选证据。
