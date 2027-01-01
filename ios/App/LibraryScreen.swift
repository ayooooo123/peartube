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
}

@MainActor
struct ShelfScreen: View {
    let peer: String
    @ObservedObject var model: AppModel
    @State private var shelf: SoulseekShelf?
    @State private var loading = true
    @State private var error: String?
    @State private var filterText = ""
    @State private var expandedFolders: Set<String> = []

    private var filteredFolders: [SoulseekFolder] {
        guard let shelf else { return [] }
        let q = filterText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return shelf.folders }
        return shelf.folders.filter { $0.name.localizedCaseInsensitiveContains(q) || $0.path.localizedCaseInsensitiveContains(q) || $0.files.contains { $0.leafName.localizedCaseInsensitiveContains(q) } }
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 16) {
                VStack(alignment: .leading, spacing: 6) {
                    Text(peer).font(.title2.weight(.bold)).foregroundStyle(PTColor.ink)
                    Text(shelf.map { "\(plural($0.folders.count, "album", "albums")) · \(plural($0.tracks, "track", "tracks")) · \(bytes($0.size))" } ?? "Soulseek peer shelf")
                        .font(.subheadline).foregroundStyle(PTColor.dim)
                }

                if shelf != nil {
                    HStack(spacing: 8) {
                        Image(systemName: "magnifyingglass").foregroundStyle(PTColor.dim)
                        TextField("Filter shelf…", text: $filterText).textInputAutocapitalization(.never).autocorrectionDisabled().foregroundStyle(PTColor.ink).accessibilityIdentifier("shelf.filter")
                    }
                    .padding(.horizontal, 12).padding(.vertical, 10).ptFieldChrome()
                }

                if loading {
                    PTInlineLoadingRow(text: "Browsing \(peer)'s shelf…").padding(.vertical, 24)
                } else if let error {
                    VStack(alignment: .leading, spacing: 12) {
                        Text(error).font(.subheadline).foregroundStyle(PTColor.bad)
                        Button("Try again") { Task { await load(refresh: true) } }.buttonStyle(PTQuietButtonStyle(compact: true))
                    }
                    .padding(.vertical, 12)
                } else if filteredFolders.isEmpty {
                    Text(filterText.isEmpty ? "\(peer) has no shared audio files right now." : "No folders match \"\(filterText)\".").font(.subheadline).foregroundStyle(PTColor.dim).padding(.vertical, 16)
                } else {
                    ForEach(filteredFolders) { shelfFolderCard($0) }
                }
            }
            .padding(.horizontal, 16).padding(.top, 12).padding(.bottom, 120)
        }
        .background(PTColor.bg)
        .navigationTitle("Shelf").navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { Task { await load(refresh: true) } } label: { Image(systemName: "arrow.clockwise") }.disabled(loading).accessibilityIdentifier("shelf.refresh")
            }
        }
        .task(id: peer) { await load(refresh: false) }
    }

    private func shelfFolderCard(_ folder: SoulseekFolder) -> some View {
        let stateKey = "shelf:\(peer)|\(folder.id)"
        let state = model.saveStates[stateKey] ?? .idle
        let expanded = expandedFolders.contains(folder.id)
        let meta = ([plural(folder.files.count, "track", "tracks"), folder.qualityLabel.isEmpty ? nil : folder.qualityLabel, folder.totalSize > 0 ? bytes(folder.totalSize) : nil] as [String?]).compactMap { $0 }.joined(separator: " · ")

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                Button {
                    if expanded { expandedFolders.remove(folder.id) } else { expandedFolders.insert(folder.id) }
                } label: {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(folder.name).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).multilineTextAlignment(.leading)
                        Text(meta).font(.caption).foregroundStyle(PTColor.dim)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .buttonStyle(.plain)

                Button {
                    let payloads: [[String: Any]] = folder.files.map { f in
                        var d: [String: Any] = ["filename": f.filename]; if f.size > 0 { d["size"] = Int64(f.size) }; return d
                    }
                    Task { await model.mirrorSoulseekAlbum(stateKey: stateKey, peer: peer, files: payloads, title: folder.name) }
                } label: { ptInlineSaveLabel("Save album", state: state) }
                    .buttonStyle(PTPrimaryButtonStyle(compact: true)).disabled(state == .saving)
                    .accessibilityIdentifier("shelf.save.\(folder.name)")
            }

            if case .failed(let message) = state { Text(message).font(.caption).foregroundStyle(PTColor.bad) }

            if expanded {
                PTDivider()
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(folder.files) { file in
                        HStack(spacing: 8) {
                            Text(file.leafName).font(.caption).foregroundStyle(PTColor.ink).lineLimit(1)
                            Spacer()
                            if file.size > 0 { Text(bytes(file.size)).font(.caption2.monospacedDigit()).foregroundStyle(PTColor.dim) }
                        }
                    }
                }
            }
        }
        .padding(12).ptCard()
    }

    private func load(refresh: Bool) async {
        loading = true; error = nil
        do { shelf = try await model.browseSoulseekShelf(peer: peer, refresh: refresh) } catch { self.error = error.localizedDescription }
        loading = false
    }
}

