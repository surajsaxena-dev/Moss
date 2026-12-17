//! A small reader for table definitions in SQL and Prisma: CREATE TABLE, ALTER TABLE, DROP TABLE and
//! CREATE UNIQUE INDEX, and the models of a Prisma schema (`services/maps/src/derive/sql.ts` of Rumi). It
//! reads the tables, the columns, the keys and the references, with the line of each part. It runs no SQL.
//!
//! The reader keeps one model of the schema. Each file changes the model in order, so migrations that add
//! and drop columns give the last state.

use super::repo::re;
use super::syntax::{line_in, line_starts};
use regex::Regex;
use std::collections::BTreeMap;
use std::sync::LazyLock;

#[derive(Debug, Clone)]
pub struct SchemaColumn {
    pub name: String,
    pub ty: String,
    pub pk: bool,
    pub unique: bool,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct SchemaRef {
    pub columns: Vec<String>,
    pub table: String,
    pub ref_columns: Vec<String>,
    pub path: String,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct SchemaTable {
    pub name: String,
    pub path: String,
    /// The first and the last line of the definition.
    pub start: u32,
    pub end: u32,
    pub columns: Vec<SchemaColumn>,
    pub refs: Vec<SchemaRef>,
    /// Sets of columns that are unique together.
    pub uniques: Vec<Vec<String>>,
    /// Other places that change the table, for example ALTER TABLE lines.
    pub changes: Vec<(String, u32)>,
}

/// The model of a schema: the tables by their name in lowercase.
pub type SchemaModel = BTreeMap<String, SchemaTable>;

const IDENT: &str = r#"(?:"(?:[^"]|"")+"|`[^`]+`|\[[^\]]+\]|[\w$]+)"#;

fn qname() -> String {
    format!(r"{IDENT}(?:\s*\.\s*{IDENT}){{0,2}}")
}

/// A pattern built from `IDENT` and `qname()`, compiled one time.
macro_rules! re_ident {
    ($build:expr) => {{
        static RE: LazyLock<Regex> = LazyLock::new(|| {
            let qname = qname();
            let _ = &qname;
            Regex::new(&$build(qname.as_str())).expect("a fixed pattern")
        });
        &*RE
    }};
}

/// An identifier without its quotes. A qualified name keeps only its last part.
pub fn unquote(name: &str) -> String {
    let last = re!(r#"(?:"(?:[^"]|"")+"|`[^`]+`|\[[^\]]+\]|[\w$]+)"#).find_iter(name).last().map_or(name, |m| m.as_str());
    if last.starts_with('"') {
        return last.get(1..last.len() - 1).unwrap_or(last).replace("\"\"", "\"");
    }
    if last.starts_with('`') || last.starts_with('[') {
        return last.get(1..last.len() - 1).unwrap_or(last).to_owned();
    }
    last.to_owned()
}

/// Replace comments with spaces. The length (in bytes) and the line breaks stay the same.
fn blank_comments(src: &str) -> String {
    let bytes = src.as_bytes();
    let mut out = String::with_capacity(src.len());
    let mut from = 0;
    let mut quote: Option<u8> = None;
    let mut i = 0;
    let blank = |out: &mut String, from: &mut usize, start: usize, end: usize| {
        out.push_str(&src[*from..start]);
        for c in src[start..end].chars() {
            if c == '\n' {
                out.push('\n');
            } else {
                out.extend(std::iter::repeat_n(' ', c.len_utf8()));
            }
        }
        *from = end;
    };
    while i < bytes.len() {
        let c = bytes[i];
        if let Some(q) = quote {
            if c == q {
                quote = None;
            }
        } else if matches!(c, b'\'' | b'"' | b'`') {
            quote = Some(c);
        } else if c == b'-' && bytes.get(i + 1) == Some(&b'-') {
            let stop = src[i..].find('\n').map_or(src.len(), |n| i + n);
            blank(&mut out, &mut from, i, stop);
            i = stop;
            continue;
        } else if c == b'/' && bytes.get(i + 1) == Some(&b'*') {
            let stop = src[i + 2..].find("*/").map_or(src.len(), |n| i + 2 + n + 2);
            blank(&mut out, &mut from, i, stop);
            i = stop;
            continue;
        }
        i += 1;
    }
    out.push_str(&src[from..]);
    out
}

struct Piece {
    text: String,
    offset: usize,
}

/// Split a text at a separator that is outside quotes and parentheses.
fn split_top(text: &str, offset: usize, sep: u8) -> Vec<Piece> {
    let bytes = text.as_bytes();
    let mut out: Vec<(usize, usize)> = Vec::new();
    let mut depth = 0i32;
    let mut quote: Option<u8> = None;
    let mut start = 0;
    for (i, &c) in bytes.iter().enumerate() {
        if let Some(q) = quote {
            if c == q {
                quote = None;
            }
        } else if matches!(c, b'\'' | b'"' | b'`') {
            quote = Some(c);
        } else if c == b'(' {
            depth += 1;
        } else if c == b')' {
            depth = (depth - 1).max(0);
        } else if c == sep && depth == 0 {
            out.push((start, i));
            start = i + 1;
        }
    }
    out.push((start, text.len()));
    out.into_iter()
        .filter_map(|(a, b)| {
            let raw = &text[a..b];
            let lead = raw.len() - raw.trim_start().len();
            let t = raw.trim();
            (!t.is_empty()).then(|| Piece { text: t.to_owned(), offset: offset + a + lead })
        })
        .collect()
}

/// The text between the parenthesis at `open` and its pair.
fn in_parens(text: &str, open: usize) -> Option<(&str, usize)> {
    let bytes = text.as_bytes();
    let mut depth = 0i32;
    let mut quote: Option<u8> = None;
    for (i, &c) in bytes.iter().enumerate().skip(open) {
        if let Some(q) = quote {
            if c == q {
                quote = None;
            }
        } else if matches!(c, b'\'' | b'"' | b'`') {
            quote = Some(c);
        } else if c == b'(' {
            depth += 1;
        } else if c == b')' {
            depth -= 1;
            if depth == 0 {
                return Some((&text[open + 1..i], i));
            }
        }
    }
    None
}

fn names(list: &str) -> Vec<String> {
    split_top(list, 0, b',').iter().map(|p| unquote(p.text.split_whitespace().next().unwrap_or(&p.text))).collect()
}

fn column_of(def: &str, line: u32) -> Option<SchemaColumn> {
    let m = re_ident!(|_: &str| format!(r"^({IDENT})(?:\s+([\s\S]*))?$")).captures(def)?;
    let rest = format!(" {}", m.get(2).map_or("", |g| g.as_str()));
    let end = re!(r"(?i)\s(?:constraint|primary|not|null|unique|default|references|check|collate|generated|auto_increment|autoincrement|identity|on|as|comment)\b")
        .find(&rest)
        .map_or(rest.len(), |c| c.start());
    let ty = rest[..end].split_whitespace().collect::<Vec<_>>().join(" ");
    let ty = if ty.chars().count() > 32 { format!("{}…", ty.chars().take(31).collect::<String>()) } else { ty };
    Some(SchemaColumn {
        name: unquote(&m[1]),
        ty,
        pk: re!(r"(?i)\bprimary\s+key\b").is_match(&rest),
        unique: re!(r"(?i)\bunique\b").is_match(&rest),
        line,
    })
}

/// True for a table constraint, not a column. A column can have the name of a keyword, for example "key" or
/// "check", so a keyword alone is not enough: an index or a check also has a "(" after its name.
fn is_constraint(def: &str) -> bool {
    if re!(r"(?i)^constraint\s").is_match(def) || re!(r"(?i)^(?:primary|foreign)\s+key\b").is_match(def) {
        return true;
    }
    if re_ident!(|_: &str| format!(r"(?i)^unique(?:\s+(?:key|index))?(?:\s+{IDENT})?\s*\(")).is_match(def) {
        return true;
    }
    if re_ident!(|_: &str| format!(r"(?i)^(?:key|index|fulltext|spatial)(?:\s+(?:key|index))?(?:\s+{IDENT})?\s*\(")).is_match(def) {
        return true;
    }
    re!(r"(?i)^check\s*\(").is_match(def)
        || re!(r"(?i)^exclude\b(?:\s+using\s+\w+)?\s*\(").is_match(def)
        || re!(r"(?i)^period\s+for\b").is_match(def)
}

/// A table constraint: a key, a reference or a unique set. Returns false for a column.
fn constraint_of(table: &mut SchemaTable, def: &str, line: u32, path: &str) -> bool {
    let text = re_ident!(|_: &str| format!(r"(?i)^constraint\s+{IDENT}\s+")).replace(def, "").into_owned();
    if let Some(m) = re!(r"(?i)^primary\s+key\s*\(([^)]*)\)").captures(&text) {
        for name in names(&m[1]) {
            if let Some(col) = table.columns.iter_mut().find(|c| c.name.to_lowercase() == name.to_lowercase()) {
                col.pk = true;
            }
        }
        return true;
    }
    if let Some(m) = re_ident!(|q: &str| format!(r"(?i)^foreign\s+key\s*\(([^)]*)\)\s*references\s+({q})\s*(?:\(([^)]*)\))?")).captures(&text) {
        table.refs.push(SchemaRef {
            columns: names(&m[1]),
            table: unquote(&m[2]),
            ref_columns: m.get(3).map(|g| names(g.as_str())).unwrap_or_default(),
            path: path.to_owned(),
            line,
        });
        return true;
    }
    if let Some(m) = re_ident!(|_: &str| format!(r"(?i)^unique(?:\s+(?:key|index))?(?:\s+{IDENT})?\s*\(([^)]*)\)")).captures(&text) {
        table.uniques.push(names(&m[1]));
        return true;
    }
    is_constraint(def)
}

fn add_column(table: &mut SchemaTable, def: &str, line: u32, path: &str) {
    let Some(col) = column_of(def, line) else { return };
    let lower = col.name.to_lowercase();
    table.columns.retain(|c| c.name.to_lowercase() != lower);
    let name = col.name.clone();
    table.columns.push(col);
    if let Some(r) = re_ident!(|q: &str| format!(r"(?i)\breferences\s+({q})\s*(?:\(([^)]*)\))?")).captures(def) {
        table.refs.push(SchemaRef {
            columns: vec![name],
            table: unquote(&r[1]),
            ref_columns: r.get(2).map(|g| names(g.as_str())).unwrap_or_default(),
            path: path.to_owned(),
            line,
        });
    }
}

/// Read one SQL file into the model.
pub fn read_sql(model: &mut SchemaModel, path: &str, src: &str) {
    let clean = blank_comments(src);
    let starts = line_starts(src);
    let line_at = |at: usize| line_in(&starts, at);
    for stmt in split_top(&clean, 0, b';') {
        let text = stmt.text.as_str();
        if let Some(create) = re_ident!(|q: &str| format!(
            r"(?i)^create\s+(?:or\s+replace\s+)?(?:(?:global|local)\s+)?(?:temporary\s+|temp\s+|unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?({q})\s*\("
        ))
        .captures(text)
        {
            let open = create.get(0).map_or(0, |m| m.end()).saturating_sub(1);
            let Some((body, end)) = in_parens(text, open) else { continue };
            let name = unquote(&create[1]);
            let mut table = SchemaTable {
                name: name.clone(),
                path: path.to_owned(),
                start: line_at(stmt.offset),
                end: line_at(stmt.offset + end),
                columns: Vec::new(),
                refs: Vec::new(),
                uniques: Vec::new(),
                changes: Vec::new(),
            };
            let defs = split_top(body, stmt.offset + open + 1, b',');
            // Columns first, so that a table key can mark them.
            let mut constraints: Vec<&Piece> = Vec::new();
            for def in &defs {
                if is_constraint(&def.text) {
                    constraints.push(def);
                } else {
                    add_column(&mut table, &def.text, line_at(def.offset), path);
                }
            }
            for def in constraints {
                constraint_of(&mut table, &def.text, line_at(def.offset), path);
            }
            model.insert(name.to_lowercase(), table);
            continue;
        }
        if let Some(alter) = re_ident!(|q: &str| format!(r"(?i)^alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?({q})\s+([\s\S]*)$")).captures(text) {
            let key = unquote(&alter[1]).to_lowercase();
            if !model.contains_key(&key) {
                continue;
            }
            let rest = alter.get(2).map_or("", |g| g.as_str());
            let rest_at = stmt.offset + text.len() - rest.len();
            alter_table(model, &key, rest, rest_at, line_at(stmt.offset), path, &line_at);
            continue;
        }
        if let Some(drop) = re!(r"(?i)^drop\s+table\s+(?:if\s+exists\s+)?([\s\S]*)$").captures(text) {
            let list = re!(r"(?i)\s+(?:cascade|restrict)\s*$").replace(&drop[1], "").into_owned();
            for part in split_top(&list, 0, b',') {
                model.remove(&unquote(&part.text).to_lowercase());
            }
            continue;
        }
        if let Some(index) = re_ident!(|q: &str| format!(r"(?i)^create\s+unique\s+index\s+[\s\S]*?\bon\s+({q})\s*(?:using\s+\w+\s*)?\(([^)]*)\)")).captures(text)
            && let Some(table) = model.get_mut(&unquote(&index[1]).to_lowercase()) {
                table.uniques.push(names(&index[2]));
            }
    }
}

fn alter_table(
    model: &mut SchemaModel,
    key: &str,
    rest: &str,
    rest_at: usize,
    stmt_line: u32,
    path: &str,
    line_at: &dyn Fn(usize) -> u32,
) {
    let mut key = key.to_owned();
    if let Some(table) = model.get_mut(&key) {
        table.changes.push((path.to_owned(), stmt_line));
    }
    for action in split_top(rest, rest_at, b',') {
        let line = line_at(action.offset);
        let a = action.text.as_str();
        let Some(table) = model.get_mut(&key) else { return };
        if let Some(m) = re!(r"(?i)^add\s+(column\s+)?(?:if\s+not\s+exists\s+)?([\s\S]*)$").captures(a) {
            // "ADD COLUMN" always adds a column. A plain "ADD" can add a constraint.
            let def = m.get(2).map_or("", |g| g.as_str());
            if m.get(1).is_some() || !constraint_of(table, def, line, path) {
                add_column(table, def, line, path);
            }
            continue;
        }
        if re!(r"(?i)^drop\s+constraint\b").is_match(a) {
            continue;
        }
        if let Some(m) = re_ident!(|_: &str| format!(r"(?i)^drop\s+(?:column\s+)?(?:if\s+exists\s+)?({IDENT})")).captures(a) {
            let name = unquote(&m[1]).to_lowercase();
            table.columns.retain(|c| c.name.to_lowercase() != name);
            table.refs.retain(|r| !r.columns.iter().any(|c| c.to_lowercase() == name));
            continue;
        }
        if let Some(m) = re_ident!(|q: &str| format!(r"(?i)^rename\s+to\s+({q})")).captures(a) {
            if let Some(mut table) = model.remove(&key) {
                table.name = unquote(&m[1]);
                key = table.name.to_lowercase();
                model.insert(key.clone(), table);
            }
            continue;
        }
        if let Some(m) = re_ident!(|_: &str| format!(r"(?i)^rename\s+(?:column\s+)?({IDENT})\s+to\s+({IDENT})")).captures(a) {
            let from = unquote(&m[1]).to_lowercase();
            let to = unquote(&m[2]);
            for c in table.columns.iter_mut().filter(|c| c.name.to_lowercase() == from) {
                c.name = to.clone();
            }
            for r in &mut table.refs {
                r.columns = r.columns.iter().map(|c| if c.to_lowercase() == from { to.clone() } else { c.clone() }).collect();
            }
            continue;
        }
        if let Some(m) = re_ident!(|_: &str| format!(r"(?i)^(?:alter|modify)\s+(?:column\s+)?({IDENT})\s+(?:set\s+data\s+)?(?:type\s+)?([\s\S]*)$")).captures(a) {
            let tail = m.get(2).map_or("", |g| g.as_str());
            if !re!(r"(?i)^(?:set|drop)\s").is_match(tail) {
                let col = column_of(&format!("{} {}", &m[1], tail), line);
                let name = unquote(&m[1]).to_lowercase();
                if let (Some(col), Some(old)) = (col, table.columns.iter_mut().find(|c| c.name.to_lowercase() == name))
                    && !col.ty.is_empty() {
                        old.ty = col.ty;
                    }
            }
        }
    }
}

/// The "}" that closes the block at `open`. Braces in strings and comments do not count.
fn block_end(src: &str, open: usize) -> Option<usize> {
    let bytes = src.as_bytes();
    let mut depth = 0i32;
    let mut i = open;
    while i < bytes.len() {
        let c = bytes[i];
        if c == b'"' {
            i += 1;
            while i < bytes.len() && bytes[i] != b'"' {
                if bytes[i] == b'\\' {
                    i += 1;
                }
                i += 1;
            }
        } else if c == b'/' && bytes.get(i + 1) == Some(&b'/') {
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        } else if c == b'{' {
            depth += 1;
        } else if c == b'}' {
            depth -= 1;
            if depth == 0 {
                return Some(i);
            }
        }
        i += 1;
    }
    None
}

/// Read a Prisma schema into the model: models, keys and relations.
pub fn read_prisma(model: &mut SchemaModel, path: &str, src: &str) {
    struct Block<'a> {
        kind: &'a str,
        name: &'a str,
        body: &'a str,
        start: u32,
        end: u32,
        offset: usize,
    }
    let starts = line_starts(src);
    let line_at = |at: usize| line_in(&starts, at);
    let mut blocks: Vec<Block> = Vec::new();
    for m in re!(r"(?m)^[ \t]*(model|enum|view|type)[ \t]+(\w+)[ \t]*\{").captures_iter(src) {
        let whole = m.get(0).map_or(0..0, |g| g.range());
        let open = whole.end.saturating_sub(1);
        let Some(close) = block_end(src, open) else { continue };
        blocks.push(Block {
            kind: m.get(1).map_or("", |g| g.as_str()),
            name: m.get(2).map_or("", |g| g.as_str()),
            body: &src[open + 1..close],
            start: line_at(whole.start),
            end: line_at(close),
            offset: open + 1,
        });
    }
    let models: Vec<&str> = blocks.iter().filter(|b| b.kind == "model" || b.kind == "view").map(|b| b.name).collect();
    for b in &blocks {
        if b.kind != "model" && b.kind != "view" {
            continue;
        }
        let mut table = SchemaTable {
            name: b.name.to_owned(),
            path: path.to_owned(),
            start: b.start,
            end: b.end,
            columns: Vec::new(),
            refs: Vec::new(),
            uniques: Vec::new(),
            changes: Vec::new(),
        };
        let mut at = b.offset;
        for raw in b.body.split('\n') {
            let line = line_at(at);
            at += raw.len() + 1;
            let text = re!(r"//.*$").replace(raw, "");
            let text = text.trim();
            if text.is_empty() {
                continue;
            }
            if let Some(m) = re!(r"^@@id\(\s*(?:fields:\s*)?\[([^\]]*)\]").captures(text) {
                let keys: Vec<String> = names(&m[1]).iter().map(|n| n.to_lowercase()).collect();
                for c in table.columns.iter_mut().filter(|c| keys.contains(&c.name.to_lowercase())) {
                    c.pk = true;
                }
                continue;
            }
            if let Some(m) = re!(r"^@@unique\(\s*(?:fields:\s*)?\[([^\]]*)\]").captures(text) {
                table.uniques.push(names(&m[1]));
                continue;
            }
            if text.starts_with("@@") {
                continue;
            }
            let Some(m) = re!(r"^(\w+)\s+(\w+)(\[\])?(\?)?(.*)$").captures(text) else { continue };
            let name = &m[1];
            let ty = &m[2];
            let list = m.get(3).is_some();
            let optional = m.get(4).map_or("", |g| g.as_str());
            let attrs = m.get(5).map_or("", |g| g.as_str());
            if models.contains(&ty) {
                // A relation field. Only the side with "fields" holds a key.
                if let Some(rel) = re!(r"@relation\(([^)]*)\)").captures(attrs) {
                    let args = &rel[1];
                    let fields = re!(r"fields:\s*\[([^\]]*)\]").captures(args);
                    let refs = re!(r"references:\s*\[([^\]]*)\]").captures(args);
                    if let (Some(fields), false) = (fields, list) {
                        table.refs.push(SchemaRef {
                            columns: names(&fields[1]),
                            table: ty.to_owned(),
                            ref_columns: refs.map(|r| names(&r[1])).unwrap_or_default(),
                            path: path.to_owned(),
                            line,
                        });
                    }
                }
                continue;
            }
            table.columns.push(SchemaColumn {
                name: name.to_owned(),
                ty: format!("{ty}{}{optional}", if list { "[]" } else { "" }),
                pk: re!(r"@id\b").is_match(attrs),
                unique: re!(r"@unique\b").is_match(attrs),
                line,
            });
        }
        model.insert(b.name.to_lowercase(), table);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sql(text: &str) -> SchemaModel {
        let mut m = SchemaModel::new();
        read_sql(&mut m, "db/a.sql", text);
        m
    }

    #[test]
    fn creates_alters_and_drops() {
        let m = sql(
            "-- comment\nCREATE TABLE customers (\n  id UUID PRIMARY KEY,\n  email VARCHAR(120) NOT NULL UNIQUE, /* inline */\n  \"Full Name\" text,\n  org_id bigint REFERENCES orgs(id),\n  key int,\n  CONSTRAINT u UNIQUE (email, org_id),\n  FOREIGN KEY (org_id) REFERENCES orgs (id)\n);\nCREATE TABLE old (a int);\nALTER TABLE customers ADD COLUMN age integer, DROP COLUMN \"Full Name\";\nALTER TABLE customers ALTER COLUMN email TYPE varchar(200);\nALTER TABLE customers RENAME COLUMN age TO years;\nALTER TABLE customers ADD CONSTRAINT x UNIQUE (years);\nDROP TABLE IF EXISTS old CASCADE;\nCREATE UNIQUE INDEX ix ON customers (email);\n",
        );
        assert_eq!(m.len(), 1);
        let t = &m["customers"];
        assert_eq!((t.start, t.end), (2, 10));
        let cols: Vec<(&str, &str, bool, u32)> = t.columns.iter().map(|c| (c.name.as_str(), c.ty.as_str(), c.pk, c.line)).collect();
        assert_eq!(
            cols,
            [("id", "UUID", true, 3), ("email", "varchar(200)", false, 4), ("org_id", "bigint", false, 6), ("key", "int", false, 7), ("years", "integer", false, 12)]
        );
        assert!(t.columns[1].unique);
        assert_eq!(t.refs.len(), 2);
        assert_eq!(t.refs[0].table, "orgs");
        assert_eq!(t.refs[0].ref_columns, ["id"]);
        assert_eq!(t.uniques.len(), 3);
        assert!(t.changes.len() >= 4);
    }

    #[test]
    fn handles_odd_input() {
        assert!(sql("").is_empty());
        assert!(sql("CREATE TABLE broken (a int").is_empty());
        assert!(sql("select 1; ; ;").is_empty());
        let m = sql("create table `a`.`b` (x int comment 'é;ü', y text);\nalter table b rename to c;");
        assert!(m.contains_key("c") && !m.contains_key("b"));
        assert_eq!(m["c"].columns.len(), 2);
        // Non-ASCII text keeps the lines right.
        let m = sql("-- é é é\nCREATE TABLE t (\n  a int\n);");
        assert_eq!(m["t"].columns[0].line, 3);
    }

    #[test]
    fn prisma() {
        let mut m = SchemaModel::new();
        read_prisma(
            &mut m,
            "prisma/schema.prisma",
            "datasource db {\n  provider = \"postgresql\"\n}\nmodel Order {\n  id String @id @default(uuid())\n  total Int\n  note String?\n  tags String[]\n  user User @relation(fields: [userId], references: [id])\n  userId String\n  @@unique([userId, total])\n}\nmodel User {\n  id String @id\n  orders Order[]\n}\nenum Role { A }\n",
        );
        assert_eq!(m.len(), 2);
        let o = &m["order"];
        assert_eq!((o.start, o.end), (4, 12));
        assert_eq!(o.columns.iter().map(|c| (c.name.as_str(), c.ty.as_str())).collect::<Vec<_>>(), [("id", "String"), ("total", "Int"), ("note", "String?"), ("tags", "String[]"), ("userId", "String")]);
        assert!(o.columns[0].pk);
        assert_eq!(o.refs.len(), 1);
        assert_eq!(o.uniques, [vec!["userId".to_owned(), "total".to_owned()]]);
        assert_eq!(m["user"].columns.len(), 1);
    }

    #[test]
    fn unquotes() {
        assert_eq!(unquote("public.\"My \"\"T\"\"\""), "My \"T\"");
        assert_eq!(unquote("[dbo].[orders]"), "orders");
        assert_eq!(unquote("`t`"), "t");
        assert_eq!(unquote("plain"), "plain");
    }
}
