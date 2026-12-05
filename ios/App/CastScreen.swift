import SwiftUI
import UIKit

@MainActor
struct CastScreen: View {
    @ObservedObject var model: AppModel
    @ObservedObject private var lanTvCast: LanTvCastClient
    @Environment(\.dismiss) private var dismiss
    @State private var pairTarget = ""
    @State private var code = ""
    @State private var input = ""
    @State private var scanner = false
    @State private var pairing = false
    @State private var showManualUri = false
    @State private var forgetTarget: CastReceiver?
    @State private var tvSearchQuery = ""
    @State private var tvScrubMs: Double? = nil
    @FocusState private var codeFocused: Bool

    init(model: AppModel) {
        self.model = model
        self._lanTvCast = ObservedObject(wrappedValue: model.lanTvCast)
    }

    private var activeReceiverID: String { model.session.string("receiverId") }

    private func receiverStatus(_ receiver: CastReceiver) -> (text: String, color: Color) {
        if !receiver.current { return ("Needs an update", PTColor.warn) }
        if !activeReceiverID.isEmpty && activeReceiverID == receiver.id { return ("Playing", PTColor.ok) }
        if receiver.paired || receiver.openAuth { return ("Ready", PTColor.dim) }
        return ("Needs pair code", PTColor.warn)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    if let pending = model.pendingCast {
                        HStack(spacing: 12) {
                            ZStack {
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .fill(PTColor.pearl.opacity(0.14))
                                Image(systemName: "play.tv.fill")
                                    .font(.system(size: 16, weight: .semibold))
                                    .foregroundStyle(PTColor.pearl)
                            }
                            .frame(width: 40, height: 40)

                            VStack(alignment: .leading, spacing: 2) {
                                Text(pending.title)
                                    .font(.system(size: 15, weight: .semibold))
                                    .foregroundStyle(PTColor.ink)
                                    .lineLimit(1)
                                Text("Choose a TV · starts at \(clock(model.pendingCastPosition))")
                                    .font(.system(size: 12, design: .monospaced))
                                    .foregroundStyle(PTColor.dim)
                                    .lineLimit(1)
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(14)
                        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous).strokeBorder(PTColor.line.opacity(0.6), lineWidth: 0.75))
                    }

                    if let error = model.error {
                        HStack(spacing: 10) {
                            Text(error)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(PTColor.bad)
                                .accessibilityIdentifier("cast.error")
                            Spacer()
                            Button("Dismiss") { model.error = nil }
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(PTColor.ink)
                        }
                        .padding(12)
                        .background(PTColor.bad.opacity(0.14), in: RoundedRectangle(cornerRadius: PTRadius.control, style: .continuous))
                    }

                    // Active PearTube TV Console — unified with LAN TV Remote when pointing at the same TV
                    let lanMatchesSession = !model.session.isEmpty && lanTvCast.isSameTv(
                        receiverId: model.session.string("receiverId"),
                        receiverName: model.session.string("receiverName"),
                        as: lanTvCast.session
                    )
                    if !model.session.isEmpty && !lanMatchesSession {
                        activeSessionConsole
                    }

                    // Connected PearTube TV Remote Console (Android TV & Apple TV — controls app + live media)
                    if let tvSession = lanTvCast.session {
                        tvRemoteConsole(tvSession, linkedToCastSession: lanMatchesSession)
                    }

                    // 01 · NEARBY TVS
                    let receiverPairs = model.receivers.map { (id: $0.id, name: $0.name) }
                    let standaloneLanTvs = lanTvCast.standaloneDevices(excludingReceivers: receiverPairs)
                    let nearbyCount = model.receivers.count + standaloneLanTvs.count
                    VStack(alignment: .leading, spacing: 10) {
                        PTEngravedSectionHeader(
                            index: "01",
                            title: "PearTube TVs",
                            statusText: nearbyCount == 0 ? nil : "\(nearbyCount) NEARBY",
                            statusColor: PTColor.ok
                        )

                        if nearbyCount == 0 {
                            Text("Looking for PearTube TVs on your Wi-Fi. You can also pair a TV below.")
                                .font(.system(size: 13))
                                .foregroundStyle(PTColor.dim)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(14)
                                .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous).strokeBorder(PTColor.line.opacity(0.6), lineWidth: 0.75))
                        } else {
                            VStack(spacing: 10) {
                                ForEach(standaloneLanTvs) { tv in
                                    let isConnected = lanTvCast.session?.device.id == tv.id
                                    let preview = isConnected ? lanTvCast.session : lanTvCast.previews[tv.id]
                                    let hasPlaying = preview?.hasMedia == true
                                    let subtitle: String = {
                                        if hasPlaying, let title = preview?.title, !title.isEmpty {
                                            return "\(preview?.playing == true ? "Playing" : "Paused") · \(title)"
                                        }
                                        if isConnected { return "Remote connected · \(tv.platformLabel)" }
                                        return "\(tv.platformLabel) · PearTube"
                                    }()
                                    HStack(spacing: 12) {
                                        Button {
                                            Task {
                                                if model.pendingCast != nil {
                                                    await model.castToLanTv(tv)
                                                } else {
                                                    await model.connectToLanTv(tv)
                                                }
                                            }
                                        } label: {
                                            HStack(spacing: 12) {
                                                Image(systemName: tv.isAndroidTv ? "tv" : "appletv.fill")
                                                    .font(.title3)
                                                    .foregroundStyle((isConnected || hasPlaying) ? PTColor.ok : PTColor.ink)
                                                    .frame(width: 38, height: 38)
                                                    .background(PTColor.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                                VStack(alignment: .leading, spacing: 2) {
                                                    Text(tv.name)
                                                        .font(.system(size: 15, weight: .semibold))
                                                        .foregroundStyle(PTColor.ink)
                                                        .lineLimit(1)
                                                    Text(subtitle)
                                                        .font(.caption)
                                                        .foregroundStyle((isConnected || hasPlaying) ? PTColor.ok : PTColor.dim)
                                                        .lineLimit(1)
                                                }
                                                Spacer(minLength: 0)
                                            }
                                            .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)
                                        .accessibilityIdentifier("cast.appletv.\(tv.id)")

                                        Button(isConnected ? "Active" : "Remote") {
                                            Task { await model.connectToLanTv(tv) }
                                        }
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(isConnected ? PTColor.ok : PTColor.ink)
                                        .padding(.horizontal, 11)
                                        .padding(.vertical, 6)
                                        .background(isConnected ? PTColor.ok.opacity(0.16) : PTColor.raised, in: Capsule())
                                        .overlay(Capsule().strokeBorder(isConnected ? PTColor.ok.opacity(0.45) : PTColor.line.opacity(0.6), lineWidth: 0.75))
                                        .accessibilityIdentifier("cast.remote.\(tv.id)")
                                    }
                                    .padding(12)
                                    .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous)
                                            .strokeBorder((isConnected || hasPlaying) ? PTColor.ok.opacity(0.55) : PTColor.line.opacity(0.6), lineWidth: 0.75)
                                    )
                                }
                                ForEach(model.receivers) { receiver in
                                    receiverCard(receiver)
                                }
                            }
                        }
                    }

                    // 02 · PAIR A TV
                    VStack(alignment: .leading, spacing: 10) {
                        PTEngravedSectionHeader(index: "02", title: "Pair a TV")

                        VStack(alignment: .leading, spacing: 12) {
                            if !model.receivers.isEmpty {
                                HStack(spacing: 12) {
                                    Text("Target TV")
                                        .font(.system(size: 13, weight: .medium))
                                        .foregroundStyle(PTColor.dim)
                                        .lineLimit(1)
                                        .fixedSize(horizontal: true, vertical: false)
                                    Spacer(minLength: 8)
                                    Picker("TV", selection: $pairTarget) {
                                        Text("Select a TV").tag("")
                                        ForEach(model.receivers) { receiver in
                                            Text(receiver.name).tag(receiver.id)
                                        }
                                    }
                                    .pickerStyle(.menu)
                                    .lineLimit(1)
                                    .tint(PTColor.ink)
                                    .accessibilityIdentifier("cast.pairTarget")
                                }
                            } else {
                                Picker("TV", selection: $pairTarget) {
                                    Text("Choose a nearby TV").tag("")
                                }
                                .labelsHidden()
                                .frame(height: 0)
                                .opacity(0.01)
                                .accessibilityIdentifier("cast.pairTarget")
                            }

                            VStack(alignment: .leading, spacing: 6) {
                                Text("Code on the TV")
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(PTColor.dim)
                                HStack(spacing: 10) {
                                    TextField("K7M2QX", text: $code)
                                        .font(.system(size: 15, weight: .semibold, design: .monospaced))
                                        .textInputAutocapitalization(.characters)
                                        .autocorrectionDisabled()
                                        .focused($codeFocused)
                                        .submitLabel(.done)
                                        .onSubmit { codeFocused = false }
                                        .padding(.horizontal, 12)
                                        .frame(height: 44)
                                        .background(PTColor.bg, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                                        .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(PTColor.line.opacity(0.65), lineWidth: 0.75))
                                        .accessibilityLabel("Code on the TV")
                                        .accessibilityIdentifier("cast.pairCode")

                                    Button {
                                        pairing = true
                                        Task {
                                            await model.pairReceiver(id: pairTarget, code: code, address: input)
                                            pairing = false
                                        }
                                    } label: {
                                        Text(pairing ? "Pairing…" : "Pair TV")
                                            .font(.system(size: 13.5, weight: .bold))
                                            .foregroundStyle(PTColor.pearlInk)
                                            .padding(.horizontal, 16)
                                            .frame(height: 44)
                                            .background(PTColor.pearl, in: Capsule())
                                    }
                                    .buttonStyle(PTTactileButtonStyle())
                                    .disabled((pairTarget.isEmpty && input.isEmpty) || pairing)
                                    .opacity(((pairTarget.isEmpty && input.isEmpty) || pairing) ? 0.45 : 1)
                                    .accessibilityIdentifier("cast.pair")
                                }
                            }

                            Button {
                                scanner = true
                            } label: {
                                Label("Scan TV QR code", systemImage: "qrcode.viewfinder")
                                    .font(.system(size: 13.5, weight: .semibold))
                                    .foregroundStyle(PTColor.ink)
                                    .frame(maxWidth: .infinity)
                                    .frame(height: 42)
                                    .background(PTColor.raised, in: Capsule())
                                    .overlay(Capsule().strokeBorder(PTColor.line.opacity(0.65), lineWidth: 0.75))
                            }
                            .buttonStyle(PTTactileButtonStyle())
                            .accessibilityIdentifier("cast.scan")

                            DisclosureGroup("Pair with link or key", isExpanded: $showManualUri) {
                                VStack(alignment: .leading, spacing: 10) {
                                    TextField("peartube://receiver/… or 64-character key", text: $input, axis: .vertical)
                                        .font(.system(size: 13, design: .monospaced))
                                        .textInputAutocapitalization(.never)
                                        .autocorrectionDisabled()
                                        .padding(10)
                                        .background(PTColor.bg, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                                        .accessibilityIdentifier("cast.pairInput")
                                    Button {
                                        pairing = true
                                        Task {
                                            await model.pairURI(input)
                                            pairing = false
                                        }
                                    } label: {
                                        Text("Connect TV")
                                            .font(.system(size: 13.5, weight: .semibold))
                                            .foregroundStyle(PTColor.pearlInk)
                                            .frame(maxWidth: .infinity)
                                            .frame(height: 40)
                                            .background(PTColor.pearl, in: Capsule())
                                    }
                                    .buttonStyle(PTTactileButtonStyle())
                                    .disabled(input.isEmpty || pairing)
                                    .opacity((input.isEmpty || pairing) ? 0.45 : 1)
                                    .accessibilityIdentifier("cast.pairURI")
                                }
                                .padding(.top, 8)
                            }
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(PTColor.dim)
                        }
                        .padding(14)
                        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous).strokeBorder(PTColor.line.opacity(0.6), lineWidth: 0.75))
                    }
                }
                .padding(.horizontal, 18)
                .padding(.top, 12)
                .padding(.bottom, 28)
            }
            .background(PTColor.bg)
            .navigationTitle(model.pendingCast != nil ? "Play on a TV" : "Cast & TVs")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Refresh") { Task { await model.refreshCast() } }
                        .accessibilityIdentifier("cast.refresh")
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .accessibilityIdentifier("cast.close")
                }
            }
        }
        .alert(
            "Forget \(forgetTarget?.name ?? "this TV")?",
            isPresented: Binding(get: { forgetTarget != nil }, set: { if !$0 { forgetTarget = nil } })
        ) {
            Button("Forget", role: .destructive) {
                if let target = forgetTarget {
                    Task { await model.forgetReceiver(target.id) }
                }
                forgetTarget = nil
            }
            Button("Cancel", role: .cancel) { forgetTarget = nil }
        } message: {
            Text("Pairing again needs the code shown on the TV.")
        }
        .sheet(isPresented: $scanner) { QRScanner { value in scanner = false; Task { await model.pairURI(value) } } }
        .task {
            await model.refreshCast()
            while !Task.isCancelled {
                await lanTvCast.refreshState()
                try? await Task.sleep(nanoseconds: 2_500_000_000)
            }
        }
    }

    private func fireTvHaptic() {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }

    private func sendTvRemote(
        _ action: String,
        positionMs: Double? = nil,
        deltaMs: Double? = nil,
        value: String? = nil,
        query: String? = nil,
        stream: Int? = nil
    ) {
        fireTvHaptic()
        Task {
            await model.controlLanTv(
                action,
                positionMs: positionMs,
                deltaMs: deltaMs,
                value: value,
                query: query,
                stream: stream
            )
        }
    }

    @ViewBuilder
    private func tvRemoteConsole(_ tvSession: LanTvCastSession, linkedToCastSession: Bool = false) -> some View {
        let tabs = tvSession.tabs.isEmpty ? ["home", "library", "discover", "search", "providers", "account"] : tvSession.tabs
        let isMusic = tvSession.mediaKind.lowercased() == "music"
        let audioTracks = tvSession.tracks.filter { $0.kind.lowercased() == "audio" }
        let subtitleTracks = tvSession.tracks.filter { $0.kind.lowercased() == "subtitle" }
        let displayPos = tvScrubMs ?? tvSession.positionMs

        VStack(alignment: .leading, spacing: 14) {
            // Header
            HStack(spacing: 8) {
                Circle()
                    .fill((tvSession.hasMedia && !tvSession.playing) ? PTColor.warn : PTColor.ok)
                    .frame(width: 8, height: 8)
                VStack(alignment: .leading, spacing: 1) {
                    Text(tvSession.device.name)
                        .font(.system(size: 12.5, weight: .bold))
                        .foregroundStyle(PTColor.ok)
                        .lineLimit(1)
                    Text("\(tvSession.device.platformLabel) · \(tvSession.currentTab.capitalized)\(linkedToCastSession ? " · P2P Direct" : "")")
                        .font(.caption2)
                        .foregroundStyle(PTColor.dim)
                        .lineLimit(1)
                }
                Spacer()
                Button("Disconnect") {
                    model.disconnectLanTv()
                    if linkedToCastSession {
                        Task { await model.stopCast(stopPlayback: false, clearReceiver: false) }
                    }
                }
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(PTColor.dim)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(PTColor.bg, in: Capsule())
                    .overlay(Capsule().strokeBorder(PTColor.line.opacity(0.6), lineWidth: 0.75))
            }

            // Now Playing Media Card
            if tvSession.hasMedia {
                let subtitleText = [tvSession.artist, tvSession.album, tvSession.subtitle].first { !$0.isEmpty } ?? ""
                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 8) {
                        Image(systemName: isMusic ? "music.note" : "tv.fill")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PTColor.ok)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(tvSession.title.isEmpty ? tvSession.device.name : tvSession.title)
                                .font(.system(size: 15, weight: .bold))
                                .foregroundStyle(PTColor.ink)
                                .lineLimit(1)
                            if !subtitleText.isEmpty {
                                Text(subtitleText)
                                    .font(.caption)
                                    .foregroundStyle(PTColor.dim)
                                    .lineLimit(1)
                            }
                        }
                        Spacer()
                        Text(tvSession.buffering ? "Buffering" : (isMusic ? "Music" : "Video"))
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(tvSession.buffering ? PTColor.warn : PTColor.ok)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background((tvSession.buffering ? PTColor.warn : PTColor.ok).opacity(0.14), in: Capsule())
                    }

                    if tvSession.durationMs > 0 {
                        VStack(spacing: 4) {
                            Slider(
                                value: Binding(
                                    get: { min(max(displayPos, 0), tvSession.durationMs) },
                                    set: { tvScrubMs = $0 }
                                ),
                                in: 0...max(1, tvSession.durationMs),
                                onEditingChanged: { editing in
                                    if !editing, let target = tvScrubMs {
                                        tvScrubMs = nil
                                        sendTvRemote("seek", positionMs: target)
                                    }
                                }
                            )
                            .tint(PTColor.pearl)
                            HStack {
                                Text(clock(displayPos))
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(PTColor.dim)
                                Spacer()
                                Text(clock(tvSession.durationMs))
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(PTColor.dim)
                            }
                        }
                    }

                    HStack(spacing: 14) {
                        Spacer()
                        if isMusic && tvSession.hasPrevTrack {
                            Button { sendTvRemote("prevTrack") } label: {
                                Image(systemName: "backward.end.fill")
                                    .font(.system(size: 16, weight: .semibold))
                                    .foregroundStyle(PTColor.ink)
                                    .frame(width: 42, height: 42)
                                    .background(PTColor.raised, in: Circle())
                            }
                        } else {
                            Button("-10s") { sendTvRemote("skip", deltaMs: -10_000) }
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(PTColor.ink)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 9)
                                .background(PTColor.raised, in: Capsule())
                        }

                        Button { sendTvRemote("togglePlay") } label: {
                            Image(systemName: tvSession.playing ? "pause.fill" : "play.fill")
                                .font(.system(size: 20, weight: .bold))
                                .foregroundStyle(PTColor.pearlInk)
                                .frame(width: 52, height: 52)
                                .background(PTColor.pearl, in: Circle())
                        }

                        if isMusic && tvSession.hasNextTrack {
                            Button { sendTvRemote("nextTrack") } label: {
                                Image(systemName: "forward.end.fill")
                                    .font(.system(size: 16, weight: .semibold))
                                    .foregroundStyle(PTColor.ink)
                                    .frame(width: 42, height: 42)
                                    .background(PTColor.raised, in: Circle())
                            }
                        } else {
                            Button("+10s") { sendTvRemote("skip", deltaMs: 10_000) }
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(PTColor.ink)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 9)
                                .background(PTColor.raised, in: Capsule())
                        }

                        Button { sendTvRemote("stop") } label: {
                            Image(systemName: "stop.fill")
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(PTColor.bad)
                                .frame(width: 42, height: 42)
                                .background(PTColor.raised, in: Circle())
                        }
                        Spacer()
                    }
                    .buttonStyle(.plain)

                    if isMusic {
                        Button {
                            sendTvRemote(tvSession.expanded ? "minimizeMusic" : "expandMusic")
                        } label: {
                            Text(tvSession.expanded ? "Minimize TV Player" : "Open Full TV Player")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(PTColor.pearl)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 8)
                                .background(PTColor.pearl.opacity(0.12), in: Capsule())
                                .overlay(Capsule().strokeBorder(PTColor.pearl.opacity(0.28), lineWidth: 0.75))
                        }
                        .buttonStyle(.plain)
                    } else if audioTracks.count > 1 || !subtitleTracks.isEmpty {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                if audioTracks.count > 1 {
                                    let curIdx = audioTracks.firstIndex { $0.stream == tvSession.audioTrack }
                                    let nextIdx = ((curIdx ?? -1) + 1) % audioTracks.count
                                    let curLabel = curIdx.map { audioTracks[$0].displayLabel } ?? "Auto"
                                    Button {
                                        sendTvRemote("selectAudio", stream: audioTracks[nextIdx].stream)
                                    } label: {
                                        Label("Audio: \(curLabel)", systemImage: "speaker.wave.2")
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(PTColor.ok)
                                            .padding(.horizontal, 10)
                                            .padding(.vertical, 6)
                                            .background(PTColor.ok.opacity(0.14), in: Capsule())
                                    }
                                    .buttonStyle(.plain)
                                }
                                if !subtitleTracks.isEmpty {
                                    let curIdx = subtitleTracks.firstIndex { $0.stream == tvSession.subtitleTrack }
                                    let curLabel = curIdx.map { subtitleTracks[$0].displayLabel } ?? "Off"
                                    let nextStream: Int = {
                                        guard let idx = curIdx else { return subtitleTracks[0].stream }
                                        return (idx + 1 < subtitleTracks.count) ? subtitleTracks[idx + 1].stream : -1
                                    }()
                                    Button {
                                        sendTvRemote("selectSubtitle", stream: nextStream)
                                    } label: {
                                        Label("Subs: \(curLabel)", systemImage: "captions.bubble")
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(tvSession.subtitleTrack >= 0 ? PTColor.ok : PTColor.ink)
                                            .padding(.horizontal, 10)
                                            .padding(.vertical, 6)
                                            .background(PTColor.raised, in: Capsule())
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    }
                }
                .padding(12)
                .background(PTColor.bg, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(PTColor.line.opacity(0.5), lineWidth: 0.75))
            }

            // Circular Tactile D-Pad
            HStack {
                Spacer()
                ZStack {
                    Circle()
                        .fill(PTColor.bg)
                        .frame(width: 180, height: 180)
                        .overlay(Circle().strokeBorder(PTColor.line.opacity(0.7), lineWidth: 1))

                    VStack {
                        Button { sendTvRemote("up") } label: {
                            Image(systemName: "chevron.up")
                                .font(.system(size: 18, weight: .bold))
                                .foregroundStyle(PTColor.ink)
                                .frame(width: 48, height: 44)
                        }
                        Spacer()
                        Button { sendTvRemote("down") } label: {
                            Image(systemName: "chevron.down")
                                .font(.system(size: 18, weight: .bold))
                                .foregroundStyle(PTColor.ink)
                                .frame(width: 48, height: 44)
                        }
                    }
                    .frame(height: 170)

                    HStack {
                        Button { sendTvRemote("left") } label: {
                            Image(systemName: "chevron.left")
                                .font(.system(size: 18, weight: .bold))
                                .foregroundStyle(PTColor.ink)
                                .frame(width: 44, height: 48)
                        }
                        Spacer()
                        Button { sendTvRemote("right") } label: {
                            Image(systemName: "chevron.right")
                                .font(.system(size: 18, weight: .bold))
                                .foregroundStyle(PTColor.ink)
                                .frame(width: 44, height: 48)
                        }
                    }
                    .frame(width: 170)

                    Button { sendTvRemote("select") } label: {
                        Text("OK")
                            .font(.system(size: 14, weight: .bold))
                            .foregroundStyle(PTColor.ink)
                            .frame(width: 64, height: 64)
                            .background(PTColor.raised, in: Circle())
                            .overlay(Circle().strokeBorder(PTColor.ok.opacity(0.55), lineWidth: 1))
                    }
                }
                .buttonStyle(.plain)
                Spacer()
            }

            // Back / Home / Volume Row
            HStack(spacing: 10) {
                tvRemoteUtilityButton(icon: "arrow.uturn.backward", label: "Back") { sendTvRemote("back") }
                tvRemoteUtilityButton(icon: "house.fill", label: "Home") { sendTvRemote("home") }
                if tvSession.supportsVolume {
                    tvRemoteUtilityButton(icon: "speaker.wave.1.fill", label: "Vol -") { sendTvRemote("volumeDown") }
                    tvRemoteUtilityButton(icon: "speaker.slash.fill", label: tvSession.muted ? "Unmute" : "Mute", active: tvSession.muted) { sendTvRemote("mute") }
                    tvRemoteUtilityButton(icon: "speaker.wave.3.fill", label: "Vol +") { sendTvRemote("volumeUp") }
                }
            }

            // Quick TV App Tabs
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(tabs, id: \.self) { tab in
                        let isActive = tab.caseInsensitiveCompare(tvSession.currentTab) == .orderedSame
                        Button {
                            sendTvRemote("tab", value: tab)
                        } label: {
                            Text(tab.capitalized)
                                .font(.caption.weight(isActive ? .bold : .medium))
                                .foregroundStyle(isActive ? PTColor.ok : PTColor.ink)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 7)
                                .background(isActive ? PTColor.ok.opacity(0.16) : PTColor.bg, in: Capsule())
                                .overlay(Capsule().strokeBorder(isActive ? PTColor.ok.opacity(0.55) : PTColor.line.opacity(0.6), lineWidth: 0.75))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }

            // Search on TV keyboard input
            HStack(spacing: 8) {
                TextField("Search on TV…", text: $tvSearchQuery)
                    .font(.system(size: 14))
                    .submitLabel(.search)
                    .onSubmit {
                        let q = tvSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !q.isEmpty { sendTvRemote("search", query: q) }
                    }
                    .padding(.horizontal, 12)
                    .frame(height: 40)
                    .background(PTColor.bg, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(PTColor.line.opacity(0.6), lineWidth: 0.75))

                Button {
                    let q = tvSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !q.isEmpty { sendTvRemote("search", query: q) }
                } label: {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(tvSearchQuery.isEmpty ? PTColor.dim : PTColor.pearlInk)
                        .frame(width: 40, height: 40)
                        .background(tvSearchQuery.isEmpty ? PTColor.bg : PTColor.pearl, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(tvSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(14)
        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous).strokeBorder(PTColor.ok.opacity(0.45), lineWidth: 1))
    }

    private func tvRemoteUtilityButton(icon: String, label: String, active: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 3) {
                Image(systemName: icon)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(active ? PTColor.ok : PTColor.ink)
                Text(label)
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(active ? PTColor.ok : PTColor.dim)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 8)
            .background(active ? PTColor.ok.opacity(0.16) : PTColor.bg, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(active ? PTColor.ok.opacity(0.45) : PTColor.line.opacity(0.6), lineWidth: 0.75))
        }
        .buttonStyle(.plain)
    }

    private var activeSessionConsole: some View {
        let receiverName = model.session.string("receiverName")
        let entryTitle = model.session.object("state").object("entry").string("title")
        let title = entryTitle.isEmpty ? receiverName : entryTitle
        let dur = model.remoteState.durationMs
        let pos = model.remoteState.positionMs
        let frac = dur > 0 ? min(max(pos / dur, 0), 1) : 0

        return VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                HStack(spacing: 6) {
                    Circle().fill(PTColor.ok).frame(width: 7, height: 7)
                    Text("PLAYING · \(receiverName.uppercased())")
                        .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                        .tracking(0.6)
                        .foregroundStyle(PTColor.ok)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                Button {
                    Task { await model.stopCast(stopPlayback: true) }
                } label: {
                    Text("Stop")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(PTColor.bad)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 5)
                        .background(PTColor.bad.opacity(0.14), in: Capsule())
                        .overlay(Capsule().strokeBorder(PTColor.bad.opacity(0.35), lineWidth: 0.75))
                }
                .buttonStyle(PTTactileButtonStyle())
                .accessibilityIdentifier("cast.inline.stop")
            }

            VStack(alignment: .leading, spacing: 6) {
                Text(title)
                    .font(.system(size: 18, weight: .bold))
                    .foregroundStyle(PTColor.ink)
                    .lineLimit(2)

                Text("P2P Direct")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(PTColor.ok)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 3)
                    .background(PTColor.ok.opacity(0.14), in: Capsule())
                    .overlay(Capsule().strokeBorder(PTColor.ok.opacity(0.36), lineWidth: 0.75))
            }

            VStack(spacing: 5) {
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Capsule().fill(PTColor.line).frame(height: 4)
                        Capsule()
                            .fill(PTColor.brandHover)
                            .frame(width: max(4, geo.size.width * frac), height: 4)
                    }
                }
                .frame(height: 4)

                HStack {
                    Text(clock(pos))
                        .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                        .foregroundStyle(PTColor.dim)
                        .monospacedDigit()
                    Spacer()
                    Text(dur > 0 ? clock(dur) : "LIVE")
                        .font(.system(size: 11.5, weight: dur > 0 ? .medium : .bold, design: .monospaced))
                        .foregroundStyle(dur > 0 ? PTColor.dim : PTColor.ok)
                        .monospacedDigit()
                }
            }

            HStack(spacing: 20) {
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    Task { await model.control("skip", ["deltaMs": -10000]) }
                } label: {
                    Text("-10s")
                        .font(.system(size: 13.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(PTColor.ink)
                        .padding(.horizontal, 16)
                        .frame(height: 44)
                        .background(PTColor.bg, in: Capsule())
                        .overlay(Capsule().strokeBorder(PTColor.line.opacity(0.7), lineWidth: 0.75))
                }
                .buttonStyle(PTTactileButtonStyle())
                .accessibilityLabel("Back 10 seconds")
                .accessibilityIdentifier("cast.inline.skipBack")

                Button {
                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                    Task { await model.control("togglePlay") }
                } label: {
                    Image(systemName: model.remoteState.playing ? "pause.fill" : "play.fill")
                        .font(.system(size: 21, weight: .bold))
                        .foregroundStyle(PTColor.pearlInk)
                        .frame(width: 56, height: 56)
                        .background(PTColor.pearl, in: Circle())
                }
                .buttonStyle(PTTactileButtonStyle())
                .accessibilityLabel(model.remoteState.playing ? "Pause" : "Play")
                .accessibilityIdentifier("cast.inline.pause")

                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    Task { await model.control("skip", ["deltaMs": 10000]) }
                } label: {
                    Text("+10s")
                        .font(.system(size: 13.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(PTColor.ink)
                        .padding(.horizontal, 16)
                        .frame(height: 44)
                        .background(PTColor.bg, in: Capsule())
                        .overlay(Capsule().strokeBorder(PTColor.line.opacity(0.7), lineWidth: 0.75))
                }
                .buttonStyle(PTTactileButtonStyle())
                .accessibilityLabel("Forward 10 seconds")
                .accessibilityIdentifier("cast.inline.skipForward")
            }
            .frame(maxWidth: .infinity)

            Button {
                dismiss()
                Task { @MainActor in
                    try? await Task.sleep(nanoseconds: 250_000_000)
                    model.showRemote = true
                }
            } label: {
                Label("Open Full Remote & Tracks", systemImage: "slider.horizontal.3")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(PTColor.pearl)
                    .frame(maxWidth: .infinity)
                    .frame(height: 40)
                    .background(PTColor.pearl.opacity(0.12), in: Capsule())
                    .overlay(Capsule().strokeBorder(PTColor.pearl.opacity(0.24), lineWidth: 0.75))
            }
            .buttonStyle(PTTactileButtonStyle())
            .accessibilityIdentifier("cast.remote")
        }
        .padding(16)
        .background(PTColor.raised, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(PTColor.ok.opacity(0.35), lineWidth: 0.75))
    }

    private func receiverCard(_ receiver: CastReceiver) -> some View {
        let status = receiverStatus(receiver)
        let isPlayingHere = !activeReceiverID.isEmpty && activeReceiverID == receiver.id
        return VStack(alignment: .leading, spacing: 10) {
            Button {
                if receiver.paired || receiver.openAuth {
                    Task { await model.selectReceiver(receiver) }
                } else {
                    pairTarget = receiver.id
                    codeFocused = true
                }
            } label: {
                HStack(spacing: 12) {
                    ZStack {
                        RoundedRectangle(cornerRadius: 11, style: .continuous)
                            .fill(isPlayingHere ? PTColor.ok.opacity(0.16) : PTColor.raised)
                        Image(systemName: "tv")
                            .font(.system(size: 18, weight: .semibold))
                            .foregroundStyle(isPlayingHere ? PTColor.ok : PTColor.ink)
                    }
                    .frame(width: 40, height: 40)

                    VStack(alignment: .leading, spacing: 2) {
                        Text(receiver.name)
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(PTColor.ink)
                            .lineLimit(1)
                        Text(status.text)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(status.color)
                            .lineLimit(1)
                    }
                    Spacer()
                    if isPlayingHere {
                        Text("ACTIVE")
                            .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                            .foregroundStyle(PTColor.ok)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(PTColor.ok.opacity(0.14), in: Capsule())
                    } else {
                        Image(systemName: "chevron.right")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PTColor.dim)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!receiver.current)
            .accessibilityIdentifier("cast.receiver.\(receiver.id)")

            if (!receiver.paired && receiver.current) || (receiver.paired && model.pendingCast != nil && receiver.current) || receiver.paired {
                HStack(spacing: 8) {
                    if !receiver.paired && receiver.current {
                        Button("Enter code") {
                            pairTarget = receiver.id
                            codeFocused = true
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PTColor.pearlInk)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(PTColor.pearl, in: Capsule())
                        .accessibilityIdentifier("cast.code.\(receiver.id)")
                    }
                    if receiver.paired && model.pendingCast != nil && receiver.current {
                        Button("Play on this TV") {
                            Task { await model.selectReceiver(receiver) }
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PTColor.pearlInk)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(PTColor.pearl, in: Capsule())
                        .accessibilityIdentifier("cast.play.\(receiver.id)")
                    }
                    if let lanMatch = lanTvCast.matchingDevice(forReceiverId: receiver.id, name: receiver.name) {
                        let isConnected = lanTvCast.session?.device.id == lanMatch.id
                        Button(isConnected ? "Remote active" : "Remote") {
                            Task { await model.connectToLanTv(lanMatch) }
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(isConnected ? PTColor.ok : PTColor.ink)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 6)
                        .background(isConnected ? PTColor.ok.opacity(0.16) : PTColor.raised, in: Capsule())
                        .overlay(Capsule().strokeBorder(isConnected ? PTColor.ok.opacity(0.45) : PTColor.line.opacity(0.6), lineWidth: 0.75))
                    }
                    Spacer()
                    if receiver.paired {
                        Button("Forget", role: .destructive) {
                            forgetTarget = receiver
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PTColor.dim)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 5)
                        .background(PTColor.raised, in: Capsule())
                        .accessibilityIdentifier("cast.forget.\(receiver.id)")
                    }
                }
            }
        }
        .padding(14)
        .background(isPlayingHere ? PTColor.raised : PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous)
                .strokeBorder(isPlayingHere ? PTColor.ok.opacity(0.5) : PTColor.line.opacity(0.6), lineWidth: 0.75)
        )
    }
}

