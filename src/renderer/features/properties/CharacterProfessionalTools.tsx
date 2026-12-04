import { useRef, useState } from 'react';
import type { Layer, Shot } from '../../../domain';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';
import { Button } from '../../ui';
import { CharacterArmChainControl } from './CharacterArmChainControl';
import { CharacterBodyPoseControl } from './CharacterBodyPoseControl';
import { CharacterMotionMappingControl } from './CharacterMotionMappingControl';
import { CharacterMotionTemplateControl } from './CharacterMotionTemplateControl';
import { CharacterVectorSkinControl } from './CharacterVectorSkinControl';

interface CharacterProfessionalToolsProps {
  snapshot: EditorProjectSnapshot;
  shot: Shot;
  layer: Layer;
  docked: boolean;
  suspended: boolean;
}

export function CharacterProfessionalTools({
  snapshot, shot, layer, docked, suspended,
}: CharacterProfessionalToolsProps): React.JSX.Element {
  const host = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  const taskActive = !suspended && (!docked || open);
  const target = { snapshot, shot, layer };
  const controls = <>
    <CharacterMotionTemplateControl {...target} taskActive={taskActive} />
    <CharacterBodyPoseControl {...target} taskActive={taskActive} />
    <CharacterArmChainControl {...target} />
    <CharacterVectorSkinControl {...target} />
    <CharacterMotionMappingControl {...target} />
  </>;
  if (!docked) return controls;
  return (
    <details ref={host} className="right-inspector-section" data-testid="character-professional-tools"
      onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>角色工具</summary>
      <div inert={!taskActive || undefined}>
        {controls}
        <Button variant="secondary" type="button" onClick={() => {
          if (!host.current) return;
          host.current.open = false;
          setOpen(false);
          host.current.querySelector('summary')?.focus();
        }}>返回角色属性</Button>
      </div>
    </details>
  );
}
