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

    @Environment(\.layoutDirection) private var direction
    @State private var corner = Corner.bottomTrailing
    @State private var browser = BrowserFocus()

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
        self.title = title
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
        let mini = presentation.minimized
        let visible = mini && !obscured
        ZStack {
            GeometryReader { proxy in
                let layout = CornerLayout(proxy, direction: direction)
                let size = mini ? layout.picture : proxy.size
                ZStack {
                    // Keep this exact view and backing layer alive across every presentation change.
                    VideoSurface(player: player, browser: browser)
                        .accessibilityHidden(true)
                        .allowsHitTesting(false)
                    if visible {
                        miniChrome(width: size.width)
                    }
                }
                .frame(width: size.width, height: size.height)
                .clipShape(RoundedRectangle(cornerRadius: mini ? size.width * 0.04 : 0, style: .continuous))
                .shadow(color: .black.opacity(mini ? 0.45 : 0), radius: 22, y: 8)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: corner.alignment)
                .padding(mini ? layout.insets : EdgeInsets())
                .opacity(mini && obscured ? 0 : 1)
                .allowsHitTesting(visible && presentation.controlsVisible)
                .onReceive(NotificationCenter.default.publisher(for: UIFocusSystem.didUpdateNotification)) { _ in
                    if visible { avoidFocus(in: layout) }
                }
                // On Menu, wait for the browser focus notification rather than sampling the departing controls.
                .task(id: visible) {
                    if visible { avoidFocus(in: layout) }
                }
            }
            .ignoresSafeArea()
            if !mini { overlay }
        }
        .onChange(of: obscured && presentation.controlsVisible, initial: true) { _, blocked in
            if blocked { presentation.dismissControls() }
        }
        .onChange(of: mini) { _, minimized in
            if !minimized { corner = .bottomTrailing }
        }
    }

    private func avoidFocus(in layout: CornerLayout) {
        guard presentation.minimized, !presentation.controlsVisible else { return }
        if let card = browser.focusedFrame() {
            let next = layout.avoiding(card, from: corner)
            if next != corner { corner = next }
        }
    }

    private func miniChrome(width: CGFloat) -> some View {
        let name = title.allSatisfy(\.isWhitespace) ? "Now playing" : title
        let status = buffering ? "Loading" : (playing ? "Playing" : "Paused")
        return ZStack(alignment: .bottom) {
            // The accessible picture remains present even with no HUD or known duration.
            Color.clear
            if presentation.controlsVisible {
                MiniControls(
                    width: width, title: name, playing: playing, buffering: buffering,
                    onExpand: { presentation.expand() }, onToggle: onToggle, onClose: onClose
                )
                .onExitCommand {
                    presentation.dismissControls()
                }
            } else if buffering || !playing {
                HStack(spacing: 10) {
                    if buffering { LoadingMark() }
                    Text(status).font(.system(size: width * 0.044, weight: .semibold))
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 20).padding(.vertical, 10)
                .background(.black.opacity(0.84), in: Capsule())
                .padding(width * 0.034)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            }
            if durationMs > 0 {
                let fraction = min(1, max(0, CGFloat(positionMs) / CGFloat(durationMs)))
                Capsule().fill(.black.opacity(0.68))
                    .frame(height: max(3, width * 0.01))
                    .overlay(alignment: .leading) {
                        Capsule().fill(Color(red: 0.27, green: 0.82, blue: 0.54))
                            .frame(width: width * 0.92 * fraction)
                    }
                    .padding(.horizontal, width * 0.04).padding(.bottom, width * 0.024)
                    .accessibilityHidden(true)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
        .accessibilityElement(children: presentation.controlsVisible ? .contain : .ignore)
        .accessibilityAddTraits(presentation.controlsVisible ? .isModal : [])
        .accessibilityIdentifier("tv.mini")
        .accessibilityLabel(Text(name))
        .accessibilityValue(Text(status))
    }
}

private struct VideoSurface: UIViewRepresentable {
    let player: AVPlayer
    let browser: BrowserFocus

    final class Picture: UIView {
        override class var layerClass: AnyClass { AVPlayerLayer.self }
    }

    func makeUIView(context: Context) -> Picture {
        let picture = Picture()
        picture.isUserInteractionEnabled = false
        picture.backgroundColor = .black
        browser.surface = picture
        return picture
    }

    func updateUIView(_ picture: Picture, context: Context) {
        if let layer = picture.layer as? AVPlayerLayer, layer.player !== player {
            layer.videoGravity = .resizeAspect
            layer.player = player
        }
    }
}

@MainActor
private final class BrowserFocus {
    weak var surface: UIView?

    func focusedFrame() -> CGRect? {
        guard let window = surface?.window,
              let item = UIFocusSystem.focusSystem(for: window)?.focusedItem,
              item.canBecomeFocused else { return nil }
        if let view = item as? UIView {
            guard view.window === window else { return nil }
            return view.convert(view.bounds, to: window)
        }
        return item.parentFocusEnvironment?.focusItemContainer?.coordinateSpace.convert(item.frame, to: window)
    }
}

private enum Corner: CaseIterable {
    case bottomTrailing, bottomLeading, topTrailing, topLeading

    var alignment: Alignment {
        switch self {
        case .bottomTrailing: .bottomTrailing
        case .bottomLeading: .bottomLeading
        case .topTrailing: .topTrailing
        case .topLeading: .topLeading
        }
    }
}

private struct CornerLayout {
    let picture: CGSize
    let insets: EdgeInsets
    private let safe: CGRect
    private let rtl: Bool

    init(_ proxy: GeometryProxy, direction: LayoutDirection) {
        let bounds = proxy.frame(in: .global)
        let x = bounds.width * 0.05
        let y = bounds.height * 0.056
        let edges = proxy.safeAreaInsets
        let leading = max(x, edges.leading)
        let trailing = max(x, edges.trailing)
        let top = max(y, edges.top)
        let bottom = max(y, edges.bottom)
        rtl = direction == .rightToLeft
        insets = EdgeInsets(top: top, leading: leading, bottom: bottom, trailing: trailing)
        safe = CGRect(
            x: bounds.minX + (rtl ? trailing : leading), y: bounds.minY + top,
            width: max(0, bounds.width - leading - trailing), height: max(0, bounds.height - top - bottom)
        )
        let width = min(bounds.width * 0.31, bounds.height * 0.64, safe.width, safe.height * 16 / 9)
        picture = CGSize(width: width, height: width * 9 / 16)
    }

    private func rect(_ corner: Corner) -> CGRect {
        let trailing = corner == .bottomTrailing || corner == .topTrailing
        let bottom = corner == .bottomTrailing || corner == .bottomLeading
        let x = trailing != rtl ? safe.maxX - picture.width : safe.minX
        let y = bottom ? safe.maxY - picture.height : safe.minY
        return CGRect(origin: CGPoint(x: x, y: y), size: picture)
    }

    func avoiding(_ card: CGRect, from current: Corner) -> Corner {
        let clearance = picture.width * 0.035
        let avoid = card.insetBy(dx: -clearance, dy: -clearance)
        if avoid.maxY < rect(.bottomTrailing).minY { return .bottomTrailing }
        guard rect(current).intersects(avoid) else { return current }
        return Corner.allCases.first { !rect($0).intersects(avoid) } ?? current
    }
}

private struct LoadingMark: View {
    var body: some View {
        ProgressView().progressViewStyle(.circular).tint(.white)
            .scaleEffect(0.65).frame(width: 32, height: 32)
    }
}

private struct MiniButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.opacity(configuration.isPressed ? 0.8 : 1)
    }
}

