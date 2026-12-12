import type { ImageAsset } from '../models/asset';

/** Byte identities of the shipped Genesis v1 face images.
 * They survive renaming, import deduplication and cross-project copy. A
 * display name, size or placeholder flag alone is not evidence of old art. */
const bundledFaces = {
  rig: new Set([
    'ae7d1f9c9567a35235f3d18b5e7ec188e8aa209ddebee3d99191df522680ef08',
    'c7c7d9ee533efcdc90f28681021edf5fda0190ecf4c546bc952a8c522a44808f',
    'aecf775df8975426fe79419f1d09d7a23a6cdb15156407160cc1424b2ac2c70c',
  ]),
  image: new Set([
    'dc646794987d0372823714276a1ee30aaff0f1710b8db4547eb0fbfc44506979',
    '10bb1f6899334248ebd4f8be0872ca04a69bcb113f59987406058a4df56ae4f4',
    'fc0e978ac7860c8972edccb234e78940593450d67e2ce1e83a30e9ef77e9def2',
    '76049ac5c9ec9abe50e1559ef51460bcb1f92343ce562ae02ab99c8826b94cda',
    '0a2e2e62c7600987a6c1c66178f51fe4341e2e4eeba6fdb7c7b0b6cfa423fdf8',
    'f28174ba46d1a949cbd915d749a7bfa630b2763f0863d4f8ccc734c670f5df8f',
    '525ad392cb672001cef36fa295febc20beaf50b92c255e32d7a4d4c47db51ad4',
    'e3bf12984c50bc7fa21fd8f9ee23e2684a089051c9d1efe3b800a585ec846038',
    '6b15495e6e51170d43f8fe093abc310b9e264ba46dd34133c183bdb8a55c5030',
  ]),
};

export function isBundledGenesisFace(asset: ImageAsset | undefined, template: keyof typeof bundledFaces): boolean {
  return !!asset?.sha256 && bundledFaces[template].has(asset.sha256);
}
