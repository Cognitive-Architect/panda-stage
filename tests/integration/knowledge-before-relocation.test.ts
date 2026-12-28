import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { createDesktopLibraryInspectionQueue } from '../../src/main/ipc/desktop-library-inspection-queue';
import { createArsenalStorage } from '../../src/main/services/arsenal-storage';

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'panda-before-move-')));
  const profile = path.join(root,'profile'), source = path.join(root,'source'), target = path.join(root,'target');
  await Promise.all([profile,source,target].map(dir=>mkdir(dir)));
  async function start() {
    const storage = await createArsenalStorage(profile);
    const dir = storage.knowledgeDirectory;
    const shelf = createArsenalShelf(dir,async value=>Buffer.from(value,'base64'),undefined,undefined,storage.assertKnowledgeDirectory);
    await storage.bindKnowledgeDatabase(shelf.openDatabase);
    const queue = createDesktopLibraryInspectionQueue(dir,{} as Parameters<typeof createDesktopLibraryInspectionQueue>[1],
      shelf,storage.assertKnowledgeDirectory,storage.readKnowledgeQueue,undefined,storage.queueOwner);
    queue.setForegroundBlocked(true);
    return { storage, shelf, queue, close(){ queue.close(); shelf.close(); storage.close(); } };
  }
  return {profile,source,target,start,cleanup:()=>rm(root,{recursive:true,force:true})};
}

it.each(['absent','empty','damaged'])('preserves permissions for an unmoved legacy profile with a %s queue', async state=>{
  const f=await fixture();
  try {
    const old=createArsenalShelf(f.profile);
    try {await old.setAgentAccess(f.source,{level:1});} finally {old.close();}
    if (state!=='absent') await writeFile(path.join(f.profile,'arsenal-inspection-queue-v1.json'),
      state==='empty' ? '{"version":1,"batches":[]}' : '{');
    const current=await f.start();
    try {
      expect(await current.shelf.run(f.source,{type:'access'},'director')).toMatchObject({agentAccess:{level:1}});
      expect((await current.queue.command({type:'status'})).ok).toBe(false);
      if(state==='absent') await current.storage.initializeKnowledgeQueue();
      else if(state==='empty') await current.storage.recoverKnowledgeQueue();
      else return;
      expect((await current.queue.command({type:'status'})).ok).toBe(true);
    } finally {current.close();}
  } finally {await f.cleanup();}
});

it('S1 never grants preview or L5 if the permissions DB disappears just before the first relocation', async()=>{
  const f=await fixture();
  try {
    const a=await f.start();
    try {
      await a.shelf.setAgentAccess(f.source,{level:1});
      await a.shelf.setAgentPreview(f.source,false);
      expect(a.shelf.canOperate(f.source,5)).toBe(false);
      expect(a.shelf.mayPreview(f.source)).toBe(false);
    } finally { a.close(); }
    const db=path.join(f.profile,'arsenal-choices-v1.sqlite');
    await rename(db,db+'.saved');
    const b=await f.start();
    try {
      expect.soft({full:b.shelf.canOperate(f.source,5),preview:b.shelf.mayPreview(f.source)}).toEqual({full:false,preview:false});
      if (b.storage.status().knowledgeUnavailable) return;
      try { await b.storage.changeDurable('knowledge',f.source,f.target); }
      catch (error) { expect(String(error)).toMatch(/资料|权限|找回|sqlite|知识/i); }
    } finally { b.close(); }
    const c=await f.start();
    try {
      if (c.storage.status().knowledgeUnavailable) return;
      expect(await c.shelf.run(f.source,{type:'access'},'agent')).toMatchObject({agentAccess:{level:1},agentPreview:'blocked'});
    } finally { c.close(); }
  } finally {await f.cleanup();}
});

it('S2 a first relocation must not reset an admitted queue already reported missing in the live session',async()=>{
  const f=await fixture();
  const batchId=crypto.randomUUID(), request={type:'submit' as const,batchId,retain:true as const,
    candidates:[{root:f.source,relativePath:'old.fla',expectedSource:'v1',libraryItemName:'old'}]};
  try {
    const a=await f.start();
    let itemId:string;
    try {
      await a.shelf.setAgentAccess(f.source,{level:5});
      expect(await a.queue.command(request)).toMatchObject({ok:true});
      const state=await a.queue.command({type:'status'});
      if (!state.ok) throw Error('Initial status not available');
      itemId=(state.data.batches as {items:{id:string}[]}[])[0]!.items[0]!.id;
      expect(itemId).toBeTruthy();
      const file=path.join(f.profile,'arsenal-inspection-queue-v1.json');
      await rename(file,file+'.saved');
      expect(await a.queue.command({type:'status'})).toMatchObject({ok:false});
      try { await a.storage.changeDurable('knowledge',f.source,f.target); }
      catch (error) { expect(String(error)).toMatch(/队列|找回|queue|知识/i); }
    } finally { a.close(); }
    const b=await f.start();
    try {
      const status=await b.queue.command({type:'status'});
      if (status.ok) expect.soft(status.data.batches).toMatchObject([{batchId,items:[{id:itemId}]}]);
      const retry=await b.queue.command(request);
      if (retry.ok) expect(retry.data.batch).toMatchObject({batchId,items:[{id:itemId}]});
    } finally { b.close(); }
  } finally {await f.cleanup();}
});
