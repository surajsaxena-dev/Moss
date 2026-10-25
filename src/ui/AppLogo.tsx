import type { IconVariant } from '@rumi/design';
import { MossMark } from './MossMark.tsx';

/**
 * The logo of Moss: the Moss leaves in a glass block (MossMark). It is
 * decorative. `live` makes it the loader of Moss. The variant and the rim
 * of the old flat icon stay for its callers; the mark follows the finish.
 */
export function AppLogo({
  size,
  live = false,
}: {
  /** Moss shows only its own logo. */
  app?: 'moss';
  size: number;
  variant?: IconVariant;
  rim?: boolean;
  live?: boolean;
}) {
  return <MossMark size={size} live={live} />;
}
