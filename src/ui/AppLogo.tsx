import type { IconVariant } from '@rumi/design';
import { AppIcon } from './icons.tsx';

/** The logo of Moss: its app icon of @rumi/design (APP_ICONS.moss). It is decorative. */
export function AppLogo({
  size,
  variant = 'default',
  rim = false,
}: {
  /** Moss shows only its own logo. */
  app?: 'moss';
  size: number;
  variant?: IconVariant;
  rim?: boolean;
}) {
  return <AppIcon name="moss" size={size} variant={variant} rim={rim} />;
}
