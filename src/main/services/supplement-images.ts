import { z } from 'zod';
import { SupplementUsage, type SupplementJob } from '../../shared/supplement-order-api';
import type { SupplementReview } from '../../shared/part-supplement-api';
import type { SupplementGateway } from './SupplementOrderService';
import { simulateDelivery, type Delivery } from './supplement-receipts';
import { simulationAccount } from './supplement-quota';

type Lookup = Pick<SupplementJob,'clientId'|'requestId'|'operationId'> & { brokerId?: string };
type Charge = Pick<SupplementJob,'operationId'|'estimateMicros'> & Pick<SupplementJob['grant'],'expiresAt'|'offer'>;
type SendOnce = (request: Request) => Promise<Response>;

/** Installed by trusted host code only. Authentication and any physical HTTP
 * connection belong to that service. Neither is part of the IPC protocol. */
export type ImagesBroker = {
  account: SupplementGateway['account'];
  sendOnce(request: Request, charge: Charge): Promise<Response>;
  lookup?(ids: Lookup): Promise<Delivery | undefined>;
};

const imageResult = z.object({ b64_json:z.base64().max(12_000_000) });
const bodyResult = z.object({ data:z.array(z.unknown()).max(3), usage:z.unknown().optional() });
const imageError = z.object({ error:z.object({ code:z.string().optional(), type:z.string().optional() }) });
const requestId = z.string().regex(/^(?!sk-)[\w.:-]{1,100}$/iu);

function imagesRequest(job: SupplementJob, review: SupplementReview) {
  const { offer, brief } = job.grant;
  const fields = { model:offer.model, prompt:review.prompt, size:'1024x1024', quality:'medium', output_format:'png',
    background:brief.purpose === 'floor' ? 'opaque' : 'transparent', n:job.images };
  const base = { method:'POST', redirect:'error' as const, credentials:'omit' as const, signal:AbortSignal.timeout(120_000) };
  const headers = { 'X-Client-Request-Id':job.clientId };
  if (review.reviewId !== job.grant.reviewId) throw new Error('图文已变。');
  if (offer.tool === 'generate') {
    if (brief.target.kind !== 'new' || brief.purpose !== 'prop' || review.images.length || review.mask)
      throw new Error('新道具只允许已核实的文字。');
    return new Request('https://api.openai.com/v1/images/generations', { ...base, body:JSON.stringify(fields),
      headers:{ ...headers, 'Content-Type':'application/json' } });
  }
  if (!review.mask || review.images[0]?.kind !== 'target')
    throw new Error('请核实原图和蒙版。');
  const form = new FormData();
  for (const [key,value] of Object.entries(fields)) form.set(key,String(value));
  const png = (data:string) => new Blob([new Uint8Array(Buffer.from(data,'base64'))], {type:'image/png'});
  for (const [index,image] of review.images.entries()) {
    form.append('image[]',png(image.png),index === 0 ? 'target.png' : 'reference-' + index + '.png');
  }
  form.set('mask',png(review.mask),'mask.png');
  return new Request('https://api.openai.com/v1/images/edits',{ ...base, headers, body:form });
}

export async function readImagesBody(response: Response, maxBytes = 36 * 1024 * 1024) {
  if (!response.body) return;
  if (Number(response.headers.get('content-length')) > maxBytes) { await response.body.cancel(); return; }
  const reader = response.body.getReader(), chunks:Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    total += value.byteLength;
    if (total > maxBytes) { await reader.cancel(); return; }
    chunks.push(value);
  }
}

/** One dispatch only, with no retrying SDK, redirects, URL downloads, error
 * bodies or arbitrary provider metadata crossing back into the project. */
