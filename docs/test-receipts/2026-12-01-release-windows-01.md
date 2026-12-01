# RELEASE-01 · Windows 正式安装版产品化回执（#1544）

## 结论

- 结果：**技术候选 PASS（私用安装候选，非公开发行，非 OWNER UAT）**。在 Windows 11 x64 本机生成可安装的 NSIS x64 安装包，完成交互式安装向导、真实安装、安装态 GUI、自动化编辑、保存重开、正式 MP4 导出、同版覆盖安装与卸载验收。
- 覆盖范围：A（全部）、B（全部）、C（部分：自动化、持久化、FLA 解析/静态快照、正式导出）、D（技术回执与边界）。C 的完整创作链（装配/骨骼/动作/对白配音/口型/相机曲线/窄桌面/异常恢复）与 Owner UAT 仍待 #1514，见「未覆盖边界与发现」与「#1514 交接」。
- 判定时间：2026-12-01（Asia/Shanghai）
- 施工分支：`release/windows-01`
- 源码基线：`f8a13f86`（origin/main，2026-12-01）
- 源码候选（运行时内容，安装包对应提交）：`546b563c`
- 回执提交：以本文件所在提交为准
- 软件版本：`0.1.0`（Owner 未确认 `0.2.0-rc.1` 前沿用当前版本，未改 Project Schema）
- 安装包：`release/Panda-Stage-0.1.0-Windows-x64.exe`，150,605,497 字节，SHA-256 `d49d806eb5bd77c11fa1320fa0c37ee6fce08dd084329a24833bb5bc60470c20`
- 未签名私用候选：安装与启动均可完成；未配置代码签名与自动更新，不代表可公开发行。

## 配置改动（最小发行支持）

- `electron-builder.yml`：为 `win` 增加 `icon: build/icon.ico`；appId、productName、NSIS x64、ASAR、自选安装目录、桌面/开始菜单快捷方式与媒体 sidecar 全部沿用原配置。
- `build/icon.ico`：新增应用图标，由既有品牌素材 `public/probe/panda-character.png`（熊猫角色，产品 mascot，同时用于 demo 工程与起始页视觉）按 alpha 边界裁切、透明留白后生成 16/24/32/48/64/128/256 多尺寸 ICO。生成方式（一次性，可复现）：Pillow 打开源图 → `getchannel('A').getbbox()` 裁切 → 按最长边 ×1.16 建透明方图居中 → `resize(256,256, LANCZOS)` 后 `save(..., sizes=[...])`。**品牌稿仍待 Owner 确认**；确认后如有正式图标，仅需替换该文件并重打。
- `package.json`：补充 `author`（Panda Stage Contributors）、`license`（Apache-2.0，与 `LICENSE` 一致）与 `repository`；产品名称、版本不变。
- `scripts/build-distribution.cjs`：本地打包参数补充 `--publish never`，避免 electron-builder 依据 tag/环境意外选择发布通道；未新增发布凭据或发布流程。
- 复用既有 `pnpm dist` → `scripts/build-distribution.cjs` → electron-builder 26.15.3 链，未迁移 Forge、未重建编译链。

## 构建

```powershell
pnpm install --frozen-lockfile
pnpm dist
```

- `pnpm dist` 内含 `pnpm build`（`typecheck` + renderer + 四个 preload）。结果：exit 0。
- 产物：`release/Panda-Stage-0.1.0-Windows-x64.exe`、`release/Panda-Stage-0.1.0-Windows-x64.exe.blockmap`、`release/win-unpacked/`。
- 安装包文件名、版本、公司、描述来自实际产物；exe 内嵌图标与安装器图标均取自 `build/icon.ico`（两处关联图标提取后 SHA-256 一致），`Panda Stage.exe` 版本信息为 `ProductName=Panda Stage`、`ProductVersion=0.1.0`、`CompanyName=Panda Stage Contributors`。
- `release/` 继续由 `.gitignore` 排除，二进制未进入 Git 历史。

## 实际安装验证

