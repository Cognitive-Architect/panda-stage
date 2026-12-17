import { useMemo, useRef, useState, type PointerEvent } from 'react';
import { commandsToSvgPathD } from '../../../domain/fla-shape-vector';
import type { EvaluatedFlaGraphicNode } from '../../../domain/evaluate-fla-graphic';
import type { AdaptivePartsCharacter } from '../../../domain/models/character';
import { CharacterVectorSkinService } from '../../../domain/services/CharacterVectorSkinService';
import type { VectorSkinBrushStroke } from '../../../domain/models/vectorSkinBrush';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';

type Point = { x: number; y: number };
const service = new CharacterVectorSkinService();

export function CharacterVectorSkinBrush({ snapshot, character, skinId, disabled }: {
  snapshot: EditorProjectSnapshot; character: AdaptivePartsCharacter; skinId: string; disabled: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [mode, setMode] = useState<VectorSkinBrushStroke['mode']>('add');
  const [selectedBone, setSelectedBone] = useState('');
  const [radius, setRadius] = useState(28);
  const [strength, setStrength] = useState(0.65);
  const [cursor, setCursor] = useState<Point>();
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [exact, setExact] = useState(false);
  const [activeAnchor, setActiveAnchor] = useState<{ key: string; revision: number; instance: number | null }>();
  const stroke = useRef<{ pointerId: number; revision: number; instance: number | null; stroke: VectorSkinBrushStroke } | undefined>(undefined);
  const data = useMemo(() => {
    if (!expanded) return null;
    try { return { source: service.brushSource(snapshot.project, character.id, skinId) }; }
    catch (cause) { return { error: cause instanceof Error ? cause.message : '无法读取蒙皮锚点。' }; }
  }, [expanded, snapshot.project, character.id, skinId]);
  if (!expanded) return <button type="button" onClick={() => setExpanded(true)}>打开权重笔刷</button>;
  const source = data?.source;
  if (!source) return <p role="alert">{data?.error}</p>;
  const { anchors, visual, skin, overrides, automatic } = source;
  const boneId = skin.boneIds.includes(selectedBone) ? selectedBone : skin.boneIds[0]!;
  const anchor = activeAnchor?.revision === snapshot.revision && activeAnchor.instance === editorProjectStore.getProjectInstanceId()
    ? anchors.find(row => row.key === activeAnchor.key) : undefined;
  const anchorWeights = anchor && (overrides.get(anchor.key) ?? overrides.get(anchor.legacyKey) ?? automatic(anchor.point));
  const bounds = anchors.reduce((b, { point }) => ({
    minX: Math.min(b.minX, point.x), minY: Math.min(b.minY, point.y), maxX: Math.max(b.maxX, point.x), maxY: Math.max(b.maxY, point.y),
  }), { minX: 0, minY: 0, maxX: 1, maxY: 1 });
  const pad = Math.max(8, Math.max(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY) * 0.06);
  const paths = (nodes: readonly EvaluatedFlaGraphicNode[]): React.ReactNode => nodes.flatMap(node => {
    if (!node.renderable) return [];
    const vector = node.vectorVisual;
    if (!vector) return paths(node.children);
    const m = node.worldTransform;
    return <g key={JSON.stringify(node.path)} transform={`matrix(${m.a} ${m.b} ${m.c} ${m.d} ${m.tx - visual.anchor.x} ${m.ty - visual.anchor.y})`}>
      <g transform={`translate(${-vector.baseViewBox.x} ${-vector.baseViewBox.y})`}>
        {vector.regions.map(region => <path key={region.regionRef} d={region.contours.map(contour => commandsToSvgPathD(contour.commands)).join(' ')}
          fill={region.fill.color ?? '#8d98a5'} fillOpacity={region.fill.opacity * 0.65} fillRule={region.fill.fillRule}
          stroke="#83a5c4" strokeWidth={0.8} />)}
      </g>
    </g>;
  });
  const local = (event: PointerEvent<SVGSVGElement>): Point | undefined => {
    const matrix = event.currentTarget.getScreenCTM();
    if (!matrix) return;
    const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    return { x: point.x, y: point.y };
  };
  return <div className="animation-key-selection">
    <div className="animation-curve-fields">
      <label>目标骨骼<select value={boneId} disabled={disabled} onChange={event => setSelectedBone(event.target.value)}>
        {skin.boneIds.map(id => <option key={id} value={id}>{character.bones?.find(bone => bone.id === id)?.name ?? id}</option>)}
      </select></label>
      <label>笔刷<select value={mode} disabled={disabled} onChange={event => setMode(event.target.value as typeof mode)}>
        <option value="add">增加权重</option><option value="subtract">减少权重</option>
        <option value="smooth">抹平相邻锚点权重</option>
        <option value="unbound">局部不绑定</option><option value="local-rebind">仅此处重新自动绑定</option>
      </select></label>
      <label>半径<input type="number" min={1} max={8192} value={radius} disabled={disabled}
        onChange={event => setRadius(Math.max(1, Math.min(8192, Number(event.target.value))))} /></label>
      <label>强度<input type="range" min={0} max={1} step={0.05} value={strength} disabled={disabled}
        onChange={event => setStrength(Number(event.target.value))} /></label>
      <button type="button" onClick={() => { stroke.current = undefined; setExpanded(false); }}>收起权重笔刷</button>
    </div>
    <svg aria-label="在部件原稿上刷权重" role="img" style={{ width: '100%', maxHeight: 250, touchAction: 'none', background: '#223248' }}
      viewBox={`${bounds.minX - pad} ${bounds.minY - pad} ${bounds.maxX - bounds.minX + 2 * pad} ${bounds.maxY - bounds.minY + 2 * pad}`}
      onPointerDown={event => {
        if (disabled || event.button !== 0 || editorProjectStore.getSnapshot()?.revision !== snapshot.revision) return;
        const point = local(event);
        if (!point) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        stroke.current = { pointerId: event.pointerId, revision: snapshot.revision, instance: editorProjectStore.getProjectInstanceId(),
          stroke: { points: [point], radius, strength, mode, ...(mode === 'add' || mode === 'subtract' ? { boneId } : {}) } };
        setCursor(point); setError('');
      }}
      onPointerMove={event => {
        const point = local(event);
        setCursor(point);
        const active = stroke.current;
        if (!point || active?.pointerId !== event.pointerId) return;
        const last = active.stroke.points.at(-1)!;
        if (Math.hypot(point.x - last.x, point.y - last.y) < Math.max(1, active.stroke.radius / 5)) return;
        if (active.stroke.points.length < 128) active.stroke.points.push(point);
        else active.stroke.points[127] = point;
      }}
      onPointerLeave={() => setCursor(undefined)}
      onPointerCancel={() => { stroke.current = undefined; setCursor(undefined); }}
      onLostPointerCapture={() => { stroke.current = undefined; setCursor(undefined); }}
      onPointerUp={event => {
        const active = stroke.current;
        stroke.current = undefined;
        if (disabled || active?.pointerId !== event.pointerId) return;
        try {
          if (editorProjectStore.getSnapshot()?.revision !== active.revision || editorProjectStore.getProjectInstanceId() !== active.instance)
            throw new Error('工程在笔划期间已变化，本笔未写入。');
          const outcome = editorProjectStore.editProjectWithResult(project => {
            const next = service.paint(project, character.id, skinId, active.stroke);
            return { project: next.project, value: next.changedAnchors };
          }, '一笔修改矢量蒙皮权重');
          setStatus(outcome.value ? `已调整 ${outcome.value} 个锚点。` : '本笔未覆盖锚点。');
        } catch (cause) { setError(cause instanceof Error ? cause.message : '这一笔未提交。'); }
      }}>
      <g pointerEvents="none">
        {(visual.layers ?? []).map((layer, index) => <g key={index}>{paths(layer.nodes)}</g>)}
        {anchors.slice(0, 1_500).map(anchor => {
          const current = overrides.get(anchor.key) ?? overrides.get(anchor.legacyKey);
          const share = (current ?? automatic(anchor.point)).find(row => row.boneId === boneId)?.weight ?? 0;
          return <circle key={anchor.key} cx={anchor.point.x} cy={anchor.point.y} r={1.8}
            fill={current?.length === 0 ? '#758093' : `rgba(92, 249, 185, ${0.18 + share * 0.82})`} />;
        })}
        {cursor && <circle cx={cursor.x} cy={cursor.y} r={radius} fill="none" stroke="#bdfdec" strokeDasharray="3 2" />}
      </g>
    </svg>
    <details open={exact} onToggle={event => setExact(event.currentTarget.open)}>
      <summary>精确编辑锚点权重</summary>
      {exact && <>
        <label>锚点<select disabled={disabled} value={anchor?.key ?? ''} onChange={event => setActiveAnchor({
          key: event.target.value, revision: snapshot.revision, instance: editorProjectStore.getProjectInstanceId(),
        })}>
          <option value="">选择当前原稿中的锚点</option>
          {anchors.map((row, index) => <option key={row.key} value={row.key}>
            {index + 1} · ({Math.round(row.point.x)}, {Math.round(row.point.y)})
          </option>)}
        </select></label>
        {anchor && <form key={`${snapshot.revision}:${anchor.key}:${boneId}`} onSubmit={event => {
          event.preventDefault(); setError('');
          try {
            if (disabled || !activeAnchor || editorProjectStore.getSnapshot()?.revision !== activeAnchor.revision ||
              editorProjectStore.getProjectInstanceId() !== activeAnchor.instance)
              throw new Error('锚点所在工程已变化，请重新选择。');
            const weight = Number(new FormData(event.currentTarget).get('weight'));
            editorProjectStore.editProject(project => service.setAnchorWeight(project, character.id, skinId,
              { anchorKey: anchor.key, boneId, weight }).project, '精确设置矢量蒙皮权重');
            setActiveAnchor({ ...activeAnchor, revision: editorProjectStore.getSnapshot()!.revision });
            setStatus('已按输入设置权重，其余骨骼分摊剩余权重。');
          } catch (cause) { setError(cause instanceof Error ? cause.message : '权重未提交。'); }
        }}>
          <label>当前骨骼权重<input name="weight" type="number" min={0} max={1} step="any" required disabled={disabled}
            defaultValue={Number((anchorWeights?.find(row => row.boneId === boneId)?.weight ?? 0).toFixed(6))} /></label>
          <button type="submit" disabled={disabled}>应用精确权重</button>
        </form>}
      </>}
    </details>
    {status && <small role="status">{status}</small>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
