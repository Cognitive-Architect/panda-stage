import { editorialSequence } from '../../domain/selectors/editorialClock';
import { inspectPresentationCaptionLayout } from '../../domain/services/EditorialPresentationService';
import { resolveCompositionDialogues } from '../../domain/composition-playback';
import { execFile } from 'node:child_process';
import { statfs } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { PROJECT_HEIGHT, type Project } from '../../domain';
import type { ExportMediaAdvisory } from '../../domain/export-preparation';
import { genesisExportSummary } from '../../domain/services/GenesisCompletionService';
import { fitExportRectangle, type ExportRenderSettings } from '../../shared/export-output-profile';
import type { ProductionCheck } from '../../shared/export-production-check';
import { buildDialogueSubtitleCues, resolveActiveSubtitleCaptions } from '../../shared/preview/dialogue-subtitle';
import { DEFAULT_SUBTITLE_STYLE, estimateSubtitleLineWidth, layoutSubtitleStack, layoutSubtitleText,
  subtitleStyleOrDefault, subtitleY } from '../../shared/preview/subtitle-layout';
import { STAGE_CAPTION_SAFE_AREA as safeArea } from '../../shared/stage/layout';
import { queryWindowsInstalledFontFamilies } from './windows-volume';

type Note = ProductionCheck['notes'][number];
interface CheckInput {
  project: Project;
  shotIds: ReadonlySet<string>;
  startMs: number;
  endMs: number;
  render: ExportRenderSettings | { width: number; height: number; fps: number };
  imagesOnly: boolean;
  layerId?: string;
  advisory?: Iterable<ExportMediaAdvisory>;
  assets: number;
  audioAssets: number;
}

const generic = new Set(['serif', 'sans-serif', 'system-ui', 'monospace', 'cursive', 'fantasy']);

// Fixed command without project or renderer input. Keep the font inventory in Main.
const listFamilies = `[Console]::OutputEncoding=[Text.Encoding]::UTF8
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Drawing
$fonts=New-Object System.Drawing.Text.InstalledFontCollection
try {
  foreach($family in $fonts.Families) {
    $family.Name
    $family.GetName(1033)
    $family.GetName(2052)
    $family.Dispose()
  }
} finally { $fonts.Dispose() }`;
export async function installedFamilies(signal?: AbortSignal): Promise<Set<string> | undefined> {
  if (process.platform !== 'win32' || !process.env.SystemRoot) return;
  const fast = await queryWindowsInstalledFontFamilies(signal);
  if (fast) return fast;
  const exe = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = await promisify(execFile)(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', listFamilies], {
    timeout: 4000, windowsHide: true, signal,
  }).catch(() => undefined);
  const names = result?.stdout.split(/\r?\n/u).map(name => name.trim().toLowerCase()).filter(Boolean);
  return names?.length ? new Set(names) : undefined;
}

export async function outputSpace(target: string) {
  const volume = await statfs(path.dirname(target)).catch(() => undefined);
  if (volume) return volume.bavail * volume.bsize;
}

function storagePlan({ render, startMs, endMs, imagesOnly }: CheckInput, availableBytes?: number): ProductionCheck['space'] {
  if (!('format' in render) || render.format === 'gif') return { availableBytes, basis: 'unknown' };
  const explicit = 'videoBitrateKbps' in render ? render.videoBitrateKbps : undefined;
  // Variable quality has no declared bitrate. Give a scale estimate only,
  // never use it as a reservation or to reject a job.
  const weight = 'quality' in render && render.quality === 'high' ? 0.2 :
    'quality' in render && render.quality === 'compact' ? 0.06 : 0.1;
  const video = explicit ? explicit * 1000 : render.width * render.height * render.fps * weight;
  const estimatedBytes = Math.ceil((video + (imagesOnly ? 0 : 192000)) * (endMs - startMs) / 8000);
  return { availableBytes, estimatedBytes, basis: explicit ? 'target-bitrate' : 'approximation' };
}

