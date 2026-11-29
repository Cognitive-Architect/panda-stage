# FLA-RIG 1472 回执（#1471 复审 F1/F2 两项 P2 收尾）

> 依据 #1472（R-D 收尾：真实 Canvas 三角接缝 + 带特效拖动缓存）。同一集成线
> `integration/fla-rig-1448-1458`，续 PR #1463。开工基线 `0371066`。
> 本回执区分「真实 Chromium 像素证据」与「未执行的 Windows Electron 实机」。

## 结论摘要

- **F1 已修并升级为真实像素证据**：新增 headless Chromium 探针直接驱动**生产 painter 模块**，修复前 `exit 1`（与 issue 报告数字一致），修复后 `exit 0`；rest 与普通图片逐字节一致。
- **F2 已修**：draft 网格驱动既有特效缓存签名与边界，控制点移入独立编辑交互覆盖层（不进 Preview/Export）。
- Schema 仍 v47，无新依赖；未变形/非编辑路径逐字节不变；未合并、未转 Ready、未关票。

## 提交

| 项 | 提交 | 合并 |
| --- | --- | --- |
| F1 真实接缝（精确覆盖 + 设备像素对齐 scratch） | `c2cb864` | `57e9014` |
| F2 拖动实时特效 + 控制点覆盖层 | `f1d6dbf` | `fcc84d5` |
| 探针登记（verification manifest） | 本回执同一提交 | — |

## F1 · scratch copy 合成仍有浅色接缝（P2）

- **根因（真实 Chromium 实测）**：`clip()` 抗锯齿使接缝像素对每个三角形只有部分覆盖率；`copy` 是「以（被裁剪后的）源替换目标」，部分覆盖的源 alpha = 覆盖率×源 alpha，于是后画三角形用部分 alpha 覆盖掉先画的整像素。**扩大膨胀不收敛**（实测 2.5px→不透明 min 180/异常 1958；6px→min 183/异常 1937），因为 `copy` 永不幂等。附加缺陷：scratch 按 `ceil(bounds*scale)` 分配并按 `bounds` blit，落到半设备像素导致最终 blit 重采样（0.5px 模糊）。
- **修复**：放弃局部单位膨胀，scratch 内改为 **精确三角形 clip（无重叠）+ `globalCompositeOperation='lighter'`** —— 相邻三角形几何不重叠，接缝像素 AA 覆盖率互补（和 = 1 个整像素），加法累积得到**恰好一次**作者 alpha，最终仍只 1 次 `source-over` blit（opacity/混合一次作用、下层不擦除）。scratch 边界按 `getTransform()` 的 scale/offset **snap 到整设备像素**（`floor/ceil` + 局部原点换算），blit 是 1:1 整设备像素拷贝，不再重采样。无 scratch 时的历史直绘路径保留原 0.5px 膨胀 + source-over（文档化降级）。
- **真实 Chromium 像素结果**（100×100、4×3/24 三角形、seamOverlap=0.5、平移 10px；内部 8836 px，异常=|alpha−源|>1，合同阈值 16/255）：

| case | 修复前 | 修复后 |
| --- | --- | --- |
| rest vs 普通图片 | 一致 | 一致（maxChannelDiff 0） |
| 平移 opaque | min 182 / mean 249.99 / 异常 1974 | min 248 / mean 255 / 异常 6（maxDev 7，>16 为 0） |
| 平移 alpha128 | min 92 / mean 125.46 / 异常 1934 | min 125 / mean 128 / 异常 6（maxDev 3） |
| 弯曲 opaque | min 186 / mean 249.17 / 异常 439 | min 245 / mean 254.98 / 异常 4（maxDev 10） |
| 弯曲 alpha128 | min 94 / mean 125.05 / 异常 431 | min 123 / mean 128.03 / 异常 9（maxDev 5） |
| 平移 alpha128 @DPR2 | min 77 / mean 126.75 / 异常 1895 | min 125 / mean 128 / 异常 6 |
| 透明/AA 边 | 不匹配 1584/外溢 95/下层被改 95/核心裂缝 1036 | 不匹配 8（maxDiff 7）/外溢 0/下层被改 0/裂缝 0 |
| 弯曲 + 透明边 | core min 196、19 点 >16 | core min=max=255、异常 0 |
| 半透明叠不透明下层 | maxChannelDiff 27 | maxChannelDiff 2、alpha 差 0 |

修复后残留仅为网格顶点处 6–9 个像素、最大 10/255 的 8-bit 覆盖率舍入（不可见）。

