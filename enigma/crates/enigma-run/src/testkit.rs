//! A project in a temporary folder, for the unit tests of this module.

use crate::tree::Tree;
pub struct Fixture {
    /// Held so the folder lives as long as the fixture.
    pub _dir: tempfile::TempDir,
    pub tree: Tree,
}

/// A project with these files. A path that ends with "*" gets the executable bit (the wrapper
/// of a build tool).
pub fn fixture(files: &[(&str, &str)]) -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    for (path, text) in files {
        let (path, exec) = match path.strip_suffix('*') {
            Some(p) => (p, true),
            None => (*path, false),
        };
        let abs = root.join(path);
        std::fs::create_dir_all(abs.parent().unwrap()).unwrap();
        std::fs::write(&abs, text).unwrap();
        if exec {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&abs, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }
    let tree = Tree::new(&root);
    Fixture { _dir: dir, tree }
}
