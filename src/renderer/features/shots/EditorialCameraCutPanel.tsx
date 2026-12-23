import { useContext, useState } from 'react';
import type { EditorialSequence } from '../../../domain/models/editorialSequence';
import type { SceneAngle, SceneCutRequest } from '../../../domain/models/editorialCameraCut';
import { editorialClock, editorialView } from '../../../domain/selectors/editorialClock';
import { cameraCutRelativeToSound, cameraSoundReferenceKey, editorialCameraSoundReferences } from '../../../domain/selectors/editorialCameraSoundReferences';
import { editSceneCut, loadSceneCutComparison, planSceneCuts, reanchorSceneCutToSound, SCENE_ANGLE_LABELS } from '../../../domain/services/EditorialCameraCutService';
import { resolveTimelineFrameTime } from '../../../domain/timeline/frame-grid';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { GenesisScriptContext } from './GenesisScriptContext';

export function EditorialCameraCutPanel({ snapshot, sequence, disabled }: { snapshot: EditorProjectSnapshot; sequence: EditorialSequence; disabled: boolean }) {
  const actions = useContext(GenesisScriptContext);
  const [occurrenceId, setOccurrence] = useState('');
  const [reaction, setReaction] = useState('');
  const [hand, setHand] = useState('');
  const [prop, setProp] = useState('');
  const [sound, setSound] = useState<'hold' | 'sound-first' | 'picture-first'>('hold');
  const [soundReference, setSoundReference] = useState('');
  const [notice, setNotice] = useState('');
  const [plan, setPlan] = useState<{ source: EditorProjectSnapshot; candidate: ReturnType<typeof planSceneCuts> }>();
  const [reanchor, setReanchor] = useState<{ source: EditorProjectSnapshot; sequenceId: string; project: EditorProjectSnapshot['project'] }>();
  const project = snapshot.project;
  const chosen = editorialClock(editorialView(project, sequence.id)).spans.find(row => row.occurrence?.id === occurrenceId);
  const takes = project.shotTakes?.find(row => row.shotId === chosen?.shot.id)?.takes ?? [];
  const guard = (action: () => void) => {
    if (disabled || editorProjectStore.getSnapshot() !== snapshot) { setNotice('工程已变更，请重新检查试剪。'); return; }
    try { setNotice(''); action(); } catch (cause) { setNotice(cause instanceof Error ? cause.message : String(cause)); }
  };
  const preview = (model: typeof project, id: string, fromMs?: number, editSavedVersion = false) => {
    const item = loadSceneCutComparison(model, id);
    if (!actions?.preview(editorialView(model, id), item.shotId, 'project',
      { width: model.width, height: model.height, fit: 'contain', ...(editSavedVersion && { sceneCutEdits: 'saved-version' as const }), startTimeMs: fromMs === undefined ? item.startMs : Math.max(item.startMs, Math.round(fromMs - 550)) })) throw new Error('不能打开正式试剪预览，请先关闭其他预览。');
  };
  const soundReferences = chosen ? editorialCameraSoundReferences(project, sequence.id, occurrenceId) : [];
  const selectedSound = (reaction || hand || prop) ? soundReferences.find(row => cameraSoundReferenceKey(row) === soundReference) : undefined;
  const start = () => guard(() => {
    if (!chosen?.occurrence) return;
    const angles: SceneCutRequest['angles'] = [{ angle: 'wide', takeId: chosen.occurrence.takeId },
      ...(reaction ? [{ angle: 'reaction' as const, takeId: reaction }] : []),
      ...(hand ? [{ angle: 'hand' as const, takeId: hand }] : []),
      ...(prop ? [{ angle: 'prop' as const, takeId: prop }] : [])];
    const cut = (fraction: number, angle: SceneAngle) => {
      const sourceTimeMs = selectedSound
        ? cameraCutRelativeToSound(selectedSound.atMs, project.fps, chosen, sound)
        : resolveTimelineFrameTime(chosen.sourceInMs + fraction * (chosen.sourceOutMs - chosen.sourceInMs),
          chosen.shot.durationMs, project.fps);
      if (sourceTimeMs === undefined) throw new Error('这个声画先后会把画面切点推出本次出镜，请另选声音参照。');
      return sourceTimeMs > chosen.sourceInMs && sourceTimeMs < chosen.sourceOutMs ? [{ angle, sourceTimeMs }] : [];
    };
    const note = selectedSound ? Math.max(chosen.sourceInMs, Math.min(chosen.sourceOutMs - 1, Math.round(selectedSound.sourceTimeMs)))
      : cut(.5, 'wide')[0]?.sourceTimeMs;
    const soundNotes = note === undefined ? undefined : [{ kind: sound, sourceTimeMs: note,
      note: selectedSound?.edge === 'end' && sound !== 'hold'
        ? (sound === 'sound-first' ? '画面晚于录音出点，保留原声' : '画面早于录音出点，保留尾音')
        : sound === 'sound-first' ? '只延后画面，声音按原版先入' : sound === 'picture-first' ? '先给画面，录音时钟照旧' : '原录音与对白时钟不动' }];
    const candidate = planSceneCuts(project, { sourceSequenceId: sequence.id, occurrenceId, name: sequence.name.slice(0, 90), angles,
      variants: [{ mood: 'comedy', firstAngle: 'wide', cuts: reaction ? cut(.66, 'reaction') : [], soundNotes },
        { mood: 'suspense', firstAngle: 'wide', cuts: prop ? cut(.75, 'prop') : hand ? cut(.75, 'hand') : [], soundNotes },
        { mood: 'action', firstAngle: hand ? 'hand' : prop ? 'prop' : 'wide',
          cuts: hand || prop ? cut(.35, 'wide') : reaction ? cut(.42, 'reaction') : [], soundNotes }],
    });
    const auditionId = selectedSound && !reaction && (hand || prop) ? candidate.sequenceIds[1] : candidate.sequenceIds[0];
    preview(candidate.project, auditionId, selectedSound?.atMs);
    setPlan({ source: snapshot, candidate });
  });
  const comparison = sequence.cameraCut && (() => {
    try { return loadSceneCutComparison(project, sequence.id); } catch { return undefined; }
  })();
  const current = comparison?.variants.find(row => row.id === sequence.id);
  const savedSounds = comparison && current?.cuts.length
    ? editorialCameraSoundReferences(project, comparison.sourceSequenceId, comparison.occurrenceId) : [];
  const savedSound = savedSounds.find(row => cameraSoundReferenceKey(row) === soundReference);
  const pendingReanchor = reanchor?.source === snapshot && reanchor.sequenceId === sequence.id ? reanchor : undefined;
  const activelyEdited = !!sequence.cameraCut && project.shotTakes?.find(row => row.shotId === sequence.cameraCut?.shotId)?.activeId === sequence.cameraCut?.takeId;
  const candidate = plan?.source === snapshot ? plan.candidate : undefined;
  return <details><summary>{sequence.cameraCut ? '同表演三版 · 原钟复核' : '同表演试剪三版'}</summary>
    <fieldset disabled={disabled}>
      {sequence.cameraCut ? <>
        <Button variant="secondary" disabled={!comparison || !actions} onClick={() => guard(() => preview(project, sequence.id, undefined, true))}>原速切换三版</Button>
        {comparison ? <>
          <p>原时长 {comparison.durationMs} ms · 共用录音、字幕和原帧时钟。</p>
          {comparison.variants.map(item => <p key={item.id}>{item.label}：{item.cuts.length
            ? item.cuts.map(cut => SCENE_ANGLE_LABELS[cut.angle] + ' @ ' + cut.atMs + ' ms').join('、') : '保留长镜头'}
            {item.manualCameraChanged && ' · 相机已手修，请直接用相机键编辑'} </p>)}
          {current?.soundNotes.map(note => <p key={note.sourceTimeMs + note.kind}>初始试剪声画备注 · {note.note}</p>)}
          {activelyEdited && <p>此版本正在原位编辑，直接用已有相机键调整。</p>}
          {savedSounds.length > 0 && <fieldset disabled={activelyEdited || current?.manualCameraChanged}>
            <legend>用原音频回调已保存切点</legend>
            <label>原声音参照<select value={soundReference} onChange={event => {
              setSoundReference(event.target.value); setReanchor(undefined);
            }}>
              <option value="">选择原音频入点或出点</option>
              {savedSounds.map(item => <option key={cameraSoundReferenceKey(item)} value={cameraSoundReferenceKey(item)}>{item.label} · {item.atMs} ms</option>)}
            </select></label>
            <label>声画先后<select value={sound} onChange={event => { setSound(event.target.value as typeof sound); setReanchor(undefined); }}>
              <option value="hold">就近对齐画格</option><option value="sound-first">{savedSound?.edge === 'end' ? '画面晚于出点' : '先声后画'}</option>
              <option value="picture-first">{savedSound?.edge === 'end' ? '画面早于出点' : '先画后声'}</option>
            </select></label>
          </fieldset>}
          {current?.cuts.map(row => <div key={row.sourceTimeMs}><label>{SCENE_ANGLE_LABELS[row.angle]} · 回调剪辑点（ms）
            <input type="number" min={0} max={comparison.durationMs} key={row.atMs} defaultValue={row.atMs}
              disabled={current.manualCameraChanged || activelyEdited} onBlur={event => {
                const atMs = Math.round(Number(event.currentTarget.value));
                if (atMs !== row.atMs) guard(() => editorProjectStore.updateProject(editSceneCut(project, {
                  sequenceId: sequence.id, occurrenceId: comparison.occurrenceId, atMs, angle: row.angle, replaceSourceTimeMs: row.sourceTimeMs,
                }).project, '回调摄影切点'));
              }} /></label>
            <Button variant="secondary" onClick={() => { shotStore.select(comparison.shotId);
              timelineUiStore.seek(row.sourceTimeMs, project.shots.find(item => item.id === comparison.shotId)?.durationMs ?? 0); }}>回到原画格</Button>
            {savedSound && <Button variant="secondary" disabled={!actions || activelyEdited || current.manualCameraChanged}
              onClick={() => guard(() => {
                setReanchor(undefined);
                const retimed = reanchorSceneCutToSound(project, { sequenceId: sequence.id, occurrenceId: comparison.occurrenceId,
                  cutSourceTimeMs: row.sourceTimeMs, soundAtMs: savedSound.atMs, soundId: savedSound.id, soundEdge: savedSound.edge, intent: sound });
                preview(retimed.project, sequence.id, savedSound.atMs);
                setReanchor({ source: snapshot, sequenceId: sequence.id, project: retimed.project });
              })}>按原声试听此切点</Button>}
          </div>)}
          {pendingReanchor && <Button onClick={() => guard(() => {
            editorProjectStore.updateProject(pendingReanchor.project, '按原声回调摄影切点');
            setReanchor(undefined);
          })}>保留试听切点</Button>}
        </> : <p>源演法、时长或引用变化，不能在同一个播放头跳版。</p>}
      </> : <>
        <label>锁定原出镜<select value={occurrenceId} onChange={event => {
          setOccurrence(event.target.value); setReaction(''); setHand(''); setProp(''); setSoundReference(''); setPlan(undefined);
        }}><option value="">选择同一次出镜</option>{sequence.occurrences.map(row => <option key={row.id} value={row.id}>
          {project.shots.find(shot => shot.id === row.shotId)?.name} · {row.sourceInMs}–{row.sourceOutMs} ms
        </option>)}</select></label>
        {chosen && <>
          <label>反应机位<select value={reaction} onChange={event => { setReaction(event.target.value); setPlan(undefined); }}>
            <option value="">未选</option>{takes.map(take => <option key={take.id} value={take.id}>{take.name}</option>)}
          </select></label>
          <label>手部机位<select value={hand} onChange={event => { setHand(event.target.value); setPlan(undefined); }}>
            <option value="">未选</option>{takes.map(take => <option key={take.id} value={take.id}>{take.name}</option>)}
          </select></label>
          <label>道具机位<select value={prop} onChange={event => { setProp(event.target.value); setPlan(undefined); }}>
            <option value="">未选</option>{takes.map(take => <option key={take.id} value={take.id}>{take.name}</option>)}
          </select></label>
          <label>声音参照<select value={soundReference} disabled={!reaction && !hand && !prop} onChange={event => {
            setSoundReference(event.target.value); setPlan(undefined);
          }}>
            <option value="">不绑定（默认画面切点）</option>
            {soundReferences.map(item => <option key={cameraSoundReferenceKey(item)} value={cameraSoundReferenceKey(item)}>{item.label} · {item.atMs} ms</option>)}
          </select></label>
          <label>{selectedSound ? '围绕原音频起止调整画面' : '声画意图（仅记录）'}<select value={sound} onChange={event => { setSound(event.target.value as typeof sound); setPlan(undefined); }}>
            <option value="hold">{selectedSound ? '就近对齐画格' : '保持原声时钟'}</option><option value="sound-first">{selectedSound ? (selectedSound.edge === 'end' ? '画面晚于出点（约两输出帧）' : '先声后画（画面约晚两输出帧）') : '备注：先声后画'}</option>
            <option value="picture-first">{selectedSound ? (selectedSound.edge === 'end' ? '画面早于出点（约两输出帧）' : '先画后声（画面约早两输出帧）') : '备注：先画后声'}</option>
          </select></label>
          <Button variant="secondary" disabled={!actions} onClick={start}>
            {selectedSound ? '从声音参照前试听原声与切镜' : '按原钟试播三版'}
          </Button>
        </>}
        {candidate && <Button onClick={() => guard(() => {
          editorProjectStore.updateProject(candidate.project, '保留三版摄影试剪');
          setPlan(undefined);
          setNotice('三版均已留存，原序列不改。选择任意一版再打开，即可边播边写切点。');
        })}>另存三版</Button>}
      </>}
      {notice && <span role="status">{notice}</span>}
    </fieldset>
  </details>;
}
