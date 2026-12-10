import { useRef, type ReactNode } from 'react';
import {
  LayerBackgroundControl,
  type LayerBackgroundControlProps,
} from '../features/properties/LayerBackgroundControl';
import { LayerOrderControls } from '../features/properties/LayerOrderControls';
import { ShotLayerListPanel } from '../features/properties/ShotLayerListPanel';
import {
  LayerTransformPanel,
  useLayerTransformController,
} from '../features/properties/LayerTransformPanel';

export type InspectorPropertyGroup = 'transform' | 'appearance' | 'parent' | 'effects' | 'layers' | 'playback';
export type InspectorPropertyGroups = Record<InspectorPropertyGroup, boolean>;

export interface PortraitPropertiesSectionsProps {
  backgroundLayerSelected: boolean;
  parentControl?: ReactNode;
  effectsControl?: ReactNode;
  groups?: InspectorPropertyGroups;
  imagePropertyMenu?: boolean;
  preciseTransformDraft?: boolean;
  imageKeyControl?: ReactNode;
  editingSuspended?: boolean;
  onGroupToggle?: (group: InspectorPropertyGroup, open: boolean) => void;
  layerListDocked?: boolean;
  presentation?: LayerBackgroundControlProps['presentation'];
}

/**
 * The portrait Properties sections share one transform draft controller so
 * Appearance can present opacity without creating a second commit owner.
 */
export function PortraitPropertiesSections({
  backgroundLayerSelected,
  parentControl,
  effectsControl,
  groups,
  imagePropertyMenu = false,
  preciseTransformDraft,
  imageKeyControl,
  editingSuspended,
  onGroupToggle,
  layerListDocked = false,
  presentation = 'portrait',
}: PortraitPropertiesSectionsProps): React.JSX.Element {
  const sectionsRef = useRef<HTMLDivElement | null>(null);
  const transformController = useLayerTransformController({
    backgroundLayerSelected,
    compact: true,
    commitBoundaryRef: sectionsRef,
    editingSuspended,
    preciseTransformDraft,
  });

  return (
    <div
      className="right-inspector-compact-sections"
      data-testid="right-inspector-compact-sections"
      ref={sectionsRef}
    >
      <details
        className="right-inspector-section right-inspector-transform-section"
        data-testid="right-inspector-transform-section"
        open={groups?.transform ?? true}
        onToggle={event => onGroupToggle?.('transform', event.currentTarget.open)}
      >
        <summary>变换</summary>
        <LayerTransformPanel
          compact
          controller={transformController}
          directNumericEditing={imagePropertyMenu}
          keyControls={imageKeyControl}
          showLockControl={false}
          showResetTransform
        />
      </details>
      {parentControl && <details className="right-inspector-section" data-testid="right-inspector-parent-section"
        open={groups?.parent}
        onToggle={event => onGroupToggle?.('parent', event.currentTarget.open)}
      >
        <summary>父级与景深</summary>
        {parentControl}
      </details>}
      <details
        className="right-inspector-section right-inspector-appearance-section"
        data-testid="right-inspector-appearance-section"
        open={groups?.appearance}
        onToggle={event => onGroupToggle?.('appearance', event.currentTarget.open)}
      >
        <summary>外观</summary>
        <LayerBackgroundControl
          presentation={presentation}
          compact
          transformController={transformController}
          imagePropertyMenu={imagePropertyMenu}
        />
        {groups ? null : effectsControl}
      </details>
      {groups && effectsControl && (
        <details className="right-inspector-section" data-testid="right-inspector-effects-section"
          open={groups.effects}
          onToggle={event => onGroupToggle?.('effects', event.currentTarget.open)}
        >
          <summary>特效与变形</summary>
          {effectsControl}
        </details>
      )}
      <details
        className="right-inspector-section right-inspector-layer-section"
        data-testid="right-inspector-layer-section"
        open={groups?.layers}
        onToggle={event => onGroupToggle?.('layers', event.currentTarget.open)}
      >
        <summary>{layerListDocked ? '图层操作' : '图层'}</summary>
        {!layerListDocked && <ShotLayerListPanel />}
        <LayerOrderControls
          organizationDocked={layerListDocked}
          backgroundLayerSelected={backgroundLayerSelected}
          compact
          showLockControl
          presentation={presentation}
        />
      </details>
    </div>
  );
}
