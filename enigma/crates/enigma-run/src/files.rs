//! The files that Moss proposes for the local cloud: `compose.local.yml`, `.env.local`,
//! `scripts/run-local.sh` and `scripts/local-cloud-init.sh` (the resources that the code needs).
//! These functions only make text. The screens show a preview, and save
//! the files with `fs.write` under the consent "write".
//!
//! Safe by default: the images have a fixed version, the ports open on 127.0.0.1 only, the values
//! of `.env.local` are dummy values that open nothing real, and the Docker socket stays out unless
//! you turn on "services that run their own containers".

use crate::emulators::Emulator;
use crate::resources::{self, Resource};
use serde::Serialize;

/// A file that Moss proposes. Nothing is written by the call that makes it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Proposed {
    pub path: String,
    pub text: String,
    pub why: String,
    /// "Each line in plain words".
    pub explain: Vec<String>,
}

/// How the app starts, for `scripts/run-local.sh`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunLine {
    /// The folder of the app, relative to the project ("" for the root).
    pub folder: String,
    pub command: String,
}

/// The well-known development key of the Azure storage emulators: it opens nothing real.
const AZURE_DEV_KEY: &str = "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";

pub fn compose_local(providers: &[&Emulator], heavy: bool, engine: &str) -> Proposed {
    let mut text = String::new();
    text.push_str("# Moss: a local copy of the cloud that your code calls. It runs on this Mac only.\n");
    text.push_str(&format!("# Start:  {engine} compose -f compose.local.yml up -d\n"));
    text.push_str(&format!("# Stop:   {engine} compose -f compose.local.yml down\n"));
    text.push_str("services:\n");
    let mut explain = vec!["services: lists what the container engine starts. There is one entry for each local cloud.".to_owned()];
    for e in providers {
        text.push_str(&format!("  {}:\n    image: {}\n    ports:\n      - \"127.0.0.1:{}:{}\"\n", e.service, e.image_ref(), e.port, e.port));
        if heavy {
            text.push_str("    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n");
        }
        explain.push(format!("image: {} is the local copy of {}. Its version is fixed, so it behaves the same tomorrow.", e.image_ref(), e.label));
        explain.push(format!(
            "ports: \"127.0.0.1:{p}:{p}\" opens port {p} on this Mac only. Other computers on your network cannot reach it.",
            p = e.port
        ));
    }
    if heavy {
        let names: Vec<String> = providers.iter().map(|e| format!("{} ({})", e.label, e.heavy)).collect();
        explain.push(format!(
            "volumes: /var/run/docker.sock gives the local cloud control of Docker on this Mac, so it can start containers for these services: {}. Remove the line to turn it off.",
            names.join("; ")
        ));
    }
    Proposed {
        path: "compose.local.yml".to_owned(),
        text,
        why: "Starts a local copy of the cloud services your code calls, on this Mac, so nothing reaches a real cloud.".to_owned(),
        explain,
    }
}

/// The lines of `.env.local` and their plain words, for one provider.
fn env_block(e: &Emulator) -> (Vec<String>, Vec<String>) {
    match e.provider {
        "aws" => (
            vec![
                "# AWS".to_owned(),
                format!("AWS_ENDPOINT_URL={}", e.url()),
                "AWS_REGION=us-east-1".to_owned(),
                "AWS_DEFAULT_REGION=us-east-1".to_owned(),
                "AWS_ACCESS_KEY_ID=local".to_owned(),
                "AWS_SECRET_ACCESS_KEY=local".to_owned(),
            ],
            vec![
                "AWS_ENDPOINT_URL sends every AWS call of your code to this Mac. The AWS SDKs and the AWS CLI read it.".to_owned(),
                "AWS_REGION and AWS_DEFAULT_REGION name the region. The first is read by the Java, JavaScript and Go SDKs, the second by Python (boto3).".to_owned(),
                "Any key works here: the local cloud does not check it. Your real AWS keys are never read.".to_owned(),
            ],
        ),
        "azure" => (
            vec![
                "# Azure".to_owned(),
                format!(
                    "AZURE_STORAGE_CONNECTION_STRING=DefaultEndpointsProtocol=http;AccountName=devstoreaccount1;AccountKey={AZURE_DEV_KEY};BlobEndpoint={u}/devstoreaccount1;QueueEndpoint={u}/devstoreaccount1-queue;TableEndpoint={u}/devstoreaccount1-table;",
                    u = e.url()
                ),
            ],
            vec![
                "The standard development connection string points every Azure storage client at this Mac.".to_owned(),
                "Its key is the public development key. It opens nothing real.".to_owned(),
            ],
        ),
        "gcp" => (
            vec![
                "# Google Cloud".to_owned(),
                format!("STORAGE_EMULATOR_HOST={}", e.url()),
                format!("PUBSUB_EMULATOR_HOST=localhost:{}", e.port),
                format!("FIRESTORE_EMULATOR_HOST=localhost:{}", e.port),
                "GOOGLE_CLOUD_PROJECT=moss-local".to_owned(),
            ],
            vec![
                "Each Google client library reads its own …_EMULATOR_HOST and then talks to this Mac.".to_owned(),
                "GOOGLE_CLOUD_PROJECT names a project that exists only here. No key is checked, and your Google account is never used.".to_owned(),
            ],
        ),
        _ => (
            vec![
                "# Oracle Cloud".to_owned(),
                "# The OCI SDK has no variable for this.".to_owned(),
                "# Moss shows the one line to add where your client is made:".to_owned(),
                format!("# client.setEndpoint(\"{}\")", e.url()),
            ],
            vec![
                "The OCI SDK takes the address in code, so Moss shows the line instead of writing a variable.".to_owned(),
                "Any key works here: the signature is read, never checked.".to_owned(),
            ],
        ),
    }
}

