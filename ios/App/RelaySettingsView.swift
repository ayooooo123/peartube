import SwiftUI

struct RelayUrlEntry: Identifiable, Hashable {
    let ref: String
    let label: String
    var id: String { "\(ref):\(label)" }
}

struct RelaySettingsSnapshot {
    var globalSearch = false
    var directory = false
    var publishChannel = true
    var replicate = false
    var replicateFreeGb = 20
    var replicateMbps = 80
    var cacheMaxGb = 0
    var acquireConcurrency = 4
    var rechunk = false
    var p2pOnlyMetadata = false
    var seedFullMetadata = false
    var autoMirrorMetadata = false
    var cinemetaUrl = ""
    var metaSources: [String] = []
    var allowedPeers: [String] = []
    var feeds: [RelayUrlEntry] = []
    var hiverelays: [RelayUrlEntry] = []
    var hiverelayApiKeySet = false
    var hiverelayDiscover = false
    var hiverelayReplicas = 3
    var hiverelayUploadMbps = 50
    var slskServer = "vps.slsknet.org:2271"
    var slskListenPort = 50300
    var slskShareMaxFiles = 2000
    var restartNeeded: [String] = []

    static func decode(from data: Data) -> RelaySettingsSnapshot {
        var out = RelaySettingsSnapshot()
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return out
        }
        let map = root["settings"] as? [String: Any] ?? [:]
        func rawValue(_ key: String) -> Any? {
            (map[key] as? [String: Any])?["value"]
        }
        func boolVal(_ key: String, default def: Bool) -> Bool {
            rawValue(key) as? Bool ?? def
        }
        func intVal(_ key: String, default def: Int) -> Int {
            if let i = rawValue(key) as? Int { return i }
            if let d = rawValue(key) as? Double { return Int(d) }
            return def
        }
        func strVal(_ key: String, default def: String = "") -> String {
            rawValue(key) as? String ?? def
        }
        func strList(_ key: String) -> [String] {
            rawValue(key) as? [String] ?? []
        }
        func urlList(_ key: String) -> [RelayUrlEntry] {
            guard let list = rawValue(key) as? [[String: Any]] else { return [] }
            return list.compactMap { item in
                guard let ref = item["ref"] as? String else { return nil }
                let label = item["label"] as? String ?? ref
                return RelayUrlEntry(ref: ref, label: label)
            }
        }

        out.globalSearch = boolVal("globalSearch", default: false)
        out.directory = boolVal("directory", default: false)
        out.publishChannel = boolVal("publishChannel", default: true)
        out.replicate = boolVal("replicate", default: false)
        out.replicateFreeGb = intVal("replicateFreeGb", default: 20)
        out.replicateMbps = intVal("replicateMbps", default: 80)
        out.cacheMaxGb = intVal("cacheMaxGb", default: 0)
        out.acquireConcurrency = intVal("acquireConcurrency", default: 4)
        out.rechunk = boolVal("rechunk", default: false)
        out.p2pOnlyMetadata = boolVal("p2pOnlyMetadata", default: false)
        out.seedFullMetadata = boolVal("seedFullMetadata", default: false)
        out.autoMirrorMetadata = boolVal("autoMirrorMetadata", default: false)
        out.cinemetaUrl = strVal("cinemetaUrl")
        out.metaSources = strList("metaSources")
        out.allowedPeers = strList("allowedPeers")
        out.feeds = urlList("feeds")
        out.hiverelays = urlList("hiverelays")
        out.hiverelayApiKeySet = (map["hiverelayApiKey"] as? [String: Any])?["set"] as? Bool ?? false
        out.hiverelayDiscover = boolVal("hiverelayDiscover", default: false)
        out.hiverelayReplicas = intVal("hiverelayReplicas", default: 3)
        out.hiverelayUploadMbps = intVal("hiverelayUploadMbps", default: 50)
        out.slskServer = strVal("slskServer", default: "vps.slsknet.org:2271")
        out.slskListenPort = intVal("slskListenPort", default: 50300)
        out.slskShareMaxFiles = intVal("slskShareMaxFiles", default: 2000)
        out.restartNeeded = root["restartNeeded"] as? [String] ?? []
        return out
    }
}

@MainActor
struct RelaySettingsScreen: View {
    @ObservedObject var model: AppModel
    @State private var draft = RelaySettingsSnapshot()
    @State private var metaSourcesText = ""
    @State private var allowedPeersText = ""
    @State private var newFeedUrl = ""
    @State private var newHiveUrl = ""
    @State private var hiveApiKey = ""
    @State private var loading = false
    @State private var saving = false
    @State private var message: String?
    @State private var error: String?