@MainActor
struct AddToLibrarySheet: View {
    @ObservedObject var model: AppModel
    @Environment(\.dismiss) private var dismiss

    @State private var link = ""
    @State private var editTitle = ""
    @State private var editArtist = ""
    @State private var audioOnly = false
    @State private var saving = false

    private var extractedInput: String? { extractSharedURL(from: link) }
    private var looksLikeWebURL: Bool { extractedInput.map(isHTTPURL) ?? false }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("SoundCloud, YouTube, Rumble, peartube://… or 64-hex key", text: $link, axis: .vertical)
                        .lineLimit(1...4).textInputAutocapitalization(.never).autocorrectionDisabled()
                        .padding(.horizontal, 10).padding(.vertical, 8).ptFieldChrome(fill: PTColor.bg)
                        .accessibilityIdentifier("add.linkField")

                    HStack(spacing: 12) {
                        if looksLikeWebURL {
                            Button { guard let target = extractedInput else { return }; Task { await model.identifyURL(target) } } label: {
                                if model.identifyBusy { HStack(spacing: 6) { ProgressView().controlSize(.mini); Text("Identifying…") } } else { Text("Identify link") }
                            }
                            .buttonStyle(PTQuietButtonStyle(compact: true)).disabled(model.identifyBusy).accessibilityIdentifier("add.identify")
                        } else {
                            Button("Open link") { Task { await model.openURI(extractedInput ?? link) } }
                                .buttonStyle(PTPrimaryButtonStyle(compact: true))
                                .disabled(link.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || model.busy)
                                .accessibilityIdentifier("add.open")
                        }
                        Spacer()
                        Button { dismiss(); model.showScanner = true } label: { Label("Scan QR", systemImage: "qrcode.viewfinder") }
                            .accessibilityIdentifier("add.scan")
                    }
                } header: { Text("Paste a link or channel key") } footer: {
                    Text("Share links from SoundCloud, YouTube, Rumble, or direct media files to save them directly on this device.")
                }

                if looksLikeWebURL {
                    Section("Preview") {
                        if model.identifyBusy {
                            PTInlineLoadingRow(text: "Reading link details…").padding(.vertical, 4)
                        } else if let err = model.identifyError {
                            VStack(alignment: .leading, spacing: 8) {
                                Text(err).font(.subheadline).foregroundStyle(PTColor.bad)
                                Button("Retry") { if let target = extractedInput { Task { await model.identifyURL(target) } } }
                                    .buttonStyle(PTQuietButtonStyle(compact: true))
                            }
                        } else if let preview = model.identifyResult {
                            HStack(spacing: 8) {
                                ptBadgePill(preview.siteBadge, tint: PTColor.brandRing)
                                if let dur = preview.duration, dur > 0 { Text(clock(dur * 1000)).font(.caption.monospacedDigit()).foregroundStyle(PTColor.dim) }
                                if let sz = preview.size, sz > 0 { Text(bytes(sz)).font(.caption.monospacedDigit()).foregroundStyle(PTColor.dim) }
                                Spacer()
                            }
                            TextField("Title", text: $editTitle).padding(.horizontal, 10).padding(.vertical, 8).ptFieldChrome(fill: PTColor.bg).accessibilityIdentifier("add.preview.title")
                            TextField("Artist (optional)", text: $editArtist).padding(.horizontal, 10).padding(.vertical, 8).ptFieldChrome(fill: PTColor.bg).accessibilityIdentifier("add.preview.artist")
                            Toggle("Audio only", isOn: $audioOnly).accessibilityIdentifier("add.preview.audioOnly")

                            Button {
                                guard let target = extractedInput else { return }
                                saving = true
                                Task {
                                    let ok = await model.acquireURL(url: target, id: preview.match?.id ?? preview.id, title: editTitle.isEmpty ? preview.title : editTitle, page: preview.isPage, audioOnly: audioOnly, artist: editArtist)
                                    saving = false
                                    if ok { link = ""; editTitle = ""; editArtist = ""; model.resetIdentify() }
                                }
                            } label: {
                                HStack { Spacer(); if saving { ProgressView().controlSize(.small) }; Text(saving ? "Adding…" : "Save to library").bold(); Spacer() }
                            }
                            .buttonStyle(PTPrimaryButtonStyle())
                            .disabled(saving || editTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            .accessibilityIdentifier("add.save")
                        }
                    }
                }

                if !model.jobs.isEmpty {
                    Section("Downloads & saves") { ForEach(model.jobs) { jobRow($0) } }
                }

                Section("More") {
                    Button { dismiss(); model.showSettings = true } label: { Label("Channels & network settings", systemImage: "gearshape") }
                        .accessibilityIdentifier("add.openSettings")
                }
            }
            .navigationTitle("Add to library").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() }.accessibilityIdentifier("add.close") } }
        }
        .presentationDetents([.large])
        .onAppear {
            consumePendingURL()
            if let existing = model.identifyResult { applyPreview(existing) }
            Task { await model.refreshJobs(silent: true) }
        }
        .onChange(of: model.pendingAddURL) { _, _ in consumePendingURL() }
        .onChange(of: model.identifyResult) { _, next in if let next { applyPreview(next) } }
        .task(id: link) {
            guard let target = extractedInput, isHTTPURL(target) else {
                if !looksLikeWebURL && !model.identifyURLString.isEmpty { model.resetIdentify() }
                return
            }
            if model.identifyURLString == target && (model.identifyBusy || model.identifyResult != nil) { return }
            try? await Task.sleep(for: .milliseconds(450))
            guard !Task.isCancelled else { return }
            await model.identifyURL(target)
        }
    }

    private func consumePendingURL() {
        guard let pending = model.pendingAddURL, !pending.isEmpty else { return }
        link = pending; model.pendingAddURL = nil
    }

    private func applyPreview(_ preview: IdentifyResult) {
        editTitle = preview.match.flatMap { $0.title.isEmpty ? nil : $0.title } ?? preview.music?.title ?? preview.title
        editArtist = preview.music?.artist ?? preview.author
        audioOnly = preview.audioOnly
    }

    private func jobRow(_ job: AcquireJob) -> some View {
        let meta = ([
            job.sourceBadge, job.statusLabel,
            (job.fileCount ?? 0) > 1 ? job.fileIndex.map { "Track \($0)/\(job.fileCount ?? 0)" } : nil,
            job.total.flatMap { $0 > 0 ? "\(bytes(job.bytes)) / \(bytes($0))" : nil } ?? (job.bytes > 0 ? bytes(job.bytes) : nil),
            job.speed > 0 && job.isActive ? "\(bytes(job.speed))/s" : nil
        ] as [String?]).compactMap { $0 }.joined(separator: " · ")

        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(job.title).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(2)
                    Text(meta).font(.caption).foregroundStyle(job.isFailed ? PTColor.bad : (job.isDone ? PTColor.ok : PTColor.dim))
                }
                Spacer(minLength: 8)
                if job.canRetry {
                    Button("Retry") { Task { await model.retryJob(job.jobId) } }.font(.caption.weight(.semibold)).foregroundStyle(PTColor.brand).accessibilityIdentifier("job.retry.\(job.jobId)")
                }
                Button(job.isActive ? "Cancel" : "Dismiss", role: job.isActive ? .destructive : nil) { Task { await model.cancelOrDismissJob(job.jobId) } }
                    .font(.caption.weight(.medium)).accessibilityIdentifier("job.action.\(job.jobId)")
            }
            if job.isActive {
                if let progress = job.progress { ProgressView(value: progress).tint(PTColor.brand) } else { ProgressView().tint(PTColor.brand) }
            }
            if let err = job.error, !err.isEmpty { Text(err).font(.caption).foregroundStyle(PTColor.bad) }
            else if let note = job.note, !note.isEmpty { Text(note).font(.caption).foregroundStyle(PTColor.dim) }
        }
        .padding(.vertical, 4)
    }
}
