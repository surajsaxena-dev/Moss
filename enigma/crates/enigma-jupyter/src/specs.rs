//! The Jupyter kernels of this computer (kernel specs), as Jupyter finds them:
//! the folders "kernels" of the Jupyter data paths, the folders of the Python
//! installs on the PATH, and the virtual environments of a repo with ipykernel.
//!
//! - Moss installs no kernel. It shows what you installed.
//! - The screen sends the id of a spec. Enigma finds the command again, so
//!   the screen never sends a command line.

use serde_json::Value;
use std::collections::BTreeMap;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Source {
    User,
    Path,
    Env,
    System,
    Repo,
}

impl Source {
    pub fn as_str(&self) -> &'static str {
        match self {
            Source::User => "user",
            Source::Path => "path",
            Source::Env => "env",
            Source::System => "system",
            Source::Repo => "repo",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KernelSpec {
    /// "<source>:<name>", for example "env:python3" or "repo:.venv".
    pub id: String,
    pub name: String,
    pub display_name: String,
    pub language: String,
    /// The command, with "{connection_file}" in it.
    pub argv: Vec<String>,
    pub env: BTreeMap<String, String>,
    /// True when an interrupt is a message ("interrupt_mode": "message"), not a signal.
    pub interrupt_message: bool,
    pub source: Source,
    /// The file name of the program, for the screen.
    pub program: String,
}

/// Where the search looks: the home of your user, the PATH, and the variables of Jupyter.
#[derive(Debug, Clone, Default)]
pub struct SpecEnv {
    pub home: PathBuf,
    pub path: Vec<PathBuf>,
    pub jupyter_data_dir: Option<PathBuf>,
    pub jupyter_path: Vec<PathBuf>,
    pub xdg_data_home: Option<PathBuf>,
}

impl SpecEnv {
    /// From the environment of this process.
    pub fn from_process(home: &Path) -> Self {
        let var = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty());
        Self {
            home: home.to_path_buf(),
            path: search_path(home),
            jupyter_data_dir: var("JUPYTER_DATA_DIR").map(PathBuf::from),
            jupyter_path: var("JUPYTER_PATH")
                .map(|v| v.to_string_lossy().split(':').map(PathBuf::from).filter(|p| p.is_absolute()).collect())
                .unwrap_or_default(),
            xdg_data_home: var("XDG_DATA_HOME").map(PathBuf::from),
        }
    }
}

/// The folders to search for a program: the PATH, and the usual places that a GUI app may not have in its PATH.
pub fn search_path(user_home: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> =
        std::env::var("PATH").unwrap_or_default().split(':').filter(|d| !d.is_empty()).map(PathBuf::from).collect();
    for extra in [
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        user_home.join(".cargo/bin"),
        user_home.join("go/bin"),
        user_home.join(".local/bin"),
        PathBuf::from("/usr/bin"),
    ] {
        if !dirs.contains(&extra) {
            dirs.push(extra);
        }
    }
    dirs
}

/// The first executable file with this name in the folders.
pub fn find_program(program: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    dirs.iter().map(|d| d.join(program)).find(|p| is_executable(p))
}

fn is_executable(p: &Path) -> bool {
    std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// "python", "python3", "python3.12".
fn is_python_name(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("python") else { return false };
    if rest.is_empty() {
        return true;
    }
    let mut parts = rest.split('.');
    let major = parts.next().unwrap_or("");
    let minor = parts.next();
    parts.next().is_none()
        && !major.is_empty()
        && major.bytes().all(|b| b.is_ascii_digit())
        && minor.is_none_or(|m| !m.is_empty() && m.bytes().all(|b| b.is_ascii_digit()))
}

struct RawSpec {
    argv: Vec<String>,
    display_name: String,
    language: String,
    env: BTreeMap<String, String>,
    interrupt_message: bool,
}

fn truncate(s: &str, chars: usize) -> String {
    s.chars().take(chars).collect()
}

fn env_name(k: &str) -> bool {
    let mut b = k.bytes();
    k.len() <= 64 && b.next().is_some_and(|c| c.is_ascii_alphabetic() || c == b'_') && b.all(|c| c.is_ascii_alphanumeric() || c == b'_')
}

fn file_name(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

fn read_spec(dir: &Path) -> Option<RawSpec> {
    let bytes = std::fs::read(dir.join("kernel.json")).ok()?;
    if bytes.len() > 1024 * 1024 {
        return None;
    }
    let raw: Value = serde_json::from_slice(&bytes).ok()?;
    let argv: Vec<String> = raw.get("argv")?.as_array()?.iter().map(|a| a.as_str().map(str::to_owned)).collect::<Option<_>>()?;
    if argv.is_empty() || argv.len() > 40 || !argv.iter().any(|a| a.contains("{connection_file}")) {
        return None;
    }
    let mut env = BTreeMap::new();
    if let Some(o) = raw.get("env").and_then(Value::as_object) {
        for (k, v) in o {
            if let (true, Some(v)) = (env_name(k), v.as_str()) {
                env.insert(k.clone(), truncate(v, 4096));
            }
        }
    }
    Some(RawSpec {
        argv,
        display_name: raw.get("display_name").and_then(Value::as_str).map(|s| truncate(s, 120)).unwrap_or_else(|| file_name(dir)),
        language: raw.get("language").and_then(Value::as_str).map(|s| truncate(s, 40).to_lowercase()).unwrap_or_else(|| "unknown".into()),
        env,
        interrupt_message: raw.get("interrupt_mode").and_then(Value::as_str) == Some("message"),
    })
}

/// The folders (and links) inside a folder, sorted, at most 100.
fn subdirs(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut out: Vec<PathBuf> = entries
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir() || t.is_symlink()))
        .map(|e| e.path())
        .collect();
    out.sort();
    out.truncate(100);
    out
}

/// The Python of a prefix (a virtual environment or an install).
fn prefix_python(prefix: &Path) -> Option<PathBuf> {
    ["python3", "python"].iter().map(|n| prefix.join("bin").join(n)).find(|p| p.exists())
}

/// The prefixes of the Python installs on the PATH.
fn python_prefixes(path: &[PathBuf]) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    for dir in path {
        let Some(exe) = find_program("python3", std::slice::from_ref(dir)) else { continue };
        // A broken link has no prefix.
        let Ok(real) = exe.canonicalize() else { continue };
        let Some(prefix) = real.parent().and_then(Path::parent) else { continue };
        if !out.iter().any(|p| p == prefix) {
            out.push(prefix.to_path_buf());
        }
    }
    out
}

