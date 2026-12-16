//! The calls that read the history of a repo: log, show, file versions, a file
//! in a commit, and the activity of the folders. They need no consent and
//! change nothing. A secret file is a file like another one for them: Moss
//! reads such files as any editor does.

use crate::rules::{check_path, is_hash, is_safe_rev};
use crate::runner::RunOpts;
use crate::{Git, av};
use enigma_core::time::iso;
use enigma_core::{Ctx, EngineError, Registry, Result};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

const SEP: &str = "\u{1f}";

fn clip(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

fn check_len(what: &str, text: &str, max: usize) -> Result<()> {
    if text.chars().count() > max {
        return Err(EngineError::invalid(format!("{what} has at most {max} characters.")));
    }
    Ok(())
}

/// The pathspec of a path: "." for the whole folder, else "./path" (literal, relative to the folder).
fn pathspec(path: Option<&str>) -> Result<String> {
    match path {
        None | Some("") => Ok(".".to_owned()),
        Some(p) => Ok(format!("./{}", check_path(p)?)),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct LogArgs {
    repo_id: String,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    limit: Option<u32>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ShowArgs {
    repo_id: String,
    rev: String,
    #[serde(default)]
    path: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct VersionsArgs {
    repo_id: String,
    path: String,
    #[serde(default)]
    limit: Option<u32>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct FileAtArgs {
    repo_id: String,
    rev: String,
    path: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ActivityArgs {
    repo_id: String,
    #[serde(default)]
    weeks: Option<u32>,
    #[serde(default)]
    end: Option<String>,
}

const WEEK_MS: i64 = 7 * 24 * 3600 * 1000;

/// The milliseconds since 1970 of an ISO 8601 time with an offset ("2026-11-18T11:06:40.123Z").
pub fn parse_iso_ms(text: &str) -> Option<i64> {
    let b = text.as_bytes();
    if b.len() < 20 || !text.is_ascii() {
        return None;
    }
    let num = |from: usize, to: usize| -> Option<i64> { text.get(from..to)?.parse().ok() };
    if b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b't') || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let (y, m, d, hh, mm, ss) = (num(0, 4)?, num(5, 7)?, num(8, 10)?, num(11, 13)?, num(14, 16)?, num(17, 19)?);
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) || hh > 23 || mm > 59 || ss > 60 {
        return None;
    }
    let mut i = 19;
    let mut ms = 0i64;
    if b[i] == b'.' {
        let start = i + 1;
        i = start;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        let digits = &text[start..i];
        if digits.is_empty() {
            return None;
        }
        let three: String = format!("{digits:0<3}").chars().take(3).collect();
        ms = three.parse().ok()?;
    }
    let offset_min = match text.get(i..)? {
        "Z" | "z" => 0,
        rest if rest.len() == 6 && (rest.starts_with('+') || rest.starts_with('-')) && rest.as_bytes()[3] == b':' => {
            let h: i64 = rest.get(1..3)?.parse().ok()?;
            let m: i64 = rest.get(4..6)?.parse().ok()?;
            let total = h * 60 + m;
            if rest.starts_with('-') { -total } else { total }
        }
        _ => return None,
    };
    // Days since 1970 of a civil date (Howard Hinnant's algorithm).
    let (yy, mp) = if m <= 2 { (y - 1, m + 9) } else { (y, m - 3) };
    let era = yy.div_euclid(400);
    let yoe = yy - era * 400;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(((days * 24 + hh) * 60 + mm - offset_min) * 60_000 + ss * 1000 + ms)
}

fn iso_of_ms(ms: i64) -> String {
    iso(UNIX_EPOCH + Duration::from_millis(ms.max(0) as u64))
}

pub fn register(r: &mut Registry, git: &Arc<Git>) {
    let g = git.clone();
    r.add("git.log", move |_ctx: Ctx, a: LogArgs| {
        let g = g.clone();
        async move {
            let repo = g.repo(&a.repo_id)?;
            if let Some(p) = &a.path {
                check_len("A path", p, 300)?;
            }
            let limit = a.limit.unwrap_or(20);
            if !(1..=50).contains(&limit) {
                return Err(EngineError::invalid("A limit is a number from 1 to 50."));
            }
            let spec = pathspec(a.path.as_deref())?;
            let args = av![
                "log",
                "--no-color",
                "--no-ext-diff",
                "--no-textconv",
                "--format=%H%x1f%an%x1f%aI%x1f%s",
                "-n",
                limit.to_string(),
                "--",
                spec
            ];
            let r = g.run(&repo.root, &args, RunOpts::default().timeout_secs(20)).await?;
            if !r.ok() {
                return Err(EngineError::unavailable("The folder has no git history."));
            }
            let commits: Vec<Value> = r
                .out()
                .split('\n')
                .filter(|l| !l.is_empty())
                .map(|line| {
                    let f: Vec<&str> = line.split(SEP).collect();
                    let get = |i: usize| f.get(i).copied().unwrap_or("");
                    json!({ "hash": get(0), "author": clip(get(1), 120), "date": get(2), "subject": clip(get(3), 300) })
                })
                .collect();
            Ok(json!({ "commits": commits }))
        }
    });

    let g = git.clone();
    r.add("git.show", move |_ctx: Ctx, a: ShowArgs| {
        let g = g.clone();
        async move {
            let repo = g.repo(&a.repo_id)?;
            if a.rev.is_empty() || a.rev.len() > 64 {
                return Err(EngineError::invalid("A revision has 1 to 64 characters."));
            }
            if let Some(p) = &a.path {
                check_len("A path", p, 300)?;
            }
            if !is_safe_rev(&a.rev) {
                return Err(EngineError::invalid("Give a commit hash, HEAD or HEAD~n."));
            }
            let spec = pathspec(a.path.as_deref())?;
            let r = g
                .run(
                    &repo.root,
                    &av![
                        "show",
                        "--no-color",
                        "--no-ext-diff",
                        "--no-textconv",
                        "--numstat",
                        "--format=%H%x1f%an%x1f%aI%x1f%B%x1f",
                        "--end-of-options",
                        &a.rev,
                        "--",
                        &spec
                    ],
                    RunOpts::default().timeout_secs(20),
                )
                .await?;
            if !r.ok() {
                return Err(EngineError::not_found("The commit does not exist."));
            }
            // The letter of each file ("A", "M", "D") comes from a second read of the same commit.
            let mut letters = std::collections::HashMap::new();
            let ns = g
                .run(
                    &repo.root,
                    &av!["show", "--no-color", "--no-ext-diff", "--no-textconv", "--name-status", "--no-renames", "--format=", "--end-of-options", &a.rev, "--", &spec],
                    RunOpts::default().timeout_secs(20),
                )
                .await?;
            if ns.ok() {
                for line in ns.out().split('\n') {
                    let mut it = line.split('\t');
                    let letter = it.next().unwrap_or("");
                    let path: Vec<&str> = it.collect();
                    if !letter.is_empty() && !path.is_empty() {
                        letters.insert(path.join("\t"), clip(letter, 1));
                    }
                }
            }
            let text = r.out();
            let mut parts = text.splitn(5, SEP);
            let (hash, author, date, message, rest) = (
                parts.next().unwrap_or(""),
                parts.next().unwrap_or(""),
                parts.next().unwrap_or(""),
                parts.next().unwrap_or(""),
                parts.next().unwrap_or(""),
            );
            let files: Vec<Value> = rest
                .split('\n')
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .filter_map(|l| {
                    let mut it = l.split('\t');
                    let add = it.next().unwrap_or("-");
                    let del = it.next().unwrap_or("-");
                    let path = it.collect::<Vec<_>>().join("\t");
                    if path.is_empty() {
                        return None;
                    }
                    let num = |s: &str| if s == "-" { Value::Null } else { s.parse::<u64>().map_or(Value::Null, |n| json!(n)) };
                    let mut file = json!({ "path": path, "added": num(add), "deleted": num(del) });
                    if let Some(status) = letters.get(&path) {
                        file["status"] = json!(status);
                    }
                    Some(file)
                })
                .take(200)
                .collect();
            Ok(json!({
                "hash": hash.trim(),
                "author": author,
                "date": date,
                "message": clip(message.trim(), 4000),
                "files": files,
                "hidden": 0,
            }))
        }
    });

    let g = git.clone();
    r.add("git.file.versions", move |_ctx: Ctx, a: VersionsArgs| {
        let g = g.clone();
        async move {
            let repo = g.repo(&a.repo_id)?;
            if a.path.is_empty() || a.path.chars().count() > 300 {
                return Err(EngineError::invalid("A path has 1 to 300 characters."));
            }
            let limit = a.limit.unwrap_or(100);
            if !(1..=200).contains(&limit) {
                return Err(EngineError::invalid("A limit is a number from 1 to 200."));
            }
            let spec = pathspec(Some(&a.path))?;
            let layout = g.require_layout(&repo.root).await?;
            let mut args = av![
                "log",
                "--follow",
                "--no-color",
                "--no-ext-diff",
                "--no-textconv",
                "--format=%x1e%H%x1f%an%x1f%aI%x1f%s",
                "--name-only",
                "-n",
                limit.to_string()
            ];
            // In a part of a larger repo, the paths of git are relative to the folder.
            if !layout.prefix.is_empty() {
                args.push("--relative".into());
            }
            args.extend(av!["--", spec]);
            let r = g.run(&repo.root, &args, RunOpts::default().timeout_secs(20)).await?;
            if !r.ok() {
                return Err(EngineError::unavailable("The folder has no git history."));
            }
            let versions: Vec<Value> = r
                .out()
                .split('\u{1e}')
                .map(str::trim)
                .filter(|rec| !rec.is_empty())
                .filter_map(|rec| {
                    let mut lines = rec.split('\n').filter(|l| !l.trim().is_empty());
                    let head = lines.next().unwrap_or("");
                    let names: Vec<&str> = lines.collect();
                    let f: Vec<&str> = head.split(SEP).collect();
                    let get = |i: usize| f.get(i).copied().unwrap_or("");
                    if !is_hash(get(0)) {
                        return None;
                    }
                    let path = names.last().map_or(a.path.as_str(), |p| p.trim());
                    Some(json!({
                        "hash": get(0),
                        "author": clip(get(1), 120),
                        "date": get(2),
                        "subject": clip(get(3), 300),
                        "path": path,
                    }))
                })
                .collect();
            Ok(json!({ "versions": versions }))
        }
    });

    let g = git.clone();
    r.add("git.file.at", move |_ctx: Ctx, a: FileAtArgs| {
        let g = g.clone();
        async move {
            let repo = g.repo(&a.repo_id)?;
            if a.rev.is_empty() || a.rev.len() > 64 || a.path.is_empty() || a.path.chars().count() > 300 {
                return Err(EngineError::invalid("A revision has 1 to 64 characters, and a path 1 to 300."));
            }
            if !is_hash(&a.rev) {
                return Err(EngineError::invalid("Give the hash of a commit."));
            }
            let rel = check_path(&a.path)?;
            // "./" makes the path relative to the folder of the repo.
            let spec = format!("{}:./{rel}", a.rev);
            let sized = g.run(&repo.root, &av!["cat-file", "-s", &spec], RunOpts::default().timeout_secs(20)).await?;
            if !sized.ok() {
                return Err(EngineError::not_found("The file is not in that commit."));
            }
            let size: u64 = sized.out().trim().parse().unwrap_or(u64::MAX);
            if size > 2 * 1024 * 1024 {
                return Ok(json!({ "text": Value::Null, "binary": false, "size": size }));
            }
            let r = g.run(&repo.root, &av!["cat-file", "blob", &spec], RunOpts::default().max(3 * 1024 * 1024).timeout_secs(20)).await?;
            if !r.ok() {
                return Err(EngineError::not_found("The file is not in that commit."));
            }
            if r.stdout.iter().take(8000).any(|b| *b == 0) {
                return Ok(json!({ "text": Value::Null, "binary": true, "size": size }));
            }
            Ok(json!({ "text": r.out(), "binary": false, "size": size }))
        }
    });

    let g = git.clone();
    r.add("git.activity", move |_ctx: Ctx, a: ActivityArgs| {
        let g = g.clone();
        async move {
            let repo = g.repo(&a.repo_id)?;
            let weeks = a.weeks.unwrap_or(12);
            if !(1..=52).contains(&weeks) {
                return Err(EngineError::invalid("The weeks are a number from 1 to 52."));
            }
            let now_ms = std::time::SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64);
            let end_ms = match &a.end {
                Some(e) => parse_iso_ms(e).ok_or_else(|| EngineError::invalid("An end is a time such as 2026-11-18T11:06:40.000Z."))?.min(now_ms),
                None => now_ms,
            };
            let end = iso_of_ms(end_ms);
            let since = iso_of_ms(end_ms - i64::from(weeks) * WEEK_MS);
            let r = g
                .run(
                    &repo.root,
                    &av![
                        "log",
                        "--no-color",
                        "--no-ext-diff",
                        "--no-textconv",
                        "--no-renames",
                        format!("--since={since}"),
                        format!("--until={end}"),
                        "--format=%x1e%aI",
                        "--name-only",
                        "-n",
                        "5000",
                        "--",
                        "."
                    ],
                    RunOpts::default().max(16 * 1024 * 1024).truncated().timeout_secs(20),
                )
                .await?;
            // A folder with no git history has no bars.
            if !r.ok() {
                return Ok(json!({ "weeks": weeks, "end": end, "folders": [] }));
            }
            let mut counts: std::collections::BTreeMap<String, Vec<u32>> = std::collections::BTreeMap::new();
            let text = r.out();
            for chunk in text.split('\u{1e}') {
                let mut lines = chunk.split('\n').filter(|l| !l.is_empty());
                let Some(date) = lines.next().and_then(parse_iso_ms) else { continue };
                let back = (end_ms - date).div_euclid(WEEK_MS);
                if back < 0 || back >= i64::from(weeks) {
                    continue;
                }
                let mut tops = std::collections::BTreeSet::new();
                for path in lines {
                    // A file at the root has no folder.
                    match path.find('/') {
                        Some(slash) if slash > 0 => {
                            tops.insert(path[..slash].to_owned());
                        }
                        _ => {}
                    }
                }
                for top in tops {
                    let row = counts.entry(top).or_insert_with(|| vec![0; weeks as usize]);
                    row[(i64::from(weeks) - 1 - back) as usize] += 1;
                }
            }
            let folders: Vec<Value> = counts.into_iter().take(64).map(|(name, c)| json!({ "name": name, "counts": c })).collect();
            Ok(json!({ "weeks": weeks, "end": end, "folders": folders }))
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_times() {
        assert_eq!(parse_iso_ms("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(parse_iso_ms("2026-11-18T11:06:40.123Z"), Some(1_795_000_000_123));
        assert_eq!(parse_iso_ms("2000-02-29T00:00:00Z"), Some(951_782_400_000));
        assert_eq!(parse_iso_ms("2026-11-18T12:06:40+01:00"), Some(1_795_000_000_000));
        assert_eq!(parse_iso_ms("not a time"), None);
        assert_eq!(parse_iso_ms("2026-13-18T11:06:40Z"), None);
        assert_eq!(iso_of_ms(1_795_000_000_123), "2026-11-18T11:06:40.123Z");
    }
}
