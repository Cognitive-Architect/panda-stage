# RF-P2｜专业素材库交互与实施复用研究

> 2026-12-02 · Project ReFurnish / UI 2.0 · Research（非实施合同）
> Owner 已确认 Q30–Q62；研究基线 091db3a361041d96c00ae2759191aa5696d87d7e，母路线图 [#1548](https://github.com/Cognitive-Architect/panda-stage/issues/1548)，母 PR [#1563](https://github.com/Cognitive-Architect/panda-stage/pull/1563)，沿用 `re-furnish/s01-compact-shot-list`。P1 收尾并行，不阻塞 P2。本文供下一阶段 To Spec 使用；不授权新增功能、合并或关闭工单。

## 1. 结论

直接复用 Panda 已有素材域、资源导入、正式入场、缩略图、图片元数据批量编辑、引用扫描、安全物理删除、动画定义预览及 Radix 菜单基础。优先新增最小的局部选择模型和素材试听 UI/生命周期接线，再改造展示及入口。无需新 Project Schema、第二套素材库、全局选区 store 或新的 IPC；已核对的音频读取 IPC 可直接复用。现有单项删除/入场不是批量事务，本轮不承诺批量物理删除或批量入场。

研究发现两项需要纠正的既有描述：
- 当前 docked 素材库确实走分页：ResourceActivityDock 将 docked 传给 compactImport，AssetLibrary 的 isPortraitBrowser 条件包含 compactImport。因此连续滚动是 S01 的实际行为变更，不只是 CSS 打磨。[宿主](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/shell/ResourceActivityDock.tsx#L918-L942) · [分页](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/features/assets/AssetLibrary.tsx#L346-L372)。
- 物理素材删除不是普通可撤销操作：正式回执会清空 History，必须保持现有安全删除语义，不承诺 Ctrl+Z 恢复已删除的物理文件。[回执](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/stores/EditorProjectStore.ts#L415-L450)。

## 2. 成熟产品与开源证据

| 对象 / 一手来源 | 已核对的能力 | P2 采用与边界 |
| --- | --- | --- |
| [Adobe Animate Library](https://helpx.adobe.com/animate/desktop/multimedia-and-video/library.html) | 资源定义复用、分类组织、按名称/类型/使用情况排序、外部库拖入 | 学习定义和实例分离、类型标识、引用信息、资源组织；不新建文件夹/外部库协议 |
| [Premiere Project Views](https://helpx.adobe.com/uk/premiere/desktop/get-started/customize-the-project-panel/customization-options-for-the-project-panel.html) · [Icon View](https://helpx.adobe.com/premiere/desktop/get-started/customize-the-project-panel/customize-icon-view-in-project-panel.html) · [List View](https://helpx.adobe.com/in/premiere/desktop/get-started/customize-the-project-panel/customize-list-view-in-project-panel.html) | 缩略图与列表切换、媒体属性排序、预览、按需求显示元数据 | 视觉素材网格、音频列表、顶部筛选/排序/视图工具、详情渐进披露；hover scrub 仅作为交互参考，不默认自动播放 |
| [Blender Asset Browser 手册](https://docs.staging.blender.org/manual/en/latest/editors/asset_browser.html) · [文件浏览器源码](https://github.com/blender/blender/blob/main/source/blender/editors/space_file/file_ops.cc) | 手册确认 Ctrl 增减、Shift 区间、缩略图大小与浏览方式；已定位文件选择源码，但未完整追踪所有分支 | 学习行为，不复制 Blender GPL 源码，不扩大到目录、在线资产或框选 |
| [Godot ItemList 稳定文档](https://docs.godotengine.org/en/stable/classes/class_itemlist.html) · [ItemList 源码](https://github.com/godotengine/godot/blob/master/scene/gui/item_list.cpp) · [FileSystemDock 源码](https://github.com/godotengine/godot/blob/master/editor/docks/filesystem_dock.cpp) | 同一列表可有多列/图标模式；Ctrl/Shift 选择、右键、激活；ItemList 的 defer_select_single / shift_anchor 区分点击与拖动；Dock 切换模式保存选区、按身份核对异步缩略图回填、原位编辑 | 主要开源行为参考。C++ 控件不直接移植到 React；采用等价的小型状态模型，若实际移植 MIT 代码保留许可与版权，准确更新 THIRD_PARTY_NOTICES.md |
| [Spine Images](https://us.esotericsoftware.com/spine-images) | 多图选择、一起拖入视口创建附件 | 证明批量入场的创作价值，不证明 Panda 已具备等价原子批量命令 |
| [Radix Context Menu](https://www.radix-ui.com/primitives/docs/components/context-menu) · [React Spectrum Selection](https://react-spectrum.adobe.com/selection) | 前者提供定位、键盘、焦点和碰撞处理；后者提供按 ID 的选择语义参考 | Panda 已有 Radix 依赖与 P1 模式，直接复用；不新增 React Spectrum/React Aria 依赖。未完整读取 React Spectrum 选择源码，不声称可直接移植其实现 |

商业产品仅参考公开行为，未获得/采用其私有源码。外部源码链接为本次读取的上游分支路径，非固定上游 SHA；若施工需要移植具体代码，届时固定供体提交及许可。本文没有引入第三方代码。

## 3. Panda 现有能力与缺口

| 需求 | 现有接线及证据 | 裁定 |
| --- | --- | --- |
| 七分类、检索、用途筛选 | [AssetLibrary](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/features/assets/AssetLibrary.tsx#L269-L310) 已映射角色/道具/背景/音频/动作/动画/全部；[selectors](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/stores/assetLibrarySelectors.ts#L258-L325) 搜索名称、上下文、图片关键词和动画来源 | 直接复用分类定义及 selector，重整入口。动作预设属于独立集合；全部保持现有资源/动画语义，不凭空混入可执行预设或隐藏 FLA 内部帧 |
| 网格/列表、排序、滚动 | [AssetGrid](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/features/assets/AssetGrid.tsx)、[AssetCard](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/features/assets/AssetCard.tsx) 已共用内容；selector 默认按中文 locale 名称及 ID 排序；当前 docked 误共用分页 | 保留现有默认排序，补按名称/类型/可靠来源顺序的 UI 排序；无可信导入时间字段时不假造时间戳。仅 docked 切连续滚动，保留有效非 docked 分页消费者 |
| 单选/多选 | [AssetLibrary](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/features/assets/AssetLibrary.tsx#L360-L367) 当前单条 itemSelection，[AssetGrid](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/features/assets/AssetGrid.tsx#L73-L108) 只接 selectedItemId；动作另有局部 selection | 新增最小局部集合选择模型，详见第4节 |
| 右键与更多 | [ShotObjectMenu](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/features/shots/ShotObjectMenu.tsx) 使用 Radix ContextMenu/DropdownMenu，共用命令渲染；现素材菜单绑在底部触发器 | 复用 P1 的成熟模式、现有 Radix 依赖和 tokens，避免全局重构 |
| 入场、拖放 | [activateItem](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/features/assets/AssetLibrary.tsx#L684-L715) 调用 audioClipStore.create 或 layerStore.createFromAsset；[AssetDropPayload](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/features/assets/AssetDropPayload.ts) 已有受控 payload 与动画项目实例/目标合同 | 保留现有正式消费者和单项路径；多选拖动按 Q56 收敛到真实起拖项。不能突破图片播放头须在起点、视频不支持入场等现有合同 |
| 三类导入 | [ResourceActivityDock](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/shell/ResourceActivityDock.tsx#L684-L699)， [AssetImportPanel](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/features/assets/AssetImportPanel.tsx)， [FLA/跨工程会话](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/features/assets/AssetLibrary.tsx#L882-L962) | 直接复用，普通导入主按钮、其余下拉、原生文件拖入；保留取消、后台回执、元数据刷新 |
| 图片名称与批量编辑 | [AssetService](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/domain/services/AssetService.ts#L40-L74)、[BatchImageControls](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/features/assets/BatchImageControls.tsx#L7-L73)、[BatchRenameFields](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/features/properties/BatchRenameFields.tsx) | 已有单项/批量域命令、命名预览、分类/关键词；把独立复选框选区接入真实素材选区，F2/菜单原位编辑。保留共享命名逻辑 |
| 未引用、物理删除 | [BatchImageControls](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/features/assets/BatchImageControls.tsx#L58-L71) 调用 scanAssetReferences；[删除请求](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/shared/asset-delete-api.ts#L33-L60) 单 assetId；[Main 删除服务](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/main/services/AssetDeleteService.ts) 重新检查引用/持久事务；[renderer 回执](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/features/assets/applyAssetDeleteResponse.ts) | 筛选按真实资产 ID 去重扫描，不新增级联删除；对象菜单沿用正式确认与回执。当前删除会清空 History，不改为伪 Undo |
| 图片/异常详情 | [AssetDetails](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/features/assets/AssetDetails.tsx) 有图片预览、引用展开、名称/用途/关键词表单、错误状态和草稿保护 | 保留原有详情子视图并紧凑化。名称原位编辑仍消费同一域命令；详情草稿冲突、保存与取消语义保留 |
| 动画、动作 | [AnimationLibraryPanel](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/features/assets/AnimationLibraryPanel.tsx#L479-L619)、[ActionPresetPanel](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/features/actions/ActionPresetPanel.tsx) | 动画复用正式求值和现有预览器、原生定义副本/删除能力；动作继续打开应用流程，不混同入场，不让不支持多选批量命令的对象出现假操作 |
| 音频试听 | [受控 readAudio/getAudioInfo preload](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/preload/index.ts#L397-L423)、[IPC](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/main/ipc/register-asset-library-ipc-handlers.ts#L251-L309)、[Main AssetPreviewAudioService](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/main/services/AssetPreviewAudioService.ts#L310-L405)、[请求/响应契约](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/shared/asset-preview-audio-api.ts#L5-L51) | 读取服务、格式/体积/身份验证成熟，补素材级单播放器及生命周期即可。现 AssetDetails 音频只显示图标，没有现成素材试听 UI |
| 缩略图 | [AssetCard](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/features/assets/AssetCard.tsx#L199-L210) 已使用 lazy decoding/加载，已有 Main 缓存、重建与错误处理 | 优先复用。分页改连续滚动后，实测读/解码请求是否因完整结果暴涨；按需只加载可见/近视口资源，确有瓶颈再引入虚拟化 |

## 4. 三个关键技术决策建议（由 To Spec 固化）

### A. 局部选择模型，而非第二套业务 store

AssetLibraryItem.id 是浏览条目身份，可能为 asset:、audio:、expression:、character-direct:、animation:；同一 asset.id 可有不同角色表情/投放上下文。[实际 selector](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/stores/assetLibrarySelectors.ts#L156-L243)。
- 用 projectIdentity（root + project.id + projectInstanceId）绑定 selectedItemIds、anchorId、focusedId；选择、菜单目标、预览与详情草稿分离。网格/列表消费同一份选区；不改舞台/时间轴 selectionStore。
- 以当前排序/过滤后的稳定条目 ID 列表作为 Shift 区间及 Ctrl+A 输入。过滤后取交集、锚点失效后从当前焦点或新目标开始；切换工程/同工程重开清空，不复用旧 DOM 索引。
- 右键已选项保留集合；右键未选项切换单选；菜单命令携带固定目标，并在执行时核对项目实例、对象仍存在及实际能力。拖拽时按 Q56 使用真实起拖项；交互按钮/输入不误触入场或起拖。文本输入的 Ctrl+A、F2、输入法组合态不被全局快捷键截获。
- 投放用 item.entry.dropPayload，保留表达式、角色等上下文；元数据/物理删除/引用扫描用真实 asset.id。批量命令将图片资产去重后排序，使用同一 Map 更新，不重复编号或处理。同一素材在多个表情条目出现时，操作范围仍是实际素材，不是表情引用的删除。
- mixed selection 只开放所有目标都支持的命令，批量图片管理一次合法提交一次 History，净零/取消不写入；动作/动画保留各自真实语义，只有共享选择/浏览交互统一。
- 当前动作预设另有选择状态；实现统一选择行为不等于跨分类保持一个不适用的选区，更不等于授权批量应用动作。

### B. 单资源试听：直接接现有 Main 读取接口

现有 readAudio 用 projectRoot + assetId + sha256，返回 Uint8Array 与 MIME；支持 WAV/MP3、最多 64 MiB；getAudioInfo 支持读取前检查。[契约](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/shared/asset-preview-audio-api.ts)。禁止绕过正式桥接直接从 renderer 读任意磁盘路径。
- 最小方案：主动触发试听 -> 受控读取 -> Blob/Object URL -> 单个 HTMLAudioElement（play/pause/ended/error）或复用现有合适的 Web Audio 原语。HTMLMediaElement.play 的 Promise 需处理真实失败：[MDN](https://developer.mozilla.org/en-US/docs/Web/API/HTMLMediaElement/play)。
- 不直接挂整套 [productPreviewAudio](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/shell/productPreviewAudio.ts#L34-L117)：其主要合同为镜头时间、片段、混音和正式播放同步。已有 [web-audio-runtime](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/src/renderer/preview/web-audio-runtime.ts) 是 URL 输入的播放运行时，可参考其停止/释放，不直接当作素材读取 API。
- 单个素材试听状态 idle/loading/playing/paused/error；切换素材、工程、面板关闭/隐藏、正式舞台播放开始即停止；异步返回需校验请求代次与项目实例，旧请求不得覆盖/启动新预览。暂停/结束/更换时按实际资源生命周期释放 URL、监听及播放器；拒绝错误/超限只影响该素材。
- 动画现有独立预览器继续使用正式求值及播放控制，与音频共享局部预览互斥语义即可，不建立第二正式 playback owner；图片预览独立且不写项目。试听不要求先创建镜头/音频片段，不修改播放头、selection、History、dirty/revision。
- 长音频超过现有安全读取限制的局部降级与实际支持格式保持现合同，若需要流式试听另行明确范围；本轮不扩 IPC。

### C. 批量能力的实际边界

- 批量重命名/用途/关键词：现有 updateImageAssetsAuthorMetadata 接收 Map，校验所有目标并生成一个 Project；复用成功后一次 updateProject。按真实 asset.id 去重，保留现有草稿和失败校验。未引用筛选只扫描真实素材资源，不声称扫描可删除的动画定义；有项目变更即失效并按需重算。
- 批量删除：当前 Main 合同每次只有一个 assetId，涉及引用校验、文件事务、revision 和回执。没有在已核对正式路径中找到安全原子多素材物理删除入口；不循环调用 deleteAsset 制造半成功状态。建议按 Q47 本轮暂缓。
- 批量入场：现有单项音频及图层 store 有独立提交，动画 payload 也是单定义。Spine 的成熟交互证明需求有价值，但未在所查入口确认现成、适用于异构素材的原子批量投放命令。现有阵列/批量布局功能不直接等价。建议本轮暂缓，保留未来研究入口，不新增死按钮。
- 普通元数据编辑和物理删除语义不同：前者遵守一次撤销，后者沿用现有确认、引用检查和历史清理，不能宣称物理文件可撤销。

## 5. 推荐施工切片（不新建竞争分支/PR）

| 切片 | 完整交付 | 依赖与验收重点 |
| --- | --- | --- |
| P2-S01 浏览器与导入工具栏 | 七分类同层、搜索筛选、默认视图、排序、记忆会话偏好、连续滚动、缩略图/列表和 split import | 无新增业务域；260/220px 为代表性宽度，正常滚动，真实文件/FLA/跨工程导入仍可用；大量素材下检查请求量，复用缓存/按需加载。动作分类保留正式工作流 |
| P2-S02 对象选择和菜单 | 局部选区/焦点/锚点、Ctrl/Shift/Ctrl+A、实际右键与更多、单项双击和拖拽 | S01 可见顺序；跨视图、过滤、右键已选/未选、输入控件、同工程重开、真实拖入舞台/时间轴；只暴露已接通能力。菜单按后续切片逐步补齐 |
| P2-S03 管理能力 | 图片 F2/原位重命名、真实选区批量编辑、未引用筛选、安全单项删除入口 | S02 真实目标身份；重复表达式条目去重、净零/取消/无效不写、一次正式事务、删除引用失败与回执；废弃重复复选框 UI |
| P2-S04 预览及详情 | 图片放大、单音频试听、现有动画预览、紧凑详情、媒体生命周期与草稿保护 | S02 菜单，S03 名称编辑协同；真实 WAV/MP3、超限/缺失、切换/关闭/正式播放、旧异步返回、动画正确帧及详情返回焦点/滚动 |
| P2-S05 联验与规范 | 动作/动画浏览统一收尾、真实项目综合体验、旧 UI 样式/入口退役、DESIGN.md 增量沉淀 | 前四片；保留非 docked 真实消费者、共享业务与正式导入。OWNER 实机认可后才将新范式标为已验证 |

建议保持原五片；P1 旧英文断言/最终视觉确认随线并行，不阻塞 P2。此前 P1 CI 失败是既有反馈合同测试与新版 AGENTS.md 文本不匹配；已有 Windows 产品化 [#1545](https://github.com/Cognitive-Architect/panda-stage/pull/1545) 可参考其定点修法，不在本 Research 改测试。跨并行 PR 的 DESIGN.md 等共享路径开工刷新冲突，保护其他成果。不要以本报告提前授权全部施工。

## 6. DESIGN.md 与退役

[现行 DESIGN.md §8.1](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/DESIGN.md#L242-L253) 的稳定操作槽、对象菜单共用命令、紧凑原位编辑、焦点返回、错误状态与缩略图稳定几何均可复用；不要直接把镜头 16:9 缩略图或双击重命名规则机械套到素材。遵守全部六条红线。
- 网格素材按比例 contain，不套多层卡片，透明背景低干扰棋盘格，单行名称省略；列表类型字段按需出现。缩略图/错误状态不挤动几何；操作槽仅必要时出现。
- 旧 footer 菜单和独立放入按钮、旧批量复选框选区、冗余卡片样式和重复 docked 导入入口在新功能真正接通后退役。AssetCard/AssetGrid/AssetDetails/AssetImportPanel 等仍有实际职责，按消费者核对再定点清理；不直接删整个文件夹，不依赖 repo-cleanup skill。
- 最终沉淀 Thumbnail Grid、Multi Selection、Batch Actions、Filter Toolbar、Media Preview、Resource Details 的已验证部分；不预先新建统一组件框架，不在研究阶段修改 DESIGN.md。

## 7. 最小验证与研究边界

遵循 [AGENTS.md](https://github.com/Cognitive-Architect/panda-stage/blob/091db3a361041d96c00ae2759191aa5696d87d7e/AGENTS.md#L98-L155) 验证矩阵。施工方优先复用 asset-library-selectors、asset-library-components、asset-library-contracts、asset-author-metadata、asset-delete、asset-preview-audio-service 等现有测试；必要新增选择纯逻辑、真实菜单/拖放、试听生命周期用例。不编造全量测试、强制 Hash、重复 CI 或自动 UAT。

研究完成证据：公开官方文档和 Godot ItemList/FileSystemDock 实际源码已读取；Blender 文件选择源码已定位但未追踪完整实现；Panda 固定 SHA 的 renderer、domain、main、preload、共享协议和设计/代理规范已定向核查。未在 Windows Electron 运行、未做性能基准、未独立跑测试、未证明整个仓库绝无其他批量实现。未获得独立研究子代理执行能力，使用当前会话完成研究。所有具体像素、性能阈值、排序可用字段、完整动作与动画多选细节、试听 UI 接线以 To Spec 和定向运行验证为准。Q30–Q62 已提供足够产品方向，无需重新 Grilling；若后续发现实质冲突才局部裁决。

**下一步：To Spec，整合本文与 Q30–Q62，形成 RF-P2 正式功能合同；随后 To Tickets。**
