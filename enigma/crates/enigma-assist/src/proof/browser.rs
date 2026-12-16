//! The browser run: the dev server of the copy, and a headless Chrome that looks at its pages.
//!
//! Chrome gets a new profile in the folder of the run. Its traffic goes to a proxy that does
//! not exist, only the host of the dev server resolves, and the DevTools Fetch domain fails
//! each request to another origin. The pages stay in `shots`, 24 hours.

use super::cdp::{Cdp, Event};
use super::*;
use std::collections::HashMap;
use tokio::io::AsyncWriteExt;
use tokio::sync::Notify;

const SERVE: Duration = Duration::from_secs(60);
const LOAD: Duration = Duration::from_secs(20);
const MAX_CONSOLE: usize = 50;
const MAX_ERRORS: usize = 50;
const MAX_REQUESTS: usize = 100;
const MAX_TEXT: usize = 500;
const VIEWPORT: (u32, u32) = (1280, 800);
/// A proxy that does not exist: the other traffic of Chrome dies there.
const DEAD_PROXY: &str = "http://127.0.0.1:9";

/// Find the Chrome of the computer. `MOSS_CHROME` names another file, "auto" searches (the
/// default) and "off" gives no Chrome.
pub(super) fn find_chrome() -> Option<PathBuf> {
    let given = std::env::var("MOSS_CHROME").ok();
    match given.as_deref() {
        Some("off") => return None,
        Some(path) if path != "auto" && !path.is_empty() => {
            let p = PathBuf::from(path);
            return p.exists().then_some(p);
        }
        _ => {}
    }
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default();
    let mut candidates = Vec::new();
    for base in [PathBuf::from("/Applications"), home.join("Applications")] {
        candidates.push(base.join("Google Chrome.app/Contents/MacOS/Google Chrome"));
        candidates.push(base.join("Chromium.app/Contents/MacOS/Chromium"));
        candidates.push(base.join("Microsoft Edge.app/Contents/MacOS/Microsoft Edge"));
    }
    candidates.into_iter().find(|c| {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(c).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    })
}

/// The flags of the Chrome of a proof run: no network but the origin of the dev server.
fn chrome_flags(url: &ProofUrl) -> Vec<String> {
    let host = url.hostname.trim_start_matches('[').trim_end_matches(']');
    [
        "--headless=new",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-default-apps",
        "--disable-sync",
        "--disable-gpu",
        "--hide-scrollbars",
        "--mute-audio",
        "--force-color-profile=srgb",
        "--use-mock-keychain",
        "--password-store=basic",
        "--disable-features=Translate,MediaRouter,OptimizationHints,AutofillServerCommunication",
        // All traffic goes to a proxy that does not exist, also to the other ports of this
        // computer (WebSockets too). Only the host and port of the dev server go direct.
        &format!("--proxy-server={DEAD_PROXY}"),
        &format!("--proxy-bypass-list=<-loopback>;{}", url.host()),
        // Only the host of the dev server resolves.
        &format!("--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE {host}"),
        // WebRTC sends no UDP outside the proxy.
        "--webrtc-ip-handling-policy=disable_non_proxied_udp",
    ]
    .iter()
    .map(|s| (*s).to_owned())
    .collect()
}

/// Requests that a page may make: its own origin, and data, blob and about URLs.
fn allowed_request(url: &str, origin: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    if ["data:", "blob:", "about:"].iter().any(|p| lower.starts_with(p)) {
        return true;
    }
    url == origin || url.strip_prefix(origin).is_some_and(|rest| rest.starts_with(['/', '?', '#']))
}

/// The size of a PNG image, from its IHDR chunk.
fn png_size(png: &[u8]) -> (u32, u32) {
    if png.len() < 24 || &png[12..16] != b"IHDR" {
        return (0, 0);
    }
    (u32::from_be_bytes([png[16], png[17], png[18], png[19]]), u32::from_be_bytes([png[20], png[21], png[22], png[23]]))
}

/// True when an HTTP server answers at the address, with any status.
async fn answers(url: &ProofUrl, wait: Duration) -> bool {
    let host = url.hostname.trim_start_matches('[').trim_end_matches(']').to_owned();
    let attempt = async {
        let mut s = tokio::net::TcpStream::connect((host.as_str(), url.port)).await.ok()?;
        let request = format!("GET {} HTTP/1.1\r\nHost: {}\r\nUser-Agent: Moss proof\r\nConnection: close\r\n\r\n", url.path, url.host());
        s.write_all(request.as_bytes()).await.ok()?;
        let mut first = [0u8; 1];
        let n = tokio::io::AsyncReadExt::read(&mut s, &mut first).await.ok()?;
        (n > 0).then_some(())
    };
    tokio::time::timeout(wait, attempt).await.ok().flatten().is_some()
}

