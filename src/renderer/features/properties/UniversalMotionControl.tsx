import { useMemo, useState } from 'react';
import { BookmarkPlus, Check, Layers, Repeat } from 'lucide-react';
import {
  applyUniversalMotionRetarget,
  captureUniversalMotion,
  listAllUniversalMotions,
  planUniversalMotionRetarget,
  type BodyMaskPreset,
  type Layer,
  type Shot,
} from '../../../domain';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { Button, DecorativeIcon } from '../../ui';

interface UniversalMotionControlProps {
  snapshot: EditorProjectSnapshot;
  shot: Shot;
  layer: Layer;
  embedded?: boolean;
}

export function UniversalMotionControl({
  snapshot,
  shot,
  layer,
}: UniversalMotionControlProps): React.JSX.Element | null {
  const characterId = layer.source.kind === 'character' ? layer.source.characterId : undefined;
  const character = snapshot.project.characters.find((c) => c.id === characterId);

  const motions = useMemo(
    () => listAllUniversalMotions(snapshot.project.universalMotions),
    [snapshot.project.universalMotions],
  );
  const [selectedMotionId, setSelectedMotionId] = useState<string>(() => motions[0]?.id ?? '');
  const [bodyMask, setBodyMask] = useState<BodyMaskPreset>('full');
  const [rootMotionMode, setRootMotionMode] = useState<'preserve' | 'in-place'>('preserve');
  const [mirror, setMirror] = useState(false);
  const [blendMode, setBlendMode] = useState<'override' | 'additive'>('override');
  const [captureName, setCaptureName] = useState('');
  const [error, setError] = useState<string | null>(null);

  const activeMotionId = motions.some((m) => m.id === selectedMotionId)
    ? selectedMotionId
    : (motions[0]?.id ?? '');

  const previewPlan = useMemo(() => {
    if (!character || character.mode !== 'adaptive-parts' || !character.bones?.length || !activeMotionId) return null;
    try {
      return planUniversalMotionRetarget(snapshot.project, activeMotionId, character.id, {
        bodyMask,
        rootMotionMode,
        mirror,
      });
    } catch {
      return null;
    }
  }, [snapshot.project, character, activeMotionId, bodyMask, rootMotionMode, mirror]);

  if (!character || character.mode !== 'adaptive-parts' || !character.bones?.length) return null;

  const currentTimeMs = timelineUiStore.getSnapshot().currentTimeMs;

  const runApply = (bakeToKeyframes: boolean): void => {
    if (!activeMotionId) return;
    setError(null);
    try {
      editorProjectStore.editProjectWithResult((project) => {
        const res = applyUniversalMotionRetarget(project, activeMotionId, {
          shotId: shot.id,
          layerId: layer.id,
          startMs: currentTimeMs,
          bodyMask,
          rootMotionMode,
          mirror,
          blendMode,
          priority: bodyMask === 'full' ? 0 : 10,
          bakeToKeyframes,
        });
        return {
          project: res.project,
          label: bakeToKeyframes ? '关键帧化通用动作' : '应用通用动作',
          value: res,
        };
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : '应用通用动作失败');
    }
  };

  const runCapture = (): void => {
    const trimmed = captureName.trim() || `${character.name} 动作`;
    setError(null);
    try {
      editorProjectStore.editProjectWithResult((project) => {
        const res = captureUniversalMotion(project, {
          name: trimmed,
          sourceCharacterId: character.id,
          shotId: shot.id,
          layerId: layer.id,
        });
        return { project: res.project, label: '保存通用动作', value: res };
      });
      setCaptureName('');
    } catch (e) {
      setError(e instanceof Error ? e.message : '捕获通用动作失败');
    }
  };

  return (
    <div className="universal-motion-panel" data-testid="universal-motion-control" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <select
        aria-label="选择通用动作"
        className="ui-select"
        value={activeMotionId}
        onChange={(e) => setSelectedMotionId(e.target.value)}
      >
        {motions.map((m) => (
          <option key={m.id} value={m.id}>
            {m.name} ({Math.round(m.durationMs)}ms)
          </option>
        ))}
      </select>

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <select aria-label="作用部位" className="ui-select" value={bodyMask} onChange={(e) => setBodyMask(e.target.value as BodyMaskPreset)}>
          <option value="full">全身</option>
          <option value="upperBody">仅上半身</option>
          <option value="lowerBody">仅下半身</option>
          <option value="leftArm">仅左臂</option>
          <option value="rightArm">仅右臂</option>
          <option value="headOnly">仅头部</option>
        </select>

        <select aria-label="根运动" className="ui-select" value={rootMotionMode} onChange={(e) => setRootMotionMode(e.target.value as 'preserve' | 'in-place')}>
          <option value="preserve">保留根位移</option>
          <option value="in-place">原地循环</option>
        </select>

        <select aria-label="混合模式" className="ui-select" value={blendMode} onChange={(e) => setBlendMode(e.target.value as 'override' | 'additive')}>
          <option value="override">覆盖</option>
          <option value="additive">叠加</option>
        </select>
      </div>

      <label style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 }}>
        <input type="checkbox" checked={mirror} onChange={(e) => setMirror(e.target.checked)} />
        <span>左右镜像</span>
      </label>

      {previewPlan ? (
        <div style={{ fontSize: 12, color: 'var(--ui-color-text-secondary)' }}>
          匹配 {previewPlan.matchedSlots.length} 部位
          {previewPlan.skippedSlots.length > 0 ? ` · 跳过 ${previewPlan.skippedSlots.length}` : ''}
        </div>
      ) : null}

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <Button variant="primary" type="button" onClick={() => runApply(false)} disabled={!previewPlan || previewPlan.boneTracks.length === 0}>
          <DecorativeIcon icon={Check} size={14} />
          应用动作
        </Button>
        <Button variant="secondary" type="button" onClick={() => runApply(true)} disabled={!previewPlan || previewPlan.boneTracks.length === 0}>
          <DecorativeIcon icon={Layers} size={14} />
          展开为关键帧
        </Button>
      </div>

      <div style={{ display: 'flex', gap: 6, borderTop: '1px solid var(--ui-color-separator)', paddingTop: 6 }}>
        <input
          type="text"
          aria-label="保存当前骨骼动作为通用动作名称"
          className="ui-input"
          placeholder="保存当前动作为通用动作…"
          value={captureName}
          onChange={(e) => setCaptureName(e.target.value)}
          style={{ flex: 1, minWidth: 0 }}
        />
        <Button variant="secondary" type="button" onClick={runCapture}>
          <DecorativeIcon icon={BookmarkPlus} size={14} />
          保存
        </Button>
      </div>

      {error ? (
        <div role="alert" style={{ fontSize: 12, color: 'var(--ui-color-error-text)', display: 'flex', gap: 4, alignItems: 'center' }}>
          <DecorativeIcon icon={Repeat} size={12} />
          <span>{error}</span>
        </div>
      ) : null}
    </div>
  );
}
