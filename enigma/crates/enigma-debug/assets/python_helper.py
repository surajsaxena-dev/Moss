"""The debug helper of Moss for Python.

The engine of Moss starts it as the main program, with the program of the
user after "--":

    python -u moss_debug.py [--watch] [--debug] -- (FILE | -m MODULE) ARGS...

- It uses only the standard library of Python 3.9 or newer.
- It talks to the kernel through two pipes that the kernel opens: fd 3 (helper
  to kernel) and fd 4 (kernel to helper), with one JSON object on each line.
  It opens no network connection. Its children do not get the two pipes.
- The program starts only after the command "configurationDone", so the
  breakpoints are set before its first line.
- The output of the program stays on fd 1 and fd 2.
- Without --debug, the helper sets no trace function: the program runs at full
  speed. With --watch, it replaces the locks of the threading module with
  tracked locks, and it looks for deadlocks every second.
"""

import _thread
import atexit
import bisect
import bdb
import dis
import gc
import json
import linecache
import os
import re
import reprlib
import runpy
import sys
import threading
import time
import traceback
import warnings
from _queue import SimpleQueue

OUT_FD = 3
IN_FD = 4
VALUE_MAX = 2000
BLOCKED_AFTER = 5.0

HELPER = os.path.normcase(os.path.realpath(__file__))
HELPER_DIR = os.path.dirname(HELPER)
CWD = os.path.normcase(os.path.realpath(os.getcwd()))
CWD_PREFIX = CWD if CWD.endswith(os.sep) else CWD + os.sep
MAIN_IDENT = _thread.get_ident()
HELPER_GLOBALS = globals()
SITE_DIRS = (os.sep + 'site-packages' + os.sep, os.sep + 'dist-packages' + os.sep)

OPTIONS = {'debug': False, 'watch': False, 'stop_on_entry': False, 'program': None}
EXCEPTIONS = ['none']
EXIT = {'code': 0}
FLAGS = {'started': False, 'shutdown': False, 'child': False, 'fork_quiet': False}
LAST_MAIN = [None]

# LOCK guards the tables below. It is a raw lock: the watch mode never tracks it.
LOCK = _thread.allocate_lock()
STATES = {}
TIDS = {}
NEXT = {'tid': 1, 'id': 1}
FRAMES = {}
REFS = {}
BREAKS = {}
WAITS = {}
INTERNAL = set()
REPORTED = set()
CONFIG_DONE = _thread.allocate_lock()
CONFIG_DONE.acquire()
DEFERRED = object()


# ---------------------------------------------------------------------------
# Files
# ---------------------------------------------------------------------------

_CANON = {}


def canonic(name):
    """The real, absolute path of a file name, or the name itself ("<string>")."""
    c = _CANON.get(name)
    if c is None:
        if not name or (name[0] == '<' and name[-1] == '>'):
            c = name
        else:
            try:
                c = os.path.normcase(os.path.realpath(name))
            except Exception:
                c = name
        _CANON[name] = c
    return c


def _module_file(module):
    name = getattr(module, '__file__', None)
    return canonic(name) if name else None


HIDDEN = set(f for f in (HELPER, _module_file(runpy), _module_file(bdb), _module_file(threading)) if f)
_USER = {}


def hidden(c):
    """Frames of the helper, of runpy, bdb and threading, and of frozen modules."""
    return c in HIDDEN or c.startswith('<frozen ')


def is_user(c):
    """True for a file of the repo (under the working folder), not of a library."""
    v = _USER.get(c)
    if v is None:
        if not c or c[0] == '<' or c in HIDDEN:
            v = False
        elif c == OPTIONS['program']:
            v = True
        else:
            v = c.startswith(CWD_PREFIX) and not any(d in c for d in SITE_DIRS)
        _USER[c] = v
    return v


def short_path(name):
    if not name:
        return '?'
    c = canonic(name)
    return c[len(CWD_PREFIX):] if c.startswith(CWD_PREFIX) else os.path.basename(c)


# ---------------------------------------------------------------------------
# The pipes to the kernel
# ---------------------------------------------------------------------------

OUT_Q = SimpleQueue()
WRITER = {'broken': False}


def send(message):
    """Queue one message. The threads of the program never wait for the pipe."""
    if FLAGS['child']:
        return
    try:
        data = (json.dumps(message, default=str) + '\n').encode('utf-8')
    except Exception:
        return
    OUT_Q.put(data)


def reply(mid, result):
    send({'id': mid, 'ok': True, 'result': result})


def reply_error(mid, message, code='E_INVALID'):
    send({'id': mid, 'ok': False, 'error': str(message)[:VALUE_MAX], 'code': code})


def _writer():
    INTERNAL.add(_thread.get_ident())
    while True:
        item = OUT_Q.get()
        if not isinstance(item, bytes):
            # A flush mark: all messages before it are written.
            item.release()
            continue
        if WRITER['broken']:
            continue
        try:
            view = memoryview(item)
            while view:
                view = view[os.write(OUT_FD, view):]
        except OSError:
            WRITER['broken'] = True


def flush(timeout):
    mark = _thread.allocate_lock()
    mark.acquire()
    OUT_Q.put(mark)
    mark.acquire(True, timeout)


def write(fd, text):
    data = text.encode('utf-8', 'replace')
    try:
        while data:
            data = data[os.write(fd, data):]
    except OSError:
        pass


def note(text):
    write(2, text + '\n')


class CommandError(Exception):
    def __init__(self, message, code='E_INVALID'):
        Exception.__init__(self, message)
        self.code = code


