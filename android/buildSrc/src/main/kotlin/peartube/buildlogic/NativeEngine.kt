package peartube.buildlogic

import groovy.json.JsonSlurper
import org.gradle.api.DefaultTask
import org.gradle.api.GradleException
import org.gradle.api.Project
import org.gradle.api.file.Directory
import org.gradle.api.file.DirectoryProperty
import org.gradle.api.file.RegularFileProperty
import org.gradle.api.provider.Property
import org.gradle.api.provider.Provider
import org.gradle.api.tasks.Input
import org.gradle.api.tasks.InputFile
import org.gradle.api.tasks.Internal
import org.gradle.api.tasks.OutputDirectory
import org.gradle.api.tasks.PathSensitive
import org.gradle.api.tasks.PathSensitivity
import org.gradle.api.tasks.TaskAction
import org.gradle.api.tasks.TaskProvider
import org.gradle.process.ExecOperations
import java.io.File
import javax.inject.Inject

/**
 * The Rust engine's libraries for one app variant: the pinned peartube-native release (or a local
 * checkout), libpeartube_jni.so built from android/jni/peartube_jni.c, and libc++_shared.so.
 * A debug variant links the release's dev-profile asset so it never carries a release-speed engine.
 */
abstract class NativeEngineTask @Inject constructor(private val exec: ExecOperations) : DefaultTask() {
    @get:InputFile
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val script: RegularFileProperty

    @get:InputFile
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val lock: RegularFileProperty

    @get:InputFile
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val jni: RegularFileProperty

    /** A peartube-native checkout to build locally; empty fetches the pinned release. */
    @get:Input
    abstract val local: Property<String>

    /** Optional prebuilt libpeartube_native_ffi.so path for non-default ABIs (e.g. armeabi-v7a). */
    @get:Input
    abstract val prebuilt: Property<String>

    /** Target Android ABI: arm64-v8a (default) or armeabi-v7a. */
    @get:Input
    abstract val abi: Property<String>

    /** The native.lock asset key this variant links. */
    @get:Input
    abstract val asset: Property<String>

    /** The asset's published file name, renamed to libpeartube_native_ffi.so for the app. */
    @get:Input
    abstract val library: Property<String>

    /** Release tag recorded in native.lock (for diagnostics when a pinned asset is missing). */
    @get:Input
    abstract val lockRelease: Property<String>

    @get:Input
    abstract val header: Property<String>

    @get:Internal
    abstract val repo: DirectoryProperty

    @get:Internal
    abstract val ndk: DirectoryProperty

    @get:OutputDirectory
    abstract val libsDir: DirectoryProperty

    @get:OutputDirectory
    abstract val fetchDir: DirectoryProperty

    @TaskAction
    fun run() {
        val targetAbi = abi.get()
        val localPath = local.get()
        val prebuiltPath = prebuilt.get()
        val libraryFile = library.get()
        if (localPath.isEmpty() && prebuiltPath.isEmpty() && libraryFile.isEmpty()) {
            throw GradleException(
                missingPinnedAssetMessage(
                    NativeAssetSpec(
                        abi = targetAbi,
                        assetKey = asset.get(),
                        libraryFile = null,
                        headerFile = header.get(),
                        release = lockRelease.get(),
                    ),
                ),
            )
        }
        // A pinned engine must match this checkout's engine contract; a local checkout is the developer's call.
        if (localPath.isEmpty() && prebuiltPath.isEmpty()) {
            exec.exec {
                it.workingDir = repo.get().asFile
                it.commandLine("python3", script.get().asFile.path, "check", "--strict")
            }
        }
        val fetched = fetchDir.get().asFile.apply { deleteRecursively(); mkdirs() }
        val out = libsDir.get().asFile.resolve(targetAbi).apply { deleteRecursively(); mkdirs() }
        exec.exec {
            it.workingDir = repo.get().asFile
            it.commandLine(
                buildList {
                    add("python3"); add(script.get().asFile.path); add("fetch")
                    if (localPath.isNotEmpty()) { add("--local"); add(localPath) }
                    if (prebuiltPath.isEmpty()) { add(asset.get()) }
                    add("header"); add(fetched.path)
                },
            )
            // ffi/build.sh reads the NDK from this; the module's is the one Gradle resolved.
            it.environment("ANDROID_NDK_HOME", ndk.get().asFile.path)
        }
        val prefix = requireNotNull(ndk.get().asFile.resolve("toolchains/llvm/prebuilt").listFiles()) {
            "NDK prebuilt toolchain directory not found"
        }.single()
        val bin = prefix.resolve("bin")
        val toolchain = nativeToolchainForAbi(targetAbi)
        val clang = bin.resolve(toolchain.clangName).path
        if (!fetched.resolve(header.get()).isFile) {
            throw GradleException("sync-native.py did not fetch ${header.get()}")
        }
        // The release's names become the ones the linker and System.loadLibrary() use.
        val link = fetched.resolve("link").apply { mkdirs() }
        val sourceLib = if (prebuiltPath.isNotEmpty()) File(prebuiltPath) else fetched.resolve(libraryFile)
        if (!sourceLib.isFile) {
            throw GradleException("Native engine library not found: ${sourceLib.path}")
        }
        sourceLib.copyTo(link.resolve("libpeartube_native_ffi.so"), overwrite = true)
        prefix.resolve("sysroot/usr/lib/${toolchain.sysrootArch}/libc++_shared.so")
            .copyTo(out.resolve("libc++_shared.so"), overwrite = true)
        exec.exec {
            it.commandLine(
                clang, "-shared", "-fPIC", "-O2", "-Wall", "-Werror",
                "-o", out.resolve("libpeartube_jni.so").path, jni.get().asFile.path,
                "-I${fetched.path}", "-L${link.path}", "-lpeartube_native_ffi",
                "-Wl,-rpath-link,${link.path}", "-Wl,-z,max-page-size=16384",
            )
        }
        link.resolve("libpeartube_native_ffi.so").copyTo(out.resolve("libpeartube_native_ffi.so"), overwrite = true)
    }
}

