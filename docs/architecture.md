# Panda Stage 架构说明

## 进程边界

- **Renderer**：`EditorShell` 拥有项目会话生命周期，`EditorWorkbench` / Dockview 管理布局。本地进行中的编辑、dirty、revision 归 `EditorProjectStore`，脚本与可见编辑器经同一事务提交给 Main；选择、草稿与播放属于会话状态。有效编辑走正式领域服务及编辑事务；撤销和重做由 `HistoryStore` 管理，不写入工程文件。
- **Main**：项目和素材文件、保存与恢复、外部进程、导出输入和输出事务。Renderer 通过受信窗口和 [IPC 合同](ipc.md) 请求这些能力；Preload 仅暴露白名单，不给 Renderer Node.js 文件或进程访问。
- **隐藏导出 Renderer**：接收已冻结的项目、媒体和按帧请求；复用领域求值和共享舞台，根据镜头内时间渲染画面及字幕，回传 PNG 字节，不直接写盘。

## 正式工程数据与兼容

[`ProjectSchema`](../src/domain/models/project.ts) 是正式数据契约。版本、受支持读取的历史版本、画布规格和项目帧率以 [domain 常量](../src/domain/constants.ts) 为准。项目时间用整数毫秒；跨镜头、动作与 Graphic 内部时间按各自正式时间域转换。素材和对象引用集中校验；音频片段必须引用有效音频，并满足 `offsetMs + (endMs - startMs) <= durationMs`，不能超读来源。编辑、预览和导出使用同源的正式求值；动作预设不是第二套数据或求值路径。

[`migrateProject()`](../src/domain/migrations/index.ts) 验证版本，在内存中迁移仍受支持的项目，再校验当前格式；打开不改写原文件。过早、缺失或未来版本明确拒绝，不静默丢字段。示例工程 [project-v1.example.json](../demo-project/project-v1.example.json) 随正式 schema 更新；文件名不是版本依据。

### 图层求值与交互

`Layer.x/y` 表示图层视觉中心，水平翻转使用显式 `flipX`，不改写中心补偿。正式舞台和导出共用渲染与镜像语义；背景使用 Cover，不受普通图层变换影响。持久化的层序由 `zIndex` 表达；背景固定为底层，选择及 Transformer 叠层不是工程层序，也不进入正式输出。持久修改通过正式领域和编辑事务；视口平移、缩放、选框与拖动预览不直接写入 Project。参见 [DESIGN.md](../DESIGN.md) 的图层、画布和时间轴设计。

## 正式导出：快照、帧调度与文件提交

[`ExportPreparationService`](../src/main/services/ExportPreparationService.ts) 负责预检、目标与快照确认；[`ExportService`](../src/main/services/ExportService.ts) 管理任务、隐藏窗口、帧调度及媒体处理。按输出设置的帧率从项目时间确定各帧所在镜头和镜头内时间，不把项目逻辑帧率当成所有成片的唯一设置。逐帧请求与响应校验 Job、序号、时间、镜头和尺寸；迟到或错配响应不会被新任务认领。PNG 写盘队列有界；不会累积整段帧序列在内存中。

视频输出以独立 Job 目录及目标同目录暂存文件隔离工作数据。音画按正式快照编码、混合并用 FFprobe 校验；提交前再次检查目标，当前正式视频导出对新目标使用排他提交，不覆盖在渲染途中出现的文件。导出整个 Job 共用取消信号；取消、失败先让在途操作收敛，再清理本 Job 资源并释放隐藏窗口。进入提交后不能取消。关闭任务界面不等于取消；重试仍按正式快照和目标合同执行。PNG 序列、精灵图和其他输出使用各自正式路径，不套用视频文件的提交方式。工具路径、媒体进程与许可证见 [FFmpeg / FFprobe](ffmpeg.md)，支持范围见 [导出支持矩阵](export-support-matrix.md)。

## Project directory lifecycle

Formal projects are directories whose names end in `.pandastage`. A new project
contains `project.json` plus the `assets/`, `cache/`, `exports/`, and `recovery/`
directories. Creation rejects an existing target directory; it never merges
with or overwrites an existing directory.

