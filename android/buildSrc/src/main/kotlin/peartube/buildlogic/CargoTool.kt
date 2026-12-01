package peartube.buildlogic

import java.io.File

/**
 * Resolves the `cargo` executable, honoring `PATH` first so wrappers such as mr-boxington (`mbx`)
 * are used when active, and falling back to standard user-level shim and rustup locations when
 * Gradle runs without a login shell `PATH` (for example from an IDE).
 */
fun resolveCargo(): String {
    val pathEnv = System.getenv("PATH").orEmpty()
    for (dir in pathEnv.split(File.pathSeparatorChar)) {
        if (dir.isEmpty()) continue
        val candidate = File(dir, "cargo")
        if (candidate.isFile && candidate.canExecute()) return candidate.path
    }
    val home = File(System.getProperty("user.home"))
    val fallbacks = listOf(
        File(home, "Library/Application Support/mbx/bin/cargo"),
        File(home, ".local/share/mbx/bin/cargo"),
        File(home, ".cargo/bin/cargo"),
    )
    return fallbacks.firstOrNull { it.isFile && it.canExecute() }?.path ?: "cargo"
}
