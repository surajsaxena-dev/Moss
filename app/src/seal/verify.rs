//! The check of the seal: two signatures over the list of files, then each file and each link of
//! `Contents` against the list. The list is the one that `scripts/seal.mjs` wrote and signed, with
//! the rules of `scripts/manifest.mjs` (the same rules, in Rust).
//!
//! - Both signatures must hold (Ed25519 and ML-DSA-65). The list is read as data only after that.
//! - The set of files must be exact: no file missing, no file new, no file changed, no link new
//!   or changed. What the list leaves out is in `left_out`.
//! - Files are opened without following links, and each one is measured on the open file.
//!
//! The check never panics on what it reads, and it stops at the first problem.

use super::macho;
use ring::digest::{Context, SHA256};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

pub const SPEC: &str = "moss.seal/1";
const MANIFEST: &str = "Resources/integrity/manifest.json";
const SIGNATURES: &str = "Resources/integrity/manifest.sig";
/// The list and its signatures are small. A bigger file is not ours.
const MAX_SEAL_FILE: u64 = 16 * 1024 * 1024;
/// The main program is read whole, for its code part. No program of ours comes near this.
const MAX_PROGRAM: u64 = 1024 * 1024 * 1024;
const MAX_DEPTH: usize = 32;
const ED25519_PUBLIC: usize = 32;
const ED25519_SIGNATURE: usize = 64;
const MLDSA65_PUBLIC: usize = 1952;
const MLDSA65_SIGNATURE: usize = 3309;

/// The public keys of the publisher: raw bytes.
pub struct PublicKeys<'a> {
    pub ed25519: &'a [u8],
    pub mldsa65: &'a [u8],
}

/// What was checked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Report {
    pub files: usize,
    pub links: usize,
    pub bytes: u64,
}

/// What changed in the app, in one phrase: "a file changed: Resources/tsc/tsc".
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Damage(pub String);

impl std::fmt::Display for Damage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

fn damage<T>(why: impl Into<String>) -> Result<T, Damage> {
    Err(Damage(why.into()))
}

#[derive(Deserialize)]
struct Manifest {
    spec: String,
    files: Vec<FileEntry>,
    links: Vec<LinkEntry>,
}

#[derive(Deserialize)]
struct FileEntry {
    path: String,
    size: u64,
    sha256: String,
}

#[derive(Deserialize)]
struct LinkEntry {
    path: String,
    target: String,
}

#[derive(Deserialize)]
struct Signatures {
    ed25519: String,
    mldsa65: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    File,
    Dir,
    Link,
}

/// True for a place in `Contents` that the list leaves out (the same rules as `leftOut` in
/// `scripts/manifest.mjs`): the code signature of the app (a folder), the list and its signatures
/// (those two files), and the `.DS_Store` files of the Finder. A folder or a link with the name
/// `.DS_Store` stays in the list.
fn left_out(rel: &str, kind: Kind) -> bool {
    if rel == "_CodeSignature" {
        return kind == Kind::Dir;
    }
    kind == Kind::File
        && (rel == MANIFEST || rel == SIGNATURES || rel == ".DS_Store" || rel.ends_with("/.DS_Store"))
}

/// True for the main program of the app: the list has its code part.
fn checked_by_code(rel: &str) -> bool {
    rel.strip_prefix("MacOS/").is_some_and(|name| !name.is_empty() && !name.contains('/'))
}

fn hex_decode(text: &str) -> Option<Vec<u8>> {
    let bytes = text.as_bytes();
    if !bytes.len().is_multiple_of(2) {
        return None;
    }
    let nibble = |b: u8| match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        _ => None,
    };
    bytes.chunks(2).map(|p| Some(nibble(p[0])? << 4 | nibble(p[1])?)).collect()
}

fn hex_encode(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(char::from(DIGITS[usize::from(b >> 4)]));
        out.push(char::from(DIGITS[usize::from(b & 15)]));
    }
    out
}

/// Open a file for reading, without following a link at its end.
fn open(path: &Path) -> std::io::Result<File> {
    OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(path)
}

/// A seal file: a plain file, not too big.
fn read_seal_file(contents: &Path, rel: &str) -> Result<Vec<u8>, Damage> {
    let what = || Damage(format!("the list of files does not read: {rel}"));
    let file = open(&contents.join(rel)).map_err(|_| what())?;
    let meta = file.metadata().map_err(|_| what())?;
    if !meta.is_file() || meta.len() > MAX_SEAL_FILE {
        return Err(what());
    }
    let mut data = Vec::with_capacity(usize::try_from(meta.len()).unwrap_or(0));
    file.take(MAX_SEAL_FILE).read_to_end(&mut data).map_err(|_| what())?;
    Ok(data)
}

