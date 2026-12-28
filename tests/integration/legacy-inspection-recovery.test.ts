import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { createDesktopLibraryInspectionQueue } from '../../src/main/ipc/desktop-library-inspection-queue';
import { createArsenalStorage } from '../../src/main/services/arsenal-storage';

it('checks the old queue on the first upgraded launch when a valid empty file replaced a retaining receipt', async()=>{
  const root=await realpath(await mkdtemp(path.join(tmpdir(),'panda-legacy-queue-')));
  try {
    const profile=path.join(root,'profile'),source=path.join(root,'source'),target=path.join(root,'target');
    await Promise.all([profile,source,target].map(dir=>mkdir(dir)));
  const batchId = crypto.randomUUID(), id = crypto.randomUUID(), digest = 'a'.repeat(64);
  const candidate = { root: source, relativePath: 'old.fla', expectedSource: 'v1', libraryItemName: 'old' };
  const item = { id, state:'pending', phase:'retaining', candidate, sourceVersion:'v1:sha256:'+digest, previewSha256:digest, continuation:'resume-exact' };
  const original = JSON.stringify({ version:1, batches:[{id:batchId,mode:'stopped',items:[item]}] });
    const name='arsenal-inspection-queue-v1.json';
    const prior=createArsenalShelf(profile,async value=>Buffer.from(value,'base64'));
    try { await prior.setAgentAccess(source,{level:1}); } finally {prior.close();}
    await writeFile(path.join(profile,name),original);
    const initial=await createArsenalStorage(profile);
    await initial.changeDurable('knowledge',source,target);
    initial.close();
    const moved=await createArsenalStorage(profile);
    const active=moved.knowledgeDirectory,file=path.join(active,name);
    expect(path.dirname(active)).toBe(target);
    expect(await readFile(file,'utf8')).toBe(original);
    moved.close();
    // Reproduce the exact pre-witness storage format.
    const settings=path.join(profile,'arsenal-cache-settings-v1.json');
  const oldSettings = JSON.parse(await readFile(settings, 'utf8'));
  delete oldSettings.durable.knowledge.knowledgeWitness;
  await rm(path.join(profile, 'arsenal-knowledge-witness-v1.json'));
  await writeFile(settings, JSON.stringify(oldSettings));
  const legacy = new (process.getBuiltinModule('node:sqlite')!.DatabaseSync)(path.join(active, 'arsenal-choices-v1.sqlite'));
  legacy.exec('DROP TABLE arsenal_store_identity'); legacy.close();
    // Before the new version sees the profile, a stale empty queue arrives.
    await rename(file,file+'.saved');
    await writeFile(file,JSON.stringify({version:1,batches:[]}));
    const found=await createArsenalStorage(profile);
    const shelf=createArsenalShelf(active,async value=>Buffer.from(value,'base64'),undefined,undefined,found.assertKnowledgeDirectory);
    const queue=createDesktopLibraryInspectionQueue(active,{} as Parameters<typeof createDesktopLibraryInspectionQueue>[1],
      shelf,found.assertKnowledgeDirectory,found.readKnowledgeQueue,undefined,found.queueOwner);
    queue.setForegroundBlocked(true);
    try {
      await found.bindKnowledgeDatabase(shelf.openDatabase);
      expect(await shelf.run(source,{type:'access'},'agent')).toMatchObject({agentAccess:{level:1}});
      const status=await queue.command({type:'status'});
      if (status.ok) expect.soft(status.data.batches).toMatchObject([{batchId,items:[{id,continuation:'resume-exact'}]}]);
      const retry=await queue.command({type:'submit',batchId,retain:true,candidates:[candidate]});
      if (retry.ok) expect(retry.data.batch).toMatchObject({batchId,items:[{id,continuation:'resume-exact'}]});
    } finally {queue.close();shelf.close();found.close();}
  } finally {await rm(root,{recursive:true,force:true});}
});
