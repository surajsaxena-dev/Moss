//! The language servers that Enigma can get for you, when you ask.
//!
//! Each entry is fixed for this version of Moss (`data/catalog.json`, the
//! catalog of Rumi): the address, the size and the SHA-256 of the file, or the
//! lock file of the npm packages (`data/locks/`). Moss downloads nothing else,
//! and it downloads only when you press "Get it" and confirm in the dialog. A
//! file that does not match its SHA-256 is never unpacked.
//!
//! To add a server: get its release, write down the SHA-256 (`shasum -a 256`)
//! and the size, look at the list of the files of the archive for `strip` and
//! `entry`, start it once, and add the entry. A test checks each entry.

use serde::Deserialize;
use std::collections::BTreeMap;
use std::sync::OnceLock;

/// The kinds of file that a download may be.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub enum Format {
    /// A tar archive with gzip.
    #[serde(rename = "tar.gz")]
    TarGz,
    #[serde(rename = "zip")]
    Zip,
    /// One file with gzip.
    #[serde(rename = "gz")]
    Gz,
    /// One file.
    #[serde(rename = "file")]
    File,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Artifact {
    /// The address of the file. Always https, and on a host of `allowed_hosts`.
    pub url: String,
    /// The SHA-256 of the file, in lower case hexadecimal.
    pub sha256: String,
    /// The size of the file in bytes. A download that is larger stops.
    pub size: u64,
    pub format: Format,
    /// The parts of the front of each path in an archive that Moss leaves out, like `tar --strip-components`.
    #[serde(default)]
    pub strip: usize,
    /// For "gz" and "file": the name of the file in the folder "bin".
    #[serde(default)]
    pub name: Option<String>,
    /// The entry of the recipe, when the program has another path for this computer.
    #[serde(default)]
    pub entry: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    /// One file, or one archive, that Moss unpacks into the folder of the server.
    Archive,
    /// Some npm packages with the lock file that fixes each dependency and its hash.
    Npm,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Recipe {
    /// The id of the recipe: the id of the server, or of the package that has some servers.
    pub id: String,
    pub label: String,
    pub version: String,
    /// The licence, as an SPDX id.
    pub license: String,
    pub homepage: String,
    /// The Java that the server needs to run: release 21 or later, or 17 or later.
    #[serde(default)]
    pub needs: Option<String>,
    pub source: Source,
    /// One download for each computer ("darwin-arm64", "darwin-x64"), or "any" when one file fits both.
    #[serde(default)]
    pub artifacts: BTreeMap<String, Artifact>,
    /// A file or a folder that must be in the folder of the install after the unpack: the program, or, for
    /// a server that Java starts, its folder of jars.
    pub entry: String,
    /// True for a program that servers or extensions use (Java, Node.js, ripgrep), not a server.
    #[serde(default)]
    pub runtime: bool,
    /// The name of the npm package.
    #[serde(default)]
    pub package: Option<String>,
    /// The size of the files on disk after the install, in MB.
    #[serde(default, rename = "installedMB")]
    pub installed_mb: f64,
    /// The text of the "package.json" and of the "package-lock.json" that Moss writes into the folder of the install.
    #[serde(default, skip)]
    pub package_json: String,
    #[serde(default, skip)]
    pub lock: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct File {
    allowed_hosts: Vec<String>,
    recipes: Vec<Recipe>,
}

/// The package.json and the lock file of an npm server of the catalog.
fn lock_of(id: &str) -> Option<(&'static str, &'static str)> {
    macro_rules! lock {
        ($id:literal) => {
            (
                include_str!(concat!("../data/locks/", $id, ".package.json")),
                include_str!(concat!("../data/locks/", $id, ".lock.json")),
            )
        };
    }
    Some(match id {
        "pyright" => lock!("pyright"),
        "yaml-language-server" => lock!("yaml-language-server"),
        "vscode-langservers-extracted" => lock!("vscode-langservers-extracted"),
        "bash-language-server" => lock!("bash-language-server"),
        "docker-langserver" => lock!("docker-langserver"),
        "svelteserver" => lock!("svelteserver"),
        "vue-language-server" => lock!("vue-language-server"),
        _ => return None,
    })
}

fn catalog() -> &'static (Vec<String>, Vec<Recipe>) {
    static CATALOG: OnceLock<(Vec<String>, Vec<Recipe>)> = OnceLock::new();
    CATALOG.get_or_init(|| {
        // The file comes with the program and a test reads it: a fault shows as an empty catalog, never as a stop.
        let mut file: File = serde_json::from_str(include_str!("../data/catalog.json")).unwrap_or_else(|e| {
            tracing::error!(error = %e, "the catalog of servers is wrong");
            File { allowed_hosts: Vec::new(), recipes: Vec::new() }
        });
        for r in &mut file.recipes {
            if r.source == Source::Npm
                && let Some((package_json, lock)) = lock_of(&r.id)
            {
                r.package_json = package_json.to_owned();
                r.lock = lock.to_owned();
            }
        }
        (file.allowed_hosts, file.recipes)
    })
}

/// The hosts that a download may come from, after the redirects that these hosts send.
pub fn allowed_hosts() -> &'static [String] {
    &catalog().0
}

pub fn recipes() -> &'static [Recipe] {
    &catalog().1
}

impl Recipe {
    pub fn is_archive(&self) -> bool {
        self.source == Source::Archive
    }

