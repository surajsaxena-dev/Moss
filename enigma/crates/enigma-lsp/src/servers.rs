//! The language servers that Enigma can use.
//!
//! Enigma uses a server that is on this computer: in a folder of the shell, in a
//! folder of a package manager or a toolchain, inside a code editor that you
//! installed, or in the folder where Moss put it for you (install.rs). Moss
//! downloads a server only when you press "Get it", for the servers of the
//! catalog (catalog.rs), and it checks the SHA-256 first.
//!
//! Some servers can run code of the repo. For example, a build file of Java
//! (Gradle) is a program, rust-analyzer can run a toolchain that the repo
//! names, gopls runs the go command, sourcekit-lsp reads Package.swift (a
//! program), and R reads startup files. These servers need the consent
//! "shell" too, as a terminal does. Moss also turns off their build scripts,
//! their downloads and their toolchain changes where it can.

use crate::catalog::Recipe;
use crate::discover::{Locator, describe_path, is_executable};
use crate::java::{JdtlsParts, find_jdtls_parts, jdtls_args, jdtls_settings, prepare_jdtls};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// What a start of a server needs to know.
#[derive(Debug, Clone)]
pub struct SpawnContext {
    /// The data folder of Enigma.
    pub home: PathBuf,
    pub repo_id: String,
}

pub type ArgsFn = Arc<dyn Fn(&SpawnContext) -> Vec<String> + Send + Sync>;
/// Done before each start: make the folders that the server writes in.
pub type PrepareFn = Arc<dyn Fn(&SpawnContext) -> std::io::Result<()> + Send + Sync>;
/// The answer to "workspace/configuration" for a section ("python", "yaml.format"), for the repo at a root.
pub type SettingsFn = Arc<dyn Fn(Option<&str>, &Path) -> Value + Send + Sync>;

/// Make a folder that only your user can open, and the folders above it.
pub fn make_private_dir(path: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(path)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SourceKind {
    Path,
    Installed,
    Editor,
}

impl SourceKind {
    pub fn as_str(self) -> &'static str {
        match self {
            SourceKind::Path => "path",
            SourceKind::Installed => "installed",
            SourceKind::Editor => "editor",
        }
    }
}

/// How a server starts on this computer.
#[derive(Clone)]
pub struct Launch {
    pub file: PathBuf,
    pub args: ArgsFn,
    pub env: Vec<(String, String)>,
    /// Folders to put at the front of PATH (the bin folder of a Java, for example).
    pub path_prefix: Vec<PathBuf>,
    pub prepare: Option<PrepareFn>,
    /// Settings that depend on this computer (the Python that was found). They come before the ones of the spec.
    pub settings: Option<SettingsFn>,
    pub source: SourceKind,
    /// For people: "Homebrew", "Moss", "the Java extension of VS Code".
    pub from: String,
    pub version: Option<String>,
}

/// What a server needs and this computer lacks.
#[derive(Debug, Clone)]
pub enum Blocked {
    /// A Java of release `min` or later.
    Java { min: u32, from: String, have: Option<String>, message: String },
    /// Node.js, for a server that is a script of npm.
    Node { from: String, message: String },
}

impl Blocked {
    pub fn message(&self) -> &str {
        match self {
            Blocked::Java { message, .. } | Blocked::Node { message, .. } => message,
        }
    }
}

#[derive(Clone)]
pub enum Located {
    Launch(Box<Launch>),
    Blocked(Blocked),
}

/// The way that a server is found and started, when it is not the plain one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Locate {
    /// The program in a folder: the folder of Moss, a code editor, then the folders of the shell.
    Plain,
    Jdtls,
    Clangd,
    Pyright,
    /// The native compiler of TypeScript that the app brings, or `tsgo` in a folder.
    Tsc,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Java {
    V17,
    V21,
}

impl Java {
    pub fn min(self) -> u32 {
        match self {
            Java::V17 => 17,
            Java::V21 => 21,
        }
    }
}

#[derive(Clone)]
pub struct ServerSpec {
    pub id: String,
    pub language: String,
    pub label: String,
    /// The program name to find on the computer. A name with a "/" is a path.
    pub program: String,
    pub args: ArgsFn,
    /// True when the server can run code of the repo. It then needs the consent "shell".
    pub runs_repo_code: bool,
    pub env: Vec<(String, String)>,
    /// Environment names to pass from Enigma, when they are set.
    pub pass_env: Vec<&'static str>,
    pub initialization_options: Option<Value>,
    /// The answer to "workspace/configuration" for a section.
    pub settings: Option<SettingsFn>,
    /// The recipe of the catalog that gets this server (the id of the recipe).
    pub recipe: Option<String>,
    /// The path of the program in the folder of the install, when it is not the entry of the recipe (a package with some servers).
    pub bin: Option<String>,
    /// The Java that the server needs to run.
    pub needs: Option<Java>,
    pub locate: Locate,
    /// The name of an extension of a code editor that has this server, and the path of the program in it.
    pub editor: Option<(String, String)>,
    /// What to tell when nothing is on this computer and Moss has no download: the command to run.
    pub hint: Option<String>,
    /// Done before each start: make the folders that the server writes in.
    pub prepare: Option<PrepareFn>,
}

