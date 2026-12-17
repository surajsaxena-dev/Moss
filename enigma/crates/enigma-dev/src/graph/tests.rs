use super::*;
use std::collections::HashMap;

struct Src {
    files: Vec<GraphFile>,
    texts: HashMap<String, String>,
}

impl GraphSource for Src {
    fn files(&self) -> &[GraphFile] {
        &self.files
    }

    fn read(&self, path: &str) -> Option<String> {
        self.texts.get(path).cloned()
    }
}

fn source(files: &[(&str, &str)]) -> Src {
    Src {
        files: files.iter().map(|(p, t)| GraphFile { path: (*p).to_owned(), size: t.len() as u64 }).collect(),
        texts: files.iter().map(|(p, t)| ((*p).to_owned(), (*t).to_owned())).collect(),
    }
}

fn graph(files: &[(&str, &str)]) -> FileGraph {
    build_file_graph(&source(files), 4000)
}

fn links(files: &[(&str, &str)]) -> Vec<String> {
    graph(files).edges.iter().map(|e| format!("{} -> {} ({})", e.from, e.to, e.kind.as_str())).collect()
}

fn via_links(files: &[(&str, &str)]) -> Vec<String> {
    graph(files)
        .edges
        .iter()
        .map(|e| format!("{} -> {} ({}, {})", e.from, e.to, e.kind.as_str(), e.via.as_deref().unwrap_or("undefined")))
        .collect()
}

#[track_caller]
fn has_all(got: &[String], want: &[&str]) {
    for w in want {
        assert!(got.iter().any(|g| g == w), "missing {w:?} in {got:#?}");
    }
}

#[test]
fn keeps_the_line_of_each_import() {
    let g = graph(&[
        ("src/main.ts", "// the app\nimport { a } from './a';\n\nconst b = require('./b');\n"),
        ("src/a.ts", "export const a = 1;"),
        ("src/b.js", "module.exports = 2;"),
        ("app/main.py", "import os\nfrom .models import User\n"),
        ("app/models.py", "class User: pass"),
        ("src/main/java/com/acme/App.java", "package com.acme;\n\nimport com.acme.util.Tool;\n"),
        ("src/main/java/com/acme/util/Tool.java", "package com.acme.util;\nclass Tool {}\n"),
    ]);
    let got: Vec<String> = g.edges.iter().map(|e| format!("{}:{} -> {}", e.from, e.line.unwrap_or(0), e.to)).collect();
    has_all(
        &got,
        &[
            "src/main.ts:2 -> src/a.ts",
            "src/main.ts:4 -> src/b.js",
            "app/main.py:2 -> app/models.py",
            "src/main/java/com/acme/App.java:3 -> src/main/java/com/acme/util/Tool.java",
        ],
    );
}

#[test]
fn joins_paths_and_stays_inside_the_project() {
    assert_eq!(join_path("src/a", "../b/./c.ts").as_deref(), Some("src/b/c.ts"));
    assert_eq!(join_path("", "../x"), None);
}

#[test]
fn resolves_typescript_and_javascript_imports() {
    let edges = links(&[
        (
            "src/main.ts",
            "import { a } from './lib/a.js';\nimport b from '@/lib/b';\nexport * from './util';\nconst c = await import('./lazy');\nimport React from 'react';\n",
        ),
        ("src/lib/a.ts", "export const a = 1;"),
        ("src/lib/b.tsx", "export default 2;"),
        ("src/util/index.ts", "export const u = 3;"),
        ("src/lazy.js", "module.exports = require('./lib/a');"),
    ]);
    has_all(
        &edges,
        &[
            "src/main.ts -> src/lib/a.ts (import)",
            "src/main.ts -> src/lib/b.tsx (import)",
            "src/main.ts -> src/util/index.ts (import)",
            "src/main.ts -> src/lazy.js (import)",
            "src/lazy.js -> src/lib/a.ts (import)",
        ],
    );
    // A package is not a file of the project.
    assert!(!edges.iter().any(|e| e.contains("react")));
}

#[test]
fn resolves_python_imports() {
    let edges = links(&[
        ("app/__init__.py", ""),
        ("app/main.py", "from .models import User\nfrom app.db import session\nfrom app import views\nimport app.utils\n"),
        ("app/models.py", "class User: pass"),
        ("app/db.py", "session = None"),
        ("app/views.py", "from ..config import X\n"),
        ("app/utils.py", ""),
    ]);
    has_all(
        &edges,
        &[
            "app/main.py -> app/models.py (import)",
            "app/main.py -> app/db.py (import)",
            "app/main.py -> app/views.py (import)",
            "app/main.py -> app/utils.py (import)",
        ],
    );
}

