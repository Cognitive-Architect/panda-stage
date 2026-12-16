import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { Project } from '../../src/domain';
import {
  HiddenExportLoadFormalRequestSchema, MAX_RETAINED_FORMAL_MEDIA_BYTES, MAX_RETAINED_FORMAL_MEDIA_ENTRIES,
  type ExportLoadFormalRequest,
} from '../../src/shared/export-types';
import { planFormalMediaTransport } from '../../src/main/windows/formal-media-transport';

type Medium = ExportLoadFormalRequest['media'][number];
const media = (bytes: Medium['bytes'], assetId = randomUUID(), mimeType: Medium['mimeType'] = 'image/png') =>
  ({ assetId, mimeType, bytes });
const project = { id: randomUUID() } as Project;
const load = (media: Medium[], withProject = project): ExportLoadFormalRequest =>
  ({ project: withProject, jobId: randomUUID(), cameraMode: 'static', media });

it('elides only exact bytes from the previous acknowledged job and gives unchanged data its explicit lineage', () => {
  const same = media(Uint8Array.of(1, 2)), changed = media(Uint8Array.of(7, 8)), changedMime = media(Uint8Array.of(9, 10));
  const removed = media(Uint8Array.of(11));
  const first = load([same, changed, changedMime, removed]);
  const old = planFormalMediaTransport(first, undefined);
  expect(old.request).toBe(first);

  const newByte = { ...changed, bytes: Uint8Array.of(7, 42) };
  const newMime = { ...changedMime, mimeType: 'image/jpeg' as const };
  const amended = load([{ ...same, bytes: Uint8Array.from(same.bytes) }, newByte, newMime]);
  const result = planFormalMediaTransport(amended, old.next);
  expect(result.request).toMatchObject({
    media: [newByte, newMime], retainedMedia: { fromJobId: first.jobId, projectId: project.id,
      assets: [{ assetId: same.assetId, byteLength: 2, mimeType: 'image/png' }] },
  });
  expect(HiddenExportLoadFormalRequestSchema.safeParse(result.request).success).toBe(true);
  expect(result.next?.entries.has(removed.assetId)).toBe(false);
  expect([...result.next!.entries.values()].every(item => !('bytes' in item))).toBe(true);
  expect(planFormalMediaTransport(load(amended.media, { ...project, id: randomUUID() }), old.next).request)
    .not.toHaveProperty('retainedMedia');
  expect(planFormalMediaTransport({ ...amended, jobId: first.jobId }, old.next).request)
    .not.toHaveProperty('retainedMedia');
});

it('bounds lineage by both eligible frozen bytes and entry count while sending every over-budget asset in full', () => {
  const huge = media(new Uint8Array(MAX_RETAINED_FORMAL_MEDIA_BYTES + 1));
  const ceiling = media(new Uint8Array(MAX_RETAINED_FORMAL_MEDIA_BYTES));
  const nextByte = media(Uint8Array.of(42));
  const request = load([huge, ceiling, nextByte]);
  const first = planFormalMediaTransport(request, undefined);
  const second = planFormalMediaTransport(load(request.media), first.next);
  expect(first.next?.entries.size).toBe(1);
  expect(second.request.media).toHaveLength(2);
  expect(second.request.media[0]).toBe(huge);
  expect(second.request.media[1]).toBe(nextByte);
  expect(second.request.retainedMedia).toMatchObject({ assets: [{ assetId: ceiling.assetId }] });

  const many = Array.from({ length: MAX_RETAINED_FORMAL_MEDIA_ENTRIES + 1 }, (_, i) => media(Uint8Array.of(i)));
  const last = many.at(-1)!;
  const capped = planFormalMediaTransport(load(many), planFormalMediaTransport(load(many), undefined).next);
  expect(capped.request).toMatchObject({ media: [last] });
  expect(capped.next?.entries.size).toBe(MAX_RETAINED_FORMAL_MEDIA_ENTRIES);
});
