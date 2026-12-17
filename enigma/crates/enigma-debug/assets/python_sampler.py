"""The sampler of Moss: it runs a Python program and counts the stacks of its threads.

python -u moss_sampler.py --out FILE.json [--interval-ms 2] -- (FILE | -m MODULE) [ARGS...]

Moss writes this file. It uses only the standard library (Python 3.9 or later).
"""
import atexit
import json
import os
import runpy
import signal
import sys
import threading
import time

_HELPER = globals()
_RUNPY = vars(runpy)
_CWD = os.getcwd()
_PID = os.getpid()
_START = time.perf_counter()
_MAX_DEPTH = 256
_MAX_STACKS = 50000

_lock = threading.RLock()
_stop = threading.Event()
_counts = {}
_state = {
    'out': None,
    'interval': 0.002,
    'samples': 0,
    'ticks': 0,
    'began': 0.0,
    'last': 0.0,
    'seq': 0,
    'sigint': False,
    'thread': None,
    'module': None,
}


def _usage(message):
    print('moss sampler: ' + message, file=sys.stderr)
    usage = '--out FILE [--interval-ms N] -- (FILE | -m MODULE) [ARGS...]'
    print('usage: python -u moss_sampler.py ' + usage, file=sys.stderr)
    sys.exit(2)


def _options(argv):
    out = None
    interval = 2.0
    i = 0
    while i < len(argv) and argv[i] != '--':
        if argv[i] == '--out' and i + 1 < len(argv):
            out = argv[i + 1]
        elif argv[i] == '--interval-ms' and i + 1 < len(argv):
            try:
                interval = float(argv[i + 1])
            except ValueError:
                _usage('the interval is not a number')
        else:
            _usage('unknown option ' + argv[i])
        i += 2
    rest = argv[i + 1:]
    if not out:
        _usage('no --out file')
    if not rest or (rest[0] == '-m' and len(rest) < 2):
        _usage('no program')
    interval = min(max(interval, 0.5), 1000.0)
    if rest[0] == '-m':
        return out, interval, None, rest[1], rest[2:]
    return out, interval, rest[0], None, rest[1:]


def _ours(frame):
    g = frame.f_globals
    return g is _HELPER or g is _RUNPY


def _sample(me):
    frames = sys._current_frames()
    with _lock:
        for ident, top in frames.items():
            if ident == me:
                continue
            codes = []
            f = top
            while f is not None:
                if not _ours(f):
                    codes.append(f.f_code)
                f = f.f_back
            if not codes:
                continue
            if len(codes) > _MAX_DEPTH:
                codes = codes[-_MAX_DEPTH:]
            key = tuple(codes)
            if key not in _counts and len(_counts) >= _MAX_STACKS:
                key = key[-1:]
            _counts[key] = _counts.get(key, 0) + 1
            _state['samples'] += 1
        _state['ticks'] += 1
        _state['last'] = time.perf_counter()


def _loop():
    me = threading.get_ident()
    _state['began'] = time.perf_counter()
    while not _stop.wait(_state['interval']):
        _sample(me)


def _describe(code):
    name = getattr(code, 'co_qualname', None) or code.co_name
    path = code.co_filename
    if not path or path.startswith('<'):
        path = None
    elif not os.path.isabs(path):
        path = os.path.normpath(os.path.join(_CWD, path))
    return (name, path, code.co_firstlineno)


def _write():
    out = _state['out']
    if os.getpid() != _PID or not out:
        return
    with _lock:
        counts = list(_counts.items())
        samples = _state['samples']
        ticks = _state['ticks']
        span = _state['last'] - _state['began'] if ticks else 0.0
        _state['seq'] += 1
        seq = _state['seq']
    described = {}
    merged = {}
    for codes, n in counts:
        frames = []
        for code in reversed(codes):
            d = described.get(code)
            if d is None:
                d = _describe(code)
                described[code] = d
            frames.append(d)
        key = tuple(frames)
        merged[key] = merged.get(key, 0) + n
    # The mean time between two samples, as measured. A busy thread can hold
    # the GIL for longer than the interval.
    interval = span * 1000.0 / ticks if ticks and span > 0 else _state['interval'] * 1000.0
    data = {
        'interval_ms': round(interval, 4),
        'samples': samples,
        'duration_ms': round((time.perf_counter() - _START) * 1000.0, 3),
        'stacks': [
            {'frames': [{'name': a, 'file': b, 'line': c} for a, b, c in key], 'count': n}
            for key, n in merged.items()
        ],
    }
    tmp = '%s.%d.%d.tmp' % (out, _PID, seq)
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as fh:
            json.dump(data, fh, separators=(',', ':'))
        os.replace(tmp, out)
    except Exception as error:
        print('moss sampler: could not write the profile: %s' % error, file=sys.stderr)
        try:
            os.unlink(tmp)
        except OSError:
            pass


