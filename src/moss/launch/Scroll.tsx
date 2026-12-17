/**
 * A part of the page that scrolls (an output, a diff, a file). It takes the
 * focus, so the arrow keys scroll it, and it has a name for VoiceOver.
 */
import type { HTMLAttributes, Ref } from 'react';

export function Scroll({
  label,
  innerRef,
  ...rest
}: { label: string; innerRef?: Ref<HTMLDivElement> } & HTMLAttributes<HTMLDivElement>) {
  return (
    <>
      {/* biome-ignore lint/a11y/useSemanticElements: a part of the page that scrolls */}
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a region that scrolls takes the focus, so the arrow keys can scroll it */}
      <div {...rest} ref={innerRef} tabIndex={0} role="region" aria-label={label} />
    </>
  );
}
