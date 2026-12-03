import SwiftUI
import UIKit

/// Live-switchable iOS Bottom Experience Lab mirroring Android's 3 flagship instruments
/// with native iOS 26 Liquid Glass (`.adaptiveGlass`) and spring physics:
/// - Option A: Optical Loupe (fused 60pt glass bar when playing + detached circular P2P utility puck)
/// - Option B: Hi-Fi Monolith (bezel-concentric deck + inline scrubbing groove + in-place utility morph)
/// - Option C: Kinetic Pendulum (minimal corner anchor + compact 2x2 rooms + Add/Cast/Settings footer)
@MainActor
struct PearlOrbNavigator: View {
    @ObservedObject var model: AppModel
    @ObservedObject var music: MusicController
    @ObservedObject private var lab = PTNavbarLabState.shared
    @Binding var expanded: Bool
    let onSelectRoom: (Room) -> Void
    let onOpenMenu: () -> Void

    private let primaryTabs: [Room] = [.home, .watch, .listen, .search]

    private var hasCast: Bool { !model.session.isEmpty }
    private var hasMusic: Bool { music.hasQueue && music.currentTrack != nil }
    private var hasLiveCompanion: Bool { hasMusic || hasCast }
    private var menuBadgeActive: Bool { hasCast || model.hasActiveJobs }
    private var peerCount: Int { model.networkSnapshot.totalPeers }

    private var musicProgress: Double {
        guard hasMusic, music.durationMs > 0 else { return 0 }
        return min(max(music.positionMs / music.durationMs, 0), 1)
    }

    var body: some View {
        switch lab.style {
        case .opticalLoupe:
            opticalLoupeView
        case .hiFiMonolith:
            hiFiMonolithView
        case .kineticPendulum:
            kineticPendulumView
        }
    }

    // MARK: - Option A: The Optical Loupe (Liquid Glass + Fused 60pt Music Bar)

    @State private var loupeUnfurled = false

