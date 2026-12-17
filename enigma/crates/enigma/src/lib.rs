//! Enigma, the engine of Moss. `build` makes the core and registers the calls
//! of every module. A host (Moss.app, or the dev server) carries the calls and
//! the events between Enigma and the screens of Moss.

pub use enigma_core::*;
pub use enigma_net::{MemoryVault, Vault};
use std::path::PathBuf;
use std::sync::{Arc, RwLock};

/// What a host chooses for the modules.
#[derive(Default)]
pub struct Modules {
    /// The native TypeScript compiler (`tsc` of TypeScript 7) that serves as the built-in
    /// language server of TypeScript and JavaScript. Moss.app ships one.
    pub tsc: Option<PathBuf>,
    /// The vault of secrets. None: the Keychain of macOS. The dev server and the tests give a
    /// vault in memory, so they never touch your Keychain.
    pub vault: Option<Arc<dyn Vault>>,
    /// The ports of the other servers of Enigma on this computer (the dev server), so that no
    /// web request of a project can reach them.
    pub own_ports: Vec<u16>,
    /// Test hooks of the dev server (None for Moss.app): other options for the language servers
    /// (a fake server, recipes, a downloader, a locator), for Jupyter (where kernels are found,
    /// the time to boot) and for the web module (the VS Code programs, the TLS roots). Where an
    /// override also has `tsc`, `vault` or `own_ports`, the fields above fill in what it leaves out.
    pub lsp: Option<enigma_lsp::LspOptions>,
    pub jupyter: Option<enigma_jupyter::Options>,
    pub net: Option<enigma_net::NetOptions>,
    /// Test hook of the dev server: where the programs of the assistants are (a stand-in for each,
    /// and no search outside them). None: the PATH of Enigma and the usual install folders.
    pub assist: Option<enigma_assist::Programs>,
    /// Test hook of the dev server: the files of the gallery of extensions, and the key of their signatures.
    pub ext: Option<enigma_ext::ExtOptions>,
}

/// The engine with all its modules.
pub fn build(options: CoreOptions) -> Result<Engine> {
    build_with(options, Modules::default(), |_, _| {})
}

