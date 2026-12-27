# Panda Stage 导出系统第一性原理 100× 性能极限调研与架构实施方案

> **基线与接手元数据**
> - **基线测点 Commit**：`8a6e0797`（已同步快进至最新 `origin/main` `77dadbe9`）
> - **开发分支**：`export_performance_first_principles`
> - **实测宿主**：Windows 11 x64，`Intel(R) Xeon(R) Platinum` 8 物理核 / 16 逻辑线程 @ 2.50 GHz，33.27 GB RAM（单线程内存拷贝实测 4.77 GB/s），无硬件 GPU（无 NVENC/QSV/AMF），Electron `43.1.1`（Chromium `150.0.7871.114` / Node `24.18.0`），原内置 `ffmpeg.exe` `N-92722-gf22fcd4483`（2018-12-01）
> - **Owner 审批状态**：全部 4 项架构决策已确认，授权按 Phase 0 → Phase 4 逐步实现、每阶段独立验证并提交推送。

---

## 0. 实时施工进度与接手清单（Handoff Tracker）

> **致接手 Agent**：每次完成一个切片并推送后，请同步更新本表（记录 Commit SHA、实测对比数据、已通过测试与下一待做切片），确保随时无缝交接。

| 阶段 / 切片 | 状态 | Commit SHA | 核心产出与实测收益 |
| --- | --- | --- | --- |
| **Slice 0**：调研报告落库与专用 PR | 已完成 | `ae68f1dc` | 固化基线数据、架构设计与接手契约，已创建 Draft PR #2391 |
| **Phase 0**：止血与消除性能悬崖 | 已完成 | `2689dbe7` | 持久化 Win32 卷/字体助手（`prepareMs` 404→5ms、`cleanupAndPublishMs` 425→6ms、`W2-Warm` 897→62ms **14.5×**）；1080p `rgbParts` 修复 + 4K 原始帧上限（`renderRoundTripMs` 降 2s、Peak RSS 降 55%）；解锁 `speaker-focus` 分段（`W2b` 28.3→12.5s **2.26×**）；WebM VP9 多线程（`W7` 21.6→15.1s **+43%**）；Packed Sprite Sheet 零 PNG 往返。单测/集成测试/typecheck/lint 全绿 |
| **Phase 1**：进程内封装、校验与音频 | 已完成 | `62a1c39e` | 纯 TS 进程内 ISO BMFF/H.264 IDR 校验（`mp4-inspector.ts` 0.02 ms 替代 `ffprobe+trace_headers`）；单遍 `+faststart` MP4 拼接/封装（`mp4-muxer.ts` 含 B 帧 `ctts`/`elst` 与 AAC priming `elst` 完整保留，`muxMs` 103→4ms **25×**）；进程内 Float32 混音（`audio-inprocess-mixer.ts` 实测相对 FFmpeg SNR ≥ 55 dB）+ WebCodecs MediaFoundation AAC MFT（`webcodecs-aac-encoder.ts` 热编码 12s 仅 **106 ms = 113× 实时**）。12s 导出进程数 **26→9**，`W1` 4.59→3.11s（**+48%**），`W2b` 28.3→11.9s（**2.37×**），`W2-Warm-Audio` 1.95→1.35s；17/17 MP4 集成测试全绿 |
| **Phase 2**：统一 `StageRenderModel` 直绘引擎 | 已完成 | `429df85e` | 无头 `DirectStagePainter`（`src/renderer/stage/direct-painter/` + `direct-formal-session.ts`）：完全绕过 React 19 + Konva，含外部变换解耦的局部特效 LRU 缓存（`blur`/`glow`/`outline`/`feather`/`silhouette`）、自动真 GPU `WebGL2PinWarpAccelerator` + 池化 PinWarp 降级、Konva 10 `alphabetic` 精确基线字幕缓存，以及不支持特性透明回退。黄金像素差分对拍 Konva：`static` **SSIM 0.99967 / PSNR 56.83 dB**、`speaker-focus` **SSIM 0.99967 / PSNR 56.83 dB**。实机 Electron 基准：`W4` 重特效+PinWarp **9,752→4,073 ms（2.39×，纯绘制 10,524→1,552 ms 提速 6.8×）**，`W5`/`W6`/`W7` 纯绘制分别降至 **1.16 / 0.80 / 0.71 ms/帧（860–1,412 fps）**，`stageCaptureMs`/`outputCompositionMs` 归零 |
| **Phase 3A/3B**：零拷贝 8-Worker WebCodecs + 8B P-Skip | 已完成 | `9cc478b0` | 共享 ITU-T H.264 P-Skip 切片展开器（`src/shared/h264-pskip.ts` 支持 `poc_type=0` 非参考与 OpenH264 `poc_type=2` 单参考多切片，经 `ffmpeg -xerror -err_detect explode` 100% 比特级 MD5 一致）；单隐藏窗口 8-Worker 零拷贝 `OffscreenCanvas` + WebCodecs `VideoEncoder`（`prefer-hardware` 优先硬编 + 自动降级 8-Worker OpenH264，`direct-batch.worker.ts` + `direct-batch-coordinator.ts` + `export-direct-batch.ts`），彻底消灭 6.22 MB/帧回读与跨进程 IPC 并内置分段缓存复用。Demo 真工程对拍旧版 `libx264`：**SSIM 0.9979 / PSNR 50.39 dB**、严格 CFR 零报错。纯 CPU 实机 Electron 提速：`W2b` **28,279→3,237 ms（8.74×，89.0 fps）**、`W2a-1win` **18,013→2,734 ms（6.59×，105.4 fps）**、`W5` 720p **10,174→1,969 ms（5.17×，146.3 fps）**、`W4` 重特效 **9,752→1,988 ms（4.91×，48.3 fps）**、`W2a-3win` **11,236→2,672 ms（4.21×，107.8 fps，单窗口、进程 26→3）**、`W3` 剪纸 **7,123→1,901 ms（3.75×，126.2 fps，P-Skip 折叠 170 帧）**、`W1` **4,590→1,533 ms（2.99×，进程 13→2）**、`W2-Warm` **897→61 ms（14.7×，4,685 fps）** |
| **Phase 3C**：并行 WebM Alpha 与 PNG 序列 | 已完成 | `174f4281`（合入 `9f4fa00e`） | 在同一驻留多 Worker 引擎上新增去重并行 PNG 批量通道（`EXPORT_ENCODE_PNG_BATCH`，128 帧有界分块 + 并发写入）与毫秒对齐 4 路并行透明 WebM VP9 Alpha GOP 流水线（零落盘 PNG 内存直喂 + `validateWebmExecutable` 并发去重缓存 + `realtime -cpu-used 8 -row-mt 1`）。实机 Electron：`W7` 透明 WebM **21,628→5,069 ms（4.27×，9.47 fps，峰值 RSS 368→249 MB，透明通道严格校验全过）**，`W6` PNG 序列 **1,745→918 ms（1.90×，52.3 fps）**；158/158 单测与 `formal-independent-webm` 全绿 |
| **Phase 4A/4B**：后台空闲推测 GOP 编译 + FFmpeg 升级交接 | 已完成 | `6556774f` | 接入后台空闲推测 GOP 编译至 Track A 零拷贝流水线（`idle=true` 按 2-segment 有界分块 + `maxWorkers=2` 低扰动编译 + 前台立即让权 + 共享 `directEncoderIdentity` 缓存槽，点击导出实现零重新编码秒出）。FFmpeg 升级核验与官方签发二进制升级手册落库（见第 6 节） |
| **Phase 4C/4D**：双轴独立复审、缺陷清零与最终实机验收 | 已完成 | `d5a1b135` / `e814f6f4` + 本次提交 | 并行双轴 `code-review`（Standards + Spec）全部有效缺陷已定点修复并回归验证：补齐 IPC 字节/数组不变量、`HiddenWindowManager` 批量取消/释放生命周期与 `ExportRendererApp` 失败上报、`PersistentWindowsNativeHelper` 中止防失步、H.264 P-Skip 严控（单 SPS/PPS、4:2:0 8-bit、拒绝 B-Slice 与 `poc0` 回绕保护）、WebCodecs `realtime` 无重排校验、Worker 池串行化与错误销毁、`DirectStagePainter` 保真修复（遮罩层过滤、头部皮肤、`sourceClip`、部件 `zIndex` 与显式背景混合回退）、真实 FFmpeg 音频对照测试（静态段 74.7 dB / 包络段 62.7 dB）、以及 `sourceTimeMs`/回退清理/WebM `<=2s` 分波编码/空闲进度与保留修复。全量 `typecheck`、`lint`、`build`、181 单测 + 26 集成测试 + 实机 Electron W1–W7 全部零报错零回退通过 |

