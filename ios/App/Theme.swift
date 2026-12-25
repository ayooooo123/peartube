import SwiftUI

/// LUMEN Cinema v2 design tokens generated from `design/tokens.json`.
enum PTColor {
    static let bg = Color(hex: PTGeneratedTokens.bgHex)
    static let surface = Color(hex: PTGeneratedTokens.surfaceHex)
    static let raised = Color(hex: PTGeneratedTokens.raisedHex)
    static let line = Color(hex: PTGeneratedTokens.lineHex)
    static let ink = Color(hex: PTGeneratedTokens.inkHex)
    static let dim = Color(hex: PTGeneratedTokens.dimHex)
    static let pearl = Color(hex: PTGeneratedTokens.pearlHex)
    static let pearlInk = Color(hex: PTGeneratedTokens.pearlInkHex)
    static let brand = Color(hex: PTGeneratedTokens.brandHex)
    static let brandHover = Color(hex: PTGeneratedTokens.brandHoverHex)
    static let brandRing = Color(hex: PTGeneratedTokens.brandRingHex)
    static let brandOn = Color(hex: PTGeneratedTokens.brandOnHex)
    static let ok = Color(hex: PTGeneratedTokens.okHex)
    static let warn = Color(hex: PTGeneratedTokens.warnHex)
    static let bad = Color(hex: PTGeneratedTokens.badHex)
    static let divider = Color(hex: PTGeneratedTokens.dividerHex, alpha: PTGeneratedTokens.dividerAlpha)
    static let fieldEdge = Color(hex: PTGeneratedTokens.fieldEdgeHex)
    static let artEdge = Color(hex: PTGeneratedTokens.artEdgeHex, alpha: PTGeneratedTokens.artEdgeAlpha)
    static let floatEdge = Color(hex: PTGeneratedTokens.floatEdgeHex, alpha: PTGeneratedTokens.floatEdgeAlpha)
    static let overVideoEdge = Color(hex: PTGeneratedTokens.overVideoEdgeHex, alpha: PTGeneratedTokens.overVideoEdgeAlpha)

    static let sourceYoutube = Color(hex: PTGeneratedTokens.sourceYoutubeHex)
    static let sourceSoundCloud = Color(hex: PTGeneratedTokens.sourceSoundCloudHex)
    static let sourceRumble = Color(hex: PTGeneratedTokens.sourceRumbleHex)
    static let sourceOdysee = Color(hex: PTGeneratedTokens.sourceOdyseeHex)
    static let sourcePeerTube = Color(hex: PTGeneratedTokens.sourcePeerTubeHex)

    static var heroBottomScrim: LinearGradient {
        LinearGradient(
            stops: PTGeneratedTokens.heroBottomScrimCurve.map { stop, alpha in
                Gradient.Stop(color: bg.opacity(alpha), location: stop)
            },
            startPoint: .top,
            endPoint: .bottom
        )
    }
}

enum PTRadius {
    static let control: CGFloat = PTGeneratedTokens.radiusControl
    static let heroButton: CGFloat = PTGeneratedTokens.radiusHeroButton
    static let card: CGFloat = PTGeneratedTokens.radiusCard
    static let panel: CGFloat = PTGeneratedTokens.radiusPanel
    static let hero: CGFloat = PTGeneratedTokens.radiusHero
}

enum PTStroke {
    static let hairline: CGFloat = PTGeneratedTokens.strokeHairline
    static let focus: CGFloat = PTGeneratedTokens.strokeFocus
    static let tvFocus: CGFloat = PTGeneratedTokens.strokeTvFocus
}

extension View {
    /// Borderless tonal card or panel surface (`PTColor.raised` default on `bg`/`surface`).
    func ptCard(
        fill: Color = PTColor.raised,
        cornerRadius: CGFloat = PTRadius.card
    ) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        return self
            .background(fill, in: shape)
            .clipShape(shape)
    }

    /// Text input container chrome using `PTColor.fieldEdge` (WCAG 1.4.11 3:1) at rest and `PTColor.brand` when focused.
    func ptFieldChrome(
        fill: Color = PTColor.surface,
        cornerRadius: CGFloat = PTRadius.control,
        focused: Bool = false
    ) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        return self
            .background(fill, in: shape)
            .overlay(
                shape.strokeBorder(focused ? PTColor.brand : PTColor.fieldEdge, lineWidth: PTStroke.hairline)
            )
    }
}

