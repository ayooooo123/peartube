import Foundation
import LocalAuthentication
import Security

enum VaultKeychainError: LocalizedError {
    case accessControlCreationFailed(String)
    case invalidKeyData
    case randomGenerationFailed(OSStatus)
    case itemNotFound
    case authenticationCancelled
    case keychainStatus(OSStatus, String)

    var errorDescription: String? {
        switch self {
        case .accessControlCreationFailed(let message):
            return "Could not configure Keychain biometric protection: \(message)"
        case .invalidKeyData:
            return "Vault key data is empty or invalid."
        case .randomGenerationFailed(let status):
            return "Could not generate a random vault key (status \(status))."
        case .itemNotFound:
            return "No vault key is stored in the iOS Keychain on this device."
        case .authenticationCancelled:
            return "Biometric or passcode unlock was cancelled."
        case .keychainStatus(let status, let context):
            return "\(context) (Keychain status \(status))."
        }
    }
}

/// Makes the vault of this device around a new Keychain key.
enum VaultEnrollment {
    private struct Refused: LocalizedError {
        let errorDescription: String?
    }

    /// Whether the app's folder `root` holds a vault, also one that an older build left in `trackers/<folder>`: the
    /// Keychain has one key for all of them. A folder that cannot be read counts as one with a vault.
    static func mayHoldVault(in root: URL) -> Bool {
        func isAbsent(_ url: URL) -> Bool {
            var info = stat()
            return lstat(url.path, &info) != 0 && (errno == ENOENT || errno == ENOTDIR)
        }
        let trackers = root.appendingPathComponent("trackers")
        var folders = [root.appendingPathComponent("node")]
        if !isAbsent(trackers) {
            guard let stores = try? FileManager.default.contentsOfDirectory(at: trackers, includingPropertiesForKeys: nil) else { return true }
            folders += stores
        }
        return !folders.allSatisfy { isAbsent($0.appendingPathComponent("vault.enc")) }
    }

    /// `configured` is the engine's answer, nil when it gives none. `saveKey` replaces the key stored before, so it
    /// needs proof that there is no vault. A stored key alone is no sign of one: it outlives a deleted app.
    /// A failed setup can have saved the vault, and then the new key is the one that opens it.
    @MainActor
    static func run<T>(
        configured: () async -> Bool?,
        vaultFileExists: () -> Bool,
        saveKey: () throws -> Void,
        setup: () async throws -> T,
        deleteKey: () -> Void
    ) async throws -> T {
        guard let found = await configured() else {
            throw Refused(errorDescription: "PearTube could not check the vault on this device. Nothing was changed. Try again.")
        }
        if found || vaultFileExists() {
            throw Refused(errorDescription: "This device already has a vault. Nothing was changed.")
        }
        try saveKey()
        do {
            return try await setup()
        } catch {
            if await configured() == false, !vaultFileExists() { deleteKey() }
            throw error
        }
    }
}

/// Hardware-backed iOS Keychain storage for the 32-byte Vault Master Key (stored as 64-byte UTF-8 hex).
/// Protected by `kSecAttrAccessibleWhenUnlockedThisDeviceOnly` and `.biometryCurrentSet | .devicePasscode`.
enum VaultKeychain {
    /// The `-peartube-storage` name of a test launch. Its files lie in their own folder, and its key in its own item.
    static let testStorage = ProcessInfo.processInfo.arguments.drop { $0 != "-peartube-storage" }.dropFirst().first
    static let service = service(storage: testStorage)

    static func service(storage: String?) -> String {
        "com.peartube.vault.vmk.v1" + (storage.map { ".e2e-\($0)" } ?? "")
    }
    private static let account = "vmk"

