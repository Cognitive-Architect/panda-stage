// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { createRoot } from 'react-dom/client';
import { act, createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CharacterBitmapSkinService,
  extractForegroundMask,
  generateBitmapSkinMesh,
  PROJECT_SCHEMA_VERSION,
  ProjectSchema,
  type AdaptivePartsCharacter,
  type CharacterBone,
  type Project,
} from '../../src/domain';
import { encodeRgbaToPngBuffer } from '../../src/main/services/autorig/RgbaImageCodec';
import type { AutoRigDraftSummary } from '../../src/shared/ipc/invoke/autorig';
import { CharacterAutoRigControl } from '../../src/renderer/features/properties/CharacterAutoRigControl';
import { runDesktopAutoRigCommand } from '../../src/renderer/shell/desktopAutomationAutoRig';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';

function buildSkinnedGuiProject(): Project {
  const now = '2026-12-15T00:00:00.000Z';
  const styleId = '10000000-0000-4000-8000-000000000001';
  const shotId = '10000000-0000-4000-8000-000000000002';
  const layerId = '10000000-0000-4000-8000-000000000003';
  const assetId = '10000000-0000-4000-8000-000000000010';
  const charId = '10000000-0000-4000-8000-000000000020';
  const voiceId = '10000000-0000-4000-8000-000000000030';
  const partId = '10000000-0000-4000-8000-000000000040';
  const bone1 = '10000000-0000-4000-8000-00000000b001';
  const bone2 = '10000000-0000-4000-8000-00000000b002';

  const w = 120;
  const h = 160;
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 20; y < 140; y += 1) {
    for (let x = 30; x < 90; x += 1) {
      const i = (y * w + x) * 4;
      data[i] = 80; data[i + 1] = 140; data[i + 2] = 220; data[i + 3] = 255;
    }
  }
  const { mask } = extractForegroundMask({ width: w, height: h, data });
  const bones: CharacterBone[] = [
    { id: bone1, name: '骨盆', semanticSlot: 'hips', parentBoneId: null, restLocal: { x: 0, y: 20, rotationDeg: -90 }, length: 45, inheritRotation: true },
    { id: bone2, name: '躯干', semanticSlot: 'torso', parentBoneId: bone1, restLocal: { x: 45, y: 0, rotationDeg: 0 }, length: 45, inheritRotation: true },
  ];
  const restTransform = { a: 1, b: 0, c: 0, d: 1, tx: -w / 2, ty: -h / 2 };
  const skin = generateBitmapSkinMesh(mask, w, h, bones, {
    partId,
    imageToCharacter: restTransform,
    gridSpacingPx: 24,
  });

  const base = ProjectSchema.parse({
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: randomUUID(),
    name: 'R019 GUI Test',
    width: 1920,
    height: 1080,
    fps: 24,
    assets: [
      {
        id: assetId,
        kind: 'image',
        name: 'hero.png',
        relativePath: 'assets/hero.png',
        mimeType: 'image/png',
        width: w,
        height: h,
        usage: 'character',
        keywords: [],
        sha256: 'a'.repeat(64),
      },
    ],
    animations: [],
    characters: [
      {
        id: charId,
        name: 'GUI Skinned Hero',
        mode: 'adaptive-parts',
        defaultVoiceProfileId: voiceId,
        defaultScale: 1,
        defaultFlipX: false,
        sourceRootTransform: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
        parts: [
          {
            partId,
            displayName: 'Body',
            assetId,
            imageMapping: { sourceWidth: w, sourceHeight: h, crop: { x: 0, y: 0, width: w, height: h }, exportScale: 1 },
            source: { kind: 'manual', sourceId: 'manual:body' },
            restTransform,
            visible: true,
            drawOrder: 0,
          },
        ],
        bones,
        bindPose: {
          [bone1]: { x: 0, y: 20, rotationDeg: -90 },
          [bone2]: { x: 45, y: 0, rotationDeg: 0 },
        },
      },
    ],
    voiceProfiles: [{ id: voiceId, name: 'Voice', characterId: charId, locale: 'zh-CN', rate: 1, pitch: 0 }],
    subtitleStyles: [
      {
        id: styleId,
        name: 'Default',
        fontFamily: 'Microsoft YaHei',
        fontSize: 44,
        textColor: '#ffffff',
        backgroundColor: '#00000000',
        position: 'bottom',
        align: 'center',
        maxWidth: 1600,
      },
    ],
    shots: [
      {
        id: shotId,
        name: 'Shot 1',
        durationMs: 2000,
        defaultSubtitleStyleId: styleId,
        backgroundLayerId: null,
        layers: [
          {
            id: layerId,
            name: 'Hero Layer',
            source: { kind: 'character', characterId: charId },
            anchor: 'center',
            x: 960,
            y: 540,
            scaleX: 1,
            scaleY: 1,
            flipX: false,
            rotationDeg: 0,
            opacity: 1,
            visible: true,
            zIndex: 0,
            locked: false,
          },
        ],
        audioClips: [],
        dialogues: [],
        timelineEvents: [],
      },
    ],
    createdAt: now,
    updatedAt: now,
  });

  return new CharacterBitmapSkinService().attachSkin(base, charId, skin);
}

