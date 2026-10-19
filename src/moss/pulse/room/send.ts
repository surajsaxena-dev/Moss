/**
 * The sends of the room that are more than one Send: Repeat (the same
 * request many times, one after the other, for Stats) and the check of a
 * live place. A live place never gets a Repeat, and a request that is not
 * a GET to a live place always shows its plan first (plan.ts).
 */
import { toast } from '../../../ui/toast.ts';
import { parseRequest } from '../format.ts';
import { noteRun } from '../front.ts';
import { openRequestPlan, type PlanWhere } from '../plan.ts';
import { textOf, valuesFor } from '../repo.ts';
import { placeOf, sendRequest } from '../run.ts';
import { triesStats, tryKey, useTries } from '../tries.ts';

/** True when the place has `live = true` in its file (for this request). */
export async function isLive(
  repoId: string,
  path: string,
  place = placeOf(repoId),
): Promise<boolean> {
  if (!place) return false;
  try {
    const { values } = await valuesFor(repoId, path, place);
    return values.get('live')?.trim().toLowerCase() === 'true';
  } catch {
    return false;
  }
}

/**
 * Send a request from a key or a button that does not know its place: a
 * request that is not a GET to a live place shows its plan first, also alone.
 */
export async function sendChecked(repoId: string, path: string, where?: PlanWhere): Promise<void> {
  const doc = parseRequest(await textOf(repoId, path).catch(() => ''), path);
  const method = doc.method?.toUpperCase();
  if (method && method !== 'GET' && (await isLive(repoId, path))) {
    await openRequestPlan(repoId, path, where);
    return;
  }
  noteRun(repoId, path, 'send');
  await sendRequest(repoId, path);
}

let repeating = false;

/** Send a request `times` times (at most 50), 100 ms apart. Never to a live place. */
export async function repeatRequest(repoId: string, path: string, times: number): Promise<void> {
  if (repeating) return;
  if (await isLive(repoId, path)) {
    toast('Repeat never sends to a live place. Pick another place first.', { tone: 'error' });
    return;
  }
  repeating = true;
  const n = Math.max(1, Math.min(50, Math.round(times)));
  let sent = 0;
  try {
    for (let i = 0; i < n; i++) {
      const shot = await sendRequest(repoId, path, { repeat: true });
      if (!shot) break;
      sent++;
      await new Promise((r) => window.setTimeout(r, 100));
    }
  } finally {
    repeating = false;
  }
  const s = triesStats(useTries.getState().byKey[tryKey(repoId, path)] ?? [], n);
  if (sent > 0)
    toast(
      `Sent ${sent} ${sent === 1 ? 'time' : 'times'} · p50 ${Math.round(s.p50)} ms · p95 ${Math.round(s.p95)} ms`,
    );
}