Only Electron Main may read or write project files:

```text
Renderer
  -> frozen Preload project.create/open/save allowlist
  -> strict Zod request/response contracts
  -> trusted-window IPC handlers
  -> ProjectService (create/open/migrate/validate/save workflow)
  -> ProjectFileSystemService (the single atomic-write implementation)
  -> .pandastage/project.json
```

Opening is read-only. `ProjectService` reads `project.json`, parses JSON,
detects the schema version, migrates supported legacy data in memory, and
validates the current Project model before returning it. Invalid JSON, invalid
models, and unsupported future versions do not modify the source file.

Saving first opens and validates the existing on-disk project through the same
version detection and migration path. It rejects missing, corrupt, invalid, or
future-version targets, then compares the on-disk project ID with the incoming
project ID. Only an identity match may continue. The service then validates the
complete incoming formal model before any write. The filesystem service
creates a unique temporary file in the project directory, writes the
complete serialized JSON, flushes it with `FileHandle.sync()`, closes the
handle, and then replaces `project.json` with a same-directory `rename`.
Every failure path closes the handle and removes the temporary file. Because
the old target is not touched before the final rename, failures before the
commit point preserve its bytes and SHA-256 hash. The Windows integration test
also verifies that Node's same-directory rename replaces an existing file on
the supported platform.

Persisted asset paths are project-relative and are enforced by
`ProjectSchema`; drive-rooted, slash-rooted, and `..` traversal paths are
rejected.
## Autosave and crash recovery

Autosave is a recovery mechanism, not a replacement for formal save.
`AutosaveService` runs in Electron Main and owns one 30-second interval per
tracked project root. Renderer sends a runtime-validated snapshot containing
the formal project, the central editor `dirty` state, and an integer revision.
Main retains the acknowledged snapshot, revision, dirty state, saved baseline and
adjacent shot history for the pinned open instance. On renderer crash the trusted
replacement can reconnect through autosave.track. History transfers only validated
data within the existing compact history budget; missing deltas or unsupported
commands truncate history, never the current snapshot. Unacknowledged edits and
view gestures are not recoverable through this channel.
Clean snapshots never write. A dirty revision is written once; later timer
ticks skip it until a newer revision arrives.

```text
EditorProjectStore (single editing client)
  -> frozen Preload autosave.track/update/updateShots/stop
  -> trusted-window IPC + on-disk project-ID validation
  -> AutosaveService (one timer and one in-flight write per project root)
  -> RecoveryService (schema, detection, restore/ignore, retention)
  -> RecoveryFileSystemService
  -> recovery/<project-id>.<saved-at-ms>.recovery.json
```

The first session recovery, a large change, or a file system without the
required hardlink support still writes a complete v1 Project envelope using the
existing atomic writer. For an eligible same-catalog edit, a v2 receipt stores
replacement Shots or a single appended Shot and the update timestamp. A lone
full Shot at the checkpoint length denotes an append. Earlier v2 readers
support only replacements, so restore and formally save before downgrading.
The receipt has its own UUID-named sibling
hardlink to a complete synced v1 checkpoint, authenticated by its digest.
Restore validates and reconstructs the Project through the formal migration and
schema. It needs that pair, not previous receipts or current `project.json`.
Keep both files when copying unresolved recovery work. Older app releases do
not understand v2 receipts; recover and formally save in a compatible version
before downgrading.

The synced v2 receipt is made visible only after the companion is ready. A
failed publish keeps the older owned candidate. Once a new candidate is visible,
rotation removes the superseded session-owned manifest, then its exact companion.
Interrupted cleanup retries known companions in-process. An abrupt process loss
can leave an invisible, unowned companion; recovery detection ignores it and
does not guess whether another process is still writing it. Formal
`project.json` saves still use the original self-contained atomic replacement.

Detection runs immediately after an explicit project open, including an
identity-checked recent-project open; automatic startup reopening remains out
of scope. Candidates must have a matching project ID, pass the recovery and
project schemas, and have a timestamp newer than `project.json` mtime. Corrupt,
mismatched, and old files are not offered.