internal data class NativeAssetSpec(
    val abi: String,
    val assetKey: String,
    val libraryFile: String?,
    val headerFile: String,
    val release: String,
)

internal data class NativeToolchain(
    val clangName: String,
    val sysrootArch: String,
)

internal fun nativeAssetKey(abi: String, buildType: String?): String = when (abi) {
    "arm64-v8a" -> if (buildType == "debug") "android-arm64-dev" else "android-arm64"
    "armeabi-v7a" -> "android-armv7"
    else -> throw GradleException(
        "Unsupported Android ABI for Rust native engine: '$abi' (expected arm64-v8a or armeabi-v7a)",
    )
}

internal fun nativeToolchainForAbi(abi: String): NativeToolchain = when (abi) {
    "armeabi-v7a" -> NativeToolchain("armv7a-linux-androideabi29-clang", "arm-linux-androideabi")
    "arm64-v8a" -> NativeToolchain("aarch64-linux-android29-clang", "aarch64-linux-android")
    else -> throw GradleException(
        "Unsupported Android ABI for Rust native engine: '$abi' (expected arm64-v8a or armeabi-v7a)",
    )
}

internal fun defaultAssetFile(assetKey: String): String = "peartube_native_ffi-$assetKey.so"

internal fun resolveNativeAssetSpec(
    lock: Map<*, *>,
    abi: String,
    buildType: String?,
    local: String?,
    prebuilt: String?,
): NativeAssetSpec {
    val assets = lock["assets"] as? Map<*, *>
        ?: throw GradleException("native.lock has no 'assets' map")
    val release = (lock["release"] as? String).orEmpty().ifEmpty { "unpinned" }
    val assetKey = nativeAssetKey(abi, buildType)
    val headerFile = (assets["header"] as? Map<*, *>)?.get("file") as? String
        ?: throw GradleException("native.lock has no asset 'header'")
    val lockedFile = (assets[assetKey] as? Map<*, *>)?.get("file") as? String
    val libraryFile = when {
        !prebuilt.isNullOrBlank() -> lockedFile ?: ""
        !local.isNullOrBlank() -> lockedFile ?: defaultAssetFile(assetKey)
        else -> lockedFile
    }
    return NativeAssetSpec(
        abi = abi,
        assetKey = assetKey,
        libraryFile = libraryFile,
        headerFile = headerFile,
        release = release,
    )
}

internal fun missingPinnedAssetMessage(spec: NativeAssetSpec): String =
    "native.lock (release ${spec.release}) has no asset '${spec.assetKey}' for ABI '${spec.abi}'. " +
        "Pin a peartube-native release that publishes '${spec.assetKey}' (`python3 sync-native.py pin <tag>`), " +
        "or pass -Ppeartube.nativePrebuilt=<path> (--native-prebuilt) or -Ppeartube.nativeLocal=<checkout> (--native-local)."

/**
 * Registers the Rust engine's task for one variant:
 * - `arm64-v8a`: debug builds link `android-arm64-dev` (dev cargo profile), release builds `android-arm64`.
 * - `armeabi-v7a`: links `android-armv7` from `native.lock` (or `--native-prebuilt` / `--native-local`).
 * The module wires the returned task's [NativeEngineTask.libsDir] into its jniLibs sources.
 */
fun Project.registerNativeEngine(
    variant: String,
    buildType: String?,
    local: String?,
    ndk: Provider<Directory>,
    abi: String = "arm64-v8a",
    prebuilt: String? = null,
): TaskProvider<NativeEngineTask> {
    val checkout = rootDir.parentFile
    val lockFile = File(checkout, "native.lock")
    val lock = JsonSlurper().parseText(lockFile.readText()) as Map<*, *>
    val spec = resolveNativeAssetSpec(lock, abi, buildType, local, prebuilt)
    return tasks.register("native${variant.replaceFirstChar { it.uppercase() }}", NativeEngineTask::class.java) {
        it.script.set(File(checkout, "sync-native.py"))
        it.lock.set(lockFile)
        it.jni.set(File(checkout, "android/jni/peartube_jni.c"))
        it.local.set(local ?: "")
        it.prebuilt.set(prebuilt ?: "")
        it.abi.set(spec.abi)
        it.asset.set(spec.assetKey)
        it.library.set(spec.libraryFile ?: "")
        it.lockRelease.set(spec.release)
        it.header.set(spec.headerFile)
        it.repo.set(checkout)
        it.ndk.set(ndk)
        it.libsDir.set(layout.buildDirectory.dir("native/$variant"))
        it.fetchDir.set(layout.buildDirectory.dir("native-fetch/$variant"))
        // Runs every build: the contract check reads the app's sources, and a local checkout changes
        // without its path changing. Pinned files come from the download cache, so this costs seconds.
        it.outputs.upToDateWhen { false }
    }
}
