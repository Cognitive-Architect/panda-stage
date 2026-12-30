# Development guide

## Project lifecycle

Project folders must end in `.pandastage`. Creation has a deliberately strict
policy: the target must not exist. This prevents a new project from silently
merging with unrelated files.

The renderer can request only three operations through `window.pandaStage`:

```ts
await window.pandaStage.project.create({
  projectRoot: 'D:\\Projects\\demo.pandastage',
  metadata: { name: 'Demo' },
});

await window.pandaStage.project.open({
  projectRoot: 'D:\\Projects\\demo.pandastage',
});

await window.pandaStage.project.save({
  projectRoot: 'D:\\Projects\\demo.pandastage',
  project,
});
```

Each response is a discriminated union. Check `response.ok` before reading
`response.value`; failures provide a stable `code`, readable `message`, and
the affected `projectRoot`. Request and response objects are runtime-validated
in both Preload and Main IPC boundaries.

`project.save` is update-only. The target must already contain a readable,
supported, schema-valid `project.json`, and its project ID must equal the
incoming project's ID. A mismatch returns `PROJECT_ID_MISMATCH`; use
`project.create` for a new directory rather than trying to save into an empty
`.pandastage` directory.

Do not add filesystem access to renderer code. Add project business rules to
`ProjectService`, and keep all project-file operations in
`ProjectFileSystemService`. There must remain only one implementation of the
temporary-write, sync, close, and same-directory rename protocol.

## Verification

[Core CI](ci-routing.md) defines PR checks and the policy for known unrelated
failures. [package.json](../package.json) is the command index; choose the
smallest applicable unit, integration or real Electron check. During continuous
work use `pnpm ci:feedback`, optional native incremental `pnpm ci:types` and
`pnpm ci:lint`, and `pnpm ci:verify` for supported clean-candidate verifier
batches. `pnpm ci:full` stays the explicit full-check entry. Early feedback
and calculation caches do not represent final-candidate acceptance. Manual diagnostics
below are not additional merge gates. Save generated evidence outside the
repository or under ignored `dist/verification/`.

Renderer styles follow the cascade and [DESIGN.md](../DESIGN.md), not historical
byte checks or a fixed slice order.

Core development checks:

```powershell
pnpm typecheck
pnpm lint
pnpm test:unit
pnpm test:integration
pnpm build
```

The integration suite uses real temporary directories, including Chinese,
spaces, and emoji. Its fault injection hooks belong at the filesystem
boundary and cover failure before temporary creation, after sync, and before
the atomic replace. These hooks are for deterministic verification; production
uses the service with no injected faults.

## Autosave and recovery development

Use `EditorProjectStore` as the only dirty/revision source. Opening a formal
project starts clean at revision 0. Every in-memory edit or restore increments
the revision and marks dirty; an explicit successful formal save marks clean.
Do not create component-local dirty flags.

Use `saveCurrentProject()` for Renderer formal-save acknowledgement. It captures
the revision from the request snapshot before awaiting IPC and passes that same
revision to `EditorProjectStore.markSaved()`. A stale acknowledgement must not
replace newer memory state; a future acknowledgement must throw.

Main owns the scheduler and filesystem:

- `autosave.track` starts or refreshes the single project session after Main
  confirms the root's on-disk project ID.
- `autosave.update` supplies the latest dirty snapshot and integer revision.
- `autosave.stop` clears the project timer and waits for an in-flight write.
- clean state and already-snapshotted revisions do not write.
- repeated ticks while a write is active join that write; they never overlap.
- formal save and recovery writes must receive the same
  `ProjectOperationCoordinator`; the key is the resolved project root.
- keep formal write, recovery cleanup, and `markFormalSaved` in that shared
  critical section. Do not introduce a global save lock.

Recovery detection belongs after a successful explicit project open. A restore
loads only into `EditorProjectStore` and remains dirty. Ignore validates but
retains the file. The user-facing Save recovered project action is the only
path that commits recovered content to `project.json`.

Use `ProjectSessionController` for project changes. Prepare the new open,
temporary autosave session, and recovery candidate before stopping the old
session or changing `EditorProjectStore`. Any pre-commit failure must stop the
temporary session and leave the old store/session usable. A same-path reopen
while dirty must remain blocked. After `project.open`, compare Main's returned,
resolved root with the current root before calling `autosave.track`; this second
check is required for `.` and `..` path aliases.

Run the focused integration test with `pnpm exec vitest run --config vitest.integration.config.ts tests/integration/recovery-lifecycle.test.ts`.

## Recent projects and close-guard development

- Construct `RecentProjectsService` with
  `path.join(app.getPath('userData'), 'recent-projects.json')`; never point it
  inside a `.pandastage` directory.
- Record successful create/open/save documents. Configuration failure is
  logged but does not turn a successful project open into a failed open.
