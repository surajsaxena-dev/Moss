//! What the build files say (`devtools/java.ts` of Rumi): the plugins, the main class and the Java release
//! of a Gradle build file (Groovy or Kotlin), the plugins of a version catalog, the projects that a
//! settings file includes, and the artifact id, the plugins and the release of a Maven `pom.xml`.
//! Nothing runs: the files are read as text.

use super::xml::{child_of, parse_xml};
use regex::Regex;
use std::collections::HashMap;
use std::sync::LazyLock;

/// A pattern that is fixed in the code. A pattern that fails to build gives no match (never a panic).
fn re(pattern: &str) -> Option<Regex> {
    Regex::new(pattern).ok()
}

macro_rules! lazy_re {
    ($name:ident, $pattern:expr) => {
        static $name: LazyLock<Option<Regex>> = LazyLock::new(|| re($pattern));
    };
}

/// True when `needle` is at `at` of `b`.
fn starts_at(b: &[u8], at: usize, needle: &[u8]) -> bool {
    b.get(at..).is_some_and(|rest| rest.starts_with(needle))
}

fn find_at(b: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    b.get(from..)?.windows(needle.len()).position(|w| w == needle).map(|p| p + from)
}

/// Remove the comments of a Groovy or Kotlin build file. The strings stay.
pub fn strip_build_comments(text: &str) -> String {
    let b = text.as_bytes();
    let n = b.len();
    let mut out: Vec<u8> = Vec::with_capacity(n);
    let mut last = 0usize;
    let mut i = 0usize;
    while i < n {
        let c = b[i];
        if c == b'"' || c == b'\'' {
            let close: &[u8] = if starts_at(b, i, &[c, c, c]) { &[c, c, c] } else { &[c] };
            let mut j = i + close.len();
            while j < n && !starts_at(b, j, close) {
                if close.len() == 1 && b[j] == b'\n' {
                    break;
                }
                j += if b[j] == b'\\' { 2 } else { 1 };
            }
            i = if j < n && starts_at(b, j, close) { j + close.len() } else { j.min(n) };
        } else if c == b'/' && b.get(i + 1) == Some(&b'/') {
            let end = b[i..].iter().position(|x| *x == b'\n').map(|p| p + i);
            out.extend_from_slice(&b[last..i]);
            i = end.unwrap_or(n);
            last = i;
        } else if c == b'/' && b.get(i + 1) == Some(&b'*') {
            let end = find_at(b, b"*/", i + 2);
            out.extend_from_slice(&b[last..i]);
            out.push(b' ');
            i = end.map_or(n, |e| e + 2);
            last = i;
        } else {
            i += 1;
        }
    }
    out.extend_from_slice(&b[last.min(n)..]);
    String::from_utf8_lossy(&out).into_owned()
}

const fn word_byte(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_'
}

/// The bodies of the blocks `name { ... }` of a build file without comments.
fn block_bodies(code: &str, name: &str) -> Vec<String> {
    let mut out = Vec::new();
    let Some(opening) = re(&format!(r"{}\s*\{{", regex::escape(name))) else { return out };
    let b = code.as_bytes();
    for m in opening.find_iter(code) {
        // Not the end of a longer name ("subplugins {") or of a path ("x.plugins {").
        if m.start() > 0 && (word_byte(b[m.start() - 1]) || b[m.start() - 1] == b'.') {
            continue;
        }
        let open = m.end() - 1;
        let mut depth = 0i32;
        let mut quote = 0u8;
        let mut close = b.len();
        let mut j = open;
        while j < b.len() {
            let ch = b[j];
            if quote != 0 {
                if ch == b'\\' {
                    j += 1;
                } else if ch == quote || ch == b'\n' {
                    quote = 0;
                }
            } else if ch == b'"' || ch == b'\'' {
                quote = ch;
            } else if ch == b'{' {
                depth += 1;
            } else if ch == b'}' {
                depth -= 1;
                if depth == 0 {
                    close = j;
                    break;
                }
            }
            j += 1;
        }
        out.push(String::from_utf8_lossy(b.get(open + 1..close).unwrap_or(&[])).into_owned());
    }
    out
}

