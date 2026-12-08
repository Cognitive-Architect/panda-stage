/**
 * Single shared decoder for the XFL `Edge@edges` / `Edge@cubics` grammar.
 *
 * C01-C (#1622) retired the two parallel decoders that lived in
 * `src/renderer/fla-import/parser-core/edge-decoder.ts` and
 * `src/main/services/fla-static-snapshot-svg-builder.ts`. Both re-implemented
 * twip coordinates, hex two's-complement decoding, tokenizing and the
 * move/line/quadratic/cubic/style-change command grammar. They now call this
 * module, which is the only implementation.
 *
 * Grammar (twips, 1/20 px):
 *   `!` x y              absolute move
 *   `|` x y              absolute line
 *   `[` cx cy x y        absolute quadratic
 *   `(;` … `);`          cubic run(s): c1x c1y c2x c2y x y, repeated
 *   `(` anchor `;` … `)` alternate cubic run with an authored anchor preamble
 *   `q`/`Q`              quadratic approximation inside a cubic run — skipped
 *   `S` n                selection hint (see below), never a style change
 *   `/`                  close path; `x y` may be authored on the same marker
 *
 * Coordinates are decimal, or `#`-prefixed hex. Hex is a signed two's
 * complement integer of the authored digit width followed by an *unsigned*
 * fractional magnitude; the integer part carries the sign and the two are
 * added. The six-or-more-digit branch and the add-not-subtract rule are the
 * corrected behaviour (upstream `lifeart/fla-viewer` b14fa1d still subtracts
 * the fraction — do not reintroduce that).
 *
 * Deliberate single-rule decisions made while unifying (evidence: the 41 real
 * `Edge@edges` records extracted from the repository `.fla` fixtures decode
 * identically under both former implementations except one):
 *
 *  - Authored geometry is preserved exactly. The former renderer decoder
 *    dropped move/line records within a 0.5 px tolerance, which silently
 *    changed subpath topology; the former Main decoder used exact equality.
 *    Exact equality is the single rule now. No fixture output changed.
 *  - `/` follows the #745 verified grammar: `/<x> <y>` is an authored straight
 *    line, every other slash form fails closed. The sandbox parser used to emit
 *    a `Z` for a bare `/` while Main rejected it; inventing closure that way is
 *    wrong, because Animate renders `docs/evidence/issue-742/fixtures/
 *    D-A-authored-close.fla` (whose edge ends in a bare `/`) empty, and #745
 *    migrated the fixtures that had used `/` as closure to explicit
 *    return-to-origin lines. Bare and malformed slashes now report an error and
 *    emit no close in both pipelines.
 *  - `S1`–`S7` are validated and reported as non-rendering selection hints
 *    (#691). They are surfaced through `styleChanges` so the parser-side
 *    mid-edge style adapter keeps its contract; consumers that must not treat
 *    them as rendering input ignore that field. `S0`, non-numeric and
 *    out-of-range markers set `error`.
 *
 * `error` is diagnostic, not fatal: the caller decides whether to fail hard
 * (Main's SVG builder returns `RENDER_FAILED`) or degrade (the sandbox parser
 * keeps the commands it already produced). Once `error` is set no further
 * commands are decoded, mirroring the strict Main behaviour.
 */

export type FlaPathCommand =
  | { type: 'M'; x: number; y: number }
  | { type: 'L'; x: number; y: number }
  | { type: 'Q'; cx: number; cy: number; x: number; y: number }
  | { type: 'C'; c1x: number; c1y: number; c2x: number; c2y: number; x: number; y: number }
  | { type: 'Z' };

/** Mid-path style change recorded from an `S` selection hint. */
export interface FlaEdgeStyleChange {
  /** Index in the decoded command array where the change applies. */
  commandIndex: number;
  fillStyle0?: number;
  fillStyle1?: number;
  strokeStyle?: number;
}

