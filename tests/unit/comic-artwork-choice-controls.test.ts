// @vitest-environment happy-dom
import { randomUUID } from 'node:crypto';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ProjectSchema, type Project, evaluateShotAtTime } from '../../src/domain';
import { recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { planShotArtworkReturn } from '../../src/domain/services/ShotArtworkReturnService';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';
import { ComicArtworkChoiceControls } from '../../src/renderer/shell/ComicArtworkChoiceControls';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { buildProject, IDS } from './domain/testProject';

function fixture() {
  const base = buildProject(), dialogueId = randomUUID(), audio = randomUUID(), voice = randomUUID(), effect = randomUUID(), quiet = randomUUID();
  let project = ProjectSchema.parse({ ...base,
    assets: [...base.assets.map(row => row.kind === 'image' && row.id === IDS.assetChar ? { ...row, sha256: 'a'.repeat(64) } :
      row.kind === 'image' && row.id === IDS.assetChar2 ? { ...row, sha256: 'b'.repeat(64) } : row),
      { id: audio, kind: 'audio', name: '原声', relativePath: 'assets/speech.wav', mimeType: 'audio/wav', durationMs: 1000 }],
    shots: base.shots.map(shot => ({ ...shot, layers: shot.layers.map(row => row.id === IDS.layerAsset ? {
      ...row, source: { kind: 'asset', assetId: IDS.assetChar },
    } : row), dialogues: [{ id: dialogueId, text: '这顿我请', startMs: 500, endMs: 1000,
      speakerLayerId: IDS.layerChar, characterId: IDS.character, voiceProfileId: IDS.voiceProfile, subtitleStyleId: IDS.subtitle, audioClipId: voice }],
    audioClips: [{ id: voice, assetId: audio, name: '原声', role: 'dialogue', startMs: 500, endMs: 1000, offsetMs: 0, volume: 1 },
      { id: effect, assetId: audio, name: '掌声大音量', role: 'sfx', startMs: 600, endMs: 700, offsetMs: 0, volume: 1.5 },
      { id: quiet, assetId: audio, name: '小音效', role: 'sfx', startMs: 700, endMs: 800, offsetMs: 0, volume: .3 }],
    })) });
  for (const [id, digest] of [[IDS.assetChar, 'a'], [IDS.assetChar2, 'b']] as const) {
    project = recordPartSourceEvidence(project, id, digest.repeat(64), { use: 'project-use', decision: 'allowed', basis: '作者授权本工程使用' });
  }
  const cue = { dialogueId, token: '我请', offsetFrames: 2, durationFrames: 4 };
  const input = { originalAssetId: IDS.assetChar, replacementAssetId: IDS.assetChar2, targets: [{ layerId: IDS.layerAsset }],
    comicChoice: { purpose: '反差揭晓', cue } };
  return { project, input, cue, voice, effect, quiet };
}

it('requires current exact image permission, rejects locked/duplicate-trigger variants and only changes the selected native layer', () => {
  const { project, input } = fixture();
  const next = planShotArtworkReturn(project, input, IDS.shot).project;
  expect(next.shots[0]!.layers.find(row => row.id === IDS.layerAsset)?.source).toEqual({ kind: 'asset', assetId: IDS.assetChar2 });
  expect(next.characters).toEqual(project.characters);
  expect(next.shots[0]!.timelineEvents).toEqual(project.shots[0]!.timelineEvents);
  expect(next.shots[0]!.audioClips).toEqual(project.shots[0]!.audioClips);
  expect(() => planShotArtworkReturn({ ...project, partSourceEvidence: [] }, input, IDS.shot)).toThrow(/使用许可/u);
  const restricted = recordPartSourceEvidence(project, IDS.assetChar2, 'b'.repeat(64), { use: 'project-use', decision: 'restricted', basis: '许可撤销' });
  expect(() => planShotArtworkReturn(restricted, input, IDS.shot)).toThrow(/使用许可/u);
  expect(() => planShotArtworkReturn(project, { ...input, comicChoice: { ...input.comicChoice, cue: { ...input.comicChoice.cue, token: '错误' } } }, IDS.shot)).toThrow(/触发字/u);
  expect(() => planShotArtworkReturn(project, { ...input, targets: [{ layerId: IDS.layerBg }] }, IDS.shot)).toThrow(/原画图层/u);
});

it('previews original, authorized replacement, precise no-gag and selected quiet versions via actual native commands, then adopts/undoes just the selected edit', async () => {
  const { project, cue, voice, effect, quiet } = fixture(), host = document.createElement('div');
  document.body.append(host); const root = createRoot(host), seen: Project[] = [];
  editor.open('comic-artwork.pandastage', project);
  const before = editor.getSnapshot()!, sessionId = randomUUID(), session = { sessionId, projectId: project.id, instanceId: editor.getProjectInstanceId()! };
  let task: Promise<void> | undefined;
  const run: Parameters<Parameters<Parameters<typeof ComicArtworkChoiceControls>[0]['dispatch']>[0]>[0] = async action => {
    const result = executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({ sessionId, requestId: randomUUID(), appVersion: 'test',
      deadlineMs: Date.now() + 5000, command: { name: 'rehearsal', session, action } }), candidate => { seen.push(candidate); return true; });
    if (!result.ok) throw Error(result.message);
    return result.data;
  };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(() => root.render(createElement(ComicArtworkChoiceControls, { project, shot: before.project.shots[0]!, revision: before.revision,
      blocked: false, dispatch: work => { task = work(run); }, release: async setId => { await run({ kind: 'release', setId }); } })));
    const label = (name: string) => [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(name))!;
    const select = (name: string, value: string) => { const node = label(name).querySelector('select')!;
      act(() => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); }); };
    const value = (name: string, text: string) => { const node = label(name).querySelector('input')!;
      act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, text); node.dispatchEvent(new Event('input', { bubbles: true })); }); };
    select('原梗独立图层', IDS.layerAsset); select('替代图', IDS.assetChar2); value('梗的作用', '反差揭晓');
    select('触发对白', cue.dialogueId); value('唯一触发字', cue.token); value('对白首帧偏移', '2'); value('无梗持续帧数', '4');
    expect(label('独立静音对照').textContent).not.toContain('原声');
    select('独立静音对照', effect);
    const button = [...host.querySelectorAll('button')].find(row => row.textContent === '建立换梗对照')!;
    expect(button.disabled).toBe(false); await act(async () => { button.click(); await task; });
    const audition = async (prefix: string) => {
      const row = [...host.querySelectorAll('span')].find(node => node.textContent?.startsWith(prefix))!.parentElement!;
      await act(async () => { [...row.querySelectorAll('button')].find(node => node.textContent === '原速带声回看')!.click(); await task; });
      return row;
    };
    await audition('A ·'); await audition('B ·'); const hidden = await audition('C ·'); await audition('D ·');
    expect(seen).toHaveLength(4);
    expect(seen[0]!.shots).toEqual(project.shots);
    expect(seen[1]!.shots[0]!.layers.find(row => row.id === IDS.layerAsset)?.source).toEqual({ kind: 'asset', assetId: IDS.assetChar2 });
    expect(seen[1]!.shots[0]!.timelineEvents).toEqual(project.shots[0]!.timelineEvents);
    const visibility = (at: number) => evaluateShotAtTime(seen[2]!.shots[0]!, at, seen[2]!).layers.find(row => row.id === IDS.layerAsset)?.visible;
    expect([visibility(582), visibility(583), visibility(750)]).toEqual([true, false, true]);
    expect([effect, voice, quiet].map(id => !!seen[3]!.shots[0]!.audioClips.find(row => row.id === id)?.muted)).toEqual([true, false, false]);
    for (const version of seen) { expect(version.shots[0]!.dialogues).toEqual(project.shots[0]!.dialogues); expect(version.characters).toEqual(project.characters); }
    expect(editor.getSnapshot()).toBe(before);
    await act(async () => { [...hidden.querySelectorAll('button')].find(node => node.textContent === '仅采纳此版')!.click(); await task; });
    expect(editor.getSnapshot()!.project.shots[0]).toEqual(seen[2]!.shots[0]);
    expect(editor.undo()).toBe(true); expect(editor.getSnapshot()!.project.shots).toEqual(project.shots);
  } finally { act(() => root.unmount()); editor.clear(); host.remove(); vi.unstubAllGlobals(); }
});