def _reader():
    INTERNAL.add(_thread.get_ident())
    try:
        stream = open(IN_FD, 'rb', closefd=False)
    except OSError:
        return
    while True:
        try:
            line = stream.readline()
        except OSError:
            return
        if not line:
            # The kernel is gone: the program stops too.
            os._exit(1)
        try:
            message = json.loads(line)
        except ValueError:
            continue
        if isinstance(message, dict):
            handle(message)


def handle(message):
    mid = message.get('id')
    fn = COMMANDS.get(message.get('cmd'))
    try:
        if fn is None:
            raise CommandError('The helper does not know this command.')
        result = fn(message)
    except CommandError as e:
        reply_error(mid, e, e.code)
        return
    except Exception as e:
        reply_error(mid, '%s: %s' % (type(e).__name__, e), 'E_INTERNAL')
        return
    if result is not DEFERRED:
        reply(mid, result)


def run_job(mid, fn):
    try:
        result = fn()
    except CommandError as e:
        reply_error(mid, e, e.code)
    except BaseException as e:
        reply_error(mid, '%s: %s' % (type(e).__name__, e), 'E_INTERNAL')
    else:
        reply(mid, result)


def _job_thread(mid, fn):
    ident = _thread.get_ident()
    INTERNAL.add(ident)
    try:
        run_job(mid, fn)
    finally:
        INTERNAL.discard(ident)


def run_for(st, mid, fn):
    """Run a job in the paused thread that owns the value, else in a short helper thread."""
    if st is not None:
        with st.cond:
            if st.paused:
                st.jobs.append((mid, fn))
                st.cond.notify_all()
                return DEFERRED
    _thread.start_new_thread(_job_thread, (mid, fn))
    return DEFERRED


# ---------------------------------------------------------------------------
# Threads
# ---------------------------------------------------------------------------

class ThreadState(object):
    def __init__(self, ident, tid):
        self.ident = ident
        self.tid = tid
        self.tracer = None
        self.paused = False
        self.frames = []
        self.post_mortem = False
        self.cond = threading.Condition(_thread.allocate_lock())
        self.command = None
        self.jobs = []
        self.pause_requested = False
        self.pause_reason = 'pause'


def tid_of(ident):
    with LOCK:
        tid = TIDS.get(ident)
        if tid is None:
            tid = NEXT['tid']
            NEXT['tid'] += 1
            TIDS[ident] = tid
        return tid


def state_of(ident):
    tid = tid_of(ident)
    with LOCK:
        st = STATES.get(ident)
        if st is None:
            st = ThreadState(ident, tid)
            STATES[ident] = st
        return st


def thread_by_tid(tid):
    with LOCK:
        for ident, t in TIDS.items():
            if t == tid:
                return ident, STATES.get(ident)
    return None, None


def thread_name(ident):
    t = threading._active.get(ident)
    return t.name if t is not None else 'Thread %s' % tid_of(ident)


def user_threads():
    return [t for t in threading.enumerate() if t.ident is not None and t.ident not in INTERNAL]


def prune(alive):
    """Forget the threads that ended."""
    with LOCK:
        for ident in list(TIDS):
            st = STATES.get(ident)
            if ident not in alive and ident != MAIN_IDENT and not (st and st.paused):
                TIDS.pop(ident, None)
                STATES.pop(ident, None)


tid_of(MAIN_IDENT)


# ---------------------------------------------------------------------------
# Values
# ---------------------------------------------------------------------------

REPR = reprlib.Repr()
REPR.maxlevel = 3
REPR.maxstring = VALUE_MAX
REPR.maxother = VALUE_MAX
REPR.maxlong = VALUE_MAX
REPR.maxlist = REPR.maxtuple = 30
REPR.maxdict = REPR.maxset = REPR.maxfrozenset = REPR.maxdeque = REPR.maxarray = 20
SCALARS = (str, bytes, bytearray, int, float, complex, bool, type(None))


def short(value, limit=VALUE_MAX):
    try:
        text = REPR.repr(value)
    except Exception as e:
        text = '<repr failed: %s>' % type(e).__name__
    if len(text) > limit:
        text = text[:limit - 3] + '...'
    return text


def dunder(name):
    return isinstance(name, str) and name.startswith('__') and name.endswith('__')


def slot_names(cls):
    names = []
    for klass in getattr(cls, '__mro__', ()):
        slots = vars(klass).get('__slots__') if hasattr(klass, '__dict__') else None
        if isinstance(slots, str):
            slots = (slots,)
        for name in slots or ():
            if isinstance(name, str) and name not in names and name not in ('__dict__', '__weakref__'):
                names.append(name)
    return names


def has_children(value):
    if isinstance(value, SCALARS):
        return False
    if isinstance(value, (dict, list, tuple, set, frozenset)):
        return len(value) > 0
    try:
        attrs = getattr(value, '__dict__', None)
        if attrs is not None and hasattr(attrs, 'keys'):
            for key in attrs.keys():
                if isinstance(key, str) and not dunder(key):
                    return True
    except Exception:
        pass
    return bool(slot_names(type(value)))


def child_items(value, limit):
    if isinstance(value, dict):
        out = []
        for key, item in value.items():
            if len(out) >= limit:
                break
            out.append((short(key, 200), item))
        return out
    if isinstance(value, (list, tuple)):
        return [(str(i), value[i]) for i in range(min(len(value), limit))]
    if isinstance(value, (set, frozenset)):
        items = list(value) if len(value) <= 10000 else [x for _, x in zip(range(limit), value)]
        try:
            items.sort(key=short)
        except Exception:
            pass
        return [(str(i), x) for i, x in enumerate(items[:limit])]
    out = []
    try:
        attrs = getattr(value, '__dict__', None)
        if attrs is not None and hasattr(attrs, 'items'):
            for key, item in list(attrs.items()):
                if len(out) >= limit:
                    break
                if isinstance(key, str) and not dunder(key):
                    out.append((key, item))
    except Exception:
        pass
    for name in slot_names(type(value)):
        if len(out) >= limit:
            break
        try:
            out.append((name, getattr(value, name)))
        except AttributeError:
            pass
    return out


