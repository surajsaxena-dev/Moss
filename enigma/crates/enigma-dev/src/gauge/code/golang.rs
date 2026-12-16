//! The reader of Go (`golang.ts` of Rumi). It finds the loops, searches, sorts and growth of each
//! function. It also finds these risks under load:
//! - two mutexes in two orders,
//! - a query in a loop,
//! - an HTTP call with no timeout,
//! - goroutines with no limit,
//! - a map that only grows.

use super::cost::{Size, bound_of, re, size_named};
use super::risks::{SQL_FIX, no_timeout_risk, reads_all_risk, round_trip, round_trip_risk, short_sql, sql_reads_all, threads_risk};
use super::scan::{NameKind, Scan, StoreOp, UnitInit, UnitKind, pick_noun};
use super::syntax::{MAX_DEPTH, Source, field, kid, kids, last_name, names_in, real_kids, root_of, short_call, unquote_string, words};
use crate::gauge::types::CodeLanguage;
use tree_sitter::Node;

re!(
    SORTS,
    r"^(?:sort\.(?:Slice|SliceStable|Strings|Ints|Float64s|Sort|Stable)|slices\.(?:Sort|SortFunc|SortStableFunc))$"
);
re!(LIMITS, r"<-\s*sem\b|\bsem\s*<-|SetLimit\(|semaphore\.|\.Acquire\(|\blimiter\b|\bworkers?\s*:?=");
re!(DEFAULT_TIMEOUT, r"http\.DefaultClient\.Timeout\s*=");
re!(SLICES_SEARCH, r"^slices\.(?:Contains|Index|IndexFunc|ContainsFunc)$");
re!(CLONE, r"^(?:slices|maps)\.Clone$");
re!(OWNER, r"(\w+)\s*(?:\[[^\]]*\])?\s*$");
re!(MEMO, r"\b(?:memo|cache|seen|dp)\b");
re!(ELLIPSIS_END, r"\.\.\.\s*\)$");
re!(EMPTY_SLICE, r"^\[\]\w*(?:\(nil\)|\{\})$");
re!(LEN_ARG, r"\blen\(\s*([\w.]+)\s*\)");
re!(WORD_ONLY, r"^\w+$");
re!(HTTP_GET, r"^(?:Get|Post|PostForm|Head)$");
re!(DB_RECV, r"(?i)\bdb\b|gorm");
re!(DB_RECV_UPPER, r"DB");
re!(FIND_LIMITED, r"\.(?:Where|Limit|First|Take|Scopes|Offset|Raw)\(");
re!(ADDR_TARGET, r"^&\s*(\w+)");
re!(PART_NAME, r"(?i)^(?:child|node|left|right|sub|next)");
re!(ROOT_NAME, r"^&?\s*([A-Za-z_]\w*)");
re!(MAP_DECL, r"^map\[|^make\(\s*map\[");
re!(LIST_DECL, r"^\[\]|^make\(\s*\[\]");
re!(STR_DECL, r#"^"|^`"#);
re!(TIMEOUT_KEY, r"\bTimeout\s*:");

const NO_TIMEOUT_FIX: &str = "Use an http.Client with a Timeout.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LoopKind {
    Size,
    Counted,
    Fixed,
    Endless,
}

fn strip_ws(text: &str) -> String {
    text.chars().filter(|c| !c.is_whitespace()).collect()
}

struct GoReader<'a, 'b> {
    scan: &'b mut Scan<'a>,
    src: &'a Source,
    loops: Vec<LoopKind>,
    /// The start and the end of the function that we are in.
    fn_spans: Vec<(usize, usize)>,
    /// The receiver name of the current method, for calls to itself: s.walk().
    recv_name: String,
    deferring: bool,
    in_go: u32,
    default_timeout: bool,
}

