//! The CPU profile of a Python program, from the sampler of Moss (`assets/python_sampler.py`).
//!
//! - The sampler runs the program and counts the stacks of its threads. It writes the counts as
//!   JSON when the program ends.
//! - The time of a stack is its count times the interval of the samples (ms). The sampler reads
//!   all threads at each interval, so the time of two busy threads is two times the time of the
//!   run.

use super::tree::{ProfileFrame, ProfileStack, StacksMeta, from_stacks};
use super::{Profile, read_capped};
use enigma_core::{EngineError, Result};
use serde_json::Value;
use std::path::Path;

fn is_module_name(m: &str) -> bool {
    !m.is_empty()
        && m.split('.').all(|p| {
            let mut c = p.chars();
            c.next().is_some_and(|f| f.is_alphabetic() || f == '_') && c.all(|x| x.is_alphanumeric() || x == '_')
        })
}

/// The arguments for `python` that run a program (a file or a module) under the sampler, which
/// writes the profile to `out`.
pub fn profile_argv(sampler: &Path, out: &Path, file: Option<&str>, module: Option<&str>, args: &[String]) -> Result<Vec<String>> {
    let file = file.filter(|f| !f.is_empty());
    let module = module.filter(|m| !m.is_empty());
    if file.is_some() == module.is_some() {
        return Err(EngineError::invalid("A Python profile needs one program: a file or a module."));
    }
    if let Some(m) = module
        && !is_module_name(m) {
            return Err(EngineError::invalid("This is not the name of a Python module."));
        }
    let mut argv = vec![
        "-u".to_owned(),
        sampler.to_string_lossy().into_owned(),
        "--out".to_owned(),
        out.to_string_lossy().into_owned(),
        "--".to_owned(),
    ];
    match (file, module) {
        (_, Some(m)) => {
            argv.push("-m".to_owned());
            argv.push(m.to_owned());
        }
        (Some(f), None) => argv.push(f.to_owned()),
        _ => {}
    }
    argv.extend(args.iter().cloned());
    Ok(argv)
}

/// Read the profile that the sampler wrote to `out`.
pub fn read_python_profile(out: &Path) -> Result<Profile> {
    let text = read_capped(out, "The program wrote no profile.")?;
    let data: Value = serde_json::from_str(&text).map_err(|_| EngineError::invalid("The profile is not valid JSON."))?;
    parse_python_profile(&data)
}

fn frame_of(v: &Value) -> ProfileFrame {
    ProfileFrame {
        name: v.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()).unwrap_or("(unknown)").to_owned(),
        file: v.get("file").and_then(Value::as_str).filter(|f| Path::new(f).is_absolute()).map(str::to_owned),
        line: v.get("line").and_then(Value::as_f64).filter(|l| *l > 0.0).map_or(0, |l| l.floor() as u32),
    }
}

/// Make a profile from the JSON of the sampler.
pub fn parse_python_profile(data: &Value) -> Result<Profile> {
    let list = data
        .get("stacks")
        .and_then(Value::as_array)
        .ok_or_else(|| EngineError::invalid("The profile has no stacks."))?;
    let interval = data.get("interval_ms").and_then(Value::as_f64).filter(|i| i.is_finite() && *i > 0.0).unwrap_or(1.0);
    let mut stacks = Vec::new();
    let mut samples = 0.0;
    for s in list {
        let count = s.get("count").and_then(Value::as_f64).filter(|c| c.is_finite()).unwrap_or(0.0);
        let Some(frames) = s.get("frames").and_then(Value::as_array) else { continue };
        if count <= 0.0 {
            continue;
        }
        samples += count;
        stacks.push(ProfileStack { frames: frames.iter().map(frame_of).collect(), weight: count * interval });
    }
    let duration_ms = data.get("duration_ms").and_then(Value::as_f64).filter(|d| d.is_finite() && *d >= 0.0);
    Ok(from_stacks(&stacks, &StacksMeta { language: "python", unit: "ms", samples, duration_ms }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_argv_has_one_program() {
        let s = Path::new("/h/moss_sampler.py");
        let o = Path::new("/h/out.json");
        let a = profile_argv(s, o, Some("/r/app.py"), None, &["x".into()]).unwrap();
        assert_eq!(a, ["-u", "/h/moss_sampler.py", "--out", "/h/out.json", "--", "/r/app.py", "x"]);
        let m = profile_argv(s, o, None, Some("shop.cli"), &[]).unwrap();
        assert_eq!(&m[4..], ["--", "-m", "shop.cli"]);
        assert!(profile_argv(s, o, Some("a"), Some("b"), &[]).is_err());
        assert!(profile_argv(s, o, None, Some("os; rm"), &[]).is_err());
        assert!(profile_argv(s, o, None, None, &[]).is_err());
    }

    #[test]
    fn reads_the_stacks_of_the_sampler() {
        let d = json!({"interval_ms": 2.0, "duration_ms": 50.0, "stacks": [
            {"count": 10, "frames": [{"name": "main", "file": "/r/a.py", "line": 1}, {"name": "work", "file": "/r/a.py", "line": 7}]},
            {"count": 0, "frames": []}
        ]});
        let p = parse_python_profile(&d).unwrap();
        assert_eq!((p.samples, p.total), (10, 20.0));
        assert_eq!(p.root.children[0].children[0].name, "work");
    }
}
