import { useState, useSyncExternalStore } from 'react';
import type { AudioClip, Project, Shot } from '../../../domain';
import { findFootstepSounds, footstepSoundCatalog, footstepSoundDimensions, type FootstepSoundChoice } from '../../../domain/services/FootstepSoundSelection';
import { AudioClipService } from '../../../domain/services/AudioClipService';
import { bindEffectCue, effectDrivers, setEffectMarker, setEffectCueAudioTiming, unbindEffectCue } from '../../../domain/services/EffectCueService';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { Button } from '../../ui';
import { useTimelineUi } from '../timeline/timelineUiStore';

const soundLabels = { material: '材质', force: '力度', distance: '距离' } as const;
const audioClips = new AudioClipService();

function ContactSoundPicker({ project, clip, apply }: { project: Project; clip: AudioClip; apply: (assetId: string) => void }) {
  const [choice, setChoice] = useState<FootstepSoundChoice>({});
  const [selected, setSelected] = useState('');
  const catalog = footstepSoundCatalog(project, clip.offsetMs + clip.endMs - clip.startMs);
  const options = findFootstepSounds(catalog, choice);
  return <details>
    <summary>按录音属性换声</summary>
    {footstepSoundDimensions.map(dimension => {
      const values = [...new Set(catalog.flatMap(row => row.tags[dimension]))].sort();
      return values.length > 0 && <label key={dimension}>{soundLabels[dimension]}
        <select value={choice[dimension] ?? ''} onChange={event => {
          setChoice({ ...choice, [dimension]: event.target.value }); setSelected('');
        }}><option value="">不限</option>{values.map(value => <option key={value}>{value}</option>)}</select>
      </label>;
    })}
    {options.length ? <><label>录音<select value={selected} onChange={event => setSelected(event.target.value)}>
      <option value="">选择要替换的录音</option>{options.map(asset => <option key={asset.id} value={asset.id}>{asset.name}</option>)}
    </select></label><Button type="button" variant="secondary" disabled={!selected || selected === clip.assetId}
      onClick={() => { apply(selected); setSelected(''); }}>换声</Button></>
      : <span role="status">没有覆盖当前长度、符合所选属性的录音。</span>}
  </details>;
}

export function EffectCueControls({ shot }: { shot: Shot }) {
  const { currentTimeMs } = useTimelineUi();
  const snapshot = useSyncExternalStore(editorProjectStore.subscribe, editorProjectStore.getSnapshot);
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
      {!marker.footContact && <Button type="button" variant="secondary" onClick={() => run(() => editorProjectStore.editProject(project =>
        setEffectMarker(project, shot.id, { ...marker, timeMs: currentTimeMs }).project, '移动特效时间标记'))}>
        移到播放头
      </Button>}</div>)}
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
      {cue.audioClipIds.length > 0 && <ul>{cue.audioClipIds.flatMap(id => {
        const clip = shot.audioClips.find(item => item.id === id);
        if (!clip) return [];
        const locked = cue.lockedAudioClipIds?.includes(id) ?? false;
        const offset = clip.startMs - cue.lastDriverMs;
        const timing = (mode: Parameters<typeof setEffectCueAudioTiming>[4]) => run(() =>
          editorProjectStore.editProject(project => setEffectCueAudioTiming(project, shot.id, cue.id, id, mode), '设置声音联动'));
        const driverMarker = cue.driver.kind === 'marker' ? cue.driver.id : undefined;
        const contact = shot.timelineMarkers?.find(marker => marker.id === driverMarker)?.footContact;
        return [<li key={id}>{clip.name} · {locked ? '时间已锁定' : `偏移 ${offset > 0 ? '+' : ''}${offset} ms`}{' '}
          <Button type="button" variant="secondary" onClick={() => timing(locked ? 'follow' : 'lock')}>
            {locked ? '恢复声音跟随' : '锁定声音时间'}
          </Button>{' '}<Button type="button" variant="secondary" onClick={() => timing('detach')}>仅断开此声音</Button>
          {contact && clip.role === 'sfx' && snapshot && <ContactSoundPicker project={snapshot.project} clip={clip} apply={assetId => run(() =>
            editorProjectStore.editProject(project => {
              const latest = project.shots.find(row => row.id === shot.id);
              const bound = latest?.effectCues?.find(row => row.id === cue.id);
              if (!bound?.audioClipIds.includes(id)) throw new Error('这段声音已不属于当前关联。');
              editorProjectStore.assertAssetNotDeleting(assetId);
              return audioClips.replaceSource(project, { shotId: shot.id, clipId: id, assetId });
            }, '替换落脚声'))} />}
        </li>];
      })}</ul>}
    </div>)}
    {error && <p role="alert">{error}</p>}
  </details>;
}
