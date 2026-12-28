import { useEffect, useLayoutEffect, useRef, useState, type FunctionComponent } from 'react';
import { Button } from './Button';

function SurfaceDialog({ close, retry }: { close(): void; retry?: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return <dialog ref={dialog} className="close-confirm-frame" aria-label="加载窗口"
    onKeyDown={event => event.stopPropagation()}
    onCancel={event => { event.preventDefault(); close(); }}>
    {retry ? <LoadError retry={retry} /> : <span role="status">正在打开…</span>}
    <Button variant="secondary" onClick={close}>取消</Button>
  </dialog>;
}

function LoadError({ retry, close }: { retry(): void; close?: () => void }) {
  return <div role="alert">加载失败 <Button onClick={retry}>重试</Button>
    {close && <Button variant="secondary" onClick={close}>取消</Button>}
  </div>;
}

/** Cache only the component. The parent retains the draft, selection and open/close lifetime. */
export function lazySurface<Props extends object>(
  load: () => Promise<FunctionComponent<Props>>,
  getClose?: (props: Props) => (() => void) | undefined,
  mode: 'dialog' | 'inline' = 'dialog',
) {
  let loaded: FunctionComponent<Props> | undefined;
  let pending: Promise<FunctionComponent<Props>> | undefined;
  return function LazySurface(props: Props) {
    const [Surface, setSurface] = useState(() => loaded);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
      if (Surface || failed) return;
      let active = true;
      pending ??= load().then(component => (loaded = component)).finally(() => { pending = undefined; });
      void pending.then(component => {
        if (active) setSurface(() => component);
      }, () => { if (active) setFailed(true); });
      return () => { active = false; };
    }, [Surface, failed]);

    if (Surface) return <Surface {...props} />;
    const close = getClose?.(props);
    const retry = failed ? () => setFailed(false) : undefined;
    if (close && mode === 'dialog') return <SurfaceDialog close={close} retry={retry} />;
    return retry ? <LoadError retry={retry} close={close} /> : null;
  };
}
