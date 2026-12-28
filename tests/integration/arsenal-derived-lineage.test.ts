import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain/models/project';
import { recordPartSourceEvidence, traceImageDerivation } from '../../src/domain/services/PartSourceEvidenceService';
import { AssetCanvasImageService } from '../../src/main/services/AssetCanvasImageService';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { readDesktopPartSource } from '../../src/renderer/shell/desktopAutomationPartSource';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from '../unit/domain/testProject';

const pngA = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const pngB = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

it('traces recorded image derivation and same-parent branches via the guarded native source reader without treating old bytes as verified', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'arsenal-lineage-'));
  await mkdir(path.join(root, 'assets'));
  const seed = buildProject();
  const assets = seed.assets.map(item => ({ ...item, width: 1, height: 1, relativePath: `assets/${item.id}.png`,
    sha256: sha(item.id === IDS.assetBg ? pngA : pngB),
    ...(item.id === IDS.assetChar ? { derivedSource: { origin: 'expression-tone', originalFormat: 'png', sourceAssetId: IDS.assetBg,
      expressionTone: { sourceSha256: sha(pngA), color: '#123456' } } } : item.id === IDS.assetChar2 ?
      { derivedSource: { origin: 'skin-recolor', sourceAssetId: IDS.assetBg, originalFormat: 'png' } } : {}) }));
  // The records are exactly the schema persisted by the existing import and recolor services.
  let project = ProjectSchema.parse({ ...seed, assets });
  project = recordPartSourceEvidence(project, IDS.assetBg, sha(pngA), { use: 'project-use', decision: 'allowed', basis: '原画核对记录' });
  const before = JSON.stringify(project);
  try {
    for (const asset of project.assets) await writeFile(path.join(root, asset.relativePath), asset.id === IDS.assetBg ? pngA : pngB);
    editorProjectStore.open(root, project);
    const sessionId = randomUUID();
    const reader = new AssetCanvasImageService({ getCurrentProjectSnapshot: () => editorProjectStore.getSnapshot() });
    const request = DesktopAutomationRendererRequestSchema.parse({ appVersion: 'test', requestId: randomUUID(), deadlineMs: Date.now() + 5000, sessionId,
      command: { name: 'resource.part-source', session: { sessionId, projectId: project.id, instanceId: editorProjectStore.getProjectInstanceId() },
        expectedRevision: editorProjectStore.getSnapshot()!.revision, use: 'project-use', includeLineage: true, target: { kind: 'asset', assetId: IDS.assetChar } } });
    if (request.command.name !== 'resource.part-source') throw Error('wrong command');
    const result = await readDesktopPartSource(request, request.command, { readCanvasImage: input => reader.read(input) });
    expect(result).toMatchObject({ ok: true, data: { fileVerified: true, lineage: {
      chain: [{ assetId: IDS.assetChar, parentLink: 'recorded-version-matches', references: expect.any(Array) },
        { assetId: IDS.assetBg, version: sha(pngA), directShotReferences: expect.any(Array), catalogDecision: 'allowed', catalogEvidence: { basis: '原画核对记录' } }],
      siblingVersions: [{ assetId: IDS.assetChar2, derivedSource: { origin: 'skin-recolor' } }], terminal: 'no-further-recorded-parent' } } });
    expect(traceImageDerivation(project, IDS.assetChar, 'project-use').chain[0]!.references.length).toBeGreaterThan(0);
    const changed = ProjectSchema.parse({ ...project, assets: project.assets.map(asset => asset.id === IDS.assetBg ? { ...asset, sha256: sha(pngB) } : asset) });
    expect(traceImageDerivation(changed, IDS.assetChar, 'project-use')).toMatchObject({ chain: [{ parentLink: 'recorded-version-changed' }], terminal: 'recorded-parent-version-changed' });
    expect(traceImageDerivation(project, IDS.assetChar2, 'project-use').chain[0]!.parentLink).toBe('historical-version-unknown');
    expect(JSON.stringify(project)).toBe(before);
    expect(editorProjectStore.getSnapshot()?.dirty).toBe(false);
  } finally { editorProjectStore.clear(); await rm(root, { recursive: true, force: true }); }
});
