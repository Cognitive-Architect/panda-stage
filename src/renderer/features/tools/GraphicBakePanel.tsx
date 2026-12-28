import { useEffect, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import {
  clampLayerPosition,
  evaluateShotAtTime,
  frameTimeMs,
  LayerService,
  lastValidFrameTime,
  resolveDynamicToolTemplate,
  resolveTimelineFrameTime,
  sampleConvergingFlight,
  sampleRadialBurstInstances,
  TIMELINE_FPS,
  type ConvergingFlightInput,
  type DiffusionGhostInput,
  type OrbitFlightInput,
  type Point,
  type Project,
  type Shot,
} from '../../../domain';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { layerStore } from '../../stores/layerStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { useTimelineCurrentTime } from '../timeline/timelineUiStore';
import { isDynamicToolPreviewSubmission, type DynamicToolDraftProps } from './dynamicToolDraft';

const previewService = new LayerService();

function targetKey(layerId?: string): string {
  return JSON.stringify([
    editorProjectStore.getProjectInstanceId(),
    shotStore.getCurrentShotId(),
    layerId ?? selectionStore.getSelectedLayerId(),
  ]);
}

function NumberField({ label, name, value, min, max, step = 1, placeholder }: {
  label: string; name: string; value?: number; min?: number; max?: number; step?: number | 'any'; placeholder?: string;
}) {
  return (
    <label className="grid-array-field">
      <span>{label}</span>
      <input type="number" name={name} defaultValue={value} min={min} max={max} step={step}
        placeholder={placeholder} required={value !== undefined} />
    </label>
  );
}

interface BakeTarget {
  readonly project: Project;
  readonly shot: Shot;
  readonly layerId: string;
  /** Compare the committed context at submit time, including a late legacy selection change. */
  readonly key: string;
  readonly getLiveKey: () => string;
}

type GraphicBakeMode = 'orbit-flight' | 'converging-flight' | 'diffusion-ghost';

interface BakeDraftProps extends DynamicToolDraftProps {
  target: BakeTarget;
  initialFrame: number;
}

function BakeActions({ onCancel, onPreview, onInvalidatePreview, disabled }: Pick<DynamicToolDraftProps, 'onCancel' | 'onPreview' | 'onInvalidatePreview'> & { disabled?: boolean }) {
  return (
    <div className="grid-array-actions">
      <Button type="submit" disabled={disabled}>生成</Button>
      {onPreview && <Button type="submit" data-tool-intent="preview" disabled={disabled} variant="secondary">预览</Button>}
      <Button type="button" onClick={() => { onInvalidatePreview?.(); onCancel(); }}>取消</Button>
    </div>
  );
}

function setNumericFields(form: HTMLFormElement | null, values: Record<string, number>): void {
  for (const [name, value] of Object.entries(values)) {
    const field = form?.elements.namedItem(name);
    if (field instanceof HTMLInputElement && Number.isFinite(value)) field.value = String(value);
  }
}

function convergingGuidePaths(fields: FormData, center: Point, radius: number) {
  const count = Number(fields.get('count'));
  const seed = Number(fields.get('seed'));
  const startAngleDeg = Number(fields.get('angle'));
  const bend = Number(fields.get('bend'));
  if (!Number.isInteger(count) || count < 1 || count > 32 ||
      !Number.isInteger(seed) || !Number.isFinite(startAngleDeg) || !Number.isFinite(bend)) return undefined;
  // Use the same seeded geometry as Apply, but draw at most four coarse
  // paths rather than rebaking the full Project on every pointer move.
  try {
    const input: ConvergingFlightInput = {
      count, radius, seed, startAngleDeg, bend, orientation: 'keep',
      startFrame: 0, durationFrames: 12, staggerFrames: 0, hideAfterArrival: false,
    };
    const distribution = sampleRadialBurstInstances({ count, center, radius, seed, startAngleDeg, maxRotationDeg: 0 });
    return distribution.slice(0, 4).map(({ endPoint, w }) =>
      sampleConvergingFlight(input, center, endPoint, w, 0).map(({ position }) => position));
  } catch {
    return undefined;
  }
}

function useFormToolGuide(
  shape: 'circle' | 'ellipse',
  defaultCenter: Point | undefined,
  { suspended, onDynamicGuideChange, onInvalidatePreview }: DynamicToolDraftProps,
) {
  const form = useRef<HTMLFormElement>(null);
  const [revision, updateGuide] = useReducer((value: number) => value + 1, 0);
  const fallbackX = defaultCenter?.x;
  const fallbackY = defaultCenter?.y;
  useEffect(() => {
    if (!onDynamicGuideChange || !form.current || suspended || fallbackX === undefined || fallbackY === undefined) return;
    const fields = new FormData(form.current);
    const center = { x: Number(fields.get('x') || fallbackX), y: Number(fields.get('y') || fallbackY) };
    const radiusX = Number(fields.get(shape === 'circle' ? 'radius' : 'radius-x'));
    const radiusY = shape === 'circle' ? radiusX : Number(fields.get('radius-y'));
    if (!Number.isFinite(center.x) || !Number.isFinite(center.y) || !Number.isFinite(radiusX) || !Number.isFinite(radiusY) || radiusX <= 0 || radiusY <= 0) return;
    onDynamicGuideChange({
      shape, center, radiusX, radiusY,
      paths: shape === 'circle' ? convergingGuidePaths(fields, center, radiusX) : undefined,
      move(handle, point) {
        if (handle === 'center') {
          const { x, y } = clampLayerPosition(point);
          setNumericFields(form.current, { x, y });
        } else if (shape === 'circle') {
          setNumericFields(form.current, { radius: Math.max(1, Math.hypot(point.x - center.x, point.y - center.y)) });
        } else {
          const axis = handle === 'radius-x' ? 'x' : 'y';
          setNumericFields(form.current, { [handle]: Math.max(1, Math.abs(point[axis] - center[axis])) });
        }
        updateGuide();
        onInvalidatePreview?.();
      },
    });
    return () => onDynamicGuideChange(undefined);
  }, [fallbackX, fallbackY, shape, revision, onDynamicGuideChange, onInvalidatePreview, suspended]);
  return { form, updateGuide };
}

export function GraphicBakePanel({ mode, ...props }: DynamicToolDraftProps & { mode: GraphicBakeMode }) {
  const { targetLayerId, initialTimeMs, onCancel, onInvalidatePreview } = props;
  const snapshot = useSyncExternalStore(editorProjectStore.subscribePresentation, editorProjectStore.getSnapshot);
  const shotId = useSyncExternalStore(shotStore.subscribe, shotStore.getCurrentShotId);
  const selection = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedLayerId);
  const layerId = targetLayerId ?? selection;
  const currentTimeMs = useTimelineCurrentTime();
  const project = snapshot?.project;
  const shot = project?.shots.find((entry) => entry.id === shotId);
  const source = shot?.layers.find((entry) => entry.id === layerId);
  if (!project || !shot || !source || !resolveDynamicToolTemplate(project, source) ||
    source.locked || source.id === shot.backgroundLayerId) {
    return (
      <div className="grid-array-panel">
        <div className="grid-array-status" role="status">请选择未锁定、可独立生成的图片或动画图层。</div>
        <div className="grid-array-actions"><Button onClick={() => { onInvalidatePreview?.(); onCancel(); }}>取消</Button></div>
      </div>
    );
  }
  const frame = resolveTimelineFrameTime(initialTimeMs ?? currentTimeMs, shot.durationMs);
  const Draft = mode === 'orbit-flight' ? OrbitDraft : mode === 'converging-flight' ? ConvergingDraft : DiffusionGhostDraft;
  const getLiveKey = () => targetKey(targetLayerId);
  const key = getLiveKey();
  return <Draft {...props} key={key} target={{ project, shot, layerId: source.id, key, getLiveKey }}
    initialFrame={Math.round(frame * TIMELINE_FPS / 1000)} />;
}

