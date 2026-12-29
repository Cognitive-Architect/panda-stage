import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open as openFile, readFile, realpath, rm, writeFile, cp, lstat, rename, symlink } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import JSZip from 'jszip';
import { expandedXflVersion, readFlaSourceBytes } from '../../src/main/services/fla-import-preflight-service';
import { buildRenderableTargetCatalog, buildSvgForRenderTarget } from '../../src/main/services/fla-static-snapshot-svg-builder';
import { listZipFlas } from '../../src/main/services/fla-library-zip';
import { buildMultiFrameGraphicFla } from '../helpers/fla-render-fixture';
import { selectedXflCopy } from '../../src/main/services/fla-xfl-handoff';
import * as volume from '../../src/main/services/windows-volume';
import { expect, it, vi } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { editArsenalNote } from '../../src/domain/services/ArsenalNotes';
import { ShotService } from '../../src/domain/services/ShotService';
import { createVerifiedSavedProject } from '../../src/main/ipc/arsenal-related-use';
import { createArsenalShelf } from '../../src/main/ipc/arsenal-shelf';
import { ProjectService } from '../../src/main/services/ProjectService';
import { sealPortableProject } from '../../src/main/services/portable-project-seal';
import { selectedSourceVersion } from '../../src/main/services/selected-source-version';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, realpath: vi.fn(fs.realpath), open: vi.fn(fs.open), readFile: vi.fn(fs.readFile) };
});

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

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

