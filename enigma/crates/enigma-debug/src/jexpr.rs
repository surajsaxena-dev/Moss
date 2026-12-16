//! The small Java language of Moss, for conditions, log points and `evaluate`: names, `this`,
//! `a.b.c` fields, `a[i]` indexes, `.length`, literals (numbers, strings, characters, true,
//! false, null), `== != < <= > >= && || !`, unary minus and parentheses.
//!
//! Moss has no Java evaluator: it reads values, and it calls no method, so it never runs code of
//! the program.

use crate::javasrc::is_java_word;
use crate::jdwp::JValue;

/// A value of an expression: a value of the JVM, or a string of the expression itself.
#[derive(Debug, Clone)]
pub enum Val {
    Jdwp(JValue, Option<String>),
    Text(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CmpOp {
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
}

#[derive(Debug, Clone)]
pub enum Expr {
    Lit(Val),
    Name(String),
    This,
    Field { obj: Box<Expr>, name: String, src: String },
    Index { obj: Box<Expr>, index: Box<Expr>, src: String },
    Not(Box<Expr>),
    Neg(Box<Expr>),
    And(Box<Expr>, Box<Expr>),
    Or(Box<Expr>, Box<Expr>),
    Cmp(CmpOp, Box<Expr>, Box<Expr>),
}

pub fn jv(v: JValue, declared: Option<&str>) -> Val {
    Val::Jdwp(v, declared.map(str::to_owned))
}

pub fn int_val(n: i32) -> Val {
    jv(JValue::Int(n), Some("int"))
}

pub fn bool_val(b: bool) -> Val {
    jv(JValue::Bool(b), Some("boolean"))
}

#[derive(Debug, Clone, PartialEq)]
enum Kind {
    Id,
    Num,
    Str,
    Char,
    Op,
}

#[derive(Debug, Clone)]
struct Token {
    kind: Kind,
    v: String,
    at: usize,
    end: usize,
}

fn is_id_start(c: char) -> bool {
    c.is_alphabetic() || c == '_' || c == '$'
}

fn is_id_part(c: char) -> bool {
    is_id_start(c) || c.is_numeric()
}

fn escape(c: char) -> Option<char> {
    Some(match c {
        'n' => '\n',
        't' => '\t',
        'r' => '\r',
        'b' => '\u{8}',
        'f' => '\u{c}',
        '0' => '\0',
        '"' => '"',
        '\'' => '\'',
        '\\' => '\\',
        _ => return None,
    })
}

/// The tokens, with positions in characters. None when the text has a character that the
/// language has not.
fn tokenize(src: &[char]) -> Option<Vec<Token>> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < src.len() {
        let c = src[i];
        if c.is_whitespace() {
            i += 1;
            continue;
        }
        if is_id_start(c) {
            let mut j = i + 1;
            while j < src.len() && is_id_part(src[j]) {
                j += 1;
            }
            out.push(Token { kind: Kind::Id, v: src[i..j].iter().collect(), at: i, end: j });
            i = j;
            continue;
        }
        if c.is_ascii_digit() || (c == '.' && src.get(i + 1).is_some_and(char::is_ascii_digit)) {
            let mut j = i;
            while j < src.len() && src[j].is_ascii_digit() {
                j += 1;
            }
            if src.get(j) == Some(&'.') {
                j += 1;
                while j < src.len() && src[j].is_ascii_digit() {
                    j += 1;
                }
            }
            if matches!(src.get(j), Some('e' | 'E')) {
                let mut k = j + 1;
                if matches!(src.get(k), Some('+' | '-')) {
                    k += 1;
                }
                if src.get(k).is_some_and(char::is_ascii_digit) {
                    while k < src.len() && src[k].is_ascii_digit() {
                        k += 1;
                    }
                    j = k;
                }
            }
            if matches!(src.get(j), Some('l' | 'L' | 'f' | 'F' | 'd' | 'D')) {
                j += 1;
            }
            out.push(Token { kind: Kind::Num, v: src[i..j].iter().collect(), at: i, end: j });
            i = j;
            continue;
        }
        if c == '"' || c == '\'' {
            let mut j = i + 1;
            let mut text = String::new();
            while j < src.len() && src[j] != c {
                if src[j] == '\\' {
                    let e = src.get(j + 1).copied().unwrap_or(' ');
                    if e == 'u' {
                        let hex: String = src.get(j + 2..j + 6).map(|s| s.iter().collect()).unwrap_or_default();
                        if hex.len() == 4 && hex.chars().all(|h| h.is_ascii_hexdigit()) {
                            text.push(char::from_u32(u32::from_str_radix(&hex, 16).ok()?).unwrap_or('\u{fffd}'));
                            j += 6;
                            continue;
                        }
                    }
                    text.push(escape(e)?);
                    j += 2;
                    continue;
                }
                text.push(src[j]);
                j += 1;
            }
            if j >= src.len() {
                return None;
            }
            if c == '\'' && text.chars().count() != 1 {
                return None;
            }
            out.push(Token { kind: if c == '"' { Kind::Str } else { Kind::Char }, v: text, at: i, end: j + 1 });
            i = j + 1;
            continue;
        }
        let two: String = src[i..(i + 2).min(src.len())].iter().collect();
        if matches!(two.as_str(), "==" | "!=" | "<=" | ">=" | "&&" | "||") {
            out.push(Token { kind: Kind::Op, v: two, at: i, end: i + 2 });
            i += 2;
            continue;
        }
        if "<>!()[].-".contains(c) {
            out.push(Token { kind: Kind::Op, v: c.to_string(), at: i, end: i + 1 });
            i += 1;
            continue;
        }
        return None;
    }
    Some(out)
}

fn number_literal(text: &str) -> Option<Val> {
    let last = text.chars().last()?.to_ascii_lowercase();
    let body = &text[..text.len() - 1];
    if last == 'l' && !text.contains(['.', 'e', 'E']) {
        return Some(jv(JValue::Long(body.parse().ok()?), Some("long")));
    }
    if last == 'f' {
        return Some(jv(JValue::Float(body.parse::<f32>().ok()?), Some("float")));
    }
    if last == 'd' {
        return Some(jv(JValue::Double(body.parse().ok()?), Some("double")));
    }
    if text.contains(['.', 'e', 'E']) {
        return Some(jv(JValue::Double(text.parse().ok()?), Some("double")));
    }
    let big: i128 = text.parse().ok()?;
    if big <= i128::from(i32::MAX) {
        return Some(int_val(big as i32));
    }
    Some(jv(JValue::Long(i64::try_from(big).ok()?), Some("long")))
}

struct Parser<'a> {
    tokens: Vec<Token>,
    p: usize,
    src: &'a [char],
}

