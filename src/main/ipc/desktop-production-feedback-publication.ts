import { randomUUID, createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { FeedbackDuplicateSchema, FeedbackPublicationReviewSchema, type FeedbackDraft, type FeedbackPublication } from '../../shared/production-feedback-draft';
import { z } from 'zod';

const resultSchema = z.strictObject({ destination: z.string(), issueNumber: z.int().positive(), mode: z.enum(['publish', 'append', 'writeback']) });
type DeliveryResult = z.infer<typeof resultSchema>;
type Match = z.infer<typeof FeedbackDuplicateSchema>;

/** Deliberately injectable controlled issue-board boundary. There is no
 * production network adapter, credential or automatic fallback. A controlled
 * adapter must apply the same idempotency key at most once, including after
 * an ambiguous response. Tests never address a real board. */
export interface ControlledFeedbackBoard {
  search(proposal: FeedbackPublication): Promise<readonly Match[]>;
  deliver(proposal: FeedbackPublication, idempotencyKey: string): Promise<DeliveryResult>;
}
type Scope = { root: string; sessionId: string; instanceId: number; projectId: string; operationId: string; generation?: string };
type Proof = { scope: Scope; version: number; proposal: FeedbackPublication; matches: readonly Match[]; key: string;
  state: 'ready' | 'checking' | 'sending' | 'retry' | 'done' | 'cancelled'; attempted?: true; result?: DeliveryResult };
const restrictedText = /(?:[A-Za-z]:[\\/]|\\\\[^\s]|(?:^|[\s(])(?:\/home\/|\/Users\/|\/workspace\/|\/tmp\/)|\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,})\b)/iu;
const boundedMatches = z.array(FeedbackDuplicateSchema).max(32);
function blocks(proposal: FeedbackPublication, matches: readonly Match[]) {
  return proposal.mode === 'publish' ? matches.length > 0 : matches.some(row => row.issueNumber === proposal.issueNumber && row.sameText);
}
const sort = (rows: readonly Match[]) => [...rows].sort((a,b) => a.issueNumber-b.issueNumber || a.title.localeCompare(b.title));
export function createFeedbackPublication(board?: ControlledFeedbackBoard) {
  const proofs = new Map<string, Proof>();
  async function review(scope: Scope, draft: FeedbackDraft, proposal: FeedbackPublication, stillCurrent: () => Promise<boolean>) {
    if (restrictedText.test(proposal.body) || proposal.mode === 'publish' && restrictedText.test(proposal.title))
      throw Error('公开正文疑似含路径、账号或凭据，请删除后再核对；仍需人工检查其他隐私。');
    if (proposal.mode === 'writeback' && (draft.fields.issueNumber !== proposal.issueNumber || draft.fields.issueRepository !== proposal.destination))
      throw Error('回写只能选择私稿已明确记录的原工单库和编号；旧私稿缺来源时请先核实补记。');
    const matches = board ? sort(boundedMatches.parse(await board.search(proposal))) : [];
    if (!await stillCurrent()) throw Error('工程或私稿已变化，请重新核对。');
    const blocked = !board || blocks(proposal, matches);
    let reviewId: string | undefined;
    if (!blocked) {
      for (const [id, proof] of proofs) if (proof.state === 'cancelled' || proof.state === 'done') proofs.delete(id);
      if (proofs.size >= 64) throw Error('请先取消不再需要的公开预览。');
      reviewId = randomUUID();
      const key = createHash('sha256').update(JSON.stringify([scope.root, scope.projectId, scope.operationId, scope.generation ?? null, proposal])).digest('hex');
      proofs.set(reviewId, { scope, version: draft.version, proposal, matches, key, state: 'ready' });
    }
    return FeedbackPublicationReviewSchema.parse({ proposal, duplicates: matches, available: Boolean(board), blocked, reviewId });
  }
  function proofFor(scope: Scope, reviewId: string) {
    const proof = proofs.get(reviewId);
    if (!proof || !isDeepStrictEqual(scope, proof.scope)) throw Error('没有此工程、此操作的公开预览。');
    return proof;
  }
  function cancel(scope: Scope, reviewId: string) {
    const proof = proofFor(scope, reviewId);
    if (proof.attempted || proof.state === 'sending' || proof.state === 'retry' || proof.state === 'done')
      throw Error('已经授权发送或结果待核对，不能宣称已取消；请核对原回执。');
    proof.state = 'cancelled';
    return { status: 'cancelled' as const };
  }
  async function authorize(scope: Scope, draft: FeedbackDraft, reviewId: string, proposal: FeedbackPublication, stillCurrent: () => Promise<boolean>) {
    const proof = proofFor(scope, reviewId);
    if (!board || draft.version !== proof.version || !isDeepStrictEqual(proof.proposal, proposal) ||
        proposal.mode === 'writeback' && (draft.fields.issueNumber !== proposal.issueNumber || draft.fields.issueRepository !== proposal.destination))
      throw Error('私稿版本、目标或正文已变化，请重新预览。');
    if (proof.state === 'done') return { status: 'delivered' as const, result: proof.result };
    if (proof.state !== 'ready' && proof.state !== 'retry') throw Error('此预览已取消或正在结算。');
    const retry = proof.state === 'retry';
    proof.state = 'checking';
    try {
      // A retry after an unknown response uses only the original approved
      // idempotency key, never a second delivery with a fresh identity.
      if (!retry) {
        const current = sort(boundedMatches.parse(await board.search(proposal)));
        if (blocks(proposal, current) || !isDeepStrictEqual(proof.matches, current)) throw Error('查重结果已变化，请重新预览。');
      }
      if (!await stillCurrent() || proof.state !== 'checking') throw Error('工程已变化或预览已取消。');
      proof.state = 'sending'; proof.attempted = true;
      const delivered = resultSchema.parse(await board.deliver(proof.proposal, proof.key));
      if (delivered.mode !== proposal.mode || delivered.destination !== proposal.destination ||
          proposal.mode !== 'publish' && delivered.issueNumber !== proposal.issueNumber) throw Error('回执目标不一致。');
      proof.result = delivered; proof.state = 'done';
      return { status: 'delivered' as const, result: delivered };
    } catch (error) {
      if (proof.state === 'sending') { proof.state = 'retry'; throw Error('发送结果未知；只允许重新授权原正文原目标，使用原发送凭证重试。', { cause: error }); }
      if (proof.state === 'checking') proof.state = retry ? 'retry' : 'cancelled';
      throw error;
    }
  }
  return { review, authorize, cancel };
}