    /// The download of an archive recipe for this computer, or None when there is none.
    pub fn artifact_for(&self, target: &str) -> Option<&Artifact> {
        self.artifacts.get(target).or_else(|| self.artifacts.get("any"))
    }

    /// The path of the program of a recipe in the folder of its install, for this computer.
    pub fn entry_for(&self, target: &str) -> &str {
        if self.source == Source::Npm {
            return &self.entry;
        }
        self.artifact_for(target).and_then(|a| a.entry.as_deref()).unwrap_or(&self.entry)
    }

    /// The size of the download of a recipe in MB, for this computer (rounded up).
    pub fn size_mb(&self, target: &str) -> u64 {
        if self.source == Source::Npm {
            return self.installed_mb.ceil() as u64;
        }
        self.artifact_for(target).map_or(0, |a| a.size.div_ceil(1024 * 1024))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::languages;

    fn safe_relative(path: &str) -> bool {
        !path.is_empty() && !path.starts_with('/') && !path.split('/').any(|p| p == ".." || p.is_empty())
    }

    #[test]
    fn recipes_say_what_they_are() {
        let mut ids: Vec<_> = recipes().iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids.len(), 19);
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), 19, "an id twice");
        for r in recipes() {
            assert!(
                r.id.len() <= 64 && r.id.bytes().next().is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit()),
                "{}",
                r.id
            );
            assert!(r.id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b)), "{}", r.id);
            assert!(r.label.len() > 2 && r.license.len() > 2, "{}", r.id);
            assert!(r.homepage.starts_with("https://"), "{}", r.id);
            assert!(r.version.starts_with(|c: char| c.is_ascii_digit()), "{}", r.id);
            assert!(safe_relative(&r.entry), "{}", r.id);
        }
    }

    #[test]
    fn downloads_come_from_the_list_over_https_with_a_hash() {
        let hosts = allowed_hosts();
        assert_eq!(hosts.len(), 10);
        for r in recipes().iter().filter(|r| r.is_archive()) {
            let keys: Vec<_> = r.artifacts.keys().map(String::as_str).collect();
            assert!(
                keys == ["any"] || keys == ["darwin-arm64", "darwin-x64"],
                "{}: one file for both, or one for each: {keys:?}",
                r.id
            );
            for (key, a) in &r.artifacts {
                let here = format!("{} {key}", r.id);
                let rest = a.url.strip_prefix("https://").unwrap_or_else(|| panic!("{here}: https"));
                let authority = rest.split('/').next().unwrap_or("");
                assert!(!authority.contains('@') && !authority.contains(':'), "{here}");
                assert!(hosts.iter().any(|h| h == authority), "{here}: {authority}");
                assert_eq!(a.sha256.len(), 64, "{here}");
                assert!(a.sha256.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)), "{here}");
                assert!(a.size > 0 && a.size <= 512 * 1024 * 1024, "{here}");
                if matches!(a.format, Format::Gz | Format::File) {
                    let name = a.name.as_deref().unwrap_or("");
                    assert!(!name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)), "{here}");
                }
                if let Some(entry) = &a.entry {
                    assert!(safe_relative(entry), "{here}");
                }
            }
        }
    }

    #[test]
    fn npm_recipes_have_a_lock_file_that_names_the_registry_only() {
        for r in recipes().iter().filter(|r| r.source == Source::Npm) {
            assert!(!r.lock.is_empty() && !r.package_json.is_empty(), "{}", r.id);
            let lock: serde_json::Value = serde_json::from_str(&r.lock).unwrap();
            let package: serde_json::Value = serde_json::from_str(&r.package_json).unwrap();
            assert_eq!(package["private"], true, "{}", r.id);
            let name = r.package.as_deref().unwrap();
            assert_eq!(lock["packages"][""]["dependencies"][name].as_str(), Some(r.version.as_str()), "{}", r.id);
            for (path, entry) in lock["packages"].as_object().unwrap() {
                if path.is_empty() {
                    continue;
                }
                let resolved = entry["resolved"].as_str().unwrap_or_else(|| panic!("{}: {path}", r.id));
                assert!(resolved.starts_with("https://registry.npmjs.org/"), "{}: {resolved}", r.id);
                assert!(entry["integrity"].as_str().is_some_and(|i| i.starts_with("sha512-")), "{}: {path}", r.id);
            }
        }
    }

    #[test]
    fn sizes_and_entries_by_computer() {
        let jdtls = recipes().iter().find(|r| r.id == "jdtls").unwrap();
        assert_eq!(jdtls.size_mb("darwin-arm64"), 50);
        assert_eq!(jdtls.entry_for("darwin-x64"), "plugins");
        let lemminx = recipes().iter().find(|r| r.id == "lemminx").unwrap();
        assert_eq!(lemminx.entry_for("darwin-x64"), "lemminx-osx-x86_64");
        let ra = recipes().iter().find(|r| r.id == "rust-analyzer").unwrap();
        assert!(ra.artifact_for("linux-x64").is_none());
        let pyright = recipes().iter().find(|r| r.id == "pyright").unwrap();
        assert_eq!(pyright.size_mb("darwin-arm64"), 34);
    }

    #[test]
    fn languages_are_the_ones_of_moss() {
        let ids: Vec<_> = languages::all().iter().map(|d| d.id.as_str()).collect();
        assert!(ids.contains(&"typescript") && ids.contains(&"svelte"));
    }
}
