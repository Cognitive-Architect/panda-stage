# 桌面自动化

打开要编辑的项目，在 **工具 → 桌面自动化** 中复制读取命令。Windows 安装版复制的命令使用 `resources/automation/panda-live.cmd` 和当前窗口的会话文件，不需另装 Node.js。以下 `node $PandaCli` 为兼容开发入口；安装版改用 `& $PandaCli`，把变量设为 `.cmd` 的实际路径。可复制到本地 Codex 的创作 Skill 见[安装指南](./panda-stage-animation-skill.md)。

## 不打开工程也能查会话和命令

`node $PandaCli sessions` 在本机应用数据目录查找仍在线的 Panda Stage 会话，不显示凭据。只有一个在线会话时自动使用；有多个时用 `--session <id>` 选定，或继续用旧版 `--session-file <路径>`。若应用使用了自定义数据目录，在命令前指定 `--session-dir <目录>`。

`node $PandaCli capabilities` 列出当前版本注册的命令及其类型；`node $PandaCli help dialogue.update` 返回该命令的 JSON Schema。结果包含已注册命令的当前可用性、受限原因或未知状态；示例不含凭据。能查询命令不表示已打开工程，也不保证每个对象、时间点或工作模式都允许执行；正式校验仍在应用内。除行内 JSON 和 stdin（`-`）外，参数可以通过 `--params-file <UTF-8 JSON 文件>` 提供。当前脚本仍需要 Node.js。

## 只借取景与切点（M38）

在相机检查器的「只借取景与切点」读取当前工程的保存版，或由原有工程选择器选另一保存工程。选三段连续硬切和其中一个事件标记，再为新戏选准确的对应标记；明确选择当前帧也可手动对齐。已有授权并导入保存的视频可手标三处取景和两个切点：这是创作者的手标时间与景别，不是自动识别。Main 读取保存来源；外片缺失或实际文件摘要与登记版本不符则不借用。

只建一个相机方案和一条独立的三段原生剪辑，原镜头、角色、动作、对白和已有剪辑均不变。取景围绕新戏相机的事件中心，用相对运镜和选定预览／输出画幅重构，不抄旧画面的绝对像素。竖屏或方形裁切不会改工程画布，保存的方案记录画幅；正式导出时使用相同输出画幅。密集运镜为目标时钟上的可编辑取样，密度与时间碰撞可能合并样点，不是源关键帧一一复制。占位、倒放或叠化不冒充两个硬切。选择已有剪辑引用时，非零对白偏移、混音、字幕、呈现或范围覆盖，以及不能保持原播放时钟的分段，都保留为未配对，须另选无冲突范围；不会无声丢弃。没有匹配或切点超出段落时返回未配对原因和原切点偏移；可另选标记、区间或用手动位置。保存后可在检查器查看来源并原速回放；要改运镜，切到新摄影镜头方案，用常规相机键编辑。

Agent 用 `editorial.camera-borrow`，传 `session/expectedRevision/action`：
- `action.kind:"source"` 读取保存版可选三段、事件目录；跨工程传原有选择器发的 `sourceToken`。
- `kind:"plan"` 传 `source` 和 `target`；可填 `previewInEditor:true`。保存来源 `source:{kind:"saved-camera",sourceToken?,sequenceId?,firstId,anchorEntryId,markerId}` 选择三段的首段、原锚事件所在的段和事件。无序列时用默认镜头顺序，段标识是镜头 ID。外片 `source:{kind:"manual-video",assetId,authorizedReference:true,startMs,endMs,eventMs,cuts:[a,b],labels:[a,b,c],samples:[a,b,c]}` 每处手标 `{timeMs,u,v,zoom,rotationDeg}`；三个时间为段首和两个切点。
- `target:{shotId,sequenceId?,occurrenceId?,markerId?,manualTargetMs?,output?}`；选择现有引用需同时给序列和引用 ID，事件与手调位置二选一。用 `output:{width,height,fit:"fit"|"crop"}` 指定新画幅，省略为舞台画幅。先看 `unmatched` 原因或 `planned` 合成回执。 `kind:"apply"` 带同一来源、目标及计划的 `expectedPlanDigest` 才写入；来源、目标事件、引用或画幅有变化都须重新预览。 `kind:"inspect"` 用 `sequenceId` 查看落盘来源与切点，选填 `preview:true` 可重放已保存方案。

## 连续交互：常驻 CLI

把同一个安装版启动器作为子进程启动：`panda-live.cmd --session-file <当前会话文件> stream`。一次性调用保持原样。向 stdin 逐行写 UTF-8 JSON，从 stdout 逐行读取 `{id,result,timing?}`；等返回同一 id 后再推进依赖操作。输入 EOF 正常退出。每行一个正式命令，不向 stdin 写凭据。 可先运行 `panda-live.cmd help stream` 查看本地会话、绑定和订阅命令，无需先打开编辑器。已进入 stream 时，可发 `{"id":"help","command":{"name":"help","command":"stream"}}` 查看同一说明；其他 `help` 仍查编辑器正式命令。

Windows 随包 `panda-live.cmd stream` 不带会话选项时复用唯一可用编辑器；无会话时启动同包编辑器并等待就绪，不自动打开工程。若有多个会话，先用 `sessions` 列出，再用 `--session <ID>` 明确选择；显式指定的会话找不到时不会启动或改绑。

不依赖彼此的只读帧可带 `parallelRead:true`（`query`、`state`、`session.info`、`capabilities`、`job.status`）；每条使用不同 ID，不使用 `useBoundProject`，需要精确版本时在请求里明确附快照。最多四条在途，按 ID 收结果，不假设回执顺序。其他帧等待前面的并发只读结束，绑定和写入仍依次处理。

精确镜头、对象可用 `watch` 的 `projection` 字段订阅 `query target.kind:"shot" | "object"`（带工程快照身份或显式绑定）。初始回执 `sequence:0` 和每次更新都带完整目标快照；无关变更不重发，按同一 `id` 和单调 `sequence` 去重。对象可指定镜头内采样时间。断线后核对会话再重订阅，得到新的完整快照；不是跨断线事件回放。只有 `production-context` 支持原有增量和续接令牌。 用 `watch` 的 `status:{name:"job.status",jobId}` 或 `status:{name:"production.status",session,operationId}` 观察时，确认回执从 `sequence:0` 开始，进度和最终回执按同一订阅 ID 递增；断线后用原任务或操作编号读取正式状态，再开新的订阅，不重放写入。

1. `{"id":"p","command":{"name":"query","target":{"kind":"project"}},"timings":true}`
2. 明确选择上一步返回的 `projectId / instanceId`，再发送 `{"id":"bind","command":{"name":"bind","projectId":"<id>","instanceId":12}}`。绑定核对实际打开的工程，不会打开或切换项目。
3. 对已有 `session / expectedRevision` 契约的命令，可发送 `{"id":"edit","useBoundProject":true,"command":{"name":"shot.rename","shotId":"<id>","title":"新镜头"}}`，由 CLI 补齐身份与版本并在成功回执后更新 revision。切换工程、版本冲突或写入回执未知时重新核对；不会将旧命令改绑新工程或自动重放写入。正式生产任务恢复继续用原操作身份调用 `production.reconcile`。 排练的 `start / confirm / extract-motion / retain / resume / list-drafts / discard-draft` 会把绑定版本补入 `action.expectedRevision`，比较、派生等其他排练动作只补身份；不需要绑定时仍可按 `help rehearsal` 的正式结构显式传参。
4. 空闲断线后，只读可重连原服务。服务停止或凭据失效时，回执会给出 `recovery` 和已验证的在线会话列表（不含凭据）。同一个 stream 可发送 `{"id":"list","command":{"name":"sessions"}}`，再用 `{"id":"verify","command":{"name":"inspect-session","sessionId":"<id>"}}` 只读核对工程，最后用 `{"id":"bind","command":{"name":"bind","sessionId":"<id>","projectId":"<id>","instanceId":1}}` 显式重新绑定。三个 ID 都匹配才切换，真正的业务查询失败原样返回。写入回执丢失时有 `outcomeUnknown`、原线上的 `wireRequestId`（有正式 `operationId` 时也返回），不得当成“没有执行”，须先用原 operationId 或正式状态/回执核对。

5. 要持续接收正式任务回执，同一 stream 可发送 `{"id":"export-watch","command":{"name":"watch","status":{"name":"job.status","jobId":"<id>"}}}`；也支持传入含原 `session / operationId / generation?` 的 `production.status` 摘要。普通响应确认开始观察；之后用同一个 `id` 单独输出 `{event:"receipt",state,result}`。每次只报告正式状态变化，`progress` 包含实际进度字段（若正式回执有提供），`settled` 原样携带完成、失败、部分成功、取消或未知的回执。 重开原工程后，用当前 session 观察原持久操作号；如果正式状态是 `interrupted`，观察以同名状态结束并原样返回 `eligible`、`conditional` 和各单元证据，不会自行续作。`unavailable` 或 `expired` 是观察结束，不等于任务失败；按原身份直接查询或调用正式 `production.reconcile`。观察不会阻塞前台命令或重放请求；最多 4 个活跃观察，默认每 500 ms 查询、5 分钟到期。发送 `{"id":"stop","command":{"name":"unwatch","watchId":"export-watch"}}`、重新绑定或关闭 stdin 均可释放观察，不会取消正式任务。

`timings:true` 按毫秒报告本次 CLI 收发（`elapsedMs`）、是否复用连接（冷连接另报 `connectMs`）、Main 验证和分派前耗时（`mainAuthenticateMs / mainDispatchMs`）、可信编辑器回执往返（`rendererRoundTripMs`）和之后 Main 整理回执（`mainReceiptMs`）。未收到编辑器回执只报告 `rendererAwaitMs`，不当作编辑成功或 Renderer 的执行耗时。首条另报当前 CLI 进程启动到就绪与会话发现（`startupToReadyMs / discoveryMs`，不含外部 Windows 启动器前置耗时）；显式探查或重绑可报告 `selectionDiscoveryMs`。Renderer 往返包含其排队及处理，尚不能拆成独立领域执行、提交时间，也不测量退出。旧的一次性入口及文件分块提交、分镜联系表封装仍有效。

### 同起点的逐条写入与整段排练对照（#1909）

1. 在同一获准 Windows 机器、同一安装版上，从原工程用 `project.save-as` 另存两份同起点副本。等待保存回执，再分别打开副本、核对工程身份和目标镜头；保留原工程、原声和参考片。用同一常驻 `stream`，连接就绪后开始计时；打开、另存和冷启动另记。
2. 按原记录逐项登记：「序号｜场/出镜/对象｜帧或毫秒｜预期变化｜逐条操作与结果｜排练对应操作与结果｜缺项」。核对出脚、闪躲、收腿、五湖反应、机位和声音。只比较两侧都支持的子集；缺项和整场可否交付单记，不以重复空操作补足 38 项。
3. 副本 A 逐条提交正式编辑并等每个依赖回执；副本 B 在 `rehearsal` 的 `start` 候选里使用相同顺序，先预览和观察，获准后才 `confirm`。另测取消并核对工程与历史不变。结果未知先查原操作，不重放。
4. 分别记录首请求至编辑完成、首幅实际可看、首次原速有声可播、另存完成及人看片时间。用 `timings:true` 的 `elapsedMs` 记每次收发；`rehearsalPhasesMs` 分列候选往返、留存前的确认往返、画稿核对、留存与回读、正式采纳往返。往返含 IPC 与排队，不是纯求值或写盘；未发生的阶段不填零。观察回执的 `progress.firstReadableFrameMs` 与 `progress.firstPlayableMs` 自 Main 受理观察起算，不替代实际看到或播出的时刻。内部区间和外层墙钟不相加。两份副本另存重开，核对音画与继续精修。合成夹具和原片结果分别记录。

### 安装版常驻入口验收

在 Windows 上先打开要核对的工程，从工具抽屉复制当前会话文件的路径。在仓库运行 `node scripts/verify-installed-automation-stream.cjs "<实际安装目录>" "<当前会话文件>"`。脚本只读取会话和工程，不修改工程；它调用安装目录中的 `panda-live.cmd`，收到第一条对应回执才发送第二条，两条都不靠关闭 stdin。成功时记录两个请求号、是否复用连接及退出码，不打印会话文件或项目内容。验证脚本本身用 Node.js；启动被测客户端时只给 Windows 系统目录的 PATH，并清掉继承的 Node/Electron 调试环境，不让本机 Node 替代随包入口。开发态测试和模拟打包入口的测试不能代替这一步。

F01.1 的冷启动请先用无已打开 Panda Stage 会话的 Windows 测试账号。分别对真实发行目录及 NSIS 安装目录运行 `node scripts/verify-installed-automation-stream.cjs "<被测目录>" --cold`，每次先确认测试账号没有活跃会话。脚本先通过随包入口检查空会话，再启动不指定会话的 `stream`。首条回执须证明本次启动器启动了同一已就绪编辑器；第二条用同一连接查询 `state` 的能力，确认仍无工程打开。两条异号回执都在 stdin 开着时返回，最后 EOF 干净退出。报告含启动到就绪毫秒数，不含会话、路径和工程内容。发现已有会话则停止，不关任何窗口；新启动的桌面也留给测试者检查、手动关闭。冷测后再按上段在明确选中的工程跑热测。脚本使用本机 Node 作测试驱动，但被测进程仅用随包入口和系统 PATH；这不是无外置 Node 的实际机器验收替代。

## 工程、查询和人工接管

- 对同一已捕获工程的多段查询，使用 `query` 的可选 `snapshot: {sessionId, projectId, instanceId, revision?}`。带 revision 时，任何版本变化都会返回 `REVISION_CONFLICT`，而不是返回新版本的某一页；不带 revision 仍检查工程、会话与实例。按明确工程绑定后，stream 也可用 `useBoundProject: true` 查询已绑定快照。
- 可用同一 stream 持续访问小范围工程投影：`{"id":"shot-watch","useBoundProject":true,"command":{"name":"watch","projection":{"name":"query","target":{"kind":"production-context","sections":{"shots":{"limit":5}}}}}}`。也可用查询里的显式 `snapshot`，不用 `useBoundProject`。收到 `data.initial` 才表示第一份指定投影已经验证；之后 `event:"projection", state:"updated"` 带对应的正式 revision 和选定页面。失联或换实例即 `unavailable`，不会跟随其他工程。仅轮询小页，不是服务器主动推送；和回执订阅共用 4 个上限、定时和 `unwatch`。订阅不会替你提升写入 guard 的 revision；写入前用获知的版本或重新绑定。 要只传变化的节，可在 `watch` 增加 `delivery:"delta"`。不传 `resumeFrom` 时，初始仍是完整快照，随后只可把 `contextMode:"delta"` 合并到 `baseContextToken / baseRevision` 对应的上一份结果；收到 `contextMode:"snapshot"` 时完全替换（例如旧页缓存被淘汰）。revision 变化但所选节未变化时，`sections` 可能为空。 客户端断线重开 CLI 后，可对同一会话、工程实例及查询范围重新订阅，并在 `watch` 的 `delivery:"delta"` 同级传 `resumeFrom:{contextToken,revision}`（用上一次成功应用的投影）。初始回执可直接返回该基线以来的净变化；基线过期或范围不符就返回完整快照。它不重放中间事件或正式写入。
- `query` 的 `target: {kind: "project"}` 返回简要工程和当前会话；无工程时返回 `project: null` 与会话 ID。其他 target 按镜头、素材、角色、图层或指定对象查询。列表可传 `offset / limit / search`；重名结果不会自动合并。对象可传 `timeMs` 读取按镜头局部毫秒计算的正式姿态，原始属性单独返回，不切换 GUI 镜头或选区。需要同步桌面视图时显式调用 `navigate`，传 `session / shotId`，可选 `layerId / timeMs`。
- 正式窗口的工程查询还给出 `editor`，可区分当前播放准备/播放/空闲、预览是否打开、保存/未保存/正在保存/保存失败以及当前镜头与播放头。无工程时保存状态为 `null`。
- 用 `query` 的 `target: {kind: "settings"}` 读取工程标题、固定舞台规格、工程导出偏好和其缺省值。用 `project.settings` 传入 `session / expectedRevision` 和 `settings: {title?, exportPreferences?}` 修改标题或持久导出偏好；偏好为 `null` 时恢复到工程缺省值。这是正式编辑，按需调用 `project.save` 保存，不会改名工程目录，也不会修改当前窗口/用户的导出偏好。舞台宽高和帧率由当前工程格式固定，不接受修改。
- `project.create / open / close` 使用本地绝对路径及正式会话。传 `sessionId`，以及 `expected: null`（无工程）或 `expected: {projectId, instanceId, revision}`（当前工程）。默认拒绝带未保存修改的切换或关闭；确实要处理时显式指定 `onDirty: "save"` 或 `"discard"`。创建返回实际工程路径；若已建成但未能打开，结果仍是 `ok: false`，但带有 `partial: {kind: "project.create", created: true, opened: false, createdRoot}`。先重新查询当前工程，再用 `project.open` 打开该路径，不要再建一次。
- `redo` 要求当前 `session` 与 `expectedRevision`，与界面共用重做历史。工具抽屉的「暂停自动化」会拒绝未开始的排队操作并仍允许查询；恢复后先重新读取状态，不会重新执行已拒绝的请求。

导演面板可按角色选骨点（不限脚部），再展开「观察画面设置」设置 1280×720 原景和精确跟拍框尺寸。选择如 440×520 不改变正式工程，只影响这次同帧观察和后续新申请；补取旧任务仍保持原设置。

连续对照播放器勾选「循环」后，可用当前画格标记起点和终点；按原景帧号循环，选中同期声每次从标记起点重启。取消循环仍可拖看全段；在「先看开头」页面只循环本页已留档的范围。

连续排练观察可传 `continuous.priorityFrames: [121]`，优先取每个版本指定的画格，仍补齐整个请求范围。用 `job.status` 的 `priorityFramesReady` 和候选帧检查首轮：只有已核验可读的帧才计入。范围内最多四个不同优先帧。在作品序列跨切观察（未启用 `editorialReview`）时，可另传 `continuous.editorialOccurrenceId` 指定当前镜头的一次出镜，将候选修改隔离到该次出镜（无论首处或其他出镜是否已锁定演法，同源其他出镜和历史均不变；若候选同时修改其他镜头、共享定义或镜头身份信息则拒绝）。 连续观察的 `progress` 以 Main 受理实际取帧任务为起点（共用回执沿用原任务时间，不是加入回执后的等待）：`firstReadableFrameMs` 为首张核验可读，`prioritiesReadableMs` 为所有优先画格齐全，`firstPlayableMs` 为首次核验到各版共同开头或完整对照可播，`firstAudiblePlayableMs` 为首次核验到默认首版带健康同期声的可播产物（仅检查默认首版声轨；默认首版静音或声轨失效时不返回，即使其他候选仍有声），`fullReadyMs` 为完整画格与播放均核验，`reopenedAtMs` 为完整播放核验后窗口实际成功重开时相对受理时刻的耗时（仅获取路径或开窗失败不记录），`settledMs` 为任务结算。未达里程碑不返回对应字段；已记录的是当时的核验时点，当前可读性仍以画格和播放状态为准。客户端播放页在折叠的「回放统计」内另行标注自打开页起的首画布绘制提交、首声轨起播（audio.play 成功回执，非听感）、尾段备齐（仅含开头的静态页面保持 `—`）、重播起播（仅在音频或静音实际起播成功后记录）、已备帧数、本轮画布绘制／跳帧数与上轮画布绘制／跳帧数、停顿次数与等待时长及最大音画差。另计当前各版精确帧的画布提交、连续开头最多12帧逐版明确解码数与独立图片源数、实际解码尝试／成功及原景画布提交次数。仅当该共同窗口全部明确解码、当前各版画布提交一致、正放真实时钟与选择的原同期声实际 TimeRanges 缓冲覆盖该窗口并已对准当前位置时，记录首次共同可播及其帧号；加载回退、只收到音频 metadata、静音、后台或拖动待定不冒充实际显示或听感。客户端统计保持在播放器，Main 回执不冒充物理屏幕实显。`projectionBuilds` / `projectionReuses` 仅统计回合间正式候选投影重建／复用，不代表减少了多少像素绘制、素材读取、原生导出预检或传输。 排练面板会优先取范围内的当前播放头帧；出现「查看 F… 对照」后，无需等待连续播放即可打开。 同一冻结工程和成像条件下，替换候选或移动普通跟拍选段时，可传 `continuous.reuseOf` 指向原观察任务。 普通观察中，换成新编号但原生编辑差量完全一致的候选也可复用留档原景；每条原观察只给组内一个版本，优先保留仍在组里的原编号。只用满足上述条件且在重叠范围内已核验的原景画格，`reusedFrames` 记录实际保留数；范围改变时按新窗口重新准备同期声与跟拍框。带审片规则的请求仅在选段不变时允许复用；无可用重叠画格时拒绝，不会静默改为重画。此参数与 `retryOf` 不同时使用。导演面板在改版或改选段、有可用重叠画格时提供「复用原组画格」。 普通连续观察可传 `continuous.previewInitialPlayback: true`；范围超过 12 帧且未启用审片规则或落脚对齐时，优先补齐各版开头。任务进行中返回实际可播放的共同连续前缀 `prefixPlaybackFrames` 与 `prefixPlaybackPath`。面板的「先看开头」会打开共同开头。正放时默认的「整段连播」等待尾段画格就绪，再从当前画格用完整声轨连续播放；可取消等待，拖动、切换试听版本也会取消。需要立即检查前几帧时选「先播开头」，此时若尾段未到会在边界等待，完整范围核验通过后同一窗口续入剩余画格，保留播放位置、暂停或循环设置；等到开头边界才切换至完整同期声（新声轨在 metadata 就绪后复核定位，避免切源回到 0，重播、循环和拖看直接沿用完整声轨并保留开头画格），不让声音越过尚未就绪的画面。补帧未全、工程已变或首段声轨已降级时，仍可使用已交付的静态片段。CLI 的 `prefixPlaybackPath` 始终是静态片段；完整成果仍可从面板另开。 多版同步播放器沿用同一播放头。选择对照对象后，可切换同帧叠加、该版上一帧残影，或首版与该版的同帧视觉差异。视觉差异基于相同背景上的原景合成，不是逐像素验收报告；缺少实际图、尺寸不同或使用落脚对齐时不伪造对照。倍速可自定 0.25–2；倒放和往返仅看画面，返回正放可试听选中的有效同期声。已明确失效的开头声轨在该窗口不会随补帧恢复出声。 CLI 若要撤下同一会话、工程修订、镜头和排练组中尚在排队的普通连续观察，可用新 jobId 并附 `continuous.replaceQueuedJobId`。仅在新请求受理后替代旧观察；新请求沿用原等待位置，不打断正在渲染的任务；旧回执保留为 `cancelled` 并给出 `replacedByJobId`，新回执有 `replacesJobId`。已开始、审片、落脚对齐、异范围身份和容量不足时不动原任务；与 `retryOf` 或 `reuseOf` 不同时使用。

编辑了无关镜头、需要沿用原画格时，可显式传 `continuous:{...,reuseOf:<此前观察 Job ID>,reuseUnchangedShot:true}`。这条跨修订入口只在同一桌面会话、工程根、镜头和成像设置生效，允许重建排练组。只借已经实际留存且可读取的普通图片画格及受限原生静态位图组合：原镜头、对应候选和除其他镜头／工程更新时间外的目录输入须完全相同，本机原图字节和安装包实际渲染环境须重新核对（开发态或尚无可核验环境时重新取帧）。仅静默、独立镜头的受支持原生位图组合／控制父层按完整非动作输入证明；自适应分件、视频、遮罩、自动跟拍、审片和配音不走此复用；目标、证据或原素材变动时按当前工程重新取帧，绝不拿旧图代替。以 `unchangedShotReuse` 和各版 `reusedFrames` 判断真实少绘；缺帧仍报告缺帧。

同一修订、同一排练组只改普通图片或受支持的原生静态位图组合的动作时，可先用 `continuous.flatMotionReuse:{candidateId:<原候选>}` 为单个候选登记画格；派生后传原观察的 `reuseOf` 和 `flatMotionReuse:{candidateId:<新候选>,sourceCandidateId:<原候选>}`。两次须用同一输出和无选层的静态镜头。只借实际正规绘制指令与素材摘要完全相同、原文件仍可核验的画格，不借用音轨；其余画格正常重画。只按 `flatMotionReuse` 与新候选的 `reusedFrames` 记账，对组合角色或控制父层还要求完整非动作输入、正式绘制指令与本帧观测状态同时等价。带音频、对白、自动取景、自适应分件、遮罩、复杂效果、跟拍、审片或无法核实渲染环境的范围继续正常捕获。

在排练工作台，先只选一个候选并点击「留存此版画格依据」。要对照改过的版本，保留同一镜头、帧段、分辨率与排练组，选中有画格依据的旧观察任务，再只勾选新版，点击「沿用相同画格」。回执只显示实际核验的依据和沿用帧数；不影响普通「连续对照」。

开启 `previewInitialPlayback` 后，在不使用跟踪裁切、各版整个观察范围均确认没有同期声且剩余至少两个画格时，比较窗口会在后半段仍在渲染时原位续接一组已核验、各版共同连续的画格。已看的开场不重播；某一版尚未解码、存在缺帧或工程已变更时不会越过已确认范围。带声、含后段声音或使用跟踪裁切的观察仍在完整后半段就绪后一次接上，保留原同期声时钟。

`observe.frames` 和 `rehearsal` 的 `observe` 可在 `delivery: "geometry"` 时附加 `reachProbe: {tip:{layerId,boneId?,x,y},torsoBox:{layerId,boneId?,x,y,width,height}}`。两个目标独立绑定图层或骨骼，坐标是各自的显式校准局部坐标。按正式求值与摄影机映射返回工程屏幕像素的外伸距离（框内或边上为 0）；不渲染、不回传图像。缺骨骼、对象或不可用变换时对应值为 null。回执区分已测采样、连续帧段与采样峰值，跨未取样的帧不连段。该框是手工校准范围，不是像素蒙皮轮廓；遮挡与可见比例仍是未知。

对于前后景顺序明确的普通 PNG 图层，可另用 `observe.frames` 的 `silhouetteProbe:{tipLayerId,torsoLayerId}`，一次指定 1–12 个不同的采样时刻；也可传 `samples:{kind:"silhouette-window",startFrame:114,endFrame:128}` 一次观察最多 16 个连续原生帧（包含 F120，原画布不超过 1920×1080 像素总数），同一冻结版本内聚合完整窗口、明确缺帧并报告已测峰值。需要补测时重新申请完整窗口，不拼接不同修订或素材的历史回执。沿用正式观察队列，按原画布尺寸抓取指尖、躯干及适用的前景临时透明画格，不修改工程，不返回额外图片。用成像 Alpha 报告两者的覆盖像素数、指尖落在躯干零覆盖处的像素数及前景衰减后的指尖 Alpha 比例：同色正面遮住也能判别，半透明前景按实际 Alpha 计算。正式普通 PNG 覆盖遮罩使用与导出相同的遮罩足迹（不是遮罩图片自身的透明区）：几何仍从未夹切的两个独立图层计算，前景保留其实际遮罩；若指尖自身被夹切，再抓取一套夹切后的透明画格用于可见比例。没有可绘制的前景图层时不请求空画格，前景衰减为零。选择单独的指尖图层，以及不含目标手臂的躯干图层。没有相应轮廓或读不到原画格时不给数值；无法证明的角色部位拆分、无效遮罩关系、效果、摄影机、共享布景及其他无法证明顺序的镜头返回未知。

同一 Adaptive Parts 角色实例可传 `silhouetteProbe:{tipLayerId,torsoLayerId,tipPartId,torsoPartIds,includeProtrusion:true}`（两个 layerId 必须一致、指尖与指定躯干部位不能重复）。沿用相同冻结观察/透明 PNG 队列；逐帧核对私有部位隔离是否保持原本正式求值的选中部位、源图、骨骼蒙皮与位姿、owner 变换和透明度，且没有额外可绘制部位/图层。不能证明的帧保持 unknown；不把部位名称当解剖依据，由导演显式选定。距离仅指原画布内实际捕获像素中心；不声称画布之外的完整轮廓，不计算角色内部或前景遮挡后的可见比例（visibilityBasis unknown）。摄影机、复杂效果、无法隔离的表情及动态部位等继续保守回退。

`visibilityBreakdown` 分别给出原画布内未夹切指尖 Alpha 总量中，被自身正式遮罩去除的比例、被前景源上合成衰减的比例及仍可见的比例。三者按实际 PNG Alpha 计算，不比较 RGB；`fullContourVisibleFraction:null`、`stageClipping:"unknown"` 明示不以已裁到画布的分母冒充完整轮廓。仅独立普通 PNG 图层有此前景证据。原生部位先合成为 owner 栅格再实施其变换，独立隔离的最终画格不能证明该合成之前的遮挡量，故仍不给可见比例。可显式传 `includeVisibilityBreakdown:true` 请求当前素材复核。连续轮廓窗口或带此选项的正式 `job.status` 复核保留的实际素材字节（有界）以及当前工程实例和修订，无法重证即报告 unknown；查询初始/同步保留回执的 `mediaFreshness:"frozen-only"` 不是当前素材证明。更换前景需重新观察。

返回 `coverage` 的已测、外伸和完全不可见区间，仅合并原时间轴相邻且实际有对应证据的采样帧，缺帧和抽帧断开区间；持续时间是实测第一帧与末帧的时间差，单帧为 0。未请求的帧不等于通过。默认不计算轮廓外伸距离。 可另传 `silhouetteProbe.includeProtrusion:true`：在同一组真实 Alpha 图内，计算每个外伸非零指尖像素中心到最近躯干像素中心的欧氏距离，返回其中最大值 `protrusionPx`、原画布从 0 开始的像素索引 `farthestTipPixel` 和保留有效样本的峰值 `peakAmongMeasuredSamples`。不以躯干外接框替代轮廓，也不把被遮挡当作未外伸；缺任一轮廓则距离未知，未采样的帧不计入峰值。

普通前景图片可用 `layer.keyframe` 的 `upsert-many` 一次写入多段原生表演。 也可在没有后续横向键的尾段用 `edit:{kind:"author-pop-shake",startFrame:110,waitFrames:4,entranceFrames:6,settleFrames:2,shakeFrames:3,betweenShakesFrames:4,holdFrames:5,exitFrames:6,entryOffsetX:-700,overshootOffsetX:25,firstShake:9,secondShake:8,exitOffsetX:800}` 一次生成等待、弹入过冲、回稳、两次抖动、停留和退出。偏移以该图层原有横向轨道的末值为基准；阶段回执是镜头原生帧，生成的是可在时间轴继续编辑的普通 X 键，并且保留窗口前已有表演。若已有横向键占用起点或后续，整次拒绝，不覆盖手修；前一帧已有非阶梯横向键而入场会改变起点位置时，请将起点后移一帧以保留原曲线。生成回执和原始演出参数一并保存在指定图片图层；`query target:{kind:"object",shotId,layerId}` 的原生对象返回 `ordinaryPopShakes`，同样可另存 `secondShakeReceipt`。重开后用 `edit:{kind:"revise-second-shake",receipt,amplitude:18,preview:true}` 核对两个峰值原生键和覆盖范围，去掉 `preview` 并带当前修订一次提交。工作台「图片双抖 · 局部返工」可选择同一次第二抖、生成实际私有候选试看或取消后一次采纳；仍保存普通 X 键。外部保留的旧回执仍可严格核对后修改，但不会凭任意已有键补造原始演出留档。普通复制图层／镜头不继承原身份留档。仅改第二抖的正负峰值，保护第一抖、出入场和所有未选键。第二抖窗口的横向键、曲线或锚点如已手改则拒绝整次返工；采用后用新回执，原始参数中的第二抖幅度同步更新；第一抖及其他手修不被重新生成。对于普通手编键，局部返工用 `edit:{kind:"replace-authored",keys:[{timeMs,expectedValues,values}]}`：只替换列出的既有图层根键数值；新旧必须列出相同属性，任一所列原生数值与预期不符（包括键不存在）就拒绝整次写入。其他键和曲线参数保留，相邻区间的插值结果仍可能随数值改变。可在正式版本读取或核对后重新挑选要修改的键，不要改用普通 upsert 强行覆盖。一次修改对应一次 Undo。

百版轻量排练从 `rehearsal` 的 `start-batch` 登记：给定新 `planId`（也作为 `setId`）、当前 `expectedRevision`、`goal`、`shotIds` 和一次完整 `variants:[{label,operations}]`。此入口接收已声明镜头的普通图片 `layer.keyframe`、`camera.edit`、`audio.place` 和 `audio.edit`；可在同一候选混排摄影机与现有音频素材，不新增素材或修改共享定义。 `shot.artwork-return` 可明确指定普通图片图层，试换同尺寸且有来源校验的现有图片，不接收骨骼部件或同位置连续换源。合版仅核对实际选中的换源前后画稿，不要求留存没选中的候选素材。登记不物化计划，完全相同的计划编号可重查。 可附 `lockedPaths` 锁定同组中的现有内容，路径用正式差量选择器，例如 `[[{"field":"shots"},{"id":"<镜头ID>"},{"field":"camera"}]]` 锁整个现有摄影机。范围必须属于已声明镜头；生成、派生、合版或采纳不能改该内容。锁针对正在排练的这组计划，不是工程图层锁或跨进程授权。使用 `batch-status {setId,offset?,limit?}` 获取稳定候选 ID 和状态，再以 `batch-advance {setId,expectedRevision,candidateIds}` 每次推进最多八项。只对明确需要重试的失败项附 `retryFailed:true`；已成功或释放的编号不会再运行。已准备的候选只保留正式差量，照旧用 `preview/observe/compare/combine/confirm`；采纳才写正式工程。默认是会话内的显式分批。登记时也可指定 `autoAdvance:true`，编辑器按小批轮流推进已登记候选；本次命令返回或请求方断开后，仍在线的同一编辑器会话可以完成余下各批。用 `batch-status` 查看 `autoStatus`：`completed` 指无待处理项（失败数另列），修订变化时停止在 `stopped-revision`，不拿新版本替代旧基线。释放排练组可停止后续推进。不会自动采纳，也不会在编辑器重启后自动重放。 需要先挑试看方向时，登记每版可附 `direction`，再查 `rehearsal.batch-shortlist {setId,limit?,preferredDirections?}`（即 `rehearsal` 的对应 action）。仅从已准备、非空的候选中按导演给的方向顺序先各选一个，跳过完全相同的原生差量，不足再选未重复的备选；不绘制、不评分、不丢掉其他版本。返回编号可直接交给原观察、比较或合版入口。

可将 `variants` 替换为 `grid:{version:1,labelPrefix,axes}`，不混用。每轴提供 `label,shotId,kind,values`，可选类型：`layer-root-key`（另给 `layerId,timeMs,property`）、`camera-zoom`（`timeMs`）、`audio-volume`（`clipId`）、`artwork-source`（`layerId,originalAssetId`，值是已导入素材 ID）。最多 4 轴，每轴至少 2 个不同值，组合总数最多 100。按声明顺序穷举，最后一轴变得最快；10×10 会在同组登记百版。用 `batch-status` 查询 `gridRow.number` 和明确参数；按返回的候选 ID 单独推进、重试或合版。现有锁定与修订保护仍生效，登记不写正式工程。v1 不抽样、不随机选材、不运行表达式，不支持自动选角或引用另一批的结果；重启后如需重建，用同一参数找回编号，不假定临时候选 ID 跨会话保留。

**独立换源选项的新版本局部更新**：先通过正常项目素材导入注册具有新 UUID 与实际文件 SHA-256 的图片（保留旧资产），再显式发送 `rehearsal.batch-replace-artwork`（action 的 `kind:"batch-replace-artwork"`），参数为 `setId,expectedRevision,expectedBaseline,oldAssetId,newAssetId`。修订为导入后的当前修订，基线摘要为原网格的 `baselineDigest`。仅允许新目录项追加和明确的独立选项映射，原镜头与其他依赖必须保持不变并通过实际字节核对。同组保留未受影响的编号、候选 ID、原生差量及相同测量；替换选项行保留取样位置和显示编号、释放旧 ID，按返回的新基线通过原 `batch-rebuild` 逐行重建为新候选 ID。组内派生／合版候选须重新确认，不继承旧确认或旧观察授权。新基线的本次素材核对限已声明镜头；不同源镜头或额外工程修改用独立显式计划。此命令不改工程、不自动选材或采纳。

按实际落点和接触声排程初选：用 `batch-shortlist / ranking:{candidateIds,geometry:{shotId,layerId,boneId?,frameIndex,target:{x,y},scalePx,weight},sound?:{shotId,cueId,clipId,expectedOffsetMs,scaleMs,weight}}`，与旧 `contactSound` 二选一。最多点名 12 版，先去除零差量与重复原生差量，再求所选帧的舞台世界锚点（指定骨点或图层原点）与指定声效排程。各分量按给定尺度折算误差，再按权重求平均；越小越贴近指定目标，先挑不同方向再补同向，最多返回五个。缺锚点、静音或缺失声效等记为证据不足，不当成零误差；保留待生成、重复与缺证据编号。没有截帧、检查遮挡或试听，不是艺术评分；拿返回的候选编号再观察、合版或返工，绝不自动采纳。

如果要先按接触声的时间筛一轮，给同一个 `batch-shortlist` 附 `contactSound:{shotId,cueId,clipId,expectedOffsetMs,toleranceMs?,candidateIds}`。从 `batch-status` 选最多 32 个候选；先做原生差量去重，再用候选镜头的正式事件 cue 和绑定音频计算实际偏移。公差内优先，无法核对排其次，已知超公差放最后；同一档仍按方向分散。回执列出实际偏移、公差、未就绪编号，以及由于无变化或重复而未继续检查的候选。它只核对工程时间，不是试听、像素检查或审美分数。可把入选编号交给后续观察，也可换一批重排；候选和正式工程均不改动。

连续排练中，Agent 可用 `rehearsal.frame.read` 指定 `session,expectedRevision,shotId,jobId,candidateId,frameIndex` 读取该版已留档的原景 PNG，不必重跑观察，也不用接触本地文件路径。可选 `byteOffset` 和 `byteLimit`；一次最多 48 KiB 原始字节，解码各段 `chunkBase64` 后拼接，按 `nextOffset` 继续直到为 null。回执给实际读取字节数、总量和帧身份；未就绪、文件被替换或工程修订变更时不返回旧字节。旧任务状态回执保持兼容。

若只想快速比较代表帧，`rehearsal.frame.summary` 使用同一个任务及 `session,expectedRevision,shotId,jobId`。先考虑明确的 `focusFrames`、请求优先帧和已有的像素变化、求值疑点；以同一帧横看各版，不为了摘要再渲染。 `budget:{level}` 有 `minimal`（4 张）、`economy`（6 张）、`balanced`（默认 8 张）、`detailed`（24 张）和 `custom`（传 `maxImages`，1–48 张）。结果只返回读取引用、各版缺失和未入选范围；预算不足或某版缺失的关注帧列在 `focusIncomplete`。需看片时逐个用返回的 `rehearsal.frame.read` 引用加当前会话与修订；摘要本身不传 PNG，不能代替全段看片或证明无穿帮。 已请求审片检查时，摘要另列已留档的求值、地面支撑和声音时钟证据，给出镜头内精确时间与画格是否仍可读（每版最多 6 条，另计省略）；可将画格填入 `focusFrames` 追问，不额外占用本次选图预算；也保留实测像素变化与未比较范围。声音时钟不是听感，画格丢失不会被算作已看片。

普通单任务取帧观察的 `job.status {jobId,receiptMode?}` 支持 brief/standard/detailed/diagnostic；省略与 standard 完全一致。brief 保留任务身份、状态、实际进度、画格时间及当前可读性并指向原 standard 回执；detailed 展开既有回执和证据计数；diagnostic 只给允许的身份、计数、当前证据状态与失败是否记录，隐藏文件路径及原始错误文本。深查不会重绘或改任务签名；仍走原观察授权，已撤回的来源不能借回执模式读取。排练组/导出任务原状态合同不变。

正式视频作业（MP4/WebM）完成并有原生媒体探测及发布文件身份时，`job.status` 给出 `resultRef:{jobId,nativeJobId,expectedRevision,totalBytes,mimeType}`。当前原工程的 `session` 加此引用中的三个编号/修订字段可调用 `job.result.read`，选填 `byteOffset` 与 `byteLimit`（原始字节最多 48 KiB；默认从零开始、最长一段）。返回实际字节数、`chunkBase64`、总量及 `nextOffset`；按偏移逐段领取可在 CLI 断开重连后继续，读取不重跑导出。引用无临时路径，不包含成片内容。只允许原桌面会话、工程实例、目录、修订、原生作业与实际发布文件身份均一致的读取；文件改写、作业回收、切换工程、越界均拒绝。不能跨桌面重启或工程改版领取旧引用；先查询原作业状态/已保存的正式交付凭证，不因旧引用失效自动重发。完成、失败或取消的原作业另提供 `diagnosticRef`，其中 kind 为 diagnostic，包含 SHA-256、总字节数及同一作业身份。用同一 `job.result.read` 领取冻结的结构化 JSON，逐段拼接后核验 SHA-256；诊断只含正式状态、实际计数及证据是否有记录，不提供错误原文、任意日志、媒体探测原文或磁盘路径。重试会废止旧诊断引用，读取本身不重新生成诊断。准备快照过期的失败状态是可用性提示，不视为已完成清理的终态诊断；取消等实际终态清理完成后才封存。项目包仅在实际封存路径交付后才能领取；无正式封存引用时拒绝 project-package 请求，绝不把目录当文件。

读取 `director.review` 的 `action:{kind:"detail",reviewId,receiptMode?}` 时，`brief` 只回已保存的摘要、变化数和展开动作，不发送旧／新内容或画格；`standard` 沿用原回执，也是默认。 `detailed` 另按镜头与共享项目字段结算变化；`diagnostic` 再区分已记录的采集身份、临时对照和留档画格的核验状态。仅显式请求 `comparisonJobId` 或 `includeRetainedStill` 才查视觉证据，`brief` 不与这两项同用。读取任一档均不重放或提交编辑。

观察任务已受理但尚未取帧时，`jobId` 可立即查询或取消。普通观察返回 `status: "running", phase: "queued"`，排练观察返回 `status: "running", queued: true`，旧客户端可继续按原 `status` 轮询。等待正式导出的渲染器让出时也显示排队状态及 `waitingForRenderer:true`；已派发到资源等待的任务不因此重新成为可替换的本地排队项。正式导出归还后先取得真实捕获进度，再让给下一次观察；纯几何查询独立于此图像队列。取消排队项不停止当前取帧；在正式观察队列的下一次接续处，显式优先画格、单帧 Agent 请求、连续播放取帧、其它批量图像观察按此顺序选取等待项，同级先来先做，连续最多三次优先超前后先做最早等待项。正在进行的多版观察先交首轮优先画格；在已结算的原生捕获阶段之间最多插入一个等候单帧请求，再续做原批下一阶段，不抢在途读回，不重建已取得的帧。交互/几何仍走原编辑器/求值路径，正式导出和空闲预测仍走原有安全让出合同。合法替换承袭原有等待位置，不中断已经开始的观察；排队期间如果源修订或打开实例已经失效，不能转用新工程画面，需按错误回执重新观察。 同会话、工程实例、修订和排练组下，候选身份／版本、帧范围、优先画格与成像配置完全一致的普通连续观察共享进行中的取帧；界面与 CLI 仍各用自己的 `jobId` 查询、读图和取消。取消只放弃该回执，最后一方取消才停止共用取帧。已有多个回执的排队任务不可整体替代；已完成结果仍走显式重用，审片、跟拍、对齐和重试不参与该合并。

对同一正式镜头和图层，可用 `layer.keyframe` 的 `edit:{kind:"upsert-many",keys:[{timeMs,values},...]}` 一次提交最多 100 个不同画格的根属性值。复用单键校验与曲线、对白锚点语义；任一项失败整批不落编辑，合法整批一笔历史，重复净零不写。

让一个图层停一拍，用 `layer.keyframe` 的 `edit:{kind:"hold",fromTimeMs:833,toTimeMs:1000}`。第 20 至 23 帧保持第 20 帧的姿势，第 24 帧接回原位置与原曲线。只改本层的整体运动，表情、口型、其他图层及声轨照常播放。区间内的普通整体动作键会被替换，可一次撤销。遇到跟随台词的键会指出冲突。时间轴的图层菜单可从当前帧停四帧，也可启用循环区间指定起止。

要按鞋底、肩或道具握点摆动作，用 `layer.keyframe` 的 `edit:{kind:"place-points",anchorLayerId,keys:[{timeMs,localPoint,stagePoint,rotationDeg?,scaleX?,scaleY?}]}`。动作图层选本层或当帧直接父级。`localPoint` 为相对接触图层原点的像素偏移，向右、向下为正，`stagePoint` 为期望落点，二者均用 `{x,y}`；默认处于世界坐标（兼容 `editablePivot.world`），若传入相机画面点选得到的 `editablePivot.stage`，请同时传 `stagePointSpace:"stage"`（可选 `throughCamera`，默认 `true`）由后端换算回世界坐标。基于 `stage-pick`/`object` 点选结果写回时，可附带返回的 `pickToken` 作为 `expectedPick` 独立校验工程实例、镜头、目标、出场、演法、时间与相机模式，失效即拒绝写入。角度增量和缩放倍率沿用根属性含义，缺省取编辑前该帧的值；批次内任一帧修改了旋转或缩放时，本批各帧均会固定该通道，避免前帧改动静默改变后帧。要让鞋底连续几帧踩在同一点，给这些帧传同一落点。未指定的中间帧按原曲线插值。

## 从画面点选创建导演批注

1. 用 `query` 的 `stage-pick` 在目标时间点选，按图层和出场确认对象。取选中项的 `pickToken`，也可以用带时间的 `object` 查询返回的 `object.pick.pickToken`。
2. 调用 `review.mark.create`，传当前 `session`、`expectedRevision`、`shotId`、原样的 `expectedPick: pickToken` 和 `text`（例如“麻袋晚三帧落地”）。软件在选中对象的支点画圈并写入文字，返回 `markId` 和 `mark`。这一步可以一次撤销。用 `review-marks` 查询回读，换演法后重新点选。
3. 将 `markId` 和更新后的修订号交给 `review.rework.plan`，保留同一会话和镜头。可加 `previewInEditor: true` 试演。检查随动项、保留项及冲突，放弃试演无需写入。确认后用 `review.rework.apply` 采纳。创建批注本身不需要绑定音效，自动改时需要目标附近已有对应的动作或声画接点。

握持滑动检查使用 `review.grip-slip.check`：传当前 `session / expectedRevision / shotId`，手和道具的明确部件标点 `handPoint / propPoint:{layerId,partId,x,y}`（部件矩形内归一化坐标），以及零起帧 `gripStartFrame / releaseFrame`。用 `baselineTakeId / candidateTakeId` 标明不同的现存演法；只省略一侧表示当前演法。可提供已知遮挡画格 `occludedFrames` 和新增滑动阈值 `slipThresholdPx`（默认 2）。检查区间不含松手帧，回执列出可核区间、未知区间及峰帧。用同一命令加 `preview:"baseline"|"candidate"` 跳到峰帧的冻结只读预览，选填 `previewFrameOffset:-1|0|1` 查看有效相邻帧；关闭预览后可换另一版。该检查是已标点几何核对，不是自动像素遮挡检测，也不修改演法、工程或 Undo。局部手修后以当前修订号重查。


## 标定单次落脚

先查工程实例、镜头、图层与修订。时间轴选角色后用入点、出点限定范围，「落脚标定」可选左右脚、发生次与阶段，并在画布点鞋跟和前掌。不可见点可留空。播放头移开时可以回原帧继续；移动已有标记要明确选「移到当前帧重标」，再取点或留空。桌面命令 effects.marker.foot-contact 传 session / expectedRevision / shotId，在 edit 内传 layerId / side / occurrence / phase / origin / source / frame / range 及可选 heel / forefoot。帧号和 range.first / last 从零起且包含两端。显式 frame 使用所选播放头；省略时按来源帧率映射到正式时间轴，可用 alignment: {sourceStartFrame,shotStartFrame} 指定对齐起点。参考来源 source: {version,frame,fps} 保留来源帧率；返回来源毫秒与局部重算范围；同侧鞋跟、前掌分别由其前后可靠点限定。传原 markerId 可校正同一次，保留原始来源和身份；同帧省略点位时保留原坐标，明确传 `clearPoints: true` 才清空未重选的点位。更换帧时不会沿用原坐标。effects.inspect 可读回保存重开的标记。本入口记录或校正事件，不直接改腿部动画键。

参考片已正式导入后，可在「落脚标定 → 从参考片找落脚」选取片段，用当前播放头作为参考起帧的对应位置。分析只产生提议；采用一条才写入正式落脚标记，随后照常在画布校正。这段分析不需要联网，不移素材或动作键。

桌面命令 `effects.foot-contact.reference` 读已导入的 `assetId`、角色图层和至多 144 个原片画格（区间两端包含）。沿用本地 MoveNet 读踝点，先用角色外分散背景扣除共同平移。明显切镜时重置；低纹理、遮挡、无法可靠配准会列不确定区间，不补造步子。单帧跳变或拉伸不能独自构成完整落脚。MoveNet 不提供鞋跟和前掌；轮廓清楚时，以独立鞋形证据提出推测抬跟。可提供起帧 `shoeAnchors`，或在明确画格传 `anchors: [{frame,side,points:{ankle,heel,forefoot}}]` 补点；工作台可在同一参考播放器直接点取，补分析附近画格，不替换范围外的提议。失跟即留空，源片点不作为当前工程坐标。需采纳时，沿用 `effects.marker.foot-contact` 的已知时间对齐和实际画布校正；可变帧率暂不转换成固定帧率标记。

有自有镜头画面轨迹时，`effects.foot-contact.observe` 的 `camera: "native-shot"` 用正式相机和图层投影反解到工程坐标；外部已测配对可用 `camera: "external-background"`，逐帧提供角色点、分散背景对应和切镜标记。都只返回提议和不确定范围。不要把动画帧、用户手标或模拟踝点测试当成特定实片的识别验收。

「视图 → 排练 → 多段参考分阶段拼接」与 `rehearsal / combine-reference-phases` 共享同一排练合版。传 `expectedRevision / label / picks`；每项声明 `stage:"heel"|"settle"`、`source/target:{shotId,layerId,eventId,startMarkerId,endMarkerId}`、明确的 `partIds/boneIds`。先按既有落脚工具核对或手标同侧同次阶段边界。源动作需有可重验的原片帧依据；逐项标出缺测、手修、范围或重叠冲突，保留 A 原版并列出可独立试看的候选。两边都配对的阶段是原生动作布置，保留原帧、动作源时钟、目标范围和蒙版；只通过已有 `preview / confirm` 试演及采纳。重开后在动作属性查原帧；如需改单个源键，用正常的动作实例副本入口，不修改来源镜头或共享动作。

可用 `effects.bind` 把已编辑的道具交接键（`parentKeys:[{layerId,timeMs}]`）和非起始手动运镜关键帧（`cameraKeyTimes:[timeMs]`）同时绑到一个节拍。明确绑定后，再在排练变体里试移节拍，所绑定的前景、道具归属键和运镜按正式规则联动，不接管别的关联或带对白锚点的运镜。

已用 `effects.bind` 关联的接戏动作（或普通时间标记）可用 `effects.retime.plan` 传 `shotId,cueId,targetTimeMs,expectedRevision` 查看随动、锁定声音与冲突；`effects.retime.apply` 在同一修订重新校验后一次采用，保留其他合法内容。工作台「特效时间标记与关联」可在播放头查看影响、试播并采用。重排使用现有图层、动作、交接键和音轨，不复制表演或素材；有对白锚点或专门接触求解的范围沿用其原编辑入口。

同一次移拍可选择同一接点已绑定的 `audioPolicy:[{clipId,mode}]`（最多 16 段，不能重复）。`follow` 从当前手调偏移开始跟随，`lock` 固定片段绝对时点且保留关联，`detach` 留下原片段，只解除这个链接。计划回执分别给出片段前后时刻与偏移；整次移动若有冲突，不提前保存声音决定。工作台关联行的「本次移动时怎样处理」只是草稿，直到采用；`effects.retime.plan` 传 `previewInEditor:true` 可试听草稿。改时也可作为 `rehearsal/start` 或 `derive` 变体的唯一 `name:"effects.retime"` 操作（传 `shotId/cueId/targetTimeMs/audioPolicy`），沿用排练的正式预览、确认和撤销。明确移拍的排练留存也核对原镜头基线；此镜头有后续修改时请从现版重新试演，不会把旧声音决定静默采纳。只以原生 ID 编辑来源镜头；作品若重复引用该来源，此入口不是只改某一次出演的独立 Take 工具。

普通对白可设置逐字字幕：检查器「字幕时间」或 `dialogue.edit` 的 `edit:{kind:"subtitle",revealMs:350}`（1–10000 毫秒，`null` 关闭）。首个字符随字幕出现，按完整字形推进；较短字幕窗口会提前展开完，留至少约两成时长阅读。预览和烧录成片沿同一字幕时钟；不改对白或配音时间，也不改导入的 SRT 字幕轨。

已有关联的喜剧节拍也可先留版：`rehearsal.start / derive` 的变体可用 `effects.marker.set`（必填既有 `markerId`）挪普通时间标记，并用 `effects.audio.timing`（`cueId / clipId / mode`）让某条声音跟随、固定或解除关联。先比较并试听实际联动，确认后一次采纳；不会把固定声音跟着挪。 回执的 `fixedSoundTimings` 和排练面板列出本次受影响关联中确实没有前后移时的固定音轨；单独手改过时点的声音不列在这里。落脚仍用专门的落脚入口；选用的事件标记和关联须先存在。
已采纳的独立视觉喜剧触发（原生 expression / visibility 完整切入及恢复键）可在排练工作台选择「已采纳的视觉触发」，或从正式镜头的生成起点事件读取 `comicCue` 与该事件的 ID。新 `rehearsal.start` 变体仍用 `shot.comic-cue`，在 `input` 带 `reeditCueId`（原起点事件 ID）、原 `target` 和修改后的 `cue`（同一对白 ID、唯一触发字、帧偏移及持续帧）。原有两键身份保留，仅重编该对视觉键；原声、口型及无关表演保持。旧工程无生成身份、任一生成键已改、对白/素材绑定已变、帧超范围或存在联动时拒绝，先保留原版。额外冻结嘴部的三事件组合当前不提供此重编入口。确认一次写入，取消不写。


脚步声绑定使用既有 `effects.bind`：用 `driver: {kind:"marker", id:<落脚标记编号>}` 与普通 `audioClipIds`，保留片段相对于落脚的现有偏移。只改腿而未移落脚不重排声音。`effects.audio.timing` 使用 `cueId / clipId / mode`，可锁定这一段时间（`lock`）、从当前偏移恢复跟随（`follow`），或只断开这一段声音（`detach`）；不会删片段或断开其他关联。将 `effects.marker.foot-contact` 作为排练候选操作，可在「视图 → 排练」试听同一音轨，候选回执区分 `directPaths / followingPaths`，列出 `linkedSoundChanges` 的前后时刻。关闭预览不写工程；采纳和撤销沿用正式工程事务。声音轨上可手动调偏移与音量，也可用 `audio.edit` 的 `replace-source`（`assetId`）更换现有片段素材、用 `mute`（`muted`）独立静音而保留原音量。替换素材不丢失原片段编号和关联，例如可选不同材质、力度或距离录制的脚步声。可在素材库给录音添加 `材质:木板`、`力度:轻`、`距离:近` 等关键词（也支持 `material:`、`force:`、`distance:`）；绑定行的「按录音属性换声」可独立筛选三项再选实际录音，找不到则保持原声。

在「视图 → 排练 → 试演单次抬跟」选择已有抬跟标记、覆盖该次动作的原动作段和脚骨骼。用鞋跟和前掌手标确定鞋底方向；可选支撑图层，把同一鞋尖锚跟到运动的踏板。不改原动作，并排预览原版、抬跟及延迟版；默认晚两帧，时间从该次自由摆腿段取得，下一落地保持原时刻和姿势。腿够不到或剩余时间不足时不采纳任何改动，可降低抬跟角度或缩短延迟。采纳新增仅供当前角色实例使用的动作，骨骼源键可继续编辑。

需要沿台阶或跟随平台时，在时间轴选场景图层，打开「接触标记」，在画布点两端绘制有边界的地面或座面；轴点和握点可只点一次，也可追加末端记为一条局部线。标记保存在图层局部坐标，跟随可动布景；选中图层会在画布显示。沿用共享布景提取/新建镜头即可复用，也可单独推送或恢复「接触标记」继承。桌面用 `layer.visual.edit` 的 `contact.mark`（`timeMs, mark: {kind,name,start,end?}`，输入是该帧舞台坐标，带既有 ID 时替换）和 `contact.remove`（`markId`），用图层视觉查询读取保存的局部值。

Agent 使用同一 `rehearsal.start / derive` 操作 `foot-contact.rehearse`，传 `shotId / markerId / sourceEventId / footBoneId / heelLiftDeg / delayFrames`，支撑面在其他图层时传 `supportLayerId`，沿已画的地面线时还传 `supportMarkId`。达不到的版本不会清空可用候选，回执列出减量方案或未找到可行版本。开始时声明 `allowSharedDefinitions: true`，用原版与候选真实预览；采纳前显式复核角色动作库影响，再传 `authorizeSharedImpact: true`。原动作、其他循环及其他镜头不写入。

双人道具交接（M22）在同一看得见的道具上画两个「握点」，再从检查器「双人道具争抢与交接」选手、握点、松手先后和前后层深。角色必须有明确标定、无歧义的左/右手骨末端，且与握点同一层深。主导者用正式父级键推动一个实际道具，另一方不会另生成一件；两只手只在各自握持段跟随。松手后回到原有手修，飞出使用已知的上一帧运动方向和选填推出量。请预览再采纳；已有冲突手锁、循环父子链、到不了的握点或不能安全覆盖的编排会指出问题。

Agent 用 `prop.handoff.plan` / `prop.handoff.apply`，传 `session / expectedRevision / shotId / input`。输入有 `propId / first / second / flightEndFrame`，每只手填 `actorId / handId / markId / graspFrame / releaseFrame`；可选 `leadSwitchFrame / depthMode ("preserve" 或 "inherit") / releasePush:{x,y}`。只读计划可设 `previewInEditor:true`。用 `editorialCut:{sequenceId,occurrenceId,frame}` 在交接段硬切，创建正式独立镜头并让作品序列承接同一源时间；不支持变速、倒放、已有重叠转场或另有演法的出镜；存在实例私有动作时仍可在原镜头交接，但不自动复制镜头。也可用 `cut:{shotId,propId,afterFrame,ownerId}` 核对相邻镜头真实边界的唯一道具、归属、姿态和飞出方向；带 `carry:true` 仅把接续位移写入下一镜未编排的独立道具，两种切法不要同时用。按一次采纳进入正式历史；可先分别预览两种松手顺序。对含双镜生成记录的已采用交接，可重开后从原镜道具沿用同一起拍和切点，交换松手帧；不会生成重复镜头。切点或已生成的键、末端锁、接续基准若被另外编辑，拒绝覆盖；未记录旧版本不推断轨道归属。第一阶段只处理原生单件图像道具与手部枢轴，不生成指节形变、撞击或落盘。 道具交接与故意接空可在 `input.outputFps` 指定目标成片的 24、30 或 60 帧；不填沿用工程帧率。此字段只决定正式成片画面核对的采样，不改变已编排的接触帧、原生轨道或导出设置。

转身换面（M27）用检查器「转身换面与接续」或 `character.appearance-turn.plan` / `character.appearance-turn.apply`，传 `session / expectedRevision / shotId / input`。`input` 包含 `layerId / skinId / switchFrame / endFrame`，支撑脚使用 `supports:[{boneId,layerId,markId}]` 指定已校准的地线，`grip:{handBoneId,propLayerId,markId}` 指定真实手挂接及道具握点，`look:{headBoneId,targetLayerId,frontAxisDeg,turnedAxisDeg}` 提供两装配的头部局部朝向校准。帧号从 0 起。计划检查实际画面部件已改变，脚未离开该点、握点没有跳变、校准后的头向仍朝目标；头向不是眼球追踪。已有脚锁、手修、动作、相机和其他装配事件不改。多处共用的源镜头或演法先为当前出镜另留独立镜头，避免连带改其他出镜。换向和恢复是同一次出镜的两个原生装配事件，可传 `retime:{switchEventId,restoreEventId,oldSwitchFrame,oldEndFrame}` 原位移时；已连到效果或对白的事件须用其正式联动工具一起调整，不局部挪动。计划可带 `previewInEditor:true`。落脚、持握或头向没接好时先用现有姿态和接触工具校准；缺侧面则返已有角度和手调、另排硬切建议，不替角色生成新侧面或自动合成不同骨架。

多人争抢的局部复用（M24）仍使用现有多人配方。用 `recipe.ensemble.exchange.capture`（`session / expectedRevision / shotId / title / input`）从已核对的本地演法提取：给出已存在的两手锁区间和命名握点、道具、桌盘、唯一碰撞声画联动、落盘和停顿帧；选填的切镜必须是原作品序列的真实硬切。保存相对节拍和可适配动作，不随配方保存源角色、绘图、声音素材。GUI 在「多人配方与角色槽」保存与套用。

沿用 `recipe.ensemble.preview/apply`，`run.exchange:{kind:"full",first:{handId,markId},second:{handId,markId},table:{layerId,markId},plate:{layerId,markId},soundId,reactionLayerId,delayFirstFrames,depthMode}`；把现有场景的两位演员与替换物绑定到 `first / second / prop` 三槽。实际解算手锁和脱手后再按原落盘节拍计算中间接触，只给这个接触写入一次声音及显隐反应。用 `run.exchange:{kind:"timing",pause:true,cut:true}` 只借停顿/切镜：用正式插入空档、拆镜能力，不导入源演员或道具；不支持全轨安全移动的目标保留原样。锁盘不足、缺图层、兼容动作无法匹配或已有重复声画时不采纳。原演法不改，目标一次采纳可以整体撤销。

分层 PSD 屈膝试演（M26）：素材导入面板的「导入分层 PSD 角色」或 Agent `character.autorig.import.psd`（`session / expectedRevision / shotId / sourcePath / operationId`，可选 `characterName`）只读取本机原稿，转入当前镜头的独立原图部件、保持像素偏移与前后绘制顺序；即便像素相同也为各图层单独建素材身份，并记原稿校验码与层路径。交给正式拆件 AutoRig。支持 8 位 RGB、画布内的原始或 RLE 栅格图层。隐藏、蒙版、智能对象、文字、ZIP 像素或混合效果等不作为普通部件，逐项说明，不退化成合成截图。可明确识别的上下腿才自动绑定，并尝试正式小腿蒙皮；失配保留位图，不宣称已绑定。不能用限定格式导入时，在原稿副本另存拆件，不要覆盖原件。

「屈膝试演与单处补图」对应 `character.knee-audition.plan/apply`，传 `session / expectedRevision / shotId / input:{layerId,side,frame,bendDegrees,donorCharacterId?}`，`side` 为 `L/R`，帧号从 0 起。计划可带 `preview:"original"` 或 `"candidate"`，使用临时原生骨骼姿势。可以同拍比较兼容装配并只采用相同裁切与比例的小腿补图；没有采纳时不改工程。采纳时仅写这个实例的图像覆盖，临时屈膝、源骨架、原稿、镜头与既有手修不改，支持撤销。黑线和裙摆遮挡须看实际预览，程序不作像素级合身判定；缺件处不编假关节、落点或时机。要明确提交占位，检查器可选现有图片和舞台坐标，或给 apply 传顶层 `placeholder:{assetId,x,y}`。仅在近似结果的指定帧放入独立、可撤销的占位图层；原图、角色和动作轨不改，不视为落点已核实。如果当前实例有已存身体姿势，近似结果可以从该帧打开原生「身体姿势」工具，默认写入当前帧关键帧；预览和采用仍须分别选择，不视为落点已核实。近似结果可直接打开正式「换成整图」工具，限定该次出场，显式确认后暂存可恢复的分件表演；不把整次换图误称为单帧替代。Agent 可用同一实例范围的 `character.appearance.plan/apply`（`rigAppearance:"whole"`，后续可恢复）。

道具单次回弹（M23）在检查器的「道具飞行与回弹」与 `prop.rebound.plan` / `prop.rebound.apply` 共用。先用画布接触标记在桌上画支撑线、在盘上标落点（线标记取中点）。命令传 `session / expectedRevision / shotId / input`；`input` 包含 `layerId / startFrame / releaseDelayFrames / landingFrame / plate:{layerId,markId} / reaction / weight / elasticity / friction / holdFrames`，可选 `table:{layerId,markId} / lockedContactFrame / keepHold / reactionDelayFrames / replaceInside`。帧号从 0 起，`reaction` 支持 `graze / block / impact / rebound / pass-through`。只处理显式目标：没点名的物件不碰撞，桌面异深度不强制接触。只读计划返脱手、接触、回弹顶点、落盘帧及该落点；时间不足返回排布建议，不改变锁定拍或自动让步。按同一工程修订明确应用后，对象位移键可照常编辑、保存和撤销；选段已有位移键须显式允许替换，绑定对白的键不覆盖。回执的实际接触帧可给下游声画联动使用，本命令不生成声音。

故意接空复用同一入口：声明 `input.intentionalMiss:{receiverLayerId,handId,gripMarkId,passFrame,clearancePx,maxApproachPx,releaseFromActorId?,liftPx?}`。若原先有人拿着，明确给出原父级人物，让脱手拍从该人物脱离；不覆盖飞行段已有归属键。已有脱手键时不再请求生成它。漏接拍及其前后帧核对同深度真实手骨与握点：路径须横过该手，三帧最近间距须落在指定下限与接近上限之间。原有挂接若只能用回退姿态，拒绝生成脱手。回执只证明该握点和手骨、落地无持有者，不声明整件道具没擦到、未被遮挡。落点、时长、抬高量可调整；桌面反应仍走原有碰撞/回弹/停顿。只读 `prop.rebound.plan` 可带 `previewInEditor:true` 播放候选。采纳只写该道具的原生脱手与位移轨道，不改演员或添加接手锁；重开后可手修原生键，或明确允许替换区间内既有位移键再编排。可选 `intentionalMiss.speedMode:constant|ease-in-out` 调速度，`editorialCut:{sequenceId,occurrenceId,frame}` 在唯一原速、无重叠出镜内生成图片道具的独立接续镜头，核对切点两侧的实际道具身份、姿态、归属和成片样本。跨切后的镜头均为原生可编辑镜头。接住版见下段。

已有飞行的接住：检查器「双人道具争抢与交接 → 用已编好的飞行接住」从播放头选真实接手、握点与握持帧数；`prop.handoff.catch.plan/apply` 接受当前 `session/expectedRevision/shotId` 与 `input:{propId,receiverId,handId,markId,frame,releaseFrame}`（零起帧）。前一帧无人持有且握点未贴手，接住帧必须已与同深度真手骨对齐；不会移动原动画把道具吸到手中。只增加接手分件的原生父级键和放手帧，检测握持中分离或与已有归属冲突即拒绝。预览不写工程，原飞行键继续可编辑。也可显式传入 `flight:{startFrame,liftPx,speedMode?,releaseFromActorId?,editorialCut?,outputFps?}`（飞行 1–288 帧），从起点真实姿态到指定接手握点生成可编辑弧线；有持有者须明确给出脱手人物，飞行段无人持有，接住和放手继续由相同原生挂接规则核对。抬高量为弧线相对起终点连线的中点高度。预留手写位移、事件、归属和手势发生冲突时拒绝生成，不移动人物或静默覆盖。可按同样的 `editorialCut` 生成独立接续镜头，跨切比较走作品时钟；预览／取消不落盘，采纳后重开仍可通过镜头的原生位移键手调，跨切两侧独立编辑后需重新检查接续。

门手交接（M21）：在门上用「接触标记」取轴点（轴线取中点）和握点（握线取握住时最近的局部点，全段不滑动），在握住帧先让手对齐握点。门的属性「门手交接」可选择角色手部末端、原动作，指定握住 → 门带手 → 松手 → 回原；手部须为角色骨骼中已保存的左手或右手，手工绑定可在「骨骼设置」保存用途（Agent 用 `character.bone.edit` 更新 `changes.semanticSlot`），原速预览后写入原生亲子补偿键和实例私有骨骼源键。Agent 用 `prop.door-grip.plan`（可选 `previewInEditor:true`）和 `prop.door-grip.apply`，传 `session / expectedRevision / shotId / input`；input 为 `doorLayerId / actorLayerId / sourceEventId / hingeMarkId / gripMarkId / handBoneId / gripFrame / handoffFrame / releaseFrame / recoveryFrame`，帧号从零起。图层视觉查询读回交接，改松手帧会从原动作和当前父级重算；生成键若已手修则保留，不静默覆盖；保留方案引用的私有动作会留在原版，当前方案改用新的私有动作。不可达时返回具体帧及局部调整建议。松手后不再跟随门，不新增道具实例；回执的 `releaseMarkerId` 可供 `effects.bind` 把音效、镜头和反应系在同一松手点；现有跟随与锁定按原规则结算一次。本操作不自动绑定资源，也不一次解算多个拉手角色。

落座与抽椅（M20）使用角色臀、背两个点标记，独立家具的座面线和靠背标记。角色检查器可分别预览 `hover`（悬停）和 `stumble`（失衡），不改正式工程；也可用 `character.seat-support.plan`（可选 `previewInEditor:true`）及 `character.seat-support.apply`。命令传 `session / expectedRevision / shotId / input`，`input` 含角色和家具图层 `layerId / seatLayerId`、四个标记 `hipMarkId / backMarkId / seatMarkId / chairBackMarkId`，以及按顺序的零起帧 `approachFrame / sitFrame / releaseFrame / recoveryFrame`、`reaction / reactionDelayFrames`。选填 `limbs:[{boneId,layerId,markId,phase:"seated"|"reaction"}]` 以正式末端锁保持手脚支撑，可微调 `fallDistance / leanDeg`。也可作为 `rehearsal.start / derive` 的 `character.seat-support` 操作留版。不同深度、超出可达范围或者已有手排亲子键冲突时不写入。正式应用只写这段图层亲子键及请求的末端锁；离座后的身体不再跟着椅子走，恢复点回到原亲子关系，原动作和骨骼手修不覆盖。

伸手取物（#2037）使用角色的明确左右手末端骨和独立道具的握点/握线。属性「伸手取物」或 `character.reach.plan`（可选 `previewInEditor:true`）、`character.reach.apply` 接收 `session / expectedRevision / shotId / input`。`input` 包含 `layerId / handBoneId / sourceEventId / targetLayerId / gripMarkId`、本镜零起帧 `approachFrame / contactFrame / recoveryFrame`、姿势 `posture:"standing"|"seated"`；选填 `protectedBoneIds`、`maxBodyShift`（允许站姿根骨在角色坐标中移动的上限，默认 0）。先试原握点、前臂、双骨手臂、独立肩链；显式允许且有可验证脚锁时才试重心移动。所有候选均以正常求值核对手和原锁，坐姿不改变座面绑定；未知支撑明示，不能安全达到时保留原版并提示改握点、走近或更换交接。常规采用仅写当前实例私有原生动作，不拉伸骨骼或自动迈步。显式选填 `walkApproach:{startFrame,endFrame,distance}` 后，只有站姿且原手/臂/重心均不可达时，尝试使用既有原生两步和返回步态；前后各需至少12帧（返回从 recoveryFrame 后一帧开始），唯一左右腿骨与可见分件映射，范围无末端锁、相关手修、父级或冲突变换。正常求值证明走近后的手与原握点、双足图像实际运动、相邻图层与返回站位不变，否则保留原姿态；落地标记仍为原生步态推测而非实际足底接触，因此 `tier:"walk"` 的 `support:"unknown"`、`walk.landingEvidence:"native-inferred-not-verified"` 必须区别于已证支撑。原速确认仍需导演。


## 正式画面观察

`observe.frames` 支持最多 12 个样本和可选 `region:{x,y,width,height}`。区域用输出像素坐标，软件先按正式动画、镜头、遮罩和字幕合成，再从完整像素裁切；不会把孤立图层冒充场景。对照已有已完成观察时传 `compareToJobId`，保持同一工程实例、镜头、帧序列、机位模式、输出尺寸及区域；回执配对实际文件和求值状态。旧图已释放就标不可用，当前图不会冒充旧图。对照和区域是观察功能，不改变正式导出。

## 非破坏性排练

「视图 → 排练 → 新画稿回旧镜」从本项目已入库的原画和新图查引用，按镜头勾选，也可只勾一个部件。分别试播原画和新稿，核对尺寸、朝向、遮挡、关节和握点；工具保留原坐标、蒙版、挂接及时间轴，不自动识别新画的解剖或视觉遮挡。普通图层须等尺寸；可兼容的分件图片保持原裁切比例和编排，像素绑定、私有画稿、换装事件、定稿、共享场景和已有独立方案原样保留，可改用合尺寸替代图另做局部试演。原资源与已导出的文件不会被覆盖。

Agent 使用 `rehearsal.action:{kind:"artwork-return-impact",expectedRevision,input:{originalAssetId,replacementAssetId}}` 取得同一影响清单。再用 `start` 声明选中的镜头清单和一个候选；每镜一个 `shot.artwork-return` 操作，包含 `shotId` 与上述 `input`，可加 `targets:[{layerId,partId?}]` 指定镜内部件。使用同一套正式 `preview / confirm`，返回自动记录的 `directorReviewId`；两侧画稿实际文件都不能缺失或与入库内容不符，即使允许其他历史素材缺失也不例外。保存重开后，进入指定镜头的「采纳历史 → 预览撤回 → 只预览撤回本镜」；Agent 用 `director.review / reverse` 的 `groups:[{shotId,kind:"content"}]`，先预览，再附新 `operationId` 确认。复用 `restore` 和原撤回回执恢复此次实际撤回，不回滚另一镜或原画定义。撤回与恢复均核对将重新呈现的文件与回执指纹，缺失或改写则不动正式工程。

### 限定范围的脚部复查与试修（M18）

连续观察回执的 `reviewGroups` 把同一镜头、已识别的脚骨支撑、接触声音轨或对象疑点放在一起，保留每版的可回跳帧、缺帧和窗口外未查范围。人工记录不会因为对象或类别相同就推断同因，仍逐条保留。求值线索不是像素、听感或创作改善结论；从原速带声对照核查本镜、前镜收尾和后镜开头。

排练里的「按限定范围复查或试修」或 `rehearsal.repair-start` 声明 `scope`：`shotId/layerId/markerId/sourceEventId/footBoneId`、含两端的零起帧 `range:{startFrame,endFrame}`、可选 `protectedRanges`、可选 `ground/alternate:{layerId,markId}`、`tier/maxAttempts/maxElapsedMs/maxCostMinor:0`。五档是 `observe/suggest/trial/local/continuous`；额外操作权限逐档增加。试修只可增加这一脚的独立原生动作，不改原动作、意外情况以外的保护段、标记、面部、镜头切点和其他效果。无对象授权、跨范围、碰保护区、尝试未经批准的支点均拒绝。

原生脚部 `rehearsal / repair-start` 的正式连续授权默认记账（工作台显式传 `scope.durableLocalBudget:true`，旧命令省略此字段也不能绕过）。同一桌面按原工程位置、Project、镜头及抬跟标记保留最多三次本地派发；更换假设或重新打开不重置。先占用，再交原生试修；未得到结果仍计次。`durableBudget.consumed / known / limit` 区分已占用、已登记原生结果和本次授权上限。此模式仅支持逐项 `repair-derive`，不允许走旧的递归 `repair-batch`；其他手动模式原样保留。重开须从当前镜头重新核对范围，旧候选只按既有留存入口回看。已记账候选的明确导演判定「无改善／变差／难以确认（保留原版并停下自主试修）」，或原生试修确认为轨迹重复，会带来源写入同一疑点；重开可读 `durableBudget.stopped`，不再派发或占下一次。同一桌面、同一疑点的正式试修、复核或采纳仍在结算时，其他候选可观察，但应等待原回执，不并行派发或采纳。正式停止已确认但保存失败时，仅在本次桌面会话阻止继续试修或采纳，不宣称重启后仍记得该判定。仅明确针对已登记候选的导演难分判定可成为持久停止依据；自动推测难分、超时、缺候选、丢失结果和没有明确原因的旧记录不会冒充导演判定。手动试修仍可独立使用。不自动采纳、不修脸、不调用外部服务。

独立掉脸试修使用同一 `repair-start/repair-derive` 本地正式次数服务。声明 `scope:{shotId,layerId,facePartId,expressionEventId,originalAssetId,originalSha256,range,protectedRanges?,occurrence?,tier:"continuous",durableLocalBudget:true,maxAttempts,maxElapsedMs,maxCostMinor:0}`；派生使用 `attempt:{cause:"restore-original-face"}`。仅接受有界、两侧实际为同一已获准图片表情且原生脸部真实可见的表情键，Main 在占位前及派发前核对确实缺失的工程资源路径及原脸实际 SHA-256。占位后若资源或权限变化，保守计一次占位但不派发；结算成功后回执为 `no-candidate/admission:not-dispatched`，不冒充未知或原生候选。拒绝锁定、共享／重复出镜、无法核对原脸及不确定范围。使用原生表情编辑生成可观察、可留存候选，原版、其他键和声音不改；重复候选使用原持久停止及幂等回执。同一原生疑点、当前独立出镜最多三次。现阶段未证明实际像素改善与已试听的原声，因此即使导演标改善或给出采纳许可，也不自动采纳；导演仍可复看原版及候选。非机械素材缺件、复杂角色／重复出镜适用范围、专用图形界面与真实安装版观察未覆盖。

`repair-derive` 传 `setId/expectedRevision/attempt`；`attempt` 选择 `cause:"ground"|"alternate-support"`，并传 `heelLiftDeg/delayFrames`，可在校地面时附 `groundLocalYOffset`。有支撑面时用其自身 Y 轴单位（随父级旋转、缩放或翻转），无支撑面时用舞台 Y 单位；不是屏幕或缩放后的像素。连续试修可附显式稳定 UUID `attemptId`，断线或重开后使用同一编号和同一授权输入只读回原尝试状态，返回 `repair-attempt-recorded`，不派发第二次或扣下一次；记录仅证明历史结算，不证明候选仍存活；历史候选 ID 仅以 `historicalCandidateId` 返回，`candidateAvailability:unavailable`，未结算结果保持 unknown。它只生成候选，不改共享地面标记；已登记的正式连续事项请逐项调用 `repair-derive`；旧 `repair-batch` 不能派发这些事项。先成功打开同一候选、同一版本及修订的正式原速预览，再用 `repair-review` 记导演判断 `improved/no-gain/worse/uncertain`。无改进、往返同样的曲线、超时、超过次数或难判都只停该项并保留原版和已出的候选；没有外部服务、自动购买或自动审美判断。

采纳仍用正式 `rehearsal.confirm`，已审阅改善且档位至少是 `local` 才能传 `repairApproval:true`；需要共享影响授权时仍要明确 `authorizeSharedImpact:true`。正式留存、素材核对和选择撤回沿用原流程（工作台「采纳记录」或相应 `director.review` 回执）；较差版本可在保存重开后单独撤回，未采纳留存重开只供回看，不继承旧授权。


`rehearsal` 要求当前工程 `session`，具体动作放在 `action`。用 `start` 声明目标、基准版本、明确的镜头列表和命名变体（复用 help 中列出的原生编辑）。用 `derive` 从现有候选继续编辑，用 `compare` 查看正式身份定位的实际差异。可以排练图层变换、转身、表情、分件、脸部与骨骼键、动作、对白、口型和相机等原生操作。画面用已有草稿预览入口：先选择目标镜头，关闭已有预览，再用 `preview`。确认时传当前版本，候选会在实时工程上重新核对；正式确认产生一笔正常历史，净零不写。普通排练和双人站位若未写导演备注，仍以候选名称记录原始采纳；现场喜剧节拍例外。可精确核对的原生根键移动把原地址与新地址作为一组局部撤回，任一地址后来手修便保留冲突，未改到的邻键、其他镜头和表情不随之撤回。用 `release` 主动释放。用 `extract-motion` 可从未采用候选的明确镜头/图层/时间段提取正式根动作预设与配方，只写资源，不把候选表演写上时间轴。候选默认是会话临时数据。用 `retain` 显式保留单个候选的变更；建议预先传一个调用方 UUID `draftId`，回执丢失时可凭它 `resume`，同 ID 同内容只保留一份、不同内容拒绝覆盖。在同一本机原生工程重开，用 `resume` 核对当前版本后恢复为新的临时候选，不直接写时间轴。有真实冲突时不会恢复到错误对象。用 `list-drafts` 查当前本机工程的候选和涉及镜头；`discard-draft` 只移除排练留存，不回滚正式镜头。确认前捕获列表中的 `source`，作为 `expectedSource` 提交可防止清理已变化的对象。确认时先在 Main 留存该次差异，再再次核对当前修订和授权后应用；返回 `retainedDraftId`。留存失败不会提交。重开后即使该差异已在正式镜头，也可找回为可继续派生的候选。工作台的「视图 → 排练」用了相同的派生、留存、找回和确认流程。  已留存候选按资源内容哈希冻结所用视频及原始显示帧时间戳（与图片、音频共享 64 MiB 捕获预算）。重开候选后，原速预览用历史视频源按原时间轴取帧；同名替换不会改旧画面。回执的 `pinnedVideoCount` 和 `missingVideoIds` 指明视频留存范围。预算不足、源缺失或旧草稿未冻视频时明确降级，不以现版补旧版；同源版本变化时可以继续私有派生但不覆盖正式镜头。删除留档显示历史视频引用，最后一个引用删除才回收源。

现场独立换梗对照（#2077 / #2121 R016）：原画、确切获准替代图、同一图层同一触发区间的无梗版（可另加仅静音指定音效）全部原生构造成功后，采纳前的正式留存同时记录 `comicChoiceHistory`（同组编号、镜头/图层、用途、对白触发字及确切切入/恢复帧时刻、原图/替代图的登记版本、各候选编号/版本及原生差异摘要）。复用现有留存媒体预算冻结两张比较图；`comicChoiceMissingImagesAtRetention` 如实标明留存时缺件。正式采纳仍核对实际可见的原画字节，换图另核替代图；不能以接受历史缺件跳过当前使用的画稿核验。现场画稿校验独立于可选的比较历史容量：明确对应的无梗、静音原画及单独换图同样在确认前再次核对实际字节。未取得完整比较证明时可独立采纳合法候选，但回执明确比较留存不可用。只有 Main 收到当前版本确切采纳的正式成功回执才登记 `comicChoiceConfirmed`，否则仅为采纳前记录。`list-drafts` 和工作台「已留存候选」可查这份比较、当时采纳项及缺件；只在当前同一镜头触发对白、时钟、图层和登记画稿版本仍匹配时定位原触发，不写工程。旧梗不得跨版本直接 `resume`、拆散或自动重演；查询记录不表示未选变体的完整声画已冻结或创作者已实际观看。当前局部复用是按原出处重新试演，不把历史摘要当作新素材许可。


D03 的 `rehearsal.confirm` 可选 `reviewOccurrence:{shotId,sequenceId,occurrenceId}`（对应工作台的「采纳定位」）。实际采纳的局部原生根／分件／骨骼关键帧必须命中该次出镜，未命中则拒绝。采纳后 `director.review/detail` 的 `locators[].reviewLocations` 与局部撤回预览 `selections[].reviewLocations` 保留原出镜、演法、帧和同时命中的同层上下文事件 ID（非动作因果来源）；首次缺记录或未明确指定的采纳没有历史出镜，不由名称推测。工作台剧情、事件、角色、单帧定位都映射到同一个当前有效画格；原出镜失效不跳另一处。局部撤回及回执补查协议不变。

「视图 → 排练 → 双人站位试排」在原镜头，或当前剪法中该镜头只有一次未选演法的正放原速出镜时可用。选定两个实际演员图层和帧区间，可分别设横移并点名角色已有动作。新控制层只在候选中创建；已有控制层只有专属、稳定且没有动画键时沿用。不用名称推断绑定，也不为出镜单独复制镜头。先预览整版，再显式采纳成一笔历史；取消或工程／剪法变化不改原版。不自动生成编舞。

跨切连续观察：在普通 `rehearsal/observe` 的 `continuous` 里显式传入 `editorialSequenceId` 和作品零起的 `startFrame/endFrame`（含末帧，最多 120 帧，与 `projectTimeline` 互斥），支持 `priorityFrames` 和 `previewInitialPlayback`。选段须包含请求绑定的排练镜头；相邻未改镜头可作为只读上下文。工作台当前作品序列也可用「跨切连续对照」，并支持按选定出镜「连看 3 秒 / 连看 5 秒 / 连看余段」（片尾不足按实际时长）。画格按原生出镜裁切和变速，逐帧回执里的 `editorial` 标明作品时刻及实际出镜；声轨用同一冻结作品范围的正式混音。画格不齐或声音来源无法核验时，本版不会交付完整同期声；其它有效候选可独立试听。含嵌入视频或过渡叠加视频源的跨切选段会明确拒绝并在 `editorialSupport` 与 CLI 错误消息中标明受阻帧段、原因及可用片段；工作台直接展示 `editorialSupport` 中的受阻原因并提供可用片段直达按钮，仍可从单镜入口看视频。本路径不接镜头内审片规则。普通跨镜对照在同一打开实例、排练组、工程修订和输出规格下自动沿用可核验的留档重叠帧；CLI 也可给出同范围条件的 `continuous.reuseOf`。未变版直接借用既有画格；普通静态位图道具的运动可按实际求值的逐帧姿态判断，原版和候选之间也可借图。复杂依赖不明确、字幕或过渡影响画面、素材字节或渲染环境无法确认时，不使用逐帧姿态借图；普通渲染路径补齐。同期声按当前候选和范围重建。每版回执的 `pictureFrames.reused / freshlyCaptured` 统计已核验的借用画格与新取帧成果，不是 GPU 绘制次数，也不代表播放器已显示。

指定出镜疑点：在同一跨切观察的 `continuous` 加 `editorialReview:{occurrenceId,frame,category,expectation,note,layerId?,source?}`。绑定的是作品中这一次出镜；`frame` 是作品零起帧，`startFrame/endFrame` 是前后各一帧（作品首尾仅取有效邻帧）。须选择原版和至少一个候选。`category` 分为 `binding`（编辑目标与绑定）、`timing`（接触与时序）和 `composition`（构图与遮挡）。工作台“指定出镜疑点”走同一入口。播放对照默认打开疑点帧，能翻看前后邻帧；同期声仍须能核验。回执分开说明原生对象/事件定位、画格与声音是否取得；转场只定位主要出镜，不把出场叠画当成另一个主画格。对象存在、混音已导出均不表示实际可见或已经试听。缺证或源镜另一次出镜不能算通过。可用同一疑点另起观察补证，不改工程或历史。 工作台另可「在当前序列定位疑点」：用现有作品播放器在指定出镜的绝对画格暂停，不回退到同源镜。工程实例、修订、当前序列、指定方案和对象／事件须仍匹配。当前序列播放器显示现行版本，不是冻结候选证据，不替代邻帧及同期声对照。 若确为故意腾空，在已点名角色及原生时间轴事件的疑点附 `technique:{kind:"intentional-airborne",startOffsetMs?,endOffsetMs?}`。偏移以当前同一事件起点为准，默认整个事件，尾点不包含；改时间后旧帧会回到窗口外。超出该事件、对象失效或转场时不推断。回执只是导演声明与相应时点的核对，不过滤脸部、遮挡、脚滑、同期声或其他异常，也不代表画面通过。

整段采纳前检查：在 `rehearsal/confirm` 里传 `adoption:{mode:"check",required:[{kind,shotId,id}]}`，最多八项。只声明本次排练内的精确必要项：`dialogue` 指对白 ID，`sound` 指音效片段 ID，`action` 指角色动作事件 ID。剪法里可为任一必要项加 `location:{sequenceId,occurrenceId}`；未指定时，仅在当前剪法中唯一出镜可确定的情况下验证，重复出镜必须明确指定。裁掉的必要动作或静音／被混音截断的必要录音不能用同源另一次出镜补证。检查在当前可合入结果上核对这些原生对象与在用音频，不留存新草稿、不写工程、不启动观察。明确授权后，用相同要求及当前工程修订提交 `mode:"produce"`；采纳前重新核验，`acceptPartialMedia` 不能放行必要音频缺失或换版。制作请求受阻后手动留存时，仍保留已声明的必要项与待补说明；成功核对的候选还留存实际出镜、演法和原生片段使用的确切音源区间。同版本早存的候选也沿用后来正式制作核对的要求。旧留存若缺少这段录音的区间凭证，须从当前工程重做核对。恢复后普通采纳也重验这份原始要求，接受历史缺件不能跳过。要修改必要要求，应从当前工程重新试演。已确认的原生多段对白剪接只有在录音连续覆盖该句，且每段当前录音都可验时才可采纳；中间有空缺或任一段换版，保留原案，已定位到文件的缺口回执给出片段 ID。`adoption-blocked` 给出具体镜头与对象，正式工程不改。未约定的项目不由系统自动推断成必要或可省略，不自动删除缺失装饰，也不判断笑点、实机听感或定稿。 制作人可在同一 `adoption` 中明确附上最多八条 `deferred:[{kind,shotId,startMs,endMs,label,reason,location?}]`。`kind` 仅限 `decoration`（装饰）或 `secondary-sound`（次要音效），时段按镜头源时钟；可填同一正式剪法的 `location:{sequenceId,occurrenceId}` 记录确切补拍位置。定位超出候选范围、落在占位或引用别次镜头时拒绝。清单只是本次明确留下的待补说明，不能代替任何 `required` 核验，也不会自动隐藏、删除或重排已有内容。实际采纳并留存成功后，可在原 `director.review/detail` 回执读到 `deferredRehearsalBeats`；仅校对不留存。 工作台「采纳历史 → 查看当时待补项」读取原记录，显示本镜时段及留下的理由，不宣称今天仍缺。指定了确切出镜时只定位当前剪法同一次出镜，不退回同源镜；只记源镜时段则回当前时间轴。定位不补素材、不改变采纳、也不代表已经核验画音。确认过程中若候选被释放并以相同编号重新创建，旧确认不会采纳替换后的版本；请复查新候选。

候选留存检查所涉镜头的已保存位图和 SVG 来源。按内容摘要复用有界图片副本；同名贴图更新时，旧候选仍按旧摘要显示，不改正式工程当前素材。在有界范围内也保留镜头起点。后来编辑与采纳冲突时，仍可打开旧版继续派生；正式确认只允许没有冲突的变化。有大镜头只留差异时，回执标明无法完整恢复旧景。

留存、确认、找回及旧版预览回执分别列出缺失图片、未冻结的音视频、超限或缺少镜头起点。缺件不会偷偷换用当前素材。确认前发现缺件会返回 `retention-incomplete`；候选仍在，工程未改。接受列出的限制时才以 `acceptPartialMedia: true` 确认。旧版预览中未冻结的音视频不会冒充历史实录。已更换素材的历史候选可预览和派生，要用当前素材重新试演才可采纳。现行实时观察读取当前素材，不能替代历史预览。新素材须先正式导入。

组合时向 `combine.picks` 传 `candidateId` 和差异 `paths`，或用 `scope` 按 `shotIds / layerIds / collections / timeRange` 选取。两种选法互斥，时间段按毫秒左闭右开，终点必须晚于起点。移动的关键帧要同时选中原位置和新位置。每个选择可附 `retime`，例如 `{"anchorMs":500,"scale":1.2,"offsetMs":250,"transitionEasing":"ease-in"}`。默认报告冲突，显式选 `conflictPolicy: "skip-conflicts" / "prefer-first" / "prefer-last"` 或按 `resolutions: [{path,winnerCandidateId}]` 处理。无冲突内容仍须确认才生效。compare / includeValues 并列排练起点、当前值及候选值；combine 可传返回的 currentRevision 重新核对。工作台「从同起点试演」建立同批的独立版本，「比较并合版」按差异选择。遇重叠时可回看各候选，或明确只合独立项。双方已改成同一值不计入实际采纳。正式留存和合版采纳后的导演回执保留实际变化的来源版本、路径与不可拆开的移动组；旧回执仍可按原粒度查阅。已有配音的对白可整体平移，共用的录音会分出独立片段。改变录音时长或拆开对白锚点会返回冲突。

共享角色、布景和字幕样式修改在 `start` 传 `allowSharedDefinitions: true`，涉及关联镜头还要传 `allowSharedScenes: true`。排练支持 `character.create` 及组合和分件角色创建。样式可用 `subtitle.style.duplicate`（styleId、title）、`subtitle.style.edit` 或 `subtitle.style.delete`（styleId、confirm 为 true，限未引用样式）。先查看 `sharedImpact.affectedShotIds`，确认范围后才在 `confirm` 传 `authorizeSharedImpact: true`。影响扩大时按新版本重新排练。确认可附 `observeAfter: {jobId,shotId,samples}`，单独读取 `observation` 或查询该任务。附图失败只重试观察，切勿重放已生效的编辑。导演撤回时共享定义和关联布景用 `shared` 组，改名和无关镜头各自保留独立分组。未配对的节拍可查 `diffFromFirst.unmatchedFirst / unmatchedCandidate`。

`rehearsal / observe` 传 `setId`、有序 `candidateIds`（一至五版）、`shotId`、`expectedRevision` 和新的 UUID `jobId`。同一时间比较传 `samples`。独立节拍改传 `perCandidateSamples`，每版一条，例如 `{"candidateId":"<id>","samples":{"kind":"frames","frameIndexes":[18]},"beatLabels":["落地"]}`。标签按名称匹配，两侧都省略标签按顺序配对。可选 `layerIds`、`cameraMode`、`output`、`region`、`includeTrajectory`、`includeContactSheet`。用 `job.status` 查看候选画格、与首版的配对、图层和相机变化、临时 `contactSheetPath` 与 `manifestPath`。只对可核验且单张不超过 8 MiB 的配对 PNG 比较文件字节，计数为 `comparedFiles / differingFiles`。锚点出画、接近等为提示。纯几何 `delivery: "geometry"` 只返回轨迹，省略输出、裁剪和对照页。单版越界仅影响该版。用 `job.cancel` 停止当前和后续取帧，已完成画格保留至现有回执到期或淘汰。
连续观察可选 `continuous.audit.pictureComparison {referenceId,candidateId,region?,locationLayerId?}`，仅比较指定两个版本已经留存、同原速时间的原景 PNG；区域用输出像素，跟脚裁框不替代该区域。结果 `pictureEvidence` 报已比帧、未查帧、变化像素位置。首个变化之前全部取样可核验才称「窗口首见」。缺帧、坏图、预算或取消均不算已查。像素变化不判定露缝、穿入、遮挡、断接、字幕对错或口型听感；运镜和其他正常变化也会产生像素差。同期声音和排程证据仍与实际听感分开。

同一镜头连续观察的 `continuous.audit.eyeOcclusion {occluderLayerId,subjectLayerId,eyeRegion,eyeRegionSpace?,ignoredFrames?}` 与 `continuous.audit.gripSlip {referenceId,handPoint,propPoint,gripStartFrame,releaseFrame,slipThresholdPx?,occludedFrames?,intentionalOffsetFrames?}` 直接复用上述正式检查。眼框为舞台显示坐标（或指定角色的头部局部坐标），不是缩放后的观察图坐标；握点为明确部件的归一化坐标，握持窗口必须落在本次连续观察区间内，且不含松手帧。参考 ID 必须是本批冻结候选之一且至少有另一版本；相同内容的不同版本可比较。返回每版 `audit.performanceReview`，在同一 `rehearsal.frame.summary` 摘要中保留真实版本、源检查 digest、范围、峰值、未核区间及声明事实。已知遮挡帧不核握点；故意偏移声明不清除实测数据。眼部几何边界使用本批已验证源的普通显式 alpha PNG；不支持的格式、替换源及复杂变形仍是未核证据，不把完整矩形猜作不透明区域。留档 PNG 缺失或取消和几何检查是不同的覆盖维度；原版/候选回跳仅针对对应留档帧及当前有效候选版本。工作台“审片疑点”使用同一请求及回执，不修改工程或 History。

`notes[]` 可附人工 `possibleCause` 和已绑定 `source:{kind:"dialogue"|"timeline-event"|"audio-clip"|"marker",id}`。仅在候选中核到确切帧时钟与对象才可跳转；否则保留人工记录但不猜近邻。原版回跳只在同工程、同修订选中已核对象，候选差异在原速对照播放器跳至留档帧。


连续画格用 `continuous: {startFrame, endFrame}` 代替 `samples`，帧编号从 0 起，包含两端（最多两批共 24 帧）。工作台选段、缺帧提示和播放窗口沿用时间轴的 F 编号（例如 F20–F38）。可将 `setId` 作为一个候选编号观察未编辑原版。连续观察不传固定 `region`；可传 `continuous.follow`，给出同尺度的 `width/height`，以及已校准的 `targets`（`layerId`、可选 `boneId`、局部 `offsetX/offsetY`）或各版 `tracks`（同一输出像素坐标的 `candidateId/frames/frameIndex/points`）。已给定的画格校准优先；目标遗失或无法同框则保留原景。本次实际原生子任务返回可选 `rasterWork`：`acceptedCaptures/measured` 分开记录实际受理画格及有路径证据的画格；`paint` 区分整面、原生裁剪重绘、未重绘、未知；`composition` 区分整景后裁、对齐区域合成及整面输出；`readback` 区分 PNG 取图编码、全量 RAW、差量 RAW、无变化 RAW。跟拍播放器从整景裁框不等于少绘；裁剪重绘也不证明跳过场景遍历。旧回执或借用旧任务不补造本次路径计数。未证明复杂遮罩等条件仍采用整面路径。回执带 `frameIndexes`、实际画格、每帧框位置与缺失范围。检查实际缺帧范围后可在相同完整请求中给出 `continuous.retryOf` 和新 jobId，保留同一镜头、候选、版本、范围及输出设置，只补缺失画格并生成新的对照结果。已核验画格与同期声直接沿用；媒体不能证明与原观察一致时不补取该段，可明确发起新的完整观察。可用的 `playbackPath` 是临时本地同步画格对照，支持原速、慢放、循环与单帧。同期声由该版冻结的正式混音计算，只播放选中版，声音准备失败时分版返回 `audioError`，画格仍可查看。


连续对照可传 `continuous.alignFootContactLayerId` 选择有落脚标注的角色，以请求列表首版为参照，按同侧、同次、同阶段对齐；只在相邻可信配对之间换算，不猜测缺步或延长尾段。播放器保留「真实时间／落脚对齐」两档，未配对仍可看原时钟画格。若该角色的已捕获动作绑定了可验证的导入参考，或已有按原素材摘要核实的落脚标记，同时显示参考原帧；参考按媒体自身时钟播放，不使用动作实例变速替代原速。素材变更、参考范围或帧不可用时不换用同名素材。对齐不拉伸同期声，切回真实时间可继续听选中版。回执每版的 `alignment` 包含原始镜头时间、参考帧及帧率、未配对事件、可核对的动作实例／可编辑源帧、声音及运镜位置。用 `navigate` 的 `shotId / layerId / timeMs` 返回当前工程的正式时间轴；工作台回跳会检查目标还在当前版本，不会把候选专属差异当作已采纳的键。
**只借三版跟拍方法。** 原版加两版在同镜头完成落脚对齐和跟拍、各版所需画格仍能核验且有落脚证据时，`job.status` 可返回 `reusableFollowMethod:{version:1,kind:"three-view-foot-follow",widthRatio,heightRatio}`。这份可复制方法只包含比例，不含原演员、骨骼、帧号、素材、步态或手标点，也不是导演批准长期启用。换演员时重新建立排练组，提交当前 `session / expectedRevision / shotId / candidateIds`（原版在首位，另外两版），在 `continuous.methodTrial` 提供该 `method` 和当前镜头的 `target:{layerId,boneId?,offsetX?,offsetY?}`。按新输出尺寸换算跟拍框；按新演员的落脚标记对齐，不借原演员动作。不得与普通 `follow` 或 `alignFootContactLayerId` 混用。不传 `target` 和 `tracks` 就只对照原景。可传人工识别的 `occludedFrames` 暂停这些帧的自动跟拍；此时相应候选的 `tracks` 手标点优先，没有手标则保留原景；每版用 `followFallbackFrames` 核对可看片但未裁切的帧。这不自动识别遮挡。工作台「借用三版跟拍方法」可复制、粘贴同份方法，选择本镜演员与新骨点试用或跳过；在「为遮挡帧补手标」按版本填写「帧号 X Y」（原景像素）；未手标的遮挡帧保留原景，跳过跟拍不带手标。手标坐标沿用同一 Agent 轨迹接口。试用只取临时对照，不改默认、不自动启用，不推断节省时间。

连续审片在 `continuous.audit` 传可选规则（空对象只取求值疑点）。`fixedSupport:{layerId,boneId,startFrame,endFrame,tolerance?}` 明确约定此段是固定地面的骨点，再以舞台世界坐标找窗口内第一次偏移；纯运镜不是滑步。用 `intentionalSlide:{layerId,boneId,startFrame,endFrame}` 仅豁免明确同一支撑骨点的有意滑行，保留原始坐标和其他脚/声音异常；旧的仅图层声明仍可读取但不再产生豁免。回执 `intentionalSlideStatus` 指明是否实际应用，素材、版本或规则变化后重新观察。 若两个具体图层在一段夸张表演中本就要相叠，填写 `stagedOverlap:{layerIds:[A,B],startFrame,endFrame,reason}`（工作台「允许本段两层有意相叠」）。仅略过这两层在指定帧内的锚点接近提示，回执列出实际略过的帧；其他异常、缺帧、像素及声音证据原样保留，不代表实际遮挡过审。移动支撑面和没有校准的鞋底不由固定地面规则判定。显式声明 `loopSeam:{layerId,boneId,startFrame,endFrame,tolerance?}` 则比较所选循环两端留档帧的舞台世界骨点原点（工作台骨点选项）；端点不可读则标为未查，不推断速度、全姿态或像素连续性。`contactSound:{cueId,clipId,expectedOffsetMs,toleranceMs?}` 按真实标记、事件或对白驱动时钟核对该声的排程；不是回听结论。可用 `notes:[{candidateId,category,frame,text,layerId?,region?}]` 记录人工发现的露缝、穿入、遮挡跳变、道具断接、构图切镜、字幕、口型和错拍；区域为最终输出像素，不代表系统分析了这些像素。回执每版 `audit` 区分实际留档、缺失、窗口以外、求值提示、排程证据和人工记录。回跳前应核对镜头／项目修订。正式编辑只定位原版，候选版可在同步播放器点疑点定位原始帧，不把候选当作正式键。

审片疑点的回跳保留版本身份。原版回编辑时间轴；固定支撑漂移会带上实际测量的骨点，原版的原生骨骼可直接选中；借用骨架只定位图层和帧并明示编辑限制。仍不猜测造成位移的编辑属性。候选版按同一修订和实际帧在只读预览中停住，不采纳候选，也不把候选独有对象伪装成当前工程对象。Agent 从观察回执取 `candidateId`、`shotId` 和所观察修订；调用 `rehearsal / preview` 时可传 `auditLocation: {revision,timeMs,layerIds,clipId?,source?}`。位置失效时请重新观察；缺帧和未检查区不计作已经看过。

### 多集协作：本地额度分配

`series.production / submit` 可选 `value.quotaPolicy`，分别声明批次和各分集的 `limits: [{metric,units}]`。额度单位是 `{kind:"model-call"}`、`{kind:"image-generation"}` 或 `{kind:"money",currency:"USD"}`；金额用最小货币单位整数。每个获准分集在 `episodes` 内写明 `episodeId`、`authorizationRef`、`limits`，并可用 `protectedHolds` 在开工前为关键戏保留 `{episodeId,operationId,amounts}`。这不是服务授权；授权引用是本地会话的非秘密标识，不能填账号密钥。

用 `series.production / quota {batchId,operation}` 记录本地操作。每个 `operation` 都指定 `episodeId,operationId,executorId,authorizationRef`。动作 `reserve` 带 `amounts`；`release` 只释放尚未用的预留；`record-unknown` 带原未决回执 `evidenceRef`，之后重开仍占额度；只有 `settle` 携最终 `evidenceRef` 及逐项 `charged` 可结算，无用量的原额度项填 0。同一结果重复核对不重复结算，不同内容或其他操作不能重用同一最终回执。开工前的保留额度以 `batch-plan` 为执行者，只有同一授权分集可处理。重复 `reserve` 返回既有状态，并不重新授权。

工作台通过「查询批次 → 批次本地额度」和 `status` 共读已用、预留、未决和可分配。分集的实际可分配值取批次余额与本集余额的较小值；原本集余额仍列为 `episodeHeadroom`。同机共用同一资料目录时，同一批次只允许一个桌面主进程写入，其他实例仍可查询；遇到占用，先查询原操作结果再重试。不支持跨设备协调，不发出服务请求、授权下单或承担真实费用。未知结果不能当作失败重放。

### 核对原交付，不重播未知操作

`series.production / review-cuts` 可在已有 `operations`（核对原工程采纳）旁传 `deliveries:[{episodeId,deliveryBatchId,jobId,expectedSourceSignature?}]`。工作台「粗剪交接与待补项 → 核对已有的 Agent 续作」同样可填原交付批次与任务。先核对原分集、工程 ID 和规范路径、交付批次及任务，才读取原文件的队列证据。未开始、仅有进度、已核对成片及未知分别显示。通过媒体证据且仍匹配当前保存版本才标记无需重发；丢件、版本变动、重设目标、未保存手修或证据不足不覆盖原结果。未决额度不会因导出状态变化而自动释放或结算；本入口不重跑、重试、改文件或调用外部服务。

作品里同一源镜多次出镜时，用 `editorial.cue-retime.plan/apply` 的 `sequenceId,occurrenceId,cueId,deltaFrames,expectedRevision,session` 仅改选中的一次；`deltaFrames` 按作品时钟上的工程编辑帧格计算，不是 30/60 fps 等另选导出规格的帧数。计划回执 `fps`、编辑帧、实际源时刻和原生声音联动；采纳返回新 `takeId` 及 `previousTakeId`，同会话一次撤销。工作台「作品序列 → 指定出镜接点改时」和命令复用同一原生计划，可用 `preview:"original"|"candidate"` 从所选段附近试播。单次采纳保留精确原演法及源镜/裁切摘要；重开后用 `editorial.cue-retime.withdraw {sequenceId,occurrenceId,takeId,confirm:true,expectedRevision,session}` 仅撤回这次引用，保留独立演法；原镜、原演法、选中演法或后续认可变化时停止，不覆盖手修。批量改时仍沿用原本的批次撤回。适用于正常正放与正向变速下的原生接点、事件及有明确策略的跟随声；跨切点、改时后的关联声音或事件进入转场重叠、越出裁切、已有观众信息接点或不兼容关联时保留原演法。锁定项的源时间不动，原声实际试听与原片仍需创作者核验。

明确编辑源镜时，`effects.retime.plan` 同时返回 `sourceImpact:{digest,requiresConfirmation,occurrences}`，逐一列出各作品序列内实际有效原生数据变化、独立演法覆盖的源字段数、源时间和成片时刻（裁切外为 null），包括随动/固定声音的源锚点与正式混音投影后的成片区间（裁切、反放和静音不猜原始波形或实际可闻性）。若有引用且发生修改，`effects.retime.apply` 须传本次核对的 `expectedImpactDigest`。工作台原接点影响预览同样列出全部出镜，并保留取消入口。此处是确切原生影响，不冒充逐帧像素/声音验收。

剪切时要保护一份原声，可在正式 `editorial.sequence / occurrences` 的本次提交显式附 `preserveVoice:{occurrenceId,dialogueId,clipId,subtitleCueId?}`。只接受能核对登记源区间的单段原生录音及正放原速出镜。核对作品绝对入出点、音源区间、音量和原说话人；使用镜头原生字幕时只接受它完整落在独占画面，不把转场中的退隐当成未变；有独立字幕轨时须点名对应字幕；其作品时段也不得与任意转场重叠。角色必须有正式可核对的唯一画内说话实例，旁白独立处理。音画剪切会截断、移位或改变所选字幕时均拒绝，不写工程或历史。只改其他画面时原声不动；如需偏移，编辑者可明确给现有 `dialogueOffsetMs`，仍须核对声音和字幕均保持。

普通改切按同次出镜、同一录音比较原先可听的源区间。清零偏移时保留全部原声就能直接提交。剪短或移入混音静音段会列出损失的原作品时间，确认前保留原版。`editorial.sequence` 的 `transition.plan` 和带 `preview:true` 的 `transition.apply` 在有影响时返回 `crosscutVoiceTrim:{canAccept,message}`。允许接受时，可在本次 `transition.apply`（包括 `reverse:true`）、`occurrences`、`save` 或 `rebind` 请求中明确传 `allowCrosscutVoiceTrim:true`，工作台可通过当前确认框采用。字幕和自动口型跟随实际剩下的混音区间。如果还指定 `preserveVoice`，其严格核验不会被放宽。本入口不是持久工程锁，不重新合成原声，也不把被裁掉的采样自动补进新画面。 在「镜头管理 → 作品序列 → 本次改切保护原声／字幕」也可明确选择改切出镜、保留原声的出镜和对白，以及有独立字幕轨时的字幕。入点、出点合在一次提交中核验；失败保持原剪法。

`editorial.cue-retime-batch.plan/apply` 复用上面的作品时钟和原生接点：传 `expectedRevision,session,input:{sequenceId,steps,protectedFrames?}`。一次给 2–4 个明确的 `{occurrenceId,cueId,deltaFrames,audioPolicy?}`。可声明半开帧区间 `{startFrame,endFrame,reason}`，原因是 `approved-cut / original-voice / support / manual-edit`；这是导演声明，不是自动检测。两步会动同一元素、原生锁阻挡、越界或实际扫过保护帧时，回执给出失败步、已检查步数与可核对范围，不采纳部分修改。计划可选 `preview:"original"|"candidate"|"alternative"`，走原来的作品预览；原请求冲突时普通候选仍不可用。若同一正式规划器重新核对出有声音轨的完整折中请求，`alternative` 明确原请求的失败步和可行偏移（或原样保留该出镜／接点及关联声）、全部改时明细和摘要，保留原版；未找到即不提供备选。只有 `apply` 明确传当次计划的 `acceptAlternativeDigest` 且版本仍有效时，才一次采纳备选（`alternativeApplied:true`），原请求回执仍是 blocked。采纳后每次出镜只留下一个新演法，一次 Undo/Redo，源镜及原音不重建。只处理按顺序独立可行的明示接点，不猜测停顿、不自动挤压次要动作或证明踩点姿态。

同一打开工程接回多个排练候选时，兼容的原生变更仍按当前修订合入一笔历史。旧候选的机位与人工改过的表情，或旧候选的表情与已经调整的机位，在同一镜头会返回 `framing-context-changed`。保留当前编辑和旧版以供比较；从当前版本重新试演，由导演明确决定。旧候选不会通过重新留存变成当前版。这是复核提示，不判定具体画面已经裁掉脸。

## 系列场记

「对白属性 → 局部换录与原速比较」只使用已导入的本地录音，不调用合成服务。圈定镜头内的半开目标区间、填写字词/呼吸标签，再选替录素材和它自己的源时间区间。Agent 用带会话与工程修订的 `dialogue.voice.splice.plan` 对照同一 `selection {label,selected:{startMs,endMs},replacement:{assetId,startMs,endMs},protectedSilences?}`。固定版不移动句尾，过长则明确提示截尾，较短留下静默；顺延版只调整本句后半与适用的自动字幕时钟，不移动其他对白、镜头、音乐或事件。手动字幕范围、说话对象及口型手修保留。选版若侵入下一句、受保护静默或影响已绑定的开门/音效触发点，就不应用。对画、音乐和音效相对位置的影响以真实原速预览为准，不自动猜词或挪播放点。

选择后通过 `dialogue.edit / voice.splice {selection,mode:"fixed"|"ripple"}` 应用；先用 `dialogue.voice.splice.preview {selection,mode}` 打开原速原生镜头预览，不修改工程。原录音文件不写入，换录区用原生对白音轨播放。用现有的「生成口型」或 `dialogue.voice.splice.analyze {apply?:true}` 分析实录替配段，手修继续优先。保存重开仍能在原对白属性或 `query / dialogues` 的 `voiceSplice` 看到原版来源、音轨成员和区间；`dialogue.edit / voice.splice.restore` 只撤回这条换录，不覆盖之后改变的录音或关联。当前局部换录在复制单条对白或拆镜前须先撤回。

`series.continuity` 按显式 `seriesId` 工作，使用 help 查看各 `action` 的字段。依次用 `link-episode` 关联合法路径及可核对的原生工程 ID，用 `bind` 明确跨集角色、道具、场景身份。制作顺序和剧情时间独立；同名不合并。用 `capture` 从输入镜头/图层/画格实际求值，用 `record` 记录有出处的声明或推测；`query` 按角色、剧情时点和主题获取来源、冲突与失效状态。支持撤回声明、显式记录并撤回导演认可。场记只保存在此安装的应用数据，不修改历史工程；无法访问或原作变动不会用其他值顶替。开镜时用 `query` 的 `episodeId` 和 `openingShotId` 定向对照上一镜；`locate-evidence` 给出在来源工程打开后可用的正式观察坐标，`locate-resource` 给出已有跨工程导入入口，不自动写旧作。历史工程未打开时，可显式使用 `series.continuity / observe-history` 的 `episodeId / shotId / timeMs / jobId`，或 `observe-evidence` 的 `factId / jobId`。两者只读已保存的已关联来源，并通过正式帧观察返回 PNG；用原 jobId 查询进度。

「表演场记 → 按剧情用途或角色找回已获准表演」或 `series.continuity / search-performances {episodeId,terms,offset?,sourceOffset?}` 按剧情用途、角色、实际图层、镜头、动作或认可说明检索。只查当前分集有权访问的明确认可，不读私稿。结果给出独立出镜定位及用法。先按返回的 `nextOffset` 查完该批来源，再用 `nextSourceOffset` 查下一批并重置结果偏移。整镜上下文默认不共享；同意让获准范围看到整镜时，在认可操作提交本次 `review-performance` 返回的 `sceneContextHash` 作为 `expectedSceneContextHash`。只有这份已认可整镜内容仍相符，才返回手动机位和重叠的已编排音轨线索（未试听），并允许 `observe-performance {episodeId,occurrence,timeMs,jobId}` 在保存区间内回看原帧，按原 jobId 读观察进度。旧定位在来源变更或撤认后作废；资源库的旧作搜索也只有获准整镜回看才显示原帧。原件损坏不显示替代素材。只读，不自动借用、不播放声音。

同一 `observe-performance` 还可以显式传 `frameWindow:{startFrame,count}`（1–6 个连续原生画格，`timeMs` 必须是首帧的正式时间）。搜索返回 `source.context.frameWindow` 给出许可内首末画格和帧率；跨许可边界拒绝整次请求，不补取邻帧。通过同一历史版本和实际字节核验之后返回只读 PNG 数据引用、精确时刻、来源 token；同 jobId 同参数可续查而不重绘，撤认、源变更或工作台换工程后不再交付。此路径不返回本地文件路径，单次实际原 PNG 总量最多 1 MiB，超限缩短区间。工作台可从起始画格逐窗口向前、向后读取完整获准范围；每次明确点击都重新核对原来源和授权，不预取、不保留旧窗口作为新许可证明。图片超限时可改用单画格窗口。同期声仅在正式回执提供 `retained-not-listened` 且原生时间区间一致时显示（未试听）；否则只展示获准画格，不推断原片静音。逐窗口核对不等于整段无缝原速播放或人工试听。

明确查反例时传 `performanceUsage:"counterexample"`（默认仍只查可复用的正例）。只有本集/系列明确授权的记录参与；台词和理由可以联合检索，但台词仅在源镜同一保存版本、明确许可整镜上下文且处在选择区间内返回，非全片索引。反例可以单独授予 `retainCounterexampleEvidence:true`（缺源仅保留理由文字）或 `allowCounterexampleBorrow:true`（明确新用途只借动作）；不转成正例。使用反例的 `borrowOccurrence` 必须同时指定 `currentCharacterId` 与 `counterexampleIntent`，沿用 `prepare-flashback`、正式资源导入核对和保存，不能借整套原造型/场景。回看只允许显式获准区间的原帧；可取首尾查看，不自动播放声音。撤索引使用 `exclude-resource`，不删原镜或原认可。


「表演场记 → 系列角色身份与装配」与 `series.continuity` 共用同一个系列登记。用 `identity-list {episodeId}` 查已保存的装配、出场和待归属历史；`bind-appearance {episodeId,objectId,identityId,label}` 明确将不同服装、画风或骨架归入同一角色。这里的 `objectId` 是实际保存的角色定义或出场图层 ID，不是素材 ID；不会因外观相似自动合并。同一出场同时有明确绑定和整套装配绑定时，以明确出场为准，整套装配继续涵盖其他出场。拆分时工程证据按有效归属归一，不会因重复绑定算到两个角色。误绑时以 `preview-identity-split {episodeId,objectId,fromIdentityId,toIdentityId,toLabel}` 查看影响，再将返回的 `expectedImpact` 随原始参数交给 `apply-identity-split`。只有可重验且归属唯一的保存证据随绑定转移；不明确的项暂不加入任一身份的事实查询。用 `resolve-identity-fact {episodeId,factId,identityId}` 明确处理待选项。若一个身份已无本集装配，仍可由导演明确归还其剧情声明，但不会把它升格为经核证的工程观察。再用 `query` 的 `identityIds` 分开查历史。以上不修改旧片、角色装配、骨架、部件、来源素材和手工编辑。
「表演场记 → 组合场记」与 `series.continuity` 共用保存结果。用 `inspect-assembly {episodeId,selection,recordId?}` 核对已保存镜头，selection 指定 `shotId/actorLayerId/propLayerId/eventId/dialogueId/startMs/contactMs/endMs`（最长五秒）。将返回的 `reviewHash` 连同同一 selection、唯一 recordId、director、reason、conditions、approve 及 `alternatives:[{selection,reason}]` 传给 `save-assembly`。只记录不会主动推荐；已有材料按目标工程现有依据核对，找不到许可依据只提示复核，不复制原件。换场把旧 recordId 连同本场 selection 交给同一核对操作。只有明确复核自由文本条件后，才将当前响应的 conditionsHash 传为 confirmedConditionsHash；旧工程、目标工程或条件更新后要重新确认。演员、布景、道具、动作和录音分别给出继续、重试、更换或核对说明。接触尺寸是实际舞台包围范围而非自动验收。 `list-assemblies` 找回理由和确切镜头区间，`observe-assembly {episodeId,recordId,alternativeIndex?,timeMs,jobId}` 经正式观察核对保存的画面（Agent 按原 jobId 查询，GUI 直接显示选中画格）；原版本不可核对时只保留历史场记，不用新画面顶替。 `withdraw-assembly` 由原分集撤认，保留旧场记和可核对的实演。排练临时候选需另用正式换角后保存在自己的试演镜头中，才可关联；不将临时预览、尺寸判断或许可记录冒充导演认可或创作者验收。

组合场记可以给已保存的正式选段注明 `selection.standIn`（补件、借手、特写、画外递入、遮挡或切镜）和 `selection.occurrence:{sequenceId,occurrenceId}`。同一镜头出现多次时以出镜 ID 为准；不指定则只记录镜头局部坐标。用 `locate-assembly {episodeId,recordId,alternativeIndex?,timeMs?}` 或工作台「查看补拍位置」核对分集、实例和时段，默认接触时刻。位置仍有效但原件或内容已变会单列；找不到出镜不换成同镜的另一次。该定位不播放、不改剪辑或原声、不复制素材；替代方法和原场记都不是新的素材授权。

- 单借角色动作时，`locate-resource` 可附 `target: { episodeId, characterId }`。仅本集认可必须指定获准的目标分集；正式采纳再次核对当前打开分集、原版本和认可，撤认后不再使用旧凭证。该入口从已保存目标工程识别该来源版本是未借入、已借未放置还是已有正式放置。回包给出实际动作编号和放置位置；只借未排不登记为使用。同一来源内容、角色及部件映射重复导入会复用已保存的可编辑动作，不改其手修；同名不同内容或不同映射不混用。保存后通过 `record-resource-use` 核验镜头、图层、事件和动作，记录实际借入版本及目标轨道是否改编。放置和新使用回执中的 `playback`（`basis: authored`）单独记录该事件保存的变速、反放、循环和源区间，区分原样借入的轨道与已调整的放置；不据此宣称烘焙动作已按这些参数播放，或渲染未走降级。来源镜头可从当前场记查看；若导入时未冻结镜头位置，不把后来重设的场记位置当作历史凭证。

「表演场记 → 系列角色声音」和 Agent 的 `series.continuity / voice-*` 使用同一份已保存认可。先查 `voice-list {episodeId,identityId?}`，再用 `voice-review {episodeId,identityId,samples:[{shotId,dialogueId,label}]}` 从真实对白、剪辑范围和文件摘要核对代表片段。导演确认后用 `voice-approve` 保存返回的 `expectedVersion`、角色、类别（原声、临时变声、替声、候补）、版本名、读音/口头习惯、认可人、理由和明确的故事半开区间。后三种必须指定一个已绑定角色的适用集。不能以名称延续认可。

换集先用 `voice-resolve {episodeId,recordId,shotId,dialogueId,storyTime,sampleIndex}` 显式校验试替：撤回、越集/越期、身份不符或任何已审版本变更一律不返回可试来源，不自动降级到其他记录。返回实际录音来源、目标对白时间及是否同词；不同词只作声音参考，不替写台词。界面通过原生本地裁音试听代表片段，只回传已核验的片段，单次最长 30 秒。和目标同词时按该对白时钟试听并可对听本集原录音；超出时长不回传，较短不做变速。非正向原生对白不猜测裁点。不调外部服务、不改音轨。由原分集调用 `voice-withdraw {episodeId,recordId,director,reason}` 只撤销新调用认可。`voice-locate {episodeId,recordId,sampleIndex}` 及界面原录音回听仍可检查撤回后的确切历史版本（须保有原文件）；不输出绝对路径或用同名新录音补位。

工作台「视图 → 表演场记」针对关联分集的已保存动作。桌面命令可用 `save-resource` 的 `resource.selection` 记录镜头、图层、动作事件及半开时段；`record-resource-use` 仍只证明实际保存的使用。对已保存的片段显式调用 `review-performance / resourceRecordId`，读取 `definitionHash` 和 `performanceHash`。确认所见后把两者作为 `expectedDefinitionHash` 和 `expectedPerformanceHash` 提交给 `approve-resource`；不在认可操作内重新取当前版本。为 `approval.performance` 指明范围、理由来源、适用条件（`conditions`）及用法（可复用或反例）。可在认可时单独填写「剧情用途」（`purpose`）。旧记录缺少用途时，可重新认可补上。检索只读认可中的用途，登记草稿里的 `suitability` 不随片段公开。同一片段可同时是某类戏的反例及另一风格的可借演法。对照备注是可人工参考的定位提示，不代表旧画面已存档。选用或认可都不自动设置长期风格习惯；习惯归单独确认的导演取舍。 如明确想在旧例片失效后保留文字说明，认可可复用的已核对片段时显式传 `approval.retainMethodText:true`（工作台「例片失效时仍可在所选范围阅读这条理由」）。反例和受限选择不生成手法。查询 `recommendResources:true` 会另外返回按认可范围过滤的 `retainedMethods`；有下一页时把 `retainedNextOffset` 原样传给 `retainedOffset`，并保持分集和风格相同。工作台可点「下一页说明」。原工程不可读、例片已停荐、版本失效或撤认时仍可读已准保留的文字，不返回回看凭证或媒体、不重新认可片段。彻底删除该份已撤认的文字须清理对应历史记录。新例片和反例仍需分别核对、明确认可，不自动替换旧片或已拍内容。 已有手动机位关键帧可用 `rehearsal / style-camera-start {shotId,timeMs,inheritedZoom,exceptionZoom,expectedRevision}` 比较原镜、明确指定的继承倍率和破例倍率。普通盲比先 `preview`、各版 `intent-note`，再 `intent-reveal`；保留原声及字幕，真正采用须附理由并走正式采纳回执，可撤回。只编辑一个原有倍率及其邻键插值，不读取或改写长期风格。 指定风格认可时可附 `performance.styleChoice:{purpose,motive,exception?}`，显式区分主动选择（`intentional`）和受限选择（`constraint`）。同风格的查询可按目的和条件汇集已核验的不同表演事件；至少两次主动选择才产生 `pending-review` 建议。反例、受限选择与理由署名单列，未归类的旧记录不会计为主动选择，也不会改任何默认。「本集否决这条建议」与 `reject-style-suggestion {episodeId,recommendationStyle,reviewToken}` 共用当前建议回执。只在本集记下已经看过的独立选择，重开、调整列表顺序或给同一选择换标签都不会再次推荐；出现新的独立正例后才会重新列为待确认；曾撤认但仍有历史的选段重新认可不算新证据。若历史早在否决前已清理，则无法认出该记录曾出现过。否决不删除旧表演或现有认可。该风格的来源超过 24 集时返回 `styleEvidenceStatus:"source-limit"`，不基于截断证据出建议或接受否决；普通资源查询不受影响。同名动作内容、选中事件、实际影响选段通道的同层叠加动作或相关已保存素材变化后，不用旧认可推荐新版本。按分集查询 `recommendResources: true`，反例独立返回；可按风格传 `recommendationStyle`。用 `exclude-resource` 限定不推荐范围，`withdraw-approval` 可按 `approvalScope` 和 `performanceUsage` 只撤一个范围和用法的认可；清理历史先读 `preview-performance-removal`，再以其摘要和相同 `historyIndex`（单条）调用 `clear-performance-history`，不删除已保存工程、成片或正式使用回执。


下列动作独立结算来源、真实使用和认可：`save-resource` 核实原生资源并记录其来源版本，选填 `sourceLocation: {shotId,timeMs}` 用于定位（操作者提供的位置，不表示系统推断其创作来源）。`record-resource-use` 当前核实已保存的角色动作实例：给出 `resourceRecordId` 及 `use: {episodeId,shotId,layerId,eventId}`，精确检查动作与本作或已有正式跨工程动作 ID 映射；没有映射的使用不自动认领。`approve-resource` 独立记录导演和系列/单作/风格范围，`withdraw-approval` 可撤回而保留使用。旧 `status: "used"` 声明与正式记录有不同的 `useStatus`。已关联来源离线、改版或迁移时，查询保留原记录并重新核对所请求的位置/版本，不写原作。

已关联但未打开的旧作可用 `series.continuity / asset-references`，传 `episodeId / assetIds`（最多 12 个不同的正式 ID）和可选 `offset / limit`。只读已保存版本，按素材返回引用类型、工程内逻辑位置和分页；不返回源路径、对白文字及未保存草稿。索引是应用数据中的可重建提示：工件缺失、坏损或工程引用输入变化走实时扫描，不授权导入、修改或删除。

## 导演审阅与独立撤回

对全工程可用 `observe.storyboard` 的 `projectPage:{offset,limit}`，按正式镜头顺序输出一页 PNG；只在同 revision 下用 `nextOffset` 继续，切换工程或有编辑后重新确认。已导入的确切图片资产或工程角色可用 `casting.apply` 放入指定镜头，或明确替换未锁定的占位角色；装配并放入为一笔正式撤销记录。默认不迁移对白。不要将临时路径、文件名或缩略图猜作正式角色 ID。

要查相机、图层和可用骨骼原点的轨迹，可用 `observe.frames` 的 `delivery:"geometry"`，不占用 PNG 渲染器，也不接受区域裁剪或像素比较。真实画格仍用默认 PNG 模式。

确认独立返工的排练时，可在 `rehearsal / confirm` 传 `directorNote`。成功回执含 `directorReviewId`，把它和镜头信息保留给导演；这是实际提交差异，不是整工程快照。用 `director.review` 对同工程和实时版本的该 ID 执行 `action:{kind:"detail",reviewId}` 查看差异。在正式保存重开后，仍可用 `kind:"reverse"` 选择性撤回；后续同属性变化或被锁/共享镜头会返回冲突，不会覆盖，成功的逆向操作可正常 Undo。若编辑已完成、回执记录失败，返回 `directorReviewStatus:"unavailable"`，不要重做该编辑。此回执绑定本机实际工程路径，不自动携带到副本或其他机器；前后像素仍走正式观察：修改前创建观察，修改后以相同设置用 `compareToJobId` 生成对照；读取导演回执时可附 `comparisonJobId`。只有镜头、桌面会话、工程实例和前后修改版本都匹配，才返回仍可读的画格。默认不保存图片。两侧正式画格仍可读时，可用 `director.review / retain-still` 显式保存一对指定 `shotTimeMs` 的图（需 `comparisonJobId`，每张 PNG 至多 1 MiB，每条回执一对）；在同一原生工程重开后对 `detail` 请求 `includeRetainedStill:true`，读取 Base64 PNG 和原始镜头时间。未保留、失效或缺图时仍可查真实编辑差异，不显示伪造的前后图。

确认前保留原 `setId`、候选 `id` 和 `version`，需要回访时用 `directorNote` 留正式回执。如果确认回包丢失，取得当前工程的会话、修订后调用 `director.review / confirmation {selection:{setId,candidateId,candidateVersion},afterReviewId?,limit?}`。它只补查原工程、原候选版，不发送采纳。先看 `matches`，按 `nextReviewId` 翻页；`not-proven` 不等于未采纳，不能据此重放。即使找到回执，`savedTargets:"match"` 也仅表示当前磁盘工程所列改动目标仍匹配；`not-verified` 可能是未保存或后来手修，`unverifiable` 是无法查证。客户端断开后，已派发的确认在原响应期限内仍可留档；期限外、无回执的旧版确认、未采纳的留存排练及已丢失的本机证据不会被当成成功。只在原工程根内可查，同 ID 的工程副本不能接管。

排练的「采纳历史」与桌面命令共用已保存的回执。合版可预览一次选择：把 `reverse` 的 `preview:true` 回执里 `selections` 中 `candidateId`、`candidateVersion` 和存在时的 `selectionId` 原样传到 `reverse.selection`。默认遇冲突不动工程；显式 `preserveConflicts:true` 只反转其余安全部分，保留后来手修和耦合编辑。正式选择撤回和 `restore` 均需新 `operationId`；结果不明时带原操作、原 `operationId` 和原 `expectedRevision`，明确加 `receiptOnly:true` 补查，收到无记录时先重新预览，不重发写命令。恢复使用撤回返回的 `directorReviewId`，只逆转上次实际撤掉的差异，不重放整份原选择。无细分来源的旧记录仍以既有镜头分组为准。 采纳历史选中单个仍存在的根运动关键帧后，可明确选择当前作品剪辑的一次实际出镜，并在对应画格打开暂停的播放器。只对照当前镜头和演法；裁掉、过渡混合、另固定演法、倒放或没有确切画格的位置不提供跳转。不推断历史采纳在哪次出镜，也不写工程。

撤回确实持久记录时，`director.review` 回执的 `restoreAction` 给出本次撤回的正确恢复入口；执行前仍须提供当前版本和新的写入 `operationId`。若返回 `checkReceiptAction`，它只是按原操作身份补查，不会重放写入。

同一回执内若有内容冲突，用 `action: {kind:"reverse", reviewId, preview:true}` 只读核对各组。返回的 `groups` 按真实镜头分组：`title` 是独立标题，`content` 保留该镜头其余编辑的依赖范围，不允许任意选字段拆开锚点、变换或配音。只撤回其中几组时，在当前 `expectedRevision` 下传 `groups: [{shotId, kind}]`，省略 `preview`。选中的组一起重新校验；有冲突就全部不写，成功只记一次撤销。省略 `groups` 保持原来的整条回执撤回。

## 导入本地文件和查询细节

- `asset.import` 传当前 `session / expectedRevision`，以及本地绝对路径数组 `paths`。复用桌面图片/声音导入（PNG、JPG、MP3、WAV），返回每项的 `status / assetId / code / message`。同一文件复用原素材 ID；混合成功时保留成功项，但 CLI 退出码为 1。导入返回 `savedRevision`，`editorSynced: false` 时先核对已保存结果，不要重试复制。本地普通图片/音频不接受 FLA 或工程目录；这些使用下面的专用入口。
- `query` 也支持 `dialogues`、`audio-clips`、`timeline-events`、`layer-tracks`，接收指定镜头和适用的分页/局部时间筛选。按 `assetId` 或 `characterId` 查询安全摘要，详细角色结构可分段分页读取。 用 `layer-tracks` 找到轨道的 `target` 和 `property` 后，`track-keys` 接收 `shotId / layerId / trackTarget / property`，按局部毫秒半开区间 `[fromMs, toMs)` 查看正式关键帧的值、插值与曲线控制点，不移动播放头。
- `query` 的 `target: {kind: "assets", assetKind: "image", usage: "prop", search: "门"}` 可用名称或关键词查找素材，类型和用途均可省略。用 `target: {kind: "asset-references", assetId}` 分页读取正式引用，返回 `referenced / referenceCount / items / total / nextOffset`；筛选只影响分页，不改变整个素材的引用计数。条目中的 `path` 是项目内引用位置，不是本地文件路径。 多个素材可随同 `production-context` 读同一修订，例如 `sections: {shots: {}, assetReferences: {assetIds: [门的 ID, 声音的 ID], limit: 5}}`（最多 12 个不同 ID）；每项独立分页及报错，`incremental.since` 沿用相同作用域时只返回变化的节。可附 `impactShotIds`（最多 12 个不同镜头）读对应当前镜头的正式整镜资源闭包，包括角色、Graphic/动画、共享布景及适用保留区传递引用；按镜头独立报告缺口。不证明资源已显示、外部媒体可用或其余镜头无引用，也不替代正式删除前的引用保护。
- `asset.edit` 传 `session / expectedRevision` 和 `edit: {kind: "image", assetId, changes: {name: "木门", usage: "prop", keywords: ["门"]}}`。音频用 `kind: "audio"`，共享动画/Graphic 定义用 `kind: "animation", animationId`；单次提供要改的名称、用途或关键词，省略字段不变，空关键词数组可清除。使用现有素材详情编辑服务，正式修改进入一次撤销历史；同值不写，不改文件或现有引用。不执行删除或全局替换。
- 永久删除单个未引用素材：先用 `query / asset-references` 核对确切素材 ID 和引用，再给 `asset.delete` 传相同的 `session / expectedRevision / assetId` 与显式 `confirmPermanent: true`。不接受名称、通配符、批量或强制删除。沿用桌面删除和落盘事务，会一并保存当前工程内容并清空撤销历史。返回 `savedRevision / editorSynced / cleanupResidualPaths`；编辑器未同步、超时或结果不明时，先核对已保存项目，不盲目重试。

## 用已有素材搭建镜头

- `character.create` 用已有项目图片 `assetId` 和 `title` 创建整图角色，返回角色和默认表情 ID。`character.bone.create` 对已有分件骨骼角色按 `characterId` 创建骨骼，`bone` 中显式指定父骨骼（根为 null）；两者共享原有领域校验、会话版本与撤销历史。

- 定稿或解除用 `shot.edit` 携带 `shotId` 和 `edit: {"kind":"finalize"}` 或 `edit: {"kind":"unlock"}`。`state`、`query` 中相应镜头的 `approval.status` 为 `approved` 或 `review`，未定稿时省略。定稿后可复制，直接改动或删除需先单独解除。依赖变化后仍保护该镜，常规编辑回执的 `reviewShots` 和查询中的 `approval.changed` 告知受影响的镜头及来源（`shot`、`assets`、`cast`、`dialogue`、`scene`）。复看后明确再次 `finalize`。记录基于工程中引用的完整定义，包括角色尚未出镜的动作。外部文件可用性仍由导出时核对。
- 用 `state` 或 `production-context` 的 `shots` 查询每镜的 `takes`。有方案时列出 `id / name / active`。在 `shot.edit` 中传 `shotId` 和 `edit: {"kind":"take","action":{"kind":"fork","name":"后跳"}}`，第一次会保留「原版」并进入新方案。照常做动作、对白或运镜，更改会跟着当前演法保留。
- 切换用 `action: {"kind":"switch","takeId":"…"}`。可按 ID `rename` 并传新 `name`，或 `delete` 未启用的方案并传 `confirm: true`。与普通编辑共用修订号和撤销重做。切换后重新读取当前对象和时间范围。方案随工程保存，清空渲染缓存不丢方案。删除镜头会一并移除其方案。共享场景请先独立，引用失效或涉及已锁定图层时按提示处理。
- `shot.from-template` 从工程已有模板建镜头；`shot.edit` 支持时长、顺序、复制（完整或只复制结构）。`edit: {kind: "delete", confirm: true}` 显式删除已指定镜头，素材和角色保留；删除当前镜头时走正式的相邻镜头选择。
- `layer.place` 传正式 `shotId`，用 `source.kind` 选择已有图片、角色、动画或控制层。图片可以在同次提交中设为背景；动画需传镜头局部 `startTimeMs`。角色可指定已存在的表情。成功返回正式镜头、图层 ID，不跳转当前视图。 普通内容可在同一请求附 `position:{x,y}`、均匀绝对倍率 `initialScale`（0.05–20）和 `depth:{side:"behind"|"in-front-of",layerId}`，按同一镜头的正式内容图层 ID 相邻放置。指定倍率或层序时回执另给实际变换与 `zIndex`。控制层、背景及失效的层序参照不能套用这些选项；失败不会留下半个图层，成功只记一次撤销。省略选项沿用原放入行为。角色库「指定位置加入镜头」与此命令共用正式摆放路径：一次填写起点、大小百分比及相对图层前/后关系，代替分别放入、移动、缩放和排序；直接加入及拖入不变。确认前无写入，切换工程、镜头或基准后须重选。
- 普通内容可用 `layer.place` 的 `cameraSpace: "world" | "screen"` 选择舞台内物件或固定画框角标。采用同一画幅像素坐标，固定角标不跟随镜头推拉；不传时沿用既有放置行为。已有图层用 `layer.edit { edit: { kind: "camera-space", scope: "base", space: "screen" } }` 切换（`"world"` 将基础附着恢复为舞台空间）；与属性面板「附着到相机」相同，不自动换算坐标、不解除父级绑定。回执的 `baseCameraSpace` 仅代表基础附着，`preservedCameraSpaceKeyCount` 统计保留的定时空间键；它们仍可能覆盖基础值。实际时点可查 `query object {shotId,layerId,timeMs}` 的 `data.object.evaluated.cameraSpace`，或 `query layer-visual {shotId,layerId,timeMs}` 的 `data.evaluated.cameraSpace`。此编辑可在普通排练中预览和丢弃。
- 混合角色选演法：`query actor-performance {shotId,layerId,timeMs,grip?}` 读取这个实例当前实际表现类型、有效骨骼数、已有分件手链与原生入场选项。关键握持可传 `grip:{propLayerId,handBoneId,markId?}`，区分手未标定、骨链不完整、道具不可用或缺少明确握点。显示 `preview-required` 只表示可继续试演，不代表可达或已握住；整图仍可用原生入场预设，不会因查询补骨、换肤或改其他人。工作台「当前出场 · 选演法」读取同一能力并打开原生入场试演、已有姿势图、或限定当前实例的补件／恢复。已有整图姿势是单实例表情换图，不自动拆图或推断持握。
- `layer.edit` 提供重命名、锁定、调整层序、安全删除；删除需要明确 `timeMs` 以计算依附物的有效位置，受保护的背景或锁定层不能直接删。以上写入需要当前 `session` 和 `expectedRevision`。`layer.edit` 的 `edit: {kind: "transform", scope: "base", mode: "relative", transform: {x: 30}}` 在原有坐标基础上加 30 像素。也可用 `absolute` 指定基值；旋转用度、缩放用倍率、透明度用 0–1，不把现有关键帧改成基础值。
- `layer.edit` 的 `edit: {kind: "visibility", scope: "base", visible: false}` 只改基础显隐，不覆盖显隐事件；背景、控制层和锁定层不可修改。`edit: {kind: "parent", scope: "base", parentLayerId, timeMs}` 在指定镜头时点保姿绑定静态父级（`parentLayerId: null` 为解绑），后续父级关键帧不改。可选 `target` 指定可用的角色分件或 Graphic 节点；只允许同镜头且不会形成循环的关系。

## 跨工程、FLA、Graphic 与关键帧

- 跨工程：`resource.source` 用 `sourceRoot` 选择本地工程，返回只读候选和 `sourceToken`；用 `resource.preview` 查看依赖和预计结果，再用 `resource.apply` 正式提交选定 `resources: [{kind, id}]`。三者都传当前 `session / expectedRevision`。提交后从 `continuation` 取新令牌，用当前 revision 才能继续同源导入；旧令牌不会重新生效。 运动预设（`motion-preset`）和表演配方（`action-recipe`）可独立选中。配方引用的运动预设随同导入，在目标中重映射新 ID；目录会列出必须在应用时选择的角色动作／表情绑定，不按重名自动绑定。提交返回 `importedMotionPresetIds / importedActionRecipeIds`，同名项不覆盖。 若失败回执含 `recovery`，按 `reason` 核对回滚或提交结果，保留 `residualPaths` 列出的文件供检查；`outcomeUnknown: true` 时先核对目标工程，不能视为未执行或直接重试。
- `resource.part-source` 按当前 `session / expectedRevision` 只读核对部件来源。传 `target: {kind:"part", shotId, layerId, partId, timeMs}` 或 `{kind:"asset", assetId}`，以及 `use: "project-use" | "adaptation" | "external-distribution"`。实例使用该时刻正式画面中的素材，图片按实际来源／文件版本回查，复合图形不能沿用单一依赖的许可。返回当前用途的 `allowed / restricted / unknown`、已有依据和历史；文件不存在、换版或无法复核时返回 `unknown`，旧目录依据不作为当前许可；实例同时列出有允许记录、尚需核对实物的候选。记录由人在素材详情核对录入，只对当时文件版本和本工程的所选用途生效；定稿认可不等于许可。资源包、另存为新工程及跨工程导入不带本工程的私密记录。此命令不申请授权、不发送内容、不增加编辑或导出门禁。
- 外部素材库：无需打开工程。按用户指定范围调用 `library.search`，传本地绝对目录数组 `roots`，可选路径或文件名片段 `search`、`extensions`、`offset / limit`。按输入目录顺序及目录内名称顺序遍历；`nextOffset: null` 表示到尾，文件有增删时重新查询。不跟随子目录链接，也不读取未选文件的媒体内容。相同名称的文件按各自路径识别；无法访问的目录或文件见 `diagnostics`。应用可跨重启复用有限的目录名录，只保存已遍历目录的索引，不保存素材内容或授权；每次仍核验当前请求的目录和候选文件，索引失效或不可用时实时扫描。
- 一次查多个素材需求时，用同一组合法 `roots` 和 `queries: [{id:"walk",search:"走路",extensions:["fla"],limit:5},{id:"rain",search:"下雨",extensions:["wav"]}]`。程序只遍历一次，每组独立返回 `candidates / nextOffset`；同名来源不自动选，图像和 FLA 继续走既有预览／检查。本模式不要再传顶层 `search / extensions / offset / limit`。
- FLA 检查后可给 `library.preview` 的候选附上 `flaJobId`。仅同一来源、版本和仍有效的检查结果参与判定。元件、补间、拆件、逐帧呈现和独立骨骼分别报告，`unverified` 表示尚未核实。
- 外部缩略图：`library.preview` 传最多六个搜索结果的 `{root, relativePath}`（不传另造路径）。PNG/JPEG 经正式缩略图生成器返回 PNG 的 `pngBase64`，同时返回原图尺寸；坏文件、越界及不可预览项单独返回状态。FLA 需要先按选中结果的 `sourcePath` 检查，不能把搜到当作能预览或正式导入。普通素材仍用 `asset.import` 提交到明确目标工程；检索和预览不改变源文件、工程或选区。
- 选角验证：保留搜索返回的 `sourceVersion`，预览时作为候选的 `expectedSource`。图片返回真实缩略图；支持的音频返回时长，小文件可试听（大文件只回元数据）；FLA 走正式元件检查，不从文件名推断能力。决定使用后传 `mode: "select"` 重新核对同一来源，并取得 `nextCommand`。这一步不写工程；照回执走正式检查或素材导入，写入仍须目标会话和版本。文件变动须重搜。
- FLA：`fla.inspect.start` 传本地 `.fla` 绝对路径 `sourcePath`，立即返回 `jobId`。`fla.inspect.status` 按 `offset / limit` 返回位图与音频目录、结构摘要和诊断，不输出原始媒体字节；`fla.inspect.cancel` 可取消仍运行的检查。位图用 `fla.raster.import`，把检查回执中的 `sessionId` 填入 `inspectionSessionId`，附 `sourceLabel / sourceSha256 / mediaIds` 和目标工程的 `session / expectedRevision`。声音用 `fla.sound.import`，传同一活跃检查的 `inspectionSessionId / soundId` 和目标 `session / expectedRevision`；只导入素材库，不自动放上时间轴。目录里可见不代表解码成功；不支持或丢失回执时按实际结果返回。同内容重复导入复用已有素材 ID。
- FLA 静态画面：检查完成后，用 `fla.inspect.catalog`（`jobId`，可选 `directory: {search, offset}`）分页发现实际渲染目标。其 `unverified` 只表示识别；用 `fla.inspect.preview`（`jobId / candidateId`，可选零起点 `frameIndex`）启动正式渲染，以 `fla.inspect.preview.status` 或 `fla.inspect.preview.cancel` 和返回的 `previewId` 查询或取消。成功返回正式 PNG 及 `snapshot` 令牌元数据；`fla.snapshot.import` 附这份 `snapshot`、`jobId / previewId / inspectionSessionId` 和实际目标工程的 `session / expectedRevision`，导入为单张素材，不是可编辑 Graphic。默认提交当前保留的预览。一次挑好几个姿势时，先导入最新一张，再给其他项带上 `refreshExpired: true`。同一次检查中，最近 64 个已看过的姿势可按原凭据单独重绘，只有与原图一致才会导入，成功补取的回执带 `previewRefreshed: true`。原文件检查会话已结束时重新检查。不在项目中临时放置对象进行预览。
- FLA 逐帧动画：对已发现的候选用 `fla.inspect.sequence`（`jobId` 和 `range: {renderTargetId, startFrameIndex, endFrameIndex}`；零起点，两端均包含）。用 `fla.inspect.sequence.status` / `.cancel` 传 `jobId / sequenceId` 查询真实进度或取消，准备阶段不写入工程。成功后用 `fla.sequence.import` 传同一 `jobId / sequenceId`、目标工程 `session / expectedRevision` 和 `mode: "animation"`（可添 `animationName`）或 `"images"`（只导入分帧图片）。主进程持有并验证帧清单，命令不回传 PNG、文件路径或校验值。成功返回正式帧素材 ID；动画模式另有可在工程中编排的 `animationId`，不自动放上舞台。
- FLA 内嵌视频：检查结果中 `kind: "video"` 只表示识别；用 `fla.inspect.video`（`jobId / videoName`，可选 `mode: "frame" | "video"`，默认首帧），再用 `fla.inspect.video.status` 或 `.cancel` 传 `jobId / previewId`。读取成功返回编码预览和 MIME，不导入工程。用 `fla.video.import` 传同一检查的确切 `videoName`、`jobId`、目标 `shotId / session / expectedRevision` 和新 `operationId`。可按正式支持传 `startTimeMs / playbackMode / trimStartMs / trimEndMs / heldFrameIndex / includeAudio / x / y`。命令立即给出作业回执；`fla.video.import.status` 用原 `operationId` 查询，成功返回已保存的媒体、图层及音频 ID。相同操作参数重送只读回执；超时或回执未知先核对已保存工程，不能按未执行重试。仅支持原有内嵌视频格式，不读取 FLA 引用的外部视频，不自动改选区。
- 原生 FLA Graphic：选取目录中的场景候选，用 `fla.inspect.parts` 的 `purpose: "graphic-instance"` 准备场景首帧的合法实例；用 `fla.inspect.parts.status` 查询，必要时附 `unitId` 查看单项真实预览，也可用 `fla.inspect.parts.cancel` 取消。把返回的 `plan` 加上明确的 `unitId`，随 `jobId / previewId` 和目标 `session / expectedRevision` 传给 `fla.graphic.import`。不指定 `shotId` 只入库；指定镜头可提供 `startTimeMs`。成功返回原生 `animationId`，放置后还返回 `layerId`。准备已过期则重新准备；不把失败自动降为静态图。
- FLA 分件角色：`fla.inspect.parts` 的 `purpose: "parts"` 按显式候选帧准备角色。只有正式返回 `EDITABLE_PARTS_READY` 才能把 `confirmation`、来源 `jobId / previewId`、新 `operationId` 和目标工程 `session / expectedRevision` 交给 `fla.parts.import`。成功返回新角色及真实素材 ID，不自动放置或改选区。状态不确定时，先以原 `operationId` 调用 `fla.parts.import.status`，不要重试创建。不能完整分件时返回实际能力，不擅自创建整图角色。
- 兼容素材替换：先用 `asset.replacement.plan` 传现行 `session / expectedRevision / sourceAssetId / replacementAssetId`，以及 `scope: {kind: "project"}` 或 `{kind: "selected", targets: [...]}`。计划返回确切直接目标、共享定义警告、阻塞原因和原素材的其余引用；不写工程。当前支持普通图片图层、共享角色与具名皮肤直接引用的图片换图片，以及独立 BGM／SFX 的音频换音频。新音频须完整覆盖现有源区间，不重定时，不改音量。初次全工程计划若有不支持或锁定引用不会提交；可改选计划返回的合法目标。用同一修订与范围调用 `asset.replacement.apply` 一次撤销，保留原素材。不直接修改模板、动画帧、冻结表演、原生 Graphic 内部依赖或视频音轨。具名角色皮肤也可用 asset.replacement.plan/apply：指定 characterId + skinId，按 kind 选择 skin-whole（整图）、skin-mouth（张嘴）、skin-part + partId、skin-expression + expressionId 或 skin-pose + poseId。直接复用计划返回的 target，不从扫描路径构造目标。它们是共享定义，不是单实例；整图保留取景框，等尺寸分件保留原映射，尺寸不同时若原映射已不匹配则使用全图裁切并提示检查对齐。
- 工程图像：`asset.image.read` 传当前工程 `session` 和确切 `assetId`；如果是已支持视频可指定零起点 `sampleIndex`（缺省为首个采样）。返回正式画布读取的实际 `bytesBase64`、尺寸与 MIME 类型，不切换镜头或选区。不把单张图像当作角色或 Graphic 组合画面。
- 工程动画帧：`animation.frame.read` 传 `session / animationId`，可选零起点 `frameIndex`（默认为首帧）。按素材库预览时间轴取样，返回实际 PNG 或原帧图片、尺寸和 `renderKind`（原生 Graphic 或栅格帧）。越界、期间工程修订变化、Graphic 缺贴图时返回错误，不把残缺画面当成成功。无需加入舞台，不改选择或播放头。
- 工程角色外观：`character.appearance.read` 传 `session / characterId`，可选确切 `expressionId`（缺省使用定义默认表情）。组合身体和脸或原生分件，返回透明 PNG、尺寸和实际表情 ID。是定义基础姿势缩略预览，不读取镜头里的动作、镜头专用覆盖、遮罩或后期效果；不放置图层、不切选区、不改变工程。缺少必要图像不返回残缺预览。
- 角色装配：原 `character.create` 继续创建整图角色。已有工程素材可用 `character.composite.create` 组合身体、脸部表情和可选张嘴图，或用 `character.parts.create` 组装明确的分件及其源映射。两条命令返回真实 ID，共用原生角色服务和撤销。
- 角色编辑范围：`character.definition.edit` 使用 `characterId` 编辑共享定义（重命名、表情、默认脸、张嘴图、口型集合及驱动、脸部定位、复合身体和部分分件属性），会影响引用它的出场。删除需显式 `edit: {kind: "delete", confirm: true}`，已有镜头、对白和模板引用仍阻止删除，素材不会一起删除。先用 `query` 的 `character-references` 查看引用，`character` 的 `section: "mouth"` 读正式口型设置。只改一处出场时，用 `character.part.instance.edit` 指定 `shotId / layerId / partId`；可换源、恢复继承、调整局部位移/旋转/缩放和显隐/透明度。保持被锁图层、专业绑定和蒙皮限制。两个写命令都要求当前 `session / expectedRevision`。
- 身体姿势：`character.body-pose.save` 从明确镜头、角色图层和镜头帧捕获选中的部件/骨骼，报告未能保存的部件。用 `query character` 的 `section: "body-poses"` 找 ID；`character.body-pose.plan` 不改工程，报告缺失、动作占用及不可表达的项；同一修订下用 `character.body-pose.apply` 写入目标出场（`editMode: "base" | "keyframe"`）。`character.body-pose.delete` 删除共享姿势定义，不移除已应用的键。四条命令都传当前 `session / expectedRevision / shotId / layerId / timeMs`，沿用正式编辑器的专业限制。
- 刚性部件骨链：`character.arm-chain.edit` 在明确分件角色图层和镜头帧校准共享的 2–3 段刚性部件链，可保存／改名／删除；新链不传 `chainId`。用 `query character` 的 `arm-chains` 查询。用 `character.arm-ik.plan/apply` 对单次出场求解明确的舞台坐标，计划返回原末端、达到的末端和剩余像素误差；提交写入正式姿态，同名共享定义和其他出场不改变。这不是骨骼树通用 IK；被骨骼或共享动作占用的部件仍受正式限制。
- 末端锁定：`character.end-effector.edit` 编辑明确的分件角色出场，支持指定目标 `add`、从指定帧捕捉 `pin`、`update / remove` 和把正式解算写成指定帧上的骨骼键 `solve`。支持角色坐标和舞台坐标，权重为 (0, 1]，时间范围左闭右开。用 `query` 的 `character-locks` 在指定帧读取当前锁和正式解算残差。不改共享骨架，也不绕过合法骨骼链、图层锁及帧格限制。
- Graphic 内部节点：`graphic.node.author` 传当前 `session / expectedRevision`，明确 `shotId / layerId / animationId / frameOrdinal / nodePath`。矩阵可按实例或共享定义编辑；已有可编辑文字只改一个实例。内部变换键是共享定义资源，显式传 `scope: "definition"`，支持添加／改矩阵／缓动／移动／复制／删除；内部时钟不是镜头播放头。用 `query graphic-node-state` 读节点状态、可编辑性与分页的实际键，变换身份不稳定、锁定或文字不支持时不绕过正式服务。
- 角色动作段：用 `query action-source` 按镜头、图层、事件读取源范围、速度、循环、实际时间映射及当前动作 ID。 `action.source.edit` 传当前 revision 和 `expectedActionId`；`mapping.set` 可设指定速度／循环，改源范围必须给 `sourceStartMs`，不填 `sourceEndMs` 表示到片源末端。`mapping.reset` 恢复默认映射；`instance.copy` 让该片段改用独立副本，`instance.restore` 恢复共享动作。此命令不改变镜头上的起止位置，也不把整图预烘焙动作冒充可编辑分件动作。 `keys.group-move-shot` 明确用镜头帧偏移：`targets` 同既有源分件/骨骼组（至少两轨），`nodes:[{nodeId:"part:<id>",shotTimesMs:[…]}]` 是独立本镜分件节点键。逐个核对实际源帧在当前非循环动作段的准确投影及目标时刻，以正式连续源时钟复核最近的原生镜头帧（半速显示标记相差 1ms 时不误拒绝真实等价帧），可附 occurrence:{sequenceId,occurrenceId,expectedTakeId} 明确唯一当前演法及可见源区间；该镜头仍被其他出镜引用、转场或演法不符时拒绝出镜级修改。镜头偏移始终是 Shot-local 帧，不是剪辑全局帧；不附 occurrence 则显式独立镜头编辑，所有引用共同看到改动。不能等价映射到整数源帧、节点未映射、锁定、暂存键或本镜重叠动作段均拒绝，不猜时间域。一次事务保留未选轨、原动作段和所有音频与对白时钟；并不自动证明移动后动作仍符合人工声画节奏。
- Graphic 形状：`query graphic-shape-state` 用镜头、实例、动画、帧和节点路径读取已准备绘制区及补间。用 `graphic.shape.edit` 在现有绘制区改纯色／透明度／描边／顶点，或明确共享定义范围创建、调整和移除补间及提示点。补间端点应传内部时钟的确切时刻，不在中间帧改端点。若只看到尚未准备的源形状，查询加 `fromSource: true`，可从当前工程已校验的 Panda 生成 SVG 只读取得区域 ID，再传该 ID 正式编辑。首次实际编辑才持久化；命令不接受外部 SVG 内容或文件路径。
- 批量布局：`layer.layout.plan/apply` 用明确镜头、时间、图层集合和动作做正式可见边界的对齐、均分、等高与落地站位。可指定已选参考图层和是否写键；不使用当前界面选区。只读计划返回实际候选位置和跳过项。明确接受跳过时才传 `allowSkipped: true`，合法批次一次撤销。
- 按帧显隐。时间轴图层菜单的“从此帧显示／隐藏”对应 `layer.temporal.edit` 的 `edit:{kind:"visibility.set",timeMs,visible}`。效果延续到下一次切换，保留基础显隐、尺寸和运动。用 `edit:{kind:"visibility.remove",eventId}` 删除指定图层的一次切换。两项都可在试演里先看。
- 控制层与支点。先查 `query actor-performance {shotId,layerId,timeMs,localPoint?}`。回执的 `motionTarget` 给出当帧直接绑定的控制层或角色本身、已有动画、锁定状态、是否还带动其他图层和实际舞台支点 `stagePivot`。可传相对角色图层原点的像素偏移 `localPoint:{x,y}` 查询缩放、翻转和父级变换后的 `stagePoint`。屏幕空间或挂接不可用时舞台点为 `null`。
- 沿用已有控制层。需要新建时，用 `layer.controller.create-and-bind` 指定 `childLayerIds / timeMs` 和可选的舞台坐标 `pivot:{x,y}`，绑定时保留世界姿态。试演中同样可传 `pivot` 和明确的角色实例。省略支点仍取舞台中心。双人站位试排会按各自起始位置设置新支点。若查询返回 `motionTarget.needsController`，可以先建控制层再给它写根关键帧。已有可写根轨道的对象返回 `supportsRootKeys: true`，仍须遵守锁定状态。直接编辑和试演可选 `reuseExisting: true`，重复绑定同一批成员时保留原控制层与动画。试演需沿用查询到的控制层编号。成员、支点或交接状态有冲突时保留现有绑定并说明原因。
- 父级交接。用 `layer.edit` 的 `parent` 修改基础父级，用 `parent-key.set/move/remove` 处理定时交接，用 `query parent-keys` 分开读取基础和时间点。道具离手后仍需随整组换站位时，可把交接目标设为整组控制层。需要留在世界原位时，目标选 `null`。
- 图层视觉：`layer.visual.edit` 对明确镜头和图层编辑遮罩关系、图层效果、相机附着、深度基础值或关键帧，以及现有图片图钉网格与姿态；传当前 `session / expectedRevision`。遮罩由拥有遮罩的图层声明确切目标；`null` 清除。图钉坐标是原图局部像素，按正式帧格作姿态，不是屏幕坐标。用 `query layer-visual` 查询配置，可附镜头时间读取正式求值的遮罩、深度和图钉位置；像素观察仍用正式画面命令。沿用锁定、背景、父级等正式限制。
- 镜头时点与素材播放：`layer.temporal.edit` 传当前 `session / expectedRevision / shotId / layerId`。可写入和删除表情切换、Graphic 源帧键，或设定 Graphic 同步窗口与普通动画起点、循环和结束方式。Graphic 帧键使用源文档帧索引 `sourceFrameIndex`，同步窗口及 `animation.source-loop` 的范围是零起点相对帧；同步窗口的结束时刻归下一段。用 `query timeline-events` 读实际事件 ID、表情或源帧，用 `query object` 查动画实例播放范围。只改指定实例，不修改共享定义。
- 骨骼关键帧：`character.bone.keyframe` 以 `shotId / layerId / boneId` 和合法镜头局部帧定位，`edit.kind` 支持 `upsert / move / delete`。遵循与界面相同的骨骼转角限制，不改骨骼静态定义或图层基础姿势。
- 多个属性关键帧改时：`timeline.keys.retime.plan/apply` 传 `session / expectedRevision / shotId` 和 `keys`，逐项指定 `layerId / target / property / timeMs`。对明确选中的键按帧移动（`move / deltaFrames`）或绕镜头帧锚点缩放（`scale / anchorTimeMs / scaleFactor`）；未选中的键不改。默认不覆盖其他键，明确选 `conflictPolicy: "replace"` 时先核对计划的 `replacedKeys`，提交返回新键地址。零帧仍受保护；此命令不移动对白、相机键或非属性轨道事件。
- 批量编辑独立音频：`audio.batch.plan/apply` 传当前 `session / expectedRevision / shotId` 和每条确切 `clipId / edit`。支持 BGM／SFX 音量、两端裁剪、恢复裁剪与移除时间轴片段，不动素材文件及对白绑定。计划返回每项修改前后的时间与源偏移；裁剪若受源长度或镜头范围约束，确认实际值后才传 `allowClamped: true`。任一目标不合法则整批不写，成功仅一次撤销。
- 多片段一起移动：`timeline.clip-group.plan` 传当前 `session / expectedRevision / shotId`，动作、对白、BGM 或 SFX 的真实 `clips` ID 和有符号 `requestedDeltaMs`。动作还需 `layerId`。计划返回共用边界、实际移动量、自动纳入的对白和需要拆分的共用声轨；`sharedAudioClipPolicy` 可为 `split` 或 `include`。用 `timeline.clip-group.apply` 同修订提交；偏移被裁到边界时传回计划中的 `effectiveDeltaMs` 作为 `expectedEffectiveDeltaMs`。保持组间相对距离、裁剪和源偏移，合法批次只需一次撤销。
- 时间轴留白：先通过 `timeline.gap.plan` 查实际移动、吸附、跳过和不支持的项，`timeline.gap.apply` 用同一参数及 revision 提交。可指定图层、对白范围和共享音频策略；若需要延长镜头，传回计划的确切 `extensionToMs`。沿用现有 Spacer 支持范围。
- 表演配方：`query action-recipes` 搜索库，`query action-recipe` 查步骤和运动依赖，可指定目标镜头／图层列出有效动作或表情绑定。用 `recipe.save` 保存或明确替换、`recipe.rename` 改名、`recipe.delete` 删除库项，不改已经写入镜头的表演。保留 `recipe.preview / apply`；对有绑定的步骤用目标实际 ID，传 `null` 明确跳过。
- 工程动画片段和镜头模板：使用 `query animation-segments / shot-templates` 按名称分页。用 `animation-segment.save` 保存正式动画定义的帧范围、播放方式和位置（`replaceId` 更新）；`animation-segment.plan` 核对目标镜头位置和范围，不插入图层；用 `animation-segment.place` 提交到指定镜头和时间。用 `shot-template.save / rename / delete` 管理工程内模板，沿用 `shot.from-template` 创建独立镜头。模板保留结构但不复制对白，非对白音频可选；删除模板不删除之前生成的镜头。这些工程内命令不改变旧的跨工程模板导入行为。 跨工程用同一 `resource.preview/apply`，默认仍把所选 `shot-template` 实例化为镜头；明确给该项 `templateMode: "retain"` 则只把重映射后的模板保存到目标模板库，不生成镜头。计划区分两种数量，提交回 `importedShotTemplateIds`。 独立动画片段可按 `kind: "animation-segment"` 选中；同一事务处理源动画及媒体，保持真实帧范围、播放和位置，只保存为目标库资源，回 `importedAnimationSegmentIds`。
- 已完成作品里的多段镜头结构可用 `shot-template.save-many` 一次保存：传 `session`、`expectedRevision` 和有序 `shots: [{shotId, title, includeNonDialogueAudio?}]`（2–12 镜，ID 各异）。回执给出同序的镜头和模板 ID；只新增工程模板，不改原镜头；一项无效则不写入，成功可一次撤销。保存后先用正常工程保存持久化，再在另一工程的 `resource.source / preview / apply` 中选择这些正式资源。模板仍遵守原有规则，不复制对白，不等于完整镜头复制。跨工程 `resource.apply` 对所选模板按请求顺序返回 `shotTemplateResults: [{sourceId, targetId, mode}]`；`mode` 区分已新建镜头与目标模板，旧 ID 列表仍保留。相同依赖只随正式导入搬一次；保留模板的已截短片段之后可在实例化镜头中恢复。
- 要复用整个镜头而不是结构模板，`resource.source` 可显式传 `includeWholeShots: true`，在 `resource.preview / apply` 按顺序选 `{kind: "whole-shot", id}`。复制为独立目标镜头，保留对白、配音裁切、字幕、相机和归属并重映射正式依赖；同批共用媒体只搬一次，`wholeShotResults` 返回同序来源／目标 ID。不改变普通模板选项。当前要求相同舞台尺寸和帧率；支持复制兼容的共享布景及周期表演。周期规则的目标图层、动作或表情无法映射时，预览指出该规则和修复或跳过方式，不会静默抛弃。
- 工程运动预设：用 `motion-preset.save` 保存源图层上已创作的键段或更新指定预设，`motion-preset.list` 查询，`motion-preset.apply` 在指定镜头和图层重用。支持重命名和安全删除；被配方引用时，只有明确要求 `detachRecipeReferences` 才会解除引用。删除预设不移除已应用到镜头的关键帧。

- 用 `query` 的 `graphics` 和 `graphic-nodes` 查已有定义与节点路径。`graphic.create` 从镜头里的真实节点提取原生定义，`layer.place` 可放置新定义。
- 只想改一个实例时，先用 `graphic.instance.detach` 建立独立副本。每帧都有结构的导入元件也可以这样处理。原动作和其他实例保持原样，当前实例的选帧和播放区间跟随副本。用返回的定义 ID 调用 `graphic.edit`，指定 `scope: "definition"` 和 `edit: { kind: "frame.insert-hold", frameOrdinal: 9, count: 3 }`，就能让第 10 帧多停 3 帧。
- 表演：`layer.keyframe` 使用 `edit` 参数对指定镜头/图层的根轨道使用正式帧格，支持写入、移动、复制、删除和原生缓动/Bézier；写入量是轨道相对变换，不是世界坐标。新放置的普通前景图片可直接写首个根键，无需角色或骨骼；已有旧式位置移动链仍沿用原位置编辑入口。`camera.edit` 支持相机模式、自动构图设置、手动相机键和正式帧求值。`audio.place` 用已有音频放置 BGM/SFX，`audio.edit` 移动、裁切、调音量，受对白绑定保护。`dialogue.create` 添加正式旁白或角色台词，不自动附加音频。
- 原生运镜预设：在手工相机或自动+手工接管模式下，用 `camera.edit` 和 `edit: {kind: "preset.plan", motion: {preset: "push-in", startTimeMs: 500, durationMs: 750}}` 得到实际帧格、构图、冲突键与接管范围，不修改工程或历史。用同一 `motion` 和 `kind: "preset.apply"` 正式写入普通相机关键帧，一次可撤销；两种操作均传 `session / expectedRevision / shotId`。已有普通键必须显式 `overwriteExisting: true` 才会覆盖；对白锚点所属键不会被覆盖。混合模式可明确指定 `hybridAction: "use-selected-override"` 和 `selectedOverrideId`，或用 `"create-override"` 创建不重叠的接管段，返回真实接管 ID。
- 正式配音：`dialogue.edit` 要求 `session / expectedRevision / shotId / dialogueId`。未排轴的对白先传 `edit: {kind: "voice.prepare", source: {assetId, sourceStartMs?, sourceEndMs?}}` 选用已有录音，再传 `{kind: "arrange", startMs?}` 使正式对白和声音一起落到时间轴。未排轴时可用 `source: null` 清除准备。已排轴对白用 `voice.bind` 和同样的 `source`；`voice.edit` 调整播放起点 `startMs` 及录音原始范围 `sourceStartMs / sourceEndMs`；`voice.fit` 让对白时长跟随配音；`voice.unbind` 解除绑定。只接受工程内已有的有效音频，不生成声音。删除对白用 `{kind: "remove"}`，不会删除源素材。
- 对白表现：`dialogue.edit` 可用 `speaker: {kind: "narrator"}` 或 `speaker: {kind: "character", characterId, layerId?}` 随 `edit.kind: "speaker"` 设置说话人，有效图层才可绑定；省略 `layerId` 使用自动实例。用 `edit.kind: "subtitle"` 独立编辑本行字幕，可传 `hidden / style / localStyle / anchorY / window`。`style` 接受共享字幕样式 ID 或 `"inherit"`，后三项可传 null 清除设置。手工嘴型用 `mouth.cue`，传 `session / expectedRevision / shotId / layerId` 和 `edit: {kind: "set", timeMs, state: "open" | "rest"}` 或 `{kind: "remove", eventId}`，沿用正式帧格、已有嘴型视觉及锁定校验，不自动生成口型。`audio.edit` 也支持独立 BGM/SFX 的复制 `duplicate`、分割 `split`、删除 `remove`，不能绕过对白配音的专属编辑入口。
- 保存检查点：`project.save` 使用 `sessionId` 与 `expected: {projectId, instanceId, revision}`。脏工程走现有正式保存；干净工程返回 `status: "clean"`，不重复写，不关闭或切换工程。

## 观察、导出与另存工程

先用 `query` 读取当前 `session` 与 `revision`；为每个长任务生成一个 UUID（PowerShell：`[guid]::NewGuid().ToString()`），作为 `jobId`。各命令的完整参数由 `help <命令>` 返回。

- `observe.frames`：传 `session / expectedRevision / jobId / shotId`。例如 `samples: {kind: "times", timesMs: [0, 450, 900]}`，也可传帧号或连续帧。使用正式停帧渲染，返回 PNG 路径、采样时间、尺寸与有效状态，不移动播放头或改动工程。临时观察图完成后约 15 分钟到期（`retentionMs`），最多保留 12 组任务回执（`maxReceipts`）。满额接收新任务时提前回收最旧一组，以先发生者为准。需继续分析的图片请及时复制到用户明确指定的位置。
- `observe.clip`：传 `session / expectedRevision / jobId / outputPath`，以及工程时间 `range: {startMs, endMs}`。默认 640×360 MP4，使用正式范围导出及现有音频混合；默认不覆盖、不会自动删除这个显式指定的文件。
- `export.prepare`：同样传版本和本机绝对 `outputPath`。视频 `target` 包含 `format: "mp4" | "webm" | "gif"` 和 `scope: {kind: "project"} | {kind: "shot", shotId} | {kind: "range", startMs, endMs}`。PNG 序列、精灵图用 `format: "png-sequence" | "sprite-sheet"`，传 `options.shotId / transparent` 与可选的镜头局部 `options.range`。精灵图用透明帧，可设 `options.spriteSheetOptions.format` 为 `panda` 或 `pixi`。文件默认不覆盖，视频只有显式 `target.overwrite: true` 才检查是否允许替换；序列与精灵图始终用新目录。格式、编码器、输出位置规则以正式预检结果为准。
- 给 `export.prepare` 加 `checkProduction: true`，选择输出位置后先检查，直到 `export.start` 才真正出片。桌面单份导出点「先检查」。`job.status` 保留正式阻塞原因 `issues`，`preflight.notes` 另列可继续交付的提醒，附建议操作、可用的镜头／对白 ID 和工程时间（毫秒）。可核对所选范围的素材、声音、未完成的角色和动作、导入滤镜、字幕截断、堆叠和裁切风险。`fonts` 只查本机首选字体名称，字形覆盖和实际字幕边界仍需目视确认。检查未能完成的项目会标明。
- `preflight.space` 显示输出盘可用字节。视频估算按指定码率或画幅、帧率和画质粗估，未包含缓存与暂存文件，图片或 GIF 不估成品体积。准备就绪的检查同时返回 `reuseEstimate`，无需再发一次。检查不会启动导出。
- 轮询 `job.status {jobId}`，预检得到 `phase: "prepared"` 后，用 `export.start {jobId, session}` 启动这一冻结版本。最终只有 `status: "completed"` 才确认打开回执中的产物；完成的视频回执含实测媒体信息。可用 `job.cancel {jobId}`；进入最终文件提交或原生工程复制时可能无法取消。断线先查同一 `jobId`，不要盲目换 ID 重跑。准备或失败回执若显示 `snapshotAvailable: false`，请用新 jobId 重新 `export.prepare`。快照仍有效的失败任务可检查恢复路径/目标后，尝试 `export.start {jobId, session, retry: true}`；版本或目标变化须重新预检。
- 在支持按镜头独立分段的 MP4 路径，后台准备会优先计算所选范围内仍然有效的定稿镜头，成片按原时间线拼接。定稿片段优先获得空闲槽位，同等条件下优先保留。预算、过期和主动清理继续生效。定稿状态不计入画面内容键。
- Windows 正式包的 MP4 导出设置内展开「预渲染与缓存」，可按当前设置准备、暂停、恢复、停止及调整资源偏好。桌面与 CLI 共用同一个计划。只记住速度偏好，开始准备需要主动选择。清理本工程或全部缓存会停止对应的空闲计划。缓存用量中本机合计包含已编码画轨、共享帧和像素，本工程仅计有明确归属的已编码输出。
- 正式包的 `export.idle` 使用当前 `session`、`expectedRevision` 与 `action`。例如 `{"kind":"schedule","scope":{"kind":"project"},"mode":"balanced"}`。可传与正式 MP4 一致的 `scope`、`output`、`cameraMode` 和 `dialogueSilence`，也支持以 `edition` 指定与生产队列一致的单个交付版本。省略时使用正式默认输出与静态相机。它在当前工程实例内跟随修改，关闭或换工程后结束。不会保存工程、生成用户成片或占用输出文件名。 正式取帧与排练观察复用同一渲染器：空闲准备在安全帧边界让出（尚未出帧时可先让观察开始），观察结束后用原冻结输入继续，不重画已接收的帧。显式导出、播放和编辑器活动保留原优先级。 `export.idle / status` 的 `timing` 分开记录同一计划下正常完成／部分完成、被打断、跳过或失败尝试的墙钟累计毫秒（`finishedAttemptMs / interruptedAttemptMs / skippedOrFailedMs`）。它含预检、执行与清理，但不计等待空闲；重排新计划或关闭工程即清零。`lastInterruptDrainMs` 是最近一次中断请求到后台尝试退出，不是拖动或播放器实际响应。中断区间也不代表浪费：独立 MP4 片段路线的 `sealedSegmentProgress` 按原输出帧号列出最近原生核验或成功留存的片段和实际画格数，未封存的画面不计入中断后的可恢复进度。修改工程版本或开启新一轮尝试时先清除此回执，下一轮由原生缓存逐项重新核验后才重报，不表示磁盘永远可读。单镜头最近一次已核验的帧检查点前缀（状态查询不重新读盘）另列 `journaledPrefixFrames`，正式交付的实际命中以出口回执为准。无法使用独立片段的长单镜头兼容路径也可复用开头最多两秒的核验像素，仍受原缓存预算约束；这不是长镜全段或多镜断点保证。主进程收到已知的字体或 GPU 渲染环境失效时会撤回旧就绪结果和前缀，不清盘，也不自动恢复手动暂停。
- 全片计划指定 `hints.followEditor: true` 并提供当前镜头的 `focus` 时，原独立 MP4 分段调度最多提前优先两个相邻定稿镜头的首段（下一镜、上一镜），不覆盖手动 `first/later`，不改变实际输出顺序。状态中的 `prediction` 只统计真实写入封存的预测槽：同一工程实例及版本、同一槽内容经正式前景 MP4 分段读取核验且分段输出成功交付后才计入命中，未获收益指预测窗口结束或槽被覆盖前未观察到命中，不等于文件已删除。未获收益比命中多一槽时收窄到下一镜，多两槽时停止预测，普通后台准备保留；新计划重新统计。尚未验证收益的槽单列待验证，不把现有缓存命中、整轨复用、纯取帧或未封存尝试冒充预测收益。
- 可选 `hints` 决定空闲准备顺序。`first` 按给定的镜头 ID 顺序先处理，`later` 把指定镜头排在普通镜头后面，两者重叠以 `first` 为准。其余按 `focus: {shotId, timeMs}` 所在片段、已定稿镜头、当前镜头和其他镜头依次准备。`timeMs` 使用镜头内时间。`followEditor: true` 时允许 `{"kind":"focus","focus":{"shotId":"…","timeMs":0}}` 更新关注点，保留暂停和手动优先级。范围外提示会被忽略。分段完成时 `result.firstSegment` 可核对准备起点，正式成片总按原时间顺序拼接。
- 主进程在既有后台准备准入与执行进度事件上核验临时目录/画轨缓存所在卷可用空间及系统可用内存（不增加常驻监控）。任一低于 512 MiB 或未能取得指标则不启动下一次后台尝试；已执行尝试在发现压力后沿用原中断排空与封存片段检查，两个指标均恢复至 768 MiB 后才重新准入。状态 `pressure` 分列实际字节或 null（未知）、低内存/低盘/未知/恢复等待；不把未知计为零，不影响正式输出规格、正式任务或用户文件。已核实低盘时仅在原后台尝试排空后调用既有临时冻结快照清理，限本工程过期且未被使用、由当前进程原生独占创建并仍持有的快照。每次清理前重查同一后台计划、低盘与前台状态；切换、取消或前台介入时不继续清理。共享编码缓存缺少跨进程独占或原子身份删除保证，不自动删除；reclaimed 标记 cacheStatus:unsupported-no-exclusive-owner，cacheBytes 为实际释放的零字节（未知可回收量），并记录快照清理数。不改变画质、正式文件或唯一恢复凭据。
- 通过 `{"kind":"status"}` 查询最近版本、进度和让路次数。用 `pause`、`resume`、`cancel` 暂停、恢复或撤销安排。安静 `quiet`、均衡 `balanced`、全速 `full` 分别等待 18 秒、4 秒、0.4 秒空闲，安静模式使用电池时不启动。编辑或正式工作优先，停止后沿用可验证的完整片段。明确选择不超过 2 秒的单镜头时，还可保留已登记的画面前段；后镜无关内容编辑不清零，当前镜头、全片时钟或共享输入改变后按新证据重新计算。受缓存预算和画面兼容性限制，不保证保留所有已绘制帧。收到 `ready` 表示已备好画轨，`partial` 表示完成预计算但整轨不可用，`skipped` 或 `failed` 不影响正常导出。真正交付请继续执行正式预检与启动。
- 正式包中使用 `export.cache`，传当前 `session` 和 `action`。用 `{"kind":"inspect"}` 查询本机可用空间、已编码画面的总用量 `encodedBytes` 和本工程占用 `projectBytes`，共享帧与像素另计。只统计可识别的缓存，旧版无归属记录不会计入本工程。
- 用 `{"kind":"configure","policy":{"profile":"compact"}}` 调整并记住预算。节省空间 `compact`、默认均衡 `balanced`、高频创作 `frequent` 的片段磁盘预算分别为 64、384、768 MiB，单次任务画面复用内存分别为 8、16、32 MiB。`custom` 另传 `segmentMiB`（0–768 的偶数）和 `memoryMiB`（0–64 的整数）。零只关闭对应预算。整轨、断点帧、共享像素另有 64、64、8 MiB 上限。缩小时优先保留最近使用的片段，空间紧张时减少写入，仍可正式导出。
- 确认范围后，用 `{"kind":"clear","scope":"project","confirm":true}` 清理当前工程名下的已编码画轨和片段。把 `scope` 改为 `all` 才会清理其他工程及可识别的共享帧和像素。返回 `removedBytes` 与 `failed`。正式导出中只查询，工程及用户成片始终保留。
- 同一台电脑、同一个应用用户目录下，`project.save-as` 保存的下一集可以沿用已核实的相同画面。普通位图和角色片段还按实际绘制结果匹配，部分 ID 或镜头位置改变也能复用。字幕字体、相机、有效图像、渲染环境和编码设置都参与核对。每个工程重新确认素材、混音和输出位置，缓存清理由原写入工程归属决定。复杂效果或不匹配的内容按正常流程计算。
- 在 `export.prepare` 顶层加 `estimateReuse: true`，预检完成后读 `job.status.reuseEstimate`。支持的 MP4 返回 `status: "estimated"`、预计沿用的 `encodedReuseFrames`、仍需送入编码器的 `encoderInputFrames` 和相应 `ranges`。每段包含 `shotId`、从本次输出第 0 帧算起的 `fromFrame` 和不含末帧的 `endFrameExclusive`。`reason` 是预检证据：`slot-budget` 表示预算关闭缓存槽或匹配项不在允许范围内；`no-indexed-match` 表示允许的索引里找不到可用匹配，不能凭此断定是码率、相机变化还是历史未留存。仅查本机缓存清单，发现损坏时正式导出会重算。同一姿势可以少绘制多次，实际重画量看完成回执。`status: "unavailable"` 附原因，仍可正常启动导出。
- 作品序列的同一预检可附 `editorialPlan`：按正式整数 FPS、实际输出半开范围、出镜/演法及转场双侧时钟拆段，`dependencyKey` 仅为冻结元数据候选身份，**不授权复用、不代表已经渲染或编码**。复杂或未核实素材、过短片段、缺少有效路由等按原因拒绝资格，整体编码守卫不变。跨出镜局部等价性与正式编码验证另行结算。
- 同一次打开工程中，观察取样与交付可复用有完整证明的静态原景 PNG。源文件摘要、渲染环境、合成尺寸、适配和透明背景等须一致；规格不同的低清缩略、裁区对照、等待核验的内容仍走原来的正式绘制。复用仅减少绘制，不跳过输出确认、文件写入或成片编码。
- 在支持画轨复用的 MP4 路径，`route: "edition"` 表示直接复用了已核对的完整音画版本。带混音的任务可查 `soundtrack: "reused" | "mixed"`。声音不变时可沿用已编码音轨，关闭声音可单独复用画面。所有交付仍需正式探测并核准输出位置。应用在本机另留最多一份 64 MiB 以内的混合版本或封装前音轨，沿用 24 小时保留期，计入 `export.cache` 的 `encodedBytes`，可按工程或全局清理。已交付文件与临时副本相互独立。
- 符合既有增量条件的有声 MP4 会在封装前暂存验证通过的独立音轨；封装中断后，同一有效画轨和音轨可直接重新封装。缓存不可用或音画校验不符时保留原兼容链路，不改写已有成片。
- 正式视频完成后，`job.status` 的 `exportStats` 记录成功路径。新绘 `renderedFrames`、画面复用 `visualReuseFrames`、帧检查点 `checkpointFrames`、已编码复用 `encodedReuseFrames` 合计为总帧数。前三项仍需送入编码器，见 `encoderInputFrames / encoderInputBytes`。最多 64 镜时另列 `renderedByShot`。缺失表示未采集，0 表示实测为零。回退原因及废弃尝试收到的画面单列为 `fallbacks / discardedCaptures`。另可查看输出方式 `route`、帧检查点可用性 `checkpoint`、正式导出内部耗时 `elapsedMs` 和阶段耗时 `intervals`，耗时均为毫秒，不含提交前的预检。
- `project.save-as`：传 `session / expectedRevision / jobId / parentDirectory / projectName`，以当前版本生成独立的 `.pandastage` 工程和引用的素材。它不覆盖同名工程、不切换当前窗口、不把原工程标成已保存；缺失或非法素材会阻止复制成功。完成后用 `job.status` 里的 `copy.projectRoot` 打开副本。

## 本机交付队列

- 用 `export.enqueue` 提交当前工程。沿用 `export.prepare` 的 `session`、`expectedRevision`、`jobId`、绝对 `outputPath`、`target` 和可选 `cameraMode`，可加 `startPaused:true`。相同请求和任务编号可以重发。若回执丢失，先查该编号。`preparing` 表示正在复制，等到 `queued`、`paused` 或 `running` 才具备脱离原工程的条件。
- 用 `export.deliver` 一次捕获当前工程。传 `session`、`expectedRevision` 和非空 `items`，每项填写单份任务的 `jobId`、`outputPath`、`target` 及可选参数。按输入顺序返回 `deliveries`，分别检查 `ok` 和后续任务状态，保留已接受的任务。重新提交时沿用原编号；同一编号更改规格会收到 `JOB_ID_CONFLICT`。同批次可共享已读取的素材，磁盘副本由各任务独立释放。
- 可以给每份任务加 `edition`，例如 `{"hideSubtitles":true,"mutedRoles":["dialogue"]}`。支持 `subtitleAnchorY`（0 到 1）、`hideLayers`（每项含 `shotId` 与 `layerId`）和静音 `dialogue`、`bgm` 或 `sfx`。只改交付副本。输出 `target.output.fit` 为 `crop` 时，可用 `cropPosition` 从 0 到 1 调整取景，0 取左边或上边，默认 0.5 居中。
- 用 `export.queue` 传本次 `session.info` 的 `sessionId` 和 `action`，可在关闭工程后操作。例如 `{"kind":"list","offset":0,"limit":20}` 或 `{"kind":"status","jobId":"…"}`。列表返回总数、各状态数量、队列暂停状态、本机启动偏好及当前页，单页最多 100 条。结果包含工程名、版本、是否含未保存改动、输出位置和可用的帧进度。
- 已完成的本机作品序列成片可用 `export.queue` 的 `{"kind":"provenance","jobId":"…","timeMs":1200}` 按**交付后的**时间回查。返回当次冻结的镜头出镜 ID、顺序、取段、速率、源时刻和混入的声音片段；叠化范围同时列出两侧。旧回执、留档不可读或成片被替换时明确为未知，不使用后来改变的工程。声音清单是混音安排，不是实际回听；探测到成片无音轨时不给出声音来源。分段混音无法映射到原片段 ID 时保留实际混音片段并标注来源未知。 可选 `reviewPoints:[{timeMs,occurrenceId,note,disposition,pictureViewed,soundListened}]`（最多 12 条）把导演自己看／听过的疑点挂回同一原交付。`disposition` 区分未决 `unresolved`、有意 `intentional`、已补过渡 `transition-added`。只在原文件、实际探测长度与帧数、冻结出镜都对得上时绑定；不借同一源镜的另一次出镜。只按原探测的音轨起止核对混音取样位置，无音轨、在音轨首尾之外或缺少探测区间时不会按「已听」计算；缺证／越界明确列出。回执反映声明，不是系统实际观看或试听，不保存声明、不认证整片。 导出队列「查这一刻的来源」下也能手动核对这一点：明确点名当前画格出镜，填写说明及本人实际看／听声明。只查同一冻结回执和实存文件范围；无音轨或文件已变不会显示为已听。界面不播放，也不保存签收。
- 同一正式交付还支持 `export.queue / provenance` 的 `includeStoredReviewRanges:true`，读取冻结作品每次出镜的半开输出帧范围、画面/声音/字幕/切口未核补集、实际媒体缺失或缺证范围。可提供 `reviewRanges:[{occurrenceId,startFrame,endFrame,note,disposition,pictureViewed,soundListened,subtitlesChecked,cutsChecked}]`（每请求 64 条内）只读比较；明确采纳时同时传当前返回的 `expectedReviewRangeVersion`，整体替换该交付的人工声明。大型作品使用 `reviewRangePatch:{kind:"append",declarations:[...]}` 或 `{kind:"remove",indexes:[...]}` 与版本一起提交，每次最多64条变更；总容量8192条，满足至多2048次出镜分别记录四类声明，仍受原队列持久化存储容量保护。用 `reviewRangeOffset` 查询声明分页（每页64条，`rangeTotal` 为总数）；未核补集始终基于所有声明。所有范围必须属于同一明确出镜、在实际画格范围内；过期版本拒绝覆盖。声明随交付队列原记录保存、原文件替换即拒绝旧证据；跨新交付不自动继承。回执的首帧位置可回查原生出镜，实际音轨范围技术探测单列，不代表实际听过或整片签收。
- 可在作品序列的「选版留档」为单次出镜写说明；指定演法后可以记录该演法的理由并关联已留存的排练编号（排练工作台的「复制编号」，Agent 可从 `rehearsal / list-drafts` 取得）。可在序列引用的 `selectionReason` 写说明；`selectionReasonTakeId` 将说明绑定明确的 `takeId`，`rehearsalDraft:{draftId,takeId}` 同样只在该演法仍被明确选择时有效。交付冻结的是显式关联，不猜测说明。查到同一原工程、同一镜头仍可读取的留档后，用现有 `rehearsal / resume` 带查到的编号、当前有效会话和修订另起候选，正式工程不会自动更新；留档已删除、缺素材或与后来修改冲突时走原有历史试演和限制。
- `pause` / `resume` 省略 `jobId` 时控制整个队列，附加编号时控制指定任务。`move` 另传 `before` 指定插入位置，传 null 移到末尾。`cancel` 放弃该任务，`dismiss` 移除已结束的记录，保留交付文件。`retry` 沿用原快照，`SUBMIT_AGAIN` 需回到工程以新编号提交。目标被改动时保留现场，请核实文件或改用新路径。
- 默认重开后恢复记录，手动恢复队列才继续。用 `{"kind":"preferences","resumeOnStartup":true}` 允许以后自动接续。主动暂停仍有效。中断的工作会重新核对目标及素材，兼容的片段可以复用。临时占用等错误最多尝试三次，独立任务继续。队列保存在本机应用数据目录，关闭应用后不会在后台继续。

## 从冻结交付只返工一次出镜

先用 `export.queue / provenance` 读取交付时刻，把需要返工的那条画面记录和返回的工程、序列、序列时刻、画面内容指纹一并组成 `locator`。不要仅按镜头 ID 定位：同一个镜头可在一条序列中出现多次，也可能取段、变速或倒放。不匹配当前工程的出镜、演法和剪辑时钟时，返工会拒绝，不会改到邻近出镜。指纹只覆盖解析后的原生镜头记录，不包含外部共用的角色定义、动作与画面素材；原成片以交付文件为准，预览和候选使用当前工程的关联资源。

- `impact.rework.plan` 和 `impact.rework.apply` 都接收 `session`、`expectedRevision`、`locator`、`edit` 、必填的 `basis` 与可选的 `protected`。首次使用冻结交付定位时传 `basis:{kind:"frozen",jobId,timeMs}`（同一交付任务和时刻）；已重新观察当前保存版本后才用 `basis:{kind:"live-reviewed"}` 和本次现场定位。先试演；`plan` 可带 `preview:"original"` 或 `"candidate"` 打开当前工程附近出镜的正式预览，不保存工程。采纳时用同一版本和参数。回执含实际演法与更新后的定位；连续返工应从该定位继续。
- `edit.kind:"sound"` 指定此出镜内直接混入的独立音效片段、原素材 ID（有冻结 SHA 时同时带上）和换入素材 ID。只换素材，不动片段位置、画面、桌与杯。组合嵌套、对白和已绑定驱动的声音不适合这样替换。交付的来源清单不是实际回听，请用原版和候选预览确认。
- `edit.kind:"slap"` 指定真实的手部骨骼、桌面线、接触标记和关联撞击声、力度及必填的 `delayFrames`（-3 到 3，保持不移填 0），只有明确允许才移动关联杯的反应。使用原生可编辑骨骼键和手部接触，不改未选演法。混合的私有动作、重叠的手部 IK 或无法验证接触的输入会拒绝。用 `protected` 提供须保留的开场或静默（序列时钟，可保护画面、声音或两者）。
- GUI 可从交付队列的「查这一刻的来源」进入「返工这次出镜」。采纳生成新的原生镜头演法，仅固定到这一条出镜；原交付文件、原演法、其他出镜和邻镜不覆盖。支持正式编辑器撤销和重做。


示例：替换为实际交付回执和工程中的对象编号。下例保护开门和随后的两秒静默，预览只改那次拍桌。确认采用时把 `name` 改为 `impact.rework.apply` 并移除 `preview`，沿用同一试演的版本与保护范围。进一步返工前，先查看采纳回执返回的新定位与当前画面，再更新 `locator`、`expectedRevision`，把 `basis` 改为 `{"kind":"live-reviewed"}`。

```json
{
  "name": "impact.rework.plan",
  "session": {
    "sessionId": "20000000-0000-4000-8000-000000000001",
    "projectId": "20000000-0000-4000-8000-000000000002",
    "instanceId": 1
  },
  "expectedRevision": 3,
  "basis": { "kind": "frozen", "jobId": "20000000-0000-4000-8000-000000000003", "timeMs": 43000 },
  "locator": {
    "projectId": "20000000-0000-4000-8000-000000000002",
    "sequenceId": "20000000-0000-4000-8000-000000000004",
    "occurrenceId": "20000000-0000-4000-8000-000000000005",
    "shotId": "20000000-0000-4000-8000-000000000006",
    "contentSha256": "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1",
    "sequenceTimeMs": 43000, "sourceTimeMs": 5000, "startMs": 40500, "endMs": 44500,
    "sourceInMs": 0, "sourceOutMs": 8000, "rate": 2, "reverse": false
  },
  "edit": {
    "kind": "slap",
    "actorLayerId": "20000000-0000-4000-8000-000000000007",
    "handBoneId": "20000000-0000-4000-8000-000000000008",
    "tableLayerId": "20000000-0000-4000-8000-000000000009",
    "supportMarkId": "20000000-0000-4000-8000-000000000010",
    "markerId": "20000000-0000-4000-8000-000000000011",
    "cueId": "20000000-0000-4000-8000-000000000012",
    "strength": "strong", "delayFrames": 1
  },
  "protected": [
    { "label": "锁定开门", "kind": "both", "startMs": 0, "endMs": 2000 },
    { "label": "两秒静默", "kind": "sound", "startMs": 2000, "endMs": 4000 }
  ],
  "preview": "candidate"
}
```

## 质检、画格、独立音轨与改动对照

`export.queue` 的视频回执中，`media` 给出实际尺寸、帧率、帧数、时长、编码和可用的音轨偏移。用 `export.derive` 继续处理已完成的本机视频。传本次 `sessionId`、新 `jobId`、原片 `sourceJobId` 和 `target`。除质检外，另传不存在的绝对 `outputPath`。用同一个 `export.queue` 查看进度、重试或取消。原片已被替换时请核对源文件。

| target | 交付 |
| --- | --- |
| `{"kind":"audit"}` | 解码检查，回执 `review` 记录黑场、长静音和可疑帧间隔。有意设计的黑场或停顿只提示复核。 |
| `{"kind":"still","timeMs":800}` | 取指定时刻的画格，另存 PNG。时间相对已交付片段的开头。 |
| `{"kind":"audio"}` | 输出整条混音 WAV。可在制片时配合 `mutedRoles` 单独保留所需声部。 |
| `{"kind":"compare","previousJobId":"…","contextMs":1500}` | 对照 MP4，左画面和左声道为旧版，右侧为新版。两个版本使用相同时间原点。 |

自动对照根据解码后的画面和声音差异寻找变化，回执分别给出 `visual`、`sound` 和合并上下文后的 `excerpts` 毫秒区间。轻微压缩差异可能漏报或多报。可在 compare 中直接提供 `ranges:[{startMs,endMs}]` 指定要看的时段。几何或帧率不同会扩大到共同区间，时长不同只生成共同部分并标记 `truncated`。没有可对照片段时不写空视频。未记录文件身份的历史回执可保留，衍生任务请使用新版交付。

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
- 有原文证据时，`adaptation.mode` 的 `faithful / compressed / free` 分别表示忠实复拍、导演改编、自由创作；未指定时按导演改编。它独立于制作策略。镜头级 `adaptation.links` 可提交 `actionOutcome:{label,original,candidate?,mustKeep?}`，其中 `original / candidate` 分别记录原文与候选的明确 `hit / miss`（击中／未中），同一镜头同名动作只标一次。前两档保护原结果，自由创作仍遵守 `mustKeep:true`。冲突或缺候选证据可预览，但不能以部分提交绕过；重开可按来源回到原镜头。这是作者声明的证据，不推断未标注原文，也不冒充实拍接触核验。
- 查看旧任务采用新规则的差异：用带当前工程凭证的 `query`，目标传 `{kind:"script-source",sourceId,ruleUpgrade:{mode,shotIds}}`。只看所选镜头的旧规则、拟选规则、已声明结果和受影响镜头；未知旧规则、缺失依据、现有手修、定稿及结果冲突分别列出。查询始终返回 `applied:false`，不会迁移、保存或采纳；关掉预览即可继续旧任务。明确选定后，用 `script.rule-upgrade.apply` 传入同一 `sourceId`、`ruleUpgrade:{mode,shotIds}`、`session` 与该次预览的 `expectedRevision`，仅确认有依据且无冲突的镜头规则（回执列明 `appliedShotIds`）；旧证据、未选镜头、定稿、手修和缺证据或待决定的内容均保留。不自动改写画面、对白或原声。重复采用相同规则不产生修订。
- 原著结构影响预览：`query.target={kind:"script-source",sourceId,causalReview:{sourceVersion,sequenceId,affectedOccurrenceIds,operation:"delete-scene",bindings:[{clueKey,cueIndex,occurrenceId,shotId,takeId,targetId,role:"knowledge",mustKeep:true,reason}]}}`（`operation` 也接受 `merge-role`；`role` 还接受 `motivation/prop/payoff`）。必须绑定当前工程修订。查询按留存线索及原生对象确切 ID 定位，报告迁移、缩短、保留的待决选项，不生成或应用场景修改。复杂转场、变速、错版、错身份及缺证返回 unknown；located 表示实际原生时刻定位，不证明视觉、听感或因果真实性。普通图像提示还核对原著初次登记的图层/素材/摘要及该时刻原生求值；旧记录缺原始摘要返回 unknown，不用同名同 ID 猜历史等价。正式在线 query 由 Main 核实际托管文件摘要，当前文件缺失或变更仅使该提示 unknown；本地纯模型预览的 pictureAsset.mediaEvidence=registered-only 仅代表登记身份，实际摘要核验才为 actual-file-digest。

- 增量剧本修正可识别 `atMs` 所生成的普通事件。用既有表演映射明确指定原事件或新增，未改的其它对象、对白及锚点不变；旧稿未记录归属、不独占的相机/动作键或人工改过的范围返回冲突，不借用虚假对白建立归属。
- 结构化表演可用 `action: {kind: "recipe", id, bindings: {"<stepId>": "<actionOrExpressionId>"}}` 为配方步骤绑定实际角色动作或表情；`null` 明确跳过该步骤。先查配方与目标角色的合法 ID。未知步骤不执行，不按同名猜测；后续局部更新继续使用该绑定，已有手工修改仍受保护。
- `query` 的 `production-check` 读取当前工程版本，可传 `shotId`、`severity` 和分页参数。正式 schema／引用失败是 `error`，可能有意保留的录音尾段静音是 `review`，占位、未挂配音和未完成的编排是 `pending`。单镜头查询仍报告工程级问题。显式传 `expectedVisible: {timeMs, layerIds}`（须指定 `shotId`）可用正式求值检查所选图层在该时刻是否绘制，隐藏或透明仅标为需复核，不猜剪裁、画外或遮挡。可传 `exportSupport: {kind: "video" | "images"}` 读取正式导出支持规则及建议。它不会改工程，也不验证媒体文件、输出位置、实际渲染画面或审美；画面用 `observe.storyboard`／`observe.frames` 分开检查。
- 先用 `query` 的 `production-needs` 目标提交同一 `script` 和可选 `scene` 覆盖，可合并读取多个镜头的显式背景、角色和道具需求；回执区分工程已匹配、占位、歧义、跳过和缺口，并保留镜头／槽位索引。只有缺失、不可用或占位项带 `externalSearch`，可交给 `library.search` 的 `queries`（仍需明确授权 roots）。不创建场景、不自动导入。显式加 `includeDialogueAudio: true` 或 `audioByOrdinal` 时，另按正式配音匹配器列出台词编号、准备好的录音、明确静音、歧义及缺口，和说话者的匹配状态分开。缺口可走现有授权素材搜索和导入，选定正式音频 ID 后用同一 `audioByOrdinal` 交给 `script.plan/apply` 或后台剧本单元，源区间照正式配音校验；不会生成声音或猜歧义。动作需求本查询暂不推断。
- 「本地试音」复用素材库的批量导入（Agent 用 `asset.import`），从已导入 WAV/MP3 读取已标注声音。用名称或 `编号:U17` 搜索；可按素材关键词 `音色:…`、`语速:…`、`口音:…`、`演法:…` 分别筛选。Agent 用 `rehearsal / voice-sample-search`，提供 `expectedRevision` 和 `search: {query?, voice?, pace?, accent?, performance?, offset?}`。这些是人工标注，不是识别人声、演法、原作者或版权；普通样音不会被列作试录。
- 把同词录音绑定到独立试音镜头的对应对白，再用 `rehearsal / voice-audition`（`expectedRevision`，`input: {shotId, targets: [{dialogueId, range?}], pairs: [{recordings: [{shotId, dialogueId, range?, gain?}]}], level?}`）。范围是在各自镜头中的半开毫秒区间：目标选原场一到两句，组内逐句指定真实的独立已绑定录音，录音须放得进对应范围而不变速。串成一轨的搭档应先准备可独立替换的录音。手动 `gain` 仅调试听副本（0.01–1）；`level: "match"` 从经核验的实际片段计算 RMS，按同一对白组考虑所给音量上限后的最轻版本衰减其它份，不拉伸、不改原录音，也不代替最终混音或人工回听。
- 候选只返回打乱的盲听编号；用 `rehearsal / preview` 在原场画面听候选，再用 `voice-audition-reveal`（`setId, candidateId`）查所选组合的原编号、绑定与源区间、试听增益。打开预览不是已人工听过；需要换搭档可重新组队，试听集不写工程，不开放比较差异、采纳或留存。正式录音仍通过现有对白绑定独立应用。全程本地，无需账号，不做自动说话人识别或隐性授权。

- 已从剧本排好镜头后，用排练工作台的「同场试镜」或 `rehearsal/casting-audition`。在当前 `session / expectedRevision` 中传 `input: {shotId, actorLayerId, requiredBeats, candidates, dialogueId?, stylePreference?, table?}`，选择 1–3 位本工程角色。要求是互不重叠的拍桌（`table-slam`）、下跪（`kneel`）或握住（`grip`）区段；分别定 `startMs/contactMs/endMs` 和可用的 `target:{layerId,markId}`，候选 `try` 逐段指明 `kind/actionId/partId?`；仅在人明确校准部件标点后设 `pointConfirmed:true`，默认使用部件原点，也可明确给偏移。人工标点不代表自动识别了手、膝或握姿。不同世界深度、不可靠的父级变换或图形降级不作为接触证明。风格备注不作为门槛。A 原场和每位候选走正式 `preview/observe`；接触核对比较正式姿态和没放试演动作的同一演员，不因名称或模板存在就报能演。占位范围和可能遮挡只是几何提示；原配音保留但不认作已验听。粘连桌子可指定 `table:{backgroundLayerId,propName}` 查本地替代、拆件／改构图或占位。试镜集禁止采纳、留存或提取来改工程；决定继续用谁时另走正式换角。
- 用 `query {"target":{"kind":"production-context","sections":{"shots":{"limit":10},"assets":{"search":"雨声","assetKind":"audio","limit":5}}}}` 可在同一工程版本下组合读取所需页。还可选 `characters`，以及带 `shotId` 的 `layers`、`dialogues` 和 `events`；后两者可限定镜头本地时间窗。单节查不到会返回该节错误，不妨碍其他节；不改选区、不暴露工程路径。这是范围快照，不是历史增量。
- 要让需要回执的原子编辑可以找回，可使用 `edit.submit {session, expectedRevision, operationId, generation?, operations}`。它接受与 `batch` 相同的 1–32 项正式编辑，拥有同一事务与 Undo；普通 `batch` 行为不变。为此操作只生成一次 UUID，并保存原 session 和可选 generation。提交响应中的 `status` 是正式运行回执，不等于已提交编辑；用原身份调用 `production.status` 查询最终结果，或在 `unknown` 时调用 `production.reconcile`，只核对原 renderer 事务的确认，不重放操作、也不从当前镜头内容猜测。相同输入和 operationId 只读原回执，改动输入会被拒绝。已完成回执中的 `result.data.revision` 和 `dirty` 说明的是编辑器状态，并非磁盘保存；桌面重启或原证明不可取得时，仍需检查正式工程，不换 ID 盲目重试。
- 剧本可用 `production.submit` 传 `session`、`expectedRevision`、自行生成且本次操作固定的 UUID `operationId` 与同一 `script`，一次提交后可断开客户端。用 `production.status` 携带原 session 和 operationId 查询 `running / completed / partial / failed / unknown`，以结果中的正式镜头和 revision 为准。相同输入和 ID 只返回同一回执，不重复写；变更输入须另开操作。结果未知先用 `production.reconcile {session, operationId, generation?}` 查询原派发的正式保存/导入回执或另存/导出的原 Job，勿换 ID 重试。未知回执的 `recoveryTarget` 标明原单元、修订和 Job 或请求。Genesis 原保存一旦证实，回执仍提供正式 Shot/角色/道具别名；未执行段不自动重放。结算只查询、不重放写入；确认后先重读 revision 与各段结果，明确只重规划未执行部分。仍未知则不得重复，关闭重开后通过实际工程核对，不恢复旧的运行时任务。运行时回执仅在同一桌面会话可查询，不跨桌面重启恢复；不强行取消已在进行的原子保存；CLI 用 `--params-file` 或 stdin 接收较长计划；超出短包预算时将 `script` 分块提交（输入上限 256 KiB，实际编译脚本仍不超过 32,000 字符）。分段按同一 operationId 与工程实例接收，收齐、完整性核验、严格解析及版本校验后才可能写工程；缺段、错序或过期不能执行。没有更换工程后的自动恢复，也未把旧短包限制放宽。
- 需要跨重启续作时，给结构化 `production.submit` 显式传 `durable:true`，保留原 `operationId`。当前支持短包里的正式剧本、返工、另存和导出单元，不混用临时 generation、分段上传或外部服务请求。返工单元核对提交时编辑器里的演法和目标，不把磁盘旧版当作基准；取不到同实例同修订的目标，只暂停该单元及依赖。桌面退出不会在后台自动开工程或重开任务。重开原工程后用**新的当前 session**与原操作号调用 `production.status` 或 `production.reconcile`；相同 ID 的另一份工程副本不通用。
- 跨重启回执的 `units` 区分 `verified`（已入档且原工程或输出可核实）、`unknown`（可能写过，不重做）、`pending`（未派发）、已失败或取消；涉及原请求号或原 Job 时保留其定位信息。 原生返工已经落盘、且 Main 确实保存了该原始请求绑定的导演回执时，即使最后的单元检查点未写完，重开也能核实该步并继续其未派发的后续单元；只有相同内容、来源身份不符或后来改了该目标都不能当作回执。尚未派发但无法续作的单元用 `blockedBy` 列出前置单元，以及缺少的是正式角色／道具凭证，或前置工作本身未满足。目标变化或原目标证据不足用 `conflict` 提示先确认，不当作已成功或可以重发。核对 `eligible`、先保存后来的手改，再用 `production.resume {session, expectedRevision, operationId}` 显式继续。`conditional` 列出 `eligible` 中仍等候前置的单元。已声明的待产物不是回执；只有该次续作真正返回所需镜头或道具的匹配回执才派发其消费者，缺件则保留待核。只派发原计划里尚未派发且依赖满足的单元；不重试已经派发的失败、取消或未知单元。独立单元可继续；别把内容看起来相同当作回执。旧会话读写、未启用保留的运行时任务、以及无原凭据的付费请求不自动重发。
- 仅用本次任务证据草拟反馈时，查询 `production.status` 并传 `view:"feedback"`（不要同时传 `unit`）。结果列明已成功单元、具体阻塞或结果未知、可查的原回执与实测声音证据；耗时和作品质量未记录就标明未知。此读操作不重放、发布反馈或创建 Issue。
- 导出和原生副本的制作回执只接受原 Job、原 revision 与原目标目录。正式导出单元的详情包含 `media-export`：冻结快照、镜头/时间范围与计划时长在正式 Job 提供时保留；实际媒体探测可另外报告声轨、编码、画面大小、帧数和时长。只完成正式文件写入而没有媒体探测时明确标 `formal-job-only`，不推断有声或可播放；计划声音与实测声轨分开。Owner 仍需确认实际作品声画和可编辑副本。
- 多段制作可把 `script` 写为 `{"units":[{"id":"opening","script":"镜头：开场"},{"id":"finale","dependsOn":["opening"],"script":"镜头：尾声"}]}`，最多 32 个 Genesis 单元。id 仅在任务内有效；重复、未知依赖或循环在写入前拒绝。已完成的正式保存保留，失败只阻塞依赖它的单元；暂停、工程变更或未知写入停止继续。整体 `partial` 不是全成功，查 `steps` 的状态、镜头 ID 和 revision。用 `production.status` 的 `unit: {id, offset?, limit?}` 分页读取该段已提交的正式 ID、行状态和待处理原因，不返回工程或整份剧本。多段可用 `production.cancel` 停止后续单元，已派发事务结算再停，不中断落盘。单元独立保存与撤销，不是整片原子事务。
- 一个后台制作任务可为剧本单元声明 `shotAliases: {hero: 1}`（源片段内镜头区块编号从 1 数），另一个有明确依赖的单元传 `observe: {unitId: "build", shotAlias: "hero", frameIndexes: [0, 12]}` 并把 `"build"` 放进 `dependsOn`。可以先声明观察段、后声明制作段；未声明的别名不会启动任务。只解析已经实际保存的镜头 ID，缺口不会按同名猜。有合法成果的部分成功段，若该别名已落盘，仍可观察这一镜；其余依赖不变。用回执中的 `observationJobId` 查正式图像，取帧不会产生工程修改。
- 长期连续生产可先用 `production.archive {session}` 取得当前 `generation`，在同次任务的提交、查状态与取消中都带上它（CLI 分段自动透传）。保存所需回执后，显式用 `production.archive {session, expectedGeneration}` 关闭并释放本桌面本代的已结算回执，返回下一代。运行中、未完成上传或结果未知时不会释放，也不会重放旧代请求。未带 generation 的旧接口仍在独立有界队列中运行，该队列回执不被归档清除；达到旧队列上限后可启用新代继续。
- 只找某一类命令时可用 `capabilities {"prefix":"script.","category":"plan","limit":20}`。可按实际 `availability` 筛选，按 `nextOffset` 续查。无参数仍返回完整目录；`help <command>` 给出完整 schema 与示例。
- `script.plan` / `script.apply` 的 `script` 也接受 `{"version":1,"shots":[{"name":"开场","durationMs":3000,"cast":[{"name":"李四","appearance":"image"}],"dialogue":[{"key":"hello","speaker":"李四","text":"早啊。"}],"beats":[{"dialogue":"hello","action":"淡入"}]}]}`。可按镜头加 `background`、`props`、`template`；节拍可引用本镜头的对白 key，或用 `atMs` 指定镜头时间；动作、可选 `parameters` 沿用正式剧本词汇。预览返回正式候选镜头 ID、工程 revision 与 planToken。确认请提交同一份结构与 token，并可传 expectedRevision（与预览一致）；草稿开始前也可用这个可选版本护栏，旧调用不受影响。它仍走 Genesis 正式事务，保留原文本接口、短请求大小与原有确认保护。
- 节拍的 `action` 也可用 `{kind:"camera",preset:"push-in",amplitude:1.2}`，或 `{kind:"recipe",id:"<正式 ID>"}`、`{kind:"character-action",id:"<正式 ID>"}`、`{kind:"expression",id:"<正式 ID>"}`。沿用正式运镜、动作、表情与配方；指定 ID 不存在就报告差额，不按同名猜测。旧字符串方式不变。
- **跨镜头联系表（CLI）**：`panda-live --image-dir <目标文件夹> observe.storyboard` 传现行 `session`、`expectedRevision`、有序 `shotIds`（最多 12）及可选 `sampleLimit`（2–8）。顺序复用同一版本的正式关键帧观察，将原图复制到新的独立目录，并写 `index.html` 和含时点、原因、求值状态的 `manifest.json`。版本冲突停止后续，不拼入新版本帧；如果有失败，已确认的帧保留，CLI 退出码非零。不把合成观察结果当用户审美通过。需要复验时只给确认受影响的 `shotIds`，可用 `frameIndexesByShot: { "<shotId>": [0, 12] }` 精确重渲原帧号（每镜 1–8 帧）；未指定的选中镜头仍按里程点抽样。旧联系表独立保留，不会把旧帧当新版本。共享资源影响不明确时应重查受影响镜头，不能假定仅改了当前镜头。
- 正式观察帧 `observe.frames` 可用 `samples: {kind:"milestones",limit:6}` 自动选当前镜头的开场、收尾、对白、事件和相机键；标记少时在空隙补代表帧，报告每帧选择原因。仍使用同一个已冻结的正式渲染任务，按原 `job.status` 返回图片、revision 和求值状态。这个入口一次观察一个镜头，最多 8 帧，不是整片联系表。
- 结构化节拍可用 `anchor: "start" | "end"` 取对白端点，加有符号的 `offsetMs` 和明确的 `durationMs`；镜头时间节拍用 `atMs`，不再指定对白端点。仍使用正式时间轴、镜头范围和冲突校验；同一时间参数不要同时通过 `parameters` 重复指定。
- 结构化剧本的 `cast`、`props` 也可为对象声明本镜头内的 `key`。为节拍指定 `target: {kind: "cast", ref: "actor"}` 或 `{kind: "prop", ref: "bench"}`，即可用声明槽位的身份定位，而不是猜图层名称或让动作落到对白说话人。继承模板的同类槽位不会挤占这个目标；同镜头缺失、重复或类型不符的引用会报错，合法但未匹配的槽位会收到正式规划差额。不要同时在 `parameters` 再写目标。
- 同一批新镜头已选同一张图片背景时，给 `script.plan/apply` 传 `sharedBackground: {name:"排练室共用",blocks:[1,2]}`（按本次剧本镜头序号）。预览返回预计关联的镜头；确认后在同一个正式 Genesis 保存中建立一个共享定义，复用各镜头已有背景图层，返回 `sharedSceneIds`。不自动重配不同背景，不碰未选镜头，已有继承、不同图片和增量更新路径不自动改造成共享背景。
- 排查素材或角色歧义时可用 `includeBindings: true`，预览会返回各镜头的正式槽位索引、候选图层 ID 和最多 8 个同名候选；在原 `scene` 覆盖里传候选的真实 ID 即可重规划。标注 `provisional: true` 的是待素材事务落盘的候选 ID，不能当成最终素材 ID。默认不附带这份明细。
- 空工程可在 `出场` 指定角色（默认分件替身，`李四[整图]` 选轻量替身）；仅在对白里出现的人名不会新建角色。可直接使用背景 `排练室`、`草地`、`夜色` 和道具 `圆凳`、`方箱`。正式预览不写文件；确认时只保存有效镜头用到的内置素材。
- 调用返回一行 JSON。`changed`、`revision` 和 `dirty` 反映当前桌面工程状态，`undo` 返回实际撤销的标签。会话凭据文件位于本机应用数据目录，由当前窗口的工具面板提供调用路径。

### 制作任务的局部导演返工

`production.submit` 的 `script: {units: [...]}` 可包含 `{id, dependsOn?, revise: {goal, shotId, target, candidates, select, budget}}`。由外部 Agent 把导演意见拆成真实目标；Panda Stage 不在本地猜导演意图。目标使用当前工程稳定 ID，支持 `{kind:"shot-title"}`、`{kind:"dialogue-text",dialogueId}`、`{kind:"root-key",layerId,timeMs,property}`。每个候选是 `{id,value}`，`select` 明确选择，预算用 `{maxCandidates,maxPlanningMs}`。候选在同一个正式快照上求值；只有所选候选进入正式 History，出错或超预算不写入。根键可能影响插值区间，按整镜头范围披露影响，证据为同一时点正式姿态，不是渲染画面。共享镜头、带已绑/待绑录音或锚点的对白、影响父子关系或关联锚点的根键留给现有专业流程。

使用 `production.status` 查单元结果、提交 revision 和 `directorReviewId`；带 `unit:{id}` 读取候选和前后求值、规划/提交用时。审阅凭证未保留时，已生效的编辑仍按实际结算，不可重放。预算超限标为 `BUDGET_EXHAUSTED`，不清除已完成单元，也不阻止无依赖的合法单元。未知写入可用原 operationId、会话及适用 generation 调 `production.reconcile`；只认同一被授权 Renderer 的原始迟到回执，不重放写入、不自动启动被阻塞单元。没有原始回执时仍标未知。现阶段不把此路径当成跨共享定义的修改、历史画格对照或重启后自动恢复。

**按需回执视图**：`rehearsal` 的 `sequence-status`（action.receiptMode）、`rehearsal.frame.summary` 与 `production.status` 的单次 `view:"feedback"` 查询（receiptMode）支持 `brief/standard/detailed/diagnostic`。默认与显式 standard 完全保留原回执；brief 只压缩候选路径或重复画格显示字段，仍保留编号、状态、缺项及原查询入口。detailed 展开现有证据统计或单元身份；diagnostic 补充可证记录状态，不重新执行、渲染、扩大访问或声明人工验收。生产原始状态（不传 view）也支持同样四档，包括重开原工程后的 durable 查询。brief／diagnostic 保留原操作号、会话或重开原操作、原 Job／请求号、单元状态、已核／未知／待继续范围及已记录的变化事实，隐藏可能含私密路径的自由文本和素材／输出路径。原始细目仍可按 nextAction 查询；detailed 保留原始回执并统计已记录证据，diagnostic 另列核验状态，不重新派发操作或改变检查点。单元分页和两次比较仍使用各自现有入口，不混用 receiptMode；观察的图像预算与回执视图相互独立。

**对照两次返工（M51）**：先由剪辑师选两条同类任务的实际回执。在同一桌面会话和工程实例中传 `production.status` 的 `view:"feedback"`，当前任务用外层 `operationId`，早期任务传在 `compare:{operationId}`。报告列出实际单元、从提交到第一次收到已核实的副本／有音轨交付回执的时间（晚补查也会计入，不是产物实际生成时刻），以及仍可读的正式导出统计。单元 ID 只比较两次命名工作流的覆盖差异，不会推断质量或因果。没有相关结果时返回空值，不等于耗时为零；没有步骤记录、未完成或结果不明的任务不比较步骤差异。可选 `earlierNotes`、`currentNotes` 补人工时长、从提出要求算起的首看片时间和等待区间、外部往返及导演意见。并行等待按区间并集，费用明确估算或有记录，人工值不冒充应用实测。原速观感、外部成本、编码实质和安装版交付仍由真实使用核对。

## 角色兼容换源

`character.appearance.plan` / `character.appearance.apply` 使用角色库「兼容换源」的同一正式计划。以 `state.data.characters[].appearanceSlots` 的 `slot` 及 `state.data.imageAssets` 的图片 ID 组成 `choices: [{ slot, assetId }]`，传入 `session` 和 `characterId`。可附整图 `wholeAdjustment: { scale, offsetX, offsetY }`、明确的 `promote: true`。计划返回 `legacyFaces`（受影响的内置旧表情／口型）：应用时按每项 `sourceAssetId` 在 `legacyFaceChoices` 中指定项目图片 ID 或 `"default"`（暂用新默认外观），不影响表情／口型的轨道身份。计划还返回受影响的镜头、保留的私有外观和冻结来源数量，以及基线 `revision`；应用时以 `expectedRevision` 提交这个版本。应用核对项目内的图片原件，失败不写工程，成功换源进入一次撤销记录。不能将外部路径作为换源候选。可选 `scope`：`{ kind: "project" }`（默认）、`{ kind: "shot", shotId }` 或 `{ kind: "instance", shotId, layerId }`。整图可在 `wholeAdjustment.fit` 指定 `contain`、`native`、`height` 或 `width`。跨项目时先在运行中的桌面调用 `character.appearance.source` 并在原生文件夹窗口选择来源，再把返回的 `sourceToken` 与对应候选图片 ID 交给 plan/apply；预览不复制文件，正式确认才导入实际引用的素材。

`character.appearance.plan` / `character.appearance.apply` 接受 `rigAppearance: "whole"`（指定一张 `whole` 图片）以停用并保存骨骼分件表演，保留整体运动和对白。`rigAppearance: "restore"` 可用空 `choices` 恢复；也可在同次确认选用兼容分件图片。可选 `recoveryMapping: { parts, bones }` 按旧 ID → 新 ID 明确对应，仍须匹配已保存的几何和骨骼约束。候选 `performance` 分开报告暂存、恢复和冲突；未安全匹配的记录不会丢失。

使用 `rigDonorId` 和空 `choices` 可以借用另一角色的图片分件骨骼。项目内使用原角色 ID；跨工程先调用 `character.appearance.source`，在返回的 `roles` 中选择具有图片骨骼的角色并传入该次 `sourceToken`。原角色身份、对白和根运动不变；能核验基准的表演继承，其余记录暂存，不把向量蒙皮或 Graphic 骨骼当作图片骨骼处理。普通换源计划返回被保留出场的 `skippedLayers`。只补空关节可在 `scope.kind:"instance"` 下使用本项目 `rigDonorId` 和 `rigSupplement:{partIds:[],jointIds:[关节ID]}`；要求原画、其余骨骼身份及静止世界矩阵完全匹配，且仅在原链上插入指定空关节，不能与换图或隐藏部件混用。正式计划仍须确认，恢复原骨架走 `rigAppearance:"restore"`。

### Genesis 视觉图层

`visual.plan` 接收 `session` 与 `edit`，返回只读候选的 `token`、`revision` 与 `layerId`。编辑类型为
- 背景里的桌子可在视觉属性里框选源图局部，或用 `visual.plan` 的 `prop-cutout`：传 `shotId/backgroundLayerId/sourceVersion/crop`（文件 SHA-256 和原图像素边界）。`foreground` 选 `crop`（本地 PNG 矩形裁片）、`placeholder`（指定颜色）或 `imported`（工程里已导入的同尺寸图片）；`repair` 必须选 `clean-plate`（同尺寸清洁底图）或 `color-fill`（明确暂用补色，不是自动还原）。只接受不透明、未做动态变换或效果／遮罩处理的背景；保留给角色表情的图片不可回填。只有 `visual.apply` 才保存，取消预演不写；新裁片和补色使用独立的素材身份，同字节也不沿用别的素材许可。正式结果保留原图、背景原定位和所有现有动作／音轨。独立道具沿用普通图层动作和 `replace` 换人工成品，可用 `prop-placeholder` 按原框回退占位，不影响已写键。`prop-external-review` 仅核对 M30 当前文件版本对外记录、声明允许的 `bounds:{allowedCrop,currency,maxCostMinor,maxAttempts}` 与 `requested:{currency,costMinor,attempts}`；已有独立道具可用 `propLayerId` 查原范围。范围不足不产生提交凭证；满足也只返回外制不可用、未调用，不发送任何图像或工程。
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

For visual reads listed in `capabilities.cliImageOutput`, put `--image-dir <existing folder>` before the command. Inspect each returned `imagePath` and remove the generated subfolder when done. Unsupported formats retain Base64. Definition thumbnails do not prove stage rendering.

- 用 `layer.copy.plan/apply` 预览并提交复制、阵列或平铺。复制属性键用 `timeline.keys.retime.plan/apply` 的 copy，指定 targetTimeMs，可选兼容的 targetLayerId。默认保护现有键，覆盖前核对 plan.replacedKeys。混合平移用 `timeline.shift.plan/apply`，指定 dialogueIds、eventIds、layerMotionSpans 和 deltaMs。核对实际帧吸附、共享音频 split/include 及 skipped，剔除跳过项再提交。
- 原子 batch 共用一次版本检查。素材、角色创建与定义、实例、骨骼、图层键按 help 的子集组合。创建角色用 as 命名，后续定义编辑或建骨用 characterId 的 {ref: 别名}。独立 sequence 用真实 ID，逐项核对结果。
- `dialogue.schedule.plan/apply` 保留原编号，重名用 manualAudioAssetId 指定，静音用 null，确认延长镜头后再提交。查 dialogue-anchors 和 timeline-events 核对联动。共享样式用 subtitle.style.edit。
  - 先做录音校对可调用只读 `dialogue.alignment.inspect`，传原工程的 `shotId`、已有 `recordingAssetId`、录音第 0 ms 对应的 `recordingEpisodeStartMs`、`lines:[{ordinal,text}]`。 `timing` 可为 `{kind:"time-table",cues:[{text,startMs,endMs}]}`（以原录音为轴）、`{kind:"srt",text}` 或 `{kind:"manual"}`。回执标记重复、叠话、跨镜、漏句及源区间；`chronologicalCandidateIndex` 是有效时间标记按录音时间排序后的序号，不是 SRT 源块号，校对以原录音起止为准；即便文字唯一也只是候选，需试听，未执行音频识别，不猜说话人。没有时间表时只返回可手工试听的源范围。可将已在本机另行生成的转写通过 `{kind:"local-asr-result",engine:"sherpa-onnx"|"whisper.cpp",version,sourceSha256,sourceDurationMs,cues}` 送入相同校对。Main 核对当前工程实例、版本及实际录音字节；引擎身份/转写仅为调用者提供的未验证文本，不能当识别证明、不猜说话人。对调用者另行完成的小窗对齐，可用 `{kind:"local-alignment-result",engine:"sherpa-onnx",version,sourceSha256,sourceDurationMs,window:{startMs,endMs},cues}`，window 使用原录音绝对毫秒，cues 使用小窗内相对毫秒；窗口须完整落在目标镜头录音范围，超出窗口的标记不作截断或补词，没出现的句子只标记 window-unresolved。仍仅为调用者供给的未验证候选（aligned:false），Main 复用原真实录音字节核验；不推断说话人、识别或自动修改已确认对白。当前未集成已核准强制对齐运行时及模型。`{kind:"local-asr"}` 可通过发行构建时核准、放入安装资源 local-asr 的 sherpa-onnx Windows CPU Zipformer CTC 运行时处理目标镜头内最多 30 秒的原录音 WAV；仅允许 Main 固定参数、实际 SHA-256 匹配录音及隔离临时文件，输出实际识别文字及原录音轴词元起点（不推测结束时间、不自动归人及排程）。发行缺少完整核准资源、非 WAV、超限或执行失败时明示状态并退回手工，不联网；可信 SRT 与时间表仍直接旁路。本仓库不含核准运行时及权重，Windows 实机识别、资源成本及准确率待验。编辑确认说话人和校准起止后，可明确选择已保存剧本的单句校对路径：在同一 `dialogue.alignment.inspect` 请求增加 `scriptSourceId` 与每行 `dialogueId`，仅当原稿/现行对白身份一致、完整唯一精确文本时间候选、未手修/未绑定/未确认/未锁定且无既有校对决定时返回 `recordingReviewCandidate`（确切镜头/录音 SHA/整集锚点/对白 ID/原音范围，speaker 仍为 unknown，未改变工程）。已绑定的 SRT/时间表路径也由 Main 实际文件校验；其他语词、重复、缺失、重叠、跨镜或无明确完备时间的结果不生成待采纳单句。本地识别仅有词元起点时仍不推测终点。GUI“按实录逐句校对”使用现有 Main 录音读取字节校验后才提取对应精确 SRT 时间候选，但仍须人工确认说话人、语义、试听及原音范围；Agent 把同一行通过既有 `dialogue.recording-review / decide` 核对并显式接受，接受时再次校验实际音频 SHA 且凭确切 auditionKey 执行正式录音绑定、History、保存重开及撤回。精确文本无需改写原文，既有合法改编审查规则不变。观察和候选均不更改工程、历史或已有对白。
  - `dialogue.script-line.plan / apply` 在单次明确的剧本来源与正式对白之间只改文字。传 `sourceId / shotId / dialogueId / text` 和当前会话修订；计划只读原稿、当前稿、实际字幕时段、录音、口型、对白间隔及已关联表演。重名或手修仍需明确选择该对白。采纳另传计划中的 `currentText` 为 `expectedCurrentText`，保留原剧本、录音、时序和动作，不自动换录音或调整口型。
  - `dialogue.script-line.voice.plan / preview / apply` 承接单句改稿影响。另传新录音 `assetId`（可选 `sourceStartMs / sourceEndMs`、`reservedTailSilenceMs`、`lockedDialogueIds`、`manualPerformancePolicy: keep-in-place | follow-dialogue`），计划比较保留、调整与借镜尾三种时段方案、逐项列出锁定对白/镜尾保护留白/手调口型与表情冲突及镜尾差额，不截断录音；仅在显式选择 `borrow-tail` 且无保护冲突、镜尾余量足够时，按限定对白轨道插空并恢复原镜长，顺延后续对白、绑定录音及随句字幕，手调口型与表情按 `manualPerformancePolicy` 保留原位或授权随句移动一次。试听及采纳明确 `mode: keep / adjust / borrow-tail`、`subtitleOpening: keep / onset`、`expectedCurrentText` 和同一工程修订，经过 Main 校验录音内容；分件口型沿用正式录音分析，原手调及心声/旁白保留。只采纳一次正式事务。原录音素材不删除。
  - `dialogue.recording-review` 是实录与当前已保存剧本基线的只读复核（不是改稿前的历史原文）。传 `scriptSourceId`、原工程 `shotId`、`recordingAssetId` 及录音零点 `recordingEpisodeStartMs`。各 `rows` 传 `rowId` 和已保存的 `dialogueId`；没有对白 ID 的实录标为加句，点名 ID 但没有 `heard` 标为漏句。 `heard` 填编辑听写的 `text / sourceStartMs / sourceEndMs / speaker`（`unknown/narrator/character`；角色需 `characterId`），可附明确的 `judgment:{meaning,basis}`，不由系统推断语义或说话人。剧本文字差异、角色核对和人工含义判断分别显示。忠实模式、显式必留、已确认或手修项保护保存稿；其余只有证据明确时才可进入导演人工采纳复核。这一步不采纳、不绑定录音，也不改字幕、口型或原作证据。
  - 原工程顺序下的绝对排轴：所有行都传 `episodeRange:{startMs,endMs}`；命令的 `startMs` 改填目标镜头的绝对起点。例如第二镜从 9125 ms 开始，9125–9625 ms 对应镜头内 0–500 ms。不根据帧号推算起点或挪动后续镜头。每次只提交一个镜头；跨镜句、活动剪辑序列、间隔/语速和自动延长暂不适用。若确为抢话，明确传 `overlap:true`。
  - 绝对排轴可在点名行附 `presentation`：`autoSpeechDisabled:true` 保留心声身份、配音和字幕，仅关闭该句自动口型／头部；显式 `false` 恢复普通对白。 `voiceVolume` 只调该行绑定的录音（0–2，主句可保留 1，附和可独立降低），`subtitlePosition`（`top/center/bottom`）只覆盖该行字幕位置。不同角色的错峰抢话使用各自区间和实例；画外角色传 `speakerLayerId:null`，保留角色声音但不驱动画内实例。画内听者的表情依然由原生表演单独编排，不自动猜测。
  - 可按编号匹配分句录音，或给每句传精确的 `manualAudioAssetId / sourceStartMs / sourceEndMs`，从同一原声取相应区间。字幕起止和录音区间分别回执；实际录音尾短 1 ms 且仍有可用声音时，回执 `sourceTailTrimmedMs:1`，只播到实际尾部。更大差异、源区间长于台词、目标身份异常等先校对，不按同名台词猜配。合成样例不等于第 10 集原片已验。
  - 只给已有估时对白补录：`recordingFit:"existing-gaps"`、`startMs:0`，逐行给已有 `existingDialogueId` 与 `manualAudioAssetId`，沿用原文字及说话人；角色须精确给出 `characterId`、说话人实例 `speakerLayerId`，已明确画外的句子传 null；可指定录音源区间。先计划，看每句调整前后及可能影响的口型、反应锚点、切镜。只在现有空隙内更新句尾，其他句仍保持原估时。若有锁定、手修、已有录音或切镜冲突，保留原版，缩小到计划中的可用句再提交。重复提交同一已录区间不会叠声。
- 只借多人配方中的已标记节奏：`recipe.ensemble.rhythm.plan/apply` 与「按本镜对白只借节奏」共用同一计划。指定本镜已有对白 `targetDialogueId`、原选段长度 `sourceDurationMs`、配方 `recipeId`、明确选中的 `markerIds`，可用 `lockedIntervals:[{fromMarkerId,toMarkerId}]` 保留相邻已选同步点的原帧间距。其他间隔分配到新对白的可用帧；锁定冲突先返回结果，可重新预览不锁间距的版本，不自动采纳。`apply` 只生成原生可独立编辑的时间标记，不复制原声、动作、造型或机位，不做换角求解或生成带声对照成片。同名同时间的其他标记或已手工改动的采纳标记不会被覆盖。 若镜头剩余原生标记位置不足，预览会显示需新增和剩余的位置数量，采纳不写入半组标记；确切的既有标记不额外占位置。
- 查 assembly、vector-skins 后用 character.definition.edit 管理共享分件、绑定、蒙皮、talking 和 subtitle.preference。单实例用 character.part.instance.edit。asset.replacement.plan 区分 character-part、instance-part 和单独占用音轨的 dialogue-voice，嘴型集合图片按 mouth-pose 的 characterId 和 poseId 单独替换。
- 查 part-motion、face-motion、bone-motion 后写相应角色键。motion.template.plan/apply 处理表情与动作模板，motion.mapping.plan/apply 要核对缺件和映射。要借用一段动作，传 `sourceRange:{startMs,endMs}`（动作源帧对应的毫秒，非镜头时间），目标从 `startMs` 放置此窗。停步等私有动作副本须显式给出 `sourceOccurrence:{shotId,layerId,eventId}`，与源角色、动作和当前出场身份一致；不会重新绑定、改写或共享原副本。选择确切出场时，省略范围沿用该出场实际有效源窗和停步留姿时长；另选源范围不可超出实际出场，暂不猜测变速、倒放、运动方向反转、循环或复杂混合。仅选共享动作定义时，省略范围仍为原有完整动作。计划中的 `sourcePivotRecalibrations` 明列不能自动迁移的手调源支点以及本次目标偏移；核对目标鞋底、袖口等支点后，采纳时传 `confirmRecalibratedPivot:true`。action.edit 管理捕获与放置，action.save/remove 管理定义。分件动作的 place 可提供 0–1 的 weight 和 blend（priority、blendMode、referenceTimeMs、mask）；同级先覆盖后附加。mask 可按骨骼、部件及属性限制，includeBoneDescendants: false 时按列出的骨骼精确选择。mask 或 referenceTimeMs 传 null 恢复默认。整图动作仍不能重叠。用 query layer-visual 指定镜头时刻，通过 actionChannels 查看每个通道的实际贡献。先查 action-source 再用 action.source.edit 按源时间改实例副本。 mapping.set 可设倒放（reverse）、有限循环次数（loopCount，null 恢复不限）及结束后保持末姿或交回底层（sourceEndBehavior）。倒放不改变方向镜像参数。
- `fla.batch` 每次至多四项，先检查、选目标、预览再导入。按标准错误中的任务 ID 取消或查状态，结果未知先核实。图片批量用 library.preview 和 asset.import。
- 跨工程 character-action 用 actionTarget 指定 characterId 和 partMap，逐一匹配独立身体部件，烘焙动画用空映射。核对 resource.preview 的 actionPlans 和问题，再读 resource.apply 的 importedActions 与 continuation。私有副本留在原图层。
- 矢量蒙皮定义查 character 的 vector-skins，镜头实例查 `vector-skin-status`，传 shotId、layerId 和帧格上的 timeMs，核对 requiresAnimationClip、status.deformed 和 fallback。
- 私有动作源键可指定一个 partId 或 boneId，按需带 loopIndex（从 0 起算）；key.copy 的 fromSourceTimeMs 和目标 sourceTimeMs 都是动作源时间，已有键默认保留。action.edit 的 blend 可独立设置 fadeInMs / fadeOutMs 及对应 fadeInCurve / fadeOutCurve（interpolation，可选 curve）。淡入淡出共同限制设定的 weight；移动动作段保留这些设置。
- 整镜换演员先用 `query character-swap` 读取已匹配、缺失及歧义的骨骼和部件；`c02.skin` 的 replace-character 可带 `targetOverrides.partMap` 和 `targetOverrides.boneMap`（源 ID → 目标 ID，null 先保留不迁移）。两类手工配对独立保存。可安全重定位的通用动作保持可编辑；未能原样迁移的内容留在该图层的待恢复记录中。
- 身体姿势先用 `character.body-pose.plan` 预览目标，再 apply。可限制源 partIds / boneIds，指定对应目标、左右镜像，或用 private-source 和当前 eventId / expectedActionId 写入私有动作。desktop 的 `character.body-pose.action` 可把已保存姿势或原生选区另存为动作；只有显式 bake 才逐帧采样混合结果，原镜头不改。另存区间记录源工程/镜头/实例和原帧范围。逐帧方式可选 `compact` 压缩共线键，用 `retainedSourceTimesMs` 保留阶段或人工定位的镜内时刻；省略 `compact` 保持原先逐帧行为。已获准导入的参考可随动作关联：`reference` 接受 `{kind:"video",assetId,startMs}`，或 `{kind:"stills",assetIds,fps,startMs}`；动作保留可编辑键和当次素材指纹。参考只提供原帧对应，不自动推断身体动作。

- `asset.image.read` 可按 `sampleIndex` 读指定解码原帧（包括重复时间戳），或用 `sourceTimeMs` 读从第一呈现帧算起的实际时刻，两者不可同时传入。对已导入的 MP4、MOV、WebM、GIF 返回原帧号、呈现时基和时长证据。图片序列可传 `imageSequence: {assetIds,fps}`，`assetId` 需为首张图片的编号，按所给顺序及帧率查阅，不能混入非图像素材。超出有效区间不钳位到末帧。视频可用 `asset.import` 的 `referenceRange: {startMs,endMs}` 从较长原片单独选择半开区间。区间内 `sampleIndex` 为此选段中的解码顺序，源文件定位用呈现时间戳及时基；底层可为帧间预测读取前后必要数据，不会返回区间外的画面。选段仍受现有上限。
- 运动预设先用 `motion-preset.plan` 核对目标图层的实际键、结束与还原时间，冲突时改选空闲时段，同修订调用 motion-preset.apply。
- 用 layer-tracks 和 track-keys 取得镜头内分件、骨骼或节点的精确地址。`layer.keyframe` 的 easing 可传 trackTarget 编辑该属性的后续贝塞尔曲线或预设，省略时针对图层根。
- 独立音乐和音效用 `audio.edit` 的 rename、reset-trim。audio.batch.plan/apply 支持分项 rename、move，检查 clampedCount 后再决定是否允许截限。
- 查 assembly 后用 character.definition.edit 调整 default.transform、复合角色的 body.placement 和 head.set（null 解除），绑定头部后用 head.intensity。单换头图选 character-head，保留枢轴。

### 本地角色资源库

`resource.library` 使用当前会话及修订、明确的绝对本地 `libraryDirectory` 和 `operation`。 `browse` 可按搜索词、分类、标签及收藏筛选；`publish` 指定已保存工程中的 `characterId`、分类及标签，返回稳定条目和新版本；`edit` 可改名称、类别、标签和收藏。 `select` 用条目 ID 和可选的版本 ID 返回普通导入来源令牌，继续使用 `resource.preview` 和 `resource.apply`。导入保留来源版本并复制本地依赖，不依赖库目录持续存在。桌面从素材库导入菜单选择目录、发布和预览；改名或移动后重新选择目录即可访问相同版本。
- 对已保存的角色，`publish` 可传 `pendingReview:true`，把当前角色作为待认可的原生版本写到已授权本地库；不会替换开着或已保存的旧项目。另发 `operation:{kind:"decide-version",entryId,versionId,decision:"approved"|"rejected"}`（或点版本面板按钮），才决定待认可版本。未通过版本不可导入/同步。待认可包会封存角色结构和实际依赖摘要；同 ID 内容或文件变化后，旧认可不能使它通过。新导入未指定版本时取最新可用版本，仍可显式选兼容旧版。认可了的试装不会在打开旧作时触发自动跟随；普通发布和原有跟随、冻结、独立行为保留。此入口只打包原路径可发布的已保存角色，不把排练临时工程、无权转交的资料或单个未保存试装混进去；不会改变已保存的系列模板、旧集或批次冻结输入。独立建集默认省略 `resourceMode`（GUI「默认选角」）时，仅模板默认且原本跟随的演员槽位采用新认可试装版，其他资源及本集安装方式保持冻结；显式 `follow` 仍跟随，显式槽位、`frozen` 或 `independent` 均保持原版。批次继续要求明确资源方式，冻结计划不重选演员。找不到可信库时明确要求选择冻结版本。
- 保存补件试装后，用 `operation:{kind:"trial-preview",characterId,selection:{shotId,layerId,partIds,hidePartIds:[],frameMs}}` 核对选件、关节依赖、具体帧手势和上一可用版差异。选件须包含其新增父级部件；仅发布兼容原注册空间的栅格画稿，不导出镜头私有动作或未选部件。再以 `publish` + `pendingReview:true` + `trial:{selection,expectedDigest}` 发布，摘要必须取自该次预览。保存工程、前版或选择变化需重新预览。同样入口见素材库发布角色面板。
- 对较新的已认可角色版本，`resource.library` 的 `operation:{kind:"sync",characterId,versionId,impactScope:{kind:"episode"}}` **只读**检查当前集里的原生角色实例，另支持 `{kind:"shot",shotId}`、`{kind:"instance",shotId,layerId}` 、`{kind:"selected-shots",shotIds}` 和 `{kind:"series"}`。系列范围只检查本机已登记、同系列的已保存工程，报告未登记/不可读范围；除当前工程外均只读。不返回共享定义同步凭证，不改选中镜头或其他集。范围过大时明确返回错误，请缩小到单镜或实例；不会静默省略结果。结果 `sync.occurrenceImpact.rows` 区分保留本地、结构／注册差异、缺本地画稿及可试演部件；没有可靠映射不按名字配对；逐部件核对原始注册、静态调整、骨骼链和握点。待认可角色发布时仅记录已核验的当前图稿版本的来源限制，不转移允许声明；认可版的已知使用/改编限制以及本工程限制均阻止旧镜换稿，不能用内容相同但许可未知的本地图绕过。可试演行给出已在工程中的原版／新版图片 ID；将这对 ID 与同一 `shotId`、`layerId`、`localPartId` 传给现有 `shot.artwork-return` 的显式 `targets`，按原画／新画稿比较、并在有回执时局部撤回。位图注册相同不代表实际画面握点通过，确认前仍须查看原片；没有跨工程自动升级或整批写入。 对明确版本、一个 `instance` 及来源部件附 `proposalPartId`，可要求 Main 复核原版／认可版和工程内的确切图片，并验证原生试算只改该实例的该位图部件。仅返回 `verifiedArtworkProposal.status:"verified-read-only"` 和绑定工程版本的依据，不建排练、不授权采纳或重放，不写工程；采纳仍须经正式排练及确认。素材库旧镜影响清单的「核对画稿」按此证明重新读取两张本地原始位图，左右对照不代表镜头合成画面，也不会建立采纳。需要看合成效果时，可明确选择「查看旧镜原版」或「试看旧镜换稿」，再次核对认可来源后，在既有播放器打开指定单镜并暂停；两张选定画稿使用已核对的原始字节，其他参与素材来自当前工程。更换工程或修订后不继续使用该预览。试看不写工程、不建候选采纳或撤回记录。试看新画稿后可点击「采用此镜此部件」，先复核同一 `verifiedArtworkProposal`，用同一正式排练 `start`／`confirm` 只提交其原画/新画和目标实例部件；Agent 也沿用这条命令链并在确认前重新获取同一证明。采纳生成导演回执，保存重开后从排练工作台采纳记录或 `director.review reverse` 预览并撤回；后来手修的其他部件保留，手势本身变化视为冲突。
- 联查可用工作台本地库的「联查素材与实际使用」，或 `resource.library` 的 `operation:{kind:"muse-search",search:{kind:"start",basis,filters}}`。选择已导入的截图及原图圈选、当前镜头内角色的起止片段，以及明确选中的已认可旧作区段；`filters` 分别给 `include/exclude/order`（`text/appearance/rhythm`）。沿用选择时给 `{kind:"continue",searchId,filters}`。搜索仅在当前工程修订和已选库目录有效；可加 `basis.looseFiles:true` 复用所选目录的 `library.search`。粗略外观分数来自已读实际图像的色布局（或同一已核对文件版本）；节拍分数来自正式使用区间中非推测落脚点的间距。两者不用于推断人物、姿势或覆盖用户标签，不能比对时仍保留文字与原定位；同秒拍摄与同色服装不合并。旧作只收已绑定且仍处于许可范围的精确 `shotId/layerId/eventId/startMs/endMs`；已撤回、排除或换版不读。可跳转当前工程或明确核对旧作获准帧，不自动发布、导入或发送任何文件。
- 回看旧作原帧用 `operation:{kind:"muse-open-history",searchId,rowKey,frameMs}`。`rowKey` 取最近一次联查返回的 `rows[].key`，`frameMs` 须落在该行的 `[startMs,endMs)` 区间。仅可查阅表演时，`locator.canOpenFrame` 为 `false`，保留文字和勾选。原帧暂不可用返回 `UNAVAILABLE`，旧定位失效返回 `REVISION_CONFLICT`。来源换版并重新认可后须重新联查，再用新行回看。
- 使用本地库里的部件、动作或互动原帧时，给同一个 `resource.library` 工程修订与库目录，提交 `operation:{kind:"muse-open-library-use",searchId,rowKey,useIndex}`；`rowKey` 是刚返回的该条 `rows[].key`，`useIndex` 是从 0 开始的该条 `locator.uses` 下标。正式帧观察会再次核对库版本及实际画面位置；搜索过期或版本失效时应先重新联查。结果是只读 `museFrame` PNG 数据，不打开外部窗口，不接受任意路径或帧号；超过自动化回传上限时请在本地资源库面板查看。

## C02 创作批次与局部作者数据

- `c02.shared-scene` 的 `link` 可传 `memberMapping`（共享成员 ID → 当前镜头图层 ID）。已匹配层保留现有身份及与共享定义不同的属性组，不重复创建图层；相机精修不自动变成继承。
- `c02.batch` 的 `group-transform` 传明确的镜头和变换选区，`key-values` 区分 SHOT 与 SOURCE 键地址。成功的整体变换、适用属性和预设可用 `repeat.last` 在新选区重复，净零不记录。
- `c02.timeline` 的 `stretch`、`fill-pattern`、`create-loop`、`expand-loop` 分别处理指定范围、可编辑副本、规则循环和显式展开；使用当前会话和修订。缩短镜头只输出当前范围，保留区仍可恢复，主动删掉的可见段不复活。
- `c02.controller` 的 `upsert-definition` 和 `c02.skin` 的 `upsert` 使用正式定义与 ID；实例参数、换肤和局部 Bake 继续沿用已有操作。仅由 Bake 写入的轨记录驱动来源，原全域手工轨优先权不变。
- 跨镜头图层换源用 `c02.batch.plan` 预览 replace-layer-source，图片、视频、动画（含 Graphic）按同类目标替换。核对依赖、源范围、覆盖变化和 skipped，再用 c02.batch 提交。也支持批量变换、属性和 SHOT/SOURCE 键值。

### Editable native SVG exchange

`graphic.native.svg.inspect` previews an SVG string and reports the editable count, viewport, and unsupported elements without changing the Project. `graphic.native.svg.import` commits the compatible objects as one new native Graphic. `graphic.native.draw` with `geometryOnly: true` moves their path points without replacing the existing fill or stroke. `graphic.native.svg.export` returns the supported editable paths from the selected author frame as an SVG string plus warnings. These commands use the current Project/session/revision, and never need a source path.

The native drawing panel supports the same operations. The editable subset includes common basic shapes, Bézier paths (elliptical arcs become cubic curves), groups with affine transforms, and solid fills and simple solid strokes. Scripts, external references, CSS classes/stylesheets, gradients, images, masks, filters, and dashed strokes are not loaded as editable geometry. Unsupported objects are listed separately; flatten them to a separate image if the original appearance must be retained. Never replace the original file with a partial export without reviewing those warnings.

`graphic.native.trace.plan` compares an existing Project bitmap by `assetId`, returning the estimated outline count, output colors, and skipped regions. Tune `settings` with `colors` (1–12), `precision` (0–1), and `smoothing` (0–1). `graphic.native.trace.apply` with the same settings and current revision confirms an editable vector Graphic without modifying or deleting the bitmap. Use `graphic.native.attach` to assemble the resulting Graphic into an adaptive-parts character. The GUI's 位图描摹 panel can compare two previews before confirming.

For Shape Tween work, query `graphic-shape-state` with an optional `tweenId` and `sampleTimeMs` (Graphic-local). This reports endpoint anchors, invalidated hint IDs, the trajectory, and bounded samples of the actual interpolated contours. `graphic.shape.edit` supports `tween.hint.move` by stable hint ID and `tween.update` with a `trajectory` of two offsets from the straight Bézier controls (or `null` to reset). The edit-only guides and neighboring authored-frame ghosts are not output artwork.

Pin Warp queries expose stable `handles` and a `topologyVersion`. Use `warp.pin` with `pinId` at the target pose time, or the current `pinIndex` with its matching topology version. `warp.pin.add` takes a source-local `rest` position. `warp.pin.remove` retires the visible point, retaining any existing influence as a background support so earlier poses do not drift. Density changes resample the same deformation field. A native Graphic remains editable; its layer canvas is textured into the warp only while painting.

Use `character.vector-skin.create` to bind an editable vector Part to two to eight Bones. Read `vector-skin-anchors` for source-space anchor positions and effective weights. `character.vector-skin.paint` applies one bounded stroke of sampled points with `radius`, `strength` and a mode (`add`, `subtract`, `unbound`, or `local-rebind`). Add/subtract take a bound `boneId`. A local rebind leaves manual weights outside that stroke untouched; new bindings retain at most four normalized influences per point and old two-Bone bindings retain their existing evaluation.

Set `layer.visual.edit` with `edit.kind: "motion.controllers"` for non-destructive shot-local path, contact, squash and spring controllers on one Layer. Each has its own ID, start/end time, strength and enabled state. Path points are relative local offsets; the contact anchor is an absolute point in the Layer's current parent space. Contact wins over other root offsets while active. The finite rebound is sampled by absolute time, and squash/stretch changes the painted surface around its pivot after the existing IK/end-effector pass. Query `layer-visual` at the target time to compare the active IDs and contact owner. Disabling them leaves the original animation and constraint records untouched.

`layer.visual.edit` with `motion.bake` samples only selected `proceduralIds` and optional `characterControllerIds` inside the requested range. The baked keys take over their own signals inside that range; original controllers are retained. Use `motion.bake.key` to modify an exact baked sample or `motion.bake.restore` to let the source drive that region again. 普通独立图片层的闭合重复路径沿用 motion.controllers 的 path 控制器，选填 repeat:{periodFrames:10,phaseFrames:0}（2–240 帧，错峰小于周期，起止为正式帧网格，p0=p3）。实时求值回执给出重复索引及周期相位；只生成所选周期的本地烘焙键，用原 motion.bake 重新生成相同区间，不无限铺键。已有关联接触、父级、效果、共享镜头或复杂演法不采纳此模式；原手修根键保留。 Use `composition.performance.copy` to create a portable editable composition from selected layers and audio in a chosen time window. It preserves the underlying author clock and does not replace the original shot. Publish its returned composition ID through the existing local-library composition workflow.

Use `recipe.ensemble.save` for a reusable role-slot recipe and `recipe.ensemble.preview` / `recipe.ensemble.apply` for a run with `slotBindings`, `startMs`, tempo, strength and spacing. The preview reports which slot and step could not bind and leaves the current shot unchanged. The apply writes ordinary editable events, dialogue, props, effects and camera keys in one operation. Shared markers own the generated timing links, and swapping one actor does not rewrite another actor's existing timeline.

`recipe.ensemble.extract.plan` previews a selected cast and time window without mutating the source. `recipe.ensemble.extract.apply` saves the resulting named-role recipe and lists audio/visual assets it needs. Publish the returned `recipeId` through `library.publish` as `action-recipe`. Reuse the same publication request ID for retries. The imported recipe retains its material dependencies and sync beats, so the next production can bind a different cast and edit the generated tracks independently. With explicit `kinds`, choose `pose` to capture the body pose at the first selected frame (matching Part/Bone identities are required, without source artwork), `pause` to treat the director-marked selection duration as actor timing via the existing scoped Spacer (not automated hold recognition), or `camera` to capture editable manual camera keys independently of actor bindings. Hybrid/automatic camera authority and incompatible pose targets are reported rather than replaced. For a single actor, explicitly choose `action`, `expression`, `pose` or `pause`; `sound` uses only selected `audioClipIds` and can be reapplied without fabricating an actor binding (dialogue audio without its dialogue recipe is reported as unsupported). The optional independent `camera` keys can be combined with these categories. The new types are opt-in to preserve old extraction defaults. Continue using the exact `receipt.remaining.continuation` with the same source selection; earlier saved pages remain independent recipes. Camera keys are scaled to the target stage dimensions, and no source dialogue/audio or actor art is copied by pose, pause or camera alone.

Long selections keep the native 48-step recipe cap. Read `receipt.remaining.continuation` and pass it unchanged to plan or save the next page with the same selection. A continuation rejects source edits or a skipped step boundary. Changing a selected native action, expression, or its referenced artwork also invalidates older continuations, even when the displayed name is unchanged. Use `receipt.pageStartMs` to place each page relative to the same source timeline, and `receipt.provenance` to distinguish events at the same time. Saving a page imports only the dependencies in that page, never modifies source-shot tracks, and does not claim the remaining pages or omitted items are complete. `kinds` optionally selects portable steps; an explicitly selected sound must also identify its `audioClipIds`. For voiced dialogue, explicitly select both `dialogue` and `sound` and the relevant dialogue clip. A muted or nonrepresentable volume/clip coverage/grid/duration leaves the line text and an omission reason, not an invented soundtrack. Untouched legacy defaults still include associated sound. Independent camera keys and unsupported native events are located in the omission receipt, not approximated by a generic camera preset. Read the next bounded omission page by passing `receipt.omissionsPage.continuation` as `omissionContinuation` to the same extraction input. Omission and recipe-step continuations are independent and both reject a changed source. A timing gap can remain between supported events; a standalone pause or pose is not synthesized.

For a multi-person video reference, both extraction commands accept optional `reference`: a project-owned video `assetId` with `expectedSha256`, inclusive `firstFrame` and `lastFrame`, per selected layer `subjects:[{layerId,region,regionFrame,marks}]`, and `handoffFrames`. Regions and points use normalized image coordinates; `regionFrame` identifies the actual frame on which the region was drawn. Each manual mark is `{kind:"point",frame,point:{x,y}}`, `{kind:"occluded",frame}`, or `{kind:"missing",frame}`. A handoff needs explicit marking of both actors and the prop at the same original frame. Setting `primaryLayerId` keeps only that actor's authored acting steps. Applying that recipe keeps the other actor's paired known points on editable control tracks without requiring or modifying another actor. Missing/occluded samples and target-time collisions do not invent positions; the recipe retains the original video frame indices and clock even when its source video is not present in the target project. This is manual multi-person reference annotation, not automatic identity tracking or reconstruction. The video itself is not included in the published recipe.

`script.style.list` lists the built-in and locally saved directing profiles; `script.style.save` stores a custom profile. Pass `direction: { styleId, beats }` to `script.plan` for a voiced rehearsal of the same script under a different style. Beat entries refer to a 1-based line ordinal and can set emotion, conflict, turn, pause or punchline. Set `previewCandidate: true` to open the actual candidate on the desktop stage without committing. Compare camera timings and continuity warnings in the receipt, then confirm the chosen plan with `script.apply`. Saved shots and the script source retain the selected directing profile; ordinary scripts remain unchanged when no direction is specified.

### 局部导演排练与交接

- `script.plan` 的 `direction.intent` 接收叙事重点 `focus`、`mood`、`rhythm`、可选镜头块和对白序号、角色规则 `roles` 以及 `preserve` / `simplify`。角色规则按正式名称或 ID 绑定；`accent` 加强反应，`lean` 限制探身幅度，`retain` 不改该演员。它是本地规则，不调用生成模型。
- 六人同场可按句传 `direction.intent.exchanges`：每项用全剧对白 `ordinal`，选 `listener:{actor,delayMs?,amount?}`、可选 `observers:[{actor,delayMs?,amount?}]` 和 `still:[actor]`；角色必须唯一，优先使用实际图层 ID。只在已排轴句尾给显式听者或旁观者添加原生反应／归位事件；不为背景角色新增动作。`still` 保护该句对白的半开时段，连之前一句延迟到此的反应和归位也不会加入；不调整已排原声、站位和机位。角色锁定、已手修、保留规则或时段装不下时保留原表演并提示。在剧本预览中排除任一半的反应或归位会一起取消该演员的这次脉冲；原生图层与成稿事件仍可按人精修；不把计划当作原片口型、视线与遮挡验收。
- 原有导演风格继续决定节奏和表演；只改新镜头机位时，`direction.cameraChoices` 可传 `episode`、`shots:[{block,mode}]` 及本次临时 `current:{block,mode}`。后者覆盖镜头及本集选择；`keep-native` 不生成导演机位，`style` 沿用风格且不覆盖已有相机关键帧。每个候选的 `cameraDecision` 说明来源和是否生成过机位。取消临时选择后重新预览即可，选中镜头会保存本次回执，但临时选择不进入后续剧本默认。现有系列模板有显式导演槽时，分集脚本输入可加 `episodeCamera`，只覆盖本集机位，不替换绑定风格或自动采纳建议。
- 同时指定两种 `styleId` / `alternateStyleId` 并设 `keepTake: true`。`directorPreview: {variant:"alternate", sampleTimesMs:[300,1100]}` 在桌面的正式试播界面播放候选画面与绑定的录音，且返回求值姿态、关键帧、声音时间和缺项。只看备选不会改变确认指向；确定要用备选时再用 `choose:true` 取得明确指向它的新 token，然后用 `script.apply` 确认同一 token 和 revision。未保存候选不会交给正式出片。
- 已生成的作品用 `update.scope` 圈定 `shotIds`、`layerIds`、`dialogueIds`、`properties` 和 `window:{startMs,endMs}`。重复请求使用同一 `operationId`，丢失回执可用 `script.rework.list` 核对。先用 `script.rework.withdraw.preview` 查可撤回项，再以当前 revision 确认 `script.rework.withdraw`。定稿、锁定及更新后的手工冲突保留。

### 动态分镜

`storyboard` 接受 `action.kind` 为 `inspect`、`edit`、`play`、`duration`。分镜文字、意图、草图、参考和角色／动作计划保存在原镜头；对白与声音继续用正式轨道。草稿的草图只替换连续试播里的背景，不覆盖正式画面。选为 `formal` 保留笔记和镜头（包括有效对白锚点）。排序、复制沿用 `shot.edit`。批量时长先传 `commit:false` 观察越界事件与受保护的对白，再以同一 revision 传 `commit:true`；缩短后延长可恢复移出范围的事件。

### 作品剪辑引用

`editorial.sequence` 可保存和选择多条作品序列，一个源镜头可以出现多次。每次引用都有独立 ID、源入点、出点和可选演法。用 `action.kind:"occurrences"` 替换有序引用时，标记按各自的引用和源时刻重新定位。用 `locate` 返回作品时间对应的引用 ID、源镜头及局部时间，`jump:true` 可定位原镜头。删除源镜头前用 `references` 查引用并使用 `rebind` 改绑。选择原镜头顺序时不改变素材或序列。正式交付范围可用 `{kind:"sequence",sequenceId,selectedRange:true}`，其中 `selectedRange` 省略时输出全序列。

同一源镜头多次出场但仅本次要换不同边距的画稿时，在「镜头管理 → 作品序列」的目标出场点击「为此出场独立复制（用于新画稿校准）」，或调用 `editorial.sequence / separate-artwork-occurrence`，传当前 `expectedRevision`、`sequenceId`、`occurrenceId`。返回新的 `shotId`，只改绑指定出场；其余出场、源镜和时间保留。然后对新镜头使用正式画稿返修影响、预览、确认。原镜和新镜均保留本镜内部接触回执；跨镜接触、门把手握持回执、共享场景、独立演法或无法无损复制的编辑绑定会拒绝，不能以源镜直接换源代替。出场分离和换画稿是两次可独立撤销的编辑。

`editorial.sequence / pickup.inspect` 只读检查一个原速直切的漏接衔接。传当前 `expectedRevision`，以及 `input:{sequenceId,outgoingOccurrenceId,incomingOccurrenceId,sourceId,outcomeLabel,outgoingPropId,incomingPropId,landingFrame,ground:{layerId,markId},incomingHand:{actorLayerId,handBoneId,gripMarkId}}`。两镜须是用户指定的同一登记素材实例，不按同名匹配；不读取或复核文件字节。左镜须有绑定本镜的原文漏接结果、两个从地线上方接近且无人持有的先行原生姿态，以及落到命名地线中点的姿态；右镜仅检查该次出镜首个正式输出采样的同深度持有。切点采样属于后一镜；只有在前镜最后一个正式输出采样及其之前看到抬起，才可证明前镜已拾取。选段、变速、反放或重叠转场继续返回待比较。若左镜已拍捡起，可加 `outgoingHand`（同样三个精确 ID）核对已有挂接及首末拾取样本，避免重复补拍；这不是连续握持或逐像素验收。结果区分 `missing-pickup`、`already-authored` 和 `candidate-only`，原文结果与原生姿态证据分列；不自动造捡起、走位、情绪等动画，不更动镜头、声音、切点或历史。 若已有前镜走位及手势但尚未绑定持有，可另发 `pickup.compare`：沿用以上 `input`、必须填明确的 `outgoingHand` 和落地之后的 `pickupFrame`，传当前 `expectedRevision`。仅在同一人物的原生真手骨与握点于所选帧接触、持有及抬升能在前镜最后一个正式输出采样内验证且保住前面的漏接落地时，生成只在那次出镜生效的临时对照。可明确传 `preview:"original"` 或 `preview:"proposal"` 用原生播放器从落地前暂停查看；不传不会打开。它不调整动作、视线、声音、切点、正式方案或历史，不留存试演，不判断实际画面与听感。已补拍、锁定、手势未接上或有其他依赖时不生成试演。 工作台「漏接后的拾取」共用原生比较与采用。`pickup.compare` 的 `planDigest` 可交 `pickup.apply`（同一 input、当前 revision、`expectedPlanDigest`）保留独立 native take，仅固定所选出镜的 `pickupSelection`，源镜和同镜其他出场不变。`pickup.shorten-plan` 传 `sequenceId,occurrenceId,takeId,pickupFrame`，只能改为更晚且已核实的真实握持帧，以缩短补入的持有段，不改变演员原有走位、镜头或音轨时长；可原速比较当前采纳与候选。`pickup.shorten` 另传该计划摘要；`pickup.withdraw` 传确切 `takeId,confirm:true`，撤回此次引用，保留旧原生方案（不删后来手修）。对照摘要绑定实际原生预览、两次出镜、源版本、相关素材/表演证据；只更新工程修订号不能沿用旧摘要。出镜后来附有独立选择理由或排练记录时，不自动改绑这些记录，缩短及撤回均需人工处理。目标方案或源版本被改、锁定或原文忠实模式下保留候选。实际视线、情绪、导演原片效果仍需导演确认。

`shot.structure` 用 `split` 和 `merge` 先预览再确认。同一拆分的预览与确认传相同的 `operationId` 与 `expectedRevision`，只有 `commit:true` 写入并产生一笔撤销记录。回执列出每一版受影响的源范围；切点时刻只属于右段。两段未被重新编辑且仍相邻时可按记录合并；有手工改动、定稿、复杂跨点动作或无法无损重定位的轨道时，返回原因和处理建议，不覆盖原作。

单次引用还可以设 `rate`、`reverse:true`、`transitionIn:{kind,durationMs,direction?}`。相邻引用按作品钟重叠，输入 4 秒加 4 秒、叠化 1 秒只输出 7 秒。过渡观察返回前一镜的源时刻；实际能重叠的长度取两边可用素材，当前过渡单独缩短。视频层参与重叠时正式输出会指出限制，改该处硬切或先渲染组合；普通视频引用无需改动。

`editorial.mix` 的 `inspect` 会返回作品时钟上的真实音频出现和可选时点响度，`save` 保存混音总线、跨镜头片段、关键帧、淡入淡出及自动压低配乐设置。给引用设负的 `dialogueOffsetMs` 可前置下一镜对白，正值可让前镜尾音后移；画面位置不变。同一文件的明确重复引用仍各有声音身份。只改配乐的版本可复用画面签名仍相同的已验证帧或画轨，当前未保存稿不能借用该身份。

`editorial.presentation` 支持 `srt.inspect`、`subtitle.save`、`srt.export`、包装 `save`／`list` 和 `play`。SRT 交换保留文字、顺序和合法的时点，不交换样式与屏幕位置；每个问题明确到条目。包装使用独立宽高、横竖裁切、字幕锚点、片头尾、水印和统一调色。正式导出把包装 ID 放进 `{kind:"sequence",sequenceId,profileId}`。片头加长会向后移字幕、标记和跨镜音轨；源镜头、原序列和已冻结候选不改。

### 系列模板

跨设备可先在「表演场记 → 跨设备表演交接清单」整理选中已认可表演的版本和身份。Agent 用 series.continuity / prepare-performance-handoff，传 episodeId、resourceRecordIds 与 shareMetadata:true；只纳入本集仍可核验、允许本系列复用且身份唯一的动作。清单不含素材、路径、私有理由或凭据。接收方用 preview-performance-handoff 传 episodeId、packet，核对本系列已关联的原工程、原认可、版本和角色身份，分别返回缺原件、失效/未批准、身份冲突或可走正式借用。此步不会复制动作、覆盖默认或修改任何工程；素材与动作采用仍用现有跨工程导入。

`series.template` 用 `preview` 核对保留内容、依赖和待绑定槽位，用 `save` 写入新的带版本模板文件夹；不会写回试播集。同一系列各版本沿用 `seriesId` / `templateId`，每次新版本使用新的 `versionId`。`inspect` 列出模板来源、版本和该版本的槽位选项。先用 `episode.preview` 检查绑定，再用 `episode.create` 创建独立工程。制作顺序独立于剧情起止；分集保存剧情依据、上集身份及跟随／冻结／独立使用策略。旧项目和无版本旧模板沿用原流程。

### 批量分集生产

`series.production` 的 `submit` 一次提交模板所在目录、输出父目录、批次 UUID 及独立分集脚本。每集指定自己的 `episodeId`、`operationId`、模板版本、制作顺序、剧情范围和槽位绑定。其余分集不因某一集有缺项而停止。 `status` 可再打开已有工程；`recover` 重查没有结算的分集，也可在补回缺件后重试因缺少必要素材而尚未建档的分集；已生成的分集不重做。已生成分集的 `continue` 按已保存版本和原剧本来源，传精确 `update.scope` 与新的操作 UUID；已保存的人工镜头编辑不被重建。这些是 Panda Stage 自己可重开、可单独出片的真实工程，不是复制到同一工程的五组镜头。

已保存分集的模板升级仍先用 `preview-template-upgrade`，未建档分集按原确认规则升级。对已经建档的分集，回执可能提供 `comparisonTargets` 与 `savedDigest`：明确选定一个普通布景/道具图片图层及其来源槽位，并且新版素材已存在于该原分集的可核对素材库；锁定背景、复杂引用或不能证明一致的素材不提供候选。要创建独立可编辑副本，使用 `series.production / copy-template-scene {batchId,episodeId,templateRoot,expectedVersionId,shotId,layerId,slotId,oldAssetId,newAssetId,expectedSavedDigest,expectedTargetSignature,candidateName}`，原分集须已保存关闭，复制时核对媒体字节，名称不能覆盖既有目录。返回新工程身份与原/新版证据；不更新原分集或版本 pin，不承诺实播、画面质量或原工程采纳。工作台可在两个已保存工程间定位该镜头。已有镜头方案时，独立副本仅更新当前方案，原分集和已有其他方案保留；显式 `adopt-template-scene`（同选择证据、无需副本名称）将选定素材保存为一个新的原生 Take，保留准确的此前活动 Take ID 及全部其他方案内容，原版本 pin 不变，定稿镜头不可采用。此采用是人工明确选择，不是实播认证。


新建排队分集核对实际使用的版本化模板，校验显式绑定、依赖以及最终排镜选用的已登记素材（包括按名匹配配音）的复制结果；不匹配只阻止相关集。没有登记摘要的选中素材不会冒充已核验，回执 `pinnedMediaUnverified` 提供数量和最多 16 个相对路径。模板中本次未选用的目录条目不在这项字节校验之内；回执没有该字段不等于全部验证通过（例如由中断后恢复的旧工作）。

`series.delivery` 的 `list-source` 读取已保存工程的精确修订、序列和包装规格；`preview` 展开目录、文件名、先后顺序、画幅、帧率、编码、时长和同名风险；`submit` 把多个工程各自冻结并提交同一个队列。不覆写既有文件，准备时工程变化则停下这一项。规则支持 `{order}`、`{episode}`、`{sequence}`、`{preset}`，同 UUID 和同输入不会重复入队。状态保留原工程版本、序列、资源版本、目标位置和已冻结媒体指纹；调序、暂停、恢复和取消沿用已有出片队列。

`series.delivery.retarget` 只处理单个暂停、失败或需处理的任务。新目标必须安全且不存在。 `mode:"frozen"` 保留原修订、素材和规格，即使源项目已有新编辑；若原来未冻结成功或冻结数据不可用，需以 `mode:"reprepare"` 和明确的 `expectedSavedAt` 选择保存版本。用同一 `operationId` 查询或重放不会再次投递，回执区别原冻结稿与重新准备，并保留原输出文件。取消的任务不得复活。

### OpenTimelineIO 交换

`editorial.otio` 可 `export`、`inspect` 和 `import`。导入创建一条新的可编辑作品序列，不写回当前剪法；不会读取或下载外部媒体路径。按返回的出现 ID 精确重连到已导入的素材。报告单列原生骨骼、粒子、合成、特殊过渡、变速倒放及自动混音中未直接交换的内容。普通溶解使用 [OpenTimelineIO 官方时间范围](https://opentimelineio.readthedocs.io/en/latest/tutorials/time-ranges.html)：片段显式给出源范围与可用范围，叠化取把手但不再加一次时长。

要带走不能直接交换的原生画面，先选该次引用，通过 `series.delivery` 的 `otio.bake` 将已保存版的单段画面明确交给正式编码队列，不含相邻转场和混音。导入实际生成的 MP4 后，将它的 asset ID 与源范围传入 `export` 的 `bakes`，这才记录为“已烘焙”。原工程及原始表演不变。额外的视频轨道、未知效果和缺少把手的外部媒体会列明，不会默认压平。

`series.production` 的 `plan` 使用同一份分集表与 `brief`，只读取版本化模板，解析授权剧本、核对共用资源槽与本地录音，不创建项目、不写计划日志、不调用外部服务。可修改原输入重算，再显式 `submit` 并附同一 `brief`，把计划留在原批次。剧本仍由正式 Genesis 路径按原顺序落成可编辑工程，不自动改写必留剧情；必留内容是创作计划约束，由导演核对。默认先保存各集粗剪，指定集改变制作顺序，指定镜头改变首先检查或局部续作的目标，不把它挪到成片开头。录音不足会显示缺项，不以合成或占位音冒充录音。对已有批次，`plan-existing` 接受 `batchId` 和 `source: "saved-episodes"` 的新 brief，只重读确认过的原分集，给出可修改的续作计划；实际续作仍走原有的局部 `continue` 或打开工程编辑。
制作预设：`series.production` 的 `save-preset` 传 `templateRoot` 和 `preset: {id, name, scope, choices}`。`scope` 为 `{kind:"personal"}` 或 `{kind:"series", seriesId}`，`choices` 仅含 `freedom`、`deliverables`、`productionPolicy`；预设保存在此设备用户资料，不修改系列模板或项目。`read-preset` 传 `templateRoot / presetId` 重读原选择。要修改预设另存新 UUID，原 ID 内容不变。单集或多集 `plan / submit` 附 `presetId` 和本次 `brief`；其中显式填写的 `freedom / deliverables` 和每集显式 `productionPolicy` 优先于预设，已有按集或镜头的优先级由本次指定。素材授权、预算、币种、期限、设备及服务授权不从预设中读取；生产计划仍明确标为外部调用暂停。交付物是制作计划，不会自动生成、上传或发布成片。
`series.delivery` 的 `urgent-item {batchId,jobId,urgent}`（交付面板「优先此交付项」）为一份已冻结且正在等候的交付预约下一个同批安全机会。同批新预约替换旧预约，原队列顺序不改，不越过队首其他批次，若同批正式交付仍在绘制且原生导出允许取消，先落盘预约，再请求现有导出器中断；备料或原生准备中的预约在下一次可中断绘制进度重新核对。等待帧检查点写入、暂存清理及原任务结算，保留冻结快照并将原任务放回原队列位置。编码、封装、发布等收尾不抢占；恢复时只复用已核实的缓存/片段，不保证未落盘的帧。队首仍在备料时，相邻已冻结的同批任务可以先做，显式急件沿用同批预约；其后按原队列继续。单项暂停或取消会清除该预约；全队暂停及正常重开沿用原恢复设置。这不是跨设备调度。

每集可声明 `productionPolicy: "quality" | "balanced" | "deadline"`（质量优先、均衡、截止优先，未指定为均衡）。选定策略随批次回执保留；已有批次重排预览只更改优先顺序，不写回原批次或改画质。预算吃紧时，计划逐集解释延期保质量、先做关键表演或先检查剧情样片；未解决项仍有原状态，不把建议当成已制作或外部服务授权。

`series.production` 的 `urgent-episode {batchId,episodeId}`（分集制作「临时优先本集」）预约下一集间安全机会，在当前集结算后才确认回执；不会中断保存或自动重试历史任务。仅更改持久批次预约 `urgentEpisodeId` 与实际待运行选择，原制作顺序编号、各集策略、原计划、剧本、素材绑定和交付规格不变。完成优先集后，其他待运行集按原顺序继续；传 `episodeId:null` 恢复原序，重开查询仍显示最近已结算的预约。只读 `plan-existing` 不执行这一操作。

`brief` 保存明确的目标、改编自由度、必留项、截止与交付物。预算可分别提供 `timeMs`、`cost`（`currency` 指定币种、数字用最小货币单位）、`calls`、`visibleQuotaUnits` 下的 `limit`、`spent`、`estimated` 和 `reserve`；缺值是未知，不当作零账单。时间受期限与上限中较紧者约束，有时间约束且未指定余量时预留两分钟作为可修改的保存／预览计划值（不保证实际耗时）。本切片只做一版正式本地粗剪；预算未知或吃紧时不自动铺开候选和精修。计划不授权外部调用或成片交付；交付仍需原有的明确操作。

`series.production` 的 `review-cuts` 按原批次读取最新已保存的可编辑粗剪，不把临时版本标成母版。清单用原镜头／对白／图层身份区分缺项、无声占位、替代物、待决与未核对；较早未记录缺项证据的分集仍可打开，但不把空清单当作已核对。可附 `operations: [{ episodeId, operationId }]` 核对同一路径和 Project 身份的原持久制作操作，未知不重发；只有原 `production.resume` 在有效会话下能实际续跑这些单元。批次本身从不调用付费或外部服务，其他开销仍未知。 对某一分集附 `sceneEpisodeId`（工作台「逐场核对当前剪辑」）可按最新保存的实际剪辑逐场返回已上剪辑、只有预留空段、镜头在工程但未剪入、镜头缺失，以及确切出镜、演法、剪辑和源时段。对白只核对归属剧本、与该出镜时段交叠且进入原生剪辑排程的录音；不算序列混音、实际听感、画面或已验片。未落地到原生保存剧本的场次仍看原待补清单，不据此证明所有原剧本场次均落地。场次／出镜超出回执预算时明确计数。 已保存剪辑中的实际出镜可在工作台选「定位此出镜并暂停」：只打开同一分集、同一保存版本与同一出镜／演法的原生播放器，不用另一次同源镜替代。没保存的编辑会阻止跳转，不会代存、丢弃、补录、采纳，也不把位置视为已经试听。预留空段、不可用演法和无明确出镜的清单仍只读。

在分集制作工作台选择「查看本集交接」，或发送 `series.production` 的 `{kind:"takeover",batchId,episodeId,projectId,projectRoot}`。这是同一台桌面本地的已保存原分集只读交接：四项身份需匹配已登记的原位置、Project、模板和原操作，不会读取副本的剧本。结果包括原要求、最新留档的局部续作请求、选定分集计划/资源绑定、保存版本与内容核对、历史缺项、已保留但采纳状态未核对的排练摘要及该集已声明的本地额度（不返回授权引用或其他集的明细）。保留排练摘要另列原候选 ID、版本和镜头；`directorChoices` 是原工程已记录的采纳回执有界第一页（最多 20 条原始记录，非最新排序），保留导演选择理由（回执标题）、原排练／候选／版本、镜头、原待补的位置与原因（不代表当前仍缺）及当前已保存改动目标是否匹配。匹配仅证明这些改动目标在该保存版本中仍一致，不代表整版作品、原媒体或创作质量通过；未核实可能是尚未保存、后续手改或撤回，不等于未执行，也不能重发。更多记录按回执游标从本集 `director.review/list` 继续查看；记录不可读单列。读取无法判断未保存的画面、尚未记录的耗用或外部资格；原工程没有保存身份时不披露交接。仅有保存时钟的旧回执不能证明内容未变，也不会标记为可跳过。结果待核对先使用 `review-cuts` 查原操作，保存变化先比较再续作。此入口不领取或自动恢复任务，不执行或取消命令，不保存工程、不花费额度，不是跨设备或跨用户授权。

跨目录交接的第一步是只核对明确选择的元数据：原桌面把 `takeover` 的四项原身份换成 `kind:"prepare-portable-episode-check"`，另填 `shareMetadata:true` 和最多 32 个本集 `assetIds`，返回 `portablePacket`。发送、复制工程和确认接收权限由人另行处理；清单不带目录、剧本、原任务、候选正文、素材文件、密钥或外部权限。接收方明确选择本机原生分集目录，调用 `{kind:"inspect-portable-episode-check",projectRoot,packet}`；按相同工程、分集、模板身份对照保存版，并逐项标出素材缺失、不同、未验证或字节已核对。没有原登记摘要不算已验证。接收方手修保留不动；不同 Project ID 的「另存」副本不冒充原分集。结果只作比对，不许可继续执行、重发、跳过工作或应用原机晚到结果，不写工程或本机制作日志。

可额外明确选择最多 16 个 `shotIds` 和 `shareOperation:true`：清单只记录所选镜头结构的摘要、已选择素材与镜头的依赖关系及原任务记录（`recorded-only`，不是执行授权）。接收端返回所选镜头的结构变化和缺失/不同/未核验素材的影响；未选择素材、共享角色定义、音画结果及全局编排不在此比较内。若已单独取得迟到的同一分集工程，可传 `incomingProjectRoot` 明确选择第二个安全本机目录，对照共同基准区分双方相同、仅本机修改、仅迟到版本修改及双方分歧。比较标签仅针对镜头结构（`comparisonScope:"shot-structure-only"`）；两份真实保存版分别核对所选素材字节，并报告 `incomingStatus` 和 `incomingAffectedAssetIds`，镜头结构相同不代表素材相同。各侧另报告正式依赖闭包未解决数，缺镜头没有闭包证明；空影响清单不代表所有依赖完整。只读取两份真实保存版，保留两份工程，不自动合并、采纳、重发或续作。

对白用 `preview-continue` 检查同一份 `continue` 的局部快照与冲突，确认后才提交；保留原有单句或单镜范围检查和重放保护。已导入的原名道具可用 `preview-prop`（批次、分集、保存版本、原镜头、脚本 `block`／道具 `item`、资产 ID）预览，带回凭证交给 `fill-prop`。原替代层只换来源，不改手调变换或轨道。失去身份、存在冲突或版本变化时重新核对，不自动覆盖手改，也不把原片标成定稿。

完成的正式视频可在导出队列展开「复用与重做」，或用 `export.queue / status` 读取 `stats`。重绘、复用单帧、续接中间帧、送编、复用已编码帧与独立片段各自计量；这些数字描述不同环节，不能相加当成总帧数。当前场景先查同版成片和完整软件 MP4 画轨（有声或无声均可），再尝试兼容的独立片段和帧。换独立音效、加入第一条或删去最后一条音效时，画面与范围不变可复用画轨；画幅、镜头取段／速度／转场或其它视觉依赖不匹配时重新核对并按现有路径输出，不把混音尾声、缓存缺失或未知计数当作画面命中。活动序列仍优先复用已验证整轨。显式启用既有独立 MP4 开关（PANDA_STAGE_EXPORT_INDEPENDENT_MP4=1）时，已保存的普通静态素材 `sequence` 可按正式输出帧规划封验独立片段：实际图片字节、完整冻结工程、序列、渲染与编码环境均匹配才可复用；转场片段每次私有编码，不记持久命中（`unverified-editorial-transition`）。其余不明、含动态视频、短片段或封验失败沿用兼容路径；不宣称局部修改后的广泛复用或实际分数源帧率像素证据。声音字段注明是否重新混音，音画封装另记；媒体和缓存复用不能代替实际听看。

视频完成后，队列 `stats` 保留与单次任务同源的 `intervals`，重开后仍可查看；旧回执没有时表示未记录，不能按 0 处理。`publishedMs` 从已冻结的正式导出启动计到已探测的文件发布到目标位置，`elapsedMs` 还含发布后的内部结算；两者均不含提交前预检、冻结、排队或用户打开播放器的时间。流式 `encoderTailMs` 只计最后一批输入后的编码等待；`renderAndStreamMs` 仍包含并行取帧和送入，不是纯绘制。`probeMs` 累计成片探测与验证的实际用时，包含失败后重试的探测，不计入 `muxMs`；临时画轨的检查仍随对应画轨阶段记录。独立有声音轨分别记 `mixSoundtrackMs`（音轨生成与其自身验证）和 `muxMs`（封装）。兼容路径一次调用混音并封装，`muxMs` 仍包含两者；旧字段 `attachSoundtrackMs` 是已验证音轨封装的分项，不与 `muxMs` 相加。启用现有 `PANDA_STAGE_EXPORT_FRAME_TIMING=1` 时，`frameWork` 另列成功路径的载入、媒体供帧、渲染往返、写入背压、尾部排空与取回字节。它含重叠、嵌套区间，不与外层耗时相加，也不是对纯绘制、读回或编码 CPU 的测量。对照首次出片时应排除缓存命中、失败、取消和回退。

导出对话框的「另存无字幕版」或 `export.queue` 提交时指定 `edition: {hideSubtitles: true}`，只在冻结副本中隐藏字幕，包含嵌套合成、剪辑序列引用的备用演法及序列自己的字幕。配音、音效、口型和源工程不变；画面上原本就画入的文字不是字幕，不会被抹掉。

交付规格可分别带 `approval: {kind: "rough-cut"}` 或 `{kind: "master", approved: true}`。旧未标记的交付仍可查询，不倒推成母版。母版确认只限本次冻结的规格与保存内容，新保存版需另行确认。粗剪会逐个读取涉及的出镜版本，包括同一镜头的不同演法，并按该版整镜统计已知演员占位及没有有效对白音轨的台词；这不是对选区实际画面和声音的核验。无已知缺项不等于已试听或已验成片。母版请求必须携带 `list-source` 返回的 `sourceSignature` 作为 `expectedSourceSignature`（普通本机导出不能写系列交付证明）。GUI 读取保存版的内容指纹并随规格提交，编辑即使复用时间戳也不能混入已确认输入。

`series.delivery / inspect-artifact` 按 `jobId` 核对实际本机文件的原发布身份，才返回编码、宽高、帧率、帧数、时长和实际探测的音轨；文件被换掉、遗失或旧回执未探测时为未知。规格与已核对结果分开；媒体探测不代表人工听看。批次 `status` 可分页（`offset`, `limit`）；`retry-item` 和 `cancel-item` 给出原 `batchId` 和具体 `jobId`，复用同一个队列，不重做其他项。已开始冻结的剪法不会从后来工程补造遗漏的同批规格；已分配失败项沿原回执重试，新规格需另行确认。

单集未决结尾试映仍走 `series.delivery / preview / submit`。每份保存源传 `sequenceId / expectedSourceSignature`，可显式附一个 `temporaryTake:{occurrenceId,takeId,reason}`。只接受该出镜所属镜头中已保存的非现用演法；已有点名选版、排练留档或镜头定稿时不换。仅冻结试映副本的这个出镜，保留原声和候选中实际存在的媒体语义；不写当前工程、定稿或偏好。仅开启音轨的 MP4 / WebM 粗剪，文件名（含冻结改目标）带「-未决试映」，不当原正式交付；可复用原冻结任务，换新保存版须另建试映。 在「跨工程批量交付」读取已保存剪法后，也可用「未决出镜试映」选择列出的确切出镜和候选，填写待定原因，再预览、冻结并提交。各试映批次采用独立文件名；提交后改选会另开仅包含该剪法的批次。选择不会自动采纳；此来源不显示母版确认或普通分轨入口，其他来源的母版选择保持独立。

`series.delivery / inspect-artifact` 每次只核对指定队列任务。返回的 `handback` 将可重开的原生保存版、电影文件身份、粗剪／本机母版的原提交标记分开；工程已换版、文件缺失或换过目标时不要用同名文件顶替。音轨是留档探测证据，不代表已实听、声道和片尾通过。整个检查只读，从「交付检查」可按成片秒数沿用同一冻结来源查询（命令为 `export.queue / provenance`）；只有实际留档且当前打开同一工程目录时才能打开关联排练。待决候选不会被标成已解决，也不会自动发布或覆盖任何产物。

若确实缺失的是已完成普通粗剪或已确认母版且未调整过目标、原保存版仍完全一致、已有原冻结素材指纹，可明确选择新绝对输出路径，通过 `series.delivery / redeliver-missing {jobId,batchId,newJobId,outputPath,expectedSourceSignature}` 补交这一份；新冻结素材字节指纹必须与原留档一致，不一致时释放新快照并停在待处理状态。复用同一正式冻结队列，保留原历史回执和其他集。相同新任务 ID 与请求可核对回执，补交记录含 `redeliveryOf`，不是原始交付文件证明。有未保存编辑时，必须明确传入 `savedVersionOnly: true` 才能仅按原保存版补交，绝不读取未保存编辑；原保存版已改变则必须另行确认新版本，不能以新版冒充原片。已知准备失败且未冻结、未开始导出时可用原补交 ID 的 `retry-item` 明确恢复；如仍有未保存编辑，也需传入 `savedVersionOnly: true`。临时试映、分轨和换版需另行正式确认，不自动补交。

可编辑工程使用正式「另存工程副本」独立授权，不从视频回推工程。现有 `export.derive / audio` 只从已经交付的原文件提取混音，不是对白、音乐、音效独立分轨。本机交付不涉及上传或外部发布。

#### 本地分轨

先用 `series.delivery / list-source` 读取已保存的作品序列和 `sourceSignature`。再用 `series.delivery` 的 `audio-stems`，传 `mode: "preview"` 或 `"submit"`，以及 `batchId / directory / projectRoot / projectId / sequenceId / expectedUpdatedAt / expectedSourceSignature`。按需传 `selectedRange: true`，在 `buses` 中选择 `dialogue / effects / ambience / music / mix`（完整混音单独选）。目标必须是工程目录以外的本机 WAV；输出不发布、不覆盖。不读取与声部无关的视觉素材；除完整混音外，只冻结所选声部实际会读取的录音。全部规格共用保存版序列起点、长度、48 kHz/双声道/16 位 PCM；没有启用片段的已选声部输出同长度静音，避免后续对齐时失去时间原点。每条有独立队列编号、取消和原冻结稿重试。队列的 `stemMedia` 记录编码、采样率、声道及实际验证的时长，不代替试听。

在混音台用既有「独听」、音量关键点、跨镜头片段和对白压低配乐进行试听、定位与修改；Agent 用 `editorial.mix` 操作同一个混音。分轨先解析保存的完整混音，再按真实总线隔离，因此对白触发的配乐压低、刻意留空、静音和突强沿用原计划，不因输出只含音乐而丢失。门动作本身不会自动停乐：可按门标记定位并在音乐总线上分切或设静音点；既有动作关联音效仍只结算一次。工具不自动把沉默或突强判断为故障。

### 独立竖屏与单切口复核（M37）

在「作品序列」选原横屏，打开「另排竖屏」，指定相邻硬切的两侧。可记录移动方向、视线、出入画、动作阶段与道具状态；有意越轴／跳切明确保留，不触发补镜。标注原横屏两侧实际画面中的手、表情和道具范围（0–1 的归一化矩形）；工具只核对这些手标区域在正式竖屏裁切中的几何覆盖。被裁掉的已标保护区须调位置或使用完整适配才能采纳。同一镜头若重连了可达素材或改动角色外观，旧框不算当前证据；无法核对素材版本时保留未知。没标的区域和其他画格不计为通过；字幕只核对切口时间上的正式排程，字形与效果仍要用真实预览看。试听预览定位到切前约一秒，可继续播放切后和补镜。

保存为独立的原生序列及竖屏包装，保留原横屏、它的混音、字幕、镜头和原剪辑。正式包装、画幅预览与导出共用裁切位置。复查时可分别播放原横屏和竖屏；不足处可明确选用至多 8 秒的一段现有镜头、说明要澄清的细节并审批，试播带前后文的竖屏后才采纳。跨切字幕／混音或混音曲线妨碍无损换位时不自动插镜。保存重开后，可单撤未被手改的补镜并还原其后合法的时间偏移；别处已做的合法调整保留。继续延长或换机位仍在独立竖屏中用现有镜头和引用编辑完成。

Agent 用 `editorial.vertical-cut`（`session/expectedRevision/action`）。`fork.plan` 传 `request:{sourceSequenceId,leftId,rightId,name,framing:{fit,cropPosition,subtitleAnchorY},intent,before,after,cues}`；`before/after` 包含方向、视线、出入画和可选文本阶段及道具，`cues` 每条为 `{side,kind,box:{x,y,width,height}}`。可选 `preview:true`。`fork.apply` 用同一项目实例、会话、修订和 request 所绑定的 `expectedPlanDigest`。`insert.plan/apply` 同样检查已选版本，request 含 `sequenceId,shotId,takeId?,sourceInMs,sourceOutMs,clarifies,approved:true`。`review` 可带 `preview:true`，以 `portrait:false` 回看原横屏。`remove-insert` 传 `sequenceId,occurrenceId,confirm:true`，只撤这一项。

### 同一表演的三版摄影试剪（M36）

在作品序列的「同表演试剪三版」选择准确的一次出镜，并选择现有的全景／反应／手部机位。同一镜头的其他出镜不会被当作这一次。没有反应或手部机位时，可保留已有全景，不能把别的演员或动作冒充同一表演。喜剧、悬疑、热血是供比较的镜头编排，非自动审美判断；可晚切、在已有机位停住，或保留长镜头。三版只新增摄影演法与原生序列：画面切点写为普通的可编辑相机保持键，不切开音频／字幕引用。已有声音先入、对白偏移及声音切点仍按原钟；不绑定声音参照时，声画先后只作导演说明；绑定原混音中实际排程的入点后，可按作品输出帧提前或延后画面，声音仍按原钟，不另剪或移动音轨。

预览内用三个版本按钮，仍用一个播放头和原录音；切换视觉不重新开始声音。「机位并看」在所选出镜的非转场部分连续显示所有已核实机位；别的出镜、转场仍播成片。未具备的机位不填假画面。已保存版本的正式预览可用「写入当前帧机位」写确切引用的近邻原画格，重叠转场和另一次出镜不写；未采纳试剪或回调试听只读，试听满意后再保留切点。已打开的预览继续播放打开时版本，下次打开可复核新切点。保存后的三版可回调切点或进入常规相机／序列编辑；原演法、原剪辑、原录音和字幕不改。若源时钟、演员、声音或引用已变化，同步比较明确拒绝，不猜同名镜头。

Agent 用 `editorial.camera-cut`（`session/expectedRevision/action`）。`three.plan` request 为 `sourceSequenceId/occurrenceId/name/angles/variants`，可传 `preview:true`。angles 是已存在的 `{angle:"wide"|"reaction"|"hand",takeId?}`；variants 各含 `mood:"comedy"|"suspense"|"action"`、`firstAngle`、`cuts:[{sourceTimeMs,angle}]` 及可选 `soundNotes:[{kind:"sound-first"|"picture-first"|"hold",sourceTimeMs,note}]`。正好三版，各类型一次。 `three.apply` 带同一 request 和当前工程/会话/修订的 `expectedDigest`；未采纳的计划不写工程。

`inspect` 传 `sequenceId`，可传共同钟 `atMs` 和 `preview:true`；回执包括原长度、每版原画格与共同钟的切点、现有声画说明及准确的可写位置。`cut.apply` 的 request 是 `{sequenceId,occurrenceId,atMs,angle,replaceSourceTimeMs?}`，可用已确认的原切点时刻做回调。保留共用的录音与过渡时钟；自动回调只写所选切点，不会覆盖已手修或被其他序列复用的摄影片段；原批准机位变化后拒绝回调，须重新核对或使用正式相机键；方案当前是原位演法时，用正式相机键改当前镜头。

### 线索知情／揭晓（M35）

`editorial.reveal` 使用同一工程的 `session`、`expectedRevision`、`sequenceId` 与 `action`。支持 `list`，`save { clue }`，`inspect { clueId, audition?: "earliest" | "target" }`，以及 `move { clueId, audienceTargetMs, standaloneSoundClipId? }`。工作台入口在「作品序列 → 线索：人物知情与观众揭晓」。

`move-visual { clueId, evidenceId, audienceTargetMs, previewOnly?: true }` 仅接受明确登记为观众依据的独立显示事件起点。先试播再采用，只为同一正向普通出镜建立可编辑演法，返回作品时钟的首个原生显示开关画格（`firstGateFrame` / `firstGateFrameMs`）。这不证明素材落在画内、像素不透明或未被遮挡，需试播核对；人物表演、知情时间、声音及其他出镜不变。整身画稿里的手、遮罩、联动、过渡及无法独立验证的来源不自动改，沿用剪辑或人工处理。


线索包含 `id/name/happens/audienceTargetMs/knowledge/evidence/reactions`。原点可引用 `{kind:"frame",occurrenceId,shotId,sourceTimeMs}`，时间轴标记/事件 `{kind:"driver",occurrenceId,shotId,driver}`，原生镜头录音 `{kind:"audio",occurrenceId,shotId,clipId}`，或跨镜头混音 `{kind:"mix-audio",clipId}`。人物记录是 `{kind:"character",characterId,state,at,note?}`（`saw/heard/misread/pretends/unaware`），叙述者为独立的 `{kind:"narrator",at,note?}`。观众依据为 `{id,at,note,disposition:"review"|"intentional-early"}`。依赖反应/镜头为 `{id,at,note,characterId?}`，只提示这些已登记依赖。

默认只移动导演的作品时间计划，不改原表演、知情、音频或剪辑。显式指定仅供观众的独立作品音效，可以同时移动该原生混音片段；不移动对白、源镜头录音、共享的知情与反应依据、或视觉镜头，不裁短。最早疑似泄底仅按人工标记和正式镜头/音频时钟排序，不推断画面含义或实际可闻性。失效的镜头引用、剪掉的点或无法按 ID 核对的音频保持不可核对，不换成同一镜头的另一重复出镜。试听使用正式序列预览，从指定点前 600ms 开始；混音存在的调度记录不等于已听到内容。

**导演意图与无声盲看（M34）。** 排练中的「导演意图试演与无声盲看」和 `rehearsal/intent-start` 共用同一原生候选组。指定 `expectedRevision,shotId,dialogueId,eventId,borrow?`；`plan.kind:"intent"` 为五种不同意图各提供一个 `variants` 条目，写清真实目的、掩饰、露馅帧和情绪节拍，可另选此演员已有动作、明确可借时的迟到反应、独立微动作降频或停住、替换已有独立道具。曲线保存在可编辑分镜动作计划，露馅的重音控制选定动作幅度。露馅后的第二节拍可选同一演员已有的原生 `expressionId`，实际呈现该表情并在选定动作末端恢复；与既有表情或对白锚点冲突、有名无可验证画面差异时不采纳。不指定表情则只记录导演提示，不猜测情绪。 `plan.kind:"wait"` 从所选节拍试 200／500／1000／2000／3000 ms，新增时间必须完全落在明确许可段，排不下只留下可行短版，镜头长度、其他演员、相机、对白和原声不更改。

候选组匿名、顺序打散。用普通 `preview` 原速看匿名版；盲看投影保留口型时钟，但隐藏原生字幕和界面提示，静音，不会删除画面素材本身画进去的文字。每个匿名候选看过后用 `intent-note {setId,candidateId,expectedRevision,saw,unclear}` 记录实际看到的掩饰与不清楚之处。再用 `intent-reveal {setId,expectedRevision}` 查看意图与可用停顿；盲看期间不能读差异、留存或采纳。导演可还原声音后原速复看，选择其一并填 `confirm.directorNote` 走现有正式采纳；没有自动胜出或替导演宣称验收。

**回访制作私稿（M64/M66）**：在场记的返工回执对照中填写本次制作操作编号，展开「回访私稿」。桌面与 CLI 使用同一套 `production.feedback-draft`，传当前 `session`、原 `operationId`、对应 `generation`（如有）和 `action`。`{kind:"open"}` 读取同一工程根和操作的本机私稿；`{kind:"save",expectedVersion:0,fields:{expected,observed,workaround,remaining,cause,outcome}}` 须有本会话同工程的已结束回执才可新建，后续更新先读取当前版本。缺少耗时不填，主动审美选择不计作机械负担，回访状态由作者自报而非应用验收。可选 `issueNumber`、`repeatCount`、`activeMinutes`、`errorCostMinutes`（自报）、`potentialSavedMinutes`（估计）及 `availableEntry`（已知命令名）。在已有两次操作对照中使用 `{kind:"rank",otherOperationId:"<上次操作号>"}`，只比较同工程及同批次的两份已保存私稿。按各项分别由高到低列出有值记录，未知另列，主动审美选择不计入；命令登记不等于当前可执行，不新增采集或外发。脱敏预览仅输出允许的分类和统计，不包含自由文本、路径或操作编号。私稿可另填 impact / verification（影响、验法）。公开反馈必须另行撰写正文；不自动复制私稿。使用 `review-publication {expectedVersion,proposal}`（proposal 为 publish/destination/title/body，或 append/writeback/destination/issueNumber/body）核对逐字正文和已有愿望，回写仅限私稿明确记录的原工单库（issueRepository）和编号（issueNumber）；旧私稿缺原库时先核实补记。只有受控工单接口可用且无重复时返回 reviewId；用 `cancel-publication {reviewId}` 取消，或明确 `authorize-publication {reviewId,proposal,approved:true}` 逐次同意确切目标和正文。再次查重，版本或工程变化即拒绝；结果不明只能重新授权原凭证原正文重试，受控接口须保证幂等。正式安装尚未接入真实外部工单服务，默认本机、无外发；测试仅注入受控替身，不修改真实工单。自动拦截常见路径/邮箱/凭证不等于完整脱敏，作者仍须人工审阅。


正式桌面整段排练失败会自动留存原计划及可核验的成功前缀，第一步失败也保留原计划。保存中 `sequence-status` 仍返回 `running`，并标记 `retainingFailure:true`；确认落盘后返回 `failed` 和 `failureRetention:"retained"`。无法留存时标记 `failureRetention:"unavailable"`，可在原会话用 `sequence-retain` 重试；重复留存使用同一回执。这个过程不保存正式工程，不增加撤销。

有些严格限定的成功前缀可以续用：`rehearsal / sequence-continue` 传原 `setId`、`expectedReceiptId`、新 `planId`、`expectedRevision`，可显式传 `replacement` 替换失败的那一步。只复用已留档的普通独立图片根位移键前缀；核对原工程目录、相关镜头、图片文件原内容与实际原生改动，再对当前工程三方合入前缀，仅试算剩余步骤。受影响源镜的手改或素材变化先停止，不覆盖或重跑。未触及镜头的手改保持；失败在第一项、旧记录无前缀证据和其他类型前缀只可查看，须重新排练。续排回执标记 `readOnly: true`，仅完整候选可比较、观察和试播。它不能派生、合版、提取、另存候选或采纳，即使接受部分媒体也不能放行；如需写入正式工程，应从当前工程显式重新排练。普通首次排练的采纳不变。整段排练可用后，从 `sequence-status` 的 `candidate.id` 读取候选编号，用于单帧、连续观察及适用的采纳；`setId`（计划编号）在连续观察中只代表未编辑原版。旧失败计划及已留存候选回执无需迁移。新增混合键帧续排仅覆盖声明为独立普通图片根键、角色 Part/Bone/Face 的原生 upsert 组合；在失败回执中按成功步骤记录实际原生差异及对应依赖，不将未完成计划显示为候选。续排时逐步复用仍匹配的差异，依赖失效的步骤按现有编辑入口重算；同一目标帧的手修冲突返回并留存 before/current/proposed，原工程不写入；即使手修碰巧等于未采纳的中间候选值也不覆盖。未试算的尾项按原登记时的实际关键帧核对，未知或新增手修则拒绝续排；仅明确替换到仍空的有效目标可继续。重开冲突回执仍禁止直接续排，只有显式准备新计划（尚未启动）才可重新选择。状态区分 `reusedSteps` / `recalculatedSteps`；修复后只有完整候选可在原工程当前修订、精确素材核验中一次 `confirm`，而非将前缀单独提交。旧普通根位移前缀仍只读。超过留存预算、存在复杂绑定、非独立键帧等仍需显式重新排练；不宣称其他动作的依赖可增量复用。

不必逐条重建旧指令：`rehearsal / sequence-prepare-new` 传原 `setId`、`expectedReceiptId`、当前 `expectedRevision`、未使用的新 `planId`，以及同镜头失败项的显式 `replacement`。它只核对留存、当前镜头声明并返回完整待审 `command`；`started:false`，没有分配任务、执行步骤或启动候选。核对后另行原样发送这条含会话、当前修订和工程内容摘要的 `start-sequence` 命令。它从第一步完整试排，不复用旧前缀；工程或会话已变化就重新准备。只有这次普通新排练完整结束的独立候选可按原流程另行明确采纳；之前的续排候选仍只读。

依赖续排使用同一 `start-sequence`，可附 `steps`（与 `variant.operations` 一一对应的 `{id,dependsOn}`，每个 ID 唯一，只可依赖前面的步骤）。当前仅支持有独立原生证明的图层、角色分件、骨骼和脸部关键帧 upsert；同一出镜图层的前序步骤自动视为依赖。失败步骤的后代停在 blocked，其他合法步骤继续私有试算，不改正式工程。失败留存与原计划、原输入键和各成功步骤的实际改动绑定。`sequence-recall` 与 `sequence-list` 提供成功步骤数量和状态；非连续成功不叫可复用前缀。`sequence-continue` 依然要求原回执和新计划 ID，只允许显式替换首个失败步骤；按当前工程重新核对素材与原生键，重算失效步骤及其后代，旧有效步骤复用。续排时 Main 按现行登记及实际图片内容核验原留存图与已保存工程的目标依赖；图片损坏、缺失或超出既有核验预算仅阻断实际依赖该图片的步骤及后代，仍合法的独立步骤可以继续并留存。未保存的新素材仍须最终正式采纳时按现行合同核验。未全成不提供可采纳候选；同键手修冲突保留两版并需准备新计划。可在 producer 步骤声明 `outputProperty`（本步明确 upsert 的数值属性），其依赖者以 `input:{producerStepId,property}` 引用该 producer 的实际原生键（同时列入 dependsOn）；消费者的同名属性值由上游实际键替换，不使用占位值。状态报告包括实际 output.value、基于稳定目标定位及原生键的 output.version，以及 consumed.version。若目标键缺失、被中间步骤改写，或消费后的实际原生数值由于有效空间反算、约束或缺键不同于上游，停止该分支，不猜测值；续排按已有证明重新读取实际输出。此范围仅为明确数值原生键的跨步骤传递，不是通用跨操作产物编排，也不改变原有不带 steps 的顺序排练语义。


同一冻稿的交付版本：横版 MP4 可同时另存同一剪辑的已保存无额外素材竖版布局、GIF（最高 30 fps、无声）、PNG 帧序列（原帧率、无声）。界面提交到正式持久队列；`export.deliver` 同样接受明确的多个目标、各自任务号，普通 `png-sequence` 目标可带 `scope`（省略时沿用单镜 options）。普通作品序列 PNG 保留作品顺序和剪辑时间，嵌入视频依旧需使用已支持单镜或正式视频路径，图集与对象序列不能借全片作用域。每个品种独立结算，已有文件不因另存而自动覆盖。直接输出和队列回执的 `rasterDecisions` 是实际帧处理计数：相邻持有、匹配画格、检查点，与缺少可证明姿态或不兼容条件分别记录。最近同源内存画格的已知不匹配可明确报素材、尺寸、精度、构图、色彩或姿态；没有对应证据时只报无匹配，不猜测原因，不影响既有复用键。

组合场记的借手/补件若已有正式原生部件换件键、接触标记及人工握持确认，可在原分集打开并保存工程后使用「从此场记回填正式手势」，或 `series.continuity / prepare-assembly-hand-repair {episodeId,recordId,attachmentEventId,replacementAssetId,expectedRevision}`。只接受本地同注册尺寸、有明确工程使用许可且实际字节可核对的画稿；返回只读 `operation` 和 `digest`。将该操作交给现有 `rehearsal / start` 的单一候选，试看候选后以原参数加 `expectedDigest` 再核对，然后走正式 `confirm`；采纳仅修改该实例的原换件键，一次撤销。旧场记没有确切冻结的原换件记录时须重新明确记录；其后即使原换件键编号相同，手工修改也不会被覆盖。正式确认时 Main 再查实际场记、许可及实际文件；不能绕过独立试看，不能派生或直接恢复旧候选。已撤认、原键/源文件缺失、同镜多次出镜、共享或超出场记范围的换件不自动回填。原生帧逐帧比较道具矩阵、深度、可见性、父级和相机空间；演员父级承接不等于实际握持，脱离父级不等于落地，像素接触、遮挡与原片实拍效果仍需创作者回看片段；许可不由场记继承。

明确的表演习惯仍用已保存片段的 `review-performance` 与 `approve-resource`。认可的 `scope:{kind:"habit",key,story:{start,end},target}` 必须提供导演定义的习惯键、故事半开区间和范围；target 为 `{kind:"shot",episodeId,shotId}`、`{kind:"work",episodeId}`、`{kind:"character",identityId}` 或 `{kind:"series"}`。镜头和集范围绑定记录的来源，角色必须是该实演的明确绑定身份。开镜 `query {episodeId,openingShotId,storyTime,habitKey}`（工作台开镜习惯）按当前镜、当前集、开镜实际出现的同系列角色、系列通用依次选择；回执给出确切来源片段和让位的低优先级记录。同级冲突或最高优先级来源失效需复核，不猜测或自动应用。临时反例用本镜、counterexample，长期变化用不重叠的故事区间，变体显式使用其他键。闪回按实际故事时点检索而不是制作顺序。可撤回确切范围和用法；旧作和其他认可不改动。不自动推断理由或习惯，不给跨系列或整镜媒体访问授权。

普通顺序镜头的混合媒体 MP4 交付：同一已保存冻结工程含视频时，只有经正式素材与镜头视觉依赖核对、无内嵌视频依赖的独立镜头片段可进入既有有界片段缓存；视频及未证明片段在本任务重新绘制/编码，回执显示 `unverified-mixed-media`，不占持久槽也不参与本次相同片段复用。当前只沿正常时序用 PNG 输出和闭合 H.264 片段，未知合成、草稿、运镜、作品序列/转场、后台乱序预热等仍走原有安全路径。片段验证或拼接失败则在同一冻结稿重新走普通正式输出，旧文件发布规则不变；视频供帧和混音按本次冻结时钟处理，不把素材解码次数当成已验证的像素复用。

混合媒体定向验证使用受控软件栅格（非 Electron 隐藏窗口）及真实 FFmpeg：30000/1001 输入的时间基与 24 fps 成片分别核对。成功拼片与关闭分段的完整重算比较全部 63 个解码 PTS/DTS/时长槽、尾帧与音轨；H.264 独立 GOP 会引入损失差别，代表小样 RGB 每通道平均绝对误差 ≤2、最大 ≤16、尾帧最大 ≤4 作为实际解码对照阈值（不设全产品硬门禁）。与同规格空缓存独立编码的画音 framemd5 则要求完全相同。

H02 首次出片计时（#2041）：正式任务回执新增可选 `deliveryTiming` 与 `captureWork`。前者记录准备请求到素材冻结的预检／冻结边界、已探测并发布及任务完成的墙钟跨度（队列从提交起，包含等候、恢复或重试；旧回执及不能核对的时间不补造）。发布不是用户实际打开播放器，`playback: "unobserved"` 诚实保留。后者记录本次实际接受的绘制帧数、各测量阶段的采样帧数与累计毫秒：正式姿态求值、精确同步绘制（主画面、过渡前镜分别）、舞台捕获、画幅合成、独立像素读回及打包、PNG 取图编码合计。旧 RAF 路径的纯绘制、PNG 的独立读回等不可测项省略；缓存／检查点帧和丢弃的尝试不充当本次已接受捕获。与现有 `frameWork` 往返／送帧等待及 `intervals` 混音、编码尾、封装、探测等共同读，IPC 单独传输未测，帧往返不等于传输；区间可并行或嵌套，不能把它们相加冒充总耗时。完整任务的阶段证据在导出结果或持久队列「复用与重做」中；失败、取消、缓存复用不等于原机冷启动。7068 帧原片、Windows 实机和真正带声看片另验。

几何外伸连续窗口（DX06c）：现有 `reachProbe` 的校准骨点与躯干框可配 `samples:{kind:"reach-window",startFrame:114,endFrame:128,omitFrames:[120]}`（仅 `delivery:"geometry"`，最多 24 个原生帧；`observe.frames` 与 `rehearsal / observe` 同一正式求值）。返回 `coverageWindow` 的请求帧、实测数量和缺帧范围，`outsideIntervals` 按半开帧槽给出时长，缺帧不桥接；`peakOutsideSample` 仅为已测峰值，补测完整窗口后才合并。工作台「几何外伸与缺帧」按确切骨点与局部坐标提交，峰值可在原版本定位。这里是既有校准躯干框，不是蒙皮透明轮廓；几何外伸与可见比例始终分开，复杂蒙皮轮廓、前景、遮罩的像素可见量仍需独立正式证据。此几何路径零取图。

导演偏好逐类继承：`script.style.preferences.save {scope:"personal"|"series"|"episode",values,expectedRevision}` 只保存明确认可的工程内偏好快照（`values:null` 删除该范围），`script.style.list` 返回当前记录；系列范围通过正式系列模板保留，本集记录不会写回模板。六项分别为 performance:{intensity}、rhythm:{pace,reactionMs}、role:{spacing}、camera:{mode:"style"|"keep-native",cameraZoom?,composition?}、soundFx:{mode:"keep-native"}、editing:{tailMs}。声音特效仍保留正式已有素材和动作，不自动生成或改音效；剪辑尾段使用现有时长规则，不新增自动转场。新排镜头按当前明确要求、指定剧本块特殊安排、本集、系列、个人、系统顺序逐项解析；没填的类别向下继承。用 `direction.preferences:{baseStyle:"inherit"|"selected",current?,shots:[{block,values}]?,episode?,ignore:[{block,families}]?}` 组织本次排练。显式选择的 A/B 风格默认 selected，未另指定的类别保持该版本；需要沿认可范围逐类继承时明确选择 inherit，自动新排采用后者。临时忽略仅跳过该块/类的继承范围，保留当前明确指令和镜头特殊安排，并回落系统经验；清掉 ignore 恢复正常继承。本次 current/ignore 不写入长期经验。GUI 在导演规则面板的逐类偏好与开镜依据中使用同一规则；Agent 的 script.plan 显示实际来源和求值后的规则，正式采纳的镜头保留 preferenceReceipt 和 style，不因之后的设置变化追改。未认可的场记建议、候选 A/B 和 #2054 的文字习惯不自动成为数值规则。 「还原原稿排练」明确不继承已保存偏好（Agent 新镜的 `script.plan/apply` 传 `inheritDirectorPreferences:false`，不能同时给导演风格或在已有计划令牌上另传）；「恢复默认继承」清除临时选版但继续使用已认可偏好。两种预览不改变已保存偏好。

H05 独立片段实际留存（#2057）：正式分段回执 `segmentEvidence` 逐片段列原输出帧范围、索引预估（不等于成功读取）、实际编码或复用、实际片段文件字节、留存写入/读取结果、槽位与写入预算/字节上限/写入失败。每段的识别键沿用既有正式片段指纹（冻结素材、画面时钟与姿态、尺寸/码率等输出规格、渲染及编码环境、闭合 GOP 时钟）；内部签名只用于核对，不作为兼容性推断；读取旧版本指纹时 `readCacheIdentity` 单列实际读取键。目标视频码率与 FFprobe 视频流探测平均码率分列，探测字段缺失则未知，不以容器大小推算视频码率，不要求每段即时码率恒定。同一 Main 服务只保存最近一次成功发布的分段回执，与同工程目录/ID、同一普通镜头、唯一源起始时刻的实际片段比较；已知输出规格/运镜声明、剪辑时钟位置、分段边界时钟及可证明的边界画格变化分列，实际前次未留存及已留存但此次无索引也分列。它不授权复用、不猜唯一重算原因；新会话、历史回执缺失或跨镜头旧片段保留未知。旧键迁移写入失败与旧片段实际读取成功分别记录。当前申请与实际留存、读取失败分开，既有保守重算不改。仅成功的最终分段路径报告这些片段，普通整轨或同版成片复用不伪造片段测量。工作台直接交付及持久队列「复用与重做」使用同一回执；6500 kbps 合成 127 帧与空缓存同规格输出逐帧对照，真实原片观感、Windows 安装产品及历史缺失片段的具体变化原因另验。

专业图层观察：`query layer-visual` 的 `capabilities` 分开报告原生变形与遮罩新增/清除的对象及锁定限制；具体遮罩目标仍须交由原生关系校验。正式编辑和普通排练都可用 `layer.visual.edit` 的 `warp.pin` 传稳定 `pinId` 或带当前 `topologyVersion` 的点序号，以及 `warp.pin.add/remove`。预览只改变候选，原图层、同源其他实例和原画素材保持；过时序号拒绝，不把变形支持扩张到整角色或视频。

实际影片局部声音核对（#2058）：在系列交付列表「核对最后一秒声音」或 Agent `series.delivery` 的 `{kind:"inspect-artifact",jobId,audioWindow:{startMs,endMs}}`（影片播放时钟、整数毫秒、最多 5000 ms）走同一个本机已完成文件回执。按原有输出文件身份核对，真正解码第一音轨，不做声道合并或静音填充；必须得到连续、无缺口的原生样本时钟与实际样本数后才记录峰值和 -50 dBFS 阈值的 signal / below-threshold；全零峰值以 null 表示 -∞。文件/任务变化、范围越界、采样不完整或解码失败为未知，交付已记录无音轨单列。核对期间重查文件身份、保存来源及交付回执，老文件不作为新版本证据。GUI 可沿现有冻结影片追溯回对应工程；已有审片疑点与连续性记录保持独立。该检查不是缺失特定对白/尾音的自动语义裁决，不证明实听、字幕或画面正确；仅实测所选范围，其余仍未核对，Windows 安装产品、原片及导演观感另验。

待确认风格建议仍使用已有独立正例/反例/受限选择和 `reviewToken`。在表演场记的建议中填写确认人及自己认可的手法（原理由署名和代表片段单独保留），或 `series.continuity / decide-style-suggestion {episodeId,recommendationStyle,reviewToken,expectedDispositionHash?,director,method,decision}`。 `hold` 只留猜想，`discard` 放弃并抑制同一组旧证据；二者不生成长期习惯。 `local-approve` 另填已展示的正例 `representativeResourceId` 及 `habitScope`（本集或本镜），`activate` 明确指定同系列角色或系列范围；均沿用正式习惯的键、故事半开区间、代表片段版本及开镜适用性。普通的认可、样片或建议本身不会自动设置长期习惯，不推断数值导演偏好，也不扩大原始媒体许可。更换范围前重新取得当前建议和 `dispositionHash`，只撤回由此决定生成、仍未被手工替换的习惯。保留猜想、局部认可、长期启用、已放弃在本集风格决定中分列；`withdraw-style-decision {episodeId,decisionKey,expectedReviewToken,expectedDispositionHash}` 撤回该决定产生的习惯，保留原始实演和旧证据抑制。原来源或当前分集已经变更先刷新，不写旧片、不改变未明确确认的正式设置。

透明 WebM 片段恢复（#2087）：正式输出使用已有的闭合片段写入、私有缓存预算、实际字节摘要和同一冻结工程回退机制。已保存普通位图/角色镜头、无内嵌视频、无作品序列/合成/演员独立输出等未知依赖时，若全部中间切点准确落在 WebM 毫秒时钟，透明 VP9 路径可独立编码及复用片段；完整验码范围有界（最多 9600 帧）。逐片段必须可独立解码、视频流规格相容且首包为关键帧，原生帧 PTS/DTS 与时间基吻合，实际解码同时提取色彩/透明和 alpha 平面，不用容器标记假定透明。拼接保持逐帧解码摘要及关键帧边界；混音后再核对完整同序色彩/alpha 与实际视频包时钟，正式探测核对 Opus 音轨、帧数和起点；混合容器只接受实际 OpusHead 312 样点预跳过（48 kHz，6.5 ms）在毫秒时钟产生的负声轨起点或等量规范整体移位；旧随包 FFmpeg 的实测 +7 ms 画轨 / −7 ms 声包起点仅在首个实际声包与解码后 PTS 0、648 样点的预跳过证据均吻合时接受，不能将两轨任意偏移视为合法。片段包表用有界 JSON 的实际 packet 行，透明 BlockAdditional 的嵌套附加数据不作为新画格。无确证、字节损坏、规格/切点不兼容或拼接失败时不使用错误片段，既有完整编码为回退；混音后失配拒绝发布，保护旧有效文件。GUI 与 Agent 同一正式出口及复用区间/耗时回执；导出成功表示已探测发布，不证明用户已实际看片。定向验证使用合成 RGBA 栅格与真实 FFmpeg VP9/Opus；同一混音与整段正式导出比较音轨包时钟、编码数据摘要、解码 PCM 与实际落脚声音位置，并对已批准覆盖的原成片注入封装后核验失败检查原文件保持，不宣称 Windows 安装版、原片视觉观感或真实性能倍率。

DX12 网格编号和重建（#2065，限定网格）：原有 `rehearsal/start-batch` 的 `grid.version:1` 不传 `sampling` 仍按最后一轴最快的混合进制顺序登记；可选 `sampling:{kind:"uniform",count:8}`、`{kind:"random",count:8,seed:42}` 或 `{kind:"focus",count:8,seed:42,focusRow:55}`。均匀按原网格分层中心取样，随机按种子和原网格位置的固定哈希排序；重点取样一半预算优先给距该原网格点最近的轴索引距离，另一半分层覆盖余下参数。取样不重复，`gridRow.number` 是该计划稳定序号，`sourceNumber` 是原网格位置，与短期候选 ID 分开。相同版本、种子、轴、基线和范围可得相同参数，不把执行顺序当取样顺序。已释放单个候选可用 `batch-rebuild {setId,expectedRevision,expectedBaseline,number}`（基线摘要见 `batch-status`）重建原编号，产生新候选 ID，经现有 `batch-advance`、原锁定与容量核对；不得从不同修订、目录版本或整组已结束的计划重建。基线摘要仍固定原生工程目录；正式桌面/Agent 登记时 Main 另核对所选镜头依赖及网格换画候选的实际文件摘要（含本次新固定的无历史摘要素材），`mediaEvidence:"actual-file-digests"` 表示登记时完整核对，重建前再比对实际字节。显式分批推进也通过原登记的 Main 证明再次核对实际字节；若网格目录或已登记文件变化，拒绝推进，不重新绑定素材。`mediaEvidenceScope:"checked-for-this-request"` 表示本次 Main 登记、推进或重建请求核对，普通查询的登记证明只标 `registration-only`，不证明每一帧绘制时的素材版本。网格 `autoAdvance:true` 保留原生私有差量自动准备，登记及状态只标 `registration-only`，后台 Renderer 不声称逐轮验证实际素材。已登记网格的预览、观察、留存及采纳前重新核对原始实际字节证明。若 Main 原网格证明淘汰或丢失，即使 Renderer 尚留有计划也拒绝显式推进，须新编号重新登记，不借后来文件补写旧证明。文件版本变化、缺件、未核对或素材核对超出范围时，不重建原编号；注册重试不会补写旧证明，`unverified-media` 或只剩目录记录为未核对。这里不代表已看听成片。工作台「图片位移批量试演」支持普通图片指定帧 X/Y 网格、分页、逐批推进、预览、释放及重建；不会采纳或改原音。这里未扩展为跨会话永久百版归档、依赖产物组合、全场自动选角或任意配方版本。

G05 未决试映交回定位（#2114）：`series.delivery/inspect-artifact` 保留原逐集工程与影片独立核对。对已实际核对的带有 `temporaryTake` 的未决样片，仅在保存工程原路径/项目/原始文件摘要与交付版本一致、原生保存模型及当前保存剪辑出镜仍可核对、指定试映候选仍是非现用未选版且原出镜未定稿、工作台无未保存修改时，附 `handback.temporaryDecision`：原出镜的精确保存模型定位、候选 ID/名称及原未决原因。分集交付面板可沿已有保存出镜入口回到原版位置暂停，不采用试映候选、不修改母版。文件、工程或版本失效时不给定位按钮，不连带其他交付；该证据仅说明这一份未决试映，不把其他待决项、实际听感或三候选切换标成已验收。

逐集范围交回：同一 `inspect-artifact` 若能读取原成片冻结范围，附带 `handback.frozenCoverage`（精确 job/revision/attempt，冻结帧数、实际媒体证据、各出镜未核范围及原声明；`reviewRangeOffset` 翻页）。通过已有回查入口按原声明首帧查看冻结出镜，未决仍为未决；不能读取原文件、旧稿未留档或身份变更时仅报告 unknown，不从别集或后续版本继承声明。整个检查只读，原生重试入口保持单项。

保留文字手法重挂正反例（#2105）：`series.continuity` 的推荐查询可加 `includeMethodReferences:true`，取得仍获准保留的文字 `methodRef`。工作台「核对或重新关联正反例」和 Agent 用 `inspect-method-evidence {episodeId,resourceRecordId,methodRef,recommendationStyle?}` 查看已确认关联；用 `preview-method-evidence` 另填 `positiveId,counterexampleId` 比较两个独立且同一原认可范围的已有正反例，再 `confirm-method-evidence` 加本次 `expectedToken,director` 明确确认。只保存例片引用及其具体认可版本摘要，重新核对原生出场、已登记素材哈希和接收分集；不迁移文字授权、恢复被撤回的动作借用、改动旧片或启用新偏好。原文字失效／清除时关联不再可读；例片缺失、损坏、身份变化或取消认可时分列状态，不再披露无效例片的原理由。这里只证明所选登记资料和实际依赖文件，不等于播放、导演观感、Windows 安装产品或已拍新片的改动。

D05 双接点节奏让时（#2101）：现有 `editorial.cue-retime-batch.plan/apply` 仍先按原时长试完整的指定成片帧偏移，不变更导演保护区、原声、切点或其他出镜。仅当正向延迟接点与下一独立同层普通 `move` 直接重叠、1× 独占出镜且可核对整数帧，冲突中的 `secondaryOption` 列确切事件 ID、原事件摘要、所需让时帧数和前后范围。导演明确同意时才在对应步骤加 `secondary:{eventId,expectedEventDigest,maxTrimFrames}`（最多 24 帧）；从其开头让出必要帧、保留结束与原位移端点，沿用原生统一时长与平移、接点改时和保护区检查，一次只提交完整候选。手修轨、挂接、足锁、接触、对白锚、其他接点关联、速率／源相位及超保护区均不猜测；同时拒绝独立道具的正反向挂接、接手／交接／门把关系及跨切交接凭证依赖，不能仅因回执在另一图层就忽略。不足或拒绝授权则保留原版。作品序列「双接点节奏 · 原停顿优先」共用该计划，显式授权后才能跨镜试播完整候选、一次采纳和撤销；另可用原保护检查重算明确标识的带声备选，不自动借时、不修改原请求的失败状态。备选只尝试有界的小幅同向偏移或原样保留冲突接点后重算其余请求；同出镜的保留检查限于接点直接关联的正式记录，并不保证其它演出画素不变。声音依据是正式混音中的实际有声轨道配置，素材可读性和人工听感仍以试播为准。现不声称任意骨骼／角色源动作压缩、穷举全部可能演法或人工原片听看。

H09 正式调整层即时失效（#2089）：普通图片持有姿态与父子／锁定组继续沿正式缓存；跨图层的有序调整层效果不再写入被复用的目标姿态或组求解结果，而在当前镜头、当前帧的最终投影核对作用域。每个可用调整栈同帧仅求值一次，再按对象、上下层顺序和遮罩身份附着，时间键、另一个图层手改、撤销与重开不需要全量丢弃无关姿态。Agent 已有 `query / layer-visual` 的 `evaluated` 可读取实际 `adjustmentCount`、有序 `adjustments`（源调整层、可选遮罩、效果及当前参数，最多 16 个调整层和 32 个效果）与 `adjustmentsTruncated`；这不是实际像素或创作者视觉验收。定向验证比较持有图片、父子组、真实编辑器事务前后及重新解析的正式求值；浏览器像素夹具保留同一 StageRenderer 的冷热、撤回／重开对照，缺 Chromium 时不宣称实显通过。本片仅收回调整依赖漏失效，骨骼、FLA、变形、素材索引和七类任务压力的其余综合证据仍须逐项验。

全组初选与实测差异（#2115 13a/13c）：在已有 `batch-shortlist / ranking` 中改用 `allPrepared:true`（与旧 `candidateIds` 二选一），覆盖同一计划内所有当前已准备候选（最多已有百版网格规模；更大的显式计划需分组选查），不生成新候选、不自动采纳、不取图。保留逐版评分证据、重复/零差量/缺依据状态、未生成/失败/释放编号及原失败理由。可附 `diversity:{minimumDistancePx:25,minimumOffsetMs?:50}`（声音差异需明确接触声排程）：优先填满由不同已声明方向组成的合法组合，再按目标误差顺序择优，且每对已选至少满足所指定的世界锚点距离或接触声排程差异；有界确定性组合搜索修复贪心首选挡住多种方向的情况。列出同方向、近似、容量未选等原因。只有已填满或对当前有限、完整已测集合穷尽搜索时才报告 `missingDirections`；未测依据或搜索预算耗尽分别返回 `incomplete-evidence`／`search-budget-exhausted` 及实际 `unfilledSlots`，不是证明全局无解，不靠更名或未测项凑数。这里的差异只证明指定锚点/排程，不是完整表演语义差异；已落选编号仍可交正式比较/观察，释放及重建沿用原计划合同。画面、遮挡、实际试听、跨批采纳后有声导出以及多阶段预算续跑另验。

DX07 分段排练同期声（#2068）：普通连续单镜、共同帧边界与 48 kHz 整数采样对齐时，「可先看开头」的有声候选从同一次冻结正式混音截取累计开头／中段 PCM；中段按全部候选的共同已核验画格发布，播放到前一段真实音频边界才切换同源 WAV，不从头重新播放。原有完整混音、背景音乐、效果音、手工时序不改动；音频或帧失效保留已核验范围，不能将未完成画格后的声音当作可播放。复杂序列、跟拍、未整齐对齐或无法核对完整 PCM 的范围继续走原先开头／完整段的安全路径；此切片不代表跨窗口协调、复杂剪辑时钟或原片 Windows 人工听看已验收。

三版跟拍方法生命周期（M65）：现有便携比例文本仍只供明确试用。工程内的 `rehearsal.follow-method` 传当前 session、expectedRevision 和 action（list、propose{method,condition,occludedAdvice?}、approve-trial{proposalId}、activate{proposalId}、discard{proposalId}、disable{activeId}、resume{pausedId}、restore{previousId}）。猜想不自动获准，获准试用不等于启用，启用仅保存方法供新排练显式载入，不替换演员动作或自动开始任务；更新需另提议并明确启用，保留上一认可方法；停用与历史回退分开。只在本工程身份内生效，副本不继承启用权限。遮挡反例仅在本轮已标遮挡且载入对应方法时提醒，可跳过或保留原景。原始原速观感及制作收益仍需真实导演回访。

有意腾空声明：审片定位到当前出镜、角色与原生移动/角色动作事件后，用工作台「保存本次出镜故意腾空声明」，或在 `editorial.sequence` 调用 `airborne.declare`（当前 `expectedRevision`、`sequenceId`、`shotId`、`expectedTakeId`、含 `technique: {kind:"intentional-airborne"}` 的 `clue`）。声明随原生事件改时重算半开源时段，绑定当前工程/出镜/演法/角色来源与事件的非时钟内容（角色动作定义及烘焙动画源），普通撤销及工程保存重开保留；事件、对象或演法不再有效则未核验。新保存的声明还核对有效角色注册、皮肤及角色外观；旧声明保持原事件身份校验。观察回执 `editorialEvidence.techniqueSamples` 逐一标明已留档的三张相邻画格的导演声明、窗外、其他出镜、无法核验或缺帧，保存原因随声明显示。此声明不是自动脚滑/遮挡/持物/声音通过，不改变其他检查或实际动作。

- 实录逐句决策：`dialogue.recording-review.decide` 接收相同的剧本、镜头、原录音与整集起点及单个 `row`（必须是明确的对白 ID），`decision:preview|accept|decline|withdraw`。仅同说话人、明确不改意且不受保护的改编差异可进入正式单句换录；按实际录音片段和整集时间落轴。试听候选不写工程；采纳必须显式提交对应只读复核返回的 `auditionKey`，表示已经人工试听核对该句、录音内容版本和范围（并非自动证明人听过）。退回保留该条实录证据且不改对白；采纳使用正式字幕、录音和口型服务。撤回提交原采纳行与原录音身份，当前演法及本句范围仍需吻合，其他句不受影响。忠实或未决行保留原稿，不自动识别或改剧情。工作台“按实录逐句校对”也可对原录音裁切范围直接试听。

未决出镜原速试映（#2100）：当前已保存的普通作品序列，可在出镜的「未决演法原速试映」或 Agent `editorial.sequence / take-audition {expectedRevision,sequenceId,occurrenceId,takeIds,atMs,reason}` 选定同一未决出镜的三个不同非现用候选，以作品毫秒为共同起点。打开原版与三个候选的正式产品预览，切换时停止旧声并保留同一播放位置，继续播放使用该版原生声画；已有选版/定稿、缺失候选、超出取段及摄影试剪不能冒用。关闭不采纳、不写历史、不更改导出冻结版本。正式采纳仍走原有作品出镜演法选择，单版未决有声文件仍走原冻结样片出口；原始试映和观感不自动认定已看已听，重开从仍保存的候选重新进入，不把试映状态写成正式选择。

同会话测量预算续跑（#2115 13d 的局部实现）：`ranking.allPrepared:true` 可再指定 `maxNewMeasurements:0..100`。同一排练计划只保留一套确切的原生测量依据（镜头、角色/图层或骨点、源帧及可选接触声的镜头/cue/clip），按候选实际身份与版本复用；相同原生差量的已测代表不随偏好方向重排或后来准备的等价候选改变，保留实际代表与重复编号。目标点、期望声偏移、尺度及权重变化用既有实测重新评分；已测代表释放后仍存在的等价候选也须取得自己的当前版本证据。变更取样依据时清空旧测量；释放重建的候选必须实测，工程 revision 改变拒绝续用。回执 `ranking.measurement` 分列本轮新测、复用、未测候选、是否按预算停住，以及是否仍有未生成/未测范围（暂定初选）。下一次明确提交同样依据及新测额度只追剩余，零额度只重排已有证据；未取得的证据保持未知。只保留当前编辑器会话，不跨退出重启，不自动采纳，不承诺实际连续声画、时间/图片总额或跨导出预算续跑。

局部反应声风格盲比（#2097 M56①②）：在已有导演意图试演中选「局部反应声」或使用 `rehearsal / style-sound-start {expectedRevision,shotId,dialogueId,clipId,segment:{startMs,endMs},inheritedStyleId,inheritedReactionMs,exceptionDelayMs}`。导演明确指定独立音效及其局部戏段；自由版保留原时点，继承版只借已保存本地规则的反应延迟（从实际绑定录音的退出点计，非字幕终点），破例版使用指定延迟。三版须各自不同且完整落在所选区间，关联／锁定／对白／定稿或不完整音频不擅自移动；原机位、角色、台词、其他声音和默认规则不改。复用正式有声盲看、本人填写观察、揭名及确切局部候选采纳、Undo/保存重开，可保留本次导演取舍及原声退出点和区间回执。工作台也复用已有获准旧戏检索与观察，导演自行选择近期相似戏及说明回扣/避免重复；Agent 可选传 `comparison:{selection,token,relationship:"callback"|"avoid-repeat",note}`（selection 为已有整镜获准的原戏范围，token 由原搜索定位返回）。Main 在登记和采纳时核对实际来源及许可，变化即拒绝；同时固定所选原声各片段及反应音效的已登记摘要并核对实际文件，采纳时重新核验，即便允许其他历史素材不完整也不能跳过这两类原声。不会补写旧证明；不复制旧动作、旧音效或旧画风，无来源只报告本地规则，系统不代判相似/听感。此切片不是自动视线生成或实际导演听看通过；作品揭晓顺序的单独借用与完整陌生戏验收分别追踪。

局部目光风格盲比（#2097 M56①②）：排练选择「局部目光」，或调用 `rehearsal / style-gaze-start`，明确 `shotId,layerId,targetLayerId,originPartId,headPartIds,eyePartIds,cueFrame,segment:{startMs,endMs},holdFrames,headTravel,eyeTravel,inheritedStyleId,inheritedReactionMs,exceptionDelayMs,expectedRevision`。自由版完全保留原表演；继承与破例版分别从导演指定的线索帧加保存的反应延迟或本次延迟（按项目帧格）起，用已有正式分件目光规划器写可编辑部件位置键。保持相同停留帧数、目标、幅度、原机位和声画；不跨区间保护/恢复帧，不覆盖已有冲突键，无法定位目标则不生成。可如反应声提供获准旧戏 `comparison`，Main 登记与采纳前重新核对原戏权限和来源，到期或撤销时拒绝；不从旧戏复制画稿或自动认定相似。原版/两个候选均须人工盲看并记观察，按段采纳后普通 Undo 或保存重开。镜头须先明确保存机位模式（旧镜头的全局自动机位偏好不作为隐式假定），仅适用于当前可编辑分件演员与明确目标的正式几何规划，非像素级遮挡识别、艺术评分或真人验收。

同段声画风格盲比（#2097 M56②）：选择「同段声画：逐项取舍」或调用 `rehearsal / style-scene-start {expectedRevision,shotId,sound,gaze}`，其中 sound / gaze 分别使用上面反应声 / 目光的字段（不含 kind、expectedRevision），两者须明确同一镜头、区段、继承规则及反应节拍。沿用两个正式规划器的局部变化并检查组合无冲突：对照原版、两项继承、仅改变声音或仅改变目光节拍的两种破例、仅留一项的两种版本，共六个匿名候选；不加评分或未经盲看就采纳任意拼接。导演能因“太满”只选一项或全不选；正式采纳按原生历史保存，可 Undo 后重选。两个变量各自可带获准旧戏 comparison；同一来源无需重复选择，不同来源分别核对，任一授权/原戏版本变化、所选原声或音效实际字节变化，均拒绝未确认的整个盲比组继续写入。不会改变其他演员、画稿、台词、机位、原戏或长期规则。

分段风格取舍（#2163）：新采纳的机位、反应声、目光和同段声画风格在既有导演回执记下实际选择、来源说明/规则 ID、镜头与时间区间，原生变化保留原值及采纳值。查 `director.review / list|detail` 或工作台采纳历史；预览 `reverse`，有后来修改时可明确 `preserveConflicts:true`（正式写入需 operationId），只撤仍可安全撤回的完整通道，冲突及其同通道依赖保持。可按撤回回执 `restore`；另选风格须先明确撤回再进行新盲比，并非自动重算或一次原子切换。旧无风格身份的回执沿用原合同，不猜测来源。

**普通位移组合（F-M3 局部）**：`layer.keyframe` 的 `edit.kind:"compose-position"` 选择同镜普通图片源 `firstLayerId/secondLayerId`、`startFrame/endFrame` 与目标的 `targetStartFrame`。可选 `secondStartFrame` 指定相同长度的第二原区间；同图层两段必须显式指定且不重叠，目标允许同一源图层严格晚于所有原生键的空白尾段；`mode` 为 `override`（动作二）、`add`（相对位移相加）、`blend`（仅此模式传 0–1 的 `weight`）、`off`（原样）。`preview:true` 同一规划无正式写入，返回实际冲突属性和有界原生帧采样键；正式应用一次事务，原动作不写。支持普通 X/Y、旋转和正比例缩放，相对各源首帧（缩放为相对倍率变化，叠加/混合后乘目标基准倍率），最多 97 个采样帧且末帧后须有恢复保护帧；同图层空尾继承真实前置保持值。显隐不是连续变换，不混合/推断显隐；不承诺亚帧曲线等价，也不自动覆盖已有键、父子/遮罩/接触或共享演法。已有第二抖精确返工与普通动作借用照旧。

**有限本地工程副本封存**：`project.save-as` 可显式传入 `sealPackage:true`；仅接受已保存、当前工程身份与修订一致且没有活动或结果未知生产、没有活动导出的副本。副本沿用原生复制事务，在正式发布前核对原保存清单和每个注册素材的实际源/副本字节；不扫描任意文件、缓存、恢复凭据或账户状态。封存结果为 8 MiB 上限以内的 JSON 清单及 Base64 字节，含源工程/独立副本 ID、原修订、每个文件相对路径与 SHA-256。`job.status` 返回 `packageRef`，在原会话及工程身份下用 `job.result.read` 的 `kind:"project-package"` 和原 SHA-256 有界读取，范围查询不重新复制。无引用则不表示目录可直接读取。封存同时将原始字节独占写入显式选择的新副本目录中的 portable-project-seal.json，完成回执单独给出 `packagePath`。重启后须重新认证 CLI 并明确选择该文件及原 SHA-256，通过下方本地封存读取领取；缺失、替换或摘要不符时拒绝，绝不重新复制工程。封存本身不转移生产授权或活动锁、不提供生产续作或批次暂停证明。接收独立副本见下方本地封存副本接收。

**当前同基线跨批合版（F-P4 局部）**：`rehearsal` 的 `action.kind:"combine-batches"` 传 `expectedRevision,label,picks`；每项为 `{setId,candidateVersion,pick:{candidateId,paths|scope,retime?}}`，至少两组不同的已就绪普通显式批次原始候选。要求同工程实例、完全相同的当前基线及镜头范围，继承所有来源批次的锁，走原有合版冲突报告和随动求值；回执标明来源批次、候选与版本。正式工程不因合版而改写；返回独立 `setId` 后使用既有 compare/preview/observe/confirm/release，原批不被迁移或释放。跨批只对应当前正式版本，不留存或派生旧授权；当前不接素材换源、网格或特殊授权候选，媒体证据仅目录基线，非实际字节/像素/有声验收。原单批合版行为照旧。

全组初选的阶段回执（#2182）：在原有 allPrepared 或 diversity 排名返回的 screening 之外，observationProposal 分列准备、原生测量与观察阶段的编号，包内 pixelCheckedIds / audioListenedIds 不冒充实际取图或试听。nextKeyframe 是对已选候选的同一正式 observe 命令参数建议（需要调用者提供新 jobId，按当前 revision 和 candidateVersions 核对，不自动执行），每版只建议一个确切采样帧。接触声仍以原排程为证；continuousSound 在所有入选版的 cue 和实际/期望声起点均明确且共用窗口不超过 24 帧时给出同版本正式连续观察 action（新 jobId、明确首尾邻帧、contactSound 审查、最多实际建议画格数），越界或超预算则明示不可建议，绝不截短当作通过。只有调用者明确启动才取画和同期声，实际留存与试听分别核对，不能由时间测量推断实际听感。桌面普通图片网格也可按 12 项新测预算初选或零额度重排，从同一正式观察控件读取原 job、取消及复核；网格没有声明表演方向，不宣称五种真实不同方向。

原著因果缩短：`script.causal-cut` 同一 session/revision，`action:{kind:"plan",request:{sourceId,review,operationId,sourceOutMs}}` 使用已明确选择的原著 review，返回只读 receipt。当前仅普通末次出镜、全部既有线索/揭晓/知情时间不动、无独立手修/定稿/复杂时钟或受保护声画事件时支持缩短；还可以用同一 request 的 removeOccurrence:true 替代 sourceOutMs，仅当连续末场是完全相同的普通重复出镜，且全部明确原著定位均在保留副本/其他不受影响出镜中时，从正式剪法移除重复末场。唯一场次、必须保留的原著线索、存在已保存派生序列/跨镜证据依赖的来源剪法及已有版本/手修不删；原始镜头保留，撤回精确恢复被移除出镜。迁移与并角不猜目标。明确采纳用同一 request、`kind:"apply",expectedDigest:receipt.beforeDigest`。撤回 `kind:"withdraw",sourceId,operationId,confirm:true` 校验留存记录及现有剪法，保护后续手修；原镜头不删除，保留原版或未通过预检均不写。真实媒体与导演验收独立。

**差量读回恢复（#2181 局部）：** 同一个正式任务、当前已接收底图仍存在时，如果收到的差量底图编号或尺寸与已接收底图不合，拒绝该差量，仅对当前请求重新读取一次完整 RGBA（不向渲染器提供底图编号）；旧画格不写。若底图已失效、完整读回期间视觉环境代次发生变化（例如字体/GPU环境变化），或第二次仍返回差量，拒绝该请求，沿用原有整帧/任务恢复机制。回执分别记录被拒差量字节和完整读回次数；无合成证据时记录未知，已有裁框证据则保留。未证明整景重绘、跨版本底图修块或持久局部损坏的像素等价。

**本地封存副本接收（F-P6b 局部）**：使用正式副本封存文件或从原封存引用领取完整 JSON 字节后，`project.handoff` 仅在已认证的 CLI socket 使用当前 `sessionId`（不开放 Renderer 任意本地路径），`action:{kind:"inspect",packagePath,sha256}` 核对确切封存摘要、原工程/副本身份、逐文件摘要和注册闭包，不返回文件内容。通过 `action:{kind:"read",packagePath,sha256,byteOffset,byteLimit}` 每次重新验证完整封存摘要及文件闭包后领取最多 48 KiB 的原始字节，返回原/副本身份、原修订、总量及下一偏移；跨进程不依赖旧 job map。明确选择 `action:{kind:"receive",packagePath,sha256,parentDirectory,projectName}` 创建新独立工程身份，既有目标绝不覆盖；旧系列登记不会被复制为新机的生产操作身份。源工程及已完成副本独立，目标工程在原生工程中心打开；不复制恢复目录、可执行生产任务或授权。默认回执标记 `operationState:"unknown",resumeAvailable:false`，没有原任务结果证据时不盲目重放。本路径仅支持现行 8 MiB 封存格式，不代替甲乙端生产续作、冲突合版或跨设备授权。 接收事务保留原封存字节和本地接收回执。重开后使用 `action:{kind:"inspect-received",projectRoot,projectId,sha256,operationIds?}` 核对收件工程身份和原封存摘要；没有已封存源进度的原操作 ID 标记未知、只向原持有人补查，不能触发重做或付费。可选 `latePackage:{packagePath,sha256,shotOffset?,assetOffset?}` 比较同源较新封存、本地已保存镜头与接收时基线；每页最多64个镜头/素材，素材状态来自受限实际文件字节。冲突、缺失和未知均只列回执，不覆盖任一工程或改变生产状态。不将本地回执当成来源签名、跨设备授权或完整工程等价证明。

已停止的原生生产检查点可显式选入封存：在当前工程已保存且空闲时，向 `project.save-as` 增加 `sealPackage:true, sourceOperationId:<原操作 UUID>`。Main 从本机恢复 owner 读取该工程、该原操作的真实停止/取消检查点，重核已有原生结果证据，选出单元、依赖、原请求/任务 UUID、计划/检查点摘要及确知素材绑定，不复制原计划、日志、路径、凭据或可执行续排队列。接收端标记 `productionState:"source-progress-only"`，`sourceProgress.units` 区分原端 verified/partial/unknown/unstarted/failed/cancelled；逐项重新验证已知直接素材字节，缺件或变更只标记涉及的绑定项，并在恢复原字节后重新核验。未知只查询原 owner；未始项须取得目标端明确授权；来源回执或摘要不等于可信来源签名、完整依赖闭包、目标成果已证实或续作许可。后续同原操作同计划的封存只读比较原端回执变化，不覆盖本地成果。当前仍不自动认领、续排、付费或恢复外部成片；未选择分离清单时，8 MiB 自包含封存上限和整包字节闭包仍保持。

**分离素材清单（可选 v2）**：在相同保存/空闲守卫下，`project.save-as` 增加 `sealPackage:true,splitManifest:true`，仍使用同一个原生封存 writer/reader。清单文件上限 8 MiB，逐个实际核对源工程及副本的托管素材 SHA-256 与长度（单文件至多 64 MiB，唯一文件合计至多 512 MiB），不在 JSON 内复制素材字节。源端用 `project.handoff action:{kind:"inspect",packagePath,sha256,assetOffset?}` 分页确认素材 ID/摘要/长度；`action:{kind:"read-asset",packagePath,sha256,assetId,byteOffset?,byteLimit?}` 每次重新核验实际整份文件的字节身份，并最多领取 48 KiB，同一文件的不同 ID 不改变证明。仅在接收者明确选择 `action:{kind:"receive",packagePath,sha256,parentDirectory,projectName,allowMissing:true}` 时接收分离清单，正式工程使用新身份且初始素材缺失；不将清单摘要当作已接收字节。通过 `inspect-received`（可选 `assetOffset`）独立核对本机素材实际字节与各已知单元依赖。Main 确认未追踪任何打开编辑器（不依赖路径拼写）时，`action:{kind:"restore-dependency",projectRoot,projectId,sha256,assetId,assetFile}` 只恢复由原封存和当前目录共同定位的缺失文件，核对完整文件真实摘要和长度，对正式应用并发使用原有原生独占链接发布模式（提交前后核目录/文件身份，异常外部路径竞争不支持且不清理未知所有权）；可先从源端分块组装至明确选择的本地文件。已验证文件幂等，冲突/重定向/不符的文件拒绝，不替换现存内容、原工程或旧交付。恢复后受影响依赖重新验证，未知原操作仍只查原 owner，目标端没有自动授权或执行；未开放联网、任意目标写入或自动跨机同步。

**显式本机认领与续作（受限正式路径）**：在选定的原生停止检查点中，只有独立、确证未开始且没有原派发 ID 的普通单图片图层（有正式原始 SHA 的 PNG/JPEG、未定稿且无 FLA/衍生素材特殊元数据）数值根关键帧修订可以封存一项可续作的选择（精确镜头/图层/素材 ID、数值、时点、属性、原生 baseline 与保存范围摘要）。不转移原计划文本、备选项、绝对路径、会话凭据或原操作许可；已完成、未知、取消、有未证前置或复杂约束的单元均不可认领。接收者检查 `inspect-received` 的 `sourceProgress.units[].continuation` 及 `targetClaim`（仅来源推导目标操作 ID，未核对本机认领状态）后，显式发送 `project.handoff action:{kind:"claim-unit",projectRoot,projectId,sha256,sourceOperationId,sourceUnitId,authorize:"claim-unstarted-unit"}`。Main 独立核对保留封存、目标已保存镜头/图层范围及实际依赖文件；冲突、缺件拒绝，未启动任何项目变更。成功只在现有原生生产恢复 owner 原子创建新的目标本机 stopped/pending 单元检查点，操作 ID 由接收项目+原操作+原单元确定；同一认领重试查询原目标检查点，不再新建或执行。认领阶段不借用源端会话的 revision（本机离线检查点 baseRevision 为 0）；在目标编辑器打开并保存后，以实际当前 session/revision 显式调用原生 `production.resume` 继续。Main 再次核对相同封存、目标范围及实际依赖；正式 Director 写入和 History/回执机制沿用现有生产 owner。已执行、未知、取消项不得重放，完成后应读取目标 `production.status`/reconcile；源工程与源操作保持独立，迟到结果仍只比较，不覆盖。此能力仅限上述已核验的数值根关键帧，不代表跨机签名授权、批量接管、收费/外部媒体工作续排或完整复杂计划迁移。

**显式暂停原生依赖排练（#2164）**：活动的、尚未失败且每步可独立核验的 `start-sequence` 依赖计划，可用 `sequence-retain` 带 `pause:true` 在已完成的同步步骤边界停止并留存原有成功证明。成功回执后，`sequence-status` 显示 `paused`，在原工程目录 `sequence-recall` 返回 `paused:true` 及可复用步骤。以新计划 ID 执行 `sequence-continue`（暂停不是失败，不接受 replacement）；重新核对原键和素材身份，只重算失效或未执行的步骤，所有候选仍须原有正式确认。留存失败时可用相同 set ID 重试留存，不自动重发。此路径不支持运行中断后的自动检查点、任意生产操作或未知写入的自动恢复。

**初选检查点（#2190 局部）**：当前已登记网格的全组 `batch-shortlist` 可明确传 `retainScreening:{receiptId,expectedRevision}`。同一工程实际目录通过现有排练草稿存储保存原基线、候选测量、当前预算/待测和准备进度；先持久登记结果未知的编号，再执行测量；超时、失联或留存失败后，同编号不可重测，结果未知的记录不能删除或当作成功。已完成的同编号不同请求拒绝，完全相同的重试只读历史。重开后用 `batch-screening-recall:{receiptId,expectedRevision}` 查询；可选 `weights:{geometry,sound?}` 对原来实测或证据不足的点/声钟按原测量重新算权重（非重新测量，不产生新的五版名单）。普通历史读取仍不证明素材当前有效。对同一已保存工程、同一应用版本和原本实际素材 pin 均吻合的最新完整 checkpoint，显式加 `verifyResume:true` 可重新绑定原候选 ID/版本、原生差量、未准备行与测量游标；重新打开后的 revision 可以不同，但工程内容摘要、真实素材字节及实际工程目录必须匹配。新回执覆盖旧游标，更新的未知请求阻止旧 checkpoint 恢复。仅重建私有候选投影并核对原实测结果，不重复执行已准备的编辑，也不重新测量；随后用新 receiptId 继续剩余实际测量。初选回执 `restartCheckpoint:"retained"|"not-retained"` 区分是否留有可恢复计划；超出原存储预算、未保存工程或未知素材仍保留历史记录，不冒充可恢复。恢复回执无旧观察授权，绝不会自动取图、试听、重新执行未知请求或采纳。可显式指定 `ranking.maxMeasurementMs` 在安全候选边界按本轮真实运行时间停止，或非多样性硬约束排名使用 `ranking.stopAtError` 在已获得请求数量的阈值内候选后停止；`measurement.stopReason` 区分次数、时间及收益，继续用新回执核对剩余项。已有像素和同期声 job 的跨进程留档及累计取图预算仍未接入此 checkpoint。每工程沿用有界草稿存储责任，独立的初选回执最多24个，每个256 KiB；明确不再需要历史回执时，使用 `batch-screening-discard` 加原 requestDigest 释放对应空间；先释放同组较早回执，最后才能释放最新成功回执，以免丢失高水位并回退游标。

原著道具修订只读比较（#2195 局部）：`query` 的 `kind:"script-source"` 可独立传 `propRevisionReview:{causalReview,compare,occurrenceId,targetId,sourceAssetId,replacementAssetId}`，选择原保存版本中作者明确关联的 picture/prop cue。返回改动摘录与关联伏笔、已明确绑定影响、未绑定同名 ID、原生换源候选（普通单次出镜、同尺寸已登记道具）或保护原因。界面原著因果面板同用此比较；目录摘要不是实际文件证明，此只读比较不持久化新绑定或替换正式图层；可从明确的局部修订命令采纳，见下方。

**初选观察交付（#2182）**：初选 `nextKeyframe.action` 现直接包含与 candidateIds 同序的 candidateVersions；填入新的 jobId 后提交正式 observe，编辑器与 Main 都核对候选版本，过期不进入采集。查询原 jobId，正式观察回执包含 setId、shotId、revision、逐版版本及经文件身份核对的离散 retainedFrameCount，缺失文件不计。这是原任务留档证据，非人工查看、实际显示或听感证明；不自动查阅/采纳，不恢复已经释放的候选。

**已留存初选的累计真实观察预算（#2223/F01b）**：仅在完成初选 checkpoint 后，明确提交原正式 `observe` 动作并加 `screening:{receiptId,imageLimit,timeLimitMs}`，指定候选 ID 与版本、原镜头、独立准确帧或普通连续镜头窗口。首次预约固定该组累计上限，Main 在启动实际作业之前持久预约，不重新执行同 jobId；后续明确观察应继续引用当前最新初选回执，不能借更换回执重置预算。无效帧、重复帧和超出成像总预算先拒绝预约；原生同步明确拒绝且原任务未登记时仅记录 not-admitted（零消耗、该编号仍不得重放）。数量按已预约画格保守记账，已核对输出画格数及真实主任务耗时单列，时间预算按安全任务边界决定是否继续（单个已获准任务可超预算完成），未知/未核对任务阻止继续预约。已取得的等同版本离散画格不重复请求；连续同期声窗口可独立核对。默认不自动运行任何观察；未启用此预算的其他观察仍按原合同使用。

用 `batch-screening-observation:{receiptId,jobId,expectedRevision}` 核对原作业，Main 校验原作业范围、真实冻结素材版本及正式输出所有权，通过读取实有 PNG/WAV 记录准确候选/时间、SHA-256、同期声时长与实际作业耗时。同期声有文件仅为 retained-not-listened，不宣称听过。回执不暴露私有文件路径、会话路由或原生差量。回执重开后可读历史已经核验的字节摘要及累计预算，临时画音文件本身不跨进程恢复，不宣称当前仍可播放；原进程未完成核验的任务继续显示结果未知，不盲目重渲染。该阶段仍需显式调用，图片位移批量试演工作台可显式勾选留存初选与累计观察预算，按已留存清单点击确切版本的正式观察按钮，待原作业核对后才继续；查看留存初选、核对并恢复使用同一 Main owner，不输入内部编号。仅重排可在恢复后零新测量产生当前名单。未知任务不自动重放，历史摘要不表示原临时画音仍可播放。累计图像预算前的既有独立作业记账、跨机器原片及真实听感不在本入口交付范围。

原著道具局部修订：`script.prop-revision` 同一 session/revision，`action:{kind:"plan",request:{sourceId,operationId,review}}` 使用 script-source 的 `propRevisionReview` 原参数并返回预览 receipt。明确选择后用 `kind:"apply",request,expectedDigest:receipt.beforeDigest,confirm:true`；Main 必须实际核对新旧工程内已登记道具图片摘要，Renderer 只接受 Main 专用核验命令。当前支持单一普通出镜的明确道具 ID，既有定稿、手修、复杂关系、其他来源或未定位提示保留原版；全局原著版本不变，打开 script-source 可核对局部版本记录。撤回 `kind:"withdraw",sourceId,operationId,confirm:true` 重新核实际文件并对原生数据做精确恢复检查，保留后续手修；普通 Undo/Redo 同时处理道具和版本记录。同一来源可逐项采纳最多 24 条明确实例修订；后续同实例需传 `review.baseVersion` 等于该实例当前局部版本，并以实际当前素材作为源。同版不同实例须独立确认且来源版本、版本摘录证据一致；不同来源路径无法证明等同或已知旧版回退时保留原版；相同操作重复核对不再写入，已由后续版本替代的旧操作拒绝重放。按采纳逆序逐项撤回；手修改变证明时不自动覆盖，保留原著全局版本及旧成片。复杂多目标原子替换、后手修自动合并及实际画质不在此闭环。

原著因果确认绑定（#2187）：`script.causal-binding` 同一 session/revision，`action:{kind:"plan",request:{sourceId,sourceVersion,sequenceId,operationId,binding:{clueKey,cueIndex,occurrenceId,shotId,takeId,targetId,role,mustKeep,reason}}}` 只读预览原生定位及版本摘要。明确确认以相同 request 及 `kind:"confirm",expectedProof:receipt.proof,confirm:true`；Main 对普通图像实际托管摘要作核对，原生命令再次核验定位并以一次 Undo 写入原著来源。查询已确认绑定即使省略本次 bindings 也保留；手修、换源或版本变动导致原绑定 unknown，不以同名对象替代，也不因调用者改写 mustKeep 而取消既有保护。明确撤回 `kind:"withdraw",sourceId,operationId,confirm:true` 仅撤销该绑定，不改写原著原文、镜头、素材或既有局部版本链。定位是原生对象/版本证据，不证明实际像素、声音听感或因果真值。

依赖续排原生角色组输出（#2164）：已有 `start-sequence.steps` 的数字键输出之外，`layer.controller.create-and-bind` 可显式声明 `outputProperty:"controllerLayerId"`，只接受实际新建的普通控制层及其精确角色实例、原生绑定。后续同镜头 `layer.edit` 的 base/absolute x、y 变换明确引用该 producerStepId/property，所写 layerId 必须是同一已声明控制层，运行时核实际对象版本和最终原生坐标。留存、续排、采纳共用原混合步骤证明；不按名字/数组位置匹配，不自动复用已有控制层，不写共享定义。复杂父子、锁、演法/定稿、其他非独立对象生产仍保留原显式排练路径。

原著/审片有意漏接（#2172）：`editorial.sequence` 的 `miss.declare` 使用当前 session/revision，`action:{kind:"miss.declare",sequenceId,shotId,expectedRevision,expectedTakeId,clue:{occurrenceId,frame,category:"binding",expectation,note,layerId,technique:{kind:"intentional-miss",relation:{propLayerId,handId,gripMarkId,startFrame,endFrame}}}}`。layerId 为实际接手角色实例；handId 为其明确语义手骨，gripMarkId 为指定道具握点。帧段为同一出镜的有界半开作品帧范围。正式 `continuous.editorialReview` 使用同一 clue 读取当前声明，版本、出镜、演法、源对象或登记素材变化为 unavailable；邻帧按本身时刻报告。声明不是接触、距离、像素或听感实测，`geometry:"unverified"`，不豁免其他演员、脚滑、掉脸、另一道具或同期声检查。

相邻出镜原生连续性核对（#2170）：已有跨剪法三帧 `continuous.editorialReview` 的 clue 可加 `continuity:{left:{occurrenceId,shotId,takeId,actorLayerId,boneId,prop:{layerId,gripMarkId}},right:{...同字段},tolerancePx}`。prop 可在两侧同时省略，核对关节即可。clue.frame 必须是右侧实际入镜第一帧，clue.occurrenceId 为 right.occurrenceId；明确核对 F−1 与 F。当前仅普通相邻硬切、同源关节及普通位图道具握点；转场、复杂时钟、身份/演法不一致、缺帧或不可用坐标为 unavailable。候选 receipt 的 editorialEvidence.continuity 保留两侧实际作品/源镜时刻、场景关节和握点、原生持有者及相对坐标差。within-tolerance/difference 只是指定几何容差比较，非接触、像素、画质或声音听感结论；同期声仍依现有实际留存状态，不把编写时钟当作已复听。

原著独有末场画面因果迁移（#2192）：在现有 `script.causal-cut` request 选定唯一普通末次出镜、`removeOccurrence:true`，额外指定 `migration:{bindingOperationId,target,atMs}`。bindingOperationId 必须是该末场正式已确认的普通道具（prop）picture 绑定（知情、动机、揭晓/兑现等角色不迁移）；target 为保留出镜已存在、同一原著来源及登记位图、同一 cue/role 的完整 MuseCausalBinding，atMs 是明确的新作品提示时刻。只读 plan 返回移除出镜和 before/after 绑定；正式 apply 通过 Main 实际文件摘要核验后在一次 Undo 内删除出镜并更新该绑定的局部时钟，原著原文、章节、原提示时刻和源 Shot 均保留。不得降低 mustKeep、猜测其他剧情、截断独立声画、移动知情/揭晓或破坏定稿/手修/跨镜依赖；不满足条件保留原版。明确撤回整次剪法恢复原出镜和原绑定；不允许把归属该剪法的绑定单独撤回。GUI 提供具名目标出镜、同素材对象和明确作品时刻选择，不需手填 ID/JSON。复杂中部删场/并角和实际导演知情验收尚未覆盖。
