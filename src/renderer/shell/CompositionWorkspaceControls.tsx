import { CompositionTimingControls } from './CompositionTimingControls';
import { useState, useSyncExternalStore } from 'react';
import { addCompositionInstance, createBlankComposition, forkCompositionInstance, planCompositionSeal, sealComposition, setCompositionCrop, setCompositionInstanceCrop,
  unwrapCompositionInstance, type CompositionSealMedia } from '../../domain/services/CompositionService';
import { editorProjectStore } from '../stores/EditorProjectStore';
import { selectionStore } from '../stores/selectionStore';
import { shotStore } from '../stores/shotStore';
import { CompositionParameterControls } from './CompositionParameterControls';
import { Button } from '../ui';
import { enterCompositionEditor, exitCompositionEditor } from './compositionEditorContext';

function selectedAudioClips() {
  return selectionStore.getSelectedClips()
    .filter(item => item.clipKind === 'bgm' || item.clipKind === 'sfx' || item.clipKind === 'dialogue-audio')
    .map(item => item.clipId);
}

export function CompositionWorkspaceControls({ disabled = false }: { disabled?: boolean }) {
  const snapshot = useSyncExternalStore(editorProjectStore.subscribePresentation, editorProjectStore.getEditingSnapshot);
  const shotId = useSyncExternalStore(shotStore.subscribe, shotStore.getCurrentShotId);
  const layerId = useSyncExternalStore(selectionStore.subscribe, selectionStore.getSelectedLayerId, selectionStore.getSelectedLayerId);
  const [name, setName] = useState('');
  const [width, setWidth] = useState('1920'), [height, setHeight] = useState('1080'), [duration, setDuration] = useState('2');
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
  const [unwrapNotice, setUnwrapNotice] = useState('');
  const [sealPreview, setSealPreview] = useState<{
    shotId: string; name: string; layers: string[]; audio: string[]; revision: number; instanceId: number | null;
    blockers: string[]; media: CompositionSealMedia;
  }>();
  const current = editorProjectStore.getCompositionDefinition();
  if (!snapshot) return null;
  const run = (fn: () => void) => {
    try { setUnwrapNotice(''); fn(); setError(''); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
  };
  const compositionId = selected || snapshot.project.compositions?.[0]?.id;
  const instance = snapshot.project.shots.find(shot => shot.id === shotId)?.layers.find(layer => layer.id === layerId && layer.source.kind === 'composition');
  const timingDefinitionId = instance?.source.kind === 'composition' ? instance.source.compositionId : undefined;
  const timingDefinition = snapshot.project.compositions?.find(item => item.id === timingDefinitionId);

  const instanceCrop = instance?.compositionCrop ?? timingDefinition?.crop;
  return <details className="animation-key-selection">
    <summary>{current ? `正在编辑合成 · ${current.name}` : '合成'}</summary>
    <div className="animation-curve-fields">
      {current && <Button variant="secondary" disabled={disabled} onClick={() => run(exitCompositionEditor)}>返回外层</Button>}
      <label>名称<input value={name} onChange={event => setName(event.target.value)} placeholder="合成" /></label>
      <label>宽<input type="number" min="1" max="8192" value={width} onChange={event => setWidth(event.target.value)} /></label>
      <label>高<input type="number" min="1" max="8192" value={height} onChange={event => setHeight(event.target.value)} /></label>
      <label>时长（秒）<input type="number" min="0.1" step="0.1" value={duration} onChange={event => setDuration(event.target.value)} /></label>
      <Button disabled={disabled} variant="secondary" onClick={() => run(() => {
        const result = editorProjectStore.editProjectWithResult(project => {
          const change = createBlankComposition(project, { name: name.trim() || '空白合成',
            durationMs: Math.round(Number(duration) * 1000), width: Number(width), height: Number(height) });
          return { project: change.project, value: change.definition.id };
        }, '新建空白合成');
        setSelected(result.value);
        enterCompositionEditor(result.value);
      })}>新建空白合成</Button>
      <Button disabled={disabled || !shotId} variant="secondary" onClick={() => run(() => {
        if (!shotId) return;
        const audioClipIds = selectedAudioClips();
        const ids = [...selectionStore.getSelectedLayerIds()];
        const plan = planCompositionSeal(snapshot.project, shotId, { layerIds: ids, audioClipIds });
        setSealPreview({ shotId, name: name.trim() || '合成', layers: ids, audio: audioClipIds, revision: snapshot.revision,
          instanceId: editorProjectStore.getProjectInstanceId(), blockers: plan.blockers, media: plan.media });
      })}>预览封装所选图层和声音</Button>
      {sealPreview && <section aria-label="封装选区预览">
        <p>「{sealPreview.name}」将包含 {sealPreview.layers.length} 个图层、{sealPreview.media.dialogues.length} 句对白和 {sealPreview.media.audio.length} 段声音。</p>
        {sealPreview.media.dialogues.length > 0 && <ul>{sealPreview.media.dialogues.map(line =>
          <li key={line.id}>对白：{line.text}</li>)}</ul>}
        {sealPreview.media.audio.length > 0 && <ul>{sealPreview.media.audio.map(clip =>
          <li key={clip.id}>{clip.linkedOnly ? '随对白带入：' : '已选声音：'}{clip.name}</li>)}</ul>}
        {sealPreview.blockers.length > 0 && <ul>{sealPreview.blockers.map(reason => <li key={reason}>{reason}</li>)}</ul>}
        <Button type="button" variant="secondary" onClick={() => setSealPreview(undefined)}>返回调整选区</Button>
        <Button type="button" disabled={disabled || sealPreview.blockers.length > 0} onClick={() => run(() => {
          if (shotStore.getCurrentShotId() !== sealPreview.shotId ||
            editorProjectStore.getProjectInstanceId() !== sealPreview.instanceId ||
            editorProjectStore.getEditingSnapshot()?.revision !== sealPreview.revision ||
            JSON.stringify([...selectionStore.getSelectedLayerIds()].sort()) !== JSON.stringify([...sealPreview.layers].sort()) ||
            JSON.stringify(selectedAudioClips().sort()) !== JSON.stringify([...sealPreview.audio].sort())) {
            setSealPreview(undefined);
            throw new Error('镜头、工程或选区已变动，请重新预览。');
          }
          const result = editorProjectStore.editProjectWithResult(project => {
            const sealed = sealComposition(project, sealPreview.shotId, { name: sealPreview.name, layerIds: sealPreview.layers, audioClipIds: sealPreview.audio });
            return { project: sealed.project, value: sealed };
          }, '封装选区为合成');
          setSealPreview(undefined);
          setSelected(result.value.definition.id);
          selectionStore.setSelectedLayerIds([result.value.instance.id], result.value.instance.id);
        })}>确认封装此选区</Button>
      </section>}
      {!!snapshot.project.compositions?.length && <>
        <label>定义<select value={compositionId ?? ''} onChange={event => setSelected(event.target.value)}>
          {snapshot.project.compositions.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        <Button disabled={disabled || !compositionId} variant="secondary" onClick={() => run(() => {
          if (compositionId) enterCompositionEditor(compositionId);
        })}>进入定义</Button>
        <Button disabled={disabled || !compositionId || !shotId} variant="secondary" onClick={() => run(() => {
          if (!shotId || !compositionId) return;
          const result = editorProjectStore.editProjectWithResult(project => {
            const added = addCompositionInstance(project, shotId, compositionId);
            return { project: added.project, value: added.layer.id };
          }, '放置合成实例');
          selectionStore.setSelectedLayerIds([result.value], result.value);
        })}>放置实例</Button>
      </>}
      {instance && shotId && <>
        <Button disabled={disabled} variant="secondary" onClick={() => run(() => {
          const forked = editorProjectStore.editProjectWithResult(project => {
            const result = forkCompositionInstance(project, shotId, instance.id, name.trim() || `${instance.name} 副本`);
            return { project: result.project, value: result.definition.id };
          }, '独立化合成实例');
          setSelected(forked.value);
        })}>独立化选中实例</Button>
        <Button disabled={disabled} variant="secondary" onClick={() => run(() => {
          const expanded = editorProjectStore.editProjectWithResult(project => {
            const result = unwrapCompositionInstance(project, shotId, instance.id);
            return { project: result.project, value: { layerIds: result.layerIds, notices: result.notices } };
          }, '展开合成实例');
          selectionStore.setSelectedLayerIds(expanded.value.layerIds);
          setUnwrapNotice(expanded.value.notices.join('；'));
        })}>原位展开</Button>
      </>}
      {current && <details>
        <summary>裁剪合成画幅</summary>
        <form key={current.id + JSON.stringify(current.crop)} onSubmit={event => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          run(() => editorProjectStore.editProject(project => setCompositionCrop(project, current.id, {
            x: Number(form.get('x')), y: Number(form.get('y')), width: Number(form.get('w')), height: Number(form.get('h')),
          }), '设置合成裁剪'));
        }}>
          <label>左<input name="x" type="number" min="0" defaultValue={current.crop?.x ?? 0} required /></label>
          <label>上<input name="y" type="number" min="0" defaultValue={current.crop?.y ?? 0} required /></label>
          <label>宽<input name="w" type="number" min="1" defaultValue={current.crop?.width ?? current.width} required /></label>
          <label>高<input name="h" type="number" min="1" defaultValue={current.crop?.height ?? current.height} required /></label>
          <Button type="submit" disabled={disabled}>应用裁剪</Button>
          <Button type="button" variant="secondary" disabled={disabled || !current.crop} onClick={() => run(() =>
            editorProjectStore.editProject(project => setCompositionCrop(project, current.id, null), '恢复合成完整画幅'))}>恢复完整画幅</Button>
        </form>
      </details>}
      {instance && shotId && timingDefinition && <>
        <details>
          <summary>只裁剪此实例</summary>
          <form key={instance.id + JSON.stringify(instanceCrop)} onSubmit={event => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            run(() => editorProjectStore.editProject(project => setCompositionInstanceCrop(project, shotId, instance.id, {
              x: Number(form.get('x')), y: Number(form.get('y')), width: Number(form.get('w')), height: Number(form.get('h')),
            }), '只裁剪此实例'));
          }}>
            <label>左<input name="x" type="number" min="0" defaultValue={instanceCrop?.x ?? 0} required /></label>
            <label>上<input name="y" type="number" min="0" defaultValue={instanceCrop?.y ?? 0} required /></label>
            <label>宽<input name="w" type="number" min="1" defaultValue={instanceCrop?.width ?? timingDefinition.width} required /></label>
            <label>高<input name="h" type="number" min="1" defaultValue={instanceCrop?.height ?? timingDefinition.height} required /></label>
            <Button type="submit" disabled={disabled || instance.locked}>应用到此实例</Button>
            <Button type="button" variant="secondary" disabled={disabled || instance.locked || !instance.compositionCrop}
              onClick={() => run(() => editorProjectStore.editProject(project => setCompositionInstanceCrop(project, shotId, instance.id, null),
                '恢复定义的默认裁剪'))}>恢复定义裁剪</Button>
          </form>
        </details>
        <CompositionTimingControls disabled={disabled} definition={timingDefinition}
          shotId={shotId} layer={instance} fps={snapshot.project.fps} />
      </>}
      <CompositionParameterControls disabled={disabled} editing={current} instance={instance} shotId={shotId} project={snapshot.project} />
      {error && <p role="alert">{error}</p>}
      {unwrapNotice && <p role="status">{unwrapNotice}</p>}
    </div>
  </details>;
}
