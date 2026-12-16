//! The reader of Java (`java.ts` of Rumi). It finds the loops, streams, searches, sorts and growth of
//! each method. It also finds these risks under load:
//! - a sleep that holds a lock,
//! - two locks in two orders,
//! - a query in a loop,
//! - a request with no timeout,
//! - a thread pool or a queue with no limit.

use super::cost::{Size, bound_of, re, size_named};
use super::risks::{
    SQL_FIX, cached_pool_risk, http_call, locked_call_risk, no_timeout_risk, queue_risk, reads_all_risk, round_trip, round_trip_risk,
    short_sql, sql_reads_all, threads_risk,
};
use super::scan::{NameKind, Scan, StoreOp, UnitInit, UnitKind, pick_noun};
use super::syntax::{MAX_DEPTH, Source, field, has_kid, kid, kids, last_name, pluralish, real_kids, root_of, unquote_string, words};
use crate::gauge::types::CodeLanguage;
use tree_sitter::Node;

const STREAM_LOOP: &[&str] = &[
    "forEach", "map", "filter", "flatMap", "anyMatch", "allMatch", "noneMatch", "reduce", "mapToInt", "mapToLong", "mapToDouble", "mapToObj",
    "peek", "takeWhile", "dropWhile", "removeIf", "replaceAll",
];
const STREAM_SEARCH: &[&str] = &["anyMatch", "allMatch", "noneMatch", "filter"];
const GROW: &[&str] = &[
    "add", "addAll", "put", "putAll", "putIfAbsent", "computeIfAbsent", "compute", "merge", "offer", "push", "addLast", "addFirst", "offerLast",
    "offerFirst",
];
const TAKE: &[&str] = &["poll", "take", "pollFirst", "removeFirst", "pollLast"];

re!(SHRINK, r"^(?:remove|clear|pop|retainAll|evict|invalidate|expire|prune|trim)");
re!(
    QUEUES,
    r"^(?:LinkedBlockingQueue|LinkedBlockingDeque|ConcurrentLinkedQueue|ConcurrentLinkedDeque|LinkedTransferQueue|PriorityBlockingQueue|DelayQueue)$"
);
re!(
    COLLECTIONS,
    r"^(?:ArrayList|LinkedList|HashMap|LinkedHashMap|TreeMap|ConcurrentHashMap|HashSet|LinkedHashSet|TreeSet|ArrayDeque|Vector|CopyOnWriteArrayList|ConcurrentSkipListMap|ConcurrentSkipListSet)$"
);
re!(LIST_BASE, r"^(?:List|ArrayList|LinkedList|Collection|Iterable|Vector|CopyOnWriteArrayList|Queue|Deque|ArrayDeque|Stack)$");
re!(SET_BASE, r"^(?:Set|HashSet|TreeSet|LinkedHashSet|EnumSet|SortedSet|NavigableSet|ConcurrentSkipListSet|CopyOnWriteArraySet)$");
re!(MAP_BASE, r"Map$");
re!(STR_BASE, r"^(?:String|StringBuilder|StringBuffer|CharSequence)$");
re!(ARRAY_TYPE, r"\[\]\s*$");
re!(LOCK_DECL, r"\b(?:Lock|ReentrantLock|ReadWriteLock|ReentrantReadWriteLock|StampedLock)\s+(\w+)\s*[=;]");
re!(CACHEABLE, r"@Cacheable\b");
re!(MEMO_BODY, r"\b(?:memo|cache|seen|dp)\b");
re!(VIEW_METHOD, r"^(?:values|keySet|entrySet|stream|toList|subList)$");
re!(KEYED_OF, r"^(?:List|Set|Map|Stream)$");
re!(INT_STREAM, r"^(?:Int|Long)Stream$");
re!(STREAM_TYPE, r"Stream$");
re!(ROOT_IDENT, r"^[A-Za-z_]\w*");
re!(WORD_ONLY, r"^\w+$");
re!(FOR_HEAD, r"^\(?([^;]*);([^;]*);");
re!(CONTAINS, r"^(?:contains|indexOf|lastIndexOf)$");
re!(COLLECT, r"^(?:collect|toList|toArray)$");
re!(HELPERS, r"^(?:Collections|Arrays)$");
re!(COPY_OF, r"^(?:List|Set|Map)$");
re!(LOCK_CALL, r"^(?:lock|lockInterruptibly|tryLock)$");
re!(LOCK_NAME, r"(?i)lock|mutex");
re!(PART_NAME, r"(?i)^(?:child|node|left|right|sub|next)");
re!(TIME_UNIT, r"^TimeUnit\.");
re!(EXEC, r"^(?:executeQuery|executeUpdate|execute)$");
re!(STMT, r"(?i)stmt|statement|ps|conn");
re!(REPO_RECV, r"(?:Repository|repository|Repo|repo)$");
re!(COMPARE_OP, r"^[<>]=?$");
re!(CAPACITY_KIND, r"^(?:decimal_integer_literal|hex_integer_literal|octal_integer_literal|binary_integer_literal|identifier|field_access|binary_expression)$");

