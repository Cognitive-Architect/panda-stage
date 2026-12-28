# Panda Stage · PR #2398 开发交接

2026-12-28 · Windows x64 · C 阶段合入 `main` 后

**接手先查密集编辑时的写入等待。** 兼容修正后，密集取三帧的中位数是 19.85 毫秒，但有一笔写入加取图用了 82.79 毫秒。就像菜出锅后端上桌很快，点单时却还得排队。下一轮要把点单到上菜的时间一起算进去。

## 1. 从哪里接手

| 项目 | 已核实的状态 |
| --- | --- |
| 已合并的工作 | [原 PR #2398](https://github.com/Cognitive-Architect/panda-stage/pull/2398) 完成 A、B 阶段，合并点为 [bd231d75](https://github.com/Cognitive-Architect/panda-stage/commit/bd231d757250ca542f02acbce01780357a87a993)。原 PR 已关闭并合入。 |
| 本轮合入 | 在上述合并点上追加了 [C 阶段 9 个提交](https://github.com/Cognitive-Architect/panda-stage/compare/bd231d757250ca542f02acbce01780357a87a993...2b0f3e45e5be33671dfc172bd084b687ea4b6432)，涉及 54 个文件。主线没有分叉，已快进合并，所有提交历史均保留。 |
| 首次合入 | [2b0f3e45](https://github.com/Cognitive-Architect/panda-stage/commit/2b0f3e45e5be33671dfc172bd084b687ea4b6432)。保留这次测速用于前后比较。 |
| **接手代码基线** | [0bd8ecdba8e56758c5a206cf82c8c80f710b032b](https://github.com/Cognitive-Architect/panda-stage/commit/0bd8ecdba8e56758c5a206cf82c8c80f710b032b)。在首次合入后修正了画布挂载与旧读图入口的兼容问题。后续文档提交不改变代码。 |
| 后续工作 | 原开发分支 `app_performance_first_principles` 已保留。C1–C5 的代码已合入，25 毫秒稳定性仍待改善。D 的回放与预览、E 的启动与后台处理尚未开工。[总进度与原始方案](https://github.com/Cognitive-Architect/panda-stage/blob/main/docs/research/app-performance-first-principles-100x.md) |

接手时在仓库根目录运行以下只读检查。最后一条应列出 `origin/main`。如果主线已有后续提交，沿着新主线继续，保留其他人的改动。不要把仓库退回测速版本。

```powershell
git status -sb
git fetch --no-tags origin main app_performance_first_principles
git log -3 --oneline origin/main
git branch -r --contains 0bd8ecdba8e56758c5a206cf82c8c80f710b032b
```

## 2. 速度与画质的交付边界

同一台机器、可见工作台上每组 12 笔。上两行为修正后的复测，下两行保留首次合入时的数据。计时单位为毫秒。取图从发出 `observe.frames` 算到三张文件就绪并收到完成回执。合计时间再加上本笔关键帧写入耗时。各列最长值可能来自不同请求。

| 操作节奏 | 工作台往返最长 | 取图中位 / 最长 | 取图 ≤25 | 写入加取图中位 / 最长 | 合计 ≤25 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 修正后 · 间隔 | 4.88 | 25.15 / 39.8 | 6/12 | 31.12 / 43.45 | 5/12 |
| 修正后 · 密集 | 9.18 | 19.85 / 28.4 | 11/12 | 23.62 / 82.79 | 8/12 |
| 首次合入 · 间隔 | 10.44 | 22.9 / 34.6 | 7/12 | 28.5 / 38.1 | 5/12 |
| 首次合入 · 密集 | 7.61 | 18.7 / 24.0 | 12/12 | 21.0 / 80.5 | 9/12 |

- **慢在哪里。** C4 曾测到取图最长 74.1 毫秒。调整前，密集测试还复现过 100.4 毫秒。修正后密集组的写入最长 54.39 毫秒，间隔组的单帧补画链路最长 23.65 毫秒。这两处都要继续查。
- **画面是否最新。** 每笔都核对打开的工程实例和编辑后的版本。第 0 帧随位移变化，第 12、24 帧和原图一致。两组各通过 36 帧 C1 基准像素对照。开发期间另做过 11 次局部与完整重画对照，像素差异为零。
- **适用范围。** 这是特定工程、工作台可见、已有可复用画面的结果。首次打开工程、复杂镜头或其他电脑需要单独测。不能把 12/12 直接写成所有场景都已稳定达标。

## 3. 下一位开发者的施工顺序

| 顺序 | 先做什么 | 用什么判断是否改善 |
| --- | --- | --- |
| 1 | 从 [写入与快照同步](https://github.com/Cognitive-Architect/panda-stage/blob/0bd8ecdba8e56758c5a206cf82c8c80f710b032b/src/renderer/shell/useDesktopAutomation.ts#L221-L239) 和 [工作台刷新](https://github.com/Cognitive-Architect/panda-stage/blob/0bd8ecdba8e56758c5a206cf82c8c80f710b032b/src/renderer/stores/EditorProjectStore.ts#L218-L281) 入手。对同一笔写入记录开始、编辑回执、视图通知和实际重画的时间，确认写入时出现的 54–56 毫秒等待落在哪一步。 | 先比较密集组写入和合计最长值，同时看取图。若只是把等待挪到下一笔编辑，继续调整。 |
| 2 | 追间隔组复测时的 6 次超时。先看 `rendererRoundTripMs` 和受理回执，再拆 [补画与交付](https://github.com/Cognitive-Architect/panda-stage/blob/0bd8ecdba8e56758c5a206cf82c8c80f710b032b/src/main/ipc/desktop-automation-frame-observation.ts#L1719-L1839) 的 `pictureCaptureMs`、`pictureVerifyMs`。必要时进入 [单帧绘制入口](https://github.com/Cognitive-Architect/panda-stage/blob/0bd8ecdba8e56758c5a206cf82c8c80f710b032b/src/main/services/ExportService.ts#L937-L977) 区分绘制、PNG 编码和进程传递。 | 记录中位、最长和达标次数。补画和文件准备有重叠，分段耗时不能直接相加。目标仍是每次编辑后立即取三帧 ≤25 毫秒。 |
| 3 | 用下方相同输入重跑两组，核对画质和工程版本，保留超时样本。再按总进度表安排 D 阶段。 | 把速度、画质、最新版本和编辑手感一起交接，注明未覆盖范围。 |

优先复用现有计时和绘制工具。前面的试验中，合并重叠重画区域、单独停掉辅助图层、切换软件绘制、全局延长等待都没有同时改善两组表现。没有新证据时，先别重复这些试验。

## 4. 如何复测

使用独立测试工程副本，保持工作台可见，先完成构建，再单独测速。原测试脚本和 C1 图片在本机临时目录，未随仓库发布。下面保留重建同一类测试的输入和判读方法。缺少原基准图时，可在同一工程副本上用完整绘制结果做像素对照，并注明基准来源。

1. **工程。** 1920×1080、24 fps、15 个镜头、65 个素材。首镜有 1 层背景、3 个角色和 6 个道具。保留模糊、发光和描边，使用静态相机，观察输出为 640×360。
2. **预热。** 使用 [常驻命令入口](https://github.com/Cognitive-Architect/panda-stage/blob/0bd8ecdba8e56758c5a206cf82c8c80f710b032b/scripts/panda-live.cjs#L37) 和 [桌面自动化说明](https://github.com/Cognitive-Architect/panda-stage/blob/0bd8ecdba8e56758c5a206cf82c8c80f710b032b/docs/desktop-automation.md)。先查工程取得当前会话和版本，打开计时 `timings: true`，先取第 0、12、24 帧作对照。首次取图单列。首个角色在第 12、24 帧要有固定的横向关键帧，避免改第 0 帧时连带改变插值。
3. **写入。** 依次对首镜第一个角色执行 `layer.keyframe`，使用 `upsert` 改 `timeMs=0` 的 `transform.offsetX`。12 个值依次为 `580, 650, 720, 650, 721, 660, 688, 701, 670, 630, 602, 720`。每次都用上一次返回的版本作为 `expectedRevision`。
4. **立即取图。** 写入成功就用新版本和独立的 `jobId` 发 `observe.frames`，指定相同镜头和 `frameIndexes: [0, 12, 24]`。如果只收到受理回执，就用 `watch` 等待对应的 `job.status` 完成。成功后检查实例、版本、帧数和顺序。不要把受理时间当成成图时间。
5. **两种节奏。** 每组从同一初始状态开始。间隔组每轮先解码、比图，再发下一笔。密集组在文件交付时立即保存三张 PNG 的字节，之后连续发下一笔，最后统一解码比较。只记临时路径可能在比图前遇到文件回收。速度测试不与编译或逐帧诊断同时运行。

就像对照两家店的出餐速度，两边要点一样的菜、用同一块表。核查画面要看解码后的像素和对应版本，光看文件名或出图速度容易拿到上一盘。

## 5. 已经落地的行为与回退方式

| 位置 | 需要保留的行为 |
| --- | --- |
| C1 完成通知、C4 常驻命令 | 按请求号交付，保留断线恢复、轮询回退和只读并发。断线时按原编号查结果，不重复写入。 |
| C2、C3 画面复用 | [位移变化判定](https://github.com/Cognitive-Architect/panda-stage/blob/0bd8ecdba8e56758c5a206cf82c8c80f710b032b/src/main/ipc/desktop-automation-flat-reuse.ts#L14) 核对其他工程内容与逐帧姿态。普通静态单镜头只缺一帧时可补一张，另外两张单独交付。工程、源文件或绘制环境变化时重新核对。保留裁切、切镜、透明、取消和失败清理。 |
| 工作台 | [局部重画](https://github.com/Cognitive-Architect/panda-stage/blob/0bd8ecdba8e56758c5a206cf82c8c80f710b032b/src/renderer/stage/stage-dirty-rects.ts#L205) 记录滤镜实际画完的场景。背景采样、未知绘制等仍整画。请求靠得近时预留约 32 毫秒，隔开时约 16 毫秒，最初设定的 80 毫秒刷新期限不往后挪。手动操作立即刷新。 |
| C5 图片 | [显示协议](https://github.com/Cognitive-Architect/panda-stage/blob/0bd8ecdba8e56758c5a206cf82c8c80f710b032b/src/main/services/AssetDisplayProtocol.ts#L22) 只供主窗口主页面使用。取图码一次有效，30 秒过期，按工程实例、素材、指纹和用途检查。候选图、矢量图、视频帧保留原读取路径。换源或身份冲突不能用旧图顶替。 |
| C5 Windows | [可选小客户端](https://github.com/Cognitive-Architect/panda-stage/blob/0bd8ecdba8e56758c5a206cf82c8c80f710b032b/scripts/panda-live.c) 只处理指定会话的 `session.info`。打包前设置 `PANDA_STAGE_ZIG` 为 Zig 编译器路径，生成 `resources/automation/native/panda-live.exe`。其余命令仍使用 `panda-live.cmd`。未配置编译器时沿用原入口。 |

打包副本中，50 张原图全部解码从 141.0 降到 118.7 毫秒，画布默认启用新通道。缩略图从 202.7 增到 299.0 毫秒，素材库保留旧通道，设置 `PANDA_STAGE_PROTOCOL_THUMBNAILS=1` 才启用实验。开发服务器上的原图新通道也曾较慢，分别记录两种环境。Windows 单次会话查询从 207.13 降到 33.30 毫秒，该数字只衡量查询启动。

## 6. 验证记录与常用命令

合入前累计完成 222 项定向单元测试、64 项集成测试、类型和变更文件检查、渲染端和 Electron 构建。桌面测试覆盖了图片取色与导出、换源、切镜、透明、裁切、连续 25 帧和隔帧 13 帧。

[首次合入的主线检查 #4244](https://github.com/Cognitive-Architect/panda-stage/actions/runs/52259827483) 有 3 组单元测试失败。本机复现 4 个测试文件的 14 个失败用例。修正后两层共用像素比例设置，只有提供原生画布的画面层启用局部重画。没有新读图接口时直接调用旧接口，保留切换部件时取消待处理请求的行为。原测试断言不变，包含上述用例的 7 个文件共 70 项在本机通过，类型检查、变更文件检查、渲染构建和两组桌面复测通过。70 项与此前检查有重叠。后续结果查看 [main 自动检查](https://github.com/Cognitive-Architect/panda-stage/actions/workflows/ci.yml?query=branch%3Amain)。自动化记录不代替用户亲自试用。

以下为接手时按改动选跑的命令，重点覆盖写入、刷新、图片和常驻连接。完整构建包含五个预加载入口。

```powershell
$env:NODE_OPTIONS = '--max-old-space-size=8192'
pnpm typecheck
pnpm build:renderer
pnpm build:electron
pnpm test:unit tests/unit/editor-project-store.test.ts tests/unit/editor-shell-controller.test.ts tests/unit/stage-dirty-rects.test.ts --maxWorkers=2
pnpm test:unit tests/unit/issue1639-stage-instance-scope.test.ts tests/unit/konva-pixel-ratio.test.ts tests/unit/fla-issue1508-h3-scope-exit-cancel.test.ts tests/unit/fla-issue1507-g24-production.test.ts --maxWorkers=2
pnpm test:unit tests/unit/asset-display-protocol.test.ts tests/unit/canvas-image-resource-session.test.ts --maxWorkers=2
pnpm test:integration tests/integration/desktop-automation-stream.test.ts tests/integration/desktop-automation-fla.test.ts --maxWorkers=1
```

**已知测试差异。** 帧观察单测 `tests/unit/desktop-automation-frame-observation.test.ts` 上次使用 `PANDA_STAGE_REAL_MIX=1`。上面两组集成测试沿用默认混音配置。另一个排练集成用例 `desktop-automation-rehearsal-observation.test.ts` 在真实混音下删除已打开的试听 WAV 后曾失败，旧版本也能复现。保留源文件检查，单独跟踪这个问题。
