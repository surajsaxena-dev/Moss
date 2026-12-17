//! Where the programs of the assistants are: Claude Code, Codex and the Antigravity CLI. Each is
//! found as an absolute path, on the PATH of Enigma first, then in the usual install folders.
//! A task terminal (a sign-in, an install) runs the same absolute path: Moss.app sets its PATH from
//! your login shell at its start, and the terminal does not read your shell files for a task.

use crate::types::ProviderId;
use crate::util::find_program;
use std::path::PathBuf;

/// The program of each assistant. A test (or the dev server) can name another program.
#[derive(Debug, Clone, Default)]
pub struct Programs {
    /// Your home folder.
    pub home: PathBuf,
    pub claude: Option<PathBuf>,
    pub codex: Option<PathBuf>,
    pub agy: Option<PathBuf>,
    /// The PATH to search, or None for the PATH of Enigma.
    pub path_var: Option<String>,
    /// True: look only in the PATH, not in the usual install folders (for a test).
    pub only_path: bool,
}

impl Programs {
    pub fn new(home: PathBuf) -> Self {
        Self { home, ..Self::default() }
    }

    fn search(&self, name: &str) -> Option<PathBuf> {
        let path = self.path_var.clone().or_else(|| std::env::var("PATH").ok());
        find_program(name, &self.home, path.as_deref(), !self.only_path)
    }

    /// The absolute path of the program of a provider, or None when it is not installed. An
    /// assistant of your own names its program itself (`locate`).
    pub fn find(&self, provider: ProviderId) -> Option<PathBuf> {
        match provider {
            ProviderId::Claude => self.claude.clone().or_else(|| self.search("claude")),
            ProviderId::Chatgpt => self.codex.clone().or_else(|| self.search("codex")),
            ProviderId::Antigravity => self.agy.clone().or_else(|| self.search("agy")),
            ProviderId::Own => None,
        }
    }

    /// The program of an assistant of your own: its absolute path, or a name on the PATH.
    pub fn locate(&self, command: &str) -> Option<PathBuf> {
        if command.starts_with('/') {
            let path = PathBuf::from(command);
            return crate::util::runs(&path).then_some(path);
        }
        if command.is_empty() || command.contains('/') {
            return None;
        }
        self.search(command)
    }

    /// The PATH that Enigma has (from your login shell, in Moss.app).
    pub fn path_var(&self) -> String {
        self.path_var.clone().or_else(|| std::env::var("PATH").ok()).unwrap_or_default()
    }
}

/// A program of a task terminal: its absolute path, its arguments, and the variables that it adds.
pub type TaskCommand = (PathBuf, Vec<String>, Vec<(String, String)>);

/// The official install command of each program. Moss shows it, and runs it in a terminal only
/// after a dialog.
pub fn install_command(provider: ProviderId) -> &'static str {
    match provider {
        ProviderId::Claude => "curl -fsSL https://claude.ai/install.sh | bash",
        ProviderId::Chatgpt => "npm install -g @openai/codex",
        ProviderId::Antigravity => "curl -fsSL https://antigravity.google/cli/install.sh | sh",
        ProviderId::Own => "",
    }
}

/// Where the install command takes the program from, for the dialog.
pub fn install_host(provider: ProviderId) -> &'static str {
    match provider {
        ProviderId::Claude => "claude.ai",
        ProviderId::Chatgpt => "the npm registry",
        ProviderId::Antigravity => "antigravity.google",
        ProviderId::Own => "",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn finds_an_absolute_path() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let claude = bin.join("claude");
        std::fs::write(&claude, "#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        let p = Programs { home: dir.path().to_path_buf(), path_var: Some(format!("{}:relative/bin", bin.display())), only_path: true, ..Default::default() };
        assert_eq!(p.find(ProviderId::Claude), Some(claude));
        assert_eq!(p.find(ProviderId::Chatgpt), None);
        // A file that is not executable is not a program.
        std::fs::write(bin.join("codex"), "x").unwrap();
        assert_eq!(p.find(ProviderId::Chatgpt), None);
        // A relative folder of the PATH never counts: it could be the folder of a project.
        let rel = Programs { home: dir.path().to_path_buf(), path_var: Some("bin".to_owned()), only_path: true, ..Default::default() };
        assert_eq!(rel.find(ProviderId::Claude), None);
        let named = Programs { claude: Some(PathBuf::from("/x/claude")), ..Default::default() };
        assert_eq!(named.find(ProviderId::Claude), Some(PathBuf::from("/x/claude")));
    }
}