/// `.env.local`. `names` are the settings that name the resources of the local cloud
/// (`ORDERS_QUEUE_URL=http://localhost:4566/000000000000/orders`).
pub fn env_local(providers: &[&Emulator], names: &[(String, String)]) -> Proposed {
    let mut lines = vec![
        "# Moss: settings for the local cloud on this Mac. They open nothing real.".to_owned(),
        "# Keep real keys out of this file, and keep this file out of git: add \".env.local\" to .gitignore.".to_owned(),
    ];
    let mut explain = Vec::new();
    for e in providers {
        let (block, words) = env_block(e);
        lines.push(String::new());
        lines.extend(block);
        explain.extend(words);
    }
    if !names.is_empty() {
        lines.push(String::new());
        lines.push("# The resources that your code reads from its settings, in the local cloud".to_owned());
        lines.extend(names.iter().map(|(k, v)| format!("{k}={v}")));
        explain.push("The last block gives each setting that names a bucket, a queue or a table the one of the local cloud, so your code finds it there.".to_owned());
    }
    explain.push("127.0.0.1 in the compose file keeps the local cloud closed to other computers on your network.".to_owned());
    let mut text = lines.join("\n");
    text.push('\n');
    Proposed {
        path: ".env.local".to_owned(),
        text,
        why: "Points your code at the local cloud with dummy keys, so it never needs a real key here.".to_owned(),
        explain,
    }
}

pub fn run_local(providers: &[&Emulator], engine: &str, run: Option<&RunLine>) -> Proposed {
    let ports: Vec<String> = providers.iter().map(|e| e.port.to_string()).collect();
    let mut text = String::new();
    text.push_str("#!/bin/sh\n");
    text.push_str("# Moss: start the local cloud, wait until it answers, then start the app.\n");
    text.push_str("# Run it from anywhere: sh scripts/run-local.sh\n");
    text.push_str("set -eu\n");
    text.push_str("cd \"$(dirname \"$0\")/..\"\n\n");
    text.push_str(&format!("{engine} compose -f compose.local.yml up -d\n\n"));
    text.push_str(&format!("for port in {}; do\n", ports.join(" ")));
    text.push_str("  tries=0\n");
    text.push_str("  until nc -z 127.0.0.1 \"$port\" 2>/dev/null; do\n");
    text.push_str("    tries=$((tries + 1))\n");
    text.push_str("    if [ \"$tries\" -gt 60 ]; then\n");
    text.push_str("      echo \"The local cloud did not answer on port $port.\" >&2\n");
    text.push_str("      exit 1\n");
    text.push_str("    fi\n");
    text.push_str("    sleep 1\n");
    text.push_str("  done\n");
    text.push_str("done\n\n");
    text.push_str("if [ -f .env.local ]; then\n");
    text.push_str("  while IFS= read -r line; do\n");
    text.push_str("    case \"$line\" in\n");
    text.push_str("      ''|'#'*) ;;\n");
    text.push_str("      *=*) export \"$line\" ;;\n");
    text.push_str("    esac\n");
    text.push_str("  done < .env.local\n");
    text.push_str("fi\n\n");
    text.push_str("if [ -f scripts/local-cloud-init.sh ]; then\n");
    text.push_str("  sh scripts/local-cloud-init.sh || echo \"Some resources were not made: see above.\" >&2\n");
    text.push_str("fi\n\n");
    let start = match run {
        Some(r) if r.folder.is_empty() => format!("exec {}\n", r.command),
        Some(r) => format!("cd {} && exec {}\n", crate::util::shell_word(&r.folder), r.command),
        None => "echo \"The local cloud runs. Start your app now: its settings are in .env.local.\"\n".to_owned(),
    };
    text.push_str(&start);
    let mut explain = vec![
        "cd \"$(dirname \"$0\")/..\" goes to the folder of the project, wherever you start the script from.".to_owned(),
        format!("{engine} compose -f compose.local.yml up -d starts the local cloud in the background."),
        "The loop waits, for at most a minute, until each local cloud answers on its port.".to_owned(),
        "The next block reads each setting of .env.local, so the app that starts next sees them.".to_owned(),
        "Then scripts/local-cloud-init.sh, when it is there, makes the buckets, queues and tables that your code needs.".to_owned(),
    ];
    explain.push(match run {
        Some(r) => format!("The last line starts the app with {}.", r.command),
        None => "Moss could not tell how the app starts, so the last line only says so. Replace it with your start command.".to_owned(),
    });
    Proposed {
        path: "scripts/run-local.sh".to_owned(),
        text,
        why: "Starts the local cloud, waits until it answers, then starts the app with its settings, all in order.".to_owned(),
        explain,
    }
}