type P<T> = Result<T, ()>;

impl Parser<'_> {
    fn is_op(&self, v: &str) -> bool {
        self.tokens.get(self.p).is_some_and(|t| t.kind == Kind::Op && t.v == v)
    }

    fn eat(&mut self, v: &str) -> bool {
        if self.is_op(v) {
            self.p += 1;
            true
        } else {
            false
        }
    }

    fn or(&mut self) -> P<Expr> {
        let mut a = self.and()?;
        while self.eat("||") {
            a = Expr::Or(Box::new(a), Box::new(self.and()?));
        }
        Ok(a)
    }

    fn and(&mut self) -> P<Expr> {
        let mut a = self.equality()?;
        while self.eat("&&") {
            a = Expr::And(Box::new(a), Box::new(self.equality()?));
        }
        Ok(a)
    }

    fn equality(&mut self) -> P<Expr> {
        let mut a = self.relational()?;
        loop {
            let op = match self.tokens.get(self.p) {
                Some(t) if t.kind == Kind::Op && t.v == "==" => CmpOp::Eq,
                Some(t) if t.kind == Kind::Op && t.v == "!=" => CmpOp::Ne,
                _ => return Ok(a),
            };
            self.p += 1;
            a = Expr::Cmp(op, Box::new(a), Box::new(self.relational()?));
        }
    }

    fn relational(&mut self) -> P<Expr> {
        let mut a = self.unary()?;
        loop {
            let op = match self.tokens.get(self.p) {
                Some(t) if t.kind == Kind::Op => match t.v.as_str() {
                    "<" => CmpOp::Lt,
                    "<=" => CmpOp::Le,
                    ">" => CmpOp::Gt,
                    ">=" => CmpOp::Ge,
                    _ => return Ok(a),
                },
                _ => return Ok(a),
            };
            self.p += 1;
            a = Expr::Cmp(op, Box::new(a), Box::new(self.unary()?));
        }
    }

    fn unary(&mut self) -> P<Expr> {
        if self.eat("!") {
            return Ok(Expr::Not(Box::new(self.unary()?)));
        }
        if self.eat("-") {
            return Ok(Expr::Neg(Box::new(self.unary()?)));
        }
        self.postfix()
    }

    fn text(&self, a: usize, b: usize) -> String {
        self.src[a..b.min(self.src.len())].iter().collect()
    }

    fn postfix(&mut self) -> P<Expr> {
        let start = self.tokens.get(self.p).map_or(0, |t| t.at);
        let mut e = self.primary()?;
        loop {
            if self.eat(".") {
                let t = self.tokens.get(self.p).cloned().ok_or(())?;
                if t.kind != Kind::Id || is_java_word(&t.v) {
                    return Err(());
                }
                self.p += 1;
                e = Expr::Field { obj: Box::new(e), name: t.v.clone(), src: self.text(start, t.end) };
            } else if self.eat("[") {
                let index = self.or()?;
                let close_end = self.tokens.get(self.p).map_or(self.src.len(), |t| t.end);
                if !self.eat("]") {
                    return Err(());
                }
                e = Expr::Index { obj: Box::new(e), index: Box::new(index), src: self.text(start, close_end) };
            } else {
                return Ok(e);
            }
        }
    }

    fn primary(&mut self) -> P<Expr> {
        let t = self.tokens.get(self.p).cloned().ok_or(())?;
        self.p += 1;
        match t.kind {
            Kind::Num => Ok(Expr::Lit(number_literal(&t.v).ok_or(())?)),
            Kind::Str => Ok(Expr::Lit(Val::Text(t.v))),
            Kind::Char => Ok(Expr::Lit(jv(JValue::Char(t.v.chars().next().map_or(0, |c| c as u32 as u16)), Some("char")))),
            Kind::Id => match t.v.as_str() {
                "true" => Ok(Expr::Lit(bool_val(true))),
                "false" => Ok(Expr::Lit(bool_val(false))),
                "null" => Ok(Expr::Lit(jv(JValue::null(), None))),
                "this" => Ok(Expr::This),
                w if is_java_word(w) => Err(()),
                w => Ok(Expr::Name(w.to_owned())),
            },
            Kind::Op => {
                if t.v == "(" {
                    let e = self.or()?;
                    if !self.eat(")") {
                        return Err(());
                    }
                    return Ok(e);
                }
                Err(())
            }
        }
    }
}

