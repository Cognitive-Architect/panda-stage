# Panda Stage 整机软件第一性原理 100× 性能极限调研与架构实施方案

> **基线与接手元数据**
> - **基线测点 Commit**：`a981915a`（`origin/main`，已含导出 100× PR #2391）
> - **开发分支**：`app_performance_first_principles`
> - **实测宿主**：Windows 11 x64，`Intel(R) Xeon(R) Platinum` 8 物理核 / 16 逻辑线程 @ 2.50 GHz，33.27 GB RAM，Electron `43.1.1`（Chromium `150.0.7871.114` / Node `24.18.0`），无硬件 GPU（`Microsoft Basic Render Driver`）
> - **Owner 审批状态**：全部 5 项推荐架构决策已确认，授权按 Phase A → Phase E 逐步实现、每阶段独立验证并提交推送。

---

## 0. 实时施工进度与接手清单（Handoff Tracker）

> **致接手 Agent（无缝续接指南）**
> - **已完成合并**：[PR #2398](https://github.com/Cognitive-Architect/panda-stage/pull/2398)（Phase A/B）与 Phase C（C1–C5 + 画布兼容修正）均已合入 `main`（`836ea08b`）。

### 2026-12-28 · [#2495 联合复审与实测](https://github.com/Cognitive-Architect/panda-stage/issues/2495)

[PR #2482](https://github.com/Cognitive-Architect/panda-stage/pull/2482) 的代码候选为 `857c6cd6`，文档提交 `72d8a0d8` 是 Phase E 起点。[PR #2561](https://github.com/Cognitive-Architect/panda-stage/pull/2561) 从 `perf/app-100x-phase-e` 提交到 `perf/app-100x-phase-cd`。两份 PR 均为草稿。

两路独立复审覆盖 `72d8a0d8..95be7b4e` 及与 #2482 的交互。至 `010f7fa6` 已修复弹窗按键误清字幕、跨工程绑骨、蒙皮取消与超时、首次打开排练和 PSD 保存期间的取消反馈。三帧取图求值从 9 次降至 6 次。`e8fbdccc` 补齐自动化启动失败时排练与工程交接的不可用提示。

**T1 最终代码 `6470a255`**　单帧 PNG 跳过用于去重的画面签名计算，13 项定向测试通过。可见 Windows 工作台，64 Hz、150% 缩放、软件渲染。两轮 **144/144 张画面正确，取图仍未稳定达到每笔 ≤25 ms**。下列时间为取图中位数 / 峰值，单位 ms。

- **正式轮**　间隔组 12/12（14.806 / 22.276），密集组 11/12（14.406 / 26.688）。密集首笔超标。两组写入峰值另计 48.428 / 46.853 ms。
- **倒序对照**　同一构建另启客户端，预热和计时方式不变。先测密集组 12/12（13.126 / 19.957），再测间隔组 12/12（15.146 / 18.904）。保留正式轮判定。

**分版本实测**　除另注外，见 [`010f7fa6` 实测记录](https://github.com/Cognitive-Architect/panda-stage/issues/2495#issuecomment-8152790257)。

- **T1 此前慢样本**　`010f7fa6` 与 [`e751500f`](https://github.com/Cognitive-Architect/panda-stage/issues/2495#issuecomment-8153182039) 密集组首笔分别为 27.735 / 28.530 ms。[`e8fbdccc` 复测](https://github.com/Cognitive-Architect/panda-stage/issues/2495#issuecomment-8153467998) 间隔组第 8 笔 29.773 ms。
- **T2 画质与回放**　预览与编辑器的 SSIM / PSNR 分别为 0.999983 / 57.74 dB、0.999999 / 72.76 dB，均达标。帧间隔 P95 分别为 31.3 / 93.8 ms，主线程 P95 为 4.76 / 27.58 ms，工作台回放未达 8 ms。
- **T3 领域与读盘**　预处理后每帧求值 0.337 → 0.088 ms。打开 15 镜工程 35.9 ms，25 MB WAV 读头 0.40 ms。50 镜工程撤销、重做各 50 步正确，历史独占约 0.432 MiB。
- **T4 启动与写入**　主预加载 771,506 字节，执行 528.3 ms，均未达标。关键帧与对白写入 P50 分别为 2.778 / 1.15 ms，仅对白达标。保存后读回修订 23。`e8fbdccc` 主窗口就绪 3587 ms，仍超 700 ms，首次点击响应 37.90 ms。
- **[T4 图层菜单 `25514c43`](https://github.com/Cognitive-Architect/panda-stage/issues/2495#issuecomment-8153733740)**　菜单关闭时触发按钮的重复渲染从 3120 次降至 0 次。关键帧 / 对白写入 P50 为 2.032 / 16.718 ms。另做同条件前后对照，分别从 2.454 / 1.226 变为 2.273 / 2.936 ms，写入仍有卡顿。
- **资源与导入**　隐藏窗口样式降至 710 字节，三张透明插图共 391,832 字节，均达标。双图 FLA 连续导入 900 → 468 ms。22.8 MB PSD 导入时主进程最慢响应 996 → 93 ms，导入总耗时从 1611 增至 1878 ms。
- **T5 隔离安装**　`e8fbdccc` 外部首次观测窗口可见为 2817 ms。取图、字体、FLA / PSD 导入、独立线程绑骨、取消重试、跨工程保护和保存重开通过。恢复、字幕预览与三轮 MP4 导出沿用 `5285066c`，兼容路径导出 3 秒样片约需 166 秒。未覆盖正式签名、安装器升级和负责人手验。
- **持续集成**　[`95be7b4e`](https://github.com/Cognitive-Architect/panda-stage/actions/runs/52305674296)、[`010f7fa6`](https://github.com/Cognitive-Architect/panda-stage/actions/runs/52309548281) 和 [`e8fbdccc`](https://github.com/Cognitive-Architect/panda-stage/actions/runs/52313834612) 均 20/20 通过。中间版 [`e751500f`](https://github.com/Cognitive-Architect/panda-stage/actions/runs/52311916624) 17 项通过，1 项超时，汇总失败。最终候选的检查结果另记于 #2495 和 PR #2561。

### 2026-12-28 · [#2488 联合验收](https://github.com/Cognitive-Architect/panda-stage/issues/2488)（Phase E 前的历史结果）

[草稿 PR #2482](https://github.com/Cognitive-Architect/panda-stage/pull/2482) 的累计范围为 `836ea08b..857c6cd6`，`f5fd3cda` 合入 main `d80f9d5c`。[两路独立初审](https://github.com/Cognitive-Architect/panda-stage/issues/2484#issuecomment-8148426894)覆盖 `836ea08b..d8bad551`。规范复审后修复了角色漏画、回退失效、字幕重画和长音频阻塞，移除了临时路径。规格复审后修正了字幕底色、跳键、拖动、静默尾段和索引。

**Phase E 起点**为 `perf/app-100x-phase-cd` 上紧接 `857c6cd6` 的 #2488 仅文档提交。从该点切出 `perf/app-100x-phase-e`，以 `perf/app-100x-phase-cd` 为目标分支，按[实施规格](./pr-2482-phase-de-spec-2026-12-28.md)推进。两份 PR 保持草稿。[代码候选 CI](https://github.com/Cognitive-Architect/panda-stage/actions/runs/52293854731) 与实机、负责人手验分别记录。

**[T1 编辑后立即取三帧](https://github.com/Cognitive-Architect/panda-stage/issues/2485#issuecomment-8150120383)** · `857c6cd6`，可见 Windows Electron，15 镜 65 素材，首镜 10 层含特效。第 0、12、24 帧共 72 张与独立参照逐像素一致。表中耗时为中位数 / 最大值，单位 ms。取图计至三张图片就绪，合计逐笔直接计时。

| 组别 | 写入 | 取图 | 合计 | 取图 ≤25 ms |
| --- | --- | --- | --- | --- |
| 间隔 | 20.38 / 42.37 | 17.23 / 24.25 | 40.14 / 59.23 | 12/12 |
| 密集 | 2.49 / 53.97 | 14.25 / 19.92 | 16.72 / 69.50 | 12/12 |

预热另计 523.15 / 491.11 ms。此前同代码隔离运行两组各 11/12，慢样本 25.14 / 27.46 ms。正式一轮达标，仍有波动。

- **[T2 画质与回放](https://github.com/Cognitive-Architect/panda-stage/issues/2487#issuecomment-8149004085)**　沿用界面 `8b3c44c7` 与 Electron `6ddfd3bd` 的对照。64 Hz、150%、Microsoft Basic Render Driver。预览与工作台分别对照同尺寸 Konva，SSIM / PSNR 为 0.999983 / 57.74 dB、0.999999 / 72.76 dB。帧间隔 P95 为 31.3 / 93.9 ms，主线程 P95 为 5.22 / 29.50 ms。画质达标，工作台回放未达 8 ms。
- **[T3 领域、声音与历史](https://github.com/Cognitive-Architect/panda-stage/issues/2486#issuecomment-8149015032)**　沿用 `6324edde`。预处理后每帧求值 0.073 ms，主进程打开 15 镜 37.2 ms，25 MB WAV 读头 0.41 ms。对白拼接 2/2。50 镜 50 步历史独占估计 0.074 MiB，低于 10 MB，撤销和重做各 50 步正确。
- **T4 可见编辑**　`857c6cd6`，15 笔关键帧与 5 笔对白的常驻 stream 回执 P50 为 2.335 / 1.225 ms，按 ≤2 ms 仅对白达标。外部往返 P50 为 2.752 / 1.609 ms。20 笔共 309.92 ms，首笔最慢 142.31 ms。查询、撤销、重做通过，末笔编辑后立即保存并读回修订 23。启动至主窗口就绪 3722.19 ms，首次点击至新建项目输入框可用 38.34 ms，启动仍超出 Phase E 的 700 ms 目标。
- **T4 覆盖边界**　沿用 [`d718c923` 自动化会话验证](https://github.com/Cognitive-Architect/panda-stage/actions/runs/52288760897/job/161706996207)、[`a71f1310` 未保存关闭控制器](https://github.com/Cognitive-Architect/panda-stage/actions/runs/52290257789/job/161712070763)、[`2d9652c9` 崩溃恢复](https://github.com/Cognitive-Architect/panda-stage/actions/runs/52291398645/job/161715797318)和[导出快照隔离](https://github.com/Cognitive-Architect/panda-stage/actions/runs/52291398645/job/161715797361)的分项证据。T2、T3 与这些分项均保留原受测版本。T5 安装场景和负责人手验待后续验收。

### 历史进度与分项状态

复测可沿用本机已有的 `bench-app-domain-io.cjs` 和 `bench-app-electron-live.cjs`，具体场景与判定见 [#2483](https://github.com/Cognitive-Architect/panda-stage/issues/2483)。

| 阶段 / 切片 | 状态 | Commit SHA | 核心产出与实测收益 |
| --- | --- | --- | --- |
| **Slice 0**：调研报告落库与专用 Draft PR | 已完成 | `8f77b019` | 同步 `origin/main` (`a981915a`)，固化基线数据、架构决策与接手契约，已创建 Draft PR #2398 |
| **Phase A**：止血零风险性能悬崖 | **已合入 main** | `4edf57da`、`7540abcd`、`69c1b7ff`、`601ceab8` | • **`RecentProjectsService`**：新增 O(1) `recordEntry()`（免尾部 `list()` 与全量 `ProjectSchema.parse`）+ racy-clean (2s) stat 缓存；实测 `record(12)` **381.6→21.7 ms（17.6×）**、`list(12)` **381.6→0.7 ms（545×）**，真实 Electron `liveSaveMs` **437→304 ms（-133 ms）**<br>• **可见主窗口回放止血（`SelectableLayer`/`CanvasStage`/`StageRenderer`/`useCanvasSelectionGeometry`）**：`WeakMap<Konva.Group>` 视觉/特效签名守卫（保留 `SelectableLayer` 纯函数形态，不加 Hook）、按手势生命周期按需挂卸 `window` 监听器、复用 `stageLayer.evaluated` 消除 O(L²) `evaluateShotAtTime`、memoize + 播放态冻结 `data-*` JSON；实测 **`window.addEventListener` 608→8（76×）**、**新建 `<canvas>` 241→17（14.2×）**、**`getImageData` 27次/96.1ms→3次/10.1ms（9.5×）**、**`rafP50` 140.7→78.1 ms / `rafP95` 218.8→109.3 ms（2.0×）**<br>• **媒体/缩略图/音频/导入悬崖**：`AssetThumbnailService` 与 `AssetPreviewAudioService` 新增 `borrowValidatedProject` + `activeReads` 并发去重；`NativeImageThumbnailGenerator`（Electron `nativeImage` 优先 + FFmpeg 降级）+ `ThumbnailService` 并发上限 4 + `CacheService` 去 `fsync`；修复 `AssetPreviewAudioService.hashIndexKey` 移除 `project.updatedAt`；`FFmpegAdapter.probeAudioFile` 纯头部块扫描（25 MB WAV **25.97→1.45 ms，17.9×**）；`AssetImportService` 懒校验已有素材 `sha256`（150 既有素材 **120.0→27.4 ms，4.4×，O(1) 扁平**）；修复 `preload/index.ts` `importDropped` 双重 `ProjectSchema.parse`<br>• **领域与观察窗口保活**：渲染热路径全量补齐 `collectCandidates: false`；`resolve-speaker-focus-camera.ts` 切换 `prepareShotCached` + `evaluatePreparedShotObjectAtTime`（带 `depth` **0.091→0.018 ms，5.1×**）；`HiddenWindowManager` 支持 `formalReuseIdleMs`（生产设为 `10 * 60_000`）并修复 `DirectPngBatch`/`VideoBatch` 完成后窗口保活（`canRetainDirectBatchWindow`）+ 排练观察复用；实机 Electron `obs3After2600msPause` **1,258.0→160.0 ms（7.86×，24→3 次轮询）**、`obs4RegionKonva` **1,094.4→314.1 ms（3.48×）**。<br>• **验证**：`typecheck`、`lint`、`build:renderer`、`build:electron`、12 个关联单测文件 + `asset-import.test.ts` (25/25) + 实机 Electron 基准全绿 |
| **Phase B**：状态、校验、历史与合并刷新 | **已合入 main，以下为当时实测** | 见下方接手进展 | 可见窗口连续 80 笔，关键帧与对白回执中位数 **1.86 / 1.07 ms**，最长 **60.94 ms**。50 步历史独占约 **0.40 MiB**。真实工作台保留原画布，保存后读盘与即时取图一致。 |
| **Phase C** · 编辑后取图 | 正式一轮达标 | `857c6cd6` | 复用已核对的画面，只补画受影响的帧。两组均 12/12，保留此前慢样本。 |
| **Phase D** · 求值、WAV 和直绘 | 画质达标，回放仍慢 | `6324edde`、`8b3c44c7` | 领域与音频结果、预览和工作台的性能差距见上方 T2、T3。 |
| **Phase E** · 启动、导入和打包 | 已实施，部分指标未达 | `72d8a0d8..6470a255` | [草稿 PR #2561](https://github.com/Cognitive-Architect/panda-stage/pull/2561) 已实现按需加载、异步导入和生产打包。分版本结果见上方 #2495。 |

### 2026-12-28 接手进展

- **A 收尾**。修正 6 个链接，改按准备后的整镜与对象入口验证发言人跟随。同步主线 `36d5212a` 时保留素材库缩略图、视频截取来源限制，以及语音识别对版本和打开实例的校验。合并后定向单测 51 条、集成 26 条通过。[合并时的 GitHub 检查](https://github.com/Cognitive-Architect/panda-stage/actions/runs/52205865975)。
- **B 第一批**（`adb0928e`）。在编辑器当前的已验证快照上复用 `tryParseProjectShotEdit`，其他输入保留完整校验。将已有图层复用逻辑移至领域层，先检查校验后的对白锚点归属。编辑器、自动化、对白和位置 6 个文件共 112 条定向用例通过。
- **同一操作对照**。取上方域基准的 Large 工程（50 镜、287 素材），Node 24 在正式 `EditorProjectStore` 和 `HistoryStore` 上预热 3 次、重开，再连续 50 次改首镜第一句，订阅变更并验证 50 次撤销和重做。合并版每次中位数 486.43 ms，本批 193.16 ms。未改镜头复用 0 → 49，首镜未改图层 0 → 12。两次进程的回收噪声不同，暂不据此判断内存目标。该计时不含命令传输、画面重绘或保存。

- **B 第二批**（`a8368fa1`）。复用自动保存的比较函数并保留编辑器的字段顺序、正负零和未定义字段规则。普通编辑和撤销不再序列化整份工程，历史与保存基准按内容比较，校验过期操作的显式文本凭据保持原样。主进程中两个只查存在或未保存状态的入口改用 `getProjectSnapshotIdentity`。96 条定向单测、62 条保存与恢复等集成测试通过。上一提交的剧本适配测试在 CI 单次超时，原 5 秒限制下本机单测用时 1.44 秒，未调整用例或时限。
- **同一 50 镜工程复测**。内部对白编辑中位数 **4.81 ms**，未改 49 镜及首镜 12 层均复用，50 步撤销和重做验证通过。保留起止快照、只清空测试进程中的 50 条历史后回收约 0.45 MiB，这只是历史增量估算，整机内存仍待测。
- **真实 Electron**。字幕验证器在测试副本中移除示例自带的一句和对应音轨，保留空态、单条、批量和历史断言。单条后 1 条待排、1 次撤销，批量后共 3 条待排、2 次撤销。15 镜 65 素材真实窗口用常驻 `stream` 逐条核对回执和版本，15 次关键帧和 5 次对白中位数分别为 **172.95 / 151.42 ms**，查询、撤销、重做、最后一条立即保存、读盘与已保存状态一致。整机目标尚未达成。
- **B 第三批**（`29f4df58`）。仅对桌面自动化 `dialogue.update` 与 `layer.keyframe` 合并 React 工程通知。空闲时立即处理，拖拽、忙碌和暂停保护保留。每条命令仍独立提交版本和撤销记录。直接等下一帧在实机上经常每笔都重画，改为从第一笔计时 80 ms，后续写入不续期。读命令、保存、撤销、人工输入和切换可提前刷新。手动编辑保持即时通知。
- **同一真实窗口场景**。15 镜 65 素材，15 笔关键帧、5 笔对白的命令回执中位数为 **38.87 / 2.34 ms**。20 笔连续写入共 1116.98 ms，最慢一笔 223.60 ms。这组在本地界面类型检查结束后采集。同一构建在类型检查期间的中位数为 146.10 / 104.07 ms，整批用时 3064.54 ms，最慢一笔 307.73 ms。两组均核对每次回执与版本，并验证查询、撤销、重做、最后一笔立即保存后读盘与未保存标志。回执耗时不含最后一帧画完，仍有重画带来的长等待，尚未达到每笔 1–2 ms 的目标。
- **验证**。编辑和桌面命令 72 条、会话 17 条、保存及关闭集成 29 条、导出和自动保存 18 条通过。真实窗口单句及批量字幕验证通过。同步导出服务接线测试对轻量查询的断言，保留未保存检查。前一版 CI 导出与 FLA 预览两项本机按原限时复跑用时 531 和 372 ms。
- **B 第四批**（`9e34135b`）。关键帧插入、已有值和曲线编辑复用 `tryParseProjectShotEdit`。自动化、图层和时间轴曲线入口只接受编辑器当前已验证的对象。对同 ID 的外来副本继续整份校验，保留曲线、锚点与最终缩放限制。新回归覆盖了副本中其他镜头损坏的情况。6 个文件 102 条测试、定向 ESLint 和界面构建通过。
- **分开测两种操作**。同一 50 镜 287 素材工程，走 `applyDesktopLayerKeyframe` 和正式编辑器，分别预热 2 次再重开，各写 9 次首镜首个角色的横向位移，逐笔核对值与键数，撤销 9 次再重做 9 次。修改已有键的单笔中位数 **206.24 → 5.79 ms**，插入新键 **93.15 → 7.61 ms**。两者都复用其余 49 镜。这是编辑器内部计时。
- **第四批真实 Electron 复测**。沿用 15 镜工程，15 条关键帧（3 条改值、12 条插入）及 5 条对白，回执中位数 **4.14 / 2.64 ms**。连续 20 条总计 **427.24 ms**，其中第 12 条耗时 **298.26 ms**。逐笔版本、查询、撤销、重做、最后一笔立即保存、读盘与已保存状态一致。下一步优先定位较慢的一笔，整机目标仍未达成。
- **立即取图修复**（`b5e669bc`）。真实窗口写完关键帧马上调用 `observe.frames`，首次复现主进程仍持有前一版而拒绝取图。复用已有的 `captureProductionBaseline`，仅让取图的工程查询先同步对应版本，保留过期请求检查。两种后台渲染时机的测试先失败再通过，含生产恢复共 26 条集成测试通过。主程序和 5 个预加载入口构建后同场景实测，未手动保存就能取得第 1 版第 0 帧 PNG，取图返回的图层横坐标为预期的 417。
- **A 合并复核**。按本 PR 的改造优先，普通缩略图让编辑器和自动化共用原生 PNG / JPEG 快速处理，失败时仍交给 FFmpeg。素材库 1024 像素对比预览保留独立设置。视频截取保留来源和区间匹配，试听复用已验证工程，语音识别继续核对版本和打开实例。缩略图单测 25 条、素材库集成 15 条通过。真实 Electron 调用 `library.preview` 将 1920×1080 PNG 转为 256×144，测试进程只记录到原生处理调用。

- **B 连续编辑停顿**。同一 15 镜 65 素材工程改为 15 笔关键帧和 65 笔对白。采样复现 278 ms 长等待，特效缓存每次失效的唯一差异是未选中角色的操作回调。保留选中手柄与变形的刷新条件，复用未变像素，合并撤销工具条刷新，未打开的素材菜单复用控件。正式构建 80 笔最慢一笔 113.79 ms，撤销、重做和立即保存核对通过，仍有界面绘制开销。图层和菜单等 78 条用例通过。

- **B 增量校验扩展**。音频、镜头、相机、离散键、特效、骨骼、事件批量操作与共享场景沿用编辑器当前已验证版本，合成映射与位移预览复用有效快照。目录变化仍检查全局引用，旧版本和陌生输入回退完整解析；人物动作重叠等改用索引与排序扫描。12 个文件 219 项测试及增量 lint 通过。

- **B 呈现时序**。字幕锚点、时长、关键帧、台词、镜头名、音频和相机写入在首个空闲帧合并刷新，保留从第一笔起算 80 ms 的兜底；查询、用户输入、撤销和会话切换仍可立即读取最新版本。36 项测试通过。桌面连续 80 笔本轮最长 80.03 ms，修订 83 已保存并从磁盘复核。

- **B 主进程读取**。`src/main/index.ts` 读取整棵工程的 `getProjectSnapshot()` 调用已清零，元数据查询、正式保存和外部可编辑副本仍走独立接口。覆盖自动保存、音频、缩略图、导出、逐帧观察 165 项通过，2 项沿用测试环境跳过。

- **B 正式保存**。沿用原保存通道，已确认快照可只回传版本凭据、文件信息和历史警告。主进程复用上一笔原子写入的不可变基线，外部替换、修改和取不到文件版本均回退读盘；提交前仍校验活动快照。46 项回执/协议测试与 78 项保存、恢复、关闭和素材导入集成测试通过，Electron 构建通过。

- **B 播放通知拆分**。时间和界面设置有独立的订阅与读取接口，仅依赖单类内容的控件已迁移。时间轴主视图等混合消费者继续读取一致的完整快照。单测 70 项通过，增量 lint 通过。

- **B 工作台隐藏面板**。复用 Dockview 的真实可见性和 React Activity，折叠或关闭后暂停订阅，显示时使用最新数据并保留草稿，布局重排保留舞台。27 项测试和增量 lint 通过。

- **B 图层与检查器**。图层面板按结构和实际尺寸变化测量，图层顺序、父级查询改为索引。检查器和画布按同一工程、镜头和时间复用原始帧，保留零秒参考姿势及对白投影。71 项测试和增量 lint 通过。

- **B 单镜头内复用**。无对白锚点时只解析替换的图层，镜头规则仍检查完整组合。存在锚点时保留独立解析以保护历史。225 项单测通过。50 镜 287 素材工程内对白中位数 0.69 ms，关键帧改值及插入 1.18 / 1.50 ms。保留首尾版本后清空 50 步历史释放约 0.401 MiB，50 次撤销和重做均还原正确。

- **B 桌面验收与画布保留**。`verify-workbench.cjs` 实测发现 React Activity 会让 Konva 拆掉原画布。画布改为直接暂停工程、镜头、时间、视口和选择等订阅，其他面板继续使用 Activity。原验证器复跑通过，分组、折叠、关闭重开、重置布局仍保留原画布、编辑状态与撤销。52 项关联测试与增量 lint 通过。
- **B 最终性能复测**。15 镜 65 素材工程，Electron 明确确认 `isVisible() === true` 且未最小化后，用 `panda-live stream` 常驻连接按版本串行写入。15 笔关键帧 + 5 笔对白，回执中位数 1.93 / 1.44 ms，20 笔总计 58.19 ms，最长 10.83 ms。独立启动后改为 15 + 65 笔，中位数 1.86 / 1.07 ms，总计 425.11 ms，最长 60.94 ms。两组均验证查询、撤销、重做、最后一笔即刻保存和磁盘读回（修订 23 / 83）。立即观察返回修订 1，位置 X=417。未再复现 298 ms 卡顿，长串中仍有 30–61 ms 的等待。

- **B 验收补充**。重新构建主程序与预加载后，真实可见窗口 80 笔回执中位数为 1.75 / 1.22 ms，最长 61.90 ms，修订 83 落盘和立即取图正确。更新画布资源测试以检查新的共享帧入口、预处理复用和实际求值路径，保留原图读取与资源释放断言。关联 30 项测试通过。

- **C1 完成通知**（`101f13fa`）。普通取图后用 `watch` 订阅同一个 `job.status`，状态已结束立即回执，运行中复用原任务的完成信号，终态仍经授权检查。分镜板自动采用该方式。旧端保留轮询。外层传 `timings:true` 可以读取分段时间。
- **C2 图片复用**。同一打开实例、版本、工程快照、绘制环境与出图配置下，沿用核验过的静态素材与独立 PNG，重算状态并写入新任务目录。直接批量绘制可只补缺帧。文件替换、版本或渲染器改变时失效。不同绘制路径不拼图，裁切继续沿用原路径。
- **C1、C2 实测**。可见 Windows Electron，15 镜 65 素材，首镜 10 层含特效，常驻命令行按 24 fps 取 0、12、24 帧，输出 640×360。从发出请求计时至收到已完成回执，每组前停 2.6 秒。测试时后台有类型检查在运行。三轮同版本复取为 **13.2 / 12.6 / 10.6 ms**，目标为 ≤25 ms。首次为 543.8 ms，替换第 3 帧为 118.8 ms，编辑关键帧后立即取图为 246.8–272.7 ms。后三类仍超过 25 ms。普通取图、局部裁切和连续编辑 36 张与 C1 输出逐像素相同，分镜板 3 张与当前版本相同。后续结果见下方。

- **C2 编辑后立即取图**（`0027a324`，2026-12-28）。内部快照同步保留最新修订，允许工作台按原节奏呈现。静态相机下只有现有图层位移关键帧数值改变时，逐个采样时刻核对完整姿态。原始静帧素材与绘制环境仍需一致。复用局部特效和未变帧，为新任务单独发布。上面同一工程的三次位移编辑只重画 1 帧，含后台类型检查的一轮为 **55.1 / 51.1 / 89.3 ms**。未达到 25 ms。36 张图逐像素与 C1 相同，分镜板 3 张与最新编辑相同。其他类型改动仍完整准备。

- **C2 连续编辑复测**（`2dfbda78`）。同步期间将待刷新视图留给下一次空闲绘制，保留原有的 80 ms 截止时间和交互触发的立即刷新。相同 12 次位移改值与立即取图，编辑加取图中位数由 79.0 降至 60.9 ms。单计取图中位数 40.5 ms，范围 30.2–102.9 ms，仍未达到 25 ms。画面变化和旧帧对照通过。

- **C3 画面和剪辑**。区域继续从原舞台完整合成后裁切，按输出区域隔开，换一帧只补一帧。特殊尺寸舞台的静止帧仅在本次任务内复用。支持普通剪辑硬切和同镜头重复，按成片时间确定出场并使用对应镜头时间。叠化、单独编排的字幕和不支持的缩放仍走原路径。
- **C3 长序列**。打开工程的普通 PNG `sequence` 支持 1–120 帧，沿用像素预算和回执上限。每批最多 12 帧，批间可让行给单帧请求，改版和取消会清理整单。显式时间、帧列表和对照仍限 12 个。
- **C3 验收**。可见桌面正式构建，沿用 15 镜与特效配置。首次三帧 481.9 ms，停顿 2.6 秒复取 10.1 / 9.4 / 8.8 ms，换一帧 74.0 ms。编辑位移后立即取图 45.0 / 47.5 / 59.4 ms，均补画 1 帧、复用 2 帧，仍超 25 ms。最近版本同图通知为 11.9 / 10.1 / 13.7 ms，旧 50 ms 轮询为 54.9 ms。首裁 297.9 ms，重复裁切 9.6 ms。36 张图与 C1 逐像素相同，分镜板对上最后一次改动。裁切框平移 1 px 前后均与全幅裁切一致。切点三帧与原路径一致，透明扩展舞台静止三帧只画 1 次。连续 25 帧用 600.0 ms，隔帧取 13 帧用 242.8 ms，顺序及像素与独立分批结果相同。
- **已有问题**。开启 `PANDA_STAGE_REAL_MIX=1` 的排练集成用例在主动删除已打开试听页的 WAV 后拿不到后续画格。修改前 `e49ac15c` 和本次版本均在 `desktop-automation-rehearsal-observation.test.ts` 的同一检查失败，常规模式通过。保留原文件校验。

- **C2/C3 补画与交付**（2026-12-28）。沿用正式 PNG 绘制器。仅对已核验的单镜头、静态相机、静态图片且只缺一帧的普通观察，在绘制同时写入已核实的帧。每单独立目录，完成时核对最新工程、文件身份和绘制环境。连续位移改值只传上次请求号和数值，主进程先还原比对整个请求，绘制端核对请求号。对不上回原完整流程。编辑与观察交替时提前排入原有快照同步队列。未降低分辨率、特效、刷新频率或更改 PNG 编码。
- **实测**。同一可见工作台，15 镜 65 素材、10 图层、特效开启，640×360，24 fps，连续改 12 次位移并立即取第 0、12、24 帧。客户端从发出取图请求到拿到三张图片完成回执。原 852b4545 的同机复测中位 44.7 ms，最长 88.9 ms，上轮记录过 102.9 ms。本轮中位 27.65 ms，范围 17.0–74.1 ms，12 次里 5 次 ≤25 ms，均仅补 1 帧。补画通路中位 10.81 ms，交付剩余时间中位 2.82 ms。重复取图 9.9 / 9.2 / 9.7 ms。计入编辑后中位从 57.5 降至 49.1 ms，最长从 97.7 升至 122.5 ms。未稳定达到 25 ms。两个慢请求分别耗时 60.8 和 54.4 ms 才收到受理回执。另一笔补画用时 51.39 ms，其中绘制 0.3 ms、无损编码 9.8 ms。接下来重点处理工作台提交画面与隐藏绘图进程收发请求之间的等待。
- **C4 读图和排练**。普通 PNG/JPEG 经主进程已有素材服务核验，前后检查工程实例和图片来源。其他图层变动不阻止读取，快照落后和特殊素材交回编辑器处理。超出 64 MiB 常驻回复上限时提示单次读取并保持连接。工作台排练用相同的认证后处理函数，保留发送者检查、超时、结果未知和路径隐藏。
- **C4 常驻命令行**。每个订阅保持一条在途只读请求，变化时唤醒后按原权限重新读取。首读和交付期间的变化由版本标记衔接，旧服务退回定时查询。支持观察、正式导出、生产回执、镜头、对象和生产上下文。最多四条并行只读连接复用，重绑时清空。只缓存固定帮助内容。会话文件记录可选进程号，只有明确已退出才跳过探测，仍以身份握手为准。实测同一张 149281 字节 PNG，独立启动命令 373.7 ms，常驻读取 9.14 / 7.09 / 6.85 ms，均与源文件一致。镜头改名发出到订阅收到更新共 4.06 ms（含写入 2.95 ms）。第二轮四个并行请求全部复用连接。
- **核对**。类型、增量代码检查、渲染端与 Electron 五份预加载构建通过。相关单元 191 项、集成 90 项分批通过（集成按默认混音配置）。正式桌面 36 帧与 C1 逐像素一致，分镜板 3 张对应最后一次编辑，平移裁切 6 张、硬切 3 张、透明区域、连续 25 帧和间隔采样 13 帧均匹配。新目录交付与旧图隔离，改源、改工程、取消及回退有测试覆盖。

- **C4 后工作台排队**（2026-12-28）。复用场景局部重画，保留原分辨率、点击检测、选框和 80 ms 刷新上限。仅稳定缓存的普通滤镜参与，改滤镜会重画，动态画布、背景采样和未知输入整画。补画同时独占创建输出文件，失败一起清理。上述同机 12 次实测，改前取图中位 26.1、最长 78.8 ms，写入加取图最长 102.2 ms。正式构建取图中位 28.0、最长 44.6 ms，4/12 在 25 ms 内，写入加取图中位 32.2、最长 48.1 ms。编辑器往返最长约 10 ms，单帧补画仍到 27 ms。保留 25 ms 目标。11 次局部重画与完整绘制逐像素相同，正式 36 帧与 C1 相同，裁切、透明、切镜、25 连帧、13 间隔帧通过。

- **C5 图片显示**（2026-12-28）。工作台用已有的原图核验和文件变化通知。主页面为 PNG、JPEG 和 WebP 领取 30 秒有效的一次性地址，主进程按窗口、工程实例、素材、文件指纹、用途验明后发图，完成前再核对。换工程或关闭窗口时清空。其他窗口、子框架、脚本请求、过期或重复使用均拒绝。候选图、SVG、视频帧和不支持协议的环境保留原读取方式。参照 [Electron 协议机制](https://www.electronjs.org/docs/latest/api/protocol) 在应用就绪前声明协议，就绪后在主窗口会话注册。未放宽内容安全策略。
- **50 张不同图片全部解码**。同机隔离打包副本，原图旧通道 141.0 ms、协议 118.7 ms，已缓存的缩略图旧通道 202.7 ms、协议加浏览器本地地址 299.0 ms。开发服务器原图分别为 142.6 和 206.4 ms，缩略图为 201.9 和 324.9 ms。两种环境下同一张原图和缩略图的两套解码结果均逐像素一致，画布取色和导出成功，替换磁盘图片后未显示旧图。画布默认走协议，素材库仍默认走较快的旧路径。设置 `PANDA_STAGE_PROTOCOL_THUMBNAILS=1` 可复测列表，后续仅在批量显示速度改善后再考虑默认切换。
- **Windows 单次查询**。设置 `PANDA_STAGE_ZIG` 指向 Zig 编译器后运行原有 Windows x64 打包流程，可选生成 `resources/automation/native/panda-live.exe`。本机用 Zig 0.13.0 编译 32,256 字节，调用 `panda-live.exe --session-file "<会话文件>" session.info`。只支持明确指定当前桌面会话的这一项只读查询，通过 [Windows 套接字](https://learn.microsoft.com/en-us/windows/win32/winsock/complete-client-code) 连接本机。其他命令仍由原目录的 `panda-live.cmd` 处理。未设置编译器路径或编译失败时仍保留原入口。隔离打包副本的三次新进程回执完全一致，首轮从 219.1 降到 38.1 ms。运行 `node scripts/verify-installed-automation-stream.cjs "<安装目录>" "<已打开工程的会话文件>"`，单次首条回复为 207.13 和 33.30 ms，原常驻连接连续两次查询也通过。
- **接入 C5 后的第一轮检查**。相同 12 次位移编辑，工作台往返最长从 59.64 降到 4.77 ms。取图从发请求到三张文件就绪中位 23.5 ms，范围 16.9–34.7 ms，7/12 在 25 ms 内。含写入中位 28.1、最长 37.5 ms。均只补最新变化的 1 帧，另 2 帧与原图一致。剩余 5 次超过目标，最慢的单帧补画链路 16.56 ms，其中 PNG 编码最高 8.7 ms。后续优先查补画、跨进程交付与确认回执的重叠机会，保留最新工程核对与原始画质。

- **更密集的编辑**。把逐像素对照移到所有编辑结束后，每单交付即留存文件字节。首次 12 次连续取图中位 34.75、最长 100.4 ms，36 帧对照一致。首次移动时滤镜尚未留下可复用的画面，工作台发生整张重画，见下方修复。

- **密集编辑跟进**（2026-12-28）。滤镜首次绘制完成后重新读取可复用场景，第一次移动也可局部补画。首次或相邻抓图留两帧的空闲时间，间隔较长时仍按一帧处理。80 ms 最晚刷新时间不向后推，手动输入仍可马上刷新。两种节奏均在可见工作台同一组 12 次编辑后立即取第 0、12、24 帧。间隔组每轮验完图片再发下一次编辑，密集组收到图片就接着编辑，最后逐像素比对。

| 首次合入构建 2b0f3e45 | 工作台往返最长 | 取三帧中位 / 最长 | 取图 ≤25 ms | 编辑加取图中位 / 最长 |
| --- | ---: | ---: | ---: | ---: |
| 间隔编辑 | 10.44 ms | 22.9 / 34.6 ms | 7/12 | 28.5 / 38.1 ms |
| 密集编辑 | 7.61 ms | 18.7 / 24.0 ms | 12/12 | 21.0 / 80.5 ms |

两组每次均核对工程版本和变更帧，未变的两帧与基准一致，分别通过 36 帧 C1 对照。密集组写入仍出现 56.45 ms 等待，间隔组单帧补画链路最高 18.6 ms，25 ms 尚未在两组稳定达到。下一步优先查工作台刷新占用写入的时间，完整报告写入加取图耗时。定向单元测试 222 项和集成测试 64 项通过，类型检查、变更文件检查、渲染端与 Electron 构建通过。

- **合入后兼容修正**（`0bd8ecdb`）。修正两层共享像素比例配置、无原生画布时的回退及旧图片接口的调用时机。3 组远端单元测试中的 14 个失败用例在本机复现，修正后 7 个相关测试文件共 70 项通过。复测密集编辑取图中位 19.85、最长 28.4 ms，11/12 达标。间隔取图中位 25.15、最长 39.8 ms，6/12 达标。密集写入加取图最长 82.79 ms，仍应优先排查写入等待。两轮完整数据见本节开头的接手文档。

### 0.1 既有施工指引与历史超时记录

#### 已确认必须遵守的工程避雷点（Phase A 实测验证）
1. **`SelectableLayer` 必须保持纯函数无 Hook**：`tests/unit/canvas-composite-character.test.ts:348` 直接以普通函数 `SelectableLayer({...})` 调用它而非通过 React 渲染；任何缓存状态必须通过模块级 `WeakMap<Konva.Group, ...>` 或外层 `InteractiveSelectableLayer` 持有。
2. **`StageRenderer.tsx` 与 `CanvasStage.tsx` 的 `data-*` 合同**：
   - `tests/unit/product-preview-overlay.test.ts:776` 用正则检查源码中 `data-layer-visual-state-json={ showStageLabel ? JSON.stringify...`；
   - `tests/unit/stage-coverage-mask.test.ts:405,413` 检查 `data-coverage-mask-layer-ids` 与 `data-coverage-mask-target-json`；
   - `scripts/verify-animation-canvas-history.cjs`、`verify-animation-playback-persistence.cjs`、`verify-character-composite.cjs` 在**暂停/定位状态**读取 `dataset.layerJson`、`dataset.evaluatedLayerJson`、`dataset.visualStatusJson`、`dataset.targetReadyLayerIds`。因此暂停态必须保持准确，仅在 `playbackActive === true` 期间冻结/跳过高频字符串化。
3. **`HiddenWindowManager` 默认超时合同**：`tests/unit/hidden-window-manager.test.ts:133,157` 用假时钟断言无参构造默认 `FORMAL_REUSE_IDLE_MS = 2_000`；长保活（`10 * 60_000`）务必仅在 `src/main/index.ts` 通过 `formalReuseIdleMs` 选项注入。
4. **`RecentProjectsService` racy-clean 与 IPC mock**：`tests/unit/recent-projects-service.test.ts:145` 在同毫秒写入等长 `project.json`，因此 stat 缓存必须保留 2 秒 racy-clean 窗口；`tests/unit/recent-projects-ipc-handlers.test.ts` 的 mock 对象仅提供 `record` 未提供 `recordEntry`，保留降级分支。

#### Phase B 原始施工清单，实际进展见上方（预期收益：Agent 单条编辑 `177 ms → 1–2 ms`，50 步历史堆内存 `298 MB → 5–10 MB`，回放消除 6 面板风暴）
1. **O(1) 脏检测与结构等值比较（[EditorProjectStore.ts](../../src/renderer/stores/EditorProjectStore.ts)）**：
   - 当前 `:389-390` 在每次 `commitProject` 无条件跑 `2× JSON.stringify(project)`，`:845` 在每次 `applyHistoryProject` 再跑 `JSON.stringify(project)` 与 `this.savedProjectJson` 比较。
   - **做法**：实现结构引用短路等值比较 `structuralEqual(a, b)`（共享引用 `Object.is(a, b)` 直接 O(1) 返回 `true`，只遍历变更切片），用 `structuralEqual(project, current.project)` 替代双 `JSON.stringify`，用 `this.savedProject` 引用 + `structuralEqual(project, this.savedProject)` 替代 `this.savedProjectJson`（并同样优化 `describeProjectChangeSet`）。
2. **全量高频域服务增量切片校验 + 持久化结构共享（[src/domain/models/project.ts](../../src/domain/models/project.ts) & `src/domain/services/*`）**：
   - 扩展 `tryParseProjectShotEdit`（当前仅处理单镜编辑）为通用增量验证器 `validateProjectEdit(previous, proposed)`（覆盖单镜编辑、单目录编辑、单合集编辑，仅校验变化切片并保持未改动数组/对象引用不变）。
   - 迁移高频破共享服务：`DialogueService`（实测 50 镜单次 `253 ms`、50 步历史 `298 MB`！）、`AudioClipService`、`PositionProjectService`（同时修复 `positionStore` 补接 `ownsValidatedSnapshot`）、`shot-camera.ts`、`ShotService`、`LayerMotionService`/`replaceLayerAnimation.ts`（含 `LayerTransformPanel.tsx:783` 拖动预览避免全量 `ProjectSchema.parse`）、`DiscretePropertyKeyService`、`EffectCueService`、`CharacterBoneService`、`TimelineEventBatchService`、`SharedSceneService`，并修复 `layerStore` 在合成内 `ownsValidatedSnapshot` 失效问题。
   - 消除 `projectReferences.ts`（`:515,641,976,1007,1138,1207`）与 `validateMotionBasisReferences` 中的 O(N²) 线性扫描。
3. **帧合并呈现屏障 + 去除空闲 `setTimeout(0)`（[EditorProjectStore.ts](../../src/renderer/stores/EditorProjectStore.ts) & [useDesktopAutomation.ts](../../src/renderer/shell/useDesktopAutomation.ts)）**：
   - 在 `EditorProjectStore` 新增 `runCoalescedPresentation(fn)` / `flushPresentation()`：同步提交正式 `snapshot` 与 `history`（保证 `getSnapshot()`、`query`、`observe`、`save`、`undo`/`redo` 永远 100% 同步看到最新精确 `revision`），仅将 React UI `listeners` 通知合并至下一帧 `requestAnimationFrame`，并将 `syncAutosave` 合并至短防抖窗口（保存/关闭/切换前强制 `flushPresentation()`）。
   - 移除 `useDesktopAutomation.ts:71` 在非拖拽空闲态的 `setTimeout(flush, 0)` 宏任务延迟，并在写入命令包一层 `runCoalescedPresentation`，让 Agent CLI 单条写入在 **`< 1–2 ms`** 直接返还回执！
4. **清零 Main 进程 25 处 `structuredClone(Project)` 泄漏 + 精简保存链路（[src/main/index.ts](../../src/main/index.ts) & [AutosaveService.ts](../../src/main/services/AutosaveService.ts) & [ProjectService.ts](../../src/main/services/ProjectService.ts)）**：
   - 用 `autosaveService.borrowProjectForCanvas(root)` / 新增轻量只读查询 `hasTrackedProject(root)` / `isDirty(root)` 替换 `src/main/index.ts` 中的 25 处 `autosaveService.getProjectSnapshot(root)`（尤其是 `:603`、`695` 等布尔判断和 `AssetImportService` / `ExportPreparationService` / `SeriesProductionService`）。
   - 精简 `project:saveTracked`（Main 已持有最新校验快照时跳过冗余磁盘重读；IPC 回执避免重复全量 `ProjectSchema.parse` 克隆返回）。
5. **拆分 `timelineUiStore` 高频 `currentTimeMs` 通道 + 隐藏 Dockview 面板休眠 + 消除强制回流**：
   - 拆分 `src/renderer/stores/timelineUiStore.ts`（为 `currentTimeMs` 提供独立订阅器 `useTimelineCurrentTime()`，避免 65 个非时间订阅者每帧重渲）；
   - 暂停 `EditorWorkbench.tsx` 中未激活/隐藏的 Dockview 面板订阅（解决实测 `3,058` 个常驻 DOM 节点与 `13,148` 次 `JSON.stringify`）；
   - 消除 `ShotLayerListPanel.tsx:355` 60fps 强制同步布局回流（`measureRowGeometries`）及检查器（Inspector）中每帧 O(L²) 未缓存 `evaluateShotAtTime` 调用。

#### 后续 Phase C / D / E 要点提示
- **Phase C**：扩展 `DirectPngBatch`（`direct-batch.worker.ts` + `ExportService.ts` + `desktop-automation-frame-observation.ts`）支持 `observationRegion` / `layerIds` / `stageSize` / `editorialSequence`，只读观察直读 Main stat 校验原图字节跳过 `ExportPreparationService` `%TEMP%` 复制与三哈希及 12 帧硬切；`asset.image.read` 在 Main 直接处理绕开 Renderer；消除 `desktop-automation.ts:5684-5746` Main-to-Main 回环 TCP；为 `stream` 增加原生 Server-Push 事件帧、`parallelRead` 连接复用、`help` Schema 缓存与 `panda-live.cjs` `pid` 探活；新增可选 ~40 KB Win32 原生薄客户端 `scripts/panda-live.cs`；注册自定义沙箱安全 `panda-asset://` 零拷贝协议服务缩略图与画布图像。
- **Phase D**：将 `ProductPreviewOverlay` 与编辑器播放/拖动接入已验证的 `DirectStagePainter`（共享单一 `ImageBitmap` 纹理池，不支持特性自动降级 Konva，对拍 Konva SSIM ≥ 0.9990 / PSNR ≥ 46 dB）；补齐领域热点（`buildFormalStageRenderModel` WeakMap `assetsById`、`evaluate-fla-graphic.ts` 512 槽 LRU + `tracksById`、`resolveCompositionDialogues/AudioClips` WeakMap 缓存、`resolveCharacterPropOcclusionSplits` 零分配短路）与纯内存 WAV 静默检测/17 频点口型分析（零 `ffmpeg.exe` 启动）。
- **Phase E**：斩断 `preload/` 与 `shared/` 对 `src/domain/index.ts` 的 barrel 导入、惰性化 20+ 顶层单例、动态 `import()` `paper.js`/`imagetracerjs`、`vite.preload.config.ts` 开 `minify: true`；Main 核心打包 + 懒加载重模块 + `createMainWindow()` 置顶延迟 DPAPI/字体枚举（复用 Phase 0 `PersistentWindowsNativeHelper`）/`prewarmFormal()`；移除 `src/export-renderer/index.tsx:4` 的 `../renderer/styles.css` + Renderer `React.lazy()` 拆包 + 压缩 3.94 MB 空状态图；FLA `FlaParserWindowManager` 按 `sessionId` 常驻窗口与 ZIP 句柄 + `Uint8Array` 快照 + 异步 preflight；AutoRig/PSD `deflateSync`/`readPsd`/蒙皮移入常驻 Worker 池 + `transferList`；最后按 `code-review` 技能启动两个并行 `research` 子代理对 `a981915a..HEAD` 做 Standards + Spec 双轴独立复审，清零缺陷并跑全套 `pnpm ci:full` + 实机基准验收。

### 已确认的 5 项 Owner 架构决策
1. **选项 1A（状态所有权 + 帧合并呈现屏障）**：保留 `AGENTS.md` §4 的 Renderer `EditorProjectStore` 单一正式所有权，通过全量增量切片校验 + 持久化结构共享 + O(1) revision 脏检测 + rAF 帧合并呈现屏障（去 `setTimeout(0)`），让 Agent 写入 `< 1–2 ms` 即返，同时 GUI/Autosave 按帧合并刷新且 `query`/`observe`/`save` 永远读到最新同步提交状态。
2. **选项 2A（统一 `DirectStagePainter` 引擎）**：`ProductPreviewOverlay` 与编辑器播放/拖动过程全面切换至已验证的 `DirectStagePainter`（对拍 Konva SSIM 0.99967 / PSNR 56.83 dB），共享单一 `ImageBitmap` 纹理池，不支持的高级特性自动回退 Konva。
3. **外围强校验 + 内部可信增量契约 + `panda-asset://` 零拷贝协议**：外部边界（磁盘加载、恢复、导入、外部 CLI TCP）保持 100% 严格 Zod 校验；内部可信 IPC 通道采用已校验快照借用与增量 Delta 回执，缩略图与画布图像通过自定义 `panda-asset://` 零拷贝协议直接交付 Chromium。
4. **常驻零 CSS 观察宿主 + 零临时盘只读观察**：无头观察宿主跨 LLM 思考轮次常驻内存（空闲 10 分钟休眠，淘汰单次即毁与 2 秒销毁），扩展 `DirectPngBatch` 支持 `observationRegion`/`layerIds`/`stageSize`/`editorialSequence`，只读观察直接消费 Main stat 校验原图字节（正式导出仍保留完整冻结快照隔离）。
5. **双轨 CLI 加速**：强化 `stream` 原生 Server-Push 事件推送与连接复用（消除 250–500 ms 轮询、Main-to-Main 回环 TCP 与死端口超时），并附带零依赖 ~40 KB 原生 Win32 薄客户端（`panda-live.exe`，与 `panda-live.cjs` 并存）替代单次调用 168 ms 的 `ELECTRON_RUN_AS_NODE=1` 启动。

---

## 1. 第一性原理 Roofline 判决：软件本身“100× 加速”的物理边界

按**信息论最小工作量 + 本机实测硬件常数**（本地 TCP+Electron IPC 往返实测 **`0.26–0.61 ms`**、V8 指针共享对象更新 **`0.01 ms`**、NVMe/页缓存读写 **`2–5 ms`**、驻留 `DirectStagePainter` 绘帧 **`0.7–1.5 ms`**）推导各核心链路的物理天花板：

| 核心场景 / 操作 | 现状实测（本机真实运行） | 第一性原理物理极限 | 可达提速倍数 | 决定极限的物理边界 |
| --- | ---: | ---: | ---: | --- |
| **Agent 单条编辑（`layer.keyframe` / `dialogue.update`，可见窗口）** | **180.0 ms**（15 镜） / **~400–550 ms**（50 镜） | **0.8 – 2.0 ms** | **100× – 300×** | 实测 `stream` TCP+IPC 仅 **0.26 ms**；增量校验 + O(1) 共享提交 + 视图帧合并后可直逼 IPC 下限 |
| **Agent 视觉观察（`observe.frames` 3 帧 640×360，含思考间隔）** | **1,258.0 ms**（首次 496 ms，此后每次 1,258 ms） | **10 – 18 ms** | **70× – 125×** | 驻留零 CSS 直绘 Worker（3×0.8 ms 绘 + 4 ms 并行 PNG）+ 内存位图缓存 + 事件推送（消灭冷启与轮询） |
| **Agent 素材读取（`asset.image.read` 读已有 PNG）** | **186.2 ms** | **0.8 – 1.5 ms** | **120× – 230×** | Main 直接服务本地文件/stat 缓存，消灭 Renderer 拥堵排队 + 4 跳 IPC 乒乓 + JS `btoa` 编码 |
| **Agent CLI 调用入口（安装版 `panda-live.cmd`）** | **167.6 ms**（单次） | **0.26 ms**（`stream`）/ **4 ms**（原生薄客户端） | **40× – 645×** | 消除每次调用冷启 150 MB+ `Panda Stage.exe`（`ELECTRON_RUN_AS_NODE=1`） |
| **可见窗口实时回放 / 拖动（10 图层 + 1 发光模糊层）** | **140.7 ms/帧（7.16 fps，P95 218.8 ms，100% 掉帧）** | **1.0 – 2.0 ms/帧（500+ fps 算力，满帧 60/120fps）** | **70× – 140×** | 统一 `DirectStagePainter` 解耦缓存 + 消灭每帧 `getImageData`/新建 `<canvas>`/6 面板广播/强制回流 |
| **素材库 50 张缩略图缓存命中（`asset-thumbnail:read`）** | **813.6 ms（16.3 ms/张）** | **3 – 8 ms（全部 50 张）** | **100× – 270×** | 消灭 50× `structuredClone` + 50× `ProjectSchema.parse` + Base64 双正则，切零拷贝 `panda-asset://` 协议 |
| **导入 1 张 2 KB 小图（工程已有 65–287 素材）** | **415.0 ms**（65 素材） / **~1,500 ms**（287 素材） | **4 – 8 ms** | **80× – 250×** | 消灭 `O(已有全部磁盘素材字节)` 全盘重算 SHA-256 与 16× `ProjectSchema.parse` |
| **打开工程 / `Ctrl+S` 脏保存（15–50 镜，12 个历史工程）** | 打开 **650–3,500 ms** / 保存 **437–1,500 ms** | 打开 **15–45 ms** / 保存 **6–18 ms** | **40× – 100×** | 消灭 22–33× Zod、消灭 `RecentProjectsService.record()->list()`（382 ms 丢弃返回值）、精简保存回执 |
| **FLA 多位图导入（20 张位图）** | **~15,000–30,000 ms**（20 次冷启窗口+整包重解压） | **30 – 60 ms** | **300× – 500×** | 单会话常驻 ZIP 句柄 + 并行解码 + `Uint8Array`（消灭 `Array.from` 百万元素数组） |
| **50 步撤销历史内存（50 镜工程）** | **263.2 MB** | **~5 MB** | **50× 内存压缩** | 全量 domain 服务保持持久化结构共享 |
| **Preload 窗口加载（`preload/index.js`）** | **1,053 ms**（2,615 KB，**95.9% 未使用**） | **4 – 8 ms**（~25 KB 压缩后） | **130× – 260×** | 斩断 barrel 污染，踢出 395 KB `paper.js`、152 个 domain 模块与 CLI Zod，开启 `minify` |
| **Main 进程模块加载（`require('main/index.js')`）** | **1,633 ms**（6,904 次 `Module._load`） | **15 – 30 ms** | **55× – 100×** | 主进程核心单文件打包 + 按需懒加载 FLA / AutoRig / Export / Automation Schema |
| **Electron 整机冷启动（OS spawn → 窗口可交互）** | **3,231 ms** | **~450 – 650 ms** | **5× – 7×** | **不可突破的物理墙**：Chromium 进程初始化与首窗口创建下限 ~300 ms |

---

## 2. 真实运行数据与源码级 12 大结构性浪费（基线证据链）

### 2.1 实测微观与端到端基线数据

#### A. 启动与模块加载实测（`M1` + `E1`）
- **Electron 真实冷启动瀑布（`E1`）**：
  - `processStart → require('dist-electron/main/index.js')`：**`1,632.8 ms`**（同步执行 **6,904 次 `Module._load`**，加载 751 个未打包 `.js` 文件共 12.66 MB；其中仅 `shared/desktop-automation-api.js` 构造 Zod Schema 就占 **`565.6 ms`**，`domain/index.js` **`448.8 ms`**，`domain/models/project.js` **`411.9 ms`**，`main/ipc/desktop-automation.js` **`284.2 ms`**，`FlaImportService.js` **`114.1 ms`**）
  - `app.whenReady()`：**`1,685.5 ms`**
  - `desktop-automation` TCP 在线：**`1,841.2 ms`**
  - `mainWindow dom-ready`：**`3,217.4 ms`** / `ready-to-show`：**`3,230.9 ms`**
  - 同时在 [src/main/index.ts](../../src/main/index.ts) 立即 `await hiddenWindowManager.prewarmFormal()` 并发拉起第 2 个 Chromium 渲染进程，且后台串行 spawn 4 次 `reg.exe` 并逐个 `await lstat()` 扫描 `C:\Windows\Fonts` 全部 400–1,000+ 字体文件。
- **Preload 与 V8 真实执行覆盖率（`M1` + `E5`）**：
  - `dist-electron/preload/index.js`（2,615 KB）：编译 `83.6 ms` + 执行 **`969.8 ms`** = **`1,053.4 ms`**；V8 精确覆盖率实测 **2,586 KB 中仅执行 105 KB，高达 `95.9%` 为完全死代码**！
  - `dist-electron/preload/hidden.js`（2,019 KB）：编译 `51.5 ms` + 执行 **`341.6 ms`** = **`393.1 ms`**。
  - 根因：18 个 `preload/` 和 `shared/` 文件从桶入口 [src/domain/index.ts](../../src/domain/index.ts) 值导入 `ProjectSchema`，连带拉入 20+ 个顶层单例副作用以及 395 KB UMD IIFE `paper/dist/paper-core`，且 [vite.preload.config.ts](../../vite.preload.config.ts) 设置了 `minify: false`。
- **Renderer 打包体积**：同步加载 JS 合计 **8.9 MB**（`main-*.js` 6.06 MB + `styles-*.js` 2.74 MB），CSS **800 KB**，空状态 PNG **3.94 MB**；`React.lazy()` = 0 次；[src/export-renderer/index.tsx](../../src/export-renderer/index.tsx) 将全部 121 个 UI CSS 导入无头隐藏窗口。

#### B. 工程规模扩展、校验、序列化与历史内存实测（`M2` + `M3`）

| 工程规模 | 压缩 / 落盘 JSON | `ProjectSchema.parse` | `tryParseShotEdit` | `JSON.stringify` | `structuredClone` | 破共享单次提交（`DialogueService`） | 50 步历史内存（共享 vs 破共享） |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Demo (1 镜, 4 素材)** | 5 / 7 KB | 0.54 ms | 0.29 ms | 0.02 ms | 0.07 ms | 1.7 ms | — |
| **Small (3 镜, 27 素材)** | 65 / 131 KB | 1.92 ms | 0.62 ms | 0.33 ms | 0.97 ms | 7.1 ms | — |
| **Medium (15 镜, 147 素材)** | 978 / 2,186 KB | **19.05 ms** | **1.14 ms** | **5.35 ms** | **14.84 ms** | **45.45 ms**（vs 快路径 2.36 ms） | **3.21 MB vs 49.2 MB (15.3×)** |
| **Large (50 镜, 287 素材)** | 5,125 / 11,730 KB | **82.85 ms** | **1.56 ms** | **31.98 ms** | **89.82 ms** | **224.09 ms**（vs 快路径 3.47 ms = **64.6×**） | **5.26 MB vs 263.2 MB (50.0×)** |

#### C. 真实 Electron Agent CLI 与可见主窗口回放实测（`E2` + `E3` + `E4` + `E5`）
- **CLI 传输**：`node panda-live.cjs` **`103.4 ms`**；安装版 `ELECTRON_RUN_AS_NODE=1` **`163.0–167.6 ms`**；常驻 `stream` `session.info` **`0.26 ms`**（快 **645×**）；`stream` `query project` **`0.61 ms`**（`rendererRoundTripMs = 0.25 ms`）；`stream help layer.keyframe` **`13.8 ms`**。
- **可见窗口实时编辑（15 镜 65 素材 + 1 发光模糊层）**：`project.open` **`252.5 ms`**；单条 `layer.keyframe` **`180.02 ms`**（15 条串行 **`2,398.5 ms`**）；单条 `dialogue.update` **`181.65 ms`**；`batch(15)` **`238.0 ms`**；`asset.import(2 KB PNG)` **`415.0 ms`**；`asset.image.read` **`186.2 ms`**；脏 `project.save` **`437.0 ms`**。
- **Agent 视觉观察（3 帧 640×360 PNG）**：预热 `obs2Warm` **`496.3 ms`**；思考 2.6 秒后 `obs3After2600msPause` **`1,258.0 ms`**；带裁剪框 `obs4RegionKonva` **`1,094.4 ms`**。
- **可见主窗口真实回放（2.23 秒，10 图层 + 1 发光模糊层）**：仅完成 **`16` 帧（`7.16 fps`，`P50 = 140.7 ms`，`P95 = 218.8 ms`，100% 掉帧）**，期间产生 **`241` 次新建 `<canvas>`**、**`27` 次 `getImageData`（`96.1 ms`）**、**`608` 次 `window.addEventListener` / `617` 次 `removeEventListener`**、**`7,795` 次 `JSON.stringify`（`644 KB`）**、**`3,058` 个常驻 DOM 节点**。

#### D. 主进程 I/O 与领域帧求值实测（`M5` + `M4`）
- `RecentProjectsService.record()`：`N=1` **`68.3 ms`** → `N=12` **`381.6 ms`**（末尾调用 `this.list()` 重读并 Zod 解析全部 12 个工程，且调用方丢弃返回值）。
- `AssetThumbnailService`：50 张缓存命中 **`813.6 ms`**（16.3 ms/张）；10 张未命中 **`176.5 ms`**（无并发上限 `ffmpeg.exe` + `fsync`）。
- `AssetImportService.indexExistingDuplicates()`：`0 / 50 / 150` 既有素材 → **`17.2 / 51.3 / 120.0 ms`**（全盘重算所有旧素材 SHA-256）。
- `FFmpegAdapter.probeAudioFile()`（25 MB WAV）：全文件拷贝 **`25.97 ms`** vs 44B 头部 **`1.90 ms`**（**13.7×**）。
- 领域帧求值：`evaluateShotAtTime` `0.269 ms` vs `prepareShotCached` `0.084 ms`（**3.21×**）；`buildStageRenderModel` `collectCandidates: true` `0.116 ms` vs `false` `0.038 ms`（**3.05×**）；`speaker-focus` 带 `depth` `0.091 ms` vs `0.005 ms`（**18.6×** 惩罚）。

---

## 3. 分阶段架构重构与验证合同

### Phase A：止血零风险性能悬崖
1. [RecentProjectsService.ts](../../src/main/services/RecentProjectsService.ts) & [src/main/index.ts](../../src/main/index.ts)：移除 `record()` 无用尾部 `this.list()`，为 `list()` 增加 `(projectFilePath, mtimeMs, size)` 元数据缓存。
2. [SelectableLayer.tsx](../../src/renderer/features/canvas/SelectableLayer.tsx)、[CanvasStage.tsx](../../src/renderer/features/canvas/CanvasStage.tsx)、[StageRenderer.tsx](../../src/renderer/stage/StageRenderer.tsx)：消除 inline `ref` 引起的每帧缓存重建与 `getImageData`；将 `currentTimeMs` 从 `gestureContext` 拆出消除全局监听器风暴；对 `data-*` 全量 `JSON.stringify` 属性做受控优化（保证全部现有 `verify:*` 与测试兼容）；复用已求值帧消除 O(L²) `evaluateShotAtTime`；补齐 `StageTemporalVisual` `useLayoutEffect` 依赖数组。
3. [AssetThumbnailService.ts](../../src/main/services/AssetThumbnailService.ts)、[AssetPreviewAudioService.ts](../../src/main/services/AssetPreviewAudioService.ts)、[AssetImportService.ts](../../src/main/services/AssetImportService.ts)、[FFmpegAdapter.ts](../../src/main/services/FFmpegAdapter.ts)、[CacheService.ts](../../src/main/services/CacheService.ts)、[src/preload/index.ts](../../src/preload/index.ts)：使用 `borrowValidatedProject`、有界并发 + `nativeImage` 缩略图、去掉缓存 `fsync`、移除音频 `hashIndexKey` 中 `project.updatedAt`、WAV 44B 头部读取、导入复用已持久化 `asset.sha256` + 单读缓冲、修复 Preload 双重解析 Bug。
4. 领域与观察快赢：渲染热路径统一 `collectCandidates: false`；[resolve-speaker-focus-camera.ts](../../src/domain/resolve-speaker-focus-camera.ts) 改用 `prepareShotCached`；[HiddenWindowManager.ts](../../src/main/windows/hidden-window-manager.ts) 延长/保持观察窗口常驻。

### Phase B：状态 / 校验 / 历史大动脉 + 帧合并呈现屏障
1. 统一域服务增量切片校验与持久化结构共享（迁移高频服务并修复 `positionStore`/`layerStore` 合成场景）；消除 `projectReferences.ts` 中 O(N²) 线性扫描与数值拖动全工程 Zod 解析。
2. [EditorProjectStore.ts](../../src/renderer/stores/EditorProjectStore.ts) 以 O(1) revision/引用跟踪取代每次 2× `JSON.stringify(project)`；[useDesktopAutomation.ts](../../src/renderer/shell/useDesktopAutomation.ts) 取消空闲态 `setTimeout(0)` 并落地 rAF 帧合并呈现屏障 + 防抖自动保存同步（确保 `query`/`observe`/`save` 永远同步读到最新已提交正式状态）。
3. 清零 [src/main/index.ts](../../src/main/index.ts) 25 处 `autosaveService.getProjectSnapshot()` `structuredClone` 泄漏；精简 `project:saveTracked` IPC 回执并避免 Main 已持有最新校验快照时的冗余磁盘重读。
4. 拆分 [timelineUiStore.ts](../../src/renderer/features/timeline/timelineUiStore.ts) 高频 `currentTimeMs` 订阅通道；暂停隐藏/未激活 Dockview 面板渲染；消除 [ShotLayerListPanel.tsx](../../src/renderer/features/properties/ShotLayerListPanel.tsx) 60fps 强制同步回流与检查器 O(L²) 求值。

### Phase C：零拷贝观察引擎 + 事件推送 CLI + `panda-asset://`
1. 扩展 `DirectPngBatch` / `DirectStagePainter` 覆盖 `observationRegion`、`layerIds`、`stageSize`、`editorialSequence`；只读观察直连 Main stat 校验原图字节与常驻 Worker `ImageBitmap` 池，绕开 `ExportPreparationService` 三读三哈希与 `%TEMP%` 复制，取消 12 帧硬切。
2. `asset.image.read` Main 直读返回；消除 `DESKTOP_AUTOMATION_REHEARSAL` Main-to-Main 回环 TCP；为 `stream` 新增原生 Server-Push 事件推送、`parallelRead` 连接复用、`help` Schema 缓存与 `pid` 探活清理死会话；提供可选原生 Win32 薄客户端 `panda-live.exe`。
3. 注册沙箱安全的自定义 `panda-asset://` 零拷贝协议服务缩略图与画布图像。

### Phase D：统一 `DirectStagePainter` 回放/预览 + 领域与音频热点
1. 将 `ProductPreviewOverlay` 与编辑器回放/拖动接入 `DirectStagePainter`（共享单一 `ImageBitmap` 纹理池，不支持特性自动降级 Konva，对拍 Konva SSIM ≥ 0.9990 / PSNR ≥ 46 dB）。
2. 领域层 `assetsById`/`charactersById` WeakMap 索引、FLA 512 槽 LRU + `tracksById`、`resolveCompositionDialogues`/`AudioClips` WeakMap 缓存、`resolveCharacterPropOcclusionSplits` 零分配短路与缓存；WAV 纯内存静默检测与 17 频点口型分析（零 `ffmpeg.exe` 启动）。

### Phase E：冷启动极致瘦身 + 异步 FLA / AutoRig + 双轴独立复审
1. 粉碎 `src/domain/index.ts` barrel 污染、惰性化 20+ 顶层单例、动态 `import()` `paper.js`/`imagetracerjs`、`vite.preload.config.ts` 开启 `minify: true`。
2. Main 进程核心打包 + 按需懒加载非首屏模块；`createMainWindow()` 置顶，延后 DPAPI、`windowsSubtitleEnvironment`（复用持久化 Win32 助手）与 `prewarmFormal()`。
3. 移除 `src/export-renderer/index.tsx` 对 UI `styles.css` 的引入；Renderer 关键重型面板与弹窗实施 `React.lazy()` 拆包；压缩空状态图。
4. `FlaParserWindowManager` 会话级常驻窗口与 ZIP 句柄、`Uint8Array` 快照直传、异步 preflight；AutoRig/PSD 编码、解析与蒙皮移出 Main 线程至常驻 Worker 池 + `transferList`。
5. 执行并行双轴 `code-review`（Standards + Spec）、清零全部缺陷、完成全套测试与本机实测验收并更新本报告最终数据。

---

## 4. 正确性、安全性与量化验收门禁

1. **安全与数据完整红线**：保留全部 Preload allowlist、Main sender 校验、路径逃逸边界、原子落盘与防覆盖保护、外部输入 100% 严格 Zod 校验，全量通过 `pnpm verify:project:filesystem`、`recovery-lifecycle`、`unsaved-close-lifecycle` 与桌面自动化合同测试。
2. **视觉与交互等价**：`DirectStagePainter` 回放/预览对拍 Konva 保持 **SSIM ≥ 0.9990 / PSNR ≥ 46 dB**；不破坏现有工作台交互与全部 Electron `verify:*` 验证器。
3. **量化目标**：
   - 可见窗口 `stream` 单条 `layer.keyframe` / `dialogue.update` P50 **≤ 2 ms**（基线 180 ms）；
   - 50 镜工程 50 步历史堆内存增长 **≤ 10 MB**（基线 263 MB）；
   - `observe.frames`（3 帧 640×360，含思考间隔）端到端 **≤ 25 ms**（基线 1,258 ms）；
   - 可见窗口 10 图层 + 特效回放 P95 帧时间 **≤ 8 ms**（基线 218.8 ms）；
   - `preload/index.js` **≤ 50 KB / ≤ 10 ms**（基线 2,615 KB / 1,053 ms）；Electron 冷启 `ready-to-show` **≤ 700 ms**（基线 3,231 ms）。
