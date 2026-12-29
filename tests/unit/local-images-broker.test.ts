import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import type { RequestOptions } from 'node:https';
import { expect, it, vi } from 'vitest';
import { localImagesBroker } from '../../src/main/services/local-images-broker';
import { simulationAccount } from '../../src/main/services/supplement-quota';

const http = vi.hoisted(() => vi.fn());
vi.mock('node:https', () => ({ request:http }));

// Public loopback test certificate. Its private key was discarded.
const certificate = 'MIIBODCB4KADAgECAgkA/9nqfkjVGI0wCgYIKoZIzj0EAwIwGDEWMBQGA1UEAxMNbG9vcGJhY2stdGVzdDAeFw0yNjExMjkxMjIyMzhaFw0zNjEyMjkxMjIyMzhaMBgxFjAUBgNVBAMTDWxvb3BiYWNrLXRlc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAATFrplO7mqRzJRtDfB3eWMyjzdSoXtyeCIIEQStDpvZMMKe8tyjHwx4dhvGDWMdGcgIR60w0Yrsw3/3pqmhrMojoxMwETAPBgNVHREECDAGhwR/AAABMAoGCCqGSM49BAMCA0cAMEQCIBjniQpTe7mngOdmD5/bT5q6u9qNpPoJ7VVVEVbrz8YQAiAjxH7K/EngYws9fyc/s64XXk0SQs5FLR/BhtzqMQCzHg==';
const config = {port:48883,certificate};
const local = () => localImagesBroker(JSON.stringify(config))!;
const sample = simulationAccount();
const quote = {credit:sample.credit,offers:sample.offers.map(row=>({...row,provider:'images' as const}))};

function respond(data:unknown,status = 200) {
  http.mockImplementationOnce((_options:RequestOptions, accept:(response:Readable)=>void) =>
    Object.assign(new EventEmitter(), { end() {
      accept(Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]),{ headers:{}, statusCode:status }));
    }}));
}

it('never contacts a service on startup or accepts an address, a path, a key or an invalid certificate', () => {
  expect(localImagesBroker()).toBeUndefined();
  for(const settings of [{...config,host:'localhost'},{...config,path:'test'},{...config,token:'invalid'},
    {...config,certificate:'YWJj'},{...config,port:65536}]) {
    expect(localImagesBroker(JSON.stringify(settings))).toBeUndefined();
  }
  expect(local()).toBeDefined();
  expect(http).not.toHaveBeenCalled();
});

it('pins the loopback service, filters its quote and never follows redirects', async () => {
  const broker = local();
  respond(quote);
  const { offers } = await broker.account();
  expect(offers).toHaveLength(2);
  expect(offers[0]?.brokerId).toMatch(/^[0-9a-f]{64}$/u);
  expect(http.mock.calls.at(-1)?.[0]).toMatchObject({hostname:'127.0.0.1',port:config.port,
    rejectUnauthorized:true,agent:false,method:'GET',path:'/v1/supplement/quote'});
  respond({...quote,credit:{...quote.credit,giftOnly:false}});
  expect((await broker.account()).credit.giftOnly).toBe(false);
  respond({...quote,credit:{...quote.credit,dedicatedProject:false}});
  expect((await broker.account()).offers).toEqual([]);
  respond({...quote,credential:'forbidden'});
  expect((await broker.account()).offers).toEqual([]);
  respond(sample);
  expect((await broker.account()).offers).toEqual([]);
  respond({},302);
  expect((await broker.account()).offers).toEqual([]);
  expect(http).toHaveBeenCalledTimes(6);
});

it('binds the purchase ceiling and exact original receipt to the selected broker', async () => {
  const broker = local();
  respond(quote);
  const offer = (await broker.account()).offers[1]!;
  const operationId = randomUUID(), clientId = randomUUID();
  const charge = {operationId,estimateMicros:offer.perImageMicros,expiresAt:sample.credit.expiresAt,offer};
  const request = new Request('https://example.invalid/',{method:'POST',body:'{}'});
  await expect(broker.sendOnce(request,{...charge,offer:{...offer,brokerId:undefined}})).rejects.toThrow();
  respond({data:[]});
  await broker.sendOnce(request,charge);
  const post = http.mock.calls.at(-1)![0];
  expect(post.path).toBe('/v1/images/generations');
  expect(JSON.parse(post.headers['x-panda-images-policy'])).toEqual({...charge,giftOnly:true});
  const ids={operationId,clientId,requestId:'known',brokerId:offer.brokerId};
  await expect(broker.lookup!({...ids,brokerId:undefined})).resolves.toBeUndefined();
  respond({operationId,clientId:randomUUID(),delivery:{requestId:'known',unexecuted:true}});
  await expect(broker.lookup!(ids)).resolves.toBeUndefined();
  respond({operationId,clientId,delivery:{requestId:'other',unexecuted:true}});
  await expect(broker.lookup!(ids)).resolves.toBeUndefined();
  respond({operationId,clientId,delivery:{requestId:'known',unexecuted:true}});
  await expect(broker.lookup!(ids)).resolves.toEqual({requestId:'known',unexecuted:true});
});