- Missing, mismatched, and invalid records must remain visible. Removal is an
  explicit IPC action.
- Recent-project listing must parse/migrate/validate `project.json` and compare
  its ID with the record. Opening a recent entry must use the dedicated Main
  request with `expectedProjectId`; do not route it through ordinary open.
- Relocation must open the selected directory and compare project IDs before
  updating the record. Do not rewrite asset paths or project JSON.
- Ordinary recent `record()` must reject a different project ID already stored
  at the same normalized path.
- Use `PathService` for new Main-process path equality and normalization logic.
- Keep the close prompt in Electron Main. Renderer does not receive filesystem
  or process access.
- Discard must stop scheduling, wait for the project recovery write, clean and
  verify recovery under the shared project-root coordinator, and only then
  allow close. A cleanup failure must keep the window open.
- Run shutdown cleanup on `will-quit`, not before the dirty close decision.

Run the focused integration test with `pnpm exec vitest run --config vitest.integration.config.ts tests/integration/day14-lifecycle.test.ts`.

## Project lifecycle diagnostic

Run the focused filesystem integration checks independently of Core CI:

```powershell
pnpm verify:project:filesystem
```

The checks use disposable Unicode, space, and emoji paths. They cover atomic
save and reopen, moved recovery snapshots and relative assets, recent-project
relocation, close cancellation, and selective recovery cleanup. Renderer
filesystem boundaries are checked by the editor surface ownership contract.

`pnpm verify:workbench` writes a fresh verification project, profile and screenshots under
`dist/verification/workbench/` (or the parent set by `PANDA_R01_ACCEPTANCE_ROOT`).
For the layout persistence sequence, run `layout`, `restore`, then `corrupt`
with `PANDA_R01_PHASE`. For each follow-up, set `PANDA_R01_PREVIOUS_RUN`
to the scratch path printed by the preceding successful run, using the same output parent.
The follow-up copies the previous run's saved layout storage and leaves that run unchanged.


- `pnpm verify:project-center` checks the actual project launcher and Main/Preload/Renderer chooser route with controlled folder results;
  the project lifecycle integration suite independently covers relocation, identity and recovery.
- `pnpm verify:docked-shots` exercises the real resource panel, normal/narrow pane, Shot
  commands and saved project. Both verifiers create disposable run folders.
- `pnpm verify:audio:preview` checks that Preview keeps showing pictures and surfaces a warning if a source is missing.
- `pnpm verify:preview-long-audio` checks two long WAV assets, bounded native decode,
  pause and cross-shot timing in formal Preview. It does not certify speaker quality or
  pressure limits on the Owner's machine. Gate A, FLA original-sample acceptance and
  remaining Owner UAT are separate.

## Secure asset import development

Keep external file paths inside Main. Renderer code may only use the frozen
`assets.choose` and `assets.importDropped` APIs; a dropped DOM `File` is
resolved to a native path only in Preload with Electron `webUtils`.

`AssetImportService` is the transaction coordinator:

- inspect extension, declared MIME, and binary media structure before copying;
- hash sources and existing project assets with streaming SHA-256;
- return explicit `imported`, `duplicate`, `rejected`, or `failed` results;
- preserve Unicode/spaces and resolve same-name conflicts without overwrite;
- copy through the asset filesystem service, then save the full validated
  project once through `ProjectService.transact`;
- register each formal target as a rollback candidate before any copied-media,
  Asset, or Project validation;
- roll back all request-owned files on internal construction/save failure and
  report exact residual paths if deletion fails.

`AssetImportFileSystemCleanupError` can only be handled at the
`copyIntoAssetsAtomically()` call site. Do not inspect for it in hash, media
inspection, or later model branches. Internal cleanup that removes both the
formal target and temporary name remains an ordinary per-file copy failure;
only non-empty residual paths are promoted to operation-level rollback
failure. Renderer must display every returned path and leave project, dirty,
and revision state untouched.

The active `AutosaveService` session is Main's revision authority. An import
must match its full project snapshot and revision before candidate inspection,
again after candidate processing, and immediately before save. A mismatch
returns `ASSET_IMPORT_STALE_REVISION` before a stale request can copy anything.
The error includes the authoritative snapshot for an explicit refresh/retry,
but Renderer must not apply it automatically over dirty edits. Tests must
start concurrent requests before the first completes; sequential calls alone
do not prove the conflict boundary.

Do not add absolute source paths to `ProjectSchema`. Stored asset paths stay
project-relative. Starting with Day 17, new imports persist their real SHA-256
and metadata refresh backfills it for older Assets; only the project-owned copy
is hashed. Day 16 imports still fabricate no audio duration: the Day 17
metadata workflow supplies `durationMs` from FFprobe.

Generate the synthetic fixtures locally with the pinned FFmpeg binary and run
the asset import integration test:

```powershell
pnpm assets:generate-day16-fixtures
pnpm exec vitest run --config vitest.integration.config.ts tests/integration/asset-import.test.ts
```

## Media metadata and thumbnail verification

Run the focused integration test with the configured FFmpeg and FFprobe:

```powershell
pnpm exec vitest run --config vitest.integration.config.ts tests/integration/asset-metadata.test.ts
```

This checks project copies after external-source deletion, real audio metadata,
thumbnail bounds and rebuilds, unwritable caches, corrupted media, and oversized
images. The 512×300 PNG remains readable after cache rebuild fails and the
project is reopened. Cache paths are not persisted in `project.json`.

### SVG thumbnail boundaries

Raster image cards use the project thumbnail cache. Character pickers route
verified Panda-generated Graphic SVG assets through the existing Canvas Image
reader and browser image decoder instead of the raster thumbnail generator.
Main checks that the file belongs to the current project and matches its
recorded hash, size, and allowed SVG content. An arbitrary SVG is not admitted
just because its filename or MIME type says SVG.

The Canvas Image session owns Blob URLs and releases them when the asset or
project changes. Keep missing/read failures separate from browser decode
failures. Use `tests/integration/graphic-svg-thumbnail.test.ts` to verify the
production path. See the [historical investigation](research/thumbnail-pipeline-v2-svg-routing.md)
for the original failure evidence, not current runtime behavior.

## Product Preview pixel comparison

For an explicit installed or development comparison, set `PANDA_STAGE_PREVIEW_DIRTY_RECTS=1` before launching Panda Stage. This selects retained local redraw only in the active, read-only formal Product Preview; the interactive Editor canvas, drafts, isolated/embedded previews and export keep their existing settings. Complex blend effects, masks, pin warp, subtitle text, pending assets and unknown paint inputs use the full draw. Remove the environment variable to return to default Preview drawing. Compare the same Project, Shot and time with the same viewport; a partial repaint is not a playback-speed claim.

## Formal export diagnostics

### Windows 硬件 H.264（按需启用）

MP4 设定明确的视频码率且使用 RGBA 流时，可在启动前设置
`PANDA_STAGE_EXPORT_H264_ENCODER=auto`（依次尝试 NVENC、QSV、AMF），也可指定
`h264_nvenc`、`h264_qsv` 或 `h264_amf`。未设置时沿用软件编码，包括原有质量预设。
只有随包 FFmpeg 能在当前设备和输出规格上实际编码并通过解码探测时才采用；
设备或编码失败时从同一冻结输入重新走软件路径，不混用失败产物。
支持性和速度取决于随包媒体工具、驱动和设备，不能从编码器名称推断。

整集性能结算使用原正式导出队列回执（GUI「复用与重做」或 Agent 队列查询）。
保留用途、冻结版本、范围、完整输出规格和成片探测；`stats.executionWork` 区分本次软件、
设备或复用已编码画面，记录硬件尝试结果和可探测的平均视频码率。阶段耗时可能重叠，
混音与封装不应相加；没有单独测得的值保持未知。FFmpeg/FFprobe 进程数按阶段边界、送编点及独立混音/音画处理/探测进行中的 25ms 间隔采样，而非全程峰值、独占进程或设备利用率。
同一时间存在并行阶段时，采样包含媒体工具其他工作；没有采样的阶段不计零。
绘制压力保留本次成功路径的待写入队列峰值及主进程内存起点、终点、采样峰值，
复用整条画轨时未进入绘制路径则不产生该项测量。未独立混音而直接混音封装时同一时段无法拆分；
前台等待、占用、恢复准备只涵盖绘制中完整让渡并恢复的次数，并不是用户输入到显示的延迟。

比较时在同一 Windows 主机、同一保存版本和冻结范围、同用途、同画幅/帧率/明确码率及音频配置，
分别关闭与开启设备试编码，用独立输出位置和相同冷缓存条件。再在同一来源的保留缓存上做
可控局部修改，核对重绘/送编/复用帧和已验证片段及依赖，不把热缓存优势算成设备优势。
用整集时间、解码帧数、音画同步/质量、原速观察及前台让渡共同核对；设备不可用、质量不满足
或净收益未证明时，保留默认软件路径，不据短片试编码结果宣称整集加速。后台缓存生成不发布成片。


### 目标尺寸直接绘制的实机对照

设置 `PANDA_STAGE_EXPORT_DIRECT_TARGET=1` 可让支持的静态相机纯位图镜头在正式导出时直接绘制到目标画布。作者坐标、fit/crop 和画幅边界保持；字幕、遮罩、复杂 Graphic、隔离图层及不确定裁剪继续走原作者画布。这个开关默认关闭，现行重采样和缓存策略不变。对照模式不复用历史栅格，避免把旧采样路径混入结果；开启 `PANDA_STAGE_EXPORT_FRAME_TIMING=1` 时记录实际画布尺寸和 raster mode。先在同机同规格比较画面、透明边缘和耗时，再决定默认启用范围。

