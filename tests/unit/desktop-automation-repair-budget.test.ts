import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import * as primitives from '../../src/main/services/fla-commit-primitives';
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


it('does not readmit an orphaned skin trial even when a previous lookup saw no attempt', async () => {
  const root=await mkdtemp(path.join(tmpdir(),'repair-skin-orphan-'));
  try {
    const a=createRepairBudgetStore(root), b=createRepairBudgetStore(root);
    const directory=await a.locateSkinTrial({root,projectId:randomUUID(),shotId:randomUUID(),layerId:randomUUID(),batchId:randomUUID()});
    const request={attemptId:randomUUID(),requestFingerprint:'a'.repeat(64)};
    expect(await a.lookupSkinTrial(directory,request)).toBeNull();
    const reservation=await b.reserveSkinTrial(directory,3,request);
    if (!reservation) throw Error('Missing first admission');
    const candidateId=randomUUID();
    await b.settle(directory,reservation,{outcome:'candidate',candidateId});
    const file=path.join(directory,request.attemptId.toLowerCase()+'.request');
    const bytes=await readFile(file);
    await rm(file);
    // Reserve independently protects the lookup-to-admission boundary.
    expect(await a.reserveSkinTrial(directory,3,request)).toBeNull();
    expect(await a.lookupSkinTrial(directory,request)).toMatchObject({outcome:'unknown'});
    const changed={...request,requestFingerprint:'b'.repeat(64)};
    await expect(a.lookupSkinTrial(directory,changed)).rejects.toThrow(/different input/);
    await expect(a.reserveSkinTrial(directory,3,changed)).rejects.toThrow(/different input/);
    await expect(readFile(file)).rejects.toMatchObject({code:'ENOENT'});
    expect(await a.read(directory)).toMatchObject({consumed:1,known:1});
    await writeFile(file,bytes);
    expect(await a.lookupSkinTrial(directory,request)).toMatchObject({outcome:'candidate',candidateId});
    expect(await a.reserveSkinTrial(directory,3,request)).toBeNull();
    expect(await a.read(directory)).toMatchObject({consumed:1,known:1});
  } finally { await rm(root,{recursive:true,force:true}); }
});


it('cannot dispatch a skin trial if its newly published claim directory disappears before accounting', async () => {
  const root=await mkdtemp(path.join(tmpdir(),'repair-skin-admission-'));
  const a=createRepairBudgetStore(root);
  const directory=await a.locateSkinTrial({root,projectId:randomUUID(),shotId:randomUUID(),layerId:randomUUID(),batchId:randomUUID()});
  const moved=directory+'.removed';
  const actual=primitives.writeDurableJsonFile;
  const spy=vi.spyOn(primitives,'writeDurableJsonFile').mockImplementation(async(value,options)=>{
    await actual(value,options);
    if(options.targetPath===path.join(directory,'1.claim'))await rename(directory,moved);
  });
  const request={attemptId:randomUUID(),requestFingerprint:'a'.repeat(64)};
  const next={attemptId:randomUUID(),requestFingerprint:'b'.repeat(64)};
  try {
    await expect(a.reserveSkinTrial(directory,3,request)).rejects.toThrow();
    spy.mockRestore();
    // The exact successful claim publication must remain externally witnessed
    // even though a rescan sees no in-directory claim.
    expect(JSON.parse(await readFile(directory+'.1.admitted','utf8'))).toEqual(request);
    const reopened=createRepairBudgetStore(root);
    await expect(reopened.reserveSkinTrial(directory,3,request)).rejects.toThrow();
    await expect(reopened.reserveSkinTrial(directory,3,next)).rejects.toThrow();
    await rename(moved,directory);
    expect(await reopened.lookupSkinTrial(directory,request)).toMatchObject({outcome:'unknown'});
    expect(await reopened.reserveSkinTrial(directory,3,request)).toBeNull();
    const second=await reopened.reserveSkinTrial(directory,3,next);
    expect(second).toMatchObject({index:2,budget:{consumed:2,known:0}});
    if (!second?.assertAdmissionCurrent) throw new Error('Missing exact admission witness');
    expect(second.assertAdmissionCurrent).not.toThrow();
    await rename(directory,moved);
    expect(second.assertAdmissionCurrent).toThrow();
    await rename(moved,directory);
  } finally {spy.mockRestore();await rm(root,{recursive:true,force:true});}
});
