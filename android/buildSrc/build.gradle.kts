plugins {
    `java-library`
    kotlin("jvm") version "2.2.10"
}

// Build logic only: the tasks both app modules wire into their Rust engine variants.
dependencies {
    implementation(gradleApi())
    testImplementation("junit:junit:4.13.2")
}

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

tasks.withType<Test>().configureEach {
    // Gradle 8's ProjectBuilder reflects into java.lang.ClassLoader on JDK 17+.
    jvmArgs("--add-opens=java.base/java.lang=ALL-UNNAMED")
    testLogging {
        events("passed", "skipped", "failed")
    }
}
