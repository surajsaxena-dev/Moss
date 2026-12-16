//! Tests of the Java model: the cases of Rumi's tests (`moss-devtools-tests.test.ts`, `moss-dev-service.test.ts`)
//! on files in memory and on real folders, and the call through the engine.

use super::*;
use enigma_core::store::MemoryKey;
use enigma_core::{Conn, CoreOptions, Engine, FixedHost};
use std::os::unix::fs::PermissionsExt;

fn memory_repo(files: &[(&str, &str)]) -> (HashMap<String, String>, Vec<String>) {
    let map: HashMap<String, String> = files.iter().map(|(p, t)| ((*p).to_owned(), (*t).to_owned())).collect();
    let mut paths: Vec<String> = map.keys().cloned().collect();
    paths.sort();
    (map, paths)
}

fn projects_of(files: &[(&str, &str)]) -> Vec<JavaProject> {
    let (map, paths) = memory_repo(files);
    java_projects_from(&|p: &str| map.get(p).cloned(), &paths)
}

fn only(mut projects: Vec<JavaProject>) -> JavaProject {
    assert_eq!(projects.len(), 1, "{projects:#?}");
    projects.remove(0)
}

fn line_of(lines: &[&str], text: &str) -> u32 {
    lines.iter().position(|l| *l == text).map_or(0, |i| i as u32 + 1)
}

fn strs(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| (*s).to_owned()).collect()
}

const APP: &[&str] = &[
    "package demo;",
    "",
    "/** Run it with: public static void main(String[] args) */",
    "public class App {",
    "  // public static void main(String[] args) { }",
    "  static final String TEXT = \"public static void main(String[] args) {\";",
    "  static final String BLOCK = \"\"\"",
    "      static public void main(String... args) { }",
    "      \"\"\";",
    "  public void main(String[] args) { }",
    "  public static void main(int code) { }",
    "  public static void main(String[] args) {",
    "    System.out.println(TEXT + BLOCK);",
    "  }",
    "",
    "  static class Cli {",
    "    final public static void main(final String... args) { }",
    "  }",
    "}",
];

const TEST: &[&str] = &[
    "package demo;",
    "",
    "import static org.junit.jupiter.api.Assertions.assertEquals;",
    "",
    "import org.junit.jupiter.api.Test;",
    "",
    "class AppTest {",
    "  // @Test void commented() { }",
    "  @Test",
    "  void adds() {",
    "    assertEquals(2, 1 + 1, \"main(String[] args) in a message\");",
    "  }",
    "",
    "  @Test",
    "  void fails() {",
    "    assertEquals(3, 1 + 1);",
    "  }",
    "",
    "  private int helper() { return 1; }",
    "}",
];

const BUILD: &[&str] = &[
    "// id(\"org.springframework.boot\") in a comment does not count",
    "plugins {",
    "    java",
    "    application",
    "}",
    "",
    "java {",
    "    toolchain {",
    "        languageVersion = JavaLanguageVersion.of(17)",
    "    }",
    "}",
    "",
    "application {",
    "    mainClass = \"demo.App\"",
    "}",
];

fn write_tree(root: &Path, files: &[(&str, String)]) {
    for (rel, text) in files {
        let path = root.join(rel);
        std::fs::create_dir_all(path.parent().expect("a folder")).expect("a folder is made");
        std::fs::write(path, text).expect("a file is written");
    }
}

#[test]
fn finds_the_build_roots() {
    let roots = build_roots(&[
        "app/settings.gradle",
        "app/lib/build.gradle",
        "tools/build.gradle.kts",
        "x/pom.xml",
        "x/y/pom.xml",
        "both/pom.xml",
        "both/build.gradle",
        "app/build/tmp/pom.xml",
        "node_modules/p/pom.xml",
    ]);
    let got: Vec<(&str, JavaBuild)> = roots.iter().map(|r| (r.dir.as_str(), r.build)).collect();
    assert_eq!(got, [("app", JavaBuild::Gradle), ("both", JavaBuild::Gradle), ("tools", JavaBuild::Gradle), ("x", JavaBuild::Maven)]);
}

