/**
 * An error in Moss stops only the IDEs, not the window: the window shows
 * what stopped and two buttons, try again or load Moss again. (In the Rumi
 * shell this was the boundary of each window, wm/WindowBoundary.tsx.)
 */
import { Component, type ReactNode } from 'react';
import { AppLogo } from './AppLogo.tsx';
import { Glyph } from './icons.tsx';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

/** The longest text of an error that the window shows. */
const MAX_TEXT = 240;

export class Boundary extends Component<Props, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    const text =
      error.message.length > MAX_TEXT ? `${error.message.slice(0, MAX_TEXT)}…` : error.message;
    return (
      <div className="rumi-window-stopped" role="alert" data-testid="window-stopped">
        <span className="rumi-window-stopped-logo" aria-hidden>
          <AppLogo app="moss" size={56} />
        </span>
        <h3 className="rumi-window-stopped-title">Moss stopped</h3>
        <p className="rumi-window-stopped-text">
          An error stopped Moss. Try again first. A new load loses the changes that you did not
          save.
        </p>
        {text ? <code className="rumi-window-stopped-error">{text}</code> : null}
        <div className="rumi-window-stopped-actions">
          <button
            type="button"
            className="rumi-button rumi-button-quiet"
            onClick={() => window.location.reload()}
          >
            Load Moss Again
          </button>
          <button
            type="button"
            className="rumi-button"
            onClick={() => this.setState({ error: null })}
            data-testid="window-try-again"
          >
            <Glyph name="refresh" size={13} />
            Try Again
          </button>
        </div>
      </div>
    );
  }
}