function DiffusionGhostDraft(props: BakeDraftProps) {
  const { target, initialFrame, suspended, onPreview, onInvalidatePreview, onApplied } = props;
  const [error, setError] = useState('');
  const [capturedFrame] = useState(initialFrame);
  const lastFrame = Math.round(lastValidFrameTime(target.shot.durationMs) * TIMELINE_FPS / 1000);
  return (
    <form aria-label="扩散虚影" className="grid-array-panel" onChange={() => { setError(''); onInvalidatePreview?.(); }} onSubmit={(event) => {
      event.preventDefault();
      if (suspended || target.getLiveKey() !== target.key || editorProjectStore.getSnapshot()?.project !== target.project) return;
      setError('');
      const fields = new FormData(event.currentTarget);
      const number = (name: string) => Number(fields.get(name));
      const input: DiffusionGhostInput = {
        count: number('count'), maxScale: number('scale'), decay: number('decay'),
        startFrame: number('start'), durationFrames: number('duration'), staggerFrames: number('stagger'),
      };
      try {
        if (onPreview && isDynamicToolPreviewSubmission(event)) {
          const candidate = previewService.generateDiffusionGhosts(target.project, target.shot.id, target.layerId, input);
          onPreview(candidate.project, frameTimeMs(input.startFrame));
        } else {
          const layers = layerStore.generateDiffusionGhosts(target.layerId, input);
          onInvalidatePreview?.();
          onApplied?.(layers);
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '生成扩散虚影失败。');
      }
    }}>
      <div className="grid-array-fields">
        <NumberField label="虚影数量" name="count" value={4} min={3} max={8} />
        <NumberField label="最大放大倍数" name="scale" value={1.8} min={1} step="any" />
        <NumberField label="透明度衰减系数" name="decay" value={0.7} min={0} max={1} step="any" />
        <NumberField label="起帧" name="start" value={capturedFrame} min={0} max={lastFrame} />
        <NumberField label="持续帧数" name="duration" value={12} min={1} />
        <NumberField label="相位间隔（帧）" name="stagger" value={2} min={0} />
      </div>
      <div className="grid-array-status" role="status">{error}</div>
      <BakeActions {...props} disabled={suspended} />
    </form>
  );
}

