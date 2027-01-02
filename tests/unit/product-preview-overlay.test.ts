/**
 * Stage 1B — product preview overlay contract.
 *
 * Two layers of assertions:
 *   1. Behavioural unit tests over the pure preview model (no React, no DOM,
 *      matching the repository's `node` vitest environment).
 *   2. Source-level contract locks proving the overlay reuses the FORMAL
 *      evaluator/renderer and stays strictly read-only — it must never touch
 *      the project, revision, dirty flag, selection or history stores.
 */
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readOrderedStylesheetSource } from '../helpers/read-stylesheet-source';
import {
  PROJECT_SCHEMA_VERSION,
  evaluateShotAtTime,
  type Project,
  type Shot,
} from '../../src/domain';
import { evaluateSubtitleAtTime } from '../../src/shared/preview/subtitle-engine';
import {
  buildProductPreviewCues,
  clampProductPreviewTime,
  formatProductPreviewTimecode,
  listProductPreviewAssetIds,
  resolveProductPreviewClockTime,
  stepProductPreviewFrame,
  parseProductPreviewTimecode,
  resolveProductPreviewTransportAction,
  resolveProductPreviewShot,
  resolveProductPreviewVisibilityPause,
} from '../../src/renderer/shell/productPreviewModel';

describe('RF-P7.2 preview transport', () => {
  it('anchors elapsed preview time at the selected playback rate', () => {
    expect(resolveProductPreviewClockTime(
      { startedAtMs: 100, startTimeMs: 200, playbackRate: 1.5 }, 300, 900,
    )).toEqual({ timeMs: 500, ended: false });
  });

  it('steps on the authoring grid without accumulating rounded frame durations', () => {
    expect(stepProductPreviewFrame(42, 150, 1)).toBe(83);
    expect(stepProductPreviewFrame(150, 150, -1)).toBe(125);
    expect(stepProductPreviewFrame(125, 150, 1)).toBe(150);
  });

  it('accepts millisecond-precision timecode without rolling invalid seconds', () => {
    expect(parseProductPreviewTimecode('1:03.125')).toBe(63_125);
    expect(parseProductPreviewTimecode('1:63.125')).toBeNull();
    expect(parseProductPreviewTimecode('0:03.2')).toBe(3_200);
  });
});

const OVERLAY_PATH = 'src/renderer/shell/ProductPreviewOverlay.tsx';
const MODEL_PATH = 'src/renderer/shell/productPreviewModel.ts';
const AUDIO_PATH = 'src/renderer/shell/productPreviewAudio.ts';
const IMAGES_PATH = 'src/renderer/shell/productPreviewImages.ts';
const SHELL_PATH = 'src/renderer/shell/EditorShell.tsx';
const TOP_BAR_PATH = 'src/renderer/shell/WorkbenchCommandBar.tsx';

function readSource(path: string): string {
  if (path === 'src/renderer/styles.css') return readOrderedStylesheetSource();
  return readFileSync(path, 'utf8');
}

const BACKGROUND_ASSET_ID = randomUUID();
const HAPPY_ASSET_ID = randomUUID();
const SAD_ASSET_ID = randomUUID();
const UNUSED_ASSET_ID = randomUUID();
const CHARACTER_ID = randomUUID();
const HAPPY_EXPRESSION_ID = randomUUID();
const SAD_EXPRESSION_ID = randomUUID();
const BACKGROUND_LAYER_ID = randomUUID();
const CHARACTER_LAYER_ID = randomUUID();
const SHOT_ID = randomUUID();
const SUBTITLE_STYLE_ID = randomUUID();
const DIALOGUE_ID = randomUUID();
const SECOND_DIALOGUE_ID = randomUUID();

function imageAsset(id: string, name: string): Project['assets'][number] {
  return {
    id,
    kind: 'image',
    name,
    relativePath: `assets/${name}.png`,
    mimeType: 'image/png',
    sha256: 'a'.repeat(64),
    byteSize: 2_048,
    width: 1_920,
    height: 1_080,
    usage: 'uncategorized',
    keywords: [],
  } as Project['assets'][number];
}

function buildShot(overrides: Partial<Shot> = {}): Shot {
  return {
    id: SHOT_ID,
    name: '开场镜头',
    durationMs: 4_000,
    defaultSubtitleStyleId: SUBTITLE_STYLE_ID,
    dialogues: [],
    audioClips: [],
    timelineEvents: [],
    backgroundLayerId: BACKGROUND_LAYER_ID,
    layers: [
      {
        id: BACKGROUND_LAYER_ID,
        name: '背景',
        source: { kind: 'asset', assetId: BACKGROUND_ASSET_ID },
        anchor: 'center',
        x: 960,
        y: 540,
        scaleX: 1,
        scaleY: 1,
        flipX: false,
        rotationDeg: 0,
        opacity: 1,
        visible: true,
        locked: false,
        zIndex: 0,
      },
      {
        id: CHARACTER_LAYER_ID,
        name: '角色',
        source: {
          kind: 'character',
          characterId: CHARACTER_ID,
          expressionId: HAPPY_EXPRESSION_ID,
        },
        anchor: 'center',
        x: 700,
        y: 620,
        scaleX: 1,
        scaleY: 1,
        flipX: false,
        rotationDeg: 0,
        opacity: 1,
        visible: true,
        locked: false,
        zIndex: 1,
      },
    ],
    ...overrides,
  } as Shot;
}