#[test]
fn links_pages_to_styles_scripts_images_and_notes() {
    let edges = links(&[
        (
            "index.html",
            "<link href=\"css/site.css\" rel=\"stylesheet\"><script src=\"js/app.js\"></script><img src=\"img/logo.svg\"><a href=\"https://x.dev\">x</a>",
        ),
        ("css/site.css", "@import 'base';\nbody { background: url('../img/bg.png'); }"),
        ("css/_base.scss", ""),
        ("js/app.js", ""),
        ("img/logo.svg", "<svg/>"),
        ("img/bg.png", "png"),
        ("README.md", "See [the page](index.html) and ![logo](img/logo.svg)."),
    ]);
    has_all(
        &edges,
        &[
            "index.html -> css/site.css (asset)",
            "index.html -> js/app.js (asset)",
            "index.html -> img/logo.svg (asset)",
            "css/site.css -> css/_base.scss (import)",
            "css/site.css -> img/bg.png (asset)",
            "README.md -> index.html (link)",
            "README.md -> img/logo.svg (link)",
        ],
    );
}

#[test]
fn links_swift_files_by_the_types_they_declare_and_use() {
    let g = graph(&[
        ("App/ContentView.swift", "struct ContentView: View { var body: some View { ARViewContainer() } }"),
        ("App/ARViewContainer.swift", "struct ARViewContainer: UIViewRepresentable { let s = GlassesStore() }"),
        ("App/GlassesStore.swift", "final class GlassesStore {}"),
        ("App/AppDelegate.swift", "class AppDelegate { let root = ContentView() }"),
    ]);
    let edges: Vec<String> = g.edges.iter().map(|e| format!("{} -> {} ({})", e.from, e.to, e.kind.as_str())).collect();
    has_all(
        &edges,
        &[
            "App/ContentView.swift -> App/ARViewContainer.swift (symbol)",
            "App/ARViewContainer.swift -> App/GlassesStore.swift (symbol)",
            "App/AppDelegate.swift -> App/ContentView.swift (symbol)",
        ],
    );
    assert!(g.nodes.iter().all(|n| n.lang == "swift") && g.nodes.len() == 4);
}

#[test]
fn links_kotlin_and_java_files_by_their_types() {
    let g = graph(&[
        ("a/Shop.kt", "class Shop { val cart = CartService() }"),
        ("b/CartService.java", "public class CartService { Shop s; }"),
        ("c/Other.java", "class Other {}"),
    ]);
    let edges: Vec<String> = g.edges.iter().map(|e| format!("{} -> {} ({})", e.from, e.to, e.kind.as_str())).collect();
    has_all(&edges, &["a/Shop.kt -> b/CartService.java (symbol)", "b/CartService.java -> a/Shop.kt (symbol)"]);
    assert!(!edges.iter().any(|e| e.contains("Other")));
}

#[test]
fn resolves_java_rust_c_and_go() {
    let edges = links(&[
        ("src/main/java/dev/shop/App.java", "import dev.shop.cart.Cart;\nclass App { Cart c; }"),
        ("src/main/java/dev/shop/cart/Cart.java", "public class Cart {}"),
        ("src/main.rs", "mod net;\nuse crate::store::Db;"),
        ("src/net.rs", ""),
        ("src/store/mod.rs", "pub struct Db;"),
        ("lib/io.c", "#include \"io.h\"\n#include <stdio.h>"),
        ("lib/io.h", ""),
        ("cmd/run/main.go", "import (\n  \"example.com/shop/internal/cart\"\n)"),
        ("internal/cart/cart.go", "package cart"),
        ("internal/cart/cart_test.go", "package cart"),
    ]);
    has_all(
        &edges,
        &[
            "src/main/java/dev/shop/App.java -> src/main/java/dev/shop/cart/Cart.java (import)",
            "src/main.rs -> src/net.rs (import)",
            "src/main.rs -> src/store/mod.rs (import)",
            "lib/io.c -> lib/io.h (include)",
            "cmd/run/main.go -> internal/cart/cart.go (import)",
        ],
    );
    assert!(!edges.iter().any(|e| e.contains("cart_test.go")));
}

