import peartube.buildlogic.NativeEngineTask
import peartube.buildlogic.nativeEngineCommit
import peartube.buildlogic.registerNativeEngine
import peartube.buildlogic.releaseSigning
import peartube.buildlogic.resolveCargo
import peartube.buildlogic.sourceRevision
import javax.inject.Inject

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

// The peartube checkout: the worklet (worklet/worker.js) runs the relay's own core (src/).
val checkout: File = rootDir.parentFile
val worklet = File(checkout, "worklet")
// Releases bump the version in package.json; both apps ship it.
val appVersion = (groovy.json.JsonSlurper().parseText(File(checkout, "package.json").readText()) as Map<*, *>)["version"] as String

// The P2P engine: -Ppeartube.engine=js|rust, else native.lock's default for this app.
val nativeLock = groovy.json.JsonSlurper().parseText(File(checkout, "native.lock").readText()) as Map<*, *>
val lockEngine = (nativeLock["engine"] as Map<*, *>)["android-app"] as String
val engine = providers.gradleProperty("peartube.engine").orNull ?: lockEngine
require(engine == "js" || engine == "rust") { "peartube.engine must be js or rust, not $engine" }
val nativeLocal = providers.gradleProperty("peartube.nativeLocal").orNull
val nativePrebuilt = providers.gradleProperty("peartube.nativePrebuilt").orNull
val nativeStack = providers.gradleProperty("peartube.nativeStack").orNull
val nativeMerged = engine == "rust" && !nativeStack.isNullOrBlank()
// Settings > About this build: the commit and engine this APK was built from.
val buildSource = sourceRevision(checkout)
val nativeCommit = nativeEngineCommit(
    engine,
    nativeLock,
    localNative = listOf(nativeLocal, nativePrebuilt, nativeStack).any { !it.isNullOrBlank() },
)

/** Packs the P2P worklet and gathers the native libraries it loads (android/worklet.mjs). */
abstract class WorkletTask @Inject constructor(private val exec: ExecOperations) : DefaultTask() {
    @get:InputFiles
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val sources: ConfigurableFileCollection

    @get:Internal
    abstract val repo: DirectoryProperty

    @get:OutputDirectory
    abstract val assetsDir: DirectoryProperty

    @get:OutputDirectory
    abstract val libsDir: DirectoryProperty

    @TaskAction
    fun run() {
        exec.exec {
            workingDir = repo.get().asFile
            commandLine("node", "android/worklet.mjs", assetsDir.get().asFile.path, libsDir.get().asFile.path, temporaryDir.path)
        }
    }
}

val workletTask = tasks.register<WorkletTask>("worklet") {
    repo.set(checkout)
    sources.from(
        File(checkout, "android/worklet.mjs"),
        File(worklet, "worker.js"), File(worklet, "hrpc-server.js"), File(worklet, "helpers.js"), File(worklet, "addons.js"), File(worklet, "build.mjs"), File(worklet, "pack.cjs"), File(worklet, "imports.json"), fileTree(File(worklet, "crypto")),
        fileTree(File(checkout, "spec")),
        fileTree(File(worklet, "vendor/bare-kit/android/arm64-v8a")),
        File(checkout, "packages/peartube-torrent-bare/package.json"),
        File(checkout, "packages/peartube-torrent-bare/binding.js"),
        fileTree(File(checkout, "packages/peartube-torrent-bare/js")),
        fileTree(File(checkout, "packages/peartube-torrent-bare/prebuilds/android-arm64")),
        fileTree(File(checkout, "src")), File(checkout, "package.json"), File(checkout, "package-lock.json"),
    )
    assetsDir.set(layout.buildDirectory.dir("worklet/assets"))
    libsDir.set(layout.buildDirectory.dir("worklet/jniLibs"))
}

/** Builds libpeartube.so (android/native: the player) for arm64 with the NDK's clang. */
abstract class CargoTask @Inject constructor(private val exec: ExecOperations) : DefaultTask() {
    @get:InputFiles
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val sources: ConfigurableFileCollection

    /** Cargo's profile: "dev" or "release". */
    @get:Input
    abstract val profile: Property<String>

    /** Optional peartube-native-stack root for merged single-libpeartube.so builds. */
    @get:Input
    abstract val nativeStackDir: Property<String>

    /** Optional explicit peartube-native checkout directory (e.g. a worktree inside nativeStackDir). */
    @get:Input
    abstract val nativeLocalDir: Property<String>

    @get:Internal
    abstract val crate: DirectoryProperty

    @get:Internal
    abstract val ndk: DirectoryProperty

    @get:OutputDirectory
    abstract val libsDir: DirectoryProperty

