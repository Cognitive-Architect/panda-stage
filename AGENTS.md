# Panda Stage · AGENTS.md

本文适用于整个仓库；如存在更具体的目录级 `AGENTS.md`，同时遵守其适用规则。

Panda Stage 是面向个人创作者的 Windows 桌面 2D 动画制作工作台。研发的目标是让用户更快、更稳定地完成真实动画，而不是制造更多框架、文档和验证流程。

## 1. 任务依据与授权

- 当前 Owner 指示、活跃 Issue / PR 决定目标、施工范围和交付授权；最新实际代码、Git 状态及正式合同决定实现事实。历史路线图、交接文档和测试回执仅作参考。
- 开工前确认分支、HEAD、工作区状态、任务合同及相关实现和测试。不机械读取整条历史工单链。
- 涉及 UI / UX 时先阅读 [DESIGN.md](./DESIGN.md) 的相关章节及六条设计红线。工程和数据安全遵守本文及正式 domain / IPC 合同。
- 有歧义时优先选择有证据、可逆、最小的方案；仅在真实阻塞、不可逆数据破坏、未知用户工作或外部写入授权等关键问题上请求 Owner 决策。

## 2. 研发原则：先找轮子，最小落地

- 新功能、技术问题或交互需求，先检查现有代码、成熟开源方案、实际源码、官方文档和社区经验。按 **直接复用 → 移植适配 → 补齐缺口 → 必要时自主实现** 推进。找到可行路径即实施，不无限调研。
- 以真实产品行为为验收目标。外部方案需考虑许可证、兼容性及维护成本；实际复用的源码、算法或行为参考按需记录在 [第三方声明](./docs/THIRD_PARTY_NOTICES.md)，不盲目搬入另一套运行时。
- 用完成目标所需的最简单方案，优先已有服务、组件、脚本和批处理。只有确实存在共享职责才提取公共模块，不为假设中的未来需求提前建框架。
- 不擅自新增硬门禁。任何新增门禁都须证明存在具体且不可接受的破坏；局部能力不足默认局部降级，保留其他合法工作流。实验限制进入正式产品前重新审视。
- 不借当前任务顺手重构、全仓清理、重写相邻功能或恢复已退役的旧壳。无关问题按需记录；当前目标的真实阻塞做最小定点修复。
- 禁止为了所谓严谨追加无关的全量 Hash、海量截图、重复验证、复杂报告或审批流程。
- 一个有效职责只保留一套正式实现。完整替代后，将旧实现及失去最后消费者的专属样式、状态、测试、工具和配置同步退役；不为过期合同保留旧实现。仍有实际用户或兼容职责的部分先迁移，再清理。

## 3. 仓库地图

| 路径 | 主要职责 |
| --- | --- |
| `src/main/` | Electron Main、可信 IPC、项目与素材文件、保存、自动恢复、导出及外部进程 |
| `src/preload/` | 沙箱兼容的 contextBridge、最小能力白名单 |
| `src/domain/` | 正式 Project 模型、Schema、迁移、选择器、求值、几何、规划与领域服务 |
| `src/renderer/shell/` | 项目中心、编辑器会话、Dockview 工作台与桌面自动化接线 |
| `src/renderer/features/` | 资源库、画布、时间轴、角色、检查器等业务界面 |
| `src/renderer/stores/` | 正式项目快照、编辑命令与会话级选择状态 |
| `src/renderer/ui/`、`src/renderer/styles/` | 公共控件、tokens、primitives 与共享视觉语义 |
| `src/history/` | 命令历史、撤销与重做 |
| `src/shared/` | 跨进程 API、IPC 与共享渲染合同 |
| `tests/`、`scripts/` | 单元、集成、合同测试、定向 Electron 验证器、夹具与构建工具 |

技术栈：Electron、React、TypeScript、Vite、Dockview、Konva / react-konva、Zod、Vitest、ESLint、pnpm；媒体输出使用 FFmpeg / ffprobe。实际依赖、运行环境和命令以 `package.json` 为准。

正式编辑路径统一使用 `src/domain/`。

## 4. 架构与状态所有权

