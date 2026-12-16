//! The data of the Java model, with the JSON names that Rumi's `devtools/java.ts` gives (camelCase).

use super::scan::Method;
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum JavaBuild {
    Gradle,
    Maven,
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JavaMain {
    /// The binary name of the class: "com.example.App", or "com.example.App$Cli" for a nested class.
    pub class_name: String,
    pub file: String,
    /// The line of the name "main", from 1.
    pub line: u32,
    /// True when the class has @SpringBootApplication.
    pub spring: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JavaTestClass {
    /// The binary name of the class.
    pub class_name: String,
    pub file: String,
    pub methods: Vec<Method>,
}

/// A module of a build: the root project, a Gradle subproject or a Maven module.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JavaModule {
    /// The folder of the module (a project path).
    pub dir: String,
    /// The Gradle project path (":" for the root, ":app" for a subproject), or the Maven artifact id.
    pub name: String,
    pub plugins: Vec<String>,
    /// The main class that the application plugin of Gradle names.
    pub main_class: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JavaProject {
    /// The folder of the build (a project path, "" for the root).
    pub dir: String,
    pub build: JavaBuild,
    /// True when the folder has the wrapper script (gradlew or mvnw).
    pub wrapper: bool,
    /// True when the Gradle build files are Kotlin scripts (build.gradle.kts or settings.gradle.kts).
    pub kotlin_dsl: bool,
    /// The folders of the main code: the folders of the packages, for example "app/src/main/java".
    pub source_roots: Vec<String>,
    pub test_roots: Vec<String>,
    pub mains: Vec<JavaMain>,
    pub test_classes: Vec<JavaTestClass>,
    /// The plugins of all modules: Gradle plugin ids ("application") or Maven plugin artifact ids.
    pub plugins: Vec<String>,
    /// The Java release that the build asks for ("17", "1.8"), or null.
    pub java_release: Option<String>,
    /// The modules of the build. Empty for a folder with no build tool.
    pub modules: Vec<JavaModule>,
}

/// A task of a project. `dev.java` gives the screens only `id`, `label` and `main_class`; the argument
/// list is for the modules of Enigma that run a task (the debug module), never for a screen.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JavaTask {
    /// "gradle:build", "maven:test", or "java:main:<class name>".
    pub id: String,
    pub label: String,
    pub argv: Vec<String>,
    /// True for a main class that runs with "java -cp <classpath> <class>". The argument list is empty:
    /// the runner finds the classpath first (`classpath_command`, `parse_classpath`, `default_classpath`).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub needs_classpath: bool,
    /// The class that a "java:main:" task runs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub main_class: Option<String>,
    /// True when the main class is in a test folder, so it needs the test classpath.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub test_classpath: bool,
}

/// The Gradle plugin id of Spring Boot.
pub const SPRING_BOOT_GRADLE: &str = "org.springframework.boot";
/// The Maven plugin of Spring Boot.
pub const SPRING_BOOT_MAVEN: &str = "spring-boot-maven-plugin";