/// Parse the small Java language of Moss. None when the text is not in this language.
pub fn parse_expression(src: &str) -> Option<Expr> {
    let chars: Vec<char> = src.chars().collect();
    if chars.len() > 1_000 {
        return None;
    }
    let tokens = tokenize(&chars)?;
    if tokens.is_empty() {
        return None;
    }
    let mut p = Parser { tokens, p: 0, src: &chars };
    let e = p.or().ok()?;
    (p.p == p.tokens.len()).then_some(e)
}

#[derive(Debug, Clone)]
pub enum LogPart {
    Text(String),
    Expr(Expr, String),
}

/// Cut a log message into text and `{expression}` parts. None when a part does not parse.
pub fn parse_log_message(message: &str) -> Option<Vec<LogPart>> {
    let mut parts = Vec::new();
    let mut rest = message;
    while !rest.is_empty() {
        let Some(open) = rest.find('{') else {
            parts.push(LogPart::Text(rest.to_owned()));
            break;
        };
        let Some(close) = rest[open + 1..].find('}').map(|c| c + open + 1) else {
            parts.push(LogPart::Text(rest.to_owned()));
            break;
        };
        if open > 0 {
            parts.push(LogPart::Text(rest[..open].to_owned()));
        }
        let src = rest[open + 1..close].trim().to_owned();
        let expr = parse_expression(&src)?;
        parts.push(LogPart::Expr(expr, src));
        rest = &rest[close + 1..];
    }
    Some(parts)
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Num {
    Int(i128),
    Float(f64),
}

/// The number of a value: numbers and characters, or None.
pub fn numeric(v: &Val) -> Option<Num> {
    let Val::Jdwp(v, _) = v else { return None };
    Some(match v {
        JValue::Byte(n) => Num::Int(i128::from(*n)),
        JValue::Short(n) => Num::Int(i128::from(*n)),
        JValue::Char(n) => Num::Int(i128::from(*n)),
        JValue::Int(n) => Num::Int(i128::from(*n)),
        JValue::Long(n) => Num::Int(i128::from(*n)),
        JValue::Float(n) => Num::Float(f64::from(*n)),
        JValue::Double(n) => Num::Float(*n),
        _ => return None,
    })
}

pub fn compare_numbers(op: CmpOp, a: Num, b: Num) -> bool {
    use std::cmp::Ordering;
    let ord: Option<Ordering> = match (a, b) {
        (Num::Int(x), Num::Int(y)) => Some(x.cmp(&y)),
        (Num::Int(x), Num::Float(y)) => (x as f64).partial_cmp(&y),
        (Num::Float(x), Num::Int(y)) => x.partial_cmp(&(y as f64)),
        (Num::Float(x), Num::Float(y)) => x.partial_cmp(&y),
    };
    match (op, ord) {
        (CmpOp::Ne, None) => true,
        (_, None) => false,
        (CmpOp::Eq, Some(o)) => o == Ordering::Equal,
        (CmpOp::Ne, Some(o)) => o != Ordering::Equal,
        (CmpOp::Lt, Some(o)) => o == Ordering::Less,
        (CmpOp::Le, Some(o)) => o != Ordering::Greater,
        (CmpOp::Gt, Some(o)) => o == Ordering::Greater,
        (CmpOp::Ge, Some(o)) => o != Ordering::Less,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lit(e: &Expr) -> &Val {
        match e {
            Expr::Lit(v) => v,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn parses_the_language() {
        let e = parse_expression("order.items[0].price >= 10 && !done || name == \"A-17\"").unwrap();
        assert!(matches!(e, Expr::Or(..)));
        let Expr::Or(a, _) = e else { panic!() };
        let Expr::And(l, r) = *a else { panic!() };
        let Expr::Cmp(CmpOp::Ge, field, _) = *l else { panic!() };
        let Expr::Field { src, name, .. } = *field else { panic!() };
        assert_eq!((src.as_str(), name.as_str()), ("order.items[0].price", "price"));
        assert!(matches!(*r, Expr::Not(_)));
        assert!(matches!(parse_expression("this.x").unwrap(), Expr::Field { .. }));
        assert!(matches!(parse_expression("(a < 3)").unwrap(), Expr::Cmp(CmpOp::Lt, ..)));
    }

    #[test]
    fn refuses_what_is_not_in_it() {
        for bad in ["", "foo(1)", "a = 1", "a + b", "new Foo()", "a.class", "\"open", "'ab'", "1 +", "a[1", "x ? y : z", "a.b(", "0x10", "int"] {
            assert!(parse_expression(bad).is_none(), "{bad}");
        }
        assert!(parse_expression(&"a".repeat(2000)).is_none());
    }

    #[test]
    fn literals() {
        assert!(matches!(lit(&parse_expression("42").unwrap()), Val::Jdwp(JValue::Int(42), _)));
        assert!(matches!(lit(&parse_expression("3000000000").unwrap()), Val::Jdwp(JValue::Long(3_000_000_000), _)));
        assert!(matches!(lit(&parse_expression("7L").unwrap()), Val::Jdwp(JValue::Long(7), _)));
        assert!(matches!(lit(&parse_expression("1.5").unwrap()), Val::Jdwp(JValue::Double(f), _) if *f == 1.5));
        assert!(matches!(lit(&parse_expression("1.5f").unwrap()), Val::Jdwp(JValue::Float(_), _)));
        assert!(matches!(lit(&parse_expression("2e3").unwrap()), Val::Jdwp(JValue::Double(f), _) if *f == 2000.0));
        assert!(matches!(lit(&parse_expression("'x'").unwrap()), Val::Jdwp(JValue::Char(120), _)));
        assert!(matches!(lit(&parse_expression("\"a\\n\\u0041\"").unwrap()), Val::Text(s) if s == "a\nA"));
        assert!(matches!(lit(&parse_expression("null").unwrap()), Val::Jdwp(JValue::Object { id: 0, .. }, _)));
        assert!(matches!(lit(&parse_expression("true").unwrap()), Val::Jdwp(JValue::Bool(true), _)));
    }

    #[test]
    fn log_parts() {
        let p = parse_log_message("total {a + 1}").is_none();
        assert!(p);
        let p = parse_log_message("n={n} and {order.id}!").unwrap();
        assert_eq!(p.len(), 5);
        assert!(matches!(&p[1], LogPart::Expr(_, s) if s == "n"));
        assert!(matches!(&p[4], LogPart::Text(t) if t == "!"));
        assert_eq!(parse_log_message("no braces").unwrap().len(), 1);
    }

    #[test]
    fn number_comparison() {
        assert!(compare_numbers(CmpOp::Lt, Num::Int(1), Num::Float(1.5)));
        assert!(compare_numbers(CmpOp::Eq, Num::Int(2), Num::Float(2.0)));
        assert!(!compare_numbers(CmpOp::Eq, Num::Float(f64::NAN), Num::Float(f64::NAN)));
        assert!(compare_numbers(CmpOp::Ne, Num::Float(f64::NAN), Num::Int(1)));
        assert!(compare_numbers(CmpOp::Ge, Num::Int(i128::from(i64::MAX)), Num::Int(5)));
        assert_eq!(numeric(&int_val(3)), Some(Num::Int(3)));
        assert_eq!(numeric(&bool_val(true)), None);
    }
}
