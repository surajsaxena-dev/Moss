import { Orb } from './fx/index.ts';
import { MossMark } from './MossMark.tsx';

/**
 * The logo of Moss: the Moss leaves in a glass block (MossMark). It is
 * decorative. `live` makes it the loader of Moss: an orb takes its place (the
 * mark stays the icon of the app and the Home button).
 */
export function AppLogo({
  size,
  live = false,
}: {
  /** Moss shows only its own logo. */
  app?: 'moss';
  size: number;
  live?: boolean;
}) {
  if (live) return <Orb activity="opening" size={size >= 40 ? 64 : 20} />;
  return <MossMark size={size} />;
}