extension Color {
    init(hex: UInt32, alpha: Double = 1.0) {
        let r = Double((hex >> 16) & 0xFF) / 255.0
        let g = Double((hex >> 8) & 0xFF) / 255.0
        let b = Double(hex & 0xFF) / 255.0
        self.init(.sRGB, red: r, green: g, blue: b, opacity: alpha)
    }

    /// Converts CSS-style HSL (hue in degrees 0..<360, saturation 0...1, lightness 0...1) to sRGB Color.
    static func hsl(hue: Double, saturation: Double, lightness: Double) -> Color {
        let h = ((hue.truncatingRemainder(dividingBy: 360)) + 360).truncatingRemainder(dividingBy: 360)
        let c = (1.0 - abs(2.0 * lightness - 1.0)) * saturation
        let x = c * (1.0 - abs((h / 60.0).truncatingRemainder(dividingBy: 2.0) - 1.0))
        let m = lightness - c / 2.0
        let (r, g, b): (Double, Double, Double)
        switch h {
        case 0..<60: (r, g, b) = (c, x, 0)
        case 60..<120: (r, g, b) = (x, c, 0)
        case 120..<180: (r, g, b) = (0, c, x)
        case 180..<240: (r, g, b) = (0, x, c)
        case 240..<300: (r, g, b) = (x, 0, c)
        default: (r, g, b) = (c, 0, x)
        }
        return Color(.sRGB, red: r + m, green: g + m, blue: b + m, opacity: 1.0)
    }
}

/// High-contrast warm pearl primary button inside atmospheric hero panels.
struct PTHeroPrimaryButtonStyle: ButtonStyle {
    var compact = false
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(compact ? .subheadline.weight(.bold) : .callout.weight(.bold))
            .foregroundStyle(PTColor.pearlInk)
            .padding(.horizontal, compact ? 15 : 18)
            .padding(.vertical, compact ? 10 : 12)
            .background(
                PTColor.pearl.opacity(configuration.isPressed ? 0.84 : 1.0),
                in: RoundedRectangle(cornerRadius: compact ? PTRadius.control : PTRadius.heroButton)
            )
    }
}

/// Translucent frosted secondary button inside atmospheric hero panels.
struct PTHeroSecondaryButtonStyle: ButtonStyle {
    var compact = false
    func makeBody(configuration: Configuration) -> some View {
        let radius: CGFloat = compact ? PTRadius.control : 12
        configuration.label
            .font(compact ? .subheadline.weight(.semibold) : .callout.weight(.semibold))
            .foregroundStyle(Color.white)
            .padding(.horizontal, compact ? 13 : 16)
            .padding(.vertical, compact ? 9 : 11)
            .background {
                ZStack {
                    RoundedRectangle(cornerRadius: radius)
                        .fill(.ultraThinMaterial)
                        .opacity(0.32)
                    RoundedRectangle(cornerRadius: radius)
                        .fill(Color.white.opacity(configuration.isPressed ? 0.34 : 0.16))
                }
            }
            .overlay(
                RoundedRectangle(cornerRadius: radius)
                    .strokeBorder(PTColor.overVideoEdge, lineWidth: PTStroke.hairline)
            )
    }
}

/// Wrapping horizontal layout for hero action rows so buttons never truncate on narrow screens.
struct PTWrapLayout: Layout {
    var spacing: CGFloat = 8
    var rowSpacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        var usedWidth: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > maxWidth {
                x = 0
                y += rowHeight + rowSpacing
                rowHeight = 0
            }
            usedWidth = max(usedWidth, x + size.width)
            rowHeight = max(rowHeight, size.height)
            x += size.width + spacing
        }
        return CGSize(width: min(maxWidth, usedWidth), height: y + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        var y = bounds.minY
        var rowHeight: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > bounds.minX && x + size.width > bounds.maxX {
                x = bounds.minX
                y += rowHeight + rowSpacing
                rowHeight = 0
            }
            subview.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            rowHeight = max(rowHeight, size.height)
            x += size.width + spacing
        }
    }
}