fn args_of(list: &[&str]) -> ArgsFn {
    let list: Vec<String> = list.iter().map(|s| (*s).to_owned()).collect();
    Arc::new(move |_| list.clone())
}

impl ServerSpec {
    pub fn new(id: &str, language: &str, label: &str, program: &str, args: &[&str]) -> Self {
        Self {
            id: id.into(),
            language: language.into(),
            label: label.into(),
            program: program.into(),
            args: args_of(args),
            runs_repo_code: false,
            env: Vec::new(),
            pass_env: Vec::new(),
            initialization_options: None,
            settings: None,
            recipe: None,
            bin: None,
            needs: None,
            locate: Locate::Plain,
            editor: None,
            hint: None,
            prepare: None,
        }
    }

    fn code(mut self) -> Self {
        self.runs_repo_code = true;
        self
    }

    fn hint(mut self, hint: &str) -> Self {
        self.hint = Some(hint.into());
        self
    }

    fn recipe(mut self, recipe: &str) -> Self {
        self.recipe = Some(recipe.into());
        self
    }

    fn bin(mut self, bin: &str) -> Self {
        self.bin = Some(bin.into());
        self
    }

    fn env(mut self, env: &[(&str, &str)]) -> Self {
        self.env = env.iter().map(|(k, v)| ((*k).into(), (*v).into())).collect();
        self
    }

    fn pass(mut self, names: &[&'static str]) -> Self {
        self.pass_env = names.to_vec();
        self
    }

    fn init(mut self, options: Value) -> Self {
        self.initialization_options = Some(options);
        self
    }

    fn settings(mut self, f: impl Fn(Option<&str>) -> Value + Send + Sync + 'static) -> Self {
        self.settings = Some(Arc::new(move |name, _root| f(name)));
        self
    }

    fn locate(mut self, locate: Locate) -> Self {
        self.locate = locate;
        self
    }

    fn args(mut self, f: impl Fn(&SpawnContext) -> Vec<String> + Send + Sync + 'static) -> Self {
        self.args = Arc::new(f);
        self
    }

    fn prepare(mut self, f: impl Fn(&SpawnContext) -> std::io::Result<()> + Send + Sync + 'static) -> Self {
        self.prepare = Some(Arc::new(f));
        self
    }
}

/// What `locate_server` needs to know about this computer.
pub struct Finder<'a> {
    pub loc: &'a Arc<Locator>,
    /// The folders of the shell.
    pub shell_dirs: &'a [PathBuf],
    /// The recipes of the catalog (other ones in a test).
    pub recipes: &'a [Recipe],
    /// The Node.js that the app brings, or None: a node in a folder is used.
    pub node: Option<&'a Path>,
    /// The native compiler of TypeScript that the app brings.
    pub tsc: Option<&'a Path>,
}

impl Finder<'_> {
    fn recipe(&self, id: &str) -> Option<&Recipe> {
        self.recipes.iter().find(|r| r.id == id)
    }

    fn node(&self) -> Option<PathBuf> {
        match self.node {
            Some(n) if is_executable(n) => Some(n.to_path_buf()),
            _ => self.loc.find("node", self.shell_dirs),
        }
    }
}

fn needs_java(label: &str, loc: &Locator, min: u32, from: &str) -> Located {
    let have = loc.java_runtimes().into_iter().next();
    let message = match &have {
        Some(h) => format!("{label} needs Java {min} or later. This computer has Java {}.", h.version),
        None => format!("{label} needs Java {min} or later. No Java is on this computer."),
    };
    Located::Blocked(Blocked::Java { min, from: from.to_owned(), have: have.map(|h| h.version), message })
}