/// The kind of a declared type: List is slow to search, Set and Map are fast.
fn type_kind(type_text: &str) -> Option<NameKind> {
    if ARRAY_TYPE.is_match(type_text) {
        return Some(NameKind::List);
    }
    let stripped = type_text.split('<').next().unwrap_or("").trim();
    let base = stripped.rsplit('.').next().unwrap_or("");
    if LIST_BASE.is_match(base) {
        Some(NameKind::List)
    } else if SET_BASE.is_match(base) {
        Some(NameKind::Set)
    } else if MAP_BASE.is_match(base) {
        Some(NameKind::Map)
    } else if STR_BASE.is_match(base) {
        Some(NameKind::Str)
    } else {
        None
    }
}

fn strip_ws(text: &str) -> String {
    text.chars().filter(|c| !c.is_whitespace()).collect()
}

fn is_literal(node: Node<'_>) -> bool {
    node.kind().ends_with("literal") || matches!(node.kind(), "true" | "false" | "null_literal")
}

/// The type of a `new` expression when it is a plain or a generic name. (Rumi does not read the type
/// of `new a.B()`, so a collection with a scoped name is not a store there.)
fn plain_type<'t>(node: Node<'t>) -> Option<Node<'t>> {
    field(node, "type").filter(|t| matches!(t.kind(), "type_identifier" | "generic_type"))
}

fn without_this(text: &str) -> &str {
    text.strip_prefix("this.").unwrap_or(text)
}

struct JCall<'t> {
    node: Node<'t>,
    callee: String,
    method: String,
    recv_node: Option<Node<'t>>,
    recv: String,
    args: Vec<Node<'t>>,
    line: u32,
}

struct JavaReader<'a, 'b> {
    scan: &'b mut Scan<'a>,
    src: &'a Source,
    class_stack: Vec<String>,
    /// True inside a constructor.
    ctor: bool,
    lock_fields: std::collections::HashSet<String>,
}