#[test]
fn resolves_the_other_languages() {
    let edges = links(&[
        ("lib/a.rb", "require_relative 'b'\nrequire 'c'\n"),
        ("lib/b.rb", ""),
        ("lib/c.rb", ""),
        ("web/index.php", "<?php require_once __DIR__ . '/inc/x.php'; include('y.php');"),
        ("web/inc/x.php", ""),
        ("web/y.php", ""),
        ("bin/run.sh", "#!/bin/sh\nsource ./env.sh\n. lib.sh\n"),
        ("bin/env.sh", ""),
        ("bin/lib.sh", ""),
        ("app/lib/main.dart", "import 'package:app/util.dart';\nimport 'dart:io';\nimport 'src/x.dart';"),
        ("app/lib/util.dart", ""),
        ("app/lib/src/x.dart", ""),
    ]);
    has_all(
        &edges,
        &[
            "lib/a.rb -> lib/b.rb (import)",
            "lib/a.rb -> lib/c.rb (import)",
            "web/index.php -> web/inc/x.php (include)",
            "web/index.php -> web/y.php (include)",
            "bin/run.sh -> bin/env.sh (include)",
            "bin/run.sh -> bin/lib.sh (include)",
            "app/lib/main.dart -> app/lib/src/x.dart (import)",
        ],
    );
}

#[test]
fn keeps_to_the_limits_and_says_so() {
    let imports: String = (0..30).map(|j| format!("import './f{j}';")).collect::<Vec<_>>().join("\n");
    let names: Vec<String> = (0..30).map(|i| format!("f{i}.ts")).collect();
    let files: Vec<(&str, &str)> = names.iter().map(|n| (n.as_str(), imports.as_str())).collect();
    let g = build_file_graph_with(&source(&files), 20, 50);
    assert_eq!(g.scanned, 20);
    assert_eq!(g.edges.len(), 50);
    assert!(g.truncated);
}

#[test]
fn links_a_dockerfile_to_the_files_that_copy_and_add_name() {
    let dockerfile = [
        "FROM node:20 AS build",
        "# COPY ignored.txt .",
        "COPY package.json pnpm-lock.yaml ./",
        "COPY --chown=app:app src/main.ts ./dest/",
        "COPY --from=build /app/dist.txt ./dist.txt",
        "ADD [\"conf/app.conf\", \"/etc/app/\"]",
        "ADD https://example.com/remote.tgz /tmp/",
        "COPY pack*.json missing.txt \\",
        "  ./other/",
        "COPY nothing-here.txt /x",
    ]
    .join("\n");
    let edges = via_links(&[
        ("Dockerfile", &dockerfile),
        ("package.json", "{}"),
        ("pnpm-lock.yaml", ""),
        ("src/main.ts", ""),
        ("dist.txt", ""),
        ("conf/app.conf", ""),
        ("ignored.txt", ""),
        ("remote.tgz", ""),
        ("services/api/Containerfile", "COPY main.go .\nADD ./cfg.yaml /cfg/"),
        ("services/api/main.go", "package main"),
        ("services/api/cfg.yaml", "a: 1"),
        ("Dockerfile.dev", "COPY README.md /doc/"),
        ("README.md", "# x"),
    ]);
    has_all(
        &edges,
        &[
            "Dockerfile -> package.json (include, COPY)",
            "Dockerfile -> pnpm-lock.yaml (include, COPY)",
            "Dockerfile -> src/main.ts (include, COPY)",
            "Dockerfile -> conf/app.conf (include, ADD)",
            "services/api/Containerfile -> services/api/main.go (include, COPY)",
            "services/api/Containerfile -> services/api/cfg.yaml (include, ADD)",
            "Dockerfile.dev -> README.md (include, COPY)",
        ],
    );
    // A stage copy, a URL, a comment and a missing file make no edge.
    assert!(!edges.iter().any(|e| e.contains("dist.txt") || e.contains("remote.tgz")));
    assert!(!edges.iter().any(|e| e.contains("ignored.txt") || e.contains("nothing-here")));
}