/// The engine with all its modules, and the calls that the host adds.
///
/// A host has calls of its own: Moss.app opens a link in your browser
/// (`app.openUrl`), and the dev server sets the next folder of the chooser
/// (`devserver.chooseNext`). `extra` registers them after the modules. A name
/// that a module has registered already panics at the start (`Registry::add`),
/// so a host cannot take the place of a call of Enigma by mistake.
///
/// The host calls `engine.core().shutdown(..)` when it ends: every module then
/// stops the processes that it started.
pub fn build_with(
    options: CoreOptions,
    modules: Modules,
    extra: impl FnOnce(&mut Registry, &Arc<Core>),
) -> Result<Engine> {
    let core = Core::new(options)?;
    let mut r = Registry::new();
    enigma_core::sys::register(&mut r);
    enigma_fs::register(&mut r, &core);
    let git = enigma_git::register(&mut r, &core);
    // The commit guard of the screens; `git.commit` runs the same guard again.
    let guard = enigma_git::register_dev_guard(&mut r, &core);
    let terms = enigma_term::register(&mut r, &core);
    let mut lsp_options = modules.lsp.unwrap_or_default();
    if lsp_options.tsc.is_none() {
        lsp_options.tsc = modules.tsc;
    }
    let lsp = enigma_lsp::register_with(&mut r, &core, lsp_options);
    let debug = enigma_debug::register(&mut r, &core);
    let jupyter = enigma_jupyter::register_with(&mut r, &core, modules.jupyter.unwrap_or_default());
    // The dev checks: env doctor, Gauge, the reach of a change, the Java model, the security check.
    // Gauge measures the programs that the debugger and the kernels run for a project.
    enigma_dev::register(
        &mut r,
        &core,
        Arc::new(Neighbours { terms: terms.clone(), debug: debug.clone(), jupyter: jupyter.clone() }),
    );
    // One vault of secrets for the whole engine: Pulse, the assistants and the masks share it.
    let mut net_options = modules.net.unwrap_or_default();
    let vault: Arc<dyn Vault> = net_options
        .vault
        .take()
        .or(modules.vault)
        .unwrap_or_else(|| Arc::new(enigma_net::KeychainVault::new()));
    net_options.vault = Some(vault.clone());
    net_options.own_ports.extend(modules.own_ports);
    let net = enigma_net::register_with(&mut r, &core, net_options);
    // The assistants: Claude, ChatGPT (Codex) and Antigravity. Sign-in and installs run in task terminals.
    let mut assist_options = enigma_assist::Options::new(vault.clone(), terms.clone());
    assist_options.programs = modules.assist;
    enigma_assist::register_with(&mut r, &core, assist_options);
    // The extensions: the store and what is installed.
    let mut ext_options = modules.ext.unwrap_or_default();
    ext_options.servers = Some(lsp.manager().clone());
    ext_options.runs = Some(debug.debug.clone());
    enigma_ext::register(&mut r, &core, ext_options);
    // Running a project: its tasks, ports and containers, Gusto's launch path and the local cloud.
    // The logs of containers hide the secrets of the vault; `run.ports` sees the ports of the shells.
    let (masks_of, terminals) = (net.clone(), terms.clone());
    enigma_run::register_with(
        &mut r,
        &core,
        terms.clone(),
        enigma_run::RunOptions {
            search_dirs: None,
            mask: Some(Arc::new(move || {
                let net = masks_of.clone();
                Box::pin(async move {
                    let m = net.masker().await;
                    Arc::new(move |text: &str| m.mask(text)) as enigma_run::MaskFn
                })
            })),
            terminals: Some(Arc::new(move |repo: Option<String>| {
                let list = terminals.list(repo.as_deref());
                Box::pin(async move { list })
            })),
        },
    );

    // The values of your secrets never show in the output of a debug run, a test run or a kernel.
    let values = {
        let vault = vault.clone();
        move || enigma_assist::util::vault_values(&*vault)
    };
    debug.set_masks(Arc::new(enigma_debug::FnMasks(values.clone())));
    // A commit that has the value of a secret stops, in any form that the masks know.
    let finder: enigma_git::SecretFinder = {
        let values = values.clone();
        Arc::new(move || {
            let masker = enigma_net::Masker::new(&values());
            Box::new(move |text: &str| masker.mask(text) != text)
        })
    };
    git.set_secret_finder(finder.clone());
    guard.set_secret_finder(finder);
    let masks = Arc::new(VaultMasks { values: Box::new(values), cache: RwLock::new(None) });
    jupyter.set_masker(masks.clone());
    masks.follow(&core);

    core.on_shutdown(move || {
        let (terms, lsp, debug, jupyter, net) = (terms.clone(), lsp.clone(), debug.clone(), jupyter.clone(), net.clone());
        Box::pin(async move {
            terms.shutdown();
            net.shutdown();
            lsp.shutdown().await;
            debug.shutdown().await;
            jupyter.close_all().await;
        })
    });
    extra(&mut r, &core);
    Ok(Engine::new(core, r))
}

/// What Gauge sees of the other modules: the terminals, the debug and test runs, and the Jupyter
/// kernels of a project.
struct Neighbours {
    terms: Arc<enigma_term::Terms>,
    debug: Arc<enigma_debug::Debugger>,
    jupyter: Arc<enigma_jupyter::Jupyter>,
}