function ConvergingDraft(props: BakeDraftProps) {
  const { target, initialFrame, suspended, onPreview, onInvalidatePreview, onApplied, onPickStage } = props;
  const { shot, project, layerId } = target;
  const [frame, setFrame] = useState(String(initialFrame));
  const [error, setError] = useState('');
  const startFrame = Number(frame);
  const lastFrame = Math.round(lastValidFrameTime(shot.durationMs) * TIMELINE_FPS / 1000);
  const pose = evaluateShotAtTime(shot, frameTimeMs(startFrame), project).layers.find((entry) => entry.id === layerId);
  const { form, updateGuide } = useFormToolGuide('circle', pose, props);
  return (
    <form ref={form} aria-label="万剑归宗" className="grid-array-panel"
      onChange={() => { setError(''); updateGuide(); onInvalidatePreview?.(); }} onSubmit={(event) => {
      event.preventDefault();
      if (suspended || target.getLiveKey() !== target.key || editorProjectStore.getSnapshot()?.project !== target.project || !pose) return;
      setError('');
      const fields = new FormData(event.currentTarget);
      const number = (name: string) => Number(fields.get(name));
      const x = fields.get('x');
      const y = fields.get('y');
      const input: ConvergingFlightInput = {
        target: x || y ? { x: x ? Number(x) : pose.x, y: y ? Number(y) : pose.y } : undefined,
        count: number('count'), radius: number('radius'), bend: number('bend'), startFrame,
        durationFrames: number('duration'), staggerFrames: number('stagger'),
        startAngleDeg: number('angle'), seed: number('seed'),
        orientation: fields.get('orientation') === 'keep' ? 'keep' : 'tangent',
        hideAfterArrival: fields.has('hide'),
      };
      try {
        if (onPreview && isDynamicToolPreviewSubmission(event)) {
          const candidate = previewService.generateConvergingFlight(project, shot.id, layerId, input);
          onPreview(candidate.project, frameTimeMs(input.startFrame));
        } else {
          const layers = layerStore.generateConvergingFlight(layerId, input);
          onInvalidatePreview?.();
          onApplied?.(layers);
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '生成万剑归宗失败。');
      }
    }}>
      {onPickStage && <div className="grid-array-actions">
        <Button type="button" disabled={suspended} variant="secondary"
          onClick={() => onPickStage('point', ({ point }) => {
            setNumericFields(form.current, { x: point.x, y: point.y });
            updateGuide();
            onInvalidatePreview?.();
          })}>拾取汇聚点</Button>
        <Button type="button" disabled={suspended || !pose} variant="secondary"
          onClick={() => onPickStage('point', ({ point }) => {
            if (!form.current || !pose) return;
            const fields = new FormData(form.current);
            const x = Number(fields.get('x') || pose.x);
            const y = Number(fields.get('y') || pose.y);
            setNumericFields(form.current, { radius: Math.max(1, Math.hypot(point.x - x, point.y - y)) });
            updateGuide();
            onInvalidatePreview?.();
          })}>拾取分布半径</Button>
      </div>}
      <div className="grid-array-fields">
        <NumberField label="数量" name="count" value={12} min={1} max={32} />
        <NumberField label="汇聚点 X" name="x" min={0} max={1920} step="any" placeholder={pose?.x.toFixed(1)} />
        <NumberField label="汇聚点 Y" name="y" min={0} max={1080} step="any" placeholder={pose?.y.toFixed(1)} />
        <NumberField label="分布半径" name="radius" value={360} min={0} step="any" />
        <NumberField label="弯曲幅度" name="bend" value={100} min={0} step="any" />
        <label className="grid-array-field">
          <span>起帧</span>
          <input type="number" min={0} max={lastFrame} required value={frame} onChange={(event) => setFrame(event.target.value)} />
        </label>
        <NumberField label="持续帧数" name="duration" value={24} min={1} />
        <NumberField label="发射间隔（帧）" name="stagger" value={2} min={0} />
      </div>
      <details>
        <summary>分布与末态</summary>
        <div className="grid-array-fields">
          <NumberField label="起始角" name="angle" value={0} step="any" />
          <NumberField label="随机种子" name="seed" value={42} min={0} max={0xffff_ffff} />
          <label className="grid-array-field">
            <span>朝向</span>
            <select name="orientation"><option value="tangent">沿切线</option><option value="keep">保持</option></select>
          </label>
          <label><input type="checkbox" name="hide" /> 汇聚后隐藏</label>
        </div>
      </details>
      <div className="grid-array-status" role="status">{error}</div>
      <BakeActions {...props} disabled={suspended} />
    </form>
  );
}

