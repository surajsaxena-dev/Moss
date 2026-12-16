//! The files that Moss proposes for the Ship step: `scripts/deploy.sh` (a rehearsal on the local
//! cloud, and a real target that only prints), and a Dockerfile (with a .dockerignore) when the
//! project has none. These functions only make text; the screens save the files.
//!
//! Moss never deploys to a real cloud and never holds the keys of one. `--target local` runs on
//! this Mac. A real target prints the lines that you run yourself, with your own sign-in.

use crate::files::Proposed;
use crate::stack::{Role, Stack};

pub struct ShipInput<'a> {
    /// The name of the app: the folder of the project, as an image name.
    pub app: &'a str,
    pub stack: Option<&'a Stack>,
    /// The name of the crate, for a Rust binary.
    pub bin_name: Option<&'a str>,
    /// The project has a compose.local.yml.
    pub compose_local: bool,
    /// The ports of the local cloud that the app calls.
    pub ports: &'a [u16],
    pub has_dockerfile: bool,
    pub has_dockerignore: bool,
    /// "docker" or "podman".
    pub engine: &'a str,
}

/// The name of an image from the name of a folder: lower case letters, digits and "-".
pub fn image_name(folder: &str) -> String {
    let mut out: String = folder
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    while out.contains("--") {
        out = out.replace("--", "-");
    }
    let out = out.trim_matches('-').to_owned();
    if out.is_empty() { "app".to_owned() } else { out }
}

/// The port that an app of this stack listens on, when nothing says otherwise.
pub fn default_port(stack: Option<&Stack>) -> u16 {
    match stack.map(|s| s.rule.family) {
        Some("node") => 3000,
        Some("python") => 8000,
        _ => 8080,
    }
}

fn digits(text: &str) -> Vec<u32> {
    text.split(|c: char| !c.is_ascii_digit()).filter(|p| !p.is_empty()).filter_map(|p| p.parse().ok()).collect()
}

/// The JDK of the image: the oldest long-term release that is not older than the one the project asks for.
fn jdk(stack: &Stack) -> u32 {
    let asked = stack.version.as_ref().and_then(|v| digits(&v.text).first().copied()).unwrap_or(21);
    [8, 11, 17, 21, 25].into_iter().find(|v| *v >= asked).unwrap_or(25)
}

fn node_major(stack: &Stack) -> u32 {
    match stack.version.as_ref() {
        Some(v) if !v.text.contains(">") && !v.text.contains('<') && !v.text.contains("lts") => digits(&v.text).first().copied().filter(|m| (14..100).contains(m)).unwrap_or(24),
        _ => 24,
    }
}

fn python_minor(stack: &Stack) -> String {
    match stack.version.as_ref() {
        Some(v) if !v.text.contains('>') && !v.text.contains('<') => {
            let d = digits(&v.text);
            match (d.first(), d.get(1)) {
                (Some(3), Some(m)) if (8..20).contains(m) => format!("3.{m}"),
                _ => "3.13".to_owned(),
            }
        }
        _ => "3.13".to_owned(),
    }
}

fn go_minor(stack: &Stack) -> String {
    let d = stack.version.as_ref().map(|v| digits(&v.text)).unwrap_or_default();
    match (d.first(), d.get(1)) {
        (Some(1), Some(m)) if (13..=25).contains(m) => format!("1.{m}"),
        _ => "1.25".to_owned(),
    }
}

/// A WORKDIR line for the folder of the stack, when it is not the root of the project.
fn workdir(base: &str, stack: &Stack) -> String {
    if stack.folder.is_empty() { String::new() } else { format!("WORKDIR {base}/{}\n", stack.folder) }
}

/// The arguments of a Python program, after the interpreter, from a run command of a stack.
fn python_args(command: &str) -> Option<Vec<String>> {
    for prefix in ["uv run python ", "poetry run python ", "python3 ", ".venv/bin/python "] {
        if let Some(rest) = command.strip_prefix(prefix) {
            return Some(rest.split_whitespace().map(str::to_owned).collect());
        }
    }
    None
}

