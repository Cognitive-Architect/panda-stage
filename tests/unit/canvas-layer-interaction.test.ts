import { readFileSync } from 'node:fs';
import { Children, createElement, isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import exampleProject from '../../demo-project/project-v1.example.json';
import {
  buildEditorStageRenderModel,
  calculateViewportTransform,
  stageToScreen,
  migrateProject,
} from '../../src/domain';
import { SelectableLayer } from '../../src/renderer/features/canvas/SelectableLayer';
import { CanvasToolbar } from '../../src/renderer/features/canvas/CanvasToolbar';
import { CanvasViewport, isViewportChromePointerTarget } from '../../src/renderer/features/canvas/CanvasViewport';
import { mapClientPointToLayerPosition } from '../../src/renderer/features/canvas/useCanvasDrop';
import { parseLayerTransformDraft } from '../../src/renderer/features/properties/LayerTransformPanel';

describe('canvas drop coordinate mapping', () => {
  it('displays a pre-scaled direct frame at its visible size, keeping the same logical coordinates as editing', () => {
    const render = (displaySized: boolean) => renderToStaticMarkup(createElement(CanvasViewport, {
      mode: 'actual', displaySized, navigation: { zoom: .375, pan: { x: 7, y: -18 }, padding: 0 },
      onStagePoint: () => undefined,
      children: transform => {
        expect(transform.logical).toEqual({ width: 1920, height: 1080 });
        expect(stageToScreen({ x: 960, y: 540 }, transform)).toEqual({ x: 7, y: -18 });
        return null;
      },
    }));
    const direct = render(true);
    expect(direct).toContain('width:720px;height:405px');
    expect(direct).not.toContain('transform:scale(');
    const editing = render(false);
    expect(editing).toContain('width:1920px;height:1080px;transform:scale(0.375)');
  });

  it.each([
    {
      label: '1.0',
      transform: calculateViewportTransform(
        { width: 1920, height: 1080 },
        'actual',
      ),
      point: { x: 640, y: 360 },
      scroll: { x: 0, y: 0 },
    },
    {
      label: 'actual 1:1',
      transform: calculateViewportTransform(
        { width: 1920, height: 1080 },
        'actual',
      ),
      point: { x: 1280, y: 720 },
      scroll: { x: 0, y: 0 },
    },
    {
      label: 'fit letterbox',
      transform: calculateViewportTransform(
        { width: 1000, height: 700 },
        'fit',
      ),
      point: { x: 960, y: 540 },
      scroll: { x: 0, y: 0 },
    },
    {
      label: 'actual with scroll',
      transform: calculateViewportTransform(
        { width: 800, height: 600 },
        'actual',
      ),
      point: { x: 1100, y: 700 },
      scroll: { x: 300, y: 100 },
    },
  ])('maps a $label client drop to the logical center point', (input) => {
    const origin = { x: 75, y: 125 };
    const screen = stageToScreen(input.point, input.transform);
    const client = {
      x: origin.x + screen.x - input.scroll.x,
      y: origin.y + screen.y - input.scroll.y,
    };

    const mapped = mapClientPointToLayerPosition({
      client,
      viewportOrigin: origin,
      scroll: input.scroll,
      transform: input.transform,
    });

    expect(mapped?.x).toBeCloseTo(input.point.x, 10);
    expect(mapped?.y).toBeCloseTo(input.point.y, 10);
  });

  it('clamps a letterbox or exterior drop to the logical canvas edge', () => {
    const transform = calculateViewportTransform(
      { width: 1000, height: 700 },
      'fit',
    );

    expect(
      mapClientPointToLayerPosition({
        client: { x: 0, y: 0 },
        viewportOrigin: { x: 0, y: 0 },
        scroll: { x: 0, y: 0 },
        transform,
      }),
    ).toEqual({ x: 0, y: 0 });
  });
});

describe('CanvasViewport chrome pointer routing', () => {
  const logicalStage = { id: 'logical-stage' };
  const layerCanvas = { id: 'layer-canvas' };
  const viewportChrome = { id: 'viewport-chrome' };
  const isInsideLogicalStage = (target: { id: string }): boolean =>
    target === logicalStage || target === layerCanvas;

  it('leaves logical Stage and layer targets with their existing owners', () => {
    expect(
      isViewportChromePointerTarget(
        logicalStage,
        isInsideLogicalStage,
      ),
    ).toBe(false);
    expect(
      isViewportChromePointerTarget(
        layerCanvas,
        isInsideLogicalStage,
      ),
    ).toBe(false);
  });

  it('identifies viewport chrome without coordinate guessing', () => {
    expect(
      isViewportChromePointerTarget(
        viewportChrome,
        isInsideLogicalStage,
      ),
    ).toBe(true);
    expect(
      isViewportChromePointerTarget(null, isInsideLogicalStage),
    ).toBe(false);
  });

  it('wires only viewport chrome to the existing selection owner', () => {
    const viewport = readFileSync(
      'src/renderer/features/canvas/CanvasViewport.tsx',
      'utf8',
    );
    const stage = readFileSync(
      'src/renderer/features/canvas/CanvasStage.tsx',
      'utf8',
    );

    expect(viewport).toMatch(
      /querySelector\(\s*['"]\.canvas-logical-stage['"]\s*,?\s*\)/u,
    );
    expect(viewport).toContain('logicalStage.contains(candidate)');
    expect(viewport).toContain('onPointerDown={handlePointerDown}');
    expect(viewport).not.toContain('document.addEventListener');
    expect(stage).toContain('onViewportChromePointerDown={clearCanvasSelection}');
    const clearSelection = stage.slice(stage.indexOf('const clearCanvasSelection ='), stage.indexOf('const enterCharacterInstance ='));
    expect(clearSelection).toContain('if (armAssembly) return');
    expect(clearSelection).toContain('if (activeCharacterInstanceScope) selectionStore.selectCharacterPart(null)');
    expect(clearSelection).toContain('else selectionStore.clear()');
  });

  it('rejects animation drops when their captured project, revision, or Shot context expired', () => {
    const drop = readFileSync(
      'src/renderer/features/canvas/useCanvasDrop.ts',
      'utf8',
    );
    const stage = readFileSync(
      'src/renderer/features/canvas/CanvasStage.tsx',
      'utf8',
    );

    expect(drop).toContain('isCurrentAnimationDropContext(');
    expect(drop).toContain('animationDropTarget');
    expect(drop).toContain('payload.animationId');
    expect(stage).toContain('projectRevision: snapshot.revision');
    expect(stage).toContain('shotId: shot.id');
  });
});

describe('CanvasStage permanent guide contract', () => {
  it('does not render or advertise permanent center guides', () => {
    const stage = readFileSync(
      'src/renderer/features/canvas/CanvasStage.tsx',
      'utf8',
    );

    expect(stage).not.toContain('data-center-guides');
    expect(stage).not.toContain(
      'PROJECT_WIDTH / 2, 0, PROJECT_WIDTH / 2',
    );
    expect(stage).not.toContain(
      '0, PROJECT_HEIGHT / 2, PROJECT_WIDTH',
    );
  });

  it.each([['LF', '\n'], ['CRLF', '\r\n']])(
    'only draws the explicit contact-mark segment under the editing guard (%s)',
    (_lineEnding, newline) => {
      const stage = readFileSync('src/renderer/features/canvas/CanvasStage.tsx', 'utf8').replace(/\r?\n/g, newline);
      const start = stage.search(/\{!playbackActive && !displayCamera && !cameraTool && !activeScenePreview &&\s+selectedStageLayer\?\.layer\.contactMarks\?\.map/u);
      const end = stage.indexOf('{dynamicToolGuide', start);
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const contactOverlay = stage.slice(start, end);
      expect(contactOverlay).toContain('listening={false} name="scene-contact-mark"');
      expect(contactOverlay).toContain('{end && <Line points={[start.x, start.y, end.x, end.y]}');
    },
  );
});

describe('layer position input', () => {
  const parsePosition = (x: string, y: string) => {
    const transform = parseLayerTransformDraft(
      { x, y, scale: '1', rotationDeg: '0', opacity: '1' },
      false,
    );
    return { x: transform.x, y: transform.y };
  };

  it('accepts finite decimal coordinates', () => {
    expect(parsePosition(' 10.5 ', '20.25')).toEqual({
      x: 10.5,
      y: 20.25,
    });
  });

  it.each([
    ['', '20'],
    ['10', ' '],
    ['NaN', '20'],
    ['Infinity', '20'],
    ['10', '-Infinity'],
  ])('rejects empty and non-finite drafts', (x, y) => {
    expect(() => parsePosition(x, y)).toThrow();
  });
});

describe('SelectableLayer interaction adapter', () => {
  const project = migrateProject(exampleProject);
  const shot = project.shots[0]!;
  const model = buildEditorStageRenderModel(project, shot);
  const ordinary = model.layers.find(
    ({ render }) => !render.isBackground,
  )!;
  const nodeRef = { current: null };

  it('keeps drag move local and commits exactly once on drag end', () => {
    const commit = vi.fn();
    const position = { x: ordinary.render.x, y: ordinary.render.y };
    const target = {
      x: () => position.x,
      y: () => position.y,
      position: (next?: { x: number; y: number }) => {
        if (next) Object.assign(position, next);
        return position;
      },
    };
    const element = SelectableLayer({
      image: {} as HTMLImageElement,
      layer: ordinary.layer,
      nodeRef,
      render: ordinary.render,
      selected: true,
      onSelect: vi.fn(),
      onCommitPosition: commit,
      onCommitTransform: vi.fn(),
      onError: vi.fn(),
    });
    const props = element.props as {
      draggable: boolean;
      onDragMove: (event: { target: typeof target }) => void;
      onDragEnd: (event: { target: typeof target }) => void;
    };

    position.x = 700;
    position.y = 350;
    props.onDragMove({ target });
    expect(commit).not.toHaveBeenCalled();
    props.onDragEnd({ target });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledWith(ordinary.layer.id, {
      x: 700,
      y: 350,
    });
    expect(props.draggable).toBe(true);
  });

  it('commits a Transformer gesture once using uniform positive model scale', () => {
    const commit = vi.fn();
    const element = SelectableLayer({
      image: {} as HTMLImageElement,
      layer: ordinary.layer,
      nodeRef,
      render: ordinary.render,
      selected: true,
      onSelect: vi.fn(),
      onCommitPosition: vi.fn(),
      onCommitTransform: commit,
      onError: vi.fn(),
    });
    let scaleX = 1.4;
    let scaleY = 1.39;
    const target = {
      x: () => 810,
      y: () => 420,
      scaleX: (value?: number) => {
        if (value !== undefined) scaleX = value;
        return scaleX;
      },
      scaleY: (value?: number) => {
        if (value !== undefined) scaleY = value;
        return scaleY;
      },
      rotation: () => 405,
      position: vi.fn(),
      scale: vi.fn(),
    };
    const props = element.props as {
      onTransformEnd: (event: { target: typeof target }) => void;
    };

    props.onTransformEnd({ target });

    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledWith(ordinary.layer.id, {
      x: 810,
      y: 420,
      scale: 1.4,
      rotationDeg: 405,
      opacity: ordinary.layer.opacity,
      flipX: ordinary.layer.flipX,
    });
    expect(scaleX).toBe(1.4);
    expect(scaleY).toBe(1.4);
  });

  it('keeps selection listening separate from the locked edit gate', () => {
    const locked = SelectableLayer({
      image: {} as HTMLImageElement,
      layer: { ...ordinary.layer, locked: true },
      nodeRef,
      render: ordinary.render,
      selected: true,
      onSelect: vi.fn(),
      onCommitPosition: vi.fn(),
      onCommitTransform: vi.fn(),
      onError: vi.fn(),
    });
    expect(
      (locked.props as { draggable: boolean }).draggable,
    ).toBe(false);
    expect(
      (locked.props as { listening: boolean }).listening,
    ).toBe(true);

    const background = model.layers.find(
      ({ render }) => render.isBackground,
    )!;
    const onSelect = vi.fn();
    const backgroundElement = SelectableLayer({
      image: {} as HTMLImageElement,
      layer: { ...background.layer, locked: true },
      nodeRef,
      render: background.render,
      selected: false,
      onSelect,
      onCommitPosition: vi.fn(),
      onCommitTransform: vi.fn(),
      onError: vi.fn(),
    });
    const backgroundProps = backgroundElement.props as {
      draggable: boolean;
      listening: boolean;
      onClick: (event: { cancelBubble: boolean }) => void;
      children: ReactNode;
    };
    expect(backgroundProps.draggable).toBe(false);
    expect(backgroundProps.listening).toBe(true);
    const hitSurface = Children.toArray(backgroundProps.children).find(
      (node) => isValidElement<{ listening?: boolean }>(node) && node.props.listening === true,
    );
    expect(hitSurface).toBeDefined();

    const event = { cancelBubble: false };
    backgroundProps.onClick(event);
    expect(event.cancelBubble).toBe(true);
    expect(onSelect).toHaveBeenCalledWith(background.layer.id);
  });

  it('keeps temporal inspection selectable but blocks drag and transform commits', () => {
    const commitPosition = vi.fn();
    const commitTransform = vi.fn();
    const position = { x: 700, y: 350 };
    let scaleX = 1.4;
    let scaleY = 1.4;
    const target = {
      x: () => position.x,
      y: () => position.y,
      position: (next?: { x: number; y: number }) => {
        if (next) Object.assign(position, next);
        return position;
      },
      scaleX: (value?: number) => {
        if (value !== undefined) scaleX = value;
        return scaleX;
      },
      scaleY: (value?: number) => {
        if (value !== undefined) scaleY = value;
        return scaleY;
      },
      scale: (next?: { x: number; y: number }) => {
        if (next) {
          scaleX = next.x;
          scaleY = next.y;
        }
      },
      rotation: () => 22,
    };
    const element = SelectableLayer({
      directEditingEnabled: false,
      image: {} as HTMLImageElement,
      layer: ordinary.layer,
      nodeRef,
      render: ordinary.render,
      selected: true,
      onSelect: vi.fn(),
      onCommitPosition: commitPosition,
      onCommitTransform: commitTransform,
      onError: vi.fn(),
    });
    const props = element.props as {
      draggable: boolean;
      listening: boolean;
      onDragEnd: (event: { target: typeof target }) => void;
      onTransformEnd: (event: { target: typeof target }) => void;
    };

    expect(props.draggable).toBe(false);
    expect(props.listening).toBe(true);
    props.onDragEnd({ target });
    props.onTransformEnd({ target });

    expect(commitPosition).not.toHaveBeenCalled();
    expect(commitTransform).not.toHaveBeenCalled();
    expect(position).toEqual({ x: ordinary.render.x, y: ordinary.render.y });
    expect(scaleX).toBe(ordinary.render.scaleX);
    expect(scaleY).toBe(ordinary.render.scaleY);
  });

  it('grants only Position drag to the scoped authoring capability', () => {
    const setDraft = vi.fn(() => ({ ok: true as const, snapshot: null! }));
    const commit = vi.fn(() => ({
      status: 'committed' as const,
      session: null!,
      snapshot: null!,
    }));
    const session = {
      sessionId: 1,
      generation: 0,
      getSnapshot: () => null,
      setDraft,
      commit,
      cancel: vi.fn(),
      exit: vi.fn(),
    } as unknown as import('../../src/renderer/stores/positionAuthoringSessionStore').PositionAuthoringSessionHandle;
    const position = { x: ordinary.render.x, y: ordinary.render.y };
    const target = {
      x: () => position.x,
      y: () => position.y,
      position: (next?: { x: number; y: number }) => {
        if (next) Object.assign(position, next);
        return position;
      },
      scaleX: () => ordinary.render.scaleX,
      scaleY: () => ordinary.render.scaleY,
      scale: vi.fn(),
      rotation: () => ordinary.render.rotationDeg,
    };
    const element = SelectableLayer({
      directEditingEnabled: false,
      image: {} as HTMLImageElement,
      layer: ordinary.layer,
      nodeRef,
      onCommitPosition: vi.fn(),
      onCommitTransform: vi.fn(),
      onError: vi.fn(),
      onSelect: vi.fn(),
      positionAuthoringSession: session,
      positionAuthoringShakeOffset: { x: 20, y: 10 },
      render: ordinary.render,
      selected: true,
    });
    const props = element.props as {
      draggable: boolean;
      onDragMove: (event: { target: typeof target }) => void;
      onDragEnd: (event: { target: typeof target }) => void;
      onTransformEnd: (event: { target: typeof target }) => void;
    };
    expect(props.draggable).toBe(true);
    position.x = 720;
    position.y = 360;
    props.onDragMove({ target });
    props.onDragEnd({ target });
    expect(setDraft).toHaveBeenCalledWith({ x: 700, y: 350 });
    expect(commit).toHaveBeenCalledWith({ x: 700, y: 350 });
    props.onTransformEnd({ target });
    expect(target.scale).toHaveBeenCalled();
  });

  it('renders content without an interleaved Transformer sibling', () => {
    const element = SelectableLayer({
      image: {} as HTMLImageElement,
      layer: ordinary.layer,
      nodeRef,
      render: ordinary.render,
      selected: true,
      onSelect: vi.fn(),
      onCommitPosition: vi.fn(),
      onCommitTransform: vi.fn(),
      onError: vi.fn(),
    });

    expect(element.type).not.toBe(Symbol.for('react.fragment'));
    expect(
      (element.props as { name: string }).name,
    ).toBe('selectable-canvas-layer');
  });

  it('shows the saved-structure edit entry and scoped actions', () => {
    const transform = calculateViewportTransform({ width: 960, height: 540 }, 'fit');
    const activeMarkup = renderToStaticMarkup(createElement(CanvasToolbar, {
      mode: 'fit',
      point: null,
      transform,
      flaGraphicEditAvailable: true,
      flaGraphicEditActive: true,
      canEnterSelected: true,
      readOnlySelected: true,
    }));
    const entryMarkup = renderToStaticMarkup(createElement(CanvasToolbar, {
      mode: 'fit',
      point: null,
      transform,
      flaGraphicEditAvailable: true,
    }));

    expect(activeMarkup).toContain('role="tooltip"');
    expect(activeMarkup).toContain('返回上级');
    expect(activeMarkup).toContain('进入');
    expect(activeMarkup).toContain('当前对象只读');
    expect(activeMarkup).not.toContain('当前内部调整将在后续保存阶段接入项目');
    expect(activeMarkup).not.toContain('临时编辑');
    expect(entryMarkup).toContain('data-testid="fla-group-edit-toggle"');
    expect(entryMarkup).toContain('编辑元件');
  });
  it('uses the original canvas-image API through the Canvas resource session', () => {
    const stage = readFileSync(
      'src/renderer/features/canvas/CanvasStage.tsx',
      'utf8',
    );
    const resources = readFileSync(
      'src/renderer/features/canvas/canvasImageResources.ts',
      'utf8',
    );
    const temporalModel = readFileSync(
      'src/renderer/features/canvas/editorTemporalCanvasModel.ts',
      'utf8',
    );

    const sharedFrame = readFileSync('src/renderer/features/canvas/editorShotFrame.ts', 'utf8');

    expect(stage).toContain('CanvasImageResourceSession');
    expect(stage).toContain('projectContextKey');
    expect(stage).toContain('shotId');
    expect(resources).toContain('readCanvasImage');
    expect(resources).not.toContain('readThumbnail');
    expect(resources).toContain('new Blob([response.bytes]');
    expect(resources).toContain('URL.createObjectURL');
    expect(resources).toContain('URL.revokeObjectURL');
    expect(resources).toContain('projectRoot');
    expect(resources).toContain('assetId,');
    expect(resources).toContain('sha256: sourceKey');
    expect(resources).toContain('isCurrent');
    expect(resources).toContain('disposeResource');
    expect(stage).toContain('listShotRuntimeImageAssets');
    expect(stage).toContain('buildEditorTemporalCanvasModel');
    expect(temporalModel).toContain('editorShotAtTime(shot, currentTimeMs, project)');
    expect(sharedFrame).toContain('const prepared = prepareShotCached(project, shot)');
    expect(sharedFrame).toContain('evaluatePreparedShotAtTime(prepared, timeMs)');
    expect(temporalModel).toContain('projectShotDialogueVisual(');
    expect(stage).toContain('data-temporal-inspection');
    expect(stage).toContain('dropDisabled={!snapshot || !shot}');
    const dropGuard = stage.split('dropInteractionDisabled={')[1]?.split('}')[0];
    expect(dropGuard).toContain('temporalInspection && !activeCharacterInstanceScope');
    for (const exclusion of ['playbackActive', 'assemblingArm', 'Boolean(displayCamera)', 'cameraTool', 'Boolean(pickingParent)'])
      expect(dropGuard).toContain(exclusion);
    expect(stage).toContain("if (event.key !== 'Escape' || !flaGraphicEditActive) return;");
    expect(stage).toContain('resolveFlaGraphicEditTarget');
    expect(stage).toContain('resolveFlaGraphicExitScopeTransition');
    expect(stage).toContain('collectFlaGraphicStructureAssetIds');
    expect(stage).toContain('JSON.stringify([projectInstanceId, snapshot.project.id, snapshot.projectRoot, shot.id])');
    expect(stage).toContain('setFlaGraphicEditDrafts({});');
    expect(stage).toContain('}, [editContextKey]);');
    expect(stage).not.toContain('groupEditPreview');
    expect(stage).not.toContain('FlaGroupEditTarget');
    const viewport = readFileSync(
      'src/renderer/features/canvas/CanvasViewport.tsx',
      'utf8',
    );
    const canvasDrop = readFileSync(
      'src/renderer/features/canvas/useCanvasDrop.ts',
      'utf8',
    );
    expect(viewport).toContain('disabled: dropDisabled,');
    expect(viewport).toContain('data-canvas-interactive-chrome="true"');
    expect(viewport).toContain(
      'interactionDisabled: dropInteractionDisabled,',
    );
    expect(canvasDrop).toContain(
      "interactionDisabled && payload.type !== 'animation'",
    );
  });
});
