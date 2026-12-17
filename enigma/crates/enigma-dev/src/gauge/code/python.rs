//! The reader of Python (`python.ts` of Rumi). It finds the loops, comprehensions, searches, sorts and
//! growth of each function. It also finds these risks under load:
//! - a blocking call in an async function,
//! - a sleep that holds a lock,
//! - two locks in two orders,
//! - a query in a loop,
//! - a request with no timeout,
//! - a queue with no limit.

use super::cost::{Size, bound_of, re, size_named};
use super::risks::{
    SQL_FIX, WaitFor, blocking_risk, locked_call_risk, no_timeout_risk, queue_risk, reads_all_risk, round_trip, round_trip_risk,
    short_sql, sql_reads_all, threads_risk,
};
use super::scan::{NameKind, Scan, StoreOp, UnitInit, UnitKind, pick_noun};
use super::syntax::{
    MAX_DEPTH, Source, field, has_kid, kid, kids, last_name, names_in, pluralish, real_kids, root_of, short_call, unquote_string, words,
};
use crate::gauge::types::CodeLanguage;
use std::collections::{HashMap, HashSet};
use tree_sitter::Node;

const REQUESTS: &[&str] = &["get", "post", "put", "patch", "delete", "head", "options", "request"];
const GROW: &[&str] = &["append", "add", "extend", "insert", "update", "setdefault", "appendleft"];

re!(SHRINK, r"^(?:pop|popitem|remove|discard|clear|evict|expire|prune|trim|drop)");
re!(QUEUES, r"^(?:queue\.|asyncio\.|multiprocessing\.)?(?:Queue|LifoQueue|PriorityQueue|SimpleQueue)$");
re!(LOCK_NAME, r"(?i)(?:lock|mutex|^mu$|^mtx$|sem|semaphore|cond|condition)$");
re!(
    LOCK_DECL,
    r"(?m)^[ \t]*([\w.]+)\s*(?::[^=\n]+)?=\s*(?:threading\.|asyncio\.|multiprocessing\.)?(?:R?Lock|Semaphore|BoundedSemaphore|Condition)\s*\("
);
re!(THREAD_IMPORT, r"(?m)^\s*from\s+threading\s+import\s+[^\n]*\bThread\b");
re!(MEMO_DECORATOR, r"\b(?:lru_cache|cache|cached|memoize|cached_property)\b");
re!(MEMO_BODY, r"\b(?:memo|cache|_cache|seen|dp)\b");
re!(ITER_FN, r"^(?:enumerate|sorted|reversed|list|set|tuple|iter|zip|frozenset|len)$");
re!(DICT_METHOD, r"^(?:items|keys|values|all|copy)$");
re!(LIST_TYPE, r"^(?:list|List|Sequence|Iterable|tuple|Tuple)\b");
re!(SET_TYPE, r"^(?:set|Set|frozenset|FrozenSet|AbstractSet)\b");
re!(MAP_TYPE, r"^(?:dict|Dict|Mapping|MutableMapping|defaultdict|OrderedDict|Counter)\b");
re!(STR_TYPE, r"^str\b");
re!(LIST_CALL, r"^(?:list|sorted)$");
re!(SET_CALL, r"^(?:set|frozenset)$");
re!(MAP_CALL, r"(?:^dict|defaultdict|OrderedDict|Counter)$");
re!(STR_CALL, r"^str$|\.join$|\.format$");
re!(LISTY_CALL, r"\.(?:values|split)$");
re!(DICT_CALL, r"^(?:dict|defaultdict|OrderedDict)$");
re!(COUNT_CALL, r"^(?:list|set|Counter)$");
re!(SELF_FIELD, r"^(?:self|cls)\.(\w+)$");
re!(SELF_ONLY_FIELD, r"^self\.(\w+)$");
re!(WORD_ONLY, r"^\w+$");
re!(ROOT_IDENT, r"^[A-Za-z_]\w*");
re!(PART_NAME, r"(?i)^(?:child|node|left|right|sub|next|kid|branch|leaf|entry|dir)");
re!(SLICE_HINT, r"\[\s*\d*\s*:");
re!(ZERO_SIZE, r"^-?0$|^-\d+$");
re!(SUBPROCESS, r"^subprocess\.(?:run|call|check_call|check_output)$");
re!(
    ALL_LIMITED,
    r"\.(?:filter|filter_by|where|limit|slice|offset|get|first|one)\("
);
re!(ALL_QUERY, r"\.query\(\s*([\w.]+)");
re!(ALL_SELECT, r"\bselect\(\s*([\w.]+)");
re!(OBJECTS_ALL, r"^([\w.]+)\.objects\.all\(\)$");
re!(SERIALIZER, r"Serializer$");
re!(COPY_CALL, r"^(?:list|dict|set|tuple|copy\.copy|copy\.deepcopy)$");

fn strip_ws(text: &str) -> String {
    text.chars().filter(|c| !c.is_whitespace()).collect()
}

struct PyCall<'t> {
    node: Node<'t>,
    callee: String,
    method: String,
    recv_node: Option<Node<'t>>,
    recv: String,
    args: Vec<Node<'t>>,
    kwargs: HashMap<String, Node<'t>>,
    line: u32,
}

struct PyReader<'a, 'b> {
    scan: &'b mut Scan<'a>,
    src: &'a Source,
    class_stack: Vec<String>,
    lock_names: HashSet<String>,
    /// True when Queue comes from a library that keeps the queue in Redis, such as rq.
    remote_queue: bool,
    thread_name: bool,
}

impl<'a, 'b> PyReader<'a, 'b> {
    fn new(scan: &'b mut Scan<'a>) -> Self {
        let src: &'a Source = scan.src;
        let code = src.code.as_str();
        let lock_names = LOCK_DECL.captures_iter(code).filter_map(|m| m.get(1).map(|g| g.as_str().to_owned())).collect();
        let remote_queue = fancy_regex::Regex::new(r"(?m)^\s*from\s+(?!queue\b|asyncio\b|multiprocessing\b)[\w.]+\s+import\s+[^\n]*\bQueue\b")
            .ok()
            .and_then(|re| re.is_match(code).ok())
            .unwrap_or(false);
        Self {
            scan,
            src,
            class_stack: Vec::new(),
            lock_names,
            remote_queue,
            thread_name: THREAD_IMPORT.is_match(code),
        }
    }