/// The program of a server as the default way finds it: Moss's own folder, a code editor, then the folders.
fn locate_plain(spec: &ServerSpec, f: &Finder) -> Option<Located> {
    let loc = f.loc;
    let target = loc.target();
    let mut file: Option<PathBuf> = None;
    let mut source = SourceKind::Path;
    let mut from = String::new();
    let mut version: Option<String> = None;
    let mut via_node = false;

    let recipe = spec.recipe.as_deref().and_then(|id| f.recipe(id));
    if let (Some(id), Some(recipe)) = (spec.recipe.as_deref(), recipe)
        && let Some(installed) = loc.installed(id)
    {
        let rel = spec.bin.as_deref().unwrap_or_else(|| recipe.entry_for(&target));
        let full = installed.dir.join(rel);
        if full.exists() {
            file = Some(full);
            source = SourceKind::Installed;
            from = "Moss".into();
            version = Some(installed.version);
            via_node = recipe.source == crate::catalog::Source::Npm;
        }
    }
    if file.is_none()
        && let Some((extension, bin)) = &spec.editor
        && let Some(ext) = loc.editor_extension(extension)
    {
        let full = ext.dir.join(bin);
        if is_executable(&full) {
            file = Some(full);
            source = SourceKind::Editor;
            from = "an editor on this computer".into();
            version = Some(ext.version);
        }
    }
    if file.is_none()
        && let Some(path) = loc.find(&spec.program, f.shell_dirs)
    {
        from = describe_path(&path.to_string_lossy(), &loc.user_home.to_string_lossy());
        file = Some(path);
    }
    let file = file?;

    let mut env: Vec<(String, String)> = Vec::new();
    let mut path_prefix: Vec<PathBuf> = Vec::new();
    if let Some(java) = spec.needs {
        let min = java.min();
        match loc.java(min) {
            Some(j) => {
                env.push(("JAVA_HOME".into(), j.home.to_string_lossy().into_owned()));
                path_prefix.push(j.home.join("bin"));
            }
            None => return Some(needs_java(&spec.label, loc, min, &from)),
        }
    }
    let (run_file, args): (PathBuf, ArgsFn) = if via_node {
        // A server of npm is a script of node: it runs with the node of the app, or the node of this computer.
        let Some(node) = f.node() else {
            return Some(Located::Blocked(Blocked::Node {
                from,
                message: format!("{} needs Node.js. No Node.js is on this computer.", spec.label),
            }));
        };
        let script = std::fs::canonicalize(&file).unwrap_or_else(|_| file.clone());
        if let Some(dir) = node.parent() {
            path_prefix.push(dir.to_path_buf());
        }
        let inner = spec.args.clone();
        let script = script.to_string_lossy().into_owned();
        (
            node,
            Arc::new(move |ctx: &SpawnContext| {
                let mut all = vec![script.clone()];
                all.extend(inner(ctx));
                all
            }),
        )
    } else {
        // A script that starts with "env node" needs the folder of its own tools in PATH.
        if let Some(dir) = file.parent()
            && source == SourceKind::Path
            && !loc.user_home.as_os_str().is_empty()
            && !search_path(&loc.user_home).iter().any(|d| d == dir)
        {
            path_prefix.push(dir.to_path_buf());
        }
        (file, spec.args.clone())
    };
    Some(Located::Launch(Box::new(Launch {
        file: run_file,
        args,
        env,
        path_prefix,
        prepare: spec.prepare.clone(),
        settings: None,
        source,
        from,
        version,
    })))
}

/// The Java server: its files from Moss, from the Java extension of an editor, or the script `jdtls` of a package manager.
fn locate_jdtls(spec: &ServerSpec, f: &Finder) -> Option<Located> {
    let loc = f.loc;
    let installed = loc.installed("jdtls");
    let mut dir: Option<PathBuf> = installed.as_ref().map(|i| i.dir.clone());
    let mut source = SourceKind::Installed;
    let mut from = "Moss".to_owned();
    let mut version = installed.map(|i| i.version);
    if dir.is_none()
        && let Some(ext) = loc.editor_extension("redhat.java")
        && ext.dir.join("server").exists()
    {
        dir = Some(ext.dir.join("server"));
        source = SourceKind::Editor;
        from = "an editor on this computer".into();
        version = Some(ext.version);
    }
    let java = loc.java(21);
    if let Some(dir) = dir
        && let Some(parts) = find_jdtls_parts(&dir, loc.processor())
    {
        let Some(java) = java else { return Some(needs_java(&spec.label, loc, 21, &from)) };
        let major = java.major;
        let parts: Arc<JdtlsParts> = Arc::new(parts);
        return Some(Located::Launch(Box::new(Launch {
            file: java.java.clone(),
            args: Arc::new(move |ctx| jdtls_args(&parts, ctx, major)),
            env: vec![("JAVA_HOME".into(), java.home.to_string_lossy().into_owned())],
            path_prefix: vec![java.home.join("bin")],
            prepare: Some(Arc::new(prepare_jdtls)),
            settings: None,
            source,
            from,
            version,
        })));
    }
    // The script of a package manager (Homebrew has one). Moss finds the Java of Homebrew and SDKMAN too,
    // so with no Java 21 here the script would stop with no clear word: tell which Java is missing.
    let script = loc.find("jdtls", f.shell_dirs)?;
    let from = describe_path(&script.to_string_lossy(), &loc.user_home.to_string_lossy());
    let Some(java) = java else { return Some(needs_java(&spec.label, loc, 21, &from)) };
    Some(Located::Launch(Box::new(Launch {
        file: script,
        args: Arc::new(|ctx| vec!["-data".into(), ctx.home.join("lsp/jdtls").join(&ctx.repo_id).join("data").to_string_lossy().into_owned()]),
        env: vec![("JAVA_HOME".into(), java.home.to_string_lossy().into_owned())],
        path_prefix: vec![java.home.join("bin")],
        prepare: Some(Arc::new(prepare_jdtls)),
        settings: None,
        source: SourceKind::Path,
        from,
        version: None,
    })))
}

