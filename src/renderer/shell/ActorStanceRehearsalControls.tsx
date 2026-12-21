import { useState, type FormEvent } from 'react';
import { evaluateShotAtTime } from '../../domain/evaluate-shot-at-time';
import { evaluatedLayerWorldMatrix } from '../../domain/layer-parent-space';
import { clampLayerPosition } from '../../domain/services/LayerService';
import type { z } from 'zod';
import type { CharacterAction } from '../../domain/models/character';
import type { Project } from '../../domain/models/project';
import type { Shot } from '../../domain/models/shot';
import { editorialClock, editorialSequence } from '../../domain/selectors/editorialClock';
import { frameIndexForTimeMs, frameTimeMs, lastValidFrameTime } from '../../domain/timeline/frame-grid';
import type { DesktopRehearsalOperationSchema } from '../../shared/desktop-automation-api';
import { Button } from '../ui';

type Operation = z.infer<typeof DesktopRehearsalOperationSchema>;
type Actor = { layerId: string; characterId: string; label: string; controller?: { id: string; name: string };
  actions: ReadonlyArray<{ id: string; name: string }> };
type Choice = { layerId: string; offsetX: string; actionId: string };
const blank = (): Choice => ({ layerId: '', offsetX: '0', actionId: '' });

function nativeScope(project: Project, shot: Shot) {
  if (shot.sharedSceneLink || project.shotFinals?.some(row => row.shotId === shot.id)) return undefined;
  const active = editorialSequence(project);
  if (!active) return { startMs: 0, endMs: shot.durationMs, label: '原镜头' };
  const own = editorialClock(project).spans.filter(row => row.shot.id === shot.id);
  if (own.length !== 1) return undefined;
  const span = own[0]!;
  if (!span.occurrence || span.occurrence.takeId || span.occurrence.exchange?.gap || span.reverse || span.rate !== 1) return undefined;
  return { startMs: span.sourceInMs, endMs: span.sourceOutMs, label: `当前剪法 · 第 ${span.index + 1} 次出镜` };
}

function eligibleActors(project: Project, shot: Shot): Actor[] {
  return shot.layers.flatMap((layer, index) => {
    if (layer.source.kind !== 'character' || layer.locked || layer.parentKeys?.length || layer.parentAttachment) return [];
    const characterId = layer.source.characterId;
    const character = project.characters.find(row => row.id === characterId);
    if (!character) return [];
    const controller = layer.parentLayerId ? shot.layers.find(row => row.id === layer.parentLayerId && row.source.kind === 'control') : undefined;
    // Existing controllers are reused only for their own stable, unanimated
    // binding. A controller shared by another actor/object must not move as a side effect.
    if (layer.parentLayerId && (!controller || controller.locked || controller.parentLayerId || controller.parentKeys?.length ||
      controller.shotMotion?.tracks.some(track => track.keys.length) || shot.layers.some(other => other.id !== layer.id &&
        (other.parentLayerId === controller.id || other.parentKeys?.some(key => key.parentLayerId === controller.id))))) return [];
    const actions = character.actions?.filter((action: CharacterAction) => !('kind' in action) || !action.instanceScope ||
      action.instanceScope.layerId === layer.id) ?? [];
    return [{ layerId: layer.id, characterId, label: `${layer.name} · 图层 ${index + 1}`,
      ...(controller && { controller: { id: controller.id, name: controller.name } }), actions }];
  });
}

