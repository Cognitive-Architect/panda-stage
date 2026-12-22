import { useState } from 'react';
import { previewSharedScenePush } from '../../../domain/services/SharedSceneContinuityService';
import { SharedSceneContinuityControl } from './SharedSceneContinuityControl';
import {
  createShotFromSharedScene,
  detachShotFromSharedScene,
  extractSharedSceneFromShot,
  linkExistingShotToSharedScene,
  restoreSharedSceneCameraInheritance,
  restoreSharedSceneInheritance,
  ShotService,
  type SharedSceneOverrideGroup,
  type Shot,
} from '../../../domain';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { shotStore } from '../../stores/shotStore';
import { Button } from '../../ui';

const shotService = new ShotService();

const OVERRIDE_GROUP_LABELS: Record<SharedSceneOverrideGroup, string> = {
  contacts: '接触标记',
  transform: '变换',
  appearance: '外观',
  layout: '层级/景深',
  source: '素材源',
  hierarchy: '父子关系',
};

export interface SharedSceneInspectorSectionProps {
  readonly snapshot: EditorProjectSnapshot;
  readonly shot: Shot;
  readonly selectedLayerId?: string | null;
  readonly disabled?: boolean;
}

/**
 * R003 (Q34–Q45 / U07–U09): Formal Shot-level GUI controls for in-project
 * SharedScene extraction, linking, creation, explicit Push/Pull, camera
 * inheritance restoration, lossless detach, and linked vs independent duplicate.
 */