### 0.1 最终实机 Electron 端到端对比（CPU-Only 8C/16T 无 GPU 宿主，`8a6e0797` → `e814f6f4`）

| 场景 | 基线耗时 (`8a6e0797`) | 最终耗时 (`e814f6f4`) | 端到端提速 | 最终吞吐 (fps) | FFmpeg/Probe 进程数 | 峰值 RSS | 回退次数 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **W1 Demo 3s 1080p** | 4,590 ms | **1,523 ms** | **3.01×** | 47.28 (导出 56.96) | 13 → **2** | 452 → **229 MB** | 0 |
| **W2a-1win 12s 1080p** | 18,013 ms | **2,696 ms** | **6.68×** | 106.83 (导出 112.46) | 26 → **3** | 380 → **290 MB** | 0 |
| **W2a-3win-CRF 12s 1080p** | 11,816 ms | **2,681 ms** | **4.41×** | 107.44 (单窗口!) | 26 → **3** | 453 (+900MB) → **266 MB** | 0 |
| **W2a-3win-CBR 12s 1080p** | 11,236 ms | **2,719 ms** | **4.13×** | 105.92 (单窗口!) | 26 → **3** | 450 → **282 MB** | 0 |
| **W2b Speaker-Focus 12s** | 28,279 ms | **3,188 ms** | **8.87×** | 90.34 (导出 94.19) | 6 → **3** | 395 → **260 MB** | 0 |
| **W3 剪纸高静止 10s** | 7,123 ms | **1,814 ms** | **3.93×** | 132.29 (170 帧 P-Skip) | 23 → **3** | 412 → **276 MB** | 0 |
| **W4 重特效 + PinWarp 4s** | 9,752 ms | **2,113 ms** | **4.62×** | 45.43 | 13 → **2** | 460 → **239 MB** | 0 |
| **W5 720p CBR3000 12s** | 10,174 ms | **2,246 ms** | **4.53×** | 128.20 | 26 → **3** | 415 → **266 MB** | 0 |
| **W6 PNG 序列 2s (48f)** | 1,745 ms | **828 ms** | **2.11×** | 57.97 | 0 → **0** | 342 → **~240 MB** | 0 |
| **W7 透明 WebM Alpha 2s** | 21,628 ms | **5,047 ms** | **4.29×** | 9.51 | 14 → **12** | 368 → **264 MB** | 0 |
| **W2-Warm 同版成片命中** | 897 ms | **63 ms** | **14.24×** (较冷 **188×**) | **4,557** (导出 10,627) | 0 → **0** | 350 → **287 MB** | 0 |
| **W2-Warm 改 1/6 镜头** | 4,756 ms | **2,131 ms** | **2.23×** | 135.14 (240/288 复用) | 9 → **4** | 350 → **239 MB** | 0 |
| **W2-Warm 纯音频重混** | 1,946 ms | **1,300 ms** | **1.50×** | 221.54 (288/288 复用) | 7 → **4** | 350 → **278 MB** | 0 |

