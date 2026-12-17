//! Unpack a download into a folder. Moss checks the SHA-256 of the file before
//! this, and the checks here are a second line: a path that leaves the folder,
//! a link that leaves the folder, a hard link, a device or another special
//! file, an archive with too many files or too many bytes, and a path through
//! a link are all refused.
//!
//! - `unpack_tar_gz`: a tar archive with gzip, with the `tar` and `flate2` crates reading it
//!   and the code here writing each file after its checks.
//! - `unpack_zip`: a zip archive, with `/usr/bin/unzip` of the system, after its list of names
//!   and kinds passed the checks.

use enigma_core::{EngineError, Result};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, BufReader};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Debug, Clone, Copy)]
pub struct UnpackLimits {
    /// The parts at the front of each path that are left out.
    pub strip: usize,
    pub max_files: u64,
    pub max_bytes: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UnpackResult {
    pub files: u64,
    pub bytes: u64,
}

/// A flag that an install sets when the call that asked for it goes away. A task that waits can wait for it.
#[derive(Debug, Clone, Default)]
pub struct Cancel(Arc<(AtomicBool, tokio::sync::Notify)>);

impl Cancel {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set(&self) {
        self.0.0.store(true, Ordering::Release);
        self.0.1.notify_waiters();
    }

    pub fn is_set(&self) -> bool {
        self.0.0.load(Ordering::Acquire)
    }

    /// Ends when the flag is set.
    pub async fn cancelled(&self) {
        loop {
            // The wait starts before the flag is read, so a `set` in between is not lost.
            let notified = self.0.1.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.is_set() {
                return;
            }
            notified.await;
        }
    }