export function ActorStanceRehearsalControls({ project, shot, currentTimeMs, disabled, submit }: {
  project: Project; shot: Shot; currentTimeMs: number; disabled: boolean;
  submit: (plan: { operations: Operation[]; label: string }) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [startFrame, setStartFrame] = useState<string>();
  const [endFrame, setEndFrame] = useState<string>();
  const [choices, setChoices] = useState<[Choice, Choice]>(() => [blank(), blank()]);
  const scope = expanded ? nativeScope(project, shot) : undefined;
  const actors = scope ? eligibleActors(project, shot) : [];
  const closest = scope ? frameIndexForTimeMs(scope.startMs) : 0;
  const first = scope && frameTimeMs(closest) < scope.startMs ? closest + 1 : closest;
  const last = scope ? frameIndexForTimeMs(lastValidFrameTime(scope.endMs - 1)) : 0;
  const from = startFrame ?? String(Math.max(first, Math.min(last - 1, frameIndexForTimeMs(currentTimeMs))));
  const to = endFrame ?? String(Math.min(last, Number(from) + 12));
  const startMs = frameTimeMs(Number(from)), endMs = frameTimeMs(Number(to));
  const selected = choices.map(choice => ({ choice, actor: actors.find(row => row.layerId === choice.layerId) }));
  const ready = !disabled && !!scope && from.trim() !== '' && to.trim() !== '' &&
    Number.isSafeInteger(Number(from)) && Number.isSafeInteger(Number(to)) &&
    Number(from) >= first && Number(to) <= last && startMs >= scope.startMs && endMs < scope.endMs && startMs < endMs &&
    choices[0].layerId !== choices[1].layerId && selected.every(({ choice, actor }) => actor &&
      choice.offsetX.trim() !== '' && Number.isFinite(Number(choice.offsetX)) &&
      (!choice.actionId || actor.actions.some(action => action.id === choice.actionId))) &&
    choices.some(choice => Number(choice.offsetX) !== 0 || choice.actionId);

  function change(index: number, patch: Partial<Choice>) {
    setChoices(current => current.map((row, slot) => slot === index ? { ...row, ...patch } : row) as [Choice, Choice]);
  }
  function run(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || !scope) return;
    const setup: Operation[] = [], animation: Operation[] = [];
    const poses = evaluateShotAtTime(shot, startMs, project).layers;
    for (const { choice, actor } of selected) {
      if (!actor) return;
      const controllerLayerId = actor.controller?.id ?? crypto.randomUUID();
      if (!actor.controller) {
        const pose = poses.find(layer => layer.id === actor.layerId);
        const center = pose && !pose.parentSpaceUnavailable ? evaluatedLayerWorldMatrix(pose) : undefined;
        setup.push({ name: 'layer.controller.create-and-bind', shotId: shot.id, controllerLayerId,
          ...(center && { pivot: clampLayerPosition({ x: center.tx, y: center.ty }) }),
          timeMs: startMs, actors: [{ layerId: actor.layerId, characterId: actor.characterId }] });
      }
      const offsetX = Number(choice.offsetX);
      if (offsetX) for (const [timeMs, x] of [[startMs, 0], [endMs, offsetX]] as const) {
        animation.push({ name: 'layer.keyframe', shotId: shot.id, layerId: controllerLayerId,
          edit: { kind: 'upsert', timeMs, values: { 'transform.offsetX': x } } });
      }
      if (choice.actionId) animation.push({ name: 'action.edit', shotId: shot.id, layerId: actor.layerId,
        edit: { kind: 'place', startMs, endMs, actionId: choice.actionId } });
    }
    submit({ operations: [...setup, ...animation], label: `双人试排 · ${scope.label} · F${from}–F${to}` });
  }

  return <details onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>双人站位试排</summary>
    {expanded && (!scope ? <p>仅支持未定稿的原镜头或当前剪法中唯一一次未选演法的正放原速出镜。</p>
      : actors.length < 2 ? <p>需要两位可编辑演员。已有控制层须只绑定该演员且还没有动画键。</p>
      : <form onSubmit={run}>
        <fieldset disabled={disabled}>
          <legend>{scope.label}</legend>
          <label>起始帧<input type="number" min={first} max={last} value={from} onChange={event => setStartFrame(event.currentTarget.value)} /></label>
          <label>结束帧<input type="number" min={first} max={last} value={to} onChange={event => setEndFrame(event.currentTarget.value)} /></label>
          {selected.map(({ choice, actor }, index) => <div className="rehearsal-workbench-row" key={index}>
            <label>演员 {index + 1}<select value={choice.layerId} onChange={event => change(index, { layerId: event.currentTarget.value, actionId: '' })}>
              <option value="">选择演员图层</option>
              {actors.map(row => <option key={row.layerId} value={row.layerId} disabled={choices[1 - index]?.layerId === row.layerId}>{row.label}</option>)}
            </select></label>
            {actor && <>
              <span>{actor.controller ? '沿用已绑定控制层：' + actor.controller.name : '在候选中创建并绑定控制层'}</span>
              <label>演员 {index + 1} 横移（像素）<input type="number" step="any" value={choice.offsetX}
                onChange={event => change(index, { offsetX: event.currentTarget.value })} /></label>
              {!!actor.actions.length && <label>演员 {index + 1} 动作<select value={choice.actionId}
                onChange={event => change(index, { actionId: event.currentTarget.value })}>
                <option value="">不添加动作</option>
                {actor.actions.map(action => <option key={action.id} value={action.id}>{action.name}</option>)}
              </select></label>}
            </>}
          </div>)}
          <Button type="submit" disabled={!ready}>生成双人候选</Button>
        </fieldset>
      </form>)}
  </details>;
}
