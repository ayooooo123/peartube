import SwiftUI
import UniformTypeIdentifiers
import UIKit

private enum PTSettingsWorkspace: Int, CaseIterable {
    case streaming = 0
    case account = 1
    case network = 2
    case media = 3

    var label: String {
        switch self {
        case .streaming: return "Streaming"
        case .account: return "Account"
        case .network: return "Network"
        case .media: return "Media"
        }
    }
}

@MainActor
struct SettingsScreen: View {
    @ObservedObject var model: AppModel
    @ObservedObject private var navbarLab = PTNavbarLabState.shared
    @Environment(\.dismiss) private var dismiss

    @State private var workspace: PTSettingsWorkspace = .streaming
    @State private var tracker: String
    @State private var sources: String
    @State private var relay: String
    @State private var bootstrap: String
    @State private var lan: Bool
    @State private var privateRouting: Bool
    @State private var cacheMaxGb: Int
    @State private var slskUser: String
    @State private var slskPassword = ""
    @State private var slskShare: Bool
    @State private var importer = false
    @State private var scanner = false
    @State private var showAddDeviceSheet = false
    @State private var showLinkDeviceSheet = false
    @State private var showChannelKeys = false
    @State private var showSoulseek = false
    @State private var showAdvancedNetwork = false
    @State private var renameDeviceKey: String?
    @State private var renameDeviceDraft = ""
    @State private var link = ""
    @State private var share: String?