export interface FlaDecodedEdges {
  commands: FlaPathCommand[];
  styleChanges: FlaEdgeStyleChange[];
  /** `null` when the edge stream decoded cleanly. */
  error: string | null;
}

export interface FlaEdgeDecodeOptions {
  /**
   * Maximum decoded path commands. Exceeding it sets a `budget` error and stops
   * decoding. Defaults to the shape path-command budget used by Main.
   */
  maxCommands?: number;
  /**
   * When `true` (sandbox inspection parser), malformed or out-of-range `S`
   * selection markers still record `error` as a diagnostic but allow decoding
   * to continue at subsequent valid geometry (R002). Slash errors (#745) and
   * command-budget overflow always stop decoding. Defaults to `false` (strict
   * fail-closed for Main rendering).
   */
  recoverSelectionErrors?: boolean;
}

/** Tokens that terminate a coordinate run. */
export const FLA_EDGE_COMMAND_TOKENS: ReadonlySet<string> = new Set([
  '!',
  '|',
  '[',
  '/',
  'S',
  'q',
  'Q',
  '(;',
  ');',
  '(',
  ')',
  ';',
]);

/** Twips per pixel. */
export const FLA_EDGE_COORDINATE_SCALE = 20;

/** Inherited absolute bound on decoded pixel coordinates; keeps input bounded. */
export const FLA_EDGE_MAX_COORDINATE = 200_000;

export const FLA_EDGE_DEFAULT_MAX_COMMANDS = 1_000_000;

const BUDGET_ERROR = 'Shape path-command budget exceeded';
const MALFORMED_SELECTION_ERROR = 'Malformed mid-edge selection marker';
const UNSUPPORTED_SELECTION_ERROR = 'Unsupported mid-edge selection marker';
const UNSUPPORTED_SELECTION_ZERO_ERROR = 'Unsupported S0 edge marker';
const BARE_SLASH_ERROR = 'Unsupported bare slash command';
const MALFORMED_SLASH_ERROR = 'Malformed coordinate-bearing slash command';

/** Decode one XFL coordinate token to pixels. Returns `NaN` when unparseable. */
export function decodeFlaEdgeCoordinate(value: string): number {
  if (value.startsWith('#')) {
    const hex = value.substring(1);
    const dotIndex = hex.indexOf('.');
    let intHex: string;
    let fracHex: string | null = null;
    if (dotIndex !== -1) {
      intHex = hex.substring(0, dotIndex);
      fracHex = hex.substring(dotIndex + 1);
    } else {
      intHex = hex;
    }
    if (intHex.length === 0) intHex = '0';
    const intPart = parseInt(intHex, 16);
    if (Number.isNaN(intPart)) return NaN;
    const numChars = intHex.length;
    let signed = intPart;
    // Only 6+ digit values carry FF sign extension; shorter values are unsigned.
    if (numChars >= 6) {
      const bitWidth = numChars * 4;
      const signBit = 1 << (bitWidth - 1);
      if (signed >= signBit) signed = signed - (1 << bitWidth);
    }
    let fracPart = 0;
    if (fracHex && fracHex.length > 0) {
      const fracValue = parseInt(fracHex, 16);
      if (!Number.isNaN(fracValue)) {
        const fracBits = fracHex.length * 4;
        fracPart = fracValue / (1 << fracBits);
      }
    }
    // The integer part carries the sign; the fractional magnitude is unsigned.
    return (signed + fracPart) / FLA_EDGE_COORDINATE_SCALE;
  }
  const parsed = parseFloat(value);
  if (Number.isNaN(parsed)) return NaN;
  return parsed / FLA_EDGE_COORDINATE_SCALE;
}

