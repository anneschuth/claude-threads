/**
 * UI entry point - exports startUI() function
 */
import { createUIProvider, type UIProvider, type StartUIOptions } from './providers/index.js';

export type { UIProvider, StartUIOptions };

export async function startUI(options: StartUIOptions): Promise<UIProvider> {
  return createUIProvider(options);
}