    init(model: AppModel) {
        self.model = model
        _tracker = State(initialValue: model.settings.tracker)
        _sources = State(initialValue: model.settings.sources.map(\.key).joined(separator: "\n"))
        _relay = State(initialValue: model.settings.relayThrough.joined(separator: "\n"))
        _bootstrap = State(initialValue: model.settings.bootstrap.joined(separator: "\n"))
        _lan = State(initialValue: model.settings.lanDiscovery)
        _privateRouting = State(initialValue: model.settings.privateRouting)
        _cacheMaxGb = State(initialValue: model.settings.cacheMaxGb)
        _slskUser = State(initialValue: model.soulseekSettings.user)
        _slskShare = State(initialValue: model.soulseekSettings.share)
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                // Sole bright Pearl workspace rail at top
                PTGlidingSegmentedRail(
                    labels: PTSettingsWorkspace.allCases.map(\.label),
                    selectedIndex: workspace.rawValue,
                    height: 42,
                    subtle: false,
                    onSelect: { idx in
                        if let next = PTSettingsWorkspace(rawValue: idx) {
                            workspace = next
                        }
                    }
                )
                .padding(.horizontal, 20)
                .padding(.top, 8)
                .padding(.bottom, 14)

                ScrollView {
                    VStack(alignment: .leading, spacing: 26) {
                        if let error = model.error {
                            HStack(spacing: 10) {
                                Text(error)
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(PTColor.bad)
                                    .accessibilityIdentifier("settings.error")
                                Spacer()
                                Button("Dismiss") { model.error = nil }
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(PTColor.ink)
                            }
                            .padding(12)
                            .background(PTColor.bad.opacity(0.14), in: RoundedRectangle(cornerRadius: PTRadius.control))
                        }

                        switch workspace {
                        case .streaming:
                            ExternalProvidersSettingsSection(model: model, privateRoutingDraft: privateRouting)
                        case .account:
                            accountWorkspace
                        case .network:
                            networkWorkspace
                        case .media:
                            mediaWorkspace
                        }

                        // Compact 1-line active channel plate (also preserves settings.tracker contract)
                        Button {
                            showChannelKeys = true
                        } label: {
                            HStack(spacing: 10) {
                                Circle()
                                    .fill(tracker.isEmpty ? PTColor.line : PTColor.ok)
                                    .frame(width: 6, height: 6)
                                Text("CHANNEL")
                                    .font(.system(size: 10, weight: .bold, design: .monospaced))
                                    .tracking(0.8)
                                    .foregroundStyle(PTColor.dim)
                                Text(tracker.isEmpty ? "Local personal channel" : String(tracker.prefix(20)))
                                    .font(.system(size: 11.5, design: .monospaced))
                                    .foregroundStyle(PTColor.ink)
                                    .lineLimit(1)
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(PTColor.dim)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 11)
                            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(PTColor.line.opacity(0.55), lineWidth: 0.75))
                        }
                        .buttonStyle(PTTactileButtonStyle())
                        .accessibilityIdentifier("settings.tracker")
                        .accessibilityValue(tracker)
                    }
                    .padding(.horizontal, 20)
                    .padding(.top, 4)
                    .padding(.bottom, 28)
                }
            }
            .background(PTColor.bg)
            .safeAreaInset(edge: .bottom) {
                VStack(spacing: 0) {
                    Divider().overlay(PTColor.line.opacity(0.45))
                    Button {
                        Task { await saveNodeSettings() }
                    } label: {
                        HStack(spacing: 8) {
                            if model.busy {
                                ProgressView().controlSize(.mini).tint(PTColor.pearlInk)
                            } else {
                                Image(systemName: "checkmark")
                                    .font(.system(size: 13.5, weight: .bold))
                            }
                            Text("Save & Connect")
                                .font(.system(size: 15, weight: .bold))
                        }
                        .foregroundStyle(PTColor.pearlInk)
                        .frame(maxWidth: .infinity)
                        .frame(height: 46)
                        .background(PTColor.pearl, in: Capsule())
                    }
                    .buttonStyle(PTTactileButtonStyle())
                    .disabled(model.busy)
                    .accessibilityIdentifier("settings.save")
                    .padding(.horizontal, 20)
                    .padding(.vertical, 10)
                    .background(PTColor.bg.opacity(0.95))
                }
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .accessibilityIdentifier("settings.close")
                }
            }
            .task {
                model.soulseekSettingsMessage = nil
                model.soulseekSettingsError = nil
                model.externalConfigMessage = nil
                model.externalConfigError = nil
                model.vaultError = nil
                await model.refreshVaultStatus()
                await model.refreshAccountSyncStatus()
                await model.refreshPairStatus()
                await model.loadSoulseekSettings()
                await model.loadExternalConfig()
                slskUser = model.soulseekSettings.user
                slskShare = model.soulseekSettings.share
                syncFields()
            }
        }
        .fileImporter(isPresented: $importer, allowedContentTypes: [UTType(filenameExtension: "sf2") ?? .data], allowsMultipleSelection: false) { result in
            switch result {
            case .success(let urls):
                if let url = urls.first { Task { await model.importSoundfont(url) } }
            case .failure(let error):
                model.error = error.localizedDescription
            }
        }
        .sheet(isPresented: $showAddDeviceSheet) { AddDeviceSheet(model: model) }
        .sheet(isPresented: $showLinkDeviceSheet) { LinkDeviceSheet(model: model) }
        .sheet(isPresented: $showChannelKeys) { channelKeysSheet }
        .sheet(isPresented: $showSoulseek) { soulseekSheet }
        .sheet(isPresented: $showAdvancedNetwork) { advancedNetworkSheet }
        .alert("Rename Device", isPresented: Binding(get: { renameDeviceKey != nil }, set: { if !$0 { renameDeviceKey = nil } })) {
            TextField("Device name", text: $renameDeviceDraft)
            Button("Save") {
                if let key = renameDeviceKey {
                    let next = renameDeviceDraft
                    renameDeviceKey = nil
                    Task { await model.renameLinkedWriter(key, name: next) }
                }
            }
            Button("Cancel", role: .cancel) { renameDeviceKey = nil }
        } message: {
            Text("Saved privately to your synced account.")
        }
        .onChange(of: model.pendingLocalMigration?.id) { _, id in
            if id != nil { dismiss() }
        }
    }

    // MARK: - Account Workspace

    private var accountWorkspace: some View {
        VStack(alignment: .leading, spacing: 26) {
            // 01 · VAULT SECURITY PLATE (Mullvad-style top LED rail)
            let vaultAccent: Color = !model.vault.configured ? PTColor.line : (model.vault.locked ? PTColor.warn : PTColor.ok)
            let vaultTitle = !model.vault.configured ? "Vault Off" : (model.vault.locked ? "Vault Locked" : "Vault Armed")
            let vaultSub = !model.vault.configured
                ? "Keys not protected by hardware lock"
                : (model.vault.locked ? "Secret keys wiped · Background playback continues" : "iOS Keychain · Hardware-backed")

            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 12) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 11, style: .continuous)
                            .fill(vaultAccent.opacity(0.16))
                        Image(systemName: model.vault.configured && !model.vault.locked ? "checkmark.shield.fill" : "lock.fill")
                            .font(.system(size: 18, weight: .semibold))
                            .foregroundStyle(!model.vault.configured ? PTColor.dim : vaultAccent)
                    }
                    .frame(width: 40, height: 40)

                    VStack(alignment: .leading, spacing: 2) {
                        Text(vaultTitle)
                            .font(.system(size: 17, weight: .bold))
                            .foregroundStyle(PTColor.ink)
                        Text(vaultSub)
                            .font(.system(size: 11.5))
                            .foregroundStyle(!model.vault.configured ? PTColor.dim : vaultAccent)
                    }
                    Spacer(minLength: 0)
                }

                if let vaultError = model.vaultError {
                    Text(vaultError)
                        .font(.caption)
                        .foregroundStyle(PTColor.bad)
                        .accessibilityIdentifier("settings.vault.error")
                }

                if !model.vault.configured {
                    Button {
                        Task { await model.enableBiometricVault(); syncFields() }
                    } label: {
                        HStack(spacing: 6) {
                            if model.vaultBusy { ProgressView().controlSize(.mini).tint(PTColor.pearlInk) }
                            Image(systemName: "lock.fill")
                            Text("Protect with \(VaultKeychain.biometryLabel) / Passcode")
                        }
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(PTColor.pearlInk)
                        .frame(maxWidth: .infinity)
                        .frame(height: 44)
                        .background(PTColor.pearl, in: Capsule())
                    }
                    .buttonStyle(PTTactileButtonStyle())
                    .disabled(model.vaultBusy || model.busy)
                    .accessibilityIdentifier("settings.vault.enable")
                } else if model.vault.locked {
                    Button {
                        Task { await model.unlockVaultWithBiometrics() }
                    } label: {
                        Label("Unlock Vault", systemImage: "lock.open.fill")
                            .font(.system(size: 14, weight: .bold))
                            .foregroundStyle(PTColor.pearlInk)
                            .frame(maxWidth: .infinity)
                            .frame(height: 44)
                            .background(PTColor.pearl, in: Capsule())
                    }
                    .buttonStyle(PTTactileButtonStyle())
                    .disabled(model.vaultBusy || model.busy)
                    .accessibilityIdentifier("settings.vault.unlock")
                } else {
                    Button {
                        Task { await model.lockVaultNow() }
                    } label: {
                        Label("Lock Vault Now", systemImage: "lock.fill")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(PTColor.ink)
                            .frame(maxWidth: .infinity)
                            .frame(height: 42)
                            .background(PTColor.raised, in: Capsule())
                    }
                    .buttonStyle(PTTactileButtonStyle())
                    .disabled(model.vaultBusy || model.busy)
                    .accessibilityIdentifier("settings.vault.lock")
                }
            }
            .padding(16)
            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous))
            .overlay(alignment: .top) {
                Rectangle().fill(vaultAccent).frame(height: 2.5)
            }
            .clipShape(RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous).strokeBorder(PTColor.line.opacity(0.6), lineWidth: 0.75))

            // 02 · LINKED DEVICES (Tailscale-style Hairline Mesh Roster)
            VStack(alignment: .leading, spacing: 12) {
                let syncText: String = {
                    if model.vault.configured && model.vault.locked { return "LOCKED" }
                    if model.accountSyncStatus.open { return "\(model.accountSyncStatus.recordCount) ITEMS" }
                    return "LOCAL"
                }()
                PTEngravedSectionHeader(
                    index: "02",
                    title: "Linked Devices",
                    statusText: syncText,
                    statusColor: model.accountSyncStatus.open && !model.vault.locked ? PTColor.ok : PTColor.dim
                )
                .accessibilityIdentifier("settings.account.syncStatus")

                let linkedWriters = model.identity.objects("writers")
                let localWriter = model.status.string("writer")
                let ownerCount = linkedWriters.filter {
                    let r = $0.string("role")
                    return r.isEmpty || r == "owner"
                }.count
                let hasAccountAdmin = model.identity.string("role").lowercased() == "owner"
                    || (model.vault.configured && !model.vault.locked)

                if !linkedWriters.isEmpty {
                    VStack(spacing: 0) {
                        ForEach(Array(linkedWriters.enumerated()), id: \.element.selfKey) { idx, w in
                            if idx > 0 { Divider().overlay(PTColor.line.opacity(0.45)) }
                            let key = w.string("key")
                            let rawAlias = w.string("alias")
                            let customAlias = rawAlias.lowercased() == "primary" ? "" : rawAlias
                            let role = w.string("role").isEmpty ? "owner" : w.string("role")
                            let isSelf = w.flag("self") || (!localWriter.isEmpty && key == localWriter)
                            let canRevoke = !isSelf && (role != "owner" || ownerCount > 1 || hasAccountAdmin)
                            HStack(spacing: 10) {
                                Circle()
                                    .fill(isSelf ? PTColor.ok : PTColor.brandHover)
                                    .frame(width: 6, height: 6)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(customAlias.isEmpty ? (isSelf ? "This device" : "Device \(key.prefix(8))") : customAlias)
                                        .font(.system(size: 14, weight: .semibold))
                                        .foregroundStyle(PTColor.ink)
                                    Text("\(isSelf ? "THIS DEVICE · " : "")\(role.uppercased()) · \(key.prefix(8).uppercased())")
                                        .font(.system(size: 10.5, design: .monospaced))
                                        .foregroundStyle(PTColor.dim)
                                }
                                Spacer()
                                Button("Rename") {
                                    renameDeviceKey = key
                                    renameDeviceDraft = customAlias
                                }
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(PTColor.dim)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(PTColor.surface, in: Capsule())
                                .accessibilityIdentifier("settings.device.rename.\(key)")
                                if canRevoke {
                                    Button("Revoke") {
                                        Task { await model.revokeLinkedWriter(key) }
                                    }
                                    .font(.system(size: 11.5, weight: .semibold))
                                    .foregroundStyle(PTColor.bad)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .background(PTColor.bad.opacity(0.14), in: Capsule())
                                    .accessibilityIdentifier("settings.device.revoke.\(key)")
                                }
                            }
                            .padding(.vertical, 10)
                        }
                    }
                }

                HStack(spacing: 10) {
                    Button {
                        model.pairError = nil
                        showAddDeviceSheet = true
                    } label: {
                        Label("Link Device", systemImage: "qrcode")
                            .font(.system(size: 13.5, weight: .bold))
                            .foregroundStyle(PTColor.pearlInk)
                            .frame(maxWidth: .infinity)
                            .frame(height: 44)
                            .background(PTColor.pearl, in: Capsule())
                    }
                    .buttonStyle(PTTactileButtonStyle())
                    .disabled(model.busy)
                    .accessibilityIdentifier("settings.account.addDevice")

                    Button {
                        model.pairError = nil
                        model.linkDeviceInitialCode = ""
                        showLinkDeviceSheet = true
                    } label: {
                        Label("Join Device", systemImage: "link.badge.plus")
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(PTColor.ink)
                            .frame(maxWidth: .infinity)
                            .frame(height: 44)
                            .background(PTColor.surface, in: Capsule())
                            .overlay(Capsule().strokeBorder(PTColor.line.opacity(0.6), lineWidth: 0.75))
                    }
                    .buttonStyle(PTTactileButtonStyle())
                    .disabled(model.busy)
                    .accessibilityIdentifier("settings.account.linkDevice")
                }
            }

            // 03 · CHANNELS & MUSIC NETWORK (Unified Hairline Plate)
            VStack(alignment: .leading, spacing: 12) {
                PTEngravedSectionHeader(
                    index: "03",
                    title: "Channels & Music",
                    statusText: model.sources.isEmpty ? nil : "\(model.sources.count) FOLLOWED",
                    statusColor: PTColor.ok
                )

                VStack(spacing: 0) {
                    let nearbyCount = model.discovered.count
                    groupedTrayRow(
                        title: "Channel Keys & Open Link",
                        subtitle: nearbyCount > 0
                            ? "\(nearbyCount) nearby on LAN · \(model.sources.count) followed"
                            : (model.sources.isEmpty ? "Primary channel, followed links, or QR scan" : "\(model.sources.count) followed · Scan or paste peartube://"),
                        dot: (!model.sources.isEmpty || nearbyCount > 0 || !tracker.isEmpty) ? PTColor.ok : PTColor.line
                    ) { showChannelKeys = true }

                    Divider().overlay(PTColor.line.opacity(0.5)).padding(.horizontal, 16)

                    let slskOn = !model.soulseekSettings.user.isEmpty
                    groupedTrayRow(
                        title: "Soulseek Music Network",
                        subtitle: slskOn ? "Signed in as \(model.soulseekSettings.user)" : "Offline · Tap to configure",
                        dot: slskOn ? PTColor.ok : PTColor.line
                    ) { showSoulseek = true }
                }
                .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous).strokeBorder(PTColor.line.opacity(0.6), lineWidth: 0.75))

                if let err = model.soulseekSettingsError {
                    Text(err).font(.caption).foregroundStyle(PTColor.bad)
                }
                if let msg = model.soulseekSettingsMessage {
                    Text(msg).font(.caption).foregroundStyle(PTColor.ok)
                }
            }
        }
    }

    // MARK: - Network Workspace

    private var networkWorkspace: some View {
        VStack(alignment: .leading, spacing: 26) {
            // 01 · MULLVAD-STYLE LAN / 2-HOP ROCKERS
            VStack(alignment: .leading, spacing: 12) {
                PTEngravedSectionHeader(
                    index: "01",
                    title: "Routing & Privacy",
                    statusText: privateRouting ? "2-HOP ARMED" : "DIRECT DHT",
                    statusColor: privateRouting ? PTColor.warn : PTColor.ok
                )

                HStack(spacing: 10) {
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        lan.toggle()
                    } label: {
                        VStack(alignment: .leading) {
                            HStack {
                                Text("LAN mDNS")
                                    .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                                    .foregroundStyle(PTColor.dim)
                                Spacer()
                                Circle().fill(lan ? PTColor.ok : PTColor.line).frame(width: 7, height: 7)
                            }
                            Spacer()
                            Text(lan ? "ON" : "OFF")
                                .font(.system(size: 20, weight: .bold))
                                .foregroundStyle(lan ? PTColor.ok : PTColor.ink)
                            Text("\(Int(model.status.number("lanPeers"))) local peers")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(PTColor.dim)
                                .monospacedDigit()
                        }
                        .padding(14)
                        .frame(maxWidth: .infinity, minHeight: 112, alignment: .leading)
                        .background(lan ? PTColor.raised : PTColor.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 18, style: .continuous)
                                .strokeBorder(lan ? PTColor.ok.opacity(0.45) : PTColor.line.opacity(0.6), lineWidth: 0.75)
                        )
                    }
                    .buttonStyle(PTTactileButtonStyle())
                    .accessibilityIdentifier("settings.lan")

                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        privateRouting.toggle()
                    } label: {
                        VStack(alignment: .leading) {
                            HStack {
                                Text("2-HOP DHT")
                                    .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                                    .foregroundStyle(PTColor.dim)
                                Spacer()
                                Circle().fill(privateRouting ? PTColor.warn : PTColor.line).frame(width: 7, height: 7)
                            }
                            Spacer()
                            Text(privateRouting ? "ARMED" : "DIRECT")
                                .font(.system(size: 20, weight: .bold))
                                .foregroundStyle(privateRouting ? PTColor.warn : PTColor.ink)
                            Text(privateRouting ? "●─G1─G2─●" : "Public swarm")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(privateRouting ? PTColor.warn : PTColor.dim)
                        }
                        .padding(14)
                        .frame(maxWidth: .infinity, minHeight: 112, alignment: .leading)
                        .background(privateRouting ? PTColor.raised : PTColor.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 18, style: .continuous)
                                .strokeBorder(privateRouting ? PTColor.warn.opacity(0.55) : PTColor.line.opacity(0.6), lineWidth: 0.75)
                        )
                    }
                    .buttonStyle(PTTactileButtonStyle())
                    .accessibilityIdentifier("settings.private")
                }

                if privateRouting {
                    Text("2-HOP INTERLOCK ACTIVE · Clearnet BitTorrent DHT and public magnet publishing paused. Tap Save & Connect to apply.")
                        .font(.system(size: 11.5))
                        .foregroundStyle(PTColor.warn)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 9)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(PTColor.warn.opacity(0.12), in: RoundedRectangle(cornerRadius: PTRadius.control))
                }
            }

            // 02 · RELAYS & NODE SERVICES (Unified Hairline Plate)
            VStack(alignment: .leading, spacing: 12) {
                PTEngravedSectionHeader(index: "02", title: "Relays & Services")

                VStack(spacing: 0) {
                    groupedTrayRow(
                        title: "Blind Relays & Bootstrap",
                        subtitle: (!relay.isEmpty || !bootstrap.isEmpty) ? "Custom endpoints configured" : "Public Holepunch DHT",
                        dot: (!relay.isEmpty || !bootstrap.isEmpty) ? PTColor.brandHover : PTColor.line
                    ) { showAdvancedNetwork = true }

                    Divider().overlay(PTColor.line.opacity(0.5)).padding(.horizontal, 16)

                    NavigationLink {
                        RelaySettingsScreen(model: model)
                    } label: {
                        HStack(spacing: 12) {
                            Circle().fill(PTColor.brandHover).frame(width: 7, height: 7)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Full Relay Mode")
                                    .font(.system(size: 14.5, weight: .semibold))
                                    .foregroundStyle(PTColor.ink)
                                Text("Global search, channel replication, feeds, metadata mesh")
                                    .font(.system(size: 12))
                                    .foregroundStyle(PTColor.dim)
                                    .lineLimit(1)
                            }
                            Spacer()
                            Image(systemName: "chevron.right")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(PTColor.dim)
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 14)
                    }
                    .accessibilityIdentifier("settings.relayMode")
                }
                .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous).strokeBorder(PTColor.line.opacity(0.6), lineWidth: 0.75))
            }
        }
    }

    // MARK: - Media Workspace

    private var mediaWorkspace: some View {
        VStack(alignment: .leading, spacing: 26) {
            // 01 · BOTTOM BAR LAB (Live 3-style switcher persisted via UserDefaults)
            VStack(alignment: .leading, spacing: 12) {
                let styles = PTNavbarStyle.allCases
                PTEngravedSectionHeader(
                    index: "01",
                    title: "Bottom Bar Lab",
                    statusText: navbarLab.style.shortLabel,
                    statusColor: PTColor.brandHover
                )
                PTGlidingSegmentedRail(
                    labels: styles.map(\.shortLabel),
                    selectedIndex: styles.firstIndex(of: navbarLab.style) ?? 0,
                    height: 42,
                    subtle: true,
                    onSelect: { idx in
                        if styles.indices.contains(idx) {
                            navbarLab.style = styles[idx]
                        }
                    }
                )
                Text(navbarLab.style.summary)
                    .font(.system(size: 12.5))
                    .foregroundStyle(PTColor.dim)
                if navbarLab.style == .kineticPendulum {
                    PTHardwareToggleLine(
                        title: "Anchor Pendulum on right thumb",
                        isOn: $navbarLab.pendulumOnRight
                    )
                }
            }

            // 02 · TEENAGE ENGINEERING 24-SEGMENT STORAGE RULER
            VStack(alignment: .leading, spacing: 12) {
                let choices = [5, 10, 25, 50, 100, 0]
                let choiceLabels = ["5G", "10G", "25G", "50G", "100G", "∞"]
                let cached = model.status.number("cachedBytes")
                let frac = cacheMaxGb > 0 ? min(max(cached / (Double(cacheMaxGb) * 1_000_000_000.0), 0), 1) : 0

                PTEngravedSectionHeader(
                    index: "02",
                    title: "Storage & Cache",
                    statusText: cacheMaxGb == 0 ? "UNLIMITED" : "\(cacheMaxGb) GB CAP",
                    statusColor: PTColor.pearl
                )

                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(cached > 0 ? bytes(cached) : "0 B")
                        .font(.system(size: 34, weight: .bold))
                        .foregroundStyle(PTColor.ink)
                        .monospacedDigit()
                    Text(cacheMaxGb == 0 ? "OF UNLIMITED" : "OF \(cacheMaxGb) GB")
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundStyle(PTColor.dim)
                }

                PTDiscreteLedBar(fraction: frac, segments: 24, activeColor: PTColor.brandHover, warnColor: PTColor.warn, barHeight: 8)

                PTGlidingSegmentedRail(
                    labels: choiceLabels,
                    selectedIndex: choices.firstIndex(of: cacheMaxGb) ?? 1,
                    subtle: true,
                    onSelect: { idx in
                        if choices.indices.contains(idx) {
                            cacheMaxGb = choices[idx]
                        }
                    }
                )
                .accessibilityIdentifier("settings.cacheMaxGb")

                HStack(spacing: 10) {
                    Button {
                        Task { await model.clearCache() }
                    } label: {
                        Text("Clear Cache")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(PTColor.bad)
                            .frame(maxWidth: .infinity)
                            .frame(height: 40)
                            .background(PTColor.bad.opacity(0.12), in: Capsule())
                    }
                    .buttonStyle(PTTactileButtonStyle())
                    .accessibilityIdentifier("settings.cache.clear")

                    Button {
                        model.clearHistory()
                    } label: {
                        Text("Clear History")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(PTColor.ink)
                            .frame(maxWidth: .infinity)
                            .frame(height: 40)
                            .background(PTColor.surface, in: Capsule())
                    }
                    .buttonStyle(PTTactileButtonStyle())
                    .accessibilityIdentifier("settings.history.clear")
                }
            }

            // 03 · PLAYBACK & MIDI SOUNDFONT CARTRIDGE
            VStack(alignment: .leading, spacing: 12) {
                PTEngravedSectionHeader(
                    index: "03",
                    title: "Playback & MIDI",
                    statusText: model.soundfontPresent ? "SF2 LOADED" : "DEFAULT SYNTH",
                    statusColor: model.soundfontPresent ? PTColor.ok : PTColor.dim
                )

                HStack(spacing: 12) {
                    PTProviderMonogramBadge(code: "SF2", tint: model.soundfontPresent ? PTColor.ok : PTColor.dim)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("SoundFont 2 Bank")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(PTColor.ink)
                        Text("Up to 256 MiB · Saved locally")
                            .font(.system(size: 11.5))
                            .foregroundStyle(PTColor.dim)
                    }
                    Spacer()
                    Button(model.soundfontBusy ? "…" : "Load") { importer = true }
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(PTColor.pearlInk)
                        .padding(.horizontal, 13)
                        .padding(.vertical, 7)
                        .background(PTColor.pearl, in: Capsule())
                        .disabled(model.soundfontBusy)
                        .accessibilityIdentifier("settings.soundfont.import")

                    if model.soundfontPresent {
                        Button("Eject") { model.removeSoundfont() }
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(PTColor.bad)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                            .background(PTColor.raised, in: Capsule())
                            .accessibilityIdentifier("settings.soundfont.remove")
                    }
                }
                .padding(14)
                .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous).strokeBorder(PTColor.line.opacity(0.6), lineWidth: 0.75))
            }
        }
    }

    // MARK: - Secondary Dynamic Sheets

    private var channelKeysSheet: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    PTEngravedSectionHeader(index: "OPEN LINK", title: "Paste or Scan")
                    TextField("peartube://… or 64-hex key", text: $link)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(12)
                        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: 12))
                        .accessibilityIdentifier("settings.uri")
                    HStack(spacing: 10) {
                        Button("Open Link") {
                            Task { await model.openURI(link); syncFields() }
                        }
                        .buttonStyle(PTPrimaryButtonStyle(compact: true))
                        .disabled(link.isEmpty || model.busy)
                        .accessibilityIdentifier("settings.openURI")

                        Button {
                            scanner = true
                        } label: {
                            Label("Scan QR", systemImage: "qrcode.viewfinder")
                        }
                        .buttonStyle(PTQuietButtonStyle(compact: true))
                        .accessibilityIdentifier("settings.scan")
                    }

                    if !model.discovered.isEmpty {
                        discoveredChannelsSection
                    }

                    PTEngravedSectionHeader(index: "CHANNELS", title: "Manual Entry")
                    TextField("Primary channel key or URI", text: $tracker, axis: .vertical)
                        .lineLimit(1...3)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(12)
                        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: 12))
                        .accessibilityIdentifier("settings.tracker.field")
                    TextField("Channels, one per line", text: $sources, axis: .vertical)
                        .lineLimit(3...6)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(12)
                        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: 12))
                        .accessibilityIdentifier("settings.sources")
                    Text("Recovery phrases are shown once when creating a channel and are never stored on this device.")
                        .font(.caption)
                        .foregroundStyle(PTColor.dim)
                        .accessibilityIdentifier("settings.mnemonicNote")

                    if !model.sources.isEmpty {
                        PTEngravedSectionHeader(index: "FOLLOWED", title: "Channels")
                        ForEach(model.sources, id: \.selfKey) { source in
                            SourceRow(
                                source: source,
                                canRemove: !source.flag("writable") || source.flag("primary"),
                                share: { share = "peartube://channel/\(source.string("key"))" },
                                remove: { Task { await model.removeSource(source.string("key")); syncFields() } }
                            )
                            .padding(12)
                            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
                        }
                    }
                }
                .padding(18)
            }
            .background(PTColor.bg)
            .navigationTitle("Channel Keys")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { showChannelKeys = false }
                }
            }
            .sheet(isPresented: $scanner) {
                QRScanner { uri in
                    scanner = false
                    Task { await model.openURI(uri); syncFields() }
                }
            }
            .sheet(isPresented: Binding(get: { share != nil }, set: { if !$0 { share = nil } })) {
                if let share { ShareQR(uri: share) }
            }
        }
        .presentationDetents([.medium, .large])
    }

    @ViewBuilder
    private var discoveredChannelsSection: some View {
        PTEngravedSectionHeader(index: "NEARBY", title: "On This Wi-Fi", statusText: "\(model.discovered.count) FOUND", statusColor: PTColor.ok)
        ForEach(model.discovered, id: \.selfKey) { found in
            let key = found.string("key")
            let title = found.string("title").isEmpty ? "Channel \(key.prefix(8))" : found.string("title")
            let via = found.string("via")
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PTColor.ink)
                    Text(via.isEmpty ? String(key.prefix(16)) : "Discovered via \(via)")
                        .font(.caption.monospaced())
                        .foregroundStyle(PTColor.dim)
                        .lineLimit(1)
                }
                Spacer()
                Button("Follow") {
                    Task {
                        await model.addSource(SourceSpec(key: key, kind: found.string("kind"), alias: found.string("title")))
                        syncFields()
                    }
                }
                .buttonStyle(PTPrimaryButtonStyle(compact: true))
                .disabled(model.busy)
                .accessibilityIdentifier("sources.follow.\(key)")
            }
            .padding(12)
            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
        }
    }

    private var soulseekSheet: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    TextField("Username", text: $slskUser)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(12)
                        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: 12))
                        .accessibilityIdentifier("settings.soulseek.user")
                    SecureField(model.soulseekSettings.passwordSet ? "Password (saved)" : "Password", text: $slskPassword)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(12)
                        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: 12))
                        .accessibilityIdentifier("settings.soulseek.password")
                    PTHardwareToggleLine(title: "Share public music", isOn: $slskShare)
                        .accessibilityIdentifier("settings.soulseek.share")
                    if let err = model.soulseekSettingsError {
                        Text(err).font(.caption).foregroundStyle(PTColor.bad)
                    }
                    if let msg = model.soulseekSettingsMessage {
                        Text(msg).font(.caption).foregroundStyle(PTColor.ok)
                    }
                    Button {
                        Task {
                            await model.saveSoulseekSettings(user: slskUser, password: slskPassword, share: slskShare)
                            if model.soulseekSettingsError == nil {
                                slskPassword = ""
                                showSoulseek = false
                            }
                        }
                    } label: {
                        HStack(spacing: 6) {
                            if model.soulseekSettingsBusy { ProgressView().controlSize(.mini).tint(PTColor.pearlInk) }
                            Text("Save Soulseek")
                        }
                        .font(.system(size: 14.5, weight: .bold))
                        .foregroundStyle(PTColor.pearlInk)
                        .frame(maxWidth: .infinity)
                        .frame(height: 46)
                        .background(PTColor.pearl, in: Capsule())
                    }
                    .buttonStyle(PTTactileButtonStyle())
                    .disabled(model.soulseekSettingsBusy)
                    .accessibilityIdentifier("settings.soulseek.save")
                }
                .padding(18)
            }
            .background(PTColor.bg)
            .navigationTitle("Soulseek Network")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { showSoulseek = false }
                }
            }
        }
        .presentationDetents([.medium])
    }

    private var advancedNetworkSheet: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text("Blind relay public keys").font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink)
                    TextField("One relay key per line", text: $relay, axis: .vertical)
                        .lineLimit(2...5)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(12)
                        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: 12))
                        .accessibilityIdentifier("settings.relay")

                    Text("Bootstrap host:port").font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink)
                    TextField("host:port, one per line", text: $bootstrap, axis: .vertical)
                        .lineLimit(2...5)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(12)
                        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: 12))
                        .accessibilityIdentifier("settings.bootstrap")

                    Button {
                        Task {
                            await saveNodeSettings()
                            showAdvancedNetwork = false
                        }
                    } label: {
                        Text("Apply Routing")
                            .font(.system(size: 14.5, weight: .bold))
                            .foregroundStyle(PTColor.pearlInk)
                            .frame(maxWidth: .infinity)
                            .frame(height: 46)
                            .background(PTColor.pearl, in: Capsule())
                    }
                    .buttonStyle(PTTactileButtonStyle())
                }
                .padding(18)
            }
            .background(PTColor.bg)
            .navigationTitle("Relays & Bootstrap")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { showAdvancedNetwork = false }
                }
            }
        }
        .presentationDetents([.medium])
    }

    private func groupedTrayRow(title: String, subtitle: String, dot: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Circle().fill(dot).frame(width: 7, height: 7)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.system(size: 14.5, weight: .semibold))
                        .foregroundStyle(PTColor.ink)
                    Text(subtitle)
                        .font(.system(size: 12))
                        .foregroundStyle(PTColor.dim)
                        .lineLimit(1)
                }
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(PTColor.dim)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            .contentShape(Rectangle())
        }
        .buttonStyle(PTTactileButtonStyle())
    }

    private func saveNodeSettings() async {
        do {
            let raw: [String: Any] = [
                "tracker": tracker,
                "sources": sources,
                "relayThrough": relay,
                "bootstrap": bootstrap,
                "lanDiscovery": lan,
                "privateRouting": privateRouting,
                "cacheMaxGb": cacheMaxGb
            ]
            var next = try await model.normalizeSettings(raw)
            next.configured = true
            await model.save(next)
            syncFields()
        } catch {
            model.error = error.localizedDescription
        }
    }

    private func syncFields() {
        tracker = model.settings.tracker
        sources = model.settings.sources.map(\.key).joined(separator: "\n")
        relay = model.settings.relayThrough.joined(separator: "\n")
        bootstrap = model.settings.bootstrap.joined(separator: "\n")
    }
}

