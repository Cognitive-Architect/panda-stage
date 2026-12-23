# 整集导演与连续制作：61 张执行回执

范围：[规格 #1908](https://github.com/Cognitive-Architect/panda-stage/issues/1908)、[母 Draft #1970](https://github.com/Cognitive-Architect/panda-stage/pull/1970)。对照基线 [`02444e2`](https://github.com/Cognitive-Architect/panda-stage/commit/02444e218249e92c55236b0daef48e0e012f8f37)，此后新增切片看原票回执与母 PR。

基线有 84 个实际改动切片，落在 59 张票；不等于 59 张已经按验收清单结案。下表只认现有代码和定向证据，不把 Windows 流水线、合成媒体验证或历史报告当成真实安装版、原片或导演验收。每行链接为最后一个带该票号的基线提交，完整证据见原工单与 PR。

两张 **P0 待原机基准**：[#1917](https://github.com/Cognitive-Architect/panda-stage/issues/1917) 缺同一版第 6 场完整 38 条操作和同机对照，先用 #1909 计时再选瓶颈；[#1918](https://github.com/Cognitive-Architect/panda-stage/issues/1918) 缺第 10 集同机首次带声完整输出的分段证据，先用 #1910 计时再选改动。原片与声音、工程及授权来源保留在获准设备，未另找替代原片。

## 整段表演与导出 · P0

| 工单 | 已有切片与最近提交 | 未验或不在当前切片 |
|---|---|---|
| [#1909](https://github.com/Cognitive-Architect/panda-stage/issues/1909) | 正式往返与排练阶段计时，区分首幅、可播、确认及重叠时钟（[`6d7fec6`](https://github.com/Cognitive-Architect/panda-stage/commit/6d7fec6e5a66c3906eeaed6bac5fdf77b38a2a26)） | 同源第 6 场 38 条对照、空站位、原机分段 |
| [#1910](https://github.com/Cognitive-Architect/panda-stage/issues/1910) | 保存正式发布阶段与渲染/送帧时延回执，旧回执不冒充零耗时（[`efdb317`](https://github.com/Cognitive-Architect/panda-stage/commit/efdb3177ef6d55fa5313aa01343d2ad13ece2d1f)） | 同构建首次 7068 帧带声原片分段与实机探测 |
| [#1911](https://github.com/Cognitive-Architect/panda-stage/issues/1911) | 原生控制层建立/绑定及动作可进同一候选，保留一次撤销（[`30c5afa`](https://github.com/Cognitive-Architect/panda-stage/commit/30c5afab55fd35cd5caf6cc93c2562270dfafef8)） | 参考场完整建层、出脚、原机试演 |
| [#1912](https://github.com/Cognitive-Architect/panda-stage/issues/1912) | 49 操作按有界原生批次处理，保留首尾引用并一次采纳（[`3073e79`](https://github.com/Cognitive-Architect/panda-stage/commit/3073e7905d83ec26ed8f0469c20bb0f875fb2303)） | 第 6 场真实长计划和原片后续批次 |
| [#1913](https://github.com/Cognitive-Architect/panda-stage/issues/1913) | 正式跨切观察用同冻结范围混音及精确音轨（[`0ef40ee`](https://github.com/Cognitive-Architect/panda-stage/commit/0ef40ee4e880db1f8904a50b07594980d977f5f6)） | 真实跨切表演、嵌入视频／不支持范围和看片 |
| [#1914](https://github.com/Cognitive-Architect/panda-stage/issues/1914) | 只读续排能复用受支持的 48 步；另备显式待审全量重排命令（[`a4104a6`](https://github.com/Cognitive-Architect/panda-stage/commit/a4104a65f6fad8d4993f402bec63c511547c7d77)） | 任意成功前缀、遗漏的复杂依赖以及真实原片续排 |
| [#1915](https://github.com/Cognitive-Architect/panda-stage/issues/1915) | 必要音轨逐段验字节；待补说明不放行必需项，正式回执可定位（[`7997ec8`](https://github.com/Cognitive-Architect/panda-stage/commit/7997ec819afc2e1c6291a5a434eb6feb273104be)） | 原片剧情分级、导演决策与实际看片 |
| [#1916](https://github.com/Cognitive-Architect/panda-stage/issues/1916) | 根关键帧局部撤回、冲突三值对照；显式选当前重复出镜（[`02444e2`](https://github.com/Cognitive-Architect/panda-stage/commit/02444e218249e92c55236b0daef48e0e012f8f37)） | 历史剧情／事件的真实绑定，原片收腿和五湖手修 |
| [#1917](https://github.com/Cognitive-Architect/panda-stage/issues/1917) | 等原机对照；#1909 已提供计时入口 | 第 6 场 38 条记录、同机/构建和整集 852 项对照；先找瓶颈再改 |
| [#1918](https://github.com/Cognitive-Architect/panda-stage/issues/1918) | 等原机对照；#1910 已提供分段回执 | 同版 7068 帧有声首出，按实测主因实改 |
| [#1919](https://github.com/Cognitive-Architect/panda-stage/issues/1919) | 合成夹具/FFmpeg 同码率片段验证和可解释复用预算（[`99b3e0f`](https://github.com/Cognitive-Architect/panda-stage/commit/99b3e0f1a55b8927e78a5180e6531213960a84c0)） | 6500 kbps 原片画质与真正返工成本 |
| [#1920](https://github.com/Cognitive-Architect/panda-stage/issues/1920) | 单镜短前缀、长镜软件前两秒复用和运行环境失效；保留手动暂停（[`fe88be0`](https://github.com/Cognitive-Architect/panda-stage/commit/fe88be09e83128c8e8b64d6b5665aa778b721d8a)） | 实机前台守护、资源压力、多镜/重开按实际完成证据核对 |
| [#1921](https://github.com/Cognitive-Architect/panda-stage/issues/1921) | 合成 3 帧改时仅重取 6 帧，正式音轨与完整重算相符（[`6b4500d`](https://github.com/Cognitive-Architect/panda-stage/commit/6b4500dfa01dfd87e398e740fc164a8bfd924e1f)） | 第 6 场原片同机逐帧和音画 |
| [#1922](https://github.com/Cognitive-Architect/panda-stage/issues/1922) | 冻结 A 与保存 B 隔离，原材料欠缺不借同名新源，旧成片保护（[`c010f1b`](https://github.com/Cognitive-Architect/panda-stage/commit/c010f1b71848b45ed4c37a74b9b4fe189bf3eb19)） | 真实桌面并行交付、旧片试听与实际文件占用 |

## 走位、交接与角色版本 · P1

| 工单 | 已有切片与最近提交 | 未验或不在当前切片 |
|---|---|---|
| [#1923](https://github.com/Cognitive-Architect/panda-stage/issues/1923) | 原子摆位、缩放和相对深度（[`14194ae`](https://github.com/Cognitive-Architect/panda-stage/commit/14194aeee30efd39a94175bcecc4a923c8e746b0)） | 溪边原片脸与发一起进场、实际画面验收 |
| [#1924](https://github.com/Cognitive-Architect/panda-stage/issues/1924) | 独立支撑约束和座椅安全，原手脚锁优先（[`8af2e06`](https://github.com/Cognitive-Architect/panda-stage/commit/8af2e060bb887e01f36d5cd2d283c4d995d389d5)） | 实片脚滑/座椅接触、超限解与导演观察 |
| [#1925](https://github.com/Cognitive-Architect/panda-stage/issues/1925) | 原生双握交接及可选放下；一条历史可回退（[`d403577`](https://github.com/Cognitive-Architect/panda-stage/commit/d403577d53840ccc76345d057dd7c7d02528fae9)） | 帐篷真实演出、实机画声 |
| [#1926](https://github.com/Cognitive-Architect/panda-stage/issues/1926) | 原生对齐接住、腾空与声明故意接空（[`48c573d`](https://github.com/Cognitive-Architect/panda-stage/commit/48c573d7e5dcf36c4a228014ff9d9fb1aa1b7f28)） | 原片透叠、邻帧观感和导演选择 |
| [#1927](https://github.com/Cognitive-Architect/panda-stage/issues/1927) | 按指定画面空间和时序的镜头保护（[`9227937`](https://github.com/Cognitive-Architect/panda-stage/commit/9227937aed198cb86b680f06864c78c39e1130a4)） | 六人真实构图/直播角标与原片 |
| [#1928](https://github.com/Cognitive-Architect/panda-stage/issues/1928) | 已有绑定的试装手臂袖手进入正式工程及可逆路径（[`23b039a`](https://github.com/Cognitive-Architect/panda-stage/commit/23b039a6a4f8f19cf139aa541863c10d49f0bcc9)） | 完整缺骨修件、三个原片手势和真实抓取 |
| [#1929](https://github.com/Cognitive-Architect/panda-stage/issues/1929) | 精确目标／装配握点可用性核对（[`4136447`](https://github.com/Cognitive-Architect/panda-stage/commit/41364474caf123173fca365b87c152ed3a3a4f40)） | 整图、缺骨分件和已绑演员同场完整表演 |
| [#1930](https://github.com/Cognitive-Architect/panda-stage/issues/1930) | 替代场记回到确切出镜／时刻，过期不回退（[`3783164`](https://github.com/Cognitive-Architect/panda-stage/commit/378316462ce9f686dd38ee088eb9ba2159941642)） | 七场真实道具连续、正式换件及审片 |
| [#1931](https://github.com/Cognitive-Architect/panda-stage/issues/1931) | 认可后的素材版本与审核字节绑定，旧角色不自动升级（[`48a2be8`](https://github.com/Cognitive-Architect/panda-stage/commit/48a2be8c4f025d42048574464a139a81e970b375)） | 复杂试装进系列、实际审批和旧集保持 |
| [#1932](https://github.com/Cognitive-Architect/panda-stage/issues/1932) | 单旧镜局部换画验证与双位图人工对照，不直接应用（[`7ed2f5e`](https://github.com/Cognitive-Architect/panda-stage/commit/7ed2f5eb7c3933255650b494f4c8fc77a7102684)） | 正式只替该部件、手修后局部撤回、合成实片 |
| [#1933](https://github.com/Cognitive-Architect/panda-stage/issues/1933) | 本地合成三路交接验证同一手/道具/脚、保存重开（[`7189db9`](https://github.com/Cognitive-Architect/panda-stage/commit/7189db9c30da6175475ddf34b681238918a2b3d8)） | 第 12 场原片、跨获准设备与现场试听 |

## 整集导演、配音与改时 · P1

| 工单 | 已有切片与最近提交 | 未验或不在当前切片 |
|---|---|---|
| [#1934](https://github.com/Cognitive-Architect/panda-stage/issues/1934) | 原文显式必留行为绑定原生证据，不能静默改成相反结果（[`12e6315`](https://github.com/Cognitive-Architect/panda-stage/commit/12e63158acef20529ed9665294bc4acd7111a584)） | 三档真实改编、关键笑点导演确认 |
| [#1935](https://github.com/Cognitive-Architect/panda-stage/issues/1935) | 旧版只读改编差异，未知不自动升级（[`b5a09fe`](https://github.com/Cognitive-Architect/panda-stage/commit/b5a09fed0b993430c414f795b53e6f41f9bec5ab)） | 真实旧工程与新任务并行创作 |
| [#1936](https://github.com/Cognitive-Architect/panda-stage/issues/1936) | 绝对对白不串场，第二场 9,125ms，冲突及未知可见（[`3f8a402`](https://github.com/Cognitive-Architect/panda-stage/commit/3f8a40239cfd21964b0ed4b50d16f2c8984996b8)） | 155 句真实配音与原片同步 |
| [#1937](https://github.com/Cognitive-Architect/panda-stage/issues/1937) | 精确录音替换与时钟关系，不自动顺延（[`fd93f00`](https://github.com/Cognitive-Architect/panda-stage/commit/fd93f00c45fd8a6ac987da15e27e16150707baf9)） | 真实先排后补配音、整段实试看 |
| [#1938](https://github.com/Cognitive-Architect/panda-stage/issues/1938) | 明确来源的 SRT/手标时间并列、保护留存（[`b27086a`](https://github.com/Cognitive-Architect/panda-stage/commit/b27086ab890309cecfccfd016b51c6838002b139)） | 实际听辨和人工校对、非自动 ASR |
| [#1939](https://github.com/Cognitive-Architect/panda-stage/issues/1939) | 当前已保存剧本基线、实录人工文字/错人/漏句提示与保留（[`bba71af`](https://github.com/Cognitive-Architect/panda-stage/commit/bba71af554ae52271d63334fb1f2cd4346e09367)） | 语义和原始历史版本需要人工证据，不自动采纳 |
| [#1940](https://github.com/Cognitive-Architect/panda-stage/issues/1940) | 实际跨切原声验收夹具、正式 API 与面板显式保护本次改切（[`806be8b`](https://github.com/Cognitive-Architect/panda-stage/commit/806be8be0fda4a3251490c4ea4c71d35a028265e)） | 离画字幕及任意源切走后真实伸展、原片 |
| [#1941](https://github.com/Cognitive-Architect/panda-stage/issues/1941) | 明确抢话角色独立音量与位置，心声不驱口型（[`9b4655e`](https://github.com/Cognitive-Architect/panda-stage/commit/9b4655eb681a1716aaf1a01623ceb9393cc5fedb)） | 真实表情、戏中反应与听感 |
| [#1942](https://github.com/Cognitive-Architect/panda-stage/issues/1942) | 依赖明确的声音跟随／固定／解绑及重开原生边界（[`04f6d37`](https://github.com/Cognitive-Architect/panda-stage/commit/04f6d3782885e3cde13d20227218bddf10d7c01a)） | 五湖实际音画及复杂合奏 |
| [#1943](https://github.com/Cognitive-Architect/panda-stage/issues/1943) | 按原生出镜时钟只改第二次慢放并校验连接声（[`6003e89`](https://github.com/Cognitive-Architect/panda-stage/commit/6003e89c8f35b232ccbac8a88dbc29e4c1f5a638)） | 三次真实回放原片和贴齐实际输出 |
| [#1944](https://github.com/Cognitive-Architect/panda-stage/issues/1944) | 有界正式接点计划，显式保护和跨步骤碰撞；一次采纳（[`157ca1d`](https://github.com/Cognitive-Architect/panda-stage/commit/157ca1d3a67f46e4ec5965079d7866a22c9f7203)） | 真实第6场反应、空隙与原速带声验证 |
| [#1945](https://github.com/Cognitive-Architect/panda-stage/issues/1945) | 明确故意接空→落地点→下一镜原道具的只读缺口（[`eb5289f`](https://github.com/Cognitive-Architect/panda-stage/commit/eb5289f7f7f1f0404dd6792c5ae553c8338becb0)） | 真实新增拾取候选、画声和锁定切点 |
| [#1946](https://github.com/Cognitive-Architect/panda-stage/issues/1946) | 逐句合奏身份、反应、刻意不动的排除和新一次历史（[`6dc0033`](https://github.com/Cognitive-Architect/panda-stage/commit/6dc0033d762397c5cfc55b131d45bd95acda11d7)） | 六人原片渲染、实际艺术确认 |
| [#1947](https://github.com/Cognitive-Architect/panda-stage/issues/1947) | 可编辑粗剪逐场/出镜/Take 核对与严格只读定位（[`eedde5c`](https://github.com/Cognitive-Architect/panda-stage/commit/eedde5ceec72f3e201a766a351b12889a23eca31)） | 从空白独立复拍 27 场和整片听审/时间 |

## 审片、重拍与演法 · P2

| 工单 | 已有切片与最近提交 | 未验或不在当前切片 |
|---|---|---|
| [#1948](https://github.com/Cognitive-Architect/panda-stage/issues/1948) | 原生出镜暂停、邻帧与实际备选版本绑定（[`664f9d7`](https://github.com/Cognitive-Architect/panda-stage/commit/664f9d73af8419718cde2d9d0c6d63cb26213955)） | 第15场真实画面可见性与带声对照 |
| [#1949](https://github.com/Cognitive-Architect/panda-stage/issues/1949) | 显式腾空例外随原生事件推进，不屏蔽其他检查（[`480ef75`](https://github.com/Cognitive-Architect/panda-stage/commit/480ef75367228d35043f5524a4aa880daa9c2bfc)） | 脸部、遮挡、脚滑真实检测与原片 |
| [#1950](https://github.com/Cognitive-Architect/panda-stage/issues/1950) | 连续试修同疑点最多三次，已知停因并发落盘保护（[`c732d71`](https://github.com/Cognitive-Architect/panda-stage/commit/c732d71e691087b07c18a98e23c533489f614488)） | 不自动修脸，不假称写入失败跨重启有效；原机验收 |
| [#1951](https://github.com/Cognitive-Architect/panda-stage/issues/1951) | 确切出镜候选未决试映，待审和母版隔离，独立队列目标（[`1852bac`](https://github.com/Cognitive-Architect/panda-stage/commit/1852baca0d3acfbc80f53f24259f5a532540f58b)） | 三种原踢空视频实际播放和导演批准 |
| [#1952](https://github.com/Cognitive-Architect/panda-stage/issues/1952) | 已验证媒体界限内记录明确声明的查看位置（[`2dd5d89`](https://github.com/Cognitive-Architect/panda-stage/commit/2dd5d8941e29a491df7a9c6b1e1b6ef3ff28c4a8)） | 实际已看/已听动作、可见与可懂的证据 |
| [#1953](https://github.com/Cognitive-Architect/panda-stage/issues/1953) | 按已许可来源查旧戏，范围与版本可核查（[`073ecbc`](https://github.com/Cognitive-Architect/panda-stage/commit/073ecbcfef8c67e63e7a1f1062f1535261b92e56)） | 真实旧集中的蛇/五湖资源与舞台复用 |
| [#1954](https://github.com/Cognitive-Architect/panda-stage/issues/1954) | 原生可用节拍提取超过 48 步不吞尾（[`f11e17f`](https://github.com/Cognitive-Architect/panda-stage/commit/f11e17fe4db2e891d5ec7c397e13eb0801646b11)） | 真实原戏与新场完整表演 |
| [#1955](https://github.com/Cognitive-Architect/panda-stage/issues/1955) | 只借精确相邻节拍、原生时间标记与上限（[`592fc32`](https://github.com/Cognitive-Architect/panda-stage/commit/592fc3218f56ef9d3fa9b95c09cf4f3c9541476c)） | 换不同体型演员、带声对照和导演笑点 |
| [#1956](https://github.com/Cognitive-Architect/panda-stage/issues/1956) | 自然相机偏好逐层与明确覆盖，不覆盖其他设置（[`bbecaa0`](https://github.com/Cognitive-Architect/panda-stage/commit/bbecaa0f5e14c0b162dc717eba3ee7d0f6973ecd)） | 真实系列停顿、声效、调度创作 |
| [#1957](https://github.com/Cognitive-Architect/panda-stage/issues/1957) | 正反例分开核对，已否决结果不重复（[`fe05c17`](https://github.com/Cognitive-Architect/panda-stage/commit/fe05c174833923337702697c31f245b66ef946de)） | 历史作品范围、真实导演审阅 |
| [#1958](https://github.com/Cognitive-Architect/panda-stage/issues/1958) | 来源失效仍保留明确获认可的方法文字，不借失效媒体（[`cf9c7bc`](https://github.com/Cognitive-Architect/panda-stage/commit/cf9c7bc08df9b897addf758a500d1e1338612bec)） | 补真实源画/反例与认可导演 |

## 多集协作与接手 · P3

| 工单 | 已有切片与最近提交 | 未验或不在当前切片 |
|---|---|---|
| [#1959](https://github.com/Cognitive-Architect/panda-stage/issues/1959) | 本机无覆盖预设、出站与付费不自动授权（[`9ea9aae`](https://github.com/Cognitive-Architect/panda-stage/commit/9ea9aae1dff1365541d8c9862275b3dd360548c1)） | 外部授权需明确，不试付费 |
| [#1960](https://github.com/Cognitive-Architect/panda-stage/issues/1960) | 冻结分集策略与调度顺序独立（[`28c7faa`](https://github.com/Cognitive-Architect/panda-stage/commit/28c7faa6960d119d4644d11f9671e44bb9071d5b)） | 真实多集工作站优先与性能 |
| [#1961](https://github.com/Cognitive-Architect/panda-stage/issues/1961) | 整批以页精确冻结；链接源字节/版本变后不给误用（[`1d25991`](https://github.com/Cognitive-Architect/panda-stage/commit/1d259914cf46c529867b8968c95442d9c6428b79)） | 完整多集版本更新与真实资产 |
| [#1962](https://github.com/Cognitive-Architect/panda-stage/issues/1962) | 同批快递插队只在下一安全机会，不抢占正在出片（[`9e743a0`](https://github.com/Cognitive-Architect/panda-stage/commit/9e743a0222916b46ab0e44be195a3de2bf6ade52)） | 安全帧边界抢占、真实工作站多任务、阶段接续 |
| [#1963](https://github.com/Cognitive-Architect/panda-stage/issues/1963) | 脸、镜头和无关修改冲突用正式基准，仅兼容合入（[`c7b6d25`](https://github.com/Cognitive-Architect/panda-stage/commit/c7b6d2514e0cdff6faf9e206c8ec172aad5fc5ff)） | 真实多人协作与手修相关影响 |
| [#1964](https://github.com/Cognitive-Architect/panda-stage/issues/1964) | 持久共享预算与未知费用保留，不盲目扣帐（[`767ba83`](https://github.com/Cognitive-Architect/panda-stage/commit/767ba832574264f7e93298661d8dfba8bcfa8993)） | 外部供应商等不可实测、不试实际消费 |
| [#1965](https://github.com/Cognitive-Architect/panda-stage/issues/1965) | 原交付操作与历史/当前区分，不重发或重新扣费（[`e892de1`](https://github.com/Cognitive-Architect/panda-stage/commit/e892de1b80edbbb8048d0787cbdfc716bbfc0ab2)） | 真实外部丢回执或多方授权 |
| [#1966](https://github.com/Cognitive-Architect/panda-stage/issues/1966) | 同机 exact 规划/额度/候选/授权状态只读接手（[`9f27a45`](https://github.com/Cognitive-Architect/panda-stage/commit/9f27a458fbe3109c22735a04724c3eb2d91092fc)） | 两人同时领取与真实长时间独立续作 |
| [#1967](https://github.com/Cognitive-Architect/panda-stage/issues/1967) | 逐集验证本地工程与有声文件，来源独立（[`2ee2d86`](https://github.com/Cognitive-Architect/panda-stage/commit/2ee2d86594fa71e9d31573595cf0a6455918408f)） | 六个实际现场跳转、真实试听和最终发布 |
| [#1968](https://github.com/Cognitive-Architect/panda-stage/issues/1968) | 合成三集真实本地队列，两集带音轨第三集缺件（[`91de8af`](https://github.com/Cognitive-Architect/panda-stage/commit/91de8af642073776c86a13ccd5dd379abcd1632c)） | 真实工作站审看、补料、多人取用 |
| [#1969](https://github.com/Cognitive-Architect/panda-stage/issues/1969) | 明确允许所选元数据；两隔离目录只读身份与素材摘要（[`87f1ece`](https://github.com/Cognitive-Architect/panda-stage/commit/87f1ecee256d7660c467daa9804a703d7d38c741)） | 实际获准两台 Windows 的人员接手、合并及保留手修 |

## 验收顺序

1. 核对母 Draft 的实际 HEAD 和同一 SHA 的自然 Windows Core/Final CI。被后续提交取消的旧任务不作成功或真实失败；未跑完不写全绿。
2. 用明确选定的原工程／同起点副本，在同机同构建上保住原项目和原声，先完成第 6 场写入对照和第 10 集完整首次出片计时。
3. 再用各票指定的原片位置做 Windows 安装版、带声看片、实际创作、重开与手工冲突验收；依赖第二设备或外部服务的另行确认。本地证据不等于外发、付费或最终发布授权。

### D03（#2053）：记录明确选择的出镜，不重建历史

排练候选包含可撤回的原生根／分件／骨骼关键帧时，可在采纳按钮前明确选一次出镜；桌面 Agent 的同一 `rehearsal.confirm` 可传 `reviewOccurrence: { shotId, sequenceId, occurrenceId }`。仅在正式采纳实际变更、同一原生关键帧命中选定出镜的有效画格时，采纳回执才记录 `reviewLocations`（原关键帧地址、序列／出镜／演法、原帧及同时命中的同层上下文事件 ID（非来源））。同时命中不是推断事件是动作生成原因。未选择或旧回执不补造历史关联。

在采纳历史预览中选局部采纳项；记录过的出镜直接定位现在的同次出镜。剧情镜头、同层事件、角色和单帧入口使用同一个已验证的当前画格，事件按 ID 而不是名称命中。原出镜／演法／关键帧失效时不跳另一处；分件和骨骼按该次实际出镜的实例补件、借用骨架与有效皮肤校验，整图外观下留存的旧键不冒充当前可定位表演；旧记录仍可明确选择当前出镜，界面标明原采纳出镜未知。撤回、冲突、保留后改与补查原回执复用已有正式操作，不增加撤销栈。真实 Windows、原片及导演验收另列。
