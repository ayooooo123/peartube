import peartube.buildlogic.NativeEngineTask
import peartube.buildlogic.nativeEngineCommit
import peartube.buildlogic.registerNativeEngine
import peartube.buildlogic.releaseSigning
import peartube.buildlogic.resolveCargo
import peartube.buildlogic.sourceRevision
import java.security.MessageDigest
import javax.inject.Inject

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

// Standalone Dumb TV Receiver APK (`com.peartube.receiver`): ships only the 10-foot idle QR screen,
// native libpeartube.so video player, and headless P2P/private-P2P receiver worklet — zero library,
// channels, search, CameraX, or phone settings UI.
val checkout: File = rootDir.parentFile
val worklet = File(checkout, "worklet")
val appVersion = (groovy.json.JsonSlurper().parseText(File(checkout, "package.json").readText()) as Map<*, *>)["version"] as String

// The P2P engine: -Ppeartube.engine=js|rust, else native.lock's default for this app.
val nativeLock = groovy.json.JsonSlurper().parseText(File(checkout, "native.lock").readText()) as Map<*, *>
val lockEngine = (nativeLock["engine"] as Map<*, *>)["android-tv"] as String
val engine = providers.gradleProperty("peartube.engine").orNull ?: lockEngine
require(engine == "js" || engine == "rust") { "peartube.engine must be js or rust, not $engine" }
val nativeLocal = providers.gradleProperty("peartube.nativeLocal").orNull
val nativePrebuilt = providers.gradleProperty("peartube.nativePrebuilt").orNull
val targetAbi = providers.gradleProperty("peartube.abi").orNull ?: "arm64-v8a"
// Account > About this build: the commit and engine this APK was built from.
val buildSource = sourceRevision(checkout)
val nativeCommit = nativeEngineCommit(
    engine,
    nativeLock,
    localNative = listOf(nativeLocal, nativePrebuilt).any { !it.isNullOrBlank() },
)
require(targetAbi == "arm64-v8a" || targetAbi == "armeabi-v7a") {
    "peartube.abi must be arm64-v8a or armeabi-v7a, not $targetAbi"
}

abstract class TvWorkletTask @Inject constructor(private val exec: ExecOperations) : DefaultTask() {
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
            commandLine("node", "android/worklet.mjs", assetsDir.get().asFile.path, libsDir.get().asFile.path, temporaryDir.path, "v8")
        }
    }
}

val workletTask = tasks.register<TvWorkletTask>("worklet") {
    repo.set(checkout)
    sources.from(
        File(checkout, "android/worklet.mjs"),
        File(worklet, "worker.js"), File(worklet, "hrpc-server.js"), File(worklet, "helpers.js"), File(worklet, "addons.js"), File(worklet, "build.mjs"), File(worklet, "pack.cjs"), File(worklet, "imports.json"), fileTree(File(worklet, "crypto")),
        fileTree(File(checkout, "spec")),
        fileTree(File(worklet, "vendor/bare-kit/android-v8/arm64-v8a")),
        File(checkout, "packages/peartube-torrent-bare/package.json"),
        File(checkout, "packages/peartube-torrent-bare/binding.js"),
        fileTree(File(checkout, "packages/peartube-torrent-bare/js")),
        fileTree(File(checkout, "packages/peartube-torrent-bare/prebuilds/android-arm64")),
        fileTree(File(checkout, "src")), File(checkout, "package.json"), File(checkout, "package-lock.json"),
    )
    assetsDir.set(layout.buildDirectory.dir("worklet/assets"))
    libsDir.set(layout.buildDirectory.dir("worklet/jniLibs"))
}

abstract class TvCargoTask @Inject constructor(private val exec: ExecOperations) : DefaultTask() {
    @get:InputFiles
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val sources: ConfigurableFileCollection

    @get:Input
    abstract val profile: Property<String>

    @get:Input
    abstract val abi: Property<String>

    @get:Internal
    abstract val crate: DirectoryProperty

    @get:Internal
    abstract val ndk: DirectoryProperty

    @get:OutputDirectory
    abstract val libsDir: DirectoryProperty