#[test]
fn reads_a_gradle_project_with_the_kotlin_dsl_and_the_application_plugin() {
    let dir = tempfile::tempdir().expect("a folder");
    let root = dir.path().canonicalize().expect("a path");
    write_tree(
        &root,
        &[
            ("settings.gradle.kts", "rootProject.name = \"demo\"\n".to_owned()),
            ("build.gradle.kts", BUILD.join("\n")),
            ("gradlew", "#!/bin/sh\n".to_owned()),
            ("src/main/java/demo/App.java", APP.join("\n")),
            ("src/main/java/demo/Util.java", "package demo;\n\npublic final class Util {\n  private Util() { }\n}\n".to_owned()),
            ("src/test/java/demo/AppTest.java", TEST.join("\n")),
            // Generated code in the build output is not code of the project.
            (
                "build/generated/sources/annotationProcessor/java/main/demo/Gen.java",
                "package demo; public class Gen { public static void main(String[] a) { } }".to_owned(),
            ),
        ],
    );
    let project = only(java_projects(&root));
    let file = "src/main/java/demo/App.java";
    assert_eq!(project.dir, "");
    assert_eq!(project.build, JavaBuild::Gradle);
    assert!(project.wrapper && project.kotlin_dsl);
    assert_eq!(project.source_roots, ["src/main/java"]);
    assert_eq!(project.test_roots, ["src/test/java"]);
    assert_eq!(
        project.mains,
        [
            JavaMain { class_name: "demo.App".into(), file: file.into(), line: line_of(APP, "  public static void main(String[] args) {"), spring: false },
            JavaMain {
                class_name: "demo.App$Cli".into(),
                file: file.into(),
                line: line_of(APP, "    final public static void main(final String... args) { }"),
                spring: false
            },
        ]
    );
    assert_eq!(
        project.test_classes,
        [JavaTestClass {
            class_name: "demo.AppTest".into(),
            file: "src/test/java/demo/AppTest.java".into(),
            methods: vec![
                Method { name: "adds".into(), line: line_of(TEST, "  void adds() {") },
                Method { name: "fails".into(), line: line_of(TEST, "  void fails() {") },
            ],
        }]
    );
    assert_eq!(project.plugins, ["java", "application"]);
    assert_eq!(project.java_release.as_deref(), Some("17"));
    assert_eq!(
        project.modules,
        [JavaModule { dir: String::new(), name: ":".into(), plugins: strs(&["java", "application"]), main_class: Some("demo.App".into()) }]
    );
    let tasks = java_tasks(&project);
    let got: Vec<(&str, &str, Vec<&str>, bool)> =
        tasks.iter().map(|t| (t.id.as_str(), t.label.as_str(), t.argv.iter().map(String::as_str).collect(), t.needs_classpath)).collect();
    assert_eq!(
        got,
        [
            ("gradle:build", "Gradle build", vec!["./gradlew", "--offline", "build"], false),
            ("gradle:test", "Gradle test", vec!["./gradlew", "--offline", "test"], false),
            ("gradle:run", "Gradle run", vec!["./gradlew", "--offline", "run"], false),
            ("java:main:demo.App", "Run demo.App", vec!["./gradlew", "--offline", "run"], false),
            ("java:main:demo.App$Cli", "Run demo.App$Cli", vec![], true),
        ]
    );
    assert_eq!(tasks[3].main_class.as_deref(), Some("demo.App"));
    assert_eq!(tasks[4].main_class.as_deref(), Some("demo.App$Cli"));
    assert_eq!(
        classpath_command(&project, "/moss/home/init.gradle", "/moss/home/cp.txt"),
        Some(strs(&["./gradlew", "--offline", "-q", "--init-script", "/moss/home/init.gradle", "mossClasspath"]))
    );
    assert_eq!(compile_command(&project, CompileScope::Main), Some(strs(&["./gradlew", "--offline", "classes"])));
    assert_eq!(compile_command(&project, CompileScope::Test), Some(strs(&["./gradlew", "--offline", "testClasses"])));
    assert!(GRADLE_CLASSPATH_INIT.contains("tasks.register('mossClasspath')"));
}