struct SourceRow: View {
    let source: [String: Any]
    let canRemove: Bool
    let share: () -> Void
    let remove: () -> Void
    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(SourceSpec(source).name).font(.headline).foregroundStyle(PTColor.ink)
            Text(source.string("key")).font(.caption.monospaced()).foregroundStyle(PTColor.dim).textSelection(.enabled)
            HStack {
                Text(source.flag("primary") ? "Primary channel" : source.flag("writable") ? "Your channel" : "Channel")
                    .font(.caption)
                    .foregroundStyle(PTColor.dim)
                Spacer()
                Button("Share QR", action: share).accessibilityIdentifier("sources.share.\(source.string("key"))")
                if canRemove {
                    Button("Remove", role: .destructive, action: remove).accessibilityIdentifier("sources.remove.\(source.string("key"))")
                }
            }
        }
        .padding(.vertical, 4)
    }
}

// MARK: - Swiss Field Instrument: PearTube Node HUD

@MainActor
struct DiagnosticsScreen: View {
    @ObservedObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var showQrFace = false
    @State private var copiedKey = false
    @State private var showRawState = false

    private var snap: NetworkSnapshot { model.networkSnapshot }

    var body: some View {
        let totalPeers = snap.totalPeers
        let isPrivate = model.status.flag("privateRouting") || model.settings.privateRouting
        let statusLabel = isPrivate ? "2-HOP" : (totalPeers > 0 ? "ONLINE" : "DISCOVERING")
        let statusColor = isPrivate ? PTColor.warn : (totalPeers > 0 ? PTColor.ok : PTColor.brandHover)
        let channelKey = model.status.string("channel")
        let shareUri = channelKey.isEmpty ? "" : "peartube://channel/\(channelKey)"
        let rtt = Int(model.status.number("rtt"))
        let cached = model.status.number("cachedBytes")
        let capBytes = Double(max(model.settings.cacheMaxGb, 1)) * 1_000_000_000.0
        let cacheFrac = model.settings.cacheMaxGb > 0 ? min(max(cached / capBytes, 0), 1) : 0
        let ratio = model.status.object("reciprocity").number("ratio")

        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    // 1. Flush Mono Instrument Header
                    HStack(spacing: 10) {
                        PTPearTubeLogoMark(size: 28)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("PEARTUBE NODE")
                                .font(.system(size: 13, weight: .bold, design: .monospaced))
                                .tracking(1.1)
                                .foregroundStyle(PTColor.ink)
                            HStack(spacing: 6) {
                                Circle().fill(statusColor).frame(width: 6, height: 6)
                                Text(statusLabel)
                                    .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                                    .foregroundStyle(statusColor)
                                if rtt > 0 {
                                    Text("· \(rtt)ms")
                                        .font(.system(size: 10.5, design: .monospaced))
                                        .foregroundStyle(PTColor.dim)
                                        .monospacedDigit()
                                }
                            }
                        }
                        Spacer()
                    }

