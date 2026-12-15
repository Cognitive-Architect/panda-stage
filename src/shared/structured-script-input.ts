import { z } from 'zod';
import { SHOT_MIN_DURATION_MS } from '../domain/constants';

// This adapter intentionally accepts the subset that can round-trip through
// Genesis's existing source format, including its stable script update path.
const scriptText = z.string().trim().min(1).max(32_000);
const line = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\r\n\u2028\u2029]+$/u);
const roleName = line(100).refine(value =>
  !/[、,，；;:@：()[\]（）【】]/u.test(value) &&
  !/^(?:镜头|背景|出场|站位|时长|道具|模板|对白|表演|无|空|没有|none|empty|-)$/iu.test(value),
'Name is reserved or contains a Genesis field separator.');
const itemName = line(160).refine(value =>
  !/[、,，；;()[\]（）【】]/u.test(value) && !/^(?:无|空|没有|none|empty|-)$/iu.test(value));
const key = z.string().regex(/^[a-zA-Z][\w-]{0,63}$/u);
const ms = z.number().int().min(0).max(86_400_000);
const actionToken = line(160).refine(value => !/[|｜]/u.test(value));
const beat = z.strictObject({
  dialogue: key.optional(),
  atMs: ms.optional(),
  action: actionToken.refine(value => !/[:：]/u.test(value)),
  parameters: z.array(actionToken).max(12).optional(),
}).refine(value => (value.dialogue === undefined) !== (value.atMs === undefined),
'Specify exactly one dialogue reference or atMs.');
const structuredScript = z.strictObject({
  version: z.literal(1),
  shots: z.array(z.strictObject({
    name: line(100),
    durationMs: ms.min(SHOT_MIN_DURATION_MS).optional(),
    background: line(160).optional(),
    template: line(160).optional(),
    cast: z.array(z.strictObject({ name: roleName, appearance: z.enum(['rig', 'image']).optional() })).max(32).optional(),
    props: z.array(itemName).max(32).optional(),
    dialogue: z.array(z.strictObject({ key, speaker: roleName, text: line(4000) })).max(128).optional(),
    beats: z.array(beat).max(128).optional(),
  })).min(1).max(64),
}).transform(({ shots }, ctx) => {
  let ordinal = 0;
  let invalid = false;
  const result = shots.map((shot, i) => {
    const rows: string[] = [`镜头：${shot.name}`];
    if (shot.durationMs !== undefined) rows.push(`时长：${shot.durationMs}ms`);
    if (shot.background) rows.push(`背景：${shot.background}`);
    if (shot.template) rows.push(`模板：${shot.template}`);
    if (shot.cast?.length) rows.push(`出场：${shot.cast.map(c => c.name + (c.appearance === 'image' ? '[整图]' : '')).join('、')}`);
    if (shot.props?.length) rows.push(`道具：${shot.props.join('、')}`);
    const ordinals = new Map<string, number>();
    if (shot.dialogue?.length) rows.push('对白：');
    for (const [j, entry] of (shot.dialogue ?? []).entries()) {
      if (ordinals.has(entry.key)) {
        ctx.addIssue({ code: 'custom', path: ['shots', i, 'dialogue', j, 'key'], message: 'Duplicate dialogue key in Shot.' });
        invalid = true;
      }
      ordinals.set(entry.key, ++ordinal);
      rows.push(`${entry.speaker}：${entry.text}`);
    }
    if (shot.beats?.length) rows.push('表演：');
    for (const [j, entry] of (shot.beats ?? []).entries()) {
      const anchor = entry.dialogue === undefined ? `镜头时间=${entry.atMs}ms` : ordinals.get(entry.dialogue);
      if (anchor === undefined) {
        ctx.addIssue({ code: 'custom', path: ['shots', i, 'beats', j, 'dialogue'], message: 'Unknown dialogue key in this Shot.' });
        invalid = true;
        continue;
      }
      rows.push([anchor, entry.action, ...(entry.parameters ?? [])].join('｜'));
    }
    return rows.join('\n');
  }).join('\n---\n');
  if (result.length > 32_000) {
    ctx.addIssue({ code: 'custom', path: ['shots'], message: 'Compiled script exceeds the existing 32,000-character limit.' });
    invalid = true;
  }
  return invalid ? z.NEVER : result;
});

export const DesktopScriptInputSchema = z.union([scriptText, structuredScript]);