/** Split raw edge data into command and coordinate tokens. */
export function tokenizeFlaEdgeData(edgeStr: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let i = 0;
  const isCommandChar = (c: string): boolean =>
    c === '!' || c === '|' || c === '[' || c === '/' || c === 'S' || c === 'q' || c === 'Q';
  while (i < edgeStr.length) {
    const char = edgeStr[i] as string;
    if (char === '(' && i + 1 < edgeStr.length && edgeStr[i + 1] === ';') {
      if (current.trim()) tokens.push(current.trim());
      tokens.push('(;');
      current = '';
      i += 2;
      continue;
    }
    if (char === ')' && i + 1 < edgeStr.length && edgeStr[i + 1] === ';') {
      if (current.trim()) tokens.push(current.trim());
      tokens.push(');');
      current = '';
      i += 2;
      continue;
    }
    if (char === '(') {
      if (current.trim()) tokens.push(current.trim());
      tokens.push('(');
      current = '';
      i++;
      continue;
    }
    if (char === ')') {
      if (current.trim()) tokens.push(current.trim());
      tokens.push(')');
      current = '';
      i++;
      continue;
    }
    if (char === ';') {
      if (current.trim()) tokens.push(current.trim());
      tokens.push(';');
      current = '';
      i++;
      continue;
    }
    if (isCommandChar(char)) {
      if (current.trim()) tokens.push(current.trim());
      tokens.push(char);
      current = '';
      i++;
      continue;
    }
    if (char === ' ' || char === '\n' || char === '\r' || char === '\t') {
      if (current.trim()) tokens.push(current.trim());
      current = '';
      i++;
      continue;
    }
    if (char === ',') {
      if (current.trim()) tokens.push(current.trim());
      current = '';
      i++;
      continue;
    }
    current += char;
    i++;
  }
  if (current.trim()) tokens.push(current.trim());
  return tokens;
}

/** Whether a token is a well-formed coordinate (decimal or `#` hex). */
export function isFlaEdgeCoordinateToken(value: string): boolean {
  if (value.startsWith('#')) {
    return /^#(?:[0-9a-f]+(?:\.[0-9a-f]*)?|\.[0-9a-f]+)$/iu.test(value);
  }
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(value);
}

