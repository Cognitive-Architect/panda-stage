import { SPEECH_PERFORMANCE_LABELS, SpeechPerformanceSchema } from '../../../domain/models/speechPerformance';
import { useState, useSyncExternalStore } from 'react';
import type { VoiceProfile } from '../../../domain';
import type { VoiceProfileDraft } from '../../../domain/services/CharacterService';
import { characterStore } from '../../stores/characterStore';
import { editorProjectStore } from '../../stores/EditorProjectStore';

type SourceKind = NonNullable<VoiceProfile['source']>['kind'];

function VoiceDraftForm({ profile, onSave, disabled }: {
  profile: VoiceProfile;
  onSave: (draft: VoiceProfileDraft) => void;
  disabled: boolean;
}) {
  const [name, setName] = useState(profile.name);
  const [locale, setLocale] = useState(profile.locale);
  const [rate, setRate] = useState(String(profile.rate));
  const [pitch, setPitch] = useState(String(profile.pitchHz ?? profile.pitch));
  const [pitchUnit, setPitchUnit] = useState(profile.pitchHz === undefined ? 'normalized' : 'Hz');
  const [volume, setVolume] = useState(String(profile.volume ?? 1));
  const [source, setSource] = useState<SourceKind | ''>(profile.source?.kind ?? '');
  const [voiceId, setVoiceId] = useState(profile.source?.voiceId ?? '');
  const [version, setVersion] = useState(profile.source?.version ?? '');
  const valid = name.trim() && locale.trim() &&
    (!source || voiceId.trim()) &&
    [rate, pitch, volume].every(value => value.trim() && Number.isFinite(Number(value)));
  return (
    <form onSubmit={event => {
      event.preventDefault();
      if (disabled || !valid) return;
      onSave({
        name, locale, rate: Number(rate),
        pitch: pitchUnit === 'normalized' ? Number(pitch) : 0,
        ...(pitchUnit === 'Hz' ? { pitchHz: Number(pitch) } : {}),
        ...(profile.volume !== undefined || Number(volume) !== 1 ? { volume: Number(volume) } : {}),
        ...(source ? { source: { kind: source, voiceId, ...(version.trim() ? { version } : {}) } } : {}),
      });
    }}>
      <label>配置名称<input required maxLength={200} value={name} onChange={event => setName(event.currentTarget.value)} disabled={disabled} /></label>
      <label>来源<select value={source} onChange={event => setSource(event.currentTarget.value as SourceKind | '')} disabled={disabled}>
        <option value="">未指定（旧配置）</option><option value="edge">Edge 在线（接入待验）</option><option value="system">本机语音</option>
        <option value="external">外部文件</option><option value="recording">真人录音</option>
      </select></label>
      {source ? <>
        <label>音色标识<input required maxLength={200} value={voiceId} onChange={event => setVoiceId(event.currentTarget.value)} disabled={disabled} /></label>
        <label>声音版本<input maxLength={200} value={version} onChange={event => setVersion(event.currentTarget.value)} disabled={disabled} /></label>
        {source === 'edge' && <small>当前仅保存配置；音色尚未联网核验，不发送台词。</small>}
      </> : null}
      <label>语言<input required maxLength={35} value={locale} onChange={event => setLocale(event.currentTarget.value)} disabled={disabled} /></label>
      <label>合成语速（倍）<input required type="number" min={0.5} max={2} step="any" value={rate} onChange={event => setRate(event.currentTarget.value)} disabled={disabled} /></label>
      <label>音高单位<select value={pitchUnit} onChange={event => { setPitchUnit(event.currentTarget.value); setPitch('0'); }} disabled={disabled}>
        <option value="normalized">归一化（旧）</option><option value="Hz">Hz（调整量）</option>
      </select></label>
      <label>合成音高<input required type="number" min={pitchUnit === 'Hz' ? -500 : -1} max={pitchUnit === 'Hz' ? 500 : 1}
        step="any" value={pitch} onChange={event => setPitch(event.currentTarget.value)} disabled={disabled} /></label>
      <label>合成音量（倍）<input required type="number" min={0} max={2} step="any" value={volume} onChange={event => setVolume(event.currentTarget.value)} disabled={disabled} /></label>
      <button type="submit" disabled={disabled || !valid}>保存声音配置</button>
    </form>
  );
}

