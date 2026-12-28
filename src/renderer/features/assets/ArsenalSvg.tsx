import { useRef, useState } from 'react';
import { EditableGeometryPreview } from './EditableGeometryPreview';
import type { NativeSvgPlan } from '../../../domain/native-graphic-svg';
import type { FlaLibraryPicture } from '../../../shared/fla-library-api';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { fileCaption, type Invoke } from './FlaPictureGrid';
import { importEditableSvg } from './importEditableSvg';

type File = Pick<FlaLibraryPicture, 'relativePath' | 'sourceVersion'>;
type PartialArt = { version: string; plan: NativeSvgPlan; warning: string };

export function PlaceEditableSvg({ file, invoke, locked, onBusy }: {
  file: File; invoke: Invoke; locked: boolean; onBusy(value: boolean): void;
}) {
  const pending = useRef(false);
  const [partial, setPartial] = useState<PartialArt>();
  const [error, setError] = useState('');
  const [placed, setPlaced] = useState(false);
  async function place() {
    if (locked || pending.current) return;
    setPlaced(false);
    setError('');
    const snapshot = editorProjectStore.getSnapshot();
    const projectInstanceId = editorProjectStore.getProjectInstanceId();
    const shotId = shotStore.getCurrentShotId();
    if (!snapshot || !shotId) { setError('请先选择镜头。'); return; }
    const startTimeMs = Math.round(timelineUiStore.getSnapshot().currentTimeMs);
    pending.current = true;
    onBusy(true);
    try {
      const data = await invoke({ kind: 'editable-svg', relativePath: file.relativePath, sourceVersion: partial?.version ?? file.sourceVersion });
      if (data?.kind !== 'editable-svg') return;
      const { planEditableSvg } = await import('../../../domain/native-graphic-geometry');
      const guard = { snapshot, projectInstanceId, onStale: () => Error('工程已变化，请重新选择。') };
      editorProjectStore.assertSnapshotCurrent(guard);
      if (shotStore.getCurrentShotId() !== shotId) throw Error('镜头已切换，请重新选择。');
      const plan = planEditableSvg(data.svg);
      if (!plan.shapes.length) throw Error('没有可编辑的图形，可导入整图。');
      if (plan.warnings.length && partial?.version !== data.sourceVersion) {
        setPartial({ version: data.sourceVersion, plan,
          warning: plan.warnings.slice(0, 5).map(row => row.element + ' · ' + row.reason).join('\n') });
        return;
      }
      const edit = editorProjectStore.editProjectWithResult(project =>
        importEditableSvg(project, plan, fileCaption(file.relativePath) || '矢量图', { shotId, startTimeMs }), {
        label: '矢量入镜', guard,
      });
      if (edit.value.layerId) selectionStore.select(edit.value.layerId);
      setPartial(undefined);
      setPlaced(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : '请重新选择或导入整图。');
    } finally { pending.current = false; onBusy(false); }
  }
  return <>
    {partial && <span className="arsenal-svg-sample" role="status" title={partial.warning}>
      <EditableGeometryPreview plan={partial.plan} label="可编辑部分" />
      {partial.plan.warnings.every(row => /^text[ #]/u.test(row.element)) ? '不含文字' : '部分效果未保留'}
    </span>}
    <Button disabled={locked} onClick={() => void place()} title={partial?.warning ?? '从播放头放入可编辑图形'}>
      {partial ? '仅放入 ' + partial.plan.shapes.length + ' 个图形' : '矢量入镜'}
    </Button>
    {placed && <span role="status">已入镜</span>}
    {error && <span role="alert">{error}</span>}
  </>;
}
