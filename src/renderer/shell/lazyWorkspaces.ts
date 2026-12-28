import { lazySurface } from '../ui/lazySurface';

export const ProductPreviewOverlay = lazySurface(() => import('./ProductPreviewOverlay').then(module => module.ProductPreviewOverlay), p => p.embedded ? undefined : p.onClose);
export const CharacterAssemblyWorkbench = lazySurface(() => import('../features/characters/CharacterAssemblyWorkbench').then(module => module.CharacterAssemblyWorkbench));