#[test]
fn reads_a_groovy_gradle_project_without_a_wrapper() {
    let project = only(projects_of(&[
        ("settings.gradle", "rootProject.name = 'g'\n"),
        ("build.gradle", "plugins {\n  id 'java'\n  id 'org.springframework.boot' version '3.3.0'\n}\nsourceCompatibility = '1.8'\n"),
        (
            "src/main/java/g/Boot.java",
            "package g;\n@org.springframework.boot.autoconfigure.SpringBootApplication\npublic class Boot {\n  public static void main(String[] args) { }\n}\n",
        ),
    ]));
    assert!(!project.wrapper && !project.kotlin_dsl);
    assert_eq!(project.java_release.as_deref(), Some("1.8"));
    let ids: Vec<(String, Vec<String>)> = java_tasks(&project).into_iter().map(|t| (t.id, t.argv)).collect();
    assert_eq!(
        ids,
        [
            ("gradle:build".to_owned(), strs(&["gradle", "--offline", "build"])),
            ("gradle:test".to_owned(), strs(&["gradle", "--offline", "test"])),
            ("gradle:bootRun".to_owned(), strs(&["gradle", "--offline", "bootRun"])),
            ("java:main:g.Boot".to_owned(), strs(&["gradle", "--offline", "bootRun"])),
        ]
    );
}

