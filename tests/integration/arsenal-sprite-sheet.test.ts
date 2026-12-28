import { randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import * as fsPromises from 'node:fs/promises';
import * as windowsVolume from '../../src/main/services/windows-volume';
import { ShotService } from '../../src/domain/services/ShotService';
import { createDesktopAutomationAssetImporter } from '../../src/main/ipc/desktop-automation-asset-import';
import { previewDesktopLibrary } from '../../src/main/ipc/desktop-automation-library';
import { AssetImportService } from '../../src/main/services/AssetImportService';
import { ProjectService } from '../../src/main/services/ProjectService';
import { selectedSourceVersion } from '../../src/main/services/selected-source-version';
import { decodeRgbaPng, encodeRgbaPng } from '../../src/main/services/sprite-sheet-atlas';
import { executeDesktopAssetImport } from '../../src/renderer/shell/desktopAutomationAssetImport';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { DesktopAutomationRendererRequestSchema, DesktopLibraryCommandSchema } from '../../src/shared/desktop-automation-api';

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open) };
});

const grid = { columns: 2, rows: 2, margin: 1, spacing: 1 };
const relativePath = '灯花.png';

function sheet() {
  const width = 19, height = 15;
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < 4; i++) {
    for (let y = 0; y < 6; y++) for (let x = 0; x < 8; x++) {
      data.set([40 * (i + 1), 80, 120, x === 0 ? 128 : 255],
        ((1 + Math.floor(i / 2) * 7 + y) * width + (1 + i % 2 * 9 + x)) * 4);
    }
  }
  return encodeRgbaPng({ width, height, data });
}

async function cut(root: string, layout = grid, offset = 0, limit = 256, atlasAction?: string, mayPreview?: (source: string) => boolean) {
  const expectedSource = selectedSourceVersion(await lstat(path.join(root, relativePath), { bigint: true }));
  const command = DesktopLibraryCommandSchema.parse({ name: 'library.preview', candidates: [
    { root, relativePath, expectedSource, sequence: { sheet: layout, offset, limit, ...(atlasAction && { atlasAction }) } },
  ] });
  if (command.name !== 'library.preview') throw Error('Expected preview');
  const response = await previewDesktopLibrary(command, undefined, new AbortController().signal, undefined, undefined, undefined, mayPreview);
  if (!response.ok) throw Error(response.message);
  return (response.data.results as { status: string; nextCommand: { params: { paths: string[];
    imageSequence: { sheet: typeof grid; frames: { number: number; relativePath: string; sourceVersion: string }[] } } } }[])[0]!;
}

