import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  PROJECT_SCHEMA_VERSION,
  ProjectSchema,
  duplicateNativeGraphicDefinition,
  migrateProject,
  updateAnimationDefinitionAuthorMetadata,
  updateAudioAssetAuthorMetadata,
  type Project,
} from '../../src/domain';
import {
  filterAssetLibraryItems,
  selectAssetLibraryItems,
} from '../../src/renderer/stores/assetLibrarySelectors';
import { resolveAnimationCoverDependency } from '../../src/renderer/features/assets/AnimationLibraryPanel';
import { AssetDetails } from '../../src/renderer/features/assets/AssetDetails';
import { AnimationDefinitionDetails } from '../../src/renderer/features/assets/AnimationDefinitionDetails';
import { buildNativeBitmapOnlyProject } from '../helpers/nativeGraphicProject';
import exampleProject from '../../demo-project/project-v1.example.json';

function makeV49Fixture(): {
  project: Project;
  audioId: string;
  importedGraphicId: string;
  nativeGraphicId: string;
} {
  const base = migrateProject(exampleProject);
  const image = base.assets.find((a) => a.kind === 'image')!;
  const audio = base.assets.find((a) => a.kind === 'audio')!;
  const nativeFixture = buildNativeBitmapOnlyProject();
  const nativeDef = nativeFixture.project.animations.find(
    (a) => a.id === nativeFixture.animationId,
  )!;
  const nativeAssets = nativeFixture.project.assets.filter(
    (a) => !base.assets.some((existing) => existing.id === a.id),
  );
  const sha = 'a'.repeat(64);
  const frameDurationMs = 1000 / 12;
  const importedGraphicId = '70000000-0000-4000-8000-000000000901';
  const frameSvgAssetId = '10000000-0000-4000-8000-000000000901';

  const project = ProjectSchema.parse({
    ...base,
    assets: [
      ...base.assets.map((asset) =>
        asset.id === image.id ? { ...asset, sha256: sha } : asset,
      ),
      ...nativeAssets,
      {
        id: frameSvgAssetId,
        kind: 'image' as const,
        name: 'ImpWalk Frame 0',
        relativePath: 'assets/imp-walk-0.svg',
        mimeType: 'image/svg+xml',
        sha256: sha,
        width: 320,
        height: 180,
        usage: 'uncategorized' as const,
        keywords: [],
        flaGraphicFrame: {
          definitionId: importedGraphicId,
          ordinal: 0,
        },
      },
    ],
    animations: [
      {
        id: importedGraphicId,
        kind: 'fla-graphic',
        name: 'Imported Walk',
        source: {
          basename: 'walk.fla',
          sha256: 'b'.repeat(64),
          renderTargetId: 'fla-render-target-imp-walk',
          targetKind: 'graphic-symbol',
          targetName: 'ImpWalk',
          startFrameIndex: 0,
          endFrameIndex: 0,
          sourceFps: 12,
          canvas: { width: 320.126, height: 180 },
          documentCanvas: { width: 1920, height: 1080 },
          anchor: { x: 160, y: 90 },
        },
        durationMs: frameDurationMs,
        frames: [
          {
            ordinal: 0,
            sourceFrameIndex: 0,
            assetId: frameSvgAssetId,
            sha256: sha,
            sourceViewport: { x: 160, y: 90, width: 320.126, height: 180 },
            offset: { x: 0, y: 0 },
            startMs: 0,
            durationMs: frameDurationMs,
            createdBySequenceImport: false,
          },
        ],
      },
      nativeDef,
    ],
  });

  return {
    project,
    audioId: audio.id,
    importedGraphicId,
    nativeGraphicId: nativeDef.id,
  };
}