function buildProject(shot: Shot = buildShot()): Project {
  return {
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: randomUUID(),
    name: '熊猫剧场',
    width: 1_920,
    height: 1_080,
    fps: 30,
    assets: [
      imageAsset(BACKGROUND_ASSET_ID, 'background'),
      imageAsset(HAPPY_ASSET_ID, 'happy'),
      imageAsset(SAD_ASSET_ID, 'sad'),
      imageAsset(UNUSED_ASSET_ID, 'unused'),
    ],
    characters: [
      {
        id: CHARACTER_ID,
        mode: 'single-image',
        name: '小熊猫',
        expressions: [
          {
            id: HAPPY_EXPRESSION_ID,
            name: '开心',
            assetId: HAPPY_ASSET_ID,
          },
          {
            id: SAD_EXPRESSION_ID,
            name: '难过',
            assetId: SAD_ASSET_ID,
          },
        ],
      },
    ],
    voiceProfiles: [],
    subtitleStyles: [
      {
        id: SUBTITLE_STYLE_ID,
        name: '默认字幕',
        fontFamily: 'Microsoft YaHei',
        fontSizePx: 44,
        color: '#ffffff',
        strokeColor: '#000000',
        strokeWidthPx: 2,
      },
    ],
    shots: [shot],
  } as unknown as Project;
}