/// Both signatures over `data`, or the reason they do not hold. `sig_file` is JSON with the two
/// signatures in hex (`ed25519`, `mldsa65`); `what` names what they sign, for the reason: the list
/// of files of the seal, or an update (`update.rs`).
pub(crate) fn verify_signatures(data: &[u8], sig_file: &[u8], keys: &PublicKeys, what: &str) -> Result<(), Damage> {
    let sigs: Signatures =
        serde_json::from_slice(sig_file).map_err(|_| Damage(format!("the signatures of {what} do not read")))?;
    let ed = hex_decode(&sigs.ed25519).filter(|s| s.len() == ED25519_SIGNATURE);
    let pq = hex_decode(&sigs.mldsa65).filter(|s| s.len() == MLDSA65_SIGNATURE);
    let ed_ok = keys.ed25519.len() == ED25519_PUBLIC
        && ed.is_some_and(|sig| {
            ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, keys.ed25519)
                .verify(data, &sig)
                .is_ok()
        });
    if !ed_ok {
        return damage(format!("the Ed25519 signature of {what} is wrong"));
    }
    let pq_ok = keys.mldsa65.len() == MLDSA65_PUBLIC
        && pq.is_some_and(|sig| {
            aws_lc_rs::signature::UnparsedPublicKey::new(&aws_lc_rs::signature::ML_DSA_65, keys.mldsa65)
                .verify(data, &sig)
                .is_ok()
        });
    if !pq_ok {
        return damage(format!("the ML-DSA-65 signature of {what} is wrong"));
    }
    Ok(())
}

/// A file to hash, with what the list says about it.
struct Job<'a> {
    rel: String,
    entry: &'a FileEntry,
    by_code: bool,
}

struct Walk<'a> {
    files: HashMap<&'a str, &'a FileEntry>,
    links: HashMap<&'a str, &'a str>,
    seen: HashSet<String>,
    jobs: Vec<Job<'a>>,
    link_count: usize,
}

impl<'a> Walk<'a> {
    fn visit(&mut self, dir: &Path, rel: &str, depth: usize) -> Result<(), Damage> {
        if depth > MAX_DEPTH {
            return damage(format!("a folder is too deep: {rel}"));
        }
        let read = fs::read_dir(dir).map_err(|_| Damage(format!("a folder does not read: {}", shown(rel))))?;
        let mut entries = Vec::new();
        for entry in read {
            let entry = entry.map_err(|_| Damage(format!("a folder does not read: {}", shown(rel))))?;
            entries.push(entry);
        }
        // The same order each time, so the first problem is the same each time.
        entries.sort_by_key(fs::DirEntry::file_name);
        for entry in entries {
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                return damage(format!("a file is new: {}/{}", shown(rel), name.to_string_lossy()));
            };
            let child = if rel.is_empty() { name.to_string() } else { format!("{rel}/{name}") };
            let Ok(meta) = entry.metadata() else {
                return damage(format!("a file does not read: {child}"));
            };
            let kind = if meta.file_type().is_symlink() {
                Kind::Link
            } else if meta.is_dir() {
                Kind::Dir
            } else if meta.is_file() {
                Kind::File
            } else {
                return damage(format!("a file is new: {child} (it is not a file, a folder or a link)"));
            };
            if left_out(&child, kind) {
                continue;
            }
            match kind {
                Kind::Dir => self.visit(&entry.path(), &child, depth + 1)?,
                Kind::Link => {
                    let target = fs::read_link(entry.path()).ok();
                    let wanted = self.links.get(child.as_str()).copied();
                    if wanted.is_none() || target.as_deref().and_then(Path::to_str) != wanted {
                        return damage(format!("a link is new or changed: {child}"));
                    }
                    self.link_count += 1;
                    self.seen.insert(child);
                }
                Kind::File => {
                    let Some(&listed) = self.files.get(child.as_str()) else {
                        return damage(format!("a file is new: {child}"));
                    };
                    let by_code = checked_by_code(&child);
                    // The size of a program that has a code part is that part: not checked here.
                    if !by_code && listed.size != meta.len() {
                        return damage(format!("a file changed: {child}"));
                    }
                    self.seen.insert(child.clone());
                    self.jobs.push(Job { rel: child, entry: listed, by_code });
                }
            }
        }
        Ok(())
    }
}

fn shown(rel: &str) -> &str {
    if rel.is_empty() { "Contents" } else { rel }
}

