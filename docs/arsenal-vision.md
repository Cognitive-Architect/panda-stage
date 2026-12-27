# 百宝阁的本地视觉检索

## 可选的中文模型

基础检索可离线使用。需要中文看图时，在 Windows 终端中运行 `./scripts/install-arsenal-vision.ps1`。此命令由用户主动运行，约下载 719 MiB，目标为 `%APPDATA%\Panda Stage Arsenal\models\chinese-clip-vit-b-16`。其他开发或安装目录可用 `-Destination` 指向相应用户数据目录下的同一子目录。已有离线包时用 `-FromDirectory` 指向含有 visual.onnx、text.onnx、vocab.txt 的文件夹，安装过程也不会联网。脚本核对这三份下载的校验值，遇到不同版本会停止，保留原文件。

程序按需在 CPU 上运行已安装的 ONNX Runtime，空闲约两分钟卸载模型。图片和检索词均留在本机。关闭应用后移走上述目录里的三份模型文件即可停用。未安装、文件不完整或本机推理不可用时仍可按名称和参考图的配色布局找素材。没有文本模型时会注明限制。

- [Chinese-CLIP ViT-B/16](https://github.com/OFA-Sys/Chinese-CLIP) 的 [ONNX 转换版](https://huggingface.co/i-dj/chinese-clip-onnx/tree/18ab3f78a52163f81ecdb700f2d26eb3a01b3b7b/chinese-clip-vit-b-16) 标注 MIT，由用户另行获取，安装包及源码仓库均不含权重。
- 文本输入按原项目的 [BERT 分词方式](https://github.com/OFA-Sys/Chinese-CLIP/blob/master/cn_clip/clip/bert_tokenizer.py) 实现，取前 50 个内容词片。建议使用简短、具体的视觉描述。
- 相似分只在同一方法、同一组条件内比较，不能按百分比解读为身份或动作正确的概率。原名、画面相似、实际试演属于不同依据。
