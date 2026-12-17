//! The helper of the Variable Explorer, for IPython kernels.
//!
//! Moss runs this code once in a kernel, in silence (no output and no
//! history). It adds one hidden name, `_moss_vx`, that `%who` and the
//! explorer do not show. Moss then reads the variables with a user expression
//! of an empty, silent request: `_moss_vx.listing()` or
//! `_moss_vx.detail("name")`. The result comes back as "application/json".
//!
//! - The explorer shows the names that do not start with "_", and not
//!   modules, functions or classes (as Spyder does).
//! - A value shows as a short text (reprlib). A table (pandas), an array
//!   (NumPy) or a collection shows its first 200 rows.
//! - With previews (the cards of the explorer), each value also gets a small
//!   preview: up to 60 numbers of a list of numbers, the first 2 rows and 4
//!   columns of a table, or a short text. A preview never holds more than that.
//! - Moss also asks for the listing (with no previews) in each run of the
//!   console, as a user expression of the run itself: the run river keeps the
//!   values after each run.
//!
//! This is the helper of Rumi, line by line. Only its names changed
//! (`_rumi_vx` is `_moss_vx`, "Rumi could not" is "Moss could not", and the
//! `__repr__` of its wrapper says "moss").

/// The Python code of the helper.
pub const VARIABLES_HELPER: &str = r#"
def _moss_setup():
    import json, math, reprlib, types
    ip = get_ipython()
    r = reprlib.Repr()
    r.maxstring = 120
    r.maxother = 120
    r.maxlist = 8
    r.maxtuple = 8
    r.maxdict = 8
    r.maxset = 8
    r.maxlevel = 2
    skip = (types.ModuleType, types.FunctionType, types.BuiltinFunctionType, types.MethodType, type)

    class Out:
        def __init__(self, value):
            self.value = value
        def _repr_json_(self):
            return self.value
        def __repr__(self):
            return 'moss'

    def short(v):
        try:
            mod = type(v).__module__ or ''
            s = repr(v) if mod.startswith(('numpy', 'pandas')) else r.repr(v)
        except Exception as e:
            s = '<repr failed: %s>' % type(e).__name__
        return ' '.join(s.split())[:200]

    def size(v):
        try:
            shape = getattr(v, 'shape', None)
            if isinstance(shape, tuple):
                return ' x '.join(str(int(n)) for n in shape) or '1'
            if hasattr(v, '__len__'):
                return str(len(v))
        except Exception:
            pass
        return '1'

    def cell(x):
        if x is None or isinstance(x, (bool, int, float)):
            try:
                json.dumps(x, allow_nan=False)
                return x
            except Exception:
                return str(x)
        return short(x)

    def table(columns, index, rows):
        return {'kind': 'table', 'columns': columns, 'index': index, 'rows': rows}

    def names():
        ns = ip.user_ns
        hidden = ip.user_ns_hidden
        out = []
        for name in sorted(ns):
            if name.startswith('_') or name in hidden:
                continue
            if isinstance(ns[name], skip):
                continue
            out.append(name)
            if len(out) >= 500:
                break
        return out

    def nums(values):
        out = []
        for x in values:
            f = float(x)
            if not math.isfinite(f):
                return None
            out.append(f)
        return {'kind': 'nums', 'values': out} if len(out) > 1 else None

    def preview(v):
        try:
            mod = type(v).__module__ or ''
            if mod.startswith('pandas') and hasattr(v, 'columns') and hasattr(v, 'itertuples'):
                head = v.head(2)
                return {'kind': 'table', 'columns': [str(c)[:16] for c in head.columns][:4],
                        'rows': [[short(x)[:14] for x in row[:4]] for row in head.itertuples(index=False, name=None)]}
            arr = v.to_numpy() if mod.startswith('pandas') and hasattr(v, 'to_numpy') else v
            if (mod.startswith(('numpy', 'pandas')) and getattr(arr, 'ndim', 0) == 1
                    and getattr(getattr(arr, 'dtype', None), 'kind', '') in 'iufb' and len(arr) > 1):
                step = max(1, len(arr) // 60)
                return nums(arr[::step][:60].tolist())
            if isinstance(v, (list, tuple)) and 1 < len(v) and all(
                    isinstance(x, (int, float)) and not isinstance(x, bool) for x in v[:200]):
                step = max(1, len(v) // 60)
                return nums(list(v[::step][:60]))
            if isinstance(v, (bool, int, float, complex, str, bytes)) or mod.startswith(('datetime', 'pandas._libs', 'decimal')):
                return {'kind': 'text', 'text': short(v)[:60]}
        except Exception:
            return None
        return None

    def listing(with_preview=False):
        ns = ip.user_ns
        rows = []
        for name in names():
            v = ns[name]
            t = type(v)
            row = {'name': name, 'type': t.__name__, 'module': t.__module__ or '', 'size': size(v), 'value': short(v)}
            if with_preview and len(rows) < 120:
                row['preview'] = preview(v)
            rows.append(row)
        return Out(rows)

    def detail(name):
        ns = ip.user_ns
        if name not in ns:
            return Out({'name': name, 'missing': True})
        v = ns[name]
        t = type(v)
        out = {'name': name, 'type': t.__name__, 'module': t.__module__ or '', 'size': size(v)}
        mod = out['module']
        try:
            if mod.startswith('pandas') and hasattr(v, 'columns') and hasattr(v, 'itertuples'):
                head = v.head(200)
                out.update(table([str(c) for c in head.columns][:100], [str(i) for i in head.index],
                                 [[cell(x) for x in row[:100]] for row in head.itertuples(index=False, name=None)]))
            elif mod.startswith('pandas') and hasattr(v, 'to_frame'):
                head = v.head(200)
                out.update(table([str(v.name) if v.name is not None else 'value'], [str(i) for i in head.index],
                                 [[cell(x)] for x in head.tolist()]))
            elif mod.startswith('numpy') and hasattr(v, 'ndim') and hasattr(v, 'tolist'):
                if v.ndim == 0:
                    out.update({'kind': 'text', 'text': repr(v.item())})
                elif v.ndim == 1:
                    part = v[:200].tolist()
                    out.update(table(['value'], [str(i) for i in range(len(part))], [[cell(x)] for x in part]))
                elif v.ndim == 2:
                    part = v[:200, :50].tolist()
                    out.update(table([str(j) for j in range(min(v.shape[1], 50))], [str(i) for i in range(len(part))],
                                     [[cell(x) for x in row] for row in part]))
                else:
                    out.update({'kind': 'text', 'text': repr(v)[:20000]})
            elif isinstance(v, dict):
                items = list(v.items())[:200]
                out.update(table(['key', 'type', 'value'], [str(i) for i in range(len(items))],
                                 [[short(k), type(x).__name__, short(x)] for k, x in items]))
            elif isinstance(v, (list, tuple, set, frozenset)):
                items = list(v)[:200]
                out.update(table(['type', 'value'], [str(i) for i in range(len(items))],
                                 [[type(x).__name__, short(x)] for x in items]))
            elif isinstance(v, str):
                out.update({'kind': 'text', 'text': v[:100000]})
            else:
                out.update({'kind': 'text', 'text': repr(v)[:20000]})
        except Exception as e:
            out.update({'kind': 'text', 'text': 'Moss could not show this value: %s' % type(e).__name__})
        return Out(out)

    vx = types.SimpleNamespace(listing=listing, detail=detail)
    ip.user_ns['_moss_vx'] = vx
    ip.user_ns_hidden['_moss_vx'] = vx

_moss_setup()
del _moss_setup
"#;

/// The name of the helper in the kernel.
pub const HELPER_NAME: &str = "_moss_vx";
/// The name of the user expression of a run that asks for the listing.
pub const LISTING_KEY: &str = "_moss_vars";