    fn t(&self, node: Node<'_>) -> &'a str {
        self.scan.text(node)
    }

    fn visit(&mut self, node: Node<'a>, depth: usize) {
        // A keyword such as `class` or `lambda` has the name of its node: only named nodes count.
        if depth > MAX_DEPTH || !node.is_named() {
            return;
        }
        match node.kind() {
            "decorated_definition" => {
                self.decorated(node, depth);
                return;
            }
            "function_definition" => {
                self.fn_(node, depth, &[]);
                return;
            }
            "lambda" => {
                self.scan.enter(None, false, false);
                self.visit_kids(node, depth);
                self.scan.leave();
                return;
            }
            "class_definition" => {
                self.cls(node, depth);
                return;
            }
            "for_statement" => {
                self.for_loop(node, depth);
                return;
            }
            "while_statement" => {
                self.while_loop(node, depth);
                return;
            }
            "call" => {
                self.call(node, depth);
                return;
            }
            "with_statement" => {
                self.with_statement(node, depth);
                return;
            }
            "comparison_operator" => self.membership(node),
            "assignment" => self.assign(node),
            "augmented_assignment" => self.update(node),
            "delete_statement" => self.del(node),
            "string" => self.str_(node),
            "list_comprehension" | "set_comprehension" | "dictionary_comprehension" | "generator_expression" => {
                self.comprehension(node, depth);
                return;
            }
            _ => {}
        }
        self.visit_kids(node, depth);
    }

    fn visit_kids(&mut self, node: Node<'a>, depth: usize) {
        for c in kids(node) {
            self.visit(c, depth + 1);
        }
    }

    // -----------------------------------------------------------------------
    // Functions and classes
    // -----------------------------------------------------------------------

    fn decorated(&mut self, node: Node<'a>, depth: usize) {
        let mut decorators: Vec<String> = Vec::new();
        for c in kids(node) {
            match c.kind() {
                "decorator" => {
                    decorators.push(self.t(c).to_owned());
                    self.visit(c, depth + 1);
                }
                "function_definition" => self.fn_(c, depth + 1, &decorators),
                _ => self.visit(c, depth + 1),
            }
        }
    }

    /// The class whose body holds this definition, or None.
    fn owner_of(&self, def: Node<'a>) -> Option<String> {
        let mut p = def.parent();
        if p.is_some_and(|x| x.kind() == "decorated_definition") {
            p = p.and_then(|x| x.parent());
        }
        let block = p.filter(|x| x.kind() == "block")?;
        let cls = block.parent().filter(|c| c.kind() == "class_definition")?;
        field(cls, "name").map(|n| self.t(n).to_owned()).filter(|n| !n.is_empty())
    }

    fn fn_(&mut self, node: Node<'a>, depth: usize, decorators: &[String]) {
        let name_node = field(node, "name");
        let name = name_node.map(|n| self.t(n)).filter(|n| !n.is_empty()).unwrap_or("function").to_owned();
        let owner = self.owner_of(node);
        let body_text = field(node, "body").map_or("", |b| self.t(b));
        let memo = decorators.iter().any(|d| MEMO_DECORATOR.is_match(d)) || MEMO_BODY.is_match(body_text);
        let unit = UnitInit {
            name: owner.as_ref().map_or_else(|| name.clone(), |o| format!("{o}.{name}")),
            self_name: name,
            kind: if owner.is_some() { UnitKind::Method } else { UnitKind::Function },
            owner,
            line: self.scan.line(name_node.unwrap_or(node)),
            memo,
        };
        if let Some(params) = field(node, "parameters") {
            for c in real_kids(params) {
                if matches!(c.kind(), "typed_parameter" | "typed_default_parameter") {
                    let ident = if c.kind() == "typed_parameter" { kid(c, &["identifier"]) } else { field(c, "name") };
                    let (Some(ident), Some(ty)) = (ident, field(c, "type")) else { continue };
                    if let Some(kind) = Self::kind_of_type(self.t(ty)) {
                        self.scan.kinds.insert(self.t(ident).to_owned(), kind);
                    }
                }
            }
        }
        self.scan.enter(Some(unit), has_kid(node, "async"), false);
        self.visit_kids(node, depth);
        self.scan.leave();
    }

    fn cls(&mut self, node: Node<'a>, depth: usize) {
        let name_node = field(node, "name");
        let name = name_node.map(|n| self.t(n)).filter(|n| !n.is_empty()).unwrap_or("class").to_owned();
        self.scan.classes.push(super::scan::ClassInfo { name: name.clone(), line: self.scan.line(name_node.unwrap_or(node)) });
        self.class_stack.push(name);
        self.visit_kids(node, depth);
        self.class_stack.pop();
    }

    // -----------------------------------------------------------------------
    // Sizes and kinds
    // -----------------------------------------------------------------------

    fn call_parts(&self, node: Node<'a>) -> (Vec<Node<'a>>, HashMap<String, Node<'a>>) {
        let mut args = Vec::new();
        let mut kwargs = HashMap::new();
        let Some(list) = field(node, "arguments") else { return (args, kwargs) };
        if list.kind() != "argument_list" {
            // The one generator expression of a call. Rumi's parser gives its parts as the arguments: the
            // item, the names, the collection, the conditions.
            for c in real_kids(list) {
                match c.kind() {
                    "for_in_clause" => {
                        args.extend(field(c, "left"));
                        args.extend(field(c, "right"));
                    }
                    "if_clause" => args.extend(real_kids(c).first().copied()),
                    _ => args.push(c),
                }
            }
            return (args, kwargs);
        }
        for c in real_kids(list) {
            match c.kind() {
                "keyword_argument" => {
                    if let (Some(name), Some(value)) = (field(c, "name"), field(c, "value")) {
                        kwargs.insert(self.t(name).to_owned(), value);
                    }
                }
                "list_splat" | "dictionary_splat" => {
                    if let Some(inner) = real_kids(c).first().copied() {
                        args.push(inner);
                    }
                }
                _ => args.push(c),
            }
        }
        (args, kwargs)
    }

    fn callee_text(&self, node: Node<'a>) -> String {
        field(node, "function").map(|f| strip_ws(self.t(f))).unwrap_or_default()
    }

    /// The collection that an expression walks. None for a fixed list or a fixed count.
    fn size_of(&self, node: Option<Node<'a>>) -> Option<Size> {
        let node = node?;
        match node.kind() {
            "list" | "tuple" | "set" | "dictionary" | "string" | "concatenated_string" | "integer" | "float" => None,
            // `for a in x, y:` is a fixed tuple. (Rumi took its first item as the collection.)
            "expression_list" => None,
            "parenthesized_expression" => self.size_of(real_kids(node).first().copied()),
            "call" => {
                let callee = self.callee_text(node);
                let (args, _) = self.call_parts(node);
                if callee == "range" {
                    return self.count_size(args.get(if args.len() > 1 { 1 } else { 0 }).copied());
                }
                if ITER_FN.is_match(&callee) {
                    return self.size_of(args.first().copied());
                }
                if (callee == "map" || callee == "filter") && args.get(1).is_some() {
                    return self.size_of(args.get(1).copied());
                }
                if let Some(f) = field(node, "function").filter(|f| f.kind() == "attribute") {
                    let method = field(f, "attribute").map(|m| self.t(m)).unwrap_or("");
                    if DICT_METHOD.is_match(method) {
                        return self.size_of(field(f, "object"));
                    }
                }
                Some(size_named(self.t(node)))
            }
            "subscript" => {
                if field(node, "subscript").is_some_and(|s| s.kind() == "slice") {
                    return self.size_of(field(node, "value"));
                }
                Some(size_named(self.t(node)))
            }
            _ => Some(size_named(self.t(node))),
        }
    }

    /// The size of range(x): a number is fixed, len(rows) is the rows.
    fn count_size(&self, node: Option<Node<'a>>) -> Option<Size> {
        let node = node?;
        if matches!(node.kind(), "integer" | "float") {
            return None;
        }
        if node.kind() == "call" && self.callee_text(node) == "len" {
            return self.size_of(self.call_parts(node).0.first().copied());
        }
        Some(size_named(self.t(node)))
    }

    fn kind_of_type(type_text: &str) -> Option<NameKind> {
        let t = type_text.trim_start_matches(':').trim_start();
        if LIST_TYPE.is_match(t) {
            Some(NameKind::List)
        } else if SET_TYPE.is_match(t) {
            Some(NameKind::Set)
        } else if MAP_TYPE.is_match(t) {
            Some(NameKind::Map)
        } else if STR_TYPE.is_match(t) {
            Some(NameKind::Str)
        } else {
            None
        }
    }

    fn kind_of_value(&self, value: Node<'a>) -> Option<NameKind> {
        match value.kind() {
            "list" | "list_comprehension" => Some(NameKind::List),
            "set" | "set_comprehension" => Some(NameKind::Set),
            "dictionary" | "dictionary_comprehension" => Some(NameKind::Map),
            "string" | "concatenated_string" => Some(NameKind::Str),
            "call" => {
                let callee = self.callee_text(value);
                if LIST_CALL.is_match(&callee) {
                    Some(NameKind::List)
                } else if SET_CALL.is_match(&callee) {
                    Some(NameKind::Set)
                } else if MAP_CALL.is_match(&callee) {
                    Some(NameKind::Map)
                } else if STR_CALL.is_match(&callee) {
                    Some(NameKind::Str)
                } else {
                    None
                }
            }
            _ => None,
        }
    }

    /// The kind of a collection that a value creates, or None. A deque with maxlen has a limit.
    fn collection(&self, value: Option<Node<'a>>) -> Option<String> {
        let value = value?;
        match value.kind() {
            "dictionary" => return Some("dict".to_owned()),
            "list" => return Some("list".to_owned()),
            "set" => return Some("set".to_owned()),
            "call" => {}
            _ => return None,
        }
        let callee = last_name(&self.callee_text(value));
        let (args, kwargs) = self.call_parts(value);
        if callee == "deque" {
            return if kwargs.contains_key("maxlen") || args.len() > 1 { None } else { Some("deque".to_owned()) };
        }
        if DICT_CALL.is_match(&callee) {
            return Some("dict".to_owned());
        }
        if COUNT_CALL.is_match(&callee) && args.is_empty() {
            return Some(callee);
        }
        None
    }

    /// True when a value looks like a list (slow to search), and not a set, a dict or a string.
    fn list_like(&self, node: Option<Node<'a>>) -> bool {
        let Some(node) = node else { return false };
        match node.kind() {
            "list_comprehension" => true,
            "call" => {
                let callee = self.callee_text(node);
                LIST_CALL.is_match(&callee) || LISTY_CALL.is_match(&callee)
            }
            "identifier" | "attribute" | "subscript" => {
                let text = self.t(node);
                match self.scan.kinds.get(text) {
                    Some(kind) => *kind == NameKind::List,
                    None => pluralish(&last_name(text)),
                }
            }
            _ => false,
        }
    }

    fn noun(&self, node: Option<Node<'a>>) -> Option<String> {
        let node = node?;
        match node.kind() {
            "identifier" => Some(words(self.t(node))),
            "attribute" | "subscript" => {
                let text = self.t(node);
                match ROOT_IDENT.find(text).map(|m| m.as_str()) {
                    Some(root) if root != "self" => Some(words(root)),
                    _ => Some(words(&last_name(text))),
                }
            }
            "call" => Some(words(&last_name(&self.callee_text(node)))),
            _ => None,
        }
    }

    /// The store that a receiver names: self.cache in a class, or a module value.
    fn store_for(&self, recv: &str) -> Option<usize> {
        let owner = self.scan.unit().and_then(|u| u.owner.clone()).or_else(|| self.class_stack.last().cloned());
        if let Some(m) = SELF_FIELD.captures(recv) {
            let name = m.get(1).map_or("", |g| g.as_str());
            return owner.and_then(|o| self.scan.find_store(name, Some(&o)));
        }
        if WORD_ONLY.is_match(recv) {
            return self.scan.find_store(recv, None);
        }
        None
    }

    fn is_lock(&self, node: Node<'a>) -> bool {
        if !matches!(node.kind(), "identifier" | "attribute" | "subscript") {
            return false;
        }
        let text = self.t(node);
        self.lock_names.contains(text) || LOCK_NAME.is_match(&last_name(text))
    }

    // -----------------------------------------------------------------------
    // Loops
    // -----------------------------------------------------------------------

    fn body(&mut self, body: Option<Node<'a>>, size: Option<Size>, line: u32, depth: usize, vars: Vec<String>) {
        let Some(body) = body else { return };
        let Some(size) = size else {
            self.visit(body, depth + 1);
            return;
        };
        self.scan.loop_over(&size, line);
        self.scan.push(size, line, false, vars);
        self.visit(body, depth + 1);
        self.scan.pop();
    }

    fn for_loop(&mut self, node: Node<'a>, depth: usize) {
        let body = field(node, "body");
        let alternative = field(node, "alternative");
        let line = self.scan.line(node);
        for c in kids(node) {
            if Some(c) != body && Some(c) != alternative {
                self.visit(c, depth + 1);
            }
        }
        let vars = field(node, "left").map(|l| names_in(&self.src.text, l, &["identifier"])).unwrap_or_default();
        let size = self.size_of(field(node, "right"));
        self.body(body, size, line, depth, vars);
        if let Some(alt) = alternative {
            self.visit(alt, depth + 1);
        }
    }

    fn while_loop(&mut self, node: Node<'a>, depth: usize) {
        let body = field(node, "body");
        let alternative = field(node, "alternative");
        let line = self.scan.line(node);
        for c in kids(node) {
            if Some(c) != body && Some(c) != alternative {
                self.visit(c, depth + 1);
            }
        }
        let cond = field(node, "condition").map_or("", |c| self.t(c));
        let (size, _) = bound_of(cond, line, "");
        self.body(body, size, line, depth, Vec::new());
        if let Some(alt) = alternative {
            self.visit(alt, depth + 1);
        }
    }

    /// [f(x) for x in items if x]: each "for" is a loop; the first iterable runs one time.
    fn comprehension(&mut self, node: Node<'a>, depth: usize) {
        let items = real_kids(node);
        // Rumi's parser (lezer) shows the one generator expression of a call, `any(x for x in xs)`, as
        // loose parts of the argument list, so Rumi sees no loop there. The estimates stay the same as Rumi's.
        if node.kind() == "generator_expression" && node.parent().is_some_and(|p| p.kind() == "call" && field(p, "arguments") == Some(node)) {
            self.visit_kids(node, depth);
            return;
        }
        if !items.iter().any(|c| c.kind() == "for_in_clause") {
            self.visit_kids(node, depth);
            return;
        }
        let mut later: Vec<Node<'a>> = Vec::new();
        let mut pushed = 0usize;
        let mut first: Option<Size> = None;
        for c in items {
            if c.kind() != "for_in_clause" {
                later.push(c);
                continue;
            }
            let vars = field(c, "left").map(|l| names_in(&self.src.text, l, &["identifier"])).unwrap_or_default();
            if let Some(target) = field(c, "left") {
                later.push(target);
            }
            if let Some(it) = field(c, "right") {
                self.visit(it, depth + 1);
                if let Some(size) = self.size_of(Some(it)) {
                    let line = self.scan.line(it);
                    self.scan.loop_over(&size, line);
                    self.scan.push(size.clone(), line, false, vars);
                    pushed += 1;
                    first.get_or_insert(size);
                }
            }
        }
        for c in later {
            self.visit(c, depth + 1);
        }
        for _ in 0..pushed {
            self.scan.pop();
        }
        if let Some(first) = first
            && node.kind() != "generator_expression" {
                let line = self.scan.line(node);
                self.scan.build(&first, line);
            }
    }

    /// x in some_list: a search when the right side is a list.
    fn membership(&mut self, node: Node<'a>) {
        if !has_kid(node, "in") && !has_kid(node, "not in") {
            return;
        }
        let operands = real_kids(node);
        let (Some(left), Some(right)) = (operands.first().copied(), operands.last().copied()) else { return };
        if left.kind() == "string" || !self.list_like(Some(right)) {
            return;
        }
        if let Some(size) = self.size_of(Some(right)) {
            let line = self.scan.line(node);
            self.scan.search(&size, line);
        }
    }

    // -----------------------------------------------------------------------
    // Locks
    // -----------------------------------------------------------------------

    fn with_statement(&mut self, node: Node<'a>, depth: usize) {
        let body = field(node, "body");
        let mut locks: Vec<String> = Vec::new();
        for c in kids(node) {
            if Some(c) == body {
                continue;
            }
            if c.kind() != "with_clause" {
                self.visit(c, depth + 1);
                continue;
            }
            for item in real_kids(c) {
                let value = if item.kind() == "with_item" { field(item, "value") } else { Some(item) };
                let expr = match value {
                    Some(v) if v.kind() == "as_pattern" => real_kids(v).first().copied(),
                    other => other,
                };
                let Some(expr) = expr else { continue };
                self.visit(expr, depth + 1);
                if self.is_lock(expr) {
                    locks.push(strip_ws(self.t(expr)));
                }
            }
        }
        let line = self.scan.line(node);
        for id in &locks {
            self.scan.acquire(id, line);
        }
        if let Some(body) = body {
            self.visit(body, depth + 1);
        }
        for id in locks.iter().rev() {
            self.scan.release(id);
        }
    }

    // -----------------------------------------------------------------------
    // Calls
    // -----------------------------------------------------------------------

    fn call(&mut self, node: Node<'a>, depth: usize) {
        let Some(f) = field(node, "function") else { return };
        let mut method = String::new();
        let mut recv_node = None;
        let mut at = node;
        if f.kind() == "identifier" {
            method = self.t(f).to_owned();
        } else if f.kind() == "attribute"
            && let Some(attr) = field(f, "attribute") {
                method = self.t(attr).to_owned();
                recv_node = field(f, "object");
                at = attr;
            }
        let (args, kwargs) = self.call_parts(node);
        let c = PyCall {
            node,
            callee: strip_ws(self.t(f)),
            method,
            recv_node,
            recv: recv_node.map(|r| strip_ws(self.t(r))).unwrap_or_default(),
            args,
            kwargs,
            line: self.scan.line(at),
        };
        self.checks(&c);
        self.risks(&c);
        self.visit_kids(node, depth);
    }

    fn checks(&mut self, c: &PyCall<'a>) {
        let line = c.line;
        let method = c.method.as_str();
        if let Some(recv_node) = c.recv_node {
            if (method == "index" || method == "count") && !c.args.is_empty() && self.list_like(Some(recv_node))
                && let Some(size) = self.size_of(Some(recv_node)) {
                    self.scan.search(&size, line);
                }
            if method == "sort"
                && let Some(size) = self.size_of(Some(recv_node)) {
                    self.scan.sort(&size, line);
                }
            if method == "copy" && c.args.is_empty()
                && let Some(size) = self.size_of(Some(recv_node)) {
                    self.scan.copy(&size, line);
                }
            if GROW.contains(&method) && !self.scan.frames.is_empty() {
                let label = size_named(&c.recv).label.unwrap_or_else(|| c.recv.clone());
                self.scan.grow(&label, line);
            }
            let store = self.store_for(&c.recv);
            if store.is_some() {
                if GROW.contains(&method) {
                    let noun = pick_noun(&[self.noun(c.args.last().copied()), self.noun(c.args.first().copied())]);
                    self.scan.store_op(store, StoreOp::Grow, line, noun.as_deref());
                } else if method == "popleft" || (method == "pop" && c.args.first().map(|a| self.t(*a)) == Some("0")) {
                    self.scan.store_op(store, StoreOp::Take, line, None);
                } else if SHRINK.is_match(method) {
                    self.scan.store_op(store, StoreOp::Shrink, line, None);
                }
            }
            if method == "acquire" && self.is_lock(recv_node) {
                self.scan.acquire(&c.recv, line);
            }
            if method == "release" && self.is_lock(recv_node) {
                self.scan.release(&c.recv);
            }
        }
        if c.callee == "sorted"
            && let Some(size) = self.size_of(c.args.first().copied()) {
                self.scan.sort(&size, line);
                self.scan.copy(&size, line);
            }
        if COPY_CALL.is_match(&c.callee) && c.args.len() == 1
            && let Some(a) = c.args.first().filter(|a| matches!(a.kind(), "identifier" | "attribute" | "subscript"))
                && let Some(size) = self.size_of(Some(*a)) {
                    self.scan.copy(&size, line);
                }
        let self_call = self.scan.unit().is_some_and(|u| {
            !u.self_name.is_empty()
                && method == u.self_name
                && ((c.recv_node.is_none() && u.kind == UnitKind::Function)
                    || ((c.recv == "self" || c.recv == "cls") && u.kind == UnitKind::Method))
        });
        if self_call {
            let part = c.args.iter().any(|a| self.part_arg(*a));
            self.scan.self_call(line, part);
        }
    }

    fn part_arg(&self, a: Node<'a>) -> bool {
        match a.kind() {
            "attribute" | "subscript" => !SLICE_HINT.is_match(self.t(a)),
            "identifier" => PART_NAME.is_match(self.t(a)),
            _ => false,
        }
    }

    /// The name that an assignment gives to the value of a call: q = Queue().
    fn target_of(&self, node: Node<'a>) -> Option<String> {
        let p = node.parent().filter(|p| p.kind() == "assignment")?;
        if field(p, "right") != Some(node) {
            return None;
        }
        field(p, "left").map(|l| self.t(l).to_owned())
    }

    fn risks(&mut self, c: &PyCall<'a>) {
        let line = c.line;
        let callee = c.callee.as_str();
        let method = c.method.as_str();
        let recv = c.recv.as_str();
        let in_async = self.scan.in_async();
        let is_sleep = callee == "time.sleep" || (callee == "sleep" && recv.is_empty() && !in_async);
        let is_requests = recv == "requests" && REQUESTS.contains(&method);
        let is_urlopen = callee == "urllib.request.urlopen" || callee == "urlopen";
        let is_httpx = recv == "httpx" && REQUESTS.contains(&method);
        if in_async {
            if callee == "time.sleep" {
                self.scan.risk(blocking_risk("time.sleep", super::scan::Blocking::Async, WaitFor::Sleep, line, "Use asyncio.sleep."));
            } else if is_requests || is_urlopen {
                let call = if is_requests { format!("requests.{method}") } else { callee.to_owned() };
                self.scan.risk(blocking_risk(
                    &call,
                    super::scan::Blocking::Async,
                    WaitFor::Network,
                    line,
                    "Use an async HTTP client such as httpx.AsyncClient.",
                ));
            } else if matches!(method, "read" | "readlines" | "write")
                && c.recv_node.is_some_and(|r| r.kind() == "call" && self.callee_text(r) == "open")
            {
                self.scan.risk(blocking_risk(
                    &format!("open().{method}"),
                    super::scan::Blocking::Async,
                    WaitFor::Disk,
                    line,
                    "Use asyncio.to_thread for the file read.",
                ));
            } else if SUBPROCESS.is_match(callee) {
                self.scan.risk(blocking_risk(
                    callee,
                    super::scan::Blocking::Async,
                    WaitFor::Process,
                    line,
                    "Use asyncio.create_subprocess_exec.",
                ));
            }
        }
        if let Some(lock) = self.scan.last_held().map(str::to_owned)
            && (is_sleep || is_requests || is_urlopen || is_httpx) {
                let name = self.scan.fn_name();
                self.scan.risk(locked_call_risk(name.as_deref(), callee, &lock, line));
            }
        if let Some(inner) = self.scan.frames.last().map(|f| f.size.label.clone()) {
            if let Some(kind) = round_trip(CodeLanguage::Python, callee, recv, method) {
                let name = self.scan.fn_name();
                self.scan.risk(round_trip_risk(name.as_deref(), callee, kind, inner.as_deref(), line, recv));
            }
            if callee == "threading.Thread" || (callee == "Thread" && self.thread_name) || callee == "multiprocessing.Process" {
                let name = self.scan.fn_name();
                self.scan.risk(threads_risk(
                    CodeLanguage::Python,
                    name.as_deref(),
                    inner.as_deref(),
                    line,
                    callee,
                    "Use a ThreadPoolExecutor with max_workers.",
                ));
            }
        }
        if (is_requests || is_urlopen) && !c.kwargs.contains_key("timeout") && !(is_urlopen && c.args.len() >= 3) {
            let texts: Vec<String> = c.args.iter().map(|a| self.t(*a).to_owned()).collect();
            let call = if is_requests { format!("requests.{method}") } else { callee.to_owned() };
            self.scan.risk(no_timeout_risk(&short_call(&call, &texts), line, "Add a timeout, for example timeout=10."));
        }
        if QUEUES.is_match(callee) && !(self.remote_queue && callee == "Queue") {
            let size = c.kwargs.get("maxsize").copied().or_else(|| c.args.first().copied());
            let open = callee.ends_with("SimpleQueue") || size.is_none_or(|s| ZERO_SIZE.is_match(self.t(s)));
            if open && size.is_none_or(|s| s.kind() != "string") {
                let name = self.target_of(c.node).unwrap_or_else(|| format!("{callee}()"));
                self.scan.risk(queue_risk(&name, line, "Set a maxsize, for example Queue(maxsize=1000)."));
            }
        }
        self.reads_all(c);
    }

    /// ORM calls that read a whole table: session.query(Order).all(), Order.objects.all().
    fn reads_all(&mut self, c: &PyCall<'a>) {
        if c.method == "all" && c.args.is_empty()
            && let Some(recv_node) = c.recv_node {
                let chain = strip_ws(self.t(recv_node));
                let limited = ALL_LIMITED.is_match(&chain);
                let model = ALL_QUERY
                    .captures(&chain)
                    .and_then(|m| m.get(1))
                    .or_else(|| ALL_SELECT.captures(&chain).and_then(|m| m.get(1)))
                    .map(|m| m.as_str().to_owned());
                if let (Some(model), false) = (model, limited) {
                    let name = self.scan.fn_name();
                    self.scan.risk(reads_all_risk(
                        name.as_deref(),
                        &last_name(&model),
                        c.line,
                        &format!("{chain}.all()"),
                        "Add a filter or a limit, and read the rows in pages.",
                    ));
                }
            }
        if let Some(first) = c.args.first().copied()
            && (c.callee == "list" || SERIALIZER.is_match(&c.callee))
                && let Some(m) = OBJECTS_ALL.captures(&strip_ws(self.t(first))) {
                    let model = m.get(1).map_or("", |g| g.as_str());
                    let name = self.scan.fn_name();
                    let line = self.scan.line(first);
                    self.scan.risk(reads_all_risk(
                        name.as_deref(),
                        &last_name(model),
                        line,
                        &format!("{model}.objects.all()"),
                        "Add a filter or a limit, and read the rows in pages.",
                    ));
                }
    }

    // -----------------------------------------------------------------------
    // Assignments
    // -----------------------------------------------------------------------

    /// The statement around a node (skips the `expression_statement` of tree-sitter) and its parent.
    fn statement_parent(&self, node: Node<'a>) -> Option<Node<'a>> {
        let mut p = node.parent()?;
        if p.kind() == "expression_statement" {
            p = p.parent()?;
        }
        Some(p)
    }

    fn assign(&mut self, node: Node<'a>) {
        let (Some(target), Some(right)) = (field(node, "left"), field(node, "right")) else { return };
        // `x = a, b` is a tuple; Rumi's parser gives its last item as the value.
        let value = if matches!(right.kind(), "expression_list" | "pattern_list") {
            real_kids(right).last().copied().unwrap_or(right)
        } else {
            right
        };
        // `a = b[k] = v`: Rumi reads the first target only. The next assignment of the chain is skipped.
        if node.parent().is_some_and(|p| p.kind() == "assignment" && field(p, "right") == Some(node)) {
            return;
        }
        let text = strip_ws(self.t(target));
        let line = self.scan.line(node);
        let type_node = field(node, "type");
        let name_kind = self.kind_of_value(value).or_else(|| type_node.and_then(|t| Self::kind_of_type(self.t(t))));
        if let Some(k) = name_kind {
            self.scan.kinds.insert(text.clone(), k);
        }
        let kind = self.collection(Some(value));
        let parent = self.statement_parent(node);
        let class_body = parent.is_some_and(|p| p.kind() == "block" && p.parent().is_some_and(|c| c.kind() == "class_definition"));
        let at_module = parent.is_some_and(|p| p.kind() == "module");
        let field_m = SELF_ONLY_FIELD.captures(&text).and_then(|m| m.get(1)).map(|m| m.as_str().to_owned());
        let unit = self.scan.unit().map(|u| (u.owner.clone(), u.self_name.clone()));
        match &unit {
            None if class_body && kind.is_some() && target.kind() == "identifier" => {
                if let Some(kind) = &kind {
                    let owner = self.class_stack.last().cloned();
                    self.scan.store(&text, owner.as_deref(), kind, line);
                }
            }
            None if at_module && kind.is_some() && target.kind() == "identifier" => {
                if let Some(kind) = &kind {
                    self.scan.store(&text, None, kind, line);
                }
            }
            Some((Some(owner), self_name)) if field_m.is_some() => {
                let name = field_m.unwrap_or_default();
                let existing = self.scan.find_store(&name, Some(owner));
                match (existing, &kind) {
                    (None, Some(kind)) => self.scan.store(&name, Some(owner), kind, line),
                    (Some(_), _) if self_name != "__init__" => self.scan.store_op(existing, StoreOp::Shrink, line, None),
                    _ => {}
                }
            }
            Some(_) if target.kind() == "identifier" => {
                let store = self.scan.find_store(&text, None);
                self.scan.store_op(store, StoreOp::Shrink, line, None);
            }
            _ => {}
        }
        if target.kind() == "subscript" {
            let obj = field(target, "value").map(|v| strip_ws(self.t(v))).unwrap_or_default();
            // The first item of a slice `a[mark:]` names the item.
            let index = field(target, "subscript").map(|i| if i.kind() == "slice" { real_kids(i).first().copied().unwrap_or(i) } else { i });
            let store = self.store_for(&obj);
            let noun = pick_noun(&[self.noun(Some(value)), self.noun(index)]);
            self.scan.store_op(store, StoreOp::Grow, line, noun.as_deref());
            if !self.scan.frames.is_empty() {
                let label = size_named(&obj).label.unwrap_or_else(|| obj.clone());
                self.scan.grow(&label, line);
            }
        }
    }

    /// s += x in a loop: a string copy each time. items += [x]: a list that grows.
    fn update(&mut self, node: Node<'a>) {
        let (Some(target), Some(value)) = (field(node, "left"), field(node, "right")) else { return };
        if field(node, "operator").map(|o| self.t(o)) != Some("+=") || self.scan.frames.is_empty() {
            return;
        }
        let name = self.t(target);
        let kind = self.scan.kinds.get(name).copied();
        let line = self.scan.line(node);
        if kind == Some(NameKind::Str) || matches!(value.kind(), "string" | "concatenated_string") {
            self.scan.concat(name, line);
        } else if kind == Some(NameKind::List) || value.kind() == "list" {
            self.scan.grow(name, line);
        }
    }

    fn del(&mut self, node: Node<'a>) {
        let line = self.scan.line(node);
        let mut targets: Vec<Node<'a>> = real_kids(node);
        // `del a, b` has its targets in an expression list.
        if targets.len() == 1 && targets[0].kind() == "expression_list" {
            targets = real_kids(targets[0]);
        }
        for c in targets {
            let obj = match c.kind() {
                "subscript" => field(c, "value"),
                "attribute" => field(c, "object"),
                _ => None,
            };
            let Some(obj) = obj else { continue };
            let store = self.store_for(&strip_ws(self.t(obj)));
            self.scan.store_op(store, StoreOp::Shrink, line, None);
        }
    }

    fn str_(&mut self, node: Node<'a>) {
        let sql = unquote_string(self.t(node));
        if let Some(table) = sql_reads_all(&sql) {
            let line = self.scan.line(node);
            let name = self.scan.fn_name();
            self.scan.risk(reads_all_risk(name.as_deref(), &table, line, &short_sql(&sql), SQL_FIX));
        }
    }
}

/// Read one Python file into the scan.
pub fn read_python(scan: &mut Scan<'_>) {
    let src = scan.src;
    let Some(root) = root_of(src) else { return };
    PyReader::new(scan).visit(root, 0);
}

#[cfg(test)]
mod tests {
    use super::super::readers::testkit::{estimate, fixture, read, risks_of, snippets};
    use crate::gauge::types::{CodeLanguage, RiskKind, Tone};

    fn rules() -> super::super::readers::Readout {
        snippets(&[
            (
                "app/main.py",
                &[
                    "import os",
                    "import queue",
                    "import threading",
                    "import time",
                    "from collections import deque",
                    "from functools import lru_cache",
                    "",
                    "import requests",
                    "from fastapi import FastAPI",
                    "from sqlalchemy import Column, Integer, String, create_engine",
                    "",
                    "app = FastAPI()",
                    "engine = create_engine(os.environ[\"DATABASE_URL\"], pool_size=5, max_overflow=5)",
                    "jobs = queue.Queue()",
                    "bounded = queue.Queue(maxsize=10)",
                    "backlog = deque()",
                    "lock = threading.Lock()",
                    "",
                    "",
                    "class Order(Base):",
                    "    __tablename__ = \"orders\"",
                    "    id = Column(Integer, primary_key=True)",
                    "    email = Column(String(120))",
                    "",
                    "",
                    "@app.get(\"/health\")",
                    "async def health():",
                    "    time.sleep(1)",
                    "    return requests.get(\"https://x.example.com\")",
                    "",
                    "",
                    "def push(item):",
                    "    backlog.append(item)",
                    "",
                    "",
                    "def pop():",
                    "    return backlog.popleft()",
                    "",
                    "",
                    "def slow():",
                    "    with lock:",
                    "        time.sleep(2)",
                    "",
                    "",
                    "def spawn(items):",
                    "    for item in items:",
                    "        threading.Thread(target=print, args=(item,)).start()",
                    "",
                    "",
                    "def check(users, banned_ids, banned_set):",
                    "    out = []",
                    "    for u in users:",
                    "        if u.id in banned_ids and u.id not in banned_set:",
                    "            out.append(u)",
                    "    return out",
                    "",
                    "",
                    "def flat(rows):",
                    "    return [x for row in rows for x in row]",
                    "",
                    "",
                    "def join_all(parts):",
                    "    s = \"\"",
                    "    for p in parts:",
                    "        s += p",
                    "    return s",
                    "",
                    "",
                    "def everything(session):",
                    "    return session.query(Order).all()",
                    "",
                    "",
                    "def some(session):",
                    "    return session.query(Order).filter(Order.id > 3).all()",
                    "",
                    "",
                    "def emails(cursor, orders):",
                    "    for o in orders:",
                    "        cursor.execute(\"SELECT email FROM customers WHERE id = %s\", (o.id,))",
                    "",
                    "",
                    "@lru_cache(maxsize=None)",
                    "def fib(n):",
                    "    return n if n < 2 else fib(n - 1) + fib(n - 2)",
                    "",
                    "",
                    "def fib2(n):",
                    "    return n if n < 2 else fib2(n - 1) + fib2(n - 2)",
                ],
            ),
            (
                "app/models.py",
                &[
                    "from django.db import models",
                    "",
                    "",
                    "class Customer(models.Model):",
                    "    name = models.CharField(max_length=100)",
                    "    active = models.BooleanField(default=True)",
                    "",
                    "",
                    "def every_customer():",
                    "    return list(Customer.objects.all())",
                ],
            ),
        ])
    }

    #[test]
    fn blocking_calls_in_async_def_and_a_sleep_under_a_lock() {
        let code = rules();
        let blocks: Vec<(u32, String, String)> = risks_of(&code, RiskKind::BlocksEventLoop)
            .iter()
            .map(|r| (r.line, r.code.clone().unwrap_or_default(), r.fix.clone().unwrap_or_default()))
            .collect();
        assert_eq!(
            blocks,
            vec![
                (28, "time.sleep".to_owned(), "Use asyncio.sleep.".to_owned()),
                (29, "requests.get".to_owned(), "Use an async HTTP client such as httpx.AsyncClient.".to_owned()),
            ]
        );
        let locked = risks_of(&code, RiskKind::BlocksThread);
        assert_eq!(locked[0].line, 42);
        assert_eq!(
            locked[0].detail,
            "slow calls time.sleep while it holds lock (line 42). All other threads that need lock wait too."
        );
        let timeouts: Vec<(u32, String)> =
            risks_of(&code, RiskKind::NoTimeout).iter().map(|r| (r.line, r.fix.clone().unwrap_or_default())).collect();
        assert_eq!(timeouts, vec![(29, "Add a timeout, for example timeout=10.".to_owned())]);
    }

    #[test]
    fn threads_queues_and_queries_in_a_loop() {
        let code = rules();
        let threads: Vec<(u32, String)> =
            risks_of(&code, RiskKind::UnboundedThreads).iter().map(|r| (r.line, r.fix.clone().unwrap_or_default())).collect();
        assert_eq!(threads, vec![(47, "Use a ThreadPoolExecutor with max_workers.".to_owned())]);
        let limits: Vec<(u32, String, String)> = risks_of(&code, RiskKind::NoLimit)
            .iter()
            .map(|r| (r.line, r.code.clone().unwrap_or_default(), r.fix.clone().unwrap_or_default()))
            .collect();
        assert_eq!(
            limits,
            vec![
                (14, "jobs".to_owned(), "Set a maxsize, for example Queue(maxsize=1000).".to_owned()),
                (16, "backlog".to_owned(), "Set a maxlen, for example deque(maxlen=1000).".to_owned()),
            ]
        );
        let trips: Vec<(u32, String)> = risks_of(&code, RiskKind::NPlusOne).iter().map(|r| (r.line, r.code.clone().unwrap_or_default())).collect();
        assert_eq!(trips, vec![(79, "cursor.execute".to_owned())]);
        let reads: Vec<(String, u32, String)> = risks_of(&code, RiskKind::ReadsAllRows)
            .iter()
            .map(|r| (r.file.clone(), r.line, r.code.clone().unwrap_or_default()))
            .collect();
        assert_eq!(
            reads,
            vec![
                ("app/main.py".to_owned(), 70, "session.query(Order).all()".to_owned()),
                ("app/models.py".to_owned(), 10, "Customer.objects.all()".to_owned()),
            ]
        );
    }

    #[test]
    fn searches_comprehensions_string_growth_and_memo() {
        let code = rules();
        let check = estimate(&code, "check");
        assert_eq!(check.time, "O(n·m)");
        assert_eq!(check.why, "a search in banned_ids in a loop over users (line 53)");
        assert_eq!(check.fix.as_deref(), Some("A dict or a set of banned_ids makes it O(n)."));
        let flat = estimate(&code, "flat");
        assert_eq!(flat.time, "O(n·m)");
        assert_eq!(flat.fix, None);
        let join = estimate(&code, "join_all");
        assert_eq!(join.time, "O(n²)");
        assert_eq!(join.why, "s is a string that grows with += in a loop over parts (line 65)");
        assert_eq!(join.fix.as_deref(), Some("Collect the parts in a list, then use ''.join one time."));
        assert_eq!(estimate(&code, "fib").time, "O(n)");
        assert_eq!(estimate(&code, "fib2").time, "O(2^n)");
    }

    #[test]
    fn the_shop_sample_in_python() {
        let code = read(&fixture("shop"));
        let sort = estimate(&code, "weeklyTotals");
        assert_eq!(sort.language, CodeLanguage::Python);
        assert_eq!((sort.file.as_str(), sort.line, sort.time.as_str(), sort.space.as_str()), ("analysis.py", 7, "O(n log n)", "O(n)"));
        assert_eq!((sort.time_tone, sort.hot_line), (Tone::Grows, 10));
        assert_eq!(sort.why, "a sort of rows (line 10)");
        let locks = risks_of(&code, RiskKind::LockOrder);
        assert_eq!(locks.len(), 1);
        assert_eq!((locks[0].file.as_str(), locks[0].line), ("ledger.py", 30));
        assert_eq!(locks[0].other.as_ref().map(|o| o.line), Some(52));
        assert_eq!(
            locks[0].detail,
            "transfer takes lock_a, then lock_b; refund takes lock_b, then lock_a (ledger.py:30, 52). Two threads can block each other for ever."
        );
        assert_eq!(locks[0].fix.as_deref(), Some("Take the locks in the same order everywhere."));
    }
}