def new_ref(st, kind, value):
    with LOCK:
        ref = NEXT['id']
        NEXT['id'] += 1
        REFS[ref] = (st, kind, value)
        return ref


def variable(st, name, value):
    ref = new_ref(st, 'value', value) if has_children(value) else 0
    return {'name': str(name)[:VALUE_MAX], 'value': short(value), 'type': type(value).__name__, 'ref': ref}


def children(st, kind, value, limit):
    if kind == 'locals':
        items = [(k, v) for k, v in dict(value.f_locals).items() if not dunder(k)]
    elif kind == 'globals':
        items = [(k, v) for k, v in dict(value.f_globals).items() if not dunder(k)]
    else:
        items = child_items(value, limit)
    return [variable(st, name, v) for name, v in items[:limit]]


def exception_text(etype, value):
    name = getattr(etype, '__name__', None) or 'Exception'
    try:
        detail = str(value)
    except Exception:
        detail = ''
    text = name + ': ' + detail if detail else name
    return text.split('\n')[0][:VALUE_MAX]


def evaluate(st, expression, g, l):
    try:
        code = compile(expression, '<expression>', 'eval')
        value = eval(code, g, l if l is not None else g)
    except BaseException as e:
        return {'name': expression, 'value': exception_text(type(e), e), 'type': None, 'ref': 0}
    return variable(st, expression, value)


def main_globals():
    module = sys.modules.get('__main__')
    g = getattr(module, '__dict__', None)
    if isinstance(g, dict) and g is not HELPER_GLOBALS:
        return g
    return LAST_MAIN[0] if LAST_MAIN[0] is not None else {}


# ---------------------------------------------------------------------------
# Frames and pauses
# ---------------------------------------------------------------------------

def visible(frame, tb):
    """The frames of the program, the top first, without the frames of the helper."""
    entries = []
    if tb is not None:
        while tb is not None:
            entries.append((tb.tb_frame, tb.tb_lineno))
            tb = tb.tb_next
        entries.reverse()
    else:
        while frame is not None:
            entries.append((frame, frame.f_lineno))
            frame = frame.f_back
    return [(f, line) for f, line in entries if not hidden(canonic(f.f_code.co_filename))]


def column_of(frame, line):
    positions = getattr(frame.f_code, 'co_positions', None)
    if positions is None or frame.f_lasti < 0:
        return 0
    try:
        index = frame.f_lasti // 2
        for i, position in enumerate(positions()):
            if i == index:
                start, _, col, _ = position
                return col + 1 if col is not None and start == line else 0
    except Exception:
        pass
    return 0


def frame_json(fid, frame, line):
    code = frame.f_code
    c = canonic(code.co_filename)
    return {
        'id': fid,
        'name': getattr(code, 'co_qualname', None) or code.co_name,
        'file': None if c.startswith('<') else c,
        'line': line or 0,
        'column': column_of(frame, line),
        'internal': not is_user(c),
    }


def drop_ids(st):
    for key in [k for k, v in FRAMES.items() if v[0] is st]:
        del FRAMES[key]
    for key in [k for k, v in REFS.items() if v[0] is st]:
        del REFS[key]


def register(st, entries):
    with LOCK:
        drop_ids(st)
        out = []
        for f, line in entries:
            fid = NEXT['id']
            NEXT['id'] += 1
            FRAMES[fid] = (st, f, line)
            out.append((fid, f, line))
        return out


def pause_thread(st, frame, tb, reason, text):
    """Pause the current thread until a command comes. Return the command."""
    frames = register(st, visible(frame, tb))
    with st.cond:
        st.frames = frames
        st.post_mortem = tb is not None
        st.command = None
        st.jobs = []
        st.paused = True
        st.pause_requested = False
    event = {'event': 'paused', 'threadId': st.tid, 'reason': reason}
    if text:
        event['text'] = text
    send(event)
    command = None
    try:
        while True:
            with st.cond:
                while st.command is None and not st.jobs:
                    st.cond.wait()
                job = st.jobs.pop(0) if st.jobs else None
                if job is None:
                    command = st.command
                    break
            run_job(*job)
    finally:
        # Also when a signal ends the wait: the thread goes on, and its ids end.
        with st.cond:
            st.command = None
            st.paused = False
            st.frames = []
            st.jobs = []
        with LOCK:
            drop_ids(st)
        send({'event': 'resumed', 'threadId': st.tid})
    return command


def give_command(st, name):
    with st.cond:
        if not st.paused:
            return False
        st.command = 'continue' if st.post_mortem else name
        st.cond.notify_all()
        return True


def arm(match):
    """Give the running frames that match their trace function: a new breakpoint works at once."""
    current = sys._current_frames()
    with LOCK:
        states = [st for st in STATES.values() if st.tracer is not None]
    for st in states:
        f = current.get(st.ident)
        while f is not None:
            if f.f_trace is None and match(canonic(f.f_code.co_filename)):
                f.f_trace = st.tracer.trace_dispatch
            f = f.f_back


# ---------------------------------------------------------------------------
# Breakpoints
# ---------------------------------------------------------------------------

