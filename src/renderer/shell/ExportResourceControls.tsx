import { useCallback, useEffect, useRef, useState } from 'react';
import { Pause, Play, RefreshCw, Square, Trash2 } from 'lucide-react';
import type { IdleRenderAction, IdleRenderPlan } from '../../shared/export-idle';
import type { ExportCacheAction, ExportCachePolicy } from '../../shared/export-cache';
import type { ExportCacheStatus, ExportIdleStatus, ExportResourceContext } from '../../shared/export-resources';
import { Button, IconButton } from '../ui/Button';
import { idleModePreference } from './exportWorkbenchPreferences';

type Props = { context: ExportResourceContext; plan?: IdleRenderPlan };
type Mode = NonNullable<IdleRenderPlan['mode']>;
const modeNames = { quiet: '安静', balanced: '均衡', full: '全速' };
const phases = {
  inactive: '', cancelled: '', waiting: '等待空闲', preparing: '检查中', rendering: '准备中', paused: '已暂停',
  ready: '画面已备好', partial: '已准备部分画面', skipped: '本次未准备', failed: '准备失败',
};
const problems = { STALE: '工程已变化，请重新打开导出设置。', BUSY: '导出正在使用缓存，请稍后再试。', UNAVAILABLE: '此环境暂不支持后台准备。' };
const size = (bytes: number) => bytes === 0 ? '0 MB' : bytes < 1024 ** 2 ? '<1 MB' :
  bytes < 1024 ** 3 ? Math.round(bytes / 1024 ** 2) + ' MB' : (bytes / 1024 ** 3).toFixed(1) + ' GB';

export function ExportResourceControls(props: Props) {
  const [open, setOpen] = useState(false);
  return <details className="export-resources" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>预渲染与缓存</summary>
    {open && <Controls {...props} />}
  </details>;
}

