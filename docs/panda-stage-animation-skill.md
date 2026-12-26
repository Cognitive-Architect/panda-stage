# Windows 安装版 CLI 与动画 Skill

[导演学院 · 从一句观感找课](../resources/skills/panda-stage-animation/director/README.md) 可独立离线阅读。在 Windows 安装目录打开 `resources\skills\panda-stage-animation\director\README.md`。例如搜“人物提前反应”，能找到不改配音、只动一张脸的拍法和回看办法。

启动 Panda Stage。打开 **工具 → 桌面自动化**，复制读取命令；Windows 安装版使用随软件提供的 `panda-live.cmd`。也可在 PowerShell 中设置实际安装路径：

```powershell
$InstallRoot = '把这里改为 Panda Stage 的实际安装目录'
$PandaCli = Join-Path $InstallRoot 'resources\automation\panda-live.cmd'
& $PandaCli sessions
& $PandaCli capabilities
& $PandaCli help query
```

若有多条会话，在命令前加 `--session <会话 ID>`，或沿用工具抽屉提供的 `--session-file <路径>`。含引号、中文或复杂字段的 JSON 参数优先用 UTF-8 文件和 `--params-file <路径>`。CLI 复用已安装应用的 Electron 运行时，不需要另装 Node.js、pnpm 或源码。它只连接正在运行的编辑器，不另开编辑窗口。源码开发时原有 `pnpm automation:cli` 或 `node scripts/panda-live.cjs` 继续可用。

## 离线查课和学习

创作从 `$panda-stage-animation` 开始。单独补课可用 `$panda-stage-director-study`，例如“比较物证先给与反应先给的两种教法”。它在安装目录的 `resources\skills\panda-stage-director-study`，与动画技能共用[学习正文](../resources/skills/panda-stage-animation/director/learn.md)。单独看课直接打开[离线目录](../resources/skills/panda-stage-animation/director/README.md)，读正文无需在线索引或额外模型。

## 把 Skill 装到本机 Codex

关闭或重新打开 Codex 会话前，先把安装目录中的 `resources\skills\panda-stage-animation` 目录完整复制到本机 Codex 用户级 Skill 目录：

```powershell
$SkillSource = Join-Path $InstallRoot 'resources\skills\panda-stage-animation'
$SkillHome = Join-Path $HOME '.agents\skills'
New-Item -ItemType Directory -Path $SkillHome -Force | Out-Null
$SkillDestination = Join-Path $SkillHome 'panda-stage-animation'
if (Test-Path -LiteralPath $SkillDestination) {
    throw '已安装 panda-stage-animation；先检查现有目录再决定是否替换。'
}
Copy-Item -LiteralPath $SkillSource -Destination $SkillDestination -Recurse
```

