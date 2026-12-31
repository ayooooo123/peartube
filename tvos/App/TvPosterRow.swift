import SwiftUI

// MARK: - Row Geometry

/// Card positions for one poster row. At most one card is open; the row height never changes.
struct TvPosterRowGeometry: Equatable {
    var count: Int
    var size: TvPosterSize = .home
    var viewport: CGFloat = 1920
    var gutter: CGFloat = TvLayout.gutter

    var gap: CGFloat { size.gap }
    var posterWidth: CGFloat { size.posterWidth }
    var openWidth: CGFloat { size.openWidth }

    func width(of index: Int, open: Int?) -> CGFloat {
        index == open ? openWidth : posterWidth
    }

    /// Leading edge of a card before scrolling.
    func x(of index: Int, open: Int?) -> CGFloat {
        let shift = open.map { $0 < index } == true ? openWidth - posterWidth : 0
        return gutter + CGFloat(index) * (posterWidth + gap) + shift
    }

    func contentWidth(open: Int?) -> CGFloat {
        guard count > 0 else { return 2 * gutter }
        let last = count - 1
        return x(of: last, open: open) + width(of: last, open: open) + gutter
    }

    /// Moves only as far as needed to bring the focused card between the gutters, and never past
    /// either end of the row. The gap is narrower than the gutter, so the next card always peeks
    /// in and the focus engine can reach it.
    func scroll(from current: CGFloat, focus: Int?, open: Int?) -> CGFloat {
        var target = current
        if let focus {
            let leading = x(of: focus, open: open)
            let trailing = leading + width(of: focus, open: open)
            target = max(target, trailing - (viewport - gutter))
            target = min(target, leading - gutter)
        }
        return min(max(0, target), max(0, contentWidth(open: open) - viewport))
    }

    /// Cards worth building: those on screen plus enough on each side to cover the next moves.
    func mounted(scroll: CGFloat) -> Range<Int> {
        let stride = posterWidth + gap
        let first = Int(((scroll - gutter) / stride).rounded(.down)) - 4
        let last = Int(((scroll + viewport - gutter) / stride).rounded(.up)) + 4
        let lower = min(max(0, first), count)
        return lower..<min(count, max(lower, last))
    }
}

/// Each size fills the space between the gutters exactly when one card is open.
struct TvPosterSize: Equatable {
    let height: CGFloat
    let gap: CGFloat
    /// How many cards fill the width with one of them open.
    let columns: Int
    /// Album art keeps its shape and never opens.
    var isSquare = false

    var posterWidth: CGFloat { isSquare ? height : (height * 2 / 3).rounded() }
    var openWidth: CGFloat { isSquare ? height : (height * 16 / 9).rounded() }

    static let home = TvPosterSize(height: 225, gap: 36, columns: 8)
    static let browse = TvPosterSize(height: 270, gap: 24, columns: 7)
    static let large = TvPosterSize(height: 360, gap: 26, columns: 5)
    static let homeAlbum = TvPosterSize(height: 225, gap: 36, columns: 6, isSquare: true)
    static let album = TvPosterSize(height: 264, gap: 24, columns: 6, isSquare: true)
}

enum TvPosterMotion {
    /// Critically damped, the same feel as Compose's medium-low stiffness.
    static let spring = Spring(mass: 1, stiffness: 400, damping: 40)
}

// MARK: - Focus Memory

/// Remembers the card each row was left on, and the last row that held focus on each screen.
/// Survives a screen being rebuilt.
@MainActor
final class TvRowMemory {
    static let shared = TvRowMemory()
    var cards: [String: (id: String, index: Int)] = [:]
    var lastRow: [String: String] = [:]

    /// The card the row was left on, or the one that took its place.
    static func landing(ids: [String], left: (id: String, index: Int)?) -> String? {
        guard let left else { return ids.first }
        return ids.contains(left.id) ? left.id : ids.indices.contains(left.index) ? ids[left.index] : ids.last
    }
}

private struct TvScreenIdKey: EnvironmentKey {
    static let defaultValue = ""
}

private struct TvFocusReturnsKey: EnvironmentKey {
    static let defaultValue = 0
}

extension EnvironmentValues {
    /// Changes when a cover closes. The row that held focus on the uncovered screen takes it back.
    var tvFocusReturns: Int {
        get { self[TvFocusReturnsKey.self] }
        set { self[TvFocusReturnsKey.self] = newValue }
    }
    /// Screens stay in place under one another. This tells `TvRowMemory` which one a row is on.
    var tvScreenId: String {
        get { self[TvScreenIdKey.self] }
        set { self[TvScreenIdKey.self] = newValue }
    }
}

// MARK: - Poster Row

struct TvPosterRowItem: Identifiable, Equatable {
    enum Mark: Equatable { case watched, saved }