def code_lines(path):
    """The lines with code of a file, from the line tables of its code objects."""
    try:
        with open(path, 'rb') as f:
            source = f.read()
    except OSError as e:
        return None, 'Moss cannot read the file (%s).' % (e.strerror or type(e).__name__)
    try:
        code = compile(source, path, 'exec', dont_inherit=True)
    except (SyntaxError, ValueError) as e:
        return None, 'The file has a syntax error on line %s.' % getattr(e, 'lineno', '?')
    lines = set()
    todo = [code]
    while todo:
        co = todo.pop()
        for _, line in dis.findlinestarts(co):
            if line:
                lines.add(line)
        for const in co.co_consts:
            if isinstance(const, type(co)):
                todo.append(const)
    return sorted(lines), None


def log_text(message, frame):
    """The text of a log point: "{expr}" parts are evaluated, as in an f-string."""
    try:
        return str(eval('f' + repr(message), frame.f_globals, frame.f_locals))
    except Exception:
        pass
    out = []
    i = 0
    n = len(message)
    while i < n:
        ch = message[i]
        if ch in '{}' and message.startswith(ch * 2, i):
            out.append(ch)
            i += 2
            continue
        if ch == '{':
            depth = 1
            j = i + 1
            while j < n and depth:
                if message[j] == '{':
                    depth += 1
                elif message[j] == '}':
                    depth -= 1
                j += 1
            if depth == 0:
                try:
                    out.append(str(eval(message[i + 1:j - 1], frame.f_globals, frame.f_locals)))
                except Exception as e:
                    out.append('<%s>' % exception_text(type(e), e))
                i = j
                continue
        out.append(ch)
        i += 1
    return ''.join(out)


class Breakpoint(object):
    def __init__(self, file, line, condition, log):
        self.file = file
        self.line = line
        self.condition = condition.strip() if isinstance(condition, str) and condition.strip() else None
        self.log = log if isinstance(log, str) and log else None
        self.code = None

    def hit(self, frame):
        """True when the program pauses here. A log point prints and never pauses."""
        if self.condition is not None:
            try:
                if self.code is None:
                    self.code = compile(self.condition, '<condition>', 'eval')
                ok = eval(self.code, frame.f_globals, frame.f_locals)
            except Exception as e:
                note('Moss: the condition %r at %s:%d failed (%s). The program pauses there.'
                     % (self.condition, short_path(self.file), self.line, exception_text(type(e), e)))
                ok = True
            if not ok:
                return False
        if self.log is not None:
            write(1, log_text(self.log, frame) + '\n')
            return False
        return True


# ---------------------------------------------------------------------------
# The tracer of one thread
# ---------------------------------------------------------------------------

class _Never(object):
    """A stop frame that no frame is: the tracer stops only at breakpoints."""
    f_code = compile('0', '<moss>', 'eval')
    f_lineno = 0
    f_back = None


NEVER = _Never()
SKIP_EXCEPTIONS = (StopIteration, StopAsyncIteration, GeneratorExit)


def first_user_raise(frame, arg):
    """True when an exception reaches its first frame of the repo here."""
    etype, _, tb = arg
    try:
        if issubclass(etype, SKIP_EXCEPTIONS):
            return False
        if issubclass(etype, KeyboardInterrupt) and FLAGS['shutdown']:
            return False
    except TypeError:
        return False
    if not is_user(canonic(frame.f_code.co_filename)):
        return False
    t = tb.tb_next if tb is not None else None
    while t is not None:
        if is_user(canonic(t.tb_frame.f_code.co_filename)):
            return False
        t = t.tb_next
    return True


class Tracer(bdb.Bdb):
    """The debugger of one thread. The breakpoint table is shared by all threads."""

    def __init__(self, st):
        bdb.Bdb.__init__(self)
        self.st = st
        self.entry = False
        self.botframe = None
        self._set_stopinfo(NEVER, None, -1)

    def canonic(self, filename):
        return canonic(filename)

    def break_anywhere(self, frame):
        c = canonic(frame.f_code.co_filename)
        return c in BREAKS or (EXCEPTIONS[0] == 'all' and is_user(c))

    def break_here(self, frame):
        table = BREAKS.get(canonic(frame.f_code.co_filename))
        if not table:
            return False
        bp = table.get(frame.f_lineno)
        return bp is not None and bp.hit(frame)

    def stop_here(self, frame):
        if not is_user(canonic(frame.f_code.co_filename)):
            return False
        if self.entry:
            # The first line of the program: the module that runs as __main__.
            return frame.f_globals.get('__name__') == '__main__'
        if self.st.pause_requested:
            return True
        return bdb.Bdb.stop_here(self, frame)

    def dispatch_line(self, frame):
        # A line event with no line (an empty module) is no place to stop.
        stop = bool(frame.f_lineno) and self.stop_here(frame)
        # Log points print even while the thread steps.
        hit = self.break_here(frame)
        if stop or hit:
            if hit:
                reason = 'breakpoint'
            elif self.entry:
                reason = 'entry'
            elif self.st.pause_requested:
                reason = self.st.pause_reason
            else:
                reason = 'step'
            self.entry = False
            self.wait(frame, reason, None)
            if self.quitting:
                raise bdb.BdbQuit
        return self.trace_dispatch

    def dispatch_exception(self, frame, arg):
        if EXCEPTIONS[0] == 'all' and first_user_raise(frame, arg):
            self.wait(frame, 'exception', exception_text(arg[0], arg[1]))
        return self.trace_dispatch

    def user_call(self, frame, argument_list):
        pass

    def user_line(self, frame):
        pass

    def user_exception(self, frame, exc_info):
        pass

    def user_return(self, frame, return_value):
        # The thread steps: the caller needs its trace function to stop there.
        if self.stoplineno != -1:
            caller = frame.f_back
            if caller is not None and caller.f_trace is None:
                caller.f_trace = self.trace_dispatch

    def set_continue(self):
        # The trace function stays: breakpoints can come later, and pauses too.
        self._set_stopinfo(self.botframe or NEVER, None, -1)

    def wait(self, frame, reason, text):
        command = pause_thread(self.st, frame, None, reason, text)
        if command == 'next':
            self.set_next(frame)
        elif command == 'stepIn':
            self.set_step()
        elif command == 'stepOut':
            self.set_return(frame)
        else:
            self.set_continue()


