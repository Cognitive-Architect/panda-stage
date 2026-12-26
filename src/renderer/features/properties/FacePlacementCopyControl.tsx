import { useMemo, useState } from 'react';
import type { Layer, Project, Shot } from '../../../domain';
import { facePlacementChoices, missingFace, type FacePlacementChoice } from '../../../domain/services/FacePlacementCopy';
import { LayerService } from '../../../domain/services/LayerService';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { selectionStore } from '../../stores/selectionStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';
import './inspector-layer-details.css';

const service = new LayerService();
const keyOf = (item: FacePlacementChoice) => [item.shotId, item.bodyLayerId, item.faceLayerId ?? ''].join(':');
const available = (item: FacePlacementChoice) => item.action === 'add' || item.action === 'align';

export function FacePlacementCopyControl({ snapshot, shot, layer, suspended, onPreview }: {
  snapshot: EditorProjectSnapshot; shot: Shot; layer: Layer; suspended: boolean;
  onPreview?: (project: Project, shotId: string) => void;
}) {
  const project = editorProjectStore.getSnapshot()?.project;
  const choices = useMemo(() => project?.shots.includes(shot) ? facePlacementChoices(project, shot, layer) : [],
    [project, shot, layer]);
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const picked = (item: FacePlacementChoice) => overrides[keyOf(item)] ?? missingFace(item);
  const [error, setError] = useState('');
  const instance = editorProjectStore.getProjectInstanceId();
  if (!project || !choices.length) return null;
  const selected = choices.filter(item => available(item) && picked(item));
  const run = (preview?: FacePlacementChoice) => {
    if (suspended || editorProjectStore.getEditingSnapshot() !== snapshot ||
      editorProjectStore.getProjectInstanceId() !== instance || shotStore.getCurrentShotId() !== shot.id ||
      selectionStore.getSelectedLayerId() !== layer.id) return;
    setError('');
    try {
      const next = service.copyFacePlacement(project, shot.id, layer.id,
        preview ? selected.filter(row => row.shotId === preview.shotId) : selected);
      if (preview) onPreview?.(next.project, preview.shotId);
      else if (next.layers.length) editorProjectStore.updateProject(next.project, '跨镜装脸');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '请重新选择出场。');
    }
  };
  return <details className="face-placement-copy" data-testid="face-placement-copy">
    <summary>跨镜装脸</summary>
    {choices.map(item => {
      const id = keyOf(item);
      const shotLabel = '第 ' + item.shotNumber + ' 镜';
      const group = choices.filter(row => row.shotId === item.shotId);
      const label = group.length === 1 ? shotLabel : shotLabel + ' · ' + item.name + '（层 ' + item.zIndex + '）';
      const hint = item.reason ?? ({ add: '补装', align: '重新对位', matched: '已对齐', skip: '' } as const)[item.action];
      return <div key={id}>
        <label title={item.name}>
          {available(item) && <input type="checkbox" disabled={suspended} checked={picked(item)}
            onChange={event => {
              const checked = event.target.checked;
              setOverrides(previous => ({ ...previous, [id]: checked }));
              setError('');
            }} />}
          {label} · {hint}
        </label>
        {group.find(available) === item && onPreview && <Button variant="secondary"
          disabled={suspended || !selected.some(row => row.shotId === item.shotId)}
          aria-label={'预览' + shotLabel} onClick={() => run(item)}>预览</Button>}
      </div>;
    })}
    {choices.some(available) && <Button disabled={suspended || !selected.length}
      onClick={() => run()}>采纳（{selected.length}）</Button>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
