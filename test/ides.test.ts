/**
 * The IDE that a file needs, by its name (moss/ides.ts, fitOfPath): a
 * notebook opens in Zeal, and a file of the JVM or a build file of the JVM
 * opens in Gusto, the Java IDE.
 */
import { describe, expect, it } from 'vitest';
import { fitOfPath } from '../src/moss/ides.ts';

describe('the IDE that a file fits', () => {
  it('opens a notebook in Zeal, wherever it is', () => {
    expect(fitOfPath('notebooks/weekly.ipynb')).toBe('zeal');
    expect(fitOfPath('Weekly.IPYNB')).toBe('zeal');
    // A notebook in a folder of the JVM is still a notebook.
    expect(fitOfPath('src/main/java/notes.ipynb')).toBe('zeal');
    expect(fitOfPath('build.gradle.ipynb')).toBe('zeal');
  });

  it('opens a file of Java, Kotlin, Scala or Groovy in Gusto', () => {
    const files = [
      'src/main/java/App.java',
      'src/main/kotlin/App.kt',
      'src/main/scala/App.scala',
      'src/main/groovy/Util.groovy',
      // Kotlin scripts, and Scala scripts.
      'scripts/deploy.main.kts',
      'tools/script.kts',
      'scripts/worksheet.sc',
    ];
    for (const file of files) expect(fitOfPath(file), file).toBe('gusto');
  });

  it('opens the build files of Maven, Gradle and sbt in Gusto', () => {
    const files = [
      'pom.xml',
      'services/api/pom.xml',
      'build.gradle',
      'build.gradle.kts',
      'settings.gradle',
      'settings.gradle.kts',
      // Any Gradle script, and any Gradle script of Kotlin.
      'app/build.gradle',
      'buildSrc/conventions.gradle.kts',
      'gradle/libs.gradle',
      'dependencies.gradle',
      'gradle.properties',
      'app/gradle.properties',
      'build.sbt',
      'project/plugins.sbt',
      'project/Dependencies.scala',
    ];
    for (const file of files) expect(fitOfPath(file), file).toBe('gusto');
  });

  it('does not look at the case of the name or at the folder', () => {
    for (const file of [
      'SRC/App.JAVA',
      'Build.Gradle.KTS',
      'POM.XML',
      'Gradle.Properties',
      'BUILD.SBT',
    ]) {
      expect(fitOfPath(file), file).toBe('gusto');
    }
  });

  it('leaves the other files to any IDE', () => {
    const files = [
      '',
      'src/',
      'api/server.ts',
      'src/App.tsx',
      'analysis.py',
      'README.md',
      'package.json',
      'Dockerfile',
      'Makefile',
      // The end of the name decides, not a part of it.
      'main.javascript',
      'notes.javadoc',
      'App.java.bak',
      'build.gradle.bak',
      'pom.xml.orig',
      'pom.xml.md',
      'gradle.properties.example',
      'my-gradle.properties',
      'java',
      'scala.txt',
      'kotlin',
      // Other files of the JVM tools that Gusto does not take for its own.
      'build.xml',
      'settings.xml',
      'gradlew',
      'gradlew.bat',
      'mvnw',
      'gradle/wrapper/gradle-wrapper.properties',
      'src/main/resources/application.properties',
    ];
    for (const file of files) expect(fitOfPath(file), file).toBeNull();
  });
});