it('streams a standalone FLA over 64 MiB and discards a substitution during confirmed copy', async () => {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'arsenal-large-')));
  const library = path.join(folder, 'library');
  await mkdir(library);
  const sender = createArsenalShelf(folder, async value => Buffer.from(value, 'base64'));
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  try {
    const sourcePath = path.join(library, 'large.fla');
    const block = Buffer.alloc(1024 * 1024);
    const size = block.length * 64 + 1;
    const source = await fs.open(sourcePath, 'wx');
    try { await source.truncate(size); } finally { await source.close(); }
    const hash = createHash('sha256');
    for (let i = 0; i < 64; i++) hash.update(block);
    const sourceDigest = hash.update(block.subarray(0, 1)).digest('hex');
    const sourceVersion = selectedSourceVersion(await lstat(sourcePath, { bigint: true }));
    await sender.run(library, { type: 'keep', previewId: randomUUID(), jobId: randomUUID() }, 'director', () => ({
      sourcePath, archiveEntry: undefined, libraryItemName: '蓝方块', frameIndex: 0, frameCount: 1, sourceDigest,
      sourceVersion, code: '11112222', pngBase64: png, originalSize: { width: 1, height: 1 },
    }));
    const { choices } = await sender.bundle({ op: 'list', library });
    const pack = { op: 'pack' as const, library, destination: folder, projects: [], selections: [choices[0]!.id] };
    const plan = await sender.bundle(pack);
    expect(plan.missing).toEqual([]);
    const confirm = { preview: plan.preview!, authorize: 'local-copy' as const };
    const sent = await sender.bundle({ ...pack, confirm });
    expect((await lstat(path.join(sent.directory!, 'originals', 'large.fla'))).size).toBe(size);
    let partial = '';
    vi.mocked(openFile).mockImplementation(async (file, flags, mode) => {
      if (flags === 'wx' && String(file).endsWith('large.fla')) {
        partial = String(file);
        const changed = await fs.open(sourcePath, 'r+');
        try { await changed.write(Buffer.from([1])); } finally { await changed.close(); }
      }
      return fs.open(file, flags, mode);
    });
    await expect(sender.bundle({ ...pack, confirm })).rejects.toThrow('打包中断');
    expect((await lstat(partial)).size).toBe(0);
    await expect(lstat(path.join(path.dirname(partial), '..', 'collection.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    vi.mocked(openFile).mockImplementation(fs.open);
    sender.close(); await rm(folder, { recursive: true, force: true });
  }
});

it('hands off only selected ZIP members and their records, rejecting a changed member or unlisted addition', async () => {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'arsenal-members-')));
  const library = path.join(folder, 'library'), target = path.join(folder, 'target');
  await mkdir(library); await mkdir(target);
  const sender = createArsenalShelf(folder, async value => Buffer.from(value, 'base64'));
  const receiver = createArsenalShelf(target, async value => Buffer.from(value, 'base64'));
  try {
    const sourcePath = path.join(library, 'squares.zip');
    const blue = await buildMultiFrameGraphicFla(), red = await buildMultiFrameGraphicFla({ blankFirstFrame: true });
    const key = '公开/blue.fla';
    const archive = (value: Uint8Array) => new JSZip().file(key, value).file('red.fla', red)
      .file('private.txt', 'private entry').generateAsync({ type: 'nodebuffer', comment: 'private archive', compression: 'DEFLATE' });
    const first = await archive(blue);
    await writeFile(sourcePath, first);
    const members = async (file: string) => (await listZipFlas(file,
      selectedSourceVersion(await lstat(file, { bigint: true })), new AbortController().signal)).members;
    const entries = await members(sourcePath);
    for (const { sourceVersion, archiveEntry } of entries) {
      const { sha256 } = await readFlaSourceBytes(sourcePath, undefined, sourceVersion);
      await sender.run(library, { type: 'keep', previewId: randomUUID(), jobId: randomUUID() }, 'director', () => ({
        sourcePath, archiveEntry, sourceVersion, sourceDigest: sha256, libraryItemName: 'r2-multi-frame-fixture',
        frameIndex: 0, frameCount: 2, code: '11112222', pngBase64: png, originalSize: { width: 1, height: 1 },
      }));
    }
    const anchor = { relativePath: 'squares.zip', archiveEntry: key, sourceVersion: entries.find(m => m.archiveEntry === key)!.sourceVersion };
    await sender.run(library, { type: 'material-dossier-record', anchor, category: 'action',
      entry: { field: 'usage', value: '蓝方块' }, basis: 'observed', note: 'private dossier' }, 'director');
    const { choices } = await sender.bundle({ op: 'list', library });
    expect(choices).toHaveLength(3);
    const pack = { op: 'pack' as const, library, destination: folder, projects: [],
      selections: choices.filter(row => row.label.includes(key)).map(row => row.id) };
    expect(pack.selections).toHaveLength(2);
    const preview = await sender.bundle(pack);
    expect(preview.missing).toEqual([]);
    const confirm = { preview: preview.preview!, authorize: 'local-copy' as const };
    await writeFile(sourcePath, await archive(red));
    expect(await sender.bundle({ ...pack, confirm })).toMatchObject({ missing: ['squares.zip'] });
    await writeFile(sourcePath, first);
    const written = await sender.bundle({ ...pack, confirm });
    const directory = written.directory!;
    const output = path.join(directory, 'originals', 'squares.zip');
    expect((await members(output)).map(row => row.archiveEntry)).toEqual([key]);
    const bytes = await readFile(output);
    expect(Object.keys((await JSZip.loadAsync(bytes)).files)).toEqual([key]);
    expect(bytes.toString()).not.toMatch(/private|red\.fla/u);
    expect(await readFile(path.join(directory, 'knowledge.arsenal'), 'utf8')).not.toMatch(/private|red\.fla/u);
    const open = { op: 'open' as const, directory, digest: written.digest! };
    for (const status of ['cloud-only', 'unknown'] as const) {
      const unavailable = new Set([sourcePath, output]);
      const probe = vi.spyOn(volume, 'queryWindowsFileAvailability').mockImplementation(async file =>
        unavailable.has(file) ? status : 'local');
      vi.mocked(realpath).mockClear(); vi.mocked(openFile).mockClear(); vi.mocked(readFile).mockClear();
      try {
        expect((await sender.bundle(pack)).missing).toEqual(['squares.zip']);
        expect((await receiver.bundle(open)).missing).toEqual(['squares.zip']);
        expect(probe.mock.calls.map(([file]) => file)).toEqual(expect.arrayContaining([sourcePath, output]));
        for (const operation of [realpath, openFile, readFile])
          expect(vi.mocked(operation).mock.calls.filter(([file]) => unavailable.has(String(file)))).toEqual([]);
      } finally { probe.mockRestore(); }
    }
    const missingCopy = async (file: string, data: Buffer, inspect: () => Promise<{ missing: string[] }>) => {
      const firstCut = Math.floor(data.length / 3), lastCut = 2 * firstCut;
      await rename(file, file + '.held');
      await writeFile(file + '.001', data.subarray(0, firstCut));
      await writeFile(file + '.003', data.subarray(lastCut));
      await writeFile(file + '.private.007', 'do not list');
      await writeFile(file + '.003.txt', 'do not list');
      expect((await inspect()).missing).toEqual(['squares.zip', 'squares.zip.002']);
      await writeFile(file + '.002', data.subarray(firstCut, lastCut));
      expect((await inspect()).missing).toEqual(['squares.zip']); // No automatic join or guessed last part.
      await rename(file + '.held', file);
      expect((await inspect()).missing).toEqual([]);
    };
    await missingCopy(sourcePath, first, () => sender.bundle(pack));
    await missingCopy(output, bytes, () => receiver.bundle(open));
    const receive = async () => {
      const before = await receiver.bundle(open);
      return receiver.bundle({ ...open, confirm: { preview: before.preview!, authorize: 'local-copy' } });
    };
    const received = await receive();
    expect(received.restoration).toMatchObject({ added: 2, pending: 0 });
    expect((await receive()).restoration).toMatchObject({ added: 0, existing: 2 });
    const moved = (await members(output))[0]!;
    expect((await readFlaSourceBytes(output, undefined, moved.sourceVersion)).sha256).toEqual(digest(blue));
    expect(await receiver.run(received.library!, { type: 'list' }, 'director'))
      .toMatchObject({ items: [{ candidate: { archiveEntry: key, sourceVersion: moved.sourceVersion } }] });
    expect(receiver.canOperate(output, 4, randomUUID())).toBe(false);
    await writeFile(output, first);
    expect((await receiver.bundle(open)).missing).toEqual(['squares.zip']);
    const index = path.join(directory, 'collection.json');
    const list = JSON.parse(await readFile(index, 'utf8'));
    list.originals[0].hash = digest(first);
    await writeFile(index, JSON.stringify(list));
    await expect(receiver.bundle({ ...open, digest: digest(JSON.stringify(list)) })).rejects.toThrow();
    expect((await sender.bundle({ ...pack, selections: choices.map(row => row.id) })).missing).toEqual([]);
  } finally {
    receiver.close(); sender.close(); await rm(folder, { recursive: true, force: true });
  }
});