## Focused desktop verification

Single checks can build and run independently: `pnpm verify:fla:stroke`,
`pnpm verify:fla:inspection-lifecycle`, `pnpm verify:fla:workbench`,
`pnpm verify:preview:controls`, or `pnpm verify:recovery:restore`.

When running a batch against the same checkout and build settings, build once.
For example, these recovery checks start separate Electron sessions and use
separate disposable projects and profiles. Set `PANDA_R06_ACCEPTANCE_ROOT` to
a scratch directory if not using the default Windows acceptance root.

```powershell
pnpm build
pnpm exec electron scripts/verify-recovery.cjs restore
pnpm exec electron scripts/verify-recovery.cjs ignore
pnpm exec electron scripts/verify-recovery.cjs error
```

For a synthetic FLA import check against that same build, run
`pnpm exec electron scripts/verify-fla-unified-import.cjs --acceptance-root <scratch-directory>`.
It opens the production import menu and covers bitmaps, single snapshots and
frame sequences, including reuse and stale-preview rejection. It also checks
that both generated sources are unchanged. This is not the external
compatibility corpus or the installed Windows creator acceptance.

## FLA parser compatibility

Before changing the parser pin or runtime, run the real-sample compatibility verifier with the original, authorized 158-bitmap FLA fixture (156 placements, 2 library-only images). The fixture is external to Git. Its identity is pinned by SHA-256 in the [corpus manifest](research/fla-corpus-manifest.json) as `fla-84682edcd49b8fcc`. On Windows PowerShell:

```powershell
$env:PANDA_STAGE_FLA_ACCEPTANCE_SOURCE = 'D:\path\to\the-158-bitmap-sample.fla'
pnpm verify:fla-compatibility
```

The verifier uses real Electron and the built parser/import APIs. It cancels an isolated inspection without writing, verifies all decoded bitmap identities, checks JPEG-origin and transparent data, imports all 158 in one saved revision, then ends the session and reopens the Project to check assets and thumbnails. The FLA is read-only. Each run writes its receipt and disposable Project under a fresh directory in ignored `dist/verification/fla-compatibility`; set `PANDA_STAGE_FLA_ACCEPTANCE_ROOT` to an authorized external directory if needed.

Run the current `pnpm verify:fla:snapshot-workbench`, `pnpm verify:fla:sequence-range`, and `pnpm verify:fla:workbench` checks for the unified workbench, sequence range, and Creator flows. The old raster review scripts are historical; do not restore obsolete controls. For transaction failure injection and journal recovery use `tests/unit/fla-asset-commit.test.ts` and `tests/unit/fla-import-recovery.test.ts`. If the external sample or Windows is unavailable, record that evidence as pending. The snapshot and sequence verifiers use generated fixtures by default and identify them in their receipts. For a generated Creator fixture, append `--synthetic-smoke` to `pnpm verify:fla:workbench`. These receipts do not satisfy original-sample or Owner UAT verification.

### Edge 单句独立工具开发核对（非预装能力）

`node scripts/edge-tts-single-line.cjs plan` 从 UTF-8 标准输入读取一条 JSON，
仅输出服务、音色、带单位的调整量、字符数与本次批准指纹，不调用服务。人工核对原输入
只有获准外发的测试台词，再以同一份输入调用 `run --package-root <已独立安装的绝对包目录>
--output <尚不存在的绝对 MP3 路径> --approve <plan 返回的 approval>`。JSON 字段为
`text`、`voiceId`、`ratePercent`、`pitchHz`、`volumePercent`（后面三项是 Edge
原生调整量，不是项目归一化音高或后期播放速度）。台词不放进命令参数、输出或诊断；
拒绝或指纹不一致时不启动子进程。不自动安装、搜索 PATH、切换服务、外发相邻台词或改动工程。
生成文件仅为待试听候选，人工通过正式素材导入与对白绑定使用，不意味着已通过解码验收。
合成期间若输出目录身份变更则拒绝发布；`cleanupPending` 表示保留未确认的临时内容，
不递归删除或追踪被移动的目录。

只选择自行核实并信任的本机安装；包信息与路径核对不等于源码完整性认证。
工具边界依据 [上游 1.9.2 CLI 合同](https://github.com/andresayac/edge-tts/blob/main/src/commands/SynthesizeCommand.ts)
的 stdin 与 MP3 文件接口。当前 probe 不分发 GPL-3.0-only 的 @andresaya/edge-tts 包，
不等于许可审核、在线服务使用条件、实际 Windows 首启/联网合成、真实音色可用性或离线重开均已确认。
