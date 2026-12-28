import { lazySurface } from './ui/lazySurface';
import { EditorShell } from './shell/EditorShell';

const StagePreview = lazySurface(() => import('./stage/StagePreview').then(module => module.StagePreview));

export function App(): React.JSX.Element {
  return new URLSearchParams(window.location.search).get('gateA') === '1'
    ? <StagePreview />
    : <EditorShell />;
}