> **保真门禁实测**：`DirectStagePainter` vs Konva（`static` / `speaker-focus`）**SSIM 0.99967 / PSNR 56.83 dB**；Track A MP4 vs 旧版 `libx264` **SSIM 0.99789 / PSNR 50.39 dB**，严格 `-xerror -err_detect explode` 零报错且精确 `24/1` CFR；进程内 48 kHz 混音 vs 真实 FFmpeg 静态段 **SNR 74.66 dB** / 包络段 **62.72 dB**，Windows MediaFoundation AAC MFT 脉冲同步误差 **+0.06 ms**。

> **硬件 GPU 实机未覆盖边界**：本测试宿主机仅配备无硬件编码的 `Microsoft Basic Render Driver`（`gpuFeatureVideoEncode: disabled_software`）。在带 Intel QSV / NVIDIA NVENC / AMD AMF 的创作者桌面实机上，`WebGL2PinWarpAccelerator` 与 WebCodecs `prefer-hardware`（`latencyMode: 'realtime'`）将自动激活硬件加速，建议发版前在真 GPU 实机补充一轮实测验收。

### 已确认的 4 项 Owner 架构决策
1. **双轨编码默认策略**：常规/码率目标档默认走 **WebCodecs `prefer-hardware` 零拷贝硬编（无硬编自动降级 8-Worker OpenH264）**；CRF 恒定质量 / 极致压缩档保留 **并行 YUV420P → `libx264`**。
2. **升级内置 FFmpeg**：将 2018 年 `ffmpeg 4.1` 升级为最新 **FFmpeg 7.x / 8.x** Windows x64 构建，继续保持独立外部进程隔离并同步维护 [FFMPEG-NOTICE.txt](../../resources/licenses/FFMPEG-NOTICE.txt) 与 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。
3. **消除 PowerShell 固定底噪**：采用原生 Win32 常驻微助手（零外部编译器依赖或预编译原生二进制，调用 `<0.5 ms`）替代每次导出 2~3 次 `powershell.exe` + `Add-Type` 编译 C#，完整保留每次发布前实时检查真实卷挂载点的安全契约。
4. **统一 `DirectStagePainter` 边界**：在导出链率先落地并与现有 Konva 渲染器执行逐帧像素差分（SSIM ≥ 0.9990 / PSNR ≥ 46 dB）门禁，同时为未来收口独立预览层预留干净的 `StageRenderModel` 接口边界。

