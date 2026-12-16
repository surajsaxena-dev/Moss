/**
 * The button of a note: "Get it" for a server that Rumi can get, and "Get
 * Java 21" for the Java that a server needs. While the install runs, the
 * button gives way to the words of the progress. A second button opens the
 * Languages sheet at this language.
 */
import { Wait } from '../../ui/fx/index.ts';
import { getServer, useLsp } from '../lsp.ts';
import { pctOf } from './model.ts';
import { openLanguages } from './ui.ts';

/** What a note offers to get. */
export interface GetOffer {
  /** The id of the recipe. */
  id: string;
  /** The name of what comes, for the progress. */
  label: string;
  /** The words of the button. */
  button: string;
  /** The language that the sheet shows first. */
  language: string;
}

export function GetButtons({ offer, className = '' }: { offer: GetOffer; className?: string }) {
  const progress = useLsp((s) => s.installs[offer.id]);
  const running = progress && progress.phase !== 'failed';
  const pct = progress ? pctOf(progress) : null;
  return (
    <span className={`rumi-get ${className}`}>
      {running ? (
        <span className="rumi-get-progress" role="status" data-testid="get-progress">
          <Wait activity={progress.phase === 'download' ? 'reading' : 'running'}>
            {progress.phase === 'download'
              ? pct === null
                ? 'Downloading…'
                : `Downloading ${Math.round(pct)}%`
              : progress.phase === 'check'
                ? 'Checking the SHA-256…'
                : 'Unpacking…'}
          </Wait>
        </span>
      ) : (
        <button
          type="button"
          className="rumi-get-btn is-primary"
          onClick={() => void getServer(offer.id, offer.label)}
          data-testid="get-it"
        >
          {progress?.phase === 'failed' ? 'Try again' : offer.button}
        </button>
      )}
      <button
        type="button"
        className="rumi-get-btn"
        onClick={() => openLanguages(offer.language)}
        data-testid="get-languages"
      >
        Languages
      </button>
      {progress?.phase === 'failed' && progress.message ? (
        <span className="rumi-get-error" role="alert">
          {progress.message}
        </span>
      ) : null}
    </span>
  );
}