    pub fn check(&self) -> Result<()> {
        if self.is_set() { Err(cancelled()) } else { Ok(()) }
    }
}

pub fn cancelled() -> EngineError {
    EngineError::new("E_CANCELLED", "The install was cancelled.")
}

pub fn bad(message: impl AsRef<str>) -> EngineError {
    EngineError::new("E_TAMPER", format!("The archive is not safe: {}", message.as_ref()))
}

fn io_bad(what: &str, e: &io::Error) -> EngineError {
    tracing::debug!(error = %e, "{what}");
    bad(format!("{what}."))
}

/// The parts of a path: no empty part, no ".", and a failure on ".." and on an absolute path.
fn parts_of(name: &str) -> Result<Vec<String>> {
    if name.contains('\0') {
        return Err(bad("a name has a null byte."));
    }
    let short: String = name.chars().take(80).collect();
    if name.starts_with('/') || name.as_bytes().get(1) == Some(&b':') && name.as_bytes()[0].is_ascii_alphabetic() {
        return Err(bad(format!("an absolute path ({short}).")));
    }
    let mut out = Vec::new();
    for part in name.split('/') {
        match part {
            "" | "." => {}
            ".." => return Err(bad(format!("a path with \"..\" ({short})."))),
            p => out.push(p.to_owned()),
        }
    }
    Ok(out)
}

/// Take out the "." and ".." parts of a path as text. The path stays absolute.
fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn inside(base: &Path, target: &Path) -> bool {
    target.starts_with(base)
}

pub fn unpack_tar_gz(file: &Path, dest: &Path, limits: UnpackLimits, cancel: &Cancel) -> Result<UnpackResult> {
    let source = File::open(file).map_err(|e| io_bad("the file cannot be read", &e))?;
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(BufReader::new(source)));
    make_dir(dest)?;
    let mut files = 0u64;
    let mut bytes = 0u64;
    // The links that the archive made, relative to the folder.
    let mut links: HashSet<String> = HashSet::new();
    let entries = archive.entries().map_err(|e| io_bad("the archive cannot be read", &e))?;
    for entry in entries {
        cancel.check()?;
        let mut entry = entry.map_err(|e| io_bad("the archive ends too early or is wrong", &e))?;
        let kind = entry.header().entry_type();
        if kind.is_pax_global_extensions() || kind.is_pax_local_extensions() || kind.is_gnu_longname() || kind.is_gnu_longlink() {
            continue;
        }
        let raw = entry.path_bytes().into_owned();
        let name = String::from_utf8(raw).map_err(|_| bad("a name is not text."))?;
        let size = entry.size();
        let mode = entry.header().mode().map_err(|_| bad("a mode in a header is wrong."))?;
        let all = parts_of(&name)?;
        if all.len() <= limits.strip {
            // A folder above the parts that are left out.
            continue;
        }
        let short: String = name.chars().take(80).collect();
        let kept: Vec<String> = all[limits.strip..].to_vec();
        let target = kept.iter().fold(dest.to_path_buf(), |p, part| p.join(part));
        if !inside(dest, &target) {
            return Err(bad(format!("a path leaves the folder ({short}).")));
        }
        // Nothing is written through a link of the archive, or over one.
        for n in 1..=kept.len() {
            if links.contains(&kept[..n].join("/")) {
                return Err(bad(format!("a path through a link ({short}).")));
            }
        }
        files += 1;
        if files > limits.max_files {
            return Err(bad("the archive has too many files."));
        }
        bytes = bytes.saturating_add(size);
        if bytes > limits.max_bytes {
            return Err(bad("the archive is too large when it is unpacked."));
        }
        let parent = target.parent().unwrap_or(dest);

        if kind.is_dir() {
            make_dir(&target)?;
            set_mode(&target, (mode & 0o777) | 0o700)?;
        } else if kind.is_file() || kind.is_contiguous() {
            make_dir(parent)?;
            if fs::symlink_metadata(&target).is_ok_and(|m| m.file_type().is_symlink()) {
                return Err(bad(format!("a file over a link ({short}).")));
            }
            let mut out = fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(true)
                .mode(0o600)
                .open(&target)
                .map_err(|e| io_bad("a file cannot be written", &e))?;
            let copied = io::copy(&mut entry, &mut out).map_err(|e| io_bad("the archive ends too early", &e))?;
            if copied != size {
                return Err(bad("a file is shorter than its header says."));
            }
            drop(out);
            set_mode(&target, (mode & 0o777) | 0o600)?;
        } else if kind.is_symlink() {
            // A link inside the folder only: its target, from the folder of the link, stays in the folder.
            let link = entry.link_name_bytes().map(|b| b.into_owned()).unwrap_or_default();
            let link = String::from_utf8(link).map_err(|_| bad("a link is not text."))?;
            let short_link: String = link.chars().take(80).collect();
            if link.is_empty() || link.starts_with('/') || link.contains('\0') {
                return Err(bad(format!("a link with a path that is not inside ({short_link}).")));
            }
            let resolved = normalize(&parent.join(&link));
            if !inside(dest, &resolved) {
                return Err(bad(format!("a link leaves the folder ({short} to {short_link}).")));
            }
            make_dir(parent)?;
            std::os::unix::fs::symlink(&link, &target).map_err(|e| io_bad("a link cannot be made", &e))?;
            links.insert(kept.join("/"));
        } else if kind.is_hard_link() {
            return Err(bad(format!("a hard link ({short}).")));
        } else {
            return Err(bad(format!("a file of a kind that Moss does not unpack ({short}).")));
        }
    }
    // Each link, followed on the disk, stays in the folder: a chain of links cannot leave it.
    if !links.is_empty() {
        check_tree(dest)?;
    }
    Ok(UnpackResult { files, bytes })
}

fn make_dir(path: &Path) -> Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().recursive(true).mode(0o755).create(path).map_err(|e| io_bad("a folder cannot be made", &e))
}

fn set_mode(path: &Path, mode: u32) -> Result<()> {
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).map_err(|e| io_bad("a mode cannot be set", &e))
}

/// Walk a folder: each link must point inside it. The check follows the links on the disk, so a
/// chain of links ("y" to ".", "x" to "y/../..") cannot leave the folder either. A link to
/// nothing is refused too.
pub fn check_tree(base: &Path) -> Result<u64> {
    let real = base.canonicalize().map_err(|e| io_bad("a folder cannot be read", &e))?;
    walk(&real, base)
}