impl<'a, 'b> JavaReader<'a, 'b> {
    fn new(scan: &'b mut Scan<'a>) -> Self {
        let src: &'a Source = scan.src;
        let lock_fields = LOCK_DECL.captures_iter(&src.code).filter_map(|m| m.get(1).map(|g| g.as_str().to_owned())).collect();
        Self { scan, src, class_stack: Vec::new(), ctor: false, lock_fields }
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
            "class_declaration" | "enum_declaration" | "record_declaration" | "interface_declaration" => {
                self.cls(node, depth);
                return;
            }
            "method_declaration" | "constructor_declaration" | "compact_constructor_declaration" => {
                self.method(node, depth);
                return;
            }
            "lambda_expression" => {
                self.scan.enter(None, false, false);
                self.visit_kids(node, depth);
                self.scan.leave();
                return;
            }
            "for_statement" | "enhanced_for_statement" | "while_statement" | "do_statement" => {
                self.loop_(node, depth);
                return;
            }
            "method_invocation" => {
                self.call(node, depth);
                return;
            }
            "object_creation_expression" => self.new_call(node),
            "synchronized_statement" => {
                self.sync(node, depth);
                return;
            }
            "assignment_expression" => self.assign(node),
            "field_declaration" | "local_variable_declaration" => self.decl(node),
            "binary_expression" => self.compare(node),
            "string_literal" | "text_block" => self.str_(node),
            _ => {}
        }
        self.visit_kids(node, depth);
    }

    fn visit_kids(&mut self, node: Node<'a>, depth: usize) {
        for c in kids(node) {
            self.visit(c, depth + 1);
        }
    }

    fn cls(&mut self, node: Node<'a>, depth: usize) {
        let def = field(node, "name");
        let name = def.map(|d| self.t(d)).filter(|n| !n.is_empty()).unwrap_or("Class").to_owned();
        self.scan.classes.push(super::scan::ClassInfo { name: name.clone(), line: self.scan.line(def.unwrap_or(node)) });
        self.class_stack.push(name);
        self.visit_kids(node, depth);
        self.class_stack.pop();
    }

    fn method(&mut self, node: Node<'a>, depth: usize) {
        let cls = self.class_stack.last().cloned();
        let def = field(node, "name");
        let is_ctor = node.kind() != "method_declaration";
        let name = def.map(|d| self.t(d)).filter(|n| !n.is_empty()).unwrap_or("method").to_owned();
        let mods = kid(node, &["modifiers"]);
        let body = field(node, "body");
        let line = self.scan.line(def.unwrap_or(node));
        if let Some(params) = field(node, "parameters") {
            for p in real_kids(params) {
                if p.kind() != "formal_parameter" {
                    continue;
                }
                let (Some(pd), Some(ty)) = (field(p, "name"), field(p, "type")) else { continue };
                if let Some(kind) = type_kind(self.t(ty)) {
                    self.scan.kinds.insert(self.t(pd).to_owned(), kind);
                }
            }
        }
        let unit = UnitInit {
            name: if is_ctor {
                format!("{name} constructor")
            } else {
                cls.as_ref().map_or_else(|| name.clone(), |c| format!("{c}.{name}"))
            },
            self_name: if is_ctor { String::new() } else { name },
            kind: UnitKind::Method,
            owner: cls.clone(),
            line,
            memo: mods.is_some_and(|m| CACHEABLE.is_match(self.t(m))) || body.is_some_and(|b| MEMO_BODY.is_match(self.t(b))),
        };
        self.scan.enter(Some(unit), false, false);
        let was_ctor = self.ctor;
        self.ctor = is_ctor;
        let lock = mods.filter(|m| has_kid(*m, "synchronized")).map(|m| {
            if has_kid(m, "static") { format!("{}.class", cls.clone().unwrap_or_default()) } else { "this".to_owned() }
        });
        if let Some(lock) = &lock {
            self.scan.acquire(lock, line);
        }
        self.visit_kids(node, depth);
        if let Some(lock) = &lock {
            self.scan.release(lock);
        }
        self.ctor = was_ctor;
        self.scan.leave();
    }

    // -----------------------------------------------------------------------
    // Sizes and kinds
    // -----------------------------------------------------------------------

    fn args_of(&self, list: Option<Node<'a>>) -> Vec<Node<'a>> {
        list.map(real_kids).unwrap_or_default()
    }

    /// The method name, the receiver and the arguments of a method call.
    fn parts(&self, node: Node<'a>) -> (String, Option<Node<'a>>, Vec<Node<'a>>) {
        let method = field(node, "name").map(|n| self.t(n).to_owned()).unwrap_or_default();
        (method, field(node, "object"), self.args_of(field(node, "arguments")))
    }

    fn size_of(&self, node: Option<Node<'a>>) -> Option<Size> {
        let node = node?;
        if is_literal(node) {
            return None;
        }
        if node.kind() == "method_invocation" {
            let (method, recv, args) = self.parts(node);
            if let Some(r) = recv {
                if VIEW_METHOD.is_match(&method) {
                    return self.size_of(Some(r));
                }
                if self.t(r) == "Arrays" && method == "asList" && args.len() == 1 {
                    return self.size_of(args.first().copied());
                }
                if KEYED_OF.is_match(self.t(r)) && method == "of" {
                    return None;
                }
            }
        }
        Some(size_named(without_this(self.t(node))))
    }

    /// The collection that a stream walks: Some(None) for a fixed stream, None when it is not a stream.
    #[allow(clippy::option_option)]
    fn stream_base(&self, node: Option<Node<'a>>) -> Option<Option<Size>> {
        let mut n = node;
        for _ in 0..40 {
            let cur = n.filter(|x| x.kind() == "method_invocation")?;
            let (method, recv, args) = self.parts(cur);
            let r = recv.map_or("", |r| self.t(r));
            if (method == "stream" || method == "parallelStream") && recv.is_some() {
                if r == "Arrays" || r == "StreamSupport" {
                    return Some(self.size_of(args.first().copied()));
                }
                return Some(self.size_of(recv));
            }
            if (method == "range" || method == "rangeClosed") && INT_STREAM.is_match(r) {
                let end = args.get(1);
                return Some(match end {
                    Some(e) if !is_literal(*e) => Some(size_named(self.t(*e))),
                    _ => None,
                });
            }
            if method == "of" && STREAM_TYPE.is_match(r) {
                return Some(None);
            }
            if method == "chars" && recv.is_some() {
                return Some(self.size_of(recv));
            }
            n = recv;
        }
        None
    }

    fn kind_of_name(&self, text: &str) -> Option<NameKind> {
        self.scan.kinds.get(without_this(text)).copied()
    }

    fn list_like(&self, node: Option<Node<'a>>) -> bool {
        let Some(node) = node else { return false };
        if node.kind() == "method_invocation" {
            let (method, recv, _) = self.parts(node);
            return recv.is_some_and(|r| self.t(r) == "Arrays") && method == "asList";
        }
        if node.kind() != "identifier" && node.kind() != "field_access" {
            return false;
        }
        let text = self.t(node);
        match self.kind_of_name(text) {
            Some(kind) => kind == NameKind::List,
            None => pluralish(&last_name(text)),
        }
    }

    fn store_for(&self, recv: &str) -> Option<usize> {
        let cls = self.class_stack.last()?;
        let name = without_this(recv);
        if WORD_ONLY.is_match(name) { self.scan.find_store(name, Some(cls)) } else { None }
    }

    fn noun(&self, node: Option<Node<'a>>) -> Option<String> {
        let node = node?;
        match node.kind() {
            "identifier" => Some(words(self.t(node))),
            "object_creation_expression" => {
                let ty = plain_type(node).map_or("", |t| self.t(t));
                Some(words(last_name(ty).split('<').next().unwrap_or("")))
            }
            "field_access" | "method_invocation" => {
                let text = self.t(node);
                match ROOT_IDENT.find(text).map(|m| m.as_str()) {
                    Some(root) if root != "this" => Some(words(root)),
                    _ => None,
                }
            }
            _ => None,
        }
    }

    // -----------------------------------------------------------------------
    // Loops
    // -----------------------------------------------------------------------

    fn loop_(&mut self, node: Node<'a>, depth: usize) {
        let line = self.scan.line(node);
        let body = field(node, "body");
        let (size, counted, vars): (Option<Size>, bool, Vec<String>) = match node.kind() {
            "enhanced_for_statement" => {
                let vars = field(node, "name").map(|n| self.t(n).to_owned()).filter(|v| !v.is_empty()).into_iter().collect();
                (self.size_of(field(node, "value")), false, vars)
            }
            "for_statement" => {
                let head_start = kid(node, &["("]).map_or(node.start_byte(), |p| p.start_byte());
                let head_end = body.map_or(node.end_byte(), |b| b.start_byte());
                let head = self.src.text.get(head_start..head_end).unwrap_or("");
                let parts = FOR_HEAD.captures(head);
                let init = parts.as_ref().and_then(|p| p.get(1)).map_or("", |m| m.as_str());
                let cond = parts.as_ref().and_then(|p| p.get(2)).map_or("", |m| m.as_str());
                let (size, counted) = bound_of(cond, line, init);
                (size, counted, Vec::new())
            }
            _ => {
                let cond = field(node, "condition").map_or("", |c| self.t(c));
                let inner = cond.strip_prefix('(').and_then(|c| c.strip_suffix(')')).unwrap_or(cond);
                (bound_of(inner, line, "").0, false, Vec::new())
            }
        };
        for c in kids(node) {
            if Some(c) != body {
                self.visit(c, depth + 1);
            }
        }
        let Some(body) = body else { return };
        let Some(size) = size else {
            self.visit(body, depth + 1);
            return;
        };
        self.scan.loop_over(&size, line);
        self.scan.push(size, line, counted, vars);
        self.visit(body, depth + 1);
        self.scan.pop();
    }

    // -----------------------------------------------------------------------
    // Calls
    // -----------------------------------------------------------------------

    fn call(&mut self, node: Node<'a>, depth: usize) {
        let (method, recv, args) = self.parts(node);
        let recv_text = recv.map(|r| strip_ws(self.t(r))).unwrap_or_default();
        let c = JCall {
            node,
            callee: if recv.is_some() { format!("{recv_text}.{method}") } else { method.clone() },
            method,
            recv_node: recv,
            recv: recv_text,
            args,
            line: self.scan.line(field(node, "name").unwrap_or(node)),
        };
        self.checks(&c);
        self.risks(&c);
        let Some(size) = self.loop_call(&c) else {
            self.visit_kids(node, depth);
            return;
        };
        let list = field(node, "arguments");
        for k in kids(node) {
            if Some(k) == list {
                let lambda = c.args.iter().find(|a| a.kind() == "lambda_expression").copied();
                let params = lambda.map(|l| self.lambda_params(l)).unwrap_or_default();
                self.scan.push(size.clone(), c.line, false, params);
                self.visit(k, depth + 1);
                self.scan.pop();
            } else {
                self.visit(k, depth + 1);
            }
        }
    }

    fn lambda_params(&self, lambda: Node<'a>) -> Vec<String> {
        let Some(p) = field(lambda, "parameters") else { return Vec::new() };
        match p.kind() {
            "identifier" => vec![self.t(p).to_owned()],
            "inferred_parameters" => real_kids(p).into_iter().filter(|c| c.kind() == "identifier").map(|c| self.t(c).to_owned()).collect(),
            "formal_parameters" => real_kids(p).into_iter().filter_map(|f| field(f, "name")).map(|n| self.t(n).to_owned()).collect(),
            _ => Vec::new(),
        }
    }

    fn loop_call(&mut self, c: &JCall<'a>) -> Option<Size> {
        let recv = c.recv_node?;
        if !STREAM_LOOP.contains(&c.method.as_str()) {
            return None;
        }
        if !c.args.iter().any(|a| a.kind() == "lambda_expression" || a.kind() == "method_reference") {
            return None;
        }
        let base = self.stream_base(Some(recv));
        let direct = matches!(c.method.as_str(), "forEach" | "removeIf" | "replaceAll");
        if base.is_none() && !direct {
            return None;
        }
        let size = match base {
            None => self.size_of(Some(recv)),
            Some(b) => b,
        }?;
        if STREAM_SEARCH.contains(&c.method.as_str()) && !self.scan.frames.is_empty() {
            self.scan.search(&size, c.line);
        } else {
            self.scan.loop_over(&size, c.line);
        }
        Some(size)
    }

    fn checks(&mut self, c: &JCall<'a>) {
        let line = c.line;
        let method = c.method.as_str();
        if let Some(recv_node) = c.recv_node {
            if CONTAINS.is_match(method) && c.args.len() == 1 {
                let kind = self.kind_of_name(&c.recv);
                let literal = c.args.first().is_some_and(|a| a.kind() == "string_literal");
                if self.list_like(Some(recv_node)) && !(literal && kind.is_none())
                    && let Some(size) = self.size_of(Some(recv_node)) {
                        self.scan.search(&size, line);
                    }
            }
            if method == "sort" && !HELPERS.is_match(&c.recv)
                && let Some(size) = self.size_of(Some(recv_node)) {
                    self.scan.sort(&size, line);
                }
            if method == "sorted"
                && let Some(Some(base)) = self.stream_base(Some(recv_node)) {
                    self.scan.sort(&base, line);
                }
            if COLLECT.is_match(method)
                && let Some(Some(base)) = self.stream_base(Some(recv_node)) {
                    self.scan.build(&base, line);
                }
            if method == "clone" && c.args.is_empty() && self.list_like(Some(recv_node))
                && let Some(size) = self.size_of(Some(recv_node)) {
                    self.scan.copy(&size, line);
                }
            if GROW.contains(&method) && !self.scan.frames.is_empty() && self.kind_of_name(&c.recv) != Some(NameKind::Str) {
                let name = without_this(&c.recv);
                let label = size_named(name).label.unwrap_or_else(|| c.recv.clone());
                self.scan.grow(&label, line);
            }
            let store = self.store_for(&c.recv);
            if store.is_some() {
                if GROW.contains(&method) {
                    let noun = pick_noun(&[
                        self.noun(c.args.last().copied()),
                        self.noun(c.args.get(1).copied()),
                        self.noun(c.args.first().copied()),
                    ]);
                    self.scan.store_op(store, StoreOp::Grow, line, noun.as_deref());
                } else if TAKE.contains(&method) {
                    self.scan.store_op(store, StoreOp::Take, line, None);
                } else if SHRINK.is_match(method) {
                    self.scan.store_op(store, StoreOp::Shrink, line, None);
                }
            }
            let lock_id = without_this(&c.recv).to_owned();
            if LOCK_CALL.is_match(method) && self.is_lock(&lock_id) {
                self.scan.acquire(&lock_id, line);
            }
            if method == "unlock" && self.is_lock(&lock_id) {
                self.scan.release(&lock_id);
            }
        }
        if HELPERS.is_match(&c.recv) && (method == "sort" || method == "parallelSort")
            && let Some(size) = self.size_of(c.args.first().copied()) {
                self.scan.sort(&size, line);
            }
        if COPY_OF.is_match(&c.recv) && method == "copyOf"
            && let Some(size) = self.size_of(c.args.first().copied()) {
                self.scan.copy(&size, line);
            }
        if c.recv == "Arrays" && method == "copyOf"
            && let Some(size) = self.size_of(c.args.first().copied()) {
                self.scan.copy(&size, line);
            }
        let self_call = self
            .scan
            .unit()
            .is_some_and(|u| !u.self_name.is_empty() && method == u.self_name && (c.recv_node.is_none() || c.recv == "this"));
        if self_call {
            let part = c.args.iter().any(|a| a.kind() == "field_access" || PART_NAME.is_match(self.t(*a)));
            self.scan.self_call(line, part);
        }
    }

    fn is_lock(&self, id: &str) -> bool {
        self.lock_fields.contains(id) || LOCK_NAME.is_match(&last_name(id))
    }

    /// True when a builder chain calls the method, for example HttpRequest.newBuilder()...timeout().
    fn chain_has(&self, node: Node<'a>, name: &str) -> bool {
        let mut n = node;
        while let Some(p) = n.parent() {
            if p.kind() != "method_invocation" || field(p, "object") != Some(n) {
                break;
            }
            if self.parts(p).0 == name {
                return true;
            }
            n = p;
        }
        false
    }

    fn risks(&mut self, c: &JCall<'a>) {
        let line = c.line;
        let method = c.method.as_str();
        let recv = c.recv.as_str();
        if let Some(lock) = self.scan.last_held().map(str::to_owned) {
            let slow = c.callee == "Thread.sleep"
                || (method == "sleep" && TIME_UNIT.is_match(recv))
                || http_call(CodeLanguage::Java, &c.callee, recv, method)
                || (EXEC.is_match(method) && STMT.is_match(recv))
                || recv == "Files";
            if slow {
                let name = self.scan.fn_name();
                self.scan.risk(locked_call_risk(name.as_deref(), &c.callee, &lock, line));
            }
        }
        if let Some(inner) = self.scan.frames.last().map(|f| f.size.label.clone())
            && let Some(kind) = round_trip(CodeLanguage::Java, &c.callee, recv, method) {
                let name = self.scan.fn_name();
                self.scan.risk(round_trip_risk(name.as_deref(), &c.callee, kind, inner.as_deref(), line, recv));
            }
        if recv == "HttpRequest" && method == "newBuilder" && !self.chain_has(c.node, "timeout") {
            self.scan.risk(no_timeout_risk("HttpRequest.newBuilder()", line, "Add .timeout(Duration.ofSeconds(10))."));
        }
        if recv == "HttpClient" && method == "newHttpClient" {
            self.scan.risk(no_timeout_risk(
                "HttpClient.newHttpClient()",
                line,
                "Use HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).",
            ));
        }
        if recv == "HttpClient" && method == "newBuilder" && !self.chain_has(c.node, "connectTimeout") {
            self.scan.risk(no_timeout_risk("HttpClient.newBuilder()", line, "Add .connectTimeout(Duration.ofSeconds(10))."));
        }
        if recv == "Executors" && method == "newCachedThreadPool" {
            self.scan.risk(cached_pool_risk(line));
        }
        if method == "findAll" && c.args.is_empty() && REPO_RECV.is_match(recv) {
            let stripped = REPO_RECV.replace(&last_name(recv), "").into_owned();
            let table = if stripped.is_empty() { recv.to_owned() } else { stripped };
            let name = self.scan.fn_name();
            self.scan.risk(reads_all_risk(
                name.as_deref(),
                &table,
                line,
                &format!("{}()", c.callee),
                "Use a Pageable, and read the rows in pages.",
            ));
        }
    }

    /// new Thread() in a loop, a queue with no capacity, and copies of collections.
    fn new_call(&mut self, node: Node<'a>) {
        let ty = field(node, "type").map_or("", |t| self.t(t));
        let base = last_name(ty.split('<').next().unwrap_or(""));
        let args = self.args_of(field(node, "arguments"));
        let line = self.scan.line(node);
        let first = args.first().copied();
        if base == "Thread"
            && let Some(label) = self.scan.frames.last().map(|f| f.size.label.clone()) {
                let name = self.scan.fn_name();
                self.scan.risk(threads_risk(
                    CodeLanguage::Java,
                    name.as_deref(),
                    label.as_deref(),
                    line,
                    "new Thread",
                    "Use an ExecutorService with a fixed size.",
                ));
            }
        if QUEUES.is_match(&base) {
            let capacity = first.is_some_and(|f| CAPACITY_KIND.is_match(f.kind()));
            let unbounded = !matches!(base.as_str(), "LinkedBlockingQueue" | "LinkedBlockingDeque") || !capacity;
            if unbounded || first.is_some_and(|f| self.list_like(Some(f))) {
                let holder = node
                    .parent()
                    .filter(|p| p.kind() == "variable_declarator")
                    .and_then(|p| field(p, "name"))
                    .map(|n| self.t(n).to_owned());
                self.scan.risk(queue_risk(
                    &holder.unwrap_or_else(|| format!("new {base}")),
                    line,
                    "Use a bounded queue, for example new ArrayBlockingQueue<>(1000).",
                ));
            }
        }
        if COLLECTIONS.is_match(&base) && args.len() == 1
            && let Some(first) = first.filter(|f| matches!(f.kind(), "identifier" | "field_access" | "method_invocation"))
                && (self.list_like(Some(first)) || self.kind_of_name(self.t(first)).is_some())
                    && let Some(size) = self.size_of(Some(first)) {
                        self.scan.copy(&size, line);
                    }
    }

    fn sync(&mut self, node: Node<'a>, depth: usize) {
        let paren = kid(node, &["parenthesized_expression"]);
        let text = paren.map_or("", |p| self.t(p));
        let inner = text.strip_prefix('(').and_then(|t| t.strip_suffix(')')).unwrap_or(text).trim();
        let id = without_this(inner).to_owned();
        let line = self.scan.line(node);
        let body = field(node, "body");
        for c in kids(node) {
            if Some(c) == body {
                self.scan.acquire(&id, line);
                self.visit(c, depth + 1);
                self.scan.release(&id);
            } else {
                self.visit(c, depth + 1);
            }
        }
    }

    // -----------------------------------------------------------------------
    // Declarations and assignments
    // -----------------------------------------------------------------------

    fn decl(&mut self, node: Node<'a>) {
        let cls = self.class_stack.last().cloned();
        let is_field = node.kind() == "field_declaration";
        let type_text = field(node, "type").map_or("", |t| self.t(t));
        for c in kids(node) {
            if c.kind() != "variable_declarator" {
                continue;
            }
            let def = field(c, "name");
            let name = def.map(|d| self.t(d).to_owned()).unwrap_or_default();
            let init = field(c, "value");
            let made_type = init.filter(|i| i.kind() == "object_creation_expression").and_then(plain_type).map(|t| self.t(t));
            let kind = type_kind(type_text).or_else(|| made_type.and_then(type_kind));
            if let Some(kind) = kind {
                self.scan.kinds.insert(name.clone(), kind);
            }
            if let (true, Some(cls), Some(made)) = (is_field, &cls, made_type) {
                let made = last_name(made.split('<').next().unwrap_or(""));
                if COLLECTIONS.is_match(&made) {
                    let line = self.scan.line(def.unwrap_or(c));
                    self.scan.store(&name, Some(cls), &made, line);
                }
            }
        }
    }

    fn assign(&mut self, node: Node<'a>) {
        let (Some(left), Some(right)) = (field(node, "left"), field(node, "right")) else { return };
        let op = field(node, "operator").map_or("", |o| self.t(o));
        let name = without_this(self.t(left)).to_owned();
        let cls = self.class_stack.last().cloned();
        let line = self.scan.line(node);
        if op == "+=" && !self.scan.frames.is_empty() {
            if self.kind_of_name(&name) == Some(NameKind::Str) || right.kind() == "string_literal" {
                self.scan.concat(&name, line);
            }
            return;
        }
        let Some(cls) = cls else { return };
        if op != "=" || !WORD_ONLY.is_match(&name) {
            return;
        }
        let existing = self.scan.find_store(&name, Some(&cls));
        if right.kind() == "object_creation_expression" {
            let made = plain_type(right).map_or("", |t| self.t(t));
            let made = last_name(made.split('<').next().unwrap_or(""));
            if existing.is_none() && self.ctor && COLLECTIONS.is_match(&made) {
                self.scan.store(&name, Some(&cls), &made, line);
                return;
            }
        }
        if existing.is_some() && !self.ctor {
            self.scan.store_op(existing, StoreOp::Shrink, line, None);
        }
    }

    /// A size check: cache.size() > MAX keeps a limit.
    fn compare(&mut self, node: Node<'a>) {
        let Some(op) = field(node, "operator") else { return };
        if !COMPARE_OP.is_match(self.t(op)) {
            return;
        }
        for side in [field(node, "left"), field(node, "right")].into_iter().flatten() {
            if side.kind() != "method_invocation" {
                continue;
            }
            let (method, recv, _) = self.parts(side);
            if let (true, Some(recv)) = (method == "size", recv) {
                let store = self.store_for(self.t(recv));
                let line = self.scan.line(node);
                self.scan.store_op(store, StoreOp::Check, line, None);
            }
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

/// Read one Java file into the scan.
pub fn read_java(scan: &mut Scan<'_>) {
    let src = scan.src;
    let Some(root) = root_of(src) else { return };
    JavaReader::new(scan).visit(root, 0);
}

#[cfg(test)]
mod tests {
    use super::super::readers::testkit::{estimate, fixture, read, risks_of, snippets};
    use crate::gauge::types::{EstimateKind, RiskKind};

    fn rules() -> super::super::readers::Readout {
        snippets(&[(
            "src/main/java/a/Svc.java",
            &[
                "package a;",
                "import java.util.*;",
                "import java.util.concurrent.*;",
                "public class Svc {",
                "  private final Map<String, Long> hits = new HashMap<>();",
                "  private final BlockingQueue<String> q = new LinkedBlockingQueue<>();",
                "  private final ExecutorService pool = Executors.newFixedThreadPool(16);",
                "  private final List<String> names = new ArrayList<>();",
                "  public void count(String key) { hits.merge(key, 1L, Long::sum); }",
                "  public long matches(List<Order> orders, List<Item> items) {",
                "    long n = 0;",
                "    for (Order o : orders) {",
                "      n += items.stream().filter(i -> i.orderId == o.id).count();",
                "    }",
                "    return n;",
                "  }",
                "  public boolean seen(List<String> ids, Set<String> set) {",
                "    for (String id : ids) { if (names.contains(id) || set.contains(id)) return true; }",
                "    return false;",
                "  }",
                "  public synchronized void slow() throws Exception { Thread.sleep(100); }",
                "  public void spawn(List<Runnable> jobs) { for (Runnable j : jobs) { new Thread(j).start(); } }",
                "  public List<Order> all() { return orderRepository.findAll(); }",
                "  public String join(List<String> parts) { String s = \"\"; for (String p : parts) { s += p; } return s; }",
                "  public void load(List<Long> ids) {",
                "    for (Long id : ids) jdbcTemplate.queryForObject(\"SELECT name FROM users WHERE id = ?\", String.class, id);",
                "  }",
                "}",
            ],
        )])
    }

    #[test]
    fn streams_searches_and_string_growth_in_loops() {
        let code = rules();
        let matches = estimate(&code, "Svc.matches");
        assert_eq!(matches.time, "O(n·m)");
        assert_eq!(matches.why, "a search in items in a loop over orders (line 13)");
        assert_eq!(matches.fix.as_deref(), Some("A HashMap or a HashSet of items makes it O(n)."));
        let seen = estimate(&code, "Svc.seen");
        assert_eq!(seen.time, "O(n·m)");
        assert_eq!(seen.why, "a search in names in a loop over ids (line 18)");
        let join = estimate(&code, "Svc.join");
        assert_eq!(join.time, "O(n²)");
        assert_eq!(join.fix.as_deref(), Some("Use a StringBuilder."));
        let class = estimate(&code, "Svc");
        assert_eq!((class.kind, class.time.as_str(), class.space.as_str()), (EstimateKind::Class, "O(n·m)", "no limit"));
        assert_eq!(class.why, "a HashMap that grows with each key (line 9)");
    }

    #[test]
    fn threads_queues_locks_and_queries() {
        let code = rules();
        let got: Vec<(RiskKind, u32)> = code.risks.iter().map(|r| (r.kind, r.line)).collect();
        assert_eq!(
            got,
            vec![
                (RiskKind::NoLimit, 5),
                (RiskKind::NoLimit, 6),
                (RiskKind::BlocksThread, 21),
                (RiskKind::UnboundedThreads, 22),
                (RiskKind::ReadsAllRows, 23),
                (RiskKind::NPlusOne, 26),
            ]
        );
        assert_eq!(
            risks_of(&code, RiskKind::BlocksThread)[0].detail,
            "Svc.slow calls Thread.sleep while it holds the lock of the object (line 21). All other threads that need the lock of the object wait too."
        );
    }

    #[test]
    fn the_java_files_of_the_polyglot_sample() {
        let files: Vec<(String, String)> = fixture("polyglot").into_iter().filter(|(p, _)| p.ends_with(".java")).collect();
        let code = read(&files);
        let got: Vec<(RiskKind, &str, u32, Option<u32>)> =
            code.risks.iter().map(|r| (r.kind, r.file.as_str(), r.line, r.other.as_ref().map(|o| o.line))).collect();
        assert_eq!(
            got,
            vec![
                (RiskKind::LockOrder, "src/main/java/com/shop/Ledger.java", 23, Some(32)),
                (RiskKind::UnboundedThreads, "src/main/java/com/shop/Ledger.java", 14, None),
                (RiskKind::NoTimeout, "src/main/java/com/shop/Ledger.java", 43, None),
            ]
        );
        assert!(risks_of(&code, RiskKind::LockOrder)[0].detail.contains("Ledger.transfer takes balances, then journal; Ledger.refund takes journal, then balances"));
        assert_eq!(risks_of(&code, RiskKind::UnboundedThreads)[0].title, "Threads with no limit");
        assert_eq!(risks_of(&code, RiskKind::NoTimeout)[0].code.as_deref(), Some("HttpRequest.newBuilder()"));
    }
}