it('previews only the requested grid cells, excluding margins and gaps, without guessing on a ragged edge', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-sheet-')));
  try {
    await writeFile(path.join(root, relativePath), sheet());
    const page = await cut(root, grid, 1, 2);
    expect(page).toMatchObject({ levels: { preview: 'unverified', understand: 'supported', use: 'supported',
      edit: 'unverified', recompose: 'supported' } });
    expect(page).toMatchObject({ status: 'ready', sequence: { count: 4, first: 1, last: 4, next: 3,
      frames: [{ number: 2, relativePath }, { number: 3, relativePath }],
      sheet: { layout: grid, width: 19, height: 15, cells: [
        { x: 10, y: 1, width: 8, height: 6 }, { x: 1, y: 8, width: 8, height: 6 },
      ] },
    }, nextCommand: { name: 'asset.import', params: { paths: [root], imageSequence: { sheet: grid, fps: 12 } } } });
    expect((await cut(root, { ...grid, columns: 4 })).status).toBe('unavailable');
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('reads an adjacent Pixi action table against the exact grid, preserving repeated cells and explicit invalid actions', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-atlas-actions-')));
  try {
    await writeFile(path.join(root, relativePath), sheet());
    const frame = (x: number, y: number) => ({ frame: { x, y, w: 8, h: 6 }, rotated: false, trimmed: false });
    const table = { meta: { image: relativePath }, frames: { a: frame(1, 1), b: frame(10, 1), c: frame(1, 8), d: frame(10, 8) },
      animations: { blink: ['d', 'b', 'd'], wrong: ['d', 'missing'] } };
    await writeFile(path.join(root, '灯花.json'), JSON.stringify(table));
    expect(await cut(root)).toMatchObject({ sequence: { atlas: { actions: [
      { name: 'blink', count: 3, missing: 0 }, { name: 'wrong', count: 2, missing: 1 },
    ] } } });
    const picked = await cut(root, grid, 0, 256, 'blink');
    expect(picked).toMatchObject({ sequence: { atlas: { selected: 'blink' }, frames: [
      { number: 4 }, { number: 2 }, { number: 4 },
    ] }, nextCommand: { params: { imageSequence: { frames: [{ number: 4 }, { number: 2 }, { number: 4 }] } } } });
    const wrong = await cut(root, grid, 0, 256, 'wrong');
    expect(wrong).toMatchObject({ sequence: { atlas: { issue: 'invalid-action' },
      frames: [{ number: 1 }, { number: 2 }, { number: 3 }, { number: 4 }] } });
    expect(wrong.nextCommand).toBeUndefined();
    const denied = await cut(root, grid, 0, 256, 'blink', source => !source.endsWith('.json'));
    expect(denied).toMatchObject({ sequence: { atlas: { issue: 'table-unavailable', actions: [] } } });
    expect(denied.nextCommand).toBeUndefined();
    await writeFile(path.join(root, '灯花.json'), JSON.stringify({ ...table, frames: {
      ...table.frames, d: { ...table.frames.d, rotated: 'true' },
    } }));
    expect(await cut(root, grid, 0, 256, 'blink')).toMatchObject({ sequence: { atlas: { issue: 'invalid-action' } } });
    expect(DesktopLibraryCommandSchema.safeParse({ name: 'library.preview', candidates: [
      { root, relativePath, sequence: { atlasAction: 'blink' } },
    ] }).success).toBe(false);
    await writeFile(path.join(root, '灯花.json'), JSON.stringify({ ...table, meta: { image: 'other.png' } }));
    expect(await cut(root)).toMatchObject({ sequence: { atlas: { issue: 'unmatched-table' } } });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('does not open an atlas after availability revocation and does not publish a replaced action table', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-atlas-authority-')));
  const source = path.join(root, relativePath), sidecar = path.join(root, '灯花.json');
  await writeFile(source, sheet());
  const frame = (x: number, y: number) => ({ frame: { x, y, w: 8, h: 6 }, rotated: false, trimmed: false });
  const table = { meta: { image: relativePath }, frames: { a: frame(1, 1), d: frame(10, 8) }, animations: { blink: ['d', 'a', 'd'] } };
  await writeFile(sidecar, JSON.stringify(table));
  const actualAvailability = windowsVolume.queryWindowsFileAvailability;
  const probe = vi.spyOn(windowsVolume, 'queryWindowsFileAvailability');
  const opened = vi.mocked(fsPromises.open);
  opened.mockClear();
  let allowed = true;
  try {
    // Revoke a table read while its genuine availability await is in flight.
    // The PNG remains separately available; no table handle may be opened.
    probe.mockImplementation(async (...args) => {
      if (args[0] === sidecar) allowed = false;
      return actualAvailability(...args);
    });
    const revoked = await cut(root, grid, 0, 256, 'blink', file => file !== sidecar || allowed);
    expect(revoked).toMatchObject({ status: 'ready', sequence: { atlas: { actions: [], issue: 'table-unavailable' },
      frames: [{ number: 1 }, { number: 2 }, { number: 3 }, { number: 4 }] } });
    expect(revoked.nextCommand).toBeUndefined();
    expect(opened.mock.calls.some(([file]) => file === sidecar)).toBe(false);
    allowed = true;
    const later = path.join(root, 'later.png');
    await writeFile(later, sheet());
    const expectedSource = selectedSourceVersion(await lstat(source, { bigint: true }));
    const command = DesktopLibraryCommandSchema.parse({ name: 'library.preview', candidates: [
      { root, relativePath, expectedSource, sequence: { sheet: grid, atlasAction: 'blink' } },
      { root, relativePath: 'later.png', expectedSource: selectedSourceVersion(await lstat(later, { bigint: true })), sequence: { sheet: grid } },
    ] });
    if (command.name !== 'library.preview') throw Error('Expected preview');
    let replaced = false;
    probe.mockImplementation(async (...args) => {
      if (args[0] === later && !replaced) {
        replaced = true;
        await writeFile(sidecar, JSON.stringify({ ...table, animations: { blink: ['a'] } }));
      }
      return actualAvailability(...args);
    });
    const response = await previewDesktopLibrary(command, undefined, new AbortController().signal);
    expect(replaced).toBe(true);
    expect(response).toMatchObject({ ok: true, data: { results: [
      { status: 'ready', sequence: { atlas: { actions: [], issue: 'table-unavailable' },
        frames: [{ number: 1 }, { number: 2 }, { number: 3 }, { number: 4 }] } },
      { status: 'ready', sequence: { frames: [{ number: 1 }, { number: 2 }, { number: 3 }, { number: 4 }] },
        nextCommand: { name: 'asset.import' } },
    ] } });
    if (!response.ok) throw Error(response.message);
    expect((response.data.results as object[])[0]).not.toHaveProperty('nextCommand');
    probe.mockImplementation(actualAvailability);
    expect(await cut(root, grid, 0, 256, 'blink')).toMatchObject({ sequence: { atlas: { selected: 'blink' }, frames: [{ number: 1 }] } });
    // Agent L2 authorization can be revoked after the first row settles. A
    // separately requested ordinary manual grid must still remain usable.
    const ordinary = { ...command, candidates: [{ ...command.candidates[0]!, sequence: { sheet: grid } }, command.candidates[1]!] };
    let levelTwo = true;
    probe.mockImplementation(async (...args) => {
      if (args[0] === later) levelTwo = false;
      return actualAvailability(...args);
    });
    const downgraded = await previewDesktopLibrary(ordinary, undefined, new AbortController().signal, undefined, undefined, undefined,
      () => true, () => levelTwo);
    expect(downgraded).toMatchObject({ ok: true, data: { results: [
      { status: 'ready', sequence: { atlas: { actions: [], issue: 'table-unavailable' },
        frames: [{ number: 1 }, { number: 2 }, { number: 3 }, { number: 4 }] },
        nextCommand: { name: 'asset.import', params: { imageSequence: { frames: [{ number: 1 }, { number: 2 }, { number: 3 }, { number: 4 }] } } } },
      { status: 'ready', nextCommand: { name: 'asset.import' } },
    ] } });
  } finally { opened.mockClear(); probe.mockRestore(); await rm(root, { recursive: true, force: true }); }
});

it('places the selected cells in the requested order and keeps alpha and the crop after the source disappears', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'arsenal-sheet-in-')));
  try {
    const projects = new ProjectService();
    const doc = await projects.createAt(root, '灯花', { name: '灯花' });
    const project = new ShotService().create(doc.project, { name: '街道', durationMs: 2000 });
    store.open(doc.projectRoot, project);
    const snapshot = () => ({ ...store.getSnapshot()!, openInstanceId: store.getProjectInstanceId() });
    const run = createDesktopAutomationAssetImporter(new AssetImportService({
      projectService: projects, getCurrentProjectSnapshot: snapshot,
    }), snapshot);
    const file = path.join(root, relativePath);
    await writeFile(file, sheet());
    const frame = (x: number, y: number) => ({ frame: { x, y, w: 8, h: 6 }, rotated: false, trimmed: false });
    await writeFile(path.join(root, '灯花.json'), JSON.stringify({ meta: { image: relativePath },
      frames: { a: frame(1, 1), b: frame(10, 1), c: frame(1, 8), d: frame(10, 8) },
      animations: { blink: ['d', 'b', 'd'] } }));
    const { imageSequence } = (await cut(root)).nextCommand.params;
    const picked = (await cut(root, grid, 0, 256, 'blink')).nextCommand.params.imageSequence.frames;
    const frames = imageSequence.frames;
    const session = { sessionId: randomUUID(), projectId: project.id, instanceId: store.getProjectInstanceId() };
    const submit = async (order: typeof frames) => {
      const request = DesktopAutomationRendererRequestSchema.parse({
        requestId: randomUUID(), appVersion: '0.1.0', sessionId: session.sessionId, deadlineMs: Date.now() + 15000,
        command: { name: 'asset.import', session, expectedRevision: store.getSnapshot()!.revision, paths: [root],
          imageSequence: { ...imageSequence, frames: order, fps: 8, placement: { shotId: project.shots[0]!.id, startTimeMs: 250 } } },
      });
      const command = request.command;
      if (command.name !== 'asset.import') throw Error('import expected');
      return executeDesktopAssetImport(request, command, { importAssets: () => run(doc.projectRoot, command) },
        async () => undefined, () => true);
    };
    const first = frames[0]!;
    expect((await submit([{ ...first, number: 5 }])).ok).toBe(false);
    expect((await submit([first, { ...first, relativePath: '../灯花.png' }])).ok).toBe(false);
    expect((await submit([{ ...first, sourceVersion: 'stale' }])).ok).toBe(false);
    expect(store.getSnapshot()!.project).toEqual(project);
    const added = await submit(picked);
    expect(added).toMatchObject({ ok: true, data: { editorSynced: true, allSucceeded: true,
      layerId: expect.any(String), results: [{ status: 'imported' }, { status: 'imported' }, { status: 'duplicate' }] } });
    const saved = store.getSnapshot()!.project;
    expect(saved.assets).toHaveLength(2);
    const animation = saved.animations[0]!;
    expect(animation).toMatchObject({ name: '灯花', durationMs: 375,
      source: { targetKind: 'image-sequence', canvas: { width: 8, height: 6 }, sourceFps: 8 } });
    expect(saved.shots[0]!.layers.at(-1)).toMatchObject({ source: { animationId: animation.id }, startTimeMs: 250 });
    expect(animation.frames.map(row => row.assetId)).toEqual([saved.assets[0]!.id, saved.assets[1]!.id, saved.assets[0]!.id]);
    for (const [i, asset] of saved.assets.entries()) {
      const pixels = decodeRgbaPng(await readFile(path.join(doc.projectRoot, asset.relativePath)));
      expect(Array.from(pixels.data.slice(0, 4))).toEqual([i ? 80 : 160, 80, 120, 128]);
      expect(Array.from(pixels.data.slice(-4))).toEqual([i ? 80 : 160, 80, 120, 255]);
    }
    expect(store.undo()).toBe(true);
    expect(store.getSnapshot()!.project).toEqual(project);
    expect(store.redo()).toBe(true);
    await rm(file);
    expect((await projects.openReadOnly(doc.projectRoot)).project).toEqual(saved);
  } finally {
    store.clear();
    await rm(root, { recursive: true, force: true });
  }
});
