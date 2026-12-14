# Windows 安装版 CLI 与动画 Skill

启动 Panda Stage。打开 **工具 → 桌面自动化**，复制读取命令；Windows 安装版使用随软件提供的 `panda-live.cmd`。也可在 PowerShell 中设置实际安装路径：

```powershell
$InstallRoot = '把这里改为 Panda Stage 的实际安装目录'
$PandaCli = Join-Path $InstallRoot 'resources\automation\panda-live.cmd'
& $PandaCli sessions
& $PandaCli capabilities
& $PandaCli help query
```

若有多条会话，在命令前加 `--session <会话 ID>`，或沿用工具抽屉提供的 `--session-file <路径>`。含引号、中文或复杂字段的 JSON 参数优先用 UTF-8 文件和 `--params-file <路径>`。CLI 复用已安装应用的 Electron 运行时，不需要另装 Node.js、pnpm 或源码。它只连接正在运行的编辑器，不另开编辑窗口。源码开发时原有 `pnpm automation:cli` 或 `node scripts/panda-live.cjs` 继续可用。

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

Use `layer.copy.plan` to check duplicate, grid, radial, path or tiles operations. Call `layer.copy.apply` at the same revision and use only its committed layerIds. Query help for placement and scrolling parameters.

Group asset.edit, character creation/definition/instance/bone edits and layer.keyframe with one outer session and expectedRevision. Use batch for atomic work (character creation as alias ? characterId {ref: alias} in definition edits or bone creation). Use sequence with real IDs for independent work and inspect every step before retrying.

Use dialogue.schedule.plan for numbered speaker recordings. Inspect matches and blockers, resolve candidates with manualAudioAssetId (null for silence), retain original ordinals for subsets, then dialogue.schedule.apply with the same revision and any confirmed extension.

Use asset.replacement.plan to inspect dialogue-voice targets. Only single-owner recordings with preserved source range and dialogue timing are eligible.

Query character sections parts, bones and vector-skins before character.definition.edit. Use part.add/remove/source/adjust, face.binding, head.binding or skin.create/delete on shared definitions. For one occurrence use character.part.instance.edit. Replacement targets character-part and instance-part have different scopes. Inspect placement after fitting.

Use character.definition.edit action.save/remove for animation-backed actions, action.edit capture/place/remove for authored parts and events. Query action-source tracks before action.source.edit on an instance copy. Use sourceTimeMs for key.upsert/delete/easing and sourceTimesMs with deltaFrames for keys.move.

Use help fla.batch for up to four independent FLA operations. Inspect first, choose exact catalog targets, then preview and import verified results. Track job IDs on stderr and use the corresponding cancel command. Refresh state after an unconfirmed import. Use library.preview and asset.import for image batches.

For an independent character-action in resource.source, pass actionTarget {characterId, partMap} with every requiredPartIds entry mapped to a distinct target body part (empty map for baked animations). Check resource.preview actionPlans and issues, then use resource.apply importedActions and continuation. Private copies stay with their source layer.

Read part-motion, face-motion or bone-motion before editing shot-local character.part/face/bone.keyframe commands. For motion.mapping.plan review rules and missingSourcePartIds before motion.mapping.apply. Use talking and subtitle.preference on character.definition.edit, and query subtitle-styles before subtitle.style.edit.
