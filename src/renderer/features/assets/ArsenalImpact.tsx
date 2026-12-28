import { useEffect, useState } from 'react';
import type { Project } from '../../../domain';
import { indexProjectAssetReferences, scanAnimationDefinitionReferences } from '../../../domain/validators/referenceScanner';
import type { ArsenalCard, FlaLibraryResult } from '../../../shared/fla-library-api';
import type { Invoke } from './FlaPictureGrid';

type Impact = NonNullable<Extract<FlaLibraryResult, { kind: 'shelf' }>['impact']>;

export function usageLabels(project: Project, targets: Set<string>) {
  const labels = new Map<string, string>();
  if (!targets.size) return [];
  for (const asset of project.assets) {
    if (asset.kind !== 'image') continue;
    const info = asset.flaSnapshot;
    if (!info?.sourceLibraryItemName || !targets.has(info.sourceSha256 + ':' + info.sourceLibraryItemName)) continue;
    for (const ref of indexProjectAssetReferences(project).get(asset.id) ?? []) labels.set(ref.path, ref.label);
  }
  for (const animation of project.animations) {
    const { sha256, sourceLibraryItemName, targetKind } = animation.source;
    if (targetKind !== 'graphic-symbol' || !sourceLibraryItemName || !sha256 || !targets.has(sha256 + ':' + sourceLibraryItemName)) continue;
    for (const ref of scanAnimationDefinitionReferences(project, animation.id)) labels.set(ref.path, ref.label);
  }
  return [...labels.values()];
}

export function useArsenalImpact(cards: ArsenalCard[], invoke: Invoke) {
  const ids = cards.map(card => card.id).join(',');
  const [result, setResult] = useState<{ ids: string; rows?: Impact }>();
  useEffect(() => {
    let live = true;
    const read = async () => {
      const list = ids ? ids.split(',') : [], rows: Impact = [];
      for (let i = 0; live && i < list.length; i += 48) {
        const response = await invoke({ kind: 'shelf', action: { type: 'actor-impact', ids: list.slice(i, i + 48) } });
        if (response?.kind !== 'shelf' || !response.impact || response.skipped?.length) return undefined;
        rows.push(...response.impact);
      }
      return rows;
    };
    void read().catch(() => undefined).then(rows => { if (live) setResult({ ids, rows }); });
    return () => { live = false; };
  }, [ids, invoke]);
  const rows = result?.ids === ids ? result.rows : undefined;
  if (!rows) return { pending: result?.ids !== ids };
  const names = new Map(cards.map(card => [card.id, card.candidate]));
  if (rows.some(row => !names.has(row.id))) return { pending: false };
  const unique = new Map(rows.map(row => {
    const candidate = names.get(row.id)!;
    return [JSON.stringify([candidate.relativePath, candidate.archiveEntry, candidate.sourceTimelineIndex ?? candidate.libraryItemName, row.sourceSha256 ?? candidate.sourceVersion]), row] as const;
  }));
  return { pending: false, rows: [...unique.values()] };
}
export function ArsenalImpact({ cards, result, project }: { cards: ArsenalCard[]; result: ReturnType<typeof useArsenalImpact>; project?: Project }) {
  if (result.pending) return <> · 核对关联帧…</>;
  if (!result.rows) return <> · 关联帧待核对</>;
  const names = new Map(cards.map(({ id, candidate }) => [id, candidate.sourceTimelineIndex == null ? candidate.libraryItemName : undefined]));
  let total = 0, confirmed = 0, unknown = 0;
  const targets = new Set<string>();
  for (const row of result.rows) {
    total += row.cards;
    confirmed += row.confirmed;
    const name = names.get(row.id);
    if (name && row.sourceSha256) targets.add(row.sourceSha256 + ':' + name);
    else unknown++;
  }
  const labels = project ? usageLabels(project, targets) : [];
  return <> · 共 {total} 张卡{confirmed > 0 && ' · ' + confirmed + ' 张已锁定或导演认可'}
    {unknown > 0 && ' · ' + unknown + ' 个造型待核对来源'}
    {result.rows.some(row => row.identityConflict) && ' · 同元数据存在不同原件，分别归组'}
    {!!labels.length && <details><summary>当前工程引用 {labels.length} 处</summary>
      {labels.map((label, i) => <div key={i}>{label}</div>)}</details>}
  </>;
}