    @TaskAction
    fun run() {
        val targetAbi = abi.get()
        val isArmv7 = targetAbi == "armeabi-v7a"
        val triple = if (isArmv7) "armv7-linux-androideabi" else "aarch64-linux-android"
        val tripleEnv = triple.replace('-', '_')
        val tripleUpper = tripleEnv.uppercase()
        val bin = ndk.get().asFile.resolve("toolchains/llvm/prebuilt").listFiles()!!.single().resolve("bin")
        val clang = bin.resolve(if (isArmv7) "armv7a-linux-androideabi29-clang" else "aarch64-linux-android29-clang").path
        val cargo = resolveCargo()
        val manifest = crate.get().asFile.resolve("Cargo.toml")
        val home = System.getProperty("user.home")
        val remapHome = home?.takeIf { it.isNotBlank() }
        var cc = clang
        var cxx = "$clang++"
        if (isArmv7 && remapHome != null) {
            // Pass -ffile-prefix-map via compiler wrappers instead of CFLAGS so spaces/apostrophes
            // never split in cc-rs and callers' CC_SHELL_ESCAPED_FLAGS parsing mode stays intact.
            fun shQuote(value: String): String = "'${value.replace("'", "'\\''")}'"
            val digest = MessageDigest.getInstance("SHA-256")
                .digest("$clang\u0000$remapHome".toByteArray())
                .take(8)
                .joinToString("") { "%02x".format(it) }
            val wrapperRoot = temporaryDir.resolve("armv7-cc")
            wrapperRoot.listFiles()?.forEach { if (it.name != digest) it.deleteRecursively() }
            val wrapperDir = wrapperRoot.resolve(digest).apply { mkdirs() }
            fun writeWrapper(name: String, compiler: String): String {
                val script = wrapperDir.resolve(name)
                val content = "#!/bin/sh\n" +
                    "if [ \"\${1-}\" != \"-cc1\" ]; then\n" +
                    "  exec ${shQuote(compiler)} ${shQuote("-ffile-prefix-map=$remapHome=~")} \"\$@\"\n" +
                    "else\n" +
                    "  exec ${shQuote(compiler)} \"\$@\"\n" +
                    "fi\n"
                if (!script.isFile || script.readText() != content) {
                    script.writeText(content)
                }
                check(script.setExecutable(true)) { "failed to mark ${script.path} executable" }
                return script.path
            }
            cc = writeWrapper("peartube-armv7-cc.sh", clang)
            cxx = writeWrapper("peartube-armv7-cxx.sh", "$clang++")
        }
        exec.exec {
            commandLine(cargo, "build", "--manifest-path", manifest.path, "--target", triple, "--profile", profile.get())
            environment("CARGO_TARGET_${tripleUpper}_LINKER", "$clang++")
            environment("CC_$tripleEnv", cc)
            environment("CXX_$tripleEnv", cxx)
            environment("AR_$tripleEnv", bin.resolve("llvm-ar").path)
            if (isArmv7) {
                // Pin ARMv7-A + Thumb + NEON at API 29 so compiler-cache shims cannot let cc-rs
                // fall back to --target=arm-none-linux-android (ARMv4T, 0-byte lock-free atomics).
                val cFlags = "--target=armv7a-linux-androideabi29 -march=armv7-a -mthumb -mfpu=neon"
                environment("CFLAGS_$tripleEnv", cFlags)
                environment("CXXFLAGS_$tripleEnv", cFlags)
            }
            val linkArg = if (isArmv7) {
                "-Clink-arg=-Wl,-soname,libpeartube.so,-z,max-page-size=16384,--icf=all,--gc-sections,--no-undefined,--strip-all"
            } else {
                "-Clink-arg=-Wl,-z,max-page-size=16384,--icf=all,--gc-sections,--pack-dyn-relocs=relr,--no-undefined,--strip-all"
            }
            environment("CARGO_ENCODED_RUSTFLAGS", listOf("-Cllvm-args=-vectorize-loops", "-Cllvm-args=-vectorize-slp", linkArg, "--remap-path-prefix=$home/.cargo/git/checkouts/=", "--remap-path-prefix=$home/.cargo/registry/src/=", "--remap-path-prefix=$home/projects/=", "--remap-path-prefix=$home=~").joinToString("\u001f"))
        }
        val built = crate.get().asFile.resolve("target/$triple/${if (profile.get() == "dev") "debug" else "release"}/libpeartube.so")
        val out = libsDir.get().asFile.resolve(targetAbi).apply { deleteRecursively(); mkdirs() }
        built.copyTo(out.resolve("libpeartube.so"))
    }
}