describe('product preview model', () => {
  it('falls back to the first shot and reports an empty project honestly', () => {
    const shot = buildShot();
    const project = buildProject(shot);

    expect(resolveProductPreviewShot(project, shot.id)?.id).toBe(shot.id);
    expect(resolveProductPreviewShot(project, null)?.id).toBe(shot.id);
    expect(resolveProductPreviewShot(project, randomUUID())?.id).toBe(shot.id);
    expect(
      resolveProductPreviewShot({ ...project, shots: [] }, null),
    ).toBeNull();
  });

  it('preloads every expression a character layer can switch to mid-shot', () => {
    const project = buildProject();
    const shot = project.shots[0];
    if (!shot) throw new Error('fixture shot missing');

    const assetIds = listProductPreviewAssetIds(project, shot);

    // Base assets plus the *other* expression reachable via an expression event.
    expect(new Set(assetIds)).toEqual(
      new Set([BACKGROUND_ASSET_ID, HAPPY_ASSET_ID, SAD_ASSET_ID]),
    );
    expect(assetIds).not.toContain(UNUSED_ASSET_ID);
    expect(new Set(assetIds).size).toBe(assetIds.length);
  });

  it('projects dialogues onto the shared subtitle cue contract', () => {
    const shot = buildShot({
      dialogues: [
        {
          id: SECOND_DIALOGUE_ID,
          characterId: CHARACTER_ID,
          voiceProfileId: randomUUID(),
          audioClipId: randomUUID(),
          subtitleStyleId: SUBTITLE_STYLE_ID,
          startMs: 2_000,
          endMs: 3_000,
          text: '  第二句台词  ',
        },
        {
          id: DIALOGUE_ID,
          characterId: CHARACTER_ID,
          voiceProfileId: randomUUID(),
          audioClipId: randomUUID(),
          subtitleStyleId: SUBTITLE_STYLE_ID,
          startMs: 0,
          endMs: 1_000,
          text: '第一句台词',
        },
        {
          id: randomUUID(),
          characterId: CHARACTER_ID,
          voiceProfileId: randomUUID(),
          audioClipId: randomUUID(),
          subtitleStyleId: SUBTITLE_STYLE_ID,
          startMs: 3_500,
          endMs: 3_500,
          text: '零长度不显示',
        },
      ],
    } as Partial<Shot>);

    const cues = buildProductPreviewCues(shot);

    expect(cues.map((cue) => cue.text)).toEqual([
      '第一句台词',
      '第二句台词',
    ]);
    // Reuses the shared subtitle engine rather than a preview-only matcher.
    expect(evaluateSubtitleAtTime(cues, 500)?.text).toBe('第一句台词');
    expect(evaluateSubtitleAtTime(cues, 2_500)?.text).toBe('第二句台词');
    expect(evaluateSubtitleAtTime(cues, 1_500)).toBeNull();
  });

  it.each([16, 100, 250, 500, 1_000])(
    'reads %i ms of monotonic foreground time without a per-frame cap',
    (elapsedMs) => {
      expect(
        resolveProductPreviewClockTime(
          { startedAtMs: 1_000, startTimeMs: 300 },
          1_000 + elapsedMs,
          4_000,
        ),
      ).toEqual({ timeMs: 300 + elapsedMs, ended: false });
    },
  );

  it('uses one absolute anchor so repeated long RAF gaps cannot accumulate drift', () => {
    const anchor = { startedAtMs: 1_000, startTimeMs: 0 };

    expect(resolveProductPreviewClockTime(anchor, 1_500, 4_000).timeMs).toBe(
      500,
    );
    expect(resolveProductPreviewClockTime(anchor, 2_000, 4_000).timeMs).toBe(
      1_000,
    );
  });

  it('reanchors pause/resume, seek and replay from their current transport positions', () => {
    const firstAnchor = { startedAtMs: 1_000, startTimeMs: 1_250 };
    const afterStall = resolveProductPreviewClockTime(
      firstAnchor,
      1_500,
      4_000,
    );
    expect(afterStall.timeMs).toBe(1_750);

    const paused = resolveProductPreviewTransportAction(
      afterStall.timeMs,
      4_000,
      { type: 'pause' },
    );
    expect(paused).toEqual({
      timeMs: 1_750,
      playing: false,
      repositionAudio: false,
    });
    const resumed = resolveProductPreviewTransportAction(
      paused.timeMs,
      4_000,
      { type: 'play' },
    );
    expect(
      resolveProductPreviewClockTime(
        { startedAtMs: 2_000, startTimeMs: resumed.timeMs },
        2_100,
        4_000,
      ).timeMs,
    ).toBe(1_850);

    const sought = resolveProductPreviewTransportAction(
      1_850,
      4_000,
      { type: 'seek', timeMs: 2_750 },
    );
    expect(sought).toEqual({
      timeMs: 2_750,
      playing: false,
      repositionAudio: true,
    });
    const replayed = resolveProductPreviewTransportAction(
      sought.timeMs,
      4_000,
      { type: 'replay' },
    );
    expect(
      resolveProductPreviewClockTime(
        { startedAtMs: 5_500, startTimeMs: replayed.timeMs },
        5_516,
        4_000,
      ).timeMs,
    ).toBe(16);
  });

  it('never moves backward for an invalid/earlier monotonic timestamp and stops at the duration', () => {
    const anchor = { startedAtMs: 1_000, startTimeMs: 3_900 };

    expect(resolveProductPreviewClockTime(anchor, 900, 4_000)).toEqual({
      timeMs: 3_900,
      ended: false,
    });
    expect(resolveProductPreviewClockTime(anchor, 1_200, 4_000)).toEqual({
      timeMs: 4_000,
      ended: true,
    });
    expect(resolveProductPreviewClockTime(anchor, Number.NaN, 4_000)).toEqual({
      timeMs: 3_900,
      ended: false,
    });
  });

  it('pauses at the current absolute time when hidden and stays paused when visible', () => {
    const anchor = { startedAtMs: 1_000, startTimeMs: 200 };
    const pause = resolveProductPreviewVisibilityPause(
      'hidden',
      anchor,
      1_500,
      4_000,
    );

    expect(pause).toEqual({
      timeMs: 700,
      playing: false,
      repositionAudio: false,
    });
    expect(
      resolveProductPreviewVisibilityPause('visible', anchor, 2_000, 4_000),
    ).toBeNull();
    expect(
      resolveProductPreviewVisibilityPause('hidden', null, 2_000, 4_000),
    ).toBeNull();
    const explicitPlay = resolveProductPreviewTransportAction(
      pause!.timeMs,
      4_000,
      { type: 'play' },
    );
    expect(explicitPlay.playing).toBe(true);
    expect(
      resolveProductPreviewClockTime(
        { startedAtMs: 3_500, startTimeMs: explicitPlay.timeMs },
        3_516,
        4_000,
      ).timeMs,
    ).toBe(716);
  });

  it('clamps and formats scrub positions without leaking fractions', () => {
    expect(clampProductPreviewTime(-10, 4_000)).toBe(0);
    expect(clampProductPreviewTime(9_999, 4_000)).toBe(4_000);
    expect(clampProductPreviewTime(1_234.7, 4_000)).toBe(1_235);
    expect(clampProductPreviewTime(Number.NaN, 4_000)).toBe(0);
    expect(formatProductPreviewTimecode(0)).toBe('0:00.00');
    expect(formatProductPreviewTimecode(3_200)).toBe('0:03.20');
    expect(formatProductPreviewTimecode(65_430)).toBe('1:05.43');
  });

  it('locks Play, Pause, seek, Stop and Replay master-clock semantics', () => {
    expect(resolveProductPreviewTransportAction(1_250, 4_000, { type: 'pause' }))
      .toEqual({ timeMs: 1_250, playing: false, repositionAudio: false });
    expect(resolveProductPreviewTransportAction(1_250, 4_000, { type: 'play' }))
      .toEqual({ timeMs: 1_250, playing: true, repositionAudio: false });
    expect(
      resolveProductPreviewTransportAction(1_250, 4_000, {
        type: 'seek',
        timeMs: 2_750,
      }),
    ).toEqual({ timeMs: 2_750, playing: false, repositionAudio: true });
    expect(resolveProductPreviewTransportAction(2_750, 4_000, { type: 'stop' }))
      .toEqual({ timeMs: 0, playing: false, repositionAudio: true });
    expect(resolveProductPreviewTransportAction(2_750, 4_000, { type: 'replay' }))
      .toEqual({ timeMs: 0, playing: true, repositionAudio: true });
    expect(resolveProductPreviewTransportAction(4_000, 4_000, { type: 'play' }))
      .toEqual({ timeMs: 4_000, playing: false, repositionAudio: false });
  });

  it('keeps the clamped time consumable by the formal evaluator', () => {
    const project = buildProject();
    const shot = project.shots[0];
    if (!shot) throw new Error('fixture shot missing');

    const evaluated = evaluateShotAtTime(
      shot,
      clampProductPreviewTime(9_999, shot.durationMs),
      project,
    );

    expect(evaluated.timeMs).toBe(shot.durationMs);
    expect(evaluated.layers).toHaveLength(2);
  });
});