#[test]
fn links_a_compose_file_to_its_build_volumes_and_env_files() {
    let compose = [
        "services:",
        "  web:",
        "    build: ./web",
        "    env_file: .env.web",
        "    volumes:",
        "      - ./web/nginx.conf:/etc/nginx/nginx.conf:ro",
        "      - data:/var/lib/data",
        "      - /abs/host.conf:/x",
        "  api:",
        "    build:",
        "      context: ./services/api",
        "      dockerfile: Dockerfile.prod",
        "    env_file:",
        "      - ./common.env",
        "      - path: ./api.env",
        "        required: false",
        "    volumes:",
        "      - type: bind",
        "        source: ../shared/tls.crt",
        "        target: /tls.crt",
        "  db:",
        "    image: postgres",
        "    build: https://github.com/acme/db.git",
        "    env_file: [missing.env]",
        "    volumes:",
        "      - ./missing.conf:/m",
        "volumes:",
        "  data: {}",
    ]
    .join("\n");
    let base: Vec<(&str, &str)> = vec![
        ("docker-compose.yml", &compose),
        ("web/Dockerfile", ""),
        ("web/nginx.conf", ""),
        (".env.web.example", ""),
        ("services/api/Dockerfile.prod", ""),
        ("common.env", ""),
        ("api.env", ""),
    ];
    let mut with_override = base.clone();
    with_override.push(("stack/compose.override.yaml", "services:\n  x:\n    build: ../web\n"));
    let edges = via_links(&with_override);
    has_all(
        &edges,
        &[
            "docker-compose.yml -> web/Dockerfile (include, build)",
            "docker-compose.yml -> web/nginx.conf (include, volume)",
            "docker-compose.yml -> services/api/Dockerfile.prod (include, build)",
            "docker-compose.yml -> common.env (include, env_file)",
            "docker-compose.yml -> api.env (include, env_file)",
            "stack/compose.override.yaml -> web/Dockerfile (include, build)",
        ],
    );
    // A missing file, a URL, a named volume and an absolute host path make no edge.
    assert_eq!(edges.iter().filter(|e| e.starts_with("docker-compose.yml")).count(), 5, "{edges:#?}");
    let g = graph(&base);
    assert_eq!(g.nodes.iter().find(|n| n.path == "docker-compose.yml").map(|n| n.lang.as_str()), Some("compose"));
    assert_eq!(g.nodes.iter().find(|n| n.path == "web/Dockerfile").map(|n| n.lang.as_str()), Some("docker"));
}

#[test]
fn links_the_paths_in_yaml_json_and_toml_values() {
    let yaml = [
        "tls:",
        "  cert: \"./certs/site.crt\"",
        "  home: https://example.com/certs/site.crt",
        "entry: src/index.ts",
        "pattern: src/**/*.ts",
        "list:",
        "  - lib/util.ts",
        "  - ../missing/none.ts",
        "name: shop api",
    ]
    .join("\n");
    let package = serde_json::json!({
        "main": "dist/index.js",
        "types": "./src/index.ts",
        "homepage": "https://example.com/src/index.ts",
        "files": ["src/*.ts"],
        "version": "1.2.3",
    })
    .to_string();
    let edges = via_links(&[
        ("config/app.yaml", &yaml),
        ("package.json", &package),
        ("pyproject.toml", "[tool]\nsrc = \"src/index.ts\"\nlicense = 'LICENSE'\nbad = \"no/such/file.py\"\n"),
        ("config/certs/site.crt", ""),
        ("src/index.ts", ""),
        ("lib/util.ts", ""),
        ("dist/index.js", ""),
        ("LICENSE", ""),
    ]);
    has_all(
        &edges,
        &[
            "config/app.yaml -> config/certs/site.crt (link, value)",
            "config/app.yaml -> src/index.ts (link, value)",
            "config/app.yaml -> lib/util.ts (link, value)",
            "package.json -> dist/index.js (link, value)",
            "package.json -> src/index.ts (link, value)",
            "pyproject.toml -> src/index.ts (link, value)",
        ],
    );
    assert_eq!(edges.iter().filter(|e| e.starts_with("config/app.yaml")).count(), 3, "{edges:#?}");
    assert_eq!(edges.iter().filter(|e| e.starts_with("package.json")).count(), 2, "{edges:#?}");
    assert!(!edges.iter().any(|e| e.contains("LICENSE") || e.contains("none.ts")));
}

#[test]
fn keeps_config_files_behind_code_files_when_the_limit_cuts_the_scan() {
    let g = build_file_graph_with(&source(&[("a.json", "{}"), ("b.yaml", "a: 1"), ("src/main.ts", "")]), 1, 100);
    assert_eq!(g.nodes.iter().map(|n| n.path.as_str()).collect::<Vec<_>>(), ["src/main.ts"]);
    assert!(g.truncated);
}