impl<'a, 'b> GoReader<'a, 'b> {
    fn new(scan: &'b mut Scan<'a>) -> Self {
        let src: &'a Source = scan.src;
        Self {
            scan,
            src,
            loops: Vec::new(),
            fn_spans: Vec::new(),
            recv_name: String::new(),
            deferring: false,
            in_go: 0,
            default_timeout: DEFAULT_TIMEOUT.is_match(&src.code),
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
            "function_declaration" | "method_declaration" => {
                self.fn_(node, depth);
                return;
            }
            "func_literal" => {
                self.scan.enter(None, false, false);
                self.visit_kids(node, depth);
                self.scan.leave();
                return;
            }
            "for_statement" => {
                self.loop_(node, depth);
                return;
            }
            "call_expression" => self.call(node),
            "go_statement" => {
                self.go_statement(node);
                // A goroutine runs at the same time as the loop, so its calls are not round trips in a row.
                self.in_go += 1;
                self.visit_kids(node, depth);
                self.in_go -= 1;
                return;
            }
            "defer_statement" => {
                let was = self.deferring;
                self.deferring = true;
                self.visit_kids(node, depth);
                self.deferring = was;
                return;
            }
            "assignment_statement" => self.assign(node),
            "var_spec" | "short_var_declaration" => self.decl(node),
            "composite_literal" => self.literal(node),
            "selector_expression" => self.selector(node),
            "interpreted_string_literal" | "raw_string_literal" => self.str_(node),
            _ => {}
        }
        self.visit_kids(node, depth);
    }

    fn visit_kids(&mut self, node: Node<'a>, depth: usize) {
        for c in kids(node) {
            self.visit(c, depth + 1);
        }
    }

    fn fn_(&mut self, node: Node<'a>, depth: usize) {
        let mut name = "func".to_owned();
        let mut owner: Option<String> = None;
        let mut recv = String::new();
        let name_node = field(node, "name");
        if let Some(n) = name_node.map(|n| self.t(n)).filter(|n| !n.is_empty()) {
            name = n.to_owned();
        }
        if node.kind() == "method_declaration" {
            let param = field(node, "receiver").and_then(|r| kid(r, &["parameter_declaration"]));
            if let Some(p) = param {
                recv = field(p, "name").map(|n| self.t(n).to_owned()).unwrap_or_default();
                owner = OWNER.captures(self.t(p)).and_then(|m| m.get(1)).map(|m| m.as_str().to_owned());
            }
        }
        let body_text = field(node, "body").map_or("", |b| self.t(b));
        let unit = UnitInit {
            name: owner.as_ref().map_or_else(|| name.clone(), |o| format!("{o}.{name}")),
            self_name: name,
            kind: if owner.is_some() { UnitKind::Method } else { UnitKind::Function },
            owner,
            line: self.scan.line(name_node.unwrap_or(node)),
            memo: MEMO.is_match(body_text),
        };
        self.scan.enter(Some(unit), false, false);
        let saved_loops = std::mem::take(&mut self.loops);
        let saved_recv = std::mem::replace(&mut self.recv_name, recv);
        self.fn_spans.push((node.start_byte(), node.end_byte()));
        self.visit_kids(node, depth);
        self.fn_spans.pop();
        self.loops = saved_loops;
        self.recv_name = saved_recv;
        self.scan.leave();
    }