def _die(signum):
    """End the process with a signal, as the program would end without the sampler."""
    try:
        sys.stdout.flush()
        sys.stderr.flush()
    except Exception:
        pass
    signal.signal(signum, signal.SIG_DFL)
    os.kill(os.getpid(), signum)
    os._exit(128 + signum)


def _finish():
    if os.getpid() != _PID:
        return
    _stop.set()
    thread = _state['thread']
    if thread is not None and thread.is_alive() and thread is not threading.current_thread():
        thread.join(1.0)
    _write()
    if _state['sigint']:
        _die(signal.SIGINT)


def _on_term(signum, frame):
    if os.getpid() == _PID:
        _stop.set()
        _write()
    _die(signum)


def _on_int(signum, frame):
    # Write now, in case the program catches the KeyboardInterrupt and goes on.
    if os.getpid() == _PID:
        _write()
    signal.default_int_handler(signum, frame)


def _report(error):
    """Print the traceback of an error without the frames of the sampler and runpy."""
    first = None
    last = None
    tb = error.__traceback__
    while tb is not None:
        after = tb.tb_next
        if not _ours(tb.tb_frame):
            if last is None:
                first = tb
            else:
                last.tb_next = tb
            last = tb
        tb = after
    if last is not None:
        last.tb_next = None
    error.__traceback__ = first
    if first is None and _state['module'] is not None and isinstance(error, ImportError):
        print('%s: %s' % (sys.executable, error), file=sys.stderr)
        return
    sys.excepthook(type(error), error, first)


def _main(argv):
    out, interval, path, module, args = _options(argv)
    _state['out'] = os.path.abspath(out)
    _state['interval'] = interval / 1000.0
    _state['module'] = module
    if path is not None and not os.path.exists(path):
        message = "can't open file %r: [Errno 2] No such file or directory" % os.path.abspath(path)
        print('%s: %s' % (sys.executable, message), file=sys.stderr)
        sys.exit(2)
    if signal.getsignal(signal.SIGTERM) == signal.SIG_DFL:
        signal.signal(signal.SIGTERM, _on_term)
    if signal.getsignal(signal.SIGINT) is signal.default_int_handler:
        signal.signal(signal.SIGINT, _on_int)
    atexit.register(_finish)

    # sys.path[0] is the folder of the program, as with "python FILE" or "python -m MODULE".
    here = os.path.dirname(os.path.realpath(__file__))
    if sys.path and sys.path[0] and os.path.realpath(sys.path[0]) == here:
        del sys.path[0]
    if not getattr(sys.flags, 'safe_path', False):
        if module is not None:
            sys.path.insert(0, os.getcwd())
        else:
            from pkgutil import get_importer

            # A folder or a zip file with __main__.py: runpy puts it first on sys.path itself.
            if get_importer(path) is None:
                sys.path.insert(0, os.path.dirname(os.path.realpath(path)))

    thread = threading.Thread(target=_loop, name='moss-sampler', daemon=True)
    _state['thread'] = thread
    thread.start()
    try:
        if module is not None:
            sys.argv = ['-m'] + args
            runpy.run_module(module, run_name='__main__', alter_sys=True)
        else:
            path = os.path.abspath(path)
            sys.argv = [path] + args
            runpy.run_path(path, run_name='__main__')
    except SystemExit:
        raise
    except BaseException as error:
        _report(error)
        if isinstance(error, KeyboardInterrupt):
            # Python ends with SIGINT after an uncaught KeyboardInterrupt.
            # _finish does the same after the write.
            _state['sigint'] = True
        sys.exit(1)


if __name__ == '__main__':
    _main(sys.argv[1:])
