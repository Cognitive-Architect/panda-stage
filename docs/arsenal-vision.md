# 百宝阁的本地视觉检索

## 可选的中文模型

基础检索可离线使用。需要中文看图时，在 Windows 终端中运行 `./scripts/install-arsenal-vision.ps1`。此命令由用户主动运行，约下载 719 MiB，目标为 `%APPDATA%\Panda Stage Arsenal\models\chinese-clip-vit-b-16`。其他开发或安装目录可用 `-Destination` 指向相应用户数据目录下的同一子目录。已有离线包时用 `-FromDirectory` 指向含有 visual.onnx、text.onnx、vocab.txt 的文件夹，安装过程也不会联网。脚本核对这三份文件的校验值，遇到不同版本会停止，保留原文件。安装中断后可用同一参数重跑，已核对通过的整件不用重传，未完成的单件从头补做。当前只支持下列固定模型版本，不自动替换不同版本。

程序按需在 CPU 上运行已安装的 ONNX Runtime，空闲约两分钟卸载模型。图片和检索词均留在本机。关闭应用后移走上述目录里的三份模型文件即可停用。未安装、文件不完整或本机推理不可用时仍可按名称和参考图的配色布局找素材。没有文本模型时会注明限制。图像模型推理失败时，整段结果改用基础配色布局（IMAGE_MODEL_FAILED），不会混排模型分数、重复扣减同一素材的视觉额度；回退时先补完原检索窗口（包括不可读取或额度不足的路径），再按原截止时间继续未查部分，续查不会跳回已扣减的路径。只有文字时回退文件名查找。桌面结果会注明实际方法和回退原因。

用 `capabilities`（`prefix: "library"`）查看 `library.visual`：`files-present` 仅表示文件尺寸符合预期，`loaded` 表示对应推理会话已加载；`load` 另记加载成功、失败或尚未尝试；`inference` 中的 `passed / failed / not-tested` 才表示当前文件版本的最近推理证据。返回各文件预期和实际字节、支持的安装版本、设备（当前 CPU）及磁盘占用；运行时内存未单独测量，返回 null。支持的安装版本不代表程序再次认证了文件字节，安装脚本另行校验 SHA256。正常换版/移走文件后，下次检索不会继续使用旧模型会话。视觉检索回执带实际使用的模型文件元数据版本，不会将旧版特征作为新版特征命中；按需重建，无需删除选集、人工修正或原件。桌面结果标题悬停可见模型版本；继续翻页时如模型或算法已变化，保留旧结果并提示从头搜索，不混排分数。

