//! File › Open Recent. The list comes from the projects of Enigma (its repo
//! list), the most recent first. Enigma knows when a project was added, but not
//! when you opened it again, so the app keeps the order of the last opens in
//! `recent.json` (a list of project ids). A project that is not in that list
//! comes after the others, the newest added first.

use enigma::Repo;
use std::path::{Path, PathBuf};

pub const MAX_RECENT: usize = 10;

pub struct Recent {
    file: PathBuf,
    ids: Vec<String>,
}

impl Recent {
    pub fn load(file: PathBuf) -> Self {
        let ids: Vec<String> = std::fs::read(&file)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        Self { file, ids: ids.into_iter().take(MAX_RECENT * 4).collect() }
    }

    pub fn ids(&self) -> &[String] {
        &self.ids
    }

    /// A project that you opened: it goes to the front.
    pub fn touch(&mut self, id: &str) {
        self.ids.retain(|i| i != id);
        self.ids.insert(0, id.to_owned());
        self.ids.truncate(MAX_RECENT * 4);
        self.save();
    }

    fn save(&self) {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let write = || -> std::io::Result<()> {
            if let Some(dir) = self.file.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let tmp = self.file.with_extension("json.tmp");
            let mut out = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp)?;
            out.write_all(&serde_json::to_vec(&self.ids).map_err(std::io::Error::other)?)?;
            drop(out);
            std::fs::rename(tmp, &self.file)
        };
        // The menu still works from memory when the disk says no.
        if write().is_err() {
            tracing::warn!("the list of recent projects was not saved");
        }
    }
}

/// The projects for the menu: the ones you opened last first, then the others by the day they were added.
pub fn order(repos: &[Repo], recent: &[String]) -> Vec<Repo> {
    let mut out: Vec<Repo> = recent.iter().filter_map(|id| repos.iter().find(|r| &r.id == id).cloned()).collect();
    let mut rest: Vec<&Repo> = repos.iter().filter(|r| !recent.contains(&r.id)).collect();
    rest.sort_by(|a, b| b.mounted_at.cmp(&a.mounted_at));
    out.extend(rest.into_iter().cloned());
    out.truncate(MAX_RECENT);
    out
}

/// The text of a project in the menu: its name, and its place in your home as "~/…".
pub fn label(name: &str, root: &Path, home: &Path) -> String {
    let place = match root.strip_prefix(home) {
        Ok(rest) if !home.as_os_str().is_empty() => format!("~/{}", rest.display()),
        _ => root.display().to_string(),
    };
    let place = if place == "~/" { "~".to_owned() } else { place };
    format!("{name} \u{2014} {place}")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo(id: &str, name: &str, at: &str) -> Repo {
        Repo {
            id: id.into(),
            name: name.into(),
            root: PathBuf::from(format!("/Users/me/{name}")),
            mounted_at: at.into(),
            write: false,
            shell: false,
        }
    }

    #[test]
    fn the_last_opened_come_first_then_the_newest_added() {
        let repos = [
            repo("r_a", "alpha", "2026-01-01T00:00:00Z"),
            repo("r_b", "beta", "2026-02-01T00:00:00Z"),
            repo("r_c", "gamma", "2026-03-01T00:00:00Z"),
            repo("r_d", "delta", "2026-04-01T00:00:00Z"),
        ];
        let recent = ["r_a".to_owned(), "r_gone".to_owned(), "r_c".to_owned()];
        let names: Vec<_> = order(&repos, &recent).into_iter().map(|r| r.name).collect();
        assert_eq!(names, ["alpha", "gamma", "delta", "beta"]);
    }

    #[test]
    fn the_menu_has_ten_projects_at_most() {
        let repos: Vec<_> = (0..15).map(|i| repo(&format!("r_{i:02}"), &format!("p{i}"), &format!("2026-01-{:02}T00:00:00Z", i + 1))).collect();
        assert_eq!(order(&repos, &[]).len(), MAX_RECENT);
        assert_eq!(order(&repos, &[])[0].name, "p14");
    }

    #[test]
    fn touch_moves_to_the_front_and_survives_a_restart() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("recent.json");
        let mut r = Recent::load(file.clone());
        r.touch("r_a");
        r.touch("r_b");
        r.touch("r_a");
        assert_eq!(r.ids(), ["r_a", "r_b"]);
        assert_eq!(Recent::load(file.clone()).ids(), ["r_a", "r_b"]);
        std::fs::write(&file, "nonsense").unwrap();
        assert!(Recent::load(file).ids().is_empty());
    }

    #[test]
    fn labels_show_the_home_as_a_tilde() {
        let home = Path::new("/Users/me");
        assert_eq!(label("shop", Path::new("/Users/me/code/shop"), home), "shop \u{2014} ~/code/shop");
        assert_eq!(label("x", Path::new("/Volumes/disk/x"), home), "x \u{2014} /Volumes/disk/x");
        assert_eq!(label("x", Path::new("/Users/meow/x"), home), "x \u{2014} /Users/meow/x");
    }
}
