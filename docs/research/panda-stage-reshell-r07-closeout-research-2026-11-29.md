# Project ReShell · R07 收官实施研究

日期：2026-11-29｜Owner 已授权 R07；本轮研究，不分票、不施工、不宣称 R07 PASS。
研究源码：`add87854c69cbfe727967a9c70e3d8c4fd67c0d5`（R06 技术 PASS）；母路线图 #1419，唯一 Draft 母 PR #1423，分支 `refactor/reshell-ui2`。
依据：[母路线图](https://github.com/Cognitive-Architect/panda-stage/issues/1419)、[R06-FIX 回执](https://github.com/Cognitive-Architect/panda-stage/issues/1509#issuecomment-7255480393)、[DESIGN.md L442-L461](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/DESIGN.md#L442-L461)、[AGENTS.md](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/AGENTS.md)。

## 1. 结论

先关闭 R05 的两个具体 P3 与 FLA 异常事务证据缺口，再按生产入口退役旧 UI，最后以清理后的正式构建执行核心创作、保存重开、输出及 Owner Windows UAT。R07 不是重写引擎、全仓死代码清扫或再审美选型。此前 R06 正常 Graphic 导入/装配已经补验，不重复立项。并行时以共享代码冲突为实际约束，而非把所有票强行串行。

## 2. 旧壳清理：按真实消费者判断，而非按命名

### 2.1 已确认的正式路径

[EditorShell.tsx L2967-L3055](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/shell/EditorShell.tsx#L2967-L3055)：Dockview 挂载 LeftWorkspace(docked)、独立图层、CanvasWorkspace、RightWorkspace + embedded RightInspector(shellMode=landscape)、曲线及 TimelineDock(docked, desktop)。根节点固定 desktop（L2846）。旧 shell 不再是正式主路由。

| 对象 | 研究结论与最小实施 |
| --- | --- |
| LegacyCompatibilityActivity | #1499 已从 LeftWorkspace 移除；是优先退役候选。删除前按当前 checkout 搜索生产及测试消费者；同步废弃旧宿主的源码断言和专属 CSS。 |
| BottomWorkspace | 现 EditorShell 直接挂 TimelineDock，旧 BottomWorkspace 的高度管理与新 Dockview 重复；可成组退役旧组件、仅旧壳使用的尺寸函数/状态/样式，先核对 timelineUiStore 仍被新版消费的 expanded、时间、选择、播放状态。 |
| AdaptiveWorkspaceSwitcher / adaptiveEditorShell | 竖屏导航、orientationchange 和 Cloud Touch 路由算法是退役候选；但 EditorShellLayoutMode 类型仍由共享组件引用。先移除旧分支，再简化类型，保留真正桌面窄窗口测量。 |
| LegacyWorkspace | 仍被 ProjectToolsDrawer L240 正式调用，包装 ActionPresetPanel；不能直接删除。把业务组件直接挂到正式工具宿主、迁移仍必要的 wrapper 样式/testid，或仅重命名后再删旧包装。 |
| PortraitPropertiesSections | RightInspector L449/453、819–829 仍使用；正式 EditorShell 明确传 landscape，因此名字像移动端但仍属于新版属性。保留业务，剥离仅移动专用分支，必要时改名。 |
| CSS legacy-slices / compat | styles.css 仍 import 许多旧切片，名字不能证明无消费者。先删除确认仅作用于旧路由的选择器；混合文件保留真实 canvas、角色、FLA、字幕等规则，不整体按目录删除。 |

来源：[LegacyCompatibilityActivity.tsx](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/shell/LegacyCompatibilityActivity.tsx)、[BottomWorkspace.tsx](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/shell/BottomWorkspace.tsx)、[adaptiveEditorShell.ts](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/shell/adaptiveEditorShell.ts)、[AdaptiveWorkspaceSwitcher.tsx](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/shell/AdaptiveWorkspaceSwitcher.tsx)、[ProjectToolsDrawer.tsx L234-L241](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/shell/ProjectToolsDrawer.tsx#L234-L241)、[RightInspector.tsx L805-L850](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/shell/RightInspector.tsx#L805-L850)、[styles.css](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/styles.css)、[timelineUiStore.ts](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/features/timeline/timelineUiStore.ts)。以上候选未完成全分支引用扫描，不等于已证明可删除。

### 2.2 新发现：资源库还有空的「兼容工具」入口（高置信度源码推导）

LeftWorkspace L90–111 构造 React Fragment projectUtilities，即使 docked 导致内部 ProjectRecoveryPanel 不渲染，Fragment 对象仍为真。正式 EditorShell 传 docked 而不传 shellMode；ResourceActivityDock L632–647 因 auxiliaryContent 为真渲染兼容工具按钮；点击切换 showCompatibility，L823 隐藏 AssetLibrary，L902–905 显示空 Fragment。原 #1499 验证器检查旧组件未挂载而非扳手入口不存在。

最小修法：正式 docked 路径取消空 auxiliaryContent，随旧宿主退役删除无消费者的兼容按钮/state/容器；确保真实恢复仍由 EditorShell 顶区、Project Center、FLA 恢复入口承载。定点验证素材浏览、导入、角色入口与恢复；不新建替代菜单。

来源：[LeftWorkspace.tsx L90-L118](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/shell/LeftWorkspace.tsx#L90-L118)、[ResourceActivityDock.tsx L632-L647](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/shell/ResourceActivityDock.tsx#L632-L647)、[ResourceActivityDock.tsx L822-L848](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/shell/ResourceActivityDock.tsx#L822-L848)、[ResourceActivityDock.tsx L902-L905](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/shell/ResourceActivityDock.tsx#L902-L905)、[EditorShell.tsx L2872-L2929](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/shell/EditorShell.tsx#L2872-L2929)。尚未实机复现。

### 2.3 批处理办法：复用 Knip / repo-cleanup，不另写清理器

本 HEAD 没有已提交的 Knip 配置或 package devDependency；可复用施工端已安装工具（先核实可用）。Knip 官方 [Production Mode](https://knip.dev/features/production-mode)、[配置 entry/project](https://knip.dev/guides/configuring-project-files)、[处理发现](https://knip.dev/guides/handling-issues) 支持先查生产不可达文件（例如 `knip --production --files`），再查测试/脚本引用；正确识别 Electron Main、四个 preload、Vite renderer/hidden/parser/snapshot HTML 入口和动态加载。仅在配置确实遗漏入口时补临时配置，不增加正式依赖或全局门禁。CSS、静态资源、原生/动态入口及脚本 manifest 还需用局部文本搜索核对，不把 Knip 报告当自动删除清单。

已有旧测试仍直接读取被替代文件：[editor-shell-adaptive.test.ts L15-L92](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/tests/unit/editor-shell-adaptive.test.ts#L15-L92) 仍要求 Cloud Touch 默认行为；[editor-shell-layout.test.ts L74-L103](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/tests/integration/editor-shell-layout.test.ts#L74-L103) 仍读取旧兼容宿主，L188/208 仍读取 BottomWorkspace。按合同一次批量删除只描述已退役 UI 的断言，保留或迁移唯一 owner、布局不写 Project、撤销、IPC、恢复等有效约束。同步相关 package scripts 和 [verification-manifest.json](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/scripts/verification-manifest.json)，只处理确定因旧壳退役而失效的 verifier；不重扫所有历史 gate。

## 3. P3-01：音频容量不是解码失败

[productPreviewAudio.ts L263-L268](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/shell/productPreviewAudio.ts#L263-L268) 已定义 AudioWorkingSetCapacityError；L324–363 的 readEditorClip 原样传播未取消的错误。[useTimelineAudio.ts L75-L95](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/features/timeline/useTimelineAudio.ts#L75-L95) 将任何拒绝归为 unavailable，加入有界 failures 集合；[TimelineDock.tsx L335-L340](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/features/timeline/TimelineDock.tsx#L335-L340) 渲染不可用，L602–605 对选中音频显示“这段音频无法解码”。因此正常媒体在工作集满时可能被错误标记，并在滚动回来时持续命中失败缓存。

推荐在现有传输层暴露容量错误分类（类型/小 predicate），hook 使用 ready/capacity/unavailable 三种结果；容量状态不进入永久失败集合，只在候选集合变化、租约释放或用户重新选中后有界重试，不在 settle 触发 render 时立即循环重试；真正文件缺失/解码失败仍保留提示。容量不足仅降级波形/局部试听，不提升音频预算、不停画面播放。继续沿用 [waveformLeasePolicy.ts L44-L74](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/features/timeline/waveformLeasePolicy.ts#L44-L74) 的并发上限及释放机制；6 是 in-flight admission 数，不是所有已完成 buffer 数。

复用 [issue886-au03-audio-working-set.test.ts](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/tests/unit/issue886-au03-audio-working-set.test.ts)、[waveform-lease-policy.test.ts](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/tests/unit/waveform-lease-policy.test.ts)、[verify-reshell-r01.cjs](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/scripts/verify-reshell-r01.cjs) 的 r05-followup、必要时 `verify:issue886-au03-audio-workset`。最小测试：容量不足与真实坏文件区分；释放可用资源后恢复，超长素材仍超预算则维持局部降级；取消/滚动/切换镜头无旧结果污染。不得额外创建播放器、解码器或放宽预算。

## 4. P3-02：Graphic definition 内部编辑时间连续性

[flaGraphicEditScope.ts L27-L47](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/features/canvas/flaGraphicEditScope.ts#L27-L47) 明确播放是暂停 scope 投影，不应丢弃有效 scope。[CanvasStage.tsx L545-L565](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/features/canvas/CanvasStage.tsx#L545-L565) 播放使 editActive=false，L695–722 随即清空 internalContext；[timelineUiStore.ts L228-L277](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/features/timeline/timelineUiStore.ts#L228-L277) 下一次创建 context 在没有 prior context 时默认为 0ms。因此 definition 草稿虽保留，内部时钟及 authoringActive 可能被重置。

推荐沿用已有 timelineUiStore 和真实 scope/sessionKey：播放期间只挂起可交互视图；可选择保留有效 context 并在 TimelineDock 隐藏/禁用内部时间工具（L451–456 当前只检查 context），或保存单个带身份的恢复记录，停止时仅对仍有效的 project instance/shot/layer/animation/frame/path 恢复 time 和 authoringActive。切工程、镜头、失效节点或真正退出 scope 时清除。不要按 animationId 单独全局恢复，不增加第二套时间 store；保留正式播放求值、原位播控和编辑隔离。时间范围遵循现有内部 timeline 的合法语义，不强制缩回已有最后关键帧。

复用 [fla-graphic-internal-timeline.test.ts](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/tests/unit/fla-graphic-internal-timeline.test.ts)、[fla-graphic-internal-timeline-fix-01.test.ts](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/tests/unit/fla-graphic-internal-timeline-fix-01.test.ts) 及现有 r05 verifier。最小定点验收：进入 definition、内部时间非零/非默认 authoring 状态、播放/暂停后恢复有效时间，播放期间不写工程；切目标后不恢复旧上下文。需要真实带内部时间的 Graphic 夹具，不把 R06 静态角色夹具自动视作覆盖。

## 5. FLA 异常事务：已有现成故障注入，优先复用

[fla-character-create-recovery.ts L80-L142](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/features/fla-import/fla-character-create-recovery.ts#L80-L142) 已区分 COMMITTED、IN_PROGRESS、RECOVERY_REQUIRED、FAILED、NOT_FOUND 和身份冲突，并保存版本化 pending credential；L229–269 限定安全关闭。[FlaCharacterCreateRecoveryPanel.tsx L74-L125](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/src/renderer/features/fla-import/FlaCharacterCreateRecoveryPanel.tsx#L74-L125) 已有查询、清凭证及安全退出状态。保留这些真实数据安全合同，不以放宽锁定换 UI 顺畅。

[fla-character-create-ipc.test.ts L87-L126](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/tests/unit/fla-character-create-ipc.test.ts#L87-L126) 已使用 afterCommitBeforeResponse 注入“Main 已提交但回执丢失”。现有 [fla-f1-03-electron-acceptance.cjs L480-L492](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/scripts/fla-f1-03-electron-acceptance.cjs#L480-L492) 和 L578–611 已覆盖真实提交后丢响应与查询，命令 `verify:issue908-f1-03` 在 package.json 存在。但脚本依赖旧 Sample A 的固定本地路径与 SHA（L11–13、172–177），不能假设用 R06 新夹具直接运行，也不为通过而删除原校验。若旧样本可用，复用原验证器；否则复用其 Main fault seam，定点补在新壳现有 harness。先检验正式工作台/项目中心恢复面板，正常提交不重复创建，已提交但回执丢失能查询并重开；未提交/查询失败/身份冲突保持原有正确锁定和可操作反馈。异常事务不需要另造事务引擎；保留正式 IPC sender/schema 校验。参考 [fla-character-create-recovery.test.ts L219-L365](https://github.com/Cognitive-Architect/panda-stage/blob/add87854c69cbfe727967a9c70e3d8c4fd67c0d5/tests/unit/fla-character-create-recovery.test.ts#L219-L365)。

## 6. 最终联合验收与集成风险

建议使用一份隔离的真实 Owner 工程，必要时再用现成 fixture，完成一条核心流程：打开 → 改布局/重启恢复 → 素材/Graphic 导入 → 角色装配与图层父链 → 关键帧/相机/曲线/字幕音频 → 原位播放与独立预览 → 撤销/保存/关闭重开 → 正式 MP4 导出。恢复候选与异常 FLA 单独走故障路径，使用已有 verifier。正常/窄桌面与真实听感由 Windows Owner 确认。基于清理后的最终源码进行 AGENTS Validation Matrix（typecheck/lint/test:unit/test:integration/build，按实际触达选择 Electron verifier）；不重复构建每个 verifier，不手动 Full CI / verify:project，不新建通用门禁。旧 R06 和本研究不是最终 UAT。

R06 原集成 291 passed/4 skipped，#1509 回执 288/7。未取得跳过用例名称/实际运行条件，不能断定原因；施工端用现有日志或 targeted test reporter 补记三项即可，不修改 skip 取绿。若确有运行环境差异，按影响局部待验。

GitHub 当前 PR #1423 REST 元数据为 mergeable=false、mergeable_state=dirty；具体冲突文件尚未定位。另有 [#1408](https://github.com/Cognitive-Architect/panda-stage/pull/1408) 通用 repo-cleanup PR 仍 Open/未合并，分支 chore/repo-cleanup-2026-11-27。R07 开工时核对 main 和并行清理重叠，避免恢复已删旧物；合并前由授权施工者解决实际冲突并重新确认受影响行为。不在研究阶段擅自合并、改 base、重置分支或扩大成全仓清扫。

## 7. 建议实施票（草案，尚未创建）

- R07-A：两个历史 P3 定点收口（相互无硬依赖，可同票执行），最小实机验证。
- R07-B：FLA 未决事务及恢复表面真实验证，复用 fault seam；与 A 可并行。
- R07-C：旧桌面/Cloud Touch UI 壳、空兼容入口、废弃 CSS/测试/脚本及直接关联文档成组退役。先确认共享组件消费者，避免 #1408 已有清理重叠；A/B 不构成所有清理的硬阻塞，实际冲突部分协调。
- R07-D：清理后集成基线、最终联合技术验收、独立 Review、Owner Windows UAT；依赖 A/B/C 对应交付。技术 PASS 和 Owner PASS 单列；最后是否 Ready/Merge 由 Owner 明确授权。

## 研究边界

本轮通过 GitHub 固定提交、tree（2995 条，未截断）、相关源码/测试和官方 Knip 文档完成定向研究。未克隆仓库、未运行 Knip、未执行测试或 Windows Electron、未完成全引用扫描、未定位 PR 冲突文件。当前环境无独立后台研究代理，采用直接并行读取。只提交这份研究说明到既有 docs/research 目录；不改生产代码、母票状态或 PR 生命周期。