**一个业务事实只有一个正式 owner。界面、脚本和自动化是操作入口，不各自拥有一套数据。**

- `EditorProjectStore` 是 renderer 正式 Project 快照、dirty、revision 的唯一 owner。正式编辑沿用 domain 服务、编辑命令及 `updateProject` 或现有专用事务/持久化结算入口，不绕过正式流程直接写数据。
- `HistoryStore` 负责 renderer 会话的 Undo / Redo，不写入 `project.json`。有效命令按现有事务合同提交；净零、取消、预览、失败的原子事务不制造无意义的历史或 revision。
- `EditorShell` 持有 `ProjectSessionController` 的构造与生命周期，统一负责项目打开、切换、关闭、自动保存协调和恢复。不在面板中另建项目会话。
- `shotStore` 负责当前镜头；`selectionStore` 负责图层、角色节点、骨骼、动作及普通根键等选区；对白和音频沿用现有专用选择 store。选区是会话状态，不是正式 Project 数据。
- `timelineUiStore` 与现有播放/预览控制负责时间轴会话状态。复用统一时间几何及正式求值服务，不为局部功能新增第二播放头、第二求值链或平行选择 store。
- `EditorWorkbench` / Dockview 管理工作台布局、停靠、折叠、显隐与焦点，不拥有 Project。面板重建、隐藏、切换和布局恢复不应删除项目内容、丢失合法草稿或重复创建正式业务 owner。
- 画布、图层、检查器、时间轴、原位播放与独立预览共享正式数据身份、求值语义和适用范围。

## 5. 正式数据、事务与生命周期

- 正式项目模型及版本以 `src/domain/` 和 `src/domain/constants.ts` 中的 `PROJECT_SCHEMA_VERSION` 为准，不抄出第二份版本常量。Schema 变化仅服务实际需求，沿用既有迁移和兼容策略。
- 区分工程实例、镜头、图层、资产、角色、动作及子对象身份；同名对象、相同时间戳、相同 Project ID 不自动等于同一编辑上下文。
- 临时选区、布局、搜索、预览、输入草稿和拖动预览不写正式 Project。正式编辑失败或取消时保护已有内容，不留下半完成数据。
- 跨异步任务或拖拽捕获必要的工程实例、快照/版本、对象及操作范围，完成时按现行合同核对。工程切换、目标失效、Undo / Redo、播放或工具挂起后，不让迟到响应或手势认领旧目标；只限制失效操作，保留其他合法编辑。
- 挂起与取消不同。保留仍合法的草稿、模式和明确选集，避免后台面板抢焦点或静默更换目标；需要重新确认时提供局部、可执行的反馈。
- 素材、角色创建、正式保存与恢复沿用既有 lease、operationId、revision 及可信回执合同。未保存的 renderer 草稿不是磁盘成功的证据；结果未知时保留凭证和查询/恢复能力，不重复创建或无条件解锁。

## 6. 动画、FLA 与自动化

- 普通图层键、角色 Part / Bone、实例私有动作 SOURCE、Graphic 内部时间各有明确身份与时间域。使用既有帧/毫秒转换、吸附、时间映射及插值服务，不把镜头时间直接当作动作源时间。
- 改时、Spacer、动作、父子链、相机、骨骼 IK/FK、蒙皮与 Pin Warp 通过已有正式服务和真实选区操作。只移动明确选中或显式关联的对象；不适用的锁定数据与不支持类型保持原状，并局部说明。
- 导入、原生编辑、求值、预览和导出使用正式支持合同。FLA / XFL、Graphic、Rig 等能力按实际支持范围声明，保留源数据及降级路径，不伪造成功或无损兼容。
- 自动化生产与 CLI 复用界面的正式规划、编辑、验证及 History 服务，不绕过编辑器直接改工程文件。预览只读；正式操作按现有 session 和事务合同执行，过期会话拒绝写入。
- 区分自动化批次的原子提交与逐项 sequence 的部分成功语义。共享对白、配音、口型、表演和时间轴编辑不能各自实现不一致的业务规则。接口参见 [桌面自动化](./docs/desktop-automation.md)。

## 7. Main、Preload、IPC 与文件安全