#[derive(Default)]
struct Current {
    session: Option<String>,
    page: Option<usize>,
    urls: HashMap<String, String>,
}

type Shared = Arc<Mutex<Current>>;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Clone, Copy)]
enum List {
    Console,
    Errors,
}

fn note(run: &Run, page: usize, list: List, text: &str, max: usize) {
    let mut st = run.st();
    let Some(p) = st.pages.get_mut(page) else { return };
    let target = match list {
        List::Console => &mut p.console,
        List::Errors => &mut p.errors,
    };
    if target.len() < max {
        target.push(crate::util::cut(&run.masker.mask(text), MAX_TEXT));
    }
}

fn add_request(run: &Run, page: usize, url: &str, reason: &str) {
    let mut st = run.st();
    let Some(p) = st.pages.get_mut(page) else { return };
    if p.requests.len() < MAX_REQUESTS {
        p.requests.push(RequestInfo { url: crate::util::cut(&run.masker.mask(url), MAX_TEXT), reason: reason.to_owned() });
    }
}

/// What a page tells: console errors, exceptions and requests that failed.
fn on_page_event(run: &Run, page: usize, urls: &mut HashMap<String, String>, e: &Event) {
    let p = &e.params;
    let text_of = |v: &Value| v.as_str().map(str::to_owned);
    match e.method.as_str() {
        "Runtime.consoleAPICalled" => {
            let kind = p["type"].as_str().unwrap_or("");
            if kind != "error" && kind != "assert" {
                return;
            }
            let args = p["args"].as_array().cloned().unwrap_or_default();
            let text = args
                .iter()
                .map(|a| match (&a["value"], &a["description"]) {
                    (Value::String(s), _) => s.clone(),
                    (Value::Null, Value::String(d)) => d.clone(),
                    (Value::Null, _) => String::new(),
                    (v, _) => v.to_string(),
                })
                .collect::<Vec<_>>()
                .join(" ");
            note(run, page, List::Console, if text.is_empty() { "An error." } else { &text }, MAX_CONSOLE);
        }
        "Log.entryAdded" => {
            let entry = &p["entry"];
            let text = text_of(&entry["text"]).unwrap_or_default();
            // A request that Moss blocked is in the requests of the page.
            if entry["level"] == "error" && !text.contains("ERR_BLOCKED_BY_CLIENT") {
                note(run, page, List::Console, if text.is_empty() { "An error." } else { &text }, MAX_CONSOLE);
            }
        }
        "Runtime.exceptionThrown" => {
            let d = &p["exceptionDetails"];
            let text = text_of(&d["exception"]["description"]).or_else(|| text_of(&d["text"])).unwrap_or_else(|| "An exception.".to_owned());
            note(run, page, List::Errors, &text, MAX_ERRORS);
        }
        "Network.requestWillBeSent" => {
            if let (Some(id), Some(url)) = (text_of(&p["requestId"]), text_of(&p["request"]["url"]))
                && urls.len() < 5000
            {
                urls.insert(id, url);
            }
        }
        "Network.loadingFailed" => {
            let text = text_of(&p["errorText"]).unwrap_or_else(|| "failed".to_owned());
            // Moss failed it ("blocked" is there already), or the page stopped it.
            if text.contains("ERR_BLOCKED_BY_CLIENT") || p["canceled"] == true {
                return;
            }
            if let Some(url) = text_of(&p["requestId"]).and_then(|id| urls.get(&id).cloned()) {
                add_request(run, page, &url, &text);
            }
        }
        "Network.responseReceived" => {
            let r = &p["response"];
            if let (Some(url), Some(status)) = (text_of(&r["url"]), r["status"].as_u64())
                && status >= 400
            {
                add_request(run, page, &url, &format!("HTTP {status}"));
            }
        }
        _ => {}
    }
}