    /// An expression list with one expression is that expression.
    fn single(&self, node: Option<Node<'a>>) -> Option<Node<'a>> {
        let node = node?;
        if node.kind() == "expression_list" {
            let items = real_kids(node);
            if items.len() == 1 {
                return items.first().copied();
            }
        }
        Some(node)
    }

    fn size_of(&self, node: Option<Node<'a>>) -> Option<Size> {
        let node = self.single(node)?;
        if matches!(node.kind(), "int_literal" | "float_literal" | "imaginary_literal" | "rune_literal")
            || matches!(node.kind(), "interpreted_string_literal" | "raw_string_literal" | "composite_literal")
        {
            return None;
        }
        if node.kind() == "call_expression" {
            let callee = field(node, "function").map_or("", |f| self.t(f));
            let args = self.args_of(node);
            if matches!(callee, "maps.Keys" | "maps.Values" | "len")
                && let Some(first) = args.first() {
                    return self.size_of(Some(*first));
                }
        }
        Some(size_named(self.t(node)))
    }

    fn args_of(&self, call: Node<'a>) -> Vec<Node<'a>> {
        let Some(list) = field(call, "arguments") else { return Vec::new() };
        real_kids(list)
            .into_iter()
            .filter_map(|c| if c.kind() == "variadic_argument" { real_kids(c).first().copied() } else { Some(c) })
            .collect()
    }

    fn loop_(&mut self, node: Node<'a>, depth: usize) {
        let line = self.scan.line(node);
        let body = field(node, "body");
        let mut size: Option<Size> = None;
        let mut kind = LoopKind::Endless;
        let range = kid(node, &["range_clause"]);
        let clause = kid(node, &["for_clause"]);
        if let Some(range) = range {
            size = self.size_of(field(range, "right"));
            kind = if size.is_some() { LoopKind::Size } else { LoopKind::Fixed };
        } else if let Some(clause) = clause {
            let text = self.t(clause);
            let mut parts = text.split(';');
            let init = parts.next().unwrap_or("");
            let cond = parts.next().unwrap_or("");
            let (bounded, counted) = bound_of(cond, line, init);
            kind = if bounded.is_none() {
                if cond.trim().is_empty() { LoopKind::Endless } else { LoopKind::Fixed }
            } else if counted {
                LoopKind::Counted
            } else {
                LoopKind::Size
            };
            size = bounded;
        } else {
            let cond = real_kids(node).into_iter().rfind(|c| Some(*c) != body);
            if let Some(cond) = cond {
                size = bound_of(self.t(cond), line, "").0;
                kind = if size.is_some() { LoopKind::Size } else { LoopKind::Fixed };
            }
        }
        for c in kids(node) {
            if Some(c) != body {
                self.visit(c, depth + 1);
            }
        }
        let Some(body) = body else { return };
        self.loops.push(kind);
        let pushed = size.is_some();
        if let Some(size) = size {
            self.scan.loop_over(&size, line);
            let vars = range.and_then(|r| field(r, "left")).map(|l| names_in(&self.src.text, l, &["identifier"])).unwrap_or_default();
            self.scan.push(size, line, kind == LoopKind::Counted, vars);
        }
        self.visit(body, depth + 1);
        if pushed {
            self.scan.pop();
        }
        self.loops.pop();
    }

    fn store_for(&self, name: &str) -> Option<usize> {
        if WORD_ONLY.is_match(name) { self.scan.find_store(name, None) } else { None }
    }

    fn call(&mut self, node: Node<'a>) {
        let Some(f) = field(node, "function") else { return };
        let mut method = String::new();
        let mut recv = String::new();
        let mut at = node;
        if f.kind() == "identifier" {
            method = self.t(f).to_owned();
        } else if f.kind() == "selector_expression" {
            if let Some(last) = field(f, "field") {
                method = self.t(last).to_owned();
                at = last;
            }
            recv = field(f, "operand").map(|o| strip_ws(self.t(o))).unwrap_or_default();
        }
        let callee = if recv.is_empty() { method.clone() } else { format!("{recv}.{method}") };
        let args = self.args_of(node);
        let line = self.scan.line(at);
        let first = args.first().copied();
        if SLICES_SEARCH.is_match(&callee)
            && let Some(size) = self.size_of(first) {
                self.scan.search(&size, line);
            }
        if SORTS.is_match(&callee)
            && let Some(size) = self.size_of(first) {
                self.scan.sort(&size, line);
            }
        if CLONE.is_match(&callee)
            && let Some(size) = self.size_of(first) {
                self.scan.copy(&size, line);
            }
        if method == "append" && recv.is_empty() && args.len() == 2 && ELLIPSIS_END.is_match(self.t(node)) {
            let size = self.size_of(args.get(1).copied());
            if let Some(size) = size
                && EMPTY_SLICE.is_match(&strip_ws(first.map_or("", |a| self.t(a)))) {
                    self.scan.copy(&size, line);
                }
        }
        if f.kind() == "identifier" && self.t(f) == "make"
            && let Some(m) = LEN_ARG.captures(self.t(node)).and_then(|c| c.get(1)) {
                self.scan.build(&size_named(m.as_str()), line);
            }
        if method == "delete" && recv.is_empty()
            && let Some(a) = first {
                let store = self.store_for(self.t(a));
                self.scan.store_op(store, StoreOp::Shrink, line, None);
            }
        if (method == "Lock" || method == "RLock") && !recv.is_empty() {
            self.scan.acquire(&recv, line);
        }
        if (method == "Unlock" || method == "RUnlock") && !recv.is_empty() && !self.deferring {
            self.scan.release(&recv);
        }
        let self_call = self.scan.unit().is_some_and(|u| {
            !u.self_name.is_empty()
                && method == u.self_name
                && ((recv.is_empty() && u.kind == UnitKind::Function) || (recv == self.recv_name && u.kind == UnitKind::Method))
        });
        if self_call {
            let part = args.iter().any(|a| a.kind() == "selector_expression" || PART_NAME.is_match(self.t(*a)));
            self.scan.self_call(line, part);
        }
        if let Some(inner) = self.scan.frames.last().map(|f| f.size.label.clone())
            && self.in_go == 0
                && let Some(kind) = round_trip(CodeLanguage::Go, &callee, &recv, &method) {
                    let name = self.scan.fn_name();
                    self.scan.risk(round_trip_risk(name.as_deref(), &callee, kind, inner.as_deref(), line, &recv));
                }
        if recv == "http" && HTTP_GET.is_match(&method) && !self.default_timeout {
            let texts: Vec<String> = args.iter().map(|a| self.t(*a).to_owned()).collect();
            self.scan.risk(no_timeout_risk(&short_call(&callee, &texts), line, NO_TIMEOUT_FIX));
        }
        if method == "Find" && !recv.is_empty() && (DB_RECV.is_match(&recv) || DB_RECV_UPPER.is_match(&recv)) {
            let limited = FIND_LIMITED.is_match(&recv);
            let target = first.and_then(|a| ADDR_TARGET.captures(self.t(a))).and_then(|m| m.get(1)).map(|m| m.as_str().to_owned());
            if let (Some(target), false) = (target, limited) {
                let name = self.scan.fn_name();
                self.scan.risk(reads_all_risk(
                    name.as_deref(),
                    &target,
                    line,
                    &format!("{callee}(&{target})"),
                    "Add Where or Limit, and read the rows in pages.",
                ));
            }
        }
    }

    fn go_statement(&mut self, node: Node<'a>) {
        if self.loops.is_empty() {
            return;
        }
        if self.loops.iter().all(|k| matches!(k, LoopKind::Counted | LoopKind::Fixed)) {
            return;
        }
        if let Some((from, to)) = self.fn_spans.last()
            && self.src.code.get(*from..*to).is_some_and(|text| LIMITS.is_match(text)) {
                return;
            }
        let label = self.scan.frames.last().and_then(|f| f.size.label.clone());
        let name = self.scan.fn_name();
        let line = self.scan.line(node);
        self.scan.risk(threads_risk(
            CodeLanguage::Go,
            name.as_deref(),
            label.as_deref(),
            line,
            "go",
            "Limit the goroutines, for example with errgroup SetLimit or a semaphore channel.",
        ));
    }

    fn assign(&mut self, node: Node<'a>) {
        let (Some(left), Some(right)) = (self.single(field(node, "left")), self.single(field(node, "right"))) else { return };
        let op = field(node, "operator").map_or("", |o| self.t(o));
        let name = strip_ws(self.t(left));
        let line = self.scan.line(node);
        if op == "+=" && !self.scan.frames.is_empty() {
            let is_str = self.scan.kinds.get(&name) == Some(&NameKind::Str)
                || matches!(right.kind(), "interpreted_string_literal" | "raw_string_literal");
            if is_str {
                self.scan.concat(&name, line);
            }
            return;
        }
        if op != "=" {
            return;
        }
        if right.kind() == "call_expression" && field(right, "function").map(|f| self.t(f)) == Some("append") {
            let args = self.args_of(right);
            if let Some(first) = args.first()
                && self.t(*first) == name {
                    if !self.scan.frames.is_empty() {
                        let label = size_named(&name).label.unwrap_or_else(|| name.clone());
                        self.scan.grow(&label, line);
                    }
                    let store = self.store_for(&name);
                    let noun = pick_noun(&[self.noun_of(args.get(1).copied())]);
                    self.scan.store_op(store, StoreOp::Grow, line, noun.as_deref());
                }
            return;
        }
        if left.kind() == "index_expression" {
            let obj = field(left, "operand").map(|o| self.t(o)).unwrap_or("");
            let store = self.store_for(obj);
            if store.is_some() || self.scan.kinds.get(obj) == Some(&NameKind::Map) {
                if !self.scan.frames.is_empty() {
                    self.scan.grow(obj, line);
                }
                let noun = pick_noun(&[self.noun_of(Some(right)), self.noun_of(field(left, "index"))]);
                self.scan.store_op(store, StoreOp::Grow, line, noun.as_deref());
            }
            return;
        }
        if self.scan.unit().is_some() {
            let store = self.store_for(&name);
            self.scan.store_op(store, StoreOp::Shrink, line, None);
        }
    }

    fn noun_of(&self, node: Option<Node<'a>>) -> Option<String> {
        let node = node?;
        ROOT_NAME.captures(self.t(node)).and_then(|m| m.get(1)).map(|m| words(m.as_str()))
    }

    /// Names and their kinds, and module values that hold a map or a slice.
    fn decl(&mut self, node: Node<'a>) {
        let (defs, value, type_text): (Vec<Node<'a>>, Option<Node<'a>>, &str) = if node.kind() == "var_spec" {
            let names: Vec<Node<'a>> = {
                let mut cursor = node.walk();
                node.children_by_field_name("name", &mut cursor).collect()
            };
            (names, field(node, "value"), field(node, "type").map_or("", |t| self.t(t)))
        } else {
            let names = field(node, "left").map(|l| real_kids(l).into_iter().filter(|c| c.kind() == "identifier").collect()).unwrap_or_default();
            (names, field(node, "right"), "")
        };
        let Some(first) = defs.first().copied() else { return };
        let text = value.map_or(type_text, |v| self.t(v));
        let kind = if MAP_DECL.is_match(text) {
            Some(NameKind::Map)
        } else if LIST_DECL.is_match(text) {
            Some(NameKind::List)
        } else if STR_DECL.is_match(text) || type_text == "string" {
            Some(NameKind::Str)
        } else {
            None
        };
        let name = self.t(first).to_owned();
        if let Some(k) = kind {
            self.scan.kinds.insert(name.clone(), k);
        }
        let in_source = |n: Node<'a>| n.kind() == "source_file";
        let top = node.kind() == "var_spec"
            && node.parent().is_some_and(|p| in_source(p) || p.parent().is_some_and(|g| in_source(g) || g.parent().is_some_and(in_source)));
        if top && self.scan.unit().is_none() && value.is_some() && matches!(kind, Some(NameKind::Map | NameKind::List)) {
            let store_kind = if kind == Some(NameKind::Map) { "map" } else { "slice" };
            let line = self.scan.line(first);
            self.scan.store(&name, None, store_kind, line);
            let escaped = regex::escape(&name);
            let pattern = format!(r"len\(\s*{escaped}\s*\)\s*[<>]|[<>]=?\s*len\(\s*{escaped}\s*\)");
            if regex::Regex::new(&pattern).is_ok_and(|check| check.is_match(&self.src.code)) {
                let store = self.scan.find_store(&name, None);
                self.scan.store_op(store, StoreOp::Check, 0, None);
            }
        }
    }

    /// &http.Client{} with no Timeout waits for ever on a slow server.
    fn literal(&mut self, node: Node<'a>) {
        let Some(ty) = field(node, "type") else { return };
        if strip_ws(self.t(ty)) != "http.Client" {
            return;
        }
        let body = field(node, "body").map_or("", |b| self.t(b));
        if TIMEOUT_KEY.is_match(body) {
            return;
        }
        let line = self.scan.line(node);
        self.scan.risk(no_timeout_risk("&http.Client{}", line, "Set Timeout on the http.Client."));
    }

    fn selector(&mut self, node: Node<'a>) {
        if strip_ws(self.t(node)) != "http.DefaultClient" || self.default_timeout {
            return;
        }
        if let Some(p) = node.parent().filter(|p| p.kind() == "selector_expression")
            && field(p, "field").map(|f| self.t(f)) == Some("Timeout") {
                return;
            }
        let line = self.scan.line(node);
        self.scan.risk(no_timeout_risk("http.DefaultClient", line, NO_TIMEOUT_FIX));
    }

    fn str_(&mut self, node: Node<'a>) {
        let sql = unquote_string(self.t(node));
        if let Some(table) = sql_reads_all(&sql) {
            let line = self.scan.line(node);
            let name = self.scan.fn_name();
            self.scan.risk(reads_all_risk(name.as_deref(), &last_name(&table), line, &short_sql(&sql), SQL_FIX));
        }
    }
}

/// Read one Go file into the scan.
pub fn read_go(scan: &mut Scan<'_>) {
    let src = scan.src;
    let Some(root) = root_of(src) else { return };
    GoReader::new(scan).visit(root, 0);
}

#[cfg(test)]
mod tests {
    use super::super::readers::testkit::{estimate, fixture, read, risks_of, snippets};
    use crate::gauge::types::RiskKind;

