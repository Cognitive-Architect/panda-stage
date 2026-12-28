import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile, cp, lstat, rename } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { editArsenalNote } from '../../src/domain/services/ArsenalNotes';
import { ShotService } from '../../src/domain/services/ShotService';
import { createVerifiedSavedProject } from '../../src/main/ipc/arsenal-related-use';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { ProjectService } from '../../src/main/services/ProjectService';
import { sealPortableProject } from '../../src/main/services/portable-project-seal';
import { selectedSourceVersion } from '../../src/main/services/selected-source-version';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');

it('reviews and transfers selected originals, trial, corrected actor and project together without private notes', async () => {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'arsenal-continuation-')));
  const sender = path.join(folder, 'sender'), recipient = path.join(folder, 'recipient');
  const sourceProfile = path.join(sender, 'profile'), targetProfile = path.join(recipient, 'profile');
  const sourceLibrary = path.join(sender, 'library'), targetLibrary = path.join(recipient, 'library');
  await Promise.all([sourceProfile, targetProfile, sourceLibrary, targetLibrary].map(directory => mkdir(directory, { recursive: true })));
  const sourceShelf = createArsenalShelf(sourceProfile, async value => Buffer.from(value, 'base64'));
  const targetShelf = createArsenalShelf(targetProfile, async value => Buffer.from(value, 'base64'));
  try {
    const projects = new ProjectService();
    const source = await projects.create(path.join(sender, 'Origin.pandastage'), { name: '原夜戏' });
    const {project:fixture,shotId,layerId,characterId,partIds}=buildBoneFixture();
    const actionId=randomUUID(), eventId=randomUUID();
    let project = ProjectSchema.parse({ ...fixture, id: source.project.id,
      characters:fixture.characters.map(actor=>actor.id!==characterId?actor:{...actor,actions:[{
        id:actionId,name:'抬手',kind:'layered',tracks:[{partId:partIds[0],property:'transform.rotationDeg',
          keys:[{timeMs:0,value:0,interpolationToNext:'linear'},{timeMs:250,value:2,interpolationToNext:'linear'}]}],
      }]}),
      shots:fixture.shots.map(shot=>({...shot,timelineEvents:[{type:'character-action',id:eventId,layerId,actionId,startMs:0,endMs:250}]})),
      assets: fixture.assets.map(asset => ({ ...asset, relativePath: 'assets/' + asset.relativePath, sha256: digest(asset.id) })) });
    for (const asset of project.assets) await writeFile(path.join(source.projectRoot, asset.relativePath), asset.id);
    project = new ShotService().create(project, { name: '接戏空镜', durationMs: 1000 });
    const withFirst = editArsenalNote(project, shotId, { kind: 'add', category: 'repair', layerId,
      text: '导演私有修正证据', timeMs: 0 }, 'director');
    const withSecond = editArsenalNote(withFirst.project, shotId, { kind: 'add', layerId, category: 'next', text: '接着拍夜戏', timeMs: 0 }, 'director');
    const saved = await projects.save(source.projectRoot, withSecond.project);
    const copy = await projects.saveAsCopy({ projectRoot: saved.projectRoot, parentDirectory: sender,
      projectName: 'Portable', project: saved.project, handoffNoteIds: [withSecond.value], revision: 3, openInstanceId: 1 }, () => undefined);
    const seal = await sealPortableProject(copy.projectRoot, copy.project, source.projectRoot, saved.project, 3);
    const packagePath = path.join(recipient, 'incoming.json');
    await writeFile(packagePath, seal.bytes);
    const sourcePath = path.join(sourceLibrary, '夜戏.fla');
    await writeFile(sourcePath, 'synthetic original not handed over');
    const kept = await sourceShelf.run(sourceLibrary, { type: 'keep', previewId: randomUUID(), jobId: randomUUID() }, 'director', () => ({
      sourcePath, archiveEntry: undefined, libraryItemName: '夜戏参考', frameIndex: 0, frameCount: 1, sourceVersion: 'old', code: '11112222',
      sourceDigest: digest('synthetic original not handed over'), pngBase64: png, originalSize: { width: 1, height: 1 },
    }));
    if (kept.kind !== 'shelf') throw Error('Missing shelf record');
    const cardId = kept.items[0]!.id;
    await sourceShelf.run(sourceLibrary, {type:'edit',id:cardId,change:{actor:'过客', note:'私人想法'},actorReason:'内部原因'},'director');
    const anchor={ relativePath:'夜戏.fla',libraryItemName:'夜戏参考',
      sourceVersion:selectedSourceVersion(await lstat(sourcePath,{bigint:true})) };
    expect(await sourceShelf.recordActorTrial(sourceLibrary,{ ...anchor,sourcePath,sourceDigest:digest('synthetic original not handed over') },
      {jobId:randomUUID(),previewId:randomUUID(),sequenceId:randomUUID(),range:{startFrameIndex:0,endFrameIndex:1},outcome:'rendered',fps:24},
      new AbortController().signal)).toBe(true);
    await sourceShelf.run(sourceLibrary,{type:'material-dossier-record',anchor:{relativePath:anchor.relativePath,sourceVersion:anchor.sourceVersion},
      category:'action',entry:{field:'usage',value:'走夜路'},basis:'observed',note:'内部原因'},'director');
    expect(await sourceShelf.recordActorTrial(sourceLibrary,{ ...anchor,libraryItemName:'另一演员',sourcePath,sourceDigest:digest('synthetic original not handed over') },
      {jobId:randomUUID(),previewId:randomUUID(),sequenceId:randomUUID(),range:{startFrameIndex:0,endFrameIndex:1},outcome:'rendered',fps:24},
      new AbortController().signal)).toBe(true);
    const choices=await sourceShelf.bundle({op:'list',library:sourceLibrary});
    expect(choices.choices).toHaveLength(4);
    const pack={op:'pack' as const,library:sourceLibrary,destination:sender,projects:[{packagePath,sha256:seal.sha256}],
      links:[{choice:choices.choices.find(row=>row.label.includes('过客'))!.id,project:seal.sha256,actor:characterId},
        {choice:choices.choices.find(row=>row.label.includes('试演')&&row.label.includes('夜戏参考'))!.id,
          project:seal.sha256,actor:characterId, packet:{version:1 as const,seriesRef:digest('series'),performances:[{
            projectId:saved.project.id,actionId,shotId,layerId,eventId,startMs:0,endMs:250,
            definitionHash:digest('definition'),performanceHash:digest('performance'),identityRef:digest('identity'),
          }]}}],
      selections:choices.choices.map(row=>row.id)};
    const destination=path.join(sender,'single'); await mkdir(destination);
    const single={...pack,links:[],projects:[],destination,selections:pack.selections.slice(0,1)};
    const resource=await sourceShelf.bundle(single);
    expect(resource.preview).toBeTruthy();
    await rename(destination,destination+'-previous'); await mkdir(destination);
    await expect(sourceShelf.bundle({...single,confirm:{authorize:'local-copy',preview:resource.preview!}})).rejects.toThrow();
    const plan=await sourceShelf.bundle(pack);
    expect(plan.missing).toEqual([]);
    expect(plan.projects[0]!.contents.join()).not.toContain('导演私有修正证据');
    expect(plan.projects[0]!.contents.join()).toContain('接着拍夜戏');
    const confirm={preview:plan.preview!,authorize:'local-copy' as const};
    await expect(sourceShelf.bundle({...pack,confirm,selections:pack.selections.slice(1)})).rejects.toThrow();
    const sent=await sourceShelf.bundle({...pack,confirm});
    const directory=path.join(recipient,'moved');
    await cp(sent.directory!,directory,{recursive:true});
    const archive=await readFile(path.join(directory,'knowledge.arsenal'),'utf8');
    expect(archive).not.toMatch(/内部原因|私人想法/);
    const open={op:'open' as const,directory,digest:sent.digest!};
    const preview=await targetShelf.bundle(open);
    expect(preview.bytes).toEqual(sent.bytes);
    expect(preview.links).toEqual(plan.links);
    expect(preview.links![0]!.details.join()).toMatch(/场记 · 接着拍夜戏/u);
    expect(preview.links![0]!.details.join()).toContain('走夜路');
    expect(preview.links![0]!.details.join()).toContain('试演');
    const library=preview.library!;
    expect(preview.restoration?.added).toBeGreaterThanOrEqual(2);
    const restore=async()=>{
      const before=await targetShelf.bundle(open);
      return targetShelf.bundle({...open,confirm:{preview:before.preview!,authorize:'local-copy'}});
    };
    expect((await restore()).restoration?.added).toBe(preview.restoration!.added);
    const movedVersion=selectedSourceVersion(await lstat(path.join(library,'夜戏.fla'),{bigint:true}));
    expect(await targetShelf.run(library,{type:'actor-trials',anchor:{...anchor,sourceVersion:movedVersion}},'director'))
      .toMatchObject({items:[{outcome:'rendered',feedback:[]}]});
    expect(await targetShelf.run(library,{type:'material-dossier',category:'action',
      anchor:{relativePath:'夜戏.fla',sourceVersion:movedVersion}},'director'))
      .toMatchObject({fields:expect.arrayContaining([expect.objectContaining({current:expect.objectContaining({entry:{field:'usage',value:'走夜路'}})})])});
    expect(targetShelf.canOperate(path.join(library,'夜戏.fla'),4,randomUUID())).toBe(false);
    await targetShelf.setAgentAccess(library,{level:5});
    await restore();
    expect(targetShelf.canOperate(path.join(library,'夜戏.fla'),4,randomUUID())).toBe(true);
    await targetShelf.setAgentAccess(library,{level:1});
    const list=await targetShelf.run(library,{type:'list'},'director');
    if(list.kind!=='shelf')throw Error('Missing card');
    expect(list.items[0]!.actor).toBe('过客');
    await targetShelf.run(library,{type:'edit',id:list.items[0]!.id,change:{actor:'本地修正'}},'director');
    const again=(await restore()).restoration!;
    expect(again.added).toBe(0);
    expect(again.conflicts).toBeGreaterThan(0);
    expect(await targetShelf.run(library,{type:'list'},'director')).toMatchObject({items:[{actor:'本地修正'}]});
    expect(await targetShelf.run(library,{type:'access'},'director')).toMatchObject({agentAccess:{level:1}});
    const received=await projects.receivePortableCopy({packagePath:preview.projects[0]!.packagePath,
      sha256:seal.sha256,parentDirectory:recipient,projectName:'续作'});
    expect((await projects.openReadOnly(received.projectRoot)).project.arsenalNotes).toHaveLength(1);
    targetShelf.close();
    const reopened=(await projects.openReadOnly(received.projectRoot)).project;
    const verify=createVerifiedSavedProject(projects,()=>({project:reopened,revision:0,openInstanceId:1,dirty:false}));
    const next=createArsenalShelf(targetProfile,undefined,undefined,verify);
    try {
      const scope={projectRoot:received.projectRoot,projectId:reopened.id,openInstanceId:1,revision:0};
      const work=await next.run(library,{type:'actor-work',anchor:{...anchor,sourceVersion:movedVersion},scope},'director');
      if(work.kind!=='actor-work') throw Error('Expected project handoff');
      expect(work.handoffs).toHaveLength(2);
      expect(work.handoffs).toEqual(preview.links);
      expect(work.handoffs![1]!.packet?.performances[0]!.actionId).toBe(actionId);
      expect(work.handoffs![0]!.details.join()).not.toContain('另一演员');
    }finally{ next.close(); }
    await rm(path.join(library,'夜戏.fla'));
    expect((await targetShelf.bundle(open)).missing).toEqual(['夜戏.fla']);
  } finally {sourceShelf.close();targetShelf.close();await rm(folder,{recursive:true,force:true});}
});