def _thread_hook(frame, event, arg):
    """The first trace call of a new thread: it gets its own tracer."""
    st = state_of(_thread.get_ident())
    tracer = Tracer(st)
    st.tracer = tracer
    sys.settrace(tracer.trace_dispatch)
    return tracer.trace_dispatch(frame, event, arg)


def _thread_excepthook(args):
    if (OPTIONS['debug'] and EXCEPTIONS[0] == 'uncaught' and args.exc_traceback is not None
            and not issubclass(args.exc_type, SystemExit)):
        trace = sys.gettrace()
        sys.settrace(None)
        try:
            st = state_of(_thread.get_ident())
            pause_thread(st, None, args.exc_traceback, 'exception',
                         exception_text(args.exc_type, args.exc_value))
        finally:
            sys.settrace(trace)
    _ORIGINAL_THREAD_HOOK(args)


_ORIGINAL_THREAD_HOOK = threading.excepthook


def _breakpoint_hook(*args, **kwargs):
    """breakpoint() in the program pauses at the next line."""
    if not OPTIONS['debug']:
        return
    st = STATES.get(_thread.get_ident())
    if st is None or st.tracer is None:
        return
    st.pause_reason = 'breakpoint'
    st.pause_requested = True
    caller = sys._getframe(1)
    if caller.f_trace is None:
        caller.f_trace = st.tracer.trace_dispatch


# ---------------------------------------------------------------------------
# The watch mode: tracked locks and deadlocks
# ---------------------------------------------------------------------------

_RAW_LOCK = _thread.allocate_lock
ASSIGNED = re.compile(
    r'^\s*([A-Za-z_][\w.]*)\s*(?::[^=]*)?=\s*(?:[\w.]+\.)?'
    r'(?:Lock|RLock|Condition|Semaphore|BoundedSemaphore)\(\s*\)\s*(?:#.*)?$')


def creation_site():
    f = sys._getframe(2)
    while f is not None:
        if not hidden(canonic(f.f_code.co_filename)):
            return f.f_code.co_filename, f.f_lineno
        f = f.f_back
    return None, 0


def lock_name(lock):
    if lock._name is None:
        file, line = lock._site
        text = linecache.getline(file, line) if file else ''
        m = ASSIGNED.match(text)
        lock._name = 'lock ' + m.group(1) if m else 'the lock of %s:%d' % (short_path(file), line)
    return lock._name


class TrackedLock(object):
    """threading.Lock that knows its owner and the threads that wait for it."""
    __slots__ = ('_block', '_owner', '_site', '_name', '__weakref__')

    def __init__(self):
        self._block = _RAW_LOCK()
        self._owner = None
        self._site = creation_site()
        self._name = None

    def acquire(self, blocking=True, timeout=-1):
        if self._block.acquire(False):
            self._owner = _thread.get_ident()
            return True
        if not blocking:
            return False
        me = _thread.get_ident()
        WAITS[me] = (self, time.monotonic())
        try:
            ok = self._block.acquire(True, timeout)
        finally:
            WAITS.pop(me, None)
        if ok:
            self._owner = me
        return ok

    def release(self):
        self._owner = None
        self._block.release()

    def __enter__(self):
        return self.acquire()

    def __exit__(self, *exc):
        self.release()

    def locked(self):
        return self._block.locked()

    def _at_fork_reinit(self):
        self._block._at_fork_reinit()
        self._owner = None

    def __repr__(self):
        return '<%s %s>' % ('locked' if self.locked() else 'unlocked', lock_name(self))


class TrackedRLock(object):
    """threading.RLock that knows its owner and the threads that wait for it."""
    __slots__ = ('_block', '_owner', '_count', '_site', '_name', '__weakref__')

    def __init__(self, *args, **kwargs):
        self._block = _RAW_LOCK()
        self._owner = None
        self._count = 0
        self._site = creation_site()
        self._name = None

    def acquire(self, blocking=True, timeout=-1):
        me = _thread.get_ident()
        if self._owner == me:
            self._count += 1
            return True
        if self._block.acquire(False):
            self._owner = me
            self._count = 1
            return True
        if not blocking:
            return False
        WAITS[me] = (self, time.monotonic())
        try:
            ok = self._block.acquire(True, timeout)
        finally:
            WAITS.pop(me, None)
        if ok:
            self._owner = me
            self._count = 1
        return ok

    __enter__ = acquire

    def release(self):
        if self._owner != _thread.get_ident():
            raise RuntimeError('cannot release un-acquired lock')
        self._count -= 1
        if not self._count:
            self._owner = None
            self._block.release()

    def __exit__(self, *exc):
        self.release()

    def locked(self):
        return self._block.locked()

    def _is_owned(self):
        return self._owner == _thread.get_ident()

    def _release_save(self):
        if self._count == 0:
            raise RuntimeError('cannot release un-acquired lock')
        state = (self._count, self._owner)
        self._count = 0
        self._owner = None
        self._block.release()
        return state

    def _acquire_restore(self, state):
        if not self._block.acquire(False):
            me = _thread.get_ident()
            WAITS[me] = (self, time.monotonic())
            try:
                self._block.acquire()
            finally:
                WAITS.pop(me, None)
        self._count, self._owner = state

    def _recursion_count(self):
        return self._count if self._owner == _thread.get_ident() else 0

    def _at_fork_reinit(self):
        self._block._at_fork_reinit()
        self._owner = None
        self._count = 0

    def __repr__(self):
        return '<%s %s>' % ('locked' if self.locked() else 'unlocked', lock_name(self))


