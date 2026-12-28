import { useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  GRID_ARRAY_DEFAULT_COLS,
  GRID_ARRAY_DEFAULT_ROWS,
  GRID_ARRAY_DEFAULT_SPACING_X,
  GRID_ARRAY_DEFAULT_SPACING_Y,
  GRID_ARRAY_MAX_INSTANCES,
  PROJECT_HEIGHT,
  PROJECT_WIDTH,
  RADIAL_ARRAY_DEFAULT_RADIUS,
  RADIAL_ARRAY_DEFAULT_START_ANGLE_DEG,
  STATIC_ARRAY_DEFAULT_COUNT,
  STATIC_ARRAY_MAX_COUNT,
  STATIC_ARRAY_MIN_COUNT,
  isFlaGraphicDefinition,
  normalizeGeneratedStagePoint,
  samplePathArrayLayout,
  sampleRadialArrayLayout,
  type CubicBezier2D,
  type GridArrayInput,
  type Layer,
  type PathArrayInput,
  type Point,
  type Project,
  type RadialArrayInput,
  type StaticArrayOrientationMode,
} from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { layerStore } from '../../stores/layerStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import type { StaticArrayStageDraft, StaticArrayHandle } from '../canvas/StaticArrayStageOverlay';

export interface GridArrayPanelProps {
  onCancel(): void;
  onPreview?(project: Project, timeMs: number): void;
  onStageDraft?(draft: StaticArrayStageDraft | null): void;
  onApplied?(layers: readonly Layer[]): void;
  targetLayerId?: string;
  initialTimeMs?: number;
  suspended?: boolean;
}

export type StaticArrayMode = 'grid' | 'radial' | 'path';

interface GridArrayTarget {
  readonly key: string;
  readonly projectInstanceId: number | null;
  readonly projectId: string;
  readonly projectRoot: string;
  readonly shotId: string;
  readonly layer: Layer;
}

type GridArrayTargetState =
  | { readonly ok: true; readonly target: GridArrayTarget }
  | { readonly ok: false; readonly message: string };

interface GridArrayDraft {
  readonly rows: string;
  readonly cols: string;
  readonly spacingX: string;
  readonly spacingY: string;
}

interface RadialArrayDraft {
  readonly targetKey: string;
  readonly count: string;
  readonly centerX: string;
  readonly centerY: string;
  readonly radius: string;
  readonly startAngleDeg: string;
  readonly orientation: StaticArrayOrientationMode;
}

interface PathArrayDraft {
  readonly targetKey: string;
  readonly count: string;
  readonly p0x: string;
  readonly p0y: string;
  readonly p1x: string;
  readonly p1y: string;
  readonly p2x: string;
  readonly p2y: string;
  readonly p3x: string;
  readonly p3y: string;
  readonly orientation: StaticArrayOrientationMode;
}

type ParsedGridArrayDraft =
  | { readonly ok: true; readonly input: GridArrayInput }
  | { readonly ok: false; readonly message: string };

type ParsedRadialArrayDraft =
  | { readonly ok: true; readonly input: RadialArrayInput }
  | { readonly ok: false; readonly message: string };

type ParsedPathArrayDraft =
  | { readonly ok: true; readonly input: PathArrayInput }
  | { readonly ok: false; readonly message: string };

const POSITIVE_INT_PATTERN = /^\d+$/u;

const MODE_OPTIONS: readonly { readonly mode: StaticArrayMode; readonly label: string; readonly testId: string }[] = [
  { mode: 'grid', label: '矩形', testId: 'array-mode-grid' },
  { mode: 'radial', label: '径向', testId: 'array-mode-radial' },
  { mode: 'path', label: '沿路径', testId: 'array-mode-path' },
] as const;