    let id: String
    let title: String
    /// One line, such as "2024  ·  1h 44m left".
    var meta: String = ""
    var posterUrl: String = ""
    /// Empty when there is no wide art: the card then keeps its poster and only gains the ring.
    var wideUrl: String = ""
    /// Short text on the poster, such as "S4 E3".
    var badge: String = ""
    var mark: Mark?
    var progress: Double = 0

    var spokenLabel: String {
        let marked = mark.map { $0 == .watched ? "Watched" : "In library" } ?? ""
        return [title, badge, meta, marked].filter { !$0.isEmpty }.joined(separator: ", ")
    }
}

/// A row of 2:3 posters where only the focused card opens to 16:9, at the same height.
/// Place it edge to edge: the row adds its own side gutters.
struct TvPosterRow: View {
    enum Captions { case none, below }

    static let seeAllId = "row.see-all"

    /// Names the row in `TvRowMemory`. Keep it the same each time the row is shown.
    let id: String
    var title: String = ""
    /// What the remote does here. Shown beside the title while the row has focus.
    var hint: String = ""
    let items: [TvPosterRowItem]
    var size: TvPosterSize = .home
    var captions: Captions = .none
    /// Card that takes focus when focus enters the row. Nil means the card it was left on.
    var entryId: String?
    /// Takes focus as soon as the row appears.
    var focusesOnAppear: Bool = false
    var onFocus: (TvPosterRowItem) -> Void = { _ in }
    let onSelect: (TvPosterRowItem) -> Void
    var actions: (TvPosterRowItem) -> [TvQuickAction] = { _ in [] }
    var onSeeAll: (() -> Void)?
    var seeAllLabel: String = "See all"
    /// Nil shows the row title.
    var seeAllDetail: String?