fn walk(real: &Path, dir: &Path) -> Result<u64> {
    let mut count = 0;
    for entry in fs::read_dir(dir).map_err(|e| io_bad("a folder cannot be read", &e))? {
        let entry = entry.map_err(|e| io_bad("a folder cannot be read", &e))?;
        let full = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let meta = fs::symlink_metadata(&full).map_err(|e| io_bad("a file cannot be read", &e))?;
        count += 1;
        if meta.file_type().is_symlink() {
            // `canonicalize` follows each link on the disk; a path of text with ".." would not.
            let Ok(target) = full.canonicalize() else {
                return Err(bad(format!("a link points to nothing ({name}).")));
            };
            if !inside(real, &target) {
                return Err(bad(format!("a link leaves the folder ({name}).")));
            }
        } else if meta.is_dir() {
            count += walk(real, &full)?;
        } else if !meta.is_file() {
            return Err(bad(format!("a file of a kind that Moss does not keep ({name}).")));
        }
    }
    Ok(count)
}

// ---- zip ---------------------------------------------------------------------------------------------

/// The names in a zip archive. A name that is not safe stops the unpack.
pub fn check_names(names: &[String], limits: &UnpackLimits) -> Result<()> {
    if names.len() as u64 > limits.max_files {
        return Err(bad("the archive has too many files."));
    }
    for name in names {
        let short: String = name.chars().take(80).collect();
        if name.contains('\0') || name.starts_with('/') || name.as_bytes().get(1) == Some(&b':') && name.as_bytes()[0].is_ascii_alphabetic() {
            return Err(bad(format!("an absolute path ({short}).")));
        }
        if name.split('/').any(|p| p == "..") {
            return Err(bad(format!("a path with \"..\" ({short}).")));
        }
    }
    Ok(())
}

/// The kind letter of an entry line of `unzip -Z`: the kind and the mode (7 to 10 letters), then the version of zip.
fn kind_of(line: &str) -> Option<char> {
    let (first, rest) = line.split_once(' ')?;
    if !(7..=10).contains(&first.chars().count()) {
        return None;
    }
    let version = rest.trim_start().split(' ').next()?;
    let (major, minor) = version.split_once('.')?;
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if !(digits(major) && digits(minor)) || rest.trim_start().len() == version.len() {
        return None;
    }
    first.chars().next()
}

/// The kinds of the entries in the long listing of `unzip -Z`: a device and the like are refused.
/// A link is kept for the walk after the unpack, but no other name may pass through it, so that
/// nothing is written through a link. `names` are the names of `unzip -Z1`, in the same order.
pub fn check_kinds(listing: &str, names: &[String]) -> Result<()> {
    let kinds: Vec<char> = listing.lines().filter_map(kind_of).collect();
    if kinds.len() != names.len() {
        return Err(bad("the list of the files does not match the archive."));
    }
    let mut links: HashSet<String> = HashSet::new();
    let mut seen: HashSet<String> = HashSet::new();
    for (kind, name) in kinds.iter().zip(names) {
        let name = name.trim_end_matches('/').to_owned();
        if !matches!(kind, '-' | 'd' | 'l') {
            return Err(bad("the archive has a special file."));
        }
        if !seen.insert(name.clone()) {
            let short: String = name.chars().take(80).collect();
            return Err(bad(format!("a name twice ({short}).")));
        }
        if *kind == 'l' {
            links.insert(name);
        }
    }
    for name in &seen {
        let parts: Vec<&str> = name.split('/').collect();
        for n in 1..parts.len() {
            if links.contains(&parts[..n].join("/")) {
                let short: String = name.chars().take(80).collect();
                return Err(bad(format!("a path through a link ({short}).")));
            }
        }
    }
    Ok(())
}

/// The size of the files in the total line of `unzip -Zt`: "21 files, 4920462 bytes uncompressed, …".
fn unpacked_size(total: &str) -> Option<u64> {
    let (before, _) = total.split_once(" bytes uncompressed")?;
    before.rsplit(' ').next()?.parse().ok()
}