- 安装方式（自动化）：静默 NSIS 安装，目标为代表性的中文+空格路径 `D:\PandaStage-Acceptance\release-01\安装 目录\Panda Stage`；退出码 0，约 14 秒完成。
- 安装方式（交互式，用户真实路径）：启动交付副本安装器进入 NSIS 向导 → “安装选项：仅为我安装” → 下一步 → “选定安装位置”页通过 UI 输入中文+空格目标路径 → “安装(I)” → “正在安装”进度 → 完成页“Panda Stage 已安装在你的系统” → 完成；安装完成后应用实际启动（起始页截图 `evidence\installed-06-wizard-launch.png`），随后正常关闭。桌面/开始菜单快捷方式、HKCU 卸载项与安装路径均指向该自定义目录。
- 安装结果：11 个顶层程序文件与 `Uninstall Panda Stage.exe` 齐全；`resources/media/ffmpeg.exe`（64,458,752 B）、`resources/media/ffprobe.exe`（80,995,328 B）、`resources/probe/preview-tone.wav`、`resources/automation/panda-live.cjs`、`resources/licenses/*` 均随包安装。
- 桌面快捷方式 `%USERPROFILE%\Desktop\Panda Stage.lnk` 与开始菜单 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Panda Stage.lnk` 均创建，目标为安装目录内 `Panda Stage.exe`，工作目录与图标指向同一安装。
- 卸载注册项 `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\45994d4a-8c00-594d-8c74-500b96977154` 写入 `DisplayName=Panda Stage 0.1.0`、`DisplayVersion=0.1.0`、`Publisher=Panda Stage Contributors`、`DisplayIcon`、`QuietUninstallString` 与仓库 URL 元信息。
- 通过桌面快捷方式（Explorer 启动）实际拉起应用并出现 `Panda Stage` 窗口；安装态进程可正常响应。
- 安装器为未签名文件：直接执行与安装未出现 SmartScreen 阻断；从受 DSH 沙箱 ACL 保护的 worktree `release\` 内以 ShellExecute 方式启动曾失败一次（随后从普通路径正常完成安装），公开分发前仍须解决代码签名；SmartScreen/企业策略行为未在干净机器单独登记。

## 安装态 GUI 与安全合同

在安装后的应用（非 `win-unpacked` 直接启动、无开发服务器、无源码目录依赖）中验证：

- 主窗口从 `...\resources\app.asar\dist\renderer\index.html` 加载；启动日志显示 `Hidden window ready`，hidden renderer 从 asar 内 `hidden.html` 加载。运行环境 PATH 仅保留 `System32`、`WindowsPowerShell\v1.0`、`Wbem`，移除了 `PANDA_STAGE_*` 媒体路径与 `ELECTRON_RUN_AS_NODE`，未依赖全局 Node.js/pnpm/FFmpeg。
- Renderer 合同：`window.pandaStage` 存在且暴露 `desktopAutomation/app/project/assets/recentProjects/autosave/nativeClose/recovery/export/exportPreparation/fla/projectResourceImport`；`typeof window.require === 'undefined'`、`typeof window.process === 'undefined'`，与 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true` 一致。
- 打开隔离工程副本（`demo-project` 夹具复制并补齐资源 SHA-256）后，六面板工作台、画布（熊猫角色 + 竹子背景）、时间轴与对白字幕正常显示，无“背景预览不可用/缩略图缺失”。
- FLA parser：通过正式 preload 合同 `window.pandaStage.fla.chooseAndInspect()` 选择 `tests/fixtures/fla-object-motion/R06-CHARACTER.fla`，返回 `ok: true` 并生成 inspection session，说明打包环境内 `fla-parser.html` 与 `fla-parser` preload 正常加载并完成真实解析。
- FLA static snapshot：对同一 session 调用正式 `fla.staticSnapshotCatalog`，返回 `ok: true` 与 scene 渲染目标目录，说明打包环境内 `fla-static-snapshot.html` 与对应 preload 正常加载。
- 证据截图：`D:\PandaStage-Acceptance\release-01\evidence\installed-01-launcher.png`、`installed-02b-editor-assets.png`、`installed-04-export-complete.png`、`installed-05-shortcut-launch.png`、`installed-06-wizard-launch.png`。

## 自动化、保存与恢复

- 使用**安装版自带** `resources/automation/panda-live.cjs` 与外部 Node.js（按既有合同）连接安装态应用：`state` 返回 `appVersion=0.1.0`、当前工程与镜头；`dialogue.update` 将台词改为 `RELEASE-01 安装版台词校验`，返回 `changed=true`、`revision=1`、`dirty=true`，界面同步显示且 Undo 计数为 1；`undo` 返回 `revision=2`、`dirty=false`，界面回到原台词且 Undo 计数为 0。
- 再次应用台词编辑后通过界面保存按钮保存：`data-save-state=saved`。关闭应用（正常窗口关闭，无未保存提示）后重新启动并打开同一工程，`project.json` 与界面均为已保存台词，`revision=0`、`undo=0`、`saved`，证明正式保存与重开链在安装态可用。
- 默认 userData：开发态与安装态实测均为 `%APPDATA%\panda-stage`（应用名取自 package.json `name`）；本候选未改 userData 路径、未搬运或删除既有目录。
- 验收隔离：安装态工作流通过 Chromium `--user-data-dir=D:\PandaStage-Acceptance\release-01\profile-verify` 将 userData 重定向到独立目录（自动化会话文件实测写入该目录），未使用 Owner 正式 profile；一次未带该参数的点火只生成本机默认测试 profile，已清理。卸载后该隔离 userData 仍完整保留，见“卸载与用户数据边界”。
- 布局恢复：本次未实际拖动/改版布局，仅确认工作台在重开后正常重建；Dockview 布局持久化的主动恢复未单独实测，列入未覆盖边界。