it('rebases a selected expanded XFL symbol with its local dependencies, excluding adjacent sources and private metadata', async () => {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'arsenal-xfl-')));
  const library = path.join(folder, 'lib'), target = path.join(folder, 'target');
  const expanded = path.join(library, 'expanded'), sourcePath = path.join(expanded, 'DOMDocument.xml');
  await mkdir(path.join(expanded, 'LIBRARY', 'group'), { recursive: true }); await mkdir(target);
  const sender = createArsenalShelf(folder, async value => Buffer.from(value, 'base64'));
  const receiver = createArsenalShelf(target, async value => Buffer.from(value, 'base64'));
  try {
    const source = await JSZip.loadAsync(await buildMultiFrameGraphicFla());
    const symbol = 'r2-multi-frame-fixture';
    const original = await source.file('LIBRARY/' + symbol + '.xml')!.async('string');
    const child = path.join(expanded, 'LIBRARY', 'group', 'child.xml');
    await writeFile(child, original);
    await writeFile(path.join(expanded, 'LIBRARY', 'red.xml'), original.replaceAll(symbol, 'red'));
    await writeFile(path.join(expanded, 'LIBRARY', '托碗.xml'), `<DOMSymbolItem name="托碗">
      <timeline><DOMTimeline name="托碗"><layers><DOMLayer name="手"><frames>
        <DOMFrame index="0"><elements><DOMSymbolInstance libraryItemName="${symbol}"/></elements></DOMFrame>
        <DOMFrame index="1"><elements><DOMBitmapInstance libraryItemName="blue.png"/></elements></DOMFrame>
      </frames></DOMLayer></layers></DOMTimeline></timeline></DOMSymbolItem>`);
    await writeFile(sourcePath, `<DOMDocument xmlns="http://ns.adobe.com/xfl/2008/" width="550" height="400" frameRate="24">
      <media><DOMBitmapItem name="blue.png" href="blue.png" sourceExternalFilepath="C:/private/source.png"/>
        <DOMBitmapItem name="red.png" href="red.png"/></media>
      <symbols><Include href="托碗.xml"/><Include href="group/child.xml"/><Include href="red.xml"/></symbols>
      <timelines><DOMTimeline name="private"><layers/></DOMTimeline></timelines>
      <!-- private comment --></DOMDocument>`);
    await writeFile(path.join(expanded, 'LIBRARY', 'blue.png'), Buffer.from(png, 'base64'));
    await writeFile(path.join(expanded, 'LIBRARY', 'red.png'), Buffer.from(png, 'base64'));
    await writeFile(path.join(expanded, 'private.txt'), 'private');
    const sourceVersion = await expandedXflVersion(sourcePath, undefined, true);
    const { sha256 } = await readFlaSourceBytes(sourcePath, undefined, sourceVersion);
    const kept = await sender.run(library, { type: 'keep', previewId: randomUUID(), jobId: randomUUID() }, 'director', () => ({
      sourcePath, sourceVersion, archiveEntry: undefined, sourceDigest: sha256, libraryItemName: '托碗', frameIndex: 0,
      frameCount: 2, code: '11112222', pngBase64: png, originalSize: { width: 1, height: 1 },
    }));
    if (kept.kind !== 'shelf') throw Error('Missing XFL card');
    await sender.run(library, { type: 'edit', id: kept.items[0]!.id, change: { actor: '乞丐' }, actorReason: 'private' }, 'director');
    const { choices } = await sender.bundle({ op: 'list', library });
    const pack = { op: 'pack' as const, library, destination: folder, projects: [], selections: [choices[0]!.id] };
    for (const blocked of [sourcePath, child]) {
      const availability = vi.spyOn(volume, 'queryWindowsFileAvailability').mockImplementation(async file =>
        file === blocked ? 'cloud-only' : 'local');
      vi.mocked(realpath).mockClear(); vi.mocked(openFile).mockClear();
      try {
        expect((await sender.bundle(pack)).missing).toEqual(['expanded/DOMDocument.xml']);
        expect(realpath).not.toHaveBeenCalledWith(blocked);
        expect(vi.mocked(openFile).mock.calls.some(([file]) => file === blocked)).toBe(false);
      } finally { availability.mockRestore(); }
    }
    const before = await sender.bundle(pack);
    expect(before.missing).toEqual([]);
    const confirm = { preview: before.preview!, authorize: 'local-copy' as const };
    const written = await sender.bundle({ ...pack, confirm });
    const directory = written.directory!;
    const output = path.join(directory, 'originals', 'expanded', 'DOMDocument.fla');
    const payload = await readFile(output);
    const archive = await JSZip.loadAsync(payload);
    expect(Object.keys(archive.files).sort()).toEqual(['DOMDocument.xml', 'LIBRARY/blue.png', 'LIBRARY/group/child.xml', 'LIBRARY/托碗.xml']);
    expect(payload.toString()).not.toMatch(/private|red\.(?:png|xml)/iu);
    expect(await readFile(path.join(directory, 'knowledge.arsenal'), 'utf8')).not.toContain('private');
    const open = { op: 'open' as const, directory, digest: written.digest! };
    const preview = await receiver.bundle(open);
    const received = await receiver.bundle({ ...open, confirm: { preview: preview.preview!, authorize: 'local-copy' } });
    expect(received.restoration).toMatchObject({ added: 2, pending: 0 });
    const catalog = await buildRenderableTargetCatalog(payload);
    if (!catalog.ok) throw Error(catalog.message);
    const actorTarget = catalog.entries.find(item => item.target.userLabel === '托碗')!.target;
    const frame = await buildSvgForRenderTarget(payload, { ...actorTarget, selectedFrameIndex: 0 });
    if (!frame.ok) throw Error(frame.message);
    expect(frame.svg.toLowerCase()).toContain('#336699');
    const sourceAfter = selectedSourceVersion(await lstat(output, { bigint: true }));
    expect(await receiver.run(received.library!, { type: 'list' }, 'director')).toMatchObject({ items: [
      { actor: '乞丐', candidate: { relativePath: 'expanded/DOMDocument.fla', sourceVersion: sourceAfter, libraryItemName: '托碗' } },
    ] });
    expect((await receiver.bundle(open)).restoration).toMatchObject({ added: 0, existing: 2, pending: 0 });
    await rename(child, path.join(folder, 'old.xml'));
    expect((await sender.bundle({ ...pack, confirm })).missing).toEqual(['expanded/DOMDocument.xml']);
    await rename(path.join(folder, 'old.xml'), child);
    const moved = path.join(folder, 'outside');
    await rename(expanded, moved);
    await symlink(moved, expanded, 'junction');
    vi.mocked(realpath).mockClear(); vi.mocked(openFile).mockClear();
    expect((await sender.bundle(pack)).missing).toEqual(['expanded/DOMDocument.xml']);
    expect(realpath).not.toHaveBeenCalledWith(sourcePath);
    expect(vi.mocked(openFile).mock.calls.some(([file]) => file === sourcePath)).toBe(false);
  } finally {
    receiver.close(); sender.close(); await rm(folder, { recursive: true, force: true });
  }
});

it('preserves the selected XFL scene index while excluding other scenes and rejecting an outside lookalike', async () => {
  const input = await JSZip.loadAsync(await buildMultiFrameGraphicFla());
  const original = await input.file('DOMDocument.xml')!.async('string');
  const scene = original.replace('<timelines>', '<timelines><DOMTimeline name="private"><layers/></DOMTimeline>');
  const target = [{ libraryItemName: 'scene1', sourceTimelineIndex: 1 }];
  const copy = async (xml: string) => selectedXflCopy(await input.file('DOMDocument.xml', xml)
    .generateAsync({ type: 'uint8array' }), target, 65536);
  const selected = await JSZip.loadAsync(await copy(scene));
  const xml = await selected.file('DOMDocument.xml')!.async('string');
  expect(xml.match(/<DOMTimeline\b/gu)).toHaveLength(2);
  expect(xml).toContain('scene1');
  expect(xml).not.toContain('private');
  expect(selected.file('LIBRARY/r2-multi-frame-fixture.xml')).toBeTruthy();
  await expect(copy(scene.replace('libraryItemName="r2-', 'libraryItemName="../elsewhere/r2-'))).rejects.toThrow();
});