- **探针**：`scripts/verify-issue1472-pin-warp-pixels.cjs`（`package.json` 的 `verify:issue1472`）用 `node_modules/typescript` 把**生产 painter** 转译后注入 headless Chrome 页面（本 checkout 无 esbuild，Vite 8 用 rolldown），fixture 由生产 `evaluatePinWarpMesh` 在 Node 侧生成，页面 `getImageData` 采样后把 JSON 写入 `<pre>`，`--dump-dom` 解析；失败 exit 1。已在 `scripts/verification-manifest.json` 登记为 active/local gate（`count` 同步 103→104），该合同测试已通过。
- **限制**：探针是 headless Chrome 软件 Canvas 2D + 生产 painter 模块，**不等于 Windows Electron 整机**；无 scratch（不可创建/超 24MP）时回退直绘仍保留旧的半透明接缝。

## F2 · 带特效的实时拖动使用旧缓存、控制点被特效污染（P2）

- **根因**：draft 状态只在 `PinWarpEditorLayer` 内部；父级 `SelectableLayer` 用 committed 网格算 `resolvePinWarpDrawBounds` 并在通用 effects Group 上 `cacheLayerVisualEffects`，子组件逐帧重渲时父级不重渲 → 缓存 rect 与位图不更新，松手才跳变，伸出旧 bounds 被裁。pin handles 与位图同一被 cache+filter 的 Group → 被 glow/blur/tint 影响、被缓存 rect 裁切。
- **修复**：新增纯函数 `pinWarpEditorFrame.ts`（`createPinWarpEditorDraft` / `resolvePinWarpEditorFrame`）用同一 `evaluatePinWarpMesh` 与 `resolvePinWarpDrawBounds` 产出 draft frame；`PinWarpEditorLayer` 持有本 Layer 的既有 Konva 特效缓存，缓存 key = `createPinWarpMeshCacheFingerprint(frame.mesh)` + effects JSON + 解码图对象，`useLayoutEffect` 用 frame.bounds 重建**同一个**缓存（每个拖动帧像一次正式姿态变化那样失效；cleared 后立即回 committed）；`SelectableLayer` 对 pin-warp Layer 跳过通用 effects Group（`pinWarpOwnsEffects`）避免二次缓存。控制点改为特效 Group **之后**的同级 `<Group name="pin-warp-interaction-overlay">`（仍在 StageLayerSpace/coverage clip 内），仅 `editing != null` 渲染，不拦截非编辑事件；`StageRenderer` 不 import 编辑器组件，Preview/Export/播放/seek 仍用正式求值。
- **保留**：预览不写工程；一次真实拖动 = 一次提交/一条 Undo；净零拖动与取消不写；显式「记录当前姿态」仍可用；#1471 的 R2/R3/R4/R5 未回退。

## 验证（集成线，顺序执行）

| Gate | 结果 |
| --- | --- |
| `pnpm typecheck` | PASS（0 error） |
| `pnpm lint` | PASS（0 error） |
| `pnpm test:unit` | **4730 passed / 561 files，0 fail**（较 #1471 后 4710 增加 20 条） |
| `pnpm test:integration` | **305 passed / 7 skipped / 68 files，0 fail** |
| `pnpm build` | PASS |
| `node scripts/verify-issue1472-pin-warp-pixels.cjs` | **exit 0 [PASS]**（修复前 exit 1，见上表） |
| `tests/contract/verification-manifest.test.ts` | PASS（新增 gate 已登记，count 同步） |

## 未验证（NOT RUN，不得写作 PASS）

- 真实 **Windows Electron 整机**拖动/播放验收（F2 的 glow/blur 逐帧成本也未实机量化；当前为「逐帧完整特效」而非票面允许的局部降级）。
- Stage/Preview/Export **三端像素对照**；Konva 特效缓存与图层 opacity/blend 的实机像素；真实 FLA/AN2023 A/B；大图/高 DPR 的合成性能与内存；OWNER UAT。
- 探针为 headless Chrome 软件 Canvas 2D，不替代 Electron/Skia 实机结论。

## 边界

- 无 scratch 时回退直绘（半透明接缝二次混色仍可能出现）。
- 修复后仅剩网格顶点处 ≤10/255 的 8-bit 覆盖率舍入。
- F2 在拖动期间走完整特效重建，未做性能降级；若实机成本高，下一步可改为手势期间局部绕过特效缓存。
