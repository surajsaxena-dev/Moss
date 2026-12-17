//! Small helpers of the plan: number formats and the parts of a project (`plan/util.ts` of Rumi).

use crate::gauge::types::{Engine, Part, PartKind};

/// `Math.round` of JavaScript: halves go up.
pub fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

/// JavaScript's `Number(x.toPrecision(digits))`: the number with `digits` significant digits.
pub fn to_precision(x: f64, digits: u32) -> f64 {
    if !x.is_finite() || x == 0.0 {
        return x;
    }
    let magnitude = x.abs().log10().floor() as i32;
    let scale = 10f64.powi(digits as i32 - 1 - magnitude);
    js_round(x * scale) / scale
}

/// A number as JavaScript's `String(n)` writes a whole number or a short decimal.
pub fn num_text(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e15 {
        format!("{}", n as i64)
    } else {
        let s = format!("{n}");
        s
    }
}

/// "200,000".
pub fn format_users(n: f64) -> String {
    if !n.is_finite() {
        return "0".into();
    }
    let whole = js_round(n);
    let sign = if whole < 0.0 { "-" } else { "" };
    let digits = format!("{}", whole.abs() as u64);
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    format!("{sign}{out}")
}

/// "2.1 M", "490 M", "12,000".
pub fn format_rows(n: f64) -> String {
    if !n.is_finite() || n <= 0.0 {
        return "0".into();
    }
    if n < 1e6 {
        return format_users(n);
    }
    if n < 1e9 {
        return format!("{} M", num_text(to_precision(n / 1e6, 2)));
    }
    format!("{} B", num_text(to_precision(n / 1e9, 2)))
}

/// A rate for a text: "1,330", "107", "6.7".
pub fn format_rate(n: f64) -> String {
    if !n.is_finite() || n <= 0.0 {
        return "0".into();
    }
    if n >= 100.0 {
        return format_users(to_precision(n, 3));
    }
    if n >= 10.0 {
        return num_text(js_round(n));
    }
    num_text(to_precision(n, 2))
}

/// Round down to two significant digits: 20,619 gives 20,000.
pub fn round_down2(n: f64) -> f64 {
    if !n.is_finite() || n <= 0.0 {
        return 0.0;
    }
    if n < 100.0 {
        return n.floor();
    }
    let step = 10f64.powi(n.log10().floor() as i32 - 1);
    (n / step).floor() * step
}

/// Round up to a multiple of a step: 173 gives 192 for a step of 64.
pub fn round_up_to(value: f64, step: f64) -> f64 {
    (value / step - 1e-9).ceil() * step
}

/// The smallest whole number at or above a value, with no error from floating point.
pub fn ceil_safe(value: f64) -> f64 {
    (value - 1e-9).ceil()
}

pub fn round1(value: f64) -> f64 {
    js_round(value * 10.0) / 10.0
}

pub fn round2(value: f64) -> f64 {
    js_round(value * 100.0) / 100.0
}

/// Parts that run on servers: they get replicas.
pub fn is_server_kind(kind: PartKind) -> bool {
    matches!(kind, PartKind::Api | PartKind::Worker)
}

/// True when a path is in the folder of a part ("" is the root).
pub fn in_dir(path: &str, dir: &str) -> bool {
    if dir.is_empty() || dir == "." {
        return true;
    }
    let folder = if dir.ends_with('/') { dir.to_owned() } else { format!("{dir}/") };
    path == dir || path.starts_with(&folder)
}

/// The part that owns a file: the part with the longest folder that holds it.
pub fn owner_of<'a>(path: &str, parts: &'a [Part]) -> Option<&'a Part> {
    let mut best: Option<&Part> = None;
    for part in parts {
        if !in_dir(path, &part.dir) {
            continue;
        }
        if best.is_none_or(|b| part.dir.len() > b.dir.len()) {
            best = Some(part);
        }
    }
    best
}

/// A short name of a part for a text: "API", "worker", "web app".
pub fn label_of(part: &Part) -> String {
    let name = part.name.trim();
    if !name.is_empty() && name.to_lowercase() != part.id.to_lowercase() {
        return name.to_owned();
    }
    match part.kind {
        PartKind::Api => "API".into(),
        PartKind::Web => "web app".into(),
        other => serde_json::to_value(other).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default(),
    }
}

/// The name of an engine for a text.
pub fn engine_name(engine: Engine) -> &'static str {
    match engine {
        Engine::Postgres => "Postgres",
        Engine::Mysql => "MySQL",
        Engine::Sqlite => "SQLite",
        Engine::Mongodb => "MongoDB",
        Engine::Redis => "Redis",
        Engine::Dynamodb => "DynamoDB",
        Engine::Elasticsearch => "Elasticsearch",
        Engine::Kafka => "Kafka",
        Engine::Rabbitmq => "RabbitMQ",
        Engine::Other => "the data store",
    }
}

/// SQL engines with a server: they get a managed database.
pub fn is_sql_server(engine: Engine) -> bool {
    matches!(engine, Engine::Postgres | Engine::Mysql)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats() {
        assert_eq!(format_users(200_000.0), "200,000");
        assert_eq!(format_users(999.0), "999");
        assert_eq!(format_users(-1234.4), "-1,234");
        assert_eq!(format_rows(2_134_000.0), "2.1 M");
        assert_eq!(format_rows(490_400_000.0), "490 M");
        assert_eq!(format_rows(12_000.0), "12,000");
        assert_eq!(format_rate(1333.3), "1,330");
        assert_eq!(format_rate(107.4), "107");
        assert_eq!(format_rate(6.66), "6.7");
        assert_eq!(format_rate(12.4), "12");
        assert_eq!(round_down2(20_619.0), 20_000.0);
        assert_eq!(round_up_to(173.0, 64.0), 192.0);
        assert_eq!(ceil_safe(3.0000000000001), 3.0);
        assert_eq!(js_round(2.5), 3.0);
        assert_eq!(js_round(-2.5), -2.0);
    }
}