async fn unzip_text(args: &[&std::ffi::OsStr]) -> Result<String> {
    let out = tokio::process::Command::new("/usr/bin/unzip")
        .args(args)
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true)
        .output()
        .await
        .map_err(|e| {
            tracing::debug!(error = %e, "unzip did not start");
            EngineError::unavailable("Moss could not read the zip archive.")
        })?;
    if !out.status.success() || out.stdout.len() > 64 * 1024 * 1024 {
        return Err(EngineError::unavailable("Moss could not read the zip archive."));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

pub async fn unpack_zip(file: &Path, dest: &Path, limits: UnpackLimits, cancel: &Cancel) -> Result<UnpackResult> {
    use std::ffi::OsStr;
    let names: Vec<String> =
        unzip_text(&[OsStr::new("-Z1"), file.as_os_str()]).await?.lines().filter(|n| !n.is_empty()).map(str::to_owned).collect();
    check_names(&names, &limits)?;
    check_kinds(&unzip_text(&[OsStr::new("-Z"), file.as_os_str()]).await?, &names)?;
    if unpacked_size(&unzip_text(&[OsStr::new("-Zt"), file.as_os_str()]).await?).is_none_or(|n| n > limits.max_bytes) {
        return Err(bad("the archive is too large when it is unpacked."));
    }
    cancel.check()?;
    // Unpack into a folder next to the target, then move the part that is left after `strip`.
    let mut tmp_name = dest.as_os_str().to_owned();
    tmp_name.push(".unzip");
    let tmp = PathBuf::from(tmp_name);
    let _ = fs::remove_dir_all(&tmp);
    make_dir(&tmp)?;
    let result = async {
        let status = tokio::process::Command::new("/usr/bin/unzip")
            .args(["-qq", "-o"])
            .arg(file)
            .arg("-d")
            .arg(&tmp)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .kill_on_drop(true)
            .status()
            .await
            .map_err(|_| EngineError::unavailable("Moss could not read the zip archive."))?;
        if !status.success() {
            return Err(EngineError::unavailable("Moss could not read the zip archive."));
        }
        cancel.check()?;
        let tmp2 = tmp.clone();
        let dest2 = dest.to_path_buf();
        tokio::task::spawn_blocking(move || -> Result<UnpackResult> {
            let mut from = tmp2;
            for _ in 0..limits.strip {
                let mut entries = fs::read_dir(&from).map_err(|e| io_bad("a folder cannot be read", &e))?;
                let only = entries.next().and_then(|e| e.ok());
                let single = only.is_some() && entries.next().is_none();
                match only {
                    Some(e) if single && fs::symlink_metadata(e.path()).is_ok_and(|m| m.is_dir()) => from = e.path(),
                    _ => return Err(bad("the archive does not have the folder that Moss expects at its top.")),
                }
            }
            // Everything is under `from` now: each link must point inside it.
            let files = check_tree(&from)?;
            make_dir(&dest2)?;
            for entry in fs::read_dir(&from).map_err(|e| io_bad("a folder cannot be read", &e))? {
                let entry = entry.map_err(|e| io_bad("a folder cannot be read", &e))?;
                fs::rename(entry.path(), dest2.join(entry.file_name())).map_err(|e| io_bad("a file cannot be moved", &e))?;
            }
            Ok(UnpackResult { files, bytes: 0 })
        })
        .await
        .map_err(|_| EngineError::internal("The unpack stopped."))?
    }
    .await;
    let _ = fs::remove_dir_all(&tmp);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::Compression;
    use flate2::write::GzEncoder;
    use std::io::Write;

    const LIMITS: UnpackLimits = UnpackLimits { strip: 0, max_files: 1000, max_bytes: 1 << 30 };

    /// A tar archive in memory: raw headers, so the tests can make what a safe writer would not.
    struct Tar(Vec<u8>);

    impl Tar {
        fn new() -> Self {
            Self(Vec::new())
        }

        fn add(mut self, kind: u8, name: &str, link: &str, data: &[u8], mode: u32) -> Self {
            let mut header = [0u8; 512];
            header[..name.len().min(100)].copy_from_slice(&name.as_bytes()[..name.len().min(100)]);
            header[100..107].copy_from_slice(format!("{mode:07o}").as_bytes());
            header[124..135].copy_from_slice(format!("{:011o}", data.len()).as_bytes());
            header[136..147].copy_from_slice(b"00000000000");
            header[156] = kind;
            header[157..157 + link.len()].copy_from_slice(link.as_bytes());
            header[257..263].copy_from_slice(b"ustar\0");
            header[263..265].copy_from_slice(b"00");
            header[148..156].fill(b' ');
            let sum: u32 = header.iter().map(|b| u32::from(*b)).sum();
            header[148..155].copy_from_slice(format!("{sum:06o}\0").as_bytes());
            self.0.extend_from_slice(&header);
            self.0.extend_from_slice(data);
            self.0.resize(self.0.len().div_ceil(512) * 512, 0);
            self
        }

        fn file(self, name: &str, data: &[u8]) -> Self {
            self.add(b'0', name, "", data, 0o644)
        }

        fn gz(mut self, path: &Path) {
            self.0.extend_from_slice(&[0u8; 1024]);
            let mut enc = GzEncoder::new(File::create(path).unwrap(), Compression::fast());
            enc.write_all(&self.0).unwrap();
            enc.finish().unwrap();
        }
    }

    fn run(tar: Tar, limits: UnpackLimits) -> (tempfile::TempDir, Result<UnpackResult>) {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("x.tar.gz");
        tar.gz(&file);
        let out = dir.path().join("out");
        let result = unpack_tar_gz(&file, &out, limits, &Cancel::new());
        (dir, result)
    }

    fn refused(tar: Tar, limits: UnpackLimits) -> String {
        let (dir, result) = run(tar, limits);
        let error = result.unwrap_err();
        assert_eq!(error.code, "E_TAMPER", "{error}");
        assert!(!dir.path().join("outside").exists());
        error.message
    }

    #[test]
    fn unpacks_files_folders_modes_and_safe_links() {
        let tar = Tar::new()
            .add(b'5', "top/", "", b"", 0o755)
            .file("top/bin/run", b"#!/bin/sh\n")
            .add(b'0', "top/bin/tool", "", b"x", 0o755)
            .add(b'2', "top/bin/alias", "tool", b"", 0o755)
            .add(b'2', "top/a/up", "../bin/tool", b"", 0o755)
            .file("top/./a//b.txt", b"hello");
        let (dir, result) = run(tar, UnpackLimits { strip: 1, ..LIMITS });
        let r = result.unwrap();
        assert_eq!(r.files, 5);
        let out = dir.path().join("out");
        assert_eq!(fs::read_to_string(out.join("a/b.txt")).unwrap(), "hello");
        assert_eq!(fs::metadata(out.join("bin/tool")).unwrap().permissions().mode() & 0o777, 0o755);
        assert_eq!(fs::metadata(out.join("bin/run")).unwrap().permissions().mode() & 0o777, 0o644);
        assert_eq!(fs::read_link(out.join("bin/alias")).unwrap(), Path::new("tool"));
        assert_eq!(fs::read_to_string(out.join("a/up")).unwrap(), "x");
    }

    #[test]
    fn refuses_paths_that_leave_the_folder() {
        for name in ["../outside", "a/../../outside", "/outside", "a/../.."] {
            let message = refused(Tar::new().file(name, b"x"), LIMITS);
            assert!(message.contains("\"..\"") || message.contains("absolute"), "{name}: {message}");
        }
    }

    #[test]
    fn refuses_links_that_leave_and_writes_through_links() {
        assert!(refused(Tar::new().add(b'2', "l", "/etc/passwd", b"", 0o777), LIMITS).contains("not inside"));
        assert!(refused(Tar::new().add(b'2', "l", "../outside", b"", 0o777), LIMITS).contains("leaves the folder"));
        assert!(refused(Tar::new().add(b'2', "d/l", "../../outside", b"", 0o777), LIMITS).contains("leaves the folder"));
        // A name that passes through a link of the archive.
        let tar = Tar::new().add(b'2', "l", ".", b"", 0o777).file("l/x", b"x");
        assert!(refused(tar, LIMITS).contains("through a link"));
        // A chain of links: each one is inside by its text, but together they leave.
        let tar = Tar::new()
            .add(b'2', "y", ".", b"", 0o777)
            .add(b'2', "d/x", "../y/../..", b"", 0o777);
        let (dir, result) = run(tar, LIMITS);
        assert!(result.is_err());
        assert!(!dir.path().join("outside").exists());
        // A link to nothing.
        assert!(refused(Tar::new().add(b'2', "l", "missing", b"", 0o777), LIMITS).contains("points to nothing"));
    }

    #[test]
    fn refuses_hard_links_and_special_files() {
        assert!(refused(Tar::new().file("a", b"x").add(b'1', "b", "a", b"", 0o644), LIMITS).contains("hard link"));
        for kind in *b"346" {
            assert!(refused(Tar::new().add(kind, "dev", "", b"", 0o644), LIMITS).contains("kind that Moss does not unpack"));
        }
    }

    #[test]
    fn refuses_too_many_files_and_too_many_bytes() {
        let many = (0..5).fold(Tar::new(), |t, i| t.file(&format!("f{i}"), b"x"));
        assert!(refused(many, UnpackLimits { max_files: 4, ..LIMITS }).contains("too many files"));
        let big = Tar::new().file("a", &[1u8; 600]).file("b", &[1u8; 600]);
        assert!(refused(big, UnpackLimits { max_bytes: 1000, ..LIMITS }).contains("too large"));
    }

    #[test]
    fn stops_when_it_is_cancelled_or_the_file_is_cut() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("x.tar.gz");
        Tar::new().file("a", b"x").gz(&file);
        let cancel = Cancel::new();
        cancel.set();
        assert_eq!(unpack_tar_gz(&file, &dir.path().join("o1"), LIMITS, &cancel).unwrap_err().code, "E_CANCELLED");
        let bytes = fs::read(&file).unwrap();
        fs::write(&file, &bytes[..bytes.len() / 2]).unwrap();
        assert!(unpack_tar_gz(&file, &dir.path().join("o2"), LIMITS, &Cancel::new()).is_err());
        assert!(unpack_tar_gz(&dir.path().join("none"), &dir.path().join("o3"), LIMITS, &Cancel::new()).is_err());
    }

    #[tokio::test]
    async fn a_waiting_task_hears_the_cancel() {
        // Set before the wait: it ends at once. Set during the wait: it ends then.
        let before = Cancel::new();
        before.set();
        tokio::time::timeout(std::time::Duration::from_secs(5), before.cancelled()).await.expect("it ends at once");
        let later = Cancel::new();
        let waiting = {
            let later = later.clone();
            tokio::spawn(async move { later.cancelled().await })
        };
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        assert!(!waiting.is_finished());
        later.set();
        tokio::time::timeout(std::time::Duration::from_secs(5), waiting).await.expect("it ends").expect("a task");
        assert_eq!(later.check().unwrap_err().code, "E_CANCELLED");
    }

    #[test]
    fn zip_names_and_kinds() {
        let names: Vec<String> = ["a/", "a/b", "a/l"].map(String::from).to_vec();
        assert!(check_names(&names, &LIMITS).is_ok());
        for bad_name in ["/etc/x", "a/../x", "..", "C:/x"] {
            assert!(check_names(&[bad_name.to_owned()], &LIMITS).is_err(), "{bad_name}");
        }
        assert!(check_names(&names, &UnpackLimits { max_files: 2, ..LIMITS }).is_err());
        let listing = "Archive:  x.zip\n\
            drwxr-xr-x  3.0 unx        0 bx stor 26-Jan-01 10:00 a/\n\
            -rw-r--r--  3.0 unx        5 tx stor 26-Jan-01 10:00 a/b\n\
            lrwxr-xr-x  3.0 unx        1 bx stor 26-Jan-01 10:00 a/l\n\
            3 files, 6 bytes uncompressed, 6 bytes compressed:  0.0%\n";
        assert!(check_kinds(listing, &names).is_ok());
        let device = listing.replace("-rw-r--r--", "crw-r--r--");
        assert!(check_kinds(&device, &names).unwrap_err().message.contains("special file"));
        assert!(check_kinds(listing, &names[..2]).unwrap_err().message.contains("does not match"));
        let twice: Vec<String> = ["a/", "a/b", "a/b"].map(String::from).to_vec();
        assert!(check_kinds(listing, &twice).unwrap_err().message.contains("twice"));
        let through: Vec<String> = ["a/", "a/l", "a/l/x"].map(String::from).to_vec();
        let listing3 = listing.replace("-rw-r--r--", "lrwxr-xr-x");
        assert!(check_kinds(&listing3, &through).unwrap_err().message.contains("through a link"));
    }

    fn have_zip_tools() -> bool {
        Path::new("/usr/bin/unzip").exists() && Path::new("/usr/bin/zip").exists()
    }

    fn zip_of(dir: &Path, setup: impl FnOnce(&Path)) -> PathBuf {
        let src = dir.join("src");
        fs::create_dir_all(&src).unwrap();
        setup(&src);
        let zip = dir.join("x.zip");
        let status = std::process::Command::new("/usr/bin/zip").current_dir(&src).args(["-qry"]).arg(&zip).arg(".").status().unwrap();
        assert!(status.success());
        zip
    }

    #[tokio::test]
    async fn unpacks_a_zip_with_the_system_program_and_strips_its_top_folder() {
        if !have_zip_tools() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let zip = zip_of(dir.path(), |src| {
            fs::create_dir_all(src.join("top/bin")).unwrap();
            fs::write(src.join("top/bin/tool"), "x").unwrap();
            std::os::unix::fs::symlink("tool", src.join("top/bin/alias")).unwrap();
        });
        let out = dir.path().join("out");
        // The archive has "./top/..." names: the top folder is the one that strip leaves out.
        let r = unpack_zip(&zip, &out, UnpackLimits { strip: 1, ..LIMITS }, &Cancel::new()).await;
        let r = r.unwrap();
        assert!(r.files >= 2);
        assert_eq!(fs::read_to_string(out.join("bin/tool")).unwrap(), "x");
        assert_eq!(fs::read_link(out.join("bin/alias")).unwrap(), Path::new("tool"));
        assert!(!dir.path().join("out.unzip").exists());
    }

    #[tokio::test]
    async fn refuses_a_zip_with_a_link_out_or_a_missing_top_folder() {
        if !have_zip_tools() {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let zip = zip_of(dir.path(), |src| {
            fs::create_dir_all(src.join("top")).unwrap();
            std::os::unix::fs::symlink("/etc/passwd", src.join("top/l")).unwrap();
        });
        let error = unpack_zip(&zip, &dir.path().join("out"), UnpackLimits { strip: 1, ..LIMITS }, &Cancel::new()).await.unwrap_err();
        // Some systems refuse to make the link at all (then unzip fails); the others make it, and the walk refuses it.
        assert!(matches!(error.code, "E_TAMPER" | "E_UNAVAILABLE"), "{error}");
        assert!(!dir.path().join("out").exists());
        let dir2 = tempfile::tempdir().unwrap();
        let zip = zip_of(dir2.path(), |src| {
            fs::write(src.join("a"), "1").unwrap();
            fs::write(src.join("b"), "2").unwrap();
        });
        let error = unpack_zip(&zip, &dir2.path().join("out"), UnpackLimits { strip: 1, ..LIMITS }, &Cancel::new()).await.unwrap_err();
        assert!(error.message.contains("folder that Moss expects"), "{error}");
        let error = unpack_zip(&dir2.path().join("missing.zip"), &dir2.path().join("o"), LIMITS, &Cancel::new()).await.unwrap_err();
        assert_eq!(error.code, "E_UNAVAILABLE");
    }
}
