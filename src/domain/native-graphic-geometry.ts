import { computeNativeGraphicBoolean } from './native-graphic-boolean';
import { editNativeGraphicBoolean } from './services/NativeGraphicDefinitionService';

export { planEditableSvg } from './native-graphic-svg';

// Load Paper only at a drawing boundary. Applying a prepared edit stays synchronous.
export const nativeGraphicBoolean = editNativeGraphicBoolean.bind(null, computeNativeGraphicBoolean);