#[test]
fn reads_gradle_subprojects_with_a_version_catalog_a_maven_build_and_plain_java_files() {
    let pom = [
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
        "<project>",
        "  <modelVersion>4.0.0</modelVersion>",
        "  <artifactId>legacy-parent</artifactId>",
        "  <packaging>pom</packaging>",
        "  <properties>",
        "    <java.version>11</java.version>",
        "    <maven.compiler.release>${java.version}</maven.compiler.release>",
        "  </properties>",
        "  <modules>",
        "    <module>web</module>",
        "  </modules>",
        "  <build>",
        "    <plugins>",
        "      <plugin>",
        "        <artifactId>exec-maven-plugin</artifactId>",
        "      </plugin>",
        "    </plugins>",
        "  </build>",
        "</project>",
    ]
    .join("\n");
    let shop_app = [
        "package shop.api;",
        "import org.springframework.boot.autoconfigure.SpringBootApplication;",
        "@SpringBootApplication",
        "public class ShopApplication {",
        "  public static void main(String[] args) { }",
        "}",
    ]
    .join("\n");
    let projects = projects_of(&[
        ("shop/settings.gradle", "rootProject.name = 'shop'\ninclude 'api', 'libs:core'\n"),
        ("shop/build.gradle", "plugins {\n  id 'org.springframework.boot' version '3.3.0' apply false\n}\nsubprojects {\n  apply plugin: 'java'\n}\n"),
        (
            "shop/gradle/libs.versions.toml",
            "[versions]\nboot = \"3.3.0\"\n\n[plugins]\nspring-boot = { id = \"org.springframework.boot\", version.ref = \"boot\" }\n",
        ),
        (
            "shop/api/build.gradle",
            "plugins {\n  id 'java'\n  alias(libs.plugins.spring.boot)\n}\njava {\n  sourceCompatibility = JavaVersion.VERSION_21\n}\n",
        ),
        ("shop/api/src/main/java/shop/api/ShopApplication.java", &shop_app),
        (
            "shop/api/src/test/java/shop/api/TestShopApplication.java",
            "package shop.api;\npublic class TestShopApplication {\n  public static void main(String[] args) { }\n}\n",
        ),
        ("shop/libs/core/src/main/java/shop/core/Tool.java", "package shop.core;\npublic class Tool {\n  public static void main(String[] args) { }\n}\n"),
        (
            "shop/libs/core/src/test/java/shop/core/ToolTest.java",
            "package shop.core;\nimport org.junit.Test;\npublic class ToolTest {\n  @Test public void works() { }\n}\n",
        ),
        ("legacy/mvnw", "#!/bin/sh\n"),
        ("legacy/pom.xml", &pom),
        (
            "legacy/web/pom.xml",
            "<project><artifactId>web</artifactId><build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>",
        ),
        (
            "legacy/web/src/main/java/legacy/web/Main.java",
            "package legacy.web;\n@org.springframework.boot.autoconfigure.SpringBootApplication\npublic class Main {\n  public static void main(String[] args) { }\n}\n",
        ),
        ("scripts/tools/Hello.java", "package tools;\npublic class Hello {\n  public static void main(String[] args) { }\n}\n"),
    ]);
    let kinds: Vec<(&str, JavaBuild)> = projects.iter().map(|p| (p.dir.as_str(), p.build)).collect();
    assert_eq!(kinds, [("legacy", JavaBuild::Maven), ("scripts", JavaBuild::None), ("shop", JavaBuild::Gradle)]);
    let (legacy, scripts, shop) = (&projects[0], &projects[1], &projects[2]);

    assert!(!shop.wrapper && !shop.kotlin_dsl);
    assert_eq!(shop.source_roots, ["shop/api/src/main/java", "shop/libs/core/src/main/java"]);
    assert_eq!(shop.test_roots, ["shop/api/src/test/java", "shop/libs/core/src/test/java"]);
    assert_eq!(shop.plugins, ["java", "org.springframework.boot"]);
    assert_eq!(shop.java_release.as_deref(), Some("21"));
    assert_eq!(
        shop.modules,
        [
            JavaModule { dir: "shop".into(), name: ":".into(), plugins: strs(&["java"]), main_class: None },
            JavaModule { dir: "shop/api".into(), name: ":api".into(), plugins: strs(&["java", "org.springframework.boot"]), main_class: None },
            JavaModule { dir: "shop/libs/core".into(), name: ":libs:core".into(), plugins: vec![], main_class: None },
        ]
    );
    assert_eq!(
        shop.test_classes,
        [JavaTestClass {
            class_name: "shop.core.ToolTest".into(),
            file: "shop/libs/core/src/test/java/shop/core/ToolTest.java".into(),
            methods: vec![Method { name: "works".into(), line: 4 }]
        }]
    );
    let mains: Vec<(&str, u32, bool)> = shop.mains.iter().map(|m| (m.class_name.as_str(), m.line, m.spring)).collect();
    assert_eq!(mains, [("shop.api.ShopApplication", 5, true), ("shop.api.TestShopApplication", 3, false), ("shop.core.Tool", 3, false)]);
    let tasks = java_tasks(shop);
    let got: Vec<(&str, Vec<&str>, bool, bool)> =
        tasks.iter().map(|t| (t.id.as_str(), t.argv.iter().map(String::as_str).collect(), t.needs_classpath, t.test_classpath)).collect();
    assert_eq!(
        got,
        [
            ("gradle:build", vec!["gradle", "--offline", "build"], false, false),
            ("gradle:test", vec!["gradle", "--offline", "test"], false, false),
            ("gradle:bootRun", vec!["gradle", "--offline", "bootRun"], false, false),
            ("java:main:shop.api.ShopApplication", vec!["gradle", "--offline", ":api:bootRun"], false, false),
            ("java:main:shop.api.TestShopApplication", vec![], true, true),
            ("java:main:shop.core.Tool", vec![], true, false),
        ]
    );
    assert_eq!(tasks[3].label, "Run shop.api.ShopApplication");

    assert!(legacy.wrapper && !legacy.kotlin_dsl);
    assert_eq!(legacy.source_roots, ["legacy/web/src/main/java"]);
    assert!(legacy.test_roots.is_empty());
    assert_eq!(legacy.plugins, ["exec-maven-plugin", "spring-boot-maven-plugin"]);
    assert_eq!(legacy.java_release.as_deref(), Some("11"));
    assert_eq!(
        legacy.modules,
        [
            JavaModule { dir: "legacy".into(), name: "legacy-parent".into(), plugins: strs(&["exec-maven-plugin"]), main_class: None },
            JavaModule { dir: "legacy/web".into(), name: "web".into(), plugins: strs(&["spring-boot-maven-plugin"]), main_class: None },
        ]
    );
    assert_eq!(
        legacy.mains,
        [JavaMain { class_name: "legacy.web.Main".into(), file: "legacy/web/src/main/java/legacy/web/Main.java".into(), line: 4, spring: true }]
    );
    // A Maven build with modules runs a main class with "java -cp".
    let got: Vec<(String, Vec<String>, bool)> = java_tasks(legacy).into_iter().map(|t| (t.id, t.argv, t.needs_classpath)).collect();
    assert_eq!(
        got,
        [
            ("maven:compile".to_owned(), strs(&["./mvnw", "-o", "compile"]), false),
            ("maven:test".to_owned(), strs(&["./mvnw", "-o", "test"]), false),
            ("maven:package".to_owned(), strs(&["./mvnw", "-o", "package"]), false),
            ("maven:spring-boot:run".to_owned(), strs(&["./mvnw", "-o", "spring-boot:run"]), false),
            ("java:main:legacy.web.Main".to_owned(), vec![], true),
        ]
    );
    let mut single = legacy.clone();
    single.wrapper = false;
    single.modules = vec![JavaModule { dir: "legacy".into(), name: "app".into(), plugins: strs(&[SPRING_BOOT_MAVEN]), main_class: None }];
    let last = java_tasks(&single).pop().expect("a task");
    assert_eq!(last.id, "java:main:legacy.web.Main");
    assert_eq!(last.argv, strs(&["mvn", "-o", "spring-boot:run"]));
    assert_eq!(last.main_class.as_deref(), Some("legacy.web.Main"));
    assert!(!last.needs_classpath);
    assert_eq!(
        classpath_command(legacy, "/moss/home/init.gradle", "/moss/home/cp.txt"),
        Some(strs(&["./mvnw", "-o", "-q", "dependency:build-classpath", "-Dmdep.outputFile=/moss/home/cp.txt", "-Dmdep.includeScope=runtime"]))
    );
    assert_eq!(compile_command(legacy, CompileScope::Test), Some(strs(&["./mvnw", "-o", "test-compile"])));

    assert_eq!(
        *scripts,
        JavaProject {
            dir: "scripts".into(),
            build: JavaBuild::None,
            wrapper: false,
            kotlin_dsl: false,
            source_roots: strs(&["scripts"]),
            test_roots: vec![],
            mains: vec![JavaMain { class_name: "tools.Hello".into(), file: "scripts/tools/Hello.java".into(), line: 3, spring: false }],
            test_classes: vec![],
            plugins: vec![],
            java_release: None,
            modules: vec![],
        }
    );
    let tasks = java_tasks(scripts);
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0].id, "java:main:tools.Hello");
    assert!(tasks[0].argv.is_empty() && tasks[0].needs_classpath);
    // A folder with no build tool: Enigma compiles into its data folder, never into the project.
    assert_eq!(classpath_command(scripts, "init.gradle", "cp.txt"), None);
    assert_eq!(compile_command(scripts, CompileScope::Main), None);
    assert_eq!(
        plain_compile_argv(&strs(&["scripts/tools/Hello.java", "-odd.java", "@args.java"]), "/moss/home/out"),
        strs(&["javac", "-g", "-d", "/moss/home/out", "scripts/tools/Hello.java", "./-odd.java", "./@args.java"])
    );
}