/// Route the events of Chrome: the check of each request, and the news of the page that is open.
async fn route(run: Arc<Run>, cdp: Arc<Cdp>, mut rx: tokio::sync::broadcast::Receiver<Event>, current: Shared, loaded: Arc<Notify>, origin: String) {
    loop {
        let e = match rx.recv().await {
            Ok(e) => e,
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
            Err(_) => break,
        };
        if e.method == "Fetch.requestPaused" && e.session_id.is_none() {
            let request_id = e.params["requestId"].as_str().unwrap_or("").to_owned();
            let url = e.params["request"]["url"].as_str().unwrap_or("").to_owned();
            if request_id.is_empty() {
                continue;
            }
            let cdp = cdp.clone();
            if allowed_request(&url, &origin) {
                tokio::spawn(async move {
                    let _ = cdp.send("Fetch.continueRequest", json!({ "requestId": request_id }), None, Duration::from_secs(10)).await;
                });
            } else {
                let lower = url.to_ascii_lowercase();
                let page = lock(&current).page;
                if let (Some(page), true) = (page, ["http:", "https:", "ws:", "wss:"].iter().any(|s| lower.starts_with(s))) {
                    add_request(&run, page, &url, "blocked");
                }
                tokio::spawn(async move {
                    let _ = cdp
                        .send("Fetch.failRequest", json!({ "requestId": request_id, "errorReason": "BlockedByClient" }), None, Duration::from_secs(10))
                        .await;
                });
            }
            continue;
        }
        let mut cur = lock(&current);
        if e.session_id.is_none() || e.session_id != cur.session {
            continue;
        }
        if e.method == "Page.loadEventFired" {
            loaded.notify_one();
        } else if let Some(page) = cur.page {
            on_page_event(&run, page, &mut cur.urls, &e);
        }
    }
}

impl Proofs {
    pub(super) async fn serve(self: Arc<Self>, run: Arc<Run>) -> std::result::Result<(), String> {
        let Some(b) = run.browser.as_ref() else { return Ok(()) };
        if answers(&b.url, Duration::from_millis(1500)).await {
            return Err(format!("Something answers at {} already. Stop it, or give the dev server another port.", b.url.host()));
        }
        let core = self.core().ok_or("Moss stops.")?;
        if core.require(&run.repo_id, Scope::Shell).is_err() {
            return Err("The project has no consent for terminals now.".to_owned());
        }
        let scratch = run.st().scratch_real.clone();
        let mut child = spawn_sh(&b.serve, &scratch, &run.env).map_err(|e| format!("The dev server did not start: {e}"))?;
        let pid = child.id().unwrap_or(0);
        run.st().server = Some(pid);
        tokio::spawn(self.clone().pump(run.clone(), child.stdout.take(), child.stderr.take()));
        let watched = run.clone();
        tokio::spawn(async move {
            let status = child.wait().await;
            let mut st = watched.st();
            st.server_done = true;
            match status {
                // A serve command can start the server in the background and end with 0.
                // The server stays in its process group, so the wait goes on.
                Ok(s) if s.success() => {}
                Ok(s) => {
                    use std::os::unix::process::ExitStatusExt;
                    st.server_ended = Some(match s.signal() {
                        Some(n) => format!("it stopped with {}", signal_name(n)),
                        None => format!("it ended with code {}", s.code().unwrap_or(-1)),
                    });
                }
                Err(e) => st.server_ended = Some(format!("it did not start ({e})")),
            }
        });
        let until = tokio::time::Instant::now() + SERVE;
        loop {
            {
                let st = run.st();
                if st.cancelled {
                    return Err(st.message.clone().unwrap_or_else(|| STOPPED.to_owned()));
                }
                if let Some(ended) = &st.server_ended {
                    return Err(format!("The dev server did not answer: {ended}."));
                }
            }
            if answers(&b.url, Duration::from_secs(2)).await {
                return Ok(());
            }
            if tokio::time::Instant::now() >= until {
                return Err("The dev server did not answer in 60 seconds.".to_owned());
            }
            tokio::select! {
                () = tokio::time::sleep(Duration::from_millis(250)) => {}
                () = run.cancel.cancelled() => {}
            }
        }
    }

    pub(super) async fn browse(self: Arc<Self>, run: Arc<Run>) -> std::result::Result<(), String> {
        let Some(b) = run.browser.as_ref() else { return Ok(()) };
        let program = (self.options.chrome)().ok_or("Moss found no Chrome on this computer.")?;
        let profile = run.dir.join("chrome");
        {
            let profile = profile.clone();
            blocking(move || {
                use std::os::unix::fs::DirBuilderExt;
                std::fs::DirBuilder::new().mode(0o700).create(&profile)?;
                Ok(())
            })
            .await
            .map_err(|e| e.message)?;
        }
        let cdp = Cdp::launch(&program, &chrome_flags(&b.url), profile, &run.env).await?;
        run.st().chrome = Some(cdp.clone());
        let current: Shared = Arc::new(Mutex::new(Current::default()));
        let loaded = Arc::new(Notify::new());
        let router = tokio::spawn(route(run.clone(), cdp.clone(), cdp.events(), current.clone(), loaded.clone(), b.url.origin.clone()));
        let result = self.look(&run, &cdp, &current, &loaded).await;
        router.abort();
        run.st().chrome = None;
        cdp.close().await;
        result?;
        let missing = run.st().pages.iter().filter(|p| p.name.is_none()).count();
        if missing > 0 {
            return Err(format!("Moss has no screenshot of {}.", if missing == 1 { "a page".to_owned() } else { format!("{missing} pages") }));
        }
        Ok(())
    }

