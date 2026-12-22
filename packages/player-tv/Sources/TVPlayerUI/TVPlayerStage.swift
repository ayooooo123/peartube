import AVFoundation
import Combine
import SwiftUI
import UIKit

@MainActor
public struct TVPlayerStage<Overlay: View>: View {
    @ObservedObject private var presentation: TVPlayer
    private let player: AVPlayer
    private let title: String
    private let playing: Bool
    private let buffering: Bool
    private let positionMs: Int64
    private let durationMs: Int64
    private let obscured: Bool
    private let onToggle: () -> Void
    private let onClose: () -> Void
    private let overlay: Overlay

    @State private var browser = BrowserFocus()
    @State private var corner = Corner.bottomTrailing
    /// The focused item leaves no corner free. The picture waits until focus moves on.
    @State private var covered = false
    @Environment(\.layoutDirection) private var direction
    @FocusState private var selection: Action?
    @Namespace private var controls

    private enum Action { case expand, toggle, close }
    private enum Mode { case full, passive, active, hidden }

    private var mode: Mode {
        guard presentation.minimized else { return .full }
        if obscured { return .hidden }
        return presentation.controlsVisible ? .active : .passive
    }

    public init(
        presentation: TVPlayer,
        player: AVPlayer,
        title: String,
        playing: Bool,
        buffering: Bool,
        positionMs: Int64,
        durationMs: Int64,
        obscured: Bool,
        onToggle: @escaping () -> Void,
        onClose: @escaping () -> Void,
        @ViewBuilder overlay: () -> Overlay
    ) {
        self.presentation = presentation
        self.player = player
        self.title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        self.playing = playing
        self.buffering = buffering
        self.positionMs = positionMs
        self.durationMs = durationMs
        self.obscured = obscured
        self.onToggle = onToggle
        self.onClose = onClose
        self.overlay = overlay()
    }

