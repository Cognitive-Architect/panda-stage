# 桌面自动化

打开要编辑的项目，在 **工具 → 桌面自动化** 中复制读取命令。命令使用本机的 Node.js 和当前窗口的会话文件。安装版自带 `panda-live.cjs`，源码工作区也可用 `pnpm automation:cli` 调用同一入口。

## 不打开工程也能查会话和命令

`node $PandaCli sessions` 在本机应用数据目录查找仍在线的 Panda Stage 会话，不显示凭据。只有一个在线会话时自动使用；有多个时用 `--session <id>` 选定，或继续用旧版 `--session-file <路径>`。若应用使用了自定义数据目录，在命令前指定 `--session-dir <目录>`。

`node $PandaCli capabilities` 列出当前版本注册的命令及其类型；`node $PandaCli help dialogue.update` 返回该命令的 JSON Schema。结果包含已注册命令的当前可用性、受限原因或未知状态；示例不含凭据。能查询命令不表示已打开工程，也不保证每个对象、时间点或工作模式都允许执行；正式校验仍在应用内。除行内 JSON 和 stdin（`-`）外，参数可以通过 `--params-file <UTF-8 JSON 文件>` 提供。当前脚本仍需要 Node.js。

## 工程、查询和人工接管

- `query` 的 `target: {kind: "project"}` 返回简要工程和当前会话；无工程时返回 `project: null` 与会话 ID。其他 target 按镜头、素材、角色、图层或指定对象查询。列表可传 `offset / limit / search`；重名结果不会自动合并。对象可传 `timeMs` 读取按镜头局部毫秒计算的正式姿态，原始属性单独返回，不切换 GUI 镜头或选区。需要同步桌面视图时显式调用 `navigate`，传 `session / shotId`，可选 `layerId / timeMs`。
- `project.create / open / close` 使用本地绝对路径及正式会话。传 `sessionId`，以及 `expected: null`（无工程）或 `expected: {projectId, instanceId, revision}`（当前工程）。默认拒绝带未保存修改的切换或关闭；确实要处理时显式指定 `onDirty: "save"` 或 `"discard"`。创建返回实际工程路径；若已建成但未能打开，结果仍是 `ok: false`，但带有 `partial: {kind: "project.create", created: true, opened: false, createdRoot}`。先重新查询当前工程，再用 `project.open` 打开该路径，不要再建一次。
- `redo` 要求当前 `session` 与 `expectedRevision`，与界面共用重做历史。工具抽屉的「暂停自动化」会拒绝未开始的排队操作并仍允许查询；恢复后先重新读取状态，不会重新执行已拒绝的请求。

## 导入本地文件和查询细节

- `asset.import` 传当前 `session / expectedRevision`，以及本地绝对路径数组 `paths`。复用桌面图片/声音导入（PNG、JPG、MP3、WAV），返回每项的 `status / assetId / code / message`。同一文件复用原素材 ID；混合成功时保留成功项，但 CLI 退出码为 1。导入返回 `savedRevision`，`editorSynced: false` 时先核对已保存结果，不要重试复制。本地普通图片/音频不接受 FLA 或工程目录；这些使用下面的专用入口。
- `query` 也支持 `dialogues`、`audio-clips`、`timeline-events`、`layer-tracks`，接收指定镜头和适用的分页/局部时间筛选。按 `assetId` 或 `characterId` 查询安全摘要，详细角色结构可分段分页读取。

## 用已有素材搭建镜头

- `character.create` 用已有项目图片 `assetId` 和 `title` 创建整图角色，返回角色和默认表情 ID。`character.bone.create` 对已有分件骨骼角色按 `characterId` 创建骨骼，`bone` 中显式指定父骨骼（根为 null）；两者共享原有领域校验、会话版本与撤销历史。

- `shot.from-template` 从工程已有模板建镜头；`shot.edit` 支持时长、顺序、复制（完整或只复制结构）。
- `layer.place` 传正式 `shotId`，用 `source.kind` 选择已有图片、角色、动画或控制层。图片可以在同次提交中设为背景；动画需传镜头局部 `startTimeMs`。角色可指定已存在的表情。成功返回正式镜头、图层 ID，不跳转当前视图。
- `layer.edit` 提供重命名、锁定、调整层序、安全删除；删除需要明确 `timeMs` 以计算依附物的有效位置，受保护的背景或锁定层不能直接删。以上写入需要当前 `session` 和 `expectedRevision`。`layer.edit` 的 `edit: {kind: "transform", scope: "base", mode: "relative", transform: {x: 30}}` 在原有坐标基础上加 30 像素。也可用 `absolute` 指定基值；旋转用度、缩放用倍率、透明度用 0–1，不把现有关键帧改成基础值。

