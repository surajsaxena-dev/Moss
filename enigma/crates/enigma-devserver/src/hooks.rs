//! The test hooks of the dev server: `--test-hooks <file.json>`.
//!
//! A test of the screens needs some things that Moss.app never has: a fake language
//! server, the recipe of a download with a file that the test serves, a finder of Java
//! that sees only the test's home, the place where Jupyter looks for kernels, the VS Code
//! programs of a test. The harness writes them in one JSON file, and the dev server turns
//! them into the options of the modules (`enigma::Modules`).
//!
//! Only the dev server reads this file. Moss.app has no such argument, and no code of the
//! app names this crate.
//!
//! ```json
//! {
//!   "lsp": {
//!     "extraServers": [{ "id": "fake-java", "language": "java", "label": "Fake Java",
//!                        "program": "fake-lsp", "args": ["/path/fake-lsp.mjs"], "runsRepoCode": false,
//!                        "env": { "NAME": "value" } }],
//!     "recipes": [ /* the recipes of the catalog, in the same JSON form */ ],
//!     "download": { "files": { "https://host/file.tar.gz": "/path/on/disk" }, "steps": 4, "stepMs": 400 },
//!     "locator": { "userHome": "..", "home": "..", "env": {}, "find": { "fake-lsp": "/path/to/node" },
//!                  "platform": "darwin", "arch": "arm64", "applications": [], "javaDirs": [],
//!                  "brewPrefixes": [], "toolsDirs": [] },
//!     "maxUnpackBytes": 1000000, "maxUnpackFiles": 100
//!   },
//!   "jupyter": { "specEnv": { "home": "..", "path": [".."], "jupyterDataDir": "..",
//!                             "jupyterPath": [], "xdgDataHome": ".." }, "bootMs": 75000 },
//!   "net": { "vscode": { "searchDirs": [".."], "codePaths": [".."], "ports": [7340] },
//!            "tlsRoots": ["/path/ca.pem"] },
//!   "ext": { "download": { "files": { "https://open-vsx.org/api/..": "/path" } }, "keyId": "..", "key": "<hex>" },
//!   "assist": { "home": "..", "claude": "/path/fake-claude", "codex": null, "agy": null,
//!               "pathVar": "", "onlyPath": true }
//! }
//! ```
//!
//! Each key is optional. A key that is not there leaves the module with its normal options.
//! An unknown key is an error, so a typo in a test does not pass in silence.

use enigma::Modules;
use enigma_lsp::catalog::Recipe;
use enigma_lsp::discover::{FindFn, Locator, LocatorOptions};
use enigma_lsp::{DownloadOptions, Downloaded, Downloader, LspOptions, ServerSpec};
use serde::Deserialize;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// What the file sets, as options of the modules. It is empty when no file was given.
#[derive(Default)]
pub struct Hooks {
    lsp: Option<LspOptions>,
    jupyter: Option<enigma_jupyter::Options>,
    net: Option<enigma_net::NetOptions>,
    assist: Option<enigma_assist::Programs>,
    ext: Option<enigma_ext::ExtOptions>,
}

impl Hooks {
    /// Read the file of the test hooks.
    pub fn load(path: &Path) -> Result<Self, String> {
        let text = std::fs::read_to_string(path).map_err(|e| format!("--test-hooks {}: {e}", path.display()))?;
        Self::parse(&text).map_err(|e| format!("--test-hooks {}: {e}", path.display()))
    }

    pub fn parse(text: &str) -> Result<Self, String> {
        let file: File = serde_json::from_str(text).map_err(|e| e.to_string())?;
        Ok(Self {
            lsp: file.lsp.map(Lsp::options).transpose()?,
            jupyter: file.jupyter.map(Jupyter::options),
            net: file.net.map(Net::options).transpose()?,
            assist: file.assist.map(Assist::programs),
            ext: file.ext.map(Ext::options).transpose()?,
        })
    }

