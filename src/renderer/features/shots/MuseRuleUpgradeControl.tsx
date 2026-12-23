import { useState } from 'react';
import type { GenesisScriptSource } from '../../../domain/models/genesisScriptSource';
import type { MuseRuleUpgrade } from '../../../domain/models/museAdaptation';
import { applyMuseRuleUpgrade, effectiveMuseAdaptationMode, previewMuseRuleUpgrade } from '../../../domain/scene/museAdaptation';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';

const MODES = { faithful: '忠实复拍', compressed: '导演改编', free: '自由创作' } as const;
const modeLabel = (mode?: MuseRuleUpgrade['mode'] | null) => mode ? MODES[mode] : '旧规则未记录';
const STATUSES = {
  'not-in-source': '不属于此剧本', 'missing-shot': '镜头已缺失', 'keep-final': '保留定稿',
  'unknown-baseline': '待确认旧版基准', 'keep-manual': '保留手工修改', 'needs-evidence': '待补来源依据',
  'needs-choice': '需先决定剧情或对白差异', review: '可转换规则',
};

export function MuseRuleUpgradeControl({ snapshot, source, disabled }: {
  snapshot: EditorProjectSnapshot; source: GenesisScriptSource; disabled: boolean;
}) {
  const [shotId, setShotId] = useState('');
  const [mode, setMode] = useState<MuseRuleUpgrade['mode'] | ''>('');
  const [preview, setPreview] = useState<{ snapshot: EditorProjectSnapshot; instanceId: number | null; request: MuseRuleUpgrade;
    result: NonNullable<ReturnType<typeof previewMuseRuleUpgrade>> }>();
  const [error, setError] = useState('');
  const instanceId = editorProjectStore.getProjectInstanceId();
  const stale = !!preview && (preview.snapshot !== snapshot || preview.instanceId !== instanceId);
  const canApply = !disabled && !stale && preview?.result.rows.some(row =>
    row.status === 'review' && row.currentMode !== preview.request.mode);
  const clear = () => { setPreview(undefined); setError(''); };
  function inspect() {
    clear();
    if (disabled || !shotId || !mode || editorProjectStore.getSnapshot() !== snapshot) return;
    const request = { mode, shotIds: [shotId] };
    const result = previewMuseRuleUpgrade(snapshot.project, source.id, request);
    if (result) setPreview({ snapshot, instanceId, request, result });
  }
  function confirm() {
    if (!canApply || !preview || editorProjectStore.getSnapshot() !== snapshot ||
      editorProjectStore.getProjectInstanceId() !== preview.instanceId) return;
    try {
      const result = applyMuseRuleUpgrade(snapshot.project, source.id, preview.request);
      if (result.project !== snapshot.project) editorProjectStore.editProject(() => result.project, '转换所选镜头剧本规则');
      clear();
    } catch (cause) { setError(cause instanceof Error ? cause.message : '无法转换所选镜头的剧本规则。'); }
  }

  return <details>
    <summary>转换所选镜头的剧本规则</summary>
    <label>目标镜头<select aria-label="转换规则的目标镜头" value={shotId} disabled={disabled}
      onChange={event => { setShotId(event.target.value); clear(); }}>
      <option value="">选择镜头</option>
      {source.shots.map(shot => <option key={shot.shotId} value={shot.shotId}>
        {snapshot.project.shots.find(row => row.id === shot.shotId)?.name ?? shot.name} · {modeLabel(effectiveMuseAdaptationMode(source, shot.shotId))}
      </option>)}
    </select></label>
    <label>拟采用规则<select aria-label="拟采用剧本规则" value={mode} disabled={disabled}
      onChange={event => { const value = event.target.value;
        if (value === '' || value === 'faithful' || value === 'compressed' || value === 'free') setMode(value);
        clear(); }}>
      <option value="">选择规则</option>
      {Object.entries(MODES).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
    </select></label>
    <button className="auto-scene-secondary-btn" type="button" disabled={disabled || !shotId || !mode} onClick={inspect}>比较规则</button>
    {preview && !stale && <>
      <p>拟采用：{modeLabel(preview.request.mode)}。{preview.result.proposedProtection.originalDialogue ? '保护原对白；' : ''}
        {preview.result.proposedProtection.declaredResults ? '保护已声明剧情结果；' : ''}必留原文约束继续有效。只转换规则，不改现有画面。</p>
      {preview.result.rows.map(row => <div key={row.shotId}>
        <p>{modeLabel(row.currentMode)} → {modeLabel(preview.request.mode)} · {STATUSES[row.status]}</p>
        {row.currentProtection && <p>原规则：{row.currentProtection.originalDialogue ? '保护原对白；' : ''}
          {row.currentProtection.declaredResults ? '保护已声明剧情结果；' : ''}保留必需约束。</p>}
        {row.outcomes.map((outcome, index) => <p key={index}>{outcome.label}：
          原结果 {outcome.original === 'hit' ? '击中' : '未中'}，候选 {outcome.retainedCandidate === null ? '未知' : outcome.retainedCandidate === 'hit' ? '击中' : '未中'}
          {outcome.requiresChoice ? '（待决定）' : ''}</p>)}
      </div>)}
      <button className="auto-scene-secondary-btn" type="button" onClick={clear}>取消转换</button>
      <button className="auto-scene-secondary-btn" type="button" disabled={!canApply} onClick={confirm}>确认转换此镜头</button>
    </>}
    {stale && <p role="status">工程已变化，请重新比较规则。</p>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