    private var opticalLoupeView: some View {
        VStack(spacing: 10) {
            if expanded {
                utilityFourUpCard
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }

            AdaptiveGlassContainer(spacing: 10) {
                HStack(spacing: 10) {
                    let showFullRooms = !hasLiveCompanion || loupeUnfurled
                    ZStack(alignment: .bottom) {
                        if showFullRooms {
                            HStack(spacing: 2) {
                                ForEach(primaryTabs, id: \.self) { room in
                                    let selected = isRoomSelected(room)
                                    Button {
                                        loupeUnfurled = false
                                        expanded = false
                                        onSelectRoom(room)
                                    } label: {
                                        VStack(spacing: 3) {
                                            Image(systemName: selected ? room.activeIcon : room.icon)
                                                .font(.system(size: 16.5, weight: selected ? .semibold : .regular))
                                            Text(room == .search ? "Find" : room.label)
                                                .font(.caption2.weight(selected ? .semibold : .medium))
                                                .lineLimit(1)
                                        }
                                        .foregroundStyle(selected ? PTColor.pearlInk : PTColor.dim)
                                        .frame(maxWidth: .infinity)
                                        .frame(height: 48)
                                        .background {
                                            if selected {
                                                Capsule().fill(PTColor.pearl)
                                            }
                                        }
                                        .contentShape(Capsule())
                                    }
                                    .buttonStyle(PTTactileButtonStyle())
                                    .accessibilityLabel(room == .search ? "Find" : room.label)
                                    .accessibilityAddTraits(selected ? .isSelected : [])
                                    .accessibilityIdentifier("nav.\(room.rawValue)")
                                }
                            }
                            .padding(4)
                        } else {
                            // Fused 60pt bar: [Room Lens] | [Art + Title + Play + Skip + Close]
                            HStack(spacing: 8) {
                                Button {
                                    withAnimation(.spring(response: 0.28, dampingFraction: 0.80)) {
                                        loupeUnfurled = true
                                    }
                                } label: {
                                    ZStack {
                                        Circle().fill(PTColor.pearl)
                                        Image(systemName: activeRoom.activeIcon)
                                            .font(.system(size: 16, weight: .semibold))
                                            .foregroundStyle(PTColor.pearlInk)
                                    }
                                    .frame(width: 44, height: 44)
                                }
                                .buttonStyle(PTTactileButtonStyle())
                                .accessibilityLabel("Switch room (\(activeRoom.label))")

                                if hasMusic, let track = music.currentTrack {
                                    fusedMusicStrip(track: track)
                                } else if hasCast {
                                    fusedCastStrip
                                }
                            }
                            .padding(.horizontal, 6)
                            .accessibilityElement(children: .contain)
                            .accessibilityIdentifier("music.dock")
                        }

                        if hasMusic && !showFullRooms && musicProgress > 0 {
                            GeometryReader { geo in
                                Capsule()
                                    .fill(PTColor.brandHover)
                                    .frame(width: max(8, geo.size.width * musicProgress), height: 2)
                            }
                            .frame(height: 2)
                            .padding(.horizontal, 20)
                            .padding(.bottom, 2)
                        }
                    }
                    .frame(height: hasLiveCompanion && !loupeUnfurled ? 60 : 56)
                    .adaptiveGlass(in: Capsule(), interactive: true)
                    .shadow(color: .black.opacity(0.42), radius: 16, y: 8)

                    // Detached 52pt Circular P2P Utility Puck
                    Button {
                        withAnimation(.spring(response: 0.28, dampingFraction: 0.80)) {
                            expanded.toggle()
                        }
                    } label: {
                        ZStack {
                            Circle()
                                .strokeBorder(
                                    hasCast ? PTColor.ok : (menuBadgeActive ? PTColor.brandHover : (peerCount > 0 ? PTColor.ok.opacity(0.6) : PTColor.line)),
                                    lineWidth: 1.5
                                )
                            Image(systemName: expanded ? "xmark" : "ellipsis")
                                .font(.system(size: 17, weight: .semibold))
                                .foregroundStyle(expanded ? PTColor.pearlInk : PTColor.ink)
                        }
                        .frame(width: 52, height: 52)
                        .background {
                            if expanded {
                                Circle().fill(PTColor.pearl)
                            }
                        }
                        .contentShape(Circle())
                    }
                    .buttonStyle(PTTactileButtonStyle())
                    .adaptiveGlass(in: Circle(), interactive: true)
                    .shadow(color: .black.opacity(0.42), radius: 16, y: 8)
                    .accessibilityLabel("Menu")
                    .accessibilityIdentifier(PTContractID.navMenu)
                }
            }
        }
        .onChange(of: hasLiveCompanion) { _, live in
            if !live { loupeUnfurled = false }
        }
    }

    // MARK: - Option B: The Hi-Fi Monolith (Unified Chassis + Scrubbing Groove)

    @State private var mediaTucked = false
    @State private var scrubbingGroove = false
    @State private var scrubFraction: Double = 0