export function SharedSceneInspectorSection({
  snapshot,
  shot,
  selectedLayerId = null,
  disabled = false,
}: SharedSceneInspectorSectionProps): React.JSX.Element {
  const [sceneName, setSceneName] = useState(`${shot.name} 共享布景`);
  const [linkTargetId, setLinkTargetId] = useState('');
  const [status, setStatus] = useState('');
  const [pushPreview, setPushPreview] = useState<{ snapshot: EditorProjectSnapshot; shotId: string; memberId: string; result: ReturnType<typeof previewSharedScenePush> } | null>(null);
  const [mappingDraft, setMappingDraft] = useState<{ scope: string; values: Record<string, string> } | null>(null);

  const sharedScenes = snapshot.project.sharedScenes ?? [];
  const link = shot.sharedSceneLink;
  const linkTarget = sharedScenes.find(scene => scene.id === linkTargetId) ?? sharedScenes[0];
  const mappingScope = `${shot.id}:${linkTarget?.id ?? ''}`;
  const memberMapping = mappingDraft?.scope === mappingScope ? mappingDraft.values : {};
  const linkedScene = link
    ? sharedScenes.find((candidate) => candidate.id === link.sharedSceneId) ?? null
    : null;

  const activeMemberEntry =
    link && selectedLayerId
      ? Object.entries(link.memberLayerIds).find(([, layerId]) => layerId === selectedLayerId)
      : undefined;

  const commit = (label: string, run: () => { project: typeof snapshot.project; selectShotId?: string; message: string }) => {
    if (disabled) return;
    try {
      const outcome = run();
      if (outcome.project !== snapshot.project) {
        editorProjectStore.updateProject(outcome.project, label);
      }
      if (outcome.selectShotId) {
        shotStore.select(outcome.selectShotId);
      }
      setStatus(outcome.message);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : '共享布景操作失败。');
    }
  };

  return (
    <section
      className="shared-scene-inspector-section"
      aria-label="共享布景"
      data-testid="shared-scene-inspector"
    >
      <div className="shared-scene-inspector-header">
        <strong>共享布景</strong>
        {linkedScene ? (
          <span data-testid="shared-scene-linked-name">已关联：{linkedScene.name}</span>
        ) : (
          <span>独立镜头</span>
        )}
      </div>

      {!linkedScene ? (
        <div className="shared-scene-unlinked-controls">
          <input
            type="text"
            aria-label="共享布景名称"
            data-testid="shared-scene-name-input"
            value={sceneName}
            disabled={disabled}
            onChange={(event) => setSceneName(event.target.value)}
          />
          <Button
            type="button"
            variant="secondary"
            disabled={disabled || shot.layers.length === 0 || !sceneName.trim()}
            data-testid="shared-scene-extract-button"
            onClick={() =>
              commit('提取共享布景', () => {
                const res = extractSharedSceneFromShot(snapshot.project, shot.id, {
                  name: sceneName.trim(),
                  layerIds: shot.layers.map((layer) => layer.id),
                  includeDefaultCamera: Boolean(shot.camera),
                  linkSourceShot: true,
                });
                return {
                  project: res.project,
                  message: `已提取共享布景「${res.sharedScene.name}」并关联当前镜头。`,
                };
              })
            }
          >
            从当前镜头提取
          </Button>
          {sharedScenes.length > 0 ? (
            <div className="shared-scene-link-row">
              <select
                aria-label="选择要关联的共享布景"
                data-testid="shared-scene-link-select"
                value={linkTargetId || sharedScenes[0]!.id}
                disabled={disabled}
                onChange={(event) => { setLinkTargetId(event.target.value); setMappingDraft(null); }}
              >
                {sharedScenes.map((scene) => (
                  <option key={scene.id} value={scene.id}>
                    {scene.name}
                  </option>
                ))}
              </select>
              {linkTarget?.members.some(member => member.role !== 'background') && shot.layers.some(layer => layer.id !== shot.backgroundLayerId) ? (
                <details key={`${shot.id}:${linkTarget.id}`}>
                  <summary>匹配已有图层</summary>
                  {linkTarget.members.filter(member => member.role !== 'background').map(member => (
                    <label key={member.memberId}>
                      {member.name}
                      <select value={memberMapping[member.memberId] ?? ''} disabled={disabled}
                        onChange={event => {
                          const layerId = event.target.value;
                          setMappingDraft(draft => {
                            const next = draft?.scope === mappingScope ? { ...draft.values } : {};
                            if (layerId) next[member.memberId] = layerId;
                            else delete next[member.memberId];
                            return { scope: mappingScope, values: next };
                          });
                        }}>
                        <option value="">新建图层</option>
                        {shot.layers.filter(layer => layer.id !== shot.backgroundLayerId &&
                          (memberMapping[member.memberId] === layer.id || !Object.values(memberMapping).includes(layer.id)))
                          .map(layer => <option key={layer.id} value={layer.id}>{layer.name}</option>)}
                      </select>
                    </label>
                  ))}
                </details>
              ) : null}
              <Button
                type="button"
                variant="secondary"
                disabled={disabled}
                data-testid="shared-scene-link-button"
                onClick={() => {
                  const targetId = linkTargetId || sharedScenes[0]!.id;
                  commit('关联共享布景', () => ({
                    project: linkExistingShotToSharedScene(snapshot.project, shot.id, targetId, memberMapping),
                    message: '已关联到所选共享布景。',
                  }));
                }}
              >
                关联
              </Button>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="shared-scene-linked-controls">
          <div className="shared-scene-actions-row">
            <Button
              type="button"
              variant="secondary"
              disabled={disabled}
              data-testid="shared-scene-create-shot-button"
              onClick={() =>
                commit('基于共享布景新建镜头', () => {
                  const res = createShotFromSharedScene(snapshot.project, linkedScene.id, {
                    name: `${linkedScene.name} 镜头 ${snapshot.project.shots.length + 1}`,
                  });
                  return {
                    project: res.project,
                    selectShotId: res.shot.id,
                    message: `已创建关联镜头「${res.shot.name}」。`,
                  };
                })
              }
            >
              基于此布景建镜头
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={disabled}
              data-testid="shared-scene-duplicate-linked"
              onClick={() =>
                commit('复制镜头（保持共享关联）', () => {
                  const prevIds = new Set(snapshot.project.shots.map((s) => s.id));
                  const nextProject = shotService.duplicate(snapshot.project, shot.id, {
                    preserveSharedSceneLink: true,
                  });
                  const created = nextProject.shots.find((s) => !prevIds.has(s.id));
                  return {
                    project: nextProject,
                    selectShotId: created?.id,
                    message: `已复制关联镜头「${created?.name ?? ''}」。`,
                  };
                })
              }
            >
              复制(保持关联)
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={disabled}
              data-testid="shared-scene-detach-button"
              onClick={() =>
                commit('脱离共享布景', () => ({
                  project: detachShotFromSharedScene(snapshot.project, shot.id),
                  message: '已无损脱离共享布景（所有本地图层与局部修改均已保留）。',
                }))
              }
            >
              无损脱离
            </Button>
          </div>

          {link?.cameraOverridden ? (
            <div className="shared-scene-camera-override" data-testid="shared-scene-camera-overridden">
              <span>相机已局部覆盖</span>
              <Button
                type="button"
                variant="secondary"
                disabled={disabled}
                data-testid="shared-scene-pull-camera"
                onClick={() =>
                  commit('恢复共享默认相机', () => ({
                    project: restoreSharedSceneCameraInheritance(snapshot.project, shot.id),
                    message: '已从共享布景恢复默认相机继承。',
                  }))
                }
              >
                恢复相机继承
              </Button>
            </div>
          ) : null}

          {activeMemberEntry && link ? (() => {
            const [memberId] = activeMemberEntry;
            const overrides = link.memberOverrides[memberId] ?? [];
            return (
              <div className="shared-scene-member-overrides" data-testid="shared-scene-member-controls">
                <span>
                  当前图层局部覆盖：
                  {overrides.length > 0
                    ? overrides.map((g) => OVERRIDE_GROUP_LABELS[g]).join('、')
                    : '无（完全继承）'}
                </span>
                {overrides.length > 0 ? (
                  <>
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={disabled}
                      data-testid="shared-scene-pull-member"
                      onClick={() =>
                        commit('从共享布景恢复继承', () => ({
                          project: restoreSharedSceneInheritance(
                            snapshot.project,
                            shot.id,
                            memberId,
                            overrides,
                          ),
                          message: '已恢复所选图层的共享继承值。',
                        }))
                      }
                    >
                      Pull 恢复继承
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={disabled}
                      data-testid="shared-scene-push-member"
                      onClick={() => {
                        setPushPreview(null);
                        commit('预览回推', () => {
                          setPushPreview({ snapshot, shotId: shot.id, memberId,
                            result: previewSharedScenePush(snapshot.project, shot.id, memberId, overrides) });
                          return { project: snapshot.project, message: '预览共享回推影响，尚未修改工程。' };
                        });
                      }}
                    >
                      Push 预览回推共享
                    </Button>
                    {pushPreview?.snapshot === snapshot && pushPreview.shotId === shot.id && pushPreview.memberId === memberId ? (
                      <div data-testid="shared-scene-push-preview">
                        {pushPreview.result.linked.map(row => <div key={row.shotId}>
                          {row.name}：{row.affected ? '会改变' : '画层、相机不变'}
                          {row.protectedGroups.length ? `；保留局部${row.protectedGroups.map(g => OVERRIDE_GROUP_LABELS[g]).join('、')}` : ''}
                        </div>)}
                        <Button type="button" variant="secondary" disabled={disabled} onClick={() =>
                          commit('回推局部修改到共享布景', () => {
                            editorProjectStore.assertSnapshotCurrent({ snapshot: pushPreview.snapshot, onStale: () => new Error('工程已改变，请重新预览。') });
                            setPushPreview(null);
                            return { project: pushPreview.result.project, message: '已确认回推共享布景。' };
                          })}>确认回推</Button>
                      </div>
                    ) : null}
                  </>
                ) : null}
                <SharedSceneContinuityControl key={`${shot.id}:${memberId}`} snapshot={snapshot} shot={shot} memberId={memberId} disabled={disabled} />
              </div>
            );
          })() : null}
        </div>
      )}

      {status ? (
        <output className="shared-scene-status" data-testid="shared-scene-status">
          {status}
        </output>
      ) : null}
    </section>
  );
}
