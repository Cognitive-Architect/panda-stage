import { describe, expect, it } from 'vitest';
import {
  decodeFlaEdgeCoordinate,
  decodeFlaEdgeData,
  FLA_EDGE_MAX_COORDINATE,
  isFlaEdgeCoordinateToken,
  tokenizeFlaEdgeData,
} from '../../src/shared/fla-edge-decoder';
import { decodeEdgesWithStyleChanges as decodeRendererEdges } from '../../src/renderer/fla-import/parser-core/edge-decoder';

/**
 * C01-C (#1622): one XFL edge decoder.
 *
 * These assertions pin the single grammar now shared by the privileged SVG
 * builder and the sandbox parser. The authored strings in the "real authored
 * records" block are copied verbatim from the repository `.fla` fixtures so a
 * regression in any of the previously separate implementations is caught here.
 */

const commandsOf = (edge: string) => decodeFlaEdgeData(edge).commands;

describe('shared XFL edge decoder: coordinates', () => {
  it.each([
    ['0', 0],
    ['440', 22],
    ['-440', -22],
    ['1.5', 0.075],
    ['#000001', 1 / 20],
    ['#000001.F0', 1.9375 / 20],
    ['#FFF086', -3962 / 20],
    ['#FFF086.FB', -3961.01953125 / 20],
    ['#81B9', 33209 / 20],
    ['not-a-coordinate', Number.NaN],
  ] as const)('decodes %s', (token, expected) => {
    if (Number.isNaN(expected)) {
      expect(decodeFlaEdgeCoordinate(token)).toBeNaN();
      return;
    }
    expect(decodeFlaEdgeCoordinate(token)).toBeCloseTo(expected, 10);
  });

  it('classifies coordinate tokens', () => {
    for (const token of ['0', '-12.5', '+3', '#ff', '#1.8', '.5']) {
      expect(isFlaEdgeCoordinateToken(token)).toBe(true);
    }
    for (const token of ['!', 'S', 'x', '#', '#zz', '']) {
      expect(isFlaEdgeCoordinateToken(token)).toBe(false);
    }
  });
});

describe('shared XFL edge decoder: tokenizing', () => {
  it('splits commands, cubic pairs and separators', () => {
    expect(tokenizeFlaEdgeData('!0 0|10 10(;1,2 3,4 5,6);')).toEqual([
      '!', '0', '0', '|', '10', '10', '(;', '1', '2', '3', '4', '5', '6', ');',
    ]);
  });
});

describe('shared XFL edge decoder: grammar', () => {
  it('decodes move and line in twips', () => {
    expect(commandsOf('!1900 1800|5300 1800')).toEqual([
      { type: 'M', x: 95, y: 90 },
      { type: 'L', x: 265, y: 90 },
    ]);
  });

  it('decodes an absolute quadratic', () => {
    expect(commandsOf('!0 0[100 100 200 200]')).toEqual([
      { type: 'M', x: 0, y: 0 },
      { type: 'Q', cx: 5, cy: 5, x: 10, y: 10 },
    ]);
  });

  it('decodes a cubic run', () => {
    expect(commandsOf('!0 0(;100 100 200 200 300 300);')).toEqual([
      { type: 'M', x: 0, y: 0 },
      { type: 'C', c1x: 5, c1y: 5, c2x: 10, c2y: 10, x: 15, y: 15 },
    ]);
  });

  it('decodes the anchored cubic form and skips the quadratic approximation', () => {
    expect(commandsOf('!0 0(10 20;100 100 200 200 300 300q1 2 3)')).toEqual([
      { type: 'M', x: 0, y: 0 },
      { type: 'C', c1x: 5, c1y: 5, c2x: 10, c2y: 10, x: 15, y: 15 },
    ]);
  });

  it('closes the subpath when it ends exactly on its start', () => {
    expect(commandsOf('!400 400|400 400')).toEqual([
      { type: 'M', x: 20, y: 20 },
      { type: 'Z' },
    ]);
  });

  it('never invents closure for a bare slash marker', () => {
    // docs/evidence/issue-742/fixtures/D-A-authored-close.fla ends this way and
    // Animate renders it empty. #745 made bare slash fail closed and migrated
    // the fixtures that had used it as closure to explicit return-to-origin
    // lines. The sandbox parser used to emit a Z here; it must not.
    expect(decodeFlaEdgeData('!1900 1800|5300 1800|3600 4400/')).toEqual({
      commands: [
        { type: 'M', x: 95, y: 90 },
        { type: 'L', x: 265, y: 90 },
        { type: 'L', x: 180, y: 220 },
      ],
      styleChanges: [],
      error: 'Unsupported bare slash command',
    });
  });

  it('closes the #745-migrated explicit return-to-origin form', () => {
    expect(commandsOf('!1900 1800|5300 1800|3600 4400|1900 1800')).toEqual([
      { type: 'M', x: 95, y: 90 },
      { type: 'L', x: 265, y: 90 },
      { type: 'L', x: 180, y: 220 },
      { type: 'L', x: 95, y: 90 },
      { type: 'Z' },
    ]);
  });

  it('reads coordinates authored on the slash marker as a straight line', () => {
    expect(commandsOf('!0 0|100 0/0 200')).toEqual([
      { type: 'M', x: 0, y: 0 },
      { type: 'L', x: 5, y: 0 },
      { type: 'L', x: 0, y: 10 },
    ]);
  });

  it('rejects a coordinate-bearing slash with no active subpath', () => {
    const decoded = decodeFlaEdgeData('/10 10');
    expect(decoded.commands).toEqual([]);
    expect(decoded.error).toBe('Malformed coordinate-bearing slash command');
  });

  it('preserves authored geometry below one pixel', () => {
    // 8 twips = 0.4 px. The former parser-side decoder dropped move/line
    // records within 0.5 px, which changed subpath topology.
    expect(commandsOf('!0 0|8 0|0 0')).toEqual([
      { type: 'M', x: 0, y: 0 },
      { type: 'L', x: 0.4, y: 0 },
      { type: 'L', x: 0, y: 0 },
      { type: 'Z' },
    ]);
  });

  it('skips unparseable and out-of-range coordinates without failing', () => {
    // Every record in this edge is unusable: the move has no coordinate and the
    // line has no active subpath to attach to.
    expect(commandsOf('!oops 0|10 10')).toEqual([]);
    const tooFar = String(FLA_EDGE_MAX_COORDINATE * 20 * 2);
    expect(decodeFlaEdgeData(`!0 0|${tooFar} 0`).commands).toEqual([
      { type: 'M', x: 0, y: 0 },
      { type: 'Z' },
    ]);
  });
});