fn json_list(items: &[String]) -> String {
    format!("[{}]", items.iter().map(|i| format!("\"{}\"", i.replace('\\', "\\\\").replace('"', "\\\""))).collect::<Vec<_>>().join(", "))
}

/// A Dockerfile for the stack, and its lines in plain words. None for a stack that has no template.
pub fn dockerfile(stack: &Stack, bin_name: Option<&str>, port: u16) -> Option<(String, Vec<String>)> {
    let mut explain: Vec<String> = Vec::new();
    let mut t = String::new();
    let run = stack.step(Role::Run);
    match stack.rule.family {
        "jvm" => {
            let v = jdk(stack);
            let maven = stack.rule.id == "maven";
            let (builder, build, jar) = if maven {
                let builder = if stack.wrapper { format!("eclipse-temurin:{v}-jdk") } else { format!("maven:3.9-eclipse-temurin-{v}") };
                (builder, format!("{} -q -DskipTests package", stack.tool), "target")
            } else {
                let builder = if stack.wrapper {
                    format!("eclipse-temurin:{v}-jdk")
                } else if v >= 25 {
                    "gradle:9-jdk25".to_owned()
                } else {
                    format!("gradle:8-jdk{v}")
                };
                (builder, format!("{} assemble --no-daemon", stack.tool), "build/libs")
            };
            t.push_str("# Moss: builds the app in one image and runs it in a smaller one.\n");
            t.push_str(&format!("FROM {builder} AS build\n"));
            t.push_str("WORKDIR /app\nCOPY . .\n");
            t.push_str(&workdir("/app", stack));
            t.push_str(&format!("RUN {build}\n"));
            t.push_str(&format!("RUN cp \"$(ls {jar}/*.jar | grep -v -e '/original-' -e '-plain.jar' -e '-sources.jar' -e '-javadoc.jar' | head -n 1)\" /app/app.jar\n\n"));
            t.push_str(&format!("FROM eclipse-temurin:{v}-jre\nWORKDIR /app\nCOPY --from=build /app/app.jar app.jar\nUSER 10001\nEXPOSE {port}\nENTRYPOINT [\"java\", \"-jar\", \"app.jar\"]\n"));
            explain.push(format!("FROM {builder} AS build starts from an image that has Java {v} and your build tool, to build the app."));
            explain.push(format!("RUN {build} builds the app without the tests, as step 3 does."));
            explain.push(format!("FROM eclipse-temurin:{v}-jre starts a second, smaller image that can only run Java, and copies the jar into it."));
            explain.push("USER 10001 runs the app as a user with no rights, not as root.".to_owned());
        }
        "node" => {
            let bun = stack.rule.id == "bun";
            let base = if bun { "oven/bun:1-alpine".to_owned() } else { format!("node:{}-alpine", node_major(stack)) };
            let install = match stack.rule.id {
                "pnpm" => "corepack enable && pnpm install --frozen-lockfile",
                "yarn" => "corepack enable && yarn install --frozen-lockfile",
                "bun" => "bun install --frozen-lockfile",
                _ => "if [ -f package-lock.json ]; then npm ci; else npm install; fi",
            };
            t.push_str("# Moss: a small image for a Node app. Check the last line: it must start your app.\n");
            t.push_str(&format!("FROM {base}\nWORKDIR /app\nCOPY . .\n"));
            t.push_str(&workdir("/app", stack));
            t.push_str(&format!("RUN {install}\n"));
            if stack.step(Role::Build).is_some() {
                t.push_str(&format!("RUN {} run build\n", stack.tool));
            }
            t.push_str(&format!("ENV NODE_ENV=production\nEXPOSE {port}\nUSER {}\n", if bun { "bun" } else { "node" }));
            let cmd = match (run.map(|r| r.name.as_str()), stack.entry.as_ref()) {
                (Some("start"), _) => Some(vec![stack.tool.clone(), "run".to_owned(), "start".to_owned()]),
                (_, Some(e)) if [".js", ".mjs", ".cjs"].iter().any(|x| e.text.ends_with(x)) && !e.text.contains(' ') => Some(vec!["node".to_owned(), e.text.clone()]),
                _ => None,
            };
            match cmd {
                Some(c) => t.push_str(&format!("CMD {}\n", json_list(&c))),
                None => t.push_str("# Moss could not tell how this app starts. Add the line: CMD [\"npm\", \"run\", \"start\"]\n"),
            }
            explain.push(format!("FROM {base} starts from a small image that has Node."));
            explain.push(format!("RUN {install} installs the packages of the project."));
            explain.push("ENV NODE_ENV=production tells the packages to run in their fast, quiet mode.".to_owned());
            explain.push("USER node runs the app as a user with no rights, not as root.".to_owned());
        }
        "python" => {
            let base = format!("python:{}-slim", python_minor(stack));
            let (install, py) = match stack.rule.id {
                "uv" => ("pip install --no-cache-dir uv && uv sync --frozen --no-dev".to_owned(), ".venv/bin/python"),
                "poetry" => ("pip install --no-cache-dir poetry && poetry config virtualenvs.in-project true && poetry install --only main --no-root".to_owned(), ".venv/bin/python"),
                _ if stack.step(Role::Prepare).is_some_and(|s| s.command.contains("-r requirements.txt")) => ("pip install --no-cache-dir -r requirements.txt".to_owned(), "python"),
                _ => ("pip install --no-cache-dir .".to_owned(), "python"),
            };
            t.push_str("# Moss: a small image for a Python app. Check the last line: it must start your app.\n");
            t.push_str(&format!("FROM {base}\nWORKDIR /app\nCOPY . .\n"));
            t.push_str(&workdir("/app", stack));
            t.push_str(&format!("RUN {install}\nENV PYTHONUNBUFFERED=1\nEXPOSE {port}\nUSER 10001\n"));
            match run.and_then(|r| python_args(&r.command)) {
                Some(mut args) => {
                    if args.first().is_some_and(|a| a == "manage.py") && args.get(1).is_some_and(|a| a == "runserver") {
                        args.push(format!("0.0.0.0:{port}"));
                    } else if args.windows(2).any(|w| w[0] == "-m" && w[1] == "uvicorn") {
                        args.extend(["--host".to_owned(), "0.0.0.0".to_owned(), "--port".to_owned(), port.to_string()]);
                    }
                    let mut cmd = vec![py.to_owned()];
                    cmd.extend(args);
                    t.push_str(&format!("CMD {}\n", json_list(&cmd)));
                }
                None => t.push_str("# Moss could not tell how this app starts. Add the line: CMD [\"python\", \"main.py\"]\n"),
            }
            explain.push(format!("FROM {base} starts from a small image that has Python."));
            explain.push(format!("RUN {install} installs the packages of the project."));
            explain.push("USER 10001 runs the app as a user with no rights, not as root.".to_owned());
        }
        "go" => {
            let main = run.and_then(|r| r.command.strip_prefix("go run ")).unwrap_or(".").to_owned();
            let v = go_minor(stack);
            t.push_str("# Moss: builds the program in one image and runs it in a very small one.\n");
            t.push_str(&format!("FROM golang:{v}-alpine AS build\nWORKDIR /src\nCOPY . .\n"));
            t.push_str(&workdir("/src", stack));
            t.push_str(&format!("RUN CGO_ENABLED=0 go build -o /out/app {main}\n\n"));
            t.push_str(&format!("FROM alpine:3.22\nRUN apk add --no-cache ca-certificates\nCOPY --from=build /out/app /app\nUSER 10001\nEXPOSE {port}\nENTRYPOINT [\"/app\"]\n"));
            explain.push(format!("FROM golang:{v}-alpine AS build starts from an image that has Go, to build the program."));
            explain.push(format!("RUN CGO_ENABLED=0 go build -o /out/app {main} makes one program that needs nothing else to run."));
            explain.push("FROM alpine:3.22 starts a second image that is only a few megabytes, and copies the program into it.".to_owned());
        }
        "rust" => {
            let bin = bin_name.unwrap_or("app");
            let target = if stack.folder.is_empty() { "target".to_owned() } else { format!("{}/target", stack.folder) };
            t.push_str("# Moss: builds the program in one image and runs it in a small one.\n");
            t.push_str("FROM rust:1-slim-bookworm AS build\nWORKDIR /src\nCOPY . .\n");
            t.push_str(&workdir("/src", stack));
            t.push_str("RUN cargo build --release\n\n");
            t.push_str(&format!("FROM debian:bookworm-slim\nRUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*\nCOPY --from=build /src/{target}/release/{bin} /usr/local/bin/app\nUSER 10001\nEXPOSE {port}\nENTRYPOINT [\"app\"]\n"));
            explain.push("FROM rust:1-slim-bookworm AS build starts from an image that has Rust, to build the program.".to_owned());
            explain.push("RUN cargo build --release builds the fast version of the program.".to_owned());
            explain.push("FROM debian:bookworm-slim starts a second, small image, and copies only the program into it.".to_owned());
        }
        _ => return None,
    }
    explain.push(format!("EXPOSE {port} says which port the app listens on. Change it when your app uses another one."));
    Some((t, explain))
}

