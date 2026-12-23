import { useState } from 'react';
import { z } from 'zod';
import { MuseAdaptationSchema, MuseExcerptSchema, type MuseAdaptation } from '../../../domain/models/museAdaptation';
import { selectMuseSourceForNewScript } from '../../../domain/scene/museAdaptation';
import { parseScriptPerformanceInput } from '../../../domain/scene/scriptPerformanceInput';
import type { Project } from '../../../domain';
import { Button } from '../../ui';

const archiveSelectionSchema = z.object({
  workId: z.uuid(), title: z.string().min(1).max(120), version: z.string().min(1).max(120),
  readThrough: MuseExcerptSchema.shape.at, excerpts: z.array(MuseExcerptSchema).min(1).max(24),
  citations: z.array(z.unknown()).max(24).optional(),
});
type ArchiveSelection = z.infer<typeof archiveSelectionSchema>;
type Link = MuseAdaptation['links'][number];

export function MuseAdaptationDraftControl({ project, script, current, stale, disabled, change }: {
  project: Project; script: string; current?: MuseAdaptation; stale: boolean; disabled: boolean;
  change: (value?: MuseAdaptation) => void;
}) {
  const sources = project.genesisScriptSources?.filter(row => row.adaptation) ?? [];
  const [sourceId, setSourceId] = useState('');
  const [archiveText, setArchiveText] = useState('');
  const [archive, setArchive] = useState<ArchiveSelection>();
  const [keys, setKeys] = useState<string[]>([]);
  const [links, setLinks] = useState<Link[]>([]);
  const [mode, setMode] = useState<MuseAdaptation['mode']>('compressed');
  const [block, setBlock] = useState('');
  const [dialogue, setDialogue] = useState('');
  const [action, setAction] = useState<Link['action']>('keep');
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [linkScript, setLinkScript] = useState(script);
  const selected = sourceId === 'archive' ? archive : sources.find(row => row.id === sourceId)?.adaptation;
  const parsed = parseScriptPerformanceInput(script, project.characters);
  const blockEntry = parsed.blocks.find(row => row.scene.index === Number(block));
  const linkedKeys = [...new Set(links.flatMap(row => row.sourceKeys))];
  const validDraft = linkScript === script;
  const resetLinks = () => { setKeys([]); setLinks([]); setLinkScript(script); setBlock(''); setDialogue(''); setError(''); };
  function attach() {
    if (!selected || !validDraft || disabled || !linkedKeys.length) return;
    try {
      const value = sourceId === 'archive' ? MuseAdaptationSchema.parse({ workId: selected.workId, title: selected.title,
        version: selected.version, readThrough: selected.readThrough, excerpts: selected.excerpts.filter(row => linkedKeys.includes(row.key)),
        mode, links, claims: [], clues: [] }) :
        selectMuseSourceForNewScript(project, { kind: 'script-source-selection', sourceId, excerptKeys: linkedKeys, mode, links });
      change(value); setError('');
    } catch (failure) { setError(failure instanceof Error ? failure.message : '原著证据不完整。'); }
  }
  return <details><summary>选择原著依据并绑定当前剧本</summary>
    <p>已读证据可以支持新分集，但不继承旧镜头或台词编号。请手工选择保留、改编、删去及其理由。</p>
    {current && <p>{stale ? '剧本已改，旧绑定不能继续确认。请重新建立本草稿的绑定或明确移除。' :
      `当前草稿绑定 ${current.title} · ${current.version}，${current.links.length} 项`}
      <Button variant="secondary" disabled={disabled} onClick={() => change(undefined)}>移除本草稿原著绑定</Button></p>}
    <label>原著来源<select value={sourceId} disabled={disabled} onChange={event => {
      setSourceId(event.target.value); resetLinks(); setArchive(undefined); setArchiveText('');
    }}>
      <option value="">选择已保存来源</option>
      {sources.map(row => <option key={row.id} value={row.id}>{row.adaptation!.title} · {row.adaptation!.version} · {row.name}</option>)}
      <option value="archive">粘贴长篇目录已选摘录</option>
    </select></label>
    {sourceId === 'archive' && <>
      <label>所选原著依据 JSON<textarea value={archiveText} maxLength={75000} disabled={disabled}
        onChange={event => { setArchiveText(event.target.value); setArchive(undefined); resetLinks(); }} /></label>
      <Button variant="secondary" disabled={disabled || !archiveText.trim()} onClick={() => {
        try { setArchive(archiveSelectionSchema.parse(JSON.parse(archiveText))); resetLinks(); }
        catch { setError('请选择实际获准的原文摘录，再粘贴所选目录结果。仅引用不冒充原文。'); }
      }}>读取所选摘录</Button>
      {archive?.citations?.length ? <p>{archive.citations.length} 条仅获准引用不作为原文进入剧本。</p> : null}
    </>}
    {selected && <>
      <p>{selected.title} · {selected.version} · 已读至 {selected.readThrough.chapter} / {selected.readThrough.end}，后文未知。</p>
      <label>改编方式<select value={mode} disabled={disabled} onChange={event => setMode(event.target.value as MuseAdaptation['mode'])}>
        <option value="faithful">忠实复拍</option><option value="compressed">压缩改编</option><option value="free">自由改编</option>
      </select></label>
      {selected.excerpts.map(row => <label key={row.key}><input type="checkbox" checked={keys.includes(row.key)} disabled={disabled}
        onChange={event => setKeys(old => event.target.checked ? [...old, row.key] : old.filter(key => key !== row.key))} />
        {row.at.chapter} · {row.at.start}–{row.at.end} · {row.text}</label>)}
      <label>绑定镜头<select value={block} disabled={disabled} onChange={event => { setBlock(event.target.value); setDialogue(''); }}>
        <option value="">选择当前剧本镜头</option>{parsed.blocks.map(row => <option key={row.scene.index} value={row.scene.index}>{row.scene.index} · {row.scene.shotName}</option>)}
      </select></label>
      <label>处理方式<select value={action} disabled={disabled} onChange={event => { setAction(event.target.value as Link['action']); setDialogue(''); }}>
        <option value="keep">保留</option><option value="adapt">改编</option><option value="omit">删去动作或内容（镜头级）</option>
      </select></label>
      <label>绑定台词<select value={dialogue} disabled={disabled || action === 'omit'} onChange={event => setDialogue(event.target.value)}>
        <option value="">镜头级依据</option>{blockEntry?.dialogues.map(row => <option key={row.ordinal} value={row.ordinal}>{row.ordinal} · {row.speakerName}：{row.text}</option>)}
      </select></label>
      <label>理由<input value={reason} maxLength={500} disabled={disabled} onChange={event => setReason(event.target.value)} /></label>
      {!validDraft && <p>剧本顺序已变化。<Button variant="secondary" disabled={disabled} onClick={resetLinks}>清除旧草案绑定并重选</Button></p>}
      <Button variant="secondary" disabled={disabled || !validDraft || !keys.length || keys.length > 8 || !blockEntry || !reason.trim() || links.length >= 40}
        onClick={() => { setLinks(old => [...old, { block: Number(block), ...(dialogue && action !== 'omit' ? { dialogueOrdinal: Number(dialogue) } : {}),
          sourceKeys: keys, action, reason }]); setReason(''); setKeys([]); }}>加入明确依据</Button>
      <ul>{links.map((row, index) => <li key={index}>{row.block} 镜{row.dialogueOrdinal ? ' / 台词 ' + row.dialogueOrdinal : ''} · {row.action === 'omit' ? '删减' : row.action === 'adapt' ? '改编' : '保留'} · {row.reason}
        <Button variant="secondary" disabled={disabled} onClick={() => setLinks(old => old.filter((_, i) => i !== index))}>移除</Button></li>)}</ul>
      <Button disabled={disabled || !validDraft || !links.length || !script.trim()} onClick={attach}>以本次原著依据重新预览</Button>
    </>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