Restore validates the selected path inside the project's `recovery/` directory
and returns the project to Renderer memory. `EditorProjectStore.restore()` marks
it dirty; neither restore nor ignore writes or deletes `project.json`. Ignore
retains the evidence file. Only an explicit formal `project.save` replaces
`project.json`; after that commit, same-project recovery files are cleaned.

Formal save and recovery writes share a per-project-root operation coordinator.
The coordinator waits for an in-flight recovery write before replacing
`project.json`, then keeps recovery cleanup and autosave session reconciliation
inside the same critical section. It does not serialize unrelated project
roots. A failed formal write never runs cleanup or marks the live session clean.
When an ordinary Save exactly matches an acknowledged autosave snapshot,
the same formal save channel sends its Project ID, open instance, revision and
acknowledgement token instead of sending the full Project again. Main borrows
its validated snapshot and verifies the proof again at the atomic replace
boundary. It can reuse unchanged Shot/catalog JSON fragments while still writing
the same complete formatted `project.json`. The full-snapshot request remains
valid; a stale proof is rejected rather than replayed after an uncertain write.
Renderer save acknowledgement is revision-aware as well. The save workflow
captures the request revision before awaiting Main. A matching response may
refresh the saved project and mark the store clean; a response older than the
current editor revision leaves the newer in-memory project dirty, while a
response from a future revision is rejected as an invalid state.

Project switching is a Renderer-owned transaction:

1. Open and validate the requested project without changing the editor store.
2. Start its temporary autosave session and detect recovery.
3. Stop the old session.
4. Commit the prepared project, tracked root, and candidate together.

Failures before commit remove the temporary session and preserve or re-track
the old session. Reopening the current dirty path is rejected explicitly, so it
cannot duplicate a timer or discard unsaved state. The controller performs this
same-project check both before open for simple string aliases and after open
using Main's resolved `projectRoot`. Therefore `.` and `..` aliases cannot
reach temporary tracking or rollback logic for the already-open project.

Switching projects, Renderer unmount, and application quit release timers.
Periodic write errors are sent through the read-only `autosave:error` event.
Renderer never receives filesystem or Node.js access.

## Recent projects, close guard, and relocation

Recent projects are application configuration, not project data.
`RecentProjectsService` writes a strict, versioned `recent-projects.json`
under Electron's `app.getPath('userData')`. The write is atomic and retains up
to 12 de-duplicated entries. Listing reads and parses each `project.json`,
runs migration and `ProjectSchema` validation, and compares the actual project
ID with the stored ID. Entries are reported as `available`, `missing`,
`mismatched`, or `invalid`; non-available entries remain persisted until the
user explicitly removes or relocates them.

`PathService` is the Main-process normalization boundary for project
paths. On Windows it resolves slash direction, trailing separators, `.`/`..`,
drive-letter case, and UNC comparison keys. Relocation opens and validates the
user-selected directory before replacing a non-available record, and requires
the project ID to match. Opening an available recent entry uses a dedicated
Main IPC request containing `projectRoot` and `expectedProjectId`; Main repeats
the identity check after opening to close the list-to-click TOCTOU window. A
mismatch does not update the editor store, autosave session, or recent record.
Ordinary `record()` also refuses to replace a different project ID at the same
normalized path. None of these operations rewrites the project document, so
asset paths remain project-relative.

```text
app userData/recent-projects.json
  -> RecentProjectsService (strict config, atomic write, de-duplication)
  -> recent-projects IPC (list, identity-checked open, remove, relocation)
  -> RecentProjectsPanel
  -> ProjectSessionController (open/track/detect transaction)
```

Dirty close protection reads the latest cloned snapshot from
`AutosaveService`. `UnsavedCloseController` owns the save/discard/cancel
decision and joins repeated requests. `UnsavedCloseGuard` prevents both window
close and application quit until the controller returns `allow-close`.
Discard is a project operation rather than an immediate close: it stops new
autosave scheduling, waits for an in-flight write, then removes and verifies
same-project recovery inside the shared project-root coordinator. Cleanup
failure returns `discard-failed`, reports an actionable error, rearms autosave,
and keeps the window open. Successful discard leaves the formal
`project.json` unchanged and permits no late recovery write.
Successful save uses the existing project-root coordinator; cancel and save
failure keep the window open. Shutdown cleanup runs at `will-quit`, after the
guard has approved exit, so it cannot erase the dirty snapshot before the
decision.

