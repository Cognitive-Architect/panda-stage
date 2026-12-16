import { useState } from 'react';
import type { Shot } from '../../../domain';
import { bindEffectCue, effectDrivers, setEffectMarker, unbindEffectCue } from '../../../domain/services/EffectCueService';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { Button } from '../../ui';
import { useTimelineUi } from '../timeline/timelineUiStore';

export function EffectCueControls({ shot }: { shot: Shot }) {
  const { currentTimeMs } = useTimelineUi();
  const [markerName, setMarkerName] = useState('');
  const [driverKey, setDriverKey] = useState('');
  const [error, setError] = useState('');
  const drivers = effectDrivers(shot);
  const driver = drivers.find(row => JSON.stringify(row.driver) === driverKey)?.driver;
  const run = (edit: () => void) => {
    try { edit(); setError(''); }
    catch (cause) { setError(cause instanceof Error ? cause.message : '无法修改特效关联。'); }
  };
  return <details className="animation-key-selection">
    <summary>特效时间标记与关联</summary>
    <label>标记名称<input value={markerName} onChange={event => setMarkerName(event.target.value)} /></label>
    <Button type="button" variant="secondary" disabled={!markerName.trim()} onClick={() => run(() => {
      editorProjectStore.editProject(project => setEffectMarker(project, shot.id, {
        name: markerName.trim(), timeMs: currentTimeMs,
      }).project, '新建特效时间标记');
      setMarkerName('');
    })}>在播放头处添加标记</Button>
    {shot.timelineMarkers?.map(marker => <div key={marker.id}>{marker.name} · {marker.timeMs} ms{' '}
      <Button type="button" variant="secondary" onClick={() => run(() => editorProjectStore.editProject(project =>
        setEffectMarker(project, shot.id, { ...marker, timeMs: currentTimeMs }).project, '移动特效时间标记'))}>
        移到播放头
      </Button></div>)}
    {drivers.length > 0 && <label>跟随<select value={driverKey} onChange={event => setDriverKey(event.target.value)}>
      <option value="">请选择动作、标记、对白或声音</option>
      {drivers.map(row => <option key={JSON.stringify(row.driver)} value={JSON.stringify(row.driver)}>{row.label} · {row.timeMs} ms</option>)}
    </select></label>}
    {driver && <Button type="button" variant="secondary" onClick={() => run(() => {
      const layerIds = [...selectionStore.getSelectedLayerIds()];
      const audioClipIds = selectionStore.getSelectedClips().filter(item => item.clipKind === 'sfx').map(item => item.clipId);
      editorProjectStore.editProject(project => {
        const current = project.shots.find(item => item.id === shot.id)!;
        return bindEffectCue(project, shot.id, { name: '所选特效与声音', driver, layerIds,
          eventIds: current.timelineEvents.filter(row => layerIds.includes(row.layerId)).map(row => row.id), audioClipIds }).project;
      }, '关联所选特效与声音');
    })}>关联选中的效果和音效</Button>}
    {shot.effectCues?.map(cue => <div key={cue.id}>
      {cue.name} · {cue.lastDriverMs} ms
      {cue.layerIds.length ? ` · ${cue.layerIds.length} 个可编辑图层` : ''}
      {cue.audioClipIds.length ? ` · ${cue.audioClipIds.length} 段声音` : ''}
      {' '}<Button type="button" variant="secondary" onClick={() => run(() =>
        editorProjectStore.editProject(project => unbindEffectCue(project, shot.id, cue.id), '解除特效关联'))}>解除关联</Button>
    </div>)}
    {error && <p role="alert">{error}</p>}
  </details>;
}
