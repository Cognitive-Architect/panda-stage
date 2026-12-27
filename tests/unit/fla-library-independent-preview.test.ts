import JSZip from 'jszip';
import { expect, it } from 'vitest';
import { buildRenderableTargetCatalog, buildSvgForRenderTarget } from '../../src/main/services/fla-static-snapshot-svg-builder';

it('keeps a valid sibling usable when an unrelated rig targets a folder, without hiding the actual failure', async () => {
  const archive = new JSZip();
  const art = '<DOMShape><strokes><StrokeStyle index="1"><SolidStroke weight="2"><fill><SolidColor color="#3780aa"/>' +
    '</fill></SolidStroke></StrokeStyle></strokes><edges><Edge strokeStyle="1" edges="!0 0|400 400"/></edges></DOMShape>';
  function layer(content: string, attrs = '') {
    return '<DOMLayer name="drawing"><frames><DOMFrame index="0" ' + attrs + '><elements>' +
      content + '</elements></DOMFrame></frames></DOMLayer>';
  }
  const timeline = (layers: string) => '<DOMTimeline name="scene"><layers>' + layers + '</layers></DOMTimeline>';
  function add(name: string, layers: string) {
    archive.file('LIBRARY/' + name + '.xml', '<DOMSymbolItem symbolType="graphic" name="' + name +
      '"><timeline>' + timeline(layers) + '</timeline></DOMSymbolItem>');
  }
  const instance = (name: string) => '<DOMSymbolInstance symbolType="graphic" libraryItemName="' + name + '"/>';
  archive.file('DOMDocument.xml', '<DOMDocument width="100" height="100"><timelines>' +
    timeline(layer(instance('good'))) + '</timelines></DOMDocument>');
  add('good', layer(art));
  add('broken', '<DOMLayer name="folder" layerType="folder" layerRiggingIndex="0"><frames>' +
    '<DOMFrame index="0"><elements/></DOMFrame></frames></DOMLayer>' + layer(instance('good'), 'parentLayerIndex="0"'));
  add('depends', layer(instance('broken')));
  const bytes = await archive.generateAsync({ type: 'uint8array' });
  const catalog = await buildRenderableTargetCatalog(bytes);
  if (!catalog.ok) throw Error(catalog.message);
  for (const name of ['good', 'broken', 'depends']) {
    const entry = catalog.entries.find(x => x.target.sourceLibraryItemName === name)!;
    const result = await buildSvgForRenderTarget(bytes, entry.target);
    if (name === 'good') {
      expect(result).toMatchObject({ ok: true, svg: expect.stringContaining('#3780aa') });
    } else {
      expect(entry.previewSupported).toBe(false);
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining('Rig parent') });
    }
  }
});