    private var hiFiMonolithView: some View {
        let shape = RoundedRectangle(cornerRadius: 26, style: .continuous)
        return VStack(spacing: 0) {
            // Precision top status filament / tap to morph utilities in place
            Button {
                withAnimation(.spring(response: 0.28, dampingFraction: 0.80)) {
                    expanded.toggle()
                }
            } label: {
                Capsule()
                    .fill(expanded ? PTColor.pearl : (menuBadgeActive ? PTColor.brandHover : (peerCount > 0 ? PTColor.ok.opacity(0.8) : PTColor.line)))
                    .frame(width: 34, height: 3)
                    .frame(maxWidth: .infinity)
                    .frame(height: 18)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if expanded {
                VStack(spacing: 8) {
                    discoverQuickRow
                    utilityFourUpRow
                    Divider().overlay(PTColor.line)
                }
                .padding(.horizontal, 10)
                .padding(.bottom, 8)
                .transition(.opacity)
            }

            if hasLiveCompanion && !mediaTucked && !expanded {
                VStack(spacing: 0) {
                    Group {
                        if hasMusic, let track = music.currentTrack {
                            fusedMusicStrip(track: track)
                                .padding(.horizontal, 10)
                                .frame(height: 48)
                                .accessibilityElement(children: .contain)
                                .accessibilityIdentifier("music.dock")
                        } else if hasCast {
                            fusedCastStrip
                                .padding(.horizontal, 10)
                                .frame(height: 44)
                        }
                    }

                    // Inline Scrubbing Groove (18pt touch target, 2pt visual filament swells to 24pt on drag)
                    if hasMusic, music.durationMs > 0 {
                        let dur = music.durationMs
                        let displayFrac = scrubbingGroove ? scrubFraction : musicProgress
                        GeometryReader { geo in
                            ZStack(alignment: .leading) {
                                Capsule()
                                    .fill(PTColor.raised)
                                    .frame(height: scrubbingGroove ? 8 : 2.5)
                                Capsule()
                                    .fill(scrubbingGroove ? PTColor.pearl : PTColor.brandHover)
                                    .frame(width: max(6, geo.size.width * displayFrac), height: scrubbingGroove ? 8 : 2.5)
                            }
                            .frame(maxWidth: .infinity, maxHeight: .infinity)
                            .contentShape(Rectangle())
                            .gesture(
                                DragGesture(minimumDistance: 2)
                                    .onChanged { val in
                                        if !scrubbingGroove {
                                            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                                            withAnimation(.spring(response: 0.22, dampingFraction: 0.74)) {
                                                scrubbingGroove = true
                                            }
                                        }
                                        scrubFraction = min(max(val.location.x / max(geo.size.width, 1), 0), 1)
                                    }
                                    .onEnded { _ in
                                        music.seek(dur * scrubFraction)
                                        withAnimation(.spring(response: 0.24, dampingFraction: 0.78)) {
                                            scrubbingGroove = false
                                        }
                                    }
                            )
                        }
                        .frame(height: scrubbingGroove ? 24 : 16)
                        .padding(.horizontal, 14)
                    } else {
                        Divider().overlay(PTColor.line.opacity(0.6)).padding(.horizontal, 12)
                    }
                }
            }

            // Always-visible 4-room hardware rail + right utility / untuck key
            HStack(spacing: 6) {
                HStack(spacing: 2) {
                    ForEach(primaryTabs, id: \.self) { room in
                        let selected = isRoomSelected(room)
                        Button {
                            expanded = false
                            onSelectRoom(room)
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: selected ? room.activeIcon : room.icon)
                                    .font(.system(size: 15.5, weight: selected ? .semibold : .regular))
                                if selected {
                                    Text(room == .search ? "Find" : room.label)
                                        .font(.system(size: 12, weight: .semibold))
                                        .lineLimit(1)
                                }
                            }
                            .foregroundStyle(selected ? PTColor.pearlInk : PTColor.dim)
                            .frame(maxWidth: .infinity)
                            .frame(height: 40)
                            .background {
                                if selected {
                                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                                        .fill(PTColor.pearl)
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(PTTactileButtonStyle())
                        .accessibilityLabel(room == .search ? "Find" : room.label)
                        .accessibilityAddTraits(selected ? .isSelected : [])
                        .accessibilityIdentifier("nav.\(room.rawValue)")
                    }
                }
                .padding(3)
                .background(PTColor.bg.opacity(0.65), in: RoundedRectangle(cornerRadius: 15, style: .continuous))

                if hasLiveCompanion && mediaTucked {
                    Button {
                        withAnimation(.spring(response: 0.26, dampingFraction: 0.78)) {
                            mediaTucked = false
                        }
                    } label: {
                        ZStack {
                            Circle().fill(PTColor.raised)
                            if let track = music.currentTrack {
                                SongArtworkThumbnail(
                                    hue: track.hue,
                                    seed: track.seed,
                                    monogram: track.monogramText,
                                    artURL: model.discoverImageURL(track.artURL),
                                    cornerRadius: 16
                                )
                                .frame(width: 34, height: 34)
                            } else {
                                Image(systemName: "tv.fill")
                                    .font(.system(size: 16, weight: .semibold))
                                    .foregroundStyle(PTColor.ok)
                            }
                        }
                        .frame(width: 44, height: 44)
                    }
                    .buttonStyle(PTTactileButtonStyle())
                    .accessibilityLabel("Show playback controls")
                } else {
                    Button {
                        withAnimation(.spring(response: 0.28, dampingFraction: 0.80)) {
                            expanded.toggle()
                        }
                    } label: {
                        ZStack {
                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                .fill(expanded ? PTColor.pearl : PTColor.raised)
                            Image(systemName: expanded ? "xmark" : "ellipsis")
                                .font(.system(size: 17, weight: .semibold))
                                .foregroundStyle(expanded ? PTColor.pearlInk : PTColor.ink)
                        }
                        .frame(width: 44, height: 44)
                    }
                    .buttonStyle(PTTactileButtonStyle())
                    .accessibilityLabel("Menu")
                    .accessibilityIdentifier(PTContractID.navMenu)
                }
            }
            .padding(.horizontal, 8)
            .padding(.top, 4)
            .padding(.bottom, 8)
        }
        .background(PTColor.surface, in: shape)
        .overlay(shape.strokeBorder(PTColor.line.opacity(0.75), lineWidth: 0.75))
        .shadow(color: .black.opacity(0.46), radius: 22, y: 10)
        .onChange(of: hasLiveCompanion) { _, live in
            if !live { mediaTucked = false }
        }
    }

    // MARK: - Option C: The Kinetic Pendulum (Minimal Corner Anchor + Trimmed Fan)

    private var kineticPendulumView: some View {
        let onRight = lab.pendulumOnRight
        return VStack(alignment: onRight ? .trailing : .leading, spacing: 10) {
            if expanded {
                VStack(spacing: 10) {
                    LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
                        ForEach(primaryTabs, id: \.self) { room in
                            let selected = isRoomSelected(room)
                            Button {
                                expanded = false
                                onSelectRoom(room)
                            } label: {
                                HStack(spacing: 8) {
                                    Image(systemName: selected ? room.activeIcon : room.icon)
                                        .font(.system(size: 15, weight: .semibold))
                                        .foregroundStyle(selected ? PTColor.pearlInk : PTColor.dim)
                                    Text(room == .search ? "Find" : room.label)
                                        .font(.system(size: 13, weight: .semibold))
                                        .foregroundStyle(selected ? PTColor.pearlInk : PTColor.ink)
                                        .lineLimit(1)
                                    Spacer(minLength: 0)
                                }
                                .padding(.horizontal, 12)
                                .frame(height: 44)
                                .background(selected ? PTColor.pearl : PTColor.surface, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                            }
                            .buttonStyle(PTTactileButtonStyle())
                            .accessibilityIdentifier("nav.\(room.rawValue)")
                        }
                    }

                    discoverQuickRow

                    Divider().overlay(PTColor.line)

                    // Trimmed 3-action footer (Node HUD is in the top bar; handedness is in Settings -> Media)
                    HStack(spacing: 8) {
                        pendulumChip(icon: "plus", label: "Add", tint: PTColor.ink) {
                            expanded = false
                            model.showAdd = true
                        }
                        pendulumChip(icon: hasCast ? "tv.fill" : "tv", label: "Cast", tint: hasCast ? PTColor.ok : PTColor.ink) {
                            expanded = false
                            if hasCast { model.showRemote = true } else { model.showCast = true }
                        }
                        pendulumChip(icon: "gearshape.fill", label: "Settings", tint: PTColor.ink, id: PTContractID.librarySettings) {
                            expanded = false
                            model.showSettings = true
                        }
                    }
                }
                .padding(12)
                .frame(maxWidth: 300)
                .background(PTColor.raised, in: RoundedRectangle(cornerRadius: 22, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).strokeBorder(PTColor.line, lineWidth: 0.75))
                .shadow(color: .black.opacity(0.45), radius: 22, y: 10)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }

            if !hasLiveCompanion {
                Button {
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.80)) {
                        expanded.toggle()
                    }
                } label: {
                    HStack(spacing: 10) {
                        ZStack {
                            Circle().fill(PTColor.pearl)
                            Image(systemName: expanded ? "xmark" : activeRoom.activeIcon)
                                .font(.system(size: 16, weight: .semibold))
                                .foregroundStyle(PTColor.pearlInk)
                        }
                        .frame(width: 38, height: 38)

                        Text(activeRoom == .search ? "Find" : activeRoom.label)
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(PTColor.ink)
                    }
                    .padding(.leading, 8)
                    .padding(.trailing, 16)
                    .frame(height: 54)
                    .adaptiveGlass(in: Capsule(), interactive: true)
                    .shadow(color: .black.opacity(0.42), radius: 16, y: 8)
                }
                .buttonStyle(PTTactileButtonStyle())
                .accessibilityLabel("Navigation: \(activeRoom.label)")
                .accessibilityIdentifier(PTContractID.navMenu)
            } else {
                HStack(spacing: 8) {
                    Button {
                        withAnimation(.spring(response: 0.28, dampingFraction: 0.80)) {
                            expanded.toggle()
                        }
                    } label: {
                        ZStack {
                            Circle().fill(PTColor.pearl)
                            Image(systemName: expanded ? "xmark" : activeRoom.activeIcon)
                                .font(.system(size: 16, weight: .semibold))
                                .foregroundStyle(PTColor.pearlInk)
                        }
                        .frame(width: 40, height: 40)
                    }
                    .buttonStyle(PTTactileButtonStyle())
                    .accessibilityLabel("Menu")
                    .accessibilityIdentifier(PTContractID.navMenu)

                    if hasMusic, let track = music.currentTrack {
                        fusedMusicStrip(track: track)
                            .accessibilityElement(children: .contain)
                            .accessibilityIdentifier("music.dock")
                    } else if hasCast {
                        fusedCastStrip
                    }
                }
                .padding(.horizontal, 6)
                .frame(maxWidth: 310)
                .frame(height: 56)
                .adaptiveGlass(in: Capsule(), interactive: true)
                .shadow(color: .black.opacity(0.42), radius: 18, y: 8)
            }
        }
        .frame(maxWidth: .infinity, alignment: onRight ? .trailing : .leading)
    }

