# 闪剪首次出片慢在哪里 · 2027-01-01

**最耗时的是绘制、编码并保存需要新做的片段，实耗 36.305 秒，占首次画面 37.628 秒的 96.5%。** 其中最值得先查逐帧送编和段末等待。四路累计的 65.088 秒把这两项混在了一起。就像四口锅同时做菜，厨师记下的时间里还包含等菜熟，客人只等到最后一道菜出锅。[安装版回执](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8269807375) · 本地同单原始回执 `合并后实测-e8689ee7.json` 的 `installed.cold.stages`（任务 `c4980793`）

[目标 #2706](https://github.com/Cognitive-Architect/panda-stage/issues/2706) 是原片 v2、隔离冷缓存、标准 1280×720、24 fps、6,701 帧，画面 ≤15 秒。还差 **22.628 秒**。提交至发布 43.820 秒、开始至外层核验 44.443 秒另列。实测版本为 [e8689ee7](https://github.com/Cognitive-Architect/panda-stage/blob/e8689ee7a23995c13c733a0c5816426bfdd42b01/src/main/services/export-direct-batch.ts#L908-L919)。对照 [main 46458fdf 的差异](https://github.com/Cognitive-Architect/panda-stage/compare/e8689ee7a23995c13c733a0c5816426bfdd42b01...46458fdfb7f23607823ebc6d27b0603e01bcb5b4)，直绘预估已[共用分段规划](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/main/services/ExportService.ts#L590-L624)，下述工人计时与批次收尾逻辑未变。未重测主线。

## 37.628 秒如何计时

- [画面计时](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/main/services/ExportService.ts#L2024-L2046)从本次[素材准备结束](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/main/services/ExportService.ts#L2172-L2178)到[分段结果登记完成](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/main/services/ExportService.ts#L2825-L2872)。同单原始回执里，规划 1.096 秒、取回与准备 0.004 秒、处理新段 36.305 秒、拼接 0.195 秒、段检查 0.009 秒，余约 0.019 秒未单列。即使外围 1.323 秒全省掉，仍超目标。
- [处理新段的计时](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/main/services/export-direct-batch.ts#L920-L932)从取回阶段结束到拼接前，本单无取回重叠。每批先[按需给前台操作让路、分派任务并等整批返回](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/main/services/export-direct-batch.ts#L640-L718)，再[逐段还原重复画格、封装校验、写盘、按需留存，最后链接同单重复段](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/main/services/export-direct-batch.ts#L763-L864)。所以 36.305 秒也含主进程工作。
- [声音并行启动](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/main/services/ExportService.ts#L2400-L2430)，到[合流前才等它](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/main/services/ExportService.ts#L3281-L3296)。[本次](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8269807375)混音 22.568 秒，额外等声 0 秒。画面加速后声音可能开始拖慢整片交付。成片检查与等待留存还[并行用时](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/main/services/ExportService.ts#L3247-L3263) 4.560 秒，已在画面段之外。

## 4,088 帧是怎样算出的

[实测](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8269807375)和原始回执 `installed.cold.sameJobSourceStartAndRepeatStartCount` 显示，四段各 48 帧直接复用了本次已经做好的片段。剩余 6,509 个画格按[两种口径](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/main/services/ExportService.ts#L2829-L2853)分别核对。

| 口径 | 对回原片的 6,701 帧 |
| --- | --- |
| 是否重新画 | 3,910 实画 + 2,599 重用画面 + 192 整段复用 |
| 是否送编码器 | 4,088 实送 + 2,421 折叠 + 192 整段复用 |

2,421 已包含在 2,599 中。[相邻相同画面](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/export-renderer/direct-batch.worker.ts#L594-L638)在编码结构允许时只送一次，再补回重复画格。余下 **178 帧**省了重画，仍需提交，例如[嘴型甲→乙→甲可以重用第一张图](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/export-renderer/direct-batch.worker.ts#L372-L430)。即使再省下全部 178 次提交，也只占 4,088 次的 4.4%，不能按此比例直接折算秒数。

## 首集到底哪些画面一直在变

**21 个长运镜头就占了 2,942 次送编，占全片送编量的 72.0%。** 这些镜头共 2,983 帧，几乎每一帧都要送。另一个高频变化来自 18 个独立嘴图层。它们一共用了 455 个高度关键点，点与点之间都做线性过渡。哪怕背景和演员身体都不动，嘴也会逐帧改变。

### 只读回算，逐段核对

取[安装版原片](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8269807375)的《逆天宗招新第一天》v2 工程 `project.json`（50 镜、24 fps，沿用原有画布和导出设置）。按[原片分段](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/main/services/export-direct-batch.ts#L171-L305)和[正式导出时钟](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/export-renderer/evaluateExportShotAtTime.ts#L19-L47)回算，按[绘制线程的求值顺序](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/export-renderer/direct-batch.worker.ts#L516-L608)比较[画面标识](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/renderer/stage/direct-painter/frameSignature.ts#L15-L70)。全片 164 段，复用 4 段，从零计数的原片起帧 1828→1876、4397→4445、4728→4776、6200→6248 各 48 帧，与本机回执逐项相符。剩余 160 段的相邻变化及段首合计 4,088 帧。只读工程数据，没有重新渲染视频。

对同一段内相邻画面，分别检查手动相机中心、缩放、旋转和独立嘴图层的垂直缩放。按图层 ID 识别原片 `mouth_male`、`mouth_female`、`mouth_demon` 的 `transform.scaleY` 轨道。下表前四行按这两项是否改变分组，各行互斥。同一帧还可能有其他变化。

| 每次送编的分类 | 帧数 | 占 4,088 帧 |
| --- | ---: | ---: |
| 运镜变、嘴高不变 | 1,679 | 41.1% |
| 运镜和嘴高同时变 | 1,305 | 31.9% |
| 运镜不变、嘴高变 | 776 | 19.0% |
| 两者都没变，其他画面或字幕变 | 168 | 4.1% |
| 新片段首帧，独立起算 | 160 | 3.9% |

运镜有变化的 2,984 帧里，2,976 帧带缩放。嘴高有变化的 2,081 帧里，1,305 帧与运镜重叠。进一步排除其他画面变化，单独由运镜、单独由嘴高、只由二者共同变化触发的分别是 1,262、628、1,127 帧。**帧数说明工作量分布，不能换算成各项占用的秒数。**

### 为什么 #2619 估的帧数跟原片不同

[#2619 §3.3](https://github.com/Cognitive-Architect/panda-stage/issues/2619) 预计的 1,200–1,600 指唯一渲染帧，提到阶梯嘴型和到位定格。[#2706](https://github.com/Cognitive-Architect/panda-stage/issues/2706) 和[提速规范](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/docs/flashcut-performance.md#L7-L16)要求旧片保留原来的表演与镜头。下表估算的是相邻画面变化带来的送编需求，与唯一绘制数口径不同。只用来解释两种制作方法的差异。

| 只在内存中改变计算假设 | 相邻变化加段首 | 比原片少 |
| --- | ---: | ---: |
| 原有插值、原运镜 | 4,088 | — |
| 18 条嘴高轨道仅在关键点切换，保留原运镜 | 3,580 | 508 |
| 保留嘴高原样，21 个长运镜头在 1 秒到位 | 2,914 | 1,174 |
| 两者同时采用，1 秒到位 | 1,598 | 2,490 |
| 两者同时采用，0.5 秒到位 | 1,444 | 2,644 |

推算固定原片的分段和 4 段复用。每镜从 0 时刻开始、只有 2 个相机关键点的 21 镜，原来运动 2.583–8.333 秒，到该镜时长的 96%–99% 才结束。只将这些镜头的[相机采样](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/domain/shot-camera.ts#L198-L223)等比映射到前 1 秒或 0.5 秒，之后沿用终点，另外 29 镜不变。嘴型假设仅切换原关键点间[插值](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/domain/evaluate-animation-core.ts#L247-L276)。比较同段中相机参数和剥离相机后的画面标识，两者有一个变即记一次。原参数下逐段都能对回原算法。没有改动原工程，未输出假设版本，推算不代表观感、速度或验收结果。

第 20 镜与第 21 镜原本各送 126 帧。只改嘴型假设，第 20 镜仍需 126 帧，因为镜头还在动，第 21 镜则降至 39 帧。第 17 镜同时改两项仍需 194 帧，飞剑等其他图层也在动。**给新片设计节奏时可以考虑这条路，原片要靠相同画面下每秒处理更多帧。**

## 四路并行时，累计编码时间里有什么

| 原始计数 | 实际覆盖 |
| --- | --- |
| 累计绘制 25.930 秒 | [画布或位图绘制](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/export-renderer/direct-batch.worker.ts#L380-L411)，部分运镜路径在此构造像素帧。字体等待和可选的画面快照不计入这项。 |
| 累计编码 65.088 秒 | [每次构造带时间戳的 VideoFrame、调用 encode、关闭帧，再加每段 await flush](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/export-renderer/direct-batch.worker.ts#L413-L445)。按 [W3C WebCodecs §6.5](https://www.w3.org/TR/webcodecs/#videoencoder-interface)，提交后可异步压缩，段末要等剩余结果交齐。 |
| 两项之外 | [逐帧求值](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/export-renderer/direct-batch.worker.ts#L505-L548)、[每段创建与配置编码器](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/export-renderer/direct-batch.worker.ts#L284-L330)、[队列达到 8 时等出队通知或 15 毫秒定时器](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/export-renderer/direct-batch.worker.ts#L250-L257)等。队列等待在逐帧计时开始前，原回执未拆出各项秒数。 |

[工人完成一段再领下一段](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/export-renderer/direct-batch-coordinator.ts#L342-L389)，[主进程记各批最高路数并累加耗时](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/main/services/export-direct-batch.ts#L714-L718)。四路可以彼此重叠，最慢一路会拖住整批。65.088 ÷ 4,088 得到的 15.92 毫秒包含分摊的段末等待，无法据此算出单帧纯压缩时间。若仍[最多四路](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/main/services/export-direct-batch.ts#L640-L655)，且上述两项在各路实际记录的累计耗时不变，即使完美均分也要 (25.930 + 65.088) ÷ 4 ≈ **22.755 秒**。仅把任务排得更均匀仍过不了 15 秒。

[标准档未指定码率时](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/shared/export-types.ts#L918-L936)此规格目标为 2,667 kb/s。程序[按支持情况选 H.264、实时模式，优先请求硬件加速](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/export-renderer/direct-batch-coordinator.ts#L34-L72)。[W3C §7.9](https://www.w3.org/TR/webcodecs/#hardware-acceleration)说明这个偏好可以被忽略。本单摘要未记录实际硬件或软件后端，四路也不代表四个硬件编码器。

## 哪些办法已试过

| 版本和原记录 | 新画面段的整段处理与留存 | 画面合计 | 送编 |
| --- | ---: | ---: | ---: |
| [4865e762 打包目录](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8256059390) | 40.033 秒 | 41.405 秒 | 4,088 |
| [78dc5f31 安装版](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8257848175) | 41.302 秒 | 42.723 秒 | 4,088 |
| [d217e984 安装版](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8260778624) | 36.853 秒 | 38.220 秒 | 4,088 |
| [fa0d4f17 安装版](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8268691074) | 38.247 秒 | 39.628 秒 | 4,088 |
| [e8689ee7 安装版](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8269807375) | 36.305 秒 | 37.628 秒 | 4,088 |

数据取同名版本本机回执的 `cold.stages.directEncodeAndRetainMs` 与 `independentSegmentsMs`。每版各一次，首行测试方式不同，只作历史参照。这几版在减少每张画的工作，交给编码器的数量一直没变。

- [旧版四路真实运镜小样](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8257848175)的第 19、20、1、8 镜各 48 帧，生成可用画格 0.750–0.879 秒，已备好画格再编码 0.975–1.064 秒，一起跑 1.534–1.669 秒。[另一组同批图像](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8258711974)从 BGRA 编码 1.004–1.015 秒，预转 I420 后编码 0.922–0.924 秒，尚未计预转成本。**压缩端值得优先细查。单换像素格式的收益有限。**
- 同一组[传输与其他编码器对照](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8258711974)中，仅把 I420 图传到主进程并回执便需 0.724 秒。低复杂度原生压缩小样 0.669 秒，第 20 镜相似度下降。复用编码器不重置也使 16 段中 13 段首帧质量下降。优先让画格留在绘制端，沿用原质量要求。
- 画面之外，当前 22.568 秒声音阶段中 AAC 编码占 15.880 秒，约 70%。目前混音先结束，仍可能争用处理器。要在相同画面下分辨这部分影响，可以用同一小样对比并行混音开关，正式成绩始终保留原声。[混音实测](https://github.com/Cognitive-Architect/panda-stage/issues/2684#issuecomment-8269807375)及本机 `installed.cold.stages.aacSegmentEncodeMs`。

## 对照 [#2718](https://github.com/Cognitive-Architect/panda-stage/issues/2718) 的首次出片建议

以下核对的是 `46458fdf` 的实现和上文的旧版回执。#2718 的小样数据沿用该票记录，尚未在安装版复测。

- **分段和派活可以分开改。** 批内已经动态取活，均衡四路时跨批仍要等 16 段齐，再逐段收尾，[留存还会重读文件](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/main/services/export-encoded-checkpoint.ts#L249-L273)。36.305 − (25.930 + 65.088) ÷ 4 ≈ 13.55 秒还包含求值、初始化、排队和保存，不能全部算为可省的空等。验证跨批衔接要让小样跨过至少一个真实批次边界，同时保留独立替换镜头的能力。
- **局部重画和少送编码器分别核算。** 运镜未变的 944 个段内变化画格中，仅嘴高改变的有 628 个。优先从这部分验证旧嘴清除、遮挡和接缝。局部更新后仍可能整帧送编。按票内小样 239.5 帧/秒外推，4,088 帧仅编码约 17.07 秒。更换编码器时还要核对[重复画格补回条件](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/shared/h264-pskip.ts#L337-L375)，仅关闭 CABAC 不能保证兼容。
- **声音已有可复用的入口。** [长片独立音轨优先走分段](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/main/services/FFmpegAdapter.ts#L1145-L1224)，成功就跳过后面的整轨快速编码。带变速的片段会让本次混音绕过这条增量路径。[分段并发数](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/main/services/export-aac-segments.ts#L200-L222)受复用和[前台调度](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/main/services/ExportService.ts#L2405-L2421)影响。可用一段跨切点的连续配乐和一处保调换录，比较接缝、同步、返工范围及声画合跑用时。

原片这次走了哪条路，可以从同单回执区分。`e8689ee7` 仅在无变速且增量混音成功的分段分支记录 `incrementalMixMs`，本次为 5,379 毫秒，且有分段拼接计时 21 毫秒。此次 15.880 秒要从分段编码查起。让单句变速继续走增量混音主要帮助后续改稿。

## 最小验证建议（尚未执行）

**原片 15 秒的预算**　 其余画面工作仍用 1.323 秒时，留给新段处理与保存的只剩 13.677 秒。送编数保持 4,088，则整段吞吐要从约 113 帧/秒提高到 299 帧/秒，约为当前 2.65 倍。这个速度要求包含画图、编码及保存。单独测压缩器的帧率不能拿来交票。

恢复施工后，沿用[原片的静止、往复口型、微小运镜](https://github.com/Cognitive-Architect/panda-stage/issues/2706)，用第 3、20、21、17 镜作对照，分别覆盖静止为主、运镜叠嘴型、嘴型为主、飞剑叠运镜，取原有段凑成一个四路批次，保留[原片按镜头分段、每段最多 48 帧](https://github.com/Cognitive-Architect/panda-stage/blob/46458fdfb7f23607823ebc6d27b0603e01bcb5b4/src/main/services/export-direct-batch.ts#L100-L111)的切点。直接导出不超过三分钟的短片会改变分段。保持画质、音轨并行和冷缓存条件，记录各路起止，分开计画图、创建帧、提交、排队、段末等待及整批返回后保存的时间。若最后交齐的那一路主要在等队列或段末结果，先查编码吞吐。若主要花在取画面、绘制，或工人全部返回后仍久等写盘，就转查相应环节。小样只判断方向，保留[原有微移、节奏和画质要求](https://github.com/Cognitive-Architect/panda-stage/issues/2671)。
