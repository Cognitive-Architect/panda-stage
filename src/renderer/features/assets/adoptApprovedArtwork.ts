import { stableReceiptJson } from '../../../domain/scene/stable-receipt-json';
import type { DesktopRehearsalWorkbenchCommandSchema } from '../../../shared/desktop-automation-api';
import type { DesktopAutomationResult } from '../../../shared/desktop-automation-api';
import type { z } from 'zod';
import type { ApprovedArtworkProof } from './approvedArtworkShotPreview';

type Command = z.infer<typeof DesktopRehearsalWorkbenchCommandSchema>;
type Session = Extract<Command, { name: 'rehearsal' }>['session'];
type Run = (command: Command) => Promise<DesktopAutomationResult>;

/** The resource-library GUI uses the existing authenticated rehearsal and
 * director receipt pipeline, not a second Project or history writer. */
export async function adoptApprovedArtwork(input: {
  proof: ApprovedArtworkProof; projectId: string; instanceId: number;
  stillCurrent: () => boolean;
  refreshProof: () => Promise<ApprovedArtworkProof>;
  run: Run;
  allowPartial: () => Promise<boolean>;
}) {
  const { proof, run } = input;
  const check = async () => {
    if (!input.stillCurrent() || stableReceiptJson(await input.refreshProof()) !== stableReceiptJson(proof) || !input.stillCurrent())
      throw Error('工程或认可版画稿已变化，请重新试看。');
  };
  await check();
  const state = await run({ name: 'query', target: { kind: 'project' } });
  if (!state.ok) throw Error(state.message);
  const session = state.data.session as Session | undefined;
  if (!session || session.projectId !== input.projectId || session.instanceId !== input.instanceId || !input.stillCurrent())
    throw Error('工程已切换，请重新试看。');
  const start = await run({ name: 'rehearsal', session, action: { kind: 'start', expectedRevision: proof.revision,
    goal: '只给选中旧镜采用认可版画稿', shotIds: [proof.shotId], variants: [{ label: '认可版画稿', operations: [{
      name: 'shot.artwork-return', shotId: proof.shotId, input: {
        originalAssetId: proof.original.id, replacementAssetId: proof.replacement.id,
        targets: [{ layerId: proof.layerId, partId: proof.localPartId }],
      },
    }] }] } });
  if (!start.ok) throw Error(start.message);
  const setId = start.data.setId as string;
  const [, candidate] = (start.data.candidates ?? []) as Array<{ id: string }>;
  if (!setId) throw Error('未生成选中旧镜的正式排练。');
  try {
    if (!candidate?.id) throw Error('未生成选中旧镜的正式排练。');
    await check();
    const confirm = (partial = false) => run({ name: 'rehearsal', session, action: {
      kind: 'confirm', setId, candidateId: candidate.id, expectedRevision: proof.revision,
      directorNote: '认可版画稿 · 单实例采纳', ...(partial && { acceptPartialMedia: true }),
    } });
    let result = await confirm();
    if (!result.ok) throw Error(result.message);
    if (result.data.status === 'retention-incomplete') {
      if (!await input.allowPartial()) return { status: 'cancelled' as const };
      await check();
      result = await confirm(true);
      if (!result.ok) throw Error(result.message);
    }
    if (result.data.directorReviewStatus !== 'recorded') {
      if (result.data.changed === true) return { status: 'receipt-unavailable' as const };
      throw Error('未采用选中画稿；请重新检查候选或留档。');
    }
    return { status: 'adopted' as const, directorReviewId: result.data.directorReviewId };
  } finally {
    await run({ name: 'rehearsal', session, action: { kind: 'release', setId } }).catch(() => undefined);
  }
}
