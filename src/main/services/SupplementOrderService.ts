import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { stableReceiptJson } from '../../domain/scene/stable-receipt-json';
import { readImageSourceEvidence } from '../../domain/services/PartSourceEvidenceService';
import type { SupplementShelfRequest } from '../../shared/genesis-visual-api';
import type { SupplementReview } from '../../shared/part-supplement-api';
import { SupplementGrant, SupplementJob, SupplementOrders, minorUnits, type SupplementLimits, type SupplementOrderCommand } from '../../shared/supplement-order-api';
import { readBoundedJsonFile, writeDurableJsonFile } from './fla-commit-primitives';
import { ProjectOperationCoordinator } from './ProjectOperationCoordinator';
import { offlineImagesGateway } from './supplement-images';
import { deferDelivery, forgetDelayed, receiveSupplement,
  simulatedReconciliation, type Delivery } from './supplement-receipts';
import { supplementDirectory } from './supplement-candidates';
import { reviewSupplement } from './supplement-materials';
import { accountBalance, sameEpisodeBudget, supplementBalance, type SupplementAccount } from './supplement-quota';

const Owner = z.hash('sha256');
const Journal = z.strictObject({
  grants: z.array(z.strictObject({ owner: Owner, grant: SupplementGrant })),
  jobs: z.array(z.strictObject({ owner: Owner, job: SupplementJob })),
});
type Journal = z.infer<typeof Journal>;
type Run = Extract<SupplementOrderCommand, { kind: 'produce' }>;
const lock = new ProjectOperationCoordinator();
const inFlight = new Set<string>();
const bounds = { label: '本机补件账本', maxBytes: 32 * 1024 * 1024 };
const same = (a: unknown, b: unknown) => stableReceiptJson(a) === stableReceiptJson(b);
const allJobs = (journal: Journal) => journal.jobs.map(row => row.job);
const refusal = (message: string): never => { throw new OrderRefusal(message); };
class OrderRefusal extends Error {}

export type SupplementGateway = {
  account(): SupplementAccount | Promise<SupplementAccount>;
  beforeSend?(): Promise<void>;
  send(job: SupplementJob, material: SupplementReview): Promise<Delivery>;
  lookup?(job: SupplementJob): Promise<Delivery | undefined>;
};

function uniqueReceipt(journal: Journal, job: SupplementJob, delivery: Delivery) {
  if (delivery.receiptId && journal.jobs.some(row => row.job !== job && row.job.receiptId === delivery.receiptId &&
      row.job.grant.offer.provider === job.grant.offer.provider))
    refusal('这份回执属于其他原单，请先核实。');
}

function checkedGrant(journal: Journal, owner: string, action: { grantId: string; version: number }) {
  const grant = journal.grants.find(row => row.owner === owner && row.grant.grantId === action.grantId)?.grant;
  if (!grant || grant.revoked || grant.version !== action.version) return refusal('授权已变更或撤回，请刷新原单。');
  return grant;
}

function verifyScope(scope: SupplementShelfRequest, grant: SupplementGrant, account: SupplementAccount) {
  const { credit } = account, { offer, brief } = grant;
  if (grant.episodeId !== scope.project.seriesTemplate?.episode?.episodeId || Boolean(grant.episodeLimits) !== Boolean(grant.episodeId))
    refusal('请核对本工程实际分集与分集上限。');
  if (brief.shotId !== scope.shotId || offer.tool !== (brief.target.kind === 'new' ? 'generate' : 'edit') ||
      !account.offers.some(allowed => same(offer, allowed))) refusal('工具、型号、费率或镜头已变，请按当前图文另行授权。');
  if (Date.parse(grant.expiresAt) <= Date.now()) refusal('本次授权已过期。');
  if (!credit.dedicatedProject || credit.organization !== offer.organization || credit.project !== offer.project ||
      credit.benefit !== offer.benefit || credit.currency !== offer.currency)
    refusal('领取赠额的组织、独立项目或币种未核实。');
}

const increases = (before: SupplementLimits, after: SupplementLimits) =>
  after.requests > before.requests || after.images > before.images || after.minor > before.minor;

