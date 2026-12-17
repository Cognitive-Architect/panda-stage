import { open } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import path from 'node:path';

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export interface ContactSheetCandidateInput {
  readonly id: string;
  readonly version: number;
  readonly label: string;
  readonly error?: string;
  readonly changed: number;
  readonly durationMs?: number;
  readonly diffFromFirst?: {
    readonly unmatchedFirst: readonly unknown[];
    readonly unmatchedCandidate: readonly unknown[];
    readonly changedLayerIds: readonly string[];
    readonly cameraChanged: boolean;
    readonly differingFiles?: number;
    readonly comparedFiles?: number;
  };
  readonly frames: readonly {
    readonly path: string | null;
    readonly shotTimeMs: number;
    readonly frameIndex: number | null;
    readonly beatLabel?: string;
    readonly width: number;
    readonly height: number;
    readonly anomalies: readonly { readonly code: string; readonly message: string }[];
  }[];
}

export async function writeRehearsalContactSheet(
  directory: string,
  meta: {
    readonly jobId: string;
    readonly setId: string;
    readonly goal: string;
    readonly projectId: string;
    readonly revision: number;
    readonly shotId: string;
    readonly mode: 'same-time' | 'independent-beats';
  },
  candidates: readonly ContactSheetCandidateInput[],
  owned: (file: string, identity: BigIntStats) => void,
): Promise<{ contactSheetPath: string; manifestPath: string }> {
  async function writeOwned(file: string, content: string) {
    const handle = await open(file, 'wx');
    try { await handle.writeFile(content); }
    finally {
      try { owned(file, await handle.stat({ bigint: true })); }
      finally { await handle.close(); }
    }
  }
  const manifestPath = path.join(directory, 'manifest.json');
  const contactSheetPath = path.join(directory, 'contact-sheet.html');
  const manifest = {
    ...meta,
    candidates: candidates.map(candidate => ({
      ...candidate,
      frames: candidate.frames.map(frame => ({
        ...frame,
        relativeFile: frame.path ? path.relative(directory, frame.path).replaceAll('\\', '/') : null,
      })),
    })),
  };
  await writeOwned(manifestPath, JSON.stringify(manifest, null, 2));

  const sections = candidates.map((candidate, idx) => {
    const diff = candidate.diffFromFirst;
    const unmatched = diff && diff.unmatchedFirst.length + diff.unmatchedCandidate.length;
    const diffBadge = candidate.error ? '<span class="meta">' + escapeHtml(candidate.error) + '</span>'
      : diff ? `<span class="meta">与首版相比，${diff.comparedFiles} 对画格中 ${diff.differingFiles} 对 PNG 文件不同${unmatched ? ' · 未配对 ' + unmatched : ''}</span>` : '';
    const cells = candidate.frames.map(frame => {
      const rel = frame.path ? path.relative(directory, frame.path).replaceAll('\\', '/') : '';
      const beat = frame.beatLabel ? ` · ${escapeHtml(frame.beatLabel)}` : '';
      const anomalyText = frame.anomalies.length
        ? `<div class="anomalies">${frame.anomalies.map(a => escapeHtml(`${a.code}: ${a.message}`)).join('<br>')}</div>`
        : '';
      return `<figure>${rel ? `<img src="${escapeHtml(rel)}" alt="${escapeHtml(candidate.label)} ${frame.shotTimeMs}ms">` : '<div class="missing">画格不可用</div>'}<figcaption>${frame.shotTimeMs} ms${beat}</figcaption>${anomalyText}</figure>`;
    }).join('');
    return `<section><h2>#${idx + 1} ${escapeHtml(candidate.label)}</h2>${diffBadge}<div class="row">${cells}</div></section>`;
  }).join('');

  const html = `<!doctype html><meta charset="utf-8"><title>排练对照 · ${escapeHtml(meta.goal)}</title>` +
    `<style>body{font:14px system-ui;background:#14161b;color:#eef;padding:18px;margin:0}h1{margin:0 0 8px}section{margin:18px 0;padding:12px;background:#1e222b;border-radius:8px}h2{margin:0 0 6px;font-size:16px}.meta{display:inline-block;margin-bottom:10px;color:#9fb4d9;font-size:12px}.row{display:flex;flex-wrap:wrap;gap:12px}figure{margin:0;width:280px}img{width:100%;display:block;border-radius:4px;background:#000}figcaption{margin-top:4px;font-size:12px;color:#cfd6e6}.anomalies{margin-top:4px;font-size:11px;color:#f5b971}.missing{height:158px;display:flex;align-items:center;justify-content:center;background:#2b2f3a;color:#f77}</style>` +
    `<h1>${escapeHtml(meta.goal)}</h1>${sections}`;

  await writeOwned(contactSheetPath, html);
  return { contactSheetPath, manifestPath };
}
