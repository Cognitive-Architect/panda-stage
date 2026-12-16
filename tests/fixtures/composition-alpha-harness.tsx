import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { Group, Layer, Stage } from 'react-konva';
import type Konva from 'konva';
import { StagePartImages } from '../../src/renderer/stage/StageRenderer';
import type { StageRenderPart } from '../../src/shared/stage/render-model';

const output = document.querySelector('pre')!;

async function fill(color: string) {
  const image = new Image();
  image.src = 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="24" height="20"><rect width="24" height="20" fill="${color}"/></svg>`);
  await image.decode();
  return image;
}

async function verify() {
  const images = new Map([['bottom', await fill('#ee2211')], ['top', await fill('#1122cc')]]);
  const parts: StageRenderPart[] = ['bottom', 'top'].map((id, index) => ({
    id, slot: 'single', drawOrder: index, asset: { id, kind: 'image', name: id,
      relativePath: '', mimeType: 'image/png', width: 24, height: 20 }, sourceUrl: '',
    render: { id, assetId: id, isBackground: false, listening: false, x: 2 + index * 12, y: 2, width: 24,
      height: 20, offsetX: 0, offsetY: 0, scaleX: 1, scaleY: 1, rotationDeg: 0, opacity: 1,
      visible: true, zIndex: 0, coverScale: null },
  }));
  let stage: Konva.Stage | null = null;
  const tree = createRoot(document.querySelector('#mount')!);
  flushSync(() => tree.render(<Stage width={48} height={27} ref={node => { stage = node; }}>
    <Layer><Group opacity={0.5}>
      <StagePartImages ownerLayerId="precomposition" parts={parts} images={images} composite={true}
        scheduleLayerDraw={false} headGroup={null} visualBounds={{ x: 0, y: 0, width: 48, height: 27 }} />
    </Group></Layer>
  </Stage>));
  const site = stage as Konva.Stage | null;
  if (!site) throw new Error('No formal canvas.');
  const canvas = site.toCanvas({ pixelRatio: 1 });
  const pixels = canvas.getContext('2d')!;
  const at = (x: number, y: number) => [...pixels.getImageData(x, y, 1, 1).data];
  output.textContent = JSON.stringify({ bottom: at(6, 8), overlap: at(16, 8), top: at(29, 8), blank: at(47, 26), png: canvas.toDataURL('image/png') });
  tree.unmount();
}
void verify().catch(error => { output.textContent = 'ERROR ' + String(error); });
