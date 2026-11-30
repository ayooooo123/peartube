import SwiftUI
import UniformTypeIdentifiers
import UIKit

@MainActor
struct SettingsScreen: View {
    @ObservedObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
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
    @State private var showChannelKeys: Bool
    @State private var showAdvancedNetwork: Bool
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
        _showChannelKeys = State(initialValue: !model.settings.tracker.isEmpty || !model.settings.sources.isEmpty)
        _showAdvancedNetwork = State(initialValue: !model.settings.relayThrough.isEmpty || !model.settings.bootstrap.isEmpty)
    }
    var body: some View {
        NavigationStack {
            Form {
                if !model.settings.configured {
                    Section {
                        Text("A little cinema, anywhere.").font(.title2.bold())
                        Text("Follow a channel or join a tracker to find media. You can save settings and add sources later.").foregroundStyle(.secondary)
                    }
                }
                if let error = model.error {
                    Section { Text(error).foregroundStyle(.red).accessibilityIdentifier("settings.error"); Button("Dismiss Error") { model.error = nil } }
                }
                Section {
                    HStack {
                        Label("Account Sync", systemImage: model.accountSyncStatus.open ? "arrow.triangle.2.circlepath.circle.fill" : "arrow.triangle.2.circlepath.circle")
                        Spacer()
                        if model.vault.configured && model.vault.locked {
                            Text("Locked").foregroundStyle(PTColor.warn)
                        } else if model.accountSyncStatus.open {
                            Text("\(plural(model.accountSyncStatus.recordCount, "item", "items")) · \(plural(model.accountSyncStatus.peers, "peer", "peers"))")
                                .font(.caption)
                                .foregroundStyle(PTColor.ok)
                        } else {
                            Text("Idle").foregroundStyle(.secondary)
                        }
                    }
                    .accessibilityIdentifier("settings.account.syncStatus")

                    let linkedWriters = model.identity.objects("writers")
                    let localWriter = model.status.string("writer")
                    let ownerCount = linkedWriters.filter {
                        let r = $0.string("role")
                        return r.isEmpty || r == "owner"
                    }.count
                    if linkedWriters.isEmpty {
                        Text("Only this device is linked so far.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(linkedWriters, id: \.selfKey) { w in
                            let key = w.string("key")
                            let rawAlias = w.string("alias")
                            let customAlias = rawAlias.lowercased() == "primary" ? "" : rawAlias
                            let role = w.string("role").isEmpty ? "owner" : w.string("role")
                            let isThisDevice = w.flag("self") || (!localWriter.isEmpty && key == localWriter)
                            let canRevoke = !isThisDevice && (role != "owner" || ownerCount > 1)
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Text(customAlias.isEmpty ? (isThisDevice ? "This device" : "Device \(key.prefix(8))") : customAlias)
                                            .font(.subheadline.weight(.medium))
                                        if isThisDevice {
                                            Text("This device")
                                                .font(.caption2.weight(.semibold))
                                                .foregroundStyle(PTColor.brandRing)
                                        }
                                    }
                                    Text("\(role.capitalized) · \(key.prefix(12))…")
                                        .font(.caption.monospaced())
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                                Button("Rename") {
                                    renameDeviceKey = key
                                    renameDeviceDraft = customAlias
                                }
                                .font(.caption)
                                .accessibilityIdentifier("settings.device.rename.\(key)")
                                if canRevoke {
                                    Button("Remove", role: .destructive) {
                                        Task { await model.revokeLinkedWriter(key) }
                                    }
                                    .font(.caption)
                                    .accessibilityIdentifier("settings.device.revoke.\(key)")
                                }
                            }
                        }
                    }

                    Button {
                        model.pairError = nil
                        showAddDeviceSheet = true
                    } label: {
                        Label("Add a Device", systemImage: "qrcode")
                    }
                    .disabled(model.busy)
                    .accessibilityIdentifier("settings.account.addDevice")

                    Button {
                        model.pairError = nil
                        model.linkDeviceInitialCode = ""
                        showLinkDeviceSheet = true
                    } label: {
                        Label("Link Existing Device", systemImage: "link.badge.plus")
                    }
                    .disabled(model.busy)
                    .accessibilityIdentifier("settings.account.linkDevice")
                } header: { Text("Account & Devices") } footer: { Text("Pair another phone, Mac, or home relay with a 5-minute QR code and 4-digit verification check. Your channels, watch progress, music queue, and creators sync end-to-end.") }
                Section("Open a Link or Key") {
                    TextField("peartube://… or 64-hex key", text: $link).textInputAutocapitalization(.never).autocorrectionDisabled().accessibilityIdentifier("settings.uri")
                    HStack {
                        Button("Open Link") { Task { await model.openURI(link); syncFields() } }.disabled(link.isEmpty || model.busy).accessibilityIdentifier("settings.openURI")
                        Spacer()
                        Button { scanner = true } label: { Label("Scan QR", systemImage: "qrcode.viewfinder") }.accessibilityIdentifier("settings.scan")
                    }
                }
                Section {
                    DisclosureGroup("Channel Keys & Manual Entry", isExpanded: $showChannelKeys) {
                        TextField("Primary channel key or URI", text: $tracker, axis: .vertical).lineLimit(1...3).textInputAutocapitalization(.never).autocorrectionDisabled().accessibilityIdentifier("settings.tracker")
                        TextField("Channels, one per line", text: $sources, axis: .vertical).lineLimit(3...8).textInputAutocapitalization(.never).autocorrectionDisabled().accessibilityIdentifier("settings.sources")
                        Text("Recovery phrases are shown once when creating a channel and are never stored on this device. To restore an account from a 12-word phrase, use Account & Devices → Link Existing Device.")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .accessibilityIdentifier("settings.mnemonicNote")
                    }
                } header: { Text("Channels & Account") } footer: { Text("Use 64-hex channel keys or peartube://channel/<key>?name=Alias links.") }
                Section {
                    if !model.vault.configured {
                        HStack {
                            Label("Vault Protection", systemImage: "lock.open")
                            Spacer()
                            Text("Not enabled").foregroundStyle(.secondary)
                        }
                        Button {
                            Task {
                                await model.enableBiometricVault()
                                syncFields()
                            }
                        } label: {
                            HStack {
                                if model.vaultBusy { ProgressView().controlSize(.small) }
                                Text("Enable \(VaultKeychain.biometryLabel) / Passcode Lock")
                            }
                        }
                        .disabled(model.vaultBusy || model.busy)
                        .accessibilityIdentifier("settings.vault.enable")
                    } else if model.vault.locked {
                        HStack {
                            Label("Vault Status", systemImage: "lock.fill")
                            Spacer()
                            Text("Locked").foregroundStyle(PTColor.warn)
                        }
                        if model.vault.pendingCount > 0 {
                            LabeledContent("Pending Sealed Updates", value: String(model.vault.pendingCount))
                        }
                        Button {
                            Task { await model.unlockVaultWithBiometrics() }
                        } label: {
                            HStack {
                                if model.vaultBusy { ProgressView().controlSize(.small) }
                                Text("Unlock with \(VaultKeychain.biometryLabel) / Passcode")
                            }
                        }
                        .disabled(model.vaultBusy || model.busy)
                        .accessibilityIdentifier("settings.vault.unlock")
                    } else {
                        HStack {
                            Label("Vault Status", systemImage: "checkmark.shield.fill")
                            Spacer()
                            Text("Unlocked").foregroundStyle(PTColor.ok)
                        }
                        if !model.vault.slots.isEmpty {
                            LabeledContent("Unlock Methods", value: model.vault.slots.map(\.label).joined(separator: ", "))
                        }
                        Button(role: .destructive) {
                            Task { await model.lockVaultNow() }
                        } label: {
                            HStack {
                                if model.vaultBusy { ProgressView().controlSize(.small) }
                                Text("Lock Vault Now")
                            }
                        }
                        .disabled(model.vaultBusy || model.busy)
                        .accessibilityIdentifier("settings.vault.lock")
                    }
                    if let vaultError = model.vaultError {
                        Text(vaultError).font(.caption).foregroundStyle(PTColor.bad).accessibilityIdentifier("settings.vault.error")
                    }
                } header: { Text("Vault & Biometric Lock") } footer: { Text("Encrypts your recovery phrase in vault.enc using the iOS Keychain. Stays unlocked across quick app switches while storage and sockets park safely, and locks when your device locks, after 10 minutes in the background, on force-quit, or when you tap Lock Vault Now.") }
                if !model.sources.isEmpty || !model.discovered.isEmpty {
                    Section("Channels & Sources") {
                        ForEach(model.sources, id: \.selfKey) { source in
                            SourceRow(source: source, canRemove: !source.flag("writable") || source.flag("primary"), share: { share = "peartube://channel/\(source.string("key"))" }, remove: {
                                Task { await model.removeSource(source.string("key")); syncFields() }
                            })
                        }
                        ForEach(model.discovered, id: \.selfKey) { found in
                            HStack {
                                VStack(alignment: .leading) { Text(found.string("title")); Text("Discovered via \(found.string("via"))").font(.caption).foregroundStyle(.secondary) }
                                Spacer()
                                Button("Follow") { Task { await model.addSource(SourceSpec(key: found.string("key"), kind: found.string("kind"), alias: found.string("title"))); syncFields() } }.accessibilityIdentifier("sources.follow.\(found.string("key"))")
                            }
                        }
                    }
                }
                Section {
                    Toggle("LAN Discovery", isOn: $lan).accessibilityIdentifier("settings.lan")
                    Toggle("Private Routing", isOn: $privateRouting).accessibilityIdentifier("settings.private")
                    DisclosureGroup("Advanced Network (Relays & Bootstrap)", isExpanded: $showAdvancedNetwork) {
                        TextField("Blind relay public keys", text: $relay, axis: .vertical).lineLimit(2...5).textInputAutocapitalization(.never).autocorrectionDisabled().accessibilityIdentifier("settings.relay")
                        TextField("Bootstrap host:port, one per line", text: $bootstrap, axis: .vertical).lineLimit(2...5).textInputAutocapitalization(.never).autocorrectionDisabled().accessibilityIdentifier("settings.bootstrap")
                    }
                } header: { Text("Network") } footer: { Text("Empty relay and bootstrap lists use the normal network defaults. Private routing uses the core's private path; route-by-route traffic is shown under Under the Hood.") }
                Section {
                    TextField("Username", text: $slskUser)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .accessibilityIdentifier("settings.soulseek.user")
                    SecureField(model.soulseekSettings.passwordSet ? "Password (saved)" : "Password", text: $slskPassword)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .accessibilityIdentifier("settings.soulseek.password")
                    Toggle("Share public music", isOn: $slskShare)
                        .accessibilityIdentifier("settings.soulseek.share")
                    Button {
                        Task {
                            await model.saveSoulseekSettings(user: slskUser, password: slskPassword, share: slskShare)
                            if model.soulseekSettingsError == nil {
                                slskPassword = ""
                            }
                        }
                    } label: {
                        HStack {
                            if model.soulseekSettingsBusy { ProgressView().controlSize(.small) }
                            Text("Save Soulseek settings")
                        }
                    }
                    .disabled(model.soulseekSettingsBusy)
                    .accessibilityIdentifier("settings.soulseek.save")
                    if let message = model.soulseekSettingsMessage {
                        Text(message).font(.caption).foregroundStyle(PTColor.ok)
                    }
                    if let err = model.soulseekSettingsError {
                        Text(err).font(.caption).foregroundStyle(PTColor.bad)
                    }
                } header: { Text("Soulseek") } footer: { Text("Connect this device as its own Soulseek peer to search and browse music shelves directly. Credentials stay private on this device.") }
                ExternalProvidersSettingsSection(model: model, privateRoutingDraft: privateRouting)
                Section("MIDI SoundFont") {
                    Text(model.soundfontPresent ? "A local SoundFont 2 bank is selected." : "No bank selected. MIDI playback requires your own SoundFont.").foregroundStyle(.secondary)
                    Button(model.soundfontBusy ? "Importing…" : "Import SoundFont (.sf2)") { importer = true }.disabled(model.soundfontBusy).accessibilityIdentifier("settings.soundfont.import")
                    if model.soundfontPresent { Button("Remove SoundFont", role: .destructive) { model.removeSoundfont() }.accessibilityIdentifier("settings.soundfont.remove") }
                    Text("Files must have a complete RIFF/sfbk header and matching length, and be no larger than 256 MiB. Banks stay private on this device.").font(.caption).foregroundStyle(.secondary)
                }
                Section {
                    LabeledContent("Cached Media", value: bytes(model.status.number("cachedBytes")))
                    Stepper(
                        cacheMaxGb == 0 ? "Cache Limit: Unlimited (Relay)" : "Cache Limit: \(cacheMaxGb) GB",
                        value: $cacheMaxGb,
                        in: 0...500,
                        step: 5
                    )
                    .accessibilityIdentifier("settings.cacheMaxGb")
                    Button("Clear Downloaded Cache", role: .destructive) { Task { await model.clearCache() } }.accessibilityIdentifier("settings.cache.clear")
                    Button("Clear Watch History", role: .destructive) { model.clearHistory() }.accessibilityIdentifier("settings.history.clear")
                } header: {
                    Text("Storage & History")
                } footer: {
                    Text("Set Cache Limit to 0 GB for unlimited relay seeding, or cap it to protect phone storage.")
                }

                Section {
                    NavigationLink {
                        RelaySettingsScreen(model: model)
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: "server.rack")
                                .foregroundStyle(PTColor.brandHover)
                                .frame(width: 24)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Relay & Advanced Mode")
                                    .font(.body.weight(.semibold))
                                Text("Global search, channel replication, feeds, metadata mesh, HiveRelay")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(2)
                            }
                        }
                        .padding(.vertical, 2)
                    }
                    .accessibilityIdentifier("settings.relayMode")
                } header: {
                    Text("Advanced")
                } footer: {
                    Text("Optional relay capabilities. Turn on only what you want this device to serve or mirror.")
                }
                Section {
                    Button {
                        Task {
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
                            } catch { model.error = error.localizedDescription }
                        }
                    } label: { HStack { Spacer(); if model.busy { ProgressView() }; Text("Save & Connect").bold(); Spacer() } }
                        .disabled(model.busy).accessibilityIdentifier("settings.save")
                }
            }
            .navigationTitle("Settings")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() }.accessibilityIdentifier("settings.close") } }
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
            switch result { case .success(let urls): if let url = urls.first { Task { await model.importSoundfont(url) } }; case .failure(let error): model.error = error.localizedDescription }
        }
        .sheet(isPresented: $scanner) { QRScanner { uri in scanner = false; Task { await model.openURI(uri); syncFields() } } }
        .sheet(isPresented: $showAddDeviceSheet) { AddDeviceSheet(model: model) }
        .sheet(isPresented: $showLinkDeviceSheet) { LinkDeviceSheet(model: model) }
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
        .sheet(isPresented: Binding(get: { share != nil }, set: { if !$0 { share = nil } })) { if let share { ShareQR(uri: share) } }
        .onChange(of: model.pendingLocalMigration?.id) { _, id in
            if id != nil { dismiss() }
        }
    }
    private func syncFields() { tracker = model.settings.tracker; sources = model.settings.sources.map(\.key).joined(separator: "\n") }
}