val nativeCrate = File(checkout, "android/native")
// Only -Ppeartube.signRelease enables release signing. Without it, or with -Ppeartube.dev,
// Gradle reads no release passwords (buildSrc ReleaseSigning.kt).
val signing = releaseSigning()

android {
    namespace = "com.peartube.receiver"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.peartube.receiver"
        minSdk = 29
        manifestPlaceholders["appLabel"] = "PearTube"
        targetSdk = 34
        val (major, minor, patch) = appVersion.split(".").map { it.toInt() }
        versionCode = major * 10_000 + minor * 100 + patch
        versionName = appVersion
        ndk { abiFilters += targetAbi }
        buildConfigField("String", "ENGINE", "\"$engine\"")
        buildConfigField("String", "SOURCE_COMMIT", "\"${buildSource.commit}\"")
        buildConfigField("boolean", "SOURCE_MODIFIED", "${buildSource.modified}")
        buildConfigField("String", "NATIVE_COMMIT", "\"$nativeCommit\"")
    }
    ndkVersion = "29.0.14206865"

    sourceSets {
        getByName("main") {
            java.srcDirs(
                "src/main/kotlin",
                "../app/src/main/java",
                "../app/src/main/kotlin/com/peartube/app/player",
                "../app/src/main/kotlin/com/peartube/shared",
                layout.buildDirectory.dir("generated/shared-app/kotlin"),
            )
            res.srcDirs("src/main/res", "../app/src/main/res")
        }
    }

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
            applicationIdSuffix = ".dev"
            manifestPlaceholders["appLabel"] = "PearTube dev"
            versionNameSuffix = "-dev"
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.findByName("release")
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
        jniLibs.useLegacyPackaging = false
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

abstract class TvSharedAppTask : DefaultTask() {
    @get:InputFiles
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val sharedFiles: ConfigurableFileCollection

    @get:OutputDirectory
    abstract val outDir: DirectoryProperty

    @TaskAction
    fun run() {
        val pkgDir = outDir.get().asFile.resolve("com/peartube/app")
        pkgDir.deleteRecursively()
        pkgDir.mkdirs()
        sharedFiles.files.forEach { src ->
            src.copyTo(pkgDir.resolve(src.name), overwrite = true)
        }
    }
}

val sharedAppDir = File(checkout, "android/app/src/main/kotlin/com/peartube/app")
val sharedAppTask = tasks.register<TvSharedAppTask>("syncSharedAppModels") {
    sharedFiles.from(
        sharedAppDir.resolve("Model.kt"),
        sharedAppDir.resolve("LibraryCatalog.kt"),
        sharedAppDir.resolve("LoopbackApi.kt"),
        sharedAppDir.resolve("ExternalStreamingApi.kt"),
        sharedAppDir.resolve("ExternalDiscoveryApi.kt"),
        sharedAppDir.resolve("AudioStreamBalancer.kt"),
        sharedAppDir.resolve("StreamRecovery.kt"),
        sharedAppDir.resolve("SearchRanking.kt"),
        sharedAppDir.resolve("ThumbHash.kt"),
        sharedAppDir.resolve("MusicPlayer.kt"),
        sharedAppDir.resolve("AudioStreamCache.kt"),
        sharedAppDir.resolve("FreshSessionNetwork.kt"),
        sharedAppDir.resolve("GlobalRadioEngine.kt"),
        sharedAppDir.resolve("LikedSongsStore.kt"),
        sharedAppDir.resolve("LocalStreamProxy.kt"),
        sharedAppDir.resolve("SoundFont.kt"),
        sharedAppDir.resolve("SmartAcquire.kt"),
        sharedAppDir.resolve("PlaybackContinuity.kt"),
        sharedAppDir.resolve("ChapterNav.kt"),
        sharedAppDir.resolve("PipPolicy.kt"),
        sharedAppDir.resolve("SafeDirScanner.kt"),
        sharedAppDir.resolve("ExternalSaveStatus.kt"),
    )
    outDir.set(layout.buildDirectory.dir("generated/shared-app/kotlin"))
}