function Controls({ context: { projectRoot, projectId, openInstanceId, revision }, plan }: Props) {
  const [idle, setIdle] = useState<ExportIdleStatus>();
  const [cache, setCache] = useState<ExportCacheStatus>();
  const [mode, setMode] = useState<Mode>(() => idleModePreference.read() ?? 'balanced');
  const [confirm, setConfirm] = useState<'project' | 'all'>();
  const [problem, setProblem] = useState('');
  const [pending, setPending] = useState(false);
  const serial = useRef(0);
  const previousIdle = useRef<ExportIdleStatus>(undefined);
  const control = useCallback(async (command: { operation: 'idle'; action: IdleRenderAction }
    | { operation: 'cache'; action: ExportCacheAction }, poll = false) => {
    const id = ++serial.current;
    if (!poll) { setPending(true); setProblem(''); setConfirm(undefined); }
    const context = { projectRoot, projectId, openInstanceId, revision };
    try {
      const reply = await window.pandaStage.exportPreparation.resources({ context, ...command });
      if (id !== serial.current) return;
      if (reply.kind === 'idle') setIdle(reply.data);
      else if (reply.kind === 'cache') {
        setCache(reply.data);
        if (command.action.kind === 'clear') setIdle({ phase: 'inactive' });
        if (reply.data.failed) setProblem('部分缓存文件正在使用，请稍后再试。');
      } else if (reply.kind === 'error') setProblem(problems[reply.problem]);
    } catch { if (id === serial.current) setProblem(problems.UNAVAILABLE); }
    finally { if (!poll && id === serial.current) setPending(false); }
  }, [projectRoot, projectId, openInstanceId, revision]);
  const refresh = useCallback(async () => {
    await control({ operation: 'idle', action: { kind: 'status' } });
    await control({ operation: 'cache', action: { kind: 'inspect' } });
  }, [control]);
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    if (!idle || pending || confirm) return;
    const last = previousIdle.current;
    previousIdle.current = idle;
    if (!last) return;
    const cleaned = (idle.reclaimed?.cacheBytes ?? 0) > (last.reclaimed?.cacheBytes ?? 0) ||
      (idle.reclaimed?.expiredCandidates ?? 0) > (last.reclaimed?.expiredCandidates ?? 0);
    if (cleaned || (last.phase !== idle.phase && ['ready', 'partial', 'paused', 'cancelled', 'inactive'].includes(idle.phase))) {
      void control({ operation: 'cache', action: { kind: 'inspect' } });
    }
  }, [idle, control, pending, confirm]);
  const active = idle && idle.phase !== 'inactive' && idle.phase !== 'cancelled';
  const working = Boolean(active && ['preparing', 'rendering', 'waiting', 'paused'].includes(idle.phase));
  useEffect(() => {
    if (pending || confirm || !working) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void control({ operation: 'idle', action: { kind: 'status' } }, true);
    }, 1500);
    return () => window.clearInterval(timer);
  }, [control, working, pending, confirm]);
  useEffect(() => {
    if (pending || confirm) return;
    const syncOnFocus = () => {
      if (!document.hidden) void control({ operation: 'idle', action: { kind: 'status' } }, true);
    };
    window.addEventListener('focus', syncOnFocus);
    document.addEventListener('visibilitychange', syncOnFocus);
    return () => {
      window.removeEventListener('focus', syncOnFocus);
      document.removeEventListener('visibilitychange', syncOnFocus);
    };
  }, [control, pending, confirm]);

  const run = (action: IdleRenderAction) => void control({ operation: 'idle', action });
  const manage = (action: ExportCacheAction) => void control({ operation: 'cache', action });
  const paused = idle?.phase === 'paused';
  const scope = (idle?.preparingScope ?? idle?.scope)?.kind;
  const setting = cache?.policy.profile;
  const low = cache && (!cache.writable || idle?.result?.reason === 'low-space');
  const total = cache ? cache.encodedBytes + cache.frameBytes + cache.pixelBytes + (cache.productionBytes ?? 0) : 0;
  return <div className="export-resource-controls">
    {idle?.enabled !== undefined && <label>
      <input type="checkbox" checked={idle.enabled} disabled={pending}
        onChange={event => run({ kind: 'set-enabled', enabled: event.target.checked })} />
      允许后台准备
    </label>}
    {active && <div>
      <span>{scope === 'project' ? '全片' : scope === 'range' ? '选段' : '单镜头'} · {modeNames[idle.mode ?? 'balanced']} · {idle.phase === 'skipped' && idle.result?.reason === 'gpu-lost' ? '显卡进程退出，重启应用后重试' : phases[idle.phase]}</span>
      {working && <IconButton variant="secondary" disabled={pending || idle.enabled === false}
        title={paused ? '继续准备' : '暂停准备'} aria-label={paused ? '继续准备' : '暂停准备'}
        icon={paused ? <Play size={15} /> : <Pause size={15} />} onClick={() => run({ kind: paused ? 'resume' : 'pause' })} />}
      <IconButton variant="secondary" title="停止后台准备" aria-label="停止后台准备" icon={<Square size={14} />}
        disabled={pending} onClick={() => run({ kind: 'cancel' })} />
    </div>}
    {!!idle?.waitingRecordingShots && <small>{idle.waitingRecordingShots} 个待配音镜头暂缓{idle.preparingScope && '；本次准备一个连续可用段'}</small>}
    {idle?.phase === 'rendering' && !!idle.totalFrames &&
      <progress aria-label="预渲染进度" value={idle.completedFrames} max={idle.totalFrames} />}
    {active && idle.timing && <small>
      累计完成用时 {(idle.timing.finishedAttemptMs / 1000).toFixed(2)} 秒 ·
      中断 {idle.interruptions ?? 0} 次（{(idle.timing.interruptedAttemptMs / 1000).toFixed(2)} 秒）
      {idle.journaledPrefixFrames !== undefined && ` · 已留存可续作 ${idle.journaledPrefixFrames} 帧`}
      {idle.sealedSegmentProgress && ` · 最近核验已封存 ${idle.sealedSegmentProgress.verifiedFrames} 帧`}
    </small>}
    {active && idle.pressure && idle.pressure.state !== 'normal' && <small>
      {idle.pressure.state === 'unknown' ? '资源状态未能确认，暂缓后台准备' :
        idle.pressure.state === 'recovering' ? '等待资源恢复' : idle.pressure.state === 'low-disk' ? '磁盘空间不足，暂缓后台准备' : '可用内存不足，暂缓后台准备'}
    </small>}
    {active && idle.reclaimed && <small>
      已清理过期快照 {idle.reclaimed.expiredCandidates} 个 · {idle.reclaimed.cacheBytes
        ? `已移除画面缓存 ${size(idle.reclaimed.cacheBytes)}` : '未自动删除缓存'}
    </small>}
    {active && idle.prediction && <small>
      相邻镜头预测 · 已复用 {idle.prediction.hitFrames} 帧 · 未获收益 {idle.prediction.unusedFrames} 帧
      {idle.prediction.pendingSlots > 0 && ` · 待验证 ${idle.prediction.pendingSlots} 段`}
      {idle.prediction.limit < 2 && (idle.prediction.limit ? ' · 已收窄预测' : ' · 已停止预测')}
    </small>}
    {!working && idle?.enabled !== false && <div>
      <select aria-label="后台准备速度" value={mode} onChange={event => {
        const value = event.target.value as Mode;
        setMode(value);
        idleModePreference.write(value);
      }}>
        <option value="quiet">安静</option><option value="balanced">均衡</option><option value="full">全速</option>
      </select>
      <Button variant="secondary" disabled={pending || !plan || !cache?.rendererReady || !cache.writable}
        onClick={() => plan && run({ ...plan, mode })}>{active ? '重新准备' : '后台准备'}</Button>
    </div>}
    {cache && <>
      <div>
        <select aria-label="缓存策略" value={setting} aria-disabled={pending} onChange={event => {
          if (pending) return;
          const profile = event.target.value as Exclude<ExportCachePolicy['profile'], 'custom'>;
          manage({ kind: 'configure', policy: { profile } });
        }}>
          <option value="compact">节省空间</option><option value="balanced">均衡缓存</option><option value="frequent">高频导出</option>
          {setting === 'custom' && <option value="custom" disabled>自定义</option>}
        </select>
        <IconButton variant="secondary" title="刷新缓存用量" aria-label="刷新缓存用量" icon={<RefreshCw size={14} />}
          disabled={pending} onClick={() => void refresh()} />
      </div>
      {(['project', 'all'] as const).map(key => {
        const name = key === 'project' ? '本工程缓存' : '本机全部缓存';
        const bytes = key === 'project' ? cache.projectBytes : total;
        return <div key={key}>
          <span title={'磁盘可用 ' + size(cache.availableBytes)}>{name} · {size(bytes)}</span>
          <IconButton variant="secondary" icon={<Trash2 size={14} />} title={'清理' + name} aria-label={'清理' + name}
            disabled={pending || !bytes} onClick={() => setConfirm(key)} />
        </div>;
      })}
      {confirm && <div>
        <span>{active ? '停止准备并' : ''}清理{confirm === 'all' ? '本机全部' : '本工程'}缓存？</span>
        <Button variant="secondary" onClick={() => setConfirm(undefined)}>取消</Button>
        <Button variant="danger" disabled={pending} onClick={() => manage({ kind: 'clear', scope: confirm, confirm: true })}>清理</Button>
      </div>}
    </>}
    {problem ? <div><small role="alert">{problem}</small>
      {!cache && <Button variant="secondary" disabled={pending} onClick={() => void refresh()}>重试</Button>}</div> : low ?
      <small role="status">空间不足，请清理缓存后再试。</small> :
      cache && !cache.rendererReady && <small role="status">预渲染暂不可用。</small>}
  </div>;
}
