# RF-P2｜F008 / F014 资源预览与统一详情关联研究

> 2026-12-04 · Project ReFurnish / UI 2.0 · Research（非实施合同）
> 基线 2c16fdd6b321dc226d0f72eb159147a57dcf81e1；[反馈总账 #1546](https://github.com/Cognitive-Architect/panda-stage/issues/1546)、[收口 #1568](https://github.com/Cognitive-Architect/panda-stage/issues/1568)、[诊断 #1575](https://github.com/Cognitive-Architect/panda-stage/issues/1575)、[母 PR #1563](https://github.com/Cognitive-Architect/panda-stage/pull/1563)。共享分支 re-furnish/s01-compact-shot-list。继承 [AGENTS.md](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/AGENTS.md)、[DESIGN.md §1.1 / §8](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/DESIGN.md) 与 [上一轮 P2 Research](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/docs/research/panda-stage-refurnish-p2-asset-library-2026-12-02.md)。仅提出候选方案，等待 Owner 确认；不授权产品施工、Schema 变更、关闭或合并。

## 1. 研究结论与范围

推荐三项联动：元件预览按可靠内容边界等比适配，统一资源详情结构，保留音频详情但赋予真实作者属性编辑价值。快速原图、快速试听、共享试听结束收起为已通过的 Owner 行为，原样保留。F017 尚未复现，不以统一表单代替输入故障定位；F007 已定位封面失效范围，应先收敛再共享封面接线。F015/F016 保留独立待定位状态。F009 保存反馈、F012 编辑复验仍受 F017 影响；F010/F011 暂缓不扩大范围。F008 原 5.08 具体故障没有新单独复现证据。

Owner 已要求所有保留详情统一布局，图片/动画提供真实缩略图，真实名称/用途/关键词编辑。是否保留音频详情、具体用途值、领域扩展仍待确认。研究不扩大到动作预设、视频编辑、新 Dockview 面板、波形编辑器或 P3–P7。

## 2. 成熟实现与借鉴边界

| 一手来源 | 已核对行为/实现 | 借鉴 |
| --- | --- | --- |
| [Adobe Animate Library](https://helpx.adobe.com/animate/desktop/multimedia-and-video/library.html) · [Authoring panels](https://helpx.adobe.com/animate/desktop/workspace-and-workflow/authoring-panels.html) · [选中预览](https://helpx.adobe.com/co/animate/desktop/multimedia-and-video/library.html) | 图片、声音、可复用元件统一组织，按名称/类型/使用情况管理；选择项目显示预览，动画/声音可播放 | 定义与实例分离；同一资源库、按类型预览 |
| [Blender Asset Browser 3.6 官方手册](https://docs.blender.org/manual/en/3.6/editors/asset_browser.html) | 详情区域提供名称、预览、标签等，标签参与搜索；只有可编辑来源允许编辑；部分类型扩展专属区 | 共享作者字段和真实缩略图，不强迫不同资源具有相同底层数据 |
| [Premiere Project List View](https://helpx.adobe.com/premiere/desktop/get-started/customize-the-project-panel/list-view-columns.html) · [Source Monitor](https://helpx.adobe.com/be_en/premiere/desktop/get-started/source-and-program-monitor-adjustments/set-in-and-out-points-in-the-source-monitor.html) | 列表可展示时长、媒体信息、使用次数等；监视器承担预览和有效剪辑操作 | 浏览与预览解耦；不因专业软件支持波形/入出点就扩建 Panda 音频编辑器 |
| [Unity AudioClip Inspector](https://docs.unity3d.com/jp/current/Manual/class-AudioClip.html) | 音频详情既包含真实导入参数，也支持试听 | 详情需提供有效属性，而非重复播放器 |
| [Qt QGraphicsView.fitInView](https://doc.qt.io/qt-6/qgraphicsview.html#fitInView) | 指定矩形、保留比例、调整视图并居中 | 内容边界与视口独立，缩放只改变查看方式 |
| [Godot TextureRect](https://docs.godotengine.org/en/stable/classes/class_texturerect.html) · [EditorResourcePicker 源码](https://github.com/godotengine/godot/blob/master/editor/inspector/editor_resource_picker.cpp) | 资源预览使用 EXPAND_IGNORE_SIZE 与 STRETCH_KEEP_ASPECT_CENTERED 等，按资源类型调整伸缩 | 容器独立于源像素；等比居中；只借鉴行为，不引入 Godot/C++ 运行时 |

外部商业产品依据公开官方文档，未读取其私有实现。Godot 源码为上游 master 路径，非固定供体 SHA。本研究没有移植外部源码或增加依赖；后续若实际复制代码再固定版本、核对许可证及 THIRD_PARTY_NOTICES.md。

## 3. F008-A：元件预览适配

### 3.1 当前源码与可解释缺口

- [AssetImagePreview](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/renderer/features/assets/AssetImagePreview.tsx) 读取真实图片并释放 URL；[普通图片样式](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/renderer/styles/features/assets/asset-authoring-controls.css#L804-L842) 已使用 fit-content、视口上限与 contain。这一路径 Owner 已确认改善。
- [动画模态尺寸](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/renderer/styles/features/assets/animation-library.css#L264-L286) 将外框宽度设为 min(720px, 100vw-32px)，最小高度 min(500px, 100vh-32px)；[内部尺寸](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/renderer/styles/features/assets/animation-library.css#L315-L343) 还有内部最小高度和 240px stage 最小高度。[AnimationPreview](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/renderer/features/assets/AnimationLibraryPanel.tsx#L936-L970) 基于 animation.source.canvas 比例及 640px 高度参考值，普通帧依据 offset/sourceViewport 放置，结构化 Graphic 直接填充定义画布。
- [现有栅格几何](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/renderer/features/canvas/flaGraphicCanvasRenderer.ts#L487-L615) 保留 authored canvas、锚点及变换后绘制叶节点范围，返回 raster.rect 与几何 visibleRect；visibleRect 不是精确像素 alpha 扫描，包含保守几何范围，透明位图、遮罩等可能使实际内容更小。[readFlaGraphicFramePreview](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/renderer/features/assets/AnimationLibraryPanel.tsx#L96-L157) 目前只返回 PNG 字节/mime/structured，未向预览透传两个矩形。扩展栅格可能比源画布大，直接拉伸填充源画布有潜在比例/位置偏差，需实机对照。
- 外框固定尺寸与画布/内容边界混用均是明确代码缺口；未获得 Owner 异常帧的实际 raster 尺寸和边界数据，因此不声称已定位全部 AN06 空白根因。

### 3.2 推荐：显示视口 Fit Content，局部回退 Fit Canvas

1. 外框按媒体与控件自然尺寸收缩，受真实视口宽、高双向限制，扣除标题、播放控制与必要边距；普通图片现有实现保持不动。动画长名省略，不以长名或巨大最小高度撑大模态。
2. 普通/烘焙帧复用 sourceViewport、offset 与已知定义画布。结构化 Graphic 复用正式求值/栅格器的 rect、visibleRect，在同一坐标系中计算显示映射；仅改变 preview 变换，不改变源画布、锚点、实例坐标、文件或正式求值。需要区分完整栅格尺寸和可见内容的显示范围。
3. 推荐默认适合可靠内容范围：s=min(可用宽/内容宽, 可用高/内容高)，居中并保持宽高比；上限、最小控件宽度在实机验证后确认。动画优先利用无需额外逐帧栅格化的已知整体包络；会话保持同一比例和中心，不逐帧重新 fit。若缺少可靠整体范围、存在未知超界或全透明首帧，安全回退完整画布/栅格范围。不得以单帧几何裁掉后续运动，必要时再决定是否增加显式适配操作；不默认新增缩放工具。
4. 对 AN06 代表性元件只采一次必要的 source.canvas / raster.rect / visibleRect / 模态与 stage 实际尺寸，区分外框空白、源透明边界、可见内容或渲染映射问题。先复用现有 renderer 与播放循环，不新增扫描全工程透明像素、预渲染所有帧、二套播放器、缓存系统或求值器。

验收：AN06 实际问题元件、普通图、普通动画、导入/原生 Graphic（含透明边界、非零/负偏移及运动超出首帧）、小窗口/极端长宽比。完整显示、比例正确、控件可达、播放视口稳定、不改变 Project/History，关闭/返回/切换工程及过期请求、URL 释放正常。先确认真实问题元件不因安全回退依旧过小；如仍过小，核对可获得的整体范围再定点改善。

## 4. F008-B：音频详情去留

[对象菜单](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/renderer/features/assets/AssetLibrary.tsx#L900-L964) 已实现直接试听、详情、安全删除；缺少 sha256 时试听命令说明进入详情恢复。[详情真实职责](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/renderer/features/assets/AssetDetails.tsx#L405-L619) 包含媒体格式/时长、引用信息、删除以及音频分析错误/重试（状态触发条件保留）。[共享试听](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/renderer/features/assets/AssetAudioPreview.tsx) 使用真实 getAudioInfo/readAudio、单实例 Audio、暂停/停止/结束收起及 URL 释放；[共享宿主](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/renderer/features/assets/AssetLibrary.tsx#L1957-L1977) 集中挂载。

| 候选 | 结论 |
| --- | --- |
| 原样保留 | 不推荐，详情过于简陋且试听入口占据主要空间 |
| 删除独立详情 | 仅在放弃音频作者属性编辑或有等价紧凑入口时考虑；必须迁移真实引用、错误恢复、安全删除及缺失校验信息处理，不删业务 |
| 统一详情 | 推荐。作者属性编辑 + 媒体摘要 + 有需要的错误恢复/引用；试听按钮紧凑调用同一共享播放器 |
| 新波形/导入参数编辑器 | 本轮不需要，除非未来明确有剪辑或导入配置需求 |

保留音频列表的独立显式试听与已验收的播放完自动收起。详情使用媒体图标（非伪造缩略图）、格式/时长和单一播放入口，不加入第二进度条或第二播放器。

## 5. F014：统一详情与正式作者属性

### 5.1 现状

| 类型 | 名称字段 | 用途/关键词 | 当前资源库编辑 | 预览与信息 |
| --- | --- | --- | --- | --- |
| 图片 | 有 | 有 | 正式名称/用途/关键词；F017 Owner 输入问题未定位 | 真缩略图、尺寸、引用、恢复 |
| 音频 | 有 | 无 | 当前详情不提供三字段编辑；菜单改名仅限图片 | 格式、时长、共享试听、引用、分析异常 |
| 普通动画 | 有 | 无 | 定义详情只读 | 首帧预览、定义尺寸/帧数/时长/来源 |
| 导入/原生 Graphic | 有 | 无 | 定义详情只读；保留已支持的原生复制/删除与引用保护 | 正式首帧预览、定义尺寸/帧数/时长；原生无外部来源 |
 
依据：[AssetSchema](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/domain/models/asset.ts)、[ProjectAnimationDefinitionSchema](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/domain/models/animation.ts#L364-L425)、[现有图片元数据服务](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/domain/services/AssetService.ts)、[只读定义详情](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/renderer/features/assets/AnimationDefinitionDetails.tsx)、[图片表单](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/renderer/features/assets/AssetDetails.tsx#L507-L592)、[改名限定](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/renderer/features/assets/AssetLibrary.tsx#L943-L997)。资源库接线没有可直接复用的音频/动画作者字段更新路径；未声称全仓所有其他上下文都无改名能力。开工若找到适用正式命令优先复用。

### 5.2 UI 建议

同一紧凑返回/更多行、媒体摘要、三项作者属性、保存/取消；复用现有 CSS、IconButton、菜单及表单交互，不扩建通用 Inspector 框架。图片/动画真缩略图优先；音频图标/真实摘要。名称仅出现一次主要编辑位置。类型信息不堆叠；动画尺寸最多两位小数仅显示格式化，来源和引用按需展开。原生 Graphic 不虚构外部文件。按真实支持合同展示更多命令，导入定义不因统一详情而凭空获得原生删除权限。

定义首帧与卡片共用既有求值、加载器和 F007 修复后的有效依赖规则，不复制另一套首帧渲染；若当前卡片 URL 生命周期不适合详情共享，复用同一 loader/读服务而非直接借用会被卡片提前 revoke 的 URL。只加载当前详情，不全库重读。

### 5.3 作者属性的最小领域扩展（待 Owner 授权）

- 保留现有 ID/name 与图片用途、关键词语义。建议音频用途候选为未分类、配音、背景音乐、音效；可参考 [AudioClipRole](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/domain/models/audio.ts#L30-L39) 的 dialogue/bgm/sfx 词汇，但作者用途不是 AudioClip.role，不得自动修改已放入镜头的实例。动画/Graphic 用途候选复用视觉资源的未分类、背景、人物、道具、特效语义；文案按资源类型确认，不将元件误称图片。
- 音频与普通动画/导入/原生 Graphic 增加必要持久作者字段（用途、关键词），不在 UI store 或 sidecar 建立第二个 owner。名字更新沿用正式 ID，不重命名物理文件、来源 targetName/basename、帧资产、镜头实例名或改变动画时间。技术分析 metadata.status 与作者元数据区分。不要新增视频、动作字段。
- 现有关键词 Schema 限制最多 8 个、单个最长 32 字符、去空和忽略大小写去重；直接复用验证及规范化。[AssetService](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/domain/services/AssetService.ts) 仅允许 image，采用净零保留原对象、有效变更 ProjectSchema 校验。参考其模式，以受控 assetId/definitionId（类型区分）更新目标，通过 EditorProjectStore 提交一次有效 History，取消/净零不写入。
- 当前 [PROJECT_SCHEMA_VERSION](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/domain/constants.ts)=48；[版本化 Project reader](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/domain/models/project.ts)、[正式迁移](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/domain/migrations/index.ts) 已存在严格读入与迁移链。原 #1568 禁止新增 Schema 的范围约束仍在，F014 的真实字段扩展是待批准的明确例外。若批准扩展，建议新增最小版本及迁移（旧记录默认未分类/空关键词），保留 v48 及历史 strict reader；不要直接改共享历史 Schema alias 使历史版本读取悄然改变。保留 ID/引用/媒体数据，复用现有迁移机制，不另建全库迁移系统。
- [检索与用途筛选](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/renderer/stores/assetLibrarySelectors.ts#L303-L350) 目前只匹配图片关键词和图片用途；[用途启用范围](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/renderer/features/assets/AssetLibrary.tsx#L89-L102) 排除音频/动画。真实字段需同时接通检索与分类内用途筛选；保留当前七分类按类型/上下文组织，动画仍是动画、音频仍是音频。全部分类下可按视觉/音频用途分组或采用类型化筛选值，切换不适用分类时重置为全部。最终选项与全部筛选规则待确认。图片既有分类/跨项目入选语义保持不变；不扩大图片批量整理范围。
- 详情当前动画目标从 pageItems 查询：[详情目标](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/renderer/features/assets/AssetLibrary.tsx#L491-L495)。改名或用途导致筛选结果变化后可能消失，不能因此静默丢失正在编辑的合法草稿。新统一详情绑定当前工程实例及真实资源 ID；关闭后按有效筛选恢复滚动/焦点/选择，目标不再匹配时保持筛选而不硬塞回列表。复用图片保存、取消、冲突、删除保护，F017 恢复后再共享；预览返回保留草稿。
- 引用复用 [scanAssetReferences / scanAnimationDefinitionReferences](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/domain/validators/referenceScanner.ts)，不将定义引用与帧图引用混为一谈。跨项目复制/复用检查 [ImportPlanner](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/domain/services/ProjectResourceImportPlanner.ts)、[ImportReuse](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/domain/services/ProjectResourceImportReuse.ts)、[原生定义复制](https://github.com/Cognitive-Architect/panda-stage/blob/2c16fdd6b321dc226d0f72eb159147a57dcf81e1/src/domain/services/NativeGraphicDefinitionService.ts) 及 metadata refresh/保存回执等实际消费者：复制保留作者字段；显式复用保留目标已有标签，不静默覆盖；元数据改变不应更换身份或引起无关封面加载。已定位消费者，尚未验证所有构造/重映射分支，不承诺现有代码自动完整保留新增字段。

## 6. 建议实施顺序及定向验收（非工单）

1. F017 真实输入故障定向捕捉、修复后确认 F012/F009；F007 按已定位原因收敛封面失效，保证无关读取 0、相关变化刷新。F015/F016 联合观察尺寸链和实际 CSS，分别归因；不以三个未复现阻塞独立预览研究与可施工项。
2. F008 预览几何接线及内容适配可独立开展，不依赖字段扩展；优先修正明确的固定外框与结构化栅格映射，使用现有组件。
3. Owner 确认音频去留、用途值及 Schema 扩展后，补最小领域字段/命令/迁移与检索，再共享详情结构及真正保存、取消和撤销。定向覆盖旧 v48 工程打开、新工程保存重开、净零/失败/取消、一次有效 History、Undo/Redo、身份不变、关键词检索与用途筛选、跨工程复制/复用、音频分析重试、原生/导入定义能力边界。
4. 实机 260/220px、长名、中文 IME、草稿冲突、筛选变化、预览返回/播放结束、项目切换、正式播放互斥及已有 URL 释放/安全删除合同。复用既有定向测试与 Electron 入口；不新增全局门禁或重跑全套 91 项。Owner 认可后才将已验证规则沉淀至 DESIGN.md，定点退役旧家具，推进 RF-P2 收口。

## 7. Owner 待确认的决策

- D1：元件预览默认 Fit Content（可靠稳定范围），无可靠范围回退 Fit Canvas；是否接受不强制原尺寸、不逐帧重新 fit。
- D2：保留音频详情，统一作者字段、摘要和共享试听；不新增波形或重复播放器。
- D3：图片沿用现有用途；动画/Graphic 复用视觉用途，音频使用未分类/配音/背景音乐/音效；全部筛选采用适用类型的用途，既有七分类保持。
- D4：是否授权为音频与动画定义做最小正式 Schema/迁移扩展，沿用现有 Project/History，真实持久化和检索。
- D5：统一结构、真实缩略图与按需来源/引用；F017 输入故障先恢复，不为统一样式新增无效命令。

## 8. 研究边界

本研究为官方资料与固定 SHA 源码核对，不是 Windows Electron 实机复现、测试通过或 Owner UAT。尚需 AN06 具体异常元件的显示尺寸/几何验证、F017 真实触发条件及中文 IME、扩展字段实际生产/持久化消费者的定点测试。未新增产品代码、未改变 Schema、未更新 DESIGN.md 或关闭工单。仅将研究笔记加入既有 docs/research，供 Owner 决策和后续实施票使用。
