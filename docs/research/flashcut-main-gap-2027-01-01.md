# 闪剪合入主线后的施工差额 · 2027-01-01

以 [#2712](https://github.com/Cognitive-Architect/panda-stage/pull/2712) 合并点 [43c3526f](https://github.com/Cognitive-Architect/panda-stage/commit/43c3526f2559f0cbb81d965d9fd328fa5fecdc82) 为准。按 [#2688](https://github.com/Cognitive-Architect/panda-stage/issues/2688) 和 [提速规格](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/docs/flashcut-performance.md) 对照源码与回执。[合并前返修](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8268748670)只补了定向回归，以下沿用原版本实测，未另跑安装版。

**合并后更新**　[#2702](https://github.com/Cognitive-Architect/panda-stage/pull/2702) 已合入 [0b54362a](https://github.com/Cognitive-Architect/panda-stage/commit/0b54362abb566b4954f7c60f07758357ae28b39f)。[整单新建 #2660](https://github.com/Cognitive-Architect/panda-stage/issues/2660#issuecomment-8269250115) 满足四项验收，原清单累计已关 25 张，余 34 张功能票和 3 张验收票。下文以 #2712 合并当时的清点为准，最新状态见[路线图](https://github.com/Cognitive-Architect/panda-stage/issues/2688)。

## 交接结论

截至上述合并点，[提速八票](https://github.com/Cognitive-Architect/panda-stage/issues/2688)已有代码进入主线，只有 #2704 达到整张票的关票条件。原清单和提速票分开计数。**两条整集流程都达到十倍**才结算总体目标。[#2680](https://github.com/Cognitive-Architect/panda-stage/issues/2680)等导演本人签收，[#2681](https://github.com/Cognitive-Architect/panda-stage/issues/2681)长测暂停，[#2682](https://github.com/Cognitive-Architect/panda-stage/issues/2682)总核对保留。

## 出片

| 票与原始回执 | 同条件结果 | 尚需解决 |
| --- | --- | --- |
| [#2704 分层版](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8256059390) | 8,345 帧。按已同意的单份有效旧基线 1,611.475 秒与新版三轮中位 113.588 秒比较，**14.19 倍** | 已关。这个数字只适用于同一分层版从提交至发布 |
| [#2705 换录](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8268691074) | 第 19–21 镜原长换录，前次 8.684 秒，本次 **7.475 秒**。复用 6,313 帧，重编 388 帧 | 到 5 秒还差 2.475 秒。窗口重开降至 1 毫秒，旧片恢复仍花 1.229 秒。先核对提交触发的编辑退让，再看末检和新画格压缩 |
| [#2706 首次渲染](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8268691074) | 6,701 帧。正式画面段从 38.220 秒变为 **39.628 秒**。4,088 实送、2,421 折叠、192 同单复用 | 到 15 秒还差 24.628 秒。绘图累计降 23.2%，编码累计增 13.5%。分别量绘制、压缩和声音的重叠，保留原片运动和音质 |

[提交入口](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/src/main/index.ts#L485-L510)会刷新前台活动时间，[前台策略](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/src/main/services/ArsenalForegroundActivity.ts#L119-L134)在 750 毫秒内标记编辑中。[取回与送编并行](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/src/main/services/export-direct-batch.ts#L501-L506)只在平衡模式、内存充足时启用。这里是待实测的原因。真实输入、播放和低内存仍需让路。

## 原底账与中断现场

按 [原 62 票索引](https://github.com/Cognitive-Architect/panda-stage/pull/2683) 与[逐票底账](https://github.com/Cognitive-Architect/panda-stage/issues/2688#issuecomment-8242217800)复核 GitHub 状态，已关 24 张。未关的 35 张功能票和 3 张验收票如下。各组可直接查原票条件，避免把局部回执当成全票完成。

| 方向 | 未关原票 |
| --- | --- |
| 演员 | [#2630](https://github.com/Cognitive-Architect/panda-stage/issues/2630)、[#2631](https://github.com/Cognitive-Architect/panda-stage/issues/2631)、[#2632](https://github.com/Cognitive-Architect/panda-stage/issues/2632)、[#2635](https://github.com/Cognitive-Architect/panda-stage/issues/2635)、[#2636](https://github.com/Cognitive-Architect/panda-stage/issues/2636)、[#2653](https://github.com/Cognitive-Architect/panda-stage/issues/2653)、[#2654](https://github.com/Cognitive-Architect/panda-stage/issues/2654) |
| 授权与恢复 | [#2638](https://github.com/Cognitive-Architect/panda-stage/issues/2638)、[#2639](https://github.com/Cognitive-Architect/panda-stage/issues/2639)、[#2640](https://github.com/Cognitive-Architect/panda-stage/issues/2640)、[#2641](https://github.com/Cognitive-Architect/panda-stage/issues/2641)、[#2642](https://github.com/Cognitive-Architect/panda-stage/issues/2642)、[#2667](https://github.com/Cognitive-Architect/panda-stage/issues/2667) |
| 声音与表演 | [#2644](https://github.com/Cognitive-Architect/panda-stage/issues/2644)、[#2645](https://github.com/Cognitive-Architect/panda-stage/issues/2645)、[#2646](https://github.com/Cognitive-Architect/panda-stage/issues/2646)、[#2647](https://github.com/Cognitive-Architect/panda-stage/issues/2647)、[#2648](https://github.com/Cognitive-Architect/panda-stage/issues/2648)、[#2649](https://github.com/Cognitive-Architect/panda-stage/issues/2649)、[#2650](https://github.com/Cognitive-Architect/panda-stage/issues/2650)、[#2651](https://github.com/Cognitive-Architect/panda-stage/issues/2651)、[#2652](https://github.com/Cognitive-Architect/panda-stage/issues/2652) |
| 整集制作 | [#2657](https://github.com/Cognitive-Architect/panda-stage/issues/2657)、[#2659](https://github.com/Cognitive-Architect/panda-stage/issues/2659)、[#2660](https://github.com/Cognitive-Architect/panda-stage/issues/2660)、[#2661](https://github.com/Cognitive-Architect/panda-stage/issues/2661)、[#2662](https://github.com/Cognitive-Architect/panda-stage/issues/2662)、[#2663](https://github.com/Cognitive-Architect/panda-stage/issues/2663)、[#2664](https://github.com/Cognitive-Architect/panda-stage/issues/2664)、[#2666](https://github.com/Cognitive-Architect/panda-stage/issues/2666) |
| 出片与审片 | [#2673](https://github.com/Cognitive-Architect/panda-stage/issues/2673)、[#2674](https://github.com/Cognitive-Architect/panda-stage/issues/2674)、[#2675](https://github.com/Cognitive-Architect/panda-stage/issues/2675)、[#2676](https://github.com/Cognitive-Architect/panda-stage/issues/2676)、[#2677](https://github.com/Cognitive-Architect/panda-stage/issues/2677) |
| 验收 | [#2680](https://github.com/Cognitive-Architect/panda-stage/issues/2680)、[#2681](https://github.com/Cognitive-Architect/panda-stage/issues/2681)、[#2682](https://github.com/Cognitive-Architect/panda-stage/issues/2682) |

- [#2702](https://github.com/Cognitive-Architect/panda-stage/pull/2702) 的 11 个提交包含按源版本接回选角、缺项准备记录和断线后按原号取回。合并点尚未带入这些改动。两处冲突涉及素材导入和 512 项容量，旧版退单记录限 100 项，需同批处理。
- 在 #2702 之上，本机还有一组 12 个提交，包含[跨进程保存保护](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8245904850)、[批次别名](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8245757848)、[补拍与调序](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8245999112)和[镜头区授权数量](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8246314096)。先按这组汇合版本续做，避免重复搬入它的前序分支。
- [补件授权来源](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8246311605)另有七份未提交修改。用拦截服务测试授权边界。[制作中打开目标工程](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8246317378)还缺实际交回和重开确认。

## 制作、复用与质检

### [#2707 整集制作单](https://github.com/Cognitive-Architect/panda-stage/issues/2707)

- **已验**　以下两项在 [#2702](https://github.com/Cognitive-Architect/panda-stage/pull/2702) 分支上完成。[安装版 50 镜](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8246118324)能接手两名演员与 50 段原录音，第 8 镜四项手改保存重开后仍在。[原任务可查回](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8246364794)，仍有 9 镜授权待核。
- **差额**　`episode.compile` 的 [v2 新建](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/src/main/services/EpisodeProductionService.ts#L693-L713)按实测音长排镜。[额外要求](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/src/domain/scene/mixedEpisodeCompile.ts#L119-L123)一律标为未支持，[本地更新](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/src/domain/scene/mixedEpisodeCompile.ts#L52-L86)限镜名和未录音文字。[第 8 镜七项要求](https://github.com/Cognitive-Architect/panda-stage/issues/2659#issuecomment-8245061697)仍只有原文与缺项提示。
- **下一步**　先让第 8 镜明确指定的动作和时序进入正式候选，核对执行、撤销、重开及其余 49 镜。50 镜另计装配核心 ≤1.5 秒、含准备与保存的完整用时、主要决策 3–5 轮及实际调用、查号、脚本、人工和重试。

### [#2708 FLA 与演员装配](https://github.com/Cognitive-Architect/panda-stage/issues/2708)

- **已验**　[拆层与陌生演员定向用例](https://github.com/Cognitive-Architect/panda-stage/issues/2708#issuecomment-8251348802)通过，后续[复核缩放中心和换姿定位](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8253777721)。`episode.produce` [逐人装配](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/src/main/services/EpisodeProductionService.ts#L881-L899)，[回执只记单人总耗时](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/src/main/services/EpisodeCastService.ts#L133-L158)。
- **差额与下一步**　[眼嘴仍按固定路径序号拆分](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/src/main/services/EpisodeCastService.ts#L201-L217)，[附加表情组](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/src/main/services/EpisodeCastService.ts#L268-L286)靠姿势别名 `sis_stand` 区分。先用同一演员换别名对照，再按明确表情来源选组。安装版用一名陌生演员验侧脸、独立嘴、前景及手修重开。四份原片 FLA 加原表情库冷装分记查拆 ≤60 秒、对齐 ≤30 秒，最终合计 ≤3 秒，热取另报。

### [#2709 增量配音](https://github.com/Cognitive-Architect/panda-stage/issues/2709)

- **已验**　`episode.produce` 走 [Windows 本机配音](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/src/main/services/EpisodeProductionService.ts#L305-L319)，按[实际读词去重并保留已完成录音](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/src/main/services/IncrementalTtsService.ts#L193-L251)。[集成用例](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/tests/integration/episode-production-speech.test.ts#L95-L119)用替身 WAV，[调速与混音回归](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8253777721)已过。
- **差额与下一步**　[通用外部任务恢复](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/src/main/services/IncrementalTtsService.ts#L640-L685)与上述本机入口分开，v2 新建接现成录音。先用同批安装核对字幕、换词、长句、心声和恢复旧稿的[新增句数](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/src/main/services/EpisodeProductionService.ts#L905-L914)，对片检查[最多 1.05 倍的保调、口型与原音回退](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/src/main/services/episode-timeline.ts#L25-L35)。同授权、同服务新合成 50 句至录音可用 ≤15 秒待测，计外部等待，混音另计。

### [#2710 跨集复用与后台预渲染](https://github.com/Cognitive-Architect/panda-stage/issues/2710)

- **已验**　[同源演员与三个动作](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8244318597)在已有对应演员的工程中新增文件为零。[后台准备](https://github.com/Cognitive-Architect/panda-stage/issues/2673#issuecomment-8229522543)已验一个连续范围。整集新建仍[逐人导入姿势](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/src/main/services/EpisodeCastService.ts#L133-L139)，[表情图片命中](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/src/main/services/EpisodeCastService.ts#L178-L193)只省栅格化。
- **差额与下一步**　[默认允许后台准备](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/src/main/index.ts#L759-L779)，实际要点[后台准备](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/src/renderer/shell/ExportResourceControls.tsx#L126-L133)或发 `export.idle` 的 [schedule](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/src/main/services/IdleRenderService.ts#L286-L307) 才建任务。先在另一个新工程核对未变演员导入数，再用同一片段串行对照首次导出、重开原样复导（省 ≥95%）、末尾改一键（省 ≥80%）、只换配乐（零重绘）。同样前台操作下对照开关，分报[预热、命中、净节省](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/src/main/services/IdleRenderService.ts#L343-L350)、让路、内存与磁盘。

### [#2711 增量质检](https://github.com/Cognitive-Architect/panda-stage/issues/2711)

- **已验**　[六帧用例](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/tests/unit/delta-visual-qa.test.ts#L203-L303)模拟改单镜只重取 L20，并复查 L17 上下文。[正式取图](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/src/main/services/storyboard-qa.ts#L10-L38)按已审标识跳过未变帧，[命令集成](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/tests/integration/desktop-automation.test.ts#L1008-L1025)覆盖缺帧和复用。
- **差额与下一步**　`observe.storyboard` 的[缺帧重试](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/scripts/panda-live.cjs#L1078-L1085)漏传 `qaByShot`，先仅保留缺帧镜头的已审标识与导演例外。[命令回执](https://github.com/Cognitive-Architect/panda-stage/blob/43c3526f2559f0cbb81d965d9fd328fa5fecdc82/scripts/panda-live.cjs#L1099-L1102)只计总览，完整复核时间为空、AI 观察数为零，缺重复取图数。用安装版同查 L08、L17、L20、L28、L40、L49，再只改 L20，记录取图数、观察次数和完整复核时间，首档 ≤20 秒、最终 ≤2 秒。
