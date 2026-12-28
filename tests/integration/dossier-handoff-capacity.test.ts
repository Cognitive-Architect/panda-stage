import { mkdtemp, mkdir, lstat, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { selectedSourceVersion } from '../../src/main/services/selected-source-version';
import { materialIdentityKey } from '../../src/main/ipc/arsenal-material-links';

it('lets the director hand off one small dossier when excluded private excerpts fill the backup budget', async()=>{
  const profile = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-dossier-handoff-')));
  const root = path.join(profile, 'materials'), dest = path.join(profile, 'recipient');
  await mkdir(root); await mkdir(dest);
  const privateNote = '私人样本，请勿交接';
  const visibleFile = 'approved.png';
  const shelf = createArsenalShelf(profile);
  const file = path.join(profile, 'share.arsenal');
  const mode = { type: 'backup', file, includeKnowledge: true, knowledgeOnly: true, knowledgeHandoff: true } as const;
  const identity = async (directory: string, relativePath: string) => ({ relativePath,
    sourceVersion: selectedSourceVersion(await lstat(path.join(directory, relativePath), { bigint: true })) });
  const record = async (relativePath: string, value: string) => {
    await writeFile(path.join(root, relativePath), relativePath);
    await shelf.run(root, { type: 'material-dossier-record', anchor: await identity(root, relativePath),
      category: 'prop', entry: { field: 'usage', value }, note: privateNote, basis: 'observed' }, 'director');
  };
  try {
    await record(visibleFile, '可交接用途');
    const inventory=await shelf.transfer(root,mode);
    const ids=inventory.knowledgeDossiers!.samples.map(row=>row.id);
    expect(ids).toHaveLength(1);
    const selected={...mode,knowledgeDossierIds:ids};
    const initial=await shelf.transfer(root,selected);
    expect(initial.knowledge?.pending).toBe(0);
    const db=new DatabaseSync(path.join(profile,'arsenal-choices-v1.sqlite'));
    try {
      const insert=db.prepare('INSERT INTO material_author_notes(root,source,source_digest,document,document_digest,field,value) VALUES(?,?,?,?,?,?,?)');
      const key=(relativePath:string)=>materialIdentityKey({relativePath,sourceVersion:'v1'});
      db.exec('BEGIN');
      for(let i=0;i<64;i++)for(let j=0;j<64;j++)insert.run(root,key(i+'.fla'),'a'.repeat(64),key(i+'.txt'),'b'.repeat(64),'author','私人摘录'+j);
      db.exec('COMMIT');
    } finally { db.close(); }
    const report=await shelf.transfer(root,selected);
    expect(report.bytes).toBe(initial.bytes);
    expect(report.knowledgeDossiers?.total).toBe(1);
    expect(JSON.stringify(report)).not.toContain('私人摘录');
  } finally { shelf.close(); await rm(profile,{recursive:true,force:true}); }
});