#[test]
fn a_project_with_no_java_gives_nothing_and_odd_files_never_panic() {
    assert!(projects_of(&[("README.md", "hi"), ("src/a.ts", "x")]).is_empty());
    // A build file with no source: still a project.
    let p = only(projects_of(&[("pom.xml", "<project><artifactId>empty</artifactId></project>")]));
    assert_eq!((p.build, p.dir.as_str(), p.modules.len()), (JavaBuild::Maven, "", 1));
    assert_eq!(p.modules[0].name, "empty");
    // A pom that is not XML, a Java file that is not Java, a file that cannot be read.
    let (map, paths) = memory_repo(&[("pom.xml", "not xml <<<"), ("src/main/java/A.java", "}}}} class { @@@ (((")]);
    let _ = java_projects_from(&|p: &str| map.get(p).cloned().filter(|_| p != "src/main/java/A.java"), &paths);
    let _ = projects_of(&[("a/b/C.java", "\u{0}\u{1}class C { public static void main(String[] a) {"), ("d/pom.xml", "<project>")]);
}

#[test]
fn reads_the_classpaths_that_gradle_prints_and_that_maven_writes() {
    let gradle_output = [
        "MOSS_CP=/p/build/classes/java/main:/p/build/resources/main:/m2/lib.jar",
        "MOSS_TEST_CP=/p/build/classes/java/test:/p/build/classes/java/main",
        "MOSS_CP=/p/lib/build/classes/java/main:/m2/lib.jar",
        "MOSS_TEST_CP_ERROR=Could not resolve all files for configuration :lib:testRuntimeClasspath.",
        "a warning line",
        "",
    ]
    .join("\n");
    assert_eq!(
        parse_classpath(&gradle_output),
        Classpaths {
            main: strs(&["/p/build/classes/java/main", "/p/build/resources/main", "/m2/lib.jar", "/p/lib/build/classes/java/main"]),
            test: strs(&["/p/build/classes/java/test", "/p/build/classes/java/main"]),
        }
    );
    assert_eq!(
        parse_classpath("/m2/a.jar:/m2/b.jar:relative.jar\n"),
        Classpaths { main: strs(&["/m2/a.jar", "/m2/b.jar"]), test: vec![] }
    );
    assert_eq!(parse_classpath("FAILURE: Build failed with an exception.\n"), Classpaths::default());
}

