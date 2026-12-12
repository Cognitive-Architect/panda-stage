# FFmpeg / FFprobe 媒体工具

Panda Stage 通过 Main 进程中的 [FFmpegAdapter](../src/main/services/FFmpegAdapter.ts) 在独立进程中编码、混音、探测和处理素材。具体支持格式参见 [导出支持矩阵](export-support-matrix.md)，Windows 安装与构建命令见 [开发说明](development.md)。

## 可执行文件发现

[`resolveMediaToolPaths()`](../src/main/services/production-resources.ts) 区分安装包和开发环境：

- Windows 安装包读取 `resources/media/ffmpeg.exe` 和 `resources/media/ffprobe.exe`，不从开发环境覆盖或查找 PATH；缺少必要资源时提示从完整安装包重新安装。打包来源见 [electron-builder.yml](../electron-builder.yml)。
- Windows 开发环境先运行 `pnpm install`。默认使用已安装的 `@ffmpeg-installer/win32-x64` 和 `@ffprobe-installer/win32-x64`，不要求全局安装。必要时用环境变量指定可读的自定义程序。
- 非 Windows 开发环境无显式覆盖时使用 PATH 中的 `ffmpeg` / `ffprobe`。

PowerShell 开发示例：

```powershell
$env:PANDA_STAGE_FFMPEG_PATH = 'C:\tools with spaces\ffmpeg.exe'
$env:PANDA_STAGE_FFPROBE_PATH = 'C:\tools with spaces\ffprobe.exe'
pnpm dev
```

## 正式输出、安全与诊断

视频任务先对真实输入、目标、工具和编码能力做需要的校验。渲染以正式快照和帧时钟为准；音频沿用 [正式混音计划](../src/domain/export-audio-mix-plan.ts) 的镜头时间、裁剪、源偏移和音量，多轨不退回历史单 WAV 路径。输出暂存、提交、清理与覆盖保护见 [架构说明](architecture.md)。失败不预删现有输出；若已经成功提交但无法清除暂存链接，报告残留，不删除已提交的内容。

可执行文件、输入路径和输出路径都作为独立参数传给 `spawn`，不加手工引号、不拼接 Shell 命令，固定 `shell: false`。主进程只终止该任务绑定的实际子进程，不按进程名称搜索或终止其他进程。诊断保留退出码、终止信号和有界输出；用户侧优先显示可操作的错误，例如缺工具、缺编码器、输入不可读、目标冲突或媒体探测不符。

## 来源与许可证

仓库不直接提交 FFmpeg 二进制。安装包使用未修改的独立程序；包版本、上游源码、许可证和发布验证来源记录在 [安装包媒体工具声明](../resources/licenses/FFMPEG-NOTICE.txt) 与 [锁文件](../pnpm-lock.yaml)。换用其他构建前需核对编码能力、发行许可及再分发义务。

Windows 发行验证使用现有 `pnpm verify:gate-a`，核对打包应用、实际画面和媒体、取消清理及文件保护；生成记录位于 `dist/verification/gate-a/`。历史回执仅供追溯，不代替当前发行验证或 [#814 的实机验收边界](https://github.com/Cognitive-Architect/panda-stage/issues/814)。
