import { useEffect, useState } from 'react';
import { ArrowLeft, Settings2 } from 'lucide-react';
import type { FlaLibraryPicture } from '../../../shared/fla-library-api';
import { SpriteGrid, type ImageSequencePage } from '../../../shared/library-image-sequence-api';
import { Button, IconButton } from '../../ui';
import type { MediaControls } from './ArsenalMedia';
import { SequenceCut } from './ArsenalSequence';
import { leaf } from './FlaPictureGrid';

type File = Pick<FlaLibraryPicture, 'relativePath' | 'sourceVersion'>;

export function ArsenalSpriteSheet({ file, src, onBack, ...scope }: MediaControls & {
  file: File; src: string; onBack(): void;
}) {
  const { invoke, locked } = scope;
  const { relativePath, sourceVersion } = file;
  const [fields, setFields] = useState({ columns: '4', rows: '2', margin: '0', spacing: '0' });
  const [advanced, setAdvanced] = useState(false);
  const [offset, setOffset] = useState(0);
  const [atlasAction, setAtlasAction] = useState('');
  const [page, setPage] = useState<ImageSequencePage>();
  const [issue, setIssue] = useState('');
  useEffect(() => {
    let gone = false;
    setPage(undefined);
    setIssue('');
    const parsed = SpriteGrid.safeParse(Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, Number(value)])));
    if (!parsed.success) { setIssue('请填写有效的行列和间距。'); return; }
    void invoke({ kind: 'media-preview', relativePath, sourceVersion, sequence: { sheet: parsed.data, offset, ...(atlasAction && { atlasAction }) } }).then(result => {
      if (gone) return;
      if (result?.kind === 'media-preview' && result.sequence?.sheet && result.sequence.frames.length) setPage(result.sequence);
      else setIssue('请检查行列、留边和间距。');
    }).catch(() => { if (!gone) setIssue('请检查行列、留边和间距，或重新选择原图。'); });
    return () => { gone = true; };
  }, [fields, invoke, offset, relativePath, sourceVersion, atlasAction]);

  const input = (key: keyof typeof fields, title: string, label: string) =>
    <label>{label}<input type="number" min={key === 'rows' || key === 'columns' ? 1 : 0} aria-label={title}
      value={fields[key]} disabled={locked} onChange={e => {
        setOffset(0);
        setAtlasAction('');
        setFields({ ...fields, [key]: e.currentTarget.value });
      }} /></label>;

  return <section className="arsenal-sheet" aria-label="切分图集">
    <div className="arsenal-sheet-options">
      <IconButton variant="secondary" aria-label="返回整图" title="返回整图" icon={<ArrowLeft size={16} />} onClick={onBack} disabled={locked} />
      {input('columns', '图集列数', '列')}{input('rows', '图集行数', '行')}
      <IconButton variant="secondary" aria-label="留边和间距" title="留边和间距" icon={<Settings2 size={16} />}
        aria-pressed={advanced} onClick={() => setAdvanced(!advanced)} disabled={locked} />
      {advanced && <div>{input('margin', '图集留边', '留边')}{input('spacing', '图集间距', '间距')}</div>}
    </div>
    {page?.atlas && <div className="arsenal-sheet-options">
      {page.atlas.actions.length > 0 && <label>动作表<select aria-label="图集动作" value={atlasAction} disabled={locked}
        onChange={event => { setOffset(0); setAtlasAction(event.currentTarget.value); }}>
        <option value="">手动切格</option>
        {page.atlas.actions.map(action => <option key={action.name} value={action.name} disabled={!!action.missing || action.tooLong}>
          {action.name} · {action.count} 帧{action.tooLong ? '（超过可导入长度）' : action.missing ? '（缺 ' + action.missing + '）' : ''}
        </option>)}
      </select></label>}
      {page.atlas.omittedActions && <span>另有 {page.atlas.omittedActions} 项未列出，可手动切格。</span>}
      {page.atlas.issue && <span role="alert">动作表与当前图集或网格不匹配，可手动切格。</span>}
      {atlasAction && !page.atlas.selected && <Button variant="secondary" disabled={locked} onClick={() => { setOffset(0); setAtlasAction(''); }}>手动切格</Button>}
    </div>}
    {page && (!atlasAction || page.atlas?.selected) ? <SequenceCut page={page} offset={offset} setOffset={setOffset} sheetUrl={src} {...scope} /> :
      <div className="arsenal-sequence">
        <div className="fla-symbol-image"><img src={src} alt={leaf(relativePath)} /></div>
        {issue && <span role="alert">{issue}</span>}
      </div>}
  </section>;
}