    public var body: some View {
        ZStack {
            GeometryReader { proxy in
                let placement = CornerPlacement(
                    size: proxy.size,
                    insets: browser.window?.safeAreaInsets ?? .zero,
                    rtl: direction == .rightToLeft,
                    corner: corner
                )
                let video = mode == .full ? CGRect(origin: .zero, size: proxy.size) : placement.video
                let concealed = mode == .hidden || (mode == .passive && covered)
                ZStack(alignment: .topLeading) {
                    if mode != .full {
                        RoundedRectangle(cornerRadius: 26, style: .continuous)
                            .fill(panel)
                            .frame(width: placement.card.width, height: placement.card.height)
                            .shadow(color: .black.opacity(0.55), radius: 26, y: 10)
                            .position(x: placement.card.midX, y: placement.card.midY)
                    }

                    // One structural identity. Only its frame and mask change between modes.
                    PlayerSurface(player: player, browser: browser)
                        .frame(width: video.width, height: video.height)
                        .background(Color.black)
                        .clipShape(RoundedRectangle(cornerRadius: mode == .full ? 0 : 18, style: .continuous))
                        .position(x: video.midX, y: video.midY)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)

                    // Hiding must also remove the caption from the accessibility tree.
                    if mode != .full && !concealed {
                        VStack(spacing: CornerPlacement.gap) {
                            if mode == .active && !placement.upper { actionBar }
                            VStack(spacing: 0) {
                                Color.clear.frame(height: video.height + CornerPlacement.rim)
                                caption
                            }
                            .frame(height: placement.card.height)
                            if mode == .active && placement.upper { actionBar }
                        }
                        .environment(\.layoutDirection, direction)
                        .frame(width: placement.card.width)
                        .position(x: placement.card.midX, y: placement.centerY(active: mode == .active))
                        .accessibilityElement(children: mode == .active ? .contain : .combine)
                        .accessibilityAddTraits(mode == .active ? .isModal : [])
                        .accessibilityIdentifier("tv.mini")
                    }
                }
                // Focus items report physical window coordinates, including on RTL systems.
                .environment(\.layoutDirection, .leftToRight)
                .opacity(concealed ? 0 : 1)
                .transaction { $0.animation = nil }
                .onReceive(NotificationCenter.default.publisher(for: UIFocusSystem.didUpdateNotification)) { _ in
                    avoidFocus(in: placement, origin: proxy.frame(in: .global).origin)
                }
                // On Menu, wait for the browser focus notification rather than sampling the departing controls.
                .task(id: presentation.minimized && !obscured) {
                    avoidFocus(in: placement, origin: proxy.frame(in: .global).origin)
                }
            }
            .ignoresSafeArea()
            if mode == .full { overlay }
        }
        .allowsHitTesting(mode == .full || mode == .active)
        .onChange(of: presentation.minimized) { _, minimized in
            if !minimized {
                corner = .bottomTrailing
                covered = false
            }
        }
        .task(id: mode) { @MainActor in
            guard mode == .active else { return }
            await Task.yield()
            if !Task.isCancelled { selection = .expand }
        }
        .onChange(of: obscured && presentation.minimized && presentation.controlsVisible, initial: true) {
            if obscured && presentation.minimized && presentation.controlsVisible {
                presentation.dismissControls()
            }
        }
    }

    private func avoidFocus(in placement: CornerPlacement, origin: CGPoint) {
        guard mode == .passive, selection == nil, let frame = browser.focusedFrame() else { return }
        let target = frame.offsetBy(dx: -origin.x, dy: -origin.y).insetBy(dx: -20, dy: -20)
        var next: Corner? = corner
        if target.maxY < placement.slot(.bottomTrailing).minY {
            next = .bottomTrailing
        } else if placement.card.intersects(target) {
            next = Corner.allCases.first { !placement.slot($0).intersects(target) }
        }
        if covered != (next == nil) { covered = next == nil }
        if let next, next != corner { corner = next }
    }

    private var caption: some View {
        let elapsed = durationMs > 0 ? min(max(positionMs, 0), durationMs) : max(positionMs, 0)
        let time = durationMs > 0 ? "\(clock(elapsed)) / \(clock(durationMs))" : clock(elapsed)
        return VStack(alignment: .leading, spacing: 5) {
            Text(verbatim: title.isEmpty ? "Now playing" : title)
                .font(.system(size: 29, weight: .semibold))
                .foregroundStyle(.white)
                .truncationMode(.tail)
            HStack(spacing: 10) {
                if buffering {
                    ProgressView().tint(lavender).scaleEffect(0.55)
                        .frame(width: 26, height: 26).accessibilityHidden(true)
                }
                Text(buffering ? "Buffering" : playing ? "Playing" : "Paused")
                    .foregroundStyle(lavender)
                Spacer(minLength: 8)
                Text(verbatim: time)
                    .monospacedDigit().foregroundStyle(.white.opacity(0.9))
                    .environment(\.layoutDirection, .leftToRight)
            }
            .font(.system(size: 24, weight: .medium))
            .minimumScaleFactor(0.65)
            if durationMs > 0 {
                GeometryReader { proxy in
                    ZStack(alignment: .leading) {
                        Capsule().fill(Color.white.opacity(0.22))
                        Capsule().fill(lavender)
                            .frame(width: proxy.size.width * CGFloat(elapsed) / CGFloat(durationMs))
                    }
                }
                .frame(height: 6)
                .accessibilityHidden(true)
            }
        }
        .lineLimit(1)
        .padding(.horizontal, 18)
        .frame(height: CornerPlacement.caption)
        .accessibilityElement(children: .combine)
    }

    private var actionBar: some View {
        HStack(spacing: 8) {
            action(.expand, "Expand", "arrow.up.left.and.arrow.down.right", "tv.mini.expand") {
                presentation.expand()
            }
            action(.toggle, playing ? "Pause" : "Play", playing ? "pause.fill" : "play.fill", "tv.mini.toggle", onToggle)
            action(.close, "Close", "xmark", "tv.mini.close", onClose)
        }
        .padding(8)
        .frame(height: CornerPlacement.bar)
        .background(panel, in: Capsule())
        .shadow(color: .black.opacity(0.5), radius: 16, y: 6)
        .focusScope(controls)
        .focusSection()
        .onExitCommand {
            presentation.dismissControls()
        }
    }

    private func action(
        _ action: Action, _ label: String, _ symbol: String, _ identifier: String, _ perform: @escaping () -> Void
    ) -> some View {
        let selected = selection == action
        return Button(action: perform) {
            HStack(spacing: 8) {
                Image(systemName: symbol).accessibilityHidden(true)
                Text(verbatim: label).lineLimit(1).minimumScaleFactor(0.8)
            }
            .font(.system(size: 24, weight: .bold))
            .foregroundStyle(selected ? panel : .white)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(selected ? Color.white : Color.white.opacity(0.14), in: Capsule())
        }
        .buttonStyle(MiniActionStyle())
        .focused($selection, equals: action)
        .prefersDefaultFocus(action == .expand, in: controls)
        .accessibilityLabel(Text(verbatim: label))
        .accessibilityIdentifier(identifier)
    }
}