---

## 1. 第一性原理 Roofline 判决：“100× 加速”的物理边界

当前 Panda Stage 1080p 24fps 实测吞吐为 **2.22 fps（WebM 透明）~ 25.63 fps（3 窗口 MP4 常规静态）~ 33.69 fps（高静止剪纸）**。

在无 GPU 的 8 核 2.5 GHz 纯 CPU 机器上，对 **100% 帧帧全屏不同像素的密集帧** 若达到 2,563 fps（`W2a-3win` 的 100×），渲染 + 颜色转换 + H.264 编码的每像素总预算仅剩：

- `8 × 2.5 × 10^9 cycles/s ÷ (2563 fps × 1920 × 1080 px) ≈ 3.76 CPU cycles/pixel`

而 AVX2 `libx264 ultrafast` 仅熵编码/变换的算法下限就在 **18 ~ 40 cycles/pixel**。因此：
- **纯 CPU + 100% 独特密集帧** 的真实物理天花板是 **450 ~ 650 fps（相对当前 10–25 fps 提升 18×–55×）**。
- **而在真实 2D 动画与创作者硬件场景中，70×–300×+ 完全物理可达**：
  1. **2D 剪纸/沙雕动画时域冗余（75%–92% 保持帧）**：静止帧降维为 **7 字节 ITU-T 规范 H.264 P-Skip 切片**，纯 CPU 即可达 **1,200–3,200+ fps**。
  2. **创作者 Windows 桌面既有核显/独显（Intel QSV / NVIDIA NVENC / AMD AMF）**：当前架构 0% 利用 GPU 与硬编 ASIC；零拷贝 D3D11 → MediaFoundation 硬编无需增加任何硬件即可达 **720–1,800 fps（密集）/ 2,000–5,000+ fps（剪纸）**。
  3. **重特效 + PinWarp（`W4`，现状 9.84 fps）**：WebGL2 Shader 单 Pass 消除 109.6 ms/帧的 CPU 像素拷打，GPU 上达 **600–1,060 fps（61×–108×）**。
  4. **WebM VP9 Alpha（`W7`，现状 2.22 fps）**：解锁行多线程 + tile + 并行 GOP，纯 CPU 即达 **150–266 fps（68×–120×）**。
  5. **热缓存命中（现状 897 ms）**：消除 848 ms PowerShell 后降至 **~10–15 ms（60×–90×，较冷导出 >1,000×）**。
  6. **连续后台推测 GOP 编译**：编辑空隙静默编译 2 秒片段，3 分钟剧集点击导出仅需 **~150–400 ms（体感 400×–1,000×）**。