    fn rules() -> super::super::readers::Readout {
        snippets(&[(
            "main.go",
            &[
                "package main",
                "",
                "import (",
                "\t\"database/sql\"",
                "\t\"net/http\"",
                "\t\"sort\"",
                "\t\"time\"",
                "",
                "\t_ \"github.com/lib/pq\"",
                ")",
                "",
                "var seen = map[string]bool{}",
                "",
                "type Order struct {",
                "\tID    uint   `gorm:\"primaryKey\"`",
                "\tEmail string `gorm:\"size:120\"`",
                "\tTotal float64",
                "}",
                "",
                "func pairs(as, bs []string) int {",
                "\tn := 0",
                "\tfor _, a := range as {",
                "\t\tfor _, b := range bs {",
                "\t\t\tif a == b {",
                "\t\t\t\tn++",
                "\t\t\t}",
                "\t\t}",
                "\t}",
                "\treturn n",
                "}",
                "",
                "func order(xs []int) { sort.Slice(xs, func(i, j int) bool { return xs[i] < xs[j] }) }",
                "",
                "func load(db *sql.DB, ids []int) {",
                "\tdb.SetMaxOpenConns(25)",
                "\tfor _, id := range ids {",
                "\t\tdb.QueryRow(\"SELECT name FROM users WHERE id = $1\", id)",
                "\t}",
                "}",
                "",
                "func mark(key string) { seen[key] = true }",
                "",
                "func workers(jobs chan int) {",
                "\tfor i := 0; i < 8; i++ {",
                "\t\tgo func() { for range jobs {} }()",
                "\t}",
                "}",
                "",
                "func bounded(urls []string) {",
                "\tsem := make(chan struct{}, 4)",
                "\tfor _, u := range urls {",
                "\t\tsem <- struct{}{}",
                "\t\tgo func(u string) { defer func() { <-sem }(); _ = u }(u)",
                "\t}",
                "}",
                "",
                "func good() *http.Client { return &http.Client{Timeout: 5 * time.Second} }",
                "func bad() *http.Client { return &http.Client{} }",
                "",
                "func concat(parts []string) string {",
                "\ts := \"\"",
                "\tfor _, p := range parts {",
                "\t\ts += p",
                "\t}",
                "\treturn s",
                "}",
                "",
                "func main() {",
                "\tdb, _ := sql.Open(\"postgres\", \"postgres://localhost/svc\")",
                "\t_ = db",
                "\thttp.ListenAndServe(\":9000\", nil)",
                "}",
            ],
        )])
    }

