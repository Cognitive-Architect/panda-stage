import { X509Certificate } from 'node:crypto';
import { request } from 'node:https';
import { Readable } from 'node:stream';
import { z } from 'zod';
import { SupplementOffer } from '../../shared/supplement-order-api';
import { readImagesBody, type ImagesBroker } from './supplement-images';
import { Delivery } from './supplement-receipts';
import type { SupplementAccount } from './supplement-quota';

// Only the launching host can select the local service. No URL, path, key or
// account data is accepted from the renderer, an assistant, or a project.
const Config = z.strictObject({ port:z.int().min(1).max(65535), certificate:z.base64().max(16384) });
const Quote = z.strictObject({
  offers:z.array(SupplementOffer.omit({brokerId:true}).extend({provider:z.literal('images')})).max(2),
  credit:SupplementOffer.pick({organization:true, project:true, benefit:true, currency:true}).extend({
    allocatedMicros:z.int().nonnegative(), concurrentMicros:z.int().nonnegative(), expiresAt:z.iso.datetime(),
    giftOnly:z.boolean(), dedicatedProject:z.boolean(),
  }),
});
const Receipt = z.strictObject({ clientId:z.uuid(), operationId:z.uuid(), delivery:Delivery.omit({reason:true}) });
const unavailable: SupplementAccount = { offers:[], credit:{ organization:'',project:'',benefit:'',currency:'USD',
  allocatedMicros:0,concurrentMicros:0,giftOnly:false,dedicatedProject:false,expiresAt:'1970-01-01T00:00:00.000Z' } };

export function localImagesBroker(configuration?: string): ImagesBroker | undefined {
  if (!configuration || configuration.length > 20000) return;
  let port:number, certificate:X509Certificate;
  try {
    const config = Config.parse(JSON.parse(configuration));
    port = config.port;
    certificate = new X509Certificate(Buffer.from(config.certificate,'base64'));
    if (!certificate.checkIP('127.0.0.1')) return;
  } catch { return; }
  const brokerId = certificate.fingerprint256.replaceAll(':','').toLowerCase();

  // Pin the public certificate as well as the loopback address. A different
  // process inheriting a stopped service's port must never receive the crop.
  function connect(path:string, signal:AbortSignal, body?:Uint8Array, headers?:Record<string,string>) {
    return new Promise<Response>((resolve,reject) => {
      const connection = request({ hostname:'127.0.0.1', port, path, agent:false, ca:certificate.toString(),
        rejectUnauthorized:true, method:body?'POST':'GET', signal, headers,
        checkServerIdentity:(_host,peer) => peer.fingerprint256 === certificate.fingerprint256
          ? undefined : new Error('本机补件服务已变更。'),
      }, response => {
        const status = response.statusCode ?? 500;
        if (status < 200 || status > 599 || status === 204 || status === 205 || status >= 300 && status < 400) {
          response.destroy();
          reject(new Error('本机补件服务未返回原单。'));
          return;
        }
        const output = new Headers();
        for (const key of ['content-length','x-request-id']) {
          const value = response.headers[key];
          if (typeof value === 'string') output.set(key,value);
        }
        resolve(new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, {status,headers:output}));
      });
      connection.once('error',reject);
      connection.end(body);
    });
  }

  return {
    async account() {
      try {
        const response = await connect('/v1/supplement/quote',AbortSignal.timeout(3000));
        const data = await readImagesBody(response,16384);
        if (!response.ok) return unavailable;
        const {offers,credit} = Quote.parse(data);
        if (!credit.dedicatedProject || new Set(offers.map(row => row.tool)).size !== offers.length) return unavailable;
        return { credit, offers:offers.filter(row => row.organization === credit.organization && row.project === credit.project &&
          row.benefit === credit.benefit && row.currency === credit.currency).map(row => ({ ...row,brokerId })) };
      } catch { return unavailable; }
    },
    async sendOnce(material,charge) {
      if (charge.offer.brokerId !== brokerId) throw Error('本机补件服务已变更。');
      const path = charge.offer.tool === 'edit' ? '/v1/images/edits' : '/v1/images/generations';
      const headers = Object.fromEntries(material.headers);
      headers['x-panda-images-policy'] = JSON.stringify({...charge,giftOnly:true});
      return connect(path,material.signal,new Uint8Array(await material.arrayBuffer()),headers);
    },
    async lookup({brokerId:original,...ids}) {
      if (original !== brokerId) return;
      const response = await connect('/v1/supplement/receipt',AbortSignal.timeout(10000),
        Buffer.from(JSON.stringify(ids)),{'content-type':'application/json'});
      const body = await readImagesBody(response);
      if (!response.ok) return;
      const {clientId,operationId,delivery} = Receipt.parse(body);
      if (clientId !== ids.clientId || operationId !== ids.operationId ||
        ids.requestId && delivery.requestId !== ids.requestId) return;
      return delivery;
    },
  };
}