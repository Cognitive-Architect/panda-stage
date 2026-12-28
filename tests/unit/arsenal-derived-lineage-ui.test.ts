// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { buildProject, IDS } from './domain/testProject';
import { recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { ProjectSchema } from '../../src/domain/models/project';
import { PartSourceEvidenceDetails } from '../../src/renderer/features/assets/PartSourceEvidenceDetails';

it('keeps derived lineage collapsed until requested and labels old unpinned bytes and directory references', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const seed = buildProject();
  const project = ProjectSchema.parse({ ...seed, assets: seed.assets.map(asset => ({ ...asset, sha256: 'a'.repeat(64),
    ...(asset.id === IDS.assetChar || asset.id === IDS.assetChar2 ? { derivedSource: { origin: 'skin-recolor', originalFormat: 'png', sourceAssetId: IDS.assetBg } } : {}) })) });
  const reader = vi.fn(async (input: unknown) => { void input; return { ok: true }; });
  vi.stubGlobal('pandaStage', { assets: { readCanvasImage: reader } });
  const el = document.body.appendChild(document.createElement('div'));
  const root = createRoot(el);
  try {
    await act(async () => root.render(createElement(PartSourceEvidenceDetails, { project, projectRoot: '/test', source: { kind: 'image', assetId: IDS.assetChar } })));
    const outer = el.querySelector<HTMLDetailsElement>('details')!;
    await act(async () => { outer.open = true; outer.dispatchEvent(new Event('toggle')); });
    const detail = [...el.querySelectorAll('details')].find(node => node.querySelector('summary')?.textContent === '追查派生版本与引用')!;
    expect(detail).toBeDefined();
    expect(detail.textContent).not.toContain('旧上游字节版本未留档');
    await act(async () => { detail.open = true; detail.dispatchEvent(new Event('toggle')); });
    expect(detail.textContent).toContain('旧上游字节版本未留档');
    expect(detail.textContent).toContain('不能据此确认旧原件字节');
    expect(detail.textContent).toContain('同一上游 ID 的其他版本');
    expect(detail.textContent).toContain('熊猫2');
    expect(reader).toHaveBeenCalled();
    expect(reader.mock.calls.every(([input]) => (input as { assetId: string }).assetId === IDS.assetChar)).toBe(true);
  } finally { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); }
});


it('labels a missing selected image as unverified even when its catalog has an allowed declaration', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const seed = buildProject();
  let project = ProjectSchema.parse({ ...seed, assets: seed.assets.map(asset => ({ ...asset, sha256: 'a'.repeat(64),
    ...(asset.id === IDS.assetChar ? { derivedSource: { origin: 'skin-recolor', originalFormat: 'png', sourceAssetId: IDS.assetBg } } : {}) })) });
  project = recordPartSourceEvidence(project, IDS.assetChar, 'a'.repeat(64), { use: 'project-use', decision: 'allowed', basis: '旧记录' });
  vi.stubGlobal('pandaStage', { assets: { readCanvasImage: async () => ({ ok: false }) } });
  const el = document.body.appendChild(document.createElement('div'));
  const root = createRoot(el);
  try {
    await act(async () => root.render(createElement(PartSourceEvidenceDetails, { project, projectRoot: '/test', source: { kind: 'image', assetId: IDS.assetChar } })));
    const outer = el.querySelector<HTMLDetailsElement>('details')!;
    await act(async () => { outer.open = true; outer.dispatchEvent(new Event('toggle')); });
    const detail = [...el.querySelectorAll('details')].find(node => node.querySelector('summary')?.textContent === '追查派生版本与引用')!;
    await act(async () => { detail.open = true; detail.dispatchEvent(new Event('toggle')); });
    expect(outer.querySelector('summary')?.textContent).toContain('未知');
    expect(detail.textContent).toContain('当前选中图片文件尚未核对通过');
    expect(detail.textContent).toContain('当前文件未核对通过，仅目录历史');
    expect(detail.textContent).not.toContain('当前文件已核对');
    await act(async () => { outer.open = false; outer.dispatchEvent(new Event('toggle')); });
    await act(async () => { outer.open = true; outer.dispatchEvent(new Event('toggle')); });
    const reopened = [...el.querySelectorAll('details')].find(node => node.querySelector('summary')?.textContent === '追查派生版本与引用')!;
    expect(reopened.textContent).not.toContain('旧记录');
  } finally { await act(async () => root.unmount()); el.remove(); vi.unstubAllGlobals(); }
});

it('shows exact recolor crop and recorded source version without claiming current parent bytes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const seed=buildProject();
  const project=ProjectSchema.parse({...seed,assets:seed.assets.map(asset=>({...asset,sha256:'a'.repeat(64),
    ...(asset.id === IDS.assetChar ? {derivedSource:{ origin:'skin-recolor',originalFormat:'png',sourceAssetId:IDS.assetBg,
      skinRecolor:{sourceSha256:'a'.repeat(64),crop:{x:0,y:0,width:1,height:1},sourceColor:'#112233',targetColor:'#445566',tolerance:3}}}: {})}))});
  const reader=vi.fn(async()=>({ok:true}));
  vi.stubGlobal('pandaStage',{assets:{readCanvasImage:reader}});
  const el=document.body.appendChild(document.createElement('div'));const root=createRoot(el);
  try {
    await act(async()=>root.render(createElement(PartSourceEvidenceDetails,{project,projectRoot:'/test',source:{kind:'image',assetId:IDS.assetChar}})));
    const outer=el.querySelector<HTMLDetailsElement>('details')!;
    await act(async()=>{outer.open=true;outer.dispatchEvent(new Event('toggle'));});
    const detail=[...el.querySelectorAll('details')].find(node=>node.querySelector('summary')?.textContent==='追查派生版本与引用')!;
    await act(async()=>{detail.open=true;detail.dispatchEvent(new Event('toggle'));});
    expect(detail.textContent).toContain('#112233 → #445566');
    expect(detail.textContent).toContain('记录的上游摘要与当前目录一致');
    expect(detail.textContent).toContain('不能据此确认旧原件字节');
  }finally{await act(async()=>root.unmount());el.remove();vi.unstubAllGlobals();}
});
