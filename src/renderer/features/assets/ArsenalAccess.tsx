import { useState } from 'react';
import { Shield, ShieldCheck, X } from 'lucide-react';
import type { ArsenalAgentAccess } from '../../../shared/fla-library-api';
import { Button, IconButton } from '../../ui';

export type Scope = ArsenalAgentAccess & { inherited: boolean };
const limits = ['仅查找', '可整理', '可试验', '可入镜', '可维护'];

export function ArsenalAccess({ scope, projectId, disabled, onSave }: {
  scope: Scope; projectId?: string; disabled: boolean; onSave(scope: ArsenalAgentAccess): Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [level, setLevel] = useState(scope.level);
  const limited = scope.level < 5 || !!scope.projectId || scope.visualRemaining != null;
  const summary = (scope.inherited ? '沿用上级目录 · ' : '') + limits[scope.level - 1]
    + (scope.projectId ? scope.projectId === projectId ? ' · 仅当前工程' : ' · 仅指定工程' : '')
    + (scope.visualRemaining == null ? '' : ' · 视觉查找剩余 ' + scope.visualRemaining + ' 件');
  if (!open) return <IconButton aria-label="助手权限" title={'助手权限 · ' + summary}
    disabled={disabled || scope.inherited} variant="secondary" icon={limited ? <ShieldCheck size={16} /> : <Shield size={16} />}
    onClick={() => { setLevel(scope.level); setOpen(true); }} />;
  return <form className="arsenal-batch" onSubmit={event => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const project = form.get('project');
    const remaining = form.get('remaining');
    const visualRemaining = remaining ? Number(remaining) : null;
    void onSave({ level, ...(visualRemaining !== (scope.visualRemaining ?? null) ? { visualRemaining } : {}), ...(level >= 4 && project ? { projectId: String(project) } : {}) })
      .then(ok => { if (ok) setOpen(false); });
  }}>
    <select aria-label="助手操作上限" value={level} disabled={disabled} onChange={e => setLevel(Number(e.target.value))}>
      {limits.map((name, i) => <option key={name} value={i + 1}>{name}</option>)}
    </select>
    {level >= 4 && <select name="project" aria-label="入镜工程" defaultValue={scope.projectId ?? ''} disabled={disabled}>
      <option value="">不限工程</option>
      {scope.projectId && scope.projectId !== projectId && <option value={scope.projectId}>保留原指定工程</option>}
      {projectId && <option value={projectId}>仅当前工程</option>}
    </select>}
    <input type="number" name="remaining" aria-label="视觉查找剩余件数" title="视觉查找剩余件数，留空不限"
      placeholder="视觉查找余量（件）" min={0} step={1} defaultValue={scope.visualRemaining ?? ''} disabled={disabled} />
    <Button type="submit" disabled={disabled}>保存权限</Button>
    <IconButton aria-label="收起助手权限" variant="secondary" icon={<X size={16} />} onClick={() => setOpen(false)} />
  </form>;
}