## 跨工程、FLA、Graphic 与关键帧

- 跨工程：`resource.source` 用 `sourceRoot` 选择本地工程，返回只读候选和 `sourceToken`；用 `resource.preview` 查看依赖和预计结果，再用 `resource.apply` 正式提交选定 `resources: [{kind, id}]`。三者都传当前 `session / expectedRevision`。提交后从 `continuation` 取新令牌，用当前 revision 才能继续同源导入；旧令牌不会重新生效。 若失败回执含 `recovery`，按 `reason` 核对回滚或提交结果，保留 `residualPaths` 列出的文件供检查；`outcomeUnknown: true` 时先核对目标工程，不能视为未执行或直接重试。
- FLA：`fla.inspect.start` 传本地 `.fla` 绝对路径 `sourcePath`，立即返回 `jobId`。`fla.inspect.status` 按 `offset / limit` 返回位图与音频目录、结构摘要和诊断，不输出原始媒体字节；`fla.inspect.cancel` 可取消仍运行的检查。位图用 `fla.raster.import`，把检查回执中的 `sessionId` 填入 `inspectionSessionId`，附 `sourceLabel / sourceSha256 / mediaIds` 和目标工程的 `session / expectedRevision`。只承诺已接线的位图路线；音频候选可见不代表 CLI 已支持导入，Graphic/逐帧/分件路线也未在此开放。
- Graphic：`query` 的 `graphics` 和 `graphic-nodes` 返回已有定义与节点路径。用 `graphic.create` 从指定镜头里已有 Graphic 实例的真实节点提取原生定义，`layer.place` 可放置新定义。`graphic.edit` 明确 `scope: "definition"` 后才编辑共享节点或内帧；只想改某个实例时先 `graphic.instance.detach`，再用它返回的定义 ID。
- 表演：`layer.keyframe` 使用 `edit` 参数对指定镜头/图层的根轨道使用正式帧格，支持写入、移动、复制、删除和原生缓动/Bézier；写入量是轨道相对变换，不是世界坐标。`camera.edit` 支持相机模式、自动构图设置、手动相机键和正式帧求值。`audio.place` 用已有音频放置 BGM/SFX，`audio.edit` 移动、裁切、调音量，受对白绑定保护。`dialogue.create` 添加正式旁白或角色台词，不自动附加音频。
- 保存检查点：`project.save` 使用 `sessionId` 与 `expected: {projectId, instanceId, revision}`。脏工程走现有正式保存；干净工程返回 `status: "clean"`，不重复写，不关闭或切换工程。

## 读取、改台词、撤销

在 PowerShell 中，把工具面板命令里的两个路径分别填入 `$PandaCli` 和 `$PandaSessionFile`。先打开一段有台词的镜头。

```powershell
$PandaCli = '复制命令中的 panda-live.cjs 路径'
$PandaSessionFile = '复制命令中的会话 JSON 路径'
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)

$read = node $PandaCli --session-file $PandaSessionFile state | ConvertFrom-Json
if (!$read.ok -or !$read.data.shot.dialogues.Count) { throw '请打开一个有台词的镜头' }
$session = $read.data.session
$revision = $read.data.project.revision
$shotId = $read.data.shot.id
$lineId = $read.data.shot.dialogues[0].id

$edited = @{ session = $session; expectedRevision = $revision; shotId = $shotId; dialogueId = $lineId; text = '修改后的台词' } |
  ConvertTo-Json -Depth 8 -Compress |
  node $PandaCli --session-file $PandaSessionFile dialogue.update - | ConvertFrom-Json
if (!$edited.ok) { throw $edited.message }

@{ session = $session; expectedRevision = $edited.data.revision } |
  ConvertTo-Json -Depth 8 -Compress |
  node $PandaCli --session-file $PandaSessionFile undo -
```

`state` 返回工程版本、当前镜头、播放头、选区、目标 ID 和可用预设。修改会立即显示在桌面窗口中，并进入当前工程的撤销历史。要保留修改，可在桌面应用中正常保存工程。

## 应用预设或配方

