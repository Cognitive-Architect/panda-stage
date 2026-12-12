import { StagePreview } from './stage/StagePreview';
import { EditorShell } from './shell/EditorShell';

export function App(): React.JSX.Element {
  return new URLSearchParams(window.location.search).get('gateA') === '1'
    ? <StagePreview />
    : <EditorShell />;
}