在本机 Codex 刷新 Skill 列表或重开会话后，用 `$panda-stage-animation` 开始，提供实际安装路径和作品要求。Skill 不添加新软件能力；它会以当前版本的 `capabilities`、`help` 和正式回执为准。参见 [OpenAI CLI 的用户级 Skill 目录](https://developers.openai.com/api/reference/cli)。

## 更新时保住自己的修改

上述首次复制办法也可将目录名换成 `panda-stage-director-study`。两个技能放在同一父目录下。打开正在使用的 SKILL.md，核对它旁边的 `director\README.md` 首行版本。软件显示的版本号与教材版次分开。个人副本不会随着软件自动同步。

下面的 PowerShell 片段只读两个目录里的文档，列出本机缺少或内容不同的文件。保留上文的实际安装路径。自定义技能目录时把 `$SkillHome` 改成实际位置。

```powershell
$SkillHome = Join-Path $HOME '.agents\skills'
foreach ($name in 'panda-stage-animation', 'panda-stage-director-study') {
    $source = Join-Path $InstallRoot "resources\skills\$name"
    if (!(Test-Path -LiteralPath $source)) { Write-Output "安装包没有 $name"; continue }
    $source = (Get-Item -LiteralPath $source).FullName
    Get-ChildItem -LiteralPath $source -File -Recurse -Filter '*.md' | ForEach-Object {
        $item = $_.FullName.Substring($source.Length + 1)
        $local = Join-Path $SkillHome "$name\$item"
        if (!(Test-Path -LiteralPath $local -PathType Leaf)) {
            Write-Output "本机缺少 $name\$item"
        } elseif ([IO.File]::ReadAllText($_.FullName).Replace("`r`n", "`n") -cne [IO.File]::ReadAllText($local).Replace("`r`n", "`n")) {
            Write-Output "请对照 $name\$item"
        }
    }
}
```

先把原目录完整备份到技能目录之外。把新版放入另一个空目录，逐项带回自己的文字及仅在本地存在的文件，核对后再切换。也可以保持原样，临时直接读安装包正文。切勿将私有审美和作品记录复制进公共知识包。重开会话，用“他怎么像早知道了”查一次课，确认实际加载的目录。

## 首次实机核对

使用包含中文和空格的正常 Windows 安装路径（不安装 Node.js），确认工具抽屉命令和上述 `sessions`、`capabilities`、`help query` 都能返回 JSON。然后通过 UTF-8 参数文件查询打开的工程；另以无效命令确认退出码非零。再核对 Codex 能发现 Skill。Windows 安装版、真实素材和作品验收须分别记录；源码单测或 Linux 环境成功不能替代实机验收。

## 交付核对

| 范围 | 已接入的正式路径 | 不应代称完成的范围 |
| --- | --- | --- |
| A 工程 | 会话与发现；显式创建、打开、关闭、保存和原生另存；正式标题/导出设置；分级查询和指定轨道键；版本、暂停、批次与 History | 舞台宽高/帧率为项目模型中的固定值。 |
| 外部素材库 | `library.search` 在用户授权目录内查找；用 `library.preview` 读选中 PNG/JPEG 的真实缩略图 | FLA 搜索结果只是源文件，不代表其中的内容可导入。 |
| B 素材与舞台 | 普通素材、跨工程资源、FLA 位图与声音；查引用、编辑素材属性、安全删除；整图角色、已有角色的骨骼操作；指定镜头和图层编辑；原生 Graphic 节点/内帧/实例分离 | 用实测合法目标提交；不把任意 FLA 候选当作可导入。通用替换先计划，目前只覆盖明确支持的图片直接引用。 |
| C 表演 | 剧本/动作/配方、根轨道键与缓动、正式相机及运镜预设、对白配音/字幕、手工口型及独立声音片段 | 可做表情/Graphic 帧切换及多类片段同移；仍不代表全部专业轨道和编辑操作。工程内动画片段、镜头模板可管理和复用，不代表独立资源跨工程闭包已完成。 |
| D 观察与出片 | 正式帧和局部预览、正式预检和五格式导出、可查任务及原生工程副本 | 正式导出位置/覆盖规则按产品预检执行；Linux 中模拟 Windows 卷检查的证据不等于 Windows 正式交付验收。 |
| E 安装与创作 | Windows 安装包启动入口与创作 Skill 配置 | Windows 正式安装、无 Node.js PATH、中文/空格路径、实际本机 Codex、可选 Adobe Animate 参照和 Owner 验收均须分别记录。 |

Windows 接手时，从同一 PR 的确切提交构建并安装，选择本机 NTFS 工作目录。用没有 Node.js/pnpm 的 PowerShell 运行安装包自带的启动器，核对 `sessions`、`capabilities`、一条 UTF‑8 参数文件命令及错误退出码。安装 Skill 后，只用正式 CLI 建工程、放入两角色两镜头、配音与音效、观察再修正、保存并关闭重开，最后确认五格式实际文件和至少一段可播放成片。把确切版本、命令、已通过项与尚未执行项分开记录。

For visual reads listed in `capabilities.cliImageOutput`, put `--image-dir <existing folder>` before the command. Inspect each returned `imagePath` and remove the generated subfolder when done. Unsupported formats retain Base64. Definition thumbnails do not prove stage rendering.

- 用 `layer.copy.plan/apply` 预览并提交复制、阵列或平铺。复制属性键用 `timeline.keys.retime.plan/apply` 的 copy，指定 targetTimeMs，可选兼容的 targetLayerId。默认保护现有键，覆盖前核对 plan.replacedKeys。
- 混合平移用 `timeline.shift.plan/apply`，指定 dialogueIds、eventIds、layerMotionSpans、audioClipIds 和 deltaMs。audioClipIds 只填要跟着动的独立音乐或音效，配音跟随对白。以 plan 的 deltaMs、audioMoves、共享音频 split/include 及 skipped 为准，剔除跳过项再提交。
- 只挪转头时，layerMotionSpans 里填 `trackTarget: {kind:'character-node', layerId, nodeId:'face'}` 和选中的 keyTimesMs。要一起动的换表情点单列在 eventIds，身体走位留在原时间。
- 在原脸位上加动作时，`character.face.keyframe` 的 upsert 指定 `space:'relative'`。位移 0、旋转 0、等比缩放 1 是原位，显式写入会定住起点。省略 space 则沿用五官在角色上的实际位置和尺寸。
- 原子 batch 共用一次版本检查。素材、角色创建与定义、实例、骨骼、图层键按 help 的子集组合。创建角色用 as 命名，后续定义编辑或建骨用 characterId 的 {ref: 别名}。独立 sequence 用真实 ID，逐项核对结果。
- `dialogue.schedule.plan/apply` 保留原编号，重名用 manualAudioAssetId 指定，静音用 null，确认延长镜头后再提交。查 dialogue-anchors 和 timeline-events 核对联动。共享样式用 subtitle.style.edit。
- 查 assembly、vector-skins 后用 character.definition.edit 管理共享分件、绑定、蒙皮、talking 和 subtitle.preference。单实例用 character.part.instance.edit。asset.replacement.plan 区分 character-part、instance-part 和单独占用音轨的 dialogue-voice，嘴型集合图片按 mouth-pose 的 characterId 和 poseId 单独替换。具名角色皮肤也可用 asset.replacement.plan/apply：指定 characterId + skinId，按 kind 选择 skin-whole（整图）、skin-mouth（张嘴）、skin-part + partId、skin-expression + expressionId 或 skin-pose + poseId。直接复用计划返回的 target，不从扫描路径构造目标。它们是共享定义，不是单实例；整图保留取景框，等尺寸分件保留原映射，尺寸不同时若原映射已不匹配则使用全图裁切并提示检查对齐。
- 查 part-motion、face-motion、bone-motion 后写相应角色键。motion.template.plan/apply 处理表情与动作模板，motion.mapping.plan/apply 要核对缺件和映射。action.edit 管理捕获与放置，action.save/remove 管理定义。先查 action-source 再用 action.source.edit 按源时间改实例副本。
- `fla.batch` 每次至多四项，先检查、选目标、预览再导入。按标准错误中的任务 ID 取消或查状态，结果未知先核实。图片批量用 library.preview 和 asset.import。
- 跨工程 character-action 用 actionTarget 指定 characterId 和 partMap，逐一匹配独立身体部件，烘焙动画用空映射。核对 resource.preview 的 actionPlans 和问题，再读 resource.apply 的 importedActions 与 continuation。私有副本留在原图层。
- 矢量蒙皮定义查 character 的 vector-skins，镜头实例查 `vector-skin-status`，传 shotId、layerId 和帧格上的 timeMs，核对 requiresAnimationClip、status.deformed 和 fallback。
- 复制私有动作的分件姿态用 `action.source.edit` 的 key.copy。fromSourceTimeMs 和目标 sourceTimeMs 均按动作源时间填写，已有键默认保留。
- 运动预设先用 `motion-preset.plan` 核对目标图层的实际键、结束与还原时间，冲突时改选空闲时段，同修订调用 motion-preset.apply。
- 用 layer-tracks 和 track-keys 取得镜头内分件、骨骼或节点的精确地址。`layer.keyframe` 的 easing 可传 trackTarget 编辑该属性的后续贝塞尔曲线或预设，省略时针对图层根。
- 独立音乐和音效用 `audio.edit` 的 rename、reset-trim。audio.batch.plan/apply 支持分项 rename、move，检查 clampedCount 后再决定是否允许截限。
- `audio.onset` 传当前 session、expectedRevision、shotId 和 clipId，读取裁剪后第一声在镜头里的 shotTimeMs。需要字幕跟着开口时，用 dialogue.edit 的 subtitle.window 改开始时间并保留原结束时间。嘈杂录音先回听，撞击声可用 audio.edit 微调。
- 正式导出时看 `job.status` 的 drawing。用 `export.mode` 传当前 session、导出 jobId 和 mode，quiet、balanced、full 最多同时画 1、2、3 帧。切换后在原任务上继续，workers 给出实际路数。fps 和 remainingSeconds 只估画面，遇到复用跳跃时会暂停估算。
- 查 assembly 后用 character.definition.edit 调整 default.transform、复合角色的 body.placement 和 head.set（null 解除），绑定头部后用 head.intensity。单换头图选 character-head，保留枢轴。
- 正式保存后，`director.review` 传 `action: { kind: "list", savedShotId }` 按镜头查看本机的旧动作和表情。每条记录对应改动前后的差异，按 savedPerformance.savedAt 从新到旧排列。先用 reverse 和 preview 试取，遇到同一处的新修改先核对冲突。确认需要取回后再带 operationId 执行。普通 list 只看排练采纳记录。记录按本机工程位置隔离，另存副本不会带走。工作台入口在视图 → 排练 → 已存动作。
- 作者圈画后，查询 `query` 的 `{ "kind": "review-marks", "shotId": "…" }`（可按 layerId、fromMs、toMs 和分页筛选）。每条批注有从 0 开始的 frame、timeMs、文字和画面坐标 points，camera 为真表示相机视角。target.position 是圈画当时的舞台坐标，current 是对象在该时刻的最新位置。按照批注意图保留作者手调的关键帧，只在前后试排衔接。missing 或 outside-shot 时先重新定位，不按同名图层猜测。批注不进入成片。
- 跨镜头图层换源用 `c02.batch.plan` 预览 replace-layer-source，图片、视频、动画（含 Graphic）按同类目标替换。核对依赖、源范围、覆盖变化和 skipped，再用 c02.batch 提交。也支持批量变换、属性和 SHOT/SOURCE 键值。
- **自动骨骼绑定与通用动作（Project AutoRig V1–V5）**：支持 PNG/JPG 及安全转换的 WebP/SVG 素材，随安装版内置本地 CPU ONNX 姿态模型（MoveNet SinglePose Lightning v4，Apache-2.0，自动回退 `silhouette-cv`）。使用 `character.autorig.prepare`（含 `asyncJob` 后台任务）/ `inspect` / `edit`（含多人物切换、子骨重算、`job-cancel`/`job-retry`、单部件重生成与恢复）/ `apply`（幂等 `operationId`、原子拆件、`supplement`/`rebind`、`part-replace` 单件换源）、`character.skin.mesh.generate` 与 `motion.universal.list` / `capture` / `retarget.plan` / `retarget.apply`（含精准范围关键帧化、支撑相落脚稳定、镜像映射、Part+Bone NLA 混合）/ `batch` / `delete`（全部随安装版 `panda-live.cmd` 与本地 CPU 运行，无需 Python/CUDA/外部 API），配合 `observe.frames` 真实视觉观察与五格式导出完成创作闭环。