## Secure asset import

Local media import is a Main-process transaction. Renderer can request the
native picker or pass dropped `File` objects to the frozen Preload bridge;
Preload converts those objects to controlled source candidates with Electron
`webUtils`. Renderer never receives Node.js or filesystem access.

```text
AssetImportPanel
  -> frozen Preload assets.choose/importDropped
  -> strict Zod request/response contracts
  -> trusted-window IPC
  -> AssetImportService
     ├─ MediaInspectionService (extension + declared MIME + binary structure)
     ├─ HashService (streaming SHA-256)
     ├─ AssetImportFileSystemService (sync + exclusive atomic placement)
     └─ ProjectService transaction (validated atomic project save)
  -> <project>.pandastage/assets/
```

PNG and JPEG validation checks their binary signatures and image dimensions.
WAV validation parses RIFF/WAVE chunks; MP3 validation accepts a valid ID3
prefix followed by an MPEG audio frame or a direct valid MPEG frame. Declared
MIME, extension, and detected media type must agree. This is deliberately
implemented without a new sniffing dependency or license obligation.

SHA-256 is fixed as the content identity algorithm and is computed with
streams. Existing project assets are hashed from their project-relative paths;
matching content returns `duplicate` and creates neither a file nor a model
entry. Video deduplication also requires the recorded digest to match disk and
the same full clip or selected reference range. Missing copies are not duplicates.
A same-name, different-content file keeps its original name when free,
otherwise receives `-<first 8 SHA-256 hex>` before its extension, with a
numeric suffix only for the remaining collision case. Unicode and spaces are
preserved while control characters and Windows-unsafe filename characters are
replaced.

Each copy is streamed to a unique temporary file in `assets/`, flushed, then
committed without overwrite through an exclusive same-volume hard link.
The formal target is registered as a rollback candidate immediately after the
copy call returns, before copied-media validation, hashing, Asset construction,
or Project construction. The complete model is saved once through the existing
project-root operation coordinator. Any pre-commit internal failure rolls back
every file already committed by that request; expected per-file validation or
copy failures may coexist with successfully imported files, but every success
must have both a file and Asset record. Rollback failure becomes
`ASSET_IMPORT_ROLLBACK_FAILED` and includes the exact residual paths instead of
claiming that the directory is clean. Persisted paths remain relative
`assets/...` paths.

The atomic copy service also owns failures inside its link/temporary cleanup
window. If removing the temporary hard-link name fails after the formal target
was created, it attempts to remove both names. Complete cleanup propagates as
an ordinary copy failure. Incomplete cleanup throws
`AssetImportFileSystemCleanupError`; `AssetImportService` recognizes that error
at the `copyIntoAssetsAtomically()` boundary and promotes it to
`ASSET_IMPORT_ROLLBACK_FAILED` without rewriting `residualPaths`. Renderer
shows those paths as manual-cleanup instructions and does not touch the editor
store.

Main owns the import revision check through the active `AutosaveService`
session. Before reading a candidate, `AssetImportService` requires the request
project ID, full project snapshot, and `baseRevision` to match Main's current
snapshot. It builds hashes, occupied names, and the next project from that
authoritative snapshot rather than Renderer request data. The check runs again
before project construction and immediately before save, so an editor change
during a long import rolls back copied files and returns
`ASSET_IMPORT_STALE_REVISION` with the current project and revision. A stale
response is informational and never mutates `EditorProjectStore`.

Asset display names and disk file names have separate stable limits. Display
names are NFC-normalized and safely truncated to the `NameSchema` limit of 200
UTF-16 code units. Disk stems preserve Unicode and spaces, replace unsafe
characters, avoid Windows device names, and are safely limited to 120 code
units before extension and conflict suffixes.