function OrbitDraft(props: BakeDraftProps) {
  const { target, initialFrame, suspended, onPreview, onInvalidatePreview, onApplied, onPickStage } = props;
  const { shot, project, layerId } = target;
  const [frame, setFrame] = useState(String(initialFrame));
  const [count, setCount] = useState('3');
  const [primary, setPrimary] = useState('');
  const [secondary, setSecondary] = useState('');
  const [error, setError] = useState('');
  const lastFrame = Math.round(lastValidFrameTime(shot.durationMs) * TIMELINE_FPS / 1000);
  const startFrame = Number(frame);
  const visible = evaluateShotAtTime(shot, frameTimeMs(startFrame), project).layers;
  const references = shot.layers.filter((layer) =>
    layer.id !== layerId && layer.id !== shot.backgroundLayerId && visible.some((entry) => entry.id === layer.id && entry.visible),
  );
  const reference = visible.find((entry) => entry.id === primary);
  const { form, updateGuide } = useFormToolGuide('ellipse', reference, props);
  const validReferences = references.some((entry) => entry.id === primary) &&
    (!secondary || references.some((entry) => entry.id === secondary));
  return (
    <form ref={form} aria-label="环绕飞行" className="grid-array-panel"
      onChange={() => { setError(''); updateGuide(); onInvalidatePreview?.(); }} onSubmit={(event) => {
      event.preventDefault();
      if (suspended || target.getLiveKey() !== target.key || editorProjectStore.getSnapshot()?.project !== target.project || !validReferences || !reference) return;
      setError('');
      const fields = new FormData(event.currentTarget);
      const number = (name: string) => Number(fields.get(name));
      const x = fields.get('x');
      const y = fields.get('y');
      const input: OrbitFlightInput = {
        referenceLayerIds: secondary ? [primary, secondary] : [primary],
        center: x || y ? { x: x ? Number(x) : reference.x, y: y ? Number(y) : reference.y } : undefined,
        count: Number(count), startFrame, durationFrames: number('duration'),
        radiusX: number('radius-x'), radiusY: number('radius-y'), startAngleDeg: number('angle'),
        direction: fields.get('direction') === 'counterclockwise' ? 'counterclockwise' : 'clockwise',
        orientation: fields.get('orientation') === 'tangent' ? 'tangent' : 'keep',
      };
      try {
        if (onPreview && isDynamicToolPreviewSubmission(event)) {
          const candidate = previewService.generateOrbitFlight(project, shot.id, layerId, input);
          onPreview(candidate.project, frameTimeMs(input.startFrame));
        } else {
          const layers = layerStore.generateOrbitFlight(layerId, input);
          onInvalidatePreview?.();
          onApplied?.(layers);
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '生成环绕飞行失败。');
      }
    }}>
      {onPickStage && <div className="grid-array-actions">
        <Button type="button" disabled={suspended} variant="secondary"
          onClick={() => onPickStage('layer', ({ layerId: pick }) => {
            if (pick && references.some(({ id }) => id === pick)) {
              setPrimary(pick);
              if (pick === secondary) setSecondary('');
              onInvalidatePreview?.();
            }
          })}>拾取参考图层</Button>
        <Button type="button" disabled={suspended || !primary} variant="secondary"
          onClick={() => onPickStage('layer', ({ layerId: pick }) => {
            if (pick && pick !== primary && references.some(({ id }) => id === pick)) {
              setSecondary(pick);
              onInvalidatePreview?.();
            }
          })}>拾取第二参考</Button>
        <Button type="button" disabled={suspended || !reference} variant="secondary"
          onClick={() => onPickStage('point', ({ point }) => {
            setNumericFields(form.current, { x: point.x, y: point.y });
            updateGuide();
            onInvalidatePreview?.();
          })}>拾取环绕中心</Button>
        <Button type="button" disabled={suspended || !reference} variant="secondary"
          onClick={() => onPickStage('point', ({ point }) => {
            if (!form.current || !reference) return;
            const fields = new FormData(form.current);
            const x = Number(fields.get('x') || reference.x);
            const y = Number(fields.get('y') || reference.y);
            setNumericFields(form.current, { 'radius-x': Math.max(1, Math.abs(point.x - x)), 'radius-y': Math.max(1, Math.abs(point.y - y)) });
            updateGuide();
            onInvalidatePreview?.();
          })}>拾取椭圆范围</Button>
      </div>}
      <div className="grid-array-fields">
        <label className="grid-array-field">
          <span>参考图层</span>
          <select value={primary} required onChange={(event) => {
            setPrimary(event.target.value);
            if (event.target.value === secondary) setSecondary('');
          }}>
            <option value="">选择图层</option>
            {references.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
          </select>
        </label>
        <label className="grid-array-field">
          <span>第二参考图层</span>
          <select value={secondary} disabled={!primary} onChange={(event) => setSecondary(event.target.value)}>
            <option value="">无</option>
            {references.filter((entry) => entry.id !== primary).map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
          </select>
        </label>
        <label className="grid-array-field">
          <span>飞行数量</span>
          <input type="number" min={1} max={8} required value={count} onChange={(event) => setCount(event.target.value)} />
        </label>
        <NumberField label="横向半径" name="radius-x" value={240} min={0} step="any" />
        <NumberField label="纵向半径" name="radius-y" value={100} min={0} step="any" />
        <label className="grid-array-field">
          <span>起帧</span>
          <input type="number" min={0} max={lastFrame} required value={frame} onChange={(event) => setFrame(event.target.value)} />
        </label>
        <NumberField label="持续帧数" name="duration" value={48} min={4} />
        <label className="grid-array-field">
          <span>方向</span>
          <select name="direction"><option value="clockwise">顺时针</option><option value="counterclockwise">逆时针</option></select>
        </label>
      </div>
      <details>
        <summary>中心与朝向</summary>
        <div className="grid-array-fields">
          <NumberField label="中心 X" name="x" step="any" placeholder={reference?.x.toFixed(1)} />
          <NumberField label="中心 Y" name="y" step="any" placeholder={reference?.y.toFixed(1)} />
          <NumberField label="起始角" name="angle" step="any" value={0} />
          <label className="grid-array-field">
            <span>朝向</span>
            <select name="orientation"><option value="keep">保持</option><option value="tangent">沿切线</option></select>
          </label>
        </div>
      </details>
      <div className="grid-array-status" role="status">
        {error || (!validReferences ? '请选择起帧可见的参考图层。' :
          `${Number(count) * (secondary ? 3 : 2)} 个图层 · 各遮挡图层可独立编辑`)}
      </div>
      <BakeActions {...props} disabled={suspended || !validReferences} />
    </form>
  );
}
