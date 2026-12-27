# 百宝阁的本地视觉检索

## 可选的中文模型

基础检索可离线使用。需要中文看图时，在 Windows 终端中运行 `./scripts/install-arsenal-vision.ps1`。此命令由用户主动运行，约下载 719 MiB，目标为 `%APPDATA%\Panda Stage Arsenal\models\chinese-clip-vit-b-16`。其他开发或安装目录可用 `-Destination` 指向相应用户数据目录下的同一子目录。已有离线包时用 `-FromDirectory` 指向含有 visual.onnx、text.onnx、vocab.txt 的文件夹，安装过程也不会联网。脚本核对这三份下载的校验值，遇到不同版本会停止，保留原文件。

程序按需在 CPU 上运行已安装的 ONNX Runtime，空闲约两分钟卸载模型。图片和检索词均留在本机。关闭应用后移走上述目录里的三份模型文件即可停用。未安装、文件不完整或本机推理不可用时仍可按名称和参考图的配色布局找素材。没有文本模型时会注明限制。

- [Chinese-CLIP ViT-B/16](https://github.com/OFA-Sys/Chinese-CLIP) 的 [ONNX 转换版](https://huggingface.co/i-dj/chinese-clip-onnx/tree/18ab3f78a52163f81ecdb700f2d26eb3a01b3b7b/chinese-clip-vit-b-16) 标注 MIT，由用户另行获取，安装包及源码仓库均不含权重。
- 文本输入按原项目的 [BERT 分词方式](https://github.com/OFA-Sys/Chinese-CLIP/blob/master/cn_clip/clip/bert_tokenizer.py) 实现，取前 50 个内容词片。建议使用简短、具体的视觉描述。
- 相似分只在同一方法、同一组条件内比较，不能按百分比解读为身份或动作正确的概率。原名、画面相似、实际试演属于不同依据。

## 用桌面命令选图

`library.visual` 与 `library.search` 使用同一套明确授权的本地目录。当前视觉候选为 PNG、JPG、JPEG。文本、图片和负例一起使用时，按各项相似分加权，负例作减分。局部框相对于原图左上角，坐标和尺寸均为 0 到 1 的比例。每项相似分按 `evidence` 顺序返回。`aspect` 记录这张图想参考的维度，具体部位由 `region` 决定，模型只比较选区画面。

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

- 可另传 `search` 限定路径片段。只传中文时默认收去透明空边，带参考图时默认比较整图。可显式选 `framing` 为 `subject` 或 `full`。参考图的手选框优先。用 `method: "color-layout"` 可复查基础算法。
- 单次最多查看 `fileLimit` 张图片，默认上限为 1000 张。运行约 8 秒后会在当前图片完成时返回此段得分最高的 `limit` 张及检查情况。把 `scan.nextFileOffset` 填到下次的 `fileOffset` 继续，直到为 null。按相同条件下的分数合并各段，保留实际检查数、跳过数和未访问范围。
- 无文本模型且没有正向参考图时，返回 `method: "filename"`，按文字查文件名，按 `nextOffset` 续查，另附舞台查名命令。名称匹配不计入视觉覆盖。
- 图片的 `nextCommand` 可预览当前版本。用 `library.preview` 的 `mode: "select"` 核对后可按图入库。配图的 `related` 可回查同名 FLA 的舞台元件。有些文件在舞台直接绘图或使用位图，查不到独立元件时仍能直接使用已确认的图片。
- 可删除应用用户数据内的 `desktop-library-visual-v1.sqlite` 以重建本机特征。请先关闭程序。文件按图片版本、取景及模型区分，容量约 64 MiB，不存原图、文字提示或导演决定。