impl enigma_dev::Neighbours for Neighbours {
    fn processes(&self, repo_id: &str) -> Vec<enigma_dev::ProcessRoot> {
        use enigma_dev::{ProcessKind, ProcessRoot};
        let tests = self.debug.tests.pids(repo_id).into_iter().map(|(_, pid)| ProcessRoot {
            kind: ProcessKind::Test,
            label: "tests".into(),
            pid,
        });
        let kernels = self
            .jupyter
            .list(Some(repo_id))
            .into_iter()
            .filter(|k| k.state != enigma_jupyter::State::Dead)
            .filter_map(|k| Some(ProcessRoot { kind: ProcessKind::Kernel, label: k.display_name, pid: k.pid? }));
        let runs = self.debug.debug.pids(repo_id).into_iter().map(|(_, pid, language, _)| ProcessRoot {
            kind: ProcessKind::Debug,
            label: language.as_str().to_owned(),
            pid,
        });
        // The shells and tasks that run, with their title (never their command line).
        let listed = self.terms.list(Some(repo_id));
        let shells: Vec<ProcessRoot> = listed["terminals"]
            .as_array()
            .map(|all| {
                all.iter()
                    .filter(|t| t["state"] == "running")
                    .filter_map(|t| {
                        let pid = u32::try_from(t["pid"].as_u64()?).ok()?;
                        let label = t["title"].as_str().unwrap_or("terminal").to_owned();
                        Some(ProcessRoot { kind: ProcessKind::Terminal, label, pid })
                    })
                    .collect()
            })
            .unwrap_or_default();
        tests.chain(kernels).chain(runs).chain(shells).collect()
    }

    fn debug_runs(&self, repo_id: &str) -> Vec<enigma_dev::DebugRun> {
        self.debug
            .debug
            .pids(repo_id)
            .into_iter()
            .map(|(id, pid, _, program)| enigma_dev::DebugRun { id, program, pid })
            .collect()
    }

    fn runtime_metrics(&self, repo_id: &str, run_id: &str) -> BoxFuture<Option<enigma_dev::RuntimeMetrics>> {
        let (debug, repo_id, run_id) = (self.debug.clone(), repo_id.to_owned(), run_id.to_owned());
        Box::pin(async move {
            let m = debug.debug.metrics(&run_id, &repo_id).await.ok().flatten()?;
            Some(enigma_dev::RuntimeMetrics {
                loop_delay_ms: m.loop_delay_ms.map(|d| enigma_dev::LoopDelay { p50: d.p50, p99: d.p99, max: d.max }),
                loop_use: m.loop_use,
                gc_share: m.gc_share,
                heap_mb: m.heap_mb,
                rss_mb: m.rss_mb,
                threads: m.threads,
                requests: m.requests,
                cpu_ms: m.cpu_ms,
            })
        })
    }
}

/// The masks of the vault for the output of kernels. They are read from the vault at their first
/// use, not at the start (a read of the Keychain can show a dialog), and again after a secret changes.
struct VaultMasks {
    values: Box<dyn Fn() -> Vec<String> + Send + Sync>,
    cache: RwLock<Option<enigma_net::Masker>>,
}

impl VaultMasks {
    /// Read the vault again after `secret.changed`.
    fn follow(self: &Arc<Self>, core: &Arc<Core>) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let (masks, mut events) = (Arc::downgrade(self), core.bus.subscribe());
        runtime.spawn(async move {
            loop {
                match events.recv().await {
                    Ok(frame) if frame.event == "secret.changed" => {
                        let Some(masks) = masks.upgrade() else { return };
                        *masks.cache.write().unwrap_or_else(|e| e.into_inner()) = None;
                    }
                    Ok(_) | Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return,
                }
            }
        });
    }
}

impl enigma_jupyter::Masker for VaultMasks {
    fn mask(&self, text: &str) -> String {
        if let Some(m) = self.cache.read().unwrap_or_else(|e| e.into_inner()).as_ref() {
            return m.mask(text);
        }
        let m = enigma_net::Masker::new(&(self.values)());
        let out = m.mask(text);
        *self.cache.write().unwrap_or_else(|e| e.into_inner()) = Some(m);
        out
    }
}
