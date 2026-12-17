//! The reader of JavaScript and TypeScript (`js.ts` of Rumi). It finds the loops, searches, sorts and
//! growth of each function. It also finds these risks under load:
//! - a blocking call in a request handler,
//! - a query in a loop,
//! - a fetch with no timeout,
//! - a query that reads a whole table,
//! - a collection that only grows.

use super::cost::{Size, bound_of, re, size_named};
use super::risks::{
    SQL_FIX, WaitFor, blocking_risk, no_timeout_risk, reads_all_risk, round_trip, round_trip_risk, short_sql, sql_reads_all,
};
use super::scan::{NameKind, Scan, StoreOp, UnitInit, UnitKind, pick_noun};
use super::syntax::{
    MAX_DEPTH, Source, balanced, base_of, field, has_kid, kid, kids, last_name, names_in, pluralish, real_kids,
    root_of, short_call, unquote_string, words,
};
use std::collections::HashSet;
use tree_sitter::Node;

const ROUTE_VERBS: &[&str] = &["get", "post", "put", "patch", "delete", "del", "all", "use", "head", "options"];
const HTTP_EXPORTS: &[&str] = &["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
const LOOP_METHODS: &[&str] = &["forEach", "map", "flatMap", "reduce", "reduceRight"];
const SEARCH_CB: &[&str] = &["find", "findIndex", "findLast", "findLastIndex", "some", "every", "filter"];
const SEARCH_VALUE: &[&str] = &["includes", "indexOf", "lastIndexOf"];
const CHAIN: &[&str] = &[
    "filter", "map", "slice", "sort", "toSorted", "reverse", "toReversed", "entries", "values", "keys", "concat", "flat", "flatMap", "split",
];
const GROW: &[&str] = &["set", "add", "push", "unshift"];
const AXIOS: &[&str] = &["get", "post", "put", "patch", "delete", "head", "options", "request"];
const FS_SYNC: &[&str] = &["readFileSync", "writeFileSync", "appendFileSync", "readdirSync"];

re!(SHRINK, r"^(?:delete|clear|pop|splice|evict|prune|remove|trim|reset|expire|drop)");
re!(NOT_GROWTH, r"^(?:res|response|req|request|reply|ctx|headers|searchParams|params|url|form|formData|app|router|server)$");
re!(ROUTER_NAME, r"(?:router|Router|app|App)$");
re!(
    ROUTER_DECL,
    r"\b(?:const|let|var)\s+([\w$]+)\s*=\s*(?:express\s*\(|express\.Router\s*\(|Router\s*\(|fastify\s*\(|Fastify\s*\(|new\s+(?:Koa|Hono|Router|Elysia)\b)"
);
re!(ROUTE_CALL, r"([\w$]+)\s*\.\s*(?:get|post|put|patch|delete|all|use|head|options)\s*\(");
re!(CREATE_SERVER, r"\bcreateServer\s*\(\s*(?:[\w$]+\s*,\s*)?([\w$]+)\s*\)");
re!(AXIOS_CREATE, r"axios\.create\s*\(\s*\{[^}]*\btimeout\b");
re!(AXIOS_DEFAULTS, r"axios\.defaults\.timeout\s*=");
re!(HANDLER_ARG, r"^[\w$.]+$");
re!(ROOT_WORD, r"^[\w$]+");
re!(ROOT_IDENT, r"^[A-Za-z_$][\w$]*");
re!(THIS_FIELD, r"^this\.(#?[\w$]+)$");
re!(PLAIN_NAME, r"^[\w$]+$");
re!(SET_TYPE, r"\b(?:ReadonlySet|Set)\s*<");
re!(MAP_TYPE, r"\b(?:ReadonlyMap|Map|WeakMap|Record)\s*<");
re!(LIST_TYPE, r"\[\]\s*$|\b(?:ReadonlyArray|Array)\s*<");
re!(STR_TYPE, r"^:\s*string\s*$");
re!(LIST_METHOD, r"^(?:map|filter|slice|concat|flat|flatMap|split|toSorted|sort|reverse)$");
re!(OBJECT_METHOD, r"^(?:keys|values|entries)$");
re!(OBJECT_CREATE, r"^Object\.create\(\s*null\s*\)$");
re!(ARRAY_LEN, r"\blength\s*:\s*([\w$.]+)");
re!(PART_NAME, r"(?i)^(?:child|node|left|right|sub|next|kid|branch|leaf|entry|dir)");
re!(ROUTE_METHOD, r#"\bmethod\s*:\s*['"`](\w+)"#);
re!(ROUTE_URL, r#"\b(?:url|path)\s*:\s*['"`]([^'"`]+)"#);
re!(TAG_SQL, r"^(?:sql|db\.sql|\$queryRaw|prisma\.\$queryRaw|tx|sql\.unsafe)$");
re!(COMPARE_OP, r"^[<>]=?$");
re!(FOR_HEAD, r"^\(?([^;]*);([^;]*);");
re!(REPO_RECV, r"(?:Repository|Repo|repository|repo)$");
re!(UPPER_RECV, r"^[A-Z][A-Za-z0-9]*$");
re!(UPPER_TAIL, r"(?:Repository|Repo|repository|repo)$");
re!(PRISMA, r"(?i)prisma");
re!(BCRYPT, r"(?i)bcrypt");
re!(LENGTH_TAIL, r"^(.*)\.length$");

fn sync_wait(method: &str) -> Option<WaitFor> {
    Some(match method {
        "readFileSync" | "writeFileSync" | "appendFileSync" | "readdirSync" => WaitFor::Disk,
        "execSync" | "execFileSync" | "spawnSync" => WaitFor::Process,
        "pbkdf2Sync" | "scryptSync" | "hashSync" | "compareSync" => WaitFor::Hash,
        "deflateSync" | "inflateSync" | "gzipSync" | "gunzipSync" => WaitFor::Zip,
        _ => return None,
    })
}

struct Call<'t> {
    node: Node<'t>,
    is_new: bool,
    callee_node: Option<Node<'t>>,
    arg_list: Option<Node<'t>>,
    args: Vec<Node<'t>>,
    /// The callee as text: "pool.query", "fetch".
    callee: String,
    /// The last name of the callee: "query", "fetch", "Pool".
    method: String,
    recv_node: Option<Node<'t>>,
    recv: String,
    line: u32,
}

fn handler_params(params: &[String]) -> bool {
    let lower: Vec<String> = params.iter().map(|p| p.to_lowercase()).collect();
    let a = lower.first().map_or("", String::as_str);
    let b = lower.get(1).map_or("", String::as_str);
    let c = lower.get(2).map_or("", String::as_str);
    if a.is_empty() {
        return false;
    }
    if (a == "req" || a == "request") && (b == "res" || b == "response" || b == "reply") {
        return true;
    }
    if (a == "ctx" || a == "context") && b == "next" {
        return true;
    }
    (a == "err" || a == "error") && b == "req" && c == "res"
}

fn sync_fix(method: &str, recv: &str) -> String {
    let base = method.strip_suffix("Sync").unwrap_or(method);
    if FS_SYNC.contains(&method) {
        return format!("Use await {base}.");
    }
    if BCRYPT.is_match(recv) {
        return format!("Use await {recv}.{base}.");
    }
    format!("Use the async {base}.")
}

fn strip_ws(text: &str) -> String {
    text.chars().filter(|c| !c.is_whitespace()).collect()
}

fn is_cast(kind: &str) -> bool {
    kind == "as_expression" || kind == "satisfies_expression"
}

/// A member of lezer is `a.b` and also `a[b]`.
fn is_member(kind: &str) -> bool {
    kind == "member_expression" || kind == "subscript_expression"
}

fn is_function_kind(kind: &str) -> bool {
    matches!(kind, "arrow_function" | "function_expression" | "function")
}

struct JsReader<'a, 'b> {
    scan: &'b mut Scan<'a>,
    src: &'a Source,
    routers: HashSet<String>,
    handler_names: HashSet<String>,
    class_stack: Vec<String>,
    axios_timeout: bool,
}

impl<'a, 'b> JsReader<'a, 'b> {
    fn new(scan: &'b mut Scan<'a>) -> Self {
        let src: &'a Source = scan.src;
        let mut reader = Self {
            scan,
            src,
            routers: ["app", "router", "api", "server", "fastify", "routes"].iter().map(|s| (*s).to_owned()).collect(),
            handler_names: HashSet::new(),
            class_stack: Vec::new(),
            axios_timeout: false,
        };
        reader.prepass();
        reader
    }

    fn t(&self, node: Node<'_>) -> &'a str {
        self.scan.text(node)
    }

    fn file_name(&self) -> String {
        let base = base_of(&self.src.path);
        match base.rfind('.') {
            Some(i) if i > 0 => base[..i].to_owned(),
            _ => base.to_owned(),
        }
    }

    /// Find the routers and the functions that the routes get, before the walk.
    fn prepass(&mut self) {
        let code = self.src.code.as_str();
        for m in ROUTER_DECL.captures_iter(code) {
            if let Some(name) = m.get(1) {
                self.routers.insert(name.as_str().to_owned());
            }
        }
        for m in ROUTE_CALL.captures_iter(code) {
            let (Some(whole), Some(root)) = (m.get(0), m.get(1)) else { continue };
            if !self.is_router(root.as_str()) {
                continue;
            }
            let Some(args) = balanced(code, whole.end() - 1) else { continue };
            for part in args.split(',') {
                let arg = part.trim();
                if HANDLER_ARG.is_match(arg) && !arg.starts_with(|c: char| c.is_ascii_digit()) {
                    self.handler_names.insert(last_name(arg));
                }
            }
        }
        for m in CREATE_SERVER.captures_iter(code) {
            if let Some(name) = m.get(1) {
                self.handler_names.insert(name.as_str().to_owned());
            }
        }
        self.axios_timeout = AXIOS_CREATE.is_match(code) || AXIOS_DEFAULTS.is_match(code);
    }

    fn is_router(&self, root: &str) -> bool {
        self.routers.contains(root) || ROUTER_NAME.is_match(root)
    }

    fn visit(&mut self, node: Node<'a>, depth: usize) {
        // A keyword such as `class` or `lambda` has the name of its node: only named nodes count.
        if depth > MAX_DEPTH || !node.is_named() {
            return;
        }
        match node.kind() {
            "function_declaration" | "generator_function_declaration" | "function_expression" | "function" | "generator_function"
            | "arrow_function" | "method_definition" => {
                self.fn_(node, depth);
                return;
            }
            "class_declaration" | "abstract_class_declaration" | "class" => {
                self.cls(node, depth);
                return;
            }
            "for_statement" | "for_in_statement" => {
                self.for_loop(node, depth);
                return;
            }
            "while_statement" | "do_statement" => {
                self.while_loop(node, depth);
                return;
            }
            "call_expression" | "new_expression" => {
                self.call(node, depth);
                return;
            }
            "string" | "template_string" => self.str_(node),
            "lexical_declaration" | "variable_declaration" => self.decl(node),
            "field_definition" | "public_field_definition" => self.field_(node),
            "assignment_expression" => self.assign(node),
            "unary_expression" => self.unary(node),
            "binary_expression" => self.compare(node),
            "array" => self.spread_copy(node),
            "jsx_element" | "jsx_self_closing_element" => self.scan.mark_jsx(),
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

    /// The names of the parameters ("" for a pattern), and the kinds of the typed ones.
    fn params(&mut self, f: Node<'a>) -> Vec<String> {
        let mut out = Vec::new();
        if !is_function_kind(f.kind()) && !matches!(f.kind(), "function_declaration" | "method_definition" | "generator_function_declaration") {
            return out;
        }
        if let Some(single) = field(f, "parameter") {
            out.push(self.t(single).to_owned());
            return out;
        }
        let Some(list) = field(f, "parameters") else { return out };
        for c in real_kids(list) {
            match c.kind() {
                "identifier" => out.push(self.t(c).to_owned()),
                "required_parameter" | "optional_parameter" => {
                    let pattern = field(c, "pattern").or_else(|| field(c, "name"));
                    match pattern {
                        Some(p) if p.kind() == "identifier" || p.kind() == "this" => {
                            let name = self.t(p).to_owned();
                            // Rumi notes the kind of a parameter with a type only when the "?" is not
                            // in between: `order?: string[]` has no kind there.
                            let kind = if c.kind() == "required_parameter" { self.kind_of(None, field(c, "type")) } else { None };
                            if let Some(kind) = kind {
                                self.scan.kinds.insert(name.clone(), kind);
                            }
                            out.push(name);
                        }
                        Some(p) if p.kind() == "rest_pattern" => {
                            out.push(kid(p, &["identifier"]).map(|n| self.t(n).to_owned()).unwrap_or_default());
                        }
                        _ => out.push(String::new()),
                    }
                }
                "assignment_pattern" => {
                    out.push(field(c, "left").filter(|l| l.kind() == "identifier").map(|l| self.t(l).to_owned()).unwrap_or_default());
                }
                "rest_pattern" => out.push(kid(c, &["identifier"]).map(|n| self.t(n).to_owned()).unwrap_or_default()),
                "object_pattern" | "array_pattern" => out.push(String::new()),
                _ => {}
            }
        }
        out
    }

    fn fn_(&mut self, node: Node<'a>, depth: usize) {
        let (unit, info_handler) = self.fn_info(node);
        let params = self.params(node);
        let handler = info_handler
            || handler_params(&params)
            || unit.as_ref().is_some_and(|u| self.handler_names.contains(&u.self_name));
        self.scan.enter(unit, has_kid(node, "async"), handler);
        self.visit_kids(node, depth + 1);
        self.scan.leave();
    }

    /// The variable that holds an object literal, for the names of its methods.
    fn object_name(&self, obj: Option<Node<'a>>) -> Option<String> {
        let obj = obj?;
        let p = obj.parent()?;
        if p.kind() == "variable_declarator" && field(p, "value") == Some(obj) {
            return field(p, "name").filter(|n| n.kind() == "identifier").map(|n| self.t(n).to_owned());
        }
        None
    }

    fn plain(&self, name: &str, at: Node<'_>) -> UnitInit {
        UnitInit {
            name: name.to_owned(),
            self_name: name.to_owned(),
            kind: UnitKind::Function,
            owner: None,
            line: self.scan.line(at),
            memo: false,
        }
    }

    fn method_unit(&self, name: &str, cls: Option<&String>, at: Node<'_>) -> UnitInit {
        UnitInit {
            name: cls.map_or_else(|| name.to_owned(), |c| format!("{c}.{name}")),
            self_name: name.to_owned(),
            kind: UnitKind::Method,
            owner: cls.cloned(),
            line: self.scan.line(at),
            memo: false,
        }
    }

    fn fn_info(&mut self, node: Node<'a>) -> (Option<UnitInit>, bool) {
        let cls = self.class_stack.last().cloned();
        let own = field(node, "name");
        match node.kind() {
            "function_declaration" | "generator_function_declaration" => {
                let name = own.map_or_else(|| self.file_name(), |n| self.t(n).to_owned());
                let exported = node.parent().is_some_and(|p| p.kind() == "export_statement");
                let handler = exported && HTTP_EXPORTS.contains(&name.as_str());
                return (Some(self.plain(&name, own.unwrap_or(node))), handler);
            }
            "method_definition" => {
                let name = own.map_or_else(|| "method".to_owned(), |n| self.t(n).to_owned());
                let parent = node.parent();
                if parent.is_some_and(|p| p.kind() == "object") {
                    let obj = self.object_name(parent);
                    let mut unit = self.plain(&name, own.unwrap_or(node));
                    if let Some(obj) = obj {
                        unit.name = format!("{obj}.{name}");
                    }
                    return (Some(unit), false);
                }
                return (Some(self.method_unit(&name, cls.as_ref(), own.unwrap_or(node))), false);
            }
            _ => {}
        }
        // An arrow function or a function expression: the name comes from the place.
        let mut child = node;
        let mut p = node.parent();
        while let Some(pp) = p {
            if pp.kind() == "parenthesized_expression" || is_cast(pp.kind()) {
                child = pp;
                p = pp.parent();
            } else {
                break;
            }
        }
        let Some(p) = p else { return (None, false) };
        match p.kind() {
            "variable_declarator" => {
                let Some(def) = field(p, "name").filter(|d| d.kind() == "identifier") else { return (None, false) };
                if field(p, "value") != Some(child) {
                    return (None, false);
                }
                let name = self.t(def).to_owned();
                let exported = p.parent().and_then(|d| d.parent()).is_some_and(|e| e.kind() == "export_statement");
                let handler = exported && HTTP_EXPORTS.contains(&name.as_str());
                (Some(self.plain(&name, def)), handler)
            }
            "public_field_definition" | "field_definition" => {
                let Some(def) = field(p, "name").or_else(|| field(p, "property")) else { return (None, false) };
                let name = self.t(def).to_owned();
                (Some(self.method_unit(&name, cls.as_ref(), def)), false)
            }
            "pair" => {
                let Some(def) = field(p, "key").filter(|k| k.kind() == "property_identifier") else { return (None, false) };
                let name = self.t(def).to_owned();
                let obj = self.object_name(p.parent());
                let route_object = self.route_object(p.parent());
                let mut unit = self.plain(&name, def);
                unit.name = route_object.clone().unwrap_or_else(|| obj.map_or_else(|| name.clone(), |o| format!("{o}.{name}")));
                (Some(unit), name == "handler" && route_object.is_some())
            }
            "assignment_expression" => {
                if field(p, "right") != Some(child) {
                    return (None, false);
                }
                let Some(left) = field(p, "left") else { return (None, false) };
                let name = if left.kind() == "member_expression" {
                    field(left, "property").map(|n| self.t(n)).unwrap_or("")
                } else {
                    self.t(left)
                };
                if name.is_empty() {
                    return (None, false);
                }
                (Some(self.plain(name, p)), false)
            }
            "export_statement" => (Some(self.plain(&self.file_name(), node)), false),
            "arguments" => {
                let Some(call) = p.parent() else { return (None, false) };
                if let Some(route) = self.route_name(call) {
                    let mut unit = self.plain(&route, node);
                    unit.self_name = String::new();
                    return (Some(unit), true);
                }
                if self.is_create_server(call) {
                    let mut unit = self.plain("request handler", node);
                    unit.self_name = String::new();
                    return (Some(unit), true);
                }
                // A module-level wrapper: const handler = withAuth(async (req, res) => ...).
                if self.scan.unit().is_none() && real_kids(p).first() == Some(&child) {
                    let callee = field(call, "function");
                    let method = match callee {
                        Some(c) if c.kind() == "member_expression" => field(c, "property").map(|n| self.t(n)).unwrap_or(""),
                        _ => "",
                    };
                    if let Some(holder) = call.parent().filter(|h| h.kind() == "variable_declarator")
                        && !LOOP_METHODS.contains(&method) && !SEARCH_CB.contains(&method)
                            && let Some(def) = field(holder, "name").filter(|d| d.kind() == "identifier") {
                                return (Some(self.plain(self.t(def), def)), false);
                            }
                }
                (None, false)
            }
            _ => (None, false),
        }
    }

    /// "GET /orders" for a function that a route gets, or None.
    fn route_name(&self, call: Node<'a>) -> Option<String> {
        let callee = field(call, "function").filter(|c| c.kind() == "member_expression")?;
        let verb = field(callee, "property").map(|n| self.t(n))?;
        if !ROUTE_VERBS.contains(&verb) {
            return None;
        }
        let obj = field(callee, "object")?;
        let root = ROOT_WORD.find(self.t(obj)).map_or("", |m| m.as_str());
        if !self.is_router(root) {
            return None;
        }
        let first = field(call, "arguments").map(|a| self.args_of(Some(a))).and_then(|a| a.first().copied());
        let mut path: Option<String> = None;
        if let Some(f) = first.filter(|f| f.kind() == "string" || f.kind() == "template_string") {
            path = Some(unquote_string(self.t(f)));
        }
        if path.is_none() && obj.kind() == "call_expression" {
            let inner = field(obj, "arguments").map(|a| self.args_of(Some(a))).and_then(|a| a.first().copied());
            if let Some(i) = inner.filter(|i| i.kind() == "string") {
                path = Some(unquote_string(self.t(i)));
            }
        }
        if verb == "use" {
            return Some(path.map_or_else(|| "middleware".to_owned(), |p| format!("use {p}")));
        }
        let verb = if verb == "del" { "DELETE".to_owned() } else { verb.to_uppercase() };
        Some(format!("{verb} {}", path.unwrap_or_else(|| "/".to_owned())))
    }

    /// The name of a route in an object: fastify.route({ method, url, handler }).
    fn route_object(&self, obj: Option<Node<'a>>) -> Option<String> {
        let obj = obj?;
        let args = obj.parent().filter(|p| p.kind() == "arguments")?;
        let call = args.parent()?;
        let callee = field(call, "function").filter(|c| c.kind() == "member_expression")?;
        if field(callee, "property").map(|n| self.t(n)) != Some("route") {
            return None;
        }
        let text = self.t(obj);
        let method = ROUTE_METHOD.captures(text).and_then(|c| c.get(1)).map_or("ROUTE", |m| m.as_str());
        let url = ROUTE_URL.captures(text).and_then(|c| c.get(1)).map_or("/", |m| m.as_str());
        Some(format!("{} {url}", method.to_uppercase()))
    }

    fn is_create_server(&self, call: Node<'a>) -> bool {
        let Some(callee) = field(call, "function") else { return false };
        let name = if callee.kind() == "member_expression" {
            field(callee, "property").map(|n| self.t(n)).unwrap_or("")
        } else {
            self.t(callee)
        };
        name == "createServer"
    }

    fn cls(&mut self, node: Node<'a>, depth: usize) {
        let def = field(node, "name");
        let mut name = def.map(|d| self.t(d).to_owned()).unwrap_or_default();
        if name.is_empty()
            && let Some(p) = node.parent().filter(|p| p.kind() == "variable_declarator") {
                name = field(p, "name").map(|n| self.t(n).to_owned()).unwrap_or_default();
            }
        if name.is_empty() {
            name = self.file_name();
        }
        self.scan.classes.push(super::scan::ClassInfo { name: name.clone(), line: self.scan.line(def.unwrap_or(node)) });
        self.class_stack.push(name);
        self.visit_kids(node, depth);
        self.class_stack.pop();
    }

    fn field_(&mut self, node: Node<'a>) {
        let Some(cls) = self.class_stack.last().cloned() else { return };
        let Some(def) = field(node, "name").or_else(|| field(node, "property")) else { return };
        let value = field(node, "value");
        let name = self.t(def).to_owned();
        let kind = value.and_then(|v| self.collection(v));
        if let Some(kind) = kind {
            self.scan.store(&name, Some(&cls), &kind, self.scan.line(def));
        }
        let name_kind = self.kind_of(value, field(node, "type"));
        if let Some(k) = name_kind {
            self.scan.kinds.insert(format!("this.{name}"), k);
        }
    }

    // -----------------------------------------------------------------------
    // Sizes and kinds
    // -----------------------------------------------------------------------

    /// Remove parentheses, casts, await and "!" around an expression.
    fn unwrap(&self, node: Option<Node<'a>>) -> Option<Node<'a>> {
        let mut n = node;
        for _ in 0..20 {
            let Some(cur) = n else { break };
            let next = match cur.kind() {
                "parenthesized_expression" => real_kids(cur).first().copied(),
                "as_expression" | "satisfies_expression" | "non_null_expression" => real_kids(cur).first().copied(),
                "await_expression" => real_kids(cur).last().copied(),
                _ => break,
            };
            n = next;
        }
        n
    }

    /// The arguments of a call, with a spread as its expression.
    fn args_of(&self, list: Option<Node<'a>>) -> Vec<Node<'a>> {
        let Some(list) = list else { return Vec::new() };
        real_kids(list)
            .into_iter()
            .filter_map(|c| if c.kind() == "spread_element" { real_kids(c).first().copied() } else { Some(c) })
            .collect()
    }

    /// The collection that an expression walks. None for a fixed list, such as [1, 2, 3].
    fn size_of(&self, node: Node<'a>) -> Option<Size> {
        let n = self.unwrap(Some(node))?;
        match n.kind() {
            "array" => {
                let spread = kid(n, &["spread_element"])?;
                real_kids(spread).first().copied().and_then(|t| self.size_of(t))
            }
            "string" | "template_string" | "number" | "object" => None,
            "call_expression" => {
                let callee = field(n, "function");
                let args = self.args_of(field(n, "arguments"));
                if let Some(callee) = callee.filter(|c| c.kind() == "member_expression") {
                    let obj = field(callee, "object");
                    let prop = field(callee, "property").map(|p| self.t(p)).unwrap_or("");
                    let obj_text = obj.map(|o| self.t(o)).unwrap_or("");
                    if obj_text == "Object" && OBJECT_METHOD.is_match(prop)
                        && let Some(first) = args.first() {
                            return self.size_of(*first);
                        }
                    if obj_text == "Array" && prop == "from"
                        && let Some(first) = args.first() {
                            let inner = self.unwrap(Some(*first));
                            if inner.is_some_and(|i| i.kind() == "object") {
                                let len = inner.and_then(|i| ARRAY_LEN.captures(self.t(i))).and_then(|c| c.get(1)).map(|m| m.as_str());
                                return match len {
                                    Some(l) if !l.starts_with(|c: char| c.is_ascii_digit()) => Some(size_named(l)),
                                    _ => None,
                                };
                            }
                            return self.size_of(*first);
                        }
                    if CHAIN.contains(&prop)
                        && let Some(obj) = obj {
                            return self.size_of(obj);
                        }
                }
                Some(size_named(self.t(n)))
            }
            _ => Some(size_named(self.t(n))),
        }
    }

    /// True when a value looks like a list (slow to search), and not a set, a map or a string.
    fn list_like(&self, node: Node<'a>) -> bool {
        let Some(n) = self.unwrap(Some(node)) else { return false };
        match n.kind() {
            "array" => kid(n, &["spread_element"]).is_some(),
            "call_expression" => {
                let Some(callee) = field(n, "function").filter(|c| c.kind() == "member_expression") else { return false };
                let prop = field(callee, "property").map(|p| self.t(p)).unwrap_or("");
                if field(callee, "object").map(|o| self.t(o)) == Some("Object") {
                    return OBJECT_METHOD.is_match(prop);
                }
                LIST_METHOD.is_match(prop)
            }
            "identifier" | "member_expression" | "subscript_expression" => {
                let text = self.t(n);
                match self.scan.kinds.get(text) {
                    Some(kind) => *kind == NameKind::List,
                    None => pluralish(&last_name(text)),
                }
            }
            _ => false,
        }
    }

    fn kind_of(&self, init: Option<Node<'a>>, type_node: Option<Node<'a>>) -> Option<NameKind> {
        if let Some(ty) = type_node {
            let t = self.t(ty);
            if SET_TYPE.is_match(t) {
                return Some(NameKind::Set);
            }
            if MAP_TYPE.is_match(t) {
                return Some(NameKind::Map);
            }
            if LIST_TYPE.is_match(t) {
                return Some(NameKind::List);
            }
            if STR_TYPE.is_match(t) {
                return Some(NameKind::Str);
            }
        }
        let n = self.unwrap(init)?;
        match n.kind() {
            "new_expression" => {
                let name = field(n, "constructor").map(|c| self.t(c)).unwrap_or("");
                match name {
                    "Set" | "WeakSet" => return Some(NameKind::Set),
                    "Map" | "WeakMap" => return Some(NameKind::Map),
                    "Array" => return Some(NameKind::List),
                    _ => {}
                }
                None
            }
            "array" => Some(NameKind::List),
            "string" | "template_string" => Some(NameKind::Str),
            "call_expression" if self.list_like(n) => Some(NameKind::List),
            _ => None,
        }
    }

    /// The kind of a collection that a value creates: "Map", "Set", "array", "object", or None.
    fn collection(&self, value: Node<'a>) -> Option<String> {
        let n = self.unwrap(Some(value))?;
        match n.kind() {
            "new_expression" => {
                let name = field(n, "constructor").map(|c| self.t(c)).unwrap_or("");
                match name {
                    "Map" | "Set" => Some(name.to_owned()),
                    "Array" => Some("array".to_owned()),
                    _ => None,
                }
            }
            "array" => Some("array".to_owned()),
            "object" if real_kids(n).is_empty() => Some("object".to_owned()),
            "call_expression" if OBJECT_CREATE.is_match(self.t(n)) => Some("object".to_owned()),
            _ => None,
        }
    }

    /// A word for the item that a collection gets: "order" for byId.set(order.id, order).
    fn noun(&self, node: Option<Node<'a>>) -> Option<String> {
        let mut n = self.unwrap(node);
        if n.is_some_and(|x| x.kind() == "object") {
            n = n.and_then(|o| kid(o, &["spread_element"])).and_then(|s| real_kids(s).first().copied());
        }
        let n = n?;
        match n.kind() {
            "new_expression" => field(n, "constructor").map(|c| words(&last_name(self.t(c)))),
            "member_expression" | "subscript_expression" => {
                let text = self.t(n);
                let root = ROOT_IDENT.find(text).map(|m| m.as_str());
                match root {
                    Some(r) if r != "this" => Some(words(r)),
                    _ => Some(words(&last_name(text))),
                }
            }
            "identifier" => Some(words(self.t(n))),
            _ => None,
        }
    }

    /// The store that a receiver names: this.byId in a class, or a module value.
    fn store_for(&self, recv: &str) -> Option<usize> {
        let cls = self.class_stack.last();
        if let Some(m) = THIS_FIELD.captures(recv)
            && let (Some(cls), Some(name)) = (cls, m.get(1)) {
                return self.scan.find_store(name.as_str(), Some(cls));
            }
        if PLAIN_NAME.is_match(recv) {
            return self.scan.find_store(recv, None);
        }
        None
    }

    fn label(&self, node: Node<'a>) -> String {
        let text = self.t(node);
        size_named(text).label.unwrap_or_else(|| text.to_owned())
    }

    // -----------------------------------------------------------------------
    // Loops
    // -----------------------------------------------------------------------

    fn body(&mut self, body: Option<Node<'a>>, size: Option<Size>, line: u32, depth: usize, counted: bool, vars: Vec<String>) {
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

    fn for_loop(&mut self, node: Node<'a>, depth: usize) {
        let body = field(node, "body");
        for c in kids(node) {
            if Some(c) != body {
                self.visit(c, depth + 1);
            }
        }
        let line = self.scan.line(node);
        if node.kind() == "for_in_statement" {
            let vars: Vec<String> = match field(node, "left") {
                Some(left) => names_in(&self.src.text, left, &["identifier", "shorthand_property_identifier_pattern"]),
                None => Vec::new(),
            };
            let size = match field(node, "right") {
                Some(right) => self.size_of(right),
                None => Some(Size { key: format!("loop:{line}"), label: None }),
            };
            self.body(body, size, line, depth, false, vars);
            return;
        }
        let head_start = kid(node, &["("]).map_or(node.start_byte(), |p| p.start_byte());
        let head_end = body.map_or(node.end_byte(), |b| b.start_byte());
        let head = self.src.text.get(head_start..head_end).unwrap_or("");
        let parts = FOR_HEAD.captures(head);
        let init = parts.as_ref().and_then(|p| p.get(1)).map_or("", |m| m.as_str());
        let cond = parts.as_ref().and_then(|p| p.get(2)).map_or("", |m| m.as_str());
        let (size, counted) = bound_of(cond, line, init);
        self.body(body, size, line, depth, counted, Vec::new());
    }

    fn while_loop(&mut self, node: Node<'a>, depth: usize) {
        let cond = field(node, "condition");
        let body = field(node, "body");
        let line = self.scan.line(node);
        for c in kids(node) {
            if Some(c) != body {
                self.visit(c, depth + 1);
            }
        }
        let text = cond.map(|c| self.t(c)).unwrap_or("");
        let inner = text.strip_prefix('(').and_then(|t| t.strip_suffix(')')).unwrap_or(text);
        let (size, counted) = bound_of(inner, line, "");
        self.body(body.filter(|b| Some(*b) != cond), size, line, depth, counted, Vec::new());
    }

    // -----------------------------------------------------------------------
    // Calls
    // -----------------------------------------------------------------------

    fn call_info(&self, node: Node<'a>) -> Option<Call<'a>> {
        let is_new = node.kind() == "new_expression";
        let callee_node = if is_new { field(node, "constructor") } else { field(node, "function") }?;
        let arg_list = field(node, "arguments");
        let mut method = String::new();
        let mut recv_node = None;
        let mut at = node;
        if callee_node.kind() == "identifier" {
            method = self.t(callee_node).to_owned();
        } else if callee_node.kind() == "member_expression"
            && let Some(last) = field(callee_node, "property").filter(|l| matches!(l.kind(), "property_identifier" | "private_property_identifier")) {
                method = self.t(last).to_owned();
                recv_node = field(callee_node, "object");
                at = last;
            }
        let list = arg_list.filter(|a| a.kind() == "arguments");
        Some(Call {
            node,
            is_new,
            callee_node: Some(callee_node),
            arg_list,
            args: self.args_of(list),
            callee: strip_ws(self.t(callee_node)),
            method,
            recv_node,
            recv: recv_node.map(|r| strip_ws(self.t(r))).unwrap_or_default(),
            line: self.scan.line(at),
        })
    }

    fn call(&mut self, node: Node<'a>, depth: usize) {
        if field(node, "arguments").is_some_and(|a| a.kind() == "template_string") {
            self.tagged(node);
            self.visit_kids(node, depth);
            return;
        }
        let Some(c) = self.call_info(node) else {
            self.visit_kids(node, depth);
            return;
        };
        self.checks(&c);
        let Some(size) = self.loop_call(&c) else {
            self.visit_kids(node, depth);
            return;
        };
        // The receiver runs one time; the callback runs for each item.
        for k in kids(node) {
            if Some(k) == c.arg_list {
                let first = self.unwrap(c.args.first().copied());
                let vars: Vec<String> = match first {
                    Some(f) => self.params(f).into_iter().filter(|p| !p.is_empty()).collect(),
                    None => Vec::new(),
                };
                self.scan.push(size.clone(), c.line, false, vars);
                self.visit(k, depth + 1);
                self.scan.pop();
            } else {
                self.visit(k, depth + 1);
            }
        }
    }

    /// A call that loops with a callback: items.map(fn), prices.find(fn). Returns the size.
    fn loop_call(&mut self, c: &Call<'a>) -> Option<Size> {
        let recv = c.recv_node?;
        if c.args.is_empty() || c.is_new {
            return None;
        }
        let m = c.method.as_str();
        if !LOOP_METHODS.contains(&m) && !SEARCH_CB.contains(&m) {
            return None;
        }
        let first = self.unwrap(c.args.first().copied());
        let is_fn = first.is_some_and(|f| matches!(f.kind(), "arrow_function" | "function_expression" | "function"));
        let is_ref = first.is_some_and(|f| matches!(f.kind(), "identifier" | "member_expression" | "subscript_expression"));
        if !is_fn && !is_ref {
            return None;
        }
        if !is_fn && SEARCH_CB.contains(&m) && !self.list_like(recv) {
            return None;
        }
        let size = self.size_of(recv)?;
        if SEARCH_CB.contains(&m) && !self.scan.frames.is_empty() {
            self.scan.search(&size, c.line);
        } else {
            self.scan.loop_over(&size, c.line);
        }
        if m == "map" || m == "filter" || m == "flatMap" {
            self.scan.build(&size, c.line);
        }
        if (m == "map" || m == "flatMap") && is_fn
            && let Some(f) = first {
                self.jsx_key(f, &size);
            }
        Some(size)
    }

    /// A list of JSX elements with no key: React draws all rows again at each change.
    fn jsx_key(&mut self, f: Node<'a>, size: &Size) {
        let mut el = field(f, "body");
        if el.is_some_and(|b| b.kind() == "statement_block") {
            let ret = el.and_then(|b| kid(b, &["return_statement"]));
            el = ret.and_then(|r| real_kids(r).first().copied());
        }
        let Some(el) = self.unwrap(el) else { return };
        if el.kind() != "jsx_element" && el.kind() != "jsx_self_closing_element" {
            return;
        }
        let open = if el.kind() == "jsx_element" { field(el, "open_tag").or_else(|| kid(el, &["jsx_opening_element"])) } else { Some(el) };
        let Some(open) = open else { return };
        for a in real_kids(open) {
            match a.kind() {
                "jsx_expression" if kid(a, &["spread_element"]).is_some() => return,
                "jsx_attribute"
                    if real_kids(a).first().map(|n| self.t(*n)) == Some("key") => {
                        return;
                    }
                _ => {}
            }
        }
        let param = self.params(f).into_iter().next().filter(|p| !p.is_empty()).unwrap_or_else(|| "item".to_owned());
        self.scan.no_key(size, self.scan.line(el), &param);
    }

    fn checks(&mut self, c: &Call<'a>) {
        let line = c.line;
        if let Some(recv_node) = c.recv_node.filter(|_| !c.is_new) {
            let method = c.method.as_str();
            if SEARCH_VALUE.contains(&method) && !c.args.is_empty() && self.list_like(recv_node)
                && let Some(size) = self.size_of(recv_node) {
                    self.scan.search(&size, line);
                }
            if (method == "sort" || method == "toSorted")
                && let Some(size) = self.size_of(recv_node) {
                    self.scan.sort(&size, line);
                }
            if method == "slice" && c.args.len() <= 1 && self.list_like(recv_node)
                && let Some(size) = self.size_of(recv_node) {
                    self.scan.copy(&size, line);
                }
            let root = ROOT_WORD.find(&c.recv).map_or("", |m| m.as_str());
            if GROW.contains(&method) && !self.scan.frames.is_empty() && !NOT_GROWTH.is_match(root) {
                let label = self.label(recv_node);
                self.scan.grow(&label, line);
            }
            let store = self.store_for(&c.recv);
            if store.is_some() {
                if GROW.contains(&method) {
                    let last = if method == "set" { c.args.last().copied() } else { c.args.first().copied() };
                    let noun = pick_noun(&[self.noun(last), self.noun(c.args.first().copied())]);
                    self.scan.store_op(store, StoreOp::Grow, line, noun.as_deref());
                } else if method == "shift" {
                    self.scan.store_op(store, StoreOp::Take, line, None);
                } else if SHRINK.is_match(method) {
                    self.scan.store_op(store, StoreOp::Shrink, line, None);
                }
            }
        }
        if (c.callee == "Array.from" || c.callee == "structuredClone")
            && let Some(first) = c.args.first().copied() {
                let size = if self.list_like(first) { self.size_of(first) } else { None };
                if let Some(size) = size {
                    self.scan.copy(&size, line);
                }
            }
        let self_call = self.scan.unit().is_some_and(|u| {
            !u.self_name.is_empty()
                && c.method == u.self_name
                && ((c.callee_node.is_some_and(|n| n.kind() == "identifier") && u.kind == UnitKind::Function)
                    || (c.recv == "this" && u.kind == UnitKind::Method))
        });
        if self_call {
            let part = c.args.iter().any(|a| self.part_arg(*a));
            self.scan.self_call(line, part);
        }
        self.risks(c);
    }

    /// True for an argument that is a part of a tree: node.left, child.
    fn part_arg(&self, a: Node<'a>) -> bool {
        let Some(n) = self.unwrap(Some(a)) else { return false };
        if is_member(n.kind()) {
            return true;
        }
        n.kind() == "identifier" && PART_NAME.is_match(self.t(n))
    }

    /// True when the code awaits the value of a call: await db.query(), (await x()).rows.
    fn awaited(&self, node: Node<'a>) -> bool {
        let mut n = node;
        while let Some(p) = n.parent() {
            match p.kind() {
                "await_expression" => return true,
                "member_expression" | "subscript_expression" | "parenthesized_expression" => n = p,
                "call_expression" if field(p, "function") == Some(n) => n = p,
                k if is_cast(k) => n = p,
                _ => return false,
            }
        }
        false
    }

    fn has_prop(&self, obj: Node<'a>, name: &str) -> bool {
        real_kids(obj).into_iter().any(|p| match p.kind() {
            "pair" => field(p, "key").map(|k| self.t(k)) == Some(name),
            "shorthand_property_identifier" => self.t(p) == name,
            "method_definition" => field(p, "name").map(|k| self.t(k)) == Some(name),
            _ => false,
        })
    }

    /// True for an options object that can hold a key: a literal with the key, a spread, or a name.
    fn may_have(&self, opts: Option<Node<'a>>, name: &str) -> bool {
        let Some(n) = self.unwrap(opts) else { return false };
        if n.kind() != "object" {
            return true;
        }
        self.has_prop(n, name) || kid(n, &["spread_element"]).is_some()
    }

    fn risks(&mut self, c: &Call<'a>) {
        let line = c.line;
        if !c.is_new
            && let Some(wait) = sync_wait(&c.method)
                && let Some(place) = self.scan.blocking() {
                    self.scan.risk(blocking_risk(&c.method, place, wait, line, &sync_fix(&c.method, &c.recv)));
                }
        if let Some(inner) = self.scan.frames.last().map(|f| f.size.label.clone())
            && !c.is_new
                && let Some(kind) = round_trip(self.scan.lang(), &c.callee, &c.recv, &c.method)
                    && self.awaited(c.node) {
                        let name = self.scan.fn_name();
                        self.scan.risk(round_trip_risk(name.as_deref(), &c.callee, kind, inner.as_deref(), line, &c.recv));
                    }
        if c.callee == "fetch"
            && let Some(first) = c.args.first().copied() {
                let url = self.unwrap(Some(first));
                let relative = url.is_some_and(|u| {
                    (u.kind() == "string" || u.kind() == "template_string") && {
                        let text = unquote_string(self.t(u));
                        let rest = text.strip_prefix('.').unwrap_or(&text);
                        rest.strip_prefix('/').is_some_and(|after| !after.starts_with('/'))
                    }
                });
                if !relative && !self.may_have(c.args.get(1).copied(), "signal") {
                    let texts: Vec<String> = c.args.iter().map(|a| self.t(*a).to_owned()).collect();
                    self.scan.risk(no_timeout_risk(&short_call("fetch", &texts), line, "Add signal: AbortSignal.timeout(5000)."));
                }
            }
        if ((c.recv == "axios" && AXIOS.contains(&c.method.as_str())) || c.callee == "axios") && !self.axios_timeout {
            let at = if c.callee == "axios" || c.method == "request" {
                0
            } else if matches!(c.method.as_str(), "post" | "put" | "patch") {
                2
            } else {
                1
            };
            if !self.may_have(c.args.get(at).copied(), "timeout") {
                let texts: Vec<String> = c.args.iter().map(|a| self.t(*a).to_owned()).collect();
                self.scan.risk(no_timeout_risk(&short_call(&c.callee, &texts), line, "Set a timeout, for example timeout: 5000."));
            }
        }
        if c.method == "findMany" && PRISMA.is_match(&c.recv) {
            let opts = self.unwrap(c.args.first().copied());
            let open = match opts {
                None => true,
                Some(o) => {
                    o.kind() == "object"
                        && kid(o, &["spread_element"]).is_none()
                        && !self.has_prop(o, "take")
                        && !self.has_prop(o, "where")
                        && !self.has_prop(o, "cursor")
                }
            };
            if open {
                let name = self.scan.fn_name();
                self.scan.risk(reads_all_risk(
                    name.as_deref(),
                    &last_name(&c.recv),
                    line,
                    &format!("{}()", c.callee),
                    "Add take and where, and read the rows in pages.",
                ));
            }
        }
        if (c.method == "find" || c.method == "findAll") && c.args.is_empty() && (REPO_RECV.is_match(&c.recv) || UPPER_RECV.is_match(&c.recv)) {
            let stripped = UPPER_TAIL.replace(&last_name(&c.recv), "").into_owned();
            let table = if stripped.is_empty() { c.recv.clone() } else { stripped };
            let name = self.scan.fn_name();
            self.scan.risk(reads_all_risk(
                name.as_deref(),
                &table,
                line,
                &format!("{}()", c.callee),
                "Add a where or a limit, and read the rows in pages.",
            ));
        }
    }

    /// sql`select ...` from a client library: a query, so a loop makes one round trip each time.
    fn tagged(&mut self, node: Node<'a>) {
        let tag = field(node, "function").map(|f| strip_ws(self.t(f))).unwrap_or_default();
        let Some(inner) = self.scan.frames.last().map(|f| f.size.label.clone()) else { return };
        if TAG_SQL.is_match(&tag) && self.awaited(node) {
            let name = self.scan.fn_name();
            let line = self.scan.line(node);
            self.scan.risk(round_trip_risk(name.as_deref(), &tag, super::risks::Trip::Read, inner.as_deref(), line, &tag));
        }
    }

    fn str_(&mut self, node: Node<'a>) {
        let text = unquote_string(self.t(node));
        let Some(table) = sql_reads_all(&text) else { return };
        let line = self.scan.line(node);
        let name = self.scan.fn_name();
        self.scan.risk(reads_all_risk(name.as_deref(), &table, line, &short_sql(&text), SQL_FIX));
    }

    // -----------------------------------------------------------------------
    // Declarations and assignments
    // -----------------------------------------------------------------------

    fn decl(&mut self, node: Node<'a>) {
        let top = self.scan.unit().is_none()
            && self.class_stack.is_empty()
            && node.parent().is_some_and(|p| p.kind() == "program" || p.kind() == "export_statement");
        for d in kids(node) {
            if d.kind() != "variable_declarator" {
                continue;
            }
            let Some(def) = field(d, "name").filter(|n| n.kind() == "identifier") else { continue };
            let init = field(d, "value");
            let name = self.t(def).to_owned();
            if let Some(kind) = self.kind_of(init, field(d, "type")) {
                self.scan.kinds.insert(name.clone(), kind);
            }
            if top
                && let Some(coll) = init.and_then(|i| self.collection(i)) {
                    self.scan.store(&name, None, &coll, self.scan.line(def));
                }
        }
    }

    fn assign(&mut self, node: Node<'a>) {
        let (Some(left), right) = (field(node, "left"), field(node, "right")) else { return };
        let line = self.scan.line(node);
        match left.kind() {
            "subscript_expression" => {
                let Some(obj) = field(left, "object") else { return };
                let index = field(left, "index");
                let store = self.store_for(self.t(obj));
                let noun = pick_noun(&[self.noun(right), self.noun(index)]);
                self.scan.store_op(store, StoreOp::Grow, line, noun.as_deref());
                let root = ROOT_WORD.find(self.t(obj)).map_or("", |m| m.as_str());
                if !self.scan.frames.is_empty() && !NOT_GROWTH.is_match(root) {
                    let label = self.label(obj);
                    self.scan.grow(&label, line);
                }
            }
            "member_expression" => {
                let text = strip_ws(self.t(left));
                let cls = self.class_stack.last().cloned();
                if let (Some(field_m), Some(cls), Some(right)) = (THIS_FIELD.captures(&text), cls, right) {
                    let name = field_m.get(1).map_or("", |m| m.as_str()).to_owned();
                    let existing = self.scan.find_store(&name, Some(&cls));
                    let kind = self.collection(right);
                    let in_constructor = self.scan.unit().is_some_and(|u| u.self_name == "constructor");
                    if existing.is_none() && kind.is_some() && in_constructor {
                        if let Some(kind) = kind {
                            self.scan.store(&name, Some(&cls), &kind, line);
                        }
                    } else if existing.is_some() && !in_constructor {
                        self.scan.store_op(existing, StoreOp::Shrink, line, None);
                    }
                    if let Some(k) = self.kind_of(Some(right), None) {
                        self.scan.kinds.insert(text.clone(), k);
                    }
                }
                if let Some(len) = LENGTH_TAIL.captures(&text) {
                    let store = self.store_for(len.get(1).map_or("", |m| m.as_str()));
                    self.scan.store_op(store, StoreOp::Shrink, line, None);
                }
            }
            "identifier" if self.scan.unit().is_some() => {
                let store = self.scan.find_store(self.t(left), None);
                self.scan.store_op(store, StoreOp::Shrink, line, None);
            }
            _ => {}
        }
    }

    fn unary(&mut self, node: Node<'a>) {
        if field(node, "operator").map(|o| self.t(o)) != Some("delete") {
            return;
        }
        let Some(member) = field(node, "argument") else { return };
        if !matches!(member.kind(), "member_expression" | "subscript_expression") {
            return;
        }
        let Some(obj) = field(member, "object") else { return };
        let store = self.store_for(self.t(obj));
        let line = self.scan.line(node);
        self.scan.store_op(store, StoreOp::Shrink, line, None);
    }

    /// A size check: this.byId.size > MAX keeps a limit.
    fn compare(&mut self, node: Node<'a>) {
        let Some(op) = field(node, "operator") else { return };
        if !COMPARE_OP.is_match(self.t(op)) {
            return;
        }
        for side in [field(node, "left"), field(node, "right")].into_iter().flatten() {
            if side.kind() != "member_expression" {
                continue;
            }
            let prop = field(side, "property").map(|p| self.t(p)).unwrap_or("");
            if prop != "size" && prop != "length" {
                continue;
            }
            let Some(obj) = field(side, "object") else { continue };
            let store = self.store_for(&strip_ws(self.t(obj)));
            let line = self.scan.line(node);
            self.scan.store_op(store, StoreOp::Check, line, None);
        }
    }

    /// [...items] copies the list.
    fn spread_copy(&mut self, node: Node<'a>) {
        let Some(spread) = kid(node, &["spread_element"]) else { return };
        let Some(target) = real_kids(spread).first().copied() else { return };
        if self.scan.unit().is_none() {
            return;
        }
        if let Some(size) = self.size_of(target) {
            let line = self.scan.line(node);
            self.scan.copy(&size, line);
        }
    }
}

/// Read one JavaScript or TypeScript file into the scan.
pub fn read_js(scan: &mut Scan<'_>) {
    let src = scan.src;
    let Some(root) = root_of(src) else { return };
    JsReader::new(scan).visit(root, 0);
}

#[cfg(test)]
mod tests {
    use super::super::readers::testkit::{estimate, fixture, read, risks_of, snippets};
    use crate::gauge::types::{EstimateKind, RiskKind, Severity, Tone};

    fn rules() -> super::super::readers::Readout {
        snippets(&[
            (
                "src/math.ts",
                &[
                    "export function fib(n: number): number {",
                    "  return n < 2 ? n : fib(n - 1) + fib(n - 2);",
                    "}",
                    "export function walk(node: { left?: Node; right?: Node } | null): number {",
                    "  if (!node) return 0;",
                    "  return 1 + walk(node.left) + walk(node.right);",
                    "}",
                    "export function prices(orders: Array<{ items: Array<{ price: number }> }>) {",
                    "  orders.forEach((o) => o.items.map((i) => i.price));",
                    "}",
                    "export function daily(days: string[], rows: number[]) {",
                    "  for (const d of days) rows.sort();",
                    "}",
                    "export function grep(lines: string[]) {",
                    "  let n = 0;",
                    "  for (const line of lines) if (line.includes('x')) n++;",
                    "  return n;",
                    "}",
                ],
            ),
            (
                "src/server.ts",
                &[
                    "import express from 'express';",
                    "import { execSync, readFileSync } from 'node:fs';",
                    "import axios from 'axios';",
                    "const app = express();",
                    "app.get('/x', (req, res) => res.send(readFileSync('a')));",
                    "export async function build() { execSync('make'); }",
                    "export async function GET() { return readFileSync('b'); }",
                    "export async function load(ids: string[]) {",
                    "  for (const id of ids) await prisma.user.findUnique({ where: { id } });",
                    "  await prisma.order.findMany();",
                    "  await prisma.order.findMany({ take: 10 });",
                    "  await axios.get('https://a.example.com/x');",
                    "  await fetch('/api/local');",
                    "  await fetch('https://b.example.com', { signal: AbortSignal.timeout(1000) });",
                    "  ids.forEach(async (i) => { await fetch('https://c.example.com/' + i); });",
                    "}",
                    "const cache = new Map<string, string>();",
                    "export function remember(key: string, value: string) { cache.set(key, value); }",
                    "const kept = new Map<string, string>();",
                    "export function keep(key: string, value: string) {",
                    "  if (kept.size > 1000) kept.clear();",
                    "  kept.set(key, value);",
                    "}",
                ],
            ),
        ])
    }

    #[test]
    fn recursion() {
        let code = rules();
        let fib = estimate(&code, "fib");
        assert_eq!(fib.time, "O(2^n)");
        assert_eq!(fib.time_tone, Tone::Heavy);
        assert_eq!(fib.why, "fib calls itself two times with no memo (line 2)");
        assert_eq!(fib.fix.as_deref(), Some("Keep the results in a memo. Then it is O(n)."));
        let walk = estimate(&code, "walk");
        assert_eq!(walk.time, "O(n)");
        assert_eq!(walk.why, "walk calls itself for each child (line 6)");
    }

    #[test]
    fn nested_loops_and_sorts() {
        let code = rules();
        let prices = estimate(&code, "prices");
        assert_eq!(prices.time, "O(n·m)");
        assert_eq!(prices.why, "a loop over o.items in a loop over orders (line 9)");
        assert_eq!(prices.fix, None);
        let daily = estimate(&code, "daily");
        assert_eq!(daily.time, "O(n·m log m)");
        assert_eq!(daily.why, "a sort of rows in a loop over days (line 12)");
        assert_eq!(daily.fix.as_deref(), Some("Sort one time, before the loop."));
        let grep = estimate(&code, "grep");
        assert_eq!((grep.time.as_str(), grep.time_tone), ("O(n)", Tone::Grows));
    }

    #[test]
    fn blocking_calls_only_in_handlers_and_async_functions() {
        let code = rules();
        let got: Vec<(u32, String, String)> = risks_of(&code, RiskKind::BlocksEventLoop)
            .iter()
            .map(|r| (r.line, r.detail.clone(), r.fix.clone().unwrap_or_default()))
            .collect();
        let handler = "readFileSync in a request handler. Under load, all requests wait for the disk.";
        assert_eq!(
            got,
            vec![
                (5, handler.to_owned(), "Use await readFile.".to_owned()),
                (
                    6,
                    "execSync in an async function. Under load, all requests wait for the child process.".to_owned(),
                    "Use the async exec.".to_owned()
                ),
                (7, handler.to_owned(), "Use await readFile.".to_owned()),
            ]
        );
    }

    #[test]
    fn queries_requests_timeouts_and_full_reads() {
        let code = rules();
        let trips: Vec<(u32, String, String)> = risks_of(&code, RiskKind::NPlusOne)
            .iter()
            .map(|r| (r.line, r.code.clone().unwrap_or_default(), r.fix.clone().unwrap_or_default()))
            .collect();
        assert_eq!(
            trips,
            vec![
                (9, "prisma.user.findUnique".to_owned(), "One query with IN does it.".to_owned()),
                (15, "fetch".to_owned(), "Load them in one call.".to_owned()),
            ]
        );
        let reads: Vec<(u32, String)> =
            risks_of(&code, RiskKind::ReadsAllRows).iter().map(|r| (r.line, r.code.clone().unwrap_or_default())).collect();
        assert_eq!(reads, vec![(10, "prisma.order.findMany()".to_owned())]);
        let timeouts: Vec<(u32, String)> =
            risks_of(&code, RiskKind::NoTimeout).iter().map(|r| (r.line, r.code.clone().unwrap_or_default())).collect();
        assert_eq!(
            timeouts,
            vec![(12, "axios.get('https://a.example.com/x')".to_owned()), (15, "fetch('https://c.example.com/' + i)".to_owned())]
        );
    }

    #[test]
    fn a_module_map_that_only_grows() {
        let code = rules();
        let limits: Vec<(u32, String)> = risks_of(&code, RiskKind::NoLimit).iter().map(|r| (r.line, r.detail.clone())).collect();
        assert_eq!(
            limits,
            vec![(
                17,
                "cache is a Map that grows with each value and never shrinks (line 18). The memory use grows until the process stops."
                    .to_owned()
            )]
        );
    }

    #[test]
    fn axios_create_with_a_timeout_is_quiet() {
        let quiet = snippets(&[(
            "a.ts",
            &[
                "import axios from 'axios';",
                "const api = axios.create({ timeout: 3000 });",
                "export const one = () => axios.get('https://x.example.com');",
            ],
        )]);
        assert!(risks_of(&quiet, RiskKind::NoTimeout).is_empty());
    }

    #[test]
    fn the_shop_sample_in_typescript() {
        let code = read(&fixture("shop"));
        let total = estimate(&code, "totalOf");
        assert_eq!(
            (total.kind, total.language, total.file.as_str(), total.line, total.time.as_str(), total.space.as_str()),
            (EstimateKind::Function, crate::gauge::types::CodeLanguage::Ts, "web/src/cart.tsx", 15, "O(n·m)", "O(1)")
        );
        assert_eq!((total.time_tone, total.space_tone), (Tone::Heavy, Tone::Ok));
        assert_eq!(total.why, "a search in prices in a loop over items (line 18)");
        assert_eq!(total.fix.as_deref(), Some("A map of prices makes it O(n)."));
        assert_eq!(total.hot_line, 18);

        let dup = estimate(&code, "findDuplicates");
        assert_eq!((dup.file.as_str(), dup.line, dup.time.as_str(), dup.space.as_str()), ("api/import.ts", 38, "O(n²)", "O(n)"));
        assert_eq!((dup.time_tone, dup.space_tone), (Tone::Heavy, Tone::Grows));
        assert_eq!(dup.why, "a loop over rows in a loop over rows (line 41)");
        assert_eq!(dup.fix.as_deref(), Some("A map of rows makes it O(n)."));

        let cache = estimate(&code, "OrderCache");
        assert_eq!(cache.kind, EstimateKind::Class);
        assert_eq!((cache.file.as_str(), cache.line, cache.time.as_str(), cache.space.as_str()), ("api/cache.ts", 8, "O(1)", "no limit"));
        assert_eq!((cache.time_tone, cache.space_tone), (Tone::Ok, Tone::Heavy));
        assert_eq!(cache.why, "a Map that grows with each order (line 19)");
        assert_eq!((cache.fix.as_deref(), cache.hot_line), (Some("Set a size limit."), 19));

        let list = estimate(&code, "CartList");
        assert_eq!((list.kind, list.file.as_str(), list.line, list.time.as_str()), (EstimateKind::Component, "web/src/CartList.tsx", 10, "O(n)"));
        assert_eq!(list.time_tone, Tone::Grows);
        assert_eq!(list.why, "draws all rows again at each change: the rows have no key (line 22).");
        assert_eq!(list.fix.as_deref(), Some("Give each row a key, for example key={item.id}."));
        assert_eq!(list.hot_line, 22);

        let risks: Vec<(RiskKind, Severity, &str, u32)> = code
            .risks
            .iter()
            .filter(|r| r.language != crate::gauge::types::CodeLanguage::Python)
            .map(|r| (r.kind, r.severity, r.file.as_str(), r.line))
            .collect();
        assert_eq!(
            risks,
            vec![
                (RiskKind::BlocksEventLoop, Severity::High, "api/auth.ts", 9),
                (RiskKind::NoLimit, Severity::Medium, "api/cache.ts", 9),
                (RiskKind::ReadsAllRows, Severity::Medium, "api/orders.ts", 12),
                (RiskKind::NoTimeout, Severity::Medium, "api/payments.ts", 4),
                (RiskKind::NPlusOne, Severity::Medium, "worker/emails.ts", 21),
                (RiskKind::NoLimit, Severity::Medium, "worker/queue.ts", 8),
            ]
        );
        let blocks = risks_of(&code, RiskKind::BlocksEventLoop);
        assert_eq!(blocks[0].detail, "readFileSync in a request handler. Under load, all requests wait for the disk.");
        assert_eq!(blocks[0].fix.as_deref(), Some("Use await readFile."));
        let reads = risks_of(&code, RiskKind::ReadsAllRows);
        assert_eq!(reads[0].detail, "listOrders reads all rows of orders into memory (line 12). It grows with the users.");
        assert_eq!(reads[0].code.as_deref(), Some("SELECT * FROM orders ORDER BY created_at DESC"));
        let timeouts = risks_of(&code, RiskKind::NoTimeout);
        assert_eq!(
            timeouts[0].detail,
            "fetch(PAY_URL, …) has no timeout (line 4). When the server does not answer, the call waits for ever."
        );
        let trips = risks_of(&code, RiskKind::NPlusOne);
        assert_eq!(
            trips[0].detail,
            "queueReceipts calls pool.query one time for each of the orders (line 21). Each call waits for one round trip."
        );
        let limits: Vec<(String, String, String)> = risks_of(&code, RiskKind::NoLimit)
            .iter()
            .map(|r| (r.code.clone().unwrap_or_default(), r.detail.clone(), r.fix.clone().unwrap_or_default()))
            .collect();
        assert_eq!(
            limits,
            vec![
                (
                    "OrderCache.byId".to_owned(),
                    "OrderCache.byId is a Map that grows with each order and never shrinks (line 19). The memory use grows until the process stops."
                        .to_owned(),
                    "Set a size limit.".to_owned()
                ),
                (
                    "pending".to_owned(),
                    "pending is a queue with no limit (line 8). When jobs come faster than the worker takes them, it fills the memory."
                        .to_owned(),
                    "Set a limit, and wait or refuse new jobs when the queue is full.".to_owned()
                ),
            ]
        );
    }
}
