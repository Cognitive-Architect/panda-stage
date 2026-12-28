import { useState, useSyncExternalStore } from 'react';
import { characterAssemblySessionStore } from '../../stores/characterAssemblySessionStore';
import { editorProjectStore } from '../../stores/EditorProjectStore';
import { Button } from '../../ui/Button';

export function CharacterProfessionalAssemblyEntry({
  characterId,
  suspended = false,
}: {
  characterId: string;
  suspended?: boolean;
}): React.JSX.Element | null {
  const snapshot = useSyncExternalStore(editorProjectStore.subscribePresentation, editorProjectStore.getSnapshot);
  const active = useSyncExternalStore(
    characterAssemblySessionStore.subscribe, characterAssemblySessionStore.getSnapshot,
  );
  const [message, setMessage] = useState('');
  const target = snapshot?.project.characters.find(({ id }) => id === characterId);
  if (target?.mode !== 'adaptive-parts') return null;

  return <>
    <Button
      data-testid="character-professional-assembly-entry"
      disabled={suspended || Boolean(active)}
      onClick={() => {
        if (editorProjectStore.getSnapshot() !== snapshot) {
          setMessage('角色已变化，请重试。');
          return;
        }
        const result = characterAssemblySessionStore.beginProfessionalAdaptiveParts(characterId);
        setMessage(result.ok ? '' : result.error.message);
      }}
      type="button"
      variant="secondary"
    >
      专业装配
    </Button>
    {message ? <p role="alert">{message}</p> : null}
  </>;
}