function inspectCaptions(input: CheckInput, notes: Note[], families: Map<string, Pick<Note, 'location' | 'shotId' | 'dialogueId' | 'timeMs'>>) {
  const { project, startMs, endMs, render } = input;
  if (input.layerId) return 0;
  const presentation = inspectPresentationCaptionLayout(project, startMs, endMs);
  if (presentation) {
    for (const row of presentation.findings) {
      const source = { shotId: row.shotId, dialogueId: row.id, timeMs: row.timeMs, location: row.shotName + ' · ' + row.text.slice(0, 18) };
      const family = row.style.fontFamily.split(',')[0]!.trim().replace(/^['"]|['"]$/gu, '');
      if (family && !generic.has(family.toLowerCase()) && !families.has(family)) families.set(family, source);
      if (row.truncated) notes.push({ ...source, code: 'SUBTITLE_TRUNCATED', problem: '本版字幕可能显示不全。', nextStep: '定位后拆分对白或减小字号。' });
      if (row.overlap) notes.push({ ...source, code: 'SUBTITLE_OVERLAP', problem: '本版字幕可能相互遮挡。', nextStep: '定位后调字幕位置或出现时间。' });
    }
    return presentation.count;
  }
  if (editorialSequence(project)?.subtitleCues?.length === 0) return 0;

  const crop = 'fit' in render && render.fit === 'crop' ? fitExportRectangle(project.width, project.height,
    render.width, render.height, render.fit, render.cropPosition) : undefined;
  let count = 0, offset = 0;
  for (const shot of project.shots) {
    const prefix = offset;
    offset += shot.durationMs;
    if (!input.shotIds.has(shot.id)) continue;
    const captionShot = { ...shot, dialogues: resolveCompositionDialogues(project, shot) };
    const cues = buildDialogueSubtitleCues(captionShot.dialogues)
      .filter(c => prefix + c.startMs < endMs && prefix + c.endMs > startMs);
    count += cues.length;
    const reported = new Set<string>();
    const times = new Set(cues.map(c => Math.max(startMs - prefix, c.startMs)));
    for (const time of times) {
      const captions = resolveActiveSubtitleCaptions(project.subtitleStyles, cues, time, captionShot, project.characters);
      const positions = captions.length === 1 && captions[0]?.anchorY === undefined
        ? captions.map(c => ({ ...c, y: subtitleY(subtitleStyleOrDefault(c.style).position), height: safeArea.height, overcrowded: false }))
        : layoutSubtitleStack(captions, PROJECT_HEIGHT);
      for (const caption of positions) {
        const style = subtitleStyleOrDefault(caption.style);
        const layout = layoutSubtitleText(caption.text, style);
        const source = { shotId: shot.id, dialogueId: caption.id, timeMs: Math.round(time + prefix),
          location: shot.name + ' · ' + caption.text.slice(0, 18) };
        const add = (code: Note['code'], problem: string, nextStep: string) => {
          const key = caption.id + '/' + code;
          if (reported.has(key)) return;
          notes.push({ ...source, code, problem, nextStep });
          reported.add(key);
        };
        const family = (style.fontFamily ?? DEFAULT_SUBTITLE_STYLE.fontFamily).split(',')[0]!.trim().replace(/^['"]|['"]$/gu, '');
        if (family && !generic.has(family.toLowerCase()) && !families.has(family)) families.set(family, source);
        if (layout.truncated || layout.lineCount * layout.fontSize * 1.25 > caption.height - 2 * safeArea.verticalPadding) {
          add('SUBTITLE_TRUNCATED', '字幕可能显示不全。', '拆分对白或减小字号。');
        }
        if (caption.overcrowded) add('SUBTITLE_OVERLAP', '字幕可能相互遮挡。', '调整字幕位置或错开出现时间。');
        if (!crop) continue;
        const width = Math.min(layout.width, Math.max(...layout.lines.map(line => estimateSubtitleLineWidth(line, layout.fontSize))));
        const padding = style.align === 'left' ? 0 : style.align === 'right' ? layout.width - width : (layout.width - width) / 2;
        const x = crop.x + (safeArea.x + (safeArea.width - layout.width) / 2 + padding) * crop.scale;
        const height = layout.lineCount * layout.fontSize * 1.25;
        const y = crop.y + (caption.y + (caption.height - height) / 2) * crop.scale;
        if (x < 0 || x + width * crop.scale > render.width || y < 0 || y + height * crop.scale > render.height) {
          add('SUBTITLE_CROPPED', '当前取景可能裁掉字幕。', '改为完整适配或调整字幕和裁切位置。');
        }
      }
    }
  }
  return count;
}

export async function inspectProduction(input: CheckInput, available: Promise<number | undefined>,
  listFonts: () => Promise<Set<string> | undefined>): Promise<ProductionCheck> {
  const { project, shotIds, startMs, endMs, imagesOnly, layerId, render, assets, audioAssets } = input;
  const notes: Note[] = [];
  for (const { kind, location, shotId } of input.advisory ?? []) {
    if (kind === 'filter') notes.push({ code: 'FLA_FILTER', location, shotId,
      problem: '导入动画含兼容显示的滤镜。', nextStep: '预览该镜头，核对效果与源动画。' });
    else notes.push({ code: 'EMPTY_CHARACTER_PART', location, shotId,
      problem: '角色引用的动画部件在采样姿势中为空。', nextStep: '核对部件路径和姿势帧。' });
  }
  const families = new Map<string, Pick<Note, 'location' | 'shotId' | 'dialogueId' | 'timeMs'>>();
  const captions = inspectCaptions(input, notes, families);
  const fonts = families.size ? await listFonts() : undefined;
  if (families.size && !fonts) notes.push({ code: 'FONT_CHECK_UNAVAILABLE', location: '字幕',
    problem: '本机字体未能核实。', nextStep: '请预览字幕，核对字形。' });
  if (fonts) for (const [family, source] of families) {
    if (!fonts.has(family.toLowerCase())) notes.push({ ...source, code: 'FONT_FALLBACK',
      problem: '本机未找到首选字体“' + family + '”。', nextStep: '安装该字体，或在字幕样式中选择本机字体。' });
  }

  let offset = 0;
  const shots = project.shots.map(shot => {
    const prefix = offset;
    offset += shot.durationMs;
    const intersects = (item: { startMs: number; endMs: number }) =>
      prefix + item.endMs > startMs && prefix + item.startMs < endMs;
    return { ...shot, dialogues: shot.dialogues.filter(intersects), creativeIntents: shot.creativeIntents?.filter(intersects) };
  });
  const pending = genesisExportSummary({ ...project, shots }, shotIds, { layerId, imagesOnly, fps: render.fps });
  if (pending.roles + pending.visual + pending.faces) notes.push({ code: 'PLACEHOLDER', location: '角色与画面',
    problem: '含 ' + (pending.roles + pending.visual) + ' 个占位和 ' + pending.faces + ' 组内置表情或口型。',
    nextStep: '可在素材库完善素材，或按当前外观交付。' });
  if (pending.preparedVoices + pending.audio) notes.push({ code: 'VOICE_NOT_PLACED', location: '声音',
    problem: pending.preparedVoices + ' 条配音未排轴，' + pending.audio + ' 条声音待绑定。',
    nextStep: '核对声音是否需要进入时间轴。' });
  if (pending.actions) notes.push({ code: 'ACTION_PENDING', location: '角色动作',
    problem: pending.actions + ' 条动作尚未绑定。', nextStep: '在素材库绑定动作后再检查。' });
  const space = storagePlan(input, await available);
  if (space.availableBytes === undefined) notes.push({ code: 'DISK_UNKNOWN', location: '输出位置',
    problem: '无法估算可用空间。', nextStep: '请核对输出盘的剩余空间。' });
  else if (space.estimatedBytes !== undefined && space.availableBytes < space.estimatedBytes) {
    notes.push({ code: 'DISK_LOW', location: '输出位置', problem: '预计成片可能放不下。',
      nextStep: '请改选空间更大的磁盘或降低输出规格。' });
  }
  return { shots: shotIds.size, assets, audioAssets, captions,
    fonts: !families.size ? 'not-needed' : fonts ? 'checked' : 'unavailable', space, notes };
}
