/**
 * Moss's own client of Enigma, the engine. The screens import from here:
 * `kernel` (calls, events, state), `KernelCallError`, and the small helpers
 * that were once the job of the desktop around Moss.
 */
export { type ConnectOptions, EngineClient, type KernelState, kernel } from './client.ts';
export { enigmaToken, isTauri } from './detect.ts';
export { KernelCallError } from './errors.ts';
export { type AppParams, openApp, openUrl, setAppOpener } from './open.ts';
export {
  type EngineTask,
  endTask,
  onTaskStop,
  putTask,
  requestStop,
  type TaskInput,
  useEngineTasks,
} from './tasks.ts';
export type { KernelEvent } from './transport.ts';
export { workerUrl } from './trusted.ts';
export { Turns } from './turns.ts';
export { enableWindowDrag } from './window.ts';