describe('product preview overlay contract', () => {
  it('uses the absolute Preview clock and pauses hidden pages without auto-resuming', () => {
    const overlay = readSource(OVERLAY_PATH);

    expect(overlay).toContain('resolveProductPreviewClockTime(');
    expect(overlay).toContain('playbackClockAnchorRef.current = next.playing');
    expect(overlay).toContain(
      'generation !== playbackClockGenerationRef.current',
    );
    expect(overlay).toContain(
      "document.addEventListener('visibilitychange', onVisibilityChange)",
    );
    expect(overlay).toContain(
      "if (document.visibilityState === 'hidden') onVisibilityChange();",
    );
    expect(overlay).toContain('resolveProductPreviewVisibilityPause(');
    expect(overlay).toContain("document.visibilityState === 'visible'");
    expect(overlay).toContain(
      "if (next.playing && document.visibilityState !== 'visible') return;",
    );
    expect(overlay).toContain('projectIdRef.current = project.id');
    expect(overlay).not.toContain("addEventListener('blur'");
    expect(overlay).not.toContain('advanceProductPreviewTime');
    expect(overlay).not.toContain('PRODUCT_PREVIEW_MAX_STEP_MS');
  });

  it('invalidates old RAF work when project, shot range or range ownership changes', () => {
    const overlay = readSource(OVERLAY_PATH);

    expect(overlay).toContain('playbackClockGenerationRef.current += 1');
    expect(overlay).toContain(
      'if (projectIdRef.current === project.id) return;',
    );
    expect(overlay).toContain("if (range !== 'shot' || previousShotId === nextShotId) return;");
    expect(overlay).toContain(
      '{ timeMs: 0, playing: false, repositionAudio: true }',
    );
    expect(overlay).toContain('setRange(nextRange)');
    expect(overlay).toContain('seekRevisionRef.current = nextSeekRevision');
  });

  it('reuses the formal evaluator and renderer instead of a preview copy', () => {
    const overlay = readSource(OVERLAY_PATH);

    expect(overlay).toContain('evaluateShotAtTime');
    expect(overlay).toContain('evaluateSubtitleAtTime');
    expect(overlay).toContain("from '../stage/CanvasStage'");
    expect(overlay).toContain('<CanvasStage');
    // No preview-only evaluation/drawing implementation.
    expect(overlay).not.toContain('react-konva');
    expect(overlay).not.toContain('buildStageRenderModel(');
    expect(overlay).not.toContain('PROBE_PROJECT');
    expect(overlay).not.toContain('PROBE_SHOT');
    expect(overlay).not.toContain('StagePreview');
  });

  it('never writes the project, revision, dirty flag, selection or history', () => {
    const overlay = readSource(OVERLAY_PATH);
    const model = readSource(MODEL_PATH);
    const audio = readSource(AUDIO_PATH);
    const images = readSource(IMAGES_PATH);
    const sources = `${overlay}\n${model}\n${audio}\n${images}`;

    for (const forbidden of [
      'editorProjectStore',
      'selectionStore',
      'layerStore',
      'shotStore',
      'historyStore',
      'canvasViewportStore',
      'updateProject(',
      'restore(',
      '.select(',
      'window.pandaStage.project',
      'window.pandaStage.autosave',
      'window.pandaStage.recovery',
    ]) {
      expect(sources).not.toContain(forbidden);
    }
    // Product Preview uses the validated audio metadata/read seams and the existing image read seam.
    expect(overlay).not.toContain('window.pandaStage.');
    expect(images).toContain('window.pandaStage.assets.readCanvasImage');
    expect(images).not.toContain('readThumbnail');
    expect(audio).toContain('window.pandaStage.assets.readAudio');
    expect(audio).toContain('window.pandaStage.assets.getAudioInfo');
    expect(sources.match(/window\.pandaStage\.[a-zA-Z.]+/gu)).toEqual([
      'window.pandaStage.assets.readAudio',
      'window.pandaStage.assets.getAudioInfo',
      'window.pandaStage.assets.readCanvasImage',
    ]);
  });

  it('owns only its local playback state and no second project tree', () => {
    const overlay = readSource(OVERLAY_PATH);

    expect(overlay).toContain('const [timeMs, setTimeMs] = useState(() => clampProductPreviewTime(initialTimeMs,');
    expect(overlay).toContain('initialTimeMs = 0,');
    expect(overlay).toContain(
      'const [range, setRange] = useState<ProductPreviewRange>(initialRange)',
    );
    expect(overlay).toContain('durationMs: projectDurationMs(project)');
    expect(overlay).toContain('mapProjectTime(');
    // Project data arrives as a read-only prop; the overlay does not subscribe.
    expect(overlay).not.toContain('useSyncExternalStore');
    expect(overlay).toContain('project: Project;');
    expect(overlay).toContain('shotId: string | null;');
  });

  it('drives one subordinate Shot-local mixer independently of the subtitle winner', () => {
    const overlay = readSource(OVERLAY_PATH);

    expect(overlay).toContain('const audioInput = useMemo(');
    expect(overlay.match(/useProductPreviewAudio\(/gu)).toHaveLength(1);
    expect(overlay).toContain('const intentionallySilent = Boolean(outputLayerId || suppressAudio);');
    expect(overlay).toContain('const audioController = useProductPreviewAudio(intentionallySilent ? null : audioInput, mediaSource?.audio, intentionallySilent);');
    const audio = readSource(AUDIO_PATH);
    expect(audio).toContain('private planFor(');
    expect(audio).toContain('const position = this.masterPosition(snapshot, input);');
    expect(audio).toContain('for (const clip of resolveCompositionAudioClips(input.project, shot))');
    expect(audio).toContain('clipEndMasterMs <= position || clipStartMasterMs >= horizon');
    expect(overlay).not.toContain('activeDialogueId: activeCue?.id ?? null');
    const audioCall = overlay.slice(overlay.indexOf('const audioInput = useMemo('), overlay.indexOf('const audioController = useProductPreviewAudio('));
    expect(audioCall).toContain('readMasterSnapshot');
    expect(audioCall).not.toContain('timeMs: activeShotTimeMs');
    expect(overlay).toContain('playing,');
    expect(overlay).toContain('seekRevision,');
    expect(overlay).toContain('resolveProductPreviewTransportAction(');
    expect(overlay).not.toContain('setInterval(');
    expect(overlay).not.toContain('new Audio(');
    expect(overlay).toContain('data-testid="product-preview-audio-warning"');
    expect(overlay).toContain('data-testid="product-preview-replay"');
    expect(overlay).toContain('data-testid="product-preview-range"');
    expect(overlay).toContain("{ value: 'project', label: '整个项目' }");
    expect(overlay).toContain("{ value: 'shot', label: '当前镜头' }");
  });

  it('synchronizes prepared audio at the master anchor and cancels on the transport event', () => {
    const overlay = readSource(OVERLAY_PATH);
    const commitStart = overlay.indexOf('const commitTransportState = useCallback(');
    const commitEnd = overlay.indexOf('const pauseAtCurrentClock', commitStart);
    const commit = overlay.slice(commitStart, commitEnd);
    const anchor = commit.indexOf('playbackClockAnchorRef.current = next.playing');
    const immediateSync = commit.indexOf('audioController.syncImmediately(');
    const immediateCancel = commit.indexOf('audioController.cancelPlaybackImmediately()');

    expect(anchor).toBeGreaterThanOrEqual(0);
    expect(immediateSync).toBeGreaterThan(anchor);
    expect(immediateCancel).toBeGreaterThan(anchor);
    expect(commit).toContain('seekRevision: nextSeekRevision');
    expect(immediateCancel).toBeLessThan(commit.indexOf('setPlaying(next.playing)'));
  });

  it('interrupts the old clock before Replay waits for audio preparation', () => {
    const overlay = readSource(OVERLAY_PATH);
    const actionStart = overlay.indexOf('const applyTransportAction = useCallback(');
    const actionEnd = overlay.indexOf('const switchPreviewRange', actionStart);
    const action = overlay.slice(actionStart, actionEnd);
    const replayGuard = action.indexOf("if (action.type === 'replay')");
    const replayStop = action.indexOf('playing: false, repositionAudio: false', replayGuard);
    const verification = action.indexOf('await validateSoundAudition(auditionVersion)');
    const preparation = action.indexOf('await audioController.prepareForPlayback(next.timeMs)');
    const closeStart = overlay.indexOf('const closePreview = useCallback(');
    const closeEnd = overlay.indexOf('const applyTransportAction', closeStart);
    const close = overlay.slice(closeStart, closeEnd);

    expect(replayGuard).toBeGreaterThanOrEqual(0);
    expect(replayStop).toBeGreaterThan(replayGuard);
    expect(verification).toBeGreaterThan(replayStop);
    expect(preparation).toBeGreaterThan(verification);
    expect(replayStop).toBeLessThan(preparation);
    expect(close.indexOf('audioController.cancelPlaybackImmediately()'))
      .toBeLessThan(close.indexOf('onClose()'));
    expect(action).toContain('requestId !== playbackStartRequestRef.current');
    expect(action).toContain("preparation.reason === 'cancelled'");
  });

  it('shows a Chinese empty state when the project has no shot', () => {
    const overlay = readSource(OVERLAY_PATH);

    expect(overlay).toContain('data-testid="product-preview-empty"');
    expect(overlay).toContain('当前项目还没有可预览的镜头');
    expect(overlay).toContain(
      '请先在镜头管理中创建一个镜头，然后再打开产品预览。',
    );
    expect(overlay).toMatch(
      /shot === null \?[\s\S]*?product-preview-empty/u,
    );
  });

  it('exposes a read-only transport and states the no-dirty guarantee', () => {
    const overlay = readSource(OVERLAY_PATH);

    for (const selector of [
      'data-testid="product-preview-overlay"',
      'data-testid="product-preview-play-pause"',
      'data-testid="product-preview-play"',
      'data-testid="product-preview-pause"',
      'data-testid="product-preview-stop"',
      'data-testid="product-preview-replay"',
      'data-testid="product-preview-scrubber"',
      'data-testid="product-preview-timecode"',
      'data-testid="product-preview-close"',
    ]) {
      expect(overlay).toContain(selector);
    }
    expect(overlay).toMatch(
      /type:\s*playbackClockAnchorRef\.current\s*\|\|\s*playbackStartPendingRef\.current\s*\?\s*'pause'\s*:\s*'play'/u,
    );
    expect(overlay).toContain("role={embedded ? 'region' : 'dialog'}");
    expect(overlay).toContain('aria-modal={embedded ? undefined : previewSurfaceActive}');
  });

  it('uses bounded originals in a compact contain-style player shell', () => {
    const overlay = readSource(OVERLAY_PATH);
    const images = readSource(IMAGES_PATH);
    const styles = readSource('src/renderer/styles.css');

    expect(overlay).toContain('useProductPreviewImages(');
    expect(overlay).toContain('data-preview-image-source="bounded-original"');
    expect(overlay).toContain('data-preview-stage-fit="contain"');
    expect(overlay).toContain('className="product-preview-player"');
    expect(images).toContain('ProductPreviewImageSession');
    expect(images).toContain('new Blob([response.bytes]');
    expect(images).toContain('this.revokeObjectUrl(objectUrl)');
    expect(styles).toContain('--product-preview-stage-width');
    expect(styles).toContain('aspect-ratio: 16 / 9');
    expect(styles).toContain('grid-template-columns: auto minmax(0, 1fr) auto');
    expect(styles).toMatch(
      /\.product-preview-hint\.product-preview-warning\s*\{[\s\S]*?position:\s*absolute/u,
    );
  });

  it('routes structured Stage image failures through Preview-owned S03 fallback rules', () => {
    const overlay = readSource(OVERLAY_PATH);
    const previewModel = readSource('src/renderer/shell/productPreviewModel.ts');
    const stage = readSource('src/renderer/stage/stageImageResourceSession.ts');

    expect(overlay).toContain(
      'onImageResourceFailure={handleImageResourceFailure}',
    );
    expect(overlay).toContain('failure.partId === rule.partId');
    expect(overlay).toContain('failure.assetId === rule.sourceAssetId');
    expect(overlay).toContain('data-preview-stage-failures=');
    expect(previewModel).toContain('isProductPreviewMouthFallbackFailure');
    expect(stage).toContain("image.onerror = () => {");
    expect(stage).toContain("'decode'");
  });

  it('places a flat, persistently selected range control above the Stage', () => {
    const overlay = readSource(OVERLAY_PATH);
    const styles = readSource(
      'src/renderer/styles/shell/product-preview/whole-project-preview.css',
    );
    const baseStyles = readSource(
      'src/renderer/styles/shell/product-preview/product-preview.css',
    );

    expect(overlay.indexOf('data-testid="product-preview-range"')).toBeLessThan(
      overlay.indexOf('className="product-preview-stage"'),
    );
    expect(styles).toMatch(
      /\.product-preview-transport-meta\s*\{[\s\S]*?width:\s*100%;/u,
    );
    expect(styles).toMatch(
      /\.product-preview-range-control\s*\{[\s\S]*?width:\s*max-content;[\s\S]*?margin-inline:\s*auto;/u,
    );
    expect(baseStyles).toMatch(
      /\.product-preview-frame\s*\{[\s\S]*?padding:\s*12px 14px;/u,
    );
    expect(baseStyles).toMatch(
      /\.product-preview-close\s*\{[\s\S]*?position:\s*absolute;[\s\S]*?top:\s*8px;[\s\S]*?right:\s*10px;/u,
    );
    expect(styles).toMatch(
      /\.product-preview-range-control\s*\{[\s\S]*?padding:\s*0;[\s\S]*?border:\s*0;[\s\S]*?background:\s*transparent;/u,
    );
    expect(styles).toMatch(
      /\.product-preview-range-control[\s\S]*?button\.ui-segmented-tabs__item--selected\[data-ui-variant='secondary'\]\s*\{[\s\S]*?--ui-color-selected-border[\s\S]*?--ui-color-selected-surface[\s\S]*?--ui-color-text-primary/u,
    );
  });

  it('keeps the Editor visible until the real Preview handoff is committed', () => {
    const overlay = readSource(OVERLAY_PATH);
    const stageRenderer = readSource('src/renderer/stage/StageRenderer.tsx');
    const styles = readSource(
      'src/renderer/styles/shell/product-preview/product-preview.css',
    );
    const surfaceStyles = readSource(
      'src/renderer/styles/shell/product-preview/whole-project-preview.css',
    );

    expect(overlay).toContain(
      "useState<ProductPreviewInitialReadiness>('preparing')",
    );
    expect(overlay).toContain('const [playing, setPlaying] = useState(false)');
    expect(overlay).toContain(
      'data-preview-data-ready={String(initialReadiness === \'ready\')}',
    );
    expect(overlay).toContain('data-preview-readiness={initialReadiness}');
    expect(overlay).toContain('data-preview-handoff={handoffPhase}');
    expect(overlay).toContain('data-preview-reveal={revealPhase}');
    expect(overlay).toContain('data-preview-surface={previewSurfaceActive');
    expect(overlay).toContain('data-testid="product-preview-warmup-status"');
    expect(overlay).toContain('data-testid="product-preview-cancel"');
    expect(overlay).toContain('onReady={');
    expect(overlay).toContain('handleInitialStageReady');
    expect(overlay).toContain('onError={handleInitialStageError}');
    expect(overlay).toContain('scheduleProductPreviewPaintFence(');
    expect(overlay).toContain('scheduleProductPreviewWarmupStatus(');
    expect(overlay).toContain('advanceProductPreviewHandoffPhase');
    expect(overlay).toContain('onHandoffReady();');
    expect(overlay).toContain('canStartProductPreviewPlayback(');
    expect(overlay).toContain('shouldStartProductPreviewAutoplay({');
    expect(overlay).toContain('const initialAutoplayConsumedRef = useRef(false);');
    expect(overlay).toContain('const playbackStartPendingRef = useRef(false);');
    expect(overlay).toContain('playbackClockAnchorRef.current || playbackStartPendingRef.current');
    expect(overlay).toContain('!initialAutoplayConsumedRef.current &&');
    expect(overlay).toContain('autoplayConsumed: initialAutoplayConsumedRef.current');
    expect(overlay).toContain('audioController.prepareForPlayback(next.timeMs).then((preparation) => {');
    expect(overlay).toContain('preparation.reason === \'cancelled\'');
    expect(overlay).toContain('initialAutoplayConsumedRef.current = true;');
    expect(overlay).toContain('const readMasterSnapshot = useCallback(');
    expect(overlay).toContain('resolveProductPreviewClockTime(anchor, sampledAtMs, durationMs)');
    expect(overlay).toContain('clockGeneration: playbackClockGenerationRef.current');
    expect(stageRenderer).toContain('data-layer-visual-state-json={');
    expect(stageRenderer).toMatch(
      /data-layer-visual-state-json=\{\s*showStageLabel\s*&&\s*emitStageDebug\s*\?\s*JSON\.stringify/u,
    );
    expect(stageRenderer).toContain('activeFace: visual?.activeFace');
    expect(overlay).toMatch(
      /initialReadinessError[\s\S]*?编辑器保持不变/u,
    );
    expect(styles).toContain(
      ".product-preview-overlay[data-preview-surface='warming']",
    );
    expect(styles).toContain('background: transparent;');
    expect(surfaceStyles).toMatch(
      /\.product-preview-overlay\[data-preview-surface='active'\]\s*\{\s*background:\s*var\(--ui-color-surface-app\);\s*\}/u,
    );
    expect(surfaceStyles).toMatch(
      /\.editor-layout\[data-preview-surface-active='true'\]\s*>\s*\.editor-top-region,\s*\.editor-layout\[data-preview-surface-active='true'\]\s*>\s*\.editor-body\s*\{\s*visibility:\s*hidden;/u,
    );
    expect(surfaceStyles).not.toMatch(
      /\.editor-layout\[data-preview-surface-active='true'\]\s*\{\s*visibility:\s*hidden/u,
    );
    expect(styles).toMatch(
      /\.product-preview-overlay\[data-preview-surface='warming'\][\s\S]*?pointer-events:\s*auto;/u,
    );
    expect(styles).toContain(
      ".product-preview-overlay[data-preview-surface='warming'] .product-preview-frame",
    );
    expect(styles).toContain('visibility: hidden;');
    expect(styles).not.toContain('.product-preview-curtain');
    expect(styles).not.toContain('transition: opacity');
    expect(overlay).not.toContain('setInterval(');
    expect(overlay).toContain('shouldBlockProductPreviewWarmupKeyboard(');
    expect(overlay).toContain(
      "window.addEventListener('keydown', onKeyDown, true)",
    );
    expect(overlay).toContain('event.stopPropagation();');
  });

  it('holds the last valid frame while the bounded next-shot images finish', () => {
    const overlay = readSource(OVERLAY_PATH);
    const images = readSource(IMAGES_PATH);

    expect(overlay).toContain('const lastReadyVisual = useRef');
    expect(overlay).toContain("assets.status === 'loading' ? lastReadyVisual.current : null");
    expect(overlay).toContain('data-preview-visual-state={previewVisualState}');
    expect(overlay).toMatch(
      /heldVisual \? \([\s\S]*?<CanvasStage/u,
    );
    expect(images).toContain('nextAssetIds');
    expect(images).toContain('this.entries.get(descriptor.key) !== entry');
    expect(images).toContain('session.commitScope(');
    const heldStart = overlay.indexOf(') : heldVisual ? (');
    const heldEnd = overlay.indexOf('/>', heldStart);
    expect(heldStart).toBeGreaterThan(-1);
    expect(heldEnd).toBeGreaterThan(heldStart);
    const heldStage = overlay.slice(heldStart, heldEnd);
    expect(heldStage).toContain('evaluatedShot={heldVisual.evaluatedShot}');
    expect(heldStage).not.toMatch(/transitionWeights|crossfade|fade-to-black|wipe|slide transition|zoom transition/iu);
    expect(images).not.toMatch(/crossfade|fade-to-black|wipe|slide transition|zoom transition/iu);
  });

  it('is mounted only while open so no hidden DOM survives closing', () => {
    const shell = readSource(SHELL_PATH);

    expect(shell.match(/<ProductPreviewOverlay/gu)).toHaveLength(1);
    expect(shell).toMatch(
      /productPreviewOpen && !staleEditorialPreview \? \(\s*<ProductPreviewOverlay/u,
    );
    expect(shell).toContain(
      'const [productPreviewOpen, setProductPreviewOpen] = useState(false)',
    );
    expect(shell).toContain(
      'const [productPreviewSurfaceActive, setProductPreviewSurfaceActive]',
    );
    expect(shell).toContain('const commitProductPreviewSurface = useCallback');
    expect(shell).toContain('onHandoffReady={commitProductPreviewSurface}');
    expect(shell).toContain(
      "data-preview-surface-active={productPreviewSurfaceActive ? 'true' : 'false'}",
    );
    expect(shell).toContain('productPreviewOpenerRef.current =');
    expect(shell).toContain(
      'opener.element.focus({ preventScroll: true })',
    );
    expect(shell).toContain('opener.sessionId !== sessionId');
    expect(shell).toContain('currentIdentity.projectId !== opener.projectId');
    expect(shell).toContain('!opener.element.isConnected');
    expect(shell).not.toContain(
      'onHandoffReady={() => setProductPreviewSurfaceActive(true)}',
    );
    expect(shell).toContain('surfaceActive={productPreviewSurfaceActive}');
    expect(shell).not.toContain('hidden={!productPreviewOpen}');
    expect(shell).not.toContain("display: 'none'");
  });

  it('keeps separate editor playback and product preview entries', () => {
    const topBar = readSource(TOP_BAR_PATH);

    expect(topBar).not.toContain('product-preview-placeholder');
    expect(topBar).not.toContain('产品预览（后续阶段启用）');
    expect(topBar).toContain('data-testid="quick-action-play"');
    expect(topBar).toContain('aria-pressed={playing}');
    expect(topBar).toContain('onClick={onPlaybackToggle ?? onPreview}');
    expect(topBar).toContain('data-testid="quick-action-preview"');
    expect(topBar).toContain('disabled={previewDisabled} onSelect={onPreview}');
  });
});
