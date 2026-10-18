/**
 * The status line of a request page: "● Request · staging". The dot tells the
 * last answer: green for an answer whose checks passed, red for a failed
 * check, a ring before any answer.
 */
import { isRequestPath } from './format.ts';
import { runKey, usePulse } from './run.ts';

export function RequestStatus({ repoId, path }: { repoId: string; path: string }) {
  const place = usePulse((s) => s.place[repoId] ?? null);
  const run = usePulse((s) => s.runs[runKey(repoId, path)]);
  if (!isRequestPath(path)) return null;
  const checks = run?.shot?.answer.checks ?? [];
  const tone = !run?.shot ? 'none' : checks.some((c) => c.ok === false) ? 'bad' : 'ok';
  return (
    <span className="rumi-status-item pl-status-req" data-testid="pulse-status">
      <i className={`pl-req-dot is-${tone}`} aria-hidden />
      Request{place ? ` · ${place}` : ''}
    </span>
  );
}
