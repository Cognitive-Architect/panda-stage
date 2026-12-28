# Panda Stage 整机 100× 性能优化续推进交接文档（Phase C-Tail / D 已落盘，待 PR #2482 复审 + Phase E）

> **交接时间**：2026-12-28 18:37 (+08:00)  
> **工作树路径**：`C:\Users\admin\.gemini\antigravity\worktrees\panda-stage-main\export_performance_first_principles`  
> **当前分支**：`perf/app-100x-phase-cd`（base：`origin/main` @ `836ea08b`）  
> **活跃 Draft PR 1**：[#2482](https://github.com/Cognitive-Architect/panda-stage/pull/2482)（`perf/app-100x-phase-cd` → `main`，保持 Draft，绝不擅自 Ready / Merge / Close）  
> **计划堆叠 Draft PR 2**：`perf/app-100x-phase-e`（待从 `perf/app-100x-phase-cd` 切出，base 设为 `perf/app-100x-phase-cd`，覆盖 Phase E1–E4 + 最终双轴复审与全量验收）

---

## 1. 当前精确状态（已完成 vs 待接手）

### 已完成并推送到 `origin/perf/app-100x-phase-cd`（PR #2482）

| 切片 | 状态 | 核心实现文件 | 已跑验证与实测收益 |
| --- | --- | --- | --- |
| **Phase C-Tail**（观察尾延迟 + 工作台 `present()` 瘦身） | 已提交 (`6c164c69`) | `src/shared/export-types.ts`、`src/main/ipc/desktop-automation-flat-reuse.ts`、`src/main/services/sprite-sheet-atlas.ts`、`src/main/windows/hidden-window-manager.ts`、`src/export-renderer/direct-batch.worker.ts`、`src/export-renderer/direct-batch-coordinator.ts`、`src/renderer/stores/assetLibrarySelectors.ts`、`src/renderer/features/assets/AssetLibrary.tsx`、`src/renderer/features/assets/AssetGrid.tsx`、`src/renderer/features/canvas/CanvasViewport.tsx`、`tests/unit/desktop-automation-frame-observation.test.ts` | 单轮 `encode-png-continuation`（跳过 `equalMediaBytes`/`init`/`loadMediaEntries`）、`sameProjectExceptShotOffsets` 引用短路、`zlib.crc32()`、`Intl.Collator('zh-CN')` 单例 + `AssetGrid` `React.memo` + 修复 `AssetLibrary` `IntersectionObserver` 每帧重建 + `.canvas-viewport` `contain: layout style paint`。实机 15 镜 65 素材 10 层含特效可见窗口：间隔取图中位 **36.1–41.1 → 19.77 ms（2.0×，≤25 ms 达标 7/12）**，密集写入中位 **3.17 ms**（峰值 **67.8–71.8 → 51.84 ms**），密集取图中位 **20.12 ms（8/12 ≤25 ms）**。 |
| **Phase D1**（领域热点索引与缓存） | 已提交 (`6c164c69`) | `src/domain/selectors/projectCollectionIndex.ts`、`src/shared/stage/render-model.ts`、`src/domain/selectors/canvasLayers.ts`、`src/domain/selectors/visualParts.ts`、`src/domain/selectors/layerCharacterAppearance.ts`、`src/domain/selectors/characterFaceSource.ts`、`src/domain/evaluate-fla-graphic.ts`、`src/domain/composition-playback.ts`、`src/domain/composition-audio-occurrences.ts`、`src/domain/selectors/propOcclusionSplit.ts`、`tests/unit/domain/phase-d1-domain-hotspots.test.ts` | 数组引用级 WeakMap O(1) 查表（抗浅拷贝与测试原地数组变更）、FLA 512-LRU + WeakMap 轨道/形状索引、合成对白/音频 WeakMap 缓存、`propOcclusionSplit` 零分配静态空返回（实测 `occlusionSplit0PropsMs = 0.008 ms`）。相关 11 组单测全绿。 |
| **Phase D2**（进程内 WAV 静默与口型 PCM 解码） | 已提交 (`6c164c69`) | `src/main/services/wav-audio-analysis.ts`、`src/main/services/FFmpegAdapter.ts`、`src/main/services/AssetPreviewAudioService.ts`、`tests/unit/wav-audio-analysis.test.ts` | 原生 5 格式 WAV PCM `detectWavSilences`（精确复刻 FFmpeg `-50dB/0.05s` 与 EOF 语义）+ Hann-sinc 8 kHz `decodeWavMouthPosePcm`，接入 `AssetPreviewAudioService` 内存直算（零 `mkdtemp`/`writeFile`/`ffmpeg.exe` 进程，保留 `!customRunner` 守卫、`vi.spyOn(adapter, 'analyzeAudioTiming')` 契约与异常降级 FFmpeg）。单测 + `dialogue-voice-splice` 集成全绿。 |
| **Phase D3**（`DirectStagePainter` 成片预览直绘） | 本次交接提交 | `src/renderer/stage/direct-painter/DirectStagePainter.ts`、`src/renderer/stage/direct-painter/effectsDirectCanvas.ts`、`src/renderer/stage/direct-painter/subtitleDirectCanvas.ts`、`src/renderer/stage/StageRenderer.tsx`、`src/renderer/stage/CanvasStage.tsx`、`src/renderer/shell/ProductPreviewOverlay.tsx`、`tests/unit/direct-stage-painter.test.ts`、`tests/unit/stage-renderer-direct-canvas.test.ts` | `DirectStagePainter` 支持 `pixelRatio`、`backgroundColor`、`showStageLabel`、`syncBorrowedAssets`（引用不变零 `effectsPool` 抖动）；`CachedSubtitlePainter` 紧凑裁切 + 目标 `pixelRatio` 矢量光栅化 + `normalizeFontFamily` 匹配 Konva；`effectsDirectCanvas.ts` 修复 `OffscreenCanvas.getContext('2d') === null` 回退 `HTMLCanvasElement`；`StageRenderer` 新增 `preferDirectCanvas` 接入 `ProductPreviewOverlay`（自动回退 Konva，保留全部 `data-*` 与 `product-preview-overlay.test.ts` 源码契约）。实机 Electron 成片预览 **60 fps（`rafP50 = 15.7 ms`, `rafP95 = 31.3 ms`）**。 |
| **Phase D4**（编辑器回放/拖拽直绘 + 60 Hz 订阅隔离） | 本次交接提交 | `src/renderer/features/canvas/editorDirectStageModel.ts`、`src/renderer/features/canvas/CanvasStage.tsx`、`src/renderer/features/timeline/timelineUiStore.ts`、`src/renderer/features/timeline/TimelineDock.tsx`、`src/renderer/shell/RightInspector.tsx`、`src/renderer/shell/WorkbenchCommandBar.tsx`、`tests/unit/editor-direct-stage-model.test.ts` | 纯适配器复用已求值 `EditorStageRenderModel` 与 C5 解码图（不重复求值、不破坏单次 `panda-asset://` 票据）；`timelineUiStore.scrubbing`（仅在标尺真实 `pointermove` 拖动时启用，单击不切换）；`CanvasStage` 在回放/拖拽且无编辑覆盖层时用单 `<canvas>` 1:1 屏幕像素直绘并保留 Konva `<Stage>` 实例与 `data-stage-content="true"` 切换；隔离 `TimelineDock`/`RightInspector`/`WorkbenchCommandBar` 的 60 Hz 播放头刷新（播放期间 0 轨重渲）。实机对拍 Konva 同分辨率 **SSIM = 0.999976 / PSNR = 56.53 dB**（门禁 ≥0.9990 / ≥46 dB）；CPU 渲染器下 `BeginMainFrame` 由 **140.7–218.8 → 25.8–29.3 ms**，`getImageData = 0`、`canvasCreate = 0`、`layoutRead = 0`。60 项 D3/D4 单测 + 39 项 Timeline/Inspector/CommandBar 单测 + ESLint + `pnpm build:renderer` 全绿。 |

### 未跟踪文件保护（绝不要 `git add`、修改或删除！）
以下两个仓库内既有未跟踪草稿不属于本分支，交接与提交时**必须继续保持 untracked**：
- `docs/research/pr-2398-performance-handoff-2026-12-28.md`
- `docs/research/pr-2398-phase-c-implementation-2026-12-28.md`

---

## 2. 接手后的精确施工顺序（从 Step A 开始直接执行）

### Step A：完成 PR #2482（`perf/app-100x-phase-cd`）的最终复审与验收收口
1. **同步校验构建**：
   ```powershell
   $env:NODE_OPTIONS='--max-old-space-size=8192'
   pnpm typecheck
   pnpm build:renderer
   pnpm build:electron
   ```
   （注：D3/D4 仅改了 renderer 代码，尚未在 D3/D4 后重跑全仓 `pnpm typecheck` 与 `pnpm build:electron`。）
2. **两轴独立 `code-review`**（务必先读取 `C:\Users\admin\.agents\skills\code-review\SKILL.md`）：
   - 固定基点：`origin/main`（`836ea08b`），评审范围 `origin/main..HEAD`。
   - 并行启动 2 个 `research` 子代理：
     - **Standards Reviewer**：依据 `AGENTS.md`、`DESIGN.md`、`docs/ipc.md` + Fowler 异味基线。
     - **Spec Reviewer**：依据 `docs/research/app-performance-first-principles-100x.md`（Phase C-Tail + D1–D4 规格与验收门禁）。
   - 修复全部合理缺陷并在 `perf/app-100x-phase-cd` 上追加修复提交。
3. **PR #2482 收口验证**：
   - 运行定向单测 + 集成测试（如 `dialogue-voice-splice.test.ts`）+ `pnpm lint` + `git diff --check`。
   - 复跑 `scratch/bench-c-tail.cjs`、`scratch/verify-d3-d4-parity.cjs`、`scratch/bench-app-domain-io.cjs` 留存最终数据。
   - 更新 PR #2482 描述与 `docs/research/app-performance-first-principles-100x.md` Section 0，推送到 `origin/perf/app-100x-phase-cd`（保持 Draft，等 Owner 审核）。

---

### Step B：切出堆叠 PR 2（`perf/app-100x-phase-e`，base `perf/app-100x-phase-cd`）并执行 Phase E

> 以下源码路径、行号与避坑约束均已由 `Phase E Codebase Auditor` 在 `836ea08b` 实地核验，可直接按垂直 TDD 切片推进，每切片完成即提交推送并打开 Draft PR 2：

```powershell
git checkout -b perf/app-100x-phase-e perf/app-100x-phase-cd
```

#### 切片 E1 + E3a：Preload & Barrel 瘦身 + 隐藏窗口去 519 KB UI CSS（最高杠杆冷启切片）
- **现状证据**：`dist-electron/preload/index.js` = 2,946 KB（~1,053 ms，95.9% 死代码）、`hidden.js` = 2,300 KB、`fla-static-snapshot.js` = 2,260 KB、`direct-batch.worker` = 1,186 KB、`hidden.html` 加载 519 KB 全部 121 个 UI CSS。
- **精确动作**：
  1. 抽取 `FLA_STATIC_SNAPSHOT_LIMITS` 至独立轻量文件 `src/shared/fla-static-snapshot-limits.ts`（切断 `src/shared/fla-static-snapshot-api.ts:37` 对 `../domain` 的 barrel 导入，预期 `fla-static-snapshot.js` 2.26 MB → ~4 KB）。
  2. 替换全部 16 处 `src/preload/*`、`src/shared/*`（尤其 `src/preload/index.ts:21`、`src/preload/hidden.ts:2`、`src/shared/preview/subtitle-layout.ts:1-5` 及 12 个 `src/shared/*-api.ts`）与 `src/export-renderer/ExportRendererApp.tsx:7-13` 对 `../domain` / `../../domain` 的**值导入**为具体子路径直导。
  3. 惰性化 `src/domain/` 顶层 `new *Service()` 副作用单例（`action-recipe.ts:21`、`crowd-reaction.ts:12`、`genesisScriptUpdate.ts:114-115`、`BatchLayerEditService.ts:34`、`TimelineClipGroupService.ts:25` 等）。
  4. 将 `paper/dist/paper-core`（395 KB UMD IIFE，经由 `NativeGraphicDefinitionService` / `native-graphic-boolean.ts` 拉入）改为按需动态 `import()`（同样检查 `native-graphic-svg.ts` 与 `native-bitmap-trace.ts` 的 `imagetracerjs`），同时确保 `tests/helpers/paper-geometry-vitest-setup.ts` 兼容无回归。
  5. `vite.preload.config.ts` 开启 `minify: true`；核验全部 5 个 preload 包体积（目标 `preload/index.js` ≤ 50 KB / ≤ 10 ms）以及 `direct-batch.worker` 是否剥离 `paper-core.js`。
  6. **E3a**：将 `src/export-renderer/index.tsx:4` 的 `import '../renderer/styles.css'` 替换为极简 `src/export-renderer/hidden.css`（仅保留 `transport-hidden-stage.css:1-11` 的约 15 行规则），将隐藏窗口 CSS 从 519 KB 降至 < 1 KB。

#### 切片 E2a：Main 启动重排 + `PersistentWindowsNativeHelper` 字幕字体枚举
- **现状证据**：`src/main/services/windows-volume.ts:48-266`（`scripts/windows-volume.cs`）已实现常驻 Win32 助手，但 `src/main/services/export-subtitle-environment.ts:23-57` 仍串行 spawn 4 次 `reg.exe` + 串行 `lstat`；`src/main/index.ts` 在 `createApplicationWindows()`（L1465）之前串行阻塞 `queue.open()`（DPAPI，L670-687）与 `startDesktopAutomation()`（L1403-1452），且在 L384 急切 `prewarmFormal()`。
- **精确动作**：
  1. 在 `scripts/windows-volume.cs` 与 `src/main/services/windows-volume.ts` 为常驻 Win32 助手新增字体注册表/枚举命令（如 `FONT_REG` / `SUBTITLE_ENV`），接入 `src/main/services/export-subtitle-environment.ts`（保留并发 `lstat` 回退以兼容单测与无助手环境）。
  2. 重排 `src/main/index.ts` 启动序列：尽快创建并显示主窗口 `createMainWindow()`，与 DPAPI `queue.open()` 及 `startDesktopAutomation()` 并发推进（确保相关 IPC handler 安全 `await` 初始化 Promise，不产生竞态或泄露未就绪状态），并将 `hiddenWindowManager.prewarmFormal()` 延后至首屏渲染完成后空闲触发。

#### 切片 E4：异步 FLA 预检与会话复用 + AutoRig/PSD Worker 卸载
- **现状证据**：`fla-static-snapshot-renderer.ts` 的 `Array.from(bytes)` 已在 `main` 修复（已用 `Uint8Array`）。剩余瓶颈：
  1. `FlaParserWindowManager.resolveActive()`（L397-405）每解码一张位图就销毁窗口 → 改为在同一 `FlaImportService` 会话内保活窗口与 ZIP 句柄（短空闲自动销毁；切换会话、出错、超时、取消时立即销毁）。
  2. `fla-import-preflight-service.ts`（L540-559 / L832-837）同步 `inflateRawSync` 且双拷贝双哈希 → 新增 `preflightFlaBytesAsync`（单拷贝单哈希 + 异步/Worker 解压）供 `FlaImportService` 调用。
  3. `AutoRigJobService.ts` / `LayeredPsdImport.ts` / `PsdLibraryPreview.ts` / `RgbaImageCodec.ts` 仍在 Main 线程同步执行 `deflateSync`、`readPsd`、`generateBitmapSkinMesh`、`splitCharacterImageIntoParts` 与 `sha256OfFile` 重读盘 → 复用/扩展已有 `src/main/services/autorig/AutoRigComputeWorker.ts`（`node:worker_threads` + `transferList`），并在 `RgbaImageCodec.ts` 改用 Node 24 原生 `zlib.crc32` + 内存直接算 SHA-256 消除写盘后再读盘。

#### 切片 E3b：Renderer `React.lazy()` 拆包 + 3 张空状态 PNG 瘦身
- `src/renderer/App.tsx` 懒加载 `StagePreview`；`src/renderer/shell/EditorShell.tsx` 懒加载 `ProjectCenterScreen` 与 12 个重型弹窗/子工作台（严格保留 Dockview 面板 `<Activity>` / 画布同步挂载契约，不回归 `verify-workbench.cjs`）。
- 压缩 3 张合计 4.04 MB 的空状态图（`character-empty-normal.png` 1.56 MB、`character-empty-angry.png` 1.44 MB、`canvas-empty-state.png` 1.04 MB → 目标合计 < 400 KB，保持原尺寸与 Alpha 透明通道，视觉无损/极高保真）。

#### 切片 E2b：生产 Main 单文件打包（双产物零回归方案）
- **关键避坑**：
  - 全仓有 18 处跨 4 层目录深度的 `__dirname`/`__filename` 路径解析，需集中抽象统一解析器。
  - `AutoRigComputeWorker.js` 必须保持为独立发射文件（`AutoRigJobService.ts:287-288`）。
  - 必须外置原生/二进制依赖：`electron`、`onnxruntime-node`、`@resvg/resvg-wasm`、`@ffmpeg-installer/win32-x64`、`@ffprobe-installer/win32-x64`。
  - 20+ 个 `scripts/verify-*.cjs` / `scripts/fla-c4-electron-probe.cjs` 直接 `require('dist-electron/...')` → **保留 `tsc` 输出目录供 dev 与 verifiers 使用**，额外产出 `dist-electron/main/bundle.js` + `dist-electron/main/autorig-worker.js`，由 `scripts/panda-stage-bootstrap.cjs` 在打包版或 `PANDA_STAGE_MAIN_BUNDLE=1` 时加载 `bundle.js`。

#### Step C：PR 2 最终双轴 `code-review` + 全量实机验收 + 最终报告
1. 读取 `code-review/SKILL.md`，并行启动 Standards + Spec 子代理复审 `perf/app-100x-phase-cd..HEAD`，修复所有合理缺陷并提交。
2. 跑完整验证矩阵（`$env:NODE_OPTIONS='--max-old-space-size=8192'`）：
   - `pnpm typecheck`、`pnpm lint`、`pnpm test:unit --maxWorkers=2`、`pnpm test:integration --maxWorkers=2`、`pnpm build:renderer`、`pnpm build:electron`、`git diff --check`
   - 实机复跑 `bench-app-domain-io.cjs`、`bench-app-electron-live.cjs`（含冷启 `ready-to-show`、`preload/index.js` 体积与耗时、V8 覆盖率）、`bench-c-tail.cjs`、`verify-d3-d4-parity.cjs`
3. 更新 `docs/research/app-performance-first-principles-100x.md` 最终实测对照表与 PR 1 / PR 2 描述，推送后向 Owner 汇报（保持两个 PR 为 Draft，等待 Owner 审批）。

---

## 3. 必读避坑与环境备忘

1. **Shell 与内存**：Windows PowerShell 5.1（用 `;` 与 `$LASTEXITCODE`，禁止 `&&`/`||`）；执行 `pnpm typecheck` 和 `pnpm build:electron` **务必**设置 `$env:NODE_OPTIONS='--max-old-space-size=8192'`（否则 Node 堆上限会导致 `tsc` 在 ~2.4 GB GC 抖动卡死）。
2. **不可触碰的契约锁**：
   - `tests/unit/product-preview-overlay.test.ts` 源码正则锁：`ProductPreviewOverlay.tsx` 必须保留 `<CanvasStage`、`from '../stage/CanvasStage'`、`evaluateShotAtTime`、`evaluateSubtitleAtTime`，严禁出现 `react-konva`、`buildStageRenderModel(`；`window.pandaStage.*` 调用集合不可增删；`StageRenderer.tsx` 必须保留 `data-layer-visual-state-json={showStageLabel ? JSON.stringify...`。
   - `tests/unit/konva-pixel-ratio.test.ts`：`CanvasStage.tsx` 必须保留 2 处 `ref={configureEditorLayer}`；`StageRenderer.tsx` 必须保留 `PREVIEW_CANVAS_PIXEL_RATIO * previewDiagnosticScenePixelRatio()`。
   - `tests/unit/editor-project-store.test.ts`：保留 80 ms / 2-frame 合并呈现契约。
   - `window.Konva.stages`：编辑器切直绘时绝不卸载 Konva `<Stage>`（仅通过 `visibility: hidden` + 跳过 `project-artwork` 子树），保证 `verify-workbench.cjs` 与暂停态交互 100% 兼容。
   - **已否决路线（勿重踩）**：单帧 `observe.frames` 传 921 KB `rawRgba` 回 Main 再 `deflateSync` 在实机上比 Worker `OffscreenCanvas.convertToBlob` 更慢且体积大 6 倍，已彻底回退。
3. **现成实机基准与验证脚本**（位于本会话持久化 scratch 目录，可直接复用）：
   - `C:\Users\admin\.gemini\antigravity\brain\3920514d-3cd9-4e6d-9425-4cb531541aa5\scratch\launch-isolated-app.cjs`（已含 `/marks`、`/eval`、`/cpu-start`、`/cpu-stop`、`/probe-konva-start`、`/probe-konva-stop`、`/profile-renderer`、`/quit` 及 `consoleLogs` 捕获）
   - `C:\Users\admin\.gemini\antigravity\brain\3920514d-3cd9-4e6d-9425-4cb531541aa5\scratch\bench-c-tail.cjs`（间隔/密集编辑+取图实机基准）
   - `C:\Users\admin\.gemini\antigravity\brain\3920514d-3cd9-4e6d-9425-4cb531541aa5\scratch\bench-app-domain-io.cjs`（领域/IO 微基准）
   - `C:\Users\admin\.gemini\antigravity\brain\3920514d-3cd9-4e6d-9425-4cb531541aa5\scratch\bench-app-electron-live.cjs`（整机冷启 / CLI / 编辑 / 观察 / 回放基准）
   - `C:\Users\admin\.gemini\antigravity\brain\3920514d-3cd9-4e6d-9425-4cb531541aa5\scratch\profile-d4-playback.cjs`（编辑器回放 V8 CPU + Blink Trace 剖析）
   - `C:\Users\admin\.gemini\antigravity\brain\3920514d-3cd9-4e6d-9425-4cb531541aa5\scratch\verify-d3-d4-parity.cjs`（Konva vs DirectStagePainter 同分辨率 SSIM/PSNR 对拍 + 成片预览 FPS 验证）
4. **注意 1:1 屏幕像素直绘与 `verify-d3-d4-parity.cjs`**：
   - `CanvasStage` 回放态在 `fit` 视图下按 `Math.min(editorCanvasPixelRatio, Math.max(0.25, toolbarTransform.scale * editorCanvasPixelRatio))` 渲染（1:1 物理屏幕像素，避免在 CPU 软件渲染器上浪费 5–8× 过采样）；在 `actual`（100%）视图下自动回升至完整 `editorCanvasPixelRatio`（实测同分辨率对拍 Konva **SSIM 0.999976 / PSNR 56.53 dB**）。
   - 本机无独立 GPU（`Microsoft Basic Render Driver`），软件 Viz 合成器在全窗口定时重绘时存在约 ~65 ms 系统级背压，因此编辑器可见回放的渲染主线程 `BeginMainFrame` 已压到 **25.8–29.3 ms**（较 140.7–218.8 ms 提速 ~5–7×），成片预览独立叠加层已跑满 **60 fps（`rafP50 = 15.7 ms`）**。
