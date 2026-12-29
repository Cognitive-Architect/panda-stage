// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CastingAuditionControls, type CastingAuditionReceipt } from '../../src/renderer/shell/CastingAuditionControls';
import { adaptiveCharacterOf, buildBoneFixture } from '../helpers/boneTreeFixtures';
import { compareCastFit, rankAuditions } from '../../src/domain/scene/castingPreference';

it('keeps story continuity first and uses the measured action gaps when the director changes priorities', () => {
  const rows = [
    { name: '破衫 赤脚', evidence: [{ status: 'missing' as const }] },
    { name: '长衫', evidence: [{ status: 'supported' as const }] },
    { name: '破衫 赤脚', unavailable: '源已失效' },
  ];
  const rank = (mode: Parameters<typeof rankAuditions>[1]) => rankAuditions(rows, mode, '破衫 赤脚', 1);
  expect(rank('effect').map(r => r.row)).toEqual([rows[1], rows[0], rows[2]]);
  expect(rank('appearance')[0]?.row).toBe(rows[0]);
  expect(rank('performance')[0]?.row).toBe(rows[1]);
  expect(rank('effort')[0]?.row).toBe(rows[0]);
  const [a, b] = rank('appearance');
  expect(compareCastFit({ ...a!.fit, continuityConflicts: 1 }, b!.fit, 'appearance')).toBeGreaterThan(0);
  expect(rows[0]!.name).toBe('破衫 赤脚');
});

it('shows only the receipt bound to the submitted audition, including after a changed action, target, revision or failed retry', async () => {
  const { project, shotId, characterId, partIds } = buildBoneFixture(3);
  const actor = adaptiveCharacterOf(project, characterId);
  const actionA = crypto.randomUUID(), actionB = crypto.randomUUID(), mark = crypto.randomUUID();
  const characters = [{ ...actor, actions: [actionA, actionB].map((id, index) => ({
    id, name: '演法 ' + index, kind: 'layered' as const, tracks: [{ partId: partIds[0]!, property: 'transform.offsetX' as const,
      keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' as const }] }],
  })) }];
  const original = project.shots.find(item => item.id === shotId)!;
  const prop = original.layers.find(row => row.source.kind === 'asset')!;
  const shot = { ...original, layers: original.layers.map(row => row.id !== prop.id ? row : {
    ...row, contactMarks: [{ id: mark, name: '桌面', kind: 'grip' as const, start: { x: 0, y: 0 } }],
  }) };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  let receipt: CastingAuditionReceipt | undefined;
  let revision = 1;
  const submit = vi.fn<(input: CastingAuditionReceipt['input'], requestId: string) => void>();
  const render = () => act(async () => root.render(createElement(CastingAuditionControls,
    { shot, characters, revision, disabled: false, submit, receipt })));
  const choose = (label: string, next: string) => act(async () => {
    const select = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!.querySelector('select')!;
    if (select.multiple) {
      for (const option of select.options) option.selected = option.value === next;
    } else select.value = next;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const attempt = () => act(async () => {
    const button = [...host.querySelectorAll('button')].find(item => item.textContent === '排入原场试镜')!;
    expect(button.disabled).toBe(false);
    button.click();
  });
  try {
    await render();
    await choose('从本工程选择候选', characterId);
    await choose('拍桌动作', actionA);
    await attempt();
    const [input, requestId] = submit.mock.calls[0]!;
    receipt = { requestId, revision, input, context: {}, audition: [{ name: actor.name, characterId,
      evidence: [{ kind: 'table-slam', timeMs: input.requiredBeats[0]!.contactMs, status: 'supported', reason: '正式回执 A', layout: undefined }],
    }] };
    await render();
    expect(host.textContent).toContain('此场接触已验证');
    await choose('拍桌动作', actionB);
    expect(host.textContent).toContain('当前试镜配置：未试');
    expect(host.textContent).not.toContain('正式回执 A');
    await choose('拍桌动作', actionA);
    await choose('场景位置', prop.id + ':' + mark);
    expect(host.textContent).not.toContain('正式回执 A');
    await choose('场景位置', '');
    expect(host.textContent).toContain('正式回执 A');
    revision++;
    await render();
    expect(host.textContent).not.toContain('正式回执 A');
    revision--;
    await render();
    await attempt();
    expect(submit.mock.calls[1]![1]).not.toBe(requestId);
    // Failed retry sends no successful receipt.
    expect(host.textContent).toContain('上次结果仅作历史');
    expect(host.textContent).not.toContain('正式回执 A');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