struct SourceRow: View {
    let source: [String: Any]
    let canRemove: Bool
    let share: () -> Void
    let remove: () -> Void
    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(SourceSpec(source).name).font(.headline)
            Text(source.string("key")).font(.caption.monospaced()).foregroundStyle(.secondary).textSelection(.enabled)
            HStack {
                Text(source.flag("primary") ? "Primary channel" : source.flag("writable") ? "Your channel" : "Channel").font(.caption)
                Spacer()
                Button("Share QR", action: share).accessibilityIdentifier("sources.share.\(source.string("key"))")
                if canRemove { Button("Remove", role: .destructive, action: remove).accessibilityIdentifier("sources.remove.\(source.string("key"))") }
            }
        }.padding(.vertical, 4)
    }
}

@MainActor
struct DiagnosticsScreen: View {
    @ObservedObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var share: String?
    var body: some View {
        NavigationStack {
            List {
                Section {
                    NetworkView(model: model)
                        .listRowInsets(EdgeInsets(top: 10, leading: 12, bottom: 10, trailing: 12))
                        .listRowBackground(PTColor.bg)
                }
                Section("Peer Engine") {
                    metric("Public Peers", "peers"); metric("LAN Peers", "lanPeers")
                    LabeledContent("LAN", value: model.status.string("lan").isEmpty ? "Off / unavailable" : model.status.string("lan"))
                    LabeledContent("Download", value: "\(bytes(model.status.number("downBps")))/s")
                    LabeledContent("Upload", value: "\(bytes(model.status.number("upBps")))/s")
                    LabeledContent("Received", value: bytes(model.status.number("rxBytes")))
                    LabeledContent("Sent", value: bytes(model.status.number("txBytes")))
                    LabeledContent("Blob Storage", value: bytes(model.status.number("blobBytes")))
                    LabeledContent("Downloaded Cache", value: bytes(model.status.number("cachedBytes")))
                    metric("Inflight Blocks", "inflightBlocks"); metric("RTT (ms)", "rtt"); metric("Retransmits", "retransmits")
                }
                ForEach(["private", "public", "lan"], id: \.self) { name in
                    let route = model.status.object("routes").object(name)
                    Section(name == "private" ? "Private Route" : name == "public" ? "Public DHT Route" : "LAN Route") {
                        LabeledContent("Peers", value: route["peers"] == nil ? "—" : String(Int(route.number("peers"))))
                        LabeledContent("Received", value: route["rxBytes"] == nil ? "—" : bytes(route.number("rxBytes")))
                        LabeledContent("Sent", value: route["txBytes"] == nil ? "—" : bytes(route.number("txBytes")))
                        LabeledContent("Download", value: route["downBps"] == nil ? "—" : "\(bytes(route.number("downBps")))/s")
                        LabeledContent("Upload", value: route["upBps"] == nil ? "—" : "\(bytes(route.number("upBps")))/s")
                    }.accessibilityIdentifier("hood.route.\(name)")
                }
                Section("Reciprocity") {
                    let r = model.status.object("reciprocity")
                    LabeledContent("Tier", value: r.string("tier"))
                    LabeledContent("Seeded", value: bytes(r.number("seededBytes")))
                    LabeledContent("Contributing Peers", value: String(Int(r.number("contributingPeers"))))
                    LabeledContent("Ratio", value: String(format: "%.3f", r.number("ratio")))
                    LabeledContent("Inflight Maximum", value: String(Int(r.number("inflightMax"))))
                }
                Section("Channel & Device Keys") {
                    if !model.status.string("channel").isEmpty { Button("Share My Channel") { share = "peartube://channel/\(model.status.string("channel"))" }.accessibilityIdentifier("hood.shareChannel") }
                    if !model.status.string("writer").isEmpty { Button("Copy Device Key") { UIPasteboard.general.string = model.status.string("writer"); model.notice = "Copied device key" }.accessibilityIdentifier("hood.copyWriter") }
                    if !model.identity.string("accessUri").isEmpty {
                        Button("Copy Subscriber Pass (Epoch \(Int(model.identity.number("epoch"))))") { UIPasteboard.general.string = model.identity.string("accessUri"); model.notice = "Copied subscriber pass" }.accessibilityIdentifier("hood.copyPass")
                        Button("Rotate Subscriber Pass") { Task { await model.rotateSubscriberPass() } }.accessibilityIdentifier("hood.rotatePass")
                    }
                    let hoodWriters = model.identity.objects("writers")
                    let hoodLocalWriter = model.status.string("writer")
                    let hoodOwnerCount = hoodWriters.filter {
                        let r = $0.string("role")
                        return r.isEmpty || r == "owner"
                    }.count
                    ForEach(hoodWriters, id: \.selfKey) { w in
                        let key = w.string("key")
                        let rawAlias = w.string("alias")
                        let displayAlias = rawAlias.isEmpty || rawAlias.lowercased() == "primary" ? String(key.prefix(8)) : rawAlias
                        let role = w.string("role").isEmpty ? "owner" : w.string("role")
                        let isSelf = w.flag("self") || (!hoodLocalWriter.isEmpty && key == hoodLocalWriter)
                        let canRemove = !isSelf && (role != "owner" || hoodOwnerCount > 1)
                        HStack {
                            Text("\(displayAlias) · \(role)").font(.caption)
                            Spacer()
                            if canRemove {
                                Button("Remove", role: .destructive) { Task { await model.revokeLinkedWriter(key) } }
                            }
                        }
                    }
                    Button("Manage Channels & Cache in Settings") { dismiss(); model.showSettings = true }.accessibilityIdentifier("hood.addSource")
                }
                Section("Engine Room · Actual Worker State") { Text(jsonText(model.status)).font(.caption.monospaced()).textSelection(.enabled).accessibilityIdentifier("hood.rawState") }
            }.navigationTitle("Under the Hood").toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Refresh") { Task { await model.refresh() } }.accessibilityIdentifier("hood.refresh") }
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
            .sheet(isPresented: Binding(get: { share != nil }, set: { if !$0 { share = nil } })) { if let share { ShareQR(uri: share) } }
    }
    private func metric(_ label: String, _ field: String) -> some View { LabeledContent(label, value: model.status[field] == nil ? "—" : String(Int(model.status.number(field)))) }
}
