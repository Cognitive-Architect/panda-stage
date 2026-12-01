// Run against pnpm build output. Use the same profile for layout, restore, and corrupt in that order.
// Focused regressions use dialogue-drop, curve-visibility, tools-visibility, modal-draft, inspector-focus, sync03-lifecycle, and sync04-native.
/* global document, window */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { app, BrowserWindow, dialog, nativeImage } = require('electron');

const root = path.resolve(__dirname, '..');
const acceptance = path.resolve(process.env.PANDA_R01_ACCEPTANCE_ROOT ?? 'D:/PandaStage-Acceptance/reshell-r01-1421-1422');
const projectRoot = path.join(acceptance, 'r01.pandastage');
const profile = path.join(acceptance, 'profile');
const phase = process.env.PANDA_R01_PHASE || 'layout';
const sync06 = phase.startsWith('sync06-');
const key = 'panda-stage:editor-workbench:v1';
if (process.env.PANDA_R01_SOFTWARE_RENDERING === '1') app.disableHardwareAcceleration();
fs.mkdirSync(projectRoot, { recursive: true });
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
process.env.VITE_DEV_SERVER_URL = '';
const { addShotCameraOverride, buildCoverageMaskClips, buildEditorStageRenderModel, evaluateFlaGraphicVisual, evaluateShotAtTime, LayerMotionService, LayerService, migrateProject, prepareShotCamera, ProjectSchema, ShotService, setShotCameraMode, setShotCameraKey, upsertCharacterActionEvent } = require(path.join(root, 'dist-electron/domain/index.js'));
const example = migrateProject(require(path.join(root, 'demo-project/project-v1.example.json')));
const regression = ['r05-joint', 'r05-followup', 'r05-viewport', 'r04-curve', 'r04-inspector', 'r04-camera-selection', 'r04-numeric', 'r03-toolbar-regression', 'r03-object-toolbar', 'r03-selection', 'r03-viewport', 'r02-regression', 'commands', 'dialogue-drop', 'curve-visibility', 'tools-visibility', 'modal-draft', 'inspector-focus', 'sync03-lifecycle', 'sync04-native'].includes(phase);
const pandaLayerId = '60000000-0000-4000-8000-000000000002';
const pendingId = '80000000-0000-4000-8000-000000000002';
let project = ProjectSchema.parse({
  ...example,
  shots: regression && !['commands', 'r02-regression', 'r03-viewport', 'r03-selection', 'r04-numeric', 'r04-inspector', 'r04-camera-selection', 'r05-viewport', 'r05-followup', 'sync04-native'].includes(phase) ? example.shots.map((shot, i) => i === 0 ? {
    ...shot,
    layers: [...shot.layers, { ...shot.layers.find(layer => layer.id === pandaLayerId), id: '60000000-0000-4000-8000-000000000003', name: 'Parent candidate', zIndex: 2 }],
    dialogues: [...shot.dialogues, { ...shot.dialogues[0], id: pendingId, startMs: 0, endMs: 0, audioClipId: undefined, text: 'R01 pending subtitle' }],
  } : shot) : example.shots,
  assets: example.assets.map(asset => ({
    ...asset,
    sha256: createHash('sha256').update(fs.readFileSync(path.join(root, 'demo-project', asset.relativePath))).digest('hex'),
  })),
});
const cameraOverrideA = '95300000-0000-4000-8000-000000000001';
const cameraOverrideB = '95300000-0000-4000-8000-000000000002';
if (['r04-inspector', 'r04-camera-selection', 'r05-viewport', 'r05-joint'].includes(phase)) {
  const shotId = project.shots[0].id;
  project = setShotCameraMode(project, shotId, 'manual');
  project = setShotCameraKey(project, shotId, 0, { zoom: 1 });
  project = setShotCameraKey(project, shotId, 1000, { zoom: 1.5 });
  if (phase === 'r04-camera-selection') {
    project = addShotCameraOverride(project, shotId, { id: cameraOverrideA, startMs: 250, endMs: 750 });
    project = addShotCameraOverride(project, shotId, { id: cameraOverrideB, startMs: 1250, endMs: 1750 });
  }
  const standalone = { ...project.shots[0].audioClips[0], id: '95200000-0000-4000-8000-000000000001',
    role: 'sfx', name: 'Inspector cue', startMs: 0, endMs: 600, offsetMs: 0, volume: 1 };
  project = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => shot.id === shotId
    ? { ...shot, audioClips: [...shot.audioClips, standalone,
        ...(phase === 'r05-joint' ? [{ ...standalone, id: '95200000-0000-4000-8000-000000000002', role: 'bgm',
          name: 'Music cue', startMs: 175, endMs: 1700, offsetMs: 220 }] : [])] } : shot) });
}
if (phase === 'r05-followup') {
  const shotId = project.shots[0].id;
  const base = project.shots[0].audioClips[0];
  // Three viewport batches of six real clips each; the demo dialogue clip spans
  // the whole shot so every batch also exercises a long-lived candidate.
  const windows = [[0, 120], [240, 360], [1000, 1120], [1240, 1360], [2000, 2120], [2240, 2360]];
  const extra = ['dialogue', 'bgm', 'sfx'].flatMap((role, roleIndex) => windows.map(([startMs, endMs], index) => ({
    ...base,
    id: '95200000-0000-4000-8000-' + String(roleIndex * 100 + index).padStart(12, '0'),
    role,
    name: `Waveform ${role} ${index}`,
    startMs,
    endMs,
    offsetMs: (roleIndex * windows.length + index) * 40,
  })));
  project = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => shot.id === shotId
    ? { ...shot, audioClips: [...shot.audioClips, ...extra] } : shot) });
}
if (phase === 'commands') {
  const shots = new ShotService();
  project = shots.duplicate(project, project.shots[0].id);
  project = shots.rename(project, project.shots[1].id, 'Command fixture');
}
let curveLayerId;
let curveFrameSvg;
if (['curve-visibility', 'tools-visibility', 'modal-draft', 'r02-regression', 'r03-object-toolbar', 'r03-toolbar-regression', 'r04-curve', 'r05-joint', 'r05-followup'].includes(phase)) {
  const animationId = '91000000-0000-4000-8000-000000001429';
  const frameId = '92000000-0000-4000-8000-000000001429';
  const size = { width: 160, height: 120 };
  curveFrameSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="120"><rect width="160" height="120" fill="#54cdf3"/></svg>';
  const sha256 = createHash('sha256').update(curveFrameSvg).digest('hex');
  const origin = { x: 0, y: 0 };
  const durationMs = 1000 / 24;
  project = ProjectSchema.parse({
    ...project,
    assets: [...project.assets, { id: frameId, kind: 'image', name: 'Curve frame', relativePath: 'assets/r01-curve-frame.svg', mimeType: 'image/svg+xml', ...size, sha256, usage: 'character', keywords: [], flaGraphicFrame: { definitionId: animationId, ordinal: 0 } }],
    animations: [...project.animations, {
      id: animationId, name: 'R01 curve fixture', kind: 'fla-graphic', durationMs,
      source: { basename: 'r01.fla', sha256, renderTargetId: 'r01', targetKind: 'graphic-symbol', targetName: 'r01', startFrameIndex: 0, endFrameIndex: 0, sourceFps: 24, canvas: size, anchor: origin, documentCanvas: { width: 1920, height: 1080 } },
      frames: [{ ordinal: 0, sourceFrameIndex: 0, assetId: frameId, sha256, sourceViewport: { ...origin, ...size }, offset: origin, startMs: 0, durationMs, createdBySequenceImport: false }],
      ...(['r03-toolbar-regression', 'r05-followup'].includes(phase) ? { structure: { version: 1, frames: [{ ordinal: 0, layers: [{
        name: 'Content', nodes: [{ id: 'bitmap-1', type: 'bitmap', drawOrder: 0, bitmapRef: 'content', assetId: frameId,
          localTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } }],
      }] }] } } : {}),
    }],
  });
  if (phase === 'r05-joint' || phase === 'r05-followup') {
    const actionId = '95400000-0000-4000-8000-000000000001';
    const characterId = project.shots[0].layers.find(layer => layer.id === pandaLayerId).source.characterId;
    project = ProjectSchema.parse({ ...project, characters: project.characters.map(character => character.id === characterId
      ? { ...character, actions: [{ id: actionId, name: '动作示例', animationId, placement: { offsetX: 0, offsetY: 0, scale: 1 } }] }
      : character) });
    project = upsertCharacterActionEvent(project, project.shots[0].id, pandaLayerId, { actionId, startMs: 125, endMs: 625 });
  }
  if (phase !== 'r02-regression') {
    const shotId = project.shots[0].id;
    const placed = new LayerService().createFromAnimation(project, shotId, { animationId, position: phase === 'r03-object-toolbar' ? { x: 1100, y: 475 } : { x: 500, y: 350 }, startTimeMs: 0 });
    project = placed.project;
    curveLayerId = placed.layer.id;
    const motion = new LayerMotionService();
    for (const [timeMs, offset] of [[0, 0], [1000, 400]]) {
      project = motion.applyKeys(project, { shotId, layerId: curveLayerId, timeMs }, { 'transform.offsetX': offset });
    }
  }
}
if (phase === 'r02-regression') {
  const source = nativeImage.createFromPath(path.join(root, 'demo-project/assets/bamboo-background.png'));
  const assets = Array.from({ length: 10 }, (_, index) => {
    const name = 'PageFixture' + String(index).padStart(2, '0');
    const image = source.resize({ width: 48 + index });
    const bytes = image.toPNG();
    const relativePath = 'assets/' + name + '.png';
    fs.mkdirSync(path.join(projectRoot, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, relativePath), bytes);
    return { id: '94000000-0000-4000-8000-' + String(index).padStart(12, '0'), name, kind: 'image', relativePath,
      mimeType: 'image/png', ...image.getSize(), usage: index === 9 ? 'effect' : 'prop', keywords: [], sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  project = ProjectSchema.parse({ ...project, assets: [...project.assets, ...assets] });
}

let syncGraphicLayerId;
const syncGraphicId = '91000000-0000-4000-8000-000000001537';
// Compile only reusable test fixtures on the Node side. Their formal domain
// imports resolve to the built production services; no renderer store injection.
const sync05Modules = new Map();
function sync05Fixture(relative) {
  const filename = path.resolve(root, relative);
  if (sync05Modules.has(filename)) return sync05Modules.get(filename).exports;
  const module = { exports: {} };
  sync05Modules.set(filename, module);
  const source = require('typescript').transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: require('typescript').ModuleKind.CommonJS, target: require('typescript').ScriptTarget.ES2022 },
  }).outputText;
  const fixtureRequire = specifier => {
    const resolved = path.resolve(path.dirname(filename), specifier);
    if (resolved === path.join(root, 'src/domain')) return require(path.join(root, 'dist-electron/domain/index.js'));
    assert(resolved.startsWith(path.join(root, 'tests') + path.sep), 'fixture dependencies stay under tests');
    return sync05Fixture(resolved + '.ts');
  };
  new Function('require', 'module', 'exports', source)(fixtureRequire, module, module.exports);
  return module.exports;
}
let sync05Rig;
if (phase === 'sync05-deform') {
  sync05Rig = sync05Fixture('tests/helpers/vectorSkinFixtures.ts').buildVectorSkinFixture();
  const art = project.assets.filter(asset => asset.kind === 'image');
  const fixture = sync05Rig.project;
  sync05Rig.bitmapLayerId = '60000000-0000-4000-8000-000000001538';
  project = ProjectSchema.parse({ ...fixture,
    assets: fixture.assets.map((asset, index) => ({ ...art[index], id: asset.id })),
    shots: fixture.shots.map(shot => ({ ...shot, layers: [
      ...shot.layers.map(layer => layer.id === shot.backgroundLayerId || layer.id === sync05Rig.layerId
        ? layer : { ...layer, visible: false }),
      { ...shot.layers[1], id: sync05Rig.bitmapLayerId, name: 'SYNC-05 bitmap',
        source: { kind: 'asset', assetId: fixture.assets[1].id }, x: 1300, y: 540,
        scaleX: 0.6, scaleY: 0.6, zIndex: 10,
        visualEffects: { blend: 'normal', blur: 3, glow: { radius: 6, color: '#fff4ad' }, outline: { radius: 0, color: '#000000' }, feather: 0 } },
    ] })),
  });
}
if (['sync05-bones', 'sync05-actions'].includes(phase)) {
  sync05Rig = sync05Fixture('tests/helpers/boneTreeFixtures.ts').buildLegPairFixture();
  const art = project.assets.filter(asset => asset.kind === 'image');
  const fixture = sync05Rig.project;
  project = ProjectSchema.parse({
    ...fixture,
    assets: fixture.assets.map((asset, index) => ({ ...art[index], id: asset.id })),
    shots: fixture.shots.map(shot => ({ ...shot, layers: shot.layers.map(layer =>
      layer.id === shot.backgroundLayerId || layer.id === sync05Rig.layerId
        ? layer : { ...layer, visible: false }) })),
  });
  if (phase === 'sync05-actions') {
    const domain = require(path.join(root, 'dist-electron/domain/index.js'));
    const actionId = '71000000-0000-4000-8000-000000001538';
    project = ProjectSchema.parse({ ...project, characters: project.characters.map(character =>
      character.id !== sync05Rig.characterId ? character : { ...character, actions: [{
        id: actionId, name: 'SYNC-05 source', kind: 'layered', tracks: [{
          partId: sync05Rig.partIds[0], property: 'transform.rotationDeg',
          keys: [0, 42, 250, 1000].map(timeMs => ({ timeMs, value: timeMs / 50, interpolationToNext: 'linear' })),
        }],
      }] }) });
    const placed = new LayerService().createFromAdaptiveCharacter(project, project.shots[0].id,
      sync05Rig.characterId, { x: 1300, y: 450 });
    project = placed.project;
    sync05Rig.otherLayerId = placed.layer.id;
    sync05Rig.actionId = actionId;
    for (const layerId of [sync05Rig.layerId, sync05Rig.otherLayerId]) {
      project = upsertCharacterActionEvent(project, project.shots[0].id, layerId, { actionId, startMs: 2000, endMs: 3000 });
      const event = project.shots[0].timelineEvents.find(event => event.layerId === layerId);
      project = domain.applyCharacterActionEventSourceMapping(project,
        { shotId: project.shots[0].id, layerId, eventId: event.id },
        { sourceStartMs: 0, sourceEndMs: 1000, playbackRate: 2 });
      if (layerId === sync05Rig.layerId) sync05Rig.eventId = event.id;
    }
  }
}
const sync06RootId = '60000000-0000-4000-8000-000000001542';
const sync06LockedId = '60000000-0000-4000-8000-000000001543';
let sync06Rig;
if (sync06) {
  const domain = require(path.join(root, 'dist-electron/domain/index.js'));
  const poseId = '85000000-0000-4000-8000-000000001542';
  const shot = project.shots[0];
  const rootLayer = { ...shot.layers[0], id: sync06RootId, name: 'SYNC-06 roots',
    source: { kind: 'asset', assetId: project.assets[1].id }, x: 1200, y: 540,
    scaleX: 0.25, scaleY: 0.25, cameraSpace: 'screen', zIndex: 5,
    pinWarp: domain.addPinWarpPoseAtTime(domain.createPinWarp(domain.pinWarpRectForImage(
      project.assets[1].width, project.assets[1].height), 0), 1500) };
  sync06Rig = sync05Fixture('tests/helpers/boneTreeFixtures.ts').buildLegPairFixture();
  let rigProject = new domain.CharacterBoneService().applyBonePose(sync06Rig.project,
    { shotId: sync06Rig.shotId, layerId: sync06Rig.layerId,
      boneId: sync05Fixture('tests/helpers/boneTreeFixtures.ts').LEG_PAIR_BONE_IDS.pelvis, timeMs: 1500 },
    { 'transform.rotationDeg': 10 });
  const art = project.assets.filter(asset => asset.kind === 'image');
  // Reuse actual demo media while preserving formal Bone/Part identities.
  const assetIds = new Map(rigProject.assets.map((asset, index) => [asset.id, art[index % art.length].id]));
  rigProject = JSON.parse(JSON.stringify(rigProject), (_key, value) => typeof value === 'string' ? assetIds.get(value) ?? value : value);
  const rigCharacter = rigProject.characters.find(character => character.id === sync06Rig.characterId);
  const rigLayer = rigProject.shots[0].layers.find(layer => layer.id === sync06Rig.layerId);
  const tailDialogueId = '80000000-0000-4000-8000-000000001542';
  const tailAudioId = '70000000-0000-4000-8000-000000001542';
  project = ProjectSchema.parse({ ...project,
    voiceProfiles: [...project.voiceProfiles, ...rigProject.voiceProfiles.filter(profile => profile.characterId === rigCharacter.id)],
    characters: [...project.characters.map(character => ({ ...character, mouthPoseSet: {
      poses: [{ id: poseId, name: '张口', source: { kind: 'image', assetId: art[2].id }, target: { kind: 'face' } }],
      restPoseId: poseId, driveMode: 'mouth-poses',
      analyzerMapping: { rest: poseId, open: poseId, wide: poseId, round: poseId, closed: poseId },
    } })), rigCharacter],
    shots: [{ ...shot, durationMs: 6000,
      layers: [...shot.layers, rootLayer, { ...rigLayer, name: 'SYNC-06 bones', zIndex: 4 }],
      dialogues: [...shot.dialogues, { ...shot.dialogues[0], id: tailDialogueId,
        startMs: 3500, endMs: 4500, audioClipId: tailAudioId, text: 'SYNC-06 downstream' }],
      audioClips: [...shot.audioClips, { ...shot.audioClips[0], id: tailAudioId,
        startMs: 3500, endMs: 4500, offsetMs: 200 }],
      timelineEvents: [...shot.timelineEvents.map(event => event.type === 'visibility'
        ? { ...event, layerId: pandaLayerId, endMs: event.startMs } : event),
        { id: '83000000-0000-4000-8000-000000001542', type: 'mouth-pose', layerId: pandaLayerId,
          poseId, dialogueId: tailDialogueId, origin: 'manual', startMs: 3600, endMs: 4000 }],
    }],
  });
  const motion = new LayerMotionService();
  for (const timeMs of [0, 500, 1000, 1500, 2000]) project = motion.applyKeys(project,
    { shotId: shot.id, layerId: sync06RootId, timeMs }, { 'transform.offsetX': timeMs / 20 });
  const keyed = project.shots[0].layers.find(layer => layer.id === sync06RootId);
  project = ProjectSchema.parse({ ...project, shots: [{ ...project.shots[0], layers: [
    ...project.shots[0].layers,
    { ...keyed, ...domain.remapLayerMotionOwner(keyed, sync06LockedId),
      id: sync06LockedId, name: 'SYNC-06 locked', locked: true, visible: false, zIndex: 6 },
  ] }] });
}
if (phase === 'sync06-linked') {
  const audio = project.assets.find(asset => asset.kind === 'audio');
  project = ProjectSchema.parse({ ...project, assets: [...project.assets, ...[1, 2].map(ordinal => ({
    ...audio, id: '50000000-0000-4000-8000-00000000154' + ordinal, name: ordinal + '_Panda',
  }))] });
}
if (phase === 'sync04-native') {
  const durationMs = 1000 / 24;
  const frameSize = { width: 360, height: 240 };
  const origin = { x: 0, y: 0 };
  const matrix = (tx, ty) => ({ a: 1, b: 0, c: 0, d: 1, tx, ty });
  const images = project.assets.filter(asset => asset.kind === 'image');
  const bitmap = (id, asset, x) => ({
    id, authored: 'native', type: 'bitmap', localTransform: { ...matrix(x, 55), c: 0.2 },
    drawOrder: 0, bitmapRef: id + '.png', assetId: asset.id,
  });
  const shape = {
    id: 'stable-shape', authored: 'native', type: 'opaque', opaqueKind: 'shape',
    localTransform: matrix(40, 30), drawOrder: 1, fallbackScope: 'subtree',
    fallbackViewBox: { ...origin, ...frameSize },
  };
  const region = (width, height) => ({
    baseViewBox: { ...origin, ...frameSize },
    regions: [{
      regionRef: 'native-face',
      fill: { kind: 'solid', color: '#4477cc', opacity: 1, fillRule: 'nonzero' },
      bounds: { ...origin, width, height },
      contours: [{ closed: true, commands: [
        { type: 'M', x: 0, y: 0 }, { type: 'L', x: width, y: 0 },
        { type: 'L', x: width, y: height }, { type: 'L', x: 0, y: height }, { type: 'Z' },
      ] }],
      strokes: [],
    }],
    excludedRegionRefs: [],
    extractedRegions: [],
  });
  const nodeId = (name, ordinal) => ordinal === 0 ? name + '-zero' : name;
  const frame = ordinal => ({
    ordinal,
    layers: [
      { name: 'Target layer', nodes: [bitmap(nodeId('stable-media', ordinal), images[1], 10), { ...shape, id: nodeId(shape.id, ordinal) }] },
      { name: 'Source layer', nodes: [bitmap(nodeId('replacement-media', ordinal), images[2], 100)] },
    ],
  });
  project = ProjectSchema.parse({
    ...project,
    animations: [...project.animations, {
      id: syncGraphicId, name: 'SYNC-04 Native', kind: 'fla-graphic', durationMs: 3 * durationMs,
      source: {
        origin: 'native', targetKind: 'graphic-symbol', targetName: 'SYNC-04 Native',
        startFrameIndex: 0, endFrameIndex: 2, sourceFps: 24, canvas: frameSize, anchor: origin,
        documentCanvas: { width: 1920, height: 1080 },
      },
      frames: [0, 1, 2].map(ordinal => ({
        ordinal, sourceFrameIndex: ordinal, sourceViewport: { ...origin, ...frameSize },
        offset: origin, startMs: ordinal * durationMs, durationMs, createdBySequenceImport: false,
      })),
      structure: {
        version: 1,
        frames: [frame(0), frame(1), { ordinal: 2, layers: [], holdFromOrdinal: 1 }],
        nodeIdentityAliases: {
          'frame:0': { 'stable-shape-zero': 'native-shape', 'stable-media-zero': 'native-media' },
          'frame:1': { 'stable-shape': 'native-shape', 'stable-media': 'native-media' },
        },
      },
      flaGraphicSharedShapeOverrides: {
        0: { '["stable-shape-zero"]': region(100, 80) },
        1: { '["stable-shape"]': region(160, 100) },
      },
    }],
  });
  const placed = new LayerService().createFromAnimation(project, project.shots[0].id, {
    animationId: syncGraphicId, position: { x: 700, y: 420 }, startTimeMs: 0,
  });
  project = placed.project;
  syncGraphicLayerId = placed.layer.id;
}
fs.writeFileSync(path.join(projectRoot, 'project.json'), JSON.stringify(project));
fs.cpSync(path.join(root, 'demo-project/assets'), path.join(projectRoot, 'assets'), { recursive: true });
if (curveFrameSvg) fs.writeFileSync(path.join(projectRoot, 'assets/r01-curve-frame.svg'), curveFrameSvg);
const secondProjectRoot = path.join(acceptance, 'second.pandastage');
if (phase === 'r02-regression') fs.cpSync(projectRoot, secondProjectRoot, { recursive: true });
let chooserProjectRoot = projectRoot;
const chooserCalls = [];
let cancelProjectChooser = false;
const importedFile = path.join(acceptance, 'R02 imported.png');
const exportFile = path.join(acceptance, 'R02 export.mp4');
if (phase === 'commands') {
  const source = path.join(root, 'demo-project', project.assets.find(asset => asset.name === 'Bamboo background').relativePath);
  fs.writeFileSync(importedFile, nativeImage.createFromPath(source).resize({ width: 64 }).toPNG());
  dialog.showSaveDialog = async () => ({ canceled: false, filePath: exportFile });
}
const showMessageBox = dialog.showMessageBox;
dialog.showMessageBox = async (...args) => {
  const options = args.at(-1);
  if (options.buttons?.includes('FLA / XFL 文件')) return { response: 0, checkboxChecked: false };
  return showMessageBox.call(dialog, ...args);
};
dialog.showOpenDialog = async (...args) => {
  const options = args.at(-1);
  chooserCalls.push(options);
  return options.properties?.includes('openDirectory')
    ? { canceled: cancelProjectChooser, filePaths: cancelProjectChooser ? [] : [chooserProjectRoot] }
    : phase === 'commands' && options.properties?.includes('multiSelections')
      ? { canceled: false, filePaths: [importedFile] }
      : { canceled: true, filePaths: [] };
};
require(path.join(root, 'dist-electron/main/index.js'));
const delay = (ms = 100) => new Promise(resolve => setTimeout(resolve, ms));
let win;
const js = (fn, ...args) => win.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`, true);
const waitFor = async (fn, ...args) => {
  for (let i = 0; i < 150; i++) {
    try {
      const value = await js(fn, ...args);
      if (value) return value;
    } catch {
      // A renderer navigation may replace the execution context between polls.
    }
    await delay();
  }
  throw new Error('Wait expired: ' + fn + ' ' + args);
};
async function click(selector) {
  const point = await waitFor((sel) => {
    const el = [...document.querySelectorAll(sel)].find(node => node.getBoundingClientRect().height);
    if (!el) return false;
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const b = el.getBoundingClientRect();
    return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
  }, selector);
  if (phase.startsWith('sync05-') || sync06) {
    const hit = await js((sel, point) => {
      const el = [...document.querySelectorAll(sel)].find(node => node.getBoundingClientRect().height);
      const hit = document.elementFromPoint(point.x, point.y);
      return { correct: Boolean(el && hit && el.contains(hit)), hit: hit?.outerHTML.slice(0, 350) };
    }, selector, point);
    assert(hit.correct, 'native click must hit ' + selector + ', got ' + hit.hit);
  }
  for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) {
    win.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
  }
  await delay(220);
}
async function timelineRulerPoint(fraction) {
  return waitFor(ratio => {
    const viewport = document.querySelector('[data-testid="timeline-ruler-scroll"]');
    const ruler = document.querySelector('[data-testid="timeline-ruler"]');
    const width = Number(document.querySelector('[data-testid="timeline-dock"]')?.dataset.laneLabelWidth);
    if (!viewport?.clientWidth || !ruler) return false;
    const bounds = viewport.getBoundingClientRect();
    return { x: Math.round(bounds.left + width + (viewport.clientWidth - width) * ratio),
      y: Math.round(ruler.getBoundingClientRect().top + 12) };
  }, fraction);
}
async function pressKey(keyCode) {
  for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode });
  await delay(100);
}
async function pointInside(selector, horizontal = 0.5) {
  return waitFor((sel, ratio) => {
    const el = document.querySelector(sel);
    if (!el?.getClientRects().length) return false;
    const timeline = el.closest('[data-testid="timeline-ruler-scroll"]');
    const scrollLeft = timeline?.scrollLeft;
    el.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (timeline && scrollLeft !== undefined) timeline.scrollLeft = scrollLeft;
    const box = el.getBoundingClientRect();
    return { x: Math.round(box.left + box.width * ratio), y: Math.round(box.top + box.height / 2) };
  }, selector, horizontal);
}
async function drag(x, y, targetX, targetY, beforeRelease) {
  const send = (type, px, py, modifiers = []) => win.webContents.sendInputEvent({
    type, x: Math.round(px), y: Math.round(py), button: 'left', clickCount: 1, modifiers,
  });
  send('mouseMove', x, y);
  send('mouseDown', x, y);
  for (let i = 1; i <= 16; i++) {
    send('mouseMove', x + (targetX - x) * i / 16, y + (targetY - y) * i / 16, ['leftButtonDown']);
    await delay(30);
  }
  await delay(180);
  try {
    await beforeRelease?.();
  } finally {
    send('mouseUp', targetX, targetY);
  }
  await delay(250);
}
async function dragDockTab(x, y, targetX, targetY) {
  const devtools = win.webContents.debugger;
  devtools.attach('1.3');
  let onIntercept;
  try {
    const dataReceived = new Promise(resolve => {
      onIntercept = (_event, method, params) => {
        if (method === 'Input.dragIntercepted') resolve(params.data);
      };
      devtools.on('message', onIntercept);
    });
    await devtools.sendCommand('Input.setInterceptDrags', { enabled: true });
    await devtools.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await devtools.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await devtools.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x + 14, y: y + 12, button: 'left', buttons: 1 });
    const data = await Promise.race([dataReceived, delay(1300).then(() => null)]);
    assert(data, 'Chromium started the Dockview tab drag');
    for (const type of ['dragEnter', 'dragOver', 'dragOver', 'drop']) {
      await devtools.sendCommand('Input.dispatchDragEvent', { type, x: targetX, y: targetY, data });
      await delay(120);
    }
    await devtools.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: targetX, y: targetY, button: 'left', buttons: 0, clickCount: 1 });
  } finally {
    devtools.removeListener('message', onIntercept);
    devtools.detach();
  }
  await delay(200);
}
const tab = text => js(name => {
  const el = [...document.querySelectorAll('.dv-tab')].find(item => item.textContent.trim() === name);
  return el.getBoundingClientRect().toJSON();
}, text);
const box = (id) => js(panel => {
  const el = document.querySelector(`[data-workbench-panel="${panel}"]`);
  return el?.closest('.dv-groupview')?.getBoundingClientRect().toJSON() ?? null;
}, id);
const saved = () => js(pref => JSON.parse(localStorage.getItem(pref)), key);
const menu = '[data-testid="workbench-window-menu"]';
const pref = name => `[role="menuitemcheckbox"][data-panel="${name}"]`;
async function visibleTab(title) {
  const b = await tab(title);
  const x = Math.round(b.x + b.width / 3);
  const y = Math.round(b.y + b.height / 2);
  for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) {
    win.webContents.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 });
  }
  await delay(200);
}
const openMoviePreview = async () => {
  await clickText('[data-testid="workbench-command-bar"] button', '视图');
  await click('[data-testid="quick-action-preview"]');
};
const shotClock = () => js(() => document.querySelector('[data-testid="timeline-timecode"]')?.dataset.currentTime);
const editingState = () => js(() => ({
  revision: document.querySelector('[data-testid="editor-layout"]')?.dataset.projectRevision,
  time: document.querySelector('[data-testid="timeline-timecode"]')?.dataset.currentTime,
  shot: document.querySelector('select[aria-label="切换镜头"]')?.value,
  selection: document.querySelector('[data-testid="shot-layer-list-panel"] [data-selected="true"]')?.dataset.layerId,
  dirty: document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState,
  undo: document.querySelector('[data-testid="history-controls"]')?.dataset.undoCount,
  redo: document.querySelector('[data-testid="history-controls"]')?.dataset.redoCount,
}));
const screenshot = async name => fs.writeFileSync(path.join(acceptance, name), (await win.webContents.capturePage()).toPNG());

async function clickText(selector, text) {
  const point = await waitFor((sel, value) => {
    const el = [...document.querySelectorAll(sel)].find(node => node.textContent.trim() === value && node.getClientRects().length);
    if (!el) return false;
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const rect = el.getBoundingClientRect();
    return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
  }, selector, text);
  for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
  await delay(180);
}

async function waitForOpeningPaint() {
  return waitFor(() => {
    const viewport = document.querySelector('[data-testid="project-canvas-viewport"]');
    const stage = document.querySelector('[data-testid="project-canvas-stage"]');
    const bounds = viewport?.getBoundingClientRect();
    const scale = Number(viewport?.dataset.displayScale);
    if (!(bounds?.width > 0 && bounds.height > 0 && scale > 0) || stage?.dataset.backgroundReady !== 'true') return false;
    const painted = [...stage.querySelectorAll('.konvajs-content canvas')].some(canvas => {
      if (!canvas.width || !canvas.height) return false;
      const [r, g, b, a] = canvas.getContext('2d').getImageData(
        Math.floor(canvas.width / 5), Math.floor(canvas.height / 5), 1, 1,
      ).data;
      return a > 0 && g > r && g > b;
    });
    if (!painted) return false;
    const cards = [...document.querySelectorAll('.asset-grid .asset-card[data-asset-kind="image"]')].slice(0, 2);
    if (cards.length < 2 || !cards.every(card => {
      const image = card.querySelector('img');
      return (image?.complete && image.naturalWidth > 0) || Boolean(card.querySelector('[data-thumbnail-status="missing"]'));
    })) return false;
    return { scale, width: bounds.width, height: bounds.height, thumbnails: cards.map(card =>
      card.querySelector('img')?.naturalWidth > 0 ? 'decoded' : 'missing') };
  });
}

async function run() {
  await app.whenReady();
  for (let i = 0; i < 100 && !win; i++) {
    win = BrowserWindow.getAllWindows()[0];
    if (!win) await delay();
  }
  assert(win, 'Production window started');
  if (sync06 || ['dialogue-drop', 'sync03-lifecycle', 'sync04-native', 'sync05-bones', 'sync05-actions', 'sync05-deform'].includes(phase)) {
    win.webContents.setBackgroundThrottling(false);
  }
  if (phase.startsWith('r03-') || phase.startsWith('sync05-')) win.webContents.on('console-message', details => {
    if (details.level === 'error') console.error(details.message);
  });
  win.setSize(...(phase === 'storage-unavailable' ? [1280, 768] : [1440, 900]));
  if (regression || sync06) {
    win.show();
    win.focus();
    await delay(250);
  }
  await waitFor(() => document.querySelector('[data-testid="open-project"]') !== null);
  if (phase === 'layout' || phase === 'assembly' || regression) await js(pref => localStorage.removeItem(pref), key);
  if (phase === 'storage-unavailable') {
    await js(pref => {
      localStorage.setItem('panda-r01-sentinel', 'preserved');
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key === pref) throw new DOMException('Disabled workbench preference', 'QuotaExceededError');
        return original.call(this, key, value);
      };
      const originalGet = Storage.prototype.getItem;
      Storage.prototype.getItem = function (key) {
        if (key === pref) throw new DOMException('Disabled workbench preference', 'SecurityError');
        return originalGet.call(this, key);
      };
    }, key);
  }
  await click('[data-testid="open-project"]');
  await waitFor(() => document.querySelector('[data-testid="workbench-dock"] .dv-tab'));
  const background = project.assets.find(asset => asset.relativePath.endsWith('bamboo-background.png'));
  const original = await js(async (projectRoot, assetId, sha256) => {
    const result = await window.pandaStage.assets.readCanvasImage({ projectRoot, assetId, sha256 });
    return result.ok ? result.status : result.error;
  }, projectRoot, background.id, background.sha256);
  assert.equal(original, 'ready', 'production canvas preload reads the real background');
  const panels = await js(() => [...document.querySelectorAll('.dv-tab')].map(el => el.textContent.trim()));
  console.log('panels:', JSON.stringify(panels));

  if (phase === 'sync06-time' || phase === 'sync06-fix') {
    const domain = require(path.join(root, 'dist-electron/domain/index.js'));
    const id = name => '[data-testid="' + name + '"]';
    const key = time => id('layer-motion-lane') + ' button[data-time-ms="' + time + '"]';
    const layers = () => js(() => JSON.parse(document.querySelector('[data-testid="project-canvas-stage"]').dataset.layerJson));
    const rootTimes = async () => domain.layerCompositeKeyTimes((await layers()).find(layer => layer.id === sync06RootId));
    const state = async () => { const { revision, dirty, undo, redo } = await editingState(); return { revision, dirty, undo, redo }; };
    const write = async (selector, value) => {
      await js(sel => { const input = document.querySelector(sel); input.focus(); input.select(); }, selector);
      await win.webContents.insertText(String(value));
      await pressKey('Enter');
    };
    const seek = time => write('[aria-label="定位时间（毫秒）"]', time);
    const apply = async () => {
      const before = await state();
      await click(id('batch-time-apply'));
      await waitFor(sel => !document.querySelector(sel), id('batch-time-edit-panel'));
      const after = await state();
      assert.equal(Number(after.revision), Number(before.revision) + 1, 'one effective command = one revision');
      assert.equal(Number(after.undo), Number(before.undo) + 1, 'one effective command = one History');
    };
    const save = async () => {
      await click(id('quick-action-save'));
      await waitFor(() => document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState === 'saved');
      return ProjectSchema.parse(JSON.parse(fs.readFileSync(path.join(projectRoot, 'project.json'), 'utf8')));
    };
    const original = await state();
    const initialLayers = await layers();
    await click('[data-testid="timeline-layer-track"][data-layer-id="' + sync06RootId + '"] .timeline-layer-name');
    if (phase === 'sync06-fix') {
      await click(key(500));
      await click('[data-layer-id="' + sync06RootId + '"] .timeline-layer-disclosure');
      await click('[data-layer-id="' + sync06RootId + '"] .timeline-layer-key[title="00:01.000"]');
      assert.deepEqual(await js(() => [...document.querySelectorAll('[data-testid="layer-motion-lane"] button[data-selected="true"]')]
        .map(button => Number(button.dataset.timeMs))), [1000], 'collapsed root B replaces A');
      await click(id('timeline-batch-time-toggle'));
      assert.equal(await js(() => document.querySelectorAll('[data-testid="batch-time-action-list"] input:checked').length), 1);
      await write(id('batch-time-delta-input'), 0.25);
      await click('[aria-label="折叠时间轴"]');
      // Exercise the real external selection handler while its retained Dock is
      // hidden; no renderer store injection or formal write is involved.
      await js(layerId => document.querySelector('[data-layer-id="' + layerId + '"] .timeline-layer-name').click(), pandaLayerId);
      await pressKey('Escape');
      await click('[aria-label="展开时间轴"]');
      assert.equal(await js(() => document.querySelector('[data-testid="batch-time-delta-input"]').value), '0.25');
      assert.equal(await js(() => document.querySelectorAll('[data-testid="batch-time-action-list"] input:checked').length), 1);
      assert.deepEqual(await state(), original, 'summary/fold/external selection/Escape are read-only');
      await apply();
      assert.deepEqual(await rootTimes(), [0, 500, 1250, 1500, 2000], 'resumed draft keeps its precise root identity');
      await click('[aria-label="撤销"]');
      await click('[data-layer-id="' + sync06RootId + '"] .timeline-layer-name');
      await click(key(500));
      const origin = await pointInside(key(500));
      const scale = await js(() => Number(document.querySelector('[data-testid="timeline-ruler-scroll"]').dataset.pixelsPerMs));
      let afterExternal;
      await drag(origin.x, origin.y, origin.x + scale * 125, origin.y, async () => {
        assert.equal(await js(() => document.querySelector('[data-testid="layer-motion-lane"] button[data-time-ms="500"]').dataset.dragging), 'true');
        await js(() => document.querySelector('[aria-label="重做"]').click());
        await js(() => document.querySelector('[aria-label="撤销"]').click());
        afterExternal = await state();
        assert.equal(await js(() => document.querySelector('[data-testid="layer-motion-lane"] button[data-time-ms="500"]').dataset.dragging), 'false');
      });
      assert.deepEqual(await state(), afterExternal, 'Undo/Redo during drag cancels late native pointerup/click');
      assert.deepEqual(await rootTimes(), [0, 500, 1000, 1500, 2000]);
      const fresh = await pointInside(key(500));
      await drag(fresh.x, fresh.y, fresh.x + scale * 125, fresh.y);
      assert.deepEqual(await rootTimes(), [0, 625, 1000, 1500, 2000]);
      const afterFresh = await state();
      assert.equal(Number(afterFresh.revision), Number(afterExternal.revision) + 1);
      assert.equal(Number(afterFresh.undo), Number(afterExternal.undo) + 1);
      await screenshot('sync06-fix.png');
      console.log('SYNC-06 FIX: real collapsed B selection, retained suspended draft/Escape, Undo/Redo stale gesture and fresh native drag passed');
      return;
    }
    await click(key(1000));
    await click(id('timeline-batch-time-toggle'));
    assert.equal(await js(() => document.querySelectorAll('[data-testid="batch-time-action-list"] input:checked').length), 1);
    assert.deepEqual(await state(), original, 'real selection and draft are read-only');
    await write(id('batch-time-delta-input'), 0.25);
    await apply();
    assert.deepEqual(await rootTimes(), [0, 500, 1250, 1500, 2000]);
    await click('[aria-label="撤销"]');
    assert.deepEqual(await rootTimes(), [0, 500, 1000, 1500, 2000]);
    await click('[aria-label="重做"]');
    assert.deepEqual(await rootTimes(), [0, 500, 1250, 1500, 2000]);
    await click('[aria-label="撤销"]');
    await click(key(500));
    const second = await pointInside(key(1500));
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...second,
      button: 'left', clickCount: 1, modifiers: ['shift'] });
    await waitFor(() => document.querySelectorAll('[data-testid="layer-motion-lane"] button[data-selected="true"]').length === 2);
    await click(id('timeline-batch-time-toggle'));
    assert.equal(await js(() => document.querySelectorAll('[data-testid="batch-time-action-list"] input:checked').length), 2);
    await write(id('batch-time-delta-input'), 0.25);
    await apply();
    assert.deepEqual(await rootTimes(), [0, 750, 1000, 1750, 2000], 'noncontiguous selection leaves middle key intact');
    console.log('SYNC-06 precise native single/multi-key selection and Undo/Redo passed');
    await click('[aria-label="撤销"]');
    await click(id('timeline-batch-time-toggle'));
    await write(id('batch-time-delta-input'), 0);
    assert.equal(await js(sel => document.querySelector(sel).disabled, id('batch-time-apply')), true);
    await click('[aria-label="关闭批量时间编辑"]');
    await click(id('timeline-batch-time-toggle'));
    if (await js(() => [...document.querySelectorAll('.batch-time-selection-toolbar button')].some(button => button.textContent === '清空选择')))
      await clickText('.batch-time-selection-toolbar button', '清空选择');
    const points = project.shots[0].timelineEvents.filter(event => ['expression', 'flip', 'visibility'].includes(event.type));
    for (const event of points) await click('[data-batch-candidate="' + event.id + '"] input');
    await click(id('batch-time-mode-unify'));
    for (const event of points) assert.deepEqual(await js(eventId => {
      const row = document.querySelector('[data-batch-candidate="' + eventId + '"]');
      return { disabled: row.querySelector('input').disabled, shiftOnly: row.textContent.includes('仅支持平移') };
    }, event.id), { disabled: true, shiftOnly: true });
    await click(id('batch-time-mode-shift'));
    for (const event of points) await click('[data-batch-candidate="' + event.id + '"] input');
    await write(id('batch-time-delta-input'), 0.25);
    await apply();
    let persisted = await save();
    for (const event of points) assert.deepEqual(persisted.shots[0].timelineEvents.find(item => item.id === event.id),
      { ...event, startMs: event.startMs + 250, endMs: event.endMs + 250 });
    assert.deepEqual(await rootTimes(), [0, 500, 1000, 1500, 2000]);
    console.log('SYNC-06 points shift-only and unselected root preservation passed');
    await click('[aria-label="撤销"]');
    const tail = project.shots[0].dialogues[1];
    await click('[data-dialogue-id="' + tail.id + '"]');
    await click(id('timeline-batch-time-toggle'));
    await write(id('batch-time-delta-input'), 0.25);
    await apply();
    persisted = await save();
    assert.equal(persisted.shots[0].dialogues[1].startMs, tail.startMs + 250);
    const audio = project.shots[0].audioClips[1];
    assert.deepEqual(persisted.shots[0].audioClips[1], { ...audio, startMs: audio.startMs + 250, endMs: audio.endMs + 250 });
    const mouth = project.shots[0].timelineEvents.at(-1);
    assert.deepEqual(persisted.shots[0].timelineEvents.find(event => event.id === mouth.id),
      { ...mouth, startMs: mouth.startMs + 250, endMs: mouth.endMs + 250 });
    assert.deepEqual(persisted.shots[0].dialogues[0], project.shots[0].dialogues[0], 'unselected dialogue unchanged');
    console.log('SYNC-06 explicit dialogue / real audio / mouth move passed');
    await click('[aria-label="撤销"]');
    await seek(1000);
    await click(id('timeline-batch-time-toggle'));
    await click(id('batch-time-mode-insert-gap'));
    const diagnostics = await js(() => ['batch-time-gap-unsupported', 'batch-time-skipped']
      .map(name => document.querySelector('[data-testid="' + name + '"]')?.textContent ?? '').join('\n'));
    assert.match(diagnostics, /图钉变形姿态/u);
    assert.match(diagnostics, /骨骼|部件/u);
    assert.match(diagnostics, /跨越|跨过|跨/u);
    await apply();
    persisted = await save();
    assert.deepEqual(await rootTimes(), [0, 500, 1500, 2000, 2500]);
    for (const layerId of [sync06Rig.layerId, sync06LockedId]) assert.deepEqual(
      persisted.shots[0].layers.find(layer => layer.id === layerId), initialLayers.find(layer => layer.id === layerId),
      'unsupported bone and locked data untouched');
    assert.deepEqual(persisted.shots[0].layers.find(layer => layer.id === sync06RootId).pinWarp,
      initialLayers.find(layer => layer.id === sync06RootId).pinWarp, 'Pin Warp poses remain at original times');
    assert.deepEqual(persisted.shots[0].dialogues[0], project.shots[0].dialogues[0], 'crossing dialogue stays');
    assert.equal(persisted.shots[0].dialogues[1].startMs, tail.startMs + 500);
    await click(id('workbench-file-menu'));
    await click(id('quick-action-close'));
    await waitFor(() => document.querySelector('[data-testid="open-project"]'));
    await click(id('open-project'));
    await waitFor(() => document.querySelector('[data-testid="workbench-dock"] .dv-tab'));
    await click('[data-testid="timeline-layer-track"][data-layer-id="' + sync06RootId + '"] .timeline-layer-name');
    assert.deepEqual(await rootTimes(), [0, 500, 1500, 2000, 2500]);
    assert.equal((await state()).undo, '0');
    const beforeFold = await state();
    const marker = await pointInside(key(1500));
    const scale = await js(() => Number(document.querySelector('[data-testid="timeline-ruler-scroll"]').dataset.pixelsPerMs));
    await drag(marker.x, marker.y, marker.x + scale * 125, marker.y, async () => {
      await js(() => document.querySelector('[aria-label="折叠时间轴"]').click());
    });
    await click('[aria-label="展开时间轴"]');
    assert.deepEqual(await state(), beforeFold, 'folded root lane rejects late gesture');
    assert.deepEqual(await rootTimes(), [0, 500, 1500, 2000, 2500]);
    await screenshot('sync06-time.png');
    console.log('SYNC-06: native precise single/multi-root selection, zero draft, points shift-only, dialogue/real audio/mouth linkage, Spacer subset diagnostics, Bone/locked/Pin Warp preservation, Undo/Redo and save/reopen passed');
    return;
  }
  if (phase === 'sync06-linked') {
    const id = name => '[data-testid="' + name + '"]';
    const write = async (selector, value) => {
      await js(sel => { const input = document.querySelector(sel); input.focus(); input.select(); }, selector);
      await win.webContents.insertText(String(value));
      await pressKey('Enter');
    };
    const state = async () => { const { revision, dirty, undo, redo } = await editingState(); return { revision, dirty, undo, redo }; };
    const save = async () => {
      await click(id('quick-action-save'));
      await waitFor(() => document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState === 'saved');
      return ProjectSchema.parse(JSON.parse(fs.readFileSync(path.join(projectRoot, 'project.json'), 'utf8')));
    };
    await click('.workbench-resource-views button[data-activity="shots"]');
    await click(id('resource-shot-auto-scene'));
    await write(id('auto-scene-input'), '镜头：SYNC-06 linked\n时长：10s\n背景：无\n出场：Panda\n对白：\nPanda：第一句\nPanda：第二句\n表演：\n1｜左入场\n2｜抖动');
    for (const ordinal of [1, 2]) {
      const selector = id('auto-scene-audio-select-' + ordinal);
      assert.equal(await js(sel => document.querySelector(sel)?.value, selector),
        '50000000-0000-4000-8000-00000000154' + ordinal, 'actual planner matches numbered real WAV assets');
    }
    await click(id('auto-scene-confirm'));
    await waitFor(() => !document.querySelector('[data-testid="auto-scene-panel"]'));
    const baseline = await save();
    const shot = baseline.shots.find(item => item.name === 'SYNC-06 linked');
    assert(shot && shot.dialogues.length === 2, 'real auto-scene created both voiced dialogues');
    const target = shot.dialogues[1];
    const generated = shot.timelineEvents.filter(event => event.startMs >= target.startMs && event.type !== 'mouth-pose');
    assert(generated.length > 0, 'real script produced linked performance');
    const before = await state();
    await click('[data-dialogue-id="' + target.id + '"]');
    await click(id('timeline-batch-time-toggle'));
    const linked = id('batch-time-linked-performance') + ' input';
    assert.equal(await js(sel => document.querySelector(sel)?.checked, linked), false, 'performance linkage is explicit opt-in');
    await write(id('batch-time-delta-input'), 0.25);
    await click(linked);
    assert.equal(await js(sel => document.querySelector(sel).checked, linked), true);
    assert.deepEqual(await state(), before, 'linkage selection and draft do not write Project');
    await click(id('batch-time-apply'));
    await waitFor(() => !document.querySelector('[data-testid="batch-time-edit-panel"]'));
    const after = await state();
    assert.equal(Number(after.revision), Number(before.revision) + 1);
    assert.equal(Number(after.undo), Number(before.undo) + 1);
    const moved = (await save()).shots.find(item => item.id === shot.id);
    assert.deepEqual(moved.dialogues[0], shot.dialogues[0], 'other dialogue unchanged');
    assert.equal(moved.dialogues[1].startMs, target.startMs + 250);
    for (const event of shot.timelineEvents) assert.deepEqual(moved.timelineEvents.find(item => item.id === event.id),
      generated.some(item => item.id === event.id) || event.dialogueId === target.id
        ? { ...event, startMs: event.startMs + 250, endMs: event.endMs + 250 } : event,
      'only explicitly linked performance moves');
    for (const clip of shot.audioClips) assert.deepEqual(moved.audioClips.find(item => item.id === clip.id),
      clip.id === target.audioClipId ? { ...clip, startMs: clip.startMs + 250, endMs: clip.endMs + 250 } : clip,
      'only selected dialogue real audio moves');
    await click('[aria-label="撤销"]');
    const undone = (await save()).shots.find(item => item.id === shot.id);
    assert.deepEqual(undone, shot, 'one Undo restores generated dialogue/audio/performance');
    await click('[aria-label="重做"]');
    const redone = (await save()).shots.find(item => item.id === shot.id);
    assert.deepEqual(redone, moved);
    await screenshot('sync06-linked.png');
    console.log('SYNC-06: actual script generation and numbered real WAV matching, default-off explicit performance linkage, unrelated preservation, one History, Undo/Redo and disk save passed');
    return;
  }
  if (phase === 'sync05-deform') {
    const id = name => '[data-testid="' + name + '"]';
    const bone = id('character-bone');
    const warp = id('layer-pin-warp');
    const state = async () => {
      const { revision, dirty, undo, redo } = await editingState();
      return { revision, dirty, undo, redo };
    };
    const transact = async action => {
      const before = await state();
      await action();
      const after = await state();
      assert.equal(Number(after.revision), Number(before.revision) + 1);
      assert.equal(Number(after.undo), Number(before.undo) + 1);
    };
    const seek = async time => {
      const selector = '[aria-label="定位时间（毫秒）"]';
      await js(sel => { const input = document.querySelector(sel); input.focus(); input.select(); }, selector);
      await win.webContents.insertText(String(time));
      await pressKey('Enter');
    };
    await click(id('layer-list-row-' + sync05Rig.layerId) + ' > button');
    await visibleTab('属性检查器');
    await click(id('character-vector-skin') + ' > summary');
    await transact(() => clickText(id('character-vector-skin') + ' button', '创建蒙皮'));
    await click(bone + ' > summary');
    await clickText(bone + ' button', '在画布摆骨骼');
    const handle = id('character-bone-joint-' + sync05Rig.boneIds[1]);
    const point = await pointInside(handle);
    await transact(() => drag(point.x, point.y, point.x + 30, point.y + 20));
    await waitFor(sel => document.querySelector(sel)?.textContent.includes('已变形'), id('character-vector-skin-list'));
    await click('[aria-label="撤销"]');
    await click('[aria-label="重做"]');
    await click(id('layer-list-row-' + sync05Rig.bitmapLayerId) + ' > button');
    await click(warp + ' > summary');
    await transact(() => clickText(warp + ' button', '启用控制点变形'));
    // Observe the actual Konva hit graph; only native input moves the handles.
    const pinPoint = () => waitFor(() => {
      const stage = window.Konva.stages.find(item => item.container().closest('[data-testid="project-canvas-stage"]'));
      const pin = stage?.find('.pin-warp-pin')[1];
      if (!pin?.draggable()) return false;
      const point = pin.getAbsolutePosition();
      if (stage.getIntersection(point) !== pin) return false;
      const bounds = stage.content.getBoundingClientRect();
      return { x: bounds.left + point.x * bounds.width / stage.width(),
        y: bounds.top + point.y * bounds.height / stage.height() };
    });
    await pinPoint();
    assert.equal(await js(() => document.querySelector('[data-testid="project-canvas-stage"]').dataset.transformerVisible), 'false');
    for (const cancellation of ['escape', 'hide', 'play', ...(process.env.PANDA_R01_PIN_WARP_BASELINE === '1' ? [] : ['exit'])]) {
      const before = await state();
      const point = await pinPoint();
      await drag(point.x, point.y, point.x + 18, point.y + 14, async () => {
        assert.deepEqual(await state(), before);
        if (cancellation === 'escape') await pressKey('Escape');
        if (cancellation === 'hide') {
          await js(() => document.querySelector('[aria-label="折叠属性检查器"]').click());
        }
        if (cancellation === 'play') await js(sel => document.querySelector(sel).click(), id('quick-action-play'));
        if (cancellation === 'exit') {
          // A held native canvas drag owns mouse capture, just as in the fold
          // case above. Invoke the real Inspector command before late release.
          await js(sel => [...document.querySelectorAll(sel)].find(button => button.textContent.trim() === '退出控制点编辑').click(), warp + ' button');
          await waitFor(sel => [...document.querySelectorAll(sel)].some(button => button.textContent.trim() === '编辑控制点'), warp + ' button');
        }
      });
      if (cancellation === 'hide') await click('[aria-label="展开属性检查器"]');
      if (cancellation === 'play') {
        await click(id('quick-action-play'));
        await waitFor(sel => document.querySelector(sel)?.dataset.playbackStatus === 'idle', id('quick-action-play'));
      }
      assert.deepEqual(await state(), before, cancellation + ' cancels Pin Warp');
      if (cancellation === 'exit') {
        assert.equal(await js(() => window.Konva.stages.flatMap(stage => stage.find('.pin-warp-pin')).length), 0);
        await clickText(warp + ' button', '编辑控制点');
        await pinPoint();
        assert.deepEqual(await state(), before, 'tool restore does not revive drag');
      }
    }
    await seek(0);
    const first = await pinPoint();
    await transact(() => drag(first.x, first.y, first.x + 18, first.y + 14));
    if (process.env.PANDA_R01_PIN_WARP_BASELINE === '1') {
      const observed = await js(() => {
        const stage = window.Konva.stages.find(item => item.container().closest('[data-testid="project-canvas-stage"]'));
        return {
          pins: stage.find('.pin-warp-pin').length,
          transformer: document.querySelector('[data-testid="project-canvas-stage"]').dataset.transformerVisible,
          anchors: stage.find('Transformer').filter(node => node.isVisible()).flatMap(node => node.find('._anchor').filter(anchor => anchor.isVisible())).length,
          toolbar: Boolean(document.querySelector('[data-testid="canvas-object-toolbar"]')),
          actions: [...document.querySelectorAll('[data-testid="layer-pin-warp"] button')].map(node => node.textContent.trim()),
        };
      });
      assert(observed.pins > 0);
      assert.equal(observed.transformer, 'false');
      assert.equal(observed.anchors, 0);
      assert.equal(observed.toolbar, false);
      assert(!observed.actions.some(text => /退出|编辑控制点/u.test(text)));
      console.log('ISSUE1540 baseline: native deformed bitmap cannot return to object handles with Inspector visible:', JSON.stringify(observed));
      return;
    }
    const bitmapData = () => js(layerId => JSON.parse(document.querySelector('[data-testid="project-canvas-stage"]').dataset.layerJson).find(layer => layer.id === layerId), sync05Rig.bitmapLayerId);
    const pixels = () => js(layerId => {
      const stage = window.Konva.stages.find(item => item.container().closest('[data-testid="project-canvas-stage"]'));
      return stage.findOne('#canvas-layer-' + layerId).findOne('.selectable-layer-effects').toDataURL();
    }, sync05Rig.bitmapLayerId);
    const deformed = await bitmapData();
    const painted = await pixels();
    const beforeToggle = await state();
    await clickText(warp + ' button', '退出控制点编辑');
    assert.deepEqual(await state(), beforeToggle, 'exit tool is zero-write');
    assert.deepEqual(await bitmapData(), deformed, 'exit keeps all persisted deformation');
    assert.equal(await pixels(), painted, 'exit keeps the deformed pixels, not the original image');
    assert.equal(await js(() => window.Konva.stages.flatMap(stage => stage.find('.pin-warp-pin')).length), 0);
    await waitFor(layerId => document.querySelector('[data-testid="canvas-object-toolbar"]')?.dataset.layerId === layerId, sync05Rig.bitmapLayerId);
    const anchor = await waitFor(() => {
      const stage = window.Konva.stages.find(item => item.container().closest('[data-testid="project-canvas-stage"]'));
      const anchor = stage.find('Transformer').find(node => node.isVisible())?.findOne('.bottom-right');
      if (!anchor?.isVisible()) return false;
      const point = anchor.getAbsolutePosition();
      if (stage.getIntersection(point) !== anchor) return false;
      const bounds = stage.content.getBoundingClientRect();
      return { x: bounds.left + point.x * bounds.width / stage.width(), y: bounds.top + point.y * bounds.height / stage.height() };
    });
    await transact(() => drag(anchor.x, anchor.y, anchor.x + 24, anchor.y + 18));
    const scaled = await bitmapData();
    assert.notEqual(scaled.scaleX, deformed.scaleX, 'real Transformer scales the entire bitmap');
    assert.deepEqual(scaled.pinWarp, deformed.pinWarp, 'object transform preserves rest pins and poses');
    await click('[aria-label="撤销"]');
    assert.deepEqual(await bitmapData(), deformed);
    await click('[aria-label="重做"]');
    assert.deepEqual(await bitmapData(), scaled);
    const beforeReenter = await state();
    await clickText(warp + ' button', '编辑控制点');
    await pinPoint();
    assert.deepEqual(await state(), beforeReenter, 'reenter tool is zero-write');
    assert.deepEqual(await bitmapData(), scaled);
    assert.equal(await js(() => document.querySelector('[data-testid="project-canvas-stage"]').dataset.transformerVisible), 'false');
    await seek(1000);
    const second = await pinPoint();
    await transact(() => drag(second.x, second.y, second.x - 30, second.y + 20));
    await click('[aria-label="撤销"]');
    await click('[aria-label="重做"]');
    await seek(500);
    assert.match(await js(sel => document.querySelector(sel)?.textContent, id('layer-pin-warp-pose')), /两姿态之间插值/u);
    await click(id('quick-action-save'));
    await waitFor(() => document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState === 'saved');
    const persisted = ProjectSchema.parse(JSON.parse(fs.readFileSync(path.join(projectRoot, 'project.json'), 'utf8')));
    const skin = sync05Fixture('tests/helpers/vectorSkinFixtures.ts').evaluateVectorSkinVisual(persisted, sync05Rig, 0);
    assert.equal(skin.part.vectorSkin.deformed, true);
    const bitmap = persisted.shots[0].layers.find(layer => layer.id === sync05Rig.bitmapLayerId);
    assert.equal(bitmap.scaleX, scaled.scaleX);
    assert.deepEqual(bitmap.pinWarp.poses.map(pose => pose.timeMs), [0, 1000]);
    const evaluated = time => evaluateShotAtTime(persisted.shots[0], time, persisted).layers.find(layer => layer.id === bitmap.id).pinWarp;
    const middle = evaluated(500);
    assert.equal(middle.status, 'valid');
    assert.deepEqual(evaluated(500), middle, 'seek is deterministic');
    await click(id('workbench-file-menu'));
    await click(id('quick-action-close'));
    await waitFor(() => document.querySelector('[data-testid="open-project"]'));
    await click(id('open-project'));
    await waitFor(() => document.querySelector('[data-testid="workbench-dock"] .dv-tab'));
    await click(id('layer-list-row-' + sync05Rig.bitmapLayerId) + ' > button');
    await visibleTab('属性检查器');
    await click(warp + ' > summary');
    assert.match(await js(sel => document.querySelector(sel)?.textContent, id('layer-pin-warp-pose')), /2 个姿态/u);
    assert.equal(await js(() => window.Konva.stages.flatMap(stage => stage.find('.pin-warp-pin')).length), 0, 'reopen starts in object mode');
    await clickText(warp + ' button', '编辑控制点');
    await pinPoint();
    assert.deepEqual((await bitmapData()).pinWarp, bitmap.pinWarp);
    assert.equal((await state()).undo, '0');
    console.log('SYNC-05 C / #1540 A: vector skin/FK, native Pin Warp under blur/glow, Esc/hide/play/exit cancellation, zero-write tool switch with identical deformation pixels, real Transformer scale, reenter/continue, two poses/midpoint, Undo/Redo and save/reopen passed');
    return;
  }
  if (phase === 'sync05-actions') {
    const id = name => '[data-testid="' + name + '"]';
    const action = id('character-action-at-time');
    const state = async () => {
      const { revision, dirty, undo, redo } = await editingState();
      return { revision, dirty, undo, redo };
    };
    const event = id('timeline-character-action') + '[data-action-id="' + sync05Rig.eventId + '"] > button:first-child';
    const row = '[data-part-id="' + sync05Rig.partIds[0] + '"]';
    const marker = row + ' button[data-source-frame-time-ms="42"]';
    await click(event);
    await visibleTab('属性检查器');
    const beforeCopy = await state();
    await clickText(action + ' button', '复制为可编辑副本');
    assert.equal(Number((await state()).revision), Number(beforeCopy.revision) + 1);
    await click(row + ' .character-motion-part-select');
    await waitFor(sel => document.querySelector(sel)?.dataset.timeMs === '2021', marker);
    await click(marker);
    const beforeDelete = await state();
    await click(id('character-motion-key-actions') + ' > summary');
    await click(id('character-motion-delete-key'));
    assert.equal(Number((await state()).revision), Number(beforeDelete.revision) + 1);
    assert.equal(await js(sel => Boolean(document.querySelector(sel)), marker), false);
    await click('[aria-label="撤销"]');
    await waitFor(sel => document.querySelector(sel)?.dataset.timeMs === '2021', marker);
    await click('[aria-label="重做"]');
    assert.equal(await js(sel => Boolean(document.querySelector(sel)), marker), false);
    await click('[aria-label="撤销"]');
    const beforeHide = await state();
    const point = await pointInside(marker);
    const scale = await js(() => Number(document.querySelector('[data-testid="timeline-ruler-scroll"]').dataset.pixelsPerMs));
    await drag(point.x, point.y, point.x + scale * 125, point.y, async () => {
      await js(() => document.querySelector('[aria-label="折叠时间轴"]').click());
    });
    await click('[aria-label="展开时间轴"]');
    assert.deepEqual(await state(), beforeHide, 'hidden action-source lane rejects late gesture');
    assert.equal(await js(sel => document.querySelector(sel)?.dataset.timeMs, marker), '2021');
    await clickText(action + ' button', '枢轴校准');
    const pivot = id('character-action-pivot-fields');
    await js(sel => { const input = document.querySelector(sel); input.focus(); input.select(); }, pivot + ' input[aria-label="枢轴水平偏移"]');
    await win.webContents.insertText('12');
    const beforePivot = await state();
    await clickText(pivot + ' button', '应用');
    assert.equal(Number((await state()).revision), Number(beforePivot.revision) + 1);
    await clickText(action + ' button', '裁剪/变速');
    const beforeCancel = await state();
    await clickText(id('character-action-source-fields') + ' button', '取消');
    assert.deepEqual(await state(), beforeCancel);
    await click(id('quick-action-play'));
    await waitFor(sel => document.querySelector(sel)?.dataset.playbackStatus === 'playing', id('quick-action-play'));
    await click(id('quick-action-play'));
    await waitFor(sel => document.querySelector(sel)?.dataset.playbackStatus === 'idle', id('quick-action-play'));
    assert.deepEqual(await state(), beforeCancel);
    await click(id('quick-action-save'));
    await waitFor(() => document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState === 'saved');
    const persisted = ProjectSchema.parse(JSON.parse(fs.readFileSync(path.join(projectRoot, 'project.json'), 'utf8')));
    const character = persisted.characters.find(character => character.id === sync05Rig.characterId);
    const events = persisted.shots[0].timelineEvents;
    const a = events.find(event => event.layerId === sync05Rig.layerId);
    const b = events.find(event => event.layerId === sync05Rig.otherLayerId);
    assert.notEqual(a.actionId, b.actionId);
    assert.equal(b.actionId, sync05Rig.actionId);
    const shared = character.actions.find(action => action.id === sync05Rig.actionId);
    assert.deepEqual(shared, project.characters.find(character => character.id === sync05Rig.characterId).actions[0]);
    const copy = character.actions.find(action => action.id === a.actionId);
    assert.equal(copy.instanceScope.layerId, sync05Rig.layerId);
    assert.equal(copy.partPivotOffsets[0].offset.x, 12);
    assert.equal(a.playbackRate, 2);
    assert.deepEqual(copy.tracks, shared.tracks);
    await click(id('workbench-file-menu'));
    await click(id('quick-action-close'));
    await waitFor(() => document.querySelector('[data-testid="open-project"]'));
    await click(id('open-project'));
    await waitFor(() => document.querySelector('[data-testid="workbench-dock"] .dv-tab'));
    await click(event);
    await visibleTab('属性检查器');
    assert(await js(sel => [...document.querySelectorAll(sel)].some(node => node.textContent === '恢复共享动作'), action + ' button'));
    assert.equal((await state()).undo, '0');
    console.log('SYNC-05 B: actual private copy, source42/shot2021 at 2x, source-key delete/Undo/Redo, dock cancellation, private pivot, A/B origin isolation, play/pause, and save/reopen passed');
    return;
  }
  if (phase === 'sync05-bones') {
    const ids = sync05Fixture('tests/helpers/boneTreeFixtures.ts').LEG_PAIR_BONE_IDS;
    const id = name => '[data-testid="' + name + '"]';
    const bone = id('character-bone');
    const state = async () => {
      const { revision, dirty, undo, redo } = await editingState();
      return { revision, dirty, undo, redo };
    };
    const transact = async action => {
      const before = await state();
      await action();
      const after = await state();
      assert.equal(Number(after.revision), Number(before.revision) + 1);
      assert.equal(Number(after.undo), Number(before.undo) + 1);
    };
    const selectBone = value => js((selector, next) => {
      const el = document.querySelector(selector);
      el.value = next;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, bone + ' select', value);
    await click(id('layer-list-row-' + sync05Rig.layerId) + ' > button');
    await visibleTab('属性检查器');
    await click(bone + ' > summary');
    await clickText(bone + ' button', '在画布摆骨骼');
    await waitFor(sel => document.querySelector(sel)?.dataset.boneCount === '7', id('character-bone-pose'));
    await selectBone(ids.leftFoot);
    await click(id('character-end-effector-lock') + ' > summary');
    await transact(() => clickText(bone + ' button', '固定当前骨骼（角色坐标）'));
    await selectBone(ids.rightFoot);
    await transact(() => clickText(bone + ' button', '固定当前骨骼（舞台坐标）'));
    await selectBone(ids.pelvis);
    const handle = id('character-bone-translate-' + ids.pelvis);
    const start = await pointInside(handle);
    await transact(() => drag(start.x, start.y, start.x, start.y + 18));
    assert.equal(await js(sel => document.querySelector(sel)?.dataset.endEffectorLockCount, id('character-bone-pose')), '2');
    assert(await js(() => document.querySelectorAll('[data-testid="character-bone-lane"]').length >= 7));
    await click('[aria-label="撤销"]');
    await click('[aria-label="重做"]');
    for (const cancellation of ['escape', 'hide', 'play']) {
      const before = await state();
      const point = await pointInside(handle);
      await drag(point.x, point.y, point.x + 15, point.y + 12, async () => {
        assert.deepEqual(await state(), before, 'draft is read-only');
        if (cancellation === 'escape') await pressKey('Escape');
        if (cancellation === 'hide') {
          await js(() => document.querySelector('[aria-label="折叠属性检查器"]').click());
        }
        if (cancellation === 'play') await js(sel => document.querySelector(sel).click(), id('quick-action-play'));
      });
      if (cancellation === 'hide') {
        assert.equal(await js(sel => Boolean(document.querySelector(sel)), handle), false);
        await click('[aria-label="展开属性检查器"]');
      }
      if (cancellation === 'play') {
        assert.equal(await js(sel => Boolean(document.querySelector(sel)), handle), false);
        await click(id('quick-action-play'));
        await waitFor(sel => document.querySelector(sel)?.dataset.playbackStatus === 'idle', id('quick-action-play'));
      }
      assert.deepEqual(await state(), before, cancellation + ' rejects late release');
    }
    await click(id('quick-action-save'));
    await waitFor(() => document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState === 'saved');
    const persisted = ProjectSchema.parse(JSON.parse(fs.readFileSync(path.join(projectRoot, 'project.json'), 'utf8')));
    const shot = persisted.shots[0];
    const layer = shot.layers.find(layer => layer.id === sync05Rig.layerId);
    assert.equal(layer.endEffectorLocks.length, 2);
    assert.equal(layer.animationClip.version, 1);
    for (const time of [0, 500, 1250, 2500]) {
      const evaluated = evaluateShotAtTime(shot, time, persisted).layers.find(layer => layer.id === sync05Rig.layerId);
      assert.equal(evaluated.characterBonePose.length, 7);
      assert(evaluated.characterBonePose.every(pose => Object.values(pose.world).every(Number.isFinite)));
    }
    await click(id('workbench-file-menu'));
    await click(id('quick-action-close'));
    await waitFor(() => document.querySelector('[data-testid="open-project"]'));
    await click(id('open-project'));
    await waitFor(() => document.querySelector('[data-testid="workbench-dock"] .dv-tab'));
    await click(id('layer-list-row-' + sync05Rig.layerId) + ' > button');
    await visibleTab('属性检查器');
    await click(bone + ' > summary');
    await clickText(bone + ' button', '在画布摆骨骼');
    assert.equal(await js(sel => document.querySelector(sel)?.dataset.endEffectorLockCount, id('character-bone-pose')), '2');
    assert.equal((await state()).undo, '0');
    console.log('SYNC-05 A: real bone selection, dual-space foot locks, pelvis gesture, tracks, Undo/Redo, cancellation on Esc/dock hide/play, and save/reopen passed');
    return;
  }

  if (phase === 'r05-joint') {
    const play = '[data-testid="quick-action-play"]';
    const viewport = '[data-testid="timeline-ruler-scroll"]';
    const stage = '[data-testid="project-canvas-stage"]';
    const clip = '[data-testid="timeline-character-action"]';
    const bar = clip + ' > button:first-child';
    const undo = n => waitFor(value => document.querySelector('[data-testid="history-controls"]').dataset.undoCount === String(value), n);
    const getRange = () => js(sel => {
      const element = document.querySelector(sel);
      return [Number(element.dataset.startMs), Number(element.dataset.endMs)];
    }, clip);
    const formal = async () => {
      const { revision, undo, redo, dirty } = await editingState();
      return { revision, undo, redo, dirty };
    };
    await waitFor(sel => !!document.querySelector(sel), bar);
    assert.equal(await js(() => document.querySelectorAll('[data-testid="timeline-layer-track"]').length), project.shots[0].layers.length);
    await click(bar);
    await waitFor(() => document.querySelector('[data-testid="character-action-at-time"]')?.open &&
      document.querySelector('[aria-label="动作开始时间"]')?.value === '125');
    const scale = await js(sel => Number(document.querySelector(sel).dataset.pixelsPerMs), viewport);
    const delta = Math.round(scale * 125);
    const body = await pointInside(bar, .35);
    await drag(body.x, body.y, body.x + delta, body.y, async () => { assert.equal((await formal()).undo, '0'); });
    await undo(1);
    assert.deepEqual(await getRange(), [250, 750]);
    const tail = await pointInside(bar + ' [data-action-trim]');
    await drag(tail.x, tail.y, tail.x + delta, tail.y);
    await undo(2);
    assert.deepEqual(await getRange(), [250, 875]);
    await click('[aria-label="撤销"]');
    await undo(1);
    assert.deepEqual(await getRange(), [250, 750]);
    await click('[aria-label="重做"]');
    await undo(2);
    assert.deepEqual(await getRange(), [250, 875]);
    await visibleTab('缓动曲线');
    await visibleTab('属性检查器');
    assert.equal(await js(() => document.querySelector('[aria-label="动作开始时间"]').value), '250');
    await js(sel => { const element = document.querySelector(sel); element.scrollTop = element.scrollHeight; }, viewport);
    await waitFor(() => ['audio', 'bgm', 'sfx'].every(kind =>
      !!document.querySelector('[data-track-kind="' + kind + '"] [data-testid="timeline-audio-waveform"]')));
    assert(await js(() => [...document.querySelectorAll('[data-testid="timeline-audio-waveform"]')].every(canvas =>
      canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data.some((value, i) => i % 4 === 3 && value > 0))));
    await click('[aria-label="回到起点"]');
    const untouched = await formal();
    await js(() => {
      const proto = window.AudioBufferSourceNode.prototype;
      const start = proto.start;
      window.__r05AudioStarts = [];
      proto.start = function (...args) {
        const result = start.apply(this, args);
        if (this.buffer) window.__r05AudioStarts.push({ frames: this.buffer.length, offset: args[1] ?? 0 });
        return result;
      };
    });
    const firstCamera = await js(sel => document.querySelector(sel).dataset.cameraView, stage);
    await click(play);
    await waitFor(sel => document.querySelector(sel).dataset.playbackStatus === 'playing', play);
    await waitFor(() => Number(document.querySelector('[data-testid="timeline-timecode"]').dataset.currentTime) > 250);
    await waitFor(() => window.__r05AudioStarts.some(sample => sample.frames > 100));
    assert.notEqual(await js(sel => document.querySelector(sel).dataset.cameraView, stage), firstCamera);
    assert.equal(await js(() => Boolean(document.querySelector('[data-testid="product-preview-overlay"]'))), false);
    await click('[data-testid="timeline-play-pause"]');
    await waitFor(sel => document.querySelector(sel).dataset.playbackStatus === 'idle', play);
    const paused = await shotClock();
    await delay(250);
    assert.equal(await shotClock(), paused);
    await click(play);
    await waitFor(sel => document.querySelector(sel).dataset.playbackStatus === 'playing', play);
    await openMoviePreview();
    await waitFor(() => Boolean(document.querySelector('[data-testid="product-preview-overlay"]')));
    assert.equal(await js(sel => document.querySelector(sel).dataset.playbackStatus, play), 'idle');
    assert.deepEqual(await formal(), untouched);
    console.log('R05 joint: real action move/trim/history, visible decoded media waveforms, in-place camera/audio playback and movie preview handoff passed');
    return;
  }

  if (phase === 'r05-followup') {
    const play = '[data-testid="quick-action-play"]';
    const stage = '[data-testid="project-canvas-stage"]';
    const viewport = '[data-testid="timeline-ruler-scroll"]';
    const dock = '[data-testid="timeline-dock"]';
    const clip = '[data-testid="timeline-character-action"]';
    const bar = clip + ' > button:first-child';
    const undoCount = n => waitFor(value => document.querySelector('[data-testid="history-controls"]').dataset.undoCount === String(value), n);
    const formal = async () => { const { revision, undo, redo, dirty } = await editingState(); return { revision, undo, redo, dirty }; };
    const getRange = () => js(sel => {
      const element = document.querySelector(sel);
      return [Number(element.dataset.startMs), Number(element.dataset.endMs)];
    }, clip);
    const leaseCount = () => js(sel => Number(document.querySelector(sel).dataset.waveformLeases), dock);
    const waveformCount = () => js(() => document.querySelectorAll('[data-testid="timeline-audio-waveform"]').length);
    const unavailableCount = () => js(() => document.querySelectorAll('.timeline-waveform-unavailable').length);
    const scrollToTime = ms => js((sel, at) => {
      const element = document.querySelector(sel);
      element.scrollLeft = Math.round(at * Number(element.dataset.pixelsPerMs));
      return element.scrollLeft;
    }, viewport, ms);

    // P2-03: the very first gesture on an unselected action segment must move it,
    // even while the visible inspector syncs selection and would auto-focus a field.
    await waitFor(sel => !!document.querySelector(sel), bar);
    await click(`[data-testid="layer-list-row-${pandaLayerId}"] > button`);
    await visibleTab('属性检查器');
    await waitFor(() => document.querySelector('[data-testid="character-action-at-time"]'));
    assert.equal(await js(sel => document.querySelector(sel).closest('[data-testid="timeline-character-action"]').dataset.selected, bar), 'false');
    const scale = await js(sel => Number(document.querySelector(sel).dataset.pixelsPerMs), viewport);
    const delta = Math.round(scale * 125);
    const body = await pointInside(bar, .35);
    await drag(body.x, body.y, body.x + delta, body.y, async () => { assert.equal((await formal()).undo, '0'); });
    assert.deepEqual(await getRange(), [250, 750], 'first direct drag moves the action segment');
    await undoCount(1);
    assert.equal(await js(() => document.querySelector('[aria-label="动作开始时间"]')?.value), '250', 'inspector reflects the dragged action');
    await click('[aria-label="撤销"]');
    await undoCount(0);
    assert.deepEqual(await getRange(), [125, 625], 'one gesture produces exactly one undo step');

    // Gesture probe: a key retime already in progress when playback starts must be
    // cancelled by the existing editable predicate instead of committing.
    await click(`[data-testid="layer-list-row-${curveLayerId}"] > button`);
    await waitFor(() => document.querySelector('[data-testid="layer-motion-lane"]'));
    await click('[data-testid="layer-motion-lane"] [data-time-ms="1000"]');
    await click('[data-testid="layer-motion-key-actions"] > summary');
    await waitFor(() => document.querySelector('[data-testid="layer-motion-copy-pose"]'));
    await click('[data-testid="layer-motion-copy-pose"]');
    const beforeControl = await formal();
    const marker = await pointInside('[data-testid="layer-motion-lane"] [data-time-ms="1000"]');
    await drag(marker.x, marker.y, marker.x + 48, marker.y);
    await waitFor(v => Number(document.querySelector('[data-testid="history-controls"]').dataset.undoCount) > Number(v), beforeControl.undo);
    await click('[aria-label="撤销"]');
    await waitFor(v => document.querySelector('[data-testid="history-controls"]').dataset.undoCount === String(v), beforeControl.undo);
    const beforeGesture = await formal();
    const sendGesture = (type, x, y, modifiers = []) => win.webContents.sendInputEvent({
      type, x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1, modifiers,
    });
    sendGesture('mouseMove', marker.x, marker.y);
    sendGesture('mouseDown', marker.x, marker.y);
    for (let step = 1; step <= 4; step++) {
      sendGesture('mouseMove', marker.x + step * 6, marker.y, ['leftButtonDown']);
      await delay(40);
    }
    await js(sel => document.querySelector(sel).click(), play);
    await waitFor(sel => document.querySelector(sel).dataset.playbackStatus !== 'idle', play);
    for (let step = 5; step <= 8; step++) {
      sendGesture('mouseMove', marker.x + step * 6, marker.y, ['leftButtonDown']);
      await delay(40);
    }
    sendGesture('mouseUp', marker.x + 48, marker.y);
    await delay(250);
    assert.deepEqual(await formal(), beforeGesture, 'starting playback cancels an in-progress key retime gesture');
    await click('[data-testid="timeline-play-pause"]');
    await waitFor(sel => document.querySelector(sel).dataset.playbackStatus === 'idle', play);

    // P3-01 + P2-01: every visible clip beyond the six-read budget still reaches real
    // samples, and each viewport batch releases the leases it no longer needs.
    await js(sel => { const element = document.querySelector(sel); element.scrollTop = element.scrollHeight; }, viewport);
    await waitFor(() => document.querySelectorAll('[data-testid="timeline-audio-waveform"]').length >= 19);
    assert.equal(await unavailableCount(), 0, 'queued clips are not reported as decode failures');
    await click('[data-testid="timeline-zoom-in"]');
    await click('[data-testid="timeline-zoom-in"]');
    await waitFor(() => parseFloat(document.querySelector('[data-testid="timeline-zoom-value"]')?.textContent) >= 4);
    const batches = [];
    for (const at of [0, 950, 1950]) {
      await scrollToTime(at);
      await waitFor(() => document.querySelectorAll('[data-testid="timeline-audio-waveform"]').length >= 7);
      await delay(250);
      batches.push({ at, waveforms: await waveformCount(), leases: await leaseCount() });
    }
    for (const batch of batches) {
      assert(batch.leases <= 8,
        `waveform leases stay bounded after the ${batch.at}ms batch (got ${batch.leases})`);
      assert(batch.waveforms >= 7, `the ${batch.at}ms batch shows its real waveforms`);
    }
    await scrollToTime(0);
    await waitFor(() => document.querySelectorAll('[data-testid="timeline-audio-waveform"]').length >= 7);
    await delay(250);
    assert.equal(await unavailableCount(), 0, 're-entering a viewport batch reacquires samples instead of failing');
    assert((await leaseCount()) <= 8, 're-entering a viewport batch keeps the bounded lease window');
    console.log('waveform batches:', JSON.stringify(batches));

    // P2-02: with automatic framing off and no explicit shot camera, a live Graphic
    // edit context must still yield to playback instead of projecting the edit view.
    await click('[data-testid="fla-group-edit-toggle"]');
    await waitFor(() => document.querySelector('[aria-label="返回上级"]'));
    await visibleTab('缓动曲线');
    await delay(250);
    const untouched = await formal();
    await click('[aria-label="回到起点"]');
    await click(play);
    await waitFor(sel => document.querySelector(sel).dataset.playbackStatus === 'playing', play);
    await delay(200);
    const staticPlayback = await js(sel => ({
      camera: document.querySelector(sel).dataset.cameraView,
      editExit: Boolean(document.querySelector('[aria-label="返回上级"]')),
    }), stage);
    assert.equal(staticPlayback.camera, '', 'static playback consumes the formal shot frame');
    assert.equal(staticPlayback.editExit, false, 'the Graphic edit projection is suspended during static playback');
    await click('[data-testid="timeline-play-pause"]');
    await waitFor(sel => document.querySelector(sel).dataset.playbackStatus === 'idle', play);
    assert(await js(() => Boolean(document.querySelector('[aria-label="返回上级"]'))),
      'the Graphic edit context resumes from its kept scope after the static round');

    // P2-01 + P2-02: playback keeps a bounded automatic camera plan and locks every
    // time-sensitive edit surface without changing the project.
    await visibleTab('属性检查器');
    await click('[data-testid="right-mode-auto-camera"]');
    await waitFor(() => document.querySelector('[data-testid="right-mode-auto-camera"]')?.getAttribute('aria-pressed') === 'true');
    await visibleTab('缓动曲线');
    await delay(250);
    await click('[aria-label="回到起点"]');
    await click(play);
    await waitFor(sel => document.querySelector(sel).dataset.playbackStatus === 'playing', play);
    await delay(200);
    const samples = [];
    for (let index = 0; index < 3; index++) {
      samples.push(await js(sel => ({
        camera: document.querySelector(sel).dataset.cameraView,
        time: Number(document.querySelector(sel).dataset.currentTimeMs),
      }), stage));
      await delay(160);
    }
    const guarded = await js(() => ({
      lanesInert: document.querySelector('[data-testid="timeline-lanes"]').inert === true,
      motionToolbar: Boolean(document.querySelector('[data-testid="layer-motion-toolbar"]')),
      toolbarHostInert: document.querySelector('[data-testid="character-motion-toolbar-host"]')?.inert === true,
      cameraLocked: document.querySelector('.shot-camera-control:not([data-embedded])')?.hasAttribute('inert') === true,
      curveCovered: Boolean(document.querySelector('[data-workbench-panel="curve"] [inert]')),
      flaEditExit: Boolean(document.querySelector('[aria-label="返回上级"]')),
    }));
    assert.equal(guarded.lanesInert, true);
    assert.equal(guarded.motionToolbar, false, 'the motion key toolbar portal is closed during playback');
    assert(guarded.toolbarHostInert, 'the motion key toolbar host is inert during playback');
    assert.equal(guarded.cameraLocked, true, 'canvas camera controls are locked during playback');
    assert.equal(guarded.curveCovered, true, 'the detached curve panel is inert during playback');
    assert.equal(guarded.flaEditExit, false, 'the Graphic edit projection is suspended during playback');
    assert(samples[0].camera, 'in-place playback renders the project default automatic camera');
    console.log('camera samples:', JSON.stringify(samples));
    assert(samples.some(sample => sample.camera !== samples[0].camera), 'automatic framing changes across playback frames');
    const cameraPlan = prepareShotCamera(project, project.shots[0], 'speaker-focus');
    for (const sample of samples) {
      const expected = cameraPlan(sample.time);
      assert(expected, 'fixture automatic framing has a camera at ' + sample.time);
      const actual = JSON.parse(sample.camera);
      for (const field of ['centerX', 'centerY', 'zoom', 'rotationDeg']) {
        const value = cameraValue => (typeof cameraValue?.[field] === 'number' ? cameraValue[field] : 0);
        assert(Math.abs(value(actual) - value(expected)) < 1e-6,
          `in-place camera ${field} matches the formal plan at ${sample.time}ms`);
      }
    }
    await click('[data-testid="timeline-play-pause"]');
    await waitFor(sel => document.querySelector(sel).dataset.playbackStatus === 'idle', play);
    const released = await js(() => ({
      motionToolbar: Boolean(document.querySelector('[data-testid="layer-motion-toolbar"]')),
      toolbarHostInert: document.querySelector('[data-testid="character-motion-toolbar-host"]')?.inert === true,
      cameraLocked: document.querySelector('.shot-camera-control:not([data-embedded])')?.hasAttribute('inert') === true,
      curveCovered: Boolean(document.querySelector('[data-workbench-panel="curve"] [inert]')),
      flaEditExit: Boolean(document.querySelector('[aria-label="返回上级"]')),
    }));
    assert.equal(released.toolbarHostInert, false, 'motion toolbar host unlocks after playback');
    assert.equal(released.motionToolbar, true, 'motion toolbar returns after playback');
    assert.equal(released.cameraLocked, false, 'canvas camera controls unlock after playback');
    assert.equal(released.curveCovered, false, 'curve panel unlocks after playback');
    assert.equal(released.flaEditExit, true, 'the Graphic edit context resumes from its kept scope after playback');
    await click('[aria-label="返回上级"]');
    await waitFor(() => !document.querySelector('[aria-label="返回上级"]'));
    assert.deepEqual(await formal(), untouched, 'playback and its guards do not touch project, history or dirty state');
    console.log('R05 follow-up: first direct action drag, key gesture cancellation, bounded waveform batches, playback edit guards and in-place automatic camera passed');
    return;
  }

  if (phase === 'r05-viewport') {
    const read = () => js(() => {
      const viewport = document.querySelector('[data-testid="timeline-ruler-scroll"]');
      const ruler = document.querySelector('[data-testid="timeline-ruler"]');
      const track = document.querySelector('[data-testid="timeline-ruler-track"]');
      const label = document.querySelector('[data-track-label="subtitle"]');
      const head = document.querySelector('[data-testid="timeline-playhead"]');
      const box = viewport.getBoundingClientRect();
      return { left: box.left, top: box.top, rulerTop: ruler.getBoundingClientRect().top,
        labelLeft: label.getBoundingClientRect().left, labelWidth: label.getBoundingClientRect().width,
        horizontal: viewport.scrollLeft, vertical: viewport.scrollTop, width: viewport.clientWidth,
        track: track.getBoundingClientRect().left, head: head.getBoundingClientRect().left,
        scale: Number(viewport.dataset.pixelsPerMs) };
    });
    await waitFor(() => Number(document.querySelector('[data-testid="timeline-ruler-scroll"]')?.dataset.pixelsPerMs) > 0);
    const before = await editingState();
    const fitted = await read();
    const point = await timelineRulerPoint(.52);
    const timeAt = (model, x) => (x - model.track - model.labelWidth) / model.scale;
    await js(({ x, y }) => {
      const ruler = document.querySelector('[data-testid="timeline-ruler"]');
      ruler.dispatchEvent(new window.WheelEvent('wheel', { bubbles: true, cancelable: true, ctrlKey: true,
        deltaY: -430, clientX: x, clientY: y }));
    }, point);
    await waitFor(v => Number(document.querySelector('[data-testid="timeline-ruler-scroll"]').dataset.pixelsPerMs) > v, fitted.scale);
    const zoomed = await read();
    assert(zoomed.horizontal > 0);
    assert(Math.abs(timeAt(zoomed, point.x) - timeAt(fitted, point.x)) < 5, 'wheel zoom anchors the time under the pointer');
    assert(Math.abs(zoomed.labelLeft - zoomed.left) < 2);
    await drag(point.x, point.y, point.x + 24, point.y);
    assert(Math.abs(Number(await shotClock()) - timeAt(await read(), point.x + 24)) <= 22);
    const input = '[aria-label="定位时间（毫秒）"]';
    await js(sel => { const node = document.querySelector(sel); node.focus(); node.select(); }, input);
    await win.webContents.insertText('1000');
    await pressKey('Enter');
    assert.equal(Number(await shotClock()), 1000);
    await click('[aria-label="后一帧"]');
    assert.equal(Number(await shotClock()), 1042);
    await click('[aria-label="前一帧"]');
    assert.equal(Number(await shotClock()), 1000);
    await click('[aria-label="折叠时间轴"]');
    await click('[aria-label="展开时间轴"]');
    assert(Math.abs((await read()).horizontal - zoomed.horizontal) < 3);
    assert.equal(Number(await shotClock()), 1000);
    await click('[aria-label="适合时间轴视图"]');
    assert.equal((await read()).horizontal, 0);
    assert.equal(Number(await shotClock()), 1000);
    await click('[aria-label="回到起点"]');
    assert.deepEqual(await editingState(), before);
    console.log('R05 viewport: fixed labels, anchored wheel zoom, real ruler drag, exact seek, step and layout continuity passed');
    return;
  }

  if (phase === 'r04-curve') {
    const chosen = '[data-testid="layer-list-row-' + curveLayerId + '"] .workbench-layer-name';
    const graph = '.animation-curve-panel .animation-curve-graph';
    const handle = graph + ' [data-curve-handle="first"]';
    const undoCount = n => waitFor(count => document.querySelector('[data-testid="history-controls"]').dataset.undoCount === String(count), n);
    const authored = () => js(id => {
      const layer = JSON.parse(document.querySelector('[data-testid="project-canvas-stage"]').dataset.layerJson).find(item => item.id === id);
      return layer.animationClip.tracks[0].keys[0].curveToNext?.bezier ?? null;
    }, curveLayerId);
    const evaluated = () => js(id => JSON.parse(document.querySelector('[data-testid="project-canvas-stage"]').dataset.evaluatedLayerJson).find(item => item.id === id).x, curveLayerId);
    await click(chosen);
    await visibleTab('缓动曲线');
    await waitFor(sel => document.querySelector(sel)?.getClientRects().length > 0, handle);
    const before = await editingState();
    const formal = await authored();
    const beforeX = await evaluated();
    const start = await pointInside(handle);
    const target = await js(sel => {
      const svg = document.querySelector(sel);
      const point = new window.DOMPoint(125, 111).matrixTransform(svg.getScreenCTM());
      return { x: Math.round(point.x), y: Math.round(point.y) };
    }, graph);
    await drag(start.x, start.y, target.x, target.y, async () => {
      assert.deepEqual(await editingState(), before);
      assert.deepEqual(await authored(), formal);
      assert.notEqual(await evaluated(), beforeX);
    });
    await undoCount(1);
    assert.equal((await authored()).y1, 0);
    await click('[aria-label="撤销"]');
    await undoCount(0);
    assert.deepEqual(await authored(), formal);
    await click('[aria-label="重做"]');
    await undoCount(1);
    assert.equal((await authored()).y1, 0);
    const snapStart = await pointInside(handle);
    const send = (type, point, modifiers = []) => win.webContents.sendInputEvent({
      type, ...point, button: 'left', modifiers, clickCount: 1,
    });
    send('mouseMove', snapStart);
    send('mouseDown', snapStart);
    send('mouseMove', target, ['shift', 'leftButtonDown']);
    send('mouseUp', target);
    await undoCount(2);
    const unsnapped = (await authored()).y1;
    assert(unsnapped > 0 && unsnapped <= 0.05);
    await clickText('.animation-curve-panel summary', '控制点');
    const y1 = '.animation-curve-panel input[aria-label="Y1"]';
    await click(y1);
    await js(sel => document.querySelector(sel).select(), y1);
    await win.webContents.insertText('0.35');
    await pressKey('Enter');
    await undoCount(3);
    assert.equal((await authored()).y1, .35);
    const second = await pointInside(handle);
    await drag(second.x, second.y, target.x, target.y, async () => {
      assert.notEqual(await evaluated(), beforeX);
      await pressKey('Escape');
    });
    assert.equal((await editingState()).undo, '3');
    assert.equal((await authored()).y1, .35);
    console.log('R04-C real Bezier snap, direct preview, numeric coordinate, undo/redo, and cancellation passed');
    return;
  }

  if (phase === 'r04-inspector') {
    const selection = '[data-testid="layer-list-row-' + pandaLayerId + '"] .workbench-layer-name';
    const camera = '[data-testid="right-inspector"] .shot-camera-control[data-embedded]';
    const audio = '[data-testid="standalone-audio-clip"][data-role="sfx"]';
    const undoCount = n => waitFor(count => document.querySelector('[data-testid="history-controls"]').dataset.undoCount === String(count), n);
    const type = async (sel, value) => {
      await click(sel);
      await js(selector => document.querySelector(selector).select(), sel);
      await win.webContents.insertText(value);
      await pressKey('Enter');
    };
    await click(selection);
    const before = await editingState();
    await click('[data-testid="right-inspector-parent-section"] summary');
    await waitFor(() => document.querySelector('[data-testid="right-inspector-parent-section"]').open);
    assert.deepEqual(await editingState(), before);
    const cameraMarker = '[data-testid="shot-camera-key"][data-key-time="0"]';
    await click(cameraMarker);
    await waitFor(sel => !!document.querySelector(sel), camera);
    const zoom = camera + ' input[aria-label="倍率"]';
    await type(zoom, '1.25');
    await undoCount(1);
    await waitFor(() => Number(JSON.parse(document.querySelector('[data-testid="project-canvas-stage"]').dataset.cameraView).zoom) === 1.25);
    const keySelect = camera + ' select[aria-label="相机关键帧"]';
    await js(sel => {
      const control = document.querySelector(sel);
      control.value = '1000';
      control.dispatchEvent(new window.Event('change', { bubbles: true }));
    }, keySelect);
    await waitFor(() => Number(document.querySelector('[data-testid="project-canvas-stage"]').dataset.currentTimeMs) === 1000);
    assert.equal(await js(sel => document.querySelector(sel).value, zoom), '1.5', 'the inspector edits B after explicitly selecting B');
    await type(zoom, '1.75');
    await undoCount(2);
    assert.equal(await js(sel => document.querySelector(sel).value, zoom), '1.75');
    await click('[aria-label="撤销"]');
    await undoCount(1);
    assert.equal(await js(sel => document.querySelector(sel).value, zoom), '1.5');
    await click('[aria-label="重做"]');
    await undoCount(2);
    assert.equal(await js(sel => document.querySelector(sel).value, zoom), '1.75');
    const ruler = await timelineRulerPoint(.14);
    await drag(ruler.x, ruler.y, ruler.x, ruler.y);
    await waitFor(() => Number(document.querySelector('[data-testid="project-canvas-stage"]').dataset.currentTimeMs) !== 1000);
    assert.equal(await js(sel => document.querySelector(sel).value, keySelect), '1000');
    const canvasCamera = '.shot-camera-control:not([data-embedded])';
    await click(canvasCamera + ' summary');
    assert.notEqual(await js(sel => document.querySelector(sel).value, canvasCamera + ' select[aria-label="相机关键帧"]'), '1000');
    await click(canvasCamera + ' summary');
    await click(cameraMarker);
    assert.equal(await js(sel => document.querySelector(sel).value, zoom), '1.25', 'B edits leave A intact');
    await click('[aria-label="撤销"]');
    await undoCount(1);
    await click(audio);
    await waitFor(() => Boolean(document.querySelector('[data-testid="standalone-audio-inspector"]')));
    await type('[aria-label="音频起始帧"]', '6');
    await undoCount(2);
    await type('[aria-label="音频音量百分比"]', '75');
    await undoCount(3);
    await click('[aria-label="撤销"]');
    await undoCount(2);
    assert.equal(await js(() => document.querySelector('[aria-label="音频音量百分比"]').value), '100');
    await click('[aria-label="重做"]');
    await undoCount(3);
    assert.equal(await js(() => document.querySelector('[aria-label="音频音量百分比"]').value), '75');
    await click(selection);
    assert.equal(await js(sel => Boolean(document.querySelector(sel)), camera), false);
    assert.equal(await js(() => Boolean(document.querySelector('[data-testid="standalone-audio-inspector"]'))), false);
    console.log('R04-B layer grouping and explicit camera and standalone audio selection with formal history passed');
    return;
  }

  if (phase === 'r04-camera-selection') {
    const camera = '[data-testid="right-inspector"] .shot-camera-control[data-embedded]';
    const overrideSelect = camera + ' select[aria-label="接管段"]';
    const keySelect = camera + ' select[aria-label="相机关键帧"]';
    const a = '[data-testid="shot-camera-override"][data-override-id="' + cameraOverrideA + '"]';
    const b = '[data-testid="shot-camera-override"][data-override-id="' + cameraOverrideB + '"]';
    const keyA = '[data-testid="shot-camera-key"][data-key-time="0"]';
    const layer = '[data-testid="layer-list-row-' + pandaLayerId + '"] .workbench-layer-name';
    const dialogue = '[data-testid="dialogue-clip"]';
    const audio = '[data-testid="standalone-audio-clip"][data-role="sfx"]';
    const projectState = async () => {
      const { revision, dirty, undo, redo } = await editingState();
      return { revision, dirty, undo, redo };
    };
    const before = await projectState();
    const select = (selector, value) => js((sel, next) => {
      const input = document.querySelector(sel);
      input.value = next;
      input.dispatchEvent(new window.Event('change', { bubbles: true }));
    }, selector, value);
    const activate = async (selector, keyCode) => {
      assert.equal(await js(sel => {
        const target = document.querySelector(sel);
        target.focus();
        return document.activeElement === target;
      }, selector), true, 'timeline marker receives keyboard focus');
      await pressKey(keyCode);
    };
    const check = async (id, time) => {
      await waitFor((sel, key) => document.querySelector(sel)?.value === key, overrideSelect, id);
      assert.equal(await js(sel => document.querySelector(sel).value, keySelect), '');
      assert.equal(await js(() => Number(document.querySelector('[data-testid="project-canvas-stage"]').dataset.currentTimeMs)), time);
      assert.deepEqual(await projectState(), before);
    };
    await click(layer);
    await waitFor(() => Boolean(document.querySelector('[data-testid="layer-transform-x"]')));
    await click(a);
    await check(cameraOverrideA, 250);
    await click(dialogue);
    await waitFor(() => Boolean(document.querySelector('[data-testid="dialogue-inspector"]')));
    await activate(b, 'Enter');
    await check(cameraOverrideB, 1250);
    await click(audio);
    await waitFor(() => Boolean(document.querySelector('[data-testid="standalone-audio-inspector"]')));
    await activate(a, 'Space');
    await check(cameraOverrideA, 250);
    await activate(keyA, 'Enter');
    await waitFor(sel => document.querySelector(sel)?.value === '0', keySelect);
    await activate(b, 'Space');
    await check(cameraOverrideB, 1250);
    await select(keySelect, '250');
    await waitFor(sel => document.querySelector(sel)?.value === '250', keySelect);
    assert.equal(await js(sel => document.querySelector(sel).value, overrideSelect), '', 'a key inside an override still permits explicit range selection');
    assert.equal(await js(sel => [...document.querySelectorAll(sel + ' button')].find(button => button.textContent === '删除接管段').disabled, camera), true);
    await select(overrideSelect, cameraOverrideA);
    await check(cameraOverrideA, 250);
    console.log('R04 camera overrides share mouse, Enter, Space and inspector selection without writing History');
    return;
  }

  if (phase === 'r04-numeric') {
    const row = '[data-testid="layer-list-row-' + pandaLayerId + '"] .workbench-layer-name';
    const bounds = '[data-testid="layer-transform-x"]';
    const xControl = '[aria-label="X（中心）拖动调值"]';
    const layer = (data = 'layerJson') => js((id, key) => JSON.parse(document.querySelector('[data-testid="project-canvas-stage"]').dataset[key]).find(item => item.id === id), pandaLayerId, data);
    const undoCount = n => waitFor(count => document.querySelector('[data-testid="history-controls"]').dataset.undoCount === String(count), n);
    await click(row);
    await waitFor(selector => Boolean(document.querySelector(selector)), bounds);
    const original = await layer();
    const before = await editingState();
    const start = await pointInside(xControl);
    await drag(start.x, start.y, start.x + 36, start.y, async () => {
      assert.equal((await layer()).x, original.x);
      assert.equal((await layer('evaluatedLayerJson')).x, original.x + 18);
      assert.deepEqual(await editingState(), before);
    });
    await undoCount(1);
    assert.equal((await layer()).x, original.x + 18);
    await click('[aria-label="撤销"]');
    await undoCount(0);
    assert.equal((await layer()).x, original.x);
    await click('[aria-label="重做"]');
    await undoCount(1);
    assert.equal((await layer()).x, original.x + 18);
    const retained = await editingState();
    await drag(start.x, start.y, start.x + 28, start.y, async () => {
      assert.notEqual((await layer('evaluatedLayerJson')).x, (await layer()).x);
      await pressKey('Escape');
      assert.equal((await layer('evaluatedLayerJson')).x, (await layer()).x);
    });
    assert.deepEqual(await editingState(), retained);
    await click('[aria-label="旋转角度"]');
    await win.webContents.insertText('30');
    await waitFor(() => document.querySelector('[aria-label="旋转角度"]').value === '30');
    await pressKey('Enter');
    await undoCount(2);
    assert.equal((await layer()).rotationDeg, 30);
    const rotation = '[aria-label="旋转角度"]';
    const committedRotation = await editingState();
    assert.equal(await js(sel => document.activeElement === document.querySelector(sel), rotation), true);
    await pressKey('Enter');
    assert.deepEqual(await editingState(), committedRotation);
    await js(sel => { const input = document.querySelector(sel); input.focus(); input.select(); }, rotation);
    await win.webContents.insertText('45');
    await waitFor(sel => document.querySelector(sel).value === '45', rotation);
    await pressKey('Escape');
    await js(sel => document.querySelector(sel).blur(), rotation);
    assert.equal((await layer()).rotationDeg, 30, 'Escape and blur retain the last successful Enter value');
    assert.deepEqual(await editingState(), committedRotation);
    await js(() => { document.querySelector('[data-testid="right-inspector-appearance-section"]').open = true; });
    const opacity = await pointInside('[aria-label="不透明度百分比拖动调值"]');
    await drag(opacity.x, opacity.y, opacity.x - 30, opacity.y, async () => {
      assert.equal((await layer()).opacity, 1);
      assert.equal(await js(id => {
        const stage = window.Konva.stages.find(item => item.container().closest('[data-testid="project-canvas-stage"]'));
        return stage.findOne(candidate => candidate.id() === 'canvas-layer-' + id).opacity();
      }, pandaLayerId), .85);
    });
    await undoCount(3);
    assert.equal((await layer()).opacity, .85);
    const replaceRotation = async value => {
      await js(sel => { const input = document.querySelector(sel); input.focus(); input.select(); }, rotation);
      await win.webContents.insertText(value);
      await waitFor((sel, next) => document.querySelector(sel).value === next, rotation, value);
    };
    await replaceRotation('-');
    await pressKey('Enter');
    await undoCount(3);
    assert.equal((await layer()).rotationDeg, 30);
    await pressKey('Escape');
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Up', modifiers: ['shift'] });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Up', modifiers: ['shift'] });
    await undoCount(4);
    assert.equal((await layer()).rotationDeg, 40);
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Down', modifiers: ['alt'] });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Down', modifiers: ['alt'] });
    await undoCount(5);
    assert(Math.abs((await layer()).rotationDeg - 39.9) < 1e-8, 'Alt + Down makes one tenth-degree step');
    await replaceRotation('42');
    await js(sel => document.querySelector(sel).blur(), rotation);
    await undoCount(6);
    assert.equal((await layer()).rotationDeg, 42);
    console.log('R04-A numeric scrub, preview, undo/redo, Escape after Enter, normal blur and keyboard modifiers passed');
    return;
  }

  if (phase === 'r03-toolbar-regression') {
    const toolbar = '[data-testid="canvas-object-toolbar"]';
    const geometry = '[data-testid="canvas-selection-geometry"]';
    const vp = '[data-testid="project-canvas-viewport"]';
    const fit = '[data-testid="canvas-mode-fit"]';
    const actual = '[data-testid="canvas-mode-actual"]';
    const alternate = '60000000-0000-4000-8000-000000000003';
    const select = id => click('[data-testid="layer-list-row-' + id + '"] .workbench-layer-name');
    const target = id => waitFor((selector, layerId) => document.querySelector(selector)?.dataset.layerId === layerId, toolbar, id);
    const observe = [fit, actual, '[aria-label="镜头相机"]', '.shot-camera-control[open] .shot-camera-panel'];
    const bounds = () => js((g, v) => {
      const viewport = document.querySelector(v);
      const rect = viewport.getBoundingClientRect();
      const data = document.querySelector(g);
      return { rect: rect.toJSON(), box: JSON.parse(data.dataset.bounds) };
    }, geometry, vp);
    const edge = async (horizontal, vertical) => {
      const { rect, box } = await bounds();
      const x = Math.round(rect.left + rect.width * .48);
      const y = Math.round(rect.top + rect.height * .43);
      const left = horizontal === 'left' ? 6 : rect.width - box.width / 2;
      const top = vertical === 'bottom' ? rect.height + 10 : -box.height / 2;
      const to = { x: Math.round(x + left - box.x), y: Math.round(y + top - box.y) };
      const web = win.webContents;
      web.sendInputEvent({ type: 'mouseMove', x, y });
      web.sendInputEvent({ type: 'mouseDown', x, y, button: 'middle', clickCount: 1 });
      await waitFor(sel => document.querySelector(sel)?.dataset.panActive === 'true', vp);
      web.sendInputEvent({ type: 'mouseMove', ...to, button: 'middle', modifiers: ['middleButtonDown'] });
      web.sendInputEvent({ type: 'mouseUp', ...to, button: 'middle', clickCount: 1 });
      await waitFor(sel => document.querySelector(sel)?.dataset.panActive === 'false', vp);
      await waitFor((g, left, top) => {
        const current = JSON.parse(document.querySelector(g).dataset.bounds);
        return Math.abs(current.x - left) < 2 && Math.abs(current.y - top) < 2;
      }, geometry, left, top);
    };
    const overlaps = () => js((selector, fixed) => {
      const bar = document.querySelector(selector).getBoundingClientRect();
      return fixed.filter(key => {
        const box = document.querySelector(key)?.getBoundingClientRect();
        return box && Math.min(box.right, bar.right) > Math.max(box.left, bar.left) &&
          Math.min(box.bottom, bar.bottom) > Math.max(box.top, bar.top);
      });
    }, toolbar, observe);
    await select(pandaLayerId);
    await target(pandaLayerId);
    const before = await editingState();
    const anchor = await pointInside(vp, .45);
    const devtools = win.webContents.debugger;
    devtools.attach('1.3');
    try {
      await devtools.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', ...anchor, deltaX: 0, deltaY: -90 });
    } finally {
      devtools.detach();
    }
    await waitFor(sel => Number(document.querySelector(sel).dataset.viewZoom) > 1, vp);
    await edge('left', 'bottom');
    assert.deepEqual(await overlaps(), []);
    await click(toolbar + ' [aria-label="添加动作"]');
    await waitFor(() => document.activeElement?.closest('[role="menu"]'));
    await pressKey('Escape');
    await click('[aria-label="镜头相机"]');
    await waitFor(() => document.querySelector('.shot-camera-control')?.open);
    assert.deepEqual(await overlaps(), []);
    await click('[aria-label="镜头相机"]');
    await click(actual);
    await waitFor(sel => document.querySelector(sel).dataset.viewMode === 'actual', vp);
    await click(fit);
    await waitFor(sel => document.querySelector(sel).dataset.viewMode === 'fit', vp);
    await edge('right', 'top');
    assert.deepEqual(await overlaps(), []);
    await click(fit);
    win.setSize(805, 730);
    await waitFor(() => window.innerWidth < 900);
    const stageBox = await box('stage');
    if (stageBox.width >= 280) {
      const y = stageBox.y + stageBox.height / 2;
      await drag(stageBox.x, y, stageBox.x + stageBox.width - 255, y);
    }
    await waitFor(sel => {
      const node = document.querySelector(sel);
      return node.clientWidth > 0 && node.clientWidth < 280;
    }, vp);
    await edge('left', 'bottom');
    assert.deepEqual(await overlaps(), []);
    await click(toolbar + ' [aria-label="对象操作"]');
    await waitFor(() => document.activeElement?.closest('[role="menu"]'));
    await pressKey('Escape');
    await click(actual);
    await waitFor(sel => document.querySelector(sel).dataset.viewMode === 'actual', vp);
    await click(fit);
    await waitFor(sel => document.querySelector(sel).dataset.viewMode === 'fit', vp);
    win.setSize(1440, 900);
    await waitFor(() => window.innerWidth > 1200);
    await click('[data-testid="workbench-window-menu"]');
    await clickText('[role="menuitem"]', '恢复默认布局');
    await target(pandaLayerId);

    // Hold a real selected Konva node's gesture notification while the shared
    // selection changes, then release it after the hook has removed its listeners.
    const notify = type => js((id, event) => {
      const stage = window.Konva?.stages.find(item => item.container().closest('[data-testid="project-canvas-stage"]'));
      const node = stage?.findOne(candidate => candidate.id() === 'canvas-layer-' + id);
      if (!node) throw new Error('Selected formal canvas node missing');
      node.fire(event);
    }, pandaLayerId, type);
    await notify('transformstart');
    await waitFor(sel => !document.querySelector(sel), toolbar);
    const pointer = await pointInside(vp, .3);
    win.webContents.sendInputEvent({ type: 'mouseMove', ...pointer });
    await waitFor(() => !document.querySelector('[data-testid="canvas-pointer-coordinate"]').hidden);
    assert.equal(await js(sel => Boolean(document.querySelector(sel)), toolbar), false);
    await select(alternate);
    await target(alternate);
    await notify('transformend');
    await select(pandaLayerId);
    await waitFor(id => document.querySelector('[data-testid="project-canvas-stage"]').dataset.selectedLayerId === id, pandaLayerId);
    await target(pandaLayerId);
    await notify('transformstart');
    await waitFor(sel => !document.querySelector(sel), toolbar);
    await notify('transformend');
    await target(pandaLayerId);
    assert.deepEqual(await editingState(), before);
    const parent = () => clickText('button[data-canvas-interactive-chrome="true"]', '在舞台选父级');
    await parent();
    await waitFor(sel => !document.querySelector(sel), toolbar);
    await parent();
    await target(pandaLayerId);
    assert.deepEqual(await editingState(), before);

    await select(curveLayerId);
    await target(curveLayerId);
    const beforeGraphic = await editingState();
    await edge('right', 'bottom');
    const graphicButton = '[data-testid="fla-group-edit-toggle"]';
    observe.push(graphicButton);
    assert.deepEqual(await overlaps(), []);
    await click(graphicButton);
    await waitFor(() => document.querySelector('[aria-label="返回上级"]'));
    assert.equal(await js(sel => Boolean(document.querySelector(sel)), toolbar), false);
    await click('[aria-label="返回上级"]');
    await target(curveLayerId);
    assert.deepEqual(await editingState(), beforeGraphic);
    console.log('1474 edge controls remain clickable, narrow menu opens, late gesture end leaves both selections usable, and structured Graphic controls remain reachable');
    return;
  }

  if (phase === 'r03-object-toolbar') {
    await waitFor(() => document.querySelector('[data-testid="project-canvas-stage"]')?.dataset.backgroundReady === 'true');
    const toolbar = '[data-testid="canvas-object-toolbar"]';
    const undoCount = count => waitFor(n => document.querySelector('[data-testid="history-controls"]').dataset.undoCount === String(n), count);
    const button = (name) => toolbar + ' [aria-label="' + name + '"]';
    const choose = id => click('[data-testid="layer-list-row-' + id + '"] .workbench-layer-name');
    const target = id => waitFor((selector, layerId) => document.querySelector(selector)?.dataset.layerId === layerId, toolbar, id);
    await choose(curveLayerId);
    await target(curveLayerId);
    const clickPoint = async ({ x, y }) => {
      const devtools = win.webContents.debugger;
      devtools.attach('1.3');
      try {
        await devtools.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await devtools.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
        await devtools.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
      } finally { devtools.detach(); }
    };
    await click('[aria-label="台词查找替换"]');
    await click('.dialogue-find-replace input');
    await win.webContents.insertText(project.shots[0].dialogues[0].text);
    await click('.dialogue-find-results button');
    await click('[aria-label="关闭台词查找替换"]');
    await choose(curveLayerId);
    await target(curveLayerId);
    await waitFor(() => Number(document.querySelector('[data-testid="timeline-timecode"]').dataset.currentTime) > 0);
    const frame = Number(await shotClock());
    assert(frame < 1000);
    await click(button('添加关键帧'));
    await undoCount(1);
    assert(await js(sel => document.querySelector(sel).disabled, button('添加关键帧')));
    const graphLayer = (await js(id => JSON.parse(document.querySelector('[data-testid="project-canvas-stage"]').dataset.layerJson).find(layer => layer.id === id), curveLayerId));
    assert(JSON.stringify(graphLayer).includes('"timeMs":' + frame), 'the current playhead was written to the formal layer motion tracks');
    const parentPoint = await js(() => {
      const v = document.querySelector('[data-testid="project-canvas-viewport"]');
      const r = v.getBoundingClientRect();
      const bounds = JSON.parse(document.querySelector('[data-testid="canvas-selection-geometry"]').dataset.bounds);
      return { x: Math.round(r.left + v.clientLeft + bounds.x + bounds.width / 2),
        y: Math.round(r.top + v.clientTop + bounds.y + bounds.height / 2) };
    });
    await choose(pandaLayerId);
    await target(pandaLayerId);
    await click(button('添加动作'));
    await waitFor(() => Boolean(document.activeElement.closest('[role="menu"]')));
    await clickText('[role="menuitem"]', '抖动…');
    await waitFor(() => !!document.querySelector('dialog.canvas-object-preset-dialog[open]'));
    await click('dialog.canvas-object-preset-dialog button[type="submit"]');
    await undoCount(2);
    await waitFor(() => !document.querySelector('dialog.canvas-object-preset-dialog[open]'));
    await click(button('上移图层'));
    await undoCount(3);
    await click(button('锁定图层'));
    await undoCount(4);
    assert(await js(sel => !document.querySelector(sel), button('隐藏图层')));
    assert(await js(sel => Boolean(document.querySelector(sel)), button('解锁图层')));
    await click(button('解锁图层'));
    await undoCount(5);
    await openMoviePreview();
    await waitFor(() => document.querySelector('[data-testid="product-preview-overlay"]'));
    assert(await js(sel => !document.querySelector(sel), toolbar));
    const previewExit = await waitFor(() => {
      const overlay = document.querySelector('[data-testid="product-preview-overlay"]');
      if (overlay?.dataset.previewSurface === 'active') return '[data-testid="product-preview-close"]';
      return overlay?.querySelector('[data-testid="product-preview-cancel"]') ? '[data-testid="product-preview-cancel"]' : false;
    });
    await click(previewExit);
    await target(pandaLayerId);
    await screenshot('r03-object-toolbar.png');
    await click(button('隐藏图层'));
    await undoCount(6);
    await waitFor(sel => !document.querySelector(sel), toolbar);
    await click('[aria-label="撤销"]');
    await undoCount(5);
    await choose(pandaLayerId);
    await target(pandaLayerId);
    const beforeParent = Number((await editingState()).undo);
    const parentButton = await waitFor(() => {
      const button = [...document.querySelectorAll('button[data-canvas-interactive-chrome="true"]')].find(item => item.textContent === '在舞台选父级');
      if (!button) return false;
      const rect = button.getBoundingClientRect();
      const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2);
      return document.elementFromPoint(x, y)?.closest('button') === button ? { x, y } : false;
    });
    await clickPoint(parentButton);
    await waitFor(() => [...document.querySelectorAll('button[aria-pressed="true"]')].some(button => button.textContent === '在舞台选父级'));
    await waitFor(sel => !document.querySelector(sel), toolbar);
    await clickPoint(parentPoint);
    await undoCount(beforeParent + 1);
    await target(pandaLayerId);
    const child = () => js(id => JSON.parse(document.querySelector('[data-testid="project-canvas-stage"]').dataset.layerJson).find(layer => layer.id === id), pandaLayerId);
    const bound = await child();
    assert.equal(bound.parentLayerId, curveLayerId);
    const parentRotate = await waitFor(() => {
      const layer = document.querySelector('[data-testid="canvas-selection-geometry"]');
      if (!layer?.dataset.rotationHandle) return false;
      const viewport = document.querySelector('[data-testid="project-canvas-viewport"]');
      const rect = viewport.getBoundingClientRect();
      const handle = JSON.parse(layer.dataset.rotationHandle);
      return { x: Math.round(rect.left + viewport.clientLeft + handle.x),
        y: Math.round(rect.top + viewport.clientTop + handle.y) };
    });
    await waitFor(({ x, y }) => {
      const stage = window.Konva.stages.find(item => item.container().closest('[data-testid="project-canvas-stage"]'));
      const rect = stage.content.getBoundingClientRect();
      const hit = stage.getIntersection({ x: (x - rect.left) * 1920 / rect.width, y: (y - rect.top) * 1080 / rect.height });
      return hit?.name() === 'parent-layer-rotate';
    }, parentRotate);
    await drag(parentRotate.x, parentRotate.y, parentRotate.x + 40, parentRotate.y + 10);
    await undoCount(beforeParent + 2);
    assert.notEqual((await child()).rotationDeg, bound.rotationDeg);
    await click('summary[aria-label="镜头相机"]');
    await js(() => {
      const choice = document.querySelector('select[aria-label="相机模式"]');
      choice.value = 'manual';
      choice.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await undoCount(beforeParent + 3);
    const cameraButton = async (label) => {
      const coordinates = await waitFor(name => {
        const control = [...document.querySelectorAll('.shot-camera-actions button')].find(button => button.textContent === name);
        if (!control) return false;
        control.scrollIntoView({ block: 'nearest' });
        const { left, top, width, height } = control.getBoundingClientRect();
        const x = Math.round(left + width / 2), y = Math.round(top + height / 2);
        const target = document.elementFromPoint(x, y)?.closest('button');
        return { x, y, target: target?.textContent, open: control.closest('details')?.open };
      }, label);
      assert.equal(coordinates.target, label, JSON.stringify(coordinates));
      await clickPoint(coordinates);
    };
    await waitFor(() => document.querySelector('[data-testid="project-canvas-stage"]').dataset.cameraView);
    await cameraButton('相机视角');
    await waitFor(() => !document.querySelector('[data-testid="project-canvas-stage"]').dataset.cameraView);
    await cameraButton('相机视角');
    await waitFor(() => document.querySelector('[data-testid="project-canvas-stage"]').dataset.cameraView);
    await target(pandaLayerId);
    const captured = await editingState();
    await click('[data-testid="canvas-mode-actual"]');
    await click('[data-testid="canvas-mode-fit"]');
    assert.deepEqual(await editingState(), captured);
    await cameraButton('编辑相机框');
    await waitFor(() => document.querySelector('[data-testid="project-canvas-stage"]').dataset.cameraTool === 'active');
    await waitFor(sel => !document.querySelector(sel), toolbar);
    await click('summary[aria-label="镜头相机"]');
    const cameraCenter = await pointInside('[data-testid="canvas-logical-stage"]');
    await drag(cameraCenter.x, cameraCenter.y, cameraCenter.x + 24, cameraCenter.y - 14);
    await undoCount(beforeParent + 4);
    console.log('R03-C timeline key, real preset, layer order, lock, unlock, hide, undo, preview, parent binding and rotation, and real camera frame edit passed');
    return;
  }

  if (phase === 'r03-selection') {
    await waitForOpeningPaint();
    const geometry = '[data-testid="canvas-selection-geometry"]';
    const viewport = '[data-testid="project-canvas-viewport"]';
    const selectedBounds = () => js((g, v) => {
      const data = document.querySelector(g);
      if (!data) return null;
      const element = document.querySelector(v);
      const rect = element.getBoundingClientRect();
      const bounds = JSON.parse(data.dataset.bounds);
      const left = rect.left + element.clientLeft, top = rect.top + element.clientTop;
      const rotation = data.dataset.rotationHandle ? JSON.parse(data.dataset.rotationHandle) : null;
      return { ...bounds, x: bounds.x + left, y: bounds.y + top, target: data.dataset.layerId,
        rotation: rotation ? { x: rotation.x + left, y: rotation.y + top } : null };
    }, geometry, viewport);
    const ready = () => waitFor(sel => !!document.querySelector(sel), geometry);
    const model = () => js(id => JSON.parse(document.querySelector('[data-testid="project-canvas-stage"]').dataset.layerJson).find(layer => layer.id === id), pandaLayerId);
    const cursor = (x, y) => ({ x: Math.round(x), y: Math.round(y) });
    const input = (type, x, y, modifiers = []) => win.webContents.sendInputEvent({ type, ...cursor(x, y), button: 'left', modifiers, clickCount: 1 });
    const undoCount = n => waitFor(count => document.querySelector('[data-testid="history-controls"]').dataset.undoCount === String(count), n);
    await click('[data-testid="layer-list-row-' + pandaLayerId + '"] .workbench-layer-name');
    await ready();
    const initial = await selectedBounds();
    assert.equal(initial.target, pandaLayerId);
    assert(initial.width > 20 && initial.height > 20);
    const x = initial.x + initial.width / 2, y = initial.y + initial.height * .54;
    let old = await model();

    input('mouseMove', x, y);
    input('mouseDown', x, y);
    input('mouseMove', x + 48, y - 24, ['leftButtonDown']);
    await waitFor(sel => !document.querySelector(sel), geometry);
    input('mouseUp', x + 48, y - 24);
    await undoCount(1);
    await ready();
    const moved = await selectedBounds();
    const current = await model();
    assert(current.x > old.x && current.y < old.y);
    assert(Math.abs(moved.x - initial.x - 48) < 2 && Math.abs(moved.y - initial.y + 24) < 2);
    await click('[aria-label="撤销"]');
    await undoCount(0);
    assert.deepEqual(await model(), old);
    await click('[aria-label="重做"]');
    await undoCount(1);
    assert.deepEqual(await model(), current);
    const b = await selectedBounds();
    const right = b.x + b.width, bottom = b.y + b.height;
    input('mouseMove', right, bottom);
    input('mouseDown', right, bottom);
    input('mouseMove', right + 30, bottom + 42, ['leftButtonDown']);
    await waitFor(sel => !document.querySelector(sel), geometry);
    input('mouseUp', right + 30, bottom + 42);
    await undoCount(2);
    await ready();
    const scaled = await selectedBounds();
    assert(scaled.width > b.width && scaled.height > b.height);
    assert(scaled.rotation, 'Konva provides a real rotation handle');
    const { x: rotX, y: rotY } = scaled.rotation;
    input('mouseMove', rotX, rotY);
    await delay(180);

    input('mouseDown', rotX, rotY);
    input('mouseMove', rotX + 54, rotY + 14, ['leftButtonDown']);
    await waitFor(sel => !document.querySelector(sel), geometry);
    input('mouseUp', rotX + 54, rotY + 14);
    await undoCount(3);
    await ready();
    old = await model();
    assert(Math.abs(old.rotationDeg) > 5);
    const rotated = await selectedBounds();
    assert(rotated.rotation);
    const center = rotated.rotation;
    input('mouseMove', center.x, center.y);
    await delay(180);
    input('mouseDown', center.x, center.y);
    input('mouseMove', center.x + 38, center.y + 16, ['leftButtonDown']);
    await waitFor(sel => !document.querySelector(sel), geometry);
    for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode: 'Escape' });
    input('mouseUp', center.x + 38, center.y + 16);
    await ready();
    assert.equal((await editingState()).undo, '3');
    assert.deepEqual(await model(), old);
    await screenshot('r03-selection.png');
    console.log('R03-B real move, scale, rotate, undo, redo, Escape cancellation, and live projected selection passed');
    return;
  }

  if (phase === 'r03-viewport') {
    await waitForOpeningPaint();
    const viewport = '[data-testid="project-canvas-viewport"]';
    const fit = '[data-testid="canvas-mode-fit"]';
    const actual = '[data-testid="canvas-mode-actual"]';
    const navigation = () => js(sel => {
      const node = document.querySelector(sel);
      const { left, top, width, height } = node.getBoundingClientRect();
      return { left: left + node.clientLeft, top: top + node.clientTop, width, height,
        scale: Number(node.dataset.displayScale), zoom: Number(node.dataset.viewZoom),
        pan: { x: Number(node.dataset.viewPanX), y: Number(node.dataset.viewPanY) },
        offset: { x: Number(node.dataset.offsetX), y: Number(node.dataset.offsetY) },
        panning: node.dataset.panActive === 'true' };
    }, viewport);
    const logical = (point, view) => ({
      x: (point.x - view.left - view.offset.x) / view.scale,
      y: (point.y - view.top - view.offset.y) / view.scale,
    });
    const near = (left, right, tolerance = 1) => Math.abs(left - right) <= tolerance;
    const assertCenter = async () => {
      const view = await navigation();
      assert(view.scale > 0);
      assert(near(view.offset.x, (view.width - 1920 * view.scale) / 2));
      assert(near(view.offset.y, (view.height - 1080 * view.scale) / 2));
      assert.deepEqual(view.pan, { x: 0, y: 0 });
    };
    const chosen = '[data-testid="layer-list-row-' + pandaLayerId + '"] .workbench-layer-name';
    await click(chosen);
    const beforeEdit = await editingState();
    const beforeView = await navigation();
    assert(beforeView.offset.y >= 15);
    await assertCenter();
    const anchor = { x: Math.round(beforeView.left + beforeView.width * .38), y: Math.round(beforeView.top + beforeView.height * .42) };
    const beforeAnchor = logical(anchor, beforeView);
    const devtools = win.webContents.debugger;
    devtools.attach('1.3');
    try {
      await devtools.sendCommand('Input.dispatchMouseEvent', { type: 'mouseWheel', ...anchor, deltaY: -180, deltaX: 0 });
    } finally {
      devtools.detach();
    }
    await waitFor(before => Number(document.querySelector('[data-testid="project-canvas-viewport"]').dataset.displayScale) > before, beforeView.scale);
    const afterAnchor = logical(anchor, await navigation());
    assert(near(beforeAnchor.x, afterAnchor.x, 0.05));
    assert(near(beforeAnchor.y, afterAnchor.y, 0.05));

    const pan = async (button, modifiers, distance) => {
      const start = await pointInside(viewport, .42);
      win.webContents.sendInputEvent({ type: 'mouseMove', ...start, button, modifiers });
      win.webContents.sendInputEvent({ type: 'mouseDown', ...start, button, modifiers, clickCount: 1 });
      await waitFor(() => document.querySelector('[data-testid="project-canvas-viewport"]').dataset.panActive === 'true');
      win.webContents.sendInputEvent({ type: 'mouseMove', x: start.x + distance, y: start.y + 25, button,
        modifiers: [...modifiers, button === 'middle' ? 'middleButtonDown' : 'leftButtonDown'] });
      win.webContents.sendInputEvent({ type: 'mouseUp', x: start.x + distance, y: start.y + 25, button, modifiers, clickCount: 1 });
      await waitFor(() => document.querySelector('[data-testid="project-canvas-viewport"]').dataset.panActive === 'false');
      await delay(120);
    };
    const afterZoom = await navigation();
    await pan('left', ['alt'], 45);
    const alt = await navigation();
    assert(near(alt.pan.x - afterZoom.pan.x, 45));
    assert(near(alt.pan.y - afterZoom.pan.y, 25));
    await pan('middle', [], -15);
    const middle = await navigation();
    assert(near(middle.pan.x - alt.pan.x, -15));
    assert(near(middle.pan.y - alt.pan.y, 25));
    win.setSize(930, 700);
    await waitFor(previous => {
      const rect = document.querySelector('[data-testid="project-canvas-viewport"]').getBoundingClientRect();
      return Math.abs(rect.width - previous.width) > 1 || Math.abs(rect.height - previous.height) > 1;
    }, middle);
    const resized = await navigation();
    assert.equal(resized.zoom, middle.zoom);
    assert.deepEqual(resized.pan, middle.pan);
    await click('[data-testid="workbench-window-menu"]');
    await clickText('[role="menuitem"]', '恢复默认布局');
    await waitFor(() => document.querySelector('[data-testid="project-canvas-viewport"]').getBoundingClientRect().height > 0);
    assert.equal((await navigation()).zoom, middle.zoom);
    assert.deepEqual((await navigation()).pan, middle.pan);
    assert.deepEqual(await editingState(), beforeEdit);

    await click(fit);
    assert.equal((await navigation()).zoom, 1);
    await assertCenter();
    await click(actual);
    assert.equal((await navigation()).scale, 1);
    assert.equal(await js(() => document.querySelector('[data-testid="canvas-mode-feedback"]').textContent), '100.0%');
    await clickText('.workbench-menu-bar button', '视图');
    await clickText('[role="menuitem"]', '画布适合窗口');
    await assertCenter();
    assert.deepEqual(await editingState(), beforeEdit);
    win.setSize(1440, 900);
    await waitFor(previous => document.querySelector('[data-testid="project-canvas-viewport"]').getBoundingClientRect().height > previous, resized.height);
    await pan('middle', [], 20);
    const view = await navigation();
    const end = { x: Math.round(view.left + view.width * .60), y: Math.round(view.top + view.height * .45) };
    win.webContents.sendInputEvent({ type: 'mouseMove', ...end });
    const expected = logical(end, view);
    await waitFor(() => !document.querySelector('[data-testid="canvas-pointer-coordinate"]').hidden);
    const feedback = await js(() => document.querySelector('[data-testid="canvas-pointer-coordinate"]').textContent);
    assert(feedback.includes('x ' + expected.x.toFixed(1)) || near(Number(feedback.split(' ')[1]), expected.x));
    const asset = project.assets.find(candidate => candidate.name === 'Panda neutral');
    const origin = await pointInside('[data-asset-id="' + asset.id + '"]');
    await dragDockTab(origin.x, origin.y, end.x, end.y);
    const placed = await waitFor(() => JSON.parse(document.querySelector('[data-testid="project-canvas-stage"]').dataset.layerJson).find(layer =>
      layer.id !== '60000000-0000-4000-8000-000000000001' && layer.id !== '60000000-0000-4000-8000-000000000002'));
    assert(near(placed.x, expected.x, 2));
    assert(near(placed.y, expected.y, 2));
    assert.equal((await editingState()).undo, '1');
    await screenshot('r03-viewport.png');
    console.log('R03-A pixel scale, anchored zoom, Alt and middle pan, resize and reset intent, true asset coordinates and one history edit passed');
    return;
  }

  if (phase === 'r02-regression') {
    const row = id => '[data-testid="layer-list-row-' + id + '"]';
    const file = '[data-testid="workbench-file-menu"]';
    const openFileAction = async label => { await click(file); await clickText('[role="menuitem"]', label); };
    const pickCategory = label => clickText('nav[aria-label="素材分类"] button', label);
    const filter = '[placeholder="搜索素材"]';
    const footer = '.workbench-asset-footer button';
    const visibleCards = () => js(() => [...document.querySelectorAll('.asset-grid [data-asset-id]')].map(card => card.dataset.assetId));
    const selected = () => js(() => document.querySelector('.asset-grid [aria-pressed="true"]')?.dataset.assetId);
    const commandsDisabled = () => js(() => [...document.querySelectorAll('.workbench-asset-footer button')]
      .filter(button => ['放入镜头', '素材操作'].includes(button.textContent.trim())).every(button => button.disabled));
    const enterText = async (selector, value) => {
      await click(selector);
      await js(sel => document.querySelector(sel).select(), selector);
      await win.webContents.insertText(value);
      await delay(180);
    };

    await click(row(pandaLayerId) + ' .workbench-layer-name');
    const beforeModal = await editingState();
    await openFileAction('新建项目…');
    await waitFor(() => Boolean(document.querySelector('[data-testid="new-project-dialog"]')));
    const nameInput = '[data-testid="new-project-name"]';
    await enterText(nameInput, 'XY');
    await pressKey('Backspace');
    assert.equal(await js(sel => document.querySelector(sel).value, nameInput), 'X');
    await js(() => document.querySelector('[data-testid="new-project-cancel"]').focus());
    for (const keyCode of ['Delete', 'Backspace']) await pressKey(keyCode);
    assert.deepEqual(await editingState(), beforeModal);
    await click('[data-testid="new-project-cancel"]');
    assert.deepEqual(await editingState(), beforeModal);
    await click(file);
    await waitFor(() => Boolean(document.activeElement.closest('[role="menu"]')));
    for (const keyCode of ['Delete', 'Backspace']) await pressKey(keyCode);
    assert.deepEqual(await editingState(), beforeModal);
    await pressKey('Escape');
    await openFileAction('导出设置… Ctrl+M');
    await waitFor(() => document.querySelector('[data-testid="export-options-dialog"]')?.open);
    await js(() => document.querySelector('[data-testid="export-options-dialog"] button[type="button"]').focus());
    await pressKey('Delete');
    assert.deepEqual(await editingState(), beforeModal);
    await pressKey('Escape');
    await click(row(pandaLayerId) + ' .workbench-layer-name');
    await pressKey('Delete');
    await waitFor(sel => !document.querySelector(sel), row(pandaLayerId));
    assert.equal((await editingState()).undo, '1');
    await click('[aria-label="撤销"]');
    await waitFor(sel => Boolean(document.querySelector(sel)), row(pandaLayerId));
    await click('[aria-label="重做"]');
    await waitFor(sel => !document.querySelector(sel), row(pandaLayerId));
    await click('[aria-label="撤销"]');
    console.log('1462 modal, menu, text input, layer delete, undo, redo passed');

    await pickCategory('道具');
    const firstPage = await visibleCards();
    assert.equal(firstPage.length, 8);
    await click('[data-asset-id="' + firstPage[0] + '"]');
    assert.equal(await selected(), firstPage[0]);
    const beforePage = await editingState();
    await click('[aria-label="下一页"]');
    const secondPage = await visibleCards();
    assert(secondPage.length > 0 && !secondPage.includes(firstPage[0]));
    assert.equal(await selected(), undefined);
    assert(await commandsDisabled());
    assert.deepEqual(await editingState(), beforePage);
    const itemB = secondPage[0];
    const assetB = project.assets.find(asset => asset.id === itemB);
    await click('[data-asset-id="' + itemB + '"]');
    await clickText(footer, '放入镜头');
    const created = await js(() => JSON.parse(document.querySelector('[data-testid="project-canvas-stage"]').dataset.layerJson).find(layer => layer.source.assetId && layer.name.startsWith('PageFixture')));
    assert.equal(created?.source.assetId, itemB);
    assert.equal(Number((await editingState()).undo), Number(beforePage.undo) + 1);
    await click('[aria-label="撤销"]');
    await enterText(filter, assetB.name);
    assert.equal(await selected(), itemB, 'search keeps an item that remains on the current page');
    await clickText(footer, '素材操作');
    await clickText('[role="menuitem"]', '素材详情');
    await waitFor(() => Boolean(document.querySelector('[data-testid="asset-details-dialog"]')));
    await enterText('[data-testid="asset-author-name"] input', 'Uncommitted');
    await js(() => { window.originalR02Confirm = window.confirm; window.confirm = () => false; });
    await pressKey('Escape');
    assert.equal(await js(() => document.querySelector('[data-testid="asset-author-name"] input').value), 'Uncommitted');
    await js(() => { window.confirm = () => true; });
    await pressKey('Escape');
    await js(() => { window.confirm = window.originalR02Confirm; });
    assert.equal(await selected(), itemB);
    await enterText(filter, 'NoMatch');
    assert(await commandsDisabled());
    await click('[title="清除搜索"]');
    assert(await commandsDisabled(), 'a hidden selection does not return');
    await click('[data-asset-id="' + firstPage[0] + '"]');
    await click('[data-testid="asset-library-usage-filter"]');
    await click('[data-usage-filter-value="effect"]');
    assert(await commandsDisabled());
    await pickCategory('背景');
    assert(await commandsDisabled());
    await pickCategory('道具');
    const remove = firstPage[0];
    await click('[data-asset-id="' + remove + '"]');
    await clickText(footer, '素材操作');
    await clickText('[role="menuitem"]', '素材详情');
    await click('.asset-details-more > summary');
    await js(() => { window.originalR02Confirm = window.confirm; window.confirm = () => true; });
    await click('.asset-details-delete-action');
    await waitFor(() => !document.querySelector('[data-testid="asset-details-dialog"]'));
    await js(() => { window.confirm = window.originalR02Confirm; });
    assert(!(await visibleCards()).includes(remove));
    assert(await commandsDisabled());
    console.log('1462 page selection, formal placement, search, use filter, category, metadata draft and removal passed');

    const card = '[data-testid="animation-library-card"]';
    for (const keyCode of ['Enter', 'Space']) {
      await pickCategory('背景');
      await js(() => {
        const category = document.querySelector('select[aria-label="其他素材分类"]');
        category.value = 'animation';
        category.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await waitFor(selector => document.querySelector(selector)?.getAttribute('aria-pressed') === 'false', card);
      await js(selector => document.querySelector(selector).focus(), card);
      await pressKey(keyCode);
      assert.equal(await js(selector => document.querySelector(selector).getAttribute('aria-pressed'), card), 'true');
      assert.equal(await js(() => Boolean(document.querySelector('[data-testid="animation-preview-dialog"]'))), false);
    }
    await pressKey('Tab');
    await waitFor(() => document.activeElement.matches('.workbench-animation-preview'));
    await pressKey('Space');
    await waitFor(() => Boolean(document.querySelector('[data-testid="animation-preview-dialog"]')));
    await pressKey('Escape');
    await waitFor(() => !document.querySelector('[data-testid="animation-preview-dialog"]'));
    const beforeAnimation = Number((await editingState()).undo);
    await clickText(footer, '放入镜头');
    await waitFor(count => Number(document.querySelector('[data-testid="history-controls"]').dataset.undoCount) === count + 1, beforeAnimation);
    const origin = await pointInside(card);
    const target = await pointInside('.konvajs-content', 0.65);
    await dragDockTab(origin.x, origin.y, target.x, target.y);
    await waitFor(count => Number(document.querySelector('[data-testid="history-controls"]').dataset.undoCount) === count + 2, beforeAnimation);
    console.log('1462 Graphic keyboard selection, separate preview, placement and drag passed');

    await click('[data-testid="quick-action-save"]');
    await waitFor(() => document.querySelector('[data-testid="quick-action-save"]').dataset.saveState === 'saved');
    await pickCategory('道具');
    const sharedAssetId = (await visibleCards())[0];
    await click('[data-asset-id="' + sharedAssetId + '"]');
    assert.equal(await selected(), sharedAssetId);
    chooserProjectRoot = secondProjectRoot;
    await openFileAction('打开项目…');
    await waitFor(() => document.querySelector('[data-testid="history-controls"]')?.dataset.undoCount === '0');
    await pickCategory('道具');
    assert((await visibleCards()).includes(sharedAssetId));
    assert(await commandsDisabled());
    assert.equal(await selected(), undefined);
    console.log('1462 project switch clears the selection even when the same asset ID exists');
    return;
  }
  if (phase === 'commands') {
    const file = '[data-testid="workbench-file-menu"]';
    const row = id => '[data-testid="layer-list-row-' + id + '"]';
    const rows = () => js(() => [...document.querySelectorAll('.workbench-layer-row[data-layer-id]')].map(node => node.dataset.layerId));
    const select = async (label, text) => {
      await js((name, value) => {
        const node = document.querySelector('select[aria-label="' + name + '"]');
        node.value = [...node.options].find(option => option.text === value).value;
        node.dispatchEvent(new Event('change', { bubbles: true }));
      }, label, text);
      await delay(150);
    };
    const opening = await waitForOpeningPaint();
    assert.deepEqual(opening.thumbnails, ['decoded', 'decoded']);
    console.log('Opening ready', opening);
    await screenshot('opening.png');
    const originalShot = (await editingState()).shot;
    await select('切换镜头', 'Command fixture');
    assert.notEqual((await editingState()).shot, originalShot);
    await select('切换镜头', 'Opening');
    assert.equal((await editingState()).shot, originalShot);

    await click(file);
    await clickText('[role="menuitem"]', '新建项目…');
    await waitFor(() => document.querySelector('[data-testid="new-project-dialog"]'));
    await click('[data-testid="new-project-cancel"]');
    await click(file);
    cancelProjectChooser = true;
    const openCount = chooserCalls.length;
    await clickText('[role="menuitem"]', '打开项目…');
    assert.equal(chooserCalls.length, openCount + 1);
    assert.equal((await editingState()).shot, originalShot);
    cancelProjectChooser = false;
    await click(file);
    await click('[data-testid="quick-action-home"]');
    await waitFor(() => document.querySelector('[data-testid="project-center-screen"]'));
    await click('[data-testid="return-to-editor"]');
    await waitFor(() => document.querySelector('[data-testid="workbench-command-bar"]').getBoundingClientRect().height);
    await openMoviePreview();
    await waitFor(() => document.querySelector('[data-testid="product-preview-overlay"]'));
    await pressKey('Escape');
    await waitFor(() => !document.querySelector('[data-testid="product-preview-overlay"]'));
    await click(file);
    const previousChoosers = chooserCalls.length;
    await clickText('[role="menuitem"]', '导入 FLA / XFL…');
    assert.equal(chooserCalls.length, previousChoosers + 1);
    assert(chooserCalls.at(-1).filters.some(filter => filter.extensions.includes('fla')));

    const baseline = await editingState();
    await clickText('nav[aria-label="素材分类"] button', '音频');
    assert.equal(await js(() => document.querySelector('.asset-grid')?.dataset.display), 'list');
    assert.deepEqual(await js(() => [...document.querySelectorAll('.asset-grid [data-asset-kind]')].map(node => node.dataset.assetKind)), ['audio']);
    await click('[aria-label="切换素材视图"]');
    assert.equal(await js(() => document.querySelector('.asset-grid')?.dataset.display), 'grid');
    await clickText('nav[aria-label="素材分类"] button', '角色');
    assert.equal(await js(() => document.querySelector('.asset-grid')?.dataset.display), 'grid');
    await click('[placeholder="搜索素材"]');
    for (const type of ['char']) win.webContents.sendInputEvent({ type, keyCode: 'n' });
    await waitFor(() => document.querySelector('[placeholder="搜索素材"]').value === 'n');
    assert.deepEqual(await editingState(), baseline, 'asset browsing adds no revision or history');
    await click('[title="清除搜索"]');

    const asset = project.assets.find(candidate => candidate.name === 'Panda neutral');
    await click('[data-asset-id="' + asset.id + '"]');
    await clickText('.workbench-asset-footer button', '放入镜头');
    await waitFor(() => document.querySelector('[data-testid="history-controls"]').dataset.undoCount === '1');
    const created = (await rows()).find(id => !project.shots[0].layers.some(layer => layer.id === id));
    assert(created, 'placement creates a formal content layer');
    const prior = await rows();
    const from = await pointInside(row(created) + ' > button.workbench-layer-name');
    const to = await pointInside(row(pandaLayerId) + ' > button.workbench-layer-name');
    await dragDockTab(from.x, from.y, to.x, to.y);
    const reordered = await rows();
    assert.notDeepEqual(reordered, prior, 'drag changes formal row order');
    assert.equal((await editingState()).undo, '2', 'one reorder creates one undo step');
    await click('[aria-label="撤销"]');
    assert.deepEqual(await rows(), prior);
    await click('[aria-label="重做"]');
    assert.deepEqual(await rows(), reordered);
    await click(row(created) + ' [aria-label="隐藏图层"]');
    assert.equal(await js(sel => document.querySelector(sel).dataset.hidden, row(created)), 'true');
    const renameButton = row(created) + ' [aria-label^="图层操作"]';
    await click(renameButton);
    await clickText('[role="menuitem"]', '重命名');
    const field = row(created) + ' input[aria-label="图层名称"]';
    await waitFor(sel => document.activeElement === document.querySelector(sel), field);
    await js(sel => document.querySelector(sel).select(), field);
    const renamed = 'R02LongLayerNamePreservesItsFullTitle';
    for (const keyCode of renamed) win.webContents.sendInputEvent({ type: 'char', keyCode });
    await pressKey('Enter');
    await waitFor((sel, name) => document.querySelector(sel + ' .workbench-layer-name')?.textContent.trim() === name, row(created), renamed);

    await click(row(created) + ' [aria-label="锁定图层"]');
    assert.equal(await js(sel => document.querySelector(sel + ' [aria-label="显示图层"]').disabled, row(created)), true);
    assert.equal(await js(() => document.querySelector('[data-testid="layer-list-row-60000000-0000-4000-8000-000000000001"] [aria-label="锁定图层"]').disabled), true);

    await click(row(pandaLayerId) + ' > button.workbench-layer-name');
    await clickText('nav[aria-label="素材分类"] button', '动作');
    const preset = '[data-testid="preset-shake"]';
    await waitFor((selector) => {
      const button = document.querySelector(selector);
      if (!button) return false;
      button.scrollIntoView({ block: 'center', inline: 'nearest' });
      const bounds = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2));
    }, preset);
    await screenshot('action-list.png');
    await click(preset);
    await waitFor(() => document.querySelector('[data-testid="preset-shake"]').getAttribute('aria-pressed') === 'true');
    const applyPreset = '.action-preset-panel .workbench-asset-footer button:last-child';
    await waitFor((selector) => {
      const button = document.querySelector(selector);
      if (!button || button.disabled) return false;
      button.scrollIntoView({ block: 'nearest' });
      const bounds = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2));
    }, applyPreset);
    await delay(100);
    await click(applyPreset);
    await waitFor(() => Boolean(document.querySelector('.preset-parameter-form')));
    const beforeAction = Number((await editingState()).undo);
    await click('.preset-parameter-form button[type="submit"]');
    await waitFor(count => Number(document.querySelector('[data-testid="history-controls"]').dataset.undoCount) === count + 1, beforeAction);
    await clickText('nav[aria-label="素材分类"] button', '角色');
    console.log('R02 preview, asset placement, reorder, rename, lock, and preset application passed');

    const chooserCount = chooserCalls.length;
    await click(file);
    await clickText('[role="menuitem"]', '导入素材…');
    await waitFor(() => !document.querySelector('[role="menu"]'));
    assert.equal(chooserCalls.length, chooserCount + 1, 'File import uses the production native chooser');
    await clickText('nav[aria-label="素材分类"] button', '道具');
    await waitFor(() => [...document.querySelectorAll('.asset-card-name')].some(node => node.textContent.includes('R02 imported')));
    console.log('R02 native asset import returned a formal library item');
    await click(row(pandaLayerId) + ' [aria-label="隐藏图层"]');
    await waitFor(() => document.querySelector('[data-testid="quick-action-save"]').dataset.saveState === 'dirty');
    await click(file);
    await click('[data-testid="quick-action-close"]');
    await waitFor(() => document.querySelector('[data-testid="close-confirm-dialog"]'));
    await click('[data-testid="close-confirm-cancel"]');
    await click(row(pandaLayerId) + ' [aria-label="显示图层"]');
    await click('[data-testid="quick-action-save"]');
    await waitFor(() => document.querySelector('[data-testid="quick-action-save"]').dataset.saveState === 'saved');
    const persisted = JSON.parse(fs.readFileSync(path.join(projectRoot, 'project.json'), 'utf8'));
    assert.equal(persisted.shots[0].layers.find(layer => layer.id === created).locked, true);
    assert(persisted.assets.some(asset => asset.name.includes('R02 imported')));
    await click(file);
    await click('[data-testid="quick-action-export-settings"]');
    await waitFor(() => document.querySelector('[data-testid="export-options-dialog"]').open);
    await pressKey('Escape');
    await waitFor(() => !document.querySelector('[data-testid="export-options-dialog"]'));
    await click('[data-testid="quick-action-export"]');
    let exportStatus;
    for (let i = 0; i < 450; i++) {
      exportStatus = await js(() => document.querySelector('[data-testid="export-task-surface"]')?.dataset.taskStatus);
      if (['completed', 'failed', 'cancelled'].includes(exportStatus)) break;
      await delay();
    }
    assert.equal(exportStatus, 'completed', await js(() => document.querySelector('[data-testid="export-task-surface"]')?.innerText ?? 'No export task'));
    assert(fs.statSync(exportFile).size > 64, 'the production quick export writes the MP4');
    await screenshot('commands.png');
    win.setSize(930, 700);
    await delay(300);
    assert.equal(await js(() => {
      const bar = document.querySelector('[data-testid="workbench-command-bar"]');
      return bar.getBoundingClientRect().right >= bar.querySelector('[data-testid="quick-action-export"]').getBoundingClientRect().right;
    }), true, 'narrow workbench keeps export inside the command bar');
    assert(await js((sel, name) => {
      const node = document.querySelector(sel + ' .workbench-layer-name');
      const text = node.querySelector('span:last-child');
      return node.title.startsWith(name) && text.scrollWidth > text.clientWidth;
    }, row(created), renamed), 'long layer names truncate with the full name available');
    await screenshot('narrow.png');
    console.log('R02 Windows commands, library placement and import, reorder, history, visibility, lock, guarded close and persisted save passed');
    return;
  }
  if (phase === 'dialogue-drop') {
    const target = '[data-testid="timeline-subtitle-track"] [data-pending-drop-surface]';
    await click('[data-testid="right-activity-rail-subtitles"]');
    const source = '[data-testid="dialogue-untimed-select"]';
    const before = await editingState();
    const interval = () => js(id => {
      const clip = document.querySelector('[data-testid="dialogue-track"] [data-dialogue-id="' + id + '"]');
      return clip ? [Number(clip.dataset.startMs), Number(clip.dataset.endMs)] : null;
    }, pendingId);
    const dragState = () => js(() => document.querySelector('[data-testid="pending-dialogue-drag-ghost"]')?.dataset.dropState);
    const start = await pointInside(source);
    assert(await js(({ x, y }, selector) => Boolean(document.elementFromPoint(x, y)?.closest(selector)), start, source), 'the drag starts on the pending card');
    // Deliver a below-threshold press, then a release whose target is outside the tray.
    await js((selector, from, to) => {
      const pointer = { bubbles: true, pointerId: 77, pointerType: 'mouse', button: 0 };
      const card = document.querySelector(selector);
      card.dispatchEvent(new window.PointerEvent('pointerdown', {
        ...pointer, buttons: 1, clientX: from.x, clientY: from.y,
      }));
      card.dispatchEvent(new window.PointerEvent('pointermove', {
        ...pointer, buttons: 1, clientX: from.x - 1, clientY: from.y,
      }));
      const outside = document.elementFromPoint(to.x, to.y);
      if (outside.closest('[data-testid="dialogue-pending-tray-list"]')) throw new Error('Release target is still inside the pending tray');
      outside.dispatchEvent(new window.PointerEvent('pointerup', {
        ...pointer, clientX: to.x, clientY: to.y,
      }));
    }, source, start, { x: 20, y: start.y });
    assert.equal(await dragState(), undefined, 'leaving before the tray starts dragging keeps the gesture pending');
    assert.deepEqual(await editingState(), before, 'releasing outside the tray does not arrange the subtitle');
    await drag(start.x, start.y, start.x, start.y - 24, async () => {
      assert.equal(await dragState(), 'outside', 'a new native mouse drag starts after the early outside release');
    });
    assert.deepEqual(await editingState(), before);
    console.log('Below-threshold outside release clears the gesture and the next native drag can start');
    await waitFor(sel => document.querySelector(sel)?.getBoundingClientRect().width > 0, target);
    const end = await pointInside(target, 0.04);
    await drag(start.x, start.y, end.x, end.y, async () => {
      const feedback = await dragState();
      const hit = await js(({ x, y }) => ({
        element: document.elementFromPoint(x, y)?.outerHTML.slice(0, 250),
        message: document.querySelector('[data-testid="pending-dialogue-drop-status"]')?.textContent,
        pointer: document.querySelector('[data-testid="pending-dialogue-drag-ghost"]')?.getAttribute('style'),
        target: document.querySelector('[data-pending-drop-surface]')?.getBoundingClientRect().toJSON(),
      }), end);
      assert.equal(feedback, 'valid', 'pending card feedback at ' + JSON.stringify({ end, hit }));
      assert(await js(() => document.querySelector('[data-testid="pending-dialogue-drop-preview"]')?.getBoundingClientRect().height > 0));
    });
    const arranged = await interval();
    assert(arranged && arranged[1] > arranged[0], 'pending subtitle receives a real interval');
    const edited = await editingState();
    assert.equal(Number(edited.revision), Number(before.revision) + 1);
    assert.equal(Number(edited.undo), Number(before.undo) + 1);
    await click('[aria-label="撤销"]');
    assert.deepEqual(await interval(), [0, 0]);
    await click('[aria-label="重做"]');
    assert.deepEqual(await interval(), arranged);
    await click('[aria-label="撤销"]');
    const undone = await editingState();
    const attempt = async (endPoint, beforeRelease) => {
      const origin = await pointInside(source);
      await drag(origin.x, origin.y, endPoint.x, endPoint.y, beforeRelease);
      assert.deepEqual(await interval(), [0, 0]);
      assert.deepEqual(await editingState(), undone);
    };
    await attempt(await pointInside(target, 0.3), async () => assert.equal(await dragState(), 'invalid'));
    await attempt(await pointInside(target, 0.04), async () => {
      assert.equal(await dragState(), 'valid');
      await pressKey('Escape');
    });
    await attempt(await pointInside(target, 0.04), async () => {
      assert.equal(await dragState(), 'valid');
      await js(() => document.querySelector('[data-testid="dialogue-pending-tray-list"]').dispatchEvent(
        new window.PointerEvent('pointercancel', { bubbles: true, pointerId: 1, pointerType: 'mouse' }),
      ));
      assert.equal(await dragState(), undefined);
    });
    await click('[aria-label="折叠时间轴"]');
    await delay(300);
    await attempt(end, async () => assert.equal(await dragState(), 'outside'));
    await click('[aria-label="展开时间轴"]');
    await delay(300);
    await click(menu);
    await click(pref('timeline'));
    await waitFor(() => !document.querySelector('[role="menu"]'));
    await delay(250);
    await attempt(end, async () => assert.equal(await dragState(), 'outside'));
    await click(source);
    await waitFor(sel => document.querySelector(sel)?.getAttribute('aria-pressed') === 'true', source);
    assert.deepEqual(await editingState(), undone, 'a single click selects the subtitle without arranging it');
    console.log('desktop pending subtitle: selection, one edit, Undo/Redo, overlap, Escape, pointercancel, and unavailable targets passed');
    return;
  }
  if (phase === 'curve-visibility') {
    await click('[data-testid="layer-list-row-' + curveLayerId + '"] > button');
    const ruler = await timelineRulerPoint(0.09);
    await drag(ruler.x, ruler.y, ruler.x, ruler.y);
    await visibleTab('缓动曲线');
    const stageX = () => js(id => JSON.parse(document.querySelector('[data-testid="project-canvas-stage"]').dataset.evaluatedLayerJson).find(layer => layer.id === id).x, curveLayerId);
    const formal = await stageX();
    await js(() => {
      const field = document.querySelector('[data-testid="rich-easing-family"]');
      field.value = 'bounce';
      field.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => document.querySelector('[data-testid="rich-easing-section"]')?.dataset.richEasingDraft === 'active');
    assert.notEqual(await stageX(), formal, 'draft changes the rendered layer position');
    const unchangedLayoutState = await editingState();
    const draft = await stageX();
    await visibleTab('属性检查器');
    assert.equal(await stageX(), formal, 'inactive curve tab relinquishes the canvas');
    await visibleTab('缓动曲线');
    assert.equal(await stageX(), draft, 'the same draft resumes when its tab is shown');
    await click('[aria-label="折叠缓动曲线"]');
    assert.equal(await stageX(), formal);
    const scrub = await timelineRulerPoint(0.12);
    await drag(scrub.x, scrub.y, scrub.x, scrub.y);
    assert.notEqual(await shotClock(), unchangedLayoutState.time);
    const laterFormal = await stageX();
    assert.notEqual(laterFormal, formal, 'hidden draft no longer pins the formal playhead');
    await click('[aria-label="展开缓动曲线"]');
    assert.equal(await stageX(), draft);
    await visibleTab('属性检查器');
    const curveTab = await tab('缓动曲线');
    const inspector = await box('props');
    await dragDockTab(curveTab.x + curveTab.width / 3, curveTab.y + curveTab.height / 2, inspector.x + inspector.width / 2, inspector.bottom - 27);
    assert((await box('curve'))?.y > inspector.y + 35, 'curve tab docks independently');
    await visibleTab('缓动曲线');
    assert.equal(await stageX(), draft, 'dock move preserves the draft');
    await click(menu);
    await click(pref('curve'));
    assert.equal(await stageX(), laterFormal);
    await click(menu);
    await click(pref('curve'));
    assert.equal(await stageX(), draft);
    await click(menu);
    await click('[role="menuitem"]');
    await visibleTab('缓动曲线');
    assert.equal(await stageX(), draft, 'default-layout rebuild preserves the valid draft');
    assert.deepEqual({ ...(await editingState()), time: unchangedLayoutState.time }, unchangedLayoutState);
    await click('[data-testid="rich-easing-apply"]');
    const applied = await editingState();
    assert.equal(Number(applied.undo), Number(unchangedLayoutState.undo) + 1);
    assert.equal(Number(applied.revision), Number(unchangedLayoutState.revision) + 1);
    await click('[aria-label="撤销"]');
    await js(() => {
      const field = document.querySelector('[data-testid="rich-easing-family"]');
      field.value = 'back';
      field.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(() => document.querySelector('[data-testid="rich-easing-section"]')?.dataset.richEasingDraft === 'active');
    await visibleTab('属性检查器');
    await click('[data-testid="layer-list-row-' + curveLayerId + '"] [aria-label="锁定图层"]');
    await click('[aria-label="撤销"]');
    await visibleTab('缓动曲线');
    assert.equal(await stageX(), laterFormal, 'a hidden draft invalidated by a project revision cannot resume');
    console.log('curve draft pauses on tab switch, fold and close, resumes through reset, and only Apply commits');
    return;
  }


  if (phase === 'sync04-native') {
    const id = name => '[data-testid="' + name + '"]';
    const layerRow = layerId => id('layer-list-row-' + layerId) + ' > button';
    const nativeRow = name => id('fla-structure-inspector') + ' [role="treeitem"][aria-label="' + name + '"]';
    const stableMedia = nativeRow('stable-media.png');
    const exposureControls = id('fla-internal-exposure-controls');
    const state = async () => {
      const { revision, dirty, undo, redo } = await editingState();
      return { revision, dirty, undo, redo };
    };
    const transact = async action => {
      const before = await state();
      await action();
      const after = await state();
      const expected = Number(before.revision) + 1;
      if (Number(after.revision) !== expected) {
        const detail = await js(() => ({
          state: document.querySelector('[data-testid="fla-internal-timecode"]')?.textContent,
          key: document.querySelector('[data-testid="fla-internal-add-key"]')?.outerHTML,
          alerts: [...document.querySelectorAll('[role=alert], [data-testid="fla-internal-timeline-status"]')].map(node => node.textContent),
        }));
        assert.fail('Expected one revision from ' + before.revision + ' to ' + expected + ', got ' + after.revision + ': ' + JSON.stringify(detail));
      }
      assert.equal(Number(after.undo), Number(before.undo) + 1);
    };
    const activate = async selector => {
      assert(await js(sel => {
        const button = document.querySelector(sel);
        if (!button || button.disabled || !button.getClientRects().length) return false;
        button.click();
        return true;
      }, selector), 'Unavailable control: ' + selector);
    };
    const select = (selector, value) => js((sel, next) => {
      const el = document.querySelector(sel);
      el.value = next;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, selector, value);
    const editField = async (selector, value) => {
      const result = await js((sel, next) => {
        const input = document.querySelector(sel);
        if (!input?.form) return { missing: sel, selected: document.querySelector('[role=treeitem][aria-selected=true]')?.textContent };
        input.value = next;
        input.form.requestSubmit();
        return null;
      }, selector, value);
      assert.equal(result, null, JSON.stringify(result));
    };
    const exposure = () => js(sel => {
      const element = document.querySelector(sel);
      return element && [element.dataset.selectedExposureOrdinal, element.dataset.authoredFrameOrdinal];
    }, exposureControls);
    const selection = () => js(() => ({
      label: document.querySelector('[data-testid="fla-structure-inspector"] [role="treeitem"][aria-selected="true"]')?.getAttribute('aria-label'),
      time: document.querySelector('[data-testid="fla-internal-timecode"]')?.textContent,
      skew: document.querySelector('[data-testid="fla-child-transform"] [name="skew"]')?.value,
    }));
    const nonwriting = await state();
    await click(layerRow(syncGraphicLayerId));
    await visibleTab('属性检查器');
    await click(id('native-enter-shared-edit'));
    await select(id('fla-internal-exposure-frame'), '2');
    assert.deepEqual(await exposure(), ['2', '1'], 'held exposure resolves to its nonzero author frame');
    await click(stableMedia);
    await click(id('native-content-replace'));
    await click(id('native-content-picker-cancel'));
    assert.deepEqual(await state(), nonwriting);

    await click(id('native-content-replace'));
    assert.match(await js(sel => document.querySelector(sel)?.textContent, id('native-content-picker-target')), /作者帧 2/u);
    await click(id('native-source-frame-1'));
    await click(id('native-source-node') + '[title$="Panda happy"]');
    await transact(() => click(id('native-content-picker-confirm')));
    await click(id('native-content-add'));
    await click(id('native-source-frame-1'));
    await click(id('native-source-node') + '[title$="Panda happy"]');
    await transact(() => click(id('native-content-picker-confirm')));
    await click(id('fla-structure-inspector') + ' [role="treeitem"][aria-label="Panda happy"]');
    const selectedReplacement = await selection();
    assert(selectedReplacement.label, JSON.stringify(selectedReplacement));
    const skew = id('fla-child-transform') + ' input[name="skew"]';
    await transact(() => editField(skew, '18'));
    const scrub = id('fla-internal-time-scrubber');
    await click(scrub);
    await pressKey('Home');
    await pressKey('Right');
    await transact(() => activate(id('fla-internal-add-key')));
    const kept = await selection();
    assert(kept.label);
    assert.notEqual(kept.time, '00:00.000');
    assert.equal(kept.skew, '18');
    const beforePlayback = await state();
    const play = id('quick-action-play');
    await js((playSelector, timelineSelector, fieldSelector) => {
      const button = document.querySelector(playSelector);
      const observed = {};
      window.sync04Playback = observed;
      const observer = new window.MutationObserver(() => {
        const status = button.dataset.playbackStatus;
        const field = document.querySelector(fieldSelector);
        observed[status] = !document.querySelector(timelineSelector) && (!field || Boolean(field.closest('[inert]')));
        if (status === 'playing') observer.disconnect();
      });
      observer.observe(button, { attributes: true, attributeFilter: ['data-playback-status'] });
    }, play, exposureControls, skew);
    await click(play);
    await waitFor(sel => document.querySelector(sel)?.dataset.playbackStatus === 'playing', play);
    assert.deepEqual(await js(() => window.sync04Playback), { preparing: true, playing: true });
    assert.equal(await exposure(), null);
    assert.equal(await js(sel => {
      const input = document.querySelector(sel);
      if (!input) return true;
      input.focus();
      return Boolean(input.closest('[inert]')) && document.activeElement !== input;
    }, skew), true);
    await click(play);
    await waitFor(sel => document.querySelector(sel)?.dataset.playbackStatus === 'idle', play);
    await waitFor(sel => document.querySelector(sel), exposureControls);
    assert.deepEqual(await exposure(), ['2', '1']);
    assert.deepEqual(await selection(), kept);
    assert.deepEqual(await state(), beforePlayback);
    await transact(() => editField(skew, '26'));
    await click('[aria-label="撤销"]');
    assert.equal((await selection()).skew, '18');
    await click('[aria-label="重做"]');
    assert.equal((await selection()).skew, '26');

    await select(id('fla-internal-exposure-frame'), '0');
    await click(nativeRow('形状'));
    const shapeRegion = id('fla-shape-region-fill-color');
    if (!(await js(sel => Boolean(document.querySelector(sel)), shapeRegion))) {
      await click(nativeRow('形状') + ' [aria-label="展开形状"]');
      await click(id('fla-structure-inspector') + ' [role="treeitem"][aria-label^="区域"]');
    }
    await click(scrub);
    await pressKey('Home');
    await transact(() => click(id('fla-shape-tween-create')));
    await click(id('fla-shape-tween-hint-add'));
    await transact(() => click(id('fla-shape-tween-hint-confirm')));
    assert.match(await js(sel => document.querySelector(sel)?.textContent, id('fla-shape-tween-hint-count')), /1/u);

    const maskControl = id('layer-coverage-mask');
    await activate(maskControl + ' summary');
    await transact(() => activate(maskControl + ' button'));
    const pandaName = project.shots[0].layers.find(layer => layer.id === pandaLayerId).name;
    await transact(() => activate(maskControl + ' [aria-label="被遮罩图层 ' + pandaName + '"]'));
    const readMaskProjection = () => js(() => {
      const stage = document.querySelector('[data-testid="project-canvas-stage"]');
      return {
        at: Number(stage.dataset.currentTimeMs),
        targets: JSON.parse(stage.dataset.coverageMaskTargetJson),
        unresolved: JSON.parse(stage.dataset.coverageMaskUnresolvedLayerIds),
      };
    });
    const previewMask = await readMaskProjection();
    assert.deepEqual(previewMask.unresolved, []);
    assert.deepEqual(previewMask.targets, [{ targetLayerId: pandaLayerId, maskLayerId: syncGraphicLayerId }]);

    await click(id('quick-action-save'));
    await waitFor(() => document.querySelector('[data-testid="quick-action-save"]')?.dataset.saveState === 'saved');
    const savedProject = ProjectSchema.parse(JSON.parse(fs.readFileSync(path.join(projectRoot, 'project.json'), 'utf8')));
    const savedGraphic = savedProject.animations.find(animation => animation.id === syncGraphicId);
    const priorGraphic = project.animations.find(animation => animation.id === syncGraphicId);
    const replaced = savedGraphic.structure.frames[1].layers[0].nodes[0];
    assert.equal(replaced.id, 'stable-media');
    assert.equal(replaced.assetId, priorGraphic.structure.frames[1].layers[1].nodes[0].assetId);
    assert.equal(savedGraphic.structure.frames[1].layers[0].nodes.length, 3);
    assert.deepEqual(savedGraphic.structure.frames[1].layers[1], priorGraphic.structure.frames[1].layers[1]);
    assert.deepEqual(savedGraphic.structure.frames[0], priorGraphic.structure.frames[0]);
    assert.deepEqual(savedGraphic.structure.frames[2], priorGraphic.structure.frames[2]);
    assert.equal(savedGraphic.structure.shapeTweenTracks.length, 1);
    assert.equal(savedGraphic.structure.shapeTweenTracks[0].hints.length, 1);

    const savedShot = savedProject.shots[0];
    const formal = evaluateShotAtTime(savedShot, previewMask.at, savedProject);
    const model = buildEditorStageRenderModel(savedProject, savedShot, formal);
    const renderedClip = buildCoverageMaskClips(model, undefined).clips.get(pandaLayerId);
    assert.equal(renderedClip?.maskLayerId, syncGraphicLayerId);
    assert(renderedClip.paths.length > 0);
    const formalTarget = formal.layers.find(layer => layer.id === pandaLayerId);
    assert.deepEqual(formalTarget.coverageMask, { role: 'masked-target', maskLayerId: previewMask.targets[0].maskLayerId });
    const visualAt = timeMs => evaluateFlaGraphicVisual({
      definition: savedGraphic, frameOrdinal: 0, mode: 'definition', internalTimeMs: timeMs,
    });
    const shapeAt = timeMs => visualAt(timeMs)?.layers?.flatMap(layer => layer.nodes)
      .find(node => node.source.id === 'stable-shape-zero')?.vectorVisual;
    const tween = savedGraphic.structure.shapeTweenTracks[0];
    assert(shapeAt(tween.startTimeMs), 'the authored contour is in the formal projection');
    await click(id('workbench-file-menu'));
    await click(id('quick-action-close'));
    await waitFor(() => document.querySelector('[data-testid="open-project"]'));
    await click(id('open-project'));
    await waitFor(() => document.querySelector('[data-testid="workbench-dock"] .dv-tab'));
    await click(layerRow(syncGraphicLayerId));
    await visibleTab('属性检查器');
    await click(id('native-enter-shared-edit'));
    await select(id('fla-internal-exposure-frame'), '2');
    assert.deepEqual(await exposure(), ['2', '1']);
    await click(nativeRow(kept.label));
    await click(scrub);
    await pressKey('Home');
    await pressKey('Right');
    assert.equal((await selection()).skew, '26');
    assert.equal((await state()).undo, '0');
    console.log('SYNC-04 Native: real source replacement on held exposure, stable selection, skew, play/pause, Undo/Redo, tween contour hint, coverage projection, and save/reopen passed');
    return;
  }
  if (phase === 'sync03-lifecycle') {
    const id = name => '[data-testid="' + name + '"]';
    const value = selector => js(sel => document.querySelector(sel)?.value, selector);
    const write = (selector, text) => js((sel, next) => {
      const el = document.querySelector(sel);
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, next);
      el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
    }, selector, text);
    const state = async () => {
      const { revision, dirty, undo, redo } = await editingState();
      return { revision, dirty, undo, redo };
    };
    const original = await state();
    await visibleTab('属性检查器');
    await click(id('right-activity-rail-subtitles'));
    await click(id('dialogue-authoring-open') + ', ' + id('dialogue-pending-queue-create'));
    const single = id('dialogue-add-text');
    const batch = id('dialogue-batch-input');
    const audio = id('dialogue-batch-audio-1');
    const voice = project.assets.find(asset => asset.kind === 'audio').id;
    await write(single, '保留单条字幕');
    await click(id('dialogue-authoring-tab-batch'));
    await write(batch, 'Panda：保留批量配音');
    await write(audio, voice);
    const batchDraft = await value(batch);
    assert.equal(await value(audio), voice);
    await click(id('dialogue-authoring-tab-single'));

    await click('[aria-label="折叠属性检查器"]');
    await click(id('dialogue-clip'));
    await pressKey('Escape');
    await click('[aria-label="展开属性检查器"]');
    assert.equal(await value(single), '保留单条字幕');
    await click(id('dialogue-authoring-tab-batch'));
    assert.equal(await value(batch), batchDraft);
    assert.equal(await value(audio), voice);

    await click(menu);
    await click(pref('props'));
    assert.equal(await js(() => Boolean(document.querySelector('[data-workbench-panel="props"]')?.closest('[hidden]'))), true);
    await click(id('dialogue-clip'));
    await pressKey('Escape');
    await click(menu);
    await click(pref('props'));
    await visibleTab('属性检查器');
    assert.equal(await value(batch), batchDraft);
    assert.equal(await value(audio), voice);
    await click(id('right-activity-rail-tools'));
    await pressKey('Escape');
    await click(id('right-activity-rail-subtitles'));
    assert.equal(await value(batch), batchDraft);
    assert.equal(await value(audio), voice);
    await pressKey('Escape');
    assert.equal(await value(batch), undefined, 'Escape in the visible subtitle task discards it');
    assert.deepEqual(await state(), original);
    console.log('SYNC-03 subtitles: real Dockview fold, close, reopen, activity switch, audible binding, and active cancel passed');

    const scene = id('auto-scene-input');
    const confirm = id('auto-scene-confirm');
    const play = id('quick-action-play');
    const previewActive = active => waitFor(expected =>
      document.querySelector('[data-testid="project-canvas-stage"]')?.dataset.scenePreviewActive === expected,
    String(active));
    await click('.workbench-resource-views button[data-activity="shots"]');
    await click(id('resource-shot-auto-scene'));
    const script = '镜头：预览接缝\n背景：无\n出场：Panda';
    await write(scene, script);
    assert.equal(await value(scene), script);
    await click('[data-testid^="auto-scene-preview-"]');
    await previewActive(true);
    await click(menu);
    await click(pref('assets'));
    await previewActive(false);
    await click(menu);
    await click(pref('assets'));
    await previewActive(true);
    assert.equal(await value(scene), script);
    const nearStart = await timelineRulerPoint(0.02);
    await drag(nearStart.x, nearStart.y, nearStart.x, nearStart.y);
    await click(play);
    await waitFor(sel => document.querySelector(sel)?.dataset.playbackStatus === 'playing', play);
    await previewActive(false);
    assert.equal(await js(sel => document.querySelector(sel).disabled, confirm), true);
    await js(sel => document.querySelector(sel).dispatchEvent(new window.MouseEvent('click', { bubbles: true })), confirm);
    assert.deepEqual(await state(), original);
    await click(play);
    await waitFor(sel => document.querySelector(sel)?.dataset.playbackStatus === 'idle', play);
    await previewActive(true);
    assert.equal(await value(scene), script);
    await click(id('auto-scene-cancel'));
    await previewActive(false);
    assert.deepEqual(await state(), original);
    console.log('SYNC-03 auto scene: real resource close, resume, playback confirm guard, pause, and cancel passed');
    return;
  }
  if (phase === 'tools-visibility') {
    await click('[data-testid="layer-list-row-' + curveLayerId + '"] > button');
    await visibleTab('属性检查器');
    const overlay = async () => {
      const image = await js(() => Array.from(document.querySelectorAll('[data-testid="project-canvas-stage"] .konvajs-content canvas')).at(-1)?.toDataURL());
      return image && createHash('sha256').update(image).digest('hex');
    };
    const before = await editingState();
    const formal = await overlay();
    assert(formal, 'the formal stage has an overlay canvas');
    await click('[data-testid="right-activity-rail-tools"]');
    await click('[data-testid="project-tools-curve-motion"]');
    await waitFor(() => document.querySelector('[data-testid="curve-motion-submit"]:enabled'));
    const draft = await overlay();
    assert.notEqual(draft, formal, 'curve-motion draws into the overlay canvas');
    await click('[aria-label="折叠属性检查器"]');
    assert.equal(await overlay(), formal, 'folded tools relinquish the overlay canvas');
    await click('[aria-label="展开属性检查器"]');
    assert.equal(await overlay(), draft);
    await click('[data-testid="curve-motion-cancel"]');
    assert.equal(await overlay(), formal);
    assert.deepEqual(await editingState(), before);
    console.log('curve-motion overlay follows visibility and cancel without editing the project');
    return;
  }
  if (phase === 'modal-draft') {
    await click('[data-testid="layer-list-row-' + pandaLayerId + '"] [aria-label="隐藏图层"]');
    await click('[data-testid="layer-list-row-' + curveLayerId + '"] > button');
    await visibleTab('属性检查器');
    const previewPath = () => js(() => document.querySelector('[data-testid="curve-motion-preview"] path')?.getAttribute('d'));
    const before = await editingState();
    assert.equal(before.dirty, 'dirty', 'there is an unsaved edit for the close confirmation');
    await click('[data-testid="right-activity-rail-tools"]');
    await click('[data-testid="project-tools-curve-motion"]');
    await waitFor(() => document.querySelector('[data-testid="curve-motion-submit"]:enabled'));
    const p1x = '[data-testid="curve-motion-p1-x"]';
    const initialPreview = await previewPath();
    const original = await js(selector => document.querySelector(selector).value, p1x);
    await js(selector => {
      const field = document.querySelector(selector);
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, String(Number(field.value) + 17));
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }, p1x);
    const edited = await js(selector => document.querySelector(selector).value, p1x);
    assert.notEqual(edited, original);
    const editedPreview = await previewPath();
    assert(editedPreview && editedPreview !== initialPreview, 'the valid draft changes the rendered curve');
    await click('[data-testid="workbench-file-menu"]');
    await clickText('[role="menuitem"]', '新建项目…');
    await waitFor(() => document.querySelector('[data-testid="new-project-dialog"]'));
    await pressKey('Escape');
    assert.equal(await js(() => Boolean(document.querySelector('[data-testid="new-project-dialog"]'))), false);
    assert.equal(await js(selector => document.querySelector(selector)?.value, p1x), edited,
      'Escape dismisses the new project dialog and keeps the curve-motion draft');
    assert.equal(await previewPath(), editedPreview);
    assert.deepEqual(await editingState(), before);
    const fileMenu = '[data-testid="workbench-file-menu"]';
    assert(await js(selector => document.activeElement?.matches(selector), fileMenu), 'new-project cancel returns focus to File');
    await click(fileMenu);
    await click('[data-testid="quick-action-close"]');
    await waitFor(() => document.querySelector('[data-testid="close-confirm-dialog"]'));
    assert(await js(() => document.querySelector('[data-testid="editor-body"]').inert), 'dirty-close confirmation excludes the workbench from keyboard focus');
    await pressKey('Escape');
    assert.equal(await js(() => Boolean(document.querySelector('[data-testid="close-confirm-dialog"]'))), false);
    assert.equal(await js(selector => document.querySelector(selector)?.value, p1x), edited);
    assert.equal(await previewPath(), editedPreview);
    assert.deepEqual(await editingState(), before);
    assert(await js(selector => document.activeElement?.matches(selector), fileMenu), 'close-confirm cancel returns focus to File');
    await pressKey('Escape');
    assert.equal(await js(() => document.querySelector('[data-testid="right-workspace"]').dataset.activeActivity), 'none');
    assert.equal(await js(() => document.activeElement?.dataset.testid), 'right-activity-rail-tools');
    await click('[data-testid="right-activity-rail-subtitles"]');
    await click('[data-testid="dialogue-authoring-open"], [data-testid="dialogue-pending-queue-create"]');
    const subtitle = 'R06 subtitle draft';
    await click('[data-testid="dialogue-add-text"]');
    await win.webContents.insertText(subtitle);
    await click(fileMenu);
    await clickText('[role="menuitem"]', '新建项目…');
    await waitFor(() => document.querySelector('[data-testid="new-project-dialog"]'));
    await pressKey('Escape');
    assert.equal(await js(() => document.querySelector('[data-testid="dialogue-add-text"]')?.value), subtitle);
    assert.deepEqual(await editingState(), before);
    console.log('modal Escape preserves curve motion, its preview, and a subtitle draft; plain Escape closes the tools');
    return;
  }
  if (phase === 'inspector-focus') {
    await click('[data-testid="right-activity-rail-subtitles"]');
    assert(await js(() => Boolean(document.querySelector('[data-testid="right-inspector"]').closest('[inert]'))), 'covered inspector is inert');
    for (let i = 0; i < 8; i++) {
      await pressKey('Tab');
      assert.equal(await js(() => Boolean(document.activeElement?.closest('[data-testid="right-inspector"]'))), false);
    }
    await click('[data-testid="right-activity-rail-tools"]');
    assert(await js(() => Boolean(document.querySelector('[data-testid="right-inspector"]').closest('[inert]'))), 'tools also cover the inspector');
    await click('[data-testid="parent-chain-toggle"]');
    await click('[data-testid="parent-chain-node-' + pandaLayerId + '"]');
    await waitFor(() => document.activeElement?.getAttribute('aria-label') === '父级图层');
    assert.equal(await js(() => document.querySelector('[data-testid="right-workspace"]').dataset.activeActivity), 'none');
    assert.equal(await js(() => document.activeElement.closest('[data-testid="right-inspector"]').dataset.selectedLayerId), pandaLayerId);
    assert.equal(await js(() => Boolean(document.activeElement.closest('[inert]'))), false);
    const beforeBinding = await editingState();
    await js(() => {
      const select = document.activeElement;
      select.value = Array.from(select.options).find(option => option.value && !option.disabled).value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await waitFor(count => Number(document.querySelector('[data-testid="history-controls"]').dataset.undoCount) === count, Number(beforeBinding.undo) + 1);
    await click('[aria-label="撤销"]');
    await click('[data-testid="right-activity-rail-subtitles"]');
    await pressKey('Escape');
    assert.equal(await js(() => document.activeElement.dataset.testid), 'right-activity-rail-subtitles');
    console.log('covered inspector is excluded from Tab and parent-chain jump closes the activity and focuses the selected layer');
    return;
  }
  if (phase === 'restore') {
    const layout = await saved();
    assert(layout?.panels?.timeline?.params?.folded, 'timeline preference written');
    assert(!(await box('props')), 'closed property panel restored on restart');
    assert((await box('timeline')).height < 55, 'folded timeline restored on restart');
    await click(menu);
    await click('[role="menuitem"]');
    assert.equal((await js(() => document.querySelectorAll('.dv-tab').length)), 6, 'reset restores six panels');
    await screenshot('restored-default.png');
    await js(pref => localStorage.setItem(pref, '{bad'), key);
    console.log('restart restoration, reset, corrupted preference seed passed');
    return;
  }
  assert.equal(panels.length, 6);
  const boxes = {};
  for (const id of ['assets', 'layers', 'stage', 'props', 'timeline']) boxes[id] = await box(id);
  console.log('boxes:', JSON.stringify(boxes));
  assert(boxes.stage.height > 240 && boxes.assets.height > 120 && boxes.timeline.height > 130);
  assert.equal(boxes.timeline.width, boxes.assets.width + boxes.stage.width + boxes.props.width);
  assert.equal(await js(() => document.querySelectorAll('[data-testid="shot-layer-list-panel"]').length), 1);
  assert.equal(await js(() => document.querySelectorAll('[data-testid="right-inspector"]').length), 1);
  assert(await js(() => {
    const asset = document.querySelector('[data-testid="asset-browser-view"]');
    return !!asset && asset.getBoundingClientRect().top < document.querySelector('[data-workbench-panel="assets"]').getBoundingClientRect().bottom;
  }), 'asset list is in the visible resource panel');
  if (phase === 'corrupt') {
    await screenshot('corrupt-fallback.png');
    console.log('corrupt preference fallback passed');
    return;
  }
  if (phase === 'fla-entry') {
    const before = await editingState();
    await click('[data-testid="resource-activity-tabs"] button[data-activity="characters"]');
    await click('[data-testid="resource-primary-action"]');
    await click('[data-testid="character-create-fla-import"]');
    for (let i = 0; i < 65 && !chooserCalls.some(call => call.filters?.some(filter => filter.extensions.includes('fla'))); i++) await delay();
    assert(chooserCalls.some(call => call.filters?.some(filter => filter.extensions.includes('fla'))));
    assert.deepEqual(await editingState(), before);
    console.log('character FLA entry reaches the real native chooser through preload and cancel preserves the project');
    return;
  }
  if (phase === 'assembly') {
    await click('[data-testid="resource-activity-tabs"] button[data-activity="characters"]');
    await click('[data-testid="resource-primary-action"]');
    await click('[data-testid="character-create-mode-switch"] input[value="composite"]');
    const input = '[data-testid="character-create-name"]';
    await waitFor(sel => document.querySelector(sel), input);
    await js(sel => {
      const input = document.querySelector(sel);
      input.focus();
      input.select();
    }, input);
    await win.webContents.insertText('R01 draft');
    await waitFor(sel => document.querySelector(sel)?.value === 'R01 draft', input);
    for (const [picker, asset] of [['body', '003'], ['face', '004']]) {
      const pickerId = `character-create-${picker}-picker`;
      await click(`[data-testid="${pickerId}-selected"]`);
      await click(`[data-testid="${pickerId}-candidates"] [data-asset-id="10000000-0000-4000-8000-000000000${asset}"]`);
    }
    await waitFor(() => document.querySelector('.editor-shell').dataset.characterAssemblyActive === 'true');
    await click(menu);
    assert.equal(await js(sel => document.querySelector(sel)?.hasAttribute('data-disabled'), pref('assets')), true);
    assert.equal(await js(sel => document.querySelector(sel)?.hasAttribute('data-disabled'), pref('stage')), true);
    await click('[role="menuitem"]');
    assert.equal(await js(sel => document.querySelector(sel)?.value, input), 'R01 draft');
    assert.equal(await js(() => document.querySelector('.editor-shell').dataset.characterAssemblyActive), 'true');
    await screenshot('assembly-draft.png');
    console.log('active composite creation draft survives reset and its required panels stay available');
    return;
  }
  if (phase === 'storage-unavailable') {
    await click('[aria-label="折叠时间轴"]');
    assert((await box('timeline')).height < 55);
    await click(menu);
    await click('[role="menuitem"]');
    assert((await box('timeline')).height > 100);
    assert.equal(await js(() => localStorage.getItem('panda-r01-sentinel')), 'preserved');
    console.log('read/write failure, preserved unrelated preference and functional workbench passed');
    return;
  }
  await click('[data-testid="timeline-ruler"]');
  const time = await shotClock();
  assert(Number(time) > 0, 'scrub seeks a nonzero frame');
  await click('[data-testid="layer-list-row-60000000-0000-4000-8000-000000000001"] > button');
  await visibleTab('缓动曲线');
  await waitFor(() => document.querySelector('.animation-curve-panel')?.getBoundingClientRect().height);
  await visibleTab('属性检查器');
  await click('[data-testid="layer-list-row-60000000-0000-4000-8000-000000000002"] > button');
  await waitFor(() => document.querySelector('[data-testid="right-inspector"]')?.dataset.selectedLayerId);
  const cleanState = await editingState();
  assert.equal(cleanState.dirty, 'saved');
  await click('[data-testid="layer-list-row-60000000-0000-4000-8000-000000000002"] [aria-label="锁定图层"]');
  assert.equal(await js(() => document.querySelectorAll('[data-testid="shot-layer-list-panel"]').length), 1);
  await waitFor(() => document.querySelector('[data-testid="history-controls"]')?.dataset.undoCount === '1');
  const edited = await editingState();
  assert.equal(edited.dirty, 'dirty');
  assert.equal(Number(edited.revision), Number(cleanState.revision) + 1);
  assert.equal(edited.selection, cleanState.selection);
  await js(() => { window.r01Canvas = document.querySelector('.konvajs-content'); });
  await waitFor(() => !document.querySelector('[data-testid="canvas-background-warning"]'));
  await screenshot('default.png');
  await drag(boxes.timeline.x + 500, boxes.timeline.y, boxes.timeline.x + 500, boxes.timeline.y - 65);
  assert((await box('timeline')).height > boxes.timeline.height + 50, 'timeline sash changes real geometry');
  assert.deepEqual(await editingState(), edited);
  const curve = await tab('缓动曲线');
  const props = await box('props');
  await dragDockTab(curve.x + curve.width / 3, curve.y + curve.height / 2, props.x + props.width / 2, props.bottom - 27);
  assert((await box('curve'))?.y > props.y + 35, 'curve can be docked in a separate group');
  assert.deepEqual(await editingState(), edited);
  const curveDocked = await tab('缓动曲线');
  const propsTab = await tab('属性检查器');
  await dragDockTab(curveDocked.x + curveDocked.width / 3, curveDocked.y + curveDocked.height / 2,
    propsTab.x + 15, propsTab.y + propsTab.height / 2);
  assert(await js(() => [...document.querySelectorAll('.dv-groupview')].some(group => {
    const names = [...group.querySelectorAll('.dv-tab')].map(node => node.textContent.trim());
    return names.includes('属性检查器') && names.includes('缓动曲线');
  })), 'curve can rejoin inspector tabs');
  assert.deepEqual(await editingState(), edited);
  await click('[aria-label="折叠时间轴"]');
  assert((await box('timeline')).height < boxes.timeline.height - 60, 'fold gives space to upper panels');
  assert.equal(await shotClock(), time);
  await click('[aria-label="展开时间轴"]');
  assert((await box('timeline')).height > 100);
  await click(menu);
  await click(pref('stage'));
  assert.equal(await box('stage'), null);
  await click(menu);
  await click(pref('stage'));
  assert((await box('stage')).height > 100);
  assert(await js(() => window.r01Canvas === document.querySelector('.konvajs-content')));
  await click(menu);
  await click('[role="menuitem"]');
  assert(await js(() => window.r01Canvas === document.querySelector('.konvajs-content')));
  assert.equal(await shotClock(), time);
  assert.deepEqual(await editingState(), edited, 'layout operations retain edit and history');
  await click('[data-testid="workbench-file-menu"]');
  await click('[data-testid="quick-action-close"]');
  await waitFor(() => document.querySelector('[data-testid="close-confirm-dialog"]'));
  await click('[data-testid="close-confirm-cancel"]');
  assert.deepEqual(await editingState(), edited, 'project close cancellation retains the edit');
  await click('[aria-label="撤销"]');
  const undone = await editingState();
  assert.equal(undone.undo, '0');
  assert.equal(undone.redo, '1');
  assert.equal(undone.selection, cleanState.selection);
  await click('[aria-label="折叠时间轴"]');
  await click(menu);
  await click(pref('props'));
  await waitFor(prefKey => {
    const layout = JSON.parse(localStorage.getItem(prefKey));
    return !!layout?.panels?.timeline?.params?.folded && !layout?.panels?.props;
  }, key);
  assert.equal(fs.readFileSync(path.join(projectRoot, 'project.json'), 'utf8'), JSON.stringify(project), 'renderer layout does not write project JSON');
  await screenshot('custom.png');
  console.log('real panels and curves, sash resize, split/group, fold/reopen/reset, unchanged editing state, and undo passed');
}

run().then(() => app.exit(0)).catch(async error => {
  console.error(error);
  if (sync06 && win && !win.isDestroyed()) {
    await screenshot('sync06-failure.png').catch(() => {});
    console.error('SYNC-06 failure context:', await js(() => document.body.innerText.slice(-3500)).catch(() => null));
  }
  if (phase.startsWith('sync05-') && win && !win.isDestroyed()) {
    console.error('SYNC-05 failure context:', await js(() => ({
      buttons: [...document.querySelectorAll('[data-testid="character-bone"] button')].map(button => [button.textContent, button.disabled]),
      body: document.body.innerText.slice(-2500),
      stage: document.querySelector('[data-testid="project-canvas-stage"]')?.dataset,
      layout: localStorage.getItem('panda-stage:editor-workbench:v1'),
    })).catch(() => null));
  }
  app.exit(1);
});