/// The files for the local cloud of these providers, in the order that they are shown. The script
/// that makes the resources comes last, when Moss can make any.
pub fn cloud_files(providers: &[&Emulator], heavy: bool, engine: &str, run: Option<&RunLine>, found: &[Resource]) -> Vec<Proposed> {
    let mut out = vec![
        compose_local(providers, heavy, engine),
        env_local(providers, &resources::env_lines(found, providers)),
        run_local(providers, engine, run),
    ];
    out.extend(resources::init_script(found, providers));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::emulators::{EMULATORS, find};

    #[test]
    fn the_compose_file_is_pinned_and_closed() {
        for e in &EMULATORS {
            let p = compose_local(&[e], false, "docker");
            assert!(p.text.contains(&format!("image: {}", e.image_ref())));
            assert!(p.text.contains(&format!("- \"127.0.0.1:{p}:{p}\"", p = e.port)));
            assert!(!p.text.contains("latest") && !p.text.contains("docker.sock"));
            let parsed = crate::stack::compose_services(&p.text);
            assert_eq!(parsed.len(), 1);
            assert_eq!(parsed[0].image.as_deref(), Some(e.image_ref().as_str()));
        }
        let all: Vec<&Emulator> = EMULATORS.iter().collect();
        let heavy = compose_local(&all, true, "docker");
        assert_eq!(heavy.text.matches("- /var/run/docker.sock:/var/run/docker.sock").count(), 4);
        assert!(!heavy.text.contains("0.0.0.0"));
    }

    #[test]
    fn the_env_file_has_dummy_values_only() {
        let all: Vec<&Emulator> = EMULATORS.iter().collect();
        let p = env_local(&all, &[("ORDERS_QUEUE_URL".to_owned(), "http://localhost:4566/000000000000/orders".to_owned())]);
        assert!(p.text.contains("AWS_ENDPOINT_URL=http://localhost:4566"));
        assert!(p.text.contains("AWS_ACCESS_KEY_ID=local"));
        assert!(p.text.contains("STORAGE_EMULATOR_HOST=http://localhost:4588"));
        assert!(p.text.contains("# client.setEndpoint(\"http://localhost:4599\")"));
        assert!(p.text.contains("BlobEndpoint=http://localhost:4577/devstoreaccount1;"));
        assert!(p.text.contains(".gitignore"));
        assert!(p.text.ends_with("ORDERS_QUEUE_URL=http://localhost:4566/000000000000/orders\n"));
        // Each setting line is NAME=value with no quotes, so the env files of Docker read it as it is.
        for line in p.text.lines().filter(|l| !l.starts_with('#') && !l.is_empty()) {
            assert!(line.contains('=') && !line.contains('"') && !line.contains('\''), "{line}");
        }
        assert!(!p.explain.is_empty());
    }

    #[test]
    fn the_run_script() {
        let aws = find("aws").unwrap();
        let p = run_local(&[aws], "docker", Some(&RunLine { folder: "backend".into(), command: "./mvnw spring-boot:run".into() }));
        assert!(p.text.starts_with("#!/bin/sh\n") && p.text.contains("for port in 4566; do"));
        assert!(p.text.ends_with("cd backend && exec ./mvnw spring-boot:run\n"));
        assert!(p.text.contains("if [ -f scripts/local-cloud-init.sh ]; then\n  sh scripts/local-cloud-init.sh"));
        let p = run_local(&[aws], "podman", None);
        assert!(p.text.contains("podman compose -f compose.local.yml up -d") && p.text.contains("Start your app now"));
    }
}