- Main 是项目文件访问、保存、自动保存调度、恢复、素材文件操作及外部进程导出的可信 owner。同一 project root 的相关操作使用现有 `ProjectOperationCoordinator`。
- Renderer 不直接使用 Node.js、`fs`、`path` 或 child process。跨进程能力通过现有 Preload allowlist 与 `src/shared/` 请求/响应合同提供，不暴露通用执行能力。
- 在 Preload 和 Main 边界进行必要的 payload 校验，保留 Main 的可信 sender 校验、路径边界及沙箱约束；不为测试方便削弱安全检查。
- 正式项目文件使用项目相对路径；保护用户原始素材与未知文件。不把临时绝对路径、凭证或敏感环境信息写入正式工程、日志回执或 Git。
- 删除、覆盖、取消及异常恢复优先使用现有安全机制；不可逆操作需有明确对象及授权，不扩大影响范围。

## 8. UI / UX 合同

[DESIGN.md](./DESIGN.md) 是正式视觉与交互规范。本节只保留研发执行要点，不重复全部设计规格。

- Windows 桌面键鼠是正式目标。沿用 Dockview 六面板工作台（画布、时间轴、资源库、图层、属性、曲线），保持正常与窄桌面可用；不恢复手机专用 Cloud Touch 或平行旧工作台。
- 遵守六条设计红线：禁止表单史山、套娃卡片、满屏解释性废话、信息堆叠/重复提示、工程信息前台化、字符冒充操作图标。
- 画布优先、创作优先。用真实选区、视觉层级、间距、上下文工具和直接操作组织功能；不为视觉简洁删掉真实业务，不为数据字段存在而增加表单。
- 复用 `tokens.css`、`primitives.css`、`src/renderer/ui/`、Lucide、现有菜单及数值控件。shell 管工作台几何，feature 管局部内容；外观相同不自动意味着必须共享业务 owner。
- 一个事实一个主要反馈位置。结果明显可见时不追加重复成功提示；有项目级保存状态时不附加泛化“项目尚未保存”。真实错误、结果未知、失败恢复、危险确认及有意义的等待保持清晰可执行。不为显示 loading 人为延时。
- 布局、焦点、键盘快捷键和手势保护在正式交互链上验证；静态截图、模拟 UI 或只检查按钮存在不等于业务可用。

## 9. Git 与交付协作

- 刷新实际分支及任务归属，保护工作区的未知用户改动。不为消除冲突使用 `git reset`、`git clean`、`git stash` 处理来源不明的工作，不删除未知 worktree、文件或分支。
- 不 force-push，不擅自改 PR base、直接改 main、Ready、Merge 或 Close。按 Owner 授权的分支及交付方式执行；历史母 PR、旧分支和阶段合同不自动成为后续任务默认入口。
- 对已授权任务正常提交、推送到约定位置，记录实际起止 SHA。Git、构建或工具权限受阻时保留现有成果，解决具体权限问题并报告，不重做或冒称已提交。
- 独立 Review 默认只读，基于明确增量及实际证据；不把施工自查、旧 SHA 的 CI 或未经执行的测试冒充独立复审。按实际缺陷定点处理。
- 交付回执写清实际结果、验证命令、失败/skip 条件、未验证边界和下一步。技术通过、自然 CI、真实 Electron 验证与 Owner 人工 UAT 分别记录；未完成的验收不得因合并自动变为 PASS。

## 10. 验证策略（LEAN）

验证应证明当前行为正确，而不是证明 Agent 有多努力。遵循活跃 Issue / PR 的明确验收合同及现行 CI 路由，不自行新增门禁。

- 实施过程优先受影响的定向测试及最具体的验证器。同一 SHA 或明确未受后续窄改动影响的有效证据可按边界复用，不重复昂贵检查。
- 完整交付需要的核心检查可复用同一最终候选的自然 CI 结果；明确要求本机或真实 Electron 证据的项目按原合同执行。
- 未经 Owner 或活跃 Issue / PR 明确要求，不手动触发/重跑 Full CI，不运行 `pnpm verify:project` 或等价全仓 verifier sweep。
- 不以降低断言、删除必要测试、扩大 skip、放宽 IPC 或安全合同换取绿灯。新增测试针对实际变化、复现和关键边界，而不是机械覆盖每个实现细节。
- 历史 verifier 失败时先做一次定向归因：由当前改动导致则最小修复，无关或无法确认则如实记录，不沿 DayXX / 旧回执链无限返工。环境限制时优先可行的定向验证，说明剩余边界。
- 当前任务证据足够后停止，不再追加全量 Hash、海量截图、历史门禁扫描或新报告格式。

