import { useEffect, useRef, useState } from 'react';
import type { z } from 'zod';
import type { Project } from '../../domain/models/project';
import type { Shot } from '../../domain/models/shot';
import { readImageSourceEvidence } from '../../domain/services/PartSourceEvidenceService';
import { canMuteComicEffect } from '../../domain/services/ComicPerfCueService';
import type { DesktopRehearsalSchema } from '../../shared/desktop-automation-api';
import { Button } from '../ui';

type Action = z.infer<typeof DesktopRehearsalSchema>['action'];
type Run = (action: Action) => Promise<Record<string, unknown>>;
type Candidate = { id: string; label: string; version: number; changed: number };

/** Same original clock, exact image source and independently muted audio.
 * The human judges the joke; no loudness or visual quality is inferred. */
export function ComicArtworkChoiceControls({ project, shot, revision, blocked, dispatch, release }: {
  project: Project; shot: Shot; revision: number; blocked: boolean;
  dispatch: (work: (run: Run) => Promise<void>) => void; release: (id: string) => Promise<void>;
}) {
  const [layerId, setLayer] = useState('');
  const [replacementId, setReplacement] = useState('');
  const [purpose, setPurpose] = useState('');
  const [dialogueId, setDialogue] = useState('');
  const [token, setToken] = useState('');
  const [offsetFrames, setOffset] = useState(0);
  const [durationFrames, setDuration] = useState(1);
  const [soundId, setSound] = useState('');
  const [group, setGroup] = useState<{ id: string; revision: number; candidates: Candidate[] }>();
  const [seen, setSeen] = useState<string[]>([]);
  const [notice, setNotice] = useState('');
  const [partial, setPartial] = useState<string>();
  const owned = useRef<{ id: string; release: (id: string) => Promise<void> } | undefined>(undefined);
  const living = useRef(true);
  useEffect(() => { living.current = true; return () => {
    living.current = false; const current = owned.current; owned.current = undefined;
    if (current) void current.release(current.id).catch(() => undefined);
  }; }, []);
  const layer = shot.layers.find(row => row.id === layerId && row.source.kind === 'asset' && !row.locked);
  const originalId = layer?.source.kind === 'asset' ? layer.source.assetId : undefined;
  const allowed = (id: string) => project.assets.some(row => row.id === id && row.kind === 'image' && !!row.sha256) &&
    readImageSourceEvidence(project, id, 'project-use').status === 'allowed';
  const originals = shot.layers.filter(row => !row.locked && row.id !== shot.backgroundLayerId && row.source.kind === 'asset' && allowed(row.source.assetId));
  const replacements = project.assets.filter(row => row.kind === 'image' && row.id !== originalId && allowed(row.id));
  const effects = shot.audioClips.filter(row => !row.muted && row.volume > 0 && canMuteComicEffect(shot, row.id))
    .sort((a, b) => b.volume - a.volume);
  const ready = originalId && allowed(originalId) && replacements.some(row => row.id === replacementId) &&
    shot.dialogues.some(row => row.id === dialogueId) && !!purpose.trim() && !!token.trim() &&
    Number.isInteger(offsetFrames) && offsetFrames >= 0 && offsetFrames <= 1440 &&
    Number.isInteger(durationFrames) && durationFrames > 0 && durationFrames <= 1440 && (!soundId || effects.some(row => row.id === soundId));
  return <details><summary>换梗 · 原画／替代图／无梗／独立静音</summary>
    {!group ? <fieldset disabled={blocked}>
      <p>原图、替代图仅列当前版本已有工程使用许可的图片；换图保留该图层原时间线。静音按作者选择，不代表实测最大响度。</p>
      <label>原梗独立图层<select value={layerId} onChange={e => { setLayer(e.target.value); setReplacement(''); }}>
        <option value="">选择已有许可的图层</option>{originals.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
      <label>替代图（已登记许可）<select value={replacementId} onChange={e => setReplacement(e.target.value)}>
        <option value="">选择替代图</option>{replacements.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
      <label>梗的作用<input value={purpose} maxLength={120} onChange={e => setPurpose(e.target.value)}/></label>
      <label>触发对白<select value={dialogueId} onChange={e => { setDialogue(e.target.value); setToken(''); }}>
        <option value="">选择对白</option>{shot.dialogues.map(row => <option key={row.id} value={row.id}>{row.text}</option>)}</select></label>
      <label>唯一触发字<input value={token} maxLength={64} onChange={e => setToken(e.target.value)}/></label>
      <label>对白首帧偏移<input type="number" min={0} max={1440} value={offsetFrames} onChange={e => setOffset(e.target.valueAsNumber)}/></label>
      <label>无梗持续帧数<input type="number" min={1} max={1440} value={durationFrames} onChange={e => setDuration(e.target.valueAsNumber)}/></label>
      <label>独立静音对照<select value={soundId} onChange={e => setSound(e.target.value)}>
        <option value="">不另建静音版</option>{effects.map(row => <option key={row.id} value={row.id}>{row.name} · 设置音量 {row.volume}</option>)}</select></label>
      <Button disabled={!ready} onClick={() => dispatch(async run => {
        const cue = { dialogueId, token: token.trim(), offsetFrames, durationFrames };
        const result = await run({ kind: 'start', expectedRevision: revision, shotIds: [shot.id],
          goal: ('换梗：' + purpose.trim() + ' · ' + token.trim() + ' +' + offsetFrames + '帧，持续' + durationFrames + '帧').slice(0, 240),
          variants: [
            { label: ('B · 替代图 · ' + purpose.trim() + ' @+' + offsetFrames + '帧').slice(0, 120), operations: [{ name: 'shot.artwork-return', shotId: shot.id,
              input: { originalAssetId: originalId!, replacementAssetId: replacementId, targets: [{ layerId }], comicChoice: { purpose, cue } } }] },
            { label: 'C · 指定区间无梗', operations: [{ name: 'shot.comic-cue', shotId: shot.id,
              input: { cue, target: { kind: 'visibility', layerId, visible: false } } }] },
            ...(soundId ? [{ label: 'D · 只静音选定音效', operations: [{ name: 'shot.comic-cue' as const, shotId: shot.id,
              input: { muteEffects: [soundId] } }] }] : []),
          ] });
        const id = String(result.setId);
        if (!living.current) { await release(id); return; }
        owned.current = { id, release }; setGroup({ id, revision, candidates: result.candidates as Candidate[] }); setSeen([]); setPartial(undefined); setNotice('');
      })}>建立换梗对照</Button>
    </fieldset> : <>
      <p>同一个原镜头时钟；原速看完后由创作者选择。未采纳不写工程。</p>
      {group.candidates.map(row => <div key={row.id}><span>{row.label}</span>
        <Button variant="secondary" disabled={blocked || revision !== group.revision} onClick={() => dispatch(async run => {
          const result = await run({ kind: 'preview', setId: group.id, candidateId: row.id, shotId: shot.id,
            currentCandidate: { revision: group.revision, version: row.version } });
          if (result.status === 'previewed') { setSeen(old => [...old, row.id]); setPartial(undefined); }
        })}>原速带声回看</Button>
        {row.changed > 0 && <Button disabled={blocked || revision !== group.revision || !seen.includes(row.id)} onClick={() => dispatch(async run => {
          const result = await run({ kind: 'confirm', setId: group.id, candidateId: row.id, expectedRevision: group.revision,
            ...(partial === row.id && { acceptPartialMedia: true }) });
          if (result.status === 'retention-incomplete') { setPartial(row.id); setNotice('历史媒体未完整留存。先不要采纳，或明确接受缺件后再采纳。'); return; }
          if (result.status !== 'confirmed') { setNotice(String(result.message ?? '本次未采纳')); return; }
          await run({ kind: 'release', setId: group.id }); if (owned.current?.id === group.id) owned.current = undefined;
          if (living.current) { setGroup(undefined); setPartial(undefined); setNotice(result.comicHistoryStatus === 'unavailable' ? String(result.comicHistoryWarning ?? '已采纳，换梗回执未能登记。') :
            result.comicHistoryStatus === 'recorded' ? '已采纳，换梗对照已留档；可用工程撤销恢复原版。' : '已采纳，可用工程撤销恢复原版。'); }
        })}>{partial === row.id ? '接受缺件并采纳' : '仅采纳此版'}</Button>}
      </div>)}
      <Button variant="secondary" disabled={blocked} onClick={() => dispatch(async run => {
        await run({ kind: 'release', setId: group.id }); if (owned.current?.id === group.id) owned.current = undefined;
        setGroup(undefined); setSeen([]); setPartial(undefined);
      })}>保留原版</Button>
    </>}
    {notice && <p role="status">{notice}</p>}
  </details>;
}
