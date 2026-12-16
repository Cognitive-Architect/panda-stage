# Panda Stage IPC 协议

## 信任边界

所有通道集中在 `src/shared/ipc/channels.ts`，所有跨进程 payload 使用严格 Zod Schema。Main Process 对每次消息核对发送者的 `webContents.id`：主窗口只能调用主窗口 API，隐藏 Renderer 只能回传本窗口的加载和帧结果。Preload 只暴露白名单函数，不提供 `fs`、`path` 或 `child_process`。

## 主窗口导出 API

| 通道 | 方向 | 作用 |
|---|---|---|
| `export:start-formal` | Main Renderer → Main | 根据已准备的导出快照 ID 启动正式任务并返回 Job ID |
| `export:cancel-job` | Main Renderer → Main | 携带 Job ID，只取消当前匹配 Job；返回是否接受及当前状态 |
| `export:job-update` | Main → Main Renderer | 推送状态、阶段、帧进度和用户可读错误 |

主窗口的 `exportPreparation.resources`（`export:resources`）只接受已打开的工程目录、工程 ID、打开实例和版本。Main 核对发件窗口与当前快照，分别转给 `IdleRenderService` 或 `ExportService.manageExportCache`。清理必须传明确范围及确认，返回状态只包含界面需要的字段。后台能力不可用、忙或上下文过期只影响本次请求，直接导出保持可用。

主窗口通过 `window.pandaStage.exportPreparation` 选择输出并准备快照；通过 `window.pandaStage.export.startFormal()`、`cancel()` 和 `onUpdate()` 启动、取消与跟踪任务。准备候选、路径、覆盖确认和并发校验由 Main 负责。发行 Gate A 由 Main 直接发起探针任务，不需要主窗口提供探针启动接口。

## 隐藏 Renderer API

| 通道 | 方向 | 作用 |
|---|---|---|
| `export:load-formal` / `export:formal-loaded` | 双向 | 加载并确认正式任务的快照及素材 |
| `export:load-probe` / `export:probe-loaded` | 双向 | Gate A 加载并确认测试任务 |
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
    request: ProjectSaveInvokeRequestSchema,
    response: ProjectOperationResponseSchema,
  },
} as const satisfies Record<string, InvokeContract>;
```

- 契约只把已存在的 schema 与已存在的 channel 关联起来，不复制、不包装、不放宽任何 schema。
- `project:save` 保留完整工程请求，也支持不携带工程正文的快照回执请求。`saveTracked` 是同一白名单通道的桥接方法，不是新的保存实现；Main 在原子替换前重新验证回执、实例与修订号，不在结果未知时自动重放保存。
- Preload 只用 `invokeContract(contract)` 绑定：请求校验一次 → 调用固定 channel → 响应校验一次。renderer 拿不到 channel 参数，也拿不到 `ipcRenderer`。
- `window.pandaStage` 的类型由 `src/shared/ipc/panda-stage-bridge.ts` 从这些契约推导；该文件是纯类型模块，renderer 只做 `import type`，不会把 Electron 或 preload 打进 bundle。
- Main 与 Preload 消费同一份契约。`createIpcRegistrar().handle(contract, handler)` 用契约的 channel 注册，handler 内用 `contract.request.parse` / `contract.response.parse`，sender 检查用 `contract.channel`。**解析位置不变**：请求解析仍在 handler 自己的 try/catch 里，业务校验仍在 service 里，契约不提供统一错误 envelope，也不改变原有结构化失败。

### 新增一个普通 API 的最小步骤

1. 在 `src/shared/ipc/channels.ts` 增加 channel，并在对应 `invoke/<领域>.ts` 增加契约条目。
2. 在 `panda-stage-bridge.ts` 对应分组加一行方法；若方法要包装标量参数、默认值或 `void` 响应，则显式写公开签名。
3. 在 `src/preload/index.ts` 用 `invokeContract(...)` 绑定并在分组里暴露；Main 用 `ipc.handle(<contract>, handler)` 注册，handler 内以 `contract.request/response` 校验、以 `contract.channel` 做 sender 诊断。

没有契约的通道只有 `desktop-automation:status`：它不收 payload（Main 要求 `value === undefined`）、返回值可空、且额外校验 main frame 与 pending 关联，因此保留局部实现，不做成契约。

无参方法、标量参数、默认值、`void`/`null` 响应继续用局部适配，不强制所有调用传对象。请求需要在校验后再加工的场景用 `invokeContract(contract, finalize)`：`finalize` 在校验之后运行、不会替代校验，`exportPreparation.prepare` 用它做嵌套 `ProjectSchema` 校验并把结果送上线路，因此外层请求只解析一次。`File` 拖入、`nativeClose`、desktop automation、FLA snapshot 结构守卫都保留各自实现。

### 窗口隔离

四个 preload 入口（`index`、`hidden`、`fla-parser`、`fla-static-snapshot`）继续分别暴露 `pandaStage`、`pandaStageHidden`、`pandaStageFlaParser`、`pandaStageFlaSnapshotRenderer`，能力不互相授予。`createIpcRegistrar()` 只登记本模块显式注册的 channel，从不遍历 `IPC_CHANNELS`；`assertTrustedSender` 系列只做“预期窗口存在且未销毁 + sender 一致”，desktop automation 的 main frame 与 pending 关联、各窗口 manager 的 sender 检查仍归其 owner。
