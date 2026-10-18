/**
 * Pulse: a simple runner of web requests in Moss. Its requests are plain-text
 * `.http` files of the repo, so git keeps their versions. Three ways in:
 *
 * - the request page: a `.http` file opens as a page in each IDE (Page.tsx,
 *   marks.ts), with its answer woven in between the request and its checks;
 * - the quick sheet: ⌃⌘R brings it down over any room (Sheet.tsx);
 * - its own room on the rail, after Gusto (⌃⌘5, Room.tsx).
 *
 * Rumi sends each request (net.ts): only to a host that you allowed for the
 * repo, with the secrets of its vault that you allowed for that host. Moss
 * never sees a secret value; the host gets it. A set shows its plan before
 * it sends (plan.ts). The answers stay on this computer for 30 days
 * (answers.ts), never in git.
 */
import { useEffect } from 'react';
import { forgetOldAnswers } from './answers.ts';
import { watchZeal } from './front.ts';
import { startKeys } from './keys.ts';
import { startHosts } from './net.ts';
import { adoptPulseSheet } from './sheet.ts';

export { pulseCommands } from './commands.ts';
export { useZealRequest } from './front.ts';
export { HostsChip } from './Hosts.tsx';
export { HistoryPanel, PulseTools, RequestPage } from './Page.tsx';
export { PulseRoom } from './Room.tsx';
export { PulseSheet } from './Sheet.tsx';
export { ZealRequestPage } from './ZealPage.tsx';

/** Start Pulse once: its style sheet, its keys, the hosts of Rumi, the requests of Zeal, and old answers go. */
export function usePulseApp(): void {
  useEffect(() => {
    adoptPulseSheet(document);
    startKeys();
    startHosts();
    watchZeal();
    void forgetOldAnswers().catch(() => 0);
  }, []);
}