    #[test]
    fn nested_ranges_sorts_and_string_growth() {
        let code = rules();
        let pairs = estimate(&code, "pairs");
        assert_eq!(pairs.time, "O(n·m)");
        assert_eq!(pairs.why, "a loop over bs in a loop over as (line 23)");
        assert_eq!(pairs.fix.as_deref(), Some("A map of bs makes it O(n)."));
        assert_eq!(estimate(&code, "order").time, "O(n log n)");
        let concat = estimate(&code, "concat");
        assert_eq!(concat.time, "O(n²)");
        assert_eq!(concat.fix.as_deref(), Some("Use a strings.Builder."));
    }

    #[test]
    fn risks_but_none_for_a_semaphore_or_a_client_with_a_timeout() {
        let code = rules();
        let got: Vec<(RiskKind, u32, String)> =
            code.risks.iter().map(|r| (r.kind, r.line, r.code.clone().unwrap_or_default())).collect();
        assert_eq!(
            got,
            vec![
                (RiskKind::NoLimit, 12, "seen".to_owned()),
                (RiskKind::NPlusOne, 37, "db.QueryRow".to_owned()),
                (RiskKind::NoTimeout, 58, "&http.Client{}".to_owned()),
            ]
        );
    }

    #[test]
    fn the_go_file_of_the_polyglot_sample() {
        let files: Vec<(String, String)> = fixture("polyglot").into_iter().filter(|(p, _)| p.ends_with(".go")).collect();
        let code = read(&files);
        let got: Vec<(RiskKind, u32, Option<u32>)> = code.risks.iter().map(|r| (r.kind, r.line, r.other.as_ref().map(|o| o.line))).collect();
        assert_eq!(
            got,
            vec![
                (RiskKind::LockOrder, 21, Some(31)),
                (RiskKind::UnboundedThreads, 38, None),
                (RiskKind::NoTimeout, 39, None),
            ]
        );
        let locks = risks_of(&code, RiskKind::LockOrder);
        assert_eq!(
            locks[0].detail,
            "transfer takes mu1, then mu2; audit takes mu2, then mu1 (cmd/api/main.go:21, 31). Two threads can block each other for ever."
        );
        assert_eq!(risks_of(&code, RiskKind::UnboundedThreads)[0].title, "Goroutines with no limit");
        assert_eq!(risks_of(&code, RiskKind::NoTimeout)[0].code.as_deref(), Some("http.Get(u)"));
    }
}