从 `state` 的 `shot.layers` 和 `presets` 选择目标。用 `preset.apply` 写动作时可以提交 `parameters`，如 `startMs` 和 `durationMs`。

```powershell
# 先在桌面选一个可编辑的非背景图层，再重新读取状态
$read = node $PandaCli --session-file $PandaSessionFile state | ConvertFrom-Json
@{
  session = $read.data.session
  shotId = $read.data.shot.id
  layerId = $read.data.selection.layerId
  presetId = 'fade-in'
  parameters = @{ startMs = $read.data.shot.playheadMs; durationMs = 250 }
} | ConvertTo-Json -Depth 8 -Compress | node $PandaCli --session-file $PandaSessionFile preset.apply -
```

`recipe.preview` 和 `recipe.apply` 使用同一组参数 `session`、`shotId`、`layerId`、`recipeId`、`startMs` 和 `bindings`。从 `state.recipes` 取得配方和步骤 ID，从目标图层的 `characterId` 找到 `state.characters` 中的目标表情或动作 ID。`bindings` 以步骤 ID 为键，以对应目标 ID 为值，`null` 表示跳过该步骤。没有需重绑定的步骤时可传空对象。`recipe.preview` 在桌面打开现有预览，`recipe.apply` 写入一次历史记录。

## 会话和批量结果

- 编辑命令需要传入 `state` 返回的 `session`。切换、关闭或重开工程后，重新读取 `state`。旧会话的排队编辑会返回 `STALE_SESSION`。
- 新写入建议携带最新的 `expectedRevision`。`dialogue.update/anchor/timing`、`preset.apply`、`recipe.apply`、`undo`、`batch`、`sequence` 均接受该字段；旧 v1 请求不传仍保持原行为。版本不一致返回 `REVISION_CONFLICT`，请重新读取后再决定是否重试。批次和序列在入口核对版本，不要求为每一步猜测后续版本。
- 编辑会等活动拖动结束，再检查工程和目标。等待超过命令期限会返回 `TIMEOUT`。
- `batch` 接收 `session` 和 `operations`。每项带 `name` 及该编辑的参数，整组使用一次提交和撤销。某一步失败时返回失败步骤，项目保持批次开始前的状态。
- `shot.create`（`title / durationMs`）和 `shot.rename`（`shotId / title`）独立执行或放入原子批次，需传 `expectedRevision`。批次内给创建项添加 `as: "next"`，后续重命名可以传 `shotId: {ref: "next"}`。结果的 `references` 返回正式 ID；临时名只在这一批有效。
- `sequence` 也接收 `session` 和 `operations`，每项独立执行并按顺序返回结果，支持把 `undo` 作为一步。已经成功的编辑仍记录在对应历史中。
- `script.plan` 与 `script.apply` 共用与界面一致的多镜头剧本/表演规划与提交服务。输入 `session`、`script`（含 `镜头`、`背景`、`出场`、`站位`、`对白`、`表演` 块），可选 `audioByOrdinal`、`dialogueDurationByOrdinal`、`speechPace`、`scene`（按镜头序号覆盖包含、背景及角色/道具匹配）、`excludedDirectiveIds`、`extendShotForPerformance`，以及 `script.apply` 的 `allowPartialConfirm`（默认 `false`，存在行级问题时拒绝提交而不修改工程）。`script.plan` 返回只读行级预览和 `planToken`，可把它和原 `script` 交给 `script.apply` 确认这一版（会话或修订变化后重新规划）。未传 token 时先规划再应用。一次成功提交进入一次撤销历史。
- 空工程可在 `出场` 指定角色（默认分件替身，`李四[整图]` 选轻量替身）；仅在对白里出现的人名不会新建角色。可直接使用背景 `排练室`、`草地`、`夜色` 和道具 `圆凳`、`方箱`。正式预览不写文件；确认时只保存有效镜头用到的内置素材。
- 调用返回一行 JSON。`changed`、`revision` 和 `dirty` 反映当前桌面工程状态，`undo` 返回实际撤销的标签。会话凭据文件位于本机应用数据目录，由当前窗口的工具面板提供调用路径。

## 角色兼容换源

