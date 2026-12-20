import { describe, expect, it, vi } from 'vitest';
import { evaluateShotAtTime, ProjectSchema, resolveLayerVisualParts, type Project } from '../../src/domain';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { prepareApprovedArtworkShotPreview, type ApprovedArtworkBitmap, type ApprovedArtworkProof } from '../../src/renderer/features/assets/approvedArtworkShotPreview';
import { buildBoneFixture } from '../helpers/boneTreeFixtures';
import { IDS } from './domain/testProject';

function fixture() {
  const { project, shotId, layerId, partIds } = buildBoneFixture(2);
  const known = [{ id: IDS.assetChar, sha256: 'a'.repeat(64) }, { id: IDS.assetChar2, sha256: 'b'.repeat(64) }];
  const authored = ProjectSchema.parse({ ...project,
    assets: project.assets.map(row => ({ ...row, sha256: known.find(asset => asset.id === row.id)?.sha256 ?? row.sha256 })),
  });
  const editor = new EditorProjectStore();
  const projectRoot = 'old-shot.pandastage';
  editor.open(projectRoot, authored);
  const source = editor.getSnapshot()!;
  const proof = { status: 'verified-read-only', revision: source.revision, shotId, layerId, sourcePartId: partIds[0]!,
    localPartId: partIds[0]!, original: known[0]!, replacement: known[1]! } satisfies ApprovedArtworkProof;
  const bitmaps = known.map((asset, index): ApprovedArtworkBitmap => ({ sha256: asset.sha256, response: {
    ok: true, status: 'ready', assetId: asset.id, mimeType: 'image/png', byteLength: 1, bytes: new Uint8Array([17 + index]), width: 640, height: 640,
  } }));
  const liveOther = vi.fn(async () => ({ ok: false, error: { code: 'ASSET_CANVAS_IMAGE_SOURCE_MISSING', assetId: IDS.assetBg, message: 'Missing' } } as const));
  const request = (asset: typeof known[number]) => ({ projectRoot, assetId: asset.id, sha256: asset.sha256 });
  return { editor, source, proof, bitmaps, liveOther, request, layerId, partIds };
}

describe('approved old-shot visual preview', () => {
  it('feeds one actual native rendered Shot a proposed bitmap with exact pinned source bytes, without editing', async () => {
    const { editor, source, proof, bitmaps, liveOther, request, layerId, partIds } = fixture();
    const original = prepareApprovedArtworkShotPreview(source, editor.getProjectInstanceId()!, proof, proof, bitmaps, false, liveOther);
    const candidate = prepareApprovedArtworkShotPreview(source, editor.getProjectInstanceId()!, proof, proof, bitmaps, true, liveOther);
    const visible = (draft: Project) => {
      const shot = draft.shots[0]!;
      const layer = evaluateShotAtTime(shot, 500, draft).layers.find(row => row.id === layerId)!;
      return resolveLayerVisualParts(draft, shot, layer).parts.filter(part => part.source?.kind === 'adaptive-part');
    };
    expect(candidate.draft.shots.map(row => row.id)).toEqual([proof.shotId]);
    expect(candidate.draft.activeEditorialSequenceId).toBeUndefined();
    const assetOn = (draft: Project, id: string) => visible(draft).find(part =>
      part.source?.kind === 'adaptive-part' && part.source.characterPartId === id)?.assetId;
    expect(assetOn(original.draft, partIds[0]!)).toBe(proof.original.id);
    expect(assetOn(candidate.draft, partIds[0]!)).toBe(proof.replacement.id);
    expect(assetOn(candidate.draft, partIds[1]!)).toBe(assetOn(original.draft, partIds[1]!));
    expect(candidate.draft.characters).toEqual(source.project.characters);
    expect(candidate.draft.shots[0]!.timelineEvents).toEqual(source.project.shots[0]!.timelineEvents);
    expect(await original.image(request(proof.original))).toBe(bitmaps[0]!.response);
    expect(await candidate.image(request(proof.replacement))).toBe(bitmaps[1]!.response);
    expect(await candidate.image({ ...request(proof.replacement), sha256: 'c'.repeat(64) })).toMatchObject({ ok: false });
    expect(await candidate.image({ ...request(proof.replacement), projectRoot: 'copied-shot.pandastage' })).toMatchObject({ ok: false });
    expect(liveOther).not.toHaveBeenCalled();
    await candidate.image({ ...request(proof.original), assetId: IDS.assetBg });
    expect(liveOther).toHaveBeenCalledTimes(1);
    expect(editor.getSnapshot()).toBe(source);
    expect(editor.history.getSnapshot().undoCount).toBe(0);
  });

  it('has no source fallback for changed proof revision, artwork hash, instance target, or capture identity', () => {
    const { source, proof, bitmaps, liveOther } = fixture();
    const verify = (fresh: ApprovedArtworkProof, captures = bitmaps) =>
      prepareApprovedArtworkShotPreview(source, 1, proof, fresh, captures, true, liveOther);
    expect(() => verify({ ...proof, revision: proof.revision + 1 })).toThrow('依据变动');
    expect(() => verify({ ...proof, replacement: { ...proof.replacement, sha256: 'd'.repeat(64) } })).toThrow('依据变动');
    expect(() => verify({ ...proof, layerId: IDS.layerChar })).toThrow('依据变动');
    expect(() => verify(proof, [bitmaps[0]!, { ...bitmaps[1]!, sha256: 'd'.repeat(64) }])).toThrow('原始位图');
    expect(liveOther).not.toHaveBeenCalled();
  });
});
