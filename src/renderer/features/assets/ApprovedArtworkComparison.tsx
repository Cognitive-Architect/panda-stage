import { useEffect, useState } from 'react';
import type { ResourceLibraryNativeResponse } from '../../../shared/resource-library-api';
import { Button } from '../../ui';

type SyncPlan = Extract<ResourceLibraryNativeResponse, { status: 'sync-plan' }>['sync'];
export type ApprovedArtworkComparisonScope = {
  proof: NonNullable<SyncPlan['verifiedArtworkProposal']>;
  projectRoot: string;
  stillCurrent: () => boolean;
  title: string;
};

export function ApprovedArtworkComparison({ scope, onClose }: {
  scope: ApprovedArtworkComparisonScope; onClose(): void;
}) {
  const [images, setImages] = useState<{ scope: ApprovedArtworkComparisonScope; urls: string[] }>();
  const [error, setError] = useState<ApprovedArtworkComparisonScope>();
  useEffect(() => {
    let active = true;
    const urls: string[] = [];
    const current = () => active && scope.stillCurrent();
    void (async () => {
      const replies = [];
      for (const asset of [scope.proof.original, scope.proof.replacement]) {
        if (!current()) return;
        const reply = await window.pandaStage.assets.readCanvasImage({ projectRoot: scope.projectRoot, assetId: asset.id, sha256: asset.sha256 });
        if (!reply.ok || reply.assetId !== asset.id || reply.mimeType === 'image/svg+xml') throw new Error('无法核对两张原始位图。');
        replies.push(reply);
      }
      if (!current()) return;
      for (const reply of replies) urls.push(URL.createObjectURL(new Blob([new Uint8Array(reply.bytes)], { type: reply.mimeType })));
      setImages({ scope, urls });
    })().catch(() => { if (current()) setError(scope); });
    return () => { active = false; urls.splice(0).forEach(url => URL.revokeObjectURL(url)); };
  }, [scope]);

  const shown = images?.scope === scope ? images.urls : undefined;
  return <section aria-label="认可版画稿对照">
    <p>{scope.title}。只看位图原稿，不代表镜头合成画面；未采纳。</p>
    {error === scope ? <p role="status">无法核对两张原始位图，请检查源文件后重试。</p>
      : shown ? <div className="project-import-grid">
        {['旧镜原画', '认可版新画'].map((label, index) => <div key={label} className="project-import-visual">
          <p>{label}</p>
          <img src={shown[index]} alt={label} onError={() => setError(scope)} />
        </div>)}
      </div> : <p role="status">正在核对两张原始位图…</p>}
    <Button type="button" variant="secondary" onClick={onClose}>关闭画稿对照</Button>
  </section>;
}
