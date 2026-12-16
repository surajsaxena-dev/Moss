/**
 * The four modes, each with its words, and why Moss decides: the kernel checks each change and
 * each command in every mode, and the assistant never decides.
 */
import { modeOfSession, type Thread } from './model.ts';
import { MODE_INFO, MODES } from './modes.ts';
import { PathIcon } from './parts.tsx';

export function ModesView({ thread }: { thread: Thread | null }) {
  const mode = modeOfSession(thread?.session ?? {});
  return (
    <div className="ai-body-in" data-testid="ai-modes">
      <h2 className="ai-h2">The four modes</h2>
      <p className="ai-sub">
        From careful to on its own. You set the mode of a session in its chooser.
      </p>
      <div className="ai-modes">
        {MODES.map((m) => (
          <div
            key={m}
            className={`ai-mrow${m === mode ? ' is-on' : ''}`}
            aria-current={m === mode ? 'true' : undefined}
            data-testid={`ai-mrow-${m}`}
          >
            <span className="ai-mi" aria-hidden>
              <PathIcon d={MODE_INFO[m].icon} />
            </span>
            <div>
              <strong>{MODE_INFO[m].label}</strong>
              <p>{MODE_INFO[m].long}</p>
              <small>{MODE_INFO[m].note}</small>
            </div>
          </div>
        ))}
      </div>
      <div className="ai-decides">
        <span className="ai-mi" aria-hidden>
          <PathIcon d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6l7-3z" />
        </span>
        <div>
          <strong>Moss decides, never the assistant</strong>
          <p>
            The kernel of Moss checks each change and each command, in every mode. The own auto
            modes of the assistants stay off. A copy of a session starts in Ask.
          </p>
        </div>
      </div>
    </div>
  );
}
