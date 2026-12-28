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
  const limited = scope.level < 5 || !!scope.projectId;
  const summary = (scope.inherited ? '沿用上级目录 · ' : '') + limits[scope.level - 1]
    + (scope.projectId ? scope.projectId === projectId ? ' · 仅当前工程' : ' · 仅指定工程' : '');
  if (!open) return <IconButton aria-label="助手权限" title={'助手权限 · ' + summary}
    disabled={disabled || scope.inherited} variant="secondary" icon={limited ? <ShieldCheck size={16} /> : <Shield size={16} />}
    onClick={() => { setLevel(scope.level); setOpen(true); }} />;
  return <form className="arsenal-batch" onSubmit={event => {
    event.preventDefault();
    const project = new FormData(event.currentTarget).get('project');
    void onSave({ level, ...(level >= 4 && project ? { projectId: String(project) } : {}) })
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
    <Button type="submit" disabled={disabled}>保存权限</Button>
    <IconButton aria-label="收起助手权限" variant="secondary" icon={<X size={16} />} onClick={() => setOpen(false)} />
  </form>;
}