describe('WP03 Schema v49, author metadata, search/filter & unified details (#1578)', () => {
  it('migrates v48 and v49 projects to v52 preserving references and author metadata while keeping ProjectSchema strict', () => {
    expect(PROJECT_SCHEMA_VERSION).toBe(52);
    const { project, audioId, importedGraphicId } = makeV49Fixture();
    const rawV48 = { ...JSON.parse(JSON.stringify(project)), schemaVersion: 48 };

    // Migrating valid v48 produces v52 with intact IDs, references, and default empty author fields
    const migratedFromV48 = migrateProject(rawV48);
    expect(migratedFromV48.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);
    const migratedV48Audio = migratedFromV48.assets.find((a) => a.id === audioId);
    expect(migratedV48Audio?.kind).toBe('audio');
    if (migratedV48Audio?.kind === 'audio') {
      expect(migratedV48Audio.usage).toBeUndefined();
      expect(migratedV48Audio.keywords).toBeUndefined();
    }
    expect(migratedFromV48.shots[0]?.audioClips[0]?.assetId).toBe(audioId);

    // Migrating valid UI2 v49 preserves audio/animation author metadata into v52
    const rawV49 = JSON.parse(JSON.stringify(project));
    rawV49.schemaVersion = 49;
    rawV49.assets.find((a: { id: string }) => a.id === audioId).usage = 'bgm';
    rawV49.assets.find((a: { id: string }) => a.id === audioId).keywords = ['theme'];
    rawV49.animations.find((a: { id: string }) => a.id === importedGraphicId).usage = 'character';
    rawV49.animations.find((a: { id: string }) => a.id === importedGraphicId).keywords = ['walk'];
    const migratedFromV49 = migrateProject(rawV49);
    expect(migratedFromV49.schemaVersion).toBe(PROJECT_SCHEMA_VERSION);
    const migratedV49Audio = migratedFromV49.assets.find((a) => a.id === audioId);
    expect(migratedV49Audio?.kind).toBe('audio');
    if (migratedV49Audio?.kind === 'audio') {
      expect(migratedV49Audio.usage).toBe('bgm');
      expect(migratedV49Audio.keywords).toEqual(['theme']);
    }
    const migratedV49Anim = migratedFromV49.animations.find((a) => a.id === importedGraphicId);
    expect(migratedV49Anim?.usage).toBe('character');
    expect(migratedV49Anim?.keywords).toEqual(['walk']);

    // Strict current schema rejects invalid author usage or unknown fields
    const invalidAudio = JSON.parse(JSON.stringify(migratedFromV49));
    invalidAudio.assets.find((a: { id: string }) => a.id === audioId).usage = 'invalid-usage';
    expect(ProjectSchema.safeParse(invalidAudio).success).toBe(false);
  });

  it('updates audio & animation author metadata cleanly with net-zero guard, no side effects, and F007 cover stability', () => {
    const { project, audioId, importedGraphicId, nativeGraphicId } = makeV49Fixture();
    const originalClipRole = project.shots[0]!.audioClips[0]!.role;
    const originalAudio = project.assets.find((a) => a.id === audioId)!;
    const originalAnim = project.animations.find((a) => a.id === importedGraphicId)!;

    // Net-zero audio update returns exact same reference
    const netZeroAudio = updateAudioAssetAuthorMetadata(project, audioId, {
      name: originalAudio.name,
      usage: 'uncategorized',
      keywords: [],
    });
    expect(netZeroAudio).toBe(project);

    // Real audio update normalizes keywords & does NOT alter AudioClip.role or physical path
    const updatedAudioProj = updateAudioAssetAuthorMetadata(project, audioId, {
      name: '开场背景乐',
      usage: 'bgm',
      keywords: [' 轻快 ', 'BGM', 'bgm', ''],
    });
    expect(updatedAudioProj).not.toBe(project);
    const savedAudio = updatedAudioProj.assets.find((a) => a.id === audioId)!;
    expect(savedAudio.kind).toBe('audio');
    if (savedAudio.kind === 'audio') {
      expect(savedAudio.name).toBe('开场背景乐');
      expect(savedAudio.usage).toBe('bgm');
      expect(savedAudio.keywords).toEqual(['轻快', 'BGM']);
      expect(savedAudio.relativePath).toBe(originalAudio.relativePath);
    }
    expect(updatedAudioProj.shots[0]!.audioClips[0]!.role).toBe(originalClipRole);

    // Cover dependency key before animation metadata edit
    const coverKeyBefore = resolveAnimationCoverDependency({
      animation: originalAnim,
      project: updatedAudioProj,
      projectRoot: 'D:\\demo.pandastage',
      projectInstanceId: 1,
    }).key;

    // Real animation metadata update does NOT alter source basename/targetName or F007 cover key
    const updatedAnimProj = updateAnimationDefinitionAuthorMetadata(updatedAudioProj, importedGraphicId, {
      name: '主角走路',
      usage: 'character',
      keywords: ['行走', '循环', '行走'],
    });
    const savedAnim = updatedAnimProj.animations.find((a) => a.id === importedGraphicId)!;
    expect(savedAnim.name).toBe('主角走路');
    expect(savedAnim.usage).toBe('character');
    expect(savedAnim.keywords).toEqual(['行走', '循环']);
    expect(savedAnim.source.basename).toBe('walk.fla');
    expect(savedAnim.source.targetName).toBe('ImpWalk');

    const coverKeyAfter = resolveAnimationCoverDependency({
      animation: savedAnim,
      project: updatedAnimProj,
      projectRoot: 'D:\\demo.pandastage',
      projectInstanceId: 1,
    }).key;
    expect(coverKeyAfter).toBe(coverKeyBefore);

    // Duplicate native Graphic preserves author usage & keywords
    const withNativeMeta = updateAnimationDefinitionAuthorMetadata(updatedAnimProj, nativeGraphicId, {
      name: '道具宝箱',
      usage: 'prop',
      keywords: ['宝箱', '特效'],
    });
    const duplicated = duplicateNativeGraphicDefinition(withNativeMeta, {
      animationId: nativeGraphicId,
    });
    const copy = duplicated.project.animations.find((a) => a.id === duplicated.animationId)!;
    expect(copy.usage).toBe('prop');
    expect(copy.keywords).toEqual(['宝箱', '特效']);
  });

  it('wires audio & animation keywords into search and keeps visual/audio usage filters separated', () => {
    const { project, audioId, importedGraphicId } = makeV49Fixture();
    let next = updateAudioAssetAuthorMetadata(project, audioId, {
      name: '雷声',
      usage: 'sfx',
      keywords: ['暴风雨'],
    });
    next = updateAnimationDefinitionAuthorMetadata(next, importedGraphicId, {
      name: '闪电元件',
      usage: 'effect',
      keywords: ['电弧'],
    });

    const allItems = selectAssetLibraryItems(next, 'all');

    // Keyword search finds audio and animation
    expect(filterAssetLibraryItems(allItems, '暴风雨').map((i) => i.id)).toContain(
      allItems.find((i) => i.kind === 'asset' && i.entry.asset.id === audioId)!.id,
    );
    expect(filterAssetLibraryItems(allItems, '电弧').map((i) => i.id)).toEqual([
      `animation:${importedGraphicId}`,
    ]);

    // Audio usage filter ONLY matches audio (never images or animations)
    const sfxItems = filterAssetLibraryItems(allItems, '', 'audio:sfx');
    expect(sfxItems).toHaveLength(1);
    expect(sfxItems[0]!.kind === 'asset' && sfxItems[0]!.entry.asset.id).toBe(audioId);

    // Visual usage filter matches animation with 'effect', never audio
    const effectItems = filterAssetLibraryItems(allItems, '', 'effect');
    expect(effectItems.map((i) => i.id)).toEqual([`animation:${importedGraphicId}`]);
  });

  it('renders unified details markup for audio, imported Graphic, and native Graphic without unauthorized commands', () => {
    const { project, audioId, importedGraphicId, nativeGraphicId } = makeV49Fixture();
    const audio = project.assets.find((a) => a.id === audioId)!;
    const importedAnim = project.animations.find((a) => a.id === importedGraphicId)!;
    const nativeAnim = project.animations.find((a) => a.id === nativeGraphicId)!;

    const audioHtml = renderToStaticMarkup(
      createElement(AssetDetails, {
        asset: audio,
        references: [],
        busy: false,
        onBack: vi.fn(),
        onDelete: vi.fn(),
        onSaveAudioMetadata: vi.fn(),
        mediaPreview: {
          projectRoot: 'D:\\demo.pandastage',
          enabled: true,
          onPlayAudio: vi.fn(),
          onOpenImage: vi.fn(),
        },
      }),
    );
    expect(audioHtml).toContain('asset-details-preview-audio');
    expect(audioHtml).toContain('试听');
    expect(audioHtml).toContain('配音');
    expect(audioHtml).toContain('背景音乐');
    expect(audioHtml).toContain('音效');
    expect(audioHtml).toContain('data-testid="asset-author-metadata-form"');

    const importedHtml = renderToStaticMarkup(
      createElement(AnimationDefinitionDetails, {
        animation: importedAnim,
        project,
        projectRoot: 'D:\\demo.pandastage',
        previewAvailable: true,
        onClose: vi.fn(),
        onSaveMetadata: vi.fn(),
        onDuplicateNative: vi.fn(),
        onDeleteNative: vi.fn(),
      }),
    );
    expect(importedHtml).toContain('导入 Graphic');
    expect(importedHtml).toContain('320.13 × 180 px'); // formatted to at most 2 decimals
    expect(importedHtml).toContain('来源文件');
    expect(importedHtml).toContain('walk.fla');
    expect(importedHtml).toContain('data-testid="asset-author-metadata-form"');
    expect(importedHtml).not.toContain('删除原生元件');
    expect(importedHtml).not.toContain('创建独立副本');

    const nativeHtml = renderToStaticMarkup(
      createElement(AnimationDefinitionDetails, {
        animation: nativeAnim,
        project,
        projectRoot: 'D:\\demo.pandastage',
        previewAvailable: true,
        onClose: vi.fn(),
        onSaveMetadata: vi.fn(),
        onDuplicateNative: vi.fn(),
        onDeleteNative: vi.fn(),
      }),
    );
    expect(nativeHtml).toContain('原生 Graphic');
    expect(nativeHtml).not.toContain('来源文件');
    expect(nativeHtml).toContain('创建独立副本');
    expect(nativeHtml).toContain('删除原生元件');
  });
});