    /// Put the options in the modules of the engine.
    pub fn apply(self, modules: &mut Modules) {
        modules.lsp = self.lsp;
        modules.jupyter = self.jupyter;
        modules.net = self.net;
        modules.assist = self.assist;
        modules.ext = self.ext;
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct File {
    lsp: Option<Lsp>,
    jupyter: Option<Jupyter>,
    net: Option<Net>,
    assist: Option<Assist>,
    ext: Option<Ext>,
}

// ---- Extensions -----------------------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Ext {
    download: Download,
    key_id: String,
    /// The public key of the test (Ed25519), as 64 hexadecimal letters.
    key: String,
}

impl Ext {
    fn options(self) -> Result<enigma_ext::ExtOptions, String> {
        let bytes: Option<Vec<u8>> = (0..self.key.len() / 2).map(|i| u8::from_str_radix(self.key.get(i * 2..i * 2 + 2)?, 16).ok()).collect();
        let key: [u8; 32] = bytes.and_then(|b| b.try_into().ok()).ok_or("ext.key must be 64 hexadecimal letters")?;
        Ok(enigma_ext::ExtOptions { download: Some(self.download.downloader()), key: Some((self.key_id, key)), ..Default::default() })
    }
}

// ---- Language servers ---------------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Lsp {
    #[serde(default)]
    extra_servers: Vec<Server>,
    recipes: Option<Vec<Recipe>>,
    download: Option<Download>,
    locator: Option<Find>,
    max_unpack_bytes: Option<u64>,
    max_unpack_files: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Server {
    id: String,
    language: String,
    label: String,
    program: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    runs_repo_code: bool,
    #[serde(default)]
    env: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Download {
    /// The file to serve for each address.
    files: HashMap<String, PathBuf>,
    /// The download comes in this many steps, so a screen has time to show them.
    #[serde(default = "four")]
    steps: u64,
    #[serde(default = "pause")]
    step_ms: u64,
}

fn four() -> u64 {
    4
}

fn pause() -> u64 {
    400
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Find {
    user_home: PathBuf,
    home: PathBuf,
    /// The environment variables of the finder. None: the ones of this process.
    env: Option<HashMap<String, String>>,
    /// The programs that the finder knows by name, with the file of each.
    #[serde(default)]
    find: HashMap<String, PathBuf>,
    platform: Option<String>,
    arch: Option<String>,
    applications: Option<Vec<PathBuf>>,
    java_dirs: Option<Vec<PathBuf>>,
    brew_prefixes: Option<Vec<PathBuf>>,
    tools_dirs: Option<Vec<PathBuf>>,
}

impl Lsp {
    fn options(self) -> Result<LspOptions, String> {
        let extra_servers = self
            .extra_servers
            .into_iter()
            .map(|s| {
                let args: Vec<&str> = s.args.iter().map(String::as_str).collect();
                let mut spec = ServerSpec::new(&s.id, &s.language, &s.label, &s.program, &args);
                spec.runs_repo_code = s.runs_repo_code;
                spec.env = s.env.into_iter().collect();
                spec
            })
            .collect();
        Ok(LspOptions {
            extra_servers,
            recipes: self.recipes,
            download: self.download.map(Download::downloader),
            locator: self.locator.map(|l| Arc::new(l.locator())),
            max_unpack_bytes: self.max_unpack_bytes,
            max_unpack_files: self.max_unpack_files,
            ..Default::default()
        })
    }
}

impl Download {
    /// The downloader of a test: no network. It reads the file that the test named for the address, and gives it in steps.
    fn downloader(self) -> Downloader {
        let files = Arc::new(self.files);
        let steps = self.steps.max(1);
        let pause = Duration::from_millis(self.step_ms);
        Arc::new(move |url: String, dest: PathBuf, options: DownloadOptions| {
            let files = files.clone();
            Box::pin(async move {
                let Some(source) = files.get(&url) else {
                    return Err(enigma::EngineError::unavailable(format!("The test has no file for {url}.")));
                };
                let bytes = tokio::fs::read(source)
                    .await
                    .map_err(|e| enigma::EngineError::unavailable(format!("The test file of {url}: {e}")))?;
                let total = bytes.len() as u64;
                for i in 1..=steps {
                    tokio::time::sleep(pause).await;
                    (options.on_progress)(total * i / steps, Some(total));
                }
                tokio::fs::write(&dest, &bytes)
                    .await
                    .map_err(|e| enigma::EngineError::internal(format!("The test download: {e}")))?;
                let digest = ring::digest::digest(&ring::digest::SHA256, &bytes);
                Ok(Downloaded { sha256: crate::hex(digest.as_ref()), bytes: total })
            })
        })
    }
}

impl Find {
    fn locator(self) -> Locator {
        let find: Option<FindFn> = if self.find.is_empty() {
            None
        } else {
            let known = self.find;
            Some(Arc::new(move |program: &str| known.get(program).cloned()))
        };
        Locator::new(LocatorOptions {
            user_home: self.user_home,
            home: self.home,
            find,
            env: self.env,
            platform: self.platform,
            arch: self.arch,
            applications: self.applications,
            java_dirs: self.java_dirs,
            brew_prefixes: self.brew_prefixes,
            tools_dirs: self.tools_dirs,
        })
    }
}

// ---- Jupyter ---------------------------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Jupyter {
    spec_env: Option<SpecEnv>,
    boot_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SpecEnv {
    home: PathBuf,
    #[serde(default)]
    path: Vec<PathBuf>,
    jupyter_data_dir: Option<PathBuf>,
    #[serde(default)]
    jupyter_path: Vec<PathBuf>,
    xdg_data_home: Option<PathBuf>,
}

impl Jupyter {
    fn options(self) -> enigma_jupyter::Options {
        enigma_jupyter::Options {
            spec_env: self.spec_env.map(|e| enigma_jupyter::SpecEnv {
                home: e.home,
                path: e.path,
                jupyter_data_dir: e.jupyter_data_dir,
                jupyter_path: e.jupyter_path,
                xdg_data_home: e.xdg_data_home,
            }),
            boot: self.boot_ms.map(Duration::from_millis),
        }
    }
}

// ---- Web requests and VS Code ------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Net {
    vscode: Option<VsCode>,
    /// PEM files of roots that a request trusts besides those of the system.
    #[serde(default)]
    tls_roots: Vec<PathBuf>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct VsCode {
    search_dirs: Option<Vec<PathBuf>>,
    code_paths: Option<Vec<PathBuf>>,
    ports: Option<Vec<u16>>,
}

impl Net {
    fn options(self) -> Result<enigma_net::NetOptions, String> {
        let mut extra_roots = Vec::new();
        for path in &self.tls_roots {
            let pem = std::fs::read(path).map_err(|e| format!("tlsRoots {}: {e}", path.display()))?;
            extra_roots.push(reqwest::Certificate::from_pem(&pem).map_err(|e| format!("tlsRoots {}: {e}", path.display()))?);
        }
        let vscode = self
            .vscode
            .map(|v| enigma_net::VsCodeOptions { search_dirs: v.search_dirs, code_paths: v.code_paths, ports: v.ports })
            .unwrap_or_default();
        Ok(enigma_net::NetOptions { tls: enigma_net::TlsOptions { extra_roots }, vscode, ..Default::default() })
    }
}

// ---- Assistants ----------------------------------------------------------------------------------------

/// Where the programs of the assistants are. A test gives a stand-in for each, and a PATH that
/// has none of the real ones (`only_path`: no search in the install folders of this Mac).
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Assist {
    /// The home folder of the programs (their config folders are in it): a folder of the test.
    home: PathBuf,
    claude: Option<PathBuf>,
    codex: Option<PathBuf>,
    agy: Option<PathBuf>,
    /// The PATH to search for a program that is not named. None: the PATH of the dev server.
    path_var: Option<String>,
    #[serde(default)]
    only_path: bool,
}

impl Assist {
    fn programs(self) -> enigma_assist::Programs {
        enigma_assist::Programs {
            home: self.home,
            claude: self.claude,
            codex: self.codex,
            agy: self.agy,
            path_var: self.path_var,
            only_path: self.only_path,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    type Steps = Arc<std::sync::Mutex<Vec<(u64, Option<u64>)>>>;

    #[test]
    fn a_file_sets_the_options_of_the_modules() {
        let hooks = Hooks::parse(
            r#"{
              "lsp": {
                "extraServers": [{"id":"fake","language":"java","label":"Fake","program":"fake-lsp","args":["a.mjs"],"env":{"A":"b"}}],
                "download": {"files": {"https://x.test/f": "/nowhere"}, "steps": 2, "stepMs": 1},
                "locator": {"userHome": "/u", "home": "/h", "env": {}, "find": {"fake-lsp": "/bin/node"}, "javaDirs": []},
                "maxUnpackFiles": 7
              },
              "jupyter": {"specEnv": {"home": "/u", "path": ["/bin"]}, "bootMs": 5},
              "net": {"vscode": {"searchDirs": ["/bin"], "ports": [7340]}},
              "assist": {"home": "/u", "claude": "/bin/fake-claude", "pathVar": "", "onlyPath": true}
            }"#,
        )
        .unwrap();
        let lsp = hooks.lsp.unwrap();
        assert_eq!(lsp.extra_servers.len(), 1);
        assert_eq!(lsp.extra_servers[0].id, "fake");
        assert_eq!(lsp.extra_servers[0].env, vec![("A".to_owned(), "b".to_owned())]);
        assert!(lsp.download.is_some() && lsp.locator.is_some());
        assert_eq!(lsp.max_unpack_files, Some(7));
        let jupyter = hooks.jupyter.unwrap();
        assert_eq!(jupyter.boot, Some(Duration::from_millis(5)));
        assert_eq!(jupyter.spec_env.unwrap().path, vec![PathBuf::from("/bin")]);
        let net = hooks.net.unwrap();
        assert_eq!(net.vscode.ports, Some(vec![7340]));
        let programs = hooks.assist.unwrap();
        assert_eq!(programs.claude, Some(PathBuf::from("/bin/fake-claude")));
        assert!(programs.only_path && programs.codex.is_none());
        assert_eq!(programs.home, PathBuf::from("/u"));
    }

    #[test]
    fn an_empty_file_changes_nothing_and_a_typo_is_an_error() {
        let hooks = Hooks::parse("{}").unwrap();
        assert!(hooks.lsp.is_none() && hooks.jupyter.is_none() && hooks.net.is_none() && hooks.assist.is_none());
        assert!(Hooks::parse(r#"{"lspp": {}}"#).is_err());
        assert!(Hooks::parse(r#"{"lsp": {"extraServer": []}}"#).is_err());
        assert!(Hooks::parse("not json").is_err());
        assert!(Hooks::load(Path::new("/nowhere/hooks.json")).is_err());
    }

    #[tokio::test]
    async fn the_test_download_gives_a_file_in_steps_and_refuses_an_unknown_address() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("file");
        std::fs::write(&source, b"hello archive").unwrap();
        let hooks = Hooks::parse(&format!(
            r#"{{"lsp": {{"download": {{"files": {{"https://x.test/f": {:?}}}, "steps": 3, "stepMs": 1}}}}}}"#,
            source.to_string_lossy()
        ))
        .unwrap();
        let download = hooks.lsp.unwrap().download.unwrap();
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let record = seen.clone();
        let options = |seen: Steps| DownloadOptions {
            hosts: enigma_lsp::Hosts::Catalog,
            max_bytes: 1000,
            cancel: Default::default(),
            on_progress: Arc::new(move |done, total| seen.lock().unwrap().push((done, total))),
        };
        let dest = dir.path().join("dest");
        let got = download("https://x.test/f".into(), dest.clone(), options(record)).await.unwrap();
        assert_eq!(got.bytes, 13);
        assert_eq!(std::fs::read(&dest).unwrap(), b"hello archive");
        assert_eq!(seen.lock().unwrap().len(), 3);
        assert_eq!(seen.lock().unwrap().last(), Some(&(13, Some(13))));
        assert_eq!(got.sha256.len(), 64);
        let refused = download("https://x.test/other".into(), dir.path().join("d2"), options(Default::default())).await;
        assert!(refused.is_err());
    }
}