fn has_ipykernel(venv: &Path) -> bool {
    let Ok(libs) = std::fs::read_dir(venv.join("lib")) else { return false };
    libs.flatten().any(|lib| {
        file_name(&lib.path()).starts_with("python3") && lib.path().join("site-packages/ipykernel/__init__.py").exists()
    })
}

/// The kernel specs. With a repo root, the virtual environments of the repo come first.
pub fn find_kernel_specs(env: &SpecEnv, repo_root: Option<&Path>) -> Vec<KernelSpec> {
    let mut dirs: Vec<(PathBuf, Source, Option<PathBuf>)> = Vec::new();
    if let Some(d) = &env.jupyter_data_dir {
        dirs.push((d.join("kernels"), Source::User, None));
    }
    dirs.push((
        if cfg!(target_os = "macos") {
            env.home.join("Library/Jupyter/kernels")
        } else {
            env.xdg_data_home.clone().unwrap_or_else(|| env.home.join(".local/share")).join("jupyter/kernels")
        },
        Source::User,
        None,
    ));
    for p in &env.jupyter_path {
        dirs.push((p.join("kernels"), Source::Path, None));
    }
    for prefix in python_prefixes(&env.path) {
        dirs.push((prefix.join("share/jupyter/kernels"), Source::Env, Some(prefix)));
    }
    for d in ["/opt/homebrew/share/jupyter/kernels", "/usr/local/share/jupyter/kernels", "/usr/share/jupyter/kernels"] {
        dirs.push((PathBuf::from(d), Source::System, None));
    }

    let mut out: Vec<KernelSpec> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    let mut add = |spec: KernelSpec| {
        if !out.iter().any(|s| s.id == spec.id) {
            out.push(spec);
        }
    };

    if let Some(root) = repo_root {
        for name in [".venv", "venv", "env"] {
            let venv = root.join(name);
            let Some(python) = prefix_python(&venv) else { continue };
            if !venv.join("pyvenv.cfg").exists() {
                continue;
            }
            if has_ipykernel(&venv) {
                add(KernelSpec {
                    id: format!("repo:{name}"),
                    name: name.to_owned(),
                    display_name: format!("Python ({name})"),
                    language: "python".into(),
                    argv: vec![
                        python.to_string_lossy().into_owned(),
                        "-m".into(),
                        "ipykernel_launcher".into(),
                        "-f".into(),
                        "{connection_file}".into(),
                    ],
                    env: BTreeMap::new(),
                    interrupt_message: false,
                    source: Source::Repo,
                    program: file_name(&python),
                });
            }
            for dir in subdirs(&venv.join("share/jupyter/kernels")) {
                let Some(spec) = read_spec(&dir) else { continue };
                let mut argv: Vec<String> = spec.argv.iter().map(|a| a.replace("{resource_dir}", &dir.to_string_lossy())).collect();
                if is_python_name(&argv[0]) {
                    argv[0] = python.to_string_lossy().into_owned();
                }
                let base = file_name(&dir);
                add(KernelSpec {
                    id: format!("repo:{name}/{base}"),
                    name: base,
                    display_name: format!("{} ({name})", spec.display_name),
                    language: spec.language,
                    program: file_name(Path::new(&argv[0])),
                    argv,
                    env: spec.env,
                    interrupt_message: spec.interrupt_message,
                    source: Source::Repo,
                });
            }
        }
    }

    for (dir, source, prefix) in dirs {
        for spec_dir in subdirs(&dir) {
            let name = file_name(&spec_dir);
            if seen.contains(&name) {
                continue;
            }
            let Some(spec) = read_spec(&spec_dir) else { continue };
            let mut argv: Vec<String> = spec.argv.iter().map(|a| a.replace("{resource_dir}", &spec_dir.to_string_lossy())).collect();
            let first = argv[0].clone();
            if is_python_name(&first) {
                let python = prefix
                    .as_deref()
                    .and_then(prefix_python)
                    .or_else(|| find_program("python3", &env.path))
                    .or_else(|| find_program("python", &env.path));
                let Some(python) = python else { continue };
                argv[0] = python.to_string_lossy().into_owned();
            } else if !Path::new(&first).is_absolute() {
                let Some(found) = find_program(&first, &env.path) else { continue };
                argv[0] = found.to_string_lossy().into_owned();
            } else if !Path::new(&first).exists() {
                continue;
            }
            if !std::fs::metadata(&argv[0]).is_ok_and(|m| m.is_file()) {
                continue;
            }
            seen.push(name.clone());
            add(KernelSpec {
                id: format!("{}:{name}", source.as_str()),
                name,
                display_name: spec.display_name,
                language: spec.language,
                program: file_name(Path::new(&argv[0])),
                argv,
                env: spec.env,
                interrupt_message: spec.interrupt_message,
                source: source.clone(),
            });
        }
    }
    out.truncate(60);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn write_spec(dir: &Path, name: &str, json: &str) {
        let d = dir.join(name);
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("kernel.json"), json).unwrap();
    }

    fn exe(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn env(home: &Path) -> SpecEnv {
        SpecEnv { home: home.to_path_buf(), ..Default::default() }
    }

    #[test]
    fn python_names() {
        for yes in ["python", "python3", "python3.12", "python2"] {
            assert!(is_python_name(yes), "{yes}");
        }
        for no in ["pythonw", "python3.", "python.3", "python3.1.2", "/usr/bin/python3", "ipython", "pypy3"] {
            assert!(!is_python_name(no), "{no}");
        }
    }

    #[test]
    fn user_folder_and_a_spec_with_its_own_program() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let kernels = home.join(if cfg!(target_os = "macos") { "Library/Jupyter/kernels" } else { ".local/share/jupyter/kernels" });
        let prog = dir.path().join("bin/mykernel");
        exe(&prog);
        write_spec(
            &kernels,
            "mine",
            &format!(
                r#"{{"argv":["{}","--conn","{{connection_file}}","{{resource_dir}}"],"display_name":"My Kernel","language":"R","env":{{"A_B":"1","bad name":"x","N":2}},"interrupt_mode":"message"}}"#,
                prog.display()
            ),
        );
        // Not specs: no connection file in the command, a command that is not there, a broken file.
        write_spec(&kernels, "noconn", &format!(r#"{{"argv":["{}"],"display_name":"x","language":"x"}}"#, prog.display()));
        write_spec(&kernels, "gone", r#"{"argv":["/nowhere/kernel","{connection_file}"],"display_name":"x","language":"x"}"#);
        write_spec(&kernels, "broken", "{ not json");
        write_spec(&kernels, "relative", r#"{"argv":["no-such-program-xyz","{connection_file}"],"display_name":"x","language":"x"}"#);
        let specs = find_kernel_specs(&env(&home), None);
        assert_eq!(specs.len(), 1, "{specs:?}");
        let s = &specs[0];
        assert_eq!(s.id, "user:mine");
        assert_eq!(s.display_name, "My Kernel");
        assert_eq!(s.language, "r");
        assert_eq!(s.program, "mykernel");
        assert!(s.interrupt_message);
        assert_eq!(s.env.get("A_B").map(String::as_str), Some("1"));
        assert_eq!(s.env.len(), 1);
        assert!(s.argv[3].ends_with("kernels/mine"));
    }

    #[test]
    fn a_python_spec_finds_the_python_of_its_prefix_and_the_first_name_wins() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        // An install on the PATH: <prefix>/bin/python3 and <prefix>/share/jupyter/kernels/python3.
        let prefix = dir.path().join("conda");
        exe(&prefix.join("bin/python3"));
        let argv = r#"{"argv":["python","-m","ipykernel_launcher","-f","{connection_file}"],"display_name":"Python 3","language":"python"}"#;
        write_spec(&prefix.join("share/jupyter/kernels"), "python3", argv);
        // A user spec of the same name hides it.
        let user = dir.path().join("data");
        exe(&dir.path().join("elsewhere/python3"));
        write_spec(&user.join("kernels"), "python3", argv.replace("Python 3", "User Python").as_str());
        let mut e = env(&home);
        e.path = vec![prefix.join("bin"), dir.path().join("elsewhere")];
        e.jupyter_data_dir = Some(user);
        let specs = find_kernel_specs(&e, None);
        assert_eq!(specs.len(), 1, "{specs:?}");
        assert_eq!(specs[0].id, "user:python3");
        assert_eq!(specs[0].display_name, "User Python");
        // The user spec has no prefix: it takes the first python3 of the PATH.
        assert!(specs[0].argv[0].ends_with("conda/bin/python3"), "{:?}", specs[0].argv);
        // Without the user folder, the install shows as "env".
        e.jupyter_data_dir = None;
        let specs = find_kernel_specs(&e, None);
        assert_eq!(specs[0].id, "env:python3");
        assert_eq!(specs[0].source, Source::Env);
    }

    #[test]
    fn a_path_of_jupyter_and_links() {
        let dir = tempfile::tempdir().unwrap();
        let prog = dir.path().join("k");
        exe(&prog);
        let real = dir.path().join("real-spec");
        write_spec(dir.path(), "real-spec", &format!(r#"{{"argv":["{}","{{connection_file}}"],"display_name":"Linked","language":"julia"}}"#, prog.display()));
        let kernels = dir.path().join("jp/kernels");
        std::fs::create_dir_all(&kernels).unwrap();
        symlink(&real, kernels.join("julia")).unwrap();
        let mut e = env(&dir.path().join("home"));
        e.jupyter_path = vec![dir.path().join("jp")];
        let specs = find_kernel_specs(&e, None);
        assert_eq!(specs.len(), 1);
        assert_eq!((specs[0].id.as_str(), specs[0].source.as_str()), ("path:julia", "path"));
    }

    #[test]
    fn the_virtual_environments_of_a_repo_come_first() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("proj");
        let venv = repo.join(".venv");
        exe(&venv.join("bin/python3"));
        std::fs::write(venv.join("pyvenv.cfg"), "home = /usr/bin\n").unwrap();
        std::fs::create_dir_all(venv.join("lib/python3.12/site-packages/ipykernel")).unwrap();
        std::fs::write(venv.join("lib/python3.12/site-packages/ipykernel/__init__.py"), "").unwrap();
        write_spec(
            &venv.join("share/jupyter/kernels"),
            "extra",
            r#"{"argv":["python3","-m","other","{connection_file}"],"display_name":"Extra","language":"python"}"#,
        );
        // A venv with no ipykernel and no pyvenv.cfg shows nothing.
        exe(&repo.join("venv/bin/python3"));
        let mut e = env(&dir.path().join("home"));
        let user = dir.path().join("data");
        let prog = dir.path().join("k");
        exe(&prog);
        write_spec(&user.join("kernels"), "k", &format!(r#"{{"argv":["{}","{{connection_file}}"],"display_name":"K","language":"k"}}"#, prog.display()));
        e.jupyter_data_dir = Some(user);
        let specs = find_kernel_specs(&e, Some(&repo));
        let ids: Vec<&str> = specs.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, ["repo:.venv", "repo:.venv/extra", "user:k"]);
        assert_eq!(specs[0].display_name, "Python (.venv)");
        assert_eq!(specs[0].argv[1..], ["-m", "ipykernel_launcher", "-f", "{connection_file}"]);
        assert!(specs[0].argv[0].ends_with(".venv/bin/python3"));
        assert_eq!(specs[1].display_name, "Extra (.venv)");
        assert!(specs[1].argv[0].ends_with(".venv/bin/python3"));
        assert_eq!(specs[0].program, "python3");
    }
}
