import { useState } from 'react';
import { SeriesPerformanceHandoffPacketSchema } from '../../shared/desktop-automation-series-api';
import { BundleSummary, type BundleAction } from '../../shared/arsenal-bundle';
import { Button } from '../ui';

type Seal = { packagePath: string; sha256: string };
export function ArsenalBundlePanel({ run, seed, receive }: {
  run: (work: () => Promise<void>) => Promise<void>; seed: Seal; receive: (ref: Seal) => void;
}) {
  const [opening, setOpening] = useState(false);
  const [library, setLibrary] = useState('');
  const [destination, setDestination] = useState('');
  const [digest, setDigest] = useState('');
  const [projects, setProjects] = useState([seed]);
  const [options, setOptions] = useState<BundleSummary['choices']>([]);
  const [selections, setSelections] = useState<string[]>([]);
  const [links,setLinks] = useState<{choice:string; project:string; actor:string; packet:string}[]>([]);
  const [summary, setSummary] = useState<BundleSummary>();
  const [completed, setCompleted] = useState(false);
  const reset = () => { setSummary(undefined); setCompleted(false); };
  async function request(action: BundleAction) {
    const result = await window.pandaStage.desktopAutomation.projectHandoff({ kind: 'arsenal-bundle', action });
    if (!result.ok) throw Error(result.message);
    return BundleSummary.parse(result.data);
  }
  const browse = (source: boolean) => run(async () => {
    const picked = await window.pandaStage.project.chooseDirectory();
    if (picked.status !== 'selected') return;
    reset();
    if (!source) { setDestination(picked.projectRoot); return; }
    setSelections([]); setOptions([]); setLibrary(picked.projectRoot);
    setOptions((await request({ op: 'list', library: picked.projectRoot })).choices);
  });
  const submit = (write: boolean) => run(async () => {
    const confirm = write && summary?.preview ? { preview: summary.preview, authorize: 'local-copy' as const } : undefined;
    reset();
    const linked = links.map(row => ({ ...row, packet: row.packet.trim() ?
      SeriesPerformanceHandoffPacketSchema.parse(JSON.parse(row.packet)) : undefined }));
    const result = await request(opening ? { op: 'open', directory: destination, digest: digest.trim(), confirm }
      : { op: 'pack', projects, links: linked, destination, library, selections, confirm });
    setSummary(result); setCompleted(!!confirm && !!result.preview);
  });
  const valid = (value: string) => /^[a-f0-9]{64}$/u.test(value);
  return <>
    <label className="new-project-field">完整交接
      <select value={opening ? 'open' : 'pack'} onChange={event => { reset(); setLinks([]); setOpening(event.target.value === 'open'); setDestination(''); }}>
        <option value="pack">打包作品和素材</option><option value="open">接收并关联本机资料库</option>
      </select>
    </label>
    {opening ? <label className="new-project-field">交接包摘要<input value={digest} onChange={e => { reset(); setDigest(e.target.value); }} /></label> : <>
      {projects.map((project, i) => <div key={i}>
        <label className="new-project-field">工程封存文件 {i+1}<input value={project.packagePath} onChange={e => {
          reset(); setProjects(projects.map((p,j) => i === j ? { ...p, packagePath: e.target.value } : p));
        }} /></label>
        <label className="new-project-field">封存摘要 {i+1}<input value={project.sha256} onChange={e => {
          reset(); setProjects(projects.map((p,j) => i === j ? { ...p, sha256: e.target.value } : p));
        }} /></label>
        {projects.length > 0 && <Button variant="secondary" onClick={() => { reset(); setProjects(projects.filter((_,j) => i !== j)); }}>移除此作品</Button>}
      </div>)}
      <Button variant="secondary" disabled={projects.length >= 16} onClick={() => { reset(); setProjects([...projects,{ packagePath:'',sha256:'' }]); }}>{projects.length ? '添加另一作品' : '添加工程（当前仅打包所选资源）'}</Button>
      <Button variant="secondary" onClick={() => void browse(true)}>选择原件目录</Button>
      {library && <p>{library} · 已选 {selections.length} / {options.length}</p>}
      {options.map(row => <label className="new-project-field" key={row.id}><input type="checkbox" checked={selections.includes(row.id)}
        onChange={e => { reset(); setSelections(e.target.checked ? [...selections,row.id] : selections.filter(id => id !== row.id)); }} />
        {row.source} · {row.label}</label>)}
    </>}
    <Button variant="secondary" onClick={() => void browse(false)}>{opening ? '选择交接包目录' : '选择保存位置'}</Button>
    <p>{destination}</p>
    <Button disabled={!destination || (opening ? !valid(digest.trim()) : !selections.length ||
      projects.some(row => !row.packagePath || !valid(row.sha256)))} onClick={() => void submit(false)}>预览交接清单</Button>
    {!opening && links.map((row,i) => <div key={i}>
      <label>表演交接清单（选填）<textarea value={row.packet} maxLength={12000} onChange={event => {
        reset(); setLinks(links.map((link,j) => j===i ? {...link,packet:event.target.value} : link));
      }} /></label>
      <Button variant="secondary" onClick={() => { reset(); setLinks(links.filter((_,j)=>i!==j)); }}>移除关联 {i+1}</Button>
    </div>)}
    {summary && <>
      <p>{summary.bytes} 字节 · 缺件或版本不符 {summary.missing.length} · 仅本机复制，跨作品使用需另行授权</p>
      {summary.missing.map((name,i) => <p key={i}>{name}</p>)}
      {summary.projects.map((project,i) => <details key={i}><summary>{project.name} · {project.packagePath}</summary>
        <ul>{project.contents.map((name,j) => <li key={j}>{name}</li>)}</ul>
        {opening && <Button onClick={() => receive(project)}>转到工程接收</Button>}</details>)}
      <ul>{summary.choices.map(row => <li key={row.id}>{row.source} · {row.label}
        {!opening && !completed && row.actorItem && summary.projects.length > 0 && <select value="" aria-label={'关联演员 ' + row.label} onChange={e => {
          if (!e.target.value) return;
          const [project,actor] = e.target.value.split(':');
          if (project && actor) { reset(); setLinks([...links, {choice:row.id, project, actor, packet:''}]); }
        }}><option value="">关联演员…</option>{summary.projects.flatMap(work => work.actors.map(actor =>
          <option key={work.sha256+actor.id} value={work.sha256+':'+actor.id}>{work.name} · {actor.name}</option>))}</select>}
      </li>)}</ul>
      {summary.links?.map((link,i) => <details key={i} open><summary>{link.name}</summary>
        <ul>{link.details.map((detail,j) => <li key={j}>{detail}</li>)}</ul>
        {link.packet && <label>在表演笔记中复核交接清单<textarea readOnly value={JSON.stringify(link.packet)}/></label>}
      </details>)}
      {summary.restoration && <p>{completed ? '新增' : '预计新增'} {summary.restoration.added} · 已有 {summary.restoration.existing} · 冲突 {summary.restoration.conflicts} · 待核 {summary.restoration.pending}</p>}
      {summary.preview && !completed && <Button onClick={() => void submit(true)}>{opening ? '恢复所列资料，新目录仅限精查，入镜另授权' : '确认有权复制所列作品、原件与知识并保存'}</Button>}
      {completed && (opening ? <p>资料已核对 · {summary.library}</p> : <p>已保存到 {summary.directory} · 交接包摘要 <code>{summary.digest}</code></p>)}
    </>}
  </>;
}
