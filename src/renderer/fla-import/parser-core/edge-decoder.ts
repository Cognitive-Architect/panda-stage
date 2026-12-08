import type { Edge, PathCommand } from './types';
import { decodeFlaEdgeData, type FlaEdgeStyleChange } from '../../../shared/fla-edge-decoder';

/**
 * Sandbox-parser adapter over the shared XFL edge decoder.
 *
 * C01-C (#1622) moved the grammar itself to `src/shared/fla-edge-decoder.ts`.
 * This module keeps the parser-core surface (`decodeEdges`,
 * `decodeEdgesWithStyleChanges`, `parseEdge`, `parseEdgeWithStyleChanges`) and
 * the parser-local debug / edge-splitting switches. It no longer contains a
 * second decoder: coordinates, tokenizing, command grammar and error strings
 * come from the shared implementation.
 *
 * The sandbox parser degrades rather than fails. The shared decoder reports a
 * diagnostic `error` and stops emitting further commands; this adapter keeps
 * whatever commands were already produced, which is the previous parser-side
 * behaviour for malformed selection markers.
 */

/** Style change record for tracking mid-path style changes. */
export type StyleChange = FlaEdgeStyleChange;

/** Extended edge result with style changes and optional diagnostic error. */
export interface EdgeWithStyleChanges {
  commands: PathCommand[];
  styleChanges: StyleChange[];
  error?: string | null;
}

let DEBUG_EDGES = false;
// Experimental and rolled back; retained only as the adapter's documented switch.
let EDGE_SPLITTING_ON_STYLE_CHANGE = false;

/** Enable/disable decoder command logging. */
export function setEdgeDecoderDebug(value: boolean): void {
  DEBUG_EDGES = value;
}

/** Enable/disable splitting one authored edge into per-style-change edges. */
export function setEdgeSplittingOnStyleChange(value: boolean): void {
  EDGE_SPLITTING_ON_STYLE_CHANGE = value;
}

export function getEdgeSplittingOnStyleChange(): boolean {
  return EDGE_SPLITTING_ON_STYLE_CHANGE;
}

export function decodeEdges(edgeStr: string, debug?: boolean): PathCommand[] {
  return decodeEdgesWithStyleChanges(edgeStr, debug).commands;
}

export function decodeEdgesWithStyleChanges(edgeStr: string, debug?: boolean): EdgeWithStyleChanges {
  const { commands, styleChanges, error } = decodeFlaEdgeData(edgeStr, {
    recoverSelectionErrors: true,
  });
  if (debug ?? DEBUG_EDGES) {
    if (commands.length > 0) {
      const count = (type: PathCommand['type']): number =>
        commands.filter((command) => command.type === type).length;
      console.log(`Commands: M=${count('M')} L=${count('L')} Q=${count('Q')} C=${count('C')}`);
      if (styleChanges.length > 0) {
        console.log(`Style changes: ${styleChanges.length}`);
      }
    }
    if (error) {
      console.warn(`Edge decode diagnostic: ${error}`);
    }
  }
  return error ? { commands, styleChanges, error } : { commands, styleChanges };
}

/** Parse a complete edge element from XML, returning a single edge. */
export function parseEdge(edgeElement: globalThis.Element): Edge {
  const edges = parseEdgeWithStyleChanges(edgeElement);
  return (
    edges[0] ?? {
      fillStyle0: undefined,
      fillStyle1: undefined,
      strokeStyle: undefined,
      commands: [],
    }
  );
}

/** Parse an edge element, splitting it when the style-change switch is on. */
export function parseEdgeWithStyleChanges(edgeElement: globalThis.Element): Edge[] {
  const fillStyle0Attr = edgeElement.getAttribute('fillStyle0');
  const fillStyle1Attr = edgeElement.getAttribute('fillStyle1');
  const strokeStyleAttr = edgeElement.getAttribute('strokeStyle');

  let currentFillStyle0 = fillStyle0Attr ? parseInt(fillStyle0Attr, 10) : undefined;
  let currentFillStyle1 = fillStyle1Attr ? parseInt(fillStyle1Attr, 10) : undefined;
  let currentStrokeStyle = strokeStyleAttr ? parseInt(strokeStyleAttr, 10) : undefined;

  // `cubics` is higher fidelity than `edges` when both are authored.
  const dataAttr = edgeElement.getAttribute('cubics') ?? edgeElement.getAttribute('edges') ?? '';
  const { commands, styleChanges } = decodeFlaEdgeData(dataAttr, {
    recoverSelectionErrors: true,
  });

  if (styleChanges.length === 0 || !EDGE_SPLITTING_ON_STYLE_CHANGE) {
    return [
      {
        fillStyle0: currentFillStyle0,
        fillStyle1: currentFillStyle1,
        strokeStyle: currentStrokeStyle,
        commands,
      },
    ];
  }

  const edges: Edge[] = [];
  let lastIndex = 0;

  for (const change of styleChanges) {
    if (change.commandIndex > lastIndex) {
      const segmentCommands = commands.slice(lastIndex, change.commandIndex);
      if (segmentCommands.length > 0) {
        edges.push({
          fillStyle0: currentFillStyle0,
          fillStyle1: currentFillStyle1,
          strokeStyle: currentStrokeStyle,
          commands: segmentCommands,
        });
      }
    }
    if (change.fillStyle0 !== undefined) currentFillStyle0 = change.fillStyle0;
    if (change.fillStyle1 !== undefined) currentFillStyle1 = change.fillStyle1;
    if (change.strokeStyle !== undefined) currentStrokeStyle = change.strokeStyle;
    lastIndex = change.commandIndex;
  }

  if (lastIndex < commands.length) {
    const remainingCommands = commands.slice(lastIndex);
    if (remainingCommands.length > 0) {
      edges.push({
        fillStyle0: currentFillStyle0,
        fillStyle1: currentFillStyle1,
        strokeStyle: currentStrokeStyle,
        commands: remainingCommands,
      });
    }
  }

  if (edges.length === 0) {
    return [
      {
        fillStyle0: currentFillStyle0,
        fillStyle1: currentFillStyle1,
        strokeStyle: currentStrokeStyle,
        commands: [],
      },
    ];
  }

  return edges;
}
