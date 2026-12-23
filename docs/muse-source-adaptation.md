## Muse：原著依据和局部增量（M57–M60）

`script.plan` / `script.apply` 新建排演可附 `adaptation`：作品 ID、原著版本、已读边界、获准保存的短段、注明来源的事实/证词/推断/改编/别名，以及原著到剧本块（可细到对白序号）的取舍。令牌前仅预览；原著不作为剧本指令执行，不下载或自动读取整本。保存后在现有「更新已有剧本」内查原句和矛盾说法，或 `query {target:{kind:"script-source",sourceId,text?,shotId?,dialogueId?,compare?},snapshot}`；`snapshot` 为正式工程会话守卫。证据中的五种泄底渠道是已录入的标记，缺证据显示未知，不冒充播放器实测。

`compare:{workId,version,replacements,removedKeys}` 只列主动提供的新段或移除项；没提供的段不视为删除。报告出受影响线索、镜头及保留的刻意偏离/定稿/手修，纯查询不写工程。确认仅更新已绑定对白时，可在 `script.plan.update.sourceRevision` 传同一个比较请求，并显式指定输入块和对白的正式对应 ID；用令牌确认时不可追加改编证据或来源修订范围。沿用既有 Genesis 局部返工的差异预览、确认令牌和撤回。未绑定镜头、素材与线索仍需人工比较，不会自动发布或改写已有成片。

获准摘录的五类陈述可显式附 `story:{at,subjectId,speakerId?,relatedIds?,threadId?}`。剧情时点独立于卷章、摘录位置和已读边界；稳定身份 ID 不按同名或别名自动合并。查询原句、身份或证据组时，在已有获准摘录范围内同时列出同组陈述和原句（镜头过滤仍限制范围），不推断矛盾真假；旧陈述未标注的时点仍未知。此能力不代表整部长篇已导入或已读。

长篇分段续读：现有「更新已有剧本」的原著长篇目录与正式桌面 `source.archive` 共用本机私有阅读档，传当前 session/expectedRevision、workId、精确 version 和 action。list 按有界页扫描标题/获准文本，仅返回目录；append 传 expectedRevision（阅读档自身版本）、title 和获准 segment，`retain:'excerpt'` 保存明确获准的 text（每段至多5000 UTF-16字符，位置按 Unicode 字符计），`retain:'citation'` 仅留允许引用；at 的起止为连续全书位置，从1开始，卷/章/场景明确。版本各自记录已读边界；段位长度不符、缺段、旧版本和并发更新拒绝，不自动越过未读。select 仅传选中至多24段的获准摘录及独立引用，75000字节上限，不外发、不读取未提供的整本，也不把引用冒充原文。保留段按内容摘要核验，本机物理工程身份隔离，原始获准文本与实际安装验收单列。