/** Existing character settings; only prospective voice configuration is edited. */
export function CharacterVoiceProfileEditor({ characterId, disabled = false }: { characterId: string; disabled?: boolean }) {
  const snapshot = useSyncExternalStore(editorProjectStore.subscribePresentation, editorProjectStore.getSnapshot, editorProjectStore.getSnapshot);
  const instance = editorProjectStore.getProjectInstanceId();
  const character = snapshot?.project.characters.find(row => row.id === characterId);
  if (!snapshot || !character) return null;
  return <VoiceProfiles key={`${instance}:${characterId}`} characterId={characterId} disabled={disabled} />;
}

function VoiceProfiles({ characterId, disabled }: { characterId: string; disabled: boolean }) {
  const snapshot = useSyncExternalStore(editorProjectStore.subscribePresentation, editorProjectStore.getSnapshot, editorProjectStore.getSnapshot);
  const character = snapshot?.project.characters.find(row => row.id === characterId);
  const profiles = snapshot?.project.voiceProfiles.filter(row => row.characterId === characterId) ?? [];
  const [selection, setSelection] = useState('');
  const [error, setError] = useState('');
  if (!snapshot || !character) return null;
  const current = profiles.find(row => row.id === selection) ?? profiles.find(row => row.id === character.defaultVoiceProfileId);
  if (!current) return null;
  const adding = selection === 'new';
  const selected = adding ? { ...current, name: '新声音' } : current;
  const thought = profiles.filter(row => row.thoughtDefault);
  const run = (action: () => void) => {
    try { action(); setError(''); }
    catch (error) { setError(error instanceof Error ? error.message : '声音配置设置失败。'); }
  };
  return (
    <details className="character-settings-section character-voice-profiles">
      <summary>声音配置</summary>
      <label>新对白默认演法<select value={character.defaultSpeechPerformance ?? 'auto'} disabled={disabled} onChange={event => run(() => { characterStore.setDefaultSpeechPerformance(characterId, event.currentTarget.value === 'auto' ? null : SpeechPerformanceSchema.parse(event.currentTarget.value), snapshot); })}>
        <option value="auto">自动</option>
        {SpeechPerformanceSchema.options.map(value => <option key={value} value={value}>{SPEECH_PERFORMANCE_LABELS[value]}</option>)}
      </select></label>
      <label>默认声音<select value={character.defaultVoiceProfileId} disabled={disabled}
        onChange={event => run(() => { characterStore.setDefaultVoiceProfile(characterId, event.currentTarget.value, snapshot); })}>
        {profiles.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select></label>
      <label>默认心声<select value={thought.length === 1 ? thought[0]!.id : ''} disabled={disabled}
        onChange={event => run(() => { characterStore.setThoughtVoiceProfile(characterId, event.currentTarget.value || null, snapshot); })}>
        <option value="">跟随默认声音</option>
        {profiles.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
      </select></label>
      <label>编辑配置<select value={adding ? 'new' : current.id} disabled={disabled} onChange={event => setSelection(event.currentTarget.value)}>
        {profiles.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        <option value="new">新增声音…</option>
      </select></label>
      <VoiceDraftForm key={`${selection}:${JSON.stringify(selected)}`} profile={selected} disabled={disabled} onSave={draft => run(() => {
        if (adding) {
          const result = characterStore.createVoiceProfile(characterId, draft, snapshot);
          setSelection(result.voiceProfiles.at(-1)!.id);
        } else characterStore.updateVoiceProfile(characterId, selected.id, draft, snapshot);
      })} />
      {error && <p role="alert">{error}</p>}
    </details>
  );
}
