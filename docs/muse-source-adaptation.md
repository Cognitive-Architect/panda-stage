## Muse：原著依据和局部增量（M57–M60）

`script.plan` / `script.apply` 新建排演可附 `adaptation`：作品 ID、原著版本、已读边界、获准保存的短段、注明来源的事实/证词/推断/改编/别名，以及原著到剧本块（可细到对白序号）的取舍。令牌前仅预览；原著不作为剧本指令执行，不下载或自动读取整本。保存后在现有「更新已有剧本」内查原句和矛盾说法，或 `query {target:{kind:"script-source",sourceId,text?,shotId?,dialogueId?,compare?},snapshot}`；`snapshot` 为正式工程会话守卫。证据中的五种泄底渠道是已录入的标记，缺证据显示未知，不冒充播放器实测。

`compare:{workId,version,replacements,removedKeys}` 只列主动提供的新段或移除项；没提供的段不视为删除。报告出受影响线索、镜头及保留的刻意偏离/定稿/手修，纯查询不写工程。确认仅更新已绑定对白时，可在 `script.plan.update.sourceRevision` 传同一个比较请求，并显式指定输入块和对白的正式对应 ID；用令牌确认时不可追加改编证据或来源修订范围。沿用既有 Genesis 局部返工的差异预览、确认令牌和撤回。未绑定镜头、素材与线索仍需人工比较，不会自动发布或改写已有成片。

获准摘录的五类陈述可显式附 `story:{at,subjectId,speakerId?,relatedIds?,threadId?}`。剧情时点独立于卷章、摘录位置和已读边界；稳定身份 ID 不按同名或别名自动合并。查询原句、身份或证据组时，在已有获准摘录范围内同时列出同组陈述和原句（镜头过滤仍限制范围），不推断矛盾真假；旧陈述未标注的时点仍未知。此能力不代表整部长篇已导入或已读。

长篇分段续读：现有「更新已有剧本」的原著长篇目录与正式桌面 `source.archive` 共用本机私有阅读档，传当前 session/expectedRevision、workId、精确 version 和 action。list 按有界页扫描标题/获准文本，仅返回目录；append 传 expectedRevision（阅读档自身版本）、title 和获准 segment，`retain:'excerpt'` 保存明确获准的 text（每段至多5000 UTF-16字符，位置按 Unicode 字符计），`retain:'citation'` 仅留允许引用；at 的起止为连续全书位置，从1开始，卷/章/场景明确。版本各自记录已读边界；段位长度不符、缺段、旧版本和并发更新拒绝，不自动越过未读。select 仅传选中至多24段的获准摘录及独立引用，75000字节上限，不外发、不读取未提供的整本，也不把引用冒充原文。保留段按内容摘要核验，本机物理工程身份隔离，原始获准文本与实际安装验收单列。

从选段到新分集（#2099）：完整 Genesis「选择原著依据并绑定当前剧本」可从已经保存的原著版本明确选择摘录，或粘贴长篇阅读目录返回的获准选段 JSON（仅引用不充当文本，手工粘贴不假定服务器授权）；逐条绑定当前镜头／准确台词序号，填写保留、改编或镜头级删减及依据，再使用既有正式预览、查背景/演员/道具/录音缺件及确认。文本更改使旧序号绑定失效，需重新确认或明确移除；未生成的链接单列，不自动确认漏项。Agent 使用带当前 session/instance/revision 的 `query:{target:{kind:"script-source-selection",sourceId,excerptKeys,mode,links}}` 返回同一正式改编数据（旧分集绑定不会自动继承），配合 `query production-needs`、`script.plan` 的 adaptation 与返回的 planToken，随后 `script.apply`；未绑定项在 preview 的 unboundLinks 显示，未明确允许部分确认时不应用。本次只生成新分集，保留原工程内容与另一个分集来源。已保存剧本可从具体原生 shotId/dialogueId 或明确的镜头级删减依据 bindingIndex 回查原句与原因，精确回查同时分开显示初始留存摘录与绑定当前采用的版本及累积替换/移除状态；旧原文不冒充现行版本，查询限定精确镜头/台词及绑定，不扩大到其它摘录。长篇坐标允许至 40000000 位置与私有阅读目录一致，摘录数量和总字节原有上限不变。此处不自动生成剧本、不推断改编意图，也不代表真实创作者动态分镜验收。