async function reviewed(scope: SupplementShelfRequest, grant: SupplementGrant) {
  const { brief } = grant;
  let checked;
  try {
    checked = await reviewSupplement({ ...scope, edit: { kind: 'supplement-review', shotId: scope.shotId, brief } }, brief);
  } catch { return refusal('来源或裁片已变，请重新预览图文。'); }
  if (checked.review.reviewId !== grant.reviewId) refusal('请重新预览本次实际图文与用途。');
  const ids = [...(brief.target.kind === 'new' ? [] : [brief.target.assetId]), ...brief.references.map(row => row.assetId)];
  if (checked.review.images.some(image => image.external !== 'allowed' || image.use !== 'allowed') ||
      ids.some(id => readImageSourceEvidence(scope.project, id, 'adaptation').status === 'restricted'))
    refusal('请分别核实目标及各参考的工程使用权、改编限制与外发权。');
  return checked;
}

function capacity(account: SupplementAccount, jobs: SupplementJob[], grant: SupplementGrant, images: number) {
  // Legacy receipts are still queryable and reconcilable. They don't establish
  // who approved a new delivery.
  if (grant.offer.provider === 'images' && !grant.desktopApproved) refusal('请在桌面确认本次图文授权。');
  const { credit } = account;
  if (credit.giftOnly !== true) refusal('未确认只扣赠额，未发送。');
  if (!(Date.parse(credit.expiresAt) > Date.now())) refusal('Pro 赠额已过期或到期日未核实。');
  const { availableMicros } = accountBalance(account, jobs);
  const estimateMicros = grant.offer.perImageMicros * images;
  if (![credit.concurrentMicros, credit.allocatedMicros].every(value => Number.isSafeInteger(value) && value >= 0) ||
      !(availableMicros >= estimateMicros)) refusal('扣除并发和未决预留后，赠额不足。');
  const balance = supplementBalance(grant, jobs);
  if (!balance.requests || balance.images < images || balance.minor < minorUnits(estimateMicros))
    refusal('超过批次或分集剩余的请求次数、张数或金额。');
  return estimateMicros;
}

export class SupplementOrderService {
  constructor(private readonly userData?: string, private readonly gateway: SupplementGateway = offlineImagesGateway) {}

  private async transact<T>(run: (journal: Journal, save: () => Promise<void>) => Promise<T>) {
    if (!this.userData) return refusal('本机账本不可用，请继续本地试装。');
    const file = path.join(this.userData, 'part-supplements', 'orders.json');
    return lock.runExclusive(file, async () => {
      const journal = await readBoundedJsonFile(file, bounds.maxBytes, Journal, bounds.label) ?? { grants: [], jobs: [] };
      const save = () => writeDurableJsonFile(Journal.parse(journal), { ...bounds, targetPath: file, temporaryPath: file + '.' + randomUUID() });
      // A reservation from a previous main process cannot have been sent:
      // the durable 'unknown' transition below always precedes dispatch.
      let recovered = false;
      for (const { job } of journal.jobs) if (job.state === 'reserved' && !inFlight.has(job.operationId)) {
        job.state = 'released'; job.reason = '发送前已退出，已释放预留。';
        recovered = true;
      }
      if (recovered) await save();
      return run(journal, save);
    });
  }