    /// Human-readable label for the device's available authentication method.
    static var biometryLabel: String {
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error) else {
            return "Passcode"
        }
        switch context.biometryType {
        case .faceID:
            return "Face ID"
        case .touchID:
            return "Touch ID"
        case .opticID:
            return "Optic ID"
        case .none:
            return "Passcode"
        @unknown default:
            return "Biometrics"
        }
    }

    /// Explicitly overwrites and releases sensitive bytes in mutable `Data`.
    static func zeroize(_ data: inout Data) {
        guard !data.isEmpty else { return }
        data.withUnsafeMutableBytes { buf in
            guard let base = buf.baseAddress else { return }
            memset(base, 0, buf.count)
        }
        data.resetBytes(in: 0..<data.count)
        data.removeAll(keepingCapacity: false)
    }

    /// Generates a fresh 32-byte VMK encoded as 64 lowercase ASCII hex bytes (`Data`).
    /// The caller must call `zeroize(&data)` once finished.
    static func generateVmkHexData() throws -> Data {
        var raw = Data(count: 32)
        defer { zeroize(&raw) }
        let status: OSStatus = raw.withUnsafeMutableBytes { buf in
            guard let base = buf.baseAddress else { return errSecParam }
            return SecRandomCopyBytes(kSecRandomDefault, buf.count, base)
        }
        guard status == errSecSuccess else {
            throw VaultKeychainError.randomGenerationFailed(status)
        }
        let hexDigits: [UInt8] = Array("0123456789abcdef".utf8)
        var hex = Data(capacity: 64)
        for byte in raw {
            hex.append(hexDigits[Int(byte >> 4)])
            hex.append(hexDigits[Int(byte & 0x0f)])
        }
        return hex
    }

    /// Checks whether a vault key item exists in the Keychain without prompting the user.
    static func hasStoredKey() -> Bool {
        let context = LAContext()
        context.interactionNotAllowed = true
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnAttributes as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
            kSecUseAuthenticationContext as String: context
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        return status == errSecSuccess || status == errSecInteractionNotAllowed
    }

    /// Saves the vault master key data into the iOS Keychain gated by biometrics or device passcode.
    static func saveKey(_ vmkData: Data) throws {
        guard !vmkData.isEmpty else { throw VaultKeychainError.invalidKeyData }
        deleteKey()

        var cfError: Unmanaged<CFError>?
        guard let accessControl = SecAccessControlCreateWithFlags(
            kCFAllocatorDefault,
            kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
            [.biometryCurrentSet, .or, .devicePasscode],
            &cfError
        ) else {
            let reason = cfError?.takeRetainedValue().localizedDescription ?? "SecAccessControlCreateWithFlags returned nil"
            throw VaultKeychainError.accessControlCreationFailed(reason)
        }

        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrLabel as String: "PearTube Recovery Vault",
            kSecValueData as String: vmkData,
            kSecAttrAccessControl as String: accessControl
        ]
        let status = SecItemAdd(query as CFDictionary, nil)
        guard status == errSecSuccess else {
            throw VaultKeychainError.keychainStatus(status, "Could not save vault key to Keychain")
        }
    }

    /// Prompts for Face ID / Touch ID / device passcode and reads the stored vault master key.
    /// The caller must zeroize the returned `Data` after use.
    static func loadKey(prompt: String) async throws -> Data {
        try await Task.detached(priority: .userInitiated) {
            let context = LAContext()
            context.localizedReason = prompt
            let query: [String: Any] = [
                kSecClass as String: kSecClassGenericPassword,
                kSecAttrService as String: service,
                kSecAttrAccount as String: account,
                kSecReturnData as String: true,
                kSecMatchLimit as String: kSecMatchLimitOne,
                kSecUseAuthenticationContext as String: context
            ]
            var item: CFTypeRef?
            let status = SecItemCopyMatching(query as CFDictionary, &item)
            if status == errSecItemNotFound {
                throw VaultKeychainError.itemNotFound
            }
            if status == errSecUserCanceled || status == errSecAuthFailed {
                throw VaultKeychainError.authenticationCancelled
            }
            guard status == errSecSuccess else {
                throw VaultKeychainError.keychainStatus(status, "Could not read vault key from Keychain")
            }
            guard let data = item as? Data, !data.isEmpty else {
                throw VaultKeychainError.invalidKeyData
            }
            return data
        }.value
    }

    /// Removes the stored vault master key from the iOS Keychain.
    static func deleteKey() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account
        ]
        _ = SecItemDelete(query as CFDictionary)
    }
}
