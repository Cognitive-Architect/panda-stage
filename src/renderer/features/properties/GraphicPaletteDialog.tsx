import { editorShotAtTime } from '../canvas/editorShotFrame';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRight, Eye, EyeOff, Palette, RotateCcw, Shield, X } from 'lucide-react';
import type { PalettePair } from '../../../domain/graphic-palette';
import { createGraphicPaletteSession } from '../../shell/graphicPaletteSource';
import { editorProjectStore, type EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { Button, DecorativeIcon, IconButton } from '../../ui';
import { trapDialogTabKey } from '../../ui/dialogFocus';
import type { FlaGraphicEditTarget } from '../canvas/flaGraphicEditScope';
import { timelineUiStore } from '../timeline/timelineUiStore';
import { FlaGraphicInspectorPreview } from './FlaGraphicInspectorPreview';
import './graphicPaletteDialog.css';

type Target = Pick<FlaGraphicEditTarget, 'animation' | 'layer' | 'layerId' | 'shotId'>;
type Props = { snapshot: EditorProjectSnapshot; target: Target; disabled: boolean };
type Session = ReturnType<typeof createGraphicPaletteSession>;
type Plan = Awaited<ReturnType<Session['plan']>>;

export function GraphicPaletteButton({ snapshot, target, disabled }: Props) {
  const opener = useRef<HTMLButtonElement>(null);
  const [opened, setOpened] = useState<EditorProjectSnapshot>();
  return <>
    <IconButton ref={opener} aria-label="元件配色" title="元件配色" variant="secondary" disabled={disabled}
      icon={<DecorativeIcon icon={Palette} size={15} />} onClick={() => setOpened(snapshot)} />
    {opened && <GraphicPaletteDialog snapshot={opened} target={target}
      disabled={disabled || opened !== snapshot} close={() => {
        setOpened(undefined);
        requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }));
      }} />}
  </>;
}

