## Muse：原著依据和局部增量（M57–M60）

`script.plan` / `script.apply` 新建排演可附 `adaptation`：作品 ID、原著版本、已读边界、获准保存的短段、注明来源的事实/证词/推断/改编/别名，以及原著到剧本块（可细到对白序号）的取舍。令牌前仅预览；原著不作为剧本指令执行，不下载或自动读取整本。保存后在现有「更新已有剧本」内查原句和矛盾说法，或 `query {target:{kind:"script-source",sourceId,text?,shotId?,dialogueId?,compare?},snapshot}`；`snapshot` 为正式工程会话守卫。证据中的五种泄底渠道是已录入的标记，缺证据显示未知，不冒充播放器实测。

`compare:{workId,version,replacements,removedKeys}` 只列主动提供的新段或移除项；没提供的段不视为删除。报告出受影响线索、镜头及保留的刻意偏离/定稿/手修，纯查询不写工程。确认仅更新已绑定对白时，可在 `script.plan.update.sourceRevision` 传同一个比较请求，并显式指定输入块和对白的正式对应 ID；用令牌确认时不可追加改编证据或来源修订范围。沿用既有 Genesis 局部返工的差异预览、确认令牌和撤回。未绑定镜头、素材与线索仍需人工比较，不会自动发布或改写已有成片。

获准摘录的五类陈述可显式附 `story:{at,subjectId,speakerId?,relatedIds?,threadId?}`。剧情时点独立于卷章、摘录位置和已读边界；稳定身份 ID 不按同名或别名自动合并。查询原句、身份或证据组时，在已有获准摘录范围内同时列出同组陈述和原句（镜头过滤仍限制范围），不推断矛盾真假；旧陈述未标注的时点仍未知。此能力不代表整部长篇已导入或已读。
