/**
 * The kernel chip of Threadwork, for Atman and Zeal: the name of the kernel
 * ("Python 3.13") and a dot for its state, then Interrupt and Restart. With
 * no kernel yet, it says so: a kernel starts at the first run.
 */
import { Glyph } from '../../ui/icons.tsx';
import type { Session } from '../jupyter.ts';
import { Icon } from './art.tsx';
import { kernelLabel } from './sci.ts';

/** The state of a kernel for its dot: off, idle or busy. */
export function kernelTone(session: Session | null | undefined): 'off' | 'idle' | 'busy' {
  if (!session || session.state === 'dead') return 'off';
  return session.state === 'idle' ? 'idle' : 'busy';
}

/** The state of a kernel in words, for the status line: "idle", "busy", "starting"… */
export function kernelWord(session: Session | null | undefined): string {
  if (!session) return 'starts at the first run';
  return session.state === 'dead' ? 'stopped' : session.state;
}

/** "Python 3.13 · idle", or "No kernel". */
export function kernelStatus(session: Session | null | undefined): string {
  if (!session) return 'No kernel';
  return `${kernelLabel(session.displayName, session.banner)} · ${kernelWord(session)}`;
}

export function KernelChip({
  session,
  onInterrupt,
  onRestart,
  testId,
  interruptTestId,
}: {
  session: Session | null | undefined;
  onInterrupt(): void;
  onRestart(): void;
  testId?: string;
  interruptTestId?: string;
}) {
  const tone = kernelTone(session);
  const name = session ? kernelLabel(session.displayName, session.banner) : 'No kernel';
  return (
    <span
      className={`tw-chip tw-kernel is-${tone}`}
      role="toolbar"
      aria-label={`Kernel: ${name}, ${kernelWord(session)}`}
      data-testid={testId}
    >
      <span
        className="tw-kernel-name"
        title={
          session
            ? `${session.displayName} · ${kernelWord(session)}`
            : 'No kernel yet: one starts at the first run.'
        }
      >
        <Icon name="kernel" size={13} />
        {name}
        <i className="tw-kernel-dot" aria-hidden />
      </span>
      <span className="tw-kernel-tools">
        <button
          type="button"
          className="tw-icon-btn"
          aria-label="Interrupt the kernel"
          title="Interrupt"
          disabled={tone !== 'busy'}
          onClick={onInterrupt}
          data-testid={interruptTestId}
        >
          <Glyph name="stop" size={11} />
        </button>
        <button
          type="button"
          className="tw-icon-btn"
          aria-label="Restart the kernel. Its values go away."
          title="Restart"
          disabled={tone === 'off'}
          onClick={onRestart}
        >
          <Glyph name="refresh" size={12} />
        </button>
      </span>
    </span>
  );
}