#[test]
fn finds_the_output_folders_of_a_build_that_exist() {
    let dir = tempfile::tempdir().expect("a folder");
    let d = dir.path();
    for p in ["build/classes/java/main", "out/production/demo", "web/target/classes"] {
        std::fs::create_dir_all(d.join(p)).expect("a folder");
    }
    std::fs::write(d.join("out/production/notes.txt"), "").expect("a file");
    assert_eq!(default_classpath(d, &[""]), [d.join("build/classes/java/main"), d.join("out/production/demo")]);
    assert_eq!(
        default_classpath(d, &["", "web"]),
        [d.join("build/classes/java/main"), d.join("out/production/demo"), d.join("web/target/classes")]
    );
}

#[test]
fn a_wrapper_is_ready_only_when_its_distribution_is_on_this_computer() {
    let project = tempfile::tempdir().expect("a folder");
    let home = tempfile::tempdir().expect("a folder");
    let root = project.path().canonicalize().expect("a path");
    write_tree(
        &root,
        &[
            (
                "app/gradle/wrapper/gradle-wrapper.properties",
                "distributionUrl=https\\://services.gradle.org/distributions/gradle-8.10-bin.zip\n".to_owned(),
            ),
            (
                "mvn/.mvn/wrapper/maven-wrapper.properties",
                "distributionUrl=https://repo.maven.apache.org/maven2/org/apache/maven/apache-maven/3.9.9/apache-maven-3.9.9-bin.zip\n".to_owned(),
            ),
        ],
    );
    assert!(!wrapper_ready(&root, "app", JavaBuild::Gradle, home.path()));
    assert!(!wrapper_ready(&root, "mvn", JavaBuild::Maven, home.path()));
    // No properties file, and no build tool.
    assert!(!wrapper_ready(&root, "nowhere", JavaBuild::Gradle, home.path()));
    assert!(!wrapper_ready(&root, "app", JavaBuild::None, home.path()));
    std::fs::create_dir_all(home.path().join(".gradle/wrapper/dists/gradle-8.10-bin/abc123")).expect("a folder");
    std::fs::create_dir_all(home.path().join(".m2/wrapper/dists/apache-maven-3.9.9-bin/xyz")).expect("a folder");
    assert!(wrapper_ready(&root, "app", JavaBuild::Gradle, home.path()));
    assert!(wrapper_ready(&root, "mvn", JavaBuild::Maven, home.path()));
    // Another version is not the one that the wrapper wants.
    std::fs::remove_dir_all(home.path().join(".gradle/wrapper/dists/gradle-8.10-bin")).expect("removed");
    std::fs::create_dir_all(home.path().join(".gradle/wrapper/dists/gradle-8.9-bin/abc")).expect("a folder");
    assert!(!wrapper_ready(&root, "app", JavaBuild::Gradle, home.path()));
}