describe('shared XFL edge decoder: selection hints', () => {
  it('reports S1..S7 as non-rendering style hints', () => {
    const decoded = decodeFlaEdgeData('!0 0S2|620 0');
    expect(decoded.error).toBeNull();
    expect(decoded.commands).toEqual([
      { type: 'M', x: 0, y: 0 },
      { type: 'L', x: 31, y: 0 },
    ]);
    expect(decoded.styleChanges).toEqual([{ commandIndex: 1, fillStyle1: 2 }]);
  });

  it.each([
    ['!0 0S0', 'Unsupported S0 edge marker'],
    ['!0 0S9', 'Unsupported mid-edge selection marker'],
    ['!0 0Sx', 'Malformed mid-edge selection marker'],
    ['!0 0S', 'Malformed mid-edge selection marker'],
  ] as const)('rejects %s', (edge, error) => {
    const decoded = decodeFlaEdgeData(edge);
    expect(decoded.error).toBe(error);
  });
});

describe('shared XFL edge decoder: budgets', () => {
  it('stops at the path-command budget', () => {
    const decoded = decodeFlaEdgeData('!0 0|10 0|20 0', { maxCommands: 2 });
    expect(decoded.commands).toHaveLength(2);
    expect(decoded.error).toBe('Shape path-command budget exceeded');
  });
});

describe('real authored edge records from repository fixtures', () => {
  const records: Array<readonly [string, number, number]> = [
    // [authored edge attribute, expected command count, expected Z count]
    ['!5820 440S2|6820 440!6820 440|6820 1740!6820 1740|5820 1740!5820 1740|5820 440', 6, 1],
    [
      '!0 0S2|620 0!620 0|620 600!620 600|0 600!0 600|0 0!0 1300|620 1300!620 1300|620 1860!620 1860|0 1860!0 1860|0 1300',
      11,
      1,
    ],
    ['!1900 1800|3600 4400!3600 4400|5300 1800!5300 1800|1900 1800', 5, 1],
    ['!1900 1800|5300 1800|3600 4400|1900 1800', 5, 1],
    ['!0 200|540 200!540 200|540 700!540 700|0 700!0 700|0 200', 6, 1],
  ];

  it.each(records)('decodes %s without diagnostics', (edge, commandCount, closeCount) => {
    const decoded = decodeFlaEdgeData(edge);
    expect(decoded.error).toBeNull();
    expect(decoded.commands).toHaveLength(commandCount);
    expect(decoded.commands.filter((command) => command.type === 'Z')).toHaveLength(closeCount);
  });
});

describe('parser adapter delegates to the shared decoder', () => {
  it.each([
    '!0 0|100 0/',
    '!1900 1800|5300 1800|3600 4400/',
    '!0 0S2|620 0',
    '!0 0(;100 100 200 200 300 300);',
    '!0 0[100 100 200 200]',
    '!0 0|8 0|0 0',
  ])('agrees for %s', (edge) => {
    const shared = decodeFlaEdgeData(edge);
    const adapter = decodeRendererEdges(edge);
    expect(adapter.commands).toEqual(shared.commands);
    expect(adapter.styleChanges).toEqual(shared.styleChanges);
  });

  it('recovers subsequent valid geometry after malformed selection markers in sandbox mode while Main stays strict (R002)', () => {
    const edge = '!0 0|100 0S9!200 200|300 300';
    const strict = decodeFlaEdgeData(edge);
    expect(strict.error).toBe('Unsupported mid-edge selection marker');
    expect(strict.commands).toEqual([
      { type: 'M', x: 0, y: 0 },
      { type: 'L', x: 5, y: 0 },
    ]);

    const recovered = decodeFlaEdgeData(edge, { recoverSelectionErrors: true });
    expect(recovered.error).toBe('Unsupported mid-edge selection marker');
    expect(recovered.commands).toEqual([
      { type: 'M', x: 0, y: 0 },
      { type: 'L', x: 5, y: 0 },
      { type: 'M', x: 10, y: 10 },
      { type: 'L', x: 15, y: 15 },
    ]);

    const adapter = decodeRendererEdges(edge);
    expect(adapter.commands).toEqual(recovered.commands);
    expect(adapter.error).toBe('Unsupported mid-edge selection marker');

    // Bare slash and budget overflow still stop decoding even in recovery mode.
    const bareSlash = decodeFlaEdgeData('!0 0|100 0/!200 200|300 300', {
      recoverSelectionErrors: true,
    });
    expect(bareSlash.error).toBe('Unsupported bare slash command');
    expect(bareSlash.commands).toHaveLength(2);

    const budget = decodeFlaEdgeData('!0 0|100 0S9!200 200|300 300', {
      maxCommands: 3,
      recoverSelectionErrors: true,
    });
    expect(budget.commands).toHaveLength(3);
  });
});