function GraphicPaletteDialog({ snapshot, target, disabled, close }: Props & { close: () => void }) {
  const { layer, layerId, shotId, animation } = target;
  const dialog = useRef<HTMLDialogElement>(null);
  const swatches = useRef<HTMLDivElement>(null);
  const [session] = useState(() => createGraphicPaletteSession(snapshot, window.pandaStage.assets));
  const [ordinal, setOrdinal] = useState(() => {
    const shot = snapshot.project.shots.find(s => s.id === shotId);
    const playhead = timelineUiStore.getSnapshot().currentTimeMs;
    return shot ? editorShotAtTime(shot, playhead, snapshot.project).layers
      .find(l => l.id === layerId)?.animationFrame?.frameOrdinal ?? 0 : 0;
  });
  const [parts, setParts] = useState<string[]>();
  const [name, setName] = useState('');
  const [visibility, setVisibility] = useState<{ name: string; visible: boolean }[]>([]);
  function toggleVisibility(part: string, visible: boolean) {
    setVisibility(rows => {
      const other = rows.filter(row => row.name !== part);
      return visible === !(layer.flaGraphicHiddenLayers?.includes(part)) ? other : [...other, { name: part, visible }];
    });
  }
  const recipes = useMemo(() => snapshot.project.shots.flatMap(shot => shot.layers.flatMap(item =>
    (item.flaGraphicPaletteSteps ?? []).map((step, index) => ({
      step, label: (step.recipeName || step.colors[0]?.to || '部件显隐') + ' · ' + shot.name + ' · ' + (index + 1),
      source: item.name,
    })))), [snapshot]);
  const [edits, setEdits] = useState<PalettePair[]>([]);
  const [picked, setPicked] = useState('');
  const [error, setError] = useState('');
  const [miss, setMiss] = useState(false);
  const [hex, setHex] = useState<string>();
  const input = useMemo(() => ({ shotId, layerId, animationId: animation.id, layerNames: parts,
    colors: edits, visibility, recipeName: name.trim() || undefined }),
    [shotId, layerId, animation.id, parts, edits, visibility, name]);
  const [draft, setDraft] = useState<{ input: typeof input; plan: Plan }>();
  const current = draft?.input === input ? draft.plan : undefined;
  const names = draft?.plan.value.layerNames ?? [];
  const colors = draft?.plan.value.colors ?? [];
  const selected = parts?.filter(part => names.includes(part)) ?? names;
  const color = colors.find(row => row.color === picked) ?? colors[0];
  const edit = edits.find(pair => pair.from === color?.color);
  const to = edit?.to ?? color?.replacement ?? color?.color;
  const preview = draft?.plan.project.shots.find(s => s.id === shotId)?.layers.find(l => l.id === layerId) ?? layer;

  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  useEffect(() => {
    let stale = false;
    setError('');
    setMiss(false);
    const run = async () => {
      try {
        const plan = await session.plan(input);
        if (!stale) setDraft({ input, plan });
      } catch (reason) {
        if (!stale) setError(reason instanceof Error ? reason.message : '取色失败。');
      }
    };
    const timer = edits.length ? window.setTimeout(() => void run(), 180) : undefined;
    if (timer === undefined) void run();
    return () => { stale = true; window.clearTimeout(timer); };
  }, [session, input, edits.length]);
  function selectColor(value: string) {
    setMiss(false);
    setPicked(value);
    setHex(undefined);
    swatches.current?.querySelector<HTMLButtonElement>(`[data-color="${value}"]`)?.scrollIntoView({ block: 'nearest' });
  }
  function sample(pixel: Uint8ClampedArray) {
    let best = Infinity, match = '';
    for (const entry of colors) {
      const distance = [1, 3, 5].reduce((sum, pos, i) => sum +
        (parseInt(entry.color.slice(pos, pos + 2), 16) - pixel[i]!) ** 2, 0);
      if (distance < best) { best = distance; match = entry.color; }
    }
    if (match && best <= 3 * 12 ** 2) selectColor(match);
    else setMiss(true);
  }
  function change(value?: string, tolerance = edit?.tolerance ?? 0) {
    setMiss(false);
    if (!color) return;
    const from = color.color;
    setEdits(previous => [
      ...previous.filter(pair => pair.from !== from),
      ...(value ? [{ from, to: value.toUpperCase(), tolerance }] : []),
    ]);
  }
  const invalid = hex !== undefined && !/^#?[0-9a-f]{6}$/iu.test(hex);
  function apply() {
    if (!current?.value.changedFrames || disabled || invalid) return;
    try {
      editorProjectStore.assertProjectOperationIdle();
      session.apply(current);
      close();
    } catch (reason) { setError(reason instanceof Error ? reason.message : '应用失败。'); }
  }
  const status = disabled ? '元件或工程已变动，请重新取色。' : error || (invalid ? '请输入六位色值。' :
    !current ? '取色中…' : current.value.changedFrames && !current.value.changedRegions ? '已调整部件显隐' : miss ? '此处与所选部件的原色不符。' : !selected.length ? '请选择部件。' : !colors.length ? '所选部件没有可编辑的纯色。' : '');
  const count = animation.frames.length;
  return createPortal(<dialog ref={dialog} aria-label="元件配色预览" aria-modal="true"
    className="graphic-palette" onCancel={event => { event.preventDefault(); close(); }}
    onKeyDown={event => {
      event.stopPropagation();
      trapDialogTabKey(dialog.current, event);
      if (event.key === 'Escape') { event.preventDefault(); close(); }
    }}>
    <header>
      <strong>元件配色</strong>
      {recipes.length > 0 && <select value="" aria-label="套用配色" onChange={event => {
        const recipe = recipes[Number(event.target.value)]?.step;
        if (!recipe || !event.target.value) return;
        setHex(undefined);
        setName(recipe.recipeName ?? '');
        setEdits(recipe.colors);
        setParts(recipe.layerNames);
        setVisibility(recipe.visibility ?? []);
        setPicked(recipe.colors[0]?.from.toUpperCase() ?? '');
      }}>
        <option value="" disabled>套用配色</option>
        {recipes.map((recipe, index) => <option value={index} key={index} title={recipe.source}>{recipe.label}</option>)}
      </select>}
      <input type="text" aria-label="配色名称" placeholder="配色名称" value={name} maxLength={80}
        onChange={event => setName(event.target.value)} />
      <IconButton aria-label="关闭配色" variant="secondary" icon={<DecorativeIcon icon={X} size={15} />} onClick={close} />
    </header>
    <div className="graphic-palette-body">
      <section className="graphic-palette-stage">
        <div className="graphic-palette-pair">
          <figure><figcaption>原样</figcaption>
            <FlaGraphicInspectorPreview previewLayer={layer} frameOrdinal={ordinal} label="原样取色" onSample={sample} />
          </figure>
          <figure><figcaption>试色</figcaption>
            <FlaGraphicInspectorPreview previewLayer={preview} frameOrdinal={ordinal} label="配色试看" />
          </figure>
        </div>
        {count > 1 && <label className="graphic-palette-scrub">
          <input type="range" aria-label="预览画格" min={0} max={count - 1} value={ordinal}
            onChange={event => setOrdinal(Number(event.target.value))} />
          <output>{ordinal + 1} / {count}</output>
        </label>}
      </section>
      <section className="graphic-palette-tools" aria-label="配色范围">
        <div className="graphic-palette-heading"><strong>部件</strong>
          <button type="button" disabled={!names.length} onClick={() => { setHex(undefined); setParts(selected.length === names.length ? [] : undefined); }}>
            {selected.length === names.length ? '清空选择' : '全选'}</button>
        </div>
        <div className="graphic-palette-parts">
          {names.map(part => {
            const visible = visibility.find(row => row.name === part)?.visible ?? !layer.flaGraphicHiddenLayers?.includes(part);
            const label = `${visible ? '隐藏' : '显示'} ${part || '未命名'}`;
            return <span key={part} className="graphic-palette-part">
              <button type="button" aria-pressed={visible && selected.includes(part)} title={part} disabled={!visible}
                onClick={() => {
                  setHex(undefined);
                  setParts(selected.includes(part) ? selected.filter(p => p !== part) : [...selected, part]);
                }}>{part || '未命名'}</button>
              <button type="button" aria-label={label} title={label} onClick={() => toggleVisibility(part, !visible)}>
                <DecorativeIcon icon={visible ? Eye : EyeOff} size={13} />
              </button>
            </span>;
          })}
        </div>
        <div className="graphic-palette-heading"><strong>原色</strong><span>{colors.length}</span></div>
        <div className="graphic-palette-swatches" ref={swatches} role="radiogroup" aria-label="原色色板">
          {colors.map((row, index) => {
            const chosen = row === color;
            return <button type="button" role="radio" key={row.color} data-color={row.color}
              aria-checked={chosen} aria-label={'原色 ' + row.color} tabIndex={chosen ? 0 : -1}
              style={{ background: row.replacement ? `linear-gradient(135deg, ${row.color} 49%, ${row.replacement} 51%)` : row.color }}
              title={row.color + (row.replacement ? ' → ' + row.replacement : '') + ' · ' + row.occurrences + ' 处'}
              onClick={() => selectColor(row.color)} onKeyDown={event => {
                const offset = ({ ArrowLeft: -1, ArrowRight: 1, ArrowUp: -8, ArrowDown: 8 } as Record<string, number>)[event.key];
                if (!offset) return;
                event.preventDefault();
                const next = colors[index + offset];
                if (next) {
                  selectColor(next.color);
                  swatches.current?.querySelector<HTMLButtonElement>(`[data-color="${next.color}"]`)?.focus();
                }
              }} />;
          })}
        </div>
        {color && to && <>
          <div className="graphic-palette-colors">
            <span><i style={{ background: color.color }} />{color.color}</span>
            <DecorativeIcon icon={ArrowRight} size={14} />
            <input type="color" aria-label="选择新色" value={to} onChange={event => { setHex(undefined); change(event.target.value); }} />
            <input type="text" aria-label="新色色值" spellCheck={false} maxLength={7} value={hex ?? to}
              aria-invalid={invalid} onChange={event => {
                const value = event.target.value.trim();
                setHex(value);
                if (/^#?[a-f0-9]{6}$/iu.test(value)) change('#' + value.replace(/^#/u, ''));
              }} />
            <IconButton aria-label="保护原色" title="保护原色" variant="secondary"
              aria-pressed={edit?.to === color.color} icon={<DecorativeIcon icon={Shield} size={14} />}
              onClick={() => { setHex(undefined); change(edit?.to === color.color ? undefined : color.color, 0); }} />
          </div>
          <label className="graphic-palette-scrub">近色范围
            <input type="range" aria-label="近色范围" min={0} max={45} value={edit?.tolerance ?? 0}
              onChange={event => change(to, Number(event.target.value))} />
            <output>{edit?.tolerance || '精确'}</output>
          </label>
        </>}
        <div className="graphic-palette-edits">
          {edits.map(row => <button key={row.from} type="button" title={'移除 ' + row.from}
            aria-label={'移除配色 ' + row.from} onClick={() => {
              setHex(undefined); setEdits(edits.filter(e => e !== row));
            }}>
            <i style={{ background: row.from }} />
            <DecorativeIcon icon={row.from === row.to ? Shield : ArrowRight} size={12} />
            <i style={{ background: row.to }} /><DecorativeIcon icon={X} size={12} />
          </button>)}
        </div>
      </section>
    </div>
    <footer>
      <div aria-live="polite">{status || (current?.value.changedFrames ?
        `${current.value.changedFrames} 帧 · ${current.value.changedRegions} 处` : '')}
        {current?.value.missingLayers.length ? <span> 未匹配 {current.value.missingLayers.join('、')}</span> : null}
        {current?.value.skippedShapes ? <span> 保留 {current.value.skippedShapes} 个复杂或缺失图形</span> : null}
      </div>
      <IconButton aria-label="重置配色" title="重置配色" disabled={!edits.length && !visibility.length} variant="secondary"
        icon={<DecorativeIcon icon={RotateCcw} size={14} />} onClick={() => { setHex(undefined); setEdits([]); setVisibility([]); setName(''); }} />
      <Button aria-label="取消配色" variant="secondary" onClick={close}>取消</Button>
      <Button aria-label="应用配色" disabled={!current?.value.changedFrames || disabled || invalid} onClick={apply}>应用配色</Button>
    </footer>
  </dialog>, document.body);
}