/// The place that the clangd extension of an editor puts the program that it downloaded.
fn locate_clangd(spec: &ServerSpec, f: &Finder) -> Option<Located> {
    if let Some(plain) = locate_plain(spec, f) {
        return Some(plain);
    }
    let (file, _editor) = f.loc.editor_storage("llvm-vs-code-extensions.vscode-clangd", "clangd")?;
    Some(Located::Launch(Box::new(Launch {
        file,
        args: spec.args.clone(),
        env: Vec::new(),
        path_prefix: Vec::new(),
        prepare: None,
        settings: None,
        source: SourceKind::Editor,
        from: "an editor on this computer".into(),
        version: None,
    })))
}

const PYRIGHT_ANALYSIS: &str = r#"{"autoSearchPaths":true,"useLibraryCodeForTypes":true,"diagnosticMode":"openFilesOnly"}"#;

/// Pyright runs "python3" to learn where the packages are. Without a real Python the stub of the Mac would
/// open a window about the developer tools, so the server runs with a PATH that has no "/usr/bin" then.
fn locate_pyright(spec: &ServerSpec, f: &Finder) -> Option<Located> {
    let mut launch = match locate_plain(spec, f)? {
        Located::Launch(plain) => *plain,
        blocked => return Some(blocked),
    };
    let loc = f.loc.clone();
    let has_python = loc.python(None, f.shell_dirs).is_some();
    if !has_python {
        let path: Vec<String> = search_path(&loc.user_home)
            .into_iter()
            .filter(|d| d != Path::new("/usr/bin"))
            .map(|d| d.to_string_lossy().into_owned())
            .collect();
        launch.env.push(("PATH".into(), path.join(":")));
    }
    let shell_dirs = f.shell_dirs.to_vec();
    launch.settings = Some(Arc::new(move |name, root| match name {
        Some("python") => match loc.python(Some(root), &shell_dirs) {
            Some(python) => json!({ "pythonPath": python.to_string_lossy() }),
            None => json!({}),
        },
        Some("python.analysis") => serde_json::from_str(PYRIGHT_ANALYSIS).unwrap_or(Value::Null),
        _ => Value::Null,
    }));
    Some(Located::Launch(Box::new(launch)))
}

/// The native compiler of TypeScript: the one that the app brings, or `tsgo` in a folder.
fn locate_tsc(spec: &ServerSpec, f: &Finder) -> Option<Located> {
    if let Some(tsc) = f.tsc
        && is_executable(tsc)
    {
        return Some(Located::Launch(Box::new(Launch {
            file: tsc.to_path_buf(),
            args: spec.args.clone(),
            env: Vec::new(),
            path_prefix: Vec::new(),
            prepare: None,
            settings: None,
            source: SourceKind::Path,
            from: "built into Moss".into(),
            version: None,
        })));
    }
    locate_plain(spec, f)
}

/// How a spec starts on this computer: its own way, or the way that fits most servers.
pub fn locate_server(spec: &ServerSpec, f: &Finder) -> Option<Located> {
    match spec.locate {
        Locate::Plain => locate_plain(spec, f),
        Locate::Jdtls => locate_jdtls(spec, f),
        Locate::Clangd => locate_clangd(spec, f),
        Locate::Pyright => locate_pyright(spec, f),
        Locate::Tsc => locate_tsc(spec, f),
    }
}

