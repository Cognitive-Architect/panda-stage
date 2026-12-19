# Muse · 演法片段与跨镜选择

- **M61/M63**：在现有 `rehearsal` 候选的 `operations` 里加入 `{name:"shot.comic-cue",shotId,input}`。视觉演法使用 `cue:{dialogueId,token,offsetFrames,durationFrames}` 和 `target:{kind:"expression",layerId,expressionId}` 或 `target:{kind:"visibility",layerId,visible}`。触发字在选定对白里唯一命中，帧偏移从该句第一张正式画格开始算，由导演明确填写，不推断录音中的发音时刻。临时切换结束会恢复原状态，同通道手修、锁定、背景、遮罩或不能可靠恢复的目标不覆盖。现有口型事件与对白内容不被修改。作为另一种候选，`input:{muteEffects:[clipId]}` 只静音明确选中的非对白音效；时机锁、音频驱动源保留。借节奏时只复用偏移和长度，重新选当前身份、台词触发字和素材，不自动复制原梗。此入口比较同一镜头的完整候选，必须在原版本采纳，不拆分切入与恢复，也不将试演跨版本留存或生成分项导演回执。普通工程撤销是完整的一次编辑。工程变化后重新试演；采纳后可正常保存及重开原生事件。
- **M62**：用 `editorial.sequence` 的 `transition.plan`，传 `input:{sequenceId,outgoingId,incomingId,transition,trigger:{kind,note},clip?}`，`trigger.kind` 是导演标注的 `shape|meaning|sound|object`，不是自动识别。可选 `play:true` 从切口前预览，返回两边作品时间窗、实际转场及所选声音区间；规划不写项目。用当前 `expectedRevision` 和返回的 `choice` 调用 `transition.apply` 采用。可以事先 `preview:true` 核对；保存此回执，重开后 `reverse:true` 只恢复这次转场和所选音轨，再正向应用即可恢复。相邻引用身份、剪辑参数或选中音轨后来改变会拒绝覆盖。未选音轨与源镜保留；如果转场重叠时长改变，后段按原有作品时钟重定位，不改后段各转场的独立参数。不会从发布后的文件猜测或自动替换素材。

以上是正式接口上的窄切片。尚无“同一按钮跑三版”的新 GUI、跨镜分身与独立幻想时间、按发音自动对齐、专用长期节奏配方或导演原速验收。
