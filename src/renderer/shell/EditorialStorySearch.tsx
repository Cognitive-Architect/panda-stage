import { useState } from 'react';
import { searchEditorialStory, resolveEditorialStory, type StoryLocation } from '../../domain/selectors/editorialStoryLocator';
import type { Project } from '../../domain/models/project';
import { Button } from '../ui';

export function EditorialStorySearch({ project, revision, blocked, preview, openHistory }: {
  project: Project; revision: number; blocked: boolean;
  preview: (target: StoryLocation, observedRevision: number) => boolean;
  openHistory?: (target: StoryLocation, observedRevision: number) => boolean;
}) {
  const [query, setQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const [notice, setNotice] = useState('');
  const [opened, setOpened] = useState(false);
  const results = opened ? searchEditorialStory(project, query) : [];
  return <section aria-label="按剧情查找">
    <Button variant="secondary" aria-expanded={opened} onClick={() => setOpened(value => !value)}>按剧情查找</Button>
    {opened && <>
      <label>台词或动作名称<input value={query} maxLength={200}
        onChange={event => { setQuery(event.target.value); setOffset(0); setNotice(''); }} /></label>
      {!!query.trim() && <p>当前正式版本：{results.length} 处出镜</p>}
      {results.slice(offset, offset + 20).map(target => <div key={JSON.stringify([target.occurrenceId,target.shotId,target.kind,target.eventId])}>
        <span>{target.content} · {target.shotName} · {target.takeName ?? '正式镜头'} · 出镜 {target.outputTimeMs} ms / 源 {target.sourceTimeMs} ms</span>
        <Button variant="secondary" disabled={blocked || !target.available} onClick={() => {
          const exact = resolveEditorialStory(project, target);
          setNotice(exact && preview(exact, revision) ? '' : '版本已变更或播放器不可用，未跳转。');
        }}>{target.available ? '看片定位' : '重叠或无法精确定位'}</Button>
        {openHistory && <Button variant="secondary" disabled={blocked || !target.available} onClick={() => {
          const exact = resolveEditorialStory(project, target);
          setNotice(exact && openHistory(exact, revision) ? '' : '出镜已变化，未打开历史。');
        }}>查此出镜历史</Button>}
      </div>)}
      {offset > 0 && <Button variant="secondary" onClick={() => setOffset(value => Math.max(0,value - 20))}>上一页</Button>}
      {offset + 20 < results.length && <Button variant="secondary" onClick={() => setOffset(value => value + 20)}>下一页</Button>}
      {notice && <p role="status">{notice}</p>}
    </>}
  </section>;
}