                    // 2. Split Telemetry Faceplate (PEERS + 3-Channel Route LEDs + 18-bar Oscilloscope + Cache Gauge)
                    VStack(alignment: .leading, spacing: 14) {
                        HStack(alignment: .top, spacing: 14) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("\(totalPeers)")
                                    .font(.system(size: 38, weight: .bold))
                                    .foregroundStyle(PTColor.ink)
                                    .monospacedDigit()
                                Text("PEERS")
                                    .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                                    .tracking(1.0)
                                    .foregroundStyle(PTColor.dim)
                            }
                            Spacer()
                            VStack(alignment: .trailing, spacing: 8) {
                                HStack(spacing: 8) {
                                    routeLedChip("LAN", count: Int(model.status.object("routes").object("lan").number("peers")), color: PTColor.ok, id: "hood.route.lan")
                                    routeLedChip("DHT", count: Int(model.status.object("routes").object("public").number("peers")), color: PTColor.brandHover, id: "hood.route.public")
                                    routeLedChip("2H", count: Int(model.status.object("routes").object("private").number("peers")), color: PTColor.warn, id: "hood.route.private")
                                }
                                PTSwarmMeterBars(downSamples: model.downBpsHistory, upSamples: model.upBpsHistory)
                                    .frame(width: 170, height: 34)
                            }
                        }

                        Divider().overlay(PTColor.line.opacity(0.5))

                        HStack(spacing: 12) {
                            VStack(alignment: .leading, spacing: 5) {
                                Text("\(cached > 0 ? bytes(cached) : "0 B") / \(model.settings.cacheMaxGb == 0 ? "∞" : "\(model.settings.cacheMaxGb) GB")")
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(PTColor.dim)
                                    .monospacedDigit()
                                PTDiscreteLedBar(fraction: cacheFrac, segments: 16, activeColor: PTColor.brandHover, warnColor: PTColor.warn, barHeight: 6)
                            }
                            .frame(maxWidth: .infinity)

                            VStack(alignment: .trailing, spacing: 2) {
                                Text("RATIO")
                                    .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                                    .foregroundStyle(PTColor.dim)
                                Text(String(format: "%.2f×", ratio))
                                    .font(.system(size: 14, weight: .bold, design: .monospaced))
                                    .foregroundStyle(ratio >= 1.0 ? PTColor.ok : PTColor.ink)
                                    .monospacedDigit()
                            }
                        }
                    }
                    .padding(16)
                    .background(PTColor.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(PTColor.line.opacity(0.65), lineWidth: 0.75))

                    // 3. Flip-in-Place Collectible Cryptographic Channel Pass
                    if !channelKey.isEmpty {
                        VStack(alignment: .leading, spacing: 12) {
                            HStack {
                                Text(showQrFace ? "CHANNEL PASS · QR STUB" : "CHANNEL PASS · CRYPTO KEY")
                                    .font(.system(size: 10, weight: .bold, design: .monospaced))
                                    .tracking(1.0)
                                    .foregroundStyle(PTColor.dim)
                                Spacer()
                                Button(showQrFace ? "Show Key" : "Show QR Pass") {
                                    withAnimation(.spring(response: 0.30, dampingFraction: 0.80)) {
                                        showQrFace.toggle()
                                    }
                                }
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(PTColor.pearl)
                                .accessibilityIdentifier("hood.shareChannel")
                            }

                            if showQrFace {
                                HStack(spacing: 14) {
                                    QRImage(content: shareUri, maxWidth: 96)
                                        .frame(width: 96, height: 96)
                                        .padding(6)
                                        .background(PTColor.pearl, in: RoundedRectangle(cornerRadius: 12))
                                    VStack(alignment: .leading, spacing: 6) {
                                        Text("Scan to follow this channel")
                                            .font(.subheadline.weight(.semibold))
                                            .foregroundStyle(PTColor.ink)
                                        Text("Peers subscribe directly over Hypercore with zero central server.")
                                            .font(.caption)
                                            .foregroundStyle(PTColor.dim)
                                        Button(copiedKey ? "Copied!" : "Copy URI") {
                                            UIPasteboard.general.string = shareUri
                                            copiedKey = true
                                            model.notice = "Copied channel link"
                                        }
                                        .font(.caption.weight(.bold))
                                        .foregroundStyle(PTColor.pearlInk)
                                        .padding(.horizontal, 12)
                                        .padding(.vertical, 6)
                                        .background(PTColor.pearl, in: Capsule())
                                    }
                                }
                            } else {
                                HStack(spacing: 12) {
                                    PTChannelKeySigil(hexKey: channelKey, size: 50)
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(formatKeyBlocks(channelKey))
                                            .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                                            .foregroundStyle(PTColor.ink)
                                            .lineLimit(1)
                                        Text("Tap Copy to share peartube://channel/ link")
                                            .font(.caption)
                                            .foregroundStyle(PTColor.dim)
                                    }
                                    Spacer()
                                    Button(copiedKey ? "Copied" : "Copy") {
                                        UIPasteboard.general.string = shareUri
                                        copiedKey = true
                                        model.notice = "Copied channel link"
                                    }
                                    .font(.caption.weight(.bold))
                                    .foregroundStyle(PTColor.pearlInk)
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 7)
                                    .background(PTColor.pearl, in: Capsule())
                                }
                            }

                            if !model.identity.string("accessUri").isEmpty {
                                Divider().overlay(PTColor.line.opacity(0.45))
                                HStack(spacing: 8) {
                                    Button("Copy Pass (E\(Int(model.identity.number("epoch"))))") {
                                        UIPasteboard.general.string = model.identity.string("accessUri")
                                        model.notice = "Copied subscriber pass"
                                    }
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(PTColor.ink)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .background(PTColor.raised, in: Capsule())
                                    .accessibilityIdentifier("hood.copyPass")

                                    Button("Rotate Pass") {
                                        Task { await model.rotateSubscriberPass() }
                                    }
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(PTColor.warn)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .background(PTColor.raised, in: Capsule())
                                    .accessibilityIdentifier("hood.rotatePass")

                                    Spacer()
                                }
                            }
                        }
                        .padding(16)
                        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(PTColor.line.opacity(0.65), lineWidth: 0.75))
                    }

                    // 4. 4-Column Control Center Keycap Deck
                    HStack(spacing: 8) {
                        hudKeycap(icon: "tv", label: "Cast") {
                            dismiss()
                            Task { @MainActor in
                                try? await Task.sleep(nanoseconds: 350_000_000)
                                model.showCast = true
                            }
                        }
                        hudKeycap(icon: "plus", label: "Add") {
                            dismiss()
                            Task { @MainActor in
                                try? await Task.sleep(nanoseconds: 350_000_000)
                                model.showAdd = true
                            }
                        }
                        hudKeycap(icon: "key", label: "Device Key", id: "hood.copyWriter") {
                            let w = model.status.string("writer")
                            if !w.isEmpty {
                                UIPasteboard.general.string = w
                                model.notice = "Copied device key"
                            }
                        }
                        hudKeycap(icon: "gearshape.fill", label: "Settings", id: "hood.addSource") {
                            dismiss()
                            Task { @MainActor in
                                try? await Task.sleep(nanoseconds: 350_000_000)
                                model.showSettings = true
                            }
                        }
                    }

                    // 5. Embedded 3D Globe / Swarm / Flow Visualizer
                    NetworkView(model: model)

                    // 6. Collapsible Raw Worker State (keeps hood.rawState always readable for diagnostics/UI tests)
                    VStack(alignment: .leading, spacing: 8) {
                        Button {
                            withAnimation(.easeInOut(duration: 0.2)) { showRawState.toggle() }
                        } label: {
                            HStack {
                                Text("ENGINE ROOM · RAW WORKER STATE")
                                    .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                                    .tracking(0.8)
                                    .foregroundStyle(PTColor.dim)
                                Spacer()
                                Text(showRawState ? "Collapse" : "Expand")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(PTColor.pearl)
                            }
                        }
                        .buttonStyle(.plain)

                        Text(jsonText(model.status))
                            .font(.caption2.monospaced())
                            .foregroundStyle(PTColor.dim)
                            .lineLimit(showRawState ? nil : 2)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .accessibilityLabel(jsonText(model.status))
                            .accessibilityIdentifier("hood.rawState")
                    }
                    .padding(14)
                    .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
                }
                .padding(18)
            }
            .background(PTColor.bg)
            .navigationTitle("PearTube Node")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Refresh") { Task { await model.refresh() } }
                        .accessibilityIdentifier("hood.refresh")
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }

    private func routeLedChip(_ name: String, count: Int, color: Color, id: String) -> some View {
        HStack(spacing: 4) {
            Circle().fill(count > 0 ? color : PTColor.line).frame(width: 5, height: 5)
            Text("\(name) \(count)")
                .font(.system(size: 10, weight: .bold, design: .monospaced))
                .foregroundStyle(count > 0 ? color : PTColor.dim)
                .monospacedDigit()
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 4)
        .background(PTColor.bg, in: Capsule())
        .accessibilityIdentifier(id)
    }

    private func hudKeycap(icon: String, label: String, id: String? = nil, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 5) {
                Image(systemName: icon)
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(PTColor.ink)
                Text(label)
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(PTColor.dim)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity)
            .frame(height: 54)
            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(PTColor.line.opacity(0.6), lineWidth: 0.75))
        }
        .buttonStyle(PTTactileButtonStyle())
        .modifier(HudOptionalId(id: id))
    }

    private func formatKeyBlocks(_ hex: String) -> String {
        let up = String(hex.prefix(16)).uppercased()
        return stride(from: 0, to: up.count, by: 4).map { idx -> String in
            let start = up.index(up.startIndex, offsetBy: idx)
            let end = up.index(start, offsetBy: min(4, up.count - idx))
            return String(up[start..<end])
        }.joined(separator: " · ")
    }
}

private struct HudOptionalId: ViewModifier {
    let id: String?
    func body(content: Content) -> some View {
        if let id { content.accessibilityIdentifier(id) } else { content }
    }
}
