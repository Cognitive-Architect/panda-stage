import { useRef, type ReactNode } from 'react';
import {
  LayerBackgroundControl,
  type LayerBackgroundControlProps,
} from '../features/properties/LayerBackgroundControl';
import { LayerOrderControls } from '../features/properties/LayerOrderControls';
import { ShotLayerListPanel } from '../features/properties/ShotLayerListPanel';
import { AnimationPlaybackControls } from '../features/properties/AnimationPlaybackControls';
import {
  LayerTransformPanel,
  useLayerTransformController,
} from '../features/properties/LayerTransformPanel';

export type ImagePropertyGroup = "transform" | "appearance" | "parent" | "effects" | "layers";
export type ImagePropertyGroups = Record<ImagePropertyGroup, boolean>;

export interface PortraitPropertiesSectionsProps {
  backgroundLayerSelected: boolean;
  parentControl?: ReactNode;
  effectsControl?: ReactNode;
  imageGroups?: ImagePropertyGroups;
  imageKeyControl?: ReactNode;
  editingSuspended?: boolean;
  onImageGroupToggle?: (group: ImagePropertyGroup, open: boolean) => void;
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
  imageGroups,
  imageKeyControl,
  editingSuspended,
  onImageGroupToggle,
  layerListDocked = false,
  presentation = 'portrait',
}: PortraitPropertiesSectionsProps): React.JSX.Element {
  const sectionsRef = useRef<HTMLDivElement | null>(null);
  const transformController = useLayerTransformController({
    backgroundLayerSelected,
    compact: true,
    commitBoundaryRef: sectionsRef,
    editingSuspended,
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
        open={imageGroups?.transform ?? true}
        onToggle={event => onImageGroupToggle?.('transform', event.currentTarget.open)}
      >
        <summary>变换</summary>
        <LayerTransformPanel
          compact
          controller={transformController}
          directNumericEditing={Boolean(imageGroups)}
          showLockControl={false}
          showResetTransform
        />
        {imageKeyControl}
        <AnimationPlaybackControls />
      </details>
      {parentControl && <details className="right-inspector-section" data-testid="right-inspector-parent-section"
        open={imageGroups?.parent}
        onToggle={event => onImageGroupToggle?.('parent', event.currentTarget.open)}
      >
        <summary>父级与景深</summary>
        {parentControl}
      </details>}
      <details
        className="right-inspector-section right-inspector-appearance-section"
        data-testid="right-inspector-appearance-section"
        open={imageGroups?.appearance}
        onToggle={event => onImageGroupToggle?.('appearance', event.currentTarget.open)}
      >
        <summary>外观</summary>
        <LayerBackgroundControl
          presentation={presentation}
          compact
          transformController={transformController}
          imagePropertyMenu={Boolean(imageGroups)}
        />
        {imageGroups ? null : effectsControl}
      </details>
      {imageGroups && effectsControl && (
        <details className="right-inspector-section" data-testid="right-inspector-effects-section"
          open={imageGroups.effects}
          onToggle={event => onImageGroupToggle?.('effects', event.currentTarget.open)}
        >
          <summary>特效与变形</summary>
          {effectsControl}
        </details>
      )}
      <details
        className="right-inspector-section right-inspector-layer-section"
        data-testid="right-inspector-layer-section"
        open={imageGroups?.layers}
        onToggle={event => onImageGroupToggle?.('layers', event.currentTarget.open)}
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
