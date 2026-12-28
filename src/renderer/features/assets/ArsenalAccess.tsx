import { useState } from 'react';
import { Shield, ShieldCheck, X } from 'lucide-react';
import type { ArsenalAgentAccess, ArsenalAgentSourcePreferences } from '../../../shared/fla-library-api';
import { Button, IconButton } from '../../ui';

export type Scope = ArsenalAgentAccess & { inherited: boolean };
const limits = ['仅查找', '可整理', '可试验', '可入镜', '可维护'];

export function ArsenalAccess({ scope, projectId, disabled, onSave, onSavePreferences }: {
  scope: Scope; projectId?: string; disabled: boolean; onSave(scope: ArsenalAgentAccess): Promise<boolean>;
  onSavePreferences(preferences: ArsenalAgentSourcePreferences): Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [level, setLevel] = useState(scope.level);
  const limited = scope.level < 5 || !!scope.projectId || scope.visualRemaining != null || !!scope.sourcePriority || !!scope.externalAnalysis;
  const summary = (scope.inherited ? '沿用上级目录 · ' : '') + limits[scope.level - 1]
    + (scope.projectId ? scope.projectId === projectId ? ' · 仅当前工程' : ' · 仅指定工程' : '')
    + (scope.visualRemaining == null ? '' : ' · 视觉查找剩余 ' + scope.visualRemaining + ' 件')
    + ' · 来源优先级 ' + (scope.sourcePriority ?? 0) + ' · ' + (scope.externalAnalysis ? '可申请外部分析' : '禁止外部分析');
  if (!open) return <IconButton aria-label="助手权限" title={'助手权限 · ' + summary}
    disabled={disabled} variant="secondary" icon={limited ? <ShieldCheck size={16} /> : <Shield size={16} />}
    onClick={() => { setLevel(scope.level); setOpen(true); }} />;
  return <form className="arsenal-batch" onSubmit={event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const project = form.get('project');
    const remaining = form.get('remaining');
    const visualRemaining = remaining ? Number(remaining) : null;
    const sourcePriority = Number(form.get('priority'));
    const externalAnalysis = form.get('externalAnalysis') === 'on';
    const preferences = { ...(sourcePriority !== (scope.sourcePriority ?? 0) ? { sourcePriority } : {}),
      ...(externalAnalysis !== (scope.externalAnalysis ?? false) ? { externalAnalysis } : {}) };
    const save = scope.inherited ? onSavePreferences(preferences)
      : onSave({ level, ...preferences, ...(visualRemaining !== (scope.visualRemaining ?? null) ? { visualRemaining } : {}),
        ...(level >= 4 && project ? { projectId: String(project) } : {}) });
    void save.then(ok => { if (ok) setOpen(false); });
  }}>
    <select aria-label="助手操作上限" value={level} disabled={disabled || scope.inherited} onChange={e => setLevel(Number(e.target.value))}>
      {limits.map((name, i) => <option key={name} value={i + 1}>{name}</option>)}
    </select>
    {level >= 4 && <select name="project" aria-label="入镜工程" defaultValue={scope.projectId ?? ''} disabled={disabled || scope.inherited}>
      <option value="">不限工程</option>
      {scope.projectId && scope.projectId !== projectId && <option value={scope.projectId}>保留原指定工程</option>}
      {projectId && <option value={projectId}>仅当前工程</option>}
    </select>}
    <input type="number" name="remaining" aria-label="视觉查找剩余件数" title="视觉查找剩余件数，留空不限"
      placeholder="视觉查找余量（件）" min={0} step={1} defaultValue={scope.visualRemaining ?? ''} disabled={disabled || scope.inherited} />
    <label className="arsenal-source-priority">来源优先级 <input type="number" name="priority" aria-label="来源优先级" title="同名查找时，数值越高越优先；默认 0"
      min={-100} max={100} step={1} defaultValue={scope.sourcePriority ?? 0} disabled={disabled} /></label>
    <label className="arsenal-external-analysis"><input type="checkbox" name="externalAnalysis" defaultChecked={scope.externalAnalysis ?? false} disabled={disabled} />
      允许另行申请外部分析</label>
    <Button type="submit" disabled={disabled}>保存权限</Button>
    <IconButton aria-label="收起助手权限" variant="secondary" icon={<X size={16} />} onClick={() => setOpen(false)} />
  </form>;
}
