# Panda Stage IPC 协议

## 信任边界

所有通道集中在 `src/shared/ipc/channels.ts`，所有跨进程 payload 使用严格 Zod Schema。Main Process 对每次消息核对发送者的 `webContents.id`：主窗口只能调用主窗口 API，隐藏 Renderer 只能回传本窗口的加载和帧结果。Preload 只暴露白名单函数，不提供 `fs`、`path` 或 `child_process`。

## 主窗口导出 API

| 通道 | 方向 | 作用 |
|---|---|---|
| `export:start-probe` | Main Renderer → Main | 提交项目目录、WAV、MP4 输出路径及固定探针参数；立即返回 Job ID |
| `export:cancel-job` | Main Renderer → Main | 携带 Job ID，只取消当前匹配 Job；返回是否接受及当前状态 |
| `export:job-update` | Main → Main Renderer | 推送状态、阶段、帧进度和用户可读错误 |

主窗口通过 `window.pandaStage.export.startProbe()`、`cancel()` 和 `onUpdate()` 使用这些通道。开始请求不暴露任意命令；路径在 Main 中通过 Node 路径 API 处理。第二个并发 Job 会被拒绝，并返回当前 Job ID。

## 隐藏 Renderer API

| 通道 | 方向 | 作用 |
|---|---|---|
| `export:load-probe` / `export:probe-loaded` | 双向 | 加载并确认唯一 Job |
| `export:render-frame` / `export:frame-ready` | 双向 | 以 Job ID、帧号和整数毫秒关联单帧 |
| `export:frame-failed` | Hidden → Main | 返回同一帧的可读失败原因 |
| `export:cancel-render` | Main → Hidden | 清空匹配 Job 的待加载/活动帧，抑制迟到结果 |

取消不是 Renderer 自行决定的第二套 token。唯一事实源是 Main 中该 Job 的 `AbortController`；隐藏取消消息只是同一取消动作在 Renderer 边界的传播。Main 同时拒绝 pending promise，使调度循环立刻离开等待。

## 状态合同

Job 状态为 `running → cancelling → cancelled`，或从 `running` 进入 `completed/failed`。阶段为 `preparing`、`rendering`、`writing`、`encoding`、`muxing`、`cleaning`、`committing`、`finished`。清理结束前不会发布最终 `cancelled`；若清理失败，最终状态为 `failed`，错误包含 Job ID、原始原因、清理原因和重试建议。

`committing` 是最终输出的 point-of-no-return。进入该阶段前 Main 再次检查 Job signal；进入后 `export:cancel-job` 返回 `accepted=false`，UI 禁用取消按钮并显示“正在提交…”。因此状态机不会在正式 rename 已发生后发布 `cancelled`。

## 普通 invoke 契约（C01-E）

普通请求/响应通道的 channel 与请求/响应 schema 只在一个地方声明：`src/shared/ipc/invoke/<领域>.ts` 里的契约对象。

```ts
export const projectInvoke = {
  save: {
    channel: IPC_CHANNELS.PROJECT_SAVE,
    request: ProjectSaveRequestSchema,
    response: ProjectOperationResponseSchema,
  },
} as const satisfies Record<string, InvokeContract>;
```

- 契约只把已存在的 schema 与已存在的 channel 关联起来，不复制、不包装、不放宽任何 schema。
- Preload 只用 `invokeContract(contract)` 绑定：请求校验一次 → 调用固定 channel → 响应校验一次。renderer 拿不到 channel 参数，也拿不到 `ipcRenderer`。
- `window.pandaStage` 的类型由 `src/shared/ipc/panda-stage-bridge.ts` 从这些契约推导；该文件是纯类型模块，renderer 只做 `import type`，不会把 Electron 或 preload 打进 bundle。
- Main 仍在自己 handler 内、自己的 try/catch 里校验 sender 与 payload。契约不改变“业务校验留在原位”的规则，也不提供统一错误 envelope。

### 新增一个普通 API 的最小步骤

1. 在 `src/shared/ipc/channels.ts` 增加 channel，并在对应 `invoke/<领域>.ts` 增加契约条目。
2. 在 `panda-stage-bridge.ts` 对应分组加一行方法；若方法要包装标量参数、默认值或 `void` 响应，则显式写公开签名。
3. 在 `src/preload/index.ts` 用 `invokeContract(...)` 绑定并在分组里暴露；Main 用 `assertChannelTrustedSender` + `createIpcRegistrar()` 注册。

无参方法、标量参数、默认值、`void`/`null` 响应继续用局部适配，不强制所有调用传对象；`File` 拖入、`exportPreparation.prepare` 的嵌套 Project 校验、`nativeClose`、desktop automation、FLA snapshot 结构守卫都保留各自实现。

### 窗口隔离

四个 preload 入口（`index`、`hidden`、`fla-parser`、`fla-static-snapshot`）继续分别暴露 `pandaStage`、`pandaStageHidden`、`pandaStageFlaParser`、`pandaStageFlaSnapshotRenderer`，能力不互相授予。`createIpcRegistrar()` 只登记本模块显式注册的 channel，从不遍历 `IPC_CHANNELS`；`assertTrustedSender` 系列只做“预期窗口存在且未销毁 + sender 一致”，desktop automation 的 main frame 与 pending 关联、各窗口 manager 的 sender 检查仍归其 owner。