An audio asset can be stored before its duration is known; it cannot be
referenced by an `AudioClip` until trusted duration metadata is available. The
centralized reference validator enforces that boundary.

## Asset metadata and thumbnail cache

Asset metadata is refreshed only in Electron Main. The allowlisted
`asset-metadata:refresh` IPC request contains a project root and Asset UUID;
Preload validates both request and response with Zod, while Renderer receives
no file-system or process capability.

`AssetMetadataService` opens the current on-disk project inside the shared
project-operation coordinator, resolves only project-relative files below
`assets/`, computes the real SHA-256, and atomically saves trusted metadata:

- image Assets receive decoded-header `width`/`height`, `sha256`, and a
  structured ready/error metadata state;
- audio Assets receive an integer `durationMs` from real FFprobe output,
  `sha256`, and the same structured state;
- corrupt or unreadable media records a localized, asset-specific error
  state. The project remains schema-valid and reopenable.

`ThumbnailService` delegates image decoding to the already packaged FFmpeg
sidecar, so the Main event loop does not synchronously decode full images.
The maximum thumbnail edge is 256 px. FFmpeg's default autorotation remains
enabled, the scaling filter preserves aspect ratio, and PNG output uses RGBA
so source alpha is retained. Persisted image dimensions describe the encoded
raster header; the generated thumbnail applies display orientation.

`CacheService` writes thumbnails atomically below
`cache/asset-thumbnails/`. A cache name is
`v1-max256-<asset-sha256>.png`, binding content identity, thumbnail schema,
and size policy. A changed hash selects a new entry; deleting the whole cache
or one entry causes lazy rebuild. Thumbnail paths never enter `project.json`.
Missing, corrupt, or unwritable cache data is therefore not an open-project
dependency.

Images above 40,000,000 encoded pixels are not handed to FFmpeg. Their
dimensions and hash remain available with an `ASSET_IMAGE_TOO_LARGE`
warning, and no thumbnail is produced. This preflight protects against
unbounded decode work.

## FLA/XFL parser boundary

Main owns the intentional source read, archive preflight and import commit.
Parser and render windows are hidden and sandboxed with context isolation,
no Node integration or arbitrary filesystem/network access, and no navigation
or popups. Send bounded bytes over validated IPC; adapt upstream parser
objects before they leave the parser boundary. Review is read-only; only
explicit commit under the current session/project may write formal assets.
Keep watchdogs, cancellation, source identity and revision checks. A crash,
timeout or unsupported input cannot partially write Project data.
ActionScript is never executed.

Current budgets and supported archive forms are defined by the shared FLA
contract and Main preflight, not by historical receipts. Any parser/ZIP
tolerance change needs a focused security review and regression tests for
ambiguous archives, traversal, XML references and resource limits; no
filename or sample exceptions.

Keep the vendored parser and its parser-only dependencies bounded and pinned.
Parser and parser-runtime updates are explicit and reviewable: use a concrete
upstream commit and exact runtime dependency versions, never a floating URL,
range, automatic update, or unreviewed lockfile refresh. Review the complete
parser-core diff against the previous pin and record the reasons and exact
diff for local modifications. Run the real-sample compatibility verifier
(`pnpm verify:fla-compatibility`; see the [sample and verification instructions](development.md#fla-parser-compatibility)), including all 158 bitmap identities and
representative PNG, JPEG-origin and alpha evidence. Refresh the parser-only
dependency inventory and vulnerability audit, and update the
[packaged notice](../resources/licenses/FLA-PARSER-NOTICE.txt) when package
identity, provenance or licensing changes. Do not adopt the upstream viewer,
player, exporter or application shell as part of a parser update.

The packaged notice owns the parser pin, attribution and explicit #250
residual-risk decision. It is separate from the [third-party notices'
playback evaluator provenance](THIRD_PARTY_NOTICES.md#lifeartfla-viewer).
The parser closure does not establish the product's support limits:
the current Main, parser and formal import contracts define supported content
and failure handling, not the original V1 raster-only release policy.
