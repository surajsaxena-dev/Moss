/**
 * "Untracked" in the rail of Pulse: the requests that git does not have
 * yet, each on its own line, with a way to keep it in git and to delete it.
 * "+" makes a new request to try: it has a folder of its own, so it never
 * runs with a set of the repo.
 */
import { usePulseUi } from '../front.ts';
import type { RequestInfo } from '../repo.ts';
import { Ico } from './icons.tsx';
import { deletePaths, keepRequest, newTry } from './manage.ts';

export function Untracked({
  repoId,
  requests,
  git,
}: {
  repoId: string;
  requests: readonly RequestInfo[];
  /** The project has a git repository. */
  git: boolean;
}) {
  const page = usePulseUi((s) => s.roomPage);
  const open = usePulseUi((s) => s.roomOpen);
  return (
    <section aria-label="Untracked requests" data-testid="pulse-untracked">
      <div className="pr-rail-h is-sub">
        <span className="pr-cap" title="Requests that git does not track yet">
          <b>Untracked</b>
        </span>
        <button
          type="button"
          className="pr-btn is-ghost is-sm is-icon"
          aria-label="New request to try"
          title="New request to try"
          onClick={() => void newTry(repoId)}
          data-testid="pulse-new-try"
        >
          <Ico name="plus" size={12} />
        </button>
      </div>
      {requests.length === 0 ? (
        <p className="pr-empty pr-unt-none">
          Try a request here first. It stays out of your sets{git ? ' and out of git' : ''}.
        </p>
      ) : (
        <ul className="pr-unts">
          {requests.map((r) => {
            const on = page === 'request' && open === r.path;
            return (
              <li key={r.path} className={`pr-unt ${on ? 'is-on' : ''}`}>
                <button
                  type="button"
                  className="pr-unt-go"
                  aria-current={on ? 'true' : undefined}
                  title={r.path}
                  onClick={() => usePulseUi.setState({ roomOpen: r.path, roomPage: 'request' })}
                  data-testid={`pulse-untracked-${r.path.split('/').pop()}`}
                >
                  <small>{r.doc.method ?? '—'}</small>
                  <span className="pr-nm">{r.title}</span>
                </button>
                <span className="pr-unt-acts">
                  {git ? (
                    <button
                      type="button"
                      className="pr-btn is-ghost is-sm is-icon"
                      aria-label={`Keep ${r.title} in git`}
                      title="Keep in git"
                      onClick={() => void keepRequest(repoId, r.path)}
                      data-testid="pulse-untracked-keep"
                    >
                      <Ico name="check" size={11} stroke={2} />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="pr-btn is-ghost is-sm is-icon"
                    aria-label={`Delete ${r.title}`}
                    title="Delete"
                    onClick={() => void deletePaths(repoId, [r.path])}
                    data-testid="pulse-untracked-delete"
                  >
                    <Ico name="trash" size={12} />
                  </button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