  private async manage(scope: SupplementShelfRequest, owner: string,
    action: Extract<SupplementOrderCommand, {kind:'authorize'|'revise'|'revoke'}>, live: () => void) {
    const confirmMaterials = ({ pins }: Awaited<ReturnType<typeof reviewed>>) => {
      live();
      if (!pins.every(pin => pin.stillCurrent())) refusal('素材已变，请重新核对。');
    };
    await this.transact(async (journal, save) => {
      live();
      const desktop = scope.action.kind === 'order' && scope.action.desktopApproval;
      if (action.kind === 'authorize') {
        const { grantId, batchId, episodeId, brief, reviewId, offer, limits, episodeLimits, expiresAt } = action;
        if (offer.provider === 'images' && !desktop) refusal('请在桌面确认本次图文授权。');
        const grant: SupplementGrant = { grantId, batchId, episodeId, brief, reviewId, offer, limits, episodeLimits, expiresAt,
          version: 1, revoked: false, ...(offer.provider === 'images' && { desktopApproved: true }) };
        const previous = journal.grants.find(row => row.grant.grantId === grantId);
        if (previous) {
          if (previous.owner === owner && same(previous.grant, grant)) return;
          return refusal('此授权号已绑定原范围。');
        }
        verifyScope(scope, grant, await this.gateway.account());
        for (const { grant: other } of journal.grants) {
          if (sameEpisodeBudget(grant, other) && !same(other.episodeLimits, episodeLimits))
            refusal('本集已有跨批次上限，请沿用原额度，或先明确调整本集授权。');
          if (other.batchId !== batchId) continue;
          if (other.offer.currency !== offer.currency || other.offer.project !== offer.project ||
              other.offer.provider !== offer.provider || !same(other.limits, limits))
            refusal('请沿用同一批次的项目、币种和已核对上限。');
        }
        confirmMaterials(await reviewed(scope, grant));
        journal.grants.push({ owner, grant });
      } else {
        const grant = checkedGrant(journal, owner, action);
        if (action.kind === 'revoke') { grant.revoked = true; grant.version++; }
        else {
          const { expiresAt, limits, episodeLimits } = action;
          const liveOffer = grant.offer.provider === 'images';
          if (liveOffer && !desktop && (Date.parse(expiresAt) > Date.parse(grant.expiresAt) ||
              increases(grant.limits, limits) || (episodeLimits && grant.episodeLimits && increases(grant.episodeLimits, episodeLimits))))
            refusal('请在桌面确认延长授权或提高上限。');
          verifyScope(scope, { ...grant, expiresAt, episodeLimits }, await this.gateway.account());
          if (liveOffer && desktop && !grant.desktopApproved) {
            confirmMaterials(await reviewed(scope, grant));
            grant.desktopApproved = true;
          } else live();
          grant.expiresAt = expiresAt;
          for (const { grant: row } of journal.grants) {
            const batch = row.batchId === grant.batchId && !same(row.limits, limits);
            const episode = sameEpisodeBudget(grant, row) && !same(row.episodeLimits, episodeLimits);
            if (batch) row.limits = limits;
            if (episode) row.episodeLimits = episodeLimits;
            if (row === grant || batch || episode) row.version++;
          }
        }
      }
      await save();
    });
  }

  private async produce(scope: SupplementShelfRequest, owner: string, action: Run, live: () => void) {
    const directory = supplementDirectory(this.userData,scope);
    const material = await this.transact(async (journal, save) => {
      live();
      const prior = journal.jobs.find(({ job }) => job.operationId === action.operationId);
      if (prior) {
        if (prior.owner !== owner || prior.job.grant.grantId !== action.grantId || prior.job.grant.reviewId !== action.reviewId ||
            prior.job.grant.version !== action.version || prior.job.images !== action.images) refusal('操作号已用于另一份申请。');
        return;
      }
      const grant = checkedGrant(journal, owner, action);
      if (grant.reviewId !== action.reviewId) refusal('授权范围与实际图文不符。');
      if (grant.offer.tool === 'generate' && grant.brief.purpose !== 'prop') refusal('此处新画仅限获准道具。');
      if (action.scenario && grant.offer.provider !== 'simulation') refusal('真实请求不可使用模拟选项。');
      const previous = journal.jobs.filter(row => row.owner === owner &&
        row.job.grant.offer.provider === grant.offer.provider && same(row.job.grant.brief,grant.brief));
      if (previous.some(row => row.job.state === 'unknown' || row.job.state === 'reserved')) refusal('原单还未核清，请先接回原单。');
      if (action.previousId !== previous.at(-1)?.job.operationId) refusal('请接回原单，明确另做一版时才重新制作。');
      const account = await this.gateway.account();
      verifyScope(scope, grant, account);
      const estimateMicros = capacity(account, allJobs(journal), grant, action.images);
      const bundle = await reviewed(scope, grant);
      live();
      journal.jobs.push({ owner, job: { operationId: action.operationId, clientId: randomUUID(), createdAt: new Date().toISOString(),
        grant, images: action.images, estimateMicros, state: 'reserved', sent: false, scenario:action.scenario,
        candidateIds: [], received: 0, invalid: 0 } });
      await save();
      inFlight.add(action.operationId);
      return bundle;
    });
    if (!material) return;
    let sent = false;
    try {
      if (action.scenario === 'before') refusal('模拟发送前中止，已释放预留。');
      await this.gateway.beforeSend?.();
      const delivery = await this.transact(async (journal, save) => {
        const job = journal.jobs.find(row => row.job.operationId === action.operationId)!.job;
        if (job.state !== 'reserved') return;
        const grant = checkedGrant(journal, owner, action);
        const assertCurrent = async () => {
          const account = await this.gateway.account();
          live();
          verifyScope(scope, grant, account);
          capacity(account, allJobs(journal).filter(row => row !== job), grant, job.images);
          if (!material.pins.every(pin => pin.stillCurrent())) refusal('来源已变，已停止这一项。');
        };
        await assertCurrent();
        // From this durable transition onward a crash is ambiguous. Neither a
        // reload nor another click may send the operation a second time.
        job.state = 'unknown'; job.sent = true;
        await save();
        await assertCurrent();
        sent = true;
        return { result: this.gateway.send(job, material.review) };
      });
      if (!delivery) return;
      const result = await delivery.result;
      await this.transact(async (journal, save) => {
        const job = journal.jobs.find(row => row.job.operationId === action.operationId)!.job;
        uniqueReceipt(journal,job,result);
        if (job.scenario === 'late') await deferDelivery(directory,job,result);
        else await receiveSupplement(directory,job,result);
        await save();
      });
    } catch (error) {
      await this.transact(async (journal, save) => {
        const job = journal.jobs.find(row => row.job.operationId === action.operationId)!.job;
        if (job.state === 'settled' || job.state === 'released') return;
        job.state = sent ? 'unknown' : 'released'; job.sent = sent;
        job.reason = error instanceof OrderRefusal ? error.message : sent ? '结果未明，保留预留。' : '发送前条件变化，已释放预留。';
        await save();
      });
    } finally { inFlight.delete(action.operationId); }
  }