    @FocusState private var focusedId: String?
    @State private var openId: String?
    /// Wide art stays mounted under a card while it folds.
    @State private var wideIds: Set<String> = []
    @State private var scroll: CGFloat = 0
    @State private var viewport: CGFloat = 1920
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.tvFocusReturns) private var focusReturns
    @Environment(\.tvScreenId) private var screenId
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var geometry: TvPosterRowGeometry {
        TvPosterRowGeometry(
            count: items.count + (onSeeAll == nil ? 0 : 1),
            size: size,
            viewport: viewport
        )
    }

    private var entry: String? {
        if let entryId { return entryId }
        let ids = items.map(\.id) + (onSeeAll == nil ? [] : [Self.seeAllId])
        return TvRowMemory.landing(ids: ids, left: TvRowMemory.shared.cards[id])
    }

    var body: some View {
        let geometry = geometry
        let open = index(of: openId)
        VStack(alignment: .leading, spacing: 28) {
            if !title.isEmpty {
                TvRowTitle(title)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .overlay(alignment: .trailing) {
                        if focusedId != nil && !hint.isEmpty {
                            Text(hint)
                                .font(.system(size: 24, weight: .semibold))
                                .foregroundStyle(TvColor.ink)
                                .padding(.trailing, TvLayout.gutter)
                                .accessibilityHidden(true)
                        }
                    }
            }
            ZStack(alignment: .topLeading) {
                ForEach(mountedCards(geometry)) { card in
                    cardButton(card, geometry: geometry)
                        .offset(x: geometry.x(of: card.index, open: open) - scroll)
                }
            }
            .frame(maxWidth: .infinity, minHeight: size.height, alignment: .topLeading)
            .focusSection()
            .defaultFocus($focusedId, entry, priority: .userInitiated)
        }
        .onGeometryChange(for: CGFloat.self, of: { $0.size.width }) { width in
            viewport = width
            settle(focus: focusedId ?? entry, open: openId, animated: false)
        }
        .onAppear {
            settle(focus: entry, open: nil, animated: false)
            if focusesOnAppear { restoreFocus() }
        }
        .onChange(of: focusedId) { _, now in focusMoved(to: now) }
        .onChange(of: items.map(\.id)) { _, ids in
            settle(focus: focusedId ?? entry, open: openId, animated: false)
            // The focused card was removed: its neighbour takes the focus, not the top of the screen.
            let memory = TvRowMemory.shared
            if memory.lastRow[screenId] == id, let left = memory.cards[id]?.id, left != Self.seeAllId, !ids.contains(left) {
                restoreFocus()
            }
        }
        .onChange(of: focusReturns) {
            if isEnabled && TvRowMemory.shared.lastRow[screenId] == id { restoreFocus() }
        }
        .task(id: focusedId) { await openWhenArtIsReady() }
    }

    // MARK: Cards

    private struct Card: Identifiable {
        let index: Int
        let item: TvPosterRowItem?
        var id: String { item?.id ?? TvPosterRow.seeAllId }
    }

    private func mountedCards(_ geometry: TvPosterRowGeometry) -> [Card] {
        geometry.mounted(scroll: scroll).map { index in
            Card(index: index, item: items.indices.contains(index) ? items[index] : nil)
        }
    }

    @ViewBuilder
    private func cardButton(_ card: Card, geometry: TvPosterRowGeometry) -> some View {
        if let item = card.item {
            let isOpen = openId == item.id
            Button { onSelect(item) } label: {
                TvPosterRowCard(
                    item: item,
                    size: size,
                    isOpen: isOpen,
                    isFocused: focusedId == item.id,
                    showsWide: isOpen || wideIds.contains(item.id),
                    captions: captions
                )
            }
            .buttonStyle(TvPlainCardButtonStyle())
            .focused($focusedId, equals: item.id)
            .contextMenu {
                ForEach(actions(item)) { action in
                    Button(action.label, action: action.action)
                }
            }
            .accessibilityLabel(item.spokenLabel)
            .accessibilityIdentifier("card.\(id).\(card.index)")
        } else if let onSeeAll {
            TvSeeAllPosterCard(
                label: seeAllLabel,
                detail: seeAllDetail ?? title,
                width: size.posterWidth,
                height: size.height,
                onSelect: onSeeAll
            )
                .focused($focusedId, equals: Self.seeAllId)
                .accessibilityIdentifier("card.\(id).see-all")
        }
    }

    // MARK: Focus & Motion

    private func index(of cardId: String?) -> Int? {
        guard let cardId else { return nil }
        if cardId == Self.seeAllId { return onSeeAll == nil ? nil : items.count }
        return items.firstIndex { $0.id == cardId }
    }

    private func focusMoved(to cardId: String?) {
        guard let cardId, let index = index(of: cardId) else {
            settle(focus: nil, open: nil)
            return
        }
        TvRowMemory.shared.cards[id] = (cardId, index)
        TvRowMemory.shared.lastRow[screenId] = id
        let item = items.first { $0.id == cardId }
        let ready = item.map { TvArtworkCache.shared.cached($0.wideUrl) != nil } ?? false
        settle(focus: cardId, open: ready ? cardId : nil)
        if let item { onFocus(item) }
    }

    /// The card opens once its wide art is here, so an open card is never an empty frame.
    private func openWhenArtIsReady() async {
        guard let cardId = focusedId, let index = index(of: cardId), items.indices.contains(index) else { return }
        if await TvArtworkCache.shared.load(items[index].wideUrl) != nil, !Task.isCancelled, openId != cardId {
            settle(focus: cardId, open: cardId)
        }
        for next in [index + 1, index - 1] where items.indices.contains(next) && !Task.isCancelled {
            _ = await TvArtworkCache.shared.load(items[next].wideUrl)
        }
    }

    private func settle(focus: String?, open: String?, animated: Bool = true) {
        wideIds = Set([openId, open].compactMap { $0 })
        let target = geometry.scroll(from: scroll, focus: index(of: focus), open: index(of: open))
        withAnimation(animated && !reduceMotion ? .spring(TvPosterMotion.spring) : nil) {
            openId = open
            scroll = target
        }
    }

    private func restoreFocus() {
        let target = entry
        // The cards accept focus only after the update that enabled them has been committed.
        Task { @MainActor in focusedId = target }
    }
}

// MARK: - Poster Grid

/// Poster rows that fill the screen. Up and Down keep the column, even while a card is open.
struct TvPosterGrid: View {
    let id: String
    let items: [TvPosterRowItem]
    var onFocus: (TvPosterRowItem, Int) -> Void = { _, _ in }
    let onSelect: (TvPosterRowItem) -> Void
    var actions: (TvPosterRowItem) -> [TvQuickAction] = { _ in [] }
    var size: TvPosterSize = .browse
    var isLoadingMore = false

    @State private var column = 0
    /// The first index of the row at the top.
    @State private var topRow: Int?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ScrollView(.vertical, showsIndicators: false) {
            rows
                .scrollTargetLayout()
            if isLoadingMore {
                ProgressView().padding(.vertical, 24)
            }
            // Lets the last row reach the same place as the others.
            Color.clear.frame(height: 380)
        }
        .contentMargins(.top, 14, for: .scrollContent)
        .scrollTargetBehavior(.viewAligned)
        .scrollPosition(id: $topRow, anchor: .top)
    }

    private var rows: some View {
        // With exactly this many cards a row never scrolls sideways.
        let columns = size.columns
        return LazyVStack(alignment: .leading, spacing: 34) {
            ForEach(Array(stride(from: 0, to: items.count, by: columns)), id: \.self) { start in
                let slice = Array(items[start..<min(start + columns, items.count)])
                TvPosterRow(
                    id: "\(id).\(start)",
                    items: slice,
                    size: size,
                    captions: .below,
                    entryId: slice[min(column, slice.count - 1)].id,
                    onFocus: { item in
                        let offset = slice.firstIndex(of: item) ?? 0
                        // A short last row does not change the column to return to.
                        if slice.count == columns || offset < slice.count - 1 { column = offset }
                        withAnimation(reduceMotion ? nil : .spring(TvPosterMotion.spring)) { topRow = start }
                        onFocus(item, start + offset)
                    },
                    onSelect: onSelect,
                    actions: actions
                )
            }
        }
    }
}