## 正式 MP4 导出（安装态）

- 入口：安装态界面“导出视频” → 导出设置/原生保存位置对话框（默认 1920×1080、24 fps）→ 正式导出任务；使用包内 FFmpeg/ffprobe，不依赖系统 PATH。
- 结果：`导出完成`，输出 `RELEASE-01 联合验收工程.mp4`，185,399 字节，SHA-256 `bb9c23fefebc67f5ff1a92d08975f47f59302446649112371af07683c7e73397`。
- 包内 `ffprobe` 校验：video `h264` 1920×1080、`24/1` fps、72 帧、3.000 s；audio `aac` 48 kHz、mono；容器时长 3.000 s。完整 JSON 见 `evidence\ffprobe-release-01.json`。
- 包内媒体工具版本：FFmpeg `N-92722-gf22fcd4483`、ffprobe `2023-02-13-git-2296078397`（与 lockfile/第三方声明一致）。
- 取消/恢复路径本次未重复执行；沿用 #1514 / Gate A 既有定点证据，未以旧 Gate A 确定性代替本候选实测。导出失败后“按当前内容重新导出”入口在本次排障中出现并可重试（见下文环境边界）。

## 同版覆盖安装

- 在已安装 `0.1.0` 且已保存工程的状态下，使用同一安装包再次静默安装到原路径：退出码 0，安装目录与 `Panda Stage.exe` 重建（exe SHA-256 与首次安装一致），注册项与桌面/开始菜单快捷方式保持有效。
- 覆盖前后 `project.json` SHA-256 与 `recent-projects.json` SHA-256 完全一致；工程可继续打开且内容为已保存台词。跨版本升级未实际测到（本候选仅一个版本），单列。

## 卸载与用户数据边界

- 静默卸载（`Uninstall Panda Stage.exe /currentuser /S`）：退出码 0，安装目录被移除（含 exe 与 resources），桌面与开始菜单快捷方式删除，`HKCU` 卸载注册项删除。
- 用户工程目录 `...\工程 目录 副本\熊猫 联合验收.pandastage` 完整保留，`project.json` 哈希不变；隔离 userData `...\profile-verify` 完整保留（`recent-projects.json` 哈希不变）。
- 即：卸载不删除用户工程与 userData。该行为与 electron-builder 默认 `deleteAppDataOnUninstall=false` 一致；本候选未新增删除逻辑。
- 若后续需要“卸载时清理应用缓存/会话”，须单独授权与设计，不在本票范围。

## 验证命令（实际执行）

| 项目 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `pnpm typecheck` | exit 0 |
| Lint | `pnpm lint` | exit 0 |
| 单元测试 | `pnpm test:unit` | PASS，636 文件 / 5246 测试 |
| 集成测试 | `pnpm test:integration` | PASS，73 文件 / 312 通过 / 7 skip（319） |
| 构建+打包 | `pnpm dist` | exit 0，产出 NSIS + win-unpacked |
| 安装（静默） | `Panda-Stage-0.1.0-Windows-x64.exe /S /D=D:\PandaStage-Acceptance\release-01\安装 目录\Panda Stage` | exit 0 |
| 安装（交互向导） | 向导页面：仅为我安装 → 选定安装位置（中文+空格路径）→ 安装 → 完成 | PASS，应用随后启动 |
| 安装态自动化 | `node <install>\resources\automation\panda-live.cjs --session-file <session> state\|dialogue.update\|undo` | ok |
| 安装态导出 | 界面导出入口 + 包内 ffprobe | PASS |
| 覆盖安装 | 同一安装包再次 `/S` | exit 0 |
| 卸载 | `Uninstall Panda Stage.exe /currentuser /S` | exit 0 |

集成测试的 7 个 skip 位于 `adaptive-parts-expression-lifecycle`（1）、`fla-shape-hit-and-transform-lifecycle`（1）、`adaptive-parts-fla-graphic-lifecycle`（1）、`fla-graphic-subtree-parts-lifecycle`（1）与 `fla-b0-structural-probe`（3），条件与影响按 #1514 原合同归集，本票不改写 skip。

