//! The read of the code of a project with no run. It parses each code file one time. Then it finds the cost
//! of each function and the risks under load (the language readers, `readers`), the threads and pools, the
//! data stores, and the parts of the project and its platforms (this file and its helpers).
//!
//! The code is pure: the caller gives the files, and nothing reads the disk or the network (`code/index.ts`
//! of Rumi).

pub mod data;
pub mod manifest;
pub mod parts;
pub mod pools;
pub mod readers;
pub mod repo;
pub mod sql;
pub mod cost;
pub mod estimate;
pub mod golang;
pub mod java;
pub mod js;
pub mod python;
pub mod risks;
pub mod scan;
pub mod syntax;

use super::types::{CodeFile, CodeLanguage, GaugeCode};
use manifest::{is_compose, is_dockerfile, is_spring_config, manifest_kind, read_dockerfile, read_manifests};
use repo::{Repo, language_from_path, re};
use std::collections::{BTreeMap, HashMap, HashSet};
use syntax::{Source, base_of, parse_source};

#[derive(Debug, Clone)]
pub struct AnalyzeOptions {
    /// Files larger than this are not read. 1 MB by default.
    pub max_file_bytes: usize,
    /// Gauge reads at most this many files. 5,000 by default.
    pub max_files: usize,
}

impl Default for AnalyzeOptions {
    fn default() -> Self {
        Self { max_file_bytes: 1024 * 1024, max_files: 5000 }
    }
}

/// Folders of build output, dependencies and caches. Gauge does not read them.
const SKIP_DIRS: &[&str] = &["node_modules", "dist", "build", "target", "vendor", ".venv", "venv", "__pycache__", ".gradle", "out"];

const LANG_ORDER: [CodeLanguage; 5] = [CodeLanguage::Ts, CodeLanguage::Js, CodeLanguage::Python, CodeLanguage::Java, CodeLanguage::Go];

/// The language of a code file from its path, or None for a file that is not code.
pub fn language_of(path: &str) -> Option<CodeLanguage> {
    language_from_path(path)
}

/// Files that describe the project come first when there are too many files.
fn priority(path: &str) -> u8 {
    let name = base_of(path);
    if manifest_kind(path).is_some()
        || is_dockerfile(path)
        || is_compose(path)
        || is_spring_config(path)
        || re!(r"\.(?:sql|prisma)$").is_match(name)
        || re!(r"^(?:Procfile|\.nvmrc|\.node-version|\.python-version|runtime\.txt|pubspec\.yaml|Package\.swift|AndroidManifest\.xml|index\.html|settings\.py)$").is_match(name)
        || re!(r"^\.env\.(?:example|sample|template)$").is_match(name)
    {
        return 0;
    }
    if language_of(path).is_some() { 1 } else { 2 }
}

/// True for a file that Gauge reads: a code file, or a file that describes the project (a manifest, a
/// Dockerfile, a compose file, a schema). The caller can read only these files.
pub fn wants_file(path: &str) -> bool {
    priority(path) < 2
}

/// Read the code of a project: costs, risks, pools, data stores, parts and platforms.
pub fn analyze_code(files: &[CodeFile], options: &AnalyzeOptions) -> GaugeCode {
    let mut skipped: u32 = 0;
    let mut kept: Vec<CodeFile> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for f in files {
        let path = f.path.replace('\\', "/");
        let path = path.strip_prefix("./").unwrap_or(&path).to_owned();
        if !seen.insert(path.clone()) {
            continue;
        }
        let in_skipped_dir = path.rsplit_once('/').is_some_and(|(dirs, _)| dirs.split('/').any(|seg| SKIP_DIRS.contains(&seg)));
        if in_skipped_dir || f.text.len() > options.max_file_bytes {
            skipped += 1;
            continue;
        }
        kept.push(CodeFile { path, text: f.text.clone() });
    }
    kept.sort_by(|a, b| priority(&a.path).cmp(&priority(&b.path)).then_with(|| a.path.cmp(&b.path)));
    let total = kept.len();
    kept.truncate(options.max_files);
    kept.sort_by(|a, b| a.path.cmp(&b.path));
    skipped += (total - kept.len()) as u32;

    let file_map: BTreeMap<String, String> = kept.iter().map(|f| (f.path.clone(), f.text.clone())).collect();
    let mut sources: Vec<Source> = Vec::new();
    for f in &kept {
        if let Some(lang) = language_of(&f.path)
            && !f.path.ends_with(".d.ts") {
                sources.push(parse_source(&f.path, lang, &f.text));
            }
    }
    let manifests = read_manifests(&file_map);
    let dockerfiles = kept.iter().filter(|f| is_dockerfile(&f.path)).map(|f| read_dockerfile(&f.path, &f.text)).collect();
    let readout = readers::read_sources(&sources);
    let repo = Repo::new(file_map, sources, manifests, dockerfiles);

    let drafts = parts::find_parts(&repo);
    let node_server = drafts.iter().any(|d| d.family == parts::Family::Node && matches!(d.kind, super::types::PartKind::Api | super::types::PartKind::Worker));
    let pools = pools::find_pools(&repo, node_server);
    let stores = data::find_data(&repo, &pools);
    let parts = parts::finish_parts(&drafts, &repo, &stores);

    let mut counts: HashMap<CodeLanguage, usize> = HashMap::new();
    for s in &repo.sources {
        *counts.entry(s.lang).or_insert(0) += 1;
    }
    let mut languages: Vec<CodeLanguage> = counts.keys().copied().collect();
    languages.sort_by_key(|l| (std::cmp::Reverse(counts[l]), LANG_ORDER.iter().position(|x| x == l)));

    GaugeCode {
        files: kept.len() as u32,
        skipped,
        languages,
        estimates: readout.estimates,
        risks: readout.risks,
        pools: pools.into_iter().map(|p| p.pool).collect(),
        data: stores.into_iter().map(|s| s.store).collect(),
        platforms: parts::platforms_of(&parts),
        parts,
    }
}

#[cfg(test)]
mod tests;