    @TaskAction
    fun run() {
        val prebuiltDir = requireNotNull(ndk.get().asFile.resolve("toolchains/llvm/prebuilt").listFiles()) {
            "NDK prebuilt toolchain directory not found"
        }.single()
        val bin = prebuiltDir.resolve("bin")
        val clang = bin.resolve("aarch64-linux-android29-clang").path
        val cargo = resolveCargo()
        val crateDir = crate.get().asFile
        val stackPath = nativeStackDir.get().trim()
        val merged = stackPath.isNotEmpty()
        val manifest = if (merged) {
            val outManifestDir = crateDir.resolve("target/static-manifest")
            val nativeDirOverride = nativeLocalDir.get().trim()
            exec.exec {
                commandLine(
                    buildList {
                        add("python3")
                        add(crateDir.resolve("static-manifest.py").path)
                        add(stackPath)
                        add(outManifestDir.path)
                        if (nativeDirOverride.isNotEmpty()) {
                            add("--native-dir")
                            add(nativeDirOverride)
                        }
                    },
                )
            }
            outManifestDir.resolve("Cargo.toml")
        } else {
            crateDir.resolve("Cargo.toml")
        }
        val targetDir = if (merged) crateDir.resolve("target/static") else crateDir.resolve("target")
        val home = System.getProperty("user.home")
        val rustflags = buildList {
            add("-Cllvm-args=-vectorize-loops")
            add("-Cllvm-args=-vectorize-slp")
            if (merged) {
                add("--cfg")
                add("chacha20_force_neon")
                // rustc passes -nodefaultlibs (making clang/clang++ ignore -static-libstdc++), so link NDK's static C++ runtime explicitly.
                add("-Clink-arg=-Wl,-Bstatic,-lc++_static,-lc++abi,-Bdynamic")
                add("-Clink-arg=-Wl,--exclude-libs,libc++_static.a,--exclude-libs,libc++abi.a")
            }
            add("-Clink-arg=-Wl,-z,max-page-size=16384,--icf=all,--gc-sections,--pack-dyn-relocs=relr,--no-undefined,--strip-all")
            add("--remap-path-prefix=$home/.cargo/git/checkouts/=")
            add("--remap-path-prefix=$home/.cargo/registry/src/=")
            add("--remap-path-prefix=$home/projects/=")
            add("--remap-path-prefix=$home=~")
        }
        exec.exec {
            commandLine(
                buildList {
                    add(cargo); add(if (merged) "rustc" else "build")
                    add("--manifest-path"); add(manifest.path)
                    add("--target-dir"); add(targetDir.path)
                    add("--target"); add("aarch64-linux-android")
                    add("--profile"); add(profile.get())
                    if (merged) {
                        add("--features"); add("engine-rust-static")
                        add("--")
                        // Apply version script only to libpeartube.so, not dependency cdylibs (peartube-native-ffi).
                        add("-Clink-arg=-Wl,--version-script=${crateDir.resolve("exports.map").path}")
                    }
                },
            )
            environment("CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER", "$clang++")
            environment("CC_aarch64_linux_android", clang)
            environment("CXX_aarch64_linux_android", "$clang++")
            environment("AR_aarch64_linux_android", bin.resolve("llvm-ar").path)
            if (merged) {
                // Static C++ runtime: libpeartube.so is the sole .so in merged Rust-engine APKs,
                // eliminating the 1.37 MB libc++_shared.so copy.
                environment("CXXSTDLIB_aarch64_linux_android", "")
                environment("CFLAGS_aarch64_linux_android", "--target=aarch64-linux-android29 -ffile-prefix-map=$home=~")
                environment("CXXFLAGS_aarch64_linux_android", "--target=aarch64-linux-android29 -fno-rtti -ffile-prefix-map=$home=~")
            }
            // Android 15+ devices with 16 KiB pages need aligned ELF load segments. The remap
            // keeps this machine's home directory out of the panic messages in the library.
            environment("CARGO_ENCODED_RUSTFLAGS", rustflags.joinToString("\u001f"))
        }
        val built = targetDir.resolve("aarch64-linux-android/${if (profile.get() == "dev") "debug" else "release"}/libpeartube.so")
        val out = libsDir.get().asFile.resolve("arm64-v8a").apply { deleteRecursively(); mkdirs() }
        built.copyTo(out.resolve("libpeartube.so"))
    }
}

val nativeCrate = File(checkout, "android/native")

// Only -Ppeartube.signRelease enables release signing. Without it, or with -Ppeartube.dev,
// Gradle reads no release passwords (buildSrc ReleaseSigning.kt).
val signing = releaseSigning()