### 验证矩阵

| 改动范围 | 最低验证合同 |
| --- | --- |
| Markdown / 文档 | `git diff --check`；核对实际链接、命令、架构与当前事实 |
| Unit-only | `pnpm test:unit`；涉及 TS 或 linted source 时加 typecheck、lint |
| Renderer / domain | `pnpm typecheck`、`pnpm lint`、`pnpm test:unit`、`pnpm build`；跨功能或持久化加 `pnpm test:integration` |
| Main / Preload / IPC / 保存 / 恢复 | 上述核心检查及 integration，并运行最具体适用的 Electron verifier |
| 完整交付 / PR 验收 | 按适用核心检查、实际任务要求的最小 `verify:*` 与真实工作流验收；不默认全仓扫验 |

开发命令（以现行 `package.json` 为准）：

```powershell
pnpm install
pnpm dev
pnpm typecheck
pnpm lint
pnpm test:unit
pnpm test:integration
pnpm build
```

开发阶段使用定向测试组；交付时按上表与自然 CI 核对完整证据。不新增或假设不存在的脚本。

## 11. Windows 实际验收

- Windows Electron 是正式运行环境。大型夹具和验收产物放在明确授权的独立目录（如 `D:\PandaStage-Acceptance\`），不污染仓库或删除未知目录内容。
- Vite renderer 使用相对资源基址，由 Electron 加载构建内容；静态 UI 资源优先 bundler import，避免根绝对浏览器路径（如 `/foo.png`）。资源路径问题以实际 Electron 运行结果为准。
- 涉及工作台、角色装配、时间轴、音频、恢复、导出等用户可见行为时，通过真实组件/应用入口及代表性工程数据验证实际结果、正式 Project 和 History，而非只检查 DOM、模拟 store 或伪造 IPC 成功。
- 正式 MP4、真实项目素材、视觉听感、用户人工操作及特定环境压力，只有实际覆盖时才能标记通过。自动化结果不冒充 Owner UAT；未覆盖部分如实交接。
- 只复验当前改动与实际受影响链路，不因一次修复重新验收整个产品。

## 12. 文档导航与维护

| 文档 | 职责 |
| --- | --- |
| [README.md](./README.md) | 用户与贡献者入口 |
| [AGENTS.md](./AGENTS.md) | 稳定研发规则、架构边界及交付纪律 |
| [DESIGN.md](./DESIGN.md) | UI 红线、视觉、交互与反馈合同 |
| [architecture](./docs/architecture.md)、[development](./docs/development.md)、[IPC](./docs/ipc.md) | 工程细节与跨进程合同；版本性描述以现行实现核对 |
| [桌面自动化](./docs/desktop-automation.md)、[导出支持矩阵](./docs/export-support-matrix.md) | 正式操作能力及支持边界 |
| [第三方声明](./docs/THIRD_PARTY_NOTICES.md) | 许可及来源记录 |
| [GitHub Issues](https://github.com/Cognitive-Architect/panda-stage/issues) / PR | 规划、活跃任务、依赖及交付状态 |

阶段验证结束后，只保留长期有效的回归断言、测试输入和独立研究基准；未完成的验收义务留在活跃工单。历史回执交由 Git 历史保存，不因旧链接恢复已退役文件。截图、视频、诊断及构建输出默认放在仓库外的授权目录或已有忽略目录，CI 临时产物用 Actions Artifacts。

本文只维护长期有效的规则，不记每日进度、固定施工 SHA、临时工单号、历史 PASS 或暂时失败。新增规则须解释其真实必要性，并消除已被替代的冲突规则；不把每一次返工经验升级为全局门禁。
