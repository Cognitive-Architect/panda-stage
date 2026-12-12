import type { Character, SubtitleStyle } from '../../../domain';
import { useState } from 'react';

export function DialogueFormalBatchActions({ count, characters, styles, disabled, apply, match, reflow, shift, remove }: {
  count: number;
  characters: readonly Character[];
  styles: readonly SubtitleStyle[];
  disabled: boolean;
  apply(speaker: string, style: string, caption: string, automatic: string): void;
  match(): void;
  reflow(): void;
  shift(deltaMs: number): void;
  remove(): void;
}) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  return (
    <details className="dialogue-formal-batch-actions" open>
      <summary>编辑所选 {count} 条</summary>
      <form onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        apply(...(['speaker', 'style', 'caption', 'automatic'].map((name) => String(data.get(name) ?? '')) as [string, string, string, string]));
      }}>
        <label>说话人 <select name="speaker"><option value="">不变</option><option value="narrator">旁白</option>
          {characters.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select></label>
        <label>字幕样式 <select name="style"><option value="">不变</option><option value="inherit">恢复继承</option>
          {styles.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
        </select></label>
        <label>字幕 <select name="caption"><option value="">不变</option><option value="show">显示</option><option value="hide">隐藏</option></select></label>
        <label>自动说话 <select name="automatic"><option value="">不变</option><option value="on">启用</option><option value="off">关闭</option></select></label>
        <button type="submit" disabled={disabled}>应用行编辑</button>
      </form>
      <button type="button" disabled={disabled} onClick={match}>应用配音匹配</button>
      <button type="button" disabled={disabled} onClick={reflow}>从播放头重排</button>
      <form onSubmit={(event) => {
        event.preventDefault();
        const value = Number(new FormData(event.currentTarget).get('delta'));
        if (Number.isFinite(value) && value) shift(Math.round(value * 1_000));
      }}>
        <label>整体移动（秒） <input type="number" name="delta" step="0.001" required /></label>
        <button type="submit" disabled={disabled}>移动所选</button>
      </form>
      {!confirmDelete ? <button type="button" disabled={disabled} onClick={() => setConfirmDelete(true)}>删除所选</button> :
        <><button type="button" disabled={disabled} onClick={() => { remove(); setConfirmDelete(false); }}>确认删除 {count} 条</button>
          <button type="button" onClick={() => setConfirmDelete(false)}>取消</button></>}
    </details>
  );
}