const DOCKERIGNORE: &str = ".git\n.gitignore\n.env\n.env.*\nnode_modules\ntarget\nbuild\ndist\n.venv\n__pycache__\n*.log\n.DS_Store\n";

/// The script that rehearses a deploy on the local cloud, or prints a real deploy.
pub fn deploy_script(i: &ShipInput<'_>, port: u16) -> Proposed {
    let engine = i.engine;
    let host = if engine == "podman" { "host.containers.internal" } else { "host.docker.internal" };
    let mut t = String::new();
    t.push_str("#!/bin/sh\n");
    t.push_str("# Moss: rehearse a deploy on this Mac, or print what a real deploy would run.\n");
    t.push_str("#\n");
    t.push_str("#   sh scripts/deploy.sh --target local   builds the image, pushes it to a registry on this Mac,\n");
    t.push_str("#                                         and starts it next to the local cloud. Nothing leaves this Mac.\n");
    t.push_str("#   sh scripts/deploy.sh --target aws     only PRINTS the lines for AWS (also: azure, gcp, oci).\n");
    t.push_str("#                                         Run them yourself, with your own sign-in. Moss never does.\n");
    t.push_str("set -eu\n");
    t.push_str("cd \"$(dirname \"$0\")/..\"\n\n");
    t.push_str(&format!("ENGINE=\"${{ENGINE:-{engine}}}\"\n"));
    t.push_str(&format!("APP=\"${{APP:-{}}}\"\n", i.app));
    t.push_str(&format!("PORT=\"${{PORT:-{port}}}\"\n"));
    t.push_str("TAG=\"${TAG:-$(date +%Y%m%d%H%M%S)}\"\n");
    t.push_str("REGISTRY=\"127.0.0.1:5001\"\n\n");
    t.push_str("target=\"\"\n");
    t.push_str("while [ \"$#\" -gt 0 ]; do\n");
    t.push_str("  case \"$1\" in\n");
    t.push_str("    --target)\n");
    t.push_str("      if [ \"$#\" -lt 2 ]; then\n");
    t.push_str("        echo \"Say where after --target: local, aws, azure, gcp or oci.\" >&2\n");
    t.push_str("        exit 2\n");
    t.push_str("      fi\n");
    t.push_str("      target=\"$2\"\n");
    t.push_str("      shift 2 ;;\n");
    t.push_str("    --target=*) target=\"${1#--target=}\"; shift ;;\n");
    t.push_str("    *) echo \"Unknown option: $1\" >&2; exit 2 ;;\n");
    t.push_str("  esac\n");
    t.push_str("done\n");
    t.push_str("if [ -z \"$target\" ]; then\n");
    t.push_str("  echo \"Say where: --target local, aws, azure, gcp or oci.\" >&2\n");
    t.push_str("  exit 2\n");
    t.push_str("fi\n\n");

    t.push_str("deploy_local() {\n");
    if i.compose_local {
        t.push_str("  # 1. The local cloud that the app calls.\n");
        t.push_str("  \"$ENGINE\" compose -f compose.local.yml up -d\n");
    }
    if !i.ports.is_empty() {
        let ports: Vec<String> = i.ports.iter().map(u16::to_string).collect();
        t.push_str(&format!("  for port in {}; do\n", ports.join(" ")));
        t.push_str("    tries=0\n");
        t.push_str("    until nc -z 127.0.0.1 \"$port\" 2>/dev/null; do\n");
        t.push_str("      tries=$((tries + 1))\n");
        t.push_str("      if [ \"$tries\" -gt 60 ]; then\n");
        t.push_str("        echo \"The local cloud did not answer on port $port.\" >&2\n");
        t.push_str("        exit 1\n");
        t.push_str("      fi\n");
        t.push_str("      sleep 1\n");
        t.push_str("    done\n");
        t.push_str("  done\n");
    }
    t.push_str("  # 2. The image.\n");
    t.push_str("  \"$ENGINE\" build -t \"$APP:$TAG\" .\n");
    t.push_str("  # 3. A registry on this Mac, open on 127.0.0.1 only.\n");
    t.push_str("  if ! \"$ENGINE\" ps --format '{{.Names}}' | grep -qx moss-registry; then\n");
    t.push_str("    \"$ENGINE\" rm -f moss-registry >/dev/null 2>&1 || true\n");
    t.push_str("    \"$ENGINE\" run -d --name moss-registry -p 127.0.0.1:5001:5000 registry:3.1.4 >/dev/null\n");
    t.push_str("  fi\n");
    t.push_str("  \"$ENGINE\" tag \"$APP:$TAG\" \"$REGISTRY/$APP:$TAG\"\n");
    t.push_str("  \"$ENGINE\" push \"$REGISTRY/$APP:$TAG\"\n");
    t.push_str("  # 4. Start it. Inside a container, localhost is the container itself, so the settings point to the Mac.\n");
    t.push_str("  env_file=\"$(mktemp)\"\n");
    t.push_str("  trap 'rm -f \"$env_file\"' EXIT\n");
    t.push_str("  if [ -f .env.local ]; then\n");
    t.push_str(&format!("    sed -e 's#localhost#{host}#g' -e 's#127\\.0\\.0\\.1#{host}#g' .env.local > \"$env_file\"\n"));
    t.push_str("  fi\n");
    t.push_str("  \"$ENGINE\" rm -f \"$APP\" >/dev/null 2>&1 || true\n");
    t.push_str(&format!(
        "  \"$ENGINE\" run -d --name \"$APP\" --restart unless-stopped --add-host {host}:host-gateway --env-file \"$env_file\" -p \"127.0.0.1:$PORT:$PORT\" \"$REGISTRY/$APP:$TAG\"\n"
    ));
    t.push_str("  echo \"$APP runs at http://localhost:$PORT\"\n");
    t.push_str("}\n\n");

    t.push_str("print_real() {\n");
    t.push_str("  echo \"Moss does not run these lines. They show what a deploy to $1 would run.\"\n");
    t.push_str("  echo \"Run them yourself, with your own sign-in, after you set the names in capital letters.\"\n");
    t.push_str("  echo\n");
    t.push_str("  echo \"APP=$APP TAG=$TAG\"\n");
    t.push_str("  case \"$1\" in\n");
    t.push_str("    aws) cat <<'EOF'\n");
    t.push_str("docker build -t \"$APP:$TAG\" .\n");
    t.push_str("aws ecr get-login-password --region \"$AWS_REGION\" | docker login --username AWS --password-stdin \"$AWS_ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com\"\n");
    t.push_str("docker tag \"$APP:$TAG\" \"$AWS_ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com/$APP:$TAG\"\n");
    t.push_str("docker push \"$AWS_ACCOUNT_ID.dkr.ecr.$AWS_REGION.amazonaws.com/$APP:$TAG\"\n");
    t.push_str("aws ecs update-service --cluster \"$CLUSTER\" --service \"$APP\" --force-new-deployment\n");
    t.push_str("EOF\n      ;;\n");
    t.push_str("    azure) cat <<'EOF'\n");
    t.push_str("docker build -t \"$APP:$TAG\" .\n");
    t.push_str("az acr login --name \"$ACR_NAME\"\n");
    t.push_str("docker tag \"$APP:$TAG\" \"$ACR_NAME.azurecr.io/$APP:$TAG\"\n");
    t.push_str("docker push \"$ACR_NAME.azurecr.io/$APP:$TAG\"\n");
    t.push_str("az containerapp update --name \"$APP\" --resource-group \"$RESOURCE_GROUP\" --image \"$ACR_NAME.azurecr.io/$APP:$TAG\"\n");
    t.push_str("EOF\n      ;;\n");
    t.push_str("    gcp) cat <<'EOF'\n");
    t.push_str("docker build -t \"$APP:$TAG\" .\n");
    t.push_str("gcloud auth configure-docker \"$REGION-docker.pkg.dev\"\n");
    t.push_str("docker tag \"$APP:$TAG\" \"$REGION-docker.pkg.dev/$PROJECT/$REPOSITORY/$APP:$TAG\"\n");
    t.push_str("docker push \"$REGION-docker.pkg.dev/$PROJECT/$REPOSITORY/$APP:$TAG\"\n");
    t.push_str("gcloud run deploy \"$APP\" --image \"$REGION-docker.pkg.dev/$PROJECT/$REPOSITORY/$APP:$TAG\" --region \"$REGION\"\n");
    t.push_str("EOF\n      ;;\n");
    t.push_str("    oci) cat <<'EOF'\n");
    t.push_str("docker build -t \"$APP:$TAG\" .\n");
    t.push_str("docker login \"$REGION.ocir.io\" --username \"$TENANCY_NAMESPACE/$USER_NAME\"\n");
    t.push_str("docker tag \"$APP:$TAG\" \"$REGION.ocir.io/$TENANCY_NAMESPACE/$APP:$TAG\"\n");
    t.push_str("docker push \"$REGION.ocir.io/$TENANCY_NAMESPACE/$APP:$TAG\"\n");
    t.push_str("EOF\n      ;;\n");
    t.push_str("  esac\n");
    t.push_str("}\n\n");

    t.push_str("case \"$target\" in\n");
    t.push_str("  local) deploy_local ;;\n");
    t.push_str("  aws|azure|gcp|oci) print_real \"$target\" ;;\n");
    t.push_str("  *) echo \"Unknown target: $target. Use local, aws, azure, gcp or oci.\" >&2; exit 2 ;;\n");
    t.push_str("esac\n");

    let mut explain = vec![
        "cd \"$(dirname \"$0\")/..\" goes to the folder of the project, wherever you start the script from.".to_owned(),
        format!("APP, PORT and TAG name the image and the port. Set them in the environment to change them: PORT={port} is where the app listens."),
        "--target local builds the image, pushes it to a registry that runs on this Mac (127.0.0.1:5001, closed to other computers), and starts it next to the local cloud.".to_owned(),
        format!("In the container, {host} is this Mac, so the settings of .env.local reach the local cloud."),
        "--target aws, azure, gcp or oci only prints the lines of a real deploy. The script never runs them, and never reads a key of a real account.".to_owned(),
    ];
    if i.compose_local {
        explain.push(format!("{engine} compose -f compose.local.yml up -d makes sure the local cloud runs first."));
    }
    Proposed {
        path: "scripts/deploy.sh".to_owned(),
        text: t,
        why: "Rehearses the deploy on the local cloud, so a missing setting or a wrong port shows here. For a real cloud it only prints the lines, and you run them with your own sign-in.".to_owned(),
        explain,
    }
}