def find_cycles(min_wait=0.0):
    """The cycles of the graph thread -> lock -> owner thread."""
    now = time.monotonic()
    edges = {}
    for ident, (lock, since) in list(WAITS.items()):
        owner = lock._owner
        if owner is not None and now - since >= min_wait:
            edges[ident] = (owner, lock, since)
    cycles = []
    done = set()
    for start in edges:
        if start in done:
            continue
        path = []
        index = {}
        node = start
        while node in edges and node not in index and node not in done:
            index[node] = len(path)
            path.append(node)
            node = edges[node][0]
        if node in index:
            cycles.append(path[index[node]:])
        done.update(path)
    return cycles, edges


def wait_site(frame):
    """The frame of the program where a thread waits."""
    first = None
    while frame is not None:
        c = canonic(frame.f_code.co_filename)
        if not hidden(c):
            if is_user(c):
                return (None if c.startswith('<') else c), frame.f_lineno
            if first is None:
                first = ((None if c.startswith('<') else c), frame.f_lineno)
        frame = frame.f_back
    return first or (None, 0)


def cycle_json(cycle, edges):
    current = sys._current_frames()
    links = []
    for ident in cycle:
        owner, lock, _ = edges[ident]
        file, line = wait_site(current.get(ident))
        links.append({
            'threadId': tid_of(ident),
            'thread': thread_name(ident),
            'waitsFor': lock_name(lock),
            'heldBy': tid_of(owner),
            'file': file,
            'line': line,
        })
    return links


def look_for_deadlocks():
    cycles, edges = find_cycles(0.5)
    if not cycles:
        return
    # A second look: a cycle that a lock just left is not a deadlock.
    time.sleep(0.05)
    again, _ = find_cycles(0.5)
    still = set(frozenset(c) for c in again)
    for cycle in cycles:
        if frozenset(cycle) not in still:
            continue
        key = frozenset((ident, id(edges[ident][1])) for ident in cycle)
        if key in REPORTED:
            continue
        REPORTED.add(key)
        send({'event': 'deadlock', 'cycle': cycle_json(cycle, edges)})


def patch_locks():
    threading.Lock = TrackedLock
    threading.RLock = TrackedRLock


def _monitor():
    """Tell the kernel when threads start or end, and look for deadlocks in the watch mode."""
    INTERNAL.add(_thread.get_ident())
    # The first look is before the program starts: its first threads are a change too.
    known = frozenset([MAIN_IDENT])
    tick = 0
    while True:
        time.sleep(0.25)
        tick += 1
        try:
            threads = threading.enumerate()
            alive = set(t.ident for t in threads)
            current = frozenset(i for i in alive if i not in INTERNAL)
            if current != known:
                # New threads get their ids in the order of their start.
                for t in threads:
                    if t.ident is not None and t.ident not in INTERNAL:
                        tid_of(t.ident)
                prune(alive)
                send({'event': 'threads'})
            known = current
            if OPTIONS['watch'] and tick % 4 == 0:
                look_for_deadlocks()
        except Exception:
            pass


# ---------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------

def cmd_set_breakpoints(m):
    path = str(m.get('file') or '')
    c = canonic(path)
    lines, problem = code_lines(path)
    table = {}
    results = []
    for b in m.get('breakpoints') or []:
        want = int(b.get('line') or 0)
        if lines is None:
            results.append({'line': want, 'verified': False, 'message': problem})
            continue
        i = bisect.bisect_left(lines, want)
        if i >= len(lines):
            results.append({'line': want, 'verified': False,
                            'message': 'No code is on this line or after it.'})
            continue
        at = lines[i]
        table[at] = Breakpoint(c, at, b.get('condition'), b.get('logMessage'))
        results.append({'line': at, 'verified': True})
    with LOCK:
        if table:
            BREAKS[c] = table
        else:
            BREAKS.pop(c, None)
    if table:
        arm(lambda name: name == c)
    return results


def cmd_set_exceptions(m):
    mode = m.get('mode')
    if mode not in ('none', 'uncaught', 'all'):
        raise CommandError('The mode is "none", "uncaught" or "all".')
    EXCEPTIONS[0] = mode
    if mode == 'all':
        arm(is_user)
    return None


def cmd_configuration_done(m):
    if not FLAGS['started']:
        FLAGS['started'] = True
        OPTIONS['stop_on_entry'] = bool(m.get('stopOnEntry'))
        CONFIG_DONE.release()
    return None


def thread_state(ident, st, frame, now, blocked):
    if st is not None and st.paused:
        return 'paused', None
    wait = WAITS.get(ident)
    if wait is not None:
        lock, since = wait
        owner = lock._owner
        holder = thread_name(owner) if owner is not None else 'no thread'
        waited = now - since
        if waited >= BLOCKED_AFTER or ident in blocked:
            return 'blocked', 'waits %d s for %s, held by %s' % (int(waited), lock_name(lock), holder)
        return 'waiting', 'waits for %s, held by %s' % (lock_name(lock), holder)
    if frame is not None:
        queue_module = sys.modules.get('queue')
        files = (_module_file(threading), _module_file(queue_module) if queue_module else None)
        if canonic(frame.f_code.co_filename) in files:
            return 'waiting', None
    return 'running', None


def cmd_threads(m):
    now = time.monotonic()
    current = sys._current_frames()
    blocked = set()
    if OPTIONS['watch']:
        for cycle in find_cycles()[0]:
            blocked.update(cycle)
    out = []
    for t in user_threads():
        ident = t.ident
        state, detail = thread_state(ident, STATES.get(ident), current.get(ident), now, blocked)
        item = {'id': tid_of(ident), 'name': t.name, 'state': state}
        if detail:
            item['detail'] = detail
        out.append(item)
    out.sort(key=lambda x: x['id'])
    return out


