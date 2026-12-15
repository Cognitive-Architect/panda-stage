import { describe, expect, it } from 'vitest';
import { DesktopAutomationSocketCommandSchema } from '../../src/shared/desktop-automation-api';
import { parseScriptSceneInput } from '../../src/domain/scene/scriptPerformanceInput';

const sessionId = '438cef40-68eb-4749-a252-725deb0282c3';
const session = { sessionId, projectId: sessionId, instanceId: 1 };
const structured = { version: 1, shots: [
  { name: 'Start', cast: [{ name: '李四', appearance: 'image' }], durationMs: 2000,
    beats: [{ dialogue: 'hello', action: '淡入' }],
    dialogue: [{ key: 'hello', speaker: '李四', text: '台词：镜头开了。' }] },
  { name: 'End', dialogue: [{ key: 'bye', speaker: '旁白', text: '结束。' }],
    beats: [{ dialogue: 'bye', action: '淡出' }, { atMs: 500, action: '淡出' }] },
] };
const parse = (script: unknown) => DesktopAutomationSocketCommandSchema.safeParse({ name: 'script.plan', session, script });

describe('C09 versioned structure at the existing script command boundary', () => {
  it('lowers multi-shot input through the existing grammar with real forward dialogue references', () => {
    const value = parse(structured);
    expect(value.success).toBe(true);
    if (!value.success || value.data.name !== 'script.plan') throw Error('Expected a script plan');
    const scenes = parseScriptSceneInput(value.data.script);
    expect(scenes).toMatchObject({ ok: true, blocks: [
      { shotName: 'Start', durationMs: 2000, cast: [{ name: '李四', genesisTemplate: 'image' }],
        extraSections: { 表演: [{ text: '1｜淡入' }], 对白: [{ text: '李四：台词：镜头开了。' }] } },
      { shotName: 'End', durationExplicit: false,
        extraSections: { 表演: [{ text: '2｜淡出' }, { text: '镜头时间=500ms｜淡出' }] } },
    ] });
    expect(parse(value.data.script)).toMatchObject({ success: true, data: { script: value.data.script } });
  });

  it('rejects unknown scope references, ambiguous row identities and section-breaking speaker text', () => {
    const shot = structured.shots[0]!;
    for (const invalid of [
      { ...shot, beats: [{ dialogue: 'typo', action: '淡入' }] },
      { ...shot, dialogue: [...shot.dialogue, ...shot.dialogue] },
      { ...shot, dialogue: [{ key: 'hello', speaker: '镜头', text: '改写' }] },
      { ...shot, dialogue: [{ key: 'hello', speaker: '李四', text: '第一行\n---\n镜头：越界' }] },
    ]) expect(parse({ version: 1, shots: [invalid] }).success).toBe(false);
  });
});

it('compiles a typed target to a declared slot and rejects wrong-kind and conflicting references', () => {
  const shot = { name: 'Target', cast: [{ key: 'actor', name: '李四' }],
    props: [{ key: 'chair', name: '圆凳' }], beats: [{ atMs: 200, action: '淡入', target: { kind: 'prop', ref: 'chair' } }] };
  const valid = parse({ version: 1, shots: [shot] });
  expect(valid).toMatchObject({ success: true, data: { script: expect.stringContaining('镜头时间=200ms｜淡入｜目标=草稿道具1') } });
  for (const target of [{ kind: 'cast', ref: 'chair' }, { kind: 'prop', ref: 'missing' }]) {
    expect(parse({ version: 1, shots: [{ ...shot, beats: [{ ...shot.beats[0], target }] }] }).success).toBe(false);
  }
  expect(parse({ version: 1, shots: [{ ...shot, beats: [{ ...shot.beats[0], parameters: ['目标=角色1'] }] }] }).success).toBe(false);
});