`character.appearance.plan` / `character.appearance.apply` 使用角色库「兼容换源」的同一正式计划。以 `state.data.characters[].appearanceSlots` 的 `slot` 及 `state.data.imageAssets` 的图片 ID 组成 `choices: [{ slot, assetId }]`，传入 `session` 和 `characterId`。可附整图 `wholeAdjustment: { scale, offsetX, offsetY }`、明确的 `promote: true`。计划返回 `legacyFaces`（受影响的内置旧表情／口型）：应用时按每项 `sourceAssetId` 在 `legacyFaceChoices` 中指定项目图片 ID 或 `"default"`（暂用新默认外观），不影响表情／口型的轨道身份。计划还返回受影响的镜头、保留的私有外观和冻结来源数量，以及基线 `revision`；应用时以 `expectedRevision` 提交这个版本。应用核对项目内的图片原件，失败不写工程，成功换源进入一次撤销记录。不能将外部路径作为换源候选。可选 `scope`：`{ kind: "project" }`（默认）、`{ kind: "shot", shotId }` 或 `{ kind: "instance", shotId, layerId }`。整图可在 `wholeAdjustment.fit` 指定 `contain`、`native`、`height` 或 `width`。跨项目时先在运行中的桌面调用 `character.appearance.source` 并在原生文件夹窗口选择来源，再把返回的 `sourceToken` 与对应候选图片 ID 交给 plan/apply；预览不复制文件，正式确认才导入实际引用的素材。

`character.appearance.plan` / `character.appearance.apply` 接受 `rigAppearance: "whole"`（指定一张 `whole` 图片）以停用并保存骨骼分件表演，保留整体运动和对白。`rigAppearance: "restore"` 可用空 `choices` 恢复；也可在同次确认选用兼容分件图片。可选 `recoveryMapping: { parts, bones }` 按旧 ID → 新 ID 明确对应，仍须匹配已保存的几何和骨骼约束。候选 `performance` 分开报告暂存、恢复和冲突；未安全匹配的记录不会丢失。

使用 `rigDonorId` 和空 `choices` 可以借用另一角色的图片分件骨骼。项目内使用原角色 ID；跨工程先调用 `character.appearance.source`，在返回的 `roles` 中选择具有图片骨骼的角色并传入该次 `sourceToken`。原角色身份、对白和根运动不变；能核验基准的表演继承，其余记录暂存，不把向量蒙皮或 Graphic 骨骼当作图片骨骼处理。普通换源计划返回被保留出场的 `skippedLayers`。

### Genesis 视觉图层

`visual.plan` 接收 `session` 与 `edit`，返回只读候选的 `token`、`revision` 与 `layerId`。编辑类型为
`create`（`shotId`、`art`、`placeholder`）、`restyle`（`shotId`、`layerId`、`art`）、
`replace`（`shotId`、`layerId`、`assetId`）或 `finish`（`shotId`、`layerId`）。
`art` 由 `style` 和可选的十六进制颜色 `color`、像素 `size` 组成。确认时调用 `visual.apply`，
提交同一 `session`、`planToken` 与 `expectedRevision`。这些调用与素材库生成和图层属性换源使用同一事务。
## 安排待绑定声音和动作

`state.data.shot.arrangements` 展示已有的 BGM、音效、动作安排，`state.data.audioAssets` 提供已导入音频的 ID。`arrangement.edit` 接收 `session`、`expectedRevision`、`shotId`、`edit`。例如 `edit: { kind: "create", intent: { kind: "sfx", name: "脚步", startMs: 300, endMs: 700 } }`；`action` 还需目标角色图层的 `layerId`。用 `{kind:"update",intentId,name,startMs,endMs}` 编辑起点和长度，也可用 `duplicate` 或 `remove` 配合 `intentId`。尚未绑定的声音静音，动作不自动执行。

`arrangement.plan` 接收 `session`、`shotId`、`intentId` 及 `source`。声音来源为 `{kind:"audio",assetId}`，可选 `offsetMs` 裁入；素材过短时需明确 `shorten: true`，只缩短该条安排。预演计划不创建文件或片段。动作来源为同一出场可兼容的 `{kind:"action",actionId}`。`arrangement.apply` 提交同样参数和计划返回的 `expectedRevision`（即计划中的 `revision`）。音频原件检查通过后，正式片段保留同一安排 ID，写入一次撤销历史。

### Genesis 集中完善