android {
    namespace = "com.peartube.app"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.peartube.app"
        minSdk = 29
        manifestPlaceholders["appLabel"] = "PearTube"
        targetSdk = 34
        val (major, minor, patch) = appVersion.split(".").map { it.toInt() }
        versionCode = major * 10_000 + minor * 100 + patch
        versionName = appVersion
        ndk { abiFilters += "arm64-v8a" }
        buildConfigField("String", "ENGINE", "\"$engine\"")
        buildConfigField("String", "SOURCE_COMMIT", "\"${buildSource.commit}\"")
        buildConfigField("boolean", "SOURCE_MODIFIED", "${buildSource.modified}")
        buildConfigField("String", "NATIVE_COMMIT", "\"$nativeCommit\"")
    }
    // The version CI installs; worklet/bare-kit.sh builds against the newest one.
    ndkVersion = "29.0.14206865"

    signingConfigs {
        if (signing != null) {
            create("release") {
                storeFile = file(signing.keystore)
                storePassword = signing.storePassword
                keyAlias = signing.keyAlias
                keyPassword = signing.keyPassword
            }
        }
    }

    buildTypes {
        debug {
            // The clean-install test must not use the normal dev app's data.
            val e2e = providers.gradleProperty("peartube.e2e").isPresent
            applicationIdSuffix = if (e2e) ".dev.firstrun" else ".dev"
            manifestPlaceholders["appLabel"] = if (e2e) "PearTube test" else "PearTube dev"
            versionNameSuffix = "-dev"
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.findByName("release")
            // -Ppeartube.dev: the same build as com.peartube.app.dev with the debug key, to try
            // its size and speed in place of a debug build, beside the release app.
            if (providers.gradleProperty("peartube.dev").isPresent) {
                applicationIdSuffix = ".dev"
                manifestPlaceholders["appLabel"] = "PearTube dev"
                versionNameSuffix = "-dev"
                signingConfig = signingConfigs.getByName("debug")
            }
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        // Native libraries stay uncompressed in the APK and load from it, so the phone keeps
        // one copy of them, not a compressed one in the APK plus an extracted one.
        jniLibs.useLegacyPackaging = false
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

androidComponents {
    onVariants { variant ->
        if (engine == "js") {
            variant.sources.assets?.addGeneratedSourceDirectory(workletTask, WorkletTask::assetsDir)
            variant.sources.jniLibs?.addGeneratedSourceDirectory(workletTask, WorkletTask::libsDir)
        } else if (!nativeMerged) {
            val native = registerNativeEngine(variant.name, variant.buildType, nativeLocal, androidComponents.sdkComponents.ndkDirectory, prebuilt = nativePrebuilt)
            variant.sources.jniLibs?.addGeneratedSourceDirectory(native, NativeEngineTask::libsDir)
        }
        val cargo = tasks.register<CargoTask>("cargo${variant.name.replaceFirstChar { it.uppercase() }}") {
            crate.set(nativeCrate)
            sources.from(fileTree(nativeCrate.resolve("src")), nativeCrate.resolve("Cargo.toml"), nativeCrate.resolve("Cargo.lock"), nativeCrate.resolve("exports.map"), nativeCrate.resolve("static-manifest.py"), checkout.parentFile.resolve("peartube-media/crates").takeIf { it.isDirectory }?.let { fileTree(it) } ?: files())
            profile.set(if (variant.buildType == "release") "release" else "dev")
            nativeStackDir.set(if (nativeMerged) nativeStack.orEmpty() else "")
            nativeLocalDir.set(if (nativeMerged) nativeLocal.orEmpty() else "")
            ndk.set(androidComponents.sdkComponents.ndkDirectory)
            libsDir.set(layout.buildDirectory.dir("cargo/${variant.name}"))
        }
        variant.sources.jniLibs?.addGeneratedSourceDirectory(cargo, CargoTask::libsDir)
    }
}

// Resolve the API 29 test image through Gradle, as in the TV module.
val robolectricSdk: Configuration by configurations.creating { isTransitive = false }
tasks.withType<Test>().configureEach {
    // Each Robolectric setup keeps its own Android framework in this one process: Gradle's 512 MB is not enough.
    maxHeapSize = "1g"
    inputs.files(robolectricSdk).withPropertyName("robolectricSdk").withPathSensitivity(PathSensitivity.NAME_ONLY)
    jvmArgumentProviders += CommandLineArgumentProvider {
        listOf("-Drobolectric.dependency.dir=${robolectricSdk.singleFile.parent}")
    }
}

dependencies {
    robolectricSdk("org.robolectric:android-all-instrumented:10-robolectric-5803371-i7")
    testImplementation("org.robolectric:robolectric:4.15.1")
    testImplementation("androidx.compose.ui:ui-test-junit4")
    val compose = platform("androidx.compose:compose-bom:2025.08.01")
    implementation(compose)
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.biometric:biometric:1.1.0")
    implementation("androidx.fragment:fragment-ktx:1.8.6")
    implementation("androidx.core:core-ktx:1.17.0")
    implementation("androidx.lifecycle:lifecycle-process:2.9.3")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.3")
    implementation("com.google.zxing:core:3.5.3")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.8.1")
    implementation("androidx.camera:camera-core:1.4.2")
    implementation("androidx.camera:camera-camera2:1.4.2")
    implementation("androidx.camera:camera-lifecycle:1.4.2")
    implementation("androidx.camera:camera-view:1.4.2")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
}