tasks.withType<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>().configureEach {
    dependsOn(sharedAppTask)
}

androidComponents {
    onVariants { variant ->
        if (engine == "js") {
            variant.sources.assets?.addGeneratedSourceDirectory(workletTask, TvWorkletTask::assetsDir)
            variant.sources.jniLibs?.addGeneratedSourceDirectory(workletTask, TvWorkletTask::libsDir)
        } else {
            val native = registerNativeEngine(
                variant = variant.name,
                buildType = variant.buildType,
                local = nativeLocal,
                ndk = androidComponents.sdkComponents.ndkDirectory,
                abi = targetAbi,
                prebuilt = nativePrebuilt,
            )
            variant.sources.jniLibs?.addGeneratedSourceDirectory(native, NativeEngineTask::libsDir)
        }
        val cargo = tasks.register<TvCargoTask>("cargo${variant.name.replaceFirstChar { it.uppercase() }}") {
            crate.set(nativeCrate)
            sources.from(fileTree(nativeCrate.resolve("src")), nativeCrate.resolve("Cargo.toml"), nativeCrate.resolve("Cargo.lock"), checkout.parentFile.resolve("peartube-media/crates").takeIf { it.isDirectory }?.let { fileTree(it) } ?: files())
            profile.set(if (variant.buildType == "release") "release" else "dev")
            abi.set(targetAbi)
            ndk.set(androidComponents.sdkComponents.ndkDirectory)
            libsDir.set(layout.buildDirectory.dir("cargo/${variant.name}"))
        }
        variant.sources.jniLibs?.addGeneratedSourceDirectory(cargo, TvCargoTask::libsDir)
    }
}

// Robolectric downloads its Android SDK jar from Maven Central while tests run, with no retry, and keeps it in
// ~/.m2/repository. CI does not cache ~/.m2, so each fresh runner downloads it again, and an HTTP error from Maven
// Central fails a test class. Gradle resolves the same jar instead: CI caches it with ~/.gradle/caches, and Gradle
// retries transient errors. Robolectric then reads it offline from its directory.
// The versions are Robolectric 4.15.1's jars for @Config(sdk = [29, 34]); change them with the Robolectric version.
// Each needs its own configuration: Gradle would resolve two versions of one module to the newer one.
val robolectricSdk29: Configuration by configurations.creating { isTransitive = false }
val robolectricSdk34: Configuration by configurations.creating { isTransitive = false }

// Robolectric reads one directory and looks for the artifact-version file names that Gradle keeps.
val robolectricSdks by tasks.registering(Sync::class) {
    from(robolectricSdk29, robolectricSdk34)
    into(layout.buildDirectory.dir("robolectric-sdks"))
}

tasks.withType<Test>().configureEach {
    val sdks = files(robolectricSdks)
    inputs.files(sdks).withPropertyName("robolectricSdks").withPathSensitivity(PathSensitivity.RELATIVE)
    jvmArgumentProviders += CommandLineArgumentProvider {
        listOf("-Drobolectric.dependency.dir=${sdks.singleFile}")
    }
}

dependencies {
    robolectricSdk29("org.robolectric:android-all-instrumented:10-robolectric-5803371-i7")
    robolectricSdk34("org.robolectric:android-all-instrumented:14-robolectric-10818077-i7")
    implementation(project(":player-tv"))
    val compose = platform("androidx.compose:compose-bom:2025.08.01")
    implementation(compose)
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.core:core-ktx:1.17.0")
    implementation("androidx.lifecycle:lifecycle-process:2.9.3")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.3")
    implementation("com.google.zxing:core:3.5.3")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.8.1")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
    testImplementation("org.robolectric:robolectric:4.15.1") // keep both robolectricSdk versions in step
    testImplementation("androidx.compose.ui:ui-test-junit4")
}
