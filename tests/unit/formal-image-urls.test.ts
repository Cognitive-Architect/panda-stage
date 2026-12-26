import { expect, it, vi } from 'vitest';
import { FormalImageUrls } from '../../src/export-renderer/formal-image-urls';

it('retains decoded source URLs only for equal frozen bytes, MIME and Project', () => {
  let number = 0;
  const create = vi.fn(() => 'blob:owned-' + ++number);
  const revoke = vi.fn();
  const session = new FormalImageUrls(create, revoke);
  const image = (assetId: string, rgba: number[], mimeType: 'image/png' | 'image/jpeg' = 'image/png') =>
    ({ assetId, mimeType, bytes: Uint8Array.from(rgba) });
  const a = image('a', [27, 1, 2, 4, 7]), b = image('b', [3]);
  expect(session.replace('project', [a, b])).toEqual({ a: 'blob:owned-1', b: 'blob:owned-2' });
  const equalA = image('a', [...a.bytes]);
  expect(session.replace('project', [equalA, image('b', [3], 'image/jpeg')])).toEqual({
    a: 'blob:owned-1', b: 'blob:owned-3',
  });
  expect(revoke.mock.calls).toEqual([['blob:owned-2']]);
  expect(session.replace('project', [image('a', [27, 1, 2, 4, 6])])).toEqual({ a: 'blob:owned-4' });
  expect(session.replace('other-project', [image('a', [27, 1, 2, 4, 6])])).toEqual({ a: 'blob:owned-5' });
  session.clear();
  expect(create).toHaveBeenCalledTimes(5);
  expect(revoke.mock.calls).toEqual([['blob:owned-2'], ['blob:owned-1'], ['blob:owned-3'], ['blob:owned-4'], ['blob:owned-5']]);
});

it('revokes new provisional URLs if a formal load cannot finish building its media generation', () => {
  const revoke = vi.fn();
  const create = vi.fn().mockReturnValueOnce('blob:1').mockReturnValueOnce('blob:2').mockImplementationOnce(() => { throw new Error('unavailable'); });
  const session = new FormalImageUrls(create, revoke);
  const image = (assetId: string) => ({ assetId, mimeType: 'image/png' as const, bytes: Uint8Array.of(1) });
  session.replace('project', [image('a')]);
  expect(() => session.replace('project', [image('a'), image('b'), image('c')])).toThrow('unavailable');
  expect(revoke.mock.calls).toEqual([['blob:2']]);
  expect(session.replace('project', [image('a')])).toEqual({ a: 'blob:1' });
});

it('reconstructs omitted bytes only from its current acknowledged previous formal generation', () => {
  const prior = { assetId: 'a', mimeType: 'image/png' as const, bytes: Uint8Array.of(3, 8) };
  const session = new FormalImageUrls(() => 'blob:retained', vi.fn());
  const reuse = { fromJobId: 'old', projectId: 'project', assets: [{ assetId: 'a', mimeType: 'image/png' as const, byteLength: 2 }] };
  session.replace('project', [prior], 'old');
  expect(session.expand('project', [], reuse)).toBeNull();
  session.acknowledge('wrong');
  expect(session.expand('project', [], reuse)).toBeNull();
  session.acknowledge('old');
  expect(session.expand('project', [], reuse)).toEqual([prior]);
  expect(session.expand('other', [], reuse)).toBeNull();
  expect(session.expand('project', [], { ...reuse, fromJobId: 'new' })).toBeNull();
  expect(session.expand('project', [prior], reuse)).toBeNull();
  expect(session.expand('project', [], { ...reuse, assets: [{ ...reuse.assets[0]!, byteLength: 3 }] })).toBeNull();
  expect(session.replace('project', session.expand('project', [], reuse)!, 'new')).toEqual({ a: 'blob:retained' });
  expect(session.expand('project', [], reuse)).toBeNull();
  session.acknowledge('new');
  expect(session.expand('project', [], { ...reuse, fromJobId: 'new' })).toEqual([prior]);
  session.clear();
  expect(session.expand('project', [], { ...reuse, fromJobId: 'new' })).toBeNull();
});

it('releases exclusive job copies after the Blob snapshot without losing the image or reusing detached data', async () => {
  const session = new FormalImageUrls();
  const image = () => ({ assetId: 'x', mimeType: 'image/png' as const, bytes: Uint8Array.of(12, 34) });
  const item = image();
  try {
    const urls = session.replace('project', [item], 'first', true);
    expect(item.bytes.byteLength).toBe(0);
    expect([...new Uint8Array(await (await fetch(urls.x!)).arrayBuffer())]).toEqual([12, 34]);
    session.acknowledge('first');
    expect(session.expand('project', [], { fromJobId: 'first', projectId: 'project',
      assets: [{ assetId: 'x', mimeType: 'image/png', byteLength: 2 }] })).toBeNull();
    const retained = image();
    expect(session.replace('project', [retained], 'next').x).not.toBe(urls.x);
    expect(retained.bytes.byteLength).toBe(2);
  } finally {
    session.clear();
  }
});

it('keeps the image usable when the runtime cannot release a source buffer', () => {
  const session = new FormalImageUrls(() => 'blob:still', () => {});
  const bytes = Uint8Array.of(8, 9);
  Object.defineProperty(bytes.buffer, 'transfer', { value() { throw new TypeError('not transferable'); } });
  expect(session.replace('project', [{ assetId: 'x', mimeType: 'image/png', bytes }], 'job', true)).toEqual({ x: 'blob:still' });
  expect([...bytes]).toEqual([8, 9]);
});