/// Hash one file as the list says (all its bytes, or the code part), and compare. `Ok` has the
/// number of bytes that it read.
fn check_file(contents: &Path, job: &Job, buffer: &mut Vec<u8>) -> Result<u64, Damage> {
    let changed = || Damage(format!("a file changed: {}", job.rel));
    let mut file = open(&contents.join(&job.rel)).map_err(|_| changed())?;
    let meta = file.metadata().map_err(|_| changed())?;
    if !meta.is_file() {
        return Err(changed());
    }
    let mut hash = Context::new(&SHA256);
    let size = if job.by_code {
        if meta.size() > MAX_PROGRAM {
            return Err(changed());
        }
        let mut data = Vec::with_capacity(usize::try_from(meta.size()).unwrap_or(0));
        file.read_to_end(&mut data).map_err(|_| changed())?;
        let part = macho::code_part(&mut data);
        hash.update(part);
        part.len() as u64
    } else {
        if meta.size() != job.entry.size {
            return Err(changed());
        }
        buffer.resize(1024 * 1024, 0);
        let mut total = 0u64;
        loop {
            let n = file.read(buffer).map_err(|_| changed())?;
            if n == 0 {
                break;
            }
            hash.update(&buffer[..n]);
            total += n as u64;
            if total > job.entry.size {
                return Err(changed());
            }
        }
        total
    };
    if size != job.entry.size || hex_encode(hash.finish().as_ref()) != job.entry.sha256 {
        return Err(changed());
    }
    Ok(size)
}

/// Hash the files on a few threads. The first problem of the lowest place in the list wins.
fn check_files(contents: &Path, jobs: &[Job]) -> Result<u64, Damage> {
    let threads = std::thread::available_parallelism().map_or(1, usize::from).clamp(1, 4).min(jobs.len().max(1));
    let next = AtomicUsize::new(0);
    let first: Mutex<Option<(usize, Damage)>> = Mutex::new(None);
    let bytes = Mutex::new(0u64);
    std::thread::scope(|scope| {
        for _ in 0..threads {
            scope.spawn(|| {
                let mut buffer = Vec::new();
                loop {
                    let i = next.fetch_add(1, Ordering::SeqCst);
                    let Some(job) = jobs.get(i) else { break };
                    if first.lock().unwrap_or_else(|e| e.into_inner()).is_some() {
                        break;
                    }
                    match check_file(contents, job, &mut buffer) {
                        Ok(n) => *bytes.lock().unwrap_or_else(|e| e.into_inner()) += n,
                        Err(d) => {
                            let mut slot = first.lock().unwrap_or_else(|e| e.into_inner());
                            if slot.as_ref().is_none_or(|(at, _)| i < *at) {
                                *slot = Some((i, d));
                            }
                        }
                    }
                }
            });
        }
    });
    if let Some((_, d)) = first.into_inner().unwrap_or_else(|e| e.into_inner()) {
        return Err(d);
    }
    Ok(bytes.into_inner().unwrap_or_else(|e| e.into_inner()))
}

/// Check `Contents` against its seal.
pub fn verify(contents: &Path, keys: &PublicKeys) -> Result<Report, Damage> {
    match fs::metadata(contents) {
        Ok(m) if m.is_dir() => {}
        _ => return damage("the folder of the app is not there"),
    }
    let data = read_seal_file(contents, MANIFEST)?;
    let sig_file = read_seal_file(contents, SIGNATURES)?;
    verify_signatures(&data, &sig_file, keys, "the list of files")?;
    let manifest: Manifest = serde_json::from_slice(&data)
        .map_err(|_| Damage("the list of files does not read".into()))?;
    if manifest.spec != SPEC {
        return damage("the list of files is of another kind");
    }
    let mut files = HashMap::with_capacity(manifest.files.len());
    for f in &manifest.files {
        if files.insert(f.path.as_str(), f).is_some() {
            return damage(format!("the list of files has a path twice: {}", f.path));
        }
    }
    let mut links = HashMap::with_capacity(manifest.links.len());
    for l in &manifest.links {
        if links.insert(l.path.as_str(), l.target.as_str()).is_some() || files.contains_key(l.path.as_str()) {
            return damage(format!("the list of files has a path twice: {}", l.path));
        }
    }
    let mut walk = Walk { files, links, seen: HashSet::new(), jobs: Vec::new(), link_count: 0 };
    walk.visit(contents, "", 0)?;
    let mut missing: Vec<&str> = walk
        .files
        .keys()
        .chain(walk.links.keys())
        .copied()
        .filter(|p| !walk.seen.contains(*p))
        .collect();
    missing.sort_unstable();
    if let Some(first) = missing.first() {
        return damage(format!("a file is not there: {first}"));
    }
    let bytes = check_files(contents, &walk.jobs)?;
    Ok(Report { files: walk.jobs.len(), links: walk.link_count, bytes })
}