describe('R019: CharacterAutoRigControl direct interactive canvas editing & single-gesture history', () => {
  it.each(['reopen', 'session', 'expired'] as const)('rejects queued auto-rig edits after %s without history', async reason => {
    const project = buildSkinnedGuiProject();
    const actor = project.characters[0] as AdaptivePartsCharacter;
    editorProjectStore.open('/tmp/original', project);
    const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const command = { name: 'character.autorig.edit' as const, session, expectedRevision: editorProjectStore.getSnapshot()!.revision,
      operation: { kind: 'part-role' as const, characterId: actor.id, partId: actor.parts[0]!.partId, role: 'hand.R' as const } };
    if (reason === 'reopen') editorProjectStore.open('/tmp/copy', structuredClone(project));
    const result = await runDesktopAutoRigCommand(command, {
      sessionId: reason === 'session' ? randomUUID() : session.sessionId,
      deadlineMs: reason === 'expired' ? Date.now() : Date.now() + 5000,
    }, () => true);
    expect(result).toMatchObject({ ok: false, code: reason === 'expired' ? 'TIMEOUT' : 'STALE_SESSION' });
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    expect(editorProjectStore.getSnapshot()!.project.characters[0]).toEqual(actor);
  });

  it.each(['paused', 'expired', 'switched'])('discards a mesh when automation is %s while computing', async reason => {
    const project = buildSkinnedGuiProject();
    const actor = project.characters[0] as AdaptivePartsCharacter;
    const skin = { ...actor.bitmapSkins![0]!, id: randomUUID() };
    editorProjectStore.open('/tmp/mesh', project);
    const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const request = { sessionId: session.sessionId, deadlineMs: Date.now() + 5000 };
    let enabled = true;
    const saved = window.pandaStage;
    const cancelled: string[] = [];
    const generateBitmapSkin = async () => {
      if (reason === 'paused') enabled = false;
      else if (reason === 'switched') editorProjectStore.open('/tmp/new', structuredClone(project));
      else request.deadlineMs = Date.now();
      return { project, skin, partId: skin.partId, skinId: skin.id, sourceAssetId: actor.parts[0]!.assetId,
        vertexCount: skin.vertices.length, triangleCount: skin.triangles.length };
    };
    const cancelJob = async ({ jobId }: { jobId: string }) => {
      cancelled.push(jobId);
      return { cancelled: true, status: 'cancelled' };
    };
    Object.assign(window, { pandaStage: { autorig: { generateBitmapSkin, cancelJob } } });
    try {
      const result = await runDesktopAutoRigCommand({ name: 'character.skin.mesh.generate', session,
        characterId: actor.id, expectedRevision: editorProjectStore.getSnapshot()!.revision }, request, () => enabled);
      expect(result).toMatchObject({ ok: false, code: reason === 'expired' ? 'TIMEOUT' :
        reason === 'switched' ? 'STALE_SESSION' : 'UNAVAILABLE' });
      if (reason === 'switched') expect(cancelled).toHaveLength(1);
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    } finally {
      Object.assign(window, { pandaStage: saved });
    }
  });

  let container: HTMLDivElement | null = null;
  let root: ReturnType<typeof createRoot> | null = null;

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
    editorProjectStore.clear();
  });

  it.each(['cancel', 'switch'])('stops mesh generation on %s, ignores late replies and allows retry', async action => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const project = buildSkinnedGuiProject();
    const actor = project.characters[0] as AdaptivePartsCharacter;
    const skin = { ...actor.bitmapSkins![0]!, id: randomUUID() };
    const saved = window.pandaStage;
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const jobs: string[] = [], cancelled: string[] = [];
    const generateBitmapSkin = async ({ jobId }: { jobId: string }) => {
      jobs.push(jobId);
      await pending;
      return { project, skin, partId: skin.partId, skinId: skin.id, sourceAssetId: actor.parts[0]!.assetId,
        vertexCount: skin.vertices.length, triangleCount: skin.triangles.length };
    };
    const cancelJob = async ({ jobId }: { jobId: string }) => {
      cancelled.push(jobId);
      return { cancelled: true, status: 'cancelled' };
    };
    Object.assign(window, { pandaStage: { autorig: { generateBitmapSkin, cancelJob } } });
    try {
      editorProjectStore.open('/tmp/mesh', project);
      const snapshot = editorProjectStore.getSnapshot()!;
      const shot = snapshot.project.shots[0]!, layer = shot.layers[0]!;
      container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
      act(() => root!.render(createElement(CharacterAutoRigControl, { snapshot, shot, layer })));
      const button = (label: string) => [...container!.querySelectorAll('button')].find(el => el.textContent?.includes(label))!;
      act(() => button('重建蒙皮网格').click());
      if (action === 'switch') act(() => { editorProjectStore.open('/tmp/copy', structuredClone(project)); });
      else act(() => button('取消生成').click());
      expect(jobs[0]).toBeTruthy();
      expect(cancelled).toEqual([jobs[0]]);
      await act(async () => finish());
      expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
      if (action === 'cancel') {
        await act(async () => button('重建蒙皮网格').click());
        expect(jobs[1]).not.toBe(jobs[0]);
        expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
      }
    } finally {
      Object.assign(window, { pandaStage: saved });
    }
  });

  it('corrects an existing Part role without changing its rig or source, with one Undo and Agent parity', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    editorProjectStore.open('/tmp/r019-role-test', buildSkinnedGuiProject());
    const snapshot = editorProjectStore.getSnapshot()!;
    const shot = snapshot.project.shots[0]!, layer = shot.layers[0]!;
    const actor = snapshot.project.characters[0] as AdaptivePartsCharacter;
    const part = actor.parts[0]!;
    container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
    act(() => root!.render(createElement(CharacterAutoRigControl, { snapshot, shot, layer })));
    const select = container.querySelector<HTMLSelectElement>('[aria-label="更正拆件用途"]')!;
    expect(select).toBeTruthy();
    act(() => { select.value = 'hand.L'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    const changed = editorProjectStore.getSnapshot()!.project.characters[0] as AdaptivePartsCharacter;
    expect(changed.semanticSlotRoles).toEqual({ [part.partId]: 'hand.L' });
    expect(changed.parts).toEqual(actor.parts); expect(changed.bones).toEqual(actor.bones); expect(changed.bitmapSkins).toEqual(actor.bitmapSkins);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    const session = { sessionId: randomUUID(), projectId: snapshot.project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const command = { name: 'character.autorig.edit' as const, session, expectedRevision: editorProjectStore.getSnapshot()!.revision,
      operation: { kind: 'part-role' as const, characterId: actor.id, partId: part.partId, role: 'hand.R' as const } };
    const request = { sessionId: session.sessionId, deadlineMs: Date.now() + 5000 };
    expect(await runDesktopAutoRigCommand(command, request, () => true)).toMatchObject({ ok: true });
    expect((editorProjectStore.getSnapshot()!.project.characters[0] as AdaptivePartsCharacter).semanticSlotRoles).toEqual({ [part.partId]: 'hand.R' });
    expect(await runDesktopAutoRigCommand(command, request, () => true)).toMatchObject({ ok: false, code: 'REVISION_CONFLICT' });
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.characters[0]).toEqual(actor);
  });

  it('shows the retained-motion hypothesis in the existing role editor and exposes the same read-only Agent plan', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const base = buildSkinnedGuiProject();
    const owner = base.characters[0] as AdaptivePartsCharacter;
    const assetTemplate = base.assets[0];
    if (assetTemplate?.kind !== 'image') throw Error('Expected image template');
    const identity = { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 };
    const assets: Project['assets'] = [];
    const voices: Project['voiceProfiles'] = [];
    const characters = [0,1,2].map(frame => {
      const id = frame === 2 ? owner.id : randomUUID();
      const voiceId = randomUUID();
      voices.push({ ...base.voiceProfiles[0]!, id: voiceId, characterId: id });
      const positions = [
        { x: 26 + frame, y: 18, width: 11, height: 20 },
        { x: 18 + frame, y: 22, width: 8, height: 5 },
        { x: 36 + 7 * frame, y: 22, width: 8, height: 5 },
        { x: 44 + 7 * frame, y: 22, width: 4, height: 4 },
      ];
      const parts = positions.map((bounds, index) => {
        const assetId = randomUUID();
        const digest = String(frame * 4 + index + 1).padStart(64, '0');
        assets.push({ ...assetTemplate, id: assetId, relativePath: `assets/${assetId}.png`, sha256: digest, width: 64, height: 48 });
        return {
          partId: randomUUID(), assetId, displayName: ['躯干','前臂','前臂','左手'][index],
          imageMapping: { sourceWidth: 64, sourceHeight: 48, crop: { x:0, y:0, width:64, height:48 }, exportScale:1 },
          source: { kind:'source-instance', sourceId:`fla:${'a'.repeat(64)}:occ-${String(frame * 10 + index).padStart(24,'0')}`,
            sourcePoseFrame:frame, effectiveFrame:frame, semanticReuseKey:String(index + 1).repeat(64),
            semanticBounds:{ ...bounds, imageSha256:digest } },
          restTransform:identity, sourceRestTransform:identity, visible:true, drawOrder:index,
        };
      });
      return { ...owner, id, name: 'Source Pose ' + frame, defaultVoiceProfileId:voiceId, parts, bones:undefined, bindPose:undefined, bitmapSkins:undefined,
        semanticSlotRoles:{ [parts[0]!.partId]:'torso', [parts[1]!.partId]:'lowerArm.L', [parts[2]!.partId]:'lowerArm.R' } };
    });
    const project = ProjectSchema.parse({ ...base, assets, characters, voiceProfiles:voices });
    editorProjectStore.open('/tmp/r019-motion-role-test', project);
    const snapshot = editorProjectStore.getSnapshot()!, shot = snapshot.project.shots[0]!, layer = shot.layers[0]!;
    const actor = snapshot.project.characters[2] as AdaptivePartsCharacter;
    const target = actor.parts[3]!;
    container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
    act(() => root!.render(createElement(CharacterAutoRigControl, { snapshot, shot, layer })));
    const select = container.querySelector<HTMLSelectElement>('[aria-label="选择待更正部件"]')!;
    act(() => { select.value = target.partId; select.dispatchEvent(new Event('change', { bubbles:true })); });
    const evidence = container.querySelector('[aria-label="原画运动用途线索"]')!;
    expect(evidence.textContent).toContain('原画格 1、2、3');
    expect(evidence.textContent).toContain('右手候选');
    expect(evidence.textContent).toContain('仍需人工区分');
    expect(editorProjectStore.getSnapshot()!.project).toEqual(project);
    const session = { sessionId: randomUUID(), projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId()! };
    const plan = await runDesktopAutoRigCommand({ name:'character.autorig.prepare', session,
      operation:{ kind:'parts', characterId:actor.id } }, { sessionId: session.sessionId, deadlineMs: Date.now() + 5000 }, () => true);
    expect(plan).toMatchObject({ ok:true, data:{ plan:{ parts:expect.arrayContaining([expect.objectContaining({ partId:target.partId, slot:'hand.L',
      motionEvidence:expect.objectContaining({ candidateSlot:'hand.R', sourceFrames:[0,1,2] }) })]) } } });
    expect(editorProjectStore.getSnapshot()!.project).toEqual(project);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(0);
    const role = container.querySelector<HTMLSelectElement>('[aria-label="更正拆件用途"]')!;
    act(() => { role.value = 'hand.R'; role.dispatchEvent(new Event('change', { bubbles:true })); });
    const corrected = editorProjectStore.getSnapshot()!.project.characters[2] as AdaptivePartsCharacter;
    expect(corrected.semanticSlotRoles?.[target.partId]).toBe('hand.R');
    expect(corrected.parts).toEqual(actor.parts);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.characters[2]).toEqual(actor);
  });

  it('renders selectable bone/brush/topology tools (no arrow-nudge buttons) and commits a multi-point brush stroke in ONE Undo entry', () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const project = buildSkinnedGuiProject();
    editorProjectStore.open('/tmp/r019-gui-project', project);
    const snap = editorProjectStore.getSnapshot()!;
    const shot = snap.project.shots[0]!;
    const layer = shot.layers[0]!;
    const charBefore = snap.project.characters[0] as AdaptivePartsCharacter;
    const weightsBefore = JSON.stringify(charBefore.bitmapSkins![0]!.weights);
    const revBefore = snap.revision;

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(createElement(CharacterAutoRigControl, { snapshot: snap, shot, layer }));
    });

    const skinCanvas = container.querySelector('[data-testid="autorig-skin-canvas"]') as SVGSVGElement | null;
    expect(skinCanvas).not.toBeNull();
    const boneSelect = container.querySelector('select[aria-label="目标权重骨骼"]') as HTMLSelectElement | null;
    expect(boneSelect).not.toBeNull();
    expect(container.querySelector('input[aria-label="权重笔刷半径"]')).not.toBeNull();
    expect(container.querySelector('input[aria-label="权重笔刷强度"]')).not.toBeNull();
    const allButtonTexts = Array.from(container.querySelectorAll('button')).map((b) => b.textContent?.trim());
    expect(allButtonTexts).not.toContain('←');
    expect(allButtonTexts).not.toContain('→');
    expect(allButtonTexts).not.toContain('微调权重');

    // Select the second bone (`躯干`), mock bounding rect, and perform a real multi-point pointer brush stroke!
    act(() => {
      boneSelect!.value = charBefore.bones![1]!.id;
      boneSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    skinCanvas!.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

    act(() => {
      skinCanvas!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 100, clientY: 90, pointerId: 1 }));
    });
    act(() => {
      skinCanvas!.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 100, clientY: 130, pointerId: 1 }));
    });
    act(() => {
      skinCanvas!.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: 100, clientY: 130, pointerId: 1 }));
    });

    const afterSnap = editorProjectStore.getSnapshot()!;
    const charAfter = afterSnap.project.characters[0] as AdaptivePartsCharacter;
    const weightsAfter = JSON.stringify(charAfter.bitmapSkins![0]!.weights);
    expect(weightsAfter).not.toBe(weightsBefore);
    expect(afterSnap.revision).toBe(revBefore + 1);

    // Undo cleanly restores exact original weights in ONE step!
    let undone = false;
    act(() => {
      undone = editorProjectStore.undo();
    });
    expect(undone).toBe(true);
    const afterUndoChar = editorProjectStore.getSnapshot()!.project.characters[0] as AdaptivePartsCharacter;
    expect(JSON.stringify(afterUndoChar.bitmapSkins![0]!.weights)).toBe(weightsBefore);
  });

  it('R024: renders real trusted source/part images aligned in draft & skin canvases, supports multi-person ROI switching, and sends true maskExcludes / explicit transfer', async () => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const project = buildSkinnedGuiProject();
    editorProjectStore.open('/tmp/r024-gui-project', project);
    const snap = editorProjectStore.getSnapshot()!;
    const shot = snap.project.shots[0]!;
    const layer = shot.layers[0]!;
    const asset = snap.project.assets[0]!;

    const pngBytes = new Uint8Array(
      encodeRgbaToPngBuffer({ width: 4, height: 4, data: new Uint8ClampedArray(4 * 4 * 4).fill(200) }),
    );
    const readCanvasImage = async () => ({
      ok: true as const,
      status: 'ready' as const,
      assetId: asset.id,
      mimeType: 'image/png' as const,
      width: 120,
      height: 160,
      byteLength: pngBytes.byteLength,
      bytes: pngBytes,
    });

    const editDraftCalls: Record<string, unknown>[] = [];
    const makeDraft = (personIdx: number, armCropWidth = 36): AutoRigDraftSummary => ({
      draftId: '30000000-0000-4000-8000-00000000d001',
      kind: 'image-split',
      status: 'completed',
      progressPhase: 'done',
      projectId: project.id,
      expectedRevision: 0,
      sourceAssetId: asset.id,
      characterId: project.characters[0]!.id,
      backend: 'silhouette-cv',
      hasTransparency: true,
      detectedChibi: false,
      detectedPoseKind: 'standing',
      facing: 'front',
      detectedPersons: [
        { personIndex: 0, bounds: { minX: 10, minY: 10, maxX: 60, maxY: 140, width: 50, height: 130, cx: 35, cy: 75 }, pixelCount: 2500, areaRatio: 0.2 },
        { personIndex: 1, bounds: { minX: 65, minY: 15, maxX: 115, maxY: 145, width: 50, height: 130, cx: 90, cy: 80 }, pixelCount: 2400, areaRatio: 0.2 },
      ],
      selectedPersonIndex: personIdx,
      bones: [
        {
          key: 'hips',
          name: '骨盆',
          semanticSlot: 'hips',
          parentKey: null,
          restLocal: { x: 0, y: 10, rotationDeg: -90 },
          worldHead: { x: personIdx === 0 ? -25 : 30, y: 10 },
          worldTail: { x: personIdx === 0 ? -25 : 30, y: -30 },
          length: 40,
          status: 'detected',
          confidence: 0.9,
          preserved: false,
        },
        {
          key: 'upperArm.L',
          name: '左大臂',
          semanticSlot: 'upperArm.L',
          parentKey: 'hips',
          restLocal: { x: 30, y: -10, rotationDeg: 90 },
          worldHead: { x: personIdx === 0 ? -35 : 20, y: -20 },
          worldTail: { x: personIdx === 0 ? -55 : 0, y: -20 },
          length: 20,
          status: 'detected',
          confidence: 0.9,
          preserved: false,
        },
      ],
      splitParts: [
        {
          partKey: 'split:upperArm.L',
          boneKey: 'upperArm.L',
          slot: 'upperArm.L',
          displayName: '左大臂',
          drawOrder: 10,
          crop: { x: 12, y: 40, width: armCropWidth, height: 24 },
          visiblePixelCount: armCropWidth * 18,
          inpaintedPixelCount: 12,
          inpaintStatus: 'inferred',
          previewDataUrl: `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`,
        },
        {
          partKey: 'split:head',
          boneKey: 'hips',
          slot: 'head',
          displayName: '头',
          drawOrder: 20,
          crop: { x: 40, y: 12, width: 32, height: 32 },
          visiblePixelCount: 600,
          inpaintedPixelCount: 0,
          inpaintStatus: 'none',
          previewDataUrl: `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`,
        },
      ],
      warnings: [],
    });

    const prevPandaStage = (window as unknown as { pandaStage?: unknown }).pandaStage;
    (window as unknown as { pandaStage: unknown }).pandaStage = {
      autorig: {
        startImageJob: async () => makeDraft(0),
        editDraft: async (req: Record<string, unknown>) => {
          editDraftCalls.push(req);
          if (typeof req.personIndex === 'number') return makeDraft(req.personIndex);
          return makeDraft(0, req.maskExcludes ? 20 : 36);
        },
      },
    };

    try {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);

      await act(async () => {
        root!.render(createElement(CharacterAutoRigControl, { snapshot: snap, shot, layer, readCanvasImage }));
        await new Promise((r) => setTimeout(r, 20));
      });

      // 1. Skin canvas renders real trusted part image aligned via exact affine matrix!
      const skinPartImg = container.querySelector('[data-testid="autorig-skin-part-image"]') as SVGImageElement | null;
      expect(skinPartImg).not.toBeNull();
      expect(skinPartImg!.getAttribute('href')).toMatch(/^blob:/u);
      expect(skinPartImg!.getAttribute('width')).toBe('120');
      expect(skinPartImg!.getAttribute('height')).toBe('160');
      const skinGroup = container.querySelector('[data-testid="autorig-skin-part-image-group"]');
      expect(skinGroup?.getAttribute('transform')).toBe('matrix(1 0 0 1 -60 -80)');

      // 2. Click "自动拆件" to open draft canvas with real source image + multi-person ROI!
      const splitBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('自动拆件'),
      )!;
      await act(async () => {
        splitBtn.click();
        await new Promise((r) => setTimeout(r, 20));
      });

      const draftSourceImg = container.querySelector('[data-testid="autorig-draft-source-image"]') as SVGImageElement | null;
      expect(draftSourceImg).not.toBeNull();
      expect(draftSourceImg!.getAttribute('href')).toMatch(/^blob:/u);
      expect(draftSourceImg!.getAttribute('x')).toBe('-60');
      expect(draftSourceImg!.getAttribute('y')).toBe('-80');
      const personRoiBefore = container.querySelector('[data-testid="autorig-draft-person-roi"]');
      expect(personRoiBefore?.getAttribute('x')).toBe('-50'); // minX(10) - 60

      // 3. Switch person -> updates ROI frame in same coordinate space
      const personSelect = container.querySelector('select[aria-label="选择人物"]') as HTMLSelectElement;
      await act(async () => {
        personSelect.value = '1';
        personSelect.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 20));
      });
      const personRoiAfter = container.querySelector('[data-testid="autorig-draft-person-roi"]');
      expect(personRoiAfter?.getAttribute('x')).toBe('5'); // minX(65) - 60

      // 4. Switch to "修正蒙版" -> shows real split part PNG preview, and exclude sends `maskExcludes` (NOT torso/hips)!
      const maskToolBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('修正蒙版'),
      )!;
      act(() => {
        maskToolBtn.click();
      });
      const splitPreviewImg = container.querySelector('[data-testid="autorig-draft-split-part-preview"]') as SVGImageElement | null;
      expect(splitPreviewImg).not.toBeNull();
      expect(splitPreviewImg!.getAttribute('href')).toMatch(/^data:image\/png;base64,/u);

      const modeSelect = container.querySelector('select[aria-label="蒙版修正模式"]') as HTMLSelectElement;
      act(() => {
        modeSelect.value = 'exclude';
        modeSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });

      const draftCanvas = container.querySelector('[data-testid="autorig-draft-canvas"]') as SVGSVGElement;
      draftCanvas.getBoundingClientRect = () =>
        ({ left: 0, top: 0, width: 200, height: 200, right: 200, bottom: 200, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
      act(() => {
        draftCanvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 60, clientY: 60, pointerId: 1 }));
      });
      act(() => {
        draftCanvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 110, clientY: 110, pointerId: 1 }));
      });
      await act(async () => {
        draftCanvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: 110, clientY: 110, pointerId: 1 }));
        await new Promise((r) => setTimeout(r, 20));
      });

      const excludeCall = editDraftCalls[editDraftCalls.length - 1]!;
      expect(excludeCall.maskExcludes).toBeDefined();
      expect(Object.keys(excludeCall.maskExcludes as Record<string, unknown>)).toEqual(['upperArm.L']);
      expect(excludeCall.maskOverrides).toBeUndefined();
      // Split preview width visibly updated from 36 -> 20 after exclude!
      const updatedSplitPreview = container.querySelector('[data-testid="autorig-draft-split-part-preview"]') as SVGImageElement;
      expect(updatedSplitPreview.getAttribute('width')).toBe('20');

      // 5. Explicit transfer sends `maskOverrides` strictly to chosen target slot (`head`)!
      act(() => {
        modeSelect.value = 'transfer';
        modeSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });
      const transferTargetSelect = container.querySelector('select[aria-label="转移目标部件"]') as HTMLSelectElement;
      expect(transferTargetSelect).not.toBeNull();
      act(() => {
        transferTargetSelect.value = 'head';
        transferTargetSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });
      act(() => {
        draftCanvas.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 70, clientY: 70, pointerId: 2 }));
      });
      act(() => {
        draftCanvas.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 100, clientY: 100, pointerId: 2 }));
      });
      await act(async () => {
        draftCanvas.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: 100, clientY: 100, pointerId: 2 }));
        await new Promise((r) => setTimeout(r, 20));
      });
      const transferCall = editDraftCalls[editDraftCalls.length - 1]!;
      expect(transferCall.maskOverrides).toBeDefined();
      expect(Object.keys(transferCall.maskOverrides as Record<string, unknown>)).toEqual(['head']);
    } finally {
      (window as unknown as { pandaStage?: unknown }).pandaStage = prevPandaStage;
    }
  });

  it('R022 + R023 CLI parity: runDesktopAutoRigCommand preserves concurrent character rename during await and cleans stale locks/basePose on rebind', async () => {
    const project = buildSkinnedGuiProject();
    const char0 = project.characters[0] as AdaptivePartsCharacter;
    const bone1 = char0.bones![0]!.id;
    const bone2 = char0.bones![1]!.id;
    const lockId = '10000000-0000-4000-8000-00000000c099';
    // Attach a lock & basePose referencing bone2, which rebind will remove
    const withLockAndBase = ProjectSchema.parse({
      ...project,
      shots: project.shots.map((s) => ({
        ...s,
        layers: s.layers.map((l) => ({
          ...l,
          endEffectorLocks: [{ id: lockId, boneId: bone2, space: 'character' as const, target: { x: 10, y: -20 } }],
          characterBoneBasePose: {
            [bone1]: { offsetX: 0, offsetY: 0, rotationDeg: 5, scaleX: 1, scaleY: 1 },
            [bone2]: { offsetX: 0, offsetY: 0, rotationDeg: 18, scaleX: 1, scaleY: 1 },
          },
        })),
      })),
    });

    editorProjectStore.open('/tmp/r022-cli-parity', withLockAndBase);
    const startRev = editorProjectStore.getSnapshot()!.revision;
    const prevPandaStage = (window as unknown as { pandaStage?: unknown }).pandaStage;

    // Simulate Main returning a rebind that removes bone2, while concurrently renaming the character during await!
    const rebindProject = ProjectSchema.parse({
      ...withLockAndBase,
      characters: withLockAndBase.characters.map((c) =>
        c.mode !== 'adaptive-parts'
          ? c
          : {
              ...c,
              bones: c.bones!.filter((b) => b.id === bone1),
              bindPose: { [bone1]: c.bindPose![bone1]! },
              bitmapSkins: undefined,
            },
      ),
      shots: withLockAndBase.shots.map((s) => ({
        ...s,
        layers: s.layers.map((l) => ({
          ...l,
          endEffectorLocks: undefined,
          characterBoneBasePose: { [bone1]: { offsetX: 0, offsetY: 0, rotationDeg: 5, scaleX: 1, scaleY: 1 } },
        })),
      })),
    });

    (window as unknown as { pandaStage: unknown }).pandaStage = {
      autorig: {
        applyImage: async () => {
          // Concurrent non-conflicting edit during await: rename the SAME character!
          editorProjectStore.editProjectWithResult((p) => ({
            project: ProjectSchema.parse({
              ...p,
              characters: p.characters.map((c) => (c.id === char0.id ? { ...c, name: 'CLI Renamed During Await' } : c)),
            }),
            label: '重命名角色',
            value: null,
          }));
          return {
            project: rebindProject,
            characterId: char0.id,
            primaryPartId: char0.parts[0]!.partId,
            sourceAssetId: project.assets[0]!.id,
            boneIds: [bone1],
            plannedBones: [],
            mode: 'rebind',
            alreadyCommitted: false,
          };
        },
      },
    };

    try {
      const sessionId = randomUUID();
      const res = await runDesktopAutoRigCommand({
        name: 'character.autorig.apply',
        session: {
          sessionId,
          projectId: withLockAndBase.id,
          instanceId: editorProjectStore.getProjectInstanceId()!,
        },
        expectedRevision: startRev,
        operation: {
          kind: 'image-rig',
          draftId: '30000000-0000-4000-8000-00000000d099',
          mode: 'rebind',
          operationId: 'op-cli-parity',
        },
      }, { sessionId, deadlineMs: Date.now() + 5000 }, () => true);
      expect(res.ok).toBe(true);
      const live = editorProjectStore.getSnapshot()!.project;
      const liveChar = live.characters[0] as AdaptivePartsCharacter;
      // Concurrent rename SURVIVED while rebind cleaned stale lock & basePose!
      expect(liveChar.name).toBe('CLI Renamed During Await');
      expect(liveChar.bones?.map((b) => b.id)).toEqual([bone1]);
      expect(live.shots[0]!.layers[0]!.endEffectorLocks).toBeUndefined();
      expect(Object.keys(live.shots[0]!.layers[0]!.characterBoneBasePose ?? {})).toEqual([bone1]);
    } finally {
      (window as unknown as { pandaStage?: unknown }).pandaStage = prevPandaStage;
    }
  });
});
