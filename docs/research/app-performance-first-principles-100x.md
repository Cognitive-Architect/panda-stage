# Panda Stage 整机软件第一性原理 100× 性能极限调研与架构实施方案

> **基线与接手元数据**
> - **基线测点 Commit**：`a981915a`（`origin/main`，已含导出 100× PR #2391）
> - **开发分支**：`app_performance_first_principles`
> - **实测宿主**：Windows 11 x64，`Intel(R) Xeon(R) Platinum` 8 物理核 / 16 逻辑线程 @ 2.50 GHz，33.27 GB RAM，Electron `43.1.1`（Chromium `150.0.7871.114` / Node `24.18.0`），无硬件 GPU（`Microsoft Basic Render Driver`）
> - **Owner 审批状态**：全部 5 项推荐架构决策已确认，授权按 Phase A → Phase E 逐步实现、每阶段独立验证并提交推送。

---

## 0. 实时施工进度与接手清单（Handoff Tracker）

> **致接手 Agent**：每次完成一个阶段并推送后，请同步更新本表（记录 Commit SHA、实测对比数据、已通过测试与下一待做阶段），确保随时无缝交接。

| 阶段 / 切片 | 状态 | Commit SHA | 核心产出与实测收益 |
| --- | --- | --- | --- |
| **Slice 0**：调研报告落库与专用 Draft PR | 进行中 | 待写入 | 固化基线数据、架构决策与接手契约，创建专用 Draft PR |
| **Phase A**：止血零风险性能悬崖 | 待开始 | — | `RecentProjectsService`、`SelectableLayer`/`CanvasStage` 7.16 fps 止血、`AssetThumbnail`/`AssetPreviewAudio`/`AssetImport`、`collectCandidates`/`speaker-focus`、`HiddenWindowManager` 常驻 |
| **Phase B**：状态 / 校验 / 历史大动脉 + 帧合并屏障 | 待开始 | — | 全量域服务增量校验与结构共享、`EditorProjectStore` O(1) 脏检测 + rAF 帧合并呈现屏障、清零 25 处 `structuredClone` 与精简保存回执、`timelineUiStore` 通道拆分 + 隐藏面板休眠 |
| **Phase C**：零拷贝观察引擎 + 事件推送 CLI + `panda-asset://` | 待开始 | — | 常驻零 CSS `DirectStagePainter` 观察通道（绕开 `%TEMP%` 复制与三哈希）、`stream` Server-Push 与去回环 TCP、`asset.image.read` Main 直读、`panda-asset://` 零拷贝协议、原生薄客户端 `panda-live.exe` |
| **Phase D**：统一 `DirectStagePainter` 回放/预览 + 领域与音频热点 | 待开始 | — | `ProductPreviewOverlay` 与编辑器回放态接入 `DirectStagePainter`、领域 WeakMap/LRU 索引与纯内存 WAV 静默/口型分析 |
| **Phase E**：冷启动极致瘦身 + 异步 FLA/AutoRig + 双轴独立复审 | 待开始 | — | Preload 瘦身（2.62 MB → ~25 KB）、Main 单文件打包与首屏置顶、Renderer `React.lazy` 与隐藏窗口去 CSS、FLA 会话常驻 ZIP 与 AutoRig/PSD Worker 化、双轴 `code-review` 与全量验收 |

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
2. [SelectableLayer.tsx](../../src/renderer/features/stage/SelectableLayer.tsx)、[CanvasStage.tsx](../../src/renderer/features/stage/CanvasStage.tsx)、[StageRenderer.tsx](../../src/renderer/stage/StageRenderer.tsx)：消除 inline `ref` 引起的每帧缓存重建与 `getImageData`；将 `currentTimeMs` 从 `gestureContext` 拆出消除全局监听器风暴；对 `data-*` 全量 `JSON.stringify` 属性做受控优化（保证全部现有 `verify:*` 与测试兼容）；复用已求值帧消除 O(L²) `evaluateShotAtTime`；补齐 `StageTemporalVisual` `useLayoutEffect` 依赖数组。
3. [AssetThumbnailService.ts](../../src/main/services/AssetThumbnailService.ts)、[AssetPreviewAudioService.ts](../../src/main/services/AssetPreviewAudioService.ts)、[AssetImportService.ts](../../src/main/services/AssetImportService.ts)、[FFmpegAdapter.ts](../../src/main/services/FFmpegAdapter.ts)、[CacheService.ts](../../src/main/services/CacheService.ts)、[src/preload/index.ts](../../src/preload/index.ts)：使用 `borrowValidatedProject`、有界并发 + `nativeImage` 缩略图、去掉缓存 `fsync`、移除音频 `hashIndexKey` 中 `project.updatedAt`、WAV 44B 头部读取、导入复用已持久化 `asset.sha256` + 单读缓冲、修复 Preload 双重解析 Bug。
4. 领域与观察快赢：渲染热路径统一 `collectCandidates: false`；[resolve-speaker-focus-camera.ts](../../src/domain/services/resolve-speaker-focus-camera.ts) 改用 `prepareShotCached`；[HiddenWindowManager.ts](../../src/main/windows/HiddenWindowManager.ts) 延长/保持观察窗口常驻。

### Phase B：状态 / 校验 / 历史大动脉 + 帧合并呈现屏障
1. 统一域服务增量切片校验与持久化结构共享（迁移高频服务并修复 `positionStore`/`layerStore` 合成场景）；消除 `projectReferences.ts` 中 O(N²) 线性扫描与数值拖动全工程 Zod 解析。
2. [EditorProjectStore.ts](../../src/renderer/stores/EditorProjectStore.ts) 以 O(1) revision/引用跟踪取代每次 2× `JSON.stringify(project)`；[useDesktopAutomation.ts](../../src/renderer/shell/useDesktopAutomation.ts) 取消空闲态 `setTimeout(0)` 并落地 rAF 帧合并呈现屏障 + 防抖自动保存同步（确保 `query`/`observe`/`save` 永远同步读到最新已提交正式状态）。
3. 清零 [src/main/index.ts](../../src/main/index.ts) 25 处 `autosaveService.getProjectSnapshot()` `structuredClone` 泄漏；精简 `project:saveTracked` IPC 回执并避免 Main 已持有最新校验快照时的冗余磁盘重读。
4. 拆分 [timelineUiStore.ts](../../src/renderer/stores/timelineUiStore.ts) 高频 `currentTimeMs` 订阅通道；暂停隐藏/未激活 Dockview 面板渲染；消除 [ShotLayerListPanel.tsx](../../src/renderer/features/stage/ShotLayerListPanel.tsx) 60fps 强制同步回流与检查器 O(L²) 求值。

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
