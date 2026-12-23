import { useState } from 'react';
import type { Project } from '../../../domain';
import { DirectorPreferencePatchSchema, DirectorStyleSchema, type DirectorPreferenceFamily, type DirectorPreferencePatch, type ScriptDirection } from '../../../domain/models/directorStyle';
import { saveDirectorPreferences } from '../../../domain/scene/director-preferences';
import { BUILTIN_DIRECTOR_STYLES, saveDirectorStyle } from '../../../domain/scene/director-style-pass';
import type { ScriptPerformancePlan } from '../../../domain/scene/scriptPerformancePlanner';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { Button } from '../../ui';

type Beat = NonNullable<ScriptDirection['beats']>[number];
export function DirectorStyleControls({ project, direction, raw = false, change, plan, disabled }: {
  project: Project; direction: ScriptDirection | undefined; raw?: boolean; change: (direction: ScriptDirection | undefined, rawScript?: true) => void;
  plan: ScriptPerformancePlan | null; disabled: boolean;
}) {
  const styles = [...BUILTIN_DIRECTOR_STYLES, ...project.directorStyles ?? []];
  const [left, setLeft] = useState('restrained');
  const [right, setRight] = useState('exaggerated');
  const [ordinal, setOrdinal] = useState(1);
  const [kind, setKind] = useState<Beat['kind']>('punchline');
  const [note, setNote] = useState('');
  const [pauseMs, setPauseMs] = useState(300);
  const [custom, setCustom] = useState('');
  const [preferenceScope, setPreferenceScope] = useState<'personal' | 'series' | 'episode'>('episode');
  const [preferenceFamily, setPreferenceFamily] = useState<DirectorPreferenceFamily>('camera');
  type PreferenceDraft = { context: string; firstValue: string; secondValue: string;
    cameraMode: 'style' | 'keep-native'; composition: 'wide' | 'speaker' | 'reaction' | 'offset' };
  const [preferenceDraft, setPreferenceDraft] = useState<PreferenceDraft>();
  const [trialBlock, setTrialBlock] = useState(1);
  const [trialScope, setTrialScope] = useState<'shot' | 'current'>('shot');
  const [error, setError] = useState('');
  const options = styles.map(style => <option key={style.id} value={style.id}>{style.name}</option>);
  const selected = styles.find(row => row.id === direction?.styleId);
  const set = (id: string) => change(id ? { ...direction, styleId: id, alternateStyleId: id === right ? left : right,
    ...(direction?.preferences && { preferences: { ...direction.preferences, baseStyle: 'selected' } }) } : undefined);
  const familyLabels: Record<DirectorPreferenceFamily, string> = { performance: '表演习惯', rhythm: '节奏', role: '角色', camera: '机位', soundFx: '声音特效', editing: '剪辑' };
  const snapshot = editorProjectStore.getSnapshot();
  const instanceId = editorProjectStore.getProjectInstanceId();
  const values = project.directorPreferences?.[preferenceScope];
  const savedFamily = values?.[preferenceFamily];
  const base = selected ?? styles.find(style => style.id === 'restrained')!;
  // Reset a local draft when the actual preference, base style, scope or
  // open project instance changes; unrelated edits keep intentional input.
  const preferenceContext = JSON.stringify([project.id, snapshot?.projectRoot, instanceId, preferenceScope, preferenceFamily, savedFamily,
    base]);
  const dirtyPreference = preferenceDraft?.context === preferenceContext;
  const preferenceInput: PreferenceDraft = preferenceDraft?.context === preferenceContext ? preferenceDraft : {
    context: preferenceContext,
    firstValue: String(preferenceFamily === 'performance' ? values?.performance?.intensity ?? base.intensity :
      preferenceFamily === 'role' ? values?.role?.spacing ?? base.spacing :
      preferenceFamily === 'rhythm' ? values?.rhythm?.pace ?? base.pace :
      preferenceFamily === 'editing' ? values?.editing?.tailMs ?? base.tailMs : values?.camera?.cameraZoom ?? base.cameraZoom),
    secondValue: String(values?.rhythm?.reactionMs ?? base.reactionMs),
    cameraMode: values?.camera?.mode ?? 'keep-native',
    composition: values?.camera?.composition ?? base.composition,
  };
  const { firstValue, secondValue, cameraMode, composition } = preferenceInput;
  const setFirstValue = (value: string) => setPreferenceDraft({ ...preferenceInput, firstValue: value });
  const setSecondValue = (value: string) => setPreferenceDraft({ ...preferenceInput, secondValue: value });
  const setCameraMode = (value: typeof cameraMode) => setPreferenceDraft({ ...preferenceInput, cameraMode: value });
  const setComposition = (value: typeof composition) => setPreferenceDraft({ ...preferenceInput, composition: value });
  const familyPatch = (): DirectorPreferencePatch => DirectorPreferencePatchSchema.parse(
    preferenceFamily === 'performance' ? { performance: { intensity: Number(firstValue) } } :
    preferenceFamily === 'rhythm' ? { rhythm: { pace: Number(firstValue), reactionMs: Number(secondValue) } } :
    preferenceFamily === 'role' ? { role: { spacing: Number(firstValue) } } :
    preferenceFamily === 'camera' ? { camera: { mode: cameraMode, ...(cameraMode === 'style' && { cameraZoom: Number(firstValue), composition }) } } :
    preferenceFamily === 'editing' ? { editing: { tailMs: Number(firstValue) } } :
    { soundFx: { mode: 'keep-native' } });
  const setStoredFamily = (remove: boolean) => {
    try {
      if (!snapshot || snapshot.project !== project || editorProjectStore.getSnapshot() !== snapshot ||
          editorProjectStore.getProjectInstanceId() !== instanceId) throw Error('当前工程或偏好已变化，请核对新值后再保存。');
      // Clicking save on an unchanged sparse value must not materialize
      // inherited defaults or increase edit history.
      if (!remove && !dirtyPreference && savedFamily !== undefined) { setError(''); return; }
      const nextValues = remove ? { [preferenceFamily]: undefined } : familyPatch();
      editorProjectStore.editProject(current => {
        if (JSON.stringify(current.directorPreferences?.[preferenceScope]?.[preferenceFamily]) !== JSON.stringify(savedFamily))
          throw Error('当前偏好已变化，请重新核对。');
        return saveDirectorPreferences(current, preferenceScope,
          { ...current.directorPreferences?.[preferenceScope], ...nextValues });
      }, { label: '明确认可范围偏好', guard: { snapshot, projectInstanceId: instanceId, onStale: () => Error('当前工程或偏好已变化，请核对新值后再保存。') } });
      setPreferenceDraft(undefined);
      setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '保存偏好失败。'); }
  };
  const currentTrial = () => ({ ...direction, styleId: direction?.styleId ?? 'restrained',
    preferences: { baseStyle: direction?.preferences?.baseStyle ?? (direction ? 'selected' as const : 'inherit' as const), ...direction?.preferences } });
  const setTrial = () => {
    try {
      const draft = currentTrial(), values = !dirtyPreference && savedFamily !== undefined ? { [preferenceFamily]: savedFamily } : familyPatch();
      if (trialScope === 'current') change({ ...draft, preferences: { ...draft.preferences, current: { ...draft.preferences.current, ...values } } });
      else {
        const existing = draft.preferences.shots?.find(row => row.block === trialBlock);
        change({ ...draft, preferences: { ...draft.preferences, shots: [...(draft.preferences.shots ?? []).filter(row => row.block !== trialBlock),
          { block: trialBlock, values: { ...existing?.values, ...values } }] } });
      }
      setError('');
    } catch (cause) { setError(cause instanceof Error ? cause.message : '偏好解析失败。'); }
  };
  const ignore = (enabled: boolean) => {
    const draft = currentTrial();
    const prior = draft.preferences.ignore?.find(row => row.block === trialBlock)?.families ?? [];
    const families = enabled ? [...new Set([...prior, preferenceFamily])] : prior.filter(family => family !== preferenceFamily);
    change({ ...draft, preferences: { ...draft.preferences, ignore: [...(draft.preferences.ignore ?? []).filter(row => row.block !== trialBlock),
      ...(families.length ? [{ block: trialBlock, families }] : [])] } });
  };
  return <details className="animation-key-selection">
    <summary>导演规则与候选排练</summary>
    <small>切换 A / B 预演实际画面和已匹配的声音；未确认不会写入镜头。</small>
    <div className="animation-curve-fields">
      <label>候选 A<select value={left} disabled={disabled} onChange={event => setLeft(event.target.value)}>{options}</select></label>
      <Button type="button" variant="secondary" disabled={disabled} onClick={() => set(left)}>看 A</Button>
      <label>候选 B<select value={right} disabled={disabled} onChange={event => setRight(event.target.value)}>{options}</select></label>
      <Button type="button" variant="secondary" disabled={disabled} onClick={() => set(right)}>看 B</Button>
      <Button type="button" variant="secondary" disabled={disabled || raw} onClick={() => change(undefined, true)}>还原原稿排练</Button>
      <Button type="button" variant="secondary" disabled={disabled || !raw && !direction} onClick={() => change(undefined)}>恢复默认继承</Button>
    </div>
    {!selected && <p role="status">当前：{raw ? '原稿，不继承已保存偏好' : '默认继承已认可偏好'}</p>}
    {selected && <>
      <label><input type="checkbox" checked={direction?.keepTake ?? false} disabled={disabled}
        onChange={event => change({ ...direction, styleId: selected.id, keepTake: event.target.checked })} />确认时把另一版保留为镜头演法</label>
      <p role="status">当前：{selected.name} · 反应延迟 {selected.reactionMs} ms · 景别倍率 {selected.cameraZoom}</p>
      <div className="animation-curve-fields">
        <label>台词编号<input type="number" min={1} value={ordinal} disabled={disabled} onChange={event => setOrdinal(Number(event.target.value))} /></label>
        <label>意图<select value={kind} disabled={disabled} onChange={event => setKind(event.target.value as Beat['kind'])}>
          <option value="emotion">情绪</option><option value="conflict">冲突</option><option value="turn">转折</option>
          <option value="pause">停顿</option><option value="punchline">笑点</option>
        </select></label>
        <label>提示<input value={note} maxLength={240} disabled={disabled} onChange={event => setNote(event.target.value)} /></label>
        {kind === 'pause' && <label>停顿 (ms)<input type="number" min={0} max={3000} value={pauseMs} disabled={disabled}
          onChange={event => setPauseMs(Number(event.target.value))} /></label>}
        <Button type="button" variant="secondary" disabled={disabled || !Number.isSafeInteger(ordinal) || ordinal < 1}
          onClick={() => change({ ...direction, styleId: selected.id, beats: [...(direction?.beats ?? []).filter(row => row.ordinal !== ordinal),
            { ordinal, kind, ...(note.trim() ? { note: note.trim() } : {}), ...(kind === 'pause' ? { pauseMs } : {}) }],
          })}>标记这一句</Button>
      </div>
      {!!direction?.beats?.length && <ul>{direction.beats.map(row => <li key={row.ordinal}>
        第 {row.ordinal} 句 · {row.kind}{row.note ? ` · ${row.note}` : ''}
        <button type="button" disabled={disabled} onClick={() => change({ ...direction, styleId: selected.id,
          beats: direction.beats?.filter(other => other.ordinal !== row.ordinal) })}>去掉</button>
      </li>)}</ul>}
      <Button type="button" variant="secondary" disabled={disabled} onClick={() => setCustom(JSON.stringify({ ...selected,
        id: crypto.randomUUID(), name: `${selected.name} 自定` }, null, 2))}>另存自定义规则</Button>
    </>}
    {custom && <form onSubmit={event => {
      event.preventDefault();
      try {
        const style = DirectorStyleSchema.parse(JSON.parse(custom));
        editorProjectStore.editProject(current => saveDirectorStyle(current, style), '保存自定义导演规则');
        set(style.id); setCustom(''); setError('');
      } catch (cause) { setError(cause instanceof Error ? cause.message : '保存规则失败。'); }
    }}>
      <label>规则参数<textarea rows={7} value={custom} disabled={disabled} onChange={event => setCustom(event.target.value)} /></label>
      <Button type="submit" disabled={disabled}>保存规则</Button>
      <Button type="button" variant="secondary" onClick={() => setCustom('')}>取消</Button>
    </form>}
    <details>
      <summary>逐类导演偏好与开镜依据</summary>
      <p>保存只修改以后新排镜头的认可偏好；本次特殊安排和临时忽略不会写入长期设置。</p>
      <label>认可范围<select value={preferenceScope} disabled={disabled} onChange={event => {
        const scope = event.target.value as typeof preferenceScope;
        setPreferenceScope(scope); setPreferenceDraft(undefined);
      }}><option value="episode">本集</option><option value="series">系列（随模板保存）</option><option value="personal">个人（本工程认可快照）</option></select></label>
      <label>偏好类别<select value={preferenceFamily} disabled={disabled} onChange={event =>
        { setPreferenceFamily(event.target.value as DirectorPreferenceFamily); setPreferenceDraft(undefined); }}>
        {Object.entries(familyLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <p>{project.directorPreferences?.[preferenceScope]?.[preferenceFamily] ? '本范围已有明确认可' : '本范围未指定，继续继承'}</p>
      {preferenceFamily === 'camera' && <>
        <label>运镜<select value={cameraMode} disabled={disabled} onChange={event => setCameraMode(event.target.value as typeof cameraMode)}>
          <option value="keep-native">保留原机位，不生成运镜</option><option value="style">按规则运镜</option></select></label>
        {cameraMode === 'style' && <label>构图<select value={composition} disabled={disabled} onChange={event => setComposition(event.target.value as typeof composition)}>
          <option value="wide">全景</option><option value="speaker">说话人</option><option value="reaction">反应者</option><option value="offset">偏移构图</option></select></label>}
      </>}
      {preferenceFamily !== 'soundFx' && (preferenceFamily !== 'camera' || cameraMode === 'style') && <label>{
        preferenceFamily === 'performance' ? '表演强度' : preferenceFamily === 'rhythm' ? '语速倍率' :
        preferenceFamily === 'role' ? '站位间距倍率' : preferenceFamily === 'editing' ? '镜尾留白（ms）' : '景别倍率'}
        <input type="number" step={preferenceFamily === 'editing' ? 1 : 0.05} value={firstValue} disabled={disabled} onChange={event => setFirstValue(event.target.value)}/>
      </label>}
      {preferenceFamily === 'rhythm' && <label>反应延迟（ms）<input type="number" min={0} max={900} value={secondValue} disabled={disabled} onChange={event => setSecondValue(event.target.value)}/></label>}
      {preferenceFamily === 'soundFx' && <p>保留原有正式声音特效；不会生成新音效。</p>}
      <Button type="button" disabled={disabled} onClick={() => setStoredFamily(false)}>明确认可并保存此项</Button>
      <Button type="button" disabled={disabled} variant="secondary" onClick={() => setStoredFamily(true)}>取消此项认可</Button>
      <label>本次基准<select disabled={disabled} value={raw ? 'raw' : direction?.preferences?.baseStyle ?? (direction ? 'selected' : 'inherit')} onChange={event => {
        if (event.target.value === 'raw') { change(undefined, true); return; }
        const draft = currentTrial(); change({ ...draft, preferences: { ...draft.preferences, baseStyle: event.target.value as 'selected' | 'inherit' } });
      }}><option value="inherit">按认可范围继承</option><option value="selected">当前选择的导演风格</option><option value="raw">原稿，不继承偏好</option></select></label>
      <label>本次特殊安排<select value={trialScope} disabled={disabled} onChange={event => setTrialScope(event.target.value as typeof trialScope)}>
        <option value="shot">指定镜头</option><option value="current">当前明确要求</option></select></label>
      <label>镜头编号<input type="number" min={1} value={trialBlock} disabled={disabled} onChange={event => setTrialBlock(Number(event.target.value))}/></label>
      <Button type="button" disabled={disabled || !Number.isSafeInteger(trialBlock) || trialBlock < 1} onClick={setTrial}>试看本次安排</Button>
      <Button type="button" variant="secondary" disabled={disabled || !Number.isSafeInteger(trialBlock) || trialBlock < 1} onClick={() => ignore(true)}>临时忽略此镜此项</Button>
      <Button type="button" variant="secondary" disabled={disabled || !Number.isSafeInteger(trialBlock) || trialBlock < 1} onClick={() => ignore(false)}>恢复此镜继承</Button>
      <Button type="button" variant="secondary" disabled={disabled || !direction?.preferences} onClick={() =>
        change({ ...direction!, preferences: { baseStyle: 'inherit' } })}>清除本次全部特殊安排</Button>
    </details>
    {plan?.direction && <ul>{plan.createdShotIds.flatMap(id => {
      const shot = plan.candidateProject?.shots.find(row => row.id === id);
      return shot ? [<li key={id}>{shot.name} · {shot.camera?.keys.length ?? 0} 个运镜键 · {shot.durationMs} ms
        {shot.direction?.preferenceReceipt && <p>本次依据：{Object.entries(shot.direction.preferenceReceipt.source).map(([family, source]) =>
          `${({performance:'表演',rhythm:'节奏',role:'角色',camera:'机位',soundFx:'声音特效',editing:'剪辑'} as Record<string,string>)[family]} · ${({current:'当前要求',shot:'镜头特殊安排',episode:'本集',series:'系列',personal:'个人',system:'系统'} as Record<string,string>)[source]}`).join('；')}
          {shot.direction.preferenceReceipt.ignored.length ? '；已临时忽略 ' + shot.direction.preferenceReceipt.ignored.join('、') : ''}</p>}
        {shot.direction?.continuityWarnings?.map(warning => <p key={warning}>{warning}</p>)}</li>] : [];
    })}</ul>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