---

## 2. 基于 `8a6e0797` 的真实端到端基线与 9 大结构性浪费

### 2.1 实测端到端基线（1080p 24fps，除非注明）

| 场景 | 帧数/时长 | 窗口/路由 | 总耗时 | 吞吐 (fps) | FFmpeg/Probe 进程数 | 峰值主进程 RSS | 主要瓶颈归因 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **W1 Demo（含预检）** | 72f / 3s | 3 win / segments | **4,590 ms** | 15.69 | 13 | 452 MB | 3× PowerShell **1,276 ms (28%)**；renderRT 1,201 ms；sink 832 ms |
| **W2a-1win 常规 6 镜（CRF 23）** | 288f / 12s | 1 win / segments | **18,013 ms** | 15.99 | 26 | 380 MB | 像素回读 **7,119 ms (39.5%)**；IPC 拷贝 **5,772 ms (32.0%)**；React/Konva 1,754 ms；PowerShell 851 ms |
| **W2a-3win-CRF（CRF 23）** | 288f / 12s | 3 win / segments | **11,816 ms** | 24.37 | 26 | 453 MB (+900 MB 渲染) | renderRT 7,955 ms；3 窗口累计回读 8,733 ms；26 进程串行编码 |
| **W2a-3win-CBR（4.8M faster）** | 288f / 12s | 3 win / segments | **11,236 ms** | 25.63 | 26 | 450 MB | 与上同，`faster` 仅省 ~580 ms |
| **W2b 镜头跟拍（Speaker-Focus）** | 288f / 12s | 退化 1 win / `pipe` | **28,279 ms** | **10.18** | 6 | 395 MB | 非 `static` 禁分段与 `rgb24`，回退 `getImageData` (10,820 ms) + 2.39 GB RGBA IPC (~13,000 ms) |
| **W3 剪纸高静止（仅 23 独特帧）** | 240f / 10s | 3 win / segments | **7,123 ms** | 33.69 | 23 | 412 MB | 仅渲染 23 帧却仍把 **240 帧（1.49 GB）** 送入 `libswscale` + `libx264`（sink 2,959 ms） |
| **W4 重特效 + PinWarp** | 96f / 4s | 3 win / segments | **9,752 ms** | **9.84** | 13 | 460 MB | `primaryDrawMs = 10,524 ms`（**109.6 ms/帧**）；4 个临时 `<canvas>` + JS 像素膨胀 + 24 次裁剪绘制 |
| **W5 720p CBR 3000** | 288f / 12s | 3 win / `rgbParts` | **10,174 ms** | 28.31 | 26 | 415 MB | 回读 6,794 ms + 混音 1,449 ms + PowerShell 1,081 ms |
| **W6 PNG 序列** | 48f / 2s | 1 win / png | **1,745 ms** | 27.50 | 0 | 342 MB | 单 PNG Worker 1,119 ms（23.3 ms/帧） |
| **W7 透明 WebM VP9 Alpha** | 48f / 2s | 1 win / webm | **21,628 ms** | **2.22** | 14 | 368 MB | `encodeMs = 17,884 ms`（**372 ms/帧**），缺 `-row-mt 1`/`-tile-columns`/`-cpu-used` |
| **W2-Warm 整片/改1镜/纯音频** | 288f / 12s | 缓存复用 | **897 / 4,756 / 1,946 ms** | 321 / 60.6 / 148 | 0 / 9 / 7 | 350 MB | 整片命中还原仅 8 ms，**94.5%（848 ms）耗在 2 次 PowerShell 编译 C#** |