  private async followUp(scope: SupplementShelfRequest, owner: string,
    action: Extract<SupplementOrderCommand,{kind:'cancel'|'reconcile'}>) {
    const directory = supplementDirectory(this.userData,scope);
    await this.transact(async (journal,save) => {
      const job = journal.jobs.find(row => row.owner === owner && row.job.operationId === action.operationId)?.job;
      if (!job) return refusal('没有本镜头的这笔原单。');
      if (job.state === 'settled' || job.state === 'released') return;
      if (action.kind === 'cancel') {
        job.cancelled = true;
        if (job.state === 'reserved') { job.state = 'released'; job.reason = '派单前取消，已释放预留。'; }
        await save();
        return;
      }
      if (inFlight.has(action.operationId)) refusal('本次制作仍在处理，请稍后刷新原单。');
      const simulated = job.grant.offer.provider === 'simulation';
      if (simulated !== Boolean(action.simulation)) refusal('仅模拟任务可使用模拟回执。');
      const receipt = simulated ? await simulatedReconciliation(directory,job,action.simulation === 'executed')
        : await this.gateway.lookup?.(job);
      if (!receipt) return refusal('未查到受控服务的原单回执，已保留预留。');
      uniqueReceipt(journal,job,receipt);
      await receiveSupplement(directory,job,receipt);
      await save();
      if (job.state !== 'unknown') await forgetDelayed(directory,job);
    });
  }

  async execute(scope: SupplementShelfRequest, action: SupplementOrderCommand, live: () => void) {
    try {
      const owner = path.basename(supplementDirectory(this.userData, scope));
      if (action.kind === 'produce') await this.produce(scope, owner, action, live);
      else if (action.kind === 'cancel' || action.kind === 'reconcile') await this.followUp(scope,owner,action);
      else if (action.kind !== 'history') await this.manage(scope, owner, action, live);
      return await this.transact(async journal => {
        const account = await this.gateway.account(), jobs = allJobs(journal);
        const grants = journal.grants.filter(row => row.owner === owner).map(row => row.grant);
        const episodeId = scope.project.seriesTemplate?.episode?.episodeId;
        const episodeLimits = episodeId && journal.grants.find(({ grant }) => grant.episodeId === episodeId &&
          account.offers.some(offer => offer.provider === grant.offer.provider && offer.currency === grant.offer.currency))?.grant.episodeLimits;
        const orders = SupplementOrders.parse({ offers: account.offers, account: accountBalance(account, jobs), grants, episodeLimits,
          jobs: journal.jobs.filter(row => row.owner === owner).map(row => row.job),
          balances: grants.map(grant => ({ grantId: grant.grantId, available: supplementBalance(grant, jobs) })) });
        return { ok: true as const, candidates: [], orders };
      });
    } catch (error) {
      return { ok: false as const, message: error instanceof OrderRefusal ? error.message : '当前版本、服务或原单暂不可核实。请刷新原单，继续本地试装。' };
    }
  }
}