单测另修复一处基线遗留：`f8a13f86` 以新 AGENTS.md 2.0 替换旧文件后，`tests/unit/feedback-hygiene.test.ts` 仍断言旧 AGENTS 的英文反馈规则；因该提交走 docs-only CI 路由未触发单测，问题在 main 上潜伏。本票按现行 AGENTS.md §8 中文合同更新三条断言（旧英文条款已随 2.0 替换消失），同文件的状态容器/错误路径断言仍在原处保留；该修复属于让 PR 的 Core CI 可执行的基线修补，不涉及产品行为。

## 未覆盖边界与发现

1. **非 clean machine**：本机存在其他开发进程与既有环境，未在独立 Windows 干净机器执行；未签名的 SmartScreen/企业策略影响未单独实测。
2. **签名/自动更新/公开发布**：未配置代码签名、自动更新与公开 Release。`repository` 元信息使 electron-builder 推断出 GitHub publish provider，构建产物内含 `app-update.yml` 并在 `release/` 生成 `latest.yml`；应用未调用 `autoUpdater`，打包参数为 `--publish never`，未发生任何发布。若后续明确不保留更新元信息，可再评估 `publish: null`（本次未改，避免重打已验证候选）。
3. **品牌确认**：图标取自现有熊猫角色素材，Owner 品牌稿确认后如有正式图标应替换 `build/icon.ico` 并重打。
4. **版本号**：`0.2.0-rc.1` 未获 Owner 确认，候选为 `0.1.0`。
5. **#1514 联合验收**：本次覆盖安装态打开/保存/重开、自动化编辑与撤销、FLA 解析与静态快照加载、正式 MP4 导出；完整创作链（角色装配/骨骼/动作/对白配音/口型/相机曲线/窄桌面/异常恢复/旧壳退役）与三项条件 skip 的具名证据仍由 #1514 承接，未代签 R07/OWNER PASS。
6. **Windows PowerShell 5.1 依赖**：正式 MP4 前的卷校验通过 Windows 内置 PowerShell 5.1（`Get-Volume`）完成。在 PATH 缺少 `WindowsPowerShell\v1.0` 的极端环境下，导出会给出“仅支持 NTFS 文件夹”的可读错误而非根因提示；Windows 11 正式安装环境默认包含该组件，本次未改代码。
7. **施工环境边界**：在受 DSH 沙箱 ACL 保护的 worktree `...\wt-1544\release\` 内直接运行安装器会静默无效（同一字节文件复制到 `Downloads`、`D:\...\delivery` 后正常安装完成）。最终交付/验收入口使用复制后的普通路径；该现象未在干净机器复现，可能是宿主沙箱对 workspace 的执行/写入限制，按环境边界记录。
8. **布局持久化**：未做主动布局变更与恢复断言；仅验证工作台重建。见“自动化、保存与恢复”。
9. **FLA / 真实工程**：FLA 页面与 preload 通过正式 preload 合同（`chooseAndInspect` / `staticSnapshotCatalog`）在安装态验证，未逐步驱动“资源库 UI 导入”整链；Owner 真实 FLA 工程、真实素材与听感/内存压力未覆盖。
10. **获取方式**：安装包保存在构建 worktree `C:\Users\22129\Documents\deepseek-harness\default-workspace\wt-1544\release\Panda-Stage-0.1.0-Windows-x64.exe`（gitignored），另有一份复制 `D:\PandaStage-Acceptance\release-01\delivery\Panda-Stage-0.1.0-Windows-x64.exe` 供直接取用；未提供远程下载入口或公开发布。
11. **独立复审**：本候选已执行 standards/spec 双轴只读复审。Standards 轴：无文档标准硬违规，4 项判断项（品牌素材待确认、`repository` 推断更新元信息、测试断言措辞、回执重复说明）；Spec 轴指出“交互式安装未实测”“C 部分链未执行”“隔离 userData 表述”“FLA 证据入口”等，本回执已补测交互式安装并修正表述，其余按边界登记，不代签 #1514 / Owner 结论。

## #1514 交接

- 已有可用于 #1514 的安装候选：`Panda-Stage-0.1.0-Windows-x64.exe`（SHA-256 见上），建议后续 UAT 直接在该安装版上执行，避免开发版重复。
- 本次在安装版实际覆盖：打开真实夹具副本、六面板显示、自动化 `state/dialogue.update/undo`、界面保存、关闭重开、FLA parser 解析、FLA 静态快照目录、1920×1080/24fps 有声 MP4。
- 仍待 #1514 执行/登记：真实 Owner 工程副本的装配/骨骼/动作/对白/口型/相机/曲线、窄桌面、异常恢复、旧壳退役边界、三项 skip 具名与影响；Owner 人工 UAT。
- 本回执不代表 #1514 完成，也不签发 R07 PASS / OWNER PASS。