private struct MiniControls: View {
    let width: CGFloat
    let title: String
    let playing: Bool
    let buffering: Bool
    let onExpand: () -> Void
    let onToggle: () -> Void
    let onClose: () -> Void

    private enum Action { case expand, toggle, close }
    @FocusState private var focused: Action?
    @Namespace private var controls

    private var label: String {
        switch focused ?? .expand {
        case .expand: "Expand"
        case .toggle: playing ? "Pause" : "Play"
        case .close: "Close"
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 14) {
                if buffering { LoadingMark() }
                Text(title).font(.system(size: width * 0.052, weight: .semibold))
                    .lineLimit(1).truncationMode(.tail)
            }
            .frame(maxHeight: .infinity)
            HStack(spacing: width * 0.068) {
                button(.expand, "Expand", "arrow.up.left.and.arrow.down.right", "tv.mini.expand", onExpand)
                button(.toggle, playing ? "Pause" : "Play", playing ? "pause.fill" : "play.fill", "tv.mini.toggle", onToggle)
                button(.close, "Close", "xmark", "tv.mini.close", onClose)
            }
            .focusSection()
            Text(label).font(.system(size: width * 0.046, weight: .bold))
                .frame(maxHeight: .infinity).accessibilityHidden(true)
        }
        .padding(width * 0.04)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .foregroundStyle(.white)
        .background(.black.opacity(0.75))
        .focusScope(controls)
        .onAppear { focused = .expand }
    }

    private func button(_ action: Action, _ name: String, _ icon: String, _ id: String, _ perform: @escaping () -> Void) -> some View {
        let selected = focused == action
        return Button(action: perform) {
            Image(systemName: icon)
                .font(.system(size: width * 0.075, weight: .semibold))
                .foregroundStyle(selected ? Color.black : Color.white)
                .frame(width: width * 0.18, height: width * 0.18)
                .background(selected ? Color.white : Color.black.opacity(0.75), in: Circle())
                .contentShape(Circle())
        }
        .buttonStyle(MiniButtonStyle())
        .focused($focused, equals: action)
        .prefersDefaultFocus(action == .expand, in: controls)
        .accessibilityLabel(Text(name))
        .accessibilityIdentifier(id)
    }
}