private struct MiniActionStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.scaleEffect(configuration.isPressed ? 0.96 : 1)
    }
}

private let panel = Color(red: 0.067, green: 0.078, blue: 0.11)
private let lavender = Color(red: 0.76, green: 0.68, blue: 1)

private func clock(_ milliseconds: Int64) -> String {
    let seconds = milliseconds / 1_000
    let minutes = seconds / 60
    if minutes >= 60 {
        return String(format: "%lld:%02lld:%02lld", minutes / 60, minutes % 60, seconds % 60)
    }
    return String(format: "%lld:%02lld", minutes, seconds % 60)
}

private enum Corner: CaseIterable {
    // Lift above a focused shelf before covering another card or its left-aligned heading.
    case bottomTrailing, topTrailing, bottomLeading, topLeading
}

private struct CornerPlacement {
    static let rim: CGFloat = 8
    static let caption: CGFloat = 96
    static let gap: CGFloat = 14
    static let bar: CGFloat = 94
    private let safe: CGRect
    private let cardSize: CGSize
    private let rtl: Bool
    private let corner: Corner
    var card: CGRect { slot(corner) }
    var upper: Bool { corner == .topTrailing || corner == .topLeading }

    var video: CGRect {
        let width = card.width - 2 * Self.rim
        return CGRect(x: card.minX + Self.rim, y: card.minY + Self.rim, width: width, height: width * 9 / 16)
    }

    func centerY(active: Bool) -> CGFloat {
        card.midY + (active ? (upper ? 1 : -1) * (Self.bar + Self.gap) / 2 : 0)
    }

    init(size: CGSize, insets: UIEdgeInsets, rtl: Bool, corner: Corner) {
        self.corner = corner
        self.rtl = rtl
        safe = CGRect(origin: .zero, size: size).inset(by: UIEdgeInsets(
            top: max(insets.top, size.height * 0.18), left: max(insets.left, size.width * 0.05),
            bottom: max(insets.bottom, size.height * 0.055), right: max(insets.right, size.width * 0.05)
        ))
        let room = max(0, safe.height - Self.rim - Self.caption - Self.gap - Self.bar)
        let width = max(2 * Self.rim, min(size.width * 0.26, safe.width * 0.46, room * 16 / 9 + 2 * Self.rim))
        let height = Self.rim + (width - 2 * Self.rim) * 9 / 16 + Self.caption
        cardSize = CGSize(width: width, height: height)
    }

    func slot(_ corner: Corner) -> CGRect {
        let trailing = corner == .bottomTrailing || corner == .topTrailing
        let bottom = corner == .bottomTrailing || corner == .bottomLeading
        let x = trailing != rtl ? safe.maxX - cardSize.width : safe.minX
        let y = bottom ? safe.maxY - cardSize.height : safe.minY
        return CGRect(origin: CGPoint(x: x, y: y), size: cardSize)
    }
}

@MainActor
private final class BrowserFocus {
    weak var window: UIWindow?

    func focusedFrame() -> CGRect? {
        guard let window, let item = UIFocusSystem.focusSystem(for: window)?.focusedItem,
              item.canBecomeFocused else { return nil }
        if let view = item as? UIView {
            guard view.window === window else { return nil }
            return view.convert(view.bounds, to: window)
        }
        return item.parentFocusEnvironment?.focusItemContainer?.coordinateSpace.convert(item.frame, to: window)
    }
}

private struct PlayerSurface: UIViewRepresentable {
    let player: AVPlayer
    let browser: BrowserFocus

    final class Surface: UIView {
        override class var layerClass: AnyClass { AVPlayerLayer.self }
        weak var browser: BrowserFocus?

        override func didMoveToWindow() {
            super.didMoveToWindow()
            browser?.window = window
        }

        func display(_ player: AVPlayer) {
            guard let video = layer as? AVPlayerLayer, video.player !== player else { return }
            video.videoGravity = .resizeAspect
            video.player = player
        }
    }

    func makeUIView(context: Context) -> Surface {
        let view = Surface()
        view.browser = browser
        view.display(player)
        return view
    }

    func updateUIView(_ view: Surface, context: Context) {
        view.display(player)
    }
}
