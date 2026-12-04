import SwiftUI

enum AppRoute: Hashable {
    case album(String)
    case artist(String)
    case title(String)
    case shelf(String)
    case likedSongs
    case catalogTitle(String, String)
    case catalogShelf(id: String, title: String, type: String, list: String, genre: String)
    case creatorChannel(url: String, source: String, name: String, creatorId: String)
}

extension Dictionary where Key == String, Value == Any {
    var selfKey: String { string("key") }
}

@MainActor
struct MainShellView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var music: MusicController
    @State private var path = NavigationPath()
    @State private var showMenu = false
    @State private var navExpanded = false

    private let primaryTabs: [Room] = [.home, .watch, .listen, .search]

    var body: some View {
        NavigationStack(path: $path) {
            ZStack(alignment: .top) {
                roomContent
                    .frame(maxWidth: .infinity, maxHeight: .infinity)

                if model.room == .home {
                    floatingTopHeader
                }
            }
            .background(PTColor.bg)
            .toolbar(.hidden, for: .navigationBar)
            .navigationDestination(for: AppRoute.self) { route in
                switch route {
                case .album(let key):
                    AlbumScreen(albumKey: key, model: model, music: music) { path.append($0) }
                case .artist(let name):
                    ArtistScreen(artistName: name, model: model, music: music) { path.append($0) }
                case .title(let key):
                    TitleScreen(tileKey: key, model: model, onNavigate: { path.append($0) })
                case .shelf(let peer):
                    ShelfScreen(peer: peer, model: model)
                case .likedSongs:
                    LikedSongsScreen(model: model, music: music) { path.append($0) }
                case .catalogTitle(let imdbId, let type):
                    CatalogTitleDetailScreen(imdbId: imdbId, mediaType: type, model: model, onNavigate: { path.append($0) })
                case .catalogShelf(let id, let title, let type, let list, let genre):
                    CatalogShelfBrowseScreen(
                        shelfId: id,
                        title: title,
                        mediaType: type,
                        initialList: list,
                        genre: genre,
                        model: model
                    ) { path.append($0) }
                case .creatorChannel(let url, let source, let name, let creatorId):
                    CreatorChannelScreen(
                        channelURL: url,
                        source: source,
                        initialName: name,
                        creatorId: creatorId,
                        model: model
                    )
                }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            PearlOrbNavigator(
                model: model,
                music: music,
                expanded: $navExpanded,
                onSelectRoom: { room in
                    if model.room == room {
                        if !path.isEmpty { path = NavigationPath() }
                        if room == .search { model.searchAutoFocus = true }
                    } else {
                        model.room = room
                        if room == .search { model.searchAutoFocus = true }
                    }
                },
                onOpenMenu: { showMenu = true }
            )
            .padding(.horizontal, 14)
            .padding(.bottom, 6)
            .background(
                LinearGradient(
                    stops: [
                        .init(color: PTColor.bg.opacity(0.0), location: 0.0),
                        .init(color: PTColor.bg.opacity(0.72), location: 0.55),
                        .init(color: PTColor.bg.opacity(0.95), location: 1.0)
                    ],
                    startPoint: .top,
                    endPoint: .bottom
                )
                .ignoresSafeArea(edges: .bottom)
                .allowsHitTesting(false)
            )
        }
        .sheet(isPresented: $showMenu) {
            CinemaMenuSheet(model: model)
        }
        .onChange(of: model.room) { _, _ in
            if !path.isEmpty { path = NavigationPath() }
            navExpanded = false
        }
    }

    private var floatingTopHeader: some View {
        let snap = model.networkSnapshot
        return HStack(spacing: 10) {
            Button { model.showDiagnostics = true } label: {
                HStack(spacing: 8) {
                    PTPearTubeLogoMark(size: 20)
                    Text("PearTube")
                        .font(.headline.weight(.bold))
                        .tracking(-0.3)
                        .foregroundStyle(PTColor.ink)
                        .lineLimit(1)
                    Circle()
                        .fill(snap.totalPeers > 0 ? PTColor.ok : PTColor.warn)
                        .frame(width: 6, height: 6)
                    if model.busy {
                        ProgressView()
                            .controlSize(.mini)
                            .tint(PTColor.brandHover)
                    }
                }
                .padding(.horizontal, 11)
                .padding(.vertical, 6)
                .adaptiveGlass(in: Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("PearTube status, \(plural(snap.totalPeers, "peer", "peers"))")
            .accessibilityIdentifier(PTContractID.libraryHood)

            Spacer(minLength: 8)

            if model.hasActiveJobs {
                Button { model.showAdd = true } label: {
                    HStack(spacing: 6) {
                        ProgressView()
                            .controlSize(.mini)
                            .tint(PTColor.brandRing)
                        Text(model.activeJobs.count > 1 ? "Adding \(model.activeJobs.count)…" : "Adding…")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PTColor.ink)
                            .lineLimit(1)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .adaptiveGlass(in: Capsule(), tint: PTColor.brand.opacity(0.25))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Adding to library")
                .accessibilityIdentifier("library.adding")
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 4)
        .padding(.bottom, 6)
    }

    @ViewBuilder
    private var roomContent: some View {
        switch model.room {
        case .home:
            HomeScreen(model: model, music: music) { path.append($0) }
        case .listen:
            ListenScreen(model: model, music: music) { path.append($0) }
        case .watch:
            WatchScreen(model: model) { path.append($0) }
        case .discover:
            DiscoverScreen(model: model) { path.append($0) }
        case .search:
            SearchScreen(model: model, music: music) { path.append($0) }
        }
    }

    private var floatingBottomBar: some View {
        let menuBadgeActive = !model.session.isEmpty || model.hasActiveJobs
        return AdaptiveGlassContainer(spacing: 10) {
            HStack(spacing: 10) {
                HStack(spacing: 2) {
                    ForEach(primaryTabs, id: \.self) { room in
                        let selected = model.room == room || (room == .search && model.room == .discover)
                        Button {
                            if model.room == room {
                                if !path.isEmpty { path = NavigationPath() }
                            } else {
                                model.room = room
                            }
                        } label: {
                            VStack(spacing: 3) {
                                Image(systemName: selected ? room.activeIcon : room.icon)
                                    .font(.system(size: 17, weight: selected ? .semibold : .regular))
                                Text(room == .search ? "Find" : room.label)
                                    .font(.caption2.weight(selected ? .semibold : .medium))
                                    .lineLimit(1)
                            }
                            .foregroundStyle(selected ? PTColor.pearl : PTColor.dim)
                            .frame(maxWidth: .infinity)
                            .frame(height: 48)
                            .background {
                                if selected {
                                    Capsule()
                                        .fill(Color.white.opacity(0.13))
                                }
                            }
                            .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(room == .search ? "Find" : room.label)
                        .accessibilityAddTraits(selected ? .isSelected : [])
                        .accessibilityIdentifier("nav.\(room.rawValue)")
                        .contextMenu {
                            tabHoldMenu(for: room)
                        }
                    }
                }
                .padding(4)
                .frame(height: 56)
                .adaptiveGlass(in: Capsule(), interactive: true)
                .shadow(color: .black.opacity(0.42), radius: 16, y: 8)

                Button { showMenu = true } label: {
                    ZStack(alignment: .topTrailing) {
                        Image(systemName: "line.3.horizontal")
                            .font(.system(size: 18, weight: .semibold))
                            .foregroundStyle(PTColor.ink)
                            .frame(width: 56, height: 56)
                        if menuBadgeActive {
                            Circle()
                                .fill(!model.session.isEmpty ? PTColor.ok : PTColor.brandHover)
                                .frame(width: 8, height: 8)
                                .offset(x: -11, y: 12)
                        }
                    }
                    .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .adaptiveGlass(in: Circle(), interactive: true)
                .shadow(color: .black.opacity(0.42), radius: 16, y: 8)
                .accessibilityLabel("Menu")
                .accessibilityIdentifier(PTContractID.navMenu)
            }
        }
    }

    @ViewBuilder
    private func tabHoldMenu(for room: Room) -> some View {
        switch room {
        case .home:
            Button {
                model.room = .home
                path = NavigationPath()
                path.append(AppRoute.likedSongs)
            } label: {
                Label("Liked Songs", systemImage: "heart.fill")
            }
            Button {
                model.showAdd = true
            } label: {
                Label("Add to library", systemImage: "plus.circle")
            }
            Button {
                model.showSettings = true
            } label: {
                Label("Settings", systemImage: "gearshape")
            }

        case .watch:
            Button {
                model.watchKindFilter = .all
                model.room = .watch
                path = NavigationPath()
            } label: {
                Label("All Video", systemImage: "film")
            }
            Button {
                model.watchKindFilter = .movies
                model.room = .watch
                path = NavigationPath()
            } label: {
                Label("Movies", systemImage: "movieclapper")
            }
            Button {
                model.watchKindFilter = .series
                model.room = .watch
                path = NavigationPath()
            } label: {
                Label("TV Shows", systemImage: "tv")
            }
            Button {
                model.watchKindFilter = .clips
                model.room = .watch
                path = NavigationPath()
            } label: {
                Label("Clips", systemImage: "play.rectangle")
            }

        case .listen:
            Button {
                model.room = .listen
                path = NavigationPath()
                path.append(AppRoute.likedSongs)
            } label: {
                Label("Liked Songs", systemImage: "heart.fill")
            }
            Button {
                model.listenSection = .forYou
                model.room = .listen
                path = NavigationPath()
            } label: {
                Label("For You", systemImage: "sparkles")
            }
            Button {
                model.listenSection = .albums
                model.room = .listen
                path = NavigationPath()
            } label: {
                Label("Albums", systemImage: "square.stack")
            }
            Button {
                model.listenSection = .artists
                model.room = .listen
                path = NavigationPath()
            } label: {
                Label("Artists", systemImage: "person.2")
            }
            Button {
                model.listenSection = .tracks
                model.room = .listen
                path = NavigationPath()
            } label: {
                Label("Tracks", systemImage: "music.note")
            }

        case .search, .discover:
            Button {
                model.openSearch()
            } label: {
                Label("Search library & web", systemImage: "magnifyingglass")
            }
            Button {
                model.room = .discover
                path = NavigationPath()
            } label: {
                Label("Discover catalogs", systemImage: "safari")
            }
            Button {
                model.showAdd = true
            } label: {
                Label("Add link", systemImage: "plus.circle")
            }
        }
    }
}