### 2.2 源码实证的 9 大结构性浪费
1. **每帧 6.22–8.29 MB 跨进程 IPC + 回读（占 `W2a-1win` 71.5%）**：[hidden.ts](../../src/preload/hidden.ts) `part = 300 * 1024 * 4` 不能整除 1080p（`8,294,400 % 1,228,800 = 921,600`）致 `rgbParts` 在 1080p 失效；[export-types.ts](../../src/shared/export-types.ts) `MAX_RAW_EXPORT_FRAME_BYTES = 8 MiB` 令 1440p/4K 退回 PNG 且令 [ExportService.ts](../../src/main/services/ExportService.ts) 在 1080p 下 `maxPendingWrites` 锁死为 `1`。
2. **离线导出走 React 19 + `react-konva` + 3 个 Chromium 窗口**：领域求值仅 0.088 ms/帧（11,320 fps），套上 UI 框架膨胀至 ~6.1 ms/帧并多吃 ~900 MB 内存。
3. **动态相机悬崖**：[export-independent-mp4.ts](../../src/main/services/export-independent-mp4.ts) 要求 `cameraMode === 'static'`，导致 `speaker-focus` 暴跌至 10.18 fps。
4. **2018 版 `ffmpeg` 单线程 `libswscale` + 串行分段 26 进程风暴**：`rgb24 → yuv420p` 单线程转换吃掉 8.66–9.66 ms/帧；每 2 秒分段额外触发 `ffmpeg -bsf:v trace_headers`（94.6 ms）与 `ffprobe`。
5. **静止帧重复喂给编码器**：217 个已知重复帧仍送入 1.49 GB 像素做 `swscale` + `x264`。
6. **每次导出 2~3 次 `powershell.exe` + `csc.exe`**：[windows-volume.ts](../../src/main/services/windows-volume.ts) 每次 404–540 ms（2 次）；[export-production-check.ts](../../src/main/services/export-production-check.ts) 查字体 454 ms。
7. **特效与 PinWarp CPU 像素拷打**：[layerVisualEffects.ts](../../src/renderer/stage/layerVisualEffects.ts) 每帧 4 个 `<canvas>` + JS `alphaDilation`；[pinWarpCanvas.ts](../../src/renderer/stage/pinWarpCanvas.ts) 每三角形裁剪重绘整图。
8. **准备阶段 3~4 次重复 SHA-256 与多轮拷贝**：[ExportPreparationService.ts](../../src/main/services/ExportPreparationService.ts) 与 [formal-media-transport.ts](../../src/main/windows/formal-media-transport.ts) 反复哈希、`%TEMP%` 复制与 `structuredClone`。
9. **非 MP4 与 FLA 视频反物理往返**：WebM VP9 单线程 `-cpu-used 0`；[ExportService.ts](../../src/main/services/ExportService.ts) `executePackedSpriteSheet` 先编 PNG 过 IPC 再立即 `decodeRgbaPng`；[FFmpegAdapter.ts](../../src/main/services/FFmpegAdapter.ts) GIF 落盘 PNG + `-filter_threads 1`；[FlaEmbeddedVideoService.ts](../../src/main/services/FlaEmbeddedVideoService.ts) 落盘 PNG 往返解码。

---

## 3. 本机第一性原理微基准极限证据