// ---------------------------------------------------------------------------
// The call
// ---------------------------------------------------------------------------

struct Kit {
    engine: Engine,
    conn: Arc<Conn>,
    id: String,
    root: std::path::PathBuf,
    _project: tempfile::TempDir,
    _data: tempfile::TempDir,
}

impl Kit {
    fn new() -> Self {
        let project = tempfile::tempdir().expect("a folder");
        let data = tempfile::tempdir().expect("a folder");
        let core = Core::new(CoreOptions {
            data_dir: data.path().join("enigma"),
            home: data.path().join("home"),
            keys: Box::new(MemoryKey::random()),
            host: Arc::new(FixedHost::new(true)),
        })
        .expect("a core");
        let (repo, _) = core.repos.mount(project.path()).expect("a project");
        let mut r = Registry::new();
        register(&mut r, &core);
        Self { engine: Engine::new(core, r), conn: Conn::new(), id: repo.id, root: repo.root, _project: project, _data: data }
    }

    async fn call(&self, args: Value) -> Result<Value> {
        self.engine.call(&self.conn, "dev.java", args).await
    }
}

#[tokio::test]
async fn dev_java_gives_the_model_with_tasks_and_never_an_argument_list() {
    let kit = Kit::new();
    // A wrapper that would leave a mark if anything started it.
    let marker = kit.root.join("STARTED");
    write_tree(
        &kit.root,
        &[
            ("app/build.gradle", "plugins { id 'application' }\napplication { mainClass = 'shop.Main' }\n".to_owned()),
            ("app/src/main/java/shop/Main.java", "package shop;\npublic class Main {\n  public static void main(String[] args) {}\n  static class Other { public static void main(String[] a) {} }\n}\n".to_owned()),
            ("app/src/test/java/shop/MainTest.java", "package shop;\nimport org.junit.jupiter.api.Test;\nclass MainTest {\n  @Test void t() {}\n}\n".to_owned()),
            ("app/gradlew", format!("#!/bin/sh\ntouch '{}'\n", marker.display())),
            ("app/gradle/wrapper/gradle-wrapper.properties", "distributionUrl=https://x/gradle-8.10-bin.zip\n".to_owned()),
        ],
    );
    let mut perms = std::fs::metadata(kit.root.join("app/gradlew")).expect("metadata").permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(kit.root.join("app/gradlew"), perms).expect("permissions");

    let out = kit.call(json!({ "repoId": kit.id })).await.expect("the model");
    let projects = out["projects"].as_array().expect("a list");
    assert_eq!(projects.len(), 1);
    let app = &projects[0];
    assert_eq!(app["dir"], "app");
    assert_eq!(app["build"], "gradle");
    assert_eq!(app["wrapper"], true);
    assert_eq!(app["kotlinDsl"], false);
    assert_eq!(app["sourceRoots"], json!(["app/src/main/java"]));
    assert_eq!(app["testRoots"], json!(["app/src/test/java"]));
    assert_eq!(app["mains"][0], json!({ "className": "shop.Main", "file": "app/src/main/java/shop/Main.java", "line": 3, "spring": false }));
    assert_eq!(app["mains"][1]["className"], "shop.Main$Other");
    assert_eq!(app["testClasses"][0]["className"], "shop.MainTest");
    assert_eq!(app["testClasses"][0]["methods"], json!([{ "name": "t", "line": 4 }]));
    assert_eq!(app["plugins"], json!(["application"]));
    assert_eq!(app["javaRelease"], Value::Null);
    assert_eq!(app["modules"][0], json!({ "dir": "app", "name": ":", "plugins": ["application"], "mainClass": "shop.Main" }));
    let tasks = app["tasks"].as_array().expect("tasks");
    assert_eq!(
        tasks,
        &vec![
            json!({ "id": "gradle:build", "label": "Gradle build" }),
            json!({ "id": "gradle:test", "label": "Gradle test" }),
            json!({ "id": "gradle:run", "label": "Gradle run" }),
            json!({ "id": "java:main:shop.Main", "label": "Run shop.Main", "mainClass": "shop.Main" }),
            json!({ "id": "java:main:shop.Main$Other", "label": "Run shop.Main$Other", "mainClass": "shop.Main$Other" }),
        ]
    );
    // No task has an argument list, and no result names one.
    for task in tasks {
        assert!(task.get("argv").is_none() && task.get("needsClasspath").is_none() && task.get("testClasspath").is_none());
    }
    let text = out.to_string();
    assert!(!text.contains("argv") && !text.contains("--offline") && !text.contains("./gradlew"));
    // Nothing was started: the wrapper never ran.
    assert!(!marker.exists());
}