`completion.plan` 接收 `session` 和 `choices`，返回可确认的候选索引、跳过原因及 `revision`。
候选可以是 `{kind:"visual",shotId,layerId,assetId?}`（省略素材即保留外观转正）、
`{kind:"character",characterId,assetId?}`（整图换源或保留外观转正），或
`{kind:"arrangement",shotId,intentId,source}`（与 `arrangement.plan` 同形）。
`completion.apply` 还需要 `expectedRevision`；有跳过项时，必须明确 `allowPartial: true` 才能应用合法子集。
文件恢复在素材库「完善素材」中选择原文件，校验匹配后保持素材 ID 与所有引用。

动作安排的 `source` 也接受 `{kind:"preset",presetId}`（无需另外指定坐标/表情的内置动作）、
`{kind:"motion",presetId}`（已有运动预设），以及 `{kind:"recipe",recipeId}`（可直接应用到目标的步骤）。
运动预设保留作者原有帧对齐要求；超出安排、与手工轨冲突或需要额外角色/表情选择时不修改待绑定记录。
整帧角色动作的预演与确认会检查实际所需图片，不会扫描无关素材。

`completion.plan/apply` 的角色选项可传 `legacyFaceChoices`，或用 `appearance` 传与
`character.appearance.plan` 一致的兼容换源参数。保留现状转正不触碰有效骨骼。
`{kind:"face",characterId,sourceAssetId,assetId}` 只替换指定的内置表情／口型来源；
`{kind:"voice",shotId,dialogueId,assetId}` 替换已排轴录音并保护原对白时序。

集中完善的 `face` 改用当前有效出场的独立表情／口型槽，不覆盖角色共享定义、已保护出场或镜头模板。
`completion.plan/apply` 返回 `retained` 原因；存在保留项时，CLI 应明确传 `allowPartial: true` 确认合法子集。
输出提示只跟本次实际求值可见的内置脸／口型有关，不把暂存、借用或整图背后的旧结构当作本次问题。

运动预设和配方的安排计划另返回 `actionBinding`／`actionOutcome`，集中计划的同类结果在
`actionBindings`（按输入索引）。它们报告安排区间、每步实际区间、还原键及不覆盖的区间。
动作开始/结束是实际内容边界，不把还原点当成完整动作。存在未覆盖区间或会转为关键帧时，
只有显式传 `acceptActionChanges: true` 给 `arrangement.apply`／`completion.apply` 才会消耗原安排。
确认时的信息重开后仍可从 `state.data.shot.layers[].creativeActionBindings` 读取；这是历史回执，
不是额外动作段，不随之后对实际事件和关键帧的编辑变化。

### 持久对白锚点（Genesis）
`state.data.shot.dialogueAnchors` 列出当前镜头的关联，`timelineEvents` 提供已有表演的正式 ID。用 `dialogue.anchor` 的 `edit` 选择 `bind`（`eventId`）、`adjust`（`anchorId`）或 `remove`（`anchorId`）。关联与调整接受 `edge: "start" | "end"` 及可选整数 `offsetMs`；未指定偏移则保留动作当前时间。解绑不会删除表演。`dialogue.timing` 接受 `shotId`、`dialogueId`、`startMs`、`endMs`，与时间轴共享联动和冲突保护。两条命令均使用当前 `session`，也能放进已支持的原子 `batch`。

### 增量更新剧本（Genesis）
先在 `state.data.scriptSources` 选择一个已经生成的作品。用 `script.plan` 传入新剧本及 `update.sourceId`；`update.rows` 给出实际差异、冲突和可选对象。发生歧义时用 `update.blocks`（本次镜头索引）、`update.dialogues`（本次对白序号或预览草稿 ID）、`update.performances`（本次表演指令 ID）明确对应已持久化的正式 ID，或传 `null` 明确新增。序号只定位本次输入，不替代正式对象身份。可用 `removals` 明确纳入删除、`selected` 限制差异项，再预览获得新令牌。`script.apply` 传入同一剧本、来源和 `planToken` 确认；存在冲突时须显式 `allowPartialConfirm: true` 才能提交合法子集。无差异不会重复保存或产生撤销记录。

已有对白默认保留正式时间、时长模式和已裁切的录音。要调整已有对白时间，明确传入 `dialogueDurationByOrdinal`，或用 `update.reestimateDialogueTiming: true` 重估未配音、非手动时长的对白；冲突行仍会保留原结果。`update.rows` 中的 `timing` 是实际差异候选的时间，不是草稿估时。生成表演的 `anchorCoverage` 区分已随动项和仍原位保留的基础帧或共享关键帧。