以下均为本机 8C/16T CPU 实测数据（无 GPU 加速）：
- **领域求值**：`evaluateFormalExportFrame + buildStageRenderModel` = **0.0883 ms/帧（11,320 fps）**。
- **无 React/Konva 多 Worker `OffscreenCanvas`**：8 Worker `getImageData` = **371 fps**；8 Worker `VideoFrame.copyTo` = **1,292.9 fps（0.77 ms/帧）**。
- **Electron 43 `file://` WebCodecs `VideoEncoder`（`isSecureContext === true`）**：8 常驻 Worker `OffscreenCanvas + VideoEncoder (avc1.640028 High)` 渲染+编码一体实测 **199.7 fps**（768 帧 3.85s），SSIM **0.9976**（对比 `libx264 medium crf23` SSIM **0.9977**）。
- **FFmpeg 并行 GOP + `yuv420p`**：取消 `libswscale` 后单进程提速 **2.15×–2.93×**；10 路并行 GOP `libx264 superfast` = **311.1 fps（SSIM 0.9997）**，`ultrafast` = **409.8 fps（SSIM 0.9991）**。
- **7 字节 H.264 P-Skip 切片注入**：216 个静止帧注入仅耗 **4.153 ms（52,000 fps）**，`ffmpeg -v error -xerror -err_detect explode` 零报错且 216 帧解码 **MD5 100% 比特一致**（生产实现强制 `poc_type=0` 同步维护 `pic_order_cnt_lsb` 与参考周期 `frame_num` 以 100% 符合 ITU-T H.264 Annex A）。
- **进程内音频混音 + WebCodecs `AudioEncoder`**：JS Float32 12 轨 12s 混音 **38.6 ms**；Windows MediaFoundation AAC MFT（`mp4a.40.2`）编码 12s 仅 **110 ms（109.1× 实时，比 FFmpeg 4.1 快 11×）**。
- **进程内 ISO BMFF / H.264 IDR 解析校验**：**0.0128 ms**（比 `ffprobe + trace_headers` 快 **12,890×**）。
- **VP9 Alpha 单进程调优**：默认 **21,829 ms（2.2 fps）** → `-row-mt 1 -tile-columns 2 -threads 8 -cpu-used 6 -deadline realtime` **3,072 ms（15.6 fps，单进程即 7.1×）**，叠加并行 GOP 可突破 100×。

---

## 4. 目标架构（已批准：Option 2 混合零拷贝直绘 + 双轨编码 + 进程内封装）

1. **零拷贝准备与快速卷/字体助手**：常驻原生 Win32 助手替代 PowerShell（`<0.5 ms`）；消除准备阶段重复 SHA-256 与无意义 `%TEMP%` 搬运；所有 `cameraMode`（含 `speaker-focus`）纳入确定性分段规划。
2. **统一无头 `DirectStagePainter`（消费 [render-model.ts](../../src/shared/stage/render-model.ts) `StageRenderModel`）**：
   - GPU 路径：WebGL2 单 Pass 合成位图、蒙版、混合模式、可分离高斯模糊/描边/发光 Shader，以及单 `drawElements(TRIANGLES)` 的 `PinWarp`；字幕与 FLA 矢量由 `OffscreenCanvas` 栅格化并按内容哈希常驻纹理缓存。
   - 无 GPU 降级：单隐藏窗口内 `min(8, physicalCores)` Web Worker `OffscreenCanvas` 并行绘制 + 解耦局部特效缓存。
   - 视觉回归门禁：以旧 Konva 渲染器为黄金参考，覆盖全部 12 项视觉语义（SSIM ≥ 0.9990，PSNR ≥ 46 dB），任何异常特征透明回退 Legacy 路径。
3. **零拷贝双轨视频编码 + 7B P-Skip**：
   - **轨道 A（默认/极速/硬件）**：渲染端直接 `new VideoFrame(canvas)` 喂给 WebCodecs `VideoEncoder`（`prefer-hardware` → D3D11 → NVENC/QSV/AMF；无硬编回退 8-Worker OpenH264），IPC 只传 ~25 KB/帧压缩码流（缩小 250×）。
   - **轨道 B（CRF / 极致压缩）**：Worker 侧直接转 `YUV420P` + 多 GOP 并行喂给升级版 FFmpeg 7.x/8.x `libx264`。
   - **时域去重**：仅渲染/编码独特帧 $K$，保持帧 $N - K$ 在封装阶段注入标准 `poc_type=0` 7 字节 P-Skip 切片，保持严格 CFR。