// MARK: - Card Artwork

struct TvRowTitle: View {
    let text: String

    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text)
            .font(.system(size: 34, weight: .bold))
            .foregroundStyle(TvColor.ink)
            .lineLimit(1)
            .padding(.horizontal, TvLayout.gutter)
    }
}

private struct TvPosterRowCard: View {
    let item: TvPosterRowItem
    let size: TvPosterSize
    let isOpen: Bool
    let isFocused: Bool
    let showsWide: Bool
    let captions: TvPosterRow.Captions

    /// Title and progress sit on the open card, unless the title is already below it.
    private var showsInnerTitle: Bool { captions == .none }
    private var width: CGFloat { isOpen ? size.openWidth : size.posterWidth }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            artwork
            if captions == .below {
                VStack(alignment: .leading, spacing: 4) {
                    Text(item.title)
                        .font(.system(size: 23, weight: .semibold))
                        .foregroundStyle(isFocused ? .white : TvColor.ink.opacity(0.9))
                    Text(item.meta)
                        .font(.system(size: 20, weight: .medium))
                        .foregroundStyle(TvColor.dim)
                }
                .lineLimit(1)
                .frame(width: width, height: 58, alignment: .topLeading)
            }
        }
    }

    private var artwork: some View {
        ZStack {
            if showsWide {
                TvAsyncImageView(urlString: item.wideUrl, fallbackTitle: item.title, seed: item.id.hashValue)
                    .frame(width: size.openWidth, height: size.height)
                    .clipped()
            }
            TvAsyncImageView(
                urlString: item.posterUrl.isEmpty ? item.wideUrl : item.posterUrl,
                fallbackTitle: item.title,
                seed: item.id.hashValue,
                showsFullTitle: true
            )
            .frame(width: size.posterWidth, height: size.height)
            .clipped()
            .opacity(isOpen ? 0 : 1)

            if showsInnerTitle {
                innerTitle.opacity(isOpen ? 1 : 0)
            }
        }
        .frame(width: width, height: size.height)
        .overlay(alignment: .topLeading) { badge }
        .overlay(alignment: .bottomLeading) { savedMark }
        .overlay(alignment: .bottom) { progressBar }
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 22, style: .continuous)
                .strokeBorder(isFocused ? TvColor.brandRing : .clear, lineWidth: TvStroke.tvFocus + 1)
                .padding(-10)
        )
    }

    private var innerTitle: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(item.title)
                .font(.system(size: 26, weight: .bold))
                .foregroundStyle(.white)
            if !item.meta.isEmpty {
                Text(item.meta)
                    .font(.system(size: 21, weight: .semibold))
                    .foregroundStyle(TvColor.ink)
            }
        }
        .lineLimit(1)
        .padding(.horizontal, 18)
        .padding(.bottom, item.progress > 0 ? 34 : 18)
        .frame(width: size.openWidth, height: size.height, alignment: .bottomLeading)
        .background(
            LinearGradient(colors: [.clear, TvColor.bg.opacity(0.88)], startPoint: .center, endPoint: .bottom)
        )
    }

    @ViewBuilder
    private var badge: some View {
        if item.mark == .watched {
            markIcon("checkmark", color: .white)
        } else if !item.badge.isEmpty {
            Text(item.badge)
                .font(.system(size: 20, weight: .bold))
                .foregroundStyle(.white)
                .lineLimit(1)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(TvColor.bg.opacity(0.86), in: Capsule())
                .padding(10)
        }
    }

    @ViewBuilder
    private var savedMark: some View {
        if item.mark == .saved && !isOpen {
            markIcon("arrow.down.to.line", color: TvColor.ok)
        }
    }

    private func markIcon(_ symbol: String, color: Color) -> some View {
        Image(systemName: symbol)
            .font(.system(size: 20, weight: .bold))
            .foregroundStyle(color)
            .frame(width: 40, height: 40)
            .background(TvColor.bg.opacity(0.86), in: Circle())
            .padding(10)
    }

    @ViewBuilder
    private var progressBar: some View {
        if item.progress > 0 {
            let track = width - (isOpen ? 36 : 22)
            ZStack(alignment: .leading) {
                Capsule().fill(Color.white.opacity(0.38))
                Capsule().fill(TvColor.brand).frame(width: max(8, track * min(1, item.progress)))
            }
            .frame(width: track, height: 8)
            .padding(.bottom, 14)
        }
    }
}