/// Primary action button: light fill on dark background, matching `design/unified-library.md`.
struct PTPrimaryButtonStyle: ButtonStyle {
    var compact = false
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(compact ? .subheadline.weight(.semibold) : .callout.weight(.semibold))
            .foregroundStyle(PTColor.bg)
            .padding(.horizontal, compact ? 14 : 18)
            .padding(.vertical, compact ? 9 : 11)
            .background(PTColor.ink.opacity(configuration.isPressed ? 0.82 : 1.0), in: RoundedRectangle(cornerRadius: PTRadius.control))
    }
}

/// Quiet secondary action button: tonal surface separated without a resting border.
struct PTQuietButtonStyle: ButtonStyle {
    var compact = false
    var active = false
    var fill: Color = PTColor.raised
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(compact ? .subheadline.weight(.medium) : .callout.weight(.medium))
            .foregroundStyle(active ? PTColor.brandRing : PTColor.ink)
            .padding(.horizontal, compact ? 12 : 16)
            .padding(.vertical, compact ? 8 : 10)
            .background(
                (active ? PTColor.brand.opacity(0.18) : fill)
                    .opacity(configuration.isPressed ? 0.75 : 1.0),
                in: RoundedRectangle(cornerRadius: PTRadius.control, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: PTRadius.control, style: .continuous)
                    .strokeBorder(active ? PTColor.brand.opacity(0.7) : Color.clear, lineWidth: PTStroke.hairline)
            )
    }
}

/// Capsule filter chip used in Watch, Listen, and Discover.
struct PTChipButton: View {
    let title: String
    var count: Int? = nil
    var selected: Bool = false
    var fill: Color = PTColor.raised
    var identifier: String? = nil
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Text(title)
                if let count {
                    Text("\(count)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(selected ? PTColor.brandRing : PTColor.dim)
                }
            }
            .font(.subheadline.weight(.medium))
            .foregroundStyle(selected ? PTColor.ink : PTColor.dim)
            .padding(.horizontal, 13)
            .padding(.vertical, 8)
            .background(selected ? PTColor.brand.opacity(0.22) : fill, in: Capsule())
            .overlay(Capsule().strokeBorder(selected ? PTColor.brand : Color.clear, lineWidth: PTStroke.hairline))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .modifier(OptionalIdentifier(id: identifier))
    }
}

struct OptionalIdentifier: ViewModifier {
    let id: String?
    func body(content: Content) -> some View {
        if let id { content.accessibilityIdentifier(id) }
        else { content }
    }
}

struct PTSectionHeader: View {
    let title: String
    var actionTitle: String? = nil
    var actionIdentifier: String? = nil
    var action: (() -> Void)? = nil

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Text(title)
                .font(.title3.weight(.bold))
                .foregroundStyle(PTColor.ink)
            Spacer(minLength: 8)
            if let actionTitle, let action {
                Button(actionTitle, action: action)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(PTColor.dim)
                    .modifier(OptionalIdentifier(id: actionIdentifier))
            }
        }
    }
}

/// Shown once on each screen that starts a save, because every save lands in the public channel.
struct PublicSaveLine: View {
    static let text = "Saves are public. People who follow your channel can see them, and others may find them in search."

    var body: some View {
        Text(Self.text)
            .font(.caption)
            .foregroundStyle(PTColor.dim)
            .fixedSize(horizontal: false, vertical: true)
    }
}

struct PTDivider: View {
    var inset: CGFloat = 0

    var body: some View {
        Rectangle()
            .fill(PTColor.divider)
            .frame(height: 1)
            .padding(.horizontal, inset)
    }
}

// MARK: - Formatting helpers matching design/unified-library.md

func plural(_ n: Int, _ one: String, _ many: String) -> String {
    "\(n) \(n == 1 ? one : many)"
}

/// Formats remaining time in words: "1 h 36 min left", "31 min left".
func timeLeftText(seconds: Double) -> String {
    let totalMinutes = max(1, Int((max(0, seconds) / 60.0).rounded()))
    let hours = totalMinutes / 60
    let mins = totalMinutes % 60
    if hours > 0 {
        return mins > 0 ? "\(hours) h \(mins) min left" : "\(hours) h left"
    }
    return "\(mins) min left"
}

func whereLabel(for entry: MediaEntry) -> String {
    if entry.saved { return "Saved here" }
    if entry.cachedBytes > 0 { return "Partly saved" }
    return "On the network"
}