#[test]
fn links_html_and_css_to_their_assets_and_leaves_urls_alone() {
    let html = [
        "<link rel=\"stylesheet\" href=\"css/site.css\">",
        "<script src=\"/js/app.js\"></script>",
        "<img src=\"img/a.png\" srcset=\"img/a.png 1x, img/a@2x.png 2x, https://cdn.example.com/b.png 3x\">",
        "<img src=\"data:image/png;base64,AAAA\">",
        "<script src=\"https://cdn.example.com/lib.js\"></script>",
        "<a href=\"missing.html\">x</a>",
    ]
    .join("\n");
    let css = [
        "@import \"base.css\";",
        "@import url(\"https://fonts.example.com/f.css\");",
        ".a { background: url(../img/bg.png?v=1) }",
        ".b { background: url(\"data:image/png;base64,AAAA\") }",
        ".c { background: url(/shared/logo.svg) }",
        ".d { background: url(gone.png) }",
    ]
    .join("\n");
    let edges = via_links(&[
        ("web/index.html", &html),
        ("web/css/site.css", &css),
        ("web/css/base.css", ""),
        ("web/img/a.png", ""),
        ("web/img/a@2x.png", ""),
        ("web/img/bg.png", ""),
        ("js/app.js", ""),
        ("shared/logo.svg", ""),
    ]);
    has_all(
        &edges,
        &[
            "web/index.html -> web/css/site.css (asset, href)",
            "web/index.html -> js/app.js (asset, src)",
            "web/index.html -> web/img/a.png (asset, src)",
            "web/index.html -> web/img/a@2x.png (asset, srcset)",
            "web/css/site.css -> web/css/base.css (import, import)",
            "web/css/site.css -> web/img/bg.png (asset, url)",
            "web/css/site.css -> shared/logo.svg (asset, url)",
        ],
    );
    assert_eq!(edges.len(), 7, "{edges:#?}");
}

#[test]
fn a_linked_file_without_a_language_is_an_asset_node() {
    let g = graph(&[("index.html", "<img src=\"a.png\">"), ("a.png", "png")]);
    let node = g.nodes.iter().find(|n| n.path == "a.png");
    assert_eq!(node.map(|n| (n.lang.as_str(), n.size)), Some(("asset", 3)));
    assert_eq!(g.scanned, 1);
}

#[test]
fn lock_files_and_unknown_files_have_no_node() {
    let g = graph(&[("package-lock.json", "{\"a\":\"src/a.ts\"}"), ("Cargo.lock", ""), ("src/a.ts", ""), ("notes.xyz", "")]);
    assert_eq!(g.nodes.iter().map(|n| n.path.as_str()).collect::<Vec<_>>(), ["src/a.ts"]);
}

#[test]
fn never_panics_on_odd_text() {
    let odd = ["\u{0}\u{0}", "import '", "from import", "COPY", "COPY [", "build:\n  - ", "url(", "<img src=\"", "é\u{301}\n\n\n", "mod ;", "\r\n\r\n", "@import"];
    let names = ["a.ts", "a.py", "a.go", "a.rs", "a.java", "a.kt", "a.swift", "a.dart", "a.c", "a.rb", "a.php", "a.sh", "a.css", "a.html", "a.md", "a.yaml", "a.json", "a.toml", "Dockerfile", "docker-compose.yml"];
    for text in odd {
        let files: Vec<(&str, &str)> = names.iter().map(|n| (*n, text)).collect();
        let g = graph(&files);
        assert!(g.edges.len() < 100);
    }
}

#[test]
fn builds_the_graph_of_a_project_folder() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let put = |rel: &str, text: &str| {
        let p = root.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    };
    put("src/main.ts", "import { a } from './a';\n");
    put("src/a.ts", "export const a = 1;\n");
    put("node_modules/x/index.js", "require('../../src/a');");
    put(".env", "SECRET=src/a.ts");
    put("src/big.ts", &"x".repeat(300 * 1024));
    let g = graph_of_project(&root, 100);
    let paths: Vec<&str> = g.nodes.iter().map(|n| n.path.as_str()).collect();
    assert_eq!(paths, ["src/a.ts", "src/big.ts", "src/main.ts"]);
    assert_eq!(g.edges.len(), 1);
    assert_eq!((g.edges[0].from.as_str(), g.edges[0].to.as_str(), g.edges[0].line), ("src/main.ts", "src/a.ts", Some(1)));
    // A flag that is already on stops the reading: the graph has the nodes and no edge.
    let stop = Arc::new(AtomicBool::new(true));
    let g = graph_of_project_until(&root, 100, None, Some(stop));
    assert!(g.edges.is_empty());
    let g = graph_of_project_until(&root, 100, Some(Instant::now()), None);
    assert!(g.edges.is_empty());
}