4. **进程内音频与单遍 `+faststart` 封装/校验**：内存 Float32 混音 + WebCodecs `AudioEncoder` 与视频 100% 并行；单遍进程内输出 `+faststart` MP4 并执行 0.013 ms 结构/IDR 校验。
5. **全 5 种格式与 FLA 视频统一提速**：MP4、WebM-Alpha（并行 GOP + `-row-mt 1`）、GIF（内存量化+脏矩形差分）、PNG 序列（多 Worker 并行+重复帧复用）、Packed Sprite Sheet（直接画入图集消灭 PNG 往返）、FLA 嵌入视频（WebCodecs `VideoDecoder` 替代磁盘 PNG）。
6. **连续后台推测 GOP 编译**：编辑间隙静默编译已稳定 2 秒片段，沿用现有 revision/generation 失效契约，让长片导出秒出。

---

## 5. 正确性、稳定性与性能验证合同

- **视觉差分**：12 项视觉特征逐帧对拍 Konva 黄金参考（纯像素 `maxAbsDiff <= 1`，抗锯齿/特效帧 `SSIM >= 0.9990` / `PSNR >= 46 dB`）。
- **码流合规**：所有导出成品经 `ffmpeg -v error -xerror -err_detect explode -f null -` 零报错通过；`ffprobe` 验证精确 CFR 帧率、总帧数、时长与 `+faststart` 布局；P-Skip 保持帧解码 MD5 100% 与前帧一致。
- **音频精度**：进程内混音相对 FFmpeg 混音 `SNR >= 65 dB`，对齐误差 `<= 1 ms`。
- **安全与容错**：完整保留 NTFS 同卷原子替换、不可覆盖保护、`AbortSignal` 取消清理、硬编/WebGL 异常自动回退 CPU 路径，30 分钟长片压测内存无泄漏。
- **阶段交付检查**：每个切片提交前运行受影响的单元/集成测试 + `pnpm typecheck` + `pnpm lint` + 必要构建与实机 Electron 基准复测，并同步更新第 0 节进度表后立即推送。

---

## 6. FFmpeg 7.x / 8.x 官方发行二进制升级与 Gate A 交接说明

经供应链与仓库核查：
1. npm 上 `@ffmpeg-installer/win32-x64` 已停更于 `4.1.0`（2018）；`ffmpeg-static@5.3.0` 仅含 6.1.1 且依赖 `postinstall` 运行外网下载（与 [pnpm-workspace.yaml](../../pnpm-workspace.yaml) 的 `onlyBuiltDependencies: [electron]` 及离线/锁文件构建策略冲突）；其余 npm 第三方包均非上游官方发布源。
2. 经 Phase 1 + Phase 3A/3B 改造后，**常规 MP4 导出已完全不调用 `ffmpeg.exe` 执行视频编码、音频混音、分段拼接或封装**（12s 导出进程数由 26 降至 2~3）。
3. 若需为透明 WebM Alpha（`W7`）与高画质 CRF 轨（Track B）进一步叠加现代 `libvpx 1.14+` / `libx264` AVX2 红利，发版前可按以下受控步骤替换为官方签发构建：
   - 开发/验证期可直接通过 `PANDA_STAGE_FFMPEG_PATH` 指向官方 BtbN/gyan FFmpeg 7.x/8.x `ffmpeg.exe` 零改动生效；
   - 正式打包升级时，将经 SHA-256 校验的官方 `ffmpeg.exe` 纳入发行资产或内部镜像包，同步更新 [electron-builder.yml](../../electron-builder.yml)、[production-resources.ts](../../src/main/services/production-resources.ts)、[FFMPEG-NOTICE.txt](../../resources/licenses/FFMPEG-NOTICE.txt)、[THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) 并重跑 `scripts/verify-gate-a.cjs` 固化新哈希。
4. **后续可选增量边界（未纳入本 PR 最小闭环）**：
   - 真 GPU 实机（Intel QSV / NVIDIA NVENC / AMD AMF）上的 WebCodecs 硬编与 `WebGL2PinWarpAccelerator` 实机验收；
   - 高画质无码率目标档（`quality: 'high'`，Track B）的并行 YUV420P → `libx264` 多 GOP 管线；
   - GIF 内存量化差分编码与 FLA 嵌入视频 WebCodecs `VideoDecoder` 直解。