- [Chinese-CLIP ViT-B/16](https://github.com/OFA-Sys/Chinese-CLIP) 的 [ONNX 转换版](https://huggingface.co/i-dj/chinese-clip-onnx/tree/18ab3f78a52163f81ecdb700f2d26eb3a01b3b7b/chinese-clip-vit-b-16) 标注 MIT，由用户另行获取，安装包及源码仓库均不含权重。
- 文本输入按原项目的 [BERT 分词方式](https://github.com/OFA-Sys/Chinese-CLIP/blob/master/cn_clip/clip/bert_tokenizer.py) 实现，取前 50 个内容词片。建议使用简短、具体的视觉描述。
- 相似分只在同一方法、同一组条件内比较，不能按百分比解读为身份或动作正确的概率。原名、画面相似、实际试演属于不同依据。

## 用桌面命令选图

`library.visual` 与 `library.search` 使用同一套明确授权的本地目录。视觉检索支持 PNG、JPG、JPEG 和 WebP。文本、图片和负例一起使用时，按各项相似分加权，负例作减分。局部框相对于原图左上角，坐标和尺寸均为 0 到 1 的比例。每项相似分按 `evidence` 顺序返回。每个参考图的 `aspect` 单独生效。用 `region` 框出具体部位，选区以外的画面不会参与这张参考图的打分。

| 关注点 | 比较依据 |
| --- | --- |
| 外观 `appearance`，默认 | 优先使用本地模型。未安装时按颜色在画面中的位置比较。 |
| 画风 `style` | 外观、颜色占比与局部线条对比强弱各占三分之一。 |
| 姿势 `pose` | 对比横向与纵向的轮廓分布。平坦色块没有轮廓时采用基础相似分。建议框住一个人，姿势还需看图确认。 |
| 服装 `outfit` | 手动圈住衣服，外观和颜色占比各占一半。 |
| 颜色 `color` | 比较颜色占比，忽略位置。 |
| 构图 `composition` | 看不同区域颜色的分布。 |

颜色、轮廓和线条的比较复用 16 × 16 的本地色块，配色采用[直方图交集](https://docs.opencv.org/4.x/d8/dc8/tutorial_histogram_comparison.html)。只按颜色、构图、姿势查图时无需启动语言或视觉模型。大面积背景和多人合图都可能影响排名。

桌面上打开百宝阁的“图片”，可从当前画布或本地图片、视频取图。视频定位后点“截取当前帧”，也可以另选一帧。在百宝阁粘贴图片或放大单件元件后点圈选，选关注点，再搜全图或选区。临时选区缩为 224 × 224 后在内存里比较。应用不会把参考视频、画布或粘贴的截图存到原素材库。

```json
{
  "roots": ["D:/素材/人物"],
  "text": "红色外衣的古装剑客",
  "references": [
    { "root": "D:/参考", "relativePath": "正面.png", "aspect": "outfit",
      "region": { "x": 0.2, "y": 0.3, "width": 0.6, "height": 0.5 } },
    { "root": "D:/参考", "relativePath": "过于华丽.png", "avoid": true, "weight": 0.4 }
  ],
  "limit": 8
}
```

- 可另传 `search` 限定路径片段。只传文字或所有参考图都关注颜色、服装、画风、姿势时，默认收去透明空边。外观、构图和未指定关注点的参考图保留原画幅。可显式选 `framing` 为 `subject` 或 `full`。参考图的手选框优先。用 `method: "color-layout"` 可复查基础算法。
- 单次最多查看 `fileLimit` 张图片，默认上限为 1000 张。运行约 8 秒后会在当前图片完成时返回此段得分最高的 `limit` 张及检查情况。把 `scan.nextFileOffset` 填到下次的 `fileOffset` 继续，直到为 null。按相同条件下的分数合并各段，保留实际检查数、跳过数和未访问范围。
- 无文本模型且没有正向参考图时，返回 `method: "filename"`，按文字查文件名，按 `nextOffset` 续查，另附舞台查名命令。名称匹配不计入视觉覆盖。
- 图片的 `nextCommand` 可预览当前版本。后缀为 PNG 或 JPEG、内容实际为 WebP 的配图也能浏览和找相似，预览会返回 `directImport: "unsupported"`，原文件保持不变。格式一致的图片用 `library.preview` 的 `mode: "select"` 核对后可按图入库。配图的 `related` 可回查同名 FLA 的舞台元件。有些文件在舞台直接绘图或使用位图，查不到独立元件时仍能直接使用已确认的图片。
- 可删除应用用户数据内的 `desktop-library-visual-v1.sqlite` 以重建本机特征。请先关闭程序。文件按图片版本、取景及模型区分，容量约 64 MiB，不存原图、文字提示或导演决定。

## 一场戏一次查名

`library.cast` 按同一个 `roots`、`scope` 和文件窗口一次查看多项需求，每项用独立的 `id`。默认查舞台元件，也可用 `fla-library` 查内部元件。下面是一次选材的参数。

```json
{
  "roots": ["D:/素材"],
  "roles": [
    { "id": "过客", "any": ["乞丐", "老人"], "exclude": ["男孩"], "prefer": ["乞丐"], "beats": ["走路", "坐"] },
    { "id": "道具", "must": ["碗"], "prefer": ["破旧"] }
  ],
  "limit": 4
}
```

`must` 要求同一元件命中每一项，`any` 要求其中一项，`exclude` 排除指定名称，`prefer` 只改变顺序。`beats` 允许同一组内多个元件分别表演，每一段都要满足相同的基本条件。只用动作后缀相同来源的名称归组，不凭重名拼接不同文件的动作。若已有明确选择，可以将相应项换成 `{ "id": "过客", "lock": "#1234ABCD" }`，更换其他项的查询条件。短号用于查找，继续精查用返回的完整来源与版本。

- `name-match` 表示这些名字满足条件，画面、动作和衔接另验。`split` 表示单个元件无法同时满足，所需词散落在不同项里。`partial` 标出没对上的动作或锁定项缺少的条件。
- `unsearched` 表示仍有未覆盖范围，按 `scan.nextFileOffset` 继续。`no-name-match` 只覆盖已查目录和名称，仍可以看图、换用其他表述或深入元件库。
- `detail` 可选 `summary`、`standard`、`full`。标准结果给出单件精查命令，完整结果附带位置和命中词。分组中的短号可与图板、单件预览和正式采用共用。
- 需要同一演员的其他造型时，在 `library.cast` 设置 `detail` 为 `full`，角色项用 `lock` 指定短号。该组会附加 `profile`，按同一份来源、库目录和名称列出动作或表情。锁定项在首位。`choices` 仍保留这次筛选，`profile` 展示同组的其他可能性。超过 24 项时，把 `profile.next` 填到角色项的 `profileOffset` 接着看。深入元件库查询还可读到 `parts` 中直接引用的部件。名称归组供试镜选择，角色身份按原始来源和实际画面核对。

## 看动作与选中画格

- 先用单件精查并等待 `library.inspect.status` 完成。把同一对 `jobId`、`previewId` 传给 `library.inspect.frames`，返回原帧率、时长、所在元件的作者关键帧、标签及建议抽帧位置。可用 `search` 过滤帧号或标签，`offset` 续读标签，`sampleLimit` 为 2–12。首尾帧优先，再看标签和间隔中点。子元件内部可能仍在运动。
- `library.inspect.frame` 带上当前 `jobId`、`previewId` 和从零计数的 `frameIndex`，在同一会话中换帧。重新读取完成状态和新预览编号后，可用 `library.place` 放置这一帧。
- 命令行 `library.board` 保留原来的 `candidates` 多元件模式。把一个精查参数对象放进单数 `candidate`，再指定 `sampleLimit`，即可得到同一元件的动作图板。也可提供明确的 `frameIndexes` 数组，最多 12 个不同位置。使用 `--image-dir` 选择输出目录。
- 图板按原件实际画格出图，返回每张的精查命令、不同图像数量和覆盖范围。同图计数使用已有预览记录。局部失败保留其他成功帧，抽样结果不能据以判定动作流畅或能否循环。
