import { editorProjectStore } from '../../stores/EditorProjectStore';

type SkinRequest = Parameters<typeof window.pandaStage.autorig.generateBitmapSkin>[0];

/** Both editor and automation must stop work when the originating project closes. */
export async function generateBitmapSkin(input: SkinRequest, controller: AbortController) {
  const jobId = crypto.randomUUID();
  const instance = editorProjectStore.getProjectInstanceId();
  const unsubscribe = editorProjectStore.subscribe(() => {
    if (editorProjectStore.getProjectInstanceId() !== instance) controller.abort();
  });
  const stop = () => { void window.pandaStage.autorig.cancelJob({ jobId }).catch(() => undefined); };
  controller.signal.addEventListener('abort', stop, { once: true });
  try {
    return await window.pandaStage.autorig.generateBitmapSkin({ ...input, jobId });
  } finally {
    controller.signal.removeEventListener('abort', stop);
    unsubscribe();
  }
}
