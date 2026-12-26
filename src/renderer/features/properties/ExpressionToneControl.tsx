import { useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Layer, Project } from '../../../domain';
import { resolveActiveSkinIdAtTime, resolveLayerCharacter } from '../../../domain/selectors/layerCharacterAppearance';
import { upsertExpressionEventAtTime } from '../../../domain/services/ExpressionEventService';
import { expressionToneOptions } from '../../../domain/services/ExpressionToneService';
import type { GenesisVisualCommitRequest } from '../../../shared/genesis-visual-api';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { Button } from '../../ui';
import { GenesisScriptContext } from '../shots/GenesisScriptContext';

interface Props {
  project: Project;
  layer: Layer;
  shotId: string;
  timeMs: number;
  activeId?: string;
}

export function ExpressionToneControl({ project, layer, shotId, timeMs, activeId }: Props) {
  const actions = useContext(GenesisScriptContext);
  const [open, setOpen] = useState(false);
  const [pickedColor, setColor] = useState<string>();
  const [selectedId, setSelectedId] = useState('');
  const [linkedCharacterIds, setLinkedCharacterIds] = useState<string[]>([]);
  const frame = useMemo(() => ({ timeMs, activeId }), [timeMs, activeId]);
  const [pending, setPending] = useState<typeof frame>();
  const busy = pending === frame;
  const [error, setError] = useState('');
  const [plan, setPlan] = useState<{ request: GenesisVisualCommitRequest; frame: typeof frame; note?: string }>();
  const generation = useRef(0);
  useLayoutEffect(() => () => { generation.current++; }, [frame]);
  const actorId = layer.source.kind === 'character' ? layer.source.characterId : '';
  const all = useMemo(() => expressionToneOptions(project, actorId), [project, actorId]);
  const scope = useMemo(() => selectedId ? expressionToneOptions(project, actorId, [selectedId]) : all,
    [project, actorId, selectedId, all]);
  const snapshot = editorProjectStore.getSnapshot();
  const instance = editorProjectStore.getProjectInstanceId();
  if (!actions?.planVisual || !actions.commitVisual || !snapshot || instance === null || snapshot.project !== project ||
    !all.selected.length) return null;
  const color = pickedColor ?? scope.selected.find(row => row.expressionId === (selectedId || activeId))?.tone?.color ?? '#fae2da';
  const current = plan?.request.project === project && plan.request.baseRevision === snapshot.revision &&
    plan.request.openInstanceId === instance && plan.frame === frame ? plan : undefined;
  const matches = project.characters.filter(c => scope.related.some(row => row.characterId === c.id));
  const relatedIds = matches.filter(c => linkedCharacterIds.includes(c.id)).map(c => c.id);
  const canRestore = [...scope.selected, ...scope.related.filter(row => relatedIds.includes(row.characterId))].some(row => row.tone);
  const reset = () => { generation.current++; setPlan(undefined); setError(''); setPending(undefined); };

  async function preview(value: string) {
    if (!actions?.planVisual || !snapshot || instance === null || !scope.selected.length) return;
    reset();
    const serial = generation.current;
    const base = { project, projectRoot: snapshot.projectRoot, baseRevision: snapshot.revision, openInstanceId: instance };
    setPending(frame);
    try {
      const result = await actions.planVisual({ ...base, edit: { kind: 'expression-tone', shotId, layerId: layer.id,
        ...(selectedId && { expressionIds: [selectedId] }), alsoCharacterIds: relatedIds, color: value } });
      if (serial !== generation.current || editorProjectStore.getSnapshot() !== snapshot ||
        editorProjectStore.getProjectInstanceId() !== instance) return;
      if (!result.ok) { setError(result.message); return; }
      // Audition an expression even if it never appears in this shot. Only
      // the unchanged base and the colour plan token can reach commit.
      const trial = selectedId && selectedId !== activeId
        ? upsertExpressionEventAtTime(result.project, shotId, layer.id, selectedId, timeMs) : result.project;
      const actor = trial.characters.find(c => c.id === actorId);
      const events = trial.shots.find(s => s.id === shotId)?.timelineEvents ?? [];
      const skin = resolveActiveSkinIdAtTime(actor, layer, events, timeMs);
      const effective = resolveLayerCharacter(trial, layer, skin);
      const faceId = selectedId || activeId;
      const covered = actor?.expressions?.find(e => e.id === faceId)?.assetId !==
        effective?.expressions?.find(e => e.id === faceId)?.assetId;
      if (!actions.preview(trial, shotId, 'shot', {
        width: project.width, height: project.height, fit: 'contain', startTimeMs: timeMs, startPaused: true,
      })) { setError('请先关闭正在播放的预演。'); return; }
      const note = covered ? `${result.note ?? ''}此处另用替换图，保留原样。` : result.note;
      setPlan({ request: { ...base, token: result.token }, frame, note });
    } catch (e) {
      if (serial === generation.current) setError(e instanceof Error ? e.message : '试色失败。');
    } finally {
      if (serial === generation.current) setPending(undefined);
    }
  }

  async function apply() {
    if (!current || !actions?.commitVisual) return;
    const serial = ++generation.current;
    setPending(frame);
    try {
      const reply = await actions.commitVisual(current.request);
      if (serial !== generation.current) return;
      if (!reply.ok) { setError(reply.message); return; }
      setOpen(false); setPlan(undefined); setLinkedCharacterIds([]); setSelectedId(''); setColor(undefined);
    } catch (e) {
      if (serial === generation.current) setError(e instanceof Error ? e.message : '表情底色未保存。');
    } finally {
      if (serial === generation.current) setPending(undefined);
    }
  }

  return <div className="expression-tone" data-testid="expression-tone">
    <Button variant="secondary" aria-expanded={open} disabled={busy || layer.locked}
      onClick={() => { reset(); setOpen(!open); }}>表情底色</Button>
    {open && <fieldset disabled={busy || layer.locked}>
      <div>
        <input type="color" title="表情底色" aria-label="表情底色" value={color}
          onChange={e => { reset(); setColor(e.currentTarget.value); }} />
        <select aria-label="调色范围" value={selectedId}
          onChange={e => { reset(); setSelectedId(e.currentTarget.value); setLinkedCharacterIds([]); }}>
          <option value="">全部图片表情</option>
          {all.selected.map(row => <option key={row.expressionId} value={row.expressionId}>{row.name}</option>)}
        </select>
      </div>
      {matches.map(c => <label key={c.id}>
        <input type="checkbox" checked={linkedCharacterIds.includes(c.id)} onChange={e => {
          reset(); setLinkedCharacterIds(e.currentTarget.checked ? [...linkedCharacterIds, c.id] : linkedCharacterIds.filter(id => id !== c.id));
        }} />同步「{c.name}」的同图表情
      </label>)}
      {current?.note && <div role="status">{current.note}</div>}
      <div>
        <Button variant="secondary" disabled={!scope.selected.length}
          onClick={() => void preview(color)}>试色</Button>
        {canRestore && <Button variant="secondary" onClick={() => { setColor('#ffffff'); void preview('#ffffff'); }}>试原色</Button>}
        {current && <Button onClick={() => void apply()}>保存并应用</Button>}
      </div>
      {error && <p role="alert">{error}</p>}
    </fieldset>}
  </div>;
}