lazy_re!(CATALOG_HEAD, r"^\[\s*plugins\s*\]");
lazy_re!(CATALOG_LINE, r"^([A-Za-z0-9_.-]+)\s*=\s*(.+)$");
lazy_re!(CATALOG_ID, r#"\bid\s*=\s*["']([^"']+)["']"#);
lazy_re!(CATALOG_SHORT, r#"^["']([^"':]+)"#);

/// The plugins of the [plugins] table of a Gradle version catalog, by accessor ("spring.boot").
pub fn catalog_plugins(toml: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let mut in_plugins = false;
    for raw in toml.split('\n') {
        let line = raw.trim();
        if line.starts_with('[') {
            in_plugins = CATALOG_HEAD.as_ref().is_some_and(|r| r.is_match(line));
            continue;
        }
        if !in_plugins {
            continue;
        }
        let Some(m) = CATALOG_LINE.as_ref().and_then(|r| r.captures(line)) else { continue };
        let value = &m[2];
        let id = CATALOG_ID
            .as_ref()
            .and_then(|r| r.captures(value))
            .or_else(|| CATALOG_SHORT.as_ref().and_then(|r| r.captures(value)))
            .map(|c| c[1].to_owned());
        if let Some(id) = id {
            out.insert(m[1].replace(['-', '_'], "."), id);
        }
    }
    out
}

lazy_re!(APPLY_FALSE, r"\bapply\s*\(?\s*false\b");
lazy_re!(ALIAS, r"^alias\s*\(\s*libs\.plugins\.([A-Za-z0-9_.]+)\s*\)");
lazy_re!(PLUGIN_ID, r#"^id\s*\(?\s*["']([A-Za-z0-9_.-]+)["']"#);
lazy_re!(PLUGIN_TICKS, r"^`([A-Za-z0-9_.-]+)`$");
lazy_re!(PLUGIN_WORD, r"^([a-z][A-Za-z0-9_]*)$");
lazy_re!(APPLY_PLUGIN, r#"\bapply\s*\(?\s*plugin\s*[:=]\s*["']([A-Za-z0-9_.-]+)["']"#);

fn push_unique(list: &mut Vec<String>, value: String) {
    if !list.contains(&value) {
        list.push(value);
    }
}

/// The plugin ids of a Gradle build file: the plugins block ("id 'x'", "id(\"x\")", the core plugins of
/// the Kotlin DSL such as "java", and an alias of the version catalog) and "apply plugin". A plugin with
/// "apply false" does not count.
pub fn gradle_plugins(text: &str, catalog: &HashMap<String, String>) -> Vec<String> {
    let code = strip_build_comments(text);
    let mut out: Vec<String> = Vec::new();
    for body in block_bodies(&code, "plugins") {
        for raw in body.split(['\n', ';']) {
            let s = raw.trim();
            if s.is_empty() || APPLY_FALSE.as_ref().is_some_and(|r| r.is_match(s)) {
                continue;
            }
            let first = |r: &LazyLock<Option<Regex>>| r.as_ref().and_then(|r| r.captures(s)).map(|c| c[1].to_owned());
            let alias = first(&ALIAS);
            let id = first(&PLUGIN_ID)
                .or_else(|| alias.and_then(|a| catalog.get(&a).cloned()))
                .or_else(|| first(&PLUGIN_TICKS))
                .or_else(|| first(&PLUGIN_WORD));
            if let Some(id) = id {
                push_unique(&mut out, id);
            }
        }
    }
    if let Some(r) = APPLY_PLUGIN.as_ref() {
        for m in r.captures_iter(&code) {
            push_unique(&mut out, m[1].to_owned());
        }
    }
    out
}

lazy_re!(MAIN_CLASS, r#"\bmainClass(?:Name)?\s*(?:=|\.set\s*\()\s*["']([A-Za-z0-9_.$]+)["']"#);

/// The main class that the application plugin names: `mainClass = "x"`, `mainClass.set("x")` or `mainClassName`.
pub fn gradle_main_class(text: &str) -> Option<String> {
    let code = strip_build_comments(text);
    MAIN_CLASS.as_ref()?.captures(&code).map(|c| c[1].to_owned())
}

lazy_re!(REL_OPTIONS, r#"\boptions\.release(?:\.set\s*\(\s*|\s*=\s*)["']?(\d+)"#);
lazy_re!(
    REL_LANGUAGE,
    r#"\blanguageVersion(?:\.set\s*\(\s*|\s*=\s*)JavaLanguageVersion\.of\s*\(\s*["']?(\d+)"#
);
lazy_re!(REL_TOOLCHAIN, r"\bjvmToolchain\s*\(\s*(\d+)");
lazy_re!(
    REL_COMPAT,
    r#"\b(?:source|target)Compatibility\s*=\s*(?:JavaVersion\.VERSION_(\d+(?:_\d+)?)|JavaVersion\.toVersion\s*\(\s*["']?([\d.]+)|["']?(\d+(?:\.\d+)?))"#
);

/// The Java release of a Gradle build file: the release option, the toolchain or the compatibility.
pub fn gradle_release(text: &str) -> Option<String> {
    let code = strip_build_comments(text);
    for r in [&REL_OPTIONS, &REL_LANGUAGE, &REL_TOOLCHAIN, &REL_COMPAT] {
        let Some(caps) = r.as_ref().and_then(|r| r.captures(&code)) else { continue };
        if let Some(value) = caps.iter().skip(1).flatten().map(|m| m.as_str()).find(|v| !v.is_empty()) {
            return Some(value.replace('_', "."));
        }
    }
    None
}

lazy_re!(INCLUDE_CALL, r"\binclude\s*\(([^)]*)\)");
lazy_re!(INCLUDE_WORD, r"\binclude[ \t]+([^\n(][^\n]*)");
lazy_re!(INCLUDE_NAME, r#"["']:?([A-Za-z0-9_.:-]+)["']"#);

/// The folders of the projects that a Gradle settings file includes, relative to the build root.
pub fn gradle_includes(text: &str) -> Vec<String> {
    let code = strip_build_comments(text);
    let mut lists: Vec<String> = Vec::new();
    for r in [&INCLUDE_CALL, &INCLUDE_WORD] {
        if let Some(r) = r.as_ref() {
            lists.extend(r.captures_iter(&code).map(|c| c[1].to_owned()));
        }
    }
    let mut out = Vec::new();
    if let Some(name) = INCLUDE_NAME.as_ref() {
        for list in lists {
            for s in name.captures_iter(&list) {
                out.push(s[1].split(':').filter(|p| !p.is_empty()).collect::<Vec<_>>().join("/"));
            }
        }
    }
    out
}

/// The artifact id, the build plugins and the Java release of a Maven `pom.xml`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PomFacts {
    pub artifact_id: String,
    pub plugins: Vec<String>,
    pub release: Option<String>,
}

lazy_re!(PROPERTY_REF, r"\$\{[A-Za-z0-9_.-]+\}");
lazy_re!(PROPERTY_NAME, r"\$\{([A-Za-z0-9_.-]+)\}");

/// The artifact id, the build plugins and the Java release of a Maven pom.xml.
pub fn pom_facts(text: &str) -> PomFacts {
    let Some(project) = parse_xml(text).filter(|p| p.name == "project") else { return PomFacts::default() };
    let text_of = |el: Option<&super::xml::XmlElement>| el.map_or("", |e| e.trimmed()).to_owned();
    let mut props: HashMap<String, String> = HashMap::new();
    if let Some(p) = project.child("properties") {
        for child in &p.children {
            props.insert(child.name.clone(), child.trimmed().to_owned());
        }
    }
    let plugins: Vec<&super::xml::XmlElement> = child_of(child_of(Some(&project), "build"), "plugins")
        .map(|p| p.children.iter().filter(|c| c.name == "plugin").collect())
        .unwrap_or_default();
    let mut ids: Vec<String> = Vec::new();
    for p in &plugins {
        let id = text_of(p.child("artifactId"));
        if !id.is_empty() {
            push_unique(&mut ids, id);
        }
    }
    let compiler = plugins.iter().find(|p| text_of(p.child("artifactId")) == "maven-compiler-plugin");
    let config = child_of(compiler.copied(), "configuration");
    let mut release: Option<String> = [
        props.get("maven.compiler.release").cloned(),
        Some(text_of(child_of(config, "release"))),
        props.get("maven.compiler.source").cloned(),
        Some(text_of(child_of(config, "source"))),
        props.get("java.version").cloned(),
    ]
    .into_iter()
    .flatten()
    .find(|v| !v.is_empty());
    // A value can name a property: <release>${java.version}</release>.
    let has_ref = |v: &str| PROPERTY_REF.as_ref().is_some_and(|r| r.is_match(v));
    for _ in 0..5 {
        let Some(current) = release.clone().filter(|r| has_ref(r)) else { break };
        let Some(name_re) = PROPERTY_NAME.as_ref() else { break };
        release = Some(
            name_re
                .replace_all(&current, |c: &regex::Captures<'_>| props.get(&c[1]).cloned().unwrap_or_else(|| c[0].to_owned()))
                .into_owned(),
        );
    }
    PomFacts {
        artifact_id: text_of(project.child("artifactId")),
        plugins: ids,
        release: release.filter(|r| !r.is_empty() && !has_ref(r)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_plugins_the_main_class_and_the_java_release_of_gradle_build_files() {
        let groovy = [
            "plugins {",
            "  id 'java'",
            "  id 'org.springframework.boot' version '3.3.0'",
            "  id 'io.example.tool' version '1.0' apply false",
            "}",
            "apply plugin: 'application'",
            "def url = 'https://example.com/repo' // a comment",
            "mainClassName = 'demo.Main'",
            "sourceCompatibility = '1.8'",
        ]
        .join("\n");
        let none = HashMap::new();
        assert_eq!(gradle_plugins(&groovy, &none), ["java", "org.springframework.boot", "application"]);
        assert_eq!(gradle_main_class(&groovy).as_deref(), Some("demo.Main"));
        assert_eq!(gradle_release(&groovy).as_deref(), Some("1.8"));
        let kts = [
            "plugins {",
            "    `java-library`",
            "    id(\"org.springframework.boot\") version \"3.3.0\"",
            "    /* id(\"io.example.hidden\") */",
            "}",
            "application { mainClass.set(\"demo.Kts\") }",
            "kotlin { jvmToolchain(21) }",
        ]
        .join("\n");
        assert_eq!(gradle_plugins(&kts, &none), ["java-library", "org.springframework.boot"]);
        assert_eq!(gradle_main_class(&kts).as_deref(), Some("demo.Kts"));
        assert_eq!(gradle_release(&kts).as_deref(), Some("21"));
        assert_eq!(gradle_release("java { sourceCompatibility = JavaVersion.VERSION_1_8 }").as_deref(), Some("1.8"));
        assert_eq!(strip_build_comments("val a = \"x // y\" // gone\n/* gone */ b"), "val a = \"x // y\" \n  b");
        assert_eq!(gradle_release("nothing here"), None);
    }

    #[test]
    fn reads_the_version_catalog_and_the_includes() {
        let toml = "[versions]\nboot = \"3.3.0\"\n\n[plugins]\nspring-boot = { id = \"org.springframework.boot\", version.ref = \"boot\" }\nshort = \"io.x.short:1.0\"\n[libraries]\nz = \"a:b:1\"\n";
        let catalog = catalog_plugins(toml);
        assert_eq!(catalog.get("spring.boot").map(String::as_str), Some("org.springframework.boot"));
        assert_eq!(catalog.get("short").map(String::as_str), Some("io.x.short"));
        assert_eq!(catalog.len(), 2);
        let plugins = gradle_plugins("plugins {\n  id 'java'\n  alias(libs.plugins.spring.boot)\n}\n", &catalog);
        assert_eq!(plugins, ["java", "org.springframework.boot"]);
        assert_eq!(gradle_includes("rootProject.name = 'shop'\ninclude 'api', 'libs:core'\ninclude(\":web\", \"x\")\n"), ["web", "x", "api", "libs/core"]);
    }

    #[test]
    fn reads_a_pom() {
        let pom = [
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
            "<project>",
            "  <modelVersion>4.0.0</modelVersion>",
            "  <artifactId>legacy-parent</artifactId>",
            "  <properties>",
            "    <java.version>11</java.version>",
            "    <maven.compiler.release>${java.version}</maven.compiler.release>",
            "  </properties>",
            "  <build><plugins>",
            "    <plugin><artifactId>exec-maven-plugin</artifactId></plugin>",
            "    <plugin><artifactId>exec-maven-plugin</artifactId></plugin>",
            "  </plugins></build>",
            "</project>",
        ]
        .join("\n");
        let f = pom_facts(&pom);
        assert_eq!(f.artifact_id, "legacy-parent");
        assert_eq!(f.plugins, ["exec-maven-plugin"]);
        assert_eq!(f.release.as_deref(), Some("11"));
        assert_eq!(pom_facts("<other/>"), PomFacts::default());
        assert_eq!(pom_facts("not xml"), PomFacts::default());
        // An unknown property stays a reference, so there is no release.
        assert_eq!(pom_facts("<project><properties><java.version>${nope}</java.version></properties></project>").release, None);
        // The compiler plugin sets the release.
        let compiler = "<project><build><plugins><plugin><artifactId>maven-compiler-plugin</artifactId><configuration><release>17</release></configuration></plugin></plugins></build></project>";
        assert_eq!(pom_facts(compiler).release.as_deref(), Some("17"));
    }

    #[test]
    fn odd_text_never_panics() {
        for text in ["", "plugins {", "plugins { id '", "include", "'", "\"\"\"", "/*", "mainClass = ", "apply plugin:", "é plugins { é }"] {
            let _ = gradle_plugins(text, &HashMap::new());
            let _ = gradle_main_class(text);
            let _ = gradle_release(text);
            let _ = gradle_includes(text);
            let _ = strip_build_comments(text);
            let _ = pom_facts(text);
        }
    }
}