@MainActor
struct RemoteBar: View {
    @ObservedObject var model: AppModel
    var body: some View {
        VStack(spacing: 0) {
            PTDivider()
            HStack {
                Button { model.showRemote = true } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "tv")
                            .font(.title3)
                            .foregroundStyle(PTColor.ok)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(model.session.object("state").object("entry").string("title"))
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PTColor.ink)
                                .lineLimit(1)
                            Text("\(model.session.string("receiverName")) · \(clock(model.remoteState.positionMs))")
                                .font(.caption)
                                .foregroundStyle(PTColor.dim)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("cast.remote")

                IconButton(title: model.remoteState.playing ? "Pause on TV" : "Play on TV", icon: model.remoteState.playing ? "pause.fill" : "play.fill", identifier: "remote.bar.pause") {
                    Task { await model.control("togglePlay") }
                }
                .foregroundStyle(PTColor.pearl)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(PTColor.raised)
        }
    }
}

@MainActor
struct RemoteScreen: View {
    @ObservedObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var scrubbing = false
    @State private var scrub: Double = 0
    @State private var audioIndex = ""
    @State private var subtitleIndex = ""
    @State private var volume: Double = 1
    @State private var showTvRawState = false
    private var state: PlaybackState { model.remoteState }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    if model.session.isEmpty {
                        VStack(spacing: 14) {
                            Image(systemName: "tv")
                                .font(.system(size: 32, weight: .semibold))
                                .foregroundStyle(PTColor.dim)
                            Text("No TV is playing right now.")
                                .font(.headline)
                                .foregroundStyle(PTColor.ink)
                            Button {
                                dismiss()
                                Task { @MainActor in
                                    try? await Task.sleep(nanoseconds: 250_000_000)
                                    model.chooseCast()
                                }
                            } label: {
                                Text("Choose a TV")
                                    .font(.system(size: 14, weight: .bold))
                                    .foregroundStyle(PTColor.pearlInk)
                                    .padding(.horizontal, 22)
                                    .frame(height: 44)
                                    .background(PTColor.pearl, in: Capsule())
                            }
                            .buttonStyle(PTTactileButtonStyle())
                        }
                        .frame(maxWidth: .infinity)
                        .padding(28)
                        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    } else {
                        remoteTransportConsole
                        audioSubtitlesSection
                        if state.json["volume"] is NSNumber || state.json["muted"] is NSNumber {
                            volumeSection
                        }
                        handoffSection
                        tvTelemetrySection
                    }
                }
                .padding(.horizontal, 18)
                .padding(.top, 12)
                .padding(.bottom, 28)
            }
            .background(PTColor.bg)
            .navigationTitle("TV Remote")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .accessibilityIdentifier("remote.close")
                }
            }
        }
        .onAppear { if state.json["volume"] is NSNumber { volume = state.json.number("volume") } }
        .task { await model.refreshCast() }
    }

    private var remoteTransportConsole: some View {
        let receiverName = model.session.string("receiverName")
        let title = model.session.object("state").object("entry").string("title")
        return VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 8) {
                Circle().fill(PTColor.ok).frame(width: 7, height: 7)
                Text("PLAYING ON \(receiverName.uppercased())")
                    .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                    .tracking(0.6)
                    .foregroundStyle(PTColor.ok)
                    .lineLimit(1)
                Spacer()
            }

            Text(title.isEmpty ? receiverName : title)
                .font(.system(size: 20, weight: .bold))
                .foregroundStyle(PTColor.ink)
                .lineLimit(2)

            if !state.error.isEmpty {
                Text(state.error)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(PTColor.bad)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(PTColor.bad.opacity(0.14), in: RoundedRectangle(cornerRadius: 10))
                    .accessibilityIdentifier("remote.error")
            }

            VStack(spacing: 4) {
                Slider(
                    value: Binding(
                        get: { scrubbing ? scrub : min(state.positionMs, max(1, state.durationMs)) },
                        set: { scrub = $0 }
                    ),
                    in: 0...max(1, state.durationMs)
                ) { editing in
                    scrubbing = editing
                    if editing { scrub = state.positionMs }
                    else { Task { await model.control("seek", ["positionMs": scrub]) } }
                }
                .tint(PTColor.brandHover)
                .disabled(state.durationMs <= 0)
                .accessibilityIdentifier("remote.seek")

                Text("\(clock(scrubbing ? scrub : state.positionMs)) / \(clock(state.durationMs))")
                    .font(.system(size: 12, weight: .medium, design: .monospaced))
                    .foregroundStyle(PTColor.dim)
                    .monospacedDigit()
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("remote.clock")
            }

            HStack(spacing: 22) {
                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    Task { await model.control("skip", ["deltaMs": -10000]) }
                } label: {
                    Text("-10s")
                        .font(.system(size: 14, weight: .semibold, design: .monospaced))
                        .foregroundStyle(PTColor.ink)
                        .padding(.horizontal, 18)
                        .frame(height: 46)
                        .background(PTColor.bg, in: Capsule())
                        .overlay(Capsule().strokeBorder(PTColor.line.opacity(0.7), lineWidth: 0.75))
                }
                .buttonStyle(PTTactileButtonStyle())
                .accessibilityLabel("Back 10 seconds")
                .accessibilityIdentifier("remote.skipBack")

                Button {
                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                    Task { await model.control("togglePlay") }
                } label: {
                    Image(systemName: state.playing ? "pause.fill" : "play.fill")
                        .font(.system(size: 22, weight: .bold))
                        .foregroundStyle(PTColor.pearlInk)
                        .frame(width: 60, height: 60)
                        .background(PTColor.pearl, in: Circle())
                }
                .buttonStyle(PTTactileButtonStyle())
                .accessibilityLabel(state.playing ? "Pause" : "Play")
                .accessibilityIdentifier("remote.pause")

                Button {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    Task { await model.control("skip", ["deltaMs": 10000]) }
                } label: {
                    Text("+10s")
                        .font(.system(size: 14, weight: .semibold, design: .monospaced))
                        .foregroundStyle(PTColor.ink)
                        .padding(.horizontal, 18)
                        .frame(height: 46)
                        .background(PTColor.bg, in: Capsule())
                        .overlay(Capsule().strokeBorder(PTColor.line.opacity(0.7), lineWidth: 0.75))
                }
                .buttonStyle(PTTactileButtonStyle())
                .accessibilityLabel("Forward 10 seconds")
                .accessibilityIdentifier("remote.skipForward")
            }
            .frame(maxWidth: .infinity)
            .padding(.top, 4)
        }
        .padding(18)
        .background(PTColor.raised, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(PTColor.ok.opacity(0.35), lineWidth: 0.75))
    }

    private var audioSubtitlesSection: some View {
        let audioTracks = state.tracks.filter { $0.kind == "audio" }
        let subtitleTracks = state.tracks.filter { $0.kind == "subtitle" }
        return VStack(alignment: .leading, spacing: 10) {
            PTEngravedSectionHeader(index: "01", title: "Audio & Subtitles")
            VStack(alignment: .leading, spacing: 10) {
                if !audioTracks.isEmpty {
                    ForEach(audioTracks) { track in
                        trackRowButton(track.label, id: "remote.audio.\(track.stream)") {
                            Task { await model.control("selectAudio", ["stream": track.stream]) }
                        }
                    }
                } else {
                    HStack(spacing: 8) {
                        TextField("Audio stream index", text: $audioIndex)
                            .keyboardType(.numberPad)
                            .padding(10)
                            .background(PTColor.bg, in: RoundedRectangle(cornerRadius: 10))
                            .accessibilityIdentifier("remote.audioIndex")
                        Button("Select Audio") {
                            if let stream = Int(audioIndex), stream >= 0 {
                                Task { await model.control("selectAudio", ["stream": stream]) }
                            }
                        }
                        .buttonStyle(PTPrimaryButtonStyle(compact: true))
                        .disabled(Int(audioIndex) == nil)
                        .accessibilityIdentifier("remote.audio")
                    }
                }
                trackRowButton("Audio Off", tint: PTColor.dim, id: "remote.audio.off") {
                    Task { await model.control("selectAudio", ["stream": -1]) }
                }

                Divider().overlay(PTColor.line.opacity(0.5))

                if !subtitleTracks.isEmpty {
                    ForEach(subtitleTracks) { track in
                        trackRowButton(track.label, id: "remote.subtitles.\(track.stream)") {
                            Task { await model.control("selectSubtitle", ["stream": track.stream]) }
                        }
                    }
                } else {
                    HStack(spacing: 8) {
                        TextField("Subtitle stream index", text: $subtitleIndex)
                            .keyboardType(.numberPad)
                            .padding(10)
                            .background(PTColor.bg, in: RoundedRectangle(cornerRadius: 10))
                            .accessibilityIdentifier("remote.subtitleIndex")
                        Button("Select Subtitle") {
                            if let stream = Int(subtitleIndex), stream >= 0 {
                                Task { await model.control("selectSubtitle", ["stream": stream]) }
                            }
                        }
                        .buttonStyle(PTPrimaryButtonStyle(compact: true))
                        .disabled(Int(subtitleIndex) == nil)
                        .accessibilityIdentifier("remote.subtitles")
                    }
                    Text("This TV does not report track names. Use its stream index or switch subtitles off.")
                        .font(.caption)
                        .foregroundStyle(PTColor.dim)
                }
                trackRowButton("Subtitles Off", tint: PTColor.dim, id: "remote.subtitles.off") {
                    Task { await model.control("selectSubtitle", ["stream": -1]) }
                }
            }
            .padding(14)
            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous).strokeBorder(PTColor.line.opacity(0.6), lineWidth: 0.75))
        }
    }

    private var volumeSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            PTEngravedSectionHeader(index: "02", title: "Volume")
            HStack(spacing: 12) {
                Button {
                    Task { await model.control("volume", ["muted": !state.json.flag("muted")]) }
                } label: {
                    Image(systemName: state.json.flag("muted") ? "speaker.slash.fill" : "speaker.wave.2.fill")
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(state.json.flag("muted") ? PTColor.warn : PTColor.ink)
                        .frame(width: 40, height: 40)
                        .background(PTColor.raised, in: Circle())
                }
                .buttonStyle(PTTactileButtonStyle())
                .accessibilityLabel(state.json.flag("muted") ? "Unmute" : "Mute")
                .accessibilityIdentifier("remote.mute")

                Slider(value: $volume, in: 0...1) { editing in
                    if !editing { Task { await model.control("volume", ["volume": volume]) } }
                }
                .tint(PTColor.brandHover)
                .accessibilityIdentifier("remote.volume")
            }
            .padding(14)
            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous).strokeBorder(PTColor.line.opacity(0.6), lineWidth: 0.75))
        }
    }

    private var handoffSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            PTEngravedSectionHeader(index: "03", title: "Playback Location")
            VStack(spacing: 8) {
                Button {
                    Task { await model.transferBack() }
                } label: {
                    Label("Switch to this iPhone", systemImage: "iphone")
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(PTColor.pearlInk)
                        .frame(maxWidth: .infinity)
                        .frame(height: 44)
                        .background(PTColor.pearl, in: Capsule())
                }
                .buttonStyle(PTTactileButtonStyle())
                .accessibilityIdentifier("remote.switchLocal")

                HStack(spacing: 10) {
                    Button {
                        Task { await model.stopCast(stopPlayback: false) }
                    } label: {
                        Text("Leave playing on TV")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(PTColor.ink)
                            .frame(maxWidth: .infinity)
                            .frame(height: 40)
                            .background(PTColor.surface, in: Capsule())
                            .overlay(Capsule().strokeBorder(PTColor.line.opacity(0.65), lineWidth: 0.75))
                    }
                    .buttonStyle(PTTactileButtonStyle())
                    .accessibilityIdentifier("remote.detach")

                    Button {
                        Task { await model.stopCast(stopPlayback: true) }
                    } label: {
                        Text("Stop")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(PTColor.bad)
                            .frame(maxWidth: .infinity)
                            .frame(height: 40)
                            .background(PTColor.bad.opacity(0.14), in: Capsule())
                            .overlay(Capsule().strokeBorder(PTColor.bad.opacity(0.35), lineWidth: 0.75))
                    }
                    .buttonStyle(PTTactileButtonStyle())
                    .accessibilityIdentifier("remote.stop")
                }
            }
        }
    }

    private var tvTelemetrySection: some View {
        VStack(alignment: .leading, spacing: 10) {
            PTEngravedSectionHeader(index: "04", title: "TV Node Telemetry")
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 12) {
                    telemetryMetric("PEERS", "\(Int(state.json.number("p2pPeers")))")
                    telemetryMetric("CACHED", bytes(state.json.number("cachedBytes")))
                    telemetryMetric("SEEDING", state.json.flag("seeding") ? "YES" : "NO")
                }
                DisclosureGroup("Raw TV State", isExpanded: $showTvRawState) {
                    Text(jsonText(state.json))
                        .font(.caption2.monospaced())
                        .foregroundStyle(PTColor.dim)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.top, 6)
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(PTColor.dim)
            }
            .padding(14)
            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous).strokeBorder(PTColor.line.opacity(0.6), lineWidth: 0.75))
        }
    }

    private func trackRowButton(_ label: String, tint: Color = PTColor.ink, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack {
                Text(label)
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(tint)
                    .lineLimit(1)
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(PTColor.dim)
            }
            .padding(.horizontal, 12)
            .frame(height: 38)
            .background(PTColor.bg, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(PTTactileButtonStyle())
        .accessibilityIdentifier(id)
    }

    private func telemetryMetric(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                .foregroundStyle(PTColor.dim)
            Text(value)
                .font(.system(size: 13.5, weight: .bold, design: .monospaced))
                .foregroundStyle(PTColor.ink)
                .monospacedDigit()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
