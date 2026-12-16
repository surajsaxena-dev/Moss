//! Where Enigma looks for a language server and for the Java that some servers
//! need. It reads folders and small files, and it starts no program.
//!
//! - The folders of the shell (PATH), and the folders of the package managers
//!   and the toolchains that a program started from the Finder does not see:
//!   Homebrew, Cargo, Go, Mason, SDKMAN, nvm, Volta, Xcode.
//! - The servers that a code editor on this computer brought: the extension
//!   of Java of VS Code has the Java language server, and others have a
//!   server too.
//! - The servers that Moss installed in its own folder (install.rs).
//! - The Java runtimes: the Java of Moss, JAVA_HOME, the folders of the
//!   system, SDKMAN, Homebrew, the runtime that comes with each IDE of
//!   JetBrains, and the runtime of the Java extension of VS Code. The version
//!   comes from the file "release" of the runtime, so nothing starts.

use std::any::Any;
use std::collections::HashMap;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JavaSource {
    Installed,
    Env,
    System,
    Editor,
    Ide,
}

#[derive(Debug, Clone)]
pub struct JavaRuntime {
    /// The home of the runtime (JAVA_HOME).
    pub home: PathBuf,
    pub java: PathBuf,
    pub major: u32,
    pub version: String,
    pub source: JavaSource,
    /// For people: "an IDE on this computer", "Homebrew", "JAVA_HOME".
    pub from: String,
}

#[derive(Debug, Clone)]
pub struct InstalledServer {
    pub id: String,
    pub version: String,
    /// The folder with the files of the server.
    pub dir: PathBuf,
}

#[derive(Debug, Clone)]
pub struct EditorExtension {
    pub dir: PathBuf,
    pub version: String,
    pub editor: String,
}

fn is_dir(path: &Path) -> bool {
    path.is_dir()
}

pub fn is_executable(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

fn list(dir: &Path) -> Vec<String> {
    std::fs::read_dir(dir)
        .map(|rd| rd.filter_map(|e| e.ok()?.file_name().into_string().ok()).collect())
        .unwrap_or_default()
}

/// The release of Java in a text like "21.0.10", "17.0.2" or "1.8.0_392": the first number that counts.
pub fn java_major(version: &str) -> u32 {
    let parts: Vec<&str> = version.split(['.', '_', '+', '-']).collect();
    let first = parts.first().and_then(|p| p.parse::<u32>().ok());
    match (first, parts.get(1)) {
        (Some(1), Some(second)) => second.parse().unwrap_or(0),
        (Some(n), _) => n,
        (None, _) => 0,
    }
}

/// The version in the file "release" of a Java home (JAVA_VERSION="21.0.10"), or None.
pub fn read_java_version(home: &Path) -> Option<String> {
    let text = std::fs::read_to_string(home.join("release")).ok()?;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("JAVA_VERSION=") {
            let v = rest.trim().trim_matches('"');
            if !v.is_empty() {
                return Some(v.to_owned());
            }
        }
    }
    None
}

/// The home of a Java runtime in a folder: the folder itself, or its "Contents/Home". None when there is none.
pub fn java_home_in(dir: &Path) -> Option<PathBuf> {
    [dir.join("Contents").join("Home"), dir.to_path_buf()]
        .into_iter()
        .find(|home| is_executable(&home.join("bin").join("java")))
}

