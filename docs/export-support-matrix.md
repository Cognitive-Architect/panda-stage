# Panda Stage support matrix

Version: **dl06-2026-10-23.1**

This file is generated from [export-preparation-support-source.json](../src/shared/export-preparation-support-source.json) by `pnpm docs:export-support-matrix`. Main preflight, the Creator summary, and frozen export candidates use the same versioned profile.

Statuses describe repository code and recorded automated evidence. They do not claim human Gate B acceptance or packaged-installer acceptance.

| Content / capability | Formats | 导入素材库 / FLA 工作台 | 放入镜头 | 播放预览 | 正式导出 | Scope and evidence |
| --- | --- | --- | --- | --- | --- | --- |
| PNG 静态图像 | PNG | 已验证支持 <code>SUPPORTED_VERIFIED</code> | 已验证支持 <code>SUPPORTED_VERIFIED</code> | 已验证支持 <code>SUPPORTED_VERIFIED</code> | 已验证支持 <code>SUPPORTED_VERIFIED</code> | 静态图像可作背景或图层；支持范围不代表任意尺寸、颜色配置或损坏文件均可用。<br><br>Evidence: [src/main/services/MediaInspectionService.ts](../src/main/services/MediaInspectionService.ts)<br>[src/main/services/AssetCanvasImageService.ts](../src/main/services/AssetCanvasImageService.ts)<br>[src/domain/export-preparation.ts](../src/domain/export-preparation.ts)<br>[tests/integration/asset-import.test.ts](../tests/integration/asset-import.test.ts)<br>[tests/unit/export-preparation.test.ts](../tests/unit/export-preparation.test.ts)<br>[scripts/verify-r06-export.cjs](../scripts/verify-r06-export.cjs)<br>[https://github.com/Cognitive-Architect/panda-stage/blob/9ae1a883ecd45c73aa78a0f6d57c7e71425c1c15/scripts/verify-issue827-dl04.cjs](https://github.com/Cognitive-Architect/panda-stage/blob/9ae1a883ecd45c73aa78a0f6d57c7e71425c1c15/scripts/verify-issue827-dl04.cjs) |
| JPEG / JPG 静态图像 | JPEG, JPG | 已验证支持 <code>SUPPORTED_VERIFIED</code> | 已验证支持 <code>SUPPORTED_VERIFIED</code> | 已验证支持 <code>SUPPORTED_VERIFIED</code> | 代码支持，目标路径未完整验证 <code>SUPPORTED_UNVERIFIED</code> | 导入、镜头使用和图像读取有自动证据；本票尚无 JPEG 背景走完 Windows 正式导出的端到端证据。<br><br>Evidence: [src/main/services/MediaInspectionService.ts](../src/main/services/MediaInspectionService.ts)<br>[src/main/services/AssetCanvasImageService.ts](../src/main/services/AssetCanvasImageService.ts)<br>[src/shared/export-preparation-types.ts](../src/shared/export-preparation-types.ts)<br>[tests/integration/asset-import.test.ts](../tests/integration/asset-import.test.ts)<br>[tests/unit/asset-canvas-image-service.test.ts](../tests/unit/asset-canvas-image-service.test.ts) |
| Generated FLA Graphic SVG frame | Generated FLA Graphic frame SVG | 已验证支持 <code>SUPPORTED_VERIFIED</code> | 代码支持，目标路径未完整验证 <code>SUPPORTED_UNVERIFIED</code> | 代码支持，目标路径未完整验证 <code>SUPPORTED_UNVERIFIED</code> | 代码支持，目标路径未完整验证 <code>SUPPORTED_UNVERIFIED</code> | Only hashed SVG frames created by the trusted FLA Graphic pipeline are supported. Arbitrary project SVG files remain blocked by the Main Process image reader.<br><br>Evidence: [src/main/services/FlaGraphicInstanceCommitService.ts](../src/main/services/FlaGraphicInstanceCommitService.ts)<br>[src/main/services/AssetCanvasImageService.ts](../src/main/services/AssetCanvasImageService.ts)<br>[src/renderer/features/canvas/flaGraphicCanvasRenderer.ts](../src/renderer/features/canvas/flaGraphicCanvasRenderer.ts)<br>[src/domain/export-preparation.ts](../src/domain/export-preparation.ts)<br>[tests/unit/export-preparation.test.ts](../tests/unit/export-preparation.test.ts) |
| MP3 / WAV 音频 | MP3, WAV | 已验证支持 <code>SUPPORTED_VERIFIED</code> | 已验证支持 <code>SUPPORTED_VERIFIED</code> | 已验证支持 <code>SUPPORTED_VERIFIED</code> | 已验证支持 <code>SUPPORTED_VERIFIED</code> | 镜头时间范围、源偏移和音量仍按 Project / 音频混合契约校验；本状态不代表扬声器音量或所有编码器变体均经人工验收。<br><br>Evidence: [src/main/services/MediaInspectionService.ts](../src/main/services/MediaInspectionService.ts)<br>[src/main/services/AssetPreviewAudioService.ts](../src/main/services/AssetPreviewAudioService.ts)<br>[src/domain/export-audio-mix-plan.ts](../src/domain/export-audio-mix-plan.ts)<br>[src/domain/export-preparation.ts](../src/domain/export-preparation.ts)<br>[tests/integration/asset-import.test.ts](../tests/integration/asset-import.test.ts)<br>[tests/unit/asset-preview-audio-service.test.ts](../tests/unit/asset-preview-audio-service.test.ts)<br>[tests/unit/ffmpeg-audio-mux.test.ts](../tests/unit/ffmpeg-audio-mux.test.ts)<br>[scripts/verify-r06-export.cjs](../scripts/verify-r06-export.cjs)<br>[https://github.com/Cognitive-Architect/panda-stage/blob/9ae1a883ecd45c73aa78a0f6d57c7e71425c1c15/scripts/verify-issue823-dl03.cjs](https://github.com/Cognitive-Architect/panda-stage/blob/9ae1a883ecd45c73aa78a0f6d57c7e71425c1c15/scripts/verify-issue823-dl03.cjs) |
| FLA 连续帧序列 | FLA frame sequence | 已验证支持 <code>SUPPORTED_VERIFIED</code> | 已验证支持 <code>SUPPORTED_VERIFIED</code> | 已验证支持 <code>SUPPORTED_VERIFIED</code> | 代码支持，目标路径未完整验证 <code>SUPPORTED_UNVERIFIED</code> | 以动画导入后可按源播放速度在镜头中使用，并在素材数量和体积预算内导出视频。<br><br>Evidence: [src/shared/fla-frame-sequence-api.ts](../src/shared/fla-frame-sequence-api.ts)<br>[src/main/services/fla-frame-sequence-service.ts](../src/main/services/fla-frame-sequence-service.ts)<br>[tests/unit/fla-frame-sequence-service.test.ts](../tests/unit/fla-frame-sequence-service.test.ts)<br>[tests/unit/fla-frame-sequence-commit.test.ts](../tests/unit/fla-frame-sequence-commit.test.ts)<br>[tests/unit/fla-frame-sequence-playback-state.test.ts](../tests/unit/fla-frame-sequence-playback-state.test.ts)<br>[tests/unit/export-preparation.test.ts](../tests/unit/export-preparation.test.ts) |
| 特殊 FLA 结构 / Open-Fill 等语义 | special FLA structures | 未知 / 未测 <code>UNKNOWN</code> | 未知 / 未测 <code>UNKNOWN</code> | 未知 / 未测 <code>UNKNOWN</code> | 未知 / 未测 <code>UNKNOWN</code> | 本票不扩大为 FLA 全库审计；不能从工作台按钮、单帧预览或静态快照推断这些语义已支持。<br><br>Evidence: [https://github.com/Cognitive-Architect/panda-stage/issues/784](https://github.com/Cognitive-Architect/panda-stage/issues/784)<br>[https://github.com/Cognitive-Architect/panda-stage/issues/786](https://github.com/Cognitive-Architect/panda-stage/issues/786) |
| 当前导入白名单以外的媒体 | GIF, WebM, AAC, OGG and other unlisted types | 当前路径不支持 <code>NOT_SUPPORTED</code> | 当前路径不支持 <code>NOT_SUPPORTED</code> | 当前路径不支持 <code>NOT_SUPPORTED</code> | 当前路径不支持 <code>NOT_SUPPORTED</code> | 静态资产导入白名单为 PNG/JPG/JPEG/MP3/WAV；这条结论只针对普通 Project Asset 流程。<br><br>Evidence: [src/main/services/MediaInspectionService.ts](../src/main/services/MediaInspectionService.ts)<br>[src/domain/models/asset.ts](../src/domain/models/asset.ts)<br>[src/shared/export-preparation-types.ts](../src/shared/export-preparation-types.ts) |

## Export workbench output contract

- Output families: H.264/AAC MP4, VP9/Opus WebM, GIF, PNG sequence, PNG + JSON sprite sheet. Ranges: entire Project, current Shot, one cross-Shot interval.
- One half-open source interval and one export-local sampling clock across formats. Video audio is optional and clipped to the same interval.
- Configurable frame dimensions and selected-format frame rates. Limits: 8192px per dimension, 33554432 pixels per frame, and 2000000 frames. Video 4:2:0 dimensions must be even.
- A visible image background is not required in the workbench. Fit and crop preserve proportions; source background layers are not removed.
- MP4 and WebM can stream PNG frames to FFmpeg; GIF retains its two-pass palette path. Audio and video are read from the frozen copy one source at a time; image IPC still uses a bounded aggregate.
- Transparent WebM checks mixed alpha against the actual FFmpeg encoder/decoder before use and decodes the output alpha track before publication. Unavailable alpha does not change or block regular WebM.
- Workbench: at most 2048 distinct frozen entries. Audio/video buffers are limited to 128 MiB per source and frozen files to 2048 MiB per task. Image limits remain 64 MiB per image and 256 MiB total because they are carried together to the render process.
- PNG and atlases stage together before publication. On Windows, new directories publish with a same-volume rename; elsewhere exclusive links never replace an existing target but publication can be briefly visible in progress.
- Eligible existing video files require confirmation for the inspected identity and are protected in a sibling recovery directory until the new file publishes exclusively. Existing output directories require another location.
- Fixed-column and compact atlases share PNG, PixiJS/portable JSON and trim metadata. Fixed columns allocate a slot for every frame, including empty frames.

## Legacy/verification profile and retained resource boundaries

- Output: 1920×1080 at 24 fps.
- Shot count: 1–256; every Shot needs a visible image background.
- Camera modes: static, speaker-focus. Character compositions: whole-image, composite.
- Frozen media: at most 512 used assets, 64 MiB per asset, and 256 MiB total. These aggregate limits describe the legacy verification profile; see the workbench limits above.
- Windows formal media target and same-directory staging paths are limited to 259 characters in the verified compatibility profile; multi-file checks include the actual naming prefix and staging path. Longer Windows paths are not claimed supported.

These are code protection limits, not measured performance promises. The matrix lists the narrow capability evidence for each content path; it does not imply that every Project within a limit will complete on every device.

To check that this file matches its source, run `node scripts/generate-export-support-matrix.cjs --check`. The [R3 measurement plan and report](https://github.com/Cognitive-Architect/panda-stage/blob/9ae1a883ecd45c73aa78a0f6d57c7e71425c1c15/docs/evidence/issue-836-dl06-measurement.md) records the Windows device, build, project provenance, and unmeasured fields separately.

### Windows 硬件 H.264（按需启用）

MP4 设定明确的视频码率且使用 RGBA 流时，可在启动前设置
`PANDA_STAGE_EXPORT_H264_ENCODER=auto`（依次尝试 NVENC、QSV、AMF），也可指定
`h264_nvenc`、`h264_qsv` 或 `h264_amf`。未设置时沿用软件编码，包括原有质量预设。
只有随包 FFmpeg 能在当前设备和输出规格上实际编码并通过解码探测时才采用；
设备或编码失败时从同一冻结输入重新走软件路径，不混用失败产物。
支持性和速度取决于随包媒体工具、驱动和设备，不能从编码器名称推断。

### 目标尺寸直接绘制的实机对照

设置 `PANDA_STAGE_EXPORT_DIRECT_TARGET=1` 可让支持的静态相机纯位图镜头在正式导出时直接绘制到目标画布。作者坐标、fit/crop 和画幅边界保持；字幕、遮罩、复杂 Graphic、隔离图层及不确定裁剪继续走原作者画布。这个开关默认关闭，现行重采样和缓存策略不变。对照模式不复用历史栅格，避免把旧采样路径混入结果；开启 `PANDA_STAGE_EXPORT_FRAME_TIMING=1` 时记录实际画布尺寸和 raster mode。先在同机同规格比较画面、透明边缘和耗时，再决定默认启用范围。