#[tokio::test]
async fn dev_java_refuses_bad_arguments() {
    let kit = Kit::new();
    assert_eq!(kit.call(json!({ "repoId": "nope" })).await.expect_err("a bad id").code, "E_INVALID");
    assert_eq!(kit.call(json!({ "repoId": "r_zzzzzzzzzz" })).await.expect_err("an unknown project").code, "E_NOT_FOUND");
    assert_eq!(kit.call(json!({ "repoId": kit.id, "extra": 1 })).await.expect_err("an unknown field").code, "E_INVALID");
    assert_eq!(kit.call(json!({})).await.expect_err("no id").code, "E_INVALID");
    assert_eq!(kit.call(json!({ "repoId": 5 })).await.expect_err("a number").code, "E_INVALID");
    // An empty project: no projects, and no error. Reading needs no consent.
    assert_eq!(kit.call(json!({ "repoId": kit.id })).await.expect("an empty model"), json!({ "projects": [] }));
}

#[tokio::test]
async fn dev_java_does_not_follow_a_link_out_of_the_project() {
    let kit = Kit::new();
    let outside = tempfile::tempdir().expect("a folder");
    write_tree(outside.path(), &[("Secret.java", "package s;\npublic class Secret { public static void main(String[] a) {} }\n".to_owned())]);
    std::os::unix::fs::symlink(outside.path().join("Secret.java"), kit.root.join("Secret.java")).expect("a link");
    std::os::unix::fs::symlink(outside.path(), kit.root.join("out_dir")).expect("a link");
    let out = kit.call(json!({ "repoId": kit.id })).await.expect("the model");
    assert!(!out.to_string().contains("Secret"), "{out}");
}