/// The files of the Ship step: the deploy script, and a Dockerfile (with a .dockerignore) when
/// the project has none and its stack has a template.
pub fn ship_files(i: &ShipInput<'_>) -> Vec<Proposed> {
    let port = default_port(i.stack);
    let mut out = vec![deploy_script(i, port)];
    if !i.has_dockerfile
        && let Some(stack) = i.stack
        && let Some((text, explain)) = dockerfile(stack, i.bin_name, port)
    {
        out.push(Proposed {
            path: "Dockerfile".to_owned(),
            text,
            why: format!("The project has no Dockerfile. This one builds and runs a {} app in a container, so the deploy script can make its image.", stack.language),
            explain,
        });
        if !i.has_dockerignore {
            out.push(Proposed {
                path: ".dockerignore".to_owned(),
                text: DOCKERIGNORE.to_owned(),
                why: "Keeps the git folder, packages, build output and .env files out of the image, so it stays small and holds no secret.".to_owned(),
                explain: vec![
                    ".git and .gitignore are the history of the project: the image does not need them.".to_owned(),
                    ".env and .env.* hold settings and secrets: they never go into an image.".to_owned(),
                    "node_modules, target, build, dist and .venv are made again inside the image.".to_owned(),
                ],
            });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stack;
    use crate::testkit::fixture;

    fn stack_of(files: &[(&str, &str)]) -> (crate::testkit::Fixture, Stack) {
        let f = fixture(files);
        let s = stack::primary(&stack::detect(&f.tree)).cloned().unwrap();
        (f, s)
    }

    #[test]
    fn names_and_ports() {
        assert_eq!(image_name("Orders Service"), "orders-service");
        assert_eq!(image_name("__x__"), "x");
        assert_eq!(image_name("日本"), "app");
        assert_eq!(default_port(None), 8080);
    }

    #[test]
    fn the_deploy_script_only_prints_for_a_real_cloud() {
        let i = ShipInput { app: "orders", stack: None, bin_name: None, compose_local: true, ports: &[4566], has_dockerfile: true, has_dockerignore: true, engine: "docker" };
        let p = deploy_script(&i, 8080);
        // The lines for a real cloud are in single-quoted heredocs: the shell prints them and runs nothing.
        for target in ["aws", "azure", "gcp", "oci"] {
            assert!(p.text.contains(&format!("    {target}) cat <<'EOF'\n")), "{target}");
        }
        let real: String = p.text.split("print_real() {").nth(1).unwrap().split("\ncase \"$target\" in").next().unwrap().to_owned();
        let outside_heredocs: Vec<&str> = {
            let mut inside = false;
            real.lines()
                .filter(|l| {
                    if l.ends_with("<<'EOF'") {
                        inside = true;
                        return true;
                    }
                    if *l == "EOF" {
                        inside = false;
                        return false;
                    }
                    !inside
                })
                .collect()
        };
        for line in outside_heredocs {
            for cloud_cli in ["aws ", "az ", "gcloud ", "oci ", "docker ", "\"$ENGINE\""] {
                assert!(!line.trim_start().starts_with(cloud_cli), "{line}");
            }
        }
        assert!(p.text.contains("registry:3.1.4") && p.text.contains("127.0.0.1:5001:5000"));
        assert!(p.text.contains("for port in 4566; do") && p.text.contains("compose -f compose.local.yml up -d"));
        assert!(!p.text.contains("AWS_ACCESS_KEY_ID") && !p.text.contains("aws configure"));
    }

    #[test]
    fn dockerfiles_for_every_stack() {
        let (_f, java) = stack_of(&[("pom.xml", "<project><properties><java.version>17</java.version></properties></project>"), ("mvnw*", "")]);
        let (d, _) = dockerfile(&java, None, 8080).unwrap();
        assert!(d.contains("FROM eclipse-temurin:17-jdk AS build") && d.contains("RUN ./mvnw -q -DskipTests package") && d.contains("FROM eclipse-temurin:17-jre"));
        let (_f, java) = stack_of(&[("pom.xml", "<project/>")]);
        assert!(dockerfile(&java, None, 8080).unwrap().0.contains("FROM maven:3.9-eclipse-temurin-21 AS build"));
        let (_f, gradle) = stack_of(&[("build.gradle", "plugins { id 'java' }"), ("gradlew*", "")]);
        assert!(dockerfile(&gradle, None, 8080).unwrap().0.contains("RUN ./gradlew assemble --no-daemon"));
        let (_f, node) = stack_of(&[("package.json", r#"{"scripts":{"build":"tsc","start":"node dist/index.js"}}"#), ("pnpm-lock.yaml", ""), (".nvmrc", "20\n")]);
        let (d, _) = dockerfile(&node, None, 3000).unwrap();
        assert!(d.contains("FROM node:20-alpine") && d.contains("pnpm install --frozen-lockfile") && d.contains("RUN pnpm run build") && d.contains("CMD [\"pnpm\", \"run\", \"start\"]"));
        let (_f, py) = stack_of(&[("requirements.txt", "fastapi\nuvicorn\n"), ("main.py", "app = FastAPI()\n")]);
        let (d, _) = dockerfile(&py, None, 8000).unwrap();
        assert!(d.contains("pip install --no-cache-dir -r requirements.txt") && d.contains("CMD [\"python\", \"-m\", \"uvicorn\", \"main:app\", \"--host\", \"0.0.0.0\", \"--port\", \"8000\"]"));
        let (_f, go) = stack_of(&[("go.mod", "module x\ngo 1.22\n"), ("cmd/api/main.go", "package main\n")]);
        let (d, _) = dockerfile(&go, None, 8080).unwrap();
        assert!(d.contains("FROM golang:1.22-alpine AS build") && d.contains("go build -o /out/app ./cmd/api"));
        let (_f, rust) = stack_of(&[("Cargo.toml", "[package]\nname='tool'\n"), ("src/main.rs", "")]);
        assert!(dockerfile(&rust, Some("tool"), 8080).unwrap().0.contains("/src/target/release/tool"));
        let (_f, swift) = stack_of(&[("Package.swift", "// swift-tools-version: 5.9\n")]);
        assert!(dockerfile(&swift, None, 8080).is_none());
    }

    #[test]
    fn an_existing_dockerfile_is_left_alone() {
        let (_f, s) = stack_of(&[("go.mod", "module x\ngo 1.22\n")]);
        let mut i = ShipInput { app: "x", stack: Some(&s), bin_name: None, compose_local: false, ports: &[], has_dockerfile: true, has_dockerignore: false, engine: "docker" };
        assert_eq!(ship_files(&i).iter().map(|p| p.path.as_str()).collect::<Vec<_>>(), vec!["scripts/deploy.sh"]);
        i.has_dockerfile = false;
        assert_eq!(ship_files(&i).iter().map(|p| p.path.as_str()).collect::<Vec<_>>(), vec!["scripts/deploy.sh", "Dockerfile", ".dockerignore"]);
        i.has_dockerignore = true;
        assert_eq!(ship_files(&i).len(), 2);
    }
}
