import type { NativeBitmapTraceOptions } from '../../domain/models/nativeBitmapTrace';
import { EditableGeometryPreview } from '../features/assets/EditableGeometryPreview';
import { exportNativeGraphicSvg } from '../../domain/native-graphic-svg-export';
import type { NativeSvgPlan, NativeSvgWarning } from '../../domain/native-graphic-svg';
import type { nativeGraphicBoolean } from '../../domain/native-graphic-geometry';
import type { NativeGraphicBooleanOperation } from '../../domain/native-graphic-boolean';
import { useLayoutEffect, useRef, useState, useSyncExternalStore, type PointerEvent } from 'react';
import { commandsToSvgPathD, type FlaEditableShapeRegion, type FlaVectorPathCommand } from '../../domain/fla-shape-vector';
import { isNativeFlaGraphicDefinition, type FlaGraphicDefinition } from '../../domain/models/animation';
import type { FlaGraphicStructureNode } from '../../domain/models/flaGraphicStructure';
import type { NativeGraphicDrawing, NativeGraphicGeometry, NativeGraphicPaintEdit } from '../../domain/models/nativeGraphicDrawing';
import { editNativeGraphicRegion, nativeGraphicContours } from '../../domain/native-graphic-drawing';
import {
  addNativeGraphicBlankKeyframe, attachNativeGraphicPart, createBlankNativeGraphicDefinition, createNativeGraphicFromSvgPlan, extendNativeGraphicExposure, setNativeGraphicDrawing, groupNativeGraphicNodes,
} from '../../domain/services/NativeGraphicDefinitionService';
import { resolveFlaGraphicStructureFrame } from '../../domain/models/flaGraphicStructure';
import { editorProjectStore, type EditorProjectSnapshot } from '../stores/EditorProjectStore';
import { Button } from '../ui';

type Point = { x: number; y: number };
type Draft = { geometry: NativeGraphicGeometry; path?: string[]; transform?: string; region?: FlaEditableShapeRegion;
  paintEdits?: NativeGraphicPaintEdit[] };
type Drag = { kind: 'new'; from: Point } | { kind: 'pen'; from: Point }
  | { kind: 'handle'; contour: number; command: number; x: string; y: string };

function symbolTransform(node: FlaGraphicStructureNode) {
  const { a, b, c, d, tx, ty } = node.localTransform;
  return `matrix(${a} ${b} ${c} ${d} ${tx} ${ty})`;
}
const defaults = { fill: '#ffdd77', stroke: { color: '#241a31', width: 2 }, opacity: 1 };
function RegionPaths({ region }: { region: FlaEditableShapeRegion }) {
  return <>
    <path d={region.contours.map(row => commandsToSvgPathD(row.commands)).join(' ')}
      fill={region.fill.opacity > 0 ? region.fill.color ?? '#222222' : 'none'}
      fillOpacity={region.fill.opacity} fillRule={region.fill.fillRule} />
    {region.strokes.map((stroke, index) => <path key={index} d={commandsToSvgPathD(stroke.commands)}
      fill="none" stroke={stroke.color} strokeWidth={stroke.lineWidth} strokeOpacity={stroke.opacity}
      strokeLinecap={stroke.lineCap} strokeLinejoin={stroke.lineJoin} strokeMiterlimit={stroke.miterLimit} />)}
  </>;
}
function orderedPen(from: Point, to: Point, start: Point, previous: FlaVectorPathCommand[]): FlaVectorPathCommand[] {
  if (previous.length === 0) return [{ type: 'M', ...from }];
  if (Math.hypot(from.x - to.x, from.y - to.y) < 2) return [...previous, { type: 'L', ...from }];
  return [...previous, { type: 'C', c1x: start.x, c1y: start.y, c2x: 2 * from.x - to.x, c2y: 2 * from.y - to.y, ...from }];
}