    async fn look(self: &Arc<Self>, run: &Arc<Run>, cdp: &Arc<Cdp>, current: &Shared, loaded: &Arc<Notify>) -> std::result::Result<(), String> {
        let Some(b) = run.browser.as_ref() else { return Ok(()) };
        let stopped = |run: &Run| run.st().message.clone().unwrap_or_else(|| STOPPED.to_owned());
        if run.cancel.is_cancelled() {
            return Err(stopped(run));
        }
        // No page opens without the request check.
        cdp.send("Fetch.enable", json!({ "patterns": [{ "urlPattern": "*" }] }), None, Duration::from_secs(30))
            .await
            .map_err(|_| "Chrome did not take the request check, so Moss opened no page.".to_owned())?;
        for path in &b.paths {
            if run.cancel.is_cancelled() {
                return Err(stopped(run));
            }
            let index = {
                let mut st = run.st();
                st.pages.push(PageInfo {
                    path: path.clone(),
                    name: None,
                    width: 0,
                    height: 0,
                    console: Vec::new(),
                    errors: Vec::new(),
                    requests: Vec::new(),
                });
                st.pages.len() - 1
            };
            lock(current).page = Some(index);
            let visited = self.visit(run, cdp, current, loaded, index, &format!("{}{}", b.url.origin, path), b.wait).await;
            lock(current).page = None;
            if let Err(error) = visited {
                if run.cancel.is_cancelled() {
                    return Err(stopped(run));
                }
                return Err(error);
            }
            let page = run.st().pages[index].clone();
            if let Some(name) = &page.name {
                self.event(run, json!({ "kind": "shot", "path": path, "name": name, "width": page.width, "height": page.height }));
            }
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn visit(
        self: &Arc<Self>,
        run: &Arc<Run>,
        cdp: &Arc<Cdp>,
        current: &Shared,
        loaded: &Arc<Notify>,
        index: usize,
        url: &str,
        wait: Duration,
    ) -> std::result::Result<(), String> {
        let secs = Duration::from_secs(30);
        let gone = |e: String| {
            tracing::warn!(error = %e, "chrome failed in a proof run");
            "Chrome stopped before it had the pages.".to_owned()
        };
        let target = cdp.send("Target.createTarget", json!({ "url": "about:blank" }), None, secs).await.map_err(gone)?;
        let target_id = target["targetId"].as_str().unwrap_or("").to_owned();
        let done = self.visit_target(run, cdp, current, loaded, index, url, wait, &target_id).await;
        lock(current).session = None;
        let _ = cdp.send("Target.closeTarget", json!({ "targetId": target_id }), None, Duration::from_secs(10)).await;
        done
    }

    #[allow(clippy::too_many_arguments)]
    async fn visit_target(
        self: &Arc<Self>,
        run: &Arc<Run>,
        cdp: &Arc<Cdp>,
        current: &Shared,
        loaded: &Arc<Notify>,
        index: usize,
        url: &str,
        wait: Duration,
        target_id: &str,
    ) -> std::result::Result<(), String> {
        let secs = Duration::from_secs(30);
        let gone = |e: String| {
            tracing::warn!(error = %e, "chrome failed in a proof run");
            "Chrome stopped before it had the pages.".to_owned()
        };
        let attached = cdp.send("Target.attachToTarget", json!({ "targetId": target_id, "flatten": true }), None, secs).await.map_err(gone)?;
        let session = attached["sessionId"].as_str().unwrap_or("").to_owned();
        {
            let mut cur = lock(current);
            cur.session = Some(session.clone());
            cur.urls.clear();
        }
        let send = |method: &'static str, params: Value, t: Duration| {
            let (cdp, session) = (cdp.clone(), session.clone());
            async move { cdp.send(method, params, Some(&session), t).await }
        };
        for domain in ["Page.enable", "Runtime.enable", "Network.enable", "Log.enable"] {
            send(domain, json!({}), secs).await.map_err(gone)?;
        }
        send(
            "Emulation.setDeviceMetricsOverride",
            json!({ "width": VIEWPORT.0, "height": VIEWPORT.1, "deviceScaleFactor": 1, "mobile": false }),
            secs,
        )
        .await
        .map_err(gone)?;
        // A page that does not open or load still gets its screenshot (the error page).
        match send("Page.navigate", json!({ "url": url }), LOAD).await {
            Ok(nav) => {
                if let Some(error) = nav["errorText"].as_str() {
                    note(run, index, List::Errors, &format!("The page did not open: {error}."), MAX_ERRORS);
                } else if tokio::time::timeout(LOAD, loaded.notified()).await.is_err() {
                    note(run, index, List::Errors, "The page did not finish loading in 20 seconds.", MAX_ERRORS);
                }
            }
            Err(e) => {
                if !cdp.alive() || run.cancel.is_cancelled() {
                    return Err(gone(e));
                }
                note(run, index, List::Errors, "The page did not open in 20 seconds.", MAX_ERRORS);
            }
        }
        tokio::select! {
            () = tokio::time::sleep(wait) => {}
            () = run.cancel.cancelled() => return Err(STOPPED.to_owned()),
        }
        let data = match send("Page.captureScreenshot", json!({ "format": "png" }), Duration::from_secs(20)).await {
            Ok(v) => v["data"].as_str().unwrap_or("").to_owned(),
            Err(e) => {
                if !cdp.alive() || run.cancel.is_cancelled() {
                    return Err(gone(e));
                }
                String::new()
            }
        };
        use base64::Engine;
        let png = base64::engine::general_purpose::STANDARD.decode(data.as_bytes()).unwrap_or_default();
        if png.is_empty() || png.len() > MAX_SHOT {
            note(run, index, List::Errors, "The screenshot is empty or larger than 4 MB. Moss did not keep it.", MAX_ERRORS);
            return Ok(());
        }
        let name = format!("shot-{}.png", index + 1);
        let dir = run.dir.join("shots");
        let (file_dir, file_name, bytes) = (dir.clone(), name.clone(), png.clone());
        blocking(move || {
            use std::io::Write;
            use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
            std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&file_dir)?;
            let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(file_dir.join(file_name))?;
            f.write_all(&bytes)?;
            Ok(())
        })
        .await
        .map_err(|e| e.message)?;
        let (width, height) = png_size(&png);
        let mut st = run.st();
        if let Some(p) = st.pages.get_mut(index) {
            p.name = Some(name);
            p.width = width;
            p.height = height;
        }
        Ok(())
    }

