import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Grid3x3,
  RotateCcw,
  Scissors,
  Wand2,
} from 'lucide-react';
import {
  applyAutoRigPlan,
  CharacterBitmapSkinService,
  planPartAutoRig,
  type AutoRigApplyMode,
  type AutoRigTemplateId,
  type Layer,
  type Shot,
} from '../../../domain';
import type { AutoRigDraftSummary } from '../../../shared/ipc/invoke/autorig';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { Button, DecorativeIcon } from '../../ui';

interface CharacterAutoRigControlProps {
  snapshot: EditorProjectSnapshot;
  shot: Shot;
  layer: Layer;
  embedded?: boolean;
}

const bitmapSkinService = new CharacterBitmapSkinService();

export function CharacterAutoRigControl({
  snapshot,
  shot,
  layer,
}: CharacterAutoRigControlProps): React.JSX.Element | null {
  const characterId = layer.source.kind === 'character' ? layer.source.characterId : undefined;
  const character = snapshot.project.characters.find((c) => c.id === characterId);

  const [template, setTemplate] = useState<AutoRigTemplateId>('standard-humanoid');
  const [applyMode, setApplyMode] = useState<AutoRigApplyMode>('supplement');
  const [personIndex, setPersonIndex] = useState(0);
  const [attachSkin, setAttachSkin] = useState(true);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<AutoRigDraftSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  const partPlan = useMemo(() => {
    if (!character || character.mode !== 'adaptive-parts' || character.parts.length < 2) return null;
    try {
      return planPartAutoRig(snapshot.project, character.id, { template, mode: applyMode });
    } catch {
      return null;
    }
  }, [snapshot.project, character, template, applyMode]);

  if (!character || character.mode === 'composite') return null;

  const isMultiPart = character.mode === 'adaptive-parts' && character.parts.length >= 2;
  const sourceAssetId = character.mode === 'single-image'
    ? character.baseAssetId
    : character.parts[0]?.visualSource?.kind === 'image'
      ? character.parts[0].visualSource.assetId
      : character.parts[0]?.assetId;
  const boneCount = character.mode === 'adaptive-parts' ? (character.bones?.length ?? 0) : 0;
  const skinCount = character.mode === 'adaptive-parts' ? (character.bitmapSkins?.length ?? 0) : 0;
  const hasBindPose = character.mode === 'adaptive-parts' && Boolean(character.bindPose && Object.keys(character.bindPose).length > 0);
  const projectRoot = snapshot.projectRoot;

  const runApplyPartAutoRig = (): void => {
    if (!partPlan) return;
    setError(null);
    try {
      editorProjectStore.editProjectWithResult((project) => {
        const applied = applyAutoRigPlan(project, character.id, partPlan.bones);
        return { project: applied.project, label: '应用拆件自动绑定', value: applied };
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : '自动绑定失败');
    }
  };

  const runRecognizeImage = async (includeSplitPreview: boolean): Promise<void> => {
    if (!sourceAssetId || !projectRoot) return;
    setBusy(true);
    setError(null);
    try {
      const nextDraft = await window.pandaStage.autorig.prepareImage({
        projectRoot,
        project: snapshot.project,
        sourceAssetId,
        characterId: character.id,
        expectedRevision: snapshot.revision,
        personIndex,
        template,
        includeSplitPreview,
        enableInpainting: true,
      });
      setDraft(nextDraft);
    } catch (e) {
      setError(e instanceof Error ? e.message : '骨骼识别失败');
    } finally {
      setBusy(false);
    }
  };

  const runApplyImageRig = async (): Promise<void> => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      const res = await window.pandaStage.autorig.applyImage({
        draftId: draft.draftId,
        project: snapshot.project,
        attachBitmapSkin: attachSkin,
        bitmapSkinMode: 'flexible',
      });
      editorProjectStore.editProjectWithResult(() => ({
        project: res.project,
        label: '应用图片自动骨骼绑定',
        value: res,
      }));
      setDraft(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : '应用骨骼失败');
    } finally {
      setBusy(false);
    }
  };

  const runApplySplit = async (extractOnly: boolean): Promise<void> => {
    if (!draft || !projectRoot) return;
    setBusy(true);
    setError(null);
    try {
      const res = await window.pandaStage.autorig.materializeSplit({
        draftId: draft.draftId,
        projectRoot,
        project: snapshot.project,
        baseRevision: snapshot.revision,
        characterName: `${character.name}·拆件`,
        extractOnly,
        bindSkeleton: !extractOnly,
      });
      editorProjectStore.editProjectWithResult(() => ({
        project: res.project,
        label: extractOnly ? '提取独立部件' : '应用自动拆件绑定',
        value: res,
      }));
      setDraft(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : '自动拆件失败');
    } finally {
      setBusy(false);
    }
  };

  const runGenerateBitmapSkin = async (): Promise<void> => {
    if (!projectRoot || character.mode !== 'adaptive-parts') return;
    setBusy(true);
    setError(null);
    try {
      const res = await window.pandaStage.autorig.generateBitmapSkin({
        projectRoot,
        project: snapshot.project,
        characterId: character.id,
        mode: 'flexible',
      });
      editorProjectStore.editProjectWithResult(() => ({
        project: res.project,
        label: '生成位图蒙皮网格',
        value: res,
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message : '生成网格失败');
    } finally {
      setBusy(false);
    }
  };

  const runRestoreBindPose = (): void => {
    setError(null);
    try {
      editorProjectStore.editProjectWithResult((project) => ({
        project: bitmapSkinService.restoreBindPose(project, character.id, {
          shotId: shot.id,
          layerId: layer.id,
        }),
        label: '恢复绑定姿势',
        value: { characterId: character.id },
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message : '恢复绑定姿势失败');
    }
  };

  return (
    <div className="autorig-panel" data-testid="character-autorig-control" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <select
          aria-label="骨架模板"
          className="ui-select"
          value={template}
          onChange={(e) => setTemplate(e.target.value as AutoRigTemplateId)}
          disabled={busy}
        >
          <option value="standard-humanoid">标准人形</option>
          <option value="chibi">Q版比例</option>
          <option value="custom">自定义</option>
        </select>

        {isMultiPart && boneCount > 0 ? (
          <select
            aria-label="绑定策略"
            className="ui-select"
            value={applyMode}
            onChange={(e) => setApplyMode(e.target.value as AutoRigApplyMode)}
            disabled={busy}
          >
            <option value="supplement">补齐现有骨架</option>
            <option value="rebind">重新绑定骨架</option>
          </select>
        ) : null}
      </div>

      {isMultiPart && partPlan ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ fontSize: 12, color: 'var(--ui-color-text-secondary)' }}>
            已规划 {partPlan.bones.length} 根骨骼
            {partPlan.preservedBoneIds.length > 0 ? `（保留 ${partPlan.preservedBoneIds.length} 根）` : ''}
            {partPlan.detectedChibi ? ' · Q版' : ''}
          </div>
          {partPlan.ambiguities.length > 0 ? (
            <div style={{ fontSize: 11, color: 'var(--ui-color-error-text)', display: 'flex', gap: 4, alignItems: 'center' }}>
              <DecorativeIcon icon={AlertTriangle} size={12} />
              <span>{partPlan.ambiguities.length} 处语义冲突，可在骨骼列表微调</span>
            </div>
          ) : null}
          <Button variant="primary" type="button" onClick={runApplyPartAutoRig} disabled={busy}>
            <DecorativeIcon icon={Wand2} size={14} />
            应用拆件自动绑定
          </Button>
        </div>
      ) : sourceAssetId ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <Button variant="primary" type="button" onClick={() => void runRecognizeImage(false)} disabled={busy || !projectRoot}>
              <DecorativeIcon icon={Wand2} size={14} />
              识别骨骼
            </Button>
            <Button variant="secondary" type="button" onClick={() => void runRecognizeImage(true)} disabled={busy || !projectRoot}>
              <DecorativeIcon icon={Scissors} size={14} />
              自动拆件
            </Button>
          </div>

          {draft ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, borderTop: '1px solid var(--ui-color-separator)', paddingTop: 6 }}>
              <div style={{ fontSize: 12, color: 'var(--ui-color-text-secondary)' }}>
                识别 {draft.bones.length} 根骨骼 · {draft.detectedChibi ? 'Q版' : '标准'}
                {draft.splitParts ? ` · ${draft.splitParts.length} 个部件` : ''}
              </div>
              {draft.detectedPersons && draft.detectedPersons.length > 1 ? (
                <select
                  aria-label="选择人物"
                  className="ui-select"
                  value={personIndex}
                  onChange={(e) => {
                    setPersonIndex(Number(e.target.value));
                  }}
                >
                  {draft.detectedPersons.map((p) => (
                    <option key={p.personIndex} value={p.personIndex}>
                      人物 {p.personIndex + 1} ({Math.round(p.bounds.width)}×{Math.round(p.bounds.height)})
                    </option>
                  ))}
                </select>
              ) : null}
              {!draft.splitParts ? (
                <>
                  <label style={{ fontSize: 12, display: 'flex', alignItems: 'center', gap: 6 }}>
                    <input
                      type="checkbox"
                      checked={attachSkin}
                      onChange={(e) => setAttachSkin(e.target.checked)}
                    />
                    <span>同步生成柔性蒙皮网格</span>
                  </label>
                  <Button variant="primary" type="button" onClick={() => void runApplyImageRig()} disabled={busy}>
                    <DecorativeIcon icon={Check} size={14} />
                    确认应用骨架
                  </Button>
                </>
              ) : (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <Button variant="primary" type="button" onClick={() => void runApplySplit(false)} disabled={busy}>
                    <DecorativeIcon icon={Check} size={14} />
                    生成拆件角色
                  </Button>
                  <Button variant="secondary" type="button" onClick={() => void runApplySplit(true)} disabled={busy}>
                    仅提取部件
                  </Button>
                </div>
              )}
            </div>
          ) : null}
        </div>
      ) : null}

      {character.mode === 'adaptive-parts' && boneCount > 0 ? (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', borderTop: '1px solid var(--ui-color-separator)', paddingTop: 6 }}>
          <Button variant="secondary" type="button" onClick={() => void runGenerateBitmapSkin()} disabled={busy || !projectRoot}>
            <DecorativeIcon icon={Grid3x3} size={14} />
            {skinCount > 0 ? '重建蒙皮网格' : '生成蒙皮网格'}
          </Button>
          {hasBindPose ? (
            <Button variant="secondary" type="button" onClick={runRestoreBindPose} disabled={busy}>
              <DecorativeIcon icon={RotateCcw} size={14} />
              恢复绑定姿势
            </Button>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <div role="alert" style={{ fontSize: 12, color: 'var(--ui-color-error-text)' }}>
          {error}
        </div>
      ) : null}
    </div>
  );
}