def cmd_stack(m):
    ident, st = thread_by_tid(int(m.get('threadId') or 0))
    if ident is None:
        raise CommandError('No thread has this id.', 'E_NOT_FOUND')
    if st is not None and st.paused:
        frames = list(st.frames)
    else:
        f = sys._current_frames().get(ident)
        if f is None:
            raise CommandError('The thread ended.', 'E_NOT_FOUND')
        # A thread that runs: a snapshot of where it is now.
        frames = register(st or state_of(ident), visible(f, None))
    levels = int(m.get('levels') or 0)
    if levels > 0:
        frames = frames[:levels]
    return [frame_json(fid, f, line) for fid, f, line in frames]


def frame_entry(fid):
    with LOCK:
        entry = FRAMES.get(int(fid) if fid is not None else 0)
    if entry is None:
        raise CommandError('No frame has this id. Frames are valid until the thread goes on.',
                           'E_NOT_FOUND')
    return entry


def cmd_scopes(m):
    st, f, _ = frame_entry(m.get('frameId'))
    return [
        {'name': 'Locals', 'ref': new_ref(st, 'locals', f), 'expensive': False},
        {'name': 'Globals', 'ref': new_ref(st, 'globals', f), 'expensive': True},
    ]


def cmd_variables(m):
    ref = int(m.get('ref') or 0)
    limit = max(1, min(int(m.get('max') or 100), 10000))
    with LOCK:
        entry = REFS.get(ref)
    if entry is None:
        raise CommandError('No value has this ref. Refs are valid until the thread goes on.',
                           'E_NOT_FOUND')
    st, kind, value = entry
    return run_for(st, m.get('id'), lambda: children(st, kind, value, limit))


def cmd_evaluate(m):
    expression = str(m.get('expression') or '')
    fid = m.get('frameId')
    if fid is None:
        with LOCK:
            for key in [k for k, v in REFS.items() if v[0] is None]:
                del REFS[key]
        return run_for(None, m.get('id'), lambda: evaluate(None, expression, main_globals(), None))
    st, f, _ = frame_entry(fid)
    return run_for(st, m.get('id'), lambda: evaluate(st, expression, f.f_globals, f.f_locals))


def cmd_continue(m):
    tid = m.get('threadId')
    if tid is None:
        with LOCK:
            states = list(STATES.values())
    else:
        ident, st = thread_by_tid(int(tid))
        if ident is None:
            raise CommandError('No thread has this id.', 'E_NOT_FOUND')
        states = [st] if st is not None else []
    for st in states:
        give_command(st, 'continue')
    return None


def step_command(name):
    def run(m):
        _, st = thread_by_tid(int(m.get('threadId') or 0))
        if st is None or not give_command(st, name):
            raise CommandError('The thread runs. Pause it first.', 'E_CONFLICT')
        return None
    return run


def cmd_pause(m):
    if not OPTIONS['debug']:
        raise CommandError('Pause works only in the debug mode.', 'E_UNAVAILABLE')
    tid = m.get('threadId')
    if tid is None:
        with LOCK:
            states = [st for st in STATES.values() if st.tracer is not None]
    else:
        _, st = thread_by_tid(int(tid))
        if st is None or st.tracer is None:
            raise CommandError('Moss cannot pause this thread.', 'E_NOT_FOUND')
        states = [st]
    current = sys._current_frames()
    for st in states:
        if st.paused:
            continue
        st.pause_reason = 'pause'
        st.pause_requested = True
        f = current.get(st.ident)
        while f is not None:
            if f.f_trace is None and is_user(canonic(f.f_code.co_filename)):
                f.f_trace = st.tracer.trace_dispatch
            f = f.f_back
    return None


def cmd_deadlocks(m):
    cycles, edges = find_cycles()
    return [{'cycle': cycle_json(cycle, edges)} for cycle in cycles]


GC = {'total': 0.0, 'start': None}
METRICS = {'at': None, 'gc': 0.0}


def _gc_callback(phase, info):
    if phase == 'start':
        GC['start'] = time.perf_counter()
    elif GC['start'] is not None:
        GC['total'] += time.perf_counter() - GC['start']
        GC['start'] = None


def rss_mb():
    try:
        with open('/proc/self/statm') as f:
            return int(f.read().split()[1]) * os.sysconf('SC_PAGE_SIZE') / 1048576.0
    except Exception:
        pass
    try:
        import resource
        peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        # macOS counts bytes, Linux counts kilobytes.
        return peak / 1048576.0 if sys.platform == 'darwin' else peak / 1024.0
    except Exception:
        return None


def cmd_metrics(m):
    now = time.perf_counter()
    share = None
    if METRICS['at'] is not None and now > METRICS['at']:
        share = min(1.0, max(0.0, (GC['total'] - METRICS['gc']) / (now - METRICS['at'])))
    METRICS['at'] = now
    METRICS['gc'] = GC['total']
    return {
        'loopDelayMs': None,
        'loopUse': None,
        'gcShare': share,
        'heapMb': None,
        'rssMb': rss_mb(),
        'threads': len(user_threads()),
        'requests': None,
        'cpuMs': time.process_time() * 1000.0,
    }


COMMANDS = {
    'setBreakpoints': cmd_set_breakpoints,
    'setPauseOnExceptions': cmd_set_exceptions,
    'configurationDone': cmd_configuration_done,
    'threads': cmd_threads,
    'stack': cmd_stack,
    'scopes': cmd_scopes,
    'variables': cmd_variables,
    'evaluate': cmd_evaluate,
    'continue': cmd_continue,
    'next': step_command('next'),
    'stepIn': step_command('stepIn'),
    'stepOut': step_command('stepOut'),
    'pause': cmd_pause,
    'deadlocks': cmd_deadlocks,
    'metrics': cmd_metrics,
}


