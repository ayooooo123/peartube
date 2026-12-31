import SwiftUI

/// Account and Providers sit side by side behind the account icon.
private struct TvAccountTabs: View {
    let model: TvAppModel

    var body: some View {
        HStack(spacing: 14) {
            ForEach([TvTab.account, .providers]) { tab in
                Button(tab.label) { model.selectTab(tab) }
                    .buttonStyle(TvChipButtonStyle(selected: model.activeTab == tab))
            }
        }
        .padding(.top, 100)
        .focusSection()
    }
}

struct TvProvidersView: View {
    @ObservedObject var model: TvAppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 30) {
            TvAccountTabs(model: model)
            Text("Providers & Indexers")
                .font(.system(size: 46, weight: .heavy))
                .foregroundStyle(TvColor.ink)

            HStack(spacing: 24) {
                providerStatCard(
                    title: "Relay",
                    value: model.relayStatus.connected ? "Connected" : "Not connected",
                    accent: model.relayStatus.connected ? TvColor.ok : TvColor.warn
                )
                providerStatCard(title: "Debrid services", value: "\(model.relayStatus.debridCount) active")
                providerStatCard(title: "Indexers", value: "\(model.relayStatus.indexerCount) active")
                providerStatCard(title: "Peers", value: "\(model.relayStatus.peers)")
            }

            VStack(alignment: .leading, spacing: 16) {
                Text("Streaming sources")
                    .font(.system(size: 32, weight: .bold))
                    .foregroundStyle(TvColor.ink)
                Text("Real-Debrid, TorBox, Stremio add-ons, Torznab indexers and private channels all come from your PearTube relay. Set the relay in Account.")
                    .font(.system(size: 26))
                    .foregroundStyle(TvColor.dim)
                    .frame(maxWidth: 1200, alignment: .leading)

                HStack(spacing: 22) {
                    Button("Account") { model.selectTab(.account) }
                        .buttonStyle(TvActionPillButtonStyle())
                    Button {
                        Task { await model.refreshRelayAndLibrary() }
                    } label: {
                        Label("Check again", systemImage: "arrow.clockwise")
                    }
                    .buttonStyle(TvActionPillButtonStyle())
                }
                .padding(.top, 8)
            }
            .padding(36)
            .frame(maxWidth: .infinity, alignment: .leading)
            .tvPanel(fill: TvColor.surface, cornerRadius: 24)
            .focusSection()

            Spacer()
        }
        .padding(.horizontal, TvLayout.gutter)
        .ignoresSafeArea(edges: .horizontal)
    }

    private func providerStatCard(title: String, value: String, accent: Color = TvColor.ink) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title)
                .font(.system(size: 24, weight: .semibold))
                .foregroundStyle(TvColor.dim)
            Text(value)
                .font(.system(size: 32, weight: .bold))
                .foregroundStyle(accent)
        }
        .padding(28)
        .frame(maxWidth: .infinity, alignment: .leading)
        .tvPanel(fill: TvColor.surface, cornerRadius: 24)
    }
}

struct TvAccountView: View {
    @ObservedObject var model: TvAppModel
    @ObservedObject private var discovery: TvRelayDiscovery
    @State private var relayDraft: String = ""

    init(model: TvAppModel) {
        self.model = model
        self._discovery = ObservedObject(wrappedValue: model.relayDiscovery)
    }

    private var relayState: String {
        if model.relayStatus.connected {
            return "Connected to \(model.effectiveRelayUrl ?? "") (\(model.libraryEntries.count) library items)"
        }
        return model.relayUrl.isEmpty
            ? "No relay connected. You are browsing the public catalog."
            : "Your relay didn’t answer. Check that it is on and connected."
    }

    var body: some View {
        ScrollView(.vertical, showsIndicators: false) {
            VStack(alignment: .leading, spacing: 30) {
                TvAccountTabs(model: model)
                Text("Account & Relay")
                    .font(.system(size: 46, weight: .heavy))
                    .foregroundStyle(TvColor.ink)

                relayPanel

                if !discovery.discoveredRelays.isEmpty {
                    panel("Relays on your Wi-Fi") {
                        ForEach(discovery.discoveredRelays) { peer in
                            Button {
                                relayDraft = peer.url
                                model.saveRelayUrl(peer.url)
                            } label: {
                                HStack {
                                    Text(peer.name)
                                    Spacer()
                                    Text(peer.url).opacity(0.7)
                                }
                            }
                            .buttonStyle(TvActionPillButtonStyle(compact: true, fill: TvColor.raised))
                        }
                    }
                }

                panel("Providers & Indexers") {
                    Text("\(model.relayStatus.debridCount) debrid services and \(model.relayStatus.indexerCount) indexers active on your relay.")
                        .font(.system(size: 26))
                        .foregroundStyle(TvColor.dim)
                    Button("Open providers") { model.selectTab(.providers) }
                        .buttonStyle(TvActionPillButtonStyle(compact: true))
                }

                panel("History & storage") {
                    HStack(spacing: 18) {
                        Button("Open watch history (\(model.recentlyWatched.count))") { model.openWatchHistory() }
                            .buttonStyle(TvActionPillButtonStyle(compact: true))
                        Button("Clear watch history") { model.clearRecentWatchHistory() }
                            .buttonStyle(TvActionPillButtonStyle(compact: true))
                        Button("Clear search history (\(model.searchHistory.count))") { model.clearSearchHistory() }
                            .buttonStyle(TvActionPillButtonStyle(compact: true))
                    }
                }
            }
            .padding(.horizontal, TvLayout.gutter)
            .padding(.bottom, 60)
        }
        .ignoresSafeArea(edges: .horizontal)
        .onAppear { relayDraft = model.relayUrl }
    }

    private var relayPanel: some View {
        panel("PearTube relay") {
            Text("Type your relay’s address, for example http://192.168.1.50:8174, or pick one found on your Wi-Fi.")
                .font(.system(size: 26))
                .foregroundStyle(TvColor.dim)

            HStack(spacing: 18) {
                TextField("http://192.168.1.50:8174", text: $relayDraft)
                    .font(.system(size: 28))
                    .padding(.horizontal, 18)
                    .padding(.vertical, 12)
                    .tvFieldChrome()
                Button("Save & Connect") { model.saveRelayUrl(relayDraft) }
                    .buttonStyle(TvActionPillButtonStyle(compact: true))
                if !model.relayUrl.isEmpty {
                    Button("Disconnect") {
                        relayDraft = ""
                        model.saveRelayUrl("")
                    }
                    .buttonStyle(TvActionPillButtonStyle(compact: true))
                }
            }

            HStack(spacing: 14) {
                Circle()
                    .fill(model.relayStatus.connected ? TvColor.ok : TvColor.warn)
                    .frame(width: 14, height: 14)
                Text(relayState)
                    .font(.system(size: 24, weight: .medium))
                    .foregroundStyle(TvColor.ink)
            }
            if !model.relayUrl.isEmpty && !model.relayStatus.connected {
                Button {
                    Task { await model.refreshRelayAndLibrary() }
                } label: {
                    Label("Try again", systemImage: "arrow.clockwise")
                }
                .buttonStyle(TvActionPillButtonStyle(compact: true))
            }
        }
    }

    private func panel<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 18) {
            Text(title)
                .font(.system(size: 32, weight: .bold))
                .foregroundStyle(TvColor.ink)
            content()
        }
        .padding(36)
        .frame(maxWidth: .infinity, alignment: .leading)
        .tvPanel(fill: TvColor.surface, cornerRadius: 24)
        .focusSection()
    }
}