    var body: some View {
        Form {
            Section {
                Text("Every PearTube device runs the same core node and can act as a full relay. Leave these off for a quiet personal player, or turn them on to seed libraries, answer global searches, mirror RSS feeds, and serve metadata.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            if let error {
                Section {
                    Text(error)
                        .font(.caption)
                        .foregroundStyle(PTColor.bad)
                        .accessibilityIdentifier("settings.relay.error")
                }
            }

            if let message {
                Section {
                    Text(message)
                        .font(.caption)
                        .foregroundStyle(PTColor.ok)
                        .accessibilityIdentifier("settings.relay.message")
                }
            }

            Section {
                Toggle("Answer global searches", isOn: $draft.globalSearch)
                    .accessibilityIdentifier("settings.relay.globalSearch")
                Toggle("List followed channels in directory", isOn: $draft.directory)
                    .accessibilityIdentifier("settings.relay.directory")
                Toggle("Publish local channel", isOn: $draft.publishChannel)
                    .accessibilityIdentifier("settings.relay.publishChannel")
                Toggle("Mirror & replicate channels", isOn: $draft.replicate)
                    .accessibilityIdentifier("settings.relay.replicate")
                if draft.replicate {
                    Stepper("Min free space: \(draft.replicateFreeGb) GB", value: $draft.replicateFreeGb, in: 0...500, step: 5)
                    Stepper("Replicate speed cap: \(draft.replicateMbps) Mbps", value: $draft.replicateMbps, in: 0...1000, step: 10)
                }
                Toggle("Auto-rechunk legacy blobs", isOn: $draft.rechunk)
                    .accessibilityIdentifier("settings.relay.rechunk")
            } header: {
                Text("Relay Seeding & Discovery")
            } footer: {
                Text("Global searches only advertise media verified locally. Set speed cap to 0 for unlimited replication.")
            }

            Section {
                Stepper("Concurrent downloads: \(draft.acquireConcurrency)", value: $draft.acquireConcurrency, in: 1...32)
                    .accessibilityIdentifier("settings.relay.concurrency")
                ForEach(draft.feeds) { feed in
                    HStack {
                        Text(feed.label)
                            .font(.caption.monospaced())
                            .lineLimit(1)
                        Spacer()
                        Button(role: .destructive) {
                            draft.feeds.removeAll { $0.id == feed.id }
                        } label: {
                            Image(systemName: "trash")
                        }
                    }
                }
                HStack {
                    TextField("Add RSS / Atom / OPDS feed URL", text: $newFeedUrl)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .ptFieldChrome(fill: PTColor.bg)
                    Button("Add") {
                        let trimmed = newFeedUrl.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !trimmed.isEmpty else { return }
                        draft.feeds.append(RelayUrlEntry(ref: trimmed, label: trimmed))
                        newFeedUrl = ""
                    }
                    .disabled(newFeedUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            } header: {
                Text("Feeds & Auto-Acquire")
            }

            Section {
                Toggle("P2P-only metadata (block clearnet)", isOn: $draft.p2pOnlyMetadata)
                    .accessibilityIdentifier("settings.relay.p2pOnlyMeta")
                Toggle("Seed full metadata & artwork", isOn: $draft.seedFullMetadata)
                    .accessibilityIdentifier("settings.relay.seedFullMeta")
                Toggle("Auto-mirror library metadata", isOn: $draft.autoMirrorMetadata)
                    .accessibilityIdentifier("settings.relay.autoMirrorMeta")
                TextField("Cinemeta URL", text: $draft.cinemetaUrl)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .ptFieldChrome(fill: PTColor.bg)
                    .accessibilityIdentifier("settings.relay.cinemetaUrl")
                TextField("Metadata channel keys (64-hex, one per line)", text: $metaSourcesText, axis: .vertical)
                    .lineLimit(2...5)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .ptFieldChrome(fill: PTColor.bg)
                    .accessibilityIdentifier("settings.relay.metaSources")
            } header: {
                Text("Metadata Mesh")
            } footer: {
                Text("Turn on P2P-only metadata to prevent any clearnet artwork or catalog requests.")
            }

            Section {
                TextField("Allowed peer keys (64-hex, one per line)", text: $allowedPeersText, axis: .vertical)
                    .lineLimit(2...4)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .ptFieldChrome(fill: PTColor.bg)
                    .accessibilityIdentifier("settings.relay.allowedPeers")
                Toggle("Ask public HiveRelays to keep copies of your channel", isOn: $draft.hiverelayDiscover)
                ForEach(draft.hiverelays) { relay in
                    HStack {
                        Text(relay.label)
                            .font(.caption.monospaced())
                            .lineLimit(1)
                        Spacer()
                        Button(role: .destructive) {
                            draft.hiverelays.removeAll { $0.id == relay.id }
                        } label: {
                            Image(systemName: "trash")
                        }
                    }
                }
                HStack {
                    TextField("Add HiveRelay URL", text: $newHiveUrl)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .ptFieldChrome(fill: PTColor.bg)
                    Button("Add") {
                        let trimmed = newHiveUrl.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !trimmed.isEmpty else { return }
                        draft.hiverelays.append(RelayUrlEntry(ref: trimmed, label: trimmed))
                        newHiveUrl = ""
                    }
                    .disabled(newHiveUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                SecureField(draft.hiverelayApiKeySet ? "HiveRelay API key (saved)" : "HiveRelay API key", text: $hiveApiKey)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .ptFieldChrome(fill: PTColor.bg)
                Stepper("HiveRelay replicas: \(draft.hiverelayReplicas)", value: $draft.hiverelayReplicas, in: 1...32)
                Stepper("HiveRelay upload cap: \(draft.hiverelayUploadMbps) Mbps", value: $draft.hiverelayUploadMbps, in: 0...1000, step: 10)
            } header: {
                Text("Access & HiveRelay Backup")
            } footer: {
                Text("HiveRelays are run by others. Discovery, and every HiveRelay URL added here, sends them your channel and its videos. With Mirror & replicate channels on, also every video this relay holds in full.")
            }

            Section {
                TextField("Soulseek server (host:port)", text: $draft.slskServer)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .ptFieldChrome(fill: PTColor.bg)
                Stepper("Listen port: \(draft.slskListenPort)", value: $draft.slskListenPort, in: 0...65535, step: 1)
                Stepper("Max shared files: \(draft.slskShareMaxFiles)", value: $draft.slskShareMaxFiles, in: 100...100000, step: 500)
            } header: {
                Text("Soulseek Advanced")
            }

            Section {
                Button {
                    Task { await saveRelaySettings() }
                } label: {
                    HStack {
                        Spacer()
                        if saving { ProgressView().controlSize(.small) }
                        Text("Apply Relay Settings").bold()
                        Spacer()
                    }
                }
                .disabled(saving || loading)
                .accessibilityIdentifier("settings.relay.save")
            }
        }
        .navigationTitle("Relay & Advanced")
        .navigationBarTitleDisplayMode(.inline)
        .task { await loadRelaySettings() }
    }

    private func parseLines(_ raw: String) -> [String] {
        raw
            .components(separatedBy: CharacterSet(charactersIn: "\r\n, "))
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    private func loadRelaySettings() async {
        guard let api = model.loopback else { return }
        loading = true
        error = nil
        defer { loading = false }
        do {
            let snap = try await api.getRelaySettings()
            draft = snap
            metaSourcesText = snap.metaSources.joined(separator: "\n")
            allowedPeersText = snap.allowedPeers.joined(separator: "\n")
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func saveRelaySettings() async {
        guard let api = model.loopback else {
            error = "Node API is still starting."
            return
        }
        saving = true
        error = nil
        message = nil
        defer { saving = false }
        var payload: [String: Any] = [
            "globalSearch": draft.globalSearch,
            "directory": draft.directory,
            "publishChannel": draft.publishChannel,
            "replicate": draft.replicate,
            "replicateFreeGb": draft.replicateFreeGb,
            "replicateMbps": draft.replicateMbps,
            "acquireConcurrency": draft.acquireConcurrency,
            "rechunk": draft.rechunk,
            "p2pOnlyMetadata": draft.p2pOnlyMetadata,
            "seedFullMetadata": draft.seedFullMetadata,
            "autoMirrorMetadata": draft.autoMirrorMetadata,
            "cinemetaUrl": draft.cinemetaUrl.trimmingCharacters(in: .whitespacesAndNewlines),
            "metaSources": parseLines(metaSourcesText),
            "allowedPeers": parseLines(allowedPeersText),
            "feeds": draft.feeds.map(\.ref),
            "hiverelays": draft.hiverelays.map(\.ref),
            "hiverelayDiscover": draft.hiverelayDiscover,
            "hiverelayReplicas": draft.hiverelayReplicas,
            "hiverelayUploadMbps": draft.hiverelayUploadMbps,
            "slskServer": draft.slskServer.trimmingCharacters(in: .whitespacesAndNewlines),
            "slskListenPort": draft.slskListenPort,
            "slskShareMaxFiles": draft.slskShareMaxFiles
        ]
        let trimmedKey = hiveApiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedKey.isEmpty {
            payload["hiverelayApiKey"] = trimmedKey
        }
        do {
            let next = try await api.updateRelaySettings(payload)
            draft = next
            hiveApiKey = ""
            metaSourcesText = next.metaSources.joined(separator: "\n")
            allowedPeersText = next.allowedPeers.joined(separator: "\n")
            if next.restartNeeded.isEmpty {
                message = "Relay settings applied live."
            } else {
                message = "Saved. Takes effect on next reconnect: \(next.restartNeeded.joined(separator: ", "))."
            }
        } catch {
            self.error = error.localizedDescription
        }
    }
}