# ---------------------------------------------------------------------------
# The run of the program
# ---------------------------------------------------------------------------

def exit_code(e):
    code = e.code
    if code is None:
        return 0
    if isinstance(code, int):
        return code % 256
    # Python prints any other value and exits with 1.
    note(str(code))
    return 1


def user_traceback(tb):
    while tb is not None and hidden(canonic(tb.tb_frame.f_code.co_filename)):
        tb = tb.tb_next
    return tb


def remember_main(tb):
    """Keep the globals of the program for evaluations after its end."""
    program = OPTIONS['program']
    while tb is not None:
        g = tb.tb_frame.f_globals
        if g.get('__name__') == '__main__' and g is not HELPER_GLOBALS:
            LAST_MAIN[0] = g
            if program is None or canonic(tb.tb_frame.f_code.co_filename) == program:
                return
        tb = tb.tb_next


def run_program(path, module):
    if OPTIONS['debug']:
        st = state_of(MAIN_IDENT)
        tracer = Tracer(st)
        st.tracer = tracer
        if OPTIONS['stop_on_entry']:
            tracer.entry = True
            tracer._set_stopinfo(None, None)
        threading.settrace(_thread_hook)
        sys.settrace(tracer.trace_dispatch)
    try:
        if module is None:
            runpy.run_path(path, run_name='__main__')
        else:
            runpy.run_module(module, run_name='__main__', alter_sys=True)
        return 0
    except SystemExit as e:
        return exit_code(e)
    except BaseException as e:
        sys.settrace(None)
        tb = user_traceback(e.__traceback__)
        remember_main(tb)
        if OPTIONS['debug'] and EXCEPTIONS[0] == 'uncaught' and not isinstance(e, KeyboardInterrupt):
            pause_thread(state_of(MAIN_IDENT), None, tb, 'exception', exception_text(type(e), e))
        # The traceback starts at the program, as when Python runs the file itself.
        e.__traceback__ = tb
        try:
            sys.excepthook(type(e), e, tb)
        except Exception:
            traceback.print_exception(type(e), e, tb)
        return 130 if isinstance(e, KeyboardInterrupt) else 1
    finally:
        sys.settrace(None)
        FLAGS['shutdown'] = True


def _on_exit():
    if FLAGS['child']:
        return
    send({'event': 'exited', 'code': EXIT['code']})
    flush(2.0)


def _before_fork():
    # Python 3.12 and newer warn when a process with threads forks. The threads
    # of the helper do not count: the warning stays only for a program with threads.
    if len(user_threads()) <= 1 and not FLAGS['fork_quiet']:
        FLAGS['fork_quiet'] = True
        warnings.filterwarnings('ignore', message=r'This process \(pid=\d+\) is multi-threaded',
                                category=DeprecationWarning)


def _after_fork():
    """A forked child runs without the debugger: only the first process talks to the kernel."""
    # Another thread of the helper can hold the lock at the fork.
    LOCK._at_fork_reinit()
    FLAGS['child'] = True
    OPTIONS['debug'] = False
    EXCEPTIONS[0] = 'none'
    BREAKS.clear()
    sys.settrace(None)
    threading.settrace(None)
    for fd in (OUT_FD, IN_FD):
        try:
            os.close(fd)
        except OSError:
            pass


def parse(argv):
    flags = set()
    i = 0
    while i < len(argv) and argv[i] != '--':
        flags.add(argv[i])
        i += 1
    rest = argv[i + 1:]
    if not rest or (rest[0] == '-m' and len(rest) < 2):
        raise SystemExit('moss_debug: give the program after "--".')
    if rest[0] == '-m':
        return flags, None, rest[1], rest[2:]
    return flags, rest[0], None, rest[1:]


def main():
    flags, path, module, args = parse(sys.argv[1:])
    OPTIONS['debug'] = '--debug' in flags
    OPTIONS['watch'] = '--watch' in flags
    for fd in (OUT_FD, IN_FD):
        try:
            os.set_inheritable(fd, False)
        except OSError:
            pass
    _thread.start_new_thread(_writer, ())
    _thread.start_new_thread(_reader, ())
    _thread.start_new_thread(_monitor, ())
    gc.callbacks.append(_gc_callback)
    atexit.register(_on_exit)
    if hasattr(os, 'register_at_fork'):
        os.register_at_fork(before=_before_fork, after_in_child=_after_fork)
    send({'event': 'ready', 'pid': os.getpid(), 'python': list(sys.version_info[:3])})
    CONFIG_DONE.acquire()

    if module is None:
        OPTIONS['program'] = canonic(os.path.abspath(path))
        sys.argv = [path] + args
        folder = os.path.dirname(os.path.realpath(path))
    else:
        sys.argv = [module] + args
        folder = os.getcwd()
    _USER.clear()
    if not getattr(sys.flags, 'safe_path', False):
        if sys.path and canonic(sys.path[0]) == HELPER_DIR:
            sys.path[0] = folder
        else:
            sys.path.insert(0, folder)
    if OPTIONS['watch']:
        patch_locks()
    threading.excepthook = _thread_excepthook
    sys.breakpointhook = _breakpoint_hook
    EXIT['code'] = run_program(path, module)
    sys.exit(EXIT['code'])


if __name__ == '__main__':
    try:
        main()
    except SystemExit:
        raise
    except BaseException:
        traceback.print_exc()
        EXIT['code'] = 1
        sys.exit(1)