/// Compare two versions that are lists of numbers ("1.50.0"): the larger one is later.
pub fn compare_versions(a: &str, b: &str) -> std::cmp::Ordering {
    let nums = |s: &str| s.split('.').map(|n| n.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>();
    let (pa, pb) = (nums(a), nums(b));
    for i in 0..pa.len().max(pb.len()) {
        let ord = pa.get(i).unwrap_or(&0).cmp(pb.get(i).unwrap_or(&0));
        if ord != std::cmp::Ordering::Equal {
            return ord;
        }
    }
    std::cmp::Ordering::Equal
}

/// The code editors that keep extensions in a folder of the user: their folder under the home.
const EDITOR_FOLDERS: [(&str, &str); 6] = [
    (".vscode", "VS Code"),
    (".vscode-insiders", "VS Code Insiders"),
    (".cursor", "Cursor"),
    (".windsurf", "Windsurf"),
    (".vscode-oss", "VS Code OSS"),
    (".vscodium", "VSCodium"),
];

/// Where a program is, in words: "Homebrew", "Xcode", "Cargo". Other folders: the path, with "~" for the home.
pub fn describe_path(path: &str, user_home: &str) -> String {
    let rules: [(String, &str); 18] = [
        ("/opt/homebrew/".into(), "Homebrew"),
        ("/usr/local/opt/".into(), "Homebrew"),
        ("/usr/local/Cellar/".into(), "Homebrew"),
        ("/usr/local/bin/".into(), "/usr/local/bin"),
        ("/Library/Developer/CommandLineTools/".into(), "the Command Line Tools"),
        ("/usr/bin/".into(), "the system (Xcode tools)"),
        ("/Library/Frameworks/Python.framework/".into(), "Python"),
        (format!("{user_home}/.cargo/"), "Cargo"),
        (format!("{user_home}/go/"), "Go"),
        (format!("{user_home}/.local/share/nvim/mason/"), "Mason"),
        (format!("{user_home}/.sdkman/"), "SDKMAN"),
        (format!("{user_home}/.nvm/"), "nvm"),
        (format!("{user_home}/.volta/"), "Volta"),
        (format!("{user_home}/.bun/"), "Bun"),
        (format!("{user_home}/.ghcup/"), "GHCup"),
        (format!("{user_home}/.dotnet/"), "the .NET tools"),
        (format!("{user_home}/.gem/"), "Ruby gems"),
        (format!("{user_home}/Library/Python/"), "Python (your user)"),
    ];
    for (prefix, name) in &rules {
        if path.starts_with(prefix.as_str()) {
            return (*name).to_owned();
        }
    }
    if let Some(rest) = path.strip_prefix("/Applications/Xcode")
        && let Some(slash) = rest.find(".app/")
        && !rest[..slash].contains('/')
    {
        return "Xcode".to_owned();
    }
    match path.strip_prefix(user_home).and_then(|r| r.strip_prefix('/')) {
        Some(rest) => format!("~/{rest}"),
        None => path.to_owned(),
    }
}

/// True for an extension folder of this kind of computer: "redhat.java-1.35.1-darwin-arm64", or one for all.
fn platform_ok(folder: &str, platform: &str, arch: &str) -> bool {
    for p in ["darwin", "linux", "win32", "alpine"] {
        for a in ["arm64", "x64", "armhf", "ia32"] {
            if folder.ends_with(&format!("-{p}-{a}")) {
                return p == platform && a == arch;
            }
        }
    }
    true
}

/// The leading list of numbers of a text: "1.35.1-darwin" gives "1.35.1".
fn leading_version(text: &str) -> Option<&str> {
    let end = text.find(|c: char| !(c.is_ascii_digit() || c == '.')).unwrap_or(text.len());
    let v = text[..end].trim_end_matches('.');
    (v.starts_with(|c: char| c.is_ascii_digit())).then_some(v)
}

pub type FindFn = Arc<dyn Fn(&str) -> Option<PathBuf> + Send + Sync>;

#[derive(Default)]
pub struct LocatorOptions {
    pub user_home: PathBuf,
    /// The data folder of Enigma: its servers are in <home>/lsp/servers.
    pub home: PathBuf,
    /// For tests: find a program another way.
    pub find: Option<FindFn>,
    /// The environment variables. None: the ones of this process.
    pub env: Option<HashMap<String, String>>,
    pub platform: Option<String>,
    pub arch: Option<String>,
    /// For tests: the folders of the applications ("/Applications").
    pub applications: Option<Vec<PathBuf>>,
    /// For tests: the folders with Java runtimes of the system, and the prefixes of Homebrew.
    pub java_dirs: Option<Vec<PathBuf>>,
    pub brew_prefixes: Option<Vec<PathBuf>>,
    /// For tests: the folders of the developer tools of Apple (they have usr/bin/python3).
    pub tools_dirs: Option<Vec<PathBuf>>,
}

const CACHE: Duration = Duration::from_secs(60);

/// Finds servers and Java runtimes. It remembers an answer for a minute, and
/// `forget()` clears the memory (after an install).
pub struct Locator {
    pub user_home: PathBuf,
    pub home: PathBuf,
    find_fn: Option<FindFn>,
    env: Option<HashMap<String, String>>,
    platform: String,
    arch: String,
    applications: Vec<PathBuf>,
    java_dirs: Vec<PathBuf>,
    brew_prefixes: Vec<PathBuf>,
    tools_dirs: Vec<PathBuf>,
    cache: Mutex<HashMap<String, Remembered>>,
}

/// An answer that `memo` keeps, and when it came.
type Remembered = (Instant, Arc<dyn Any + Send + Sync>);

impl Locator {
    pub fn new(o: LocatorOptions) -> Self {
        let u = o.user_home.clone();
        let platform = o.platform.unwrap_or_else(|| match std::env::consts::OS {
            "macos" => "darwin".to_owned(),
            other => other.to_owned(),
        });
        let arch = o.arch.unwrap_or_else(|| match std::env::consts::ARCH {
            "aarch64" => "arm64".to_owned(),
            "x86_64" => "x64".to_owned(),
            other => other.to_owned(),
        });
        Self {
            home: o.home,
            find_fn: o.find,
            env: o.env,
            platform,
            arch,
            applications: o.applications.unwrap_or_else(|| vec!["/Applications".into(), u.join("Applications")]),
            java_dirs: o.java_dirs.unwrap_or_else(|| {
                vec![
                    "/Library/Java/JavaVirtualMachines".into(),
                    u.join("Library").join("Java").join("JavaVirtualMachines"),
                    u.join(".jdks"),
                ]
            }),
            brew_prefixes: o.brew_prefixes.unwrap_or_else(|| vec!["/opt/homebrew".into(), "/usr/local".into()]),
            tools_dirs: o.tools_dirs.unwrap_or_else(|| {
                vec!["/Library/Developer/CommandLineTools".into(), "/Applications/Xcode.app/Contents/Developer".into()]
            }),
            user_home: o.user_home,
            cache: Mutex::new(HashMap::new()),
        }
    }

    pub fn forget(&self) {
        self.cache.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }

    fn memo<T: Clone + Send + Sync + 'static>(&self, key: &str, make: impl FnOnce() -> T) -> T {
        {
            let cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((at, value)) = cache.get(key)
                && at.elapsed() < CACHE
                && let Some(v) = value.downcast_ref::<T>()
            {
                return v.clone();
            }
        }
        let value = make();
        self.cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key.to_owned(), (Instant::now(), Arc::new(value.clone())));
        value
    }

    fn env(&self, name: &str) -> Option<String> {
        match &self.env {
            Some(map) => map.get(name).cloned(),
            None => std::env::var(name).ok(),
        }
        .filter(|v| !v.is_empty())
    }

    /// The platform key of a download: "darwin-arm64".
    pub fn target(&self) -> String {
        format!("{}-{}", self.platform, self.arch)
    }

    /// The kind of processor: "arm64" or "x64".
    pub fn processor(&self) -> &str {
        &self.arch
    }

    // ---- Programs -------------------------------------------------------------------------------

    /// The folders that a program may be in, after the folders of the shell.
    pub fn extra_dirs(&self) -> Vec<PathBuf> {
        self.memo("dirs", || {
            let u = &self.user_home;
            let mut dirs: Vec<PathBuf> = vec![
                "/opt/homebrew/bin".into(),
                "/opt/homebrew/opt/llvm/bin".into(),
                "/usr/local/bin".into(),
                "/usr/local/opt/llvm/bin".into(),
                u.join(".cargo/bin"),
                u.join("go/bin"),
                u.join(".local/bin"),
                u.join(".pyenv/shims"),
                u.join(".local/share/nvim/mason/bin"),
                u.join(".volta/bin"),
                u.join(".bun/bin"),
                u.join(".npm-global/bin"),
                u.join("Library/pnpm"),
                u.join(".ghcup/bin"),
                u.join(".cabal/bin"),
                u.join(".dotnet/tools"),
                u.join(".composer/vendor/bin"),
                u.join(".config/composer/vendor/bin"),
                u.join(".mix/escripts"),
                "/Library/Developer/CommandLineTools/usr/bin".into(),
                "/usr/bin".into(),
            ];
            let mut expand = |parent: PathBuf, tail: &[&str]| {
                let mut names = list(&parent);
                names.sort();
                for name in names {
                    let mut d = parent.join(name);
                    for t in tail {
                        d.push(t);
                    }
                    if is_dir(&d) {
                        dirs.push(d);
                    }
                }
            };
            expand(u.join(".nvm/versions/node"), &["bin"]);
            expand(u.join(".sdkman/candidates"), &["current", "bin"]);
            expand(u.join(".gem/ruby"), &["bin"]);
            expand(u.join("Library/Python"), &["bin"]);
            expand("/Library/Frameworks/Python.framework/Versions".into(), &["bin"]);
            for app in list(Path::new("/Applications")) {
                if app.starts_with("Xcode") {
                    dirs.push(
                        Path::new("/Applications")
                            .join(app)
                            .join("Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/bin"),
                    );
                }
            }
            dirs.into_iter().filter(|d| is_dir(d)).collect()
        })
    }

    /// A program in the folders of the shell and in the extra folders. A program with a "/" is a path.
    pub fn find(&self, program: &str, shell_dirs: &[PathBuf]) -> Option<PathBuf> {
        if let Some(find) = &self.find_fn {
            return find(program);
        }
        if program.contains('/') {
            let path = PathBuf::from(program);
            return (path.is_absolute() && is_executable(&path)).then_some(path);
        }
        let key = format!("find:{program}");
        self.memo(&key, || {
            shell_dirs
                .iter()
                .cloned()
                .chain(self.extra_dirs())
                .map(|dir| dir.join(program))
                .find(|full| is_executable(full))
        })
    }

    /// True when the developer tools of Apple (the Command Line Tools or Xcode) are here.
    pub fn has_developer_tools(&self) -> bool {
        self.tools_dirs.iter().any(|d| d.join("usr/bin/python3").exists())
    }

    /// A Python that is really there, or None. Without the developer tools, "/usr/bin/python3" on a Mac is a
    /// stub that opens a window to offer them, so it counts only when the tools are here. The Python of an
    /// environment that is active comes first, then the one of the repo (".venv"), then the folders.
    pub fn python(&self, root: Option<&Path>, shell_dirs: &[PathBuf]) -> Option<PathBuf> {
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Some(v) = self.env("VIRTUAL_ENV") {
            candidates.push(Path::new(&v).join("bin/python"));
        }
        if let Some(v) = self.env("CONDA_PREFIX") {
            candidates.push(Path::new(&v).join("bin/python"));
        }
        if let Some(root) = root {
            for d in [".venv", "venv", "env"] {
                candidates.push(root.join(d).join("bin/python"));
            }
        }
        if let Some(c) = candidates.into_iter().find(|c| is_executable(c)) {
            return Some(c);
        }
        self.memo("python", || {
            let real = |full: &Path| full != Path::new("/usr/bin/python3") || self.has_developer_tools();
            if let Some(find) = &self.find_fn {
                return find("python3").filter(|f| real(f));
            }
            shell_dirs
                .iter()
                .cloned()
                .chain(self.extra_dirs())
                .map(|dir| dir.join("python3"))
                .find(|full| real(full) && is_executable(full))
        })
    }

    // ---- Servers that Moss installed -------------------------------------------------------------

    /// The folder of the servers that Moss installed.
    pub fn servers_dir(&self) -> PathBuf {
        self.home.join("lsp").join("servers")
    }

    /// The newest install of a server in the folder of Moss, or None. A folder counts when its "install.json" is there.
    pub fn installed(&self, id: &str) -> Option<InstalledServer> {
        let base = self.servers_dir().join(id);
        let mut best: Option<InstalledServer> = None;
        for version in list(&base) {
            let dir = base.join(&version);
            if !dir.join("install.json").exists() {
                continue;
            }
            if best.as_ref().is_none_or(|b| compare_versions(&version, &b.version).is_gt()) {
                best = Some(InstalledServer { id: id.to_owned(), version, dir });
            }
        }
        best
    }

    // ---- Servers of the code editors -----------------------------------------------------------------

    /// The newest extension of an editor on this computer ("redhat.java"), or None.
    pub fn editor_extension(&self, id: &str) -> Option<EditorExtension> {
        self.memo(&format!("ext:{id}"), || {
            let mut best: Option<EditorExtension> = None;
            for (folder, name) in EDITOR_FOLDERS {
                let root = self.user_home.join(folder).join("extensions");
                for entry in list(&root) {
                    let Some(tail) = entry.strip_prefix(&format!("{id}-")) else { continue };
                    if !platform_ok(&entry, &self.platform, &self.arch) {
                        continue;
                    }
                    let Some(version) = leading_version(tail) else { continue };
                    let dir = root.join(&entry);
                    if !is_dir(&dir) {
                        continue;
                    }
                    if best.as_ref().is_none_or(|b| compare_versions(version, &b.version).is_gt()) {
                        best = Some(EditorExtension { dir, version: version.to_owned(), editor: name.to_owned() });
                    }
                }
            }
            best
        })
    }

    /// A program that an extension of an editor downloaded into the storage of the editor (the clangd
    /// extension does this): `<storage>/<extension>/install/<version>/<name>_<version>/bin/<program>`.
    pub fn editor_storage(&self, extension: &str, program: &str) -> Option<(PathBuf, String)> {
        self.memo(&format!("store:{extension}:{program}"), || {
            let editors = [
                ("Code", "VS Code"),
                ("Code - Insiders", "VS Code Insiders"),
                ("Cursor", "Cursor"),
                ("Windsurf", "Windsurf"),
                ("VSCodium", "VSCodium"),
            ];
            let mut best: Option<(PathBuf, String, String)> = None;
            for (folder, editor) in editors {
                let install = self
                    .user_home
                    .join("Library/Application Support")
                    .join(folder)
                    .join("User/globalStorage")
                    .join(extension)
                    .join("install");
                for version in list(&install) {
                    for inner in list(&install.join(&version)) {
                        let file = install.join(&version).join(inner).join("bin").join(program);
                        if !is_executable(&file) {
                            continue;
                        }
                        if best.as_ref().is_none_or(|b| compare_versions(&version, &b.2).is_gt()) {
                            best = Some((file, editor.to_owned(), version.clone()));
                        }
                    }
                }
            }
            best.map(|(file, editor, _)| (file, editor))
        })
    }

    // ---- Java ------------------------------------------------------------------------------------

    fn describe_java(&self, home: &Path, source: JavaSource, from: &str) -> Option<JavaRuntime> {
        let version = read_java_version(home)?;
        let java = home.join("bin/java");
        if !is_executable(&java) {
            return None;
        }
        Some(JavaRuntime { home: home.to_path_buf(), java, major: java_major(&version), version, source, from: from.to_owned() })
    }

    /// Each Java runtime that Moss finds, the preferred ones first.
    pub fn java_runtimes(&self) -> Vec<JavaRuntime> {
        self.memo("java", || {
            let mut found: Vec<JavaRuntime> = Vec::new();
            let mut seen: Vec<PathBuf> = Vec::new();
            let mut add = |home: Option<PathBuf>, source: JavaSource, from: &str| {
                let Some(home) = home else { return };
                let key = home.canonicalize().unwrap_or_else(|_| home.clone());
                if seen.contains(&key) {
                    return;
                }
                let Some(runtime) = self.describe_java(&home, source, from) else { return };
                seen.push(key);
                found.push(runtime);
            };
            let u = &self.user_home;

            // The Java that Moss installed.
            if let Some(jre) = self.installed("temurin-jre21") {
                add(java_home_in(&jre.dir.join("jre")).or_else(|| java_home_in(&jre.dir)), JavaSource::Installed, "Moss");
            }

            // JAVA_HOME.
            if let Some(env) = self.env("JAVA_HOME") {
                add(java_home_in(Path::new(&env)), JavaSource::Env, "JAVA_HOME");
            }

            // The runtimes of the system, of SDKMAN and of Homebrew.
            for parent in &self.java_dirs {
                let mut names = list(parent);
                names.sort();
                names.reverse();
                for name in names {
                    add(
                        java_home_in(&parent.join(&name)),
                        JavaSource::System,
                        name.strip_suffix(".jdk").unwrap_or(&name),
                    );
                }
            }
            for name in list(&u.join(".sdkman/candidates/java")) {
                if name != "current" {
                    add(
                        java_home_in(&u.join(".sdkman/candidates/java").join(&name)),
                        JavaSource::System,
                        &format!("SDKMAN {name}"),
                    );
                }
            }
            for brew in &self.brew_prefixes {
                for name in list(&brew.join("opt")) {
                    if name.starts_with("openjdk") {
                        add(
                            java_home_in(&brew.join("opt").join(&name).join("libexec/openjdk.jdk")),
                            JavaSource::System,
                            "Homebrew",
                        );
                    }
                }
            }

            // The Java of the Java extension of an editor.
            if let Some(ext) = self.editor_extension("redhat.java") {
                let mut names = list(&ext.dir.join("jre"));
                names.sort();
                names.reverse();
                for name in names {
                    add(java_home_in(&ext.dir.join("jre").join(name)), JavaSource::Editor, "an editor on this computer");
                }
            }

            // The runtime that comes with an IDE of JetBrains (IntelliJ IDEA, Android Studio, and the others).
            for apps in &self.applications {
                for app in list(apps) {
                    if !app.ends_with(".app") {
                        continue;
                    }
                    if let Some(jbr) = java_home_in(&apps.join(&app).join("Contents/jbr")) {
                        add(Some(jbr), JavaSource::Ide, "an IDE on this computer");
                    }
                }
            }
            found
        })
    }

    /// The Java runtime to use for a program that needs release `min` or later: the first one that does.
    pub fn java(&self, min: u32) -> Option<JavaRuntime> {
        self.java_runtimes().into_iter().find(|r| r.major >= min)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn locator(home: &Path) -> Locator {
        Locator::new(LocatorOptions {
            user_home: home.to_path_buf(),
            home: home.join(".moss"),
            env: Some(HashMap::new()),
            applications: Some(vec![home.join("Applications")]),
            java_dirs: Some(vec![home.join("jvms")]),
            brew_prefixes: Some(vec![home.join("brew")]),
            tools_dirs: Some(vec![home.join("tools")]),
            ..Default::default()
        })
    }

    fn program(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, "#!/bin/sh\n").unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn java_home(home: &Path, version: &str) {
        program(&home.join("bin/java"));
        fs::write(home.join("release"), format!("IMPLEMENTOR=\"x\"\nJAVA_VERSION=\"{version}\"\n")).unwrap();
    }

    #[test]
    fn versions_and_words() {
        assert_eq!(java_major("21.0.10"), 21);
        assert_eq!(java_major("17.0.2"), 17);
        assert_eq!(java_major("1.8.0_392"), 8);
        assert_eq!(java_major("junk"), 0);
        assert!(compare_versions("1.50.0", "1.9.9").is_gt());
        assert!(compare_versions("2", "2.0.0").is_eq());
        assert_eq!(describe_path("/opt/homebrew/bin/gopls", "/Users/me"), "Homebrew");
        assert_eq!(describe_path("/Users/me/.cargo/bin/rust-analyzer", "/Users/me"), "Cargo");
        assert_eq!(describe_path("/Applications/Xcode-beta.app/Contents/x", "/Users/me"), "Xcode");
        assert_eq!(describe_path("/Users/me/tools/x", "/Users/me"), "~/tools/x");
        assert_eq!(describe_path("/elsewhere/x", "/Users/me"), "/elsewhere/x");
        assert_eq!(leading_version("1.35.1-darwin-arm64"), Some("1.35.1"));
        assert_eq!(leading_version("x"), None);
        assert!(platform_ok("a-1.0.0", "darwin", "arm64"));
        assert!(platform_ok("a-1.0.0-darwin-arm64", "darwin", "arm64"));
        assert!(!platform_ok("a-1.0.0-darwin-x64", "darwin", "arm64"));
        assert!(!platform_ok("a-1.0.0-linux-arm64", "darwin", "arm64"));
    }

    #[test]
    fn finds_programs_in_the_folders_of_package_managers() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().canonicalize().unwrap();
        let loc = locator(&home);
        let shell = home.join("shell");
        program(&shell.join("tool-a"));
        program(&home.join(".cargo/bin/tool-b"));
        fs::create_dir_all(home.join(".nvm/versions/node/v20.1.0/bin")).unwrap();
        program(&home.join(".nvm/versions/node/v20.1.0/bin/tool-c"));
        // A file that is not executable is not a program.
        fs::write(shell.join("tool-d"), "x").unwrap();
        let dirs = [shell.clone()];
        assert_eq!(loc.find("tool-a", &dirs), Some(shell.join("tool-a")));
        assert_eq!(loc.find("tool-b", &dirs), Some(home.join(".cargo/bin/tool-b")));
        assert_eq!(loc.find("tool-c", &dirs), Some(home.join(".nvm/versions/node/v20.1.0/bin/tool-c")));
        assert_eq!(loc.find("tool-d", &dirs), None);
        assert_eq!(loc.find("nothing-here", &dirs), None);
        // A path is used as it is, when it is a program.
        assert_eq!(loc.find(shell.join("tool-a").to_str().unwrap(), &[]), Some(shell.join("tool-a")));
        assert_eq!(loc.find("/nonexistent/x", &[]), None);
    }

    #[test]
    fn servers_that_moss_installed_and_editor_extensions() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().canonicalize().unwrap();
        let loc = locator(&home);
        assert!(loc.installed("taplo").is_none());
        for v in ["0.9.0", "0.10.0"] {
            let d = loc.servers_dir().join("taplo").join(v);
            fs::create_dir_all(&d).unwrap();
            fs::write(d.join("install.json"), "{}").unwrap();
        }
        // A folder with no install.json is a half install.
        fs::create_dir_all(loc.servers_dir().join("taplo/0.11.0")).unwrap();
        assert_eq!(loc.installed("taplo").unwrap().version, "0.10.0");

        for (editor, name) in [(".vscode", "redhat.java-1.30.0"), (".cursor", "redhat.java-1.35.1-darwin-arm64"), (".cursor", "redhat.java-9.0.0-linux-x64")] {
            fs::create_dir_all(home.join(editor).join("extensions").join(name)).unwrap();
        }
        let ext = loc.editor_extension("redhat.java").unwrap();
        assert_eq!((ext.version.as_str(), ext.editor.as_str()), ("1.35.1", "Cursor"));
        assert!(loc.editor_extension("fwcd.kotlin").is_none());
    }

    #[test]
    fn java_runtimes_by_source_and_release() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().canonicalize().unwrap();
        java_home(&home.join("jvms/temurin-17.jdk/Contents/Home"), "17.0.2");
        java_home(&home.join("jvms/temurin-21.jdk/Contents/Home"), "21.0.5");
        java_home(&home.join("brew/opt/openjdk/libexec/openjdk.jdk/Contents/Home"), "23.0.1");
        java_home(&home.join("Applications/Studio.app/Contents/jbr/Contents/Home"), "21.0.9");
        let loc = locator(&home);
        let runtimes = loc.java_runtimes();
        assert_eq!(runtimes.len(), 4);
        assert_eq!(loc.java(22).unwrap().from, "Homebrew");
        let found = loc.java(21).unwrap();
        assert_eq!((found.major, found.from.as_str()), (21, "temurin-21"));
        assert!(loc.java(25).is_none());
        assert_eq!(runtimes.last().unwrap().from, "an IDE on this computer");
    }

    #[test]
    fn python_needs_a_real_one() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().canonicalize().unwrap();
        // The stub of the Mac: it counts only when the developer tools are here.
        let loc = Locator::new(LocatorOptions {
            user_home: home.clone(),
            home: home.join(".moss"),
            find: Some(Arc::new(|p| (p == "python3").then(|| PathBuf::from("/usr/bin/python3")))),
            env: Some(HashMap::new()),
            tools_dirs: Some(vec![home.join("tools")]),
            ..Default::default()
        });
        let root = home.join("proj");
        assert_eq!(loc.python(Some(&root), &[]), None);
        assert!(!loc.has_developer_tools());
        program(&home.join("tools/usr/bin/python3"));
        assert!(loc.has_developer_tools());
        loc.forget();
        assert_eq!(loc.python(Some(&root), &[]), Some(PathBuf::from("/usr/bin/python3")));
        // An environment of the repo comes first.
        program(&root.join(".venv/bin/python"));
        assert_eq!(loc.python(Some(&root), &[]), Some(root.join(".venv/bin/python")));
    }
}
