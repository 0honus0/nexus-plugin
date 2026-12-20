import { useInputScale } from '../src/browser/use-input-scale.mjs';
import { usePinchZoom } from '../src/browser/use-pinch-zoom.mjs';

// Node tests use the same gesture handling without loading the Vue component bundle.
export const inputScaleService = { useInputScale, usePinchZoom };