    // MARK: - Shared Fused Music / Cast / Utility Components

    private func fusedMusicStrip(track: TrackRow) -> some View {
        HStack(spacing: 8) {
            Button { model.showMusicPlayer = true } label: {
                HStack(spacing: 9) {
                    SongArtworkThumbnail(
                        hue: track.hue,
                        seed: track.seed,
                        monogram: track.monogramText,
                        artURL: model.discoverImageURL(track.artURL),
                        cornerRadius: 8
                    )
                    .frame(width: 36, height: 36)

                    VStack(alignment: .leading, spacing: 1) {
                        Text(track.title)
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(PTColor.ink)
                            .lineLimit(1)
                        Text(track.artist.isEmpty ? (track.albumTitle.isEmpty ? "Now Playing" : track.albumTitle) : track.artist)
                            .font(.system(size: 11))
                            .foregroundStyle(music.pausedForVideo ? PTColor.warn : PTColor.dim)
                            .lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Open player, \(track.title)")
            .accessibilityIdentifier("music.dock.open")

            if hasCast {
                Button { model.showRemote = true } label: {
                    Image(systemName: "tv.fill")
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundStyle(PTColor.ok)
                        .frame(width: 28, height: 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("TV remote")
                .accessibilityIdentifier(PTContractID.castRemote)
            }

            Button { music.togglePlayPause() } label: {
                Image(systemName: music.isPlaying ? "pause.fill" : "play.fill")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(PTColor.pearl)
                    .frame(width: 34, height: 36)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(music.isPlaying ? "Pause" : "Play")
            .accessibilityIdentifier("music.dock.play")

            Button { music.next() } label: {
                Image(systemName: "forward.fill")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(PTColor.ink)
                    .frame(width: 30, height: 36)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Next track")

            Button {
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                music.stop()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(PTColor.dim)
                    .frame(width: 30, height: 36)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close mini player")
            .accessibilityIdentifier("music.dock.close")
        }
    }

    private var fusedCastStrip: some View {
        Button { model.showRemote = true } label: {
            HStack(spacing: 8) {
                Circle().fill(PTColor.ok).frame(width: 7, height: 7)
                VStack(alignment: .leading, spacing: 1) {
                    Text(model.session.string("title").isEmpty ? "Casting to TV" : model.session.string("title"))
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(PTColor.ink)
                        .lineLimit(1)
                    Text("Tap to open remote")
                        .font(.system(size: 11))
                        .foregroundStyle(PTColor.ok)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                Image(systemName: "tv.fill")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(PTColor.ok)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("TV remote")
        .accessibilityIdentifier(PTContractID.castRemote)
    }

    private var discoverQuickRow: some View {
        let selected = model.room == .discover
        return Button {
            expanded = false
            onSelectRoom(.discover)
        } label: {
            HStack(spacing: 8) {
                Image(systemName: selected ? Room.discover.activeIcon : Room.discover.icon)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(selected ? PTColor.pearlInk : PTColor.brandHover)
                Text("Discover Catalog")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(selected ? PTColor.pearlInk : PTColor.ink)
                Spacer()
                Image(systemName: "chevron.right")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(selected ? PTColor.pearlInk.opacity(0.75) : PTColor.dim)
            }
            .padding(.horizontal, 12)
            .frame(height: 38)
            .background(selected ? PTColor.pearl : PTColor.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
        .buttonStyle(PTTactileButtonStyle())
        .accessibilityIdentifier("nav.discover")
    }

    private var utilityFourUpCard: some View {
        VStack(spacing: 8) {
            discoverQuickRow
            utilityFourUpRow
        }
        .padding(10)
        .background(PTColor.raised, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(PTColor.line, lineWidth: 0.75))
        .shadow(color: .black.opacity(0.42), radius: 20, y: 8)
    }

    private var utilityFourUpRow: some View {
        HStack(spacing: 8) {
            utilityPad(icon: hasCast ? "tv.fill" : "tv", label: "Cast", tint: hasCast ? PTColor.ok : PTColor.ink) {
                expanded = false
                if hasCast { model.showRemote = true } else { model.showCast = true }
            }
            utilityPad(icon: "plus", label: "Add", tint: PTColor.ink) {
                expanded = false
                model.showAdd = true
            }
            utilityPad(icon: "antenna.radiowaves.left.and.right", label: peerCount > 0 ? "\(peerCount) peers" : "Node", tint: peerCount > 0 ? PTColor.ok : PTColor.brandHover, id: PTContractID.libraryHood) {
                expanded = false
                model.showDiagnostics = true
            }
            utilityPad(icon: "gearshape.fill", label: "Settings", tint: PTColor.ink, id: PTContractID.librarySettings) {
                expanded = false
                model.showSettings = true
            }
        }
    }

    private func utilityPad(icon: String, label: String, tint: Color, id: String? = nil, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 5) {
                Image(systemName: icon)
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(tint)
                Text(label)
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(PTColor.ink)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity)
            .frame(height: 54)
            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(PTTactileButtonStyle())
        .modifier(OptionalAccessibilityId(id: id))
    }

    private func pendulumChip(icon: String, label: String, tint: Color, id: String? = nil, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Image(systemName: icon)
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(tint)
                Text(label)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(PTColor.ink)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity)
            .frame(height: 38)
            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
        }
        .buttonStyle(PTTactileButtonStyle())
        .modifier(OptionalAccessibilityId(id: id))
    }

    private var activeRoom: Room {
        model.room == .discover ? .search : model.room
    }

    private func isRoomSelected(_ room: Room) -> Bool {
        model.room == room || (room == .search && model.room == .discover)
    }
}

private struct OptionalAccessibilityId: ViewModifier {
    let id: String?
    func body(content: Content) -> some View {
        if let id {
            content.accessibilityIdentifier(id)
        } else {
            content
        }
    }
}