    pub(super) async fn stop_browser(self: &Arc<Self>, run: &Arc<Run>) {
        let chrome = run.st().chrome.take();
        if let Some(c) = chrome {
            c.close().await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_of_the_page_stay_on_its_origin() {
        let origin = "http://127.0.0.1:5173";
        assert!(allowed_request("http://127.0.0.1:5173/", origin));
        assert!(allowed_request("http://127.0.0.1:5173/a.js?x=1", origin));
        assert!(allowed_request("data:image/png;base64,xx", origin));
        assert!(allowed_request("blob:http://127.0.0.1:5173/1", origin));
        assert!(allowed_request("about:blank", origin));
        for no in [
            "http://127.0.0.1:5174/",
            "http://127.0.0.1:51730/",
            "http://127.0.0.1:5173.evil.com/",
            "http://example.com/x",
            "ws://127.0.0.1:5173/ws",
            "https://127.0.0.1:5173/",
        ] {
            assert!(!allowed_request(no, origin), "{no}");
        }
    }

    #[test]
    fn reads_the_size_of_a_png() {
        let mut png = vec![0u8; 24];
        png[12..16].copy_from_slice(b"IHDR");
        png[16..20].copy_from_slice(&1280u32.to_be_bytes());
        png[20..24].copy_from_slice(&800u32.to_be_bytes());
        assert_eq!(png_size(&png), (1280, 800));
        assert_eq!(png_size(b"nope"), (0, 0));
    }

    #[test]
    fn the_flags_keep_chrome_on_the_dev_server() {
        let url = page::check_proof_url("http://127.0.0.1:5173/").unwrap();
        let flags = chrome_flags(&url);
        assert!(flags.contains(&"--headless=new".to_owned()));
        assert!(flags.contains(&"--proxy-server=http://127.0.0.1:9".to_owned()));
        assert!(flags.contains(&"--proxy-bypass-list=<-loopback>;127.0.0.1:5173".to_owned()));
        assert!(flags.contains(&"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1".to_owned()));
        let v6 = page::check_proof_url("http://[::1]:8080/").unwrap();
        assert!(chrome_flags(&v6).contains(&"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ::1".to_owned()));
    }
}
