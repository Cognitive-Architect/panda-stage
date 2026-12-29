import { unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { SupplementBill, SupplementUsage, type SupplementJob } from '../../shared/supplement-order-api';
import type { SupplementReview } from '../../shared/part-supplement-api';
import { decodeSupplement, stageSupplement } from './supplement-candidates';
import { encodeRgbaToPngBuffer } from './autorig/RgbaImageCodec';
import { readBoundedJsonFile, writeDurableJsonFile } from './fla-commit-primitives';

const Id = z.string().regex(/^(?!sk-)[\w.:-]{1,100}$/iu);
export const Delivery = z.strictObject({
  requestId: Id.optional(), receiptId: Id.optional(), usage: SupplementUsage.optional(),
  usageMicros: z.int().nonnegative().optional(), billedImages: z.int().min(0).max(3).optional(),
  bill: SupplementBill.optional(), images: z.array(z.string()).max(3).optional(),
  unexecuted: z.boolean().optional(), reason: z.string().max(140).optional(),
});
export type Delivery = z.infer<typeof Delivery>;

export function simulationReceipt(job: SupplementJob, count: number): Delivery {
  const identity = { requestId: 'sim-' + job.clientId, receiptId: 'receipt-' + job.operationId };
  const usageMicros = count * Math.max(0,job.grant.offer.perImageMicros - 1);
  const micros = job.scenario === 'over' ? job.estimateMicros + 10501 : usageMicros;
  return { ...identity, billedImages: count, usageMicros,
    usage: { input_tokens: 221, input_tokens_details: { text_tokens: 21, image_tokens: 200 },
      output_tokens: 530 * count, total_tokens: 221 + 530 * count },
    bill: { currency: job.grant.offer.currency, scope: 'request', micros, date: job.createdAt.slice(0,10) } };
}

export function simulatedImages(review: SupplementReview, count: number) {
  const input = review.images[0];
  if (!input) return Array.from({length:count},(_,index) => {
    // Fixed offline contact fixture. It does not pretend to interpret the prompt.
    const data = new Uint8ClampedArray(1024*1024*4);
    const rim = [[184,125,48,255],[64,106,184,255],[167,46,42,255]][index]!;
    for (let y=0;y<400;y++) for (let x=0;x<800;x++) {
      const u = Math.abs((x - 399.5) / 400);
      const lip = u*u + ((y - 60)/60)**2;
      const bowl = y >= 60 && y < 370 && u <= Math.sqrt(1 - ((y-60)/326)**2);
      const foot = y>=369 && u<.32;
      if (lip>1 && !bowl && !foot) continue;
      const color = lip<.80 ? [160,186,210,255] : lip<=1 || foot ? rim :
        x<160 || y>280 ? [185,204,218,255] : [232,242,247,255];
      data.set(color,((y+312)*1024+x+112)*4);
    }
    return encodeRgbaToPngBuffer({width:1024,height:1024,data}).toString('base64');
  });
  const original = decodeSupplement(Buffer.from(input.png, 'base64'), { width: 1024, height: 1024 }, false);
  return Array.from({length:count}, (_,index) => {
    const data = original.data.slice();
    for (let i = 0; i < data.length; i += 4) if (data[i+3]) {
      const channel = i + index;
      data[channel] = data[channel]! > 128 ? data[channel]! - 30 : data[channel]! + 30;
    }
    return encodeRgbaToPngBuffer({ ...original, data }).toString('base64');
  });
}

export async function simulateDelivery(job: SupplementJob, review: SupplementReview): Promise<Delivery> {
  const requestId = 'sim-' + job.clientId;
  switch (job.scenario) {
    case 'disconnect': return { requestId, reason: '发出后断线，先核对原单。' };
    case 'timeout': return { reason: '服务超时，未重试。' };
    case 'rate-limit': return { requestId, unexecuted:true, reason:'限速，已确认未执行。' };
    case 'exhausted': return { requestId, unexecuted:true, reason:'服务额度耗尽，已确认未执行。' };
    case 'rejected': return { requestId, unexecuted:true, reason:'服务拒绝，已确认未执行。' };
  }
  const count = job.scenario === 'partial' ? 1 : job.images;
  const result = simulationReceipt(job,count);
  const images = simulatedImages(review,count);
  if (job.scenario === 'broken') images[0] = 'broken-image';
  if (job.scenario === 'partial') return { requestId, images, usage:result.usage, usageMicros:result.usageMicros, reason:'部分到图，费用未决。' };
  if (job.scenario === 'aggregate') return { requestId, images, usage:result.usage, usageMicros:result.usageMicros,
    bill:{...result.bill!,scope:'project-day',micros:317568}, reason:'仅有项目日账单，不能归为本单实耗。' };
  return { ...result, images };
}

const delayedFile = (directory: string, job: SupplementJob) => path.join(directory, 'late-' + job.operationId + '.json');
const limits = { label: '模拟迟到回执', maxBytes: 32 * 1024 * 1024 };

/** The simulator can deliver an old image after the shot has been edited.
 * The stored reply is from the original request. Do not rebuild on read. */
export async function deferDelivery(directory: string, job: SupplementJob, result: Delivery) {
  const targetPath = delayedFile(directory,job);
  await writeDurableJsonFile(Delivery.parse(result), { ...limits, targetPath, temporaryPath: targetPath + '.tmp', replaceExisting:false });
  job.requestId = result.requestId;
  job.reason = '等待原单回执。';
}
export async function forgetDelayed(directory: string, job: SupplementJob) {
  if (job.scenario === 'late') await unlink(delayedFile(directory,job)).catch(() => undefined);
}

export async function simulatedReconciliation(directory: string, job: SupplementJob, executed: boolean): Promise<Delivery> {
  if (!executed) {
    if (job.received || job.usage || job.bill || job.scenario === 'late') throw new Error('已有执行证据。');
    return { unexecuted:true,reason:'模拟回执已确认未执行。' };
  }
  if (job.scenario === 'late') {
    const delayed = await readBoundedJsonFile(delayedFile(directory,job), limits.maxBytes, Delivery, limits.label);
    if (!delayed || delayed.requestId !== job.requestId) throw new Error('未找到原回执。');
    return delayed;
  }
  return simulationReceipt(job,job.received || job.images);
}

/** Only trusted, request-scoped bills settle the reservation. Candidate
 * validation is per image and independent of accounting. */
export async function receiveSupplement(directory: string, job: SupplementJob, raw: Delivery) {
  if (job.state !== 'unknown') return;
  const result = Delivery.parse(raw);
  if (job.requestId && result.requestId && result.requestId !== job.requestId) throw new Error('回执请求号不一致。');
  job.requestId ??= result.requestId;
  job.reason = result.reason;
  if (result.unexecuted) {
    if (job.received || job.usage || job.bill || result.images?.length || result.bill || result.usage) throw new Error('已有执行证据。');
    job.state = 'released';
    return;
  }
  const { offer, brief, reviewId } = job.grant;
  if (!job.received) for (const png of result.images?.slice(0,job.images) ?? []) {
    job.received++;
    try {
      const bytes = Buffer.from(png,'base64');
      decodeSupplement(bytes, {width:1024,height:1024}, brief.purpose !== 'floor');
      const row = await stageSupplement(directory, { brief, reviewId, layout:'padded', origin:offer.provider, operationId:job.operationId },bytes);
      job.candidateIds.push(row.id);
    } catch { job.invalid++; }
  }
  job.usage ??= result.usage;
  job.usageMicros ??= result.usageMicros;
  if (result.bill && result.bill.currency === offer.currency) {
    job.bill = result.bill;
    if (result.receiptId && result.bill.scope === 'request' && result.billedImages !== undefined && result.billedImages <= job.images) {
      job.receiptId = result.receiptId;
      job.billedImages = result.billedImages;
      job.state = 'settled';
    }
  }
  if (job.invalid) job.reason = '部分图像损坏或未能暂存，已保留其他候选和用量。';
  else if (job.state === 'unknown') job.reason ??= '费用待核清，保留预留。';
}