/** Decode an XFL edge attribute (`edges` or `cubics`) into path commands. */
export function decodeFlaEdgeData(
  edgeStr: string,
  options: FlaEdgeDecodeOptions = {},
): FlaDecodedEdges {
  const maxCommands = options.maxCommands ?? FLA_EDGE_DEFAULT_MAX_COMMANDS;
  const recoverSelectionErrors = options.recoverSelectionErrors === true;
  const commands: FlaPathCommand[] = [];
  const styleChanges: FlaEdgeStyleChange[] = [];
  let error: string | null = null;
  let stop = false;
  const pushCommand = (command: FlaPathCommand): void => {
    if (commands.length >= maxCommands) {
      error ??= BUDGET_ERROR;
      stop = true;
      return;
    }
    commands.push(command);
  };

  const tokens = tokenizeFlaEdgeData(edgeStr);
  let i = 0;
  let currentX = NaN;
  let currentY = NaN;
  let startX = NaN;
  let startY = NaN;

  const isCoordinateRun = (from: number): boolean => {
    for (let offset = 0; offset < 6; offset++) {
      const token = tokens[from + offset];
      if (token === undefined || FLA_EDGE_COMMAND_TOKENS.has(token)) return false;
    }
    return true;
  };

  while (i < tokens.length && !stop) {
    const token = tokens[i] as string;
    switch (token) {
      case '!': {
        if (i + 2 < tokens.length) {
          const x = decodeFlaEdgeCoordinate(tokens[i + 1] as string);
          const y = decodeFlaEdgeCoordinate(tokens[i + 2] as string);
          if (
            !Number.isFinite(x) ||
            !Number.isFinite(y) ||
            Math.abs(x) > FLA_EDGE_MAX_COORDINATE ||
            Math.abs(y) > FLA_EDGE_MAX_COORDINATE
          ) {
            i += 3;
            break;
          }
          // Preserve authored subpath boundaries; a visual epsilon changes topology.
          if (Number.isNaN(currentX) || Number.isNaN(startX) || x !== currentX || y !== currentY) {
            pushCommand({ type: 'M', x, y });
            startX = x;
            startY = y;
          }
          currentX = x;
          currentY = y;
          i += 3;
        } else {
          i++;
        }
        break;
      }
      case '|': {
        if (i + 2 < tokens.length) {
          const x = decodeFlaEdgeCoordinate(tokens[i + 1] as string);
          const y = decodeFlaEdgeCoordinate(tokens[i + 2] as string);
          if (
            !Number.isFinite(x) ||
            !Number.isFinite(y) ||
            Math.abs(x) > FLA_EDGE_MAX_COORDINATE ||
            Math.abs(y) > FLA_EDGE_MAX_COORDINATE
          ) {
            i += 3;
            break;
          }
          // Keep every authored non-zero line, even when its rendered length is tiny.
          if (!Number.isNaN(currentX) && (x !== currentX || y !== currentY)) {
            pushCommand({ type: 'L', x, y });
            currentX = x;
            currentY = y;
          }
          i += 3;
        } else {
          i++;
        }
        break;
      }
      case '[': {
        if (i + 4 < tokens.length) {
          const cx = decodeFlaEdgeCoordinate(tokens[i + 1] as string);
          const cy = decodeFlaEdgeCoordinate(tokens[i + 2] as string);
          const x = decodeFlaEdgeCoordinate(tokens[i + 3] as string);
          const y = decodeFlaEdgeCoordinate(tokens[i + 4] as string);
          if (
            !Number.isFinite(cx) ||
            !Number.isFinite(cy) ||
            !Number.isFinite(x) ||
            !Number.isFinite(y) ||
            Math.abs(cx) > FLA_EDGE_MAX_COORDINATE ||
            Math.abs(cy) > FLA_EDGE_MAX_COORDINATE ||
            Math.abs(x) > FLA_EDGE_MAX_COORDINATE ||
            Math.abs(y) > FLA_EDGE_MAX_COORDINATE
          ) {
            i += 5;
            break;
          }
          pushCommand({ type: 'Q', cx, cy, x, y });
          currentX = x;
          currentY = y;
          i += 5;
        } else {
          i++;
        }
        break;
      }
      case '(;':
      case '(': {
        i++;
        if (token === '(') {
          // Alternate form: skip the authored anchor preamble up to ';'.
          while (i < tokens.length && tokens[i] !== ';') i++;
          if (i < tokens.length && tokens[i] === ';') i++;
        }
        while (
          i < tokens.length &&
          !error &&
          tokens[i] !== 'q' &&
          tokens[i] !== 'Q' &&
          tokens[i] !== ');' &&
          tokens[i] !== ')'
        ) {
          if (i + 5 >= tokens.length) break;
          if (!isCoordinateRun(i)) break;
          const c1x = decodeFlaEdgeCoordinate(tokens[i] as string);
          const c1y = decodeFlaEdgeCoordinate(tokens[i + 1] as string);
          const c2x = decodeFlaEdgeCoordinate(tokens[i + 2] as string);
          const c2y = decodeFlaEdgeCoordinate(tokens[i + 3] as string);
          const x = decodeFlaEdgeCoordinate(tokens[i + 4] as string);
          const y = decodeFlaEdgeCoordinate(tokens[i + 5] as string);
          if (
            [c1x, c1y, c2x, c2y, x, y].some(
              (c) => !Number.isFinite(c) || Math.abs(c) > FLA_EDGE_MAX_COORDINATE,
            )
          ) {
            i += 6;
            continue;
          }
          pushCommand({ type: 'C', c1x, c1y, c2x, c2y, x, y });
          currentX = x;
          currentY = y;
          i += 6;
        }
        break;
      }
      case ';':
      case ');':
      case ')': {
        i++;
        break;
      }
      case 'q':
      case 'Q': {
        i++;
        while (
          i < tokens.length &&
          !stop &&
          tokens[i] !== ');' &&
          tokens[i] !== ')' &&
          tokens[i] !== '!' &&
          tokens[i] !== '|' &&
          tokens[i] !== '['
        ) {
          i++;
        }
        break;
      }
      case 'S': {
        if (i + 1 >= tokens.length) {
          error ??= MALFORMED_SELECTION_ERROR;
          if (!recoverSelectionErrors) stop = true;
          i++;
          break;
        }
        const selectionToken = tokens[i + 1] as string;
        if (!/^\d+$/u.test(selectionToken)) {
          error ??= MALFORMED_SELECTION_ERROR;
          if (!recoverSelectionErrors) stop = true;
          // If the next token is already a command (e.g. `S!200 200`), only
          // consume `S` so the subsequent command is not swallowed.
          i += FLA_EDGE_COMMAND_TOKENS.has(selectionToken) ? 1 : 2;
          break;
        }
        const selectionMask = Number(selectionToken);
        if (!Number.isSafeInteger(selectionMask) || selectionMask < 1 || selectionMask > 7) {
          error ??=
            selectionMask === 0 ? UNSUPPORTED_SELECTION_ZERO_ERROR : UNSUPPORTED_SELECTION_ERROR;
          if (!recoverSelectionErrors) stop = true;
          i += 2;
          break;
        }
        styleChanges.push({ commandIndex: commands.length, fillStyle1: selectionMask });
        i += 2;
        break;
      }
      case '/': {
        const xToken = tokens[i + 1];
        const yToken = tokens[i + 2];
        const nextToken = tokens[i + 3];
        const hasCoordinates =
          xToken !== undefined &&
          yToken !== undefined &&
          !FLA_EDGE_COMMAND_TOKENS.has(xToken) &&
          !FLA_EDGE_COMMAND_TOKENS.has(yToken) &&
          isFlaEdgeCoordinateToken(xToken) &&
          isFlaEdgeCoordinateToken(yToken) &&
          (nextToken === undefined || FLA_EDGE_COMMAND_TOKENS.has(nextToken));
        if (!hasCoordinates) {
          // Issue #745 verified `/<x> <y>` as an authored straight line and made
          // every other slash form fail closed. A bare `/` is not a close-path
          // marker: Animate itself renders `D-A-authored-close.fla` empty, and
          // #745 migrated the fixtures that had used it as closure to explicit
          // return-to-origin lines. Never invent closure here.
          error ??= xToken === undefined || FLA_EDGE_COMMAND_TOKENS.has(xToken)
            ? BARE_SLASH_ERROR
            : MALFORMED_SLASH_ERROR;
          stop = true;
          i++;
          break;
        }
        const x = decodeFlaEdgeCoordinate(xToken);
        const y = decodeFlaEdgeCoordinate(yToken);
        if (
          !Number.isFinite(x) ||
          !Number.isFinite(y) ||
          Math.abs(x) > FLA_EDGE_MAX_COORDINATE ||
          Math.abs(y) > FLA_EDGE_MAX_COORDINATE ||
          Number.isNaN(currentX) ||
          Number.isNaN(currentY) ||
          Number.isNaN(startX) ||
          Number.isNaN(startY)
        ) {
          error ??= MALFORMED_SLASH_ERROR;
          stop = true;
          i++;
          break;
        }
        // `/<x> <y>` is an authored straight line that keeps the active subpath.
        if (x !== currentX || y !== currentY) {
          pushCommand({ type: 'L', x, y });
          currentX = x;
          currentY = y;
        }
        i += 3;
        break;
      }
      default: {
        i++;
      }
    }
  }

  // A path that ends exactly on its subpath start is closed by the author.
  if (!stop && currentX === startX && currentY === startY) {
    const last = commands[commands.length - 1];
    if (last && last.type !== 'Z') pushCommand({ type: 'Z' });
  }

  return { commands, styleChanges, error };
}
