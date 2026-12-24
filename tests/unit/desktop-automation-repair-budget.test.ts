import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createRepairBudgetStore } from '../../src/main/ipc/desktop-automation-repair-budget';

it('reserves one numbered attempt across overlapping stores and never replays unknown work', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'repair-numbered-'));
  try {
    const a = createRepairBudgetStore(root);
    const b = createRepairBudgetStore(root);
    const key = { root, projectId: randomUUID(), shotId: randomUUID(), markerId: randomUUID() };
    const directory = await a.locate(key);
    const request = { attemptId: randomUUID(), requestFingerprint: 'a'.repeat(64) };
    const reservations = await Promise.all([a.reserve(directory, 3, request), b.reserve(directory, 3, request)]);
    const reservation = reservations.find(Boolean)!;
    expect(reservations.filter(Boolean)).toHaveLength(1);
    expect(await b.read(directory)).toMatchObject({ consumed: 1, known: 0 });
    expect(await b.lookup(directory, request)).toMatchObject({ outcome: 'unknown' });
    expect(await b.reserve(directory, 3, request)).toBeNull();
    await expect(b.lookup(directory, { ...request, requestFingerprint: 'b'.repeat(64) })).rejects.toThrow();
    const candidateId = randomUUID();
    await a.settle(directory, reservation, { outcome: 'candidate', candidateId });
    const reopened = createRepairBudgetStore(root);
    expect(await reopened.lookup(directory, request)).toEqual({ outcome: 'candidate', candidateId });
    expect(await reopened.reserve(directory, 3, request)).toBeNull();
    expect(await reopened.read(directory)).toMatchObject({ consumed: 1, known: 1 });
    expect(await reopened.read(await reopened.locate({ ...key, markerId: randomUUID() }))).toMatchObject({ consumed: 0, known: 0 });
  } finally { await rm(root, { recursive: true, force: true }); }
});