function resolveGridArrayTarget(
  snapshot = editorProjectStore.getSnapshot(),
  shotId = shotStore.getCurrentShotId(),
  selectedLayerId = selectionStore.getSelectedLayerId(),
): GridArrayTargetState {
  if (!snapshot || !shotId) {
    return { ok: false, message: '请先打开项目并选择镜头。' };
  }
  const shot = snapshot.project.shots.find((candidate) => candidate.id === shotId);
  const layer = shot?.layers.find((candidate) => candidate.id === selectedLayerId);
  if (!shot || !layer) return { ok: false, message: '请选择一张图片或一个 FLA 图形动画图层。' };
  if (shot.backgroundLayerId === layer.id) {
    return { ok: false, message: '背景图层不能执行排兵布阵。' };
  }
  const source = layer.source;
  if (source.kind === 'asset') {
    if (!snapshot.project.assets.some(({ id, kind }) => id === source.assetId && kind === 'image')) {
      return { ok: false, message: '图片素材不可用。' };
    }
    if (layer.parentLayerId || layer.parentKeys?.length || layer.parentSpaceOffset || layer.cameraSpace === 'screen') {
      return { ok: false, message: '排列舞台图片时，请选择未绑定父层的舞台图层。' };
    }
  } else if (source.kind !== 'animation' || !layer.animationPlayback ||
    !snapshot.project.animations.some((definition) =>
      definition.id === source.animationId && isFlaGraphicDefinition(definition))) {
    return { ok: false, message: '排兵布阵支持图片和 FLA 图形动画图层。' };
  }
  if (layer.locked) {
    return { ok: false, message: `图层“${layer.name}”已锁定，请先解锁。` };
  }
  const projectInstanceId = editorProjectStore.getProjectInstanceId();
  return {
    ok: true,
    target: {
      key: JSON.stringify([
        projectInstanceId,
        snapshot.project.id,
        snapshot.projectRoot,
        shot.id,
        layer.id,
      ]),
      projectInstanceId,
      projectId: snapshot.project.id,
      projectRoot: snapshot.projectRoot,
      shotId: shot.id,
      layer,
    },
  };
}

function parsePositiveInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed || !POSITIVE_INT_PATTERN.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function parseFinite(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

function parsePositiveFinite(raw: string): number | null {
  const value = parseFinite(raw);
  return value !== null && value > 0 ? value : null;
}

function isStagePoint(point: Point): boolean {
  return (
    Number.isFinite(point.x) &&
    Number.isFinite(point.y) &&
    point.x >= 0 &&
    point.x <= PROJECT_WIDTH &&
    point.y >= 0 &&
    point.y <= PROJECT_HEIGHT
  );
}

function roundCoord(value: number): number {
  return Math.round(value * 10) / 10;
}

function buildDefaultRadialDraft(target: GridArrayTarget | null): RadialArrayDraft {
  const cx = target ? roundCoord(target.layer.x) : PROJECT_WIDTH / 2;
  const cy = target ? roundCoord(target.layer.y) : PROJECT_HEIGHT / 2;
  return {
    targetKey: target?.key ?? '',
    count: String(STATIC_ARRAY_DEFAULT_COUNT),
    centerX: String(cx),
    centerY: String(cy),
    radius: String(RADIAL_ARRAY_DEFAULT_RADIUS),
    startAngleDeg: String(RADIAL_ARRAY_DEFAULT_START_ANGLE_DEG),
    orientation: 'keep',
  };
}

function buildDefaultPathDraft(target: GridArrayTarget | null): PathArrayDraft {
  const x0 = target ? roundCoord(target.layer.x) : 400;
  const y0 = target ? roundCoord(target.layer.y) : 300;
  const spanX = x0 + 480 <= PROJECT_WIDTH ? 480 : -Math.min(480, x0);
  const x3 = roundCoord(Math.min(PROJECT_WIDTH, Math.max(0, x0 + (spanX === 0 ? 480 : spanX))));
  const arcY = roundCoord(y0 - 160 >= 0 ? y0 - 160 : Math.min(PROJECT_HEIGHT, y0 + 160));
  const x1 = roundCoord(x0 + (x3 - x0) / 3);
  const x2 = roundCoord(x0 + ((x3 - x0) * 2) / 3);
  return {
    targetKey: target?.key ?? '',
    count: String(STATIC_ARRAY_DEFAULT_COUNT),
    p0x: String(x0),
    p0y: String(y0),
    p1x: String(x1),
    p1y: String(arcY),
    p2x: String(x2),
    p2y: String(arcY),
    p3x: String(x3),
    p3y: String(y0),
    orientation: 'keep',
  };
}

export function parseGridArrayDraft(
  draft: GridArrayDraft,
  sourceBase?: Point,
  origin?: Point,
): ParsedGridArrayDraft {
  const rows = parsePositiveInt(draft.rows);
  const cols = parsePositiveInt(draft.cols);
  if (rows === null || cols === null) {
    return { ok: false, message: '行数和列数必须是大于等于 1 的整数。' };
  }
  const displaced = Boolean(origin && sourceBase && (origin.x !== sourceBase.x || origin.y !== sourceBase.y));
  if (rows * cols + Number(displaced) > GRID_ARRAY_MAX_INSTANCES) {
    return {
      ok: false,
      message: `排兵布阵总数不能超过 ${GRID_ARRAY_MAX_INSTANCES} 个（含源图层）。`,
    };
  }
  const spacingX =
    cols > 1 ? parsePositiveFinite(draft.spacingX) : GRID_ARRAY_DEFAULT_SPACING_X;
  if (spacingX === null) {
    return { ok: false, message: '横向间距必须是大于 0 的有效数字。' };
  }
  const spacingY =
    rows > 1 ? parsePositiveFinite(draft.spacingY) : GRID_ARRAY_DEFAULT_SPACING_Y;
  if (spacingY === null) {
    return { ok: false, message: '纵向间距必须是大于 0 的有效数字。' };
  }
  const base = origin ?? sourceBase;
  if (base && (rows > 1 || cols > 1 || displaced)) {
    const maxX = base.x + (cols === 1 ? 0 : (cols - 1) * spacingX);
    const maxY = base.y + (rows === 1 ? 0 : (rows - 1) * spacingY);
    if (
      !Number.isFinite(maxX) ||
      !Number.isFinite(maxY) ||
      base.x < 0 ||
      base.y < 0 ||
      maxX > PROJECT_WIDTH ||
      maxY > PROJECT_HEIGHT
    ) {
      return {
        ok: false,
        message: `阵列目标位置超出画布范围（0–${PROJECT_WIDTH}、0–${PROJECT_HEIGHT}），请调整行列、间距或源位置。`,
      };
    }
  }
  return {
    ok: true,
    input: { rows, cols, spacingX, spacingY, ...(displaced ? { origin } : {}) },
  };
}

function parseRadialArrayDraft(draft: RadialArrayDraft): ParsedRadialArrayDraft {
  const count = parsePositiveInt(draft.count);
  if (
    count === null ||
    count < STATIC_ARRAY_MIN_COUNT ||
    count > STATIC_ARRAY_MAX_COUNT
  ) {
    return {
      ok: false,
      message: `副本数量必须是 ${STATIC_ARRAY_MIN_COUNT}–${STATIC_ARRAY_MAX_COUNT} 之间的整数。`,
    };
  }
  const cx = parseFinite(draft.centerX);
  const cy = parseFinite(draft.centerY);
  if (cx === null || cy === null || !isStagePoint({ x: cx, y: cy })) {
    return {
      ok: false,
      message: `圆心坐标必须位于画布范围（0–${PROJECT_WIDTH}、0–${PROJECT_HEIGHT}）内。`,
    };
  }
  const radius = parsePositiveFinite(draft.radius);
  if (radius === null) {
    return { ok: false, message: '半径必须是大于 0 的有效数字。' };
  }
  const startAngleDeg = parseFinite(draft.startAngleDeg);
  if (startAngleDeg === null) {
    return { ok: false, message: '起始角度必须是有限数字。' };
  }
  const samples = sampleRadialArrayLayout({
    count,
    center: { x: cx, y: cy },
    radius,
    startAngleDeg,
    orientation: draft.orientation,
  });
  for (const sample of samples) {
    if (!normalizeGeneratedStagePoint(sample.position)) {
      return {
        ok: false,
        message: `径向阵列目标位置超出画布范围（0–${PROJECT_WIDTH}、0–${PROJECT_HEIGHT}），请调整圆心、半径或数量。`,
      };
    }
  }
  return {
    ok: true,
    input: {
      count,
      center: { x: cx, y: cy },
      radius,
      startAngleDeg,
      orientation: draft.orientation,
    },
  };
}

function parsePathArrayDraft(draft: PathArrayDraft): ParsedPathArrayDraft {
  const count = parsePositiveInt(draft.count);
  if (
    count === null ||
    count < STATIC_ARRAY_MIN_COUNT ||
    count > STATIC_ARRAY_MAX_COUNT
  ) {
    return {
      ok: false,
      message: `副本数量必须是 ${STATIC_ARRAY_MIN_COUNT}–${STATIC_ARRAY_MAX_COUNT} 之间的整数。`,
    };
  }
  const coords = [
    parseFinite(draft.p0x),
    parseFinite(draft.p0y),
    parseFinite(draft.p1x),
    parseFinite(draft.p1y),
    parseFinite(draft.p2x),
    parseFinite(draft.p2y),
    parseFinite(draft.p3x),
    parseFinite(draft.p3y),
  ];
  if (coords.some((value) => value === null)) {
    return { ok: false, message: '路径控制点坐标必须是有效数字。' };
  }
  const curve: CubicBezier2D = {
    p0: { x: coords[0]!, y: coords[1]! },
    p1: { x: coords[2]!, y: coords[3]! },
    p2: { x: coords[4]!, y: coords[5]! },
    p3: { x: coords[6]!, y: coords[7]! },
  };
  if (
    !isStagePoint(curve.p0) ||
    !isStagePoint(curve.p1) ||
    !isStagePoint(curve.p2) ||
    !isStagePoint(curve.p3)
  ) {
    return {
      ok: false,
      message: `路径控制点必须位于画布范围（0–${PROJECT_WIDTH}、0–${PROJECT_HEIGHT}）内。`,
    };
  }
  const sampled = samplePathArrayLayout({
    count,
    curve,
    orientation: draft.orientation,
  });
  if (!sampled.ok) {
    if (sampled.reason === 'degenerate-tangent') {
      return {
        ok: false,
        message: '路径在部分采样点切线退化，无法沿路径切线对齐朝向；请调整控制点或改用“保持朝向”。',
      };
    }
    return {
      ok: false,
      message: '路径长度为 0（退化路径），请设置有效的起止点与控制点。',
    };
  }
  for (const sample of sampled.samples) {
    if (!normalizeGeneratedStagePoint(sample.position)) {
      return {
        ok: false,
        message: `沿路径阵列目标位置超出画布范围（0–${PROJECT_WIDTH}、0–${PROJECT_HEIGHT}），请调整路径控制点或数量。`,
      };
    }
  }
  return {
    ok: true,
    input: {
      count,
      curve,
      orientation: draft.orientation,
    },
  };
}

function clampStagePoint(point: Point): Point {
  return {
    x: roundCoord(Math.max(0, Math.min(PROJECT_WIDTH, point.x))),
    y: roundCoord(Math.max(0, Math.min(PROJECT_HEIGHT, point.y))),
  };
}

export function GridArrayPanel({
  onCancel, onPreview, onApplied, onStageDraft, targetLayerId, initialTimeMs = 0, suspended = false,
}: GridArrayPanelProps): React.JSX.Element {
  const snapshot = useSyncExternalStore(editorProjectStore.subscribePresentation, editorProjectStore.getSnapshot);
  const shotId = useSyncExternalStore(shotStore.subscribe, shotStore.getCurrentShotId);
  const selectedLayerId = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedLayerId);
  const targetState = useMemo(() => resolveGridArrayTarget(snapshot, shotId, targetLayerId ?? selectedLayerId),
    [snapshot, shotId, selectedLayerId, targetLayerId]);
  const activeTarget = targetState.ok ? targetState.target : null;
  const activeTargetKey = activeTarget?.key ?? '';

  const [mode, setMode] = useState<StaticArrayMode>('grid');
  const [rows, setRows] = useState(String(GRID_ARRAY_DEFAULT_ROWS));
  const [cols, setCols] = useState(String(GRID_ARRAY_DEFAULT_COLS));
  const [spacingX, setSpacingX] = useState(String(GRID_ARRAY_DEFAULT_SPACING_X));
  const [spacingY, setSpacingY] = useState(String(GRID_ARRAY_DEFAULT_SPACING_Y));
  const [originOverride, setOriginOverride] = useState<{ readonly key: string; readonly point: Point }>();
  const [radialDraft, setRadialDraft] = useState<RadialArrayDraft>(() => buildDefaultRadialDraft(activeTarget));
  const [pathDraft, setPathDraft] = useState<PathArrayDraft>(() => buildDefaultPathDraft(activeTarget));
  const [status, setStatus] = useState('');
  const [previewTime] = useState(initialTimeMs);

  const origin = originOverride?.key === activeTargetKey ? originOverride.point : undefined;
  const effectiveRadialDraft = useMemo(() =>
    radialDraft.targetKey === activeTargetKey ? radialDraft : buildDefaultRadialDraft(activeTarget),
  [activeTarget, activeTargetKey, radialDraft]);
  const effectivePathDraft = useMemo(() =>
    pathDraft.targetKey === activeTargetKey ? pathDraft : buildDefaultPathDraft(activeTarget),
  [activeTarget, activeTargetKey, pathDraft]);

  const updateRadialDraft = (patch: Partial<RadialArrayDraft>): void => {
    setRadialDraft({ ...effectiveRadialDraft, ...patch });
    setStatus('');
  };
  const updatePathDraft = (patch: Partial<PathArrayDraft>): void => {
    setPathDraft({ ...effectivePathDraft, ...patch });
    setStatus('');
  };

  const parsedRows = parsePositiveInt(rows);
  const parsedCols = parsePositiveInt(cols);
  const spacingXDisabled = !targetState.ok || parsedCols === 1;
  const spacingYDisabled = !targetState.ok || parsedRows === 1;
  const parsedGrid = useMemo(() => parseGridArrayDraft({ rows, cols, spacingX, spacingY }, activeTarget?.layer, origin),
    [activeTarget, cols, origin, rows, spacingX, spacingY]);
  const parsedRadial = useMemo(() => parseRadialArrayDraft(effectiveRadialDraft), [effectiveRadialDraft]);
  const parsedPath = useMemo(() => parsePathArrayDraft(effectivePathDraft), [effectivePathDraft]);

  const revision = snapshot?.revision;
  const stageDraft = useMemo<StaticArrayStageDraft | null>(() => {
    if (!activeTarget || revision === undefined || suspended || !onStageDraft) return null;
    const base = {
      projectInstanceId: activeTarget.projectInstanceId, revision,
      shotId: activeTarget.shotId, layerId: activeTarget.layer.id,
    };
    const handle = (id: string, point: Point, apply: (value: Point) => void): StaticArrayHandle => ({
      id, point,
      move(value) {
        const live = resolveGridArrayTarget(undefined, undefined, targetLayerId);
        if (!live.ok || live.target.key !== activeTarget.key ||
          editorProjectStore.getSnapshot()?.revision !== revision) return;
        apply(clampStagePoint(value));
        setStatus('');
      },
    });
    if (mode === 'grid') {
      const at = origin ?? { x: activeTarget.layer.x, y: activeTarget.layer.y };
      const xSpacing = parsePositiveFinite(spacingX);
      const ySpacing = parsePositiveFinite(spacingY);
      const handles = [handle('origin', at, (point) => setOriginOverride({ key: activeTarget.key, point }))];
      const guides: [Point, Point][] = [];
      if (parsedCols !== 1 && xSpacing !== null) {
        const point = { x: at.x + xSpacing, y: at.y };
        guides.push([at, point]);
        handles.push(handle('spacing-x', point, (p) => setSpacingX(String(Math.max(1, p.x - at.x)))));
      }
      if (parsedRows !== 1 && ySpacing !== null) {
        const point = { x: at.x, y: at.y + ySpacing };
        guides.push([at, point]);
        handles.push(handle('spacing-y', point, (p) => setSpacingY(String(Math.max(1, p.y - at.y)))));
      }
      const samples = parsedGrid.ok ? Array.from({ length: parsedGrid.input.rows }, (_, row) =>
        Array.from({ length: parsedGrid.input.cols }, (_, col) => ({
          x: at.x + col * parsedGrid.input.spacingX, y: at.y + row * parsedGrid.input.spacingY,
        }))).flat() : [];
      return { ...base, handles, samples, guides };
    }
    if (mode === 'radial') {
      const { centerX, centerY, radius, startAngleDeg } = effectiveRadialDraft;
      const cx = parseFinite(centerX); const cy = parseFinite(centerY);
      const r = parsePositiveFinite(radius); const angle = parseFinite(startAngleDeg);
      if (cx === null || cy === null || r === null || angle === null) return null;
      const center = { x: cx, y: cy };
      const radians = angle * Math.PI / 180;
      const edge = { x: cx + r * Math.cos(radians), y: cy + r * Math.sin(radians) };
      const samples = parsedRadial.ok ? sampleRadialArrayLayout(parsedRadial.input).map((sample) => sample.position) : [];
      return {
        ...base, samples, circle: { center, radius: r }, guides: [[center, edge]],
        handles: [
          handle('center', center, (point) => setRadialDraft({
            ...effectiveRadialDraft, centerX: String(point.x), centerY: String(point.y),
          })),
          handle('radius', edge, (point) => setRadialDraft({
            ...effectiveRadialDraft, radius: String(Math.max(1, roundCoord(Math.hypot(point.x - cx, point.y - cy)))),
            startAngleDeg: String(roundCoord(Math.atan2(point.y - cy, point.x - cx) * 180 / Math.PI)),
          })),
        ],
      };
    }
    const handles = (['p0', 'p1', 'p2', 'p3'] as const).map((id) => {
      const x = parseFinite(effectivePathDraft[`${id}x`]);
      const y = parseFinite(effectivePathDraft[`${id}y`]);
      return x === null || y === null ? null : handle(id, { x, y }, (point) => setPathDraft({
        ...effectivePathDraft, [`${id}x`]: String(point.x), [`${id}y`]: String(point.y),
      }));
    });
    if (!parsedPath.ok) return { ...base, handles: handles.filter((item) => item !== null), samples: [] };
    const { curve } = parsedPath.input;
    const sample = samplePathArrayLayout(parsedPath.input);
    return {
      ...base, handles: handles.filter((item) => item !== null), curve,
      guides: [[curve.p0, curve.p1], [curve.p2, curve.p3]],
      samples: sample.ok ? sample.samples.map((item) => item.position) : [],
    };
  }, [
    activeTarget, effectivePathDraft, effectiveRadialDraft, mode, onStageDraft, origin, parsedCols, parsedGrid,
    parsedPath, parsedRadial, parsedRows, revision, spacingX, spacingY, suspended, targetLayerId,
  ]);

  useLayoutEffect(() => { onStageDraft?.(stageDraft); }, [onStageDraft, stageDraft]);
  useLayoutEffect(() => () => onStageDraft?.(null), [onStageDraft]);

  const activeParsed = mode === 'grid' ? parsedGrid : mode === 'radial' ? parsedRadial : parsedPath;
  const canSubmit = !suspended && targetState.ok && activeParsed.ok;
  const feedbackMessage = !targetState.ok ? targetState.message : !activeParsed.ok ? activeParsed.message : status;
  const added = mode === 'grid' && parsedGrid.ok ? parsedGrid.input.rows * parsedGrid.input.cols - Number(!parsedGrid.input.origin)
    : mode === 'radial' && parsedRadial.ok ? parsedRadial.input.count
      : mode === 'path' && parsedPath.ok ? parsedPath.input.count : null;

  function run(kind: 'preview' | 'apply'): void {
    if (!canSubmit || editorProjectStore.getSnapshot() !== snapshot) return;
    const live = resolveGridArrayTarget(undefined, undefined, targetLayerId);
    if (!live.ok || live.target.key !== activeTarget?.key) {
      setStatus('选区或镜头已变化，请确认目标后再生成。');
      return;
    }
    const id = live.target.layer.id;
    const draft = mode === 'grid' && parsedGrid.ok ? { mode, input: parsedGrid.input } as const
      : mode === 'radial' && parsedRadial.ok ? { mode, input: parsedRadial.input } as const
        : mode === 'path' && parsedPath.ok ? { mode, input: parsedPath.input } as const : null;
    if (!draft) return;
    try {
      if (kind === 'preview') onPreview?.(layerStore.previewStaticArray(id, draft), previewTime);
      else {
        const layers = draft.mode === 'grid' ? layerStore.duplicateAnimationLayerGrid(id, draft.input)
          : draft.mode === 'radial' ? layerStore.duplicateAnimationLayerRadial(id, draft.input)
            : layerStore.duplicateAnimationLayerAlongPath(id, draft.input);
        if (layers.length > 0) onApplied?.(layers);
      }
      setStatus('');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : '阵列生成失败。');
    }
  }

  return (
    <form
      aria-label="排兵布阵"
      className="grid-array-panel"
      data-array-mode={mode}
      data-testid="grid-array-panel"
      noValidate
      onSubmit={(event) => { event.preventDefault(); run('apply'); }}
    >
      <div
        aria-label="阵列模式"
        className="project-tools-view-mode-segmented"
        data-testid="array-mode-selector"
        role="group"
      >
        {MODE_OPTIONS.map((option) => (
          <button
            aria-pressed={mode === option.mode}
            data-testid={option.testId}
            disabled={suspended}
            key={option.mode}
            onClick={() => {
              setMode(option.mode);
              setStatus('');
            }}
            type="button"
          >
            {option.label}
          </button>
        ))}
      </div>

      {mode === 'grid' ? (
        <div className="grid-array-fields">
          <label className="grid-array-field">
            <span>行数</span>
            <input
              aria-label="行数"
              data-testid="grid-array-rows"
              disabled={suspended || !targetState.ok}
              inputMode="numeric"
              min={1}
              max={GRID_ARRAY_MAX_INSTANCES}
              onChange={(event) => {
                setRows(event.target.value);
                setStatus('');
              }}
              step={1}
              type="number"
              value={rows}
            />
          </label>
          <label className="grid-array-field">
            <span>列数</span>
            <input
              aria-label="列数"
              data-testid="grid-array-cols"
              disabled={suspended || !targetState.ok}
              inputMode="numeric"
              min={1}
              max={GRID_ARRAY_MAX_INSTANCES}
              onChange={(event) => {
                setCols(event.target.value);
                setStatus('');
              }}
              step={1}
              type="number"
              value={cols}
            />
          </label>
          <label className="grid-array-field">
            <span>横向间距</span>
            <input
              aria-label="横向间距"
              data-testid="grid-array-spacing-x"
              disabled={suspended || spacingXDisabled}
              inputMode="decimal"
              min={1}
              onChange={(event) => {
                setSpacingX(event.target.value);
                setStatus('');
              }}
              step={1}
              type="number"
              value={spacingX}
            />
          </label>
          <label className="grid-array-field">
            <span>纵向间距</span>
            <input
              aria-label="纵向间距"
              data-testid="grid-array-spacing-y"
              disabled={suspended || spacingYDisabled}
              inputMode="decimal"
              min={1}
              onChange={(event) => {
                setSpacingY(event.target.value);
                setStatus('');
              }}
              step={1}
              type="number"
              value={spacingY}
            />
          </label>
        </div>
      ) : mode === 'radial' ? (
        <div className="grid-array-fields">
          <label className="grid-array-field">
            <span>数量</span>
            <input
              aria-label="副本数量"
              data-testid="radial-array-count"
              disabled={suspended || !targetState.ok}
              inputMode="numeric"
              min={STATIC_ARRAY_MIN_COUNT}
              max={STATIC_ARRAY_MAX_COUNT}
              onChange={(event) => updateRadialDraft({ count: event.target.value })}
              step={1}
              type="number"
              value={effectiveRadialDraft.count}
            />
          </label>
          <label className="grid-array-field">
            <span>半径</span>
            <input
              aria-label="半径"
              data-testid="radial-array-radius"
              disabled={suspended || !targetState.ok}
              inputMode="decimal"
              min={1}
              onChange={(event) => updateRadialDraft({ radius: event.target.value })}
              step={10}
              type="number"
              value={effectiveRadialDraft.radius}
            />
          </label>
          <label className="grid-array-field">
            <span>圆心 X</span>
            <input
              aria-label="圆心 X"
              data-testid="radial-array-center-x"
              disabled={suspended || !targetState.ok}
              inputMode="decimal"
              onChange={(event) => updateRadialDraft({ centerX: event.target.value })}
              type="number"
              value={effectiveRadialDraft.centerX}
            />
          </label>
          <label className="grid-array-field">
            <span>圆心 Y</span>
            <input
              aria-label="圆心 Y"
              data-testid="radial-array-center-y"
              disabled={suspended || !targetState.ok}
              inputMode="decimal"
              onChange={(event) => updateRadialDraft({ centerY: event.target.value })}
              type="number"
              value={effectiveRadialDraft.centerY}
            />
          </label>
          <label className="grid-array-field">
            <span>起始角度</span>
            <input
              aria-label="起始角度"
              data-testid="radial-array-start-angle"
              disabled={suspended || !targetState.ok}
              inputMode="decimal"
              onChange={(event) => updateRadialDraft({ startAngleDeg: event.target.value })}
              step={15}
              type="number"
              value={effectiveRadialDraft.startAngleDeg}
            />
          </label>
          <label className="grid-array-field">
            <span>朝向</span>
            <select
              aria-label="朝向"
              data-testid="radial-array-orientation"
              disabled={suspended || !targetState.ok}
              onChange={(event) =>
                updateRadialDraft({
                  orientation: event.target.value as StaticArrayOrientationMode,
                })
              }
              value={effectiveRadialDraft.orientation}
            >
              <option value="keep">保持朝向</option>
              <option value="align">沿径向朝外</option>
            </select>
          </label>
        </div>
      ) : (
        <div className="grid-array-fields">
          <label className="grid-array-field">
            <span>数量</span>
            <input
              aria-label="副本数量"
              data-testid="path-array-count"
              disabled={suspended || !targetState.ok}
              inputMode="numeric"
              min={STATIC_ARRAY_MIN_COUNT}
              max={STATIC_ARRAY_MAX_COUNT}
              onChange={(event) => updatePathDraft({ count: event.target.value })}
              step={1}
              type="number"
              value={effectivePathDraft.count}
            />
          </label>
          <label className="grid-array-field">
            <span>朝向</span>
            <select
              aria-label="朝向"
              data-testid="path-array-orientation"
              disabled={suspended || !targetState.ok}
              onChange={(event) =>
                updatePathDraft({
                  orientation: event.target.value as StaticArrayOrientationMode,
                })
              }
              value={effectivePathDraft.orientation}
            >
              <option value="keep">保持朝向</option>
              <option value="align">沿路径切线</option>
            </select>
          </label>
          <label className="grid-array-field">
            <span>P0 X</span>
            <input
              aria-label="起点 X"
              data-testid="path-array-p0-x"
              disabled={suspended || !targetState.ok}
              inputMode="decimal"
              onChange={(event) => updatePathDraft({ p0x: event.target.value })}
              type="number"
              value={effectivePathDraft.p0x}
            />
          </label>
          <label className="grid-array-field">
            <span>P0 Y</span>
            <input
              aria-label="起点 Y"
              data-testid="path-array-p0-y"
              disabled={suspended || !targetState.ok}
              inputMode="decimal"
              onChange={(event) => updatePathDraft({ p0y: event.target.value })}
              type="number"
              value={effectivePathDraft.p0y}
            />
          </label>
          <label className="grid-array-field">
            <span>P1 X</span>
            <input
              aria-label="控制点1 X"
              data-testid="path-array-p1-x"
              disabled={suspended || !targetState.ok}
              inputMode="decimal"
              onChange={(event) => updatePathDraft({ p1x: event.target.value })}
              type="number"
              value={effectivePathDraft.p1x}
            />
          </label>
          <label className="grid-array-field">
            <span>P1 Y</span>
            <input
              aria-label="控制点1 Y"
              data-testid="path-array-p1-y"
              disabled={suspended || !targetState.ok}
              inputMode="decimal"
              onChange={(event) => updatePathDraft({ p1y: event.target.value })}
              type="number"
              value={effectivePathDraft.p1y}
            />
          </label>
          <label className="grid-array-field">
            <span>P2 X</span>
            <input
              aria-label="控制点2 X"
              data-testid="path-array-p2-x"
              disabled={suspended || !targetState.ok}
              inputMode="decimal"
              onChange={(event) => updatePathDraft({ p2x: event.target.value })}
              type="number"
              value={effectivePathDraft.p2x}
            />
          </label>
          <label className="grid-array-field">
            <span>P2 Y</span>
            <input
              aria-label="控制点2 Y"
              data-testid="path-array-p2-y"
              disabled={suspended || !targetState.ok}
              inputMode="decimal"
              onChange={(event) => updatePathDraft({ p2y: event.target.value })}
              type="number"
              value={effectivePathDraft.p2y}
            />
          </label>
          <label className="grid-array-field">
            <span>P3 X</span>
            <input
              aria-label="终点 X"
              data-testid="path-array-p3-x"
              disabled={suspended || !targetState.ok}
              inputMode="decimal"
              onChange={(event) => updatePathDraft({ p3x: event.target.value })}
              type="number"
              value={effectivePathDraft.p3x}
            />
          </label>
          <label className="grid-array-field">
            <span>P3 Y</span>
            <input
              aria-label="终点 Y"
              data-testid="path-array-p3-y"
              disabled={suspended || !targetState.ok}
              inputMode="decimal"
              onChange={(event) => updatePathDraft({ p3y: event.target.value })}
              type="number"
              value={effectivePathDraft.p3y}
            />
          </label>
        </div>
      )}

      {mode === 'grid' && origin && (
        <details>
          <summary>阵列起点精调</summary>
          <div className="grid-array-fields">
            {(['x', 'y'] as const).map((axis) => <label key={axis} className="grid-array-field">
              <span>{`起点 ${axis.toUpperCase()}`}</span>
              <input type="number" value={origin[axis]} disabled={suspended}
                onChange={(event) => {
                  const value = parseFinite(event.target.value);
                  if (value !== null) setOriginOverride({ key: activeTargetKey, point: { ...origin, [axis]: value } });
                }} />
            </label>)}
            <Button type="button" disabled={suspended} onClick={() => setOriginOverride(undefined)}>恢复从模板摆放</Button>
          </div>
        </details>
      )}
      {!feedbackMessage && added !== null && <output className="grid-array-status">
        {`新增 ${added} 层 · 含模板共 ${added + 1} 层`}
      </output>}
      {feedbackMessage ? (
        <output
          className="grid-array-status"
          data-testid="grid-array-status"
          role="alert"
        >
          {feedbackMessage}
        </output>
      ) : null}

      <div className="grid-array-actions">
        {onPreview && <Button type="button" disabled={!canSubmit} onClick={() => run('preview')}>预览</Button>}
        <Button
          data-testid="grid-array-submit"
          disabled={!canSubmit}
          type="submit"
          variant="primary"
        >
          生成阵列
        </Button>
        <Button
          data-testid="grid-array-cancel"
          onClick={onCancel}
          type="button"
          variant="secondary"
        >
          取消
        </Button>
      </div>
    </form>
  );
}