/// The folders to search for a server program: PATH, and the folders of the usual tools.
pub fn search_path(user_home: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var("PATH")
        .unwrap_or_default()
        .split(':')
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .collect();
    for extra in [
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        user_home.join(".cargo/bin"),
        // Homebrew keeps its rustup apart and puts none of its programs in its own folder.
        PathBuf::from("/opt/homebrew/opt/rustup/bin"),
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

// ---- Settings --------------------------------------------------------------------------------------

fn rust_settings() -> Value {
    json!({
        "cargo": { "buildScripts": { "enable": false } },
        "procMacro": { "enable": false },
        "checkOnSave": false,
        "check": { "command": "check", "extraArgs": ["--offline"] },
    })
}

/// Settings that stop a server from asking the network for schemas.
fn yaml_settings() -> Value {
    json!({
        "yaml": {
            "schemaStore": { "enable": false },
            "schemas": {},
            "format": { "enable": true },
            "validate": true,
            "completion": true,
            "hover": true,
        },
        "redhat": { "telemetry": { "enabled": false } },
    })
}

fn json_settings() -> Value {
    json!({ "json": { "validate": { "enable": true }, "format": { "enable": true } } })
}

fn xml_settings() -> Value {
    json!({
        "xml": { "downloadExternalResources": { "enabled": false }, "catalogs": [] },
        "redhat": { "telemetry": { "enabled": false } },
    })
}

/// Taplo reads its settings after it starts: the schemas of other sites stay off.
fn toml_settings() -> Value {
    json!({ "evenBetterToml": { "schema": { "enabled": false } } })
}

/// Look in the object of settings for the section that a server asks for ("yaml", "json" or "json.validate").
pub fn section(settings: &Value, name: Option<&str>) -> Value {
    let Some(name) = name else { return settings.clone() };
    let mut cur = settings;
    for part in name.split('.') {
        match cur.get(part) {
            Some(next) => cur = next,
            None => return Value::Null,
        }
    }
    cur.clone()
}

/// The folder of a server for its own files (logs, caches): never the folder of the repo or of the install.
fn data_dir(ctx: &SpawnContext, id: &str, sub: &[&str]) -> PathBuf {
    let mut p = ctx.home.join("lsp").join("data").join(id);
    for s in sub {
        p.push(s);
    }
    p
}

/// Some servers ask the network for something by themselves (schemas, registry lookups) and have no setting
/// that stops it. They run with a proxy that nobody listens to, so each request fails at once. The language
/// features that come from the files of the repo stay as they are.
const NO_NETWORK: [(&str, &str); 8] = [
    ("HTTP_PROXY", "http://127.0.0.1:9"),
    ("HTTPS_PROXY", "http://127.0.0.1:9"),
    ("ALL_PROXY", "http://127.0.0.1:9"),
    ("http_proxy", "http://127.0.0.1:9"),
    ("https_proxy", "http://127.0.0.1:9"),
    ("all_proxy", "http://127.0.0.1:9"),
    ("NO_PROXY", ""),
    ("no_proxy", ""),
];

/// The language servers, in the order in which a language tries them.
pub fn builtin_servers() -> Vec<ServerSpec> {
    let s = ServerSpec::new;
    let python_env: &[&'static str] = &["VIRTUAL_ENV", "CONDA_PREFIX"];
    let mut jdtls = s("jdtls", "java", "Eclipse JDT Language Server", "jdtls", &[])
        // The import of a Gradle or Maven build runs the build tool.
        .code()
        .recipe("jdtls")
        .locate(Locate::Jdtls)
        .init(json!({ "settings": jdtls_settings() }))
        .settings(|name| section(&jdtls_settings(), name));
    jdtls.needs = Some(Java::V21);
    let mut kotlin_ls = s("kotlin-language-server", "kotlin", "Kotlin Language Server", "kotlin-language-server", &[])
        // It runs Gradle or Maven to learn the classpath of the project.
        .code()
        .hint("brew install kotlin-language-server");
    kotlin_ls.needs = Some(Java::V17);
    kotlin_ls.editor = Some(("fwcd.kotlin".into(), "server/bin/kotlin-language-server".into()));

    vec![
        // ---- TypeScript and JavaScript: the compiler that the app brings ---------------------------------
        s("typescript", "typescript", "TypeScript", "tsgo", &["--lsp", "--stdio"]).locate(Locate::Tsc),
        // The server of the TypeScript team's tsserver. It loads the TypeScript and the plugins of the repo, so it needs "shell".
        s("typescript-language-server", "typescript", "TypeScript Language Server", "typescript-language-server", &["--stdio"])
            .code()
            .init(json!({ "disableAutomaticTypingAcquisition": true }))
            .hint("npm install --global typescript-language-server typescript"),
        // ---- Python ---------------------------------------------------------------------------------------
        s("pyright", "python", "Pyright", "pyright-langserver", &["--stdio"])
            .pass(python_env)
            .recipe("pyright")
            .locate(Locate::Pyright),
        s("basedpyright", "python", "basedpyright", "basedpyright-langserver", &["--stdio"]).pass(python_env),
        // Jedi can load compiled modules, and plugins run in the server.
        s("pylsp", "python", "Python LSP Server", "pylsp", &[])
            .code()
            .pass(python_env)
            .hint("python3 -m pip install python-lsp-server"),
        s("jedi", "python", "Jedi Language Server", "jedi-language-server", &[]).code().pass(python_env),
        // ---- Swift, Go, Rust, R ---------------------------------------------------------------------------
        s("sourcekit", "swift", "SourceKit-LSP", "sourcekit-lsp", &[])
            .code()
            .pass(&["DEVELOPER_DIR", "TOOLCHAINS"])
            .hint("xcode-select --install"),
        s("gopls", "go", "gopls", "gopls", &["serve"])
            .code()
            // No downloads of modules or toolchains.
            .env(&[("GOTOOLCHAIN", "local"), ("GOPROXY", "off")])
            .pass(&["GOPATH", "GOROOT", "GOPRIVATE"])
            .hint("go install golang.org/x/tools/gopls@latest"),
        s("rust-analyzer", "rust", "rust-analyzer", "rust-analyzer", &[])
            .code()
            // No downloads, no toolchain installs, no build scripts and no procedural macros.
            .env(&[("CARGO_NET_OFFLINE", "true"), ("RUSTUP_AUTO_INSTALL", "0")])
            .pass(&["CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN"])
            .init(rust_settings())
            .settings(|name| if matches!(name, None | Some("rust-analyzer")) { rust_settings() } else { Value::Null })
            .recipe("rust-analyzer")
            .hint("rustup component add rust-analyzer"),
        s("r", "r", "R languageserver", "R", &["--no-echo", "--no-restore", "--no-save", "-e", "languageserver::run()"])
            .code()
            .pass(&["R_HOME", "R_LIBS_USER"])
            .hint("R -e 'install.packages(\"languageserver\")'"),
        // ---- Java and Kotlin: they need a Java to run ----------------------------------------------------
        jdtls,
        // The script of Homebrew; Moss starts the program of its folder, which has its own Java.
        s("kotlin-lsp", "kotlin", "Kotlin LSP (JetBrains)", "kotlin-lsp", &[])
            // Its caches and indexes go to the data folder of Moss, one for each repo (IntelliJ locks the
            // folder), and it sends no usage data.
            .args(|ctx| {
                vec![
                    "--stdio".into(),
                    format!("--system-path={}", data_dir(ctx, "kotlin-lsp", &[&ctx.repo_id]).display()),
                    "--data-sharing=none".into(),
                ]
            })
            .prepare(|ctx| make_private_dir(&data_dir(ctx, "kotlin-lsp", &[&ctx.repo_id])))
            // It runs Gradle or Maven to learn the classpath of the project.
            .code()
            .recipe("kotlin-lsp")
            .hint("brew install JetBrains/utils/kotlin-lsp"),
        // Found on this computer only: Moss gets the server of JetBrains.
        kotlin_ls,
        // ---- C, C++ and Objective-C ----------------------------------------------------------------------
        // No index of the project in a folder of the repo, and no file of precompiled headers in the temp folder:
        // clangd keeps both in memory.
        s("clangd", "cpp", "clangd", "clangd", &["--background-index=false", "--pch-storage=memory", "--log=error"])
            .recipe("clangd")
            .locate(Locate::Clangd)
            .hint("xcode-select --install"),
        // ---- Servers of other languages that are found, and not downloaded --------------------------------
        s("csharp-ls", "csharp", "csharp-ls", "csharp-ls", &[]).code().hint("dotnet tool install --global csharp-ls"),
        s("ruby-lsp", "ruby", "Ruby LSP", "ruby-lsp", &[]).code().hint("gem install ruby-lsp"),
        s("solargraph", "ruby", "Solargraph", "solargraph", &["stdio"]).code().hint("gem install solargraph"),
        s("intelephense", "php", "Intelephense", "intelephense", &["--stdio"]).hint("npm install --global intelephense"),
        s("phpactor", "php", "Phpactor", "phpactor", &["language-server"]).code().hint("brew install phpactor"),
        s("metals", "scala", "Metals", "metals", &[]).code().hint("cs install metals"),
        s("dart", "dart", "Dart analysis server", "dart", &["language-server", "--protocol=lsp"]).code().hint("brew install dart"),
        s("elixir-ls", "elixir", "ElixirLS", "elixir-ls", &[]).code().hint("brew install elixir-ls"),
        s("zls", "zig", "ZLS", "zls", &[]).hint("brew install zls"),
        s("haskell-language-server", "haskell", "Haskell Language Server", "haskell-language-server-wrapper", &["--lsp"])
            .code()
            .hint("ghcup install hls"),
        // ---- Servers that Moss can get: the files of a project and its config ------------------------------
        s("yaml-language-server", "yaml", "YAML Language Server", "yaml-language-server", &["--stdio"])
            .init(json!({ "settings": yaml_settings() }))
            .settings(|name| section(&yaml_settings(), name))
            .recipe("yaml-language-server")
            .bin("node_modules/.bin/yaml-language-server"),
        // Only schemas of files: the server asks for any other schema through the client, and Moss has no answer.
        s("vscode-json-language-server", "json", "JSON Language Server", "vscode-json-language-server", &["--stdio"])
            .init(json!({ "provideFormatter": true, "handledSchemaProtocols": ["file"] }))
            .settings(|name| section(&json_settings(), name))
            .recipe("vscode-langservers-extracted")
            .bin("node_modules/.bin/vscode-json-language-server"),
        s("vscode-html-language-server", "html", "HTML Language Server", "vscode-html-language-server", &["--stdio"])
            .init(json!({ "provideFormatter": true }))
            .recipe("vscode-langservers-extracted")
            .bin("node_modules/.bin/vscode-html-language-server"),
        s("vscode-css-language-server", "css", "CSS Language Server", "vscode-css-language-server", &["--stdio"])
            .init(json!({ "provideFormatter": true }))
            .recipe("vscode-langservers-extracted")
            .bin("node_modules/.bin/vscode-css-language-server"),
        s("bash-language-server", "shell", "Bash Language Server", "bash-language-server", &["start"])
            .recipe("bash-language-server")
            .bin("node_modules/.bin/bash-language-server"),
        s("docker-langserver", "dockerfile", "Dockerfile Language Server", "docker-langserver", &["--stdio"])
            .recipe("docker-langserver")
            .bin("node_modules/.bin/docker-langserver"),
        // A program with no Java inside. Its cache of schemas goes to a folder of Moss, not to the home of the user.
        s("lemminx", "xml", "XML Language Server", "lemminx", &[])
            .args(|ctx| vec![format!("-Dlemminx.workdir={}", data_dir(ctx, "lemminx", &[]).display()), "-Xmx1g".into()])
            .prepare(|ctx| make_private_dir(&data_dir(ctx, "lemminx", &[])))
            .init(json!({ "settings": xml_settings() }))
            .settings(|name| section(&xml_settings(), name))
            .recipe("lemminx"),
        // Taplo asks for a catalog of schemas when it starts, before it reads its settings.
        s("taplo", "toml", "Taplo", "taplo", &["lsp", "stdio"])
            .env(&NO_NETWORK)
            .settings(|name| section(&toml_settings(), name))
            .recipe("taplo"),
        // Its log and its meta files go to a folder of Moss, not to its own folder.
        s("lua-language-server", "lua", "Lua Language Server", "lua-language-server", &[])
            .args(|ctx| {
                vec![
                    format!("--logpath={}", data_dir(ctx, "lua-language-server", &["log"]).display()),
                    format!("--metapath={}", data_dir(ctx, "lua-language-server", &["meta"]).display()),
                ]
            })
            .prepare(|ctx| {
                make_private_dir(&data_dir(ctx, "lua-language-server", &["log"]))?;
                make_private_dir(&data_dir(ctx, "lua-language-server", &["meta"]))
            })
            .recipe("lua-language-server"),
        // It runs the terraform program to read the schema of the providers. It asks the registry of
        // modules for each module that a file names, and no setting stops that.
        s("terraform-ls", "terraform", "Terraform Language Server", "terraform-ls", &["serve"])
            .code()
            .env(&NO_NETWORK)
            .recipe("terraform-ls"),
        s("marksman", "markdown", "Marksman", "marksman", &["server"]).recipe("marksman"),
        s("svelteserver", "svelte", "Svelte Language Server", "svelteserver", &["--stdio"]).recipe("svelteserver"),
        s("vue-language-server", "vue", "Vue Language Server", "vue-language-server", &["--stdio"]).recipe("vue-language-server"),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::recipes;
    use crate::discover::LocatorOptions;
    use std::collections::{HashMap, HashSet};
    use std::os::unix::fs::PermissionsExt;

    fn locator(home: &Path) -> Arc<Locator> {
        Arc::new(Locator::new(LocatorOptions {
            user_home: home.to_path_buf(),
            home: home.join(".moss"),
            env: Some(HashMap::new()),
            applications: Some(vec![]),
            java_dirs: Some(vec![home.join("jvms")]),
            brew_prefixes: Some(vec![]),
            tools_dirs: Some(vec![]),
            ..Default::default()
        }))
    }

    fn program(path: &Path) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn the_table_covers_each_language_and_names_its_recipes() {
        let specs = builtin_servers();
        let ids: HashSet<_> = specs.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids.len(), specs.len(), "an id twice");
        for lang in crate::languages::all() {
            assert!(specs.iter().any(|s| s.language == lang.id), "no server for {}", lang.id);
        }
        for spec in &specs {
            assert!(crate::languages::def(&spec.language).is_some(), "{}", spec.id);
            if let Some(recipe) = &spec.recipe {
                let r = recipes().iter().find(|r| r.id == *recipe).unwrap_or_else(|| panic!("{}: {recipe}", spec.id));
                if let Some(bin) = &spec.bin {
                    assert!(bin.starts_with("node_modules/.bin/"), "{}", spec.id);
                    assert_eq!(r.source, crate::catalog::Source::Npm);
                }
            }
        }
    }

    #[test]
    fn servers_that_can_run_code_of_the_repo_are_marked() {
        let specs = builtin_servers();
        let marked: HashSet<_> = specs.iter().filter(|s| s.runs_repo_code).map(|s| s.id.as_str()).collect();
        for id in ["gopls", "rust-analyzer", "sourcekit", "r", "jdtls", "pylsp", "typescript-language-server", "terraform-ls", "dart", "ruby-lsp"] {
            assert!(marked.contains(id), "{id} runs code of the repo");
        }
        for id in ["typescript", "pyright", "clangd", "taplo", "yaml-language-server", "marksman", "zls"] {
            assert!(!marked.contains(id), "{id} does not");
        }
        let rust = specs.iter().find(|s| s.id == "rust-analyzer").unwrap();
        assert_eq!(rust.initialization_options.as_ref().unwrap()["procMacro"]["enable"], false);
        assert_eq!((rust.settings.as_ref().unwrap())(Some("rust-analyzer"), Path::new("/")), rust_settings());
        assert_eq!((rust.settings.as_ref().unwrap())(Some("other"), Path::new("/")), Value::Null);
    }

    #[test]
    fn settings_sections() {
        let y = yaml_settings();
        assert_eq!(section(&y, Some("yaml.schemaStore.enable")), json!(false));
        assert_eq!(section(&y, Some("yaml.nothing")), Value::Null);
        assert_eq!(section(&y, None), y);
    }

    #[test]
    fn a_program_in_a_folder_starts_as_it_is() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().canonicalize().unwrap();
        let loc = locator(&home);
        program(&home.join(".cargo/bin/gopls"));
        let spec = builtin_servers().into_iter().find(|s| s.id == "gopls").unwrap();
        let finder = Finder { loc: &loc, shell_dirs: &[], recipes: recipes(), node: None, tsc: None };
        let Some(Located::Launch(launch)) = locate_server(&spec, &finder) else { panic!("gopls is here") };
        assert_eq!(launch.file, home.join(".cargo/bin/gopls"));
        assert_eq!((launch.source, launch.from.as_str()), (SourceKind::Path, "Cargo"));
        let ctx = SpawnContext { home: home.clone(), repo_id: "r_x".into() };
        assert_eq!((launch.args)(&ctx), ["serve"]);
        let other = builtin_servers().into_iter().find(|s| s.id == "zls").unwrap();
        assert!(locate_server(&other, &finder).is_none());
    }

    #[test]
    fn a_server_of_npm_runs_with_node_and_waits_for_it() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().canonicalize().unwrap();
        let loc = locator(&home);
        let server = loc.servers_dir().join("yaml-language-server/2.0.0");
        program(&server.join("node_modules/yaml-language-server/bin/server.js"));
        std::fs::create_dir_all(server.join("node_modules/.bin")).unwrap();
        std::os::unix::fs::symlink("../yaml-language-server/bin/server.js", server.join("node_modules/.bin/yaml-language-server")).unwrap();
        std::fs::write(server.join("install.json"), "{}").unwrap();
        let spec = builtin_servers().into_iter().find(|s| s.id == "yaml-language-server").unwrap();
        let ctx = SpawnContext { home: home.clone(), repo_id: "r_x".into() };

        // A computer with no node: the finder finds nothing but the programs in the folder of the install.
        let no_node = Arc::new(Locator::new(LocatorOptions {
            user_home: home.clone(),
            home: home.join(".moss"),
            find: Some(Arc::new(|_| None)),
            env: Some(HashMap::new()),
            ..Default::default()
        }));
        let finder = Finder { loc: &no_node, shell_dirs: &[], recipes: recipes(), node: None, tsc: None };
        match locate_server(&spec, &finder) {
            Some(Located::Blocked(Blocked::Node { message, .. })) => assert!(message.contains("Node.js")),
            _ => panic!("no node here"),
        }
        let node = home.join("bin/node");
        program(&node);
        let finder = Finder { loc: &loc, shell_dirs: &[], recipes: recipes(), node: Some(&node), tsc: None };
        let Some(Located::Launch(launch)) = locate_server(&spec, &finder) else { panic!("node is here") };
        assert_eq!(launch.file, node);
        let args = (launch.args)(&ctx);
        assert!(args[0].ends_with("yaml-language-server/bin/server.js") && !args[0].contains(".bin"), "{args:?}");
        assert_eq!(args[1], "--stdio");
        assert_eq!((launch.source, launch.from.as_str(), launch.version.as_deref()), (SourceKind::Installed, "Moss", Some("2.0.0")));
    }

    #[test]
    fn a_server_that_needs_java_says_which_java_is_missing() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().canonicalize().unwrap();
        let loc = locator(&home);
        program(&home.join("bin/jdtls"));
        let spec = builtin_servers().into_iter().find(|s| s.id == "jdtls").unwrap();
        let shell = [home.join("bin")];
        let finder = Finder { loc: &loc, shell_dirs: &shell, recipes: recipes(), node: None, tsc: None };
        match locate_server(&spec, &finder) {
            Some(Located::Blocked(Blocked::Java { min, have, message, .. })) => {
                assert_eq!((min, have), (21, None));
                assert!(message.contains("No Java is on this computer"));
            }
            _ => panic!("no java here"),
        }
        let jdk = home.join("jvms/temurin-21.jdk/Contents/Home");
        program(&jdk.join("bin/java"));
        std::fs::write(jdk.join("release"), "JAVA_VERSION=\"21.0.5\"\n").unwrap();
        loc.forget();
        let Some(Located::Launch(launch)) = locate_server(&spec, &finder) else { panic!("java is here") };
        assert_eq!(launch.env, vec![("JAVA_HOME".to_owned(), jdk.to_string_lossy().into_owned())]);
        assert_eq!(launch.file, home.join("bin/jdtls"));
    }

    #[test]
    fn the_compiler_that_the_app_brings_comes_first() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().canonicalize().unwrap();
        let loc = locator(&home);
        let spec = builtin_servers().into_iter().find(|s| s.id == "typescript").unwrap();
        let finder = Finder { loc: &loc, shell_dirs: &[], recipes: recipes(), node: None, tsc: None };
        assert!(locate_server(&spec, &finder).is_none());
        let tsc = home.join("Moss.app/tsc");
        program(&tsc);
        let finder = Finder { loc: &loc, shell_dirs: &[], recipes: recipes(), node: None, tsc: Some(&tsc) };
        let Some(Located::Launch(launch)) = locate_server(&spec, &finder) else { panic!("tsc is here") };
        assert_eq!(launch.from, "built into Moss");
        let ctx = SpawnContext { home, repo_id: "r_x".into() };
        assert_eq!((launch.args)(&ctx), ["--lsp", "--stdio"]);
    }
}
