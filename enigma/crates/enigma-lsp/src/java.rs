//! The start of the Eclipse JDT Language Server (the Java server).
//!
//! The server is a set of jars of the Eclipse OSGi runtime: it starts with
//! `java -jar org.eclipse.equinox.launcher_*.jar` and some options. This is
//! what its own launcher script (bin/jdtls.py in the archive) does, and what
//! the Java extension of VS Code does. Enigma does it itself, so the computer
//! needs no Python for it.
//!
//! - The server needs Java 21 or later to run. It can analyze a project of an
//!   older Java release: the project names the release in its build.
//! - Everything that the server writes goes in a folder of Moss for the repo
//!   (`<home>/lsp/jdtls/<repo id>/`): its workspace, and its configuration.
//!   The files of the server itself stay as they are, read only.

use crate::servers::SpawnContext;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct JdtlsParts {
    /// The jar of the launcher of Equinox.
    pub launcher: PathBuf,
    /// The shared configuration of this kind of computer: config_mac_arm or config_mac.
    pub config: PathBuf,
}

/// The files of the server in a folder: the launcher and the configuration. None when the folder is not a server.
pub fn find_jdtls_parts(server_dir: &Path, arch: &str) -> Option<JdtlsParts> {
    let mut jars: Vec<String> = std::fs::read_dir(server_dir.join("plugins"))
        .ok()?
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .filter(|n| n.starts_with("org.eclipse.equinox.launcher_") && n.ends_with(".jar") && !n.contains('/'))
        .collect();
    jars.sort();
    let jar = jars.pop()?;
    let wanted: &[&str] = if arch == "arm64" { &["config_mac_arm", "config_mac"] } else { &["config_mac"] };
    let config = wanted.iter().map(|n| server_dir.join(n)).find(|d| d.exists())?;
    Some(JdtlsParts { launcher: server_dir.join("plugins").join(jar), config })
}

/// The folder of the server for one repo.
pub fn jdtls_base(ctx: &SpawnContext) -> PathBuf {
    ctx.home.join("lsp").join("jdtls").join(&ctx.repo_id)
}

pub fn prepare_jdtls(ctx: &SpawnContext) -> std::io::Result<()> {
    let base = jdtls_base(ctx);
    for sub in ["data", "configuration"] {
        crate::servers::make_private_dir(&base.join(sub))?;
    }
    Ok(())
}

/// The arguments for `java`, for a server with these parts and a Java of this release.
pub fn jdtls_args(parts: &JdtlsParts, ctx: &SpawnContext, java_major: u32) -> Vec<String> {
    let base = jdtls_base(ctx);
    let text = |p: &Path| p.to_string_lossy().into_owned();
    let mut args: Vec<String> = vec![
        "-Declipse.application=org.eclipse.jdt.ls.core.id1".into(),
        "-Dosgi.bundles.defaultStartLevel=4".into(),
        "-Declipse.product=org.eclipse.jdt.ls.core.product".into(),
        "-Dosgi.checkConfiguration=true".into(),
        // The shared configuration is read only; the changes go to the folder of the repo (cascaded).
        format!("-Dosgi.sharedConfiguration.area={}", text(&parts.config)),
        "-Dosgi.sharedConfiguration.area.readOnly=true".into(),
        "-Dosgi.configuration.cascaded=true".into(),
        "-Dsun.zip.disableMemoryMapping=true".into(),
        "-Xms256m".into(),
        "-Xmx2g".into(),
        "--add-modules=ALL-SYSTEM".into(),
        "--add-opens".into(),
        "java.base/java.util=ALL-UNNAMED".into(),
        "--add-opens".into(),
        "java.base/java.lang=ALL-UNNAMED".into(),
    ];
    if java_major >= 24 {
        args.push("-Djdk.xml.maxGeneralEntitySizeLimit=0".into());
        args.push("-Djdk.xml.totalEntitySizeLimit=0".into());
    }
    args.extend([
        "-jar".into(),
        text(&parts.launcher),
        "-configuration".into(),
        text(&base.join("configuration")),
        "-data".into(),
        text(&base.join("data")),
    ]);
    args
}

/// The settings of the server. Builds run offline (Moss downloads nothing for a project), the server
/// does not download sources, and it does not ask the network for anything else.
pub fn jdtls_settings() -> Value {
    json!({
        "java": {
            "import": {
                "gradle": { "offline": { "enabled": true } },
                "maven": { "offline": { "enabled": true } },
            },
            "eclipse": { "downloadSources": false },
            "maven": { "downloadSources": false },
            "autobuild": { "enabled": true },
            "contentProvider": { "preferred": null },
            "configuration": { "checkProjectSettingsExclusions": false },
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_launcher_and_the_configuration_of_this_computer() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        assert!(find_jdtls_parts(root, "arm64").is_none());
        std::fs::create_dir_all(root.join("plugins")).unwrap();
        std::fs::write(root.join("plugins/org.eclipse.equinox.launcher_1.6.0.jar"), "").unwrap();
        std::fs::write(root.join("plugins/org.eclipse.equinox.launcher_1.7.0.jar"), "").unwrap();
        std::fs::write(root.join("plugins/other.jar"), "").unwrap();
        // No configuration for this computer yet.
        assert!(find_jdtls_parts(root, "arm64").is_none());
        std::fs::create_dir_all(root.join("config_mac")).unwrap();
        let parts = find_jdtls_parts(root, "x64").unwrap();
        assert!(parts.launcher.ends_with("org.eclipse.equinox.launcher_1.7.0.jar"));
        assert!(parts.config.ends_with("config_mac"));
        std::fs::create_dir_all(root.join("config_mac_arm")).unwrap();
        assert!(find_jdtls_parts(root, "arm64").unwrap().config.ends_with("config_mac_arm"));
    }

    #[test]
    fn arguments_keep_everything_in_the_folder_of_the_repo() {
        let parts = JdtlsParts { launcher: "/s/plugins/l.jar".into(), config: "/s/config_mac".into() };
        let ctx = SpawnContext { home: "/h".into(), repo_id: "r_abc12345".into() };
        let args = jdtls_args(&parts, &ctx, 21);
        assert!(args.contains(&"-Dosgi.sharedConfiguration.area=/s/config_mac".to_owned()));
        let tail = &args[args.len() - 6..];
        assert_eq!(tail, ["-jar", "/s/plugins/l.jar", "-configuration", "/h/lsp/jdtls/r_abc12345/configuration", "-data", "/h/lsp/jdtls/r_abc12345/data"]);
        assert!(!args.iter().any(|a| a.contains("maxGeneralEntitySizeLimit")));
        assert!(jdtls_args(&parts, &ctx, 24).iter().any(|a| a.contains("maxGeneralEntitySizeLimit")));
    }
}