async function exchange(job: SupplementJob, review: SupplementReview, sendOnce: SendOnce): Promise<Delivery> {
  const request = imagesRequest(job,review);
  let response: Response;
  try { response = await sendOnce(request); }
  catch (error) {
    const timeout = request.signal.aborted || (error instanceof Error && error.name === 'TimeoutError');
    return {reason:timeout ? '服务超时，未重试。' : '发出后断线，先核对原单。'};
  }
  const id = requestId.safeParse(response.headers.get('x-request-id'));
  const identity = {requestId:id.success ? id.data : undefined};
  const body = await readImagesBody(response).catch(() => undefined);
  if (!response.ok) {
    const error = imageError.safeParse(body);
    const quota = error.success && [error.data.error.code,error.data.error.type].some(code =>
      code === 'insufficient_quota' || code === 'billing_hard_limit_reached');
    const reason = quota ? '服务额度耗尽。' : response.status === 429 ? '服务限速。' : '服务拒绝或暂不可用。';
    return { ...identity, reason };
  }
  const data = bodyResult.safeParse(body);
  if (!data.success) return { ...identity,reason:'服务回包格式异常，请核对原单。' };
  const usage = SupplementUsage.safeParse(data.data.usage);
  const images = data.data.data.slice(0,job.images).map(row => {
    const png = imageResult.safeParse(row);
    return png.success ? png.data.b64_json : '';
  });
  return { ...identity, usage:usage.success ? usage.data : undefined, images };
}

export function controlledImagesGateway(broker: ImagesBroker): SupplementGateway {
  return {
    account: async () => {
      const account = await broker.account();
      return { ...account, offers:account.offers.filter(row => row.provider === 'images') };
    },
    send: (job,review) => exchange(job,review,request => broker.sendOnce(request, {
      operationId:job.operationId, estimateMicros:job.estimateMicros, expiresAt:job.grant.expiresAt, offer:job.grant.offer,
    })),
    lookup: ({clientId,requestId,operationId,grant}) =>
      broker.lookup?.({ clientId,requestId,operationId,brokerId:grant.offer.brokerId }) ?? Promise.resolve(undefined),
  };
}

async function unpackMaterial(request: Request, review: SupplementReview) {
  if (request.url.endsWith('/generations')) {
    const data = z.strictObject({ prompt:z.literal(review.prompt), model:z.string(), size:z.literal('1024x1024'),
      output_format:z.literal('png'), quality:z.literal('medium'), background:z.literal('transparent'), n:z.int() })
      .parse(await request.json());
    return { ...review, prompt:data.prompt };
  }
  const body = await request.formData(), inputs = body.getAll('image[]');
  if (body.get('prompt') !== review.prompt || inputs.length !== review.images.length) throw new Error('图文不一致。');
  const read = async (item: FormDataEntryValue | null) =>
    item instanceof Blob ? Buffer.from(await item.arrayBuffer()).toString('base64') : '';
  const mask = await read(body.get('mask'));
  const images = await Promise.all(inputs.map(async (entry,i) => ({ ...review.images[i]!, png:await read(entry) })));
  if (mask !== review.mask || images.some((row,i) => row.png !== review.images[i]?.png)) throw new Error('图像不一致。');
  return { ...review, mask, images };
}

/** The offline endpoint consumes the serialized body, even in the packaged
 * workbench. Its separate, explicitly simulated bill is never inferred from
 * the Images usage response. */
export async function simulateImages(job: SupplementJob, review: SupplementReview): Promise<Delivery> {
  let billing: Delivery = {};
  const result = await exchange(job,review,async request => {
    const material = await unpackMaterial(request,review);
    const { images, requestId, usage, ...receipt } = await simulateDelivery(job,material);
    if (job.scenario === 'disconnect') return new Response('',{status:503,headers:{'x-request-id':requestId!}});
    if (job.scenario === 'timeout') throw new DOMException('Timeout','TimeoutError');
    billing = receipt;
    const headers = requestId ? { 'x-request-id':requestId } : undefined;
    if (receipt.unexecuted) {
      const code = job.scenario === 'exhausted' ? 'insufficient_quota' : 'rejected';
      return Response.json({error:{code}}, {status:job.scenario === 'rejected' ? 403 : 429,headers});
    }
    return Response.json({ data:images?.map(b64_json => ({b64_json})),usage },{headers});
  });
  if (job.scenario === 'disconnect') return { ...result, reason:'发出后断线，先核对原单。' };
  return { ...result, ...billing };
}

export const offlineImagesGateway: SupplementGateway = { account:simulationAccount, send:simulateImages };