function DrawingBoard({ definition, disabled }: { definition: FlaGraphicDefinition; disabled: boolean }) {
  const [frameOrdinal, setFrame] = useState(0);
  const [tool, setTool] = useState<'rectangle' | 'ellipse' | 'pen'>('rectangle');
  const [draft, setDraft] = useState<Draft>();
  const [style, setStyle] = useState<Pick<NativeGraphicDrawing, 'fill' | 'stroke' | 'opacity'>>(defaults);
  const [error, setError] = useState('');
  const [exportWarnings, setExportWarnings] = useState<NativeSvgWarning[]>([]);
  const [marked, setMarked] = useState<string[]>([]);
  const [booleanOp, chooseBooleanOp] = useState<NativeGraphicBooleanOperation>('union');
  const booleanRequest = useRef(0);
  useLayoutEffect(() => () => { booleanRequest.current++; }, [definition, disabled, frameOrdinal, booleanOp, marked]);
  const [booleanDraft, setBooleanDraft] = useState<{ revision: number; instanceId: number | null;
    operation: NativeGraphicBooleanOperation; compute: typeof nativeGraphicBoolean;
    args: { leftPath: string[]; rightPath: string[] }; data: ReturnType<typeof nativeGraphicBoolean> }>();
  const [actorId, setActor] = useState('');
  const [partTitle, setPartTitle] = useState(definition.name);
  const [position, setPosition] = useState({ x: definition.source.canvas.width / 2, y: definition.source.canvas.height / 2 });
  const svg = useRef<SVGSVGElement>(null), drawingLayer = useRef<SVGGElement>(null);
  const drag = useRef<Drag | null>(null), pen = useRef<FlaVectorPathCommand[]>([]);
  const penControl = useRef<Point | undefined>(undefined);
  const frame = definition.structure && resolveFlaGraphicStructureFrame(definition.structure, frameOrdinal);
  const author = frame?.authoredOrdinal ?? 0;
  const regions = definition.flaGraphicSharedShapeOverrides?.[String(author)];
  const run = (body: () => void) => {
    try { body(); setError(''); } catch (cause) { setError(cause instanceof Error ? cause.message : '无法保存图形。'); }
  };
  const changePaint = (next: typeof style, edit: NativeGraphicPaintEdit) => {
    setStyle(next);
    setDraft(previous => previous?.region ? { ...previous, paintEdits: [...new Set([...(previous.paintEdits ?? []), edit])] } : previous);
  };
  const reset = () => { drag.current = null; pen.current = []; penControl.current = undefined; setDraft(undefined); };
  const point = (event: PointerEvent<SVGElement>) => {
    const matrix = (drawingLayer.current ?? svg.current)?.getScreenCTM();
    if (!matrix) return { x: 0, y: 0 };
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    return { x: Math.round(point.x * 100) / 100, y: Math.round(point.y * 100) / 100 };
  };
  const penGeometry = (commands: FlaVectorPathCommand[], closed = false): NativeGraphicGeometry =>
    ({ kind: 'pen', contours: [{ commands, closed }] });
  const box = (from: Point, to: Point): NativeGraphicGeometry => ({
    kind: tool === 'ellipse' ? 'ellipse' : 'rectangle',
    x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), width: Math.max(0.01, Math.abs(to.x - from.x)), height: Math.max(0.01, Math.abs(to.y - from.y)),
  });
  const onMove = (event: PointerEvent<SVGSVGElement>) => {
    const active = drag.current;
    if (!active || disabled) return;
    const p = point(event);
    if (active.kind === 'new') setDraft({ geometry: box(active.from, p) });
    else if (active.kind === 'pen') {
      const start = penControl.current ?? active.from;
      setDraft({ geometry: penGeometry(orderedPen(active.from, p, start, pen.current)) });
    } else setDraft(previous => {
      if (!previous || previous.geometry.kind !== 'pen') return previous;
      const contours = previous.geometry.contours.map((contour, i) => i !== active.contour ? contour : {
        ...contour, commands: contour.commands.map((cmd, index) => index !== active.command ? cmd :
          { ...cmd, [active.x]: p.x, [active.y]: p.y }),
      });
      return { ...previous, geometry: { kind: 'pen', contours } };
    });
  };
  const onUp = (event: PointerEvent<SVGSVGElement>) => {
    const active = drag.current;
    if (!active) return;
    if (active.kind === 'pen') {
      const p = point(event), start = penControl.current ?? active.from;
      pen.current = orderedPen(active.from, p, start, pen.current);
      penControl.current = Math.hypot(active.from.x - p.x, active.from.y - p.y) > 2 ? p : active.from;
      setDraft({ geometry: penGeometry(pen.current) });
    }
    drag.current = null;
  };
  const closePen = () => {
    if (pen.current.length < 2) return;
    setDraft({ geometry: penGeometry([...pen.current, { type: 'Z' }], true) });
    pen.current = [];
  };
  const display = (nodes: readonly FlaGraphicStructureNode[], path: string[] = []): React.ReactNode =>
    nodes.map(node => {
      const next = [...path, node.id];
      const current = regions?.[JSON.stringify(next)]?.regions ?? [];
      return <g key={node.id} transform={symbolTransform(node)}>
        {node.type === 'group' ? display(node.children, next) : current.map(region =>
          JSON.stringify(draft?.path) === JSON.stringify(next) && draft?.region?.regionRef === region.regionRef ? null : <g key={region.regionRef}
          onPointerDown={event => {
            event.stopPropagation();
            if (disabled) return;
            if (event.shiftKey && next.length === 1) { setBooleanDraft(undefined); setMarked(marked.includes(node.id) ? marked.filter(id => id !== node.id) : [...marked, node.id]); return; }
            reset();
            const parentScreen = event.currentTarget.getScreenCTM();
            const rootScreen = svg.current?.getScreenCTM();
            const transform = rootScreen && parentScreen ? rootScreen.inverse().multiply(parentScreen) : undefined;
            setDraft({ geometry: { kind: 'pen', contours: structuredClone(region.contours) }, path: next, region,
              transform: transform ? `matrix(${transform.a} ${transform.b} ${transform.c} ${transform.d} ${transform.e} ${transform.f})` : undefined });
            setStyle({ fill: region.fill.opacity > 0 ? region.fill.color ?? '#222222' : null,
              stroke: region.strokes[0] ? { color: region.strokes[0].color, width: region.strokes[0].lineWidth } : null,
              opacity: Math.max(region.fill.opacity, region.strokes[0]?.opacity ?? 0) || 1 });
          }} aria-label="选择轮廓" role="img"><RegionPaths region={region} /></g>)}
      </g>;
    });
  const actors = editorProjectStore.getSnapshot()?.project.characters.filter(row => row.mode === 'adaptive-parts') ?? [];
  return <>
    <div className="animation-curve-fields">
      <label>画笔<select value={tool} onChange={event => { reset(); setTool(event.target.value as typeof tool); }}>
        <option value="rectangle">矩形</option><option value="ellipse">椭圆</option><option value="pen">钢笔（按下并拖出曲线手柄）</option>
      </select></label>
      <label>帧<select value={frameOrdinal} onChange={event => { reset(); setBooleanDraft(undefined); setMarked([]); setFrame(Number(event.target.value)); }}>
        {definition.frames.map(row => <option value={row.ordinal} key={row.ordinal}>{row.ordinal + 1}</option>)}
      </select></label>
      <label><input type="checkbox" checked={style.fill !== null} onChange={event => changePaint({ ...style, fill: event.target.checked ? '#ffdd77' : null }, 'fill')} />填充</label>
      {style.fill && <input type="color" aria-label="填充颜色" value={style.fill} onChange={event => changePaint({ ...style, fill: event.target.value }, 'fill')} />}
      <label><input type="checkbox" checked={style.stroke !== null} onChange={event => changePaint({ ...style, stroke: event.target.checked ? defaults.stroke : null }, 'stroke-enabled')} />描边</label>
      {style.stroke && <><input type="color" aria-label="描边颜色" value={style.stroke.color} onChange={event =>
        changePaint({ ...style, stroke: { ...style.stroke!, color: event.target.value } }, 'stroke-color')} />
        <label>描边宽度<input type="number" min="0.1" max="128" value={style.stroke.width}
          onChange={event => changePaint({ ...style, stroke: { ...style.stroke!, width: Number(event.target.value) } }, 'stroke-width')} /></label></>}
    </div>
    <svg aria-label="原生矢量画布" ref={svg} tabIndex={0} style={{ width: '100%', maxHeight: 300, background: '#263143', touchAction: 'none' }}
      viewBox={`0 0 ${definition.source.canvas.width} ${definition.source.canvas.height}`}
      onPointerDown={event => {
        if (disabled || event.button !== 0 || draft?.path) return;
        svg.current?.focus();
        svg.current?.setPointerCapture(event.pointerId);
        const from = point(event);
        drag.current = tool === 'pen' ? { kind: 'pen', from } : { kind: 'new', from };
      }}
      onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={() => { drag.current = null; }}
      onKeyDown={event => { if (event.key === 'Escape') reset(); }}>
      {frame?.frame.layers.map((row, i) => <g key={i}>{display(row.nodes)}</g>)}
      {booleanDraft && !booleanDraft.data.empty && <g pointerEvents="none"
        transform={frame?.frame.layers.flatMap(row => row.nodes).find(row => row.id === booleanDraft.args.leftPath[0])
          ? symbolTransform(frame.frame.layers.flatMap(row => row.nodes).find(row => row.id === booleanDraft.args.leftPath[0])!) : undefined}>
        {booleanDraft.data.regions.map(region => <path key={region.regionRef} d={region.contours.map(row => commandsToSvgPathD(row.commands)).join(' ')}
          fill="#24e0c3" opacity={0.6} fillRule={region.fill.fillRule} stroke="#f1fff9" strokeWidth={1.5} />)}
      </g>}
      <g ref={drawingLayer} transform={draft?.transform}>
        {draft?.region ? <g pointerEvents="none"><RegionPaths
          region={editNativeGraphicRegion(draft.region, { ...style, geometry: draft.geometry }, draft.paintEdits ?? [])} /></g>
          : draft && nativeGraphicContours(draft.geometry).map((contour, index) => <path key={index}
          d={commandsToSvgPathD(contour.commands)} fill={style.fill ?? 'none'} stroke={style.stroke?.color ?? 'none'}
          opacity={style.opacity} strokeWidth={style.stroke?.width ?? 0} pointerEvents="none" />)}
        {draft?.geometry.kind === 'pen' && draft.geometry.contours.flatMap((contour, contourIndex) => contour.commands.flatMap((cmd, commandIndex) => {
          const points = cmd.type === 'Z' ? [] : [['x', 'y', cmd.x, cmd.y], ...(cmd.type === 'C'
            ? [['c1x', 'c1y', cmd.c1x, cmd.c1y], ['c2x', 'c2y', cmd.c2x, cmd.c2y]]
            : cmd.type === 'Q' ? [['cx', 'cy', cmd.cx, cmd.cy]] : [])];
          return points.map(([x, y, px, py]) => <circle key={`${contourIndex}:${commandIndex}:${x}`}
            cx={px} cy={py} r={Math.max(3, definition.source.canvas.width / 90)}
            fill={x === 'x' ? '#27dafa' : '#ff82c8'} stroke="#152326" strokeWidth={1}
            onPointerDown={event => {
              event.stopPropagation();
              if (disabled) return;
              svg.current?.setPointerCapture(event.pointerId);
              drag.current = { kind: 'handle', contour: contourIndex, command: commandIndex, x: String(x), y: String(y) };
            }} />);
        }))}
      </g>
    </svg>
    <div className="animation-curve-fields">
      {tool === 'pen' && pen.current.length > 1 && <Button type="button" variant="secondary" onClick={closePen}>闭合轮廓</Button>}
      <Button type="button" variant="secondary" disabled={disabled || !draft} onClick={() => {
        if (!draft) return;
        run(() => {
          editorProjectStore.editProject(project => setNativeGraphicDrawing(project, { animationId: definition.id,
            frameOrdinal, nodePath: draft.path, regionRef: draft.region?.regionRef, paintEdits: draft.region ? draft.paintEdits ?? [] : undefined,
            drawing: { ...style, geometry: draft.geometry } }).project, '提交原生轮廓');
          reset();
        });
      }}>提交轮廓</Button>
      <Button type="button" variant="secondary" disabled={!draft} onClick={reset}>取消未提交笔画</Button>
      <Button type="button" variant="secondary" disabled={disabled || frameOrdinal === 0 || frame?.authoredOrdinal === frameOrdinal}
        onClick={() => run(() => editorProjectStore.editProject(project => addNativeGraphicBlankKeyframe(project, {
          animationId: definition.id, frameOrdinal,
        }).project, '插入空白作者帧'))}>插入空白作者帧</Button>
      <Button type="button" variant="secondary" disabled={disabled} onClick={() => run(() => editorProjectStore.editProject(project =>
        extendNativeGraphicExposure(project, { animationId: definition.id, count: 12 }).project, '延长原生图形曝光'))}>延长曝光 12 帧</Button>
      <Button type="button" variant="secondary" disabled={disabled || marked.length < 2} onClick={() => run(() => {
        editorProjectStore.editProject(project => groupNativeGraphicNodes(project, { animationId: definition.id, frameOrdinal,
          nodePaths: marked.map(id => [id]) }).project, '组合原生形状');
        setMarked([]);
      })}>组合 Shift 选中的图形</Button>
    </div>
    <div className="animation-curve-fields">
      <label>布尔运算<select value={booleanOp} onChange={event => {
        setBooleanDraft(undefined);
        chooseBooleanOp(event.target.value as NativeGraphicBooleanOperation);
      }}>
        <option value="union">联合</option><option value="difference">相减（第一条减第二条）</option>
        <option value="intersect">相交</option><option value="exclude">排除重叠</option>
      </select></label>
      <Button type="button" variant="secondary" disabled={disabled || marked.length !== 2} onClick={() => {
        const snapshot = editorProjectStore.getSnapshot();
        if (!snapshot) return;
        const instanceId = editorProjectStore.getProjectInstanceId();
        const token = ++booleanRequest.current;
        const args = { leftPath: [marked[0]!], rightPath: [marked[1]!] };
        setBooleanDraft(undefined);
        void import('../../domain/native-graphic-geometry').then(({ nativeGraphicBoolean }) => {
          if (token !== booleanRequest.current || editorProjectStore.getSnapshot() !== snapshot) return;
          run(() => {
            const data = nativeGraphicBoolean(snapshot.project, { animationId: definition.id, frameOrdinal, operation: booleanOp, ...args });
            setBooleanDraft({ revision: snapshot.revision, instanceId, operation: booleanOp, args, data, compute: nativeGraphicBoolean });
          });
        }, () => { if (token === booleanRequest.current) setError('无法加载矢量绘图工具，请重试。'); });
      }}>预览两条轮廓</Button>
      {booleanDraft && <><span role="status">{booleanDraft.data.empty ? '结果为空，原轮廓未改。'
        : `可编辑结果：${booleanDraft.data.regions.length} 个样式区。`}</span>
        {booleanDraft.data.invalidatedTweenIds.length > 0 && <small>失效形状补间：{booleanDraft.data.invalidatedTweenIds.join('、')}</small>}
        <Button type="button" variant="secondary" onClick={() => setBooleanDraft(undefined)}>取消预览</Button>
        <Button type="button" disabled={disabled || booleanDraft.data.empty} onClick={() => run(() => {
          if (editorProjectStore.getSnapshot()?.revision !== booleanDraft.revision ||
            editorProjectStore.getProjectInstanceId() !== booleanDraft.instanceId) throw new Error('源轮廓已变化，请重新预览。');
          editorProjectStore.editProject(project => booleanDraft.compute(project, { animationId: definition.id, frameOrdinal,
            operation: booleanDraft.operation, ...booleanDraft.args, apply: true }).project, '提交矢量布尔结果');
          setBooleanDraft(undefined); setMarked([]); reset();
        })}>提交布尔结果</Button>
      </>}
    </div>
    <Button type="button" variant="secondary" onClick={() => run(() => {
      const result = exportNativeGraphicSvg(definition, frameOrdinal);
      setExportWarnings(result.warnings);
      if (!result.elements) throw new Error('此作者帧没有可导出的实色 SVG 几何。');
      const url = URL.createObjectURL(new Blob([result.svg], { type: 'image/svg+xml' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = (definition.name.replace(/[^\p{L}\p{N}_. -]+/gu, '_') || 'graphic') + '.svg';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
    })}>导出当前帧 SVG</Button>
    <SvgWarnings warnings={exportWarnings} />
    {actors.length ? <div className="animation-curve-fields">
      <label>部件名称<input value={partTitle} onChange={event => setPartTitle(event.target.value)} /></label>
      <label>装配角色<select value={actorId} onChange={event => setActor(event.target.value)}><option value="">选择分件角色</option>
        {actors.map(actor => <option key={actor.id} value={actor.id}>{actor.name}</option>)}</select></label>
      <label>横坐标<input type="number" value={position.x} onChange={event => setPosition({ ...position, x: Number(event.target.value) })} /></label>
      <label>纵坐标<input type="number" value={position.y} onChange={event => setPosition({ ...position, y: Number(event.target.value) })} /></label>
      <Button type="button" disabled={disabled || !actorId || !partTitle.trim()} variant="secondary" onClick={() => run(() =>
        editorProjectStore.editProject(project => attachNativeGraphicPart(project, { animationId: definition.id, characterId: actorId,
          partName: partTitle.trim(), ...position }).project, '装配原生矢量部件'))}>装到角色</Button>
    </div> : null}
    {error && <p role="alert">{error}</p>}
  </>;
}

function SvgWarnings({ warnings }: { warnings: NativeSvgWarning[] }) {
  return warnings.length ? <details open><summary>未保真项（{warnings.length}）</summary>
    <ul>{warnings.map((warning, index) => <li key={index}>{warning.element}：{warning.reason}</li>)}</ul>
  </details> : null;
}

function NativeBitmapTraceControls({ snapshot, disabled, onCreated }: {
  snapshot: EditorProjectSnapshot; disabled: boolean; onCreated: (id: string) => void;
}) {
  const [assetId, chooseAsset] = useState('');
  const [settings, setSettings] = useState<NativeBitmapTraceOptions>({ colors: 4, precision: 0.65, smoothing: 0.4 });
  const [result, setResult] = useState<{ plan: NativeSvgPlan; name: string; revision: number; instanceId: number | null }>();
  const [comparison, setComparison] = useState<NativeSvgPlan>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const requestId = useRef(0);
  const imageAssets = snapshot.project.assets.filter(asset => asset.kind === 'image' && asset.sha256);
  const clear = () => { requestId.current++; setResult(undefined); setError(''); setBusy(false); };
  const change = (next: NativeBitmapTraceOptions) => { if (result) setComparison(result.plan); clear(); setSettings(next); };
  if (!imageAssets.length) return null;
  return <details>
    <summary>位图描摹</summary>
    <div className="animation-curve-fields">
      <label>工程位图<select value={assetId} onChange={event => { clear(); setComparison(undefined); chooseAsset(event.target.value); }}>
        <option value="">选择原图</option>
        {imageAssets.map(asset => <option value={asset.id} key={asset.id}>{asset.name}</option>)}
      </select></label>
      <label>色数<input type="number" min={1} max={12} value={settings.colors} onChange={event =>
        change({ ...settings, colors: Math.min(12, Math.max(1, Math.round(Number(event.target.value)))) })} /></label>
      <label>轮廓精度<input type="range" min={0} max={1} step={0.05} value={settings.precision}
        onChange={event => change({ ...settings, precision: Number(event.target.value) })} /></label>
      <label>平滑<input type="range" min={0} max={1} step={0.05} value={settings.smoothing}
        onChange={event => change({ ...settings, smoothing: Number(event.target.value) })} /></label>
      <Button type="button" variant="secondary" disabled={disabled || !assetId || busy} onClick={() => {
        const token = ++requestId.current;
        const revision = snapshot.revision, instanceId = editorProjectStore.getProjectInstanceId();
        setBusy(true); setError(''); setResult(undefined);
        const api = window.pandaStage?.assets;
        if (!api) { setError('仅桌面工程可读取实际位图。'); setBusy(false); return; }
        void import('./nativeBitmapTraceSource').then(({ previewNativeBitmapTrace }) => {
          if (requestId.current !== token) return;
          if (editorProjectStore.getProjectInstanceId() !== instanceId ||
            editorProjectStore.getSnapshot()?.revision !== revision) throw new Error('原工程已变化，请重新描摹比较。');
          return previewNativeBitmapTrace(snapshot, assetId, settings, api);
        }).then(preview => {
          if (preview && requestId.current === token) setResult({ ...preview, revision, instanceId });
        }, cause => {
          if (requestId.current === token) setError(cause instanceof Error ? cause.message : '无法描摹此位图。');
        }).finally(() => { if (requestId.current === token) setBusy(false); });
      }}>{busy ? '正在计算轮廓' : '比较描摹预览'}</Button>
      {(result || busy) && <Button type="button" variant="secondary" onClick={() => { clear(); setComparison(undefined); }}>取消描摹</Button>}
    </div>
    {result && <>
      <small role="status">可编辑轮廓：{result.plan.shapes.length} 项。原图不变。</small>
      {comparison ? <div className="animation-curve-fields">
        <div><small>上次设置</small><EditableGeometryPreview plan={comparison} label="上次位图描摹预览" /></div>
        <div><small>当前设置</small><EditableGeometryPreview plan={result.plan} label="当前位图描摹预览" /></div>
      </div> : <EditableGeometryPreview plan={result.plan} label="位图描摹预览" />}
      <SvgWarnings warnings={result.plan.warnings} />
      <Button type="button" disabled={disabled || !result.plan.shapes.length} onClick={() => {
        try {
          if (editorProjectStore.getSnapshot()?.revision !== result.revision ||
            editorProjectStore.getProjectInstanceId() !== result.instanceId) throw new Error('原工程已变化，请重新描摹比较。');
          const committed = editorProjectStore.editProjectWithResult(project => {
            const next = createNativeGraphicFromSvgPlan(project, result.plan, { name: result.name });
            return { project: next.project, value: next.animationId };
          }, '确认位图描摹');
          clear(); setComparison(undefined); onCreated(committed.value);
        } catch (cause) { setError(cause instanceof Error ? cause.message : '未能提交描摹。'); }
      }}>确认并生成原生图形</Button>
    </>}
    {error && <p role="alert">{error}</p>}
  </details>;
}

export function NativeGraphicDrawingControls({ disabled = false }: { disabled?: boolean }) {
  const snapshot = useSyncExternalStore(editorProjectStore.subscribePresentation, editorProjectStore.getSnapshot);
  const [selectedId, setSelected] = useState('');
  const [name, setName] = useState('');
  const [size, setSize] = useState({ width: 360, height: 320 });
  const [error, setError] = useState('');
  const [svgDraft, setSvgDraft] = useState<{ plan: NativeSvgPlan; revision: number; instanceId: number | null; name: string }>();
  const svgRequest = useRef(0);
  if (!snapshot) return null;
  const graphics = snapshot.project.animations.filter(isNativeFlaGraphicDefinition);
  const current = graphics.find(row => row.id === selectedId);
  return <details className="animation-key-selection">
    <summary>原生矢量绘制</summary>
    <form className="animation-curve-fields" onSubmit={event => {
      event.preventDefault();
      try {
        const change = editorProjectStore.editProjectWithResult(project => {
          const created = createBlankNativeGraphicDefinition(project, { name, ...size });
          return { project: created.project, value: created.animationId };
        }, '新建空白原生图形');
        setSelected(change.value); setError('');
      } catch (cause) { setError(cause instanceof Error ? cause.message : '无法创建空白图形。'); }
    }}>
      <label>名称<input value={name} onChange={event => setName(event.target.value)} /></label>
      <label>宽<input type="number" min={1} max={8192} value={size.width} onChange={event => setSize({ ...size, width: Number(event.target.value) })} /></label>
      <label>高<input type="number" min={1} max={8192} value={size.height} onChange={event => setSize({ ...size, height: Number(event.target.value) })} /></label>
      <Button disabled={disabled} type="submit" variant="secondary">新建空白图形</Button>
    </form>
    <label>导入可编辑 SVG（先预览）
      <input type="file" disabled={disabled} accept=".svg,image/svg+xml" onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (!file) return;
        const request = ++svgRequest.current;
        const revision = snapshot.revision;
        const instanceId = editorProjectStore.getProjectInstanceId();
        setSvgDraft(undefined);
        setError('');
        if (file.size > 1_000_000) { setError('SVG 超过 1 MB；请先拆分绘图。'); return; }
        void Promise.all([file.text(), import('../../domain/native-graphic-geometry')]).then(([source, { planEditableSvg }]) => {
          if (request !== svgRequest.current || editorProjectStore.getSnapshot() !== snapshot) return;
          setSvgDraft({ plan: planEditableSvg(source), revision, instanceId, name: file.name.replace(/\.svg$/iu, '') });
        }).catch(cause => {
          if (request === svgRequest.current) setError(cause instanceof Error ? cause.message : '无法读取 SVG。');
        });
      }} />
    </label>
    {svgDraft && <>
      <span role="status">可编辑几何：{svgDraft.plan.shapes.length} 项 · {svgDraft.plan.width} × {svgDraft.plan.height}</span>
      <EditableGeometryPreview plan={svgDraft.plan} label="安全 SVG 几何预览" />
      <SvgWarnings warnings={svgDraft.plan.warnings} />
      <Button type="button" variant="secondary" onClick={() => { svgRequest.current++; setSvgDraft(undefined); }}>取消 SVG 预览</Button>
      <Button type="button" disabled={disabled || !svgDraft.plan.shapes.length} onClick={() => {
        try {
          if (editorProjectStore.getSnapshot()?.revision !== svgDraft.revision ||
            editorProjectStore.getProjectInstanceId() !== svgDraft.instanceId) throw new Error('工程已更改，请重新预览 SVG。');
          const change = editorProjectStore.editProjectWithResult(project => {
            const result = createNativeGraphicFromSvgPlan(project, svgDraft.plan, { name: svgDraft.name });
            return { project: result.project, value: result.animationId };
          }, '导入可编辑 SVG');
          setSelected(change.value); setSvgDraft(undefined); setError('');
        } catch (cause) { setError(cause instanceof Error ? cause.message : '无法导入 SVG。'); }
      }}>导入为原生图形</Button>
    </>}
    <NativeBitmapTraceControls snapshot={snapshot} disabled={disabled} onCreated={setSelected} />
    {graphics.length > 0 && <label>原生定义<select value={selectedId} onChange={event => setSelected(event.target.value)}>
      <option value="">选择要编辑的定义</option>{graphics.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
    </select></label>}
    {current && <DrawingBoard key={current.id} definition={current} disabled={disabled} />}
    {error && <p role="alert">{error}</p>}
  </details>;
}
