import SwiftUI

/// LUMEN Cinema v2 tvOS design tokens sourced directly from `PTGeneratedTokens` (`design/tokens.json`).
enum TvColor {
    static let bg = Color(tvHex: PTGeneratedTokens.bgHex)
    static let surface = Color(tvHex: PTGeneratedTokens.surfaceHex)
    static let raised = Color(tvHex: PTGeneratedTokens.raisedHex)
    static let line = Color(tvHex: PTGeneratedTokens.lineHex)
    static let ink = Color(tvHex: PTGeneratedTokens.inkHex)
    static let dim = Color(tvHex: PTGeneratedTokens.dimHex)
    static let pearl = Color(tvHex: PTGeneratedTokens.pearlHex)
    static let pearlInk = Color(tvHex: PTGeneratedTokens.pearlInkHex)
    static let brand = Color(tvHex: PTGeneratedTokens.brandHex)
    static let brandHover = Color(tvHex: PTGeneratedTokens.brandHoverHex)
    static let brandRing = Color(tvHex: PTGeneratedTokens.brandRingHex)
    static let ok = Color(tvHex: PTGeneratedTokens.okHex)
    static let warn = Color(tvHex: PTGeneratedTokens.warnHex)
    static let bad = Color(tvHex: PTGeneratedTokens.badHex)
    static let divider = Color(tvHex: PTGeneratedTokens.dividerHex, alpha: PTGeneratedTokens.dividerAlpha)
    static let fieldEdge = Color(tvHex: PTGeneratedTokens.fieldEdgeHex)
    static let artEdge = Color(tvHex: PTGeneratedTokens.artEdgeHex, alpha: PTGeneratedTokens.artEdgeAlpha)
    static let floatEdge = Color(tvHex: PTGeneratedTokens.floatEdgeHex, alpha: PTGeneratedTokens.floatEdgeAlpha)
    static let overVideoEdge = Color(tvHex: PTGeneratedTokens.overVideoEdgeHex, alpha: PTGeneratedTokens.overVideoEdgeAlpha)

    static let sourceYoutube = Color(tvHex: PTGeneratedTokens.sourceYoutubeHex)
    static let sourceRumble = Color(tvHex: PTGeneratedTokens.sourceRumbleHex)
    static let sourceOdysee = Color(tvHex: PTGeneratedTokens.sourceOdyseeHex)
    static let sourcePeerTube = Color(tvHex: PTGeneratedTokens.sourcePeerTubeHex)

    /// Gentle top readability gradient behind the floating frosted-glass top navigation bar.
    static var topScrim: LinearGradient {
        LinearGradient(
            stops: [
                .init(color: bg.opacity(0.62), location: 0.0),
                .init(color: bg.opacity(0.24), location: 0.14),
                .init(color: .clear, location: 0.28)
            ],
            startPoint: .top,
            endPoint: .bottom
        )
    }

    /// Vivid Velvet left vignette — preserves 55%+ of bright right-side backdrop artwork.
    static var heroSideScrim: LinearGradient {
        LinearGradient(
            stops: [
                .init(color: bg.opacity(0.84), location: 0.0),
                .init(color: bg.opacity(0.56), location: 0.26),
                .init(color: bg.opacity(0.14), location: 0.48),
                .init(color: .clear, location: 0.68)
            ],
            startPoint: .leading,
            endPoint: .trailing
        )
    }

    /// Smooth cubic bottom scrim matching `design/tokens.json` (`heroBottomScrimCurve`).
    static func bottomScrim(maxAlpha: Double = 0.96) -> LinearGradient {
        LinearGradient(
            stops: PTGeneratedTokens.heroBottomScrimCurve.map { stop, alpha in
                Gradient.Stop(color: bg.opacity(alpha * maxAlpha), location: stop)
            },
            startPoint: .top,
            endPoint: .bottom
        )
    }

    static func sleeveColor(seed: Int) -> Color {
        let hue = Double(abs(seed % 360)) / 360.0
        return Color(hue: hue, saturation: 0.42, brightness: 0.28)
    }
}

enum TvLayout {
    /// Side margin measured from the screen edge, not from the safe area.
    static let gutter: CGFloat = 108
}

enum TvStroke {
    static let hairline: CGFloat = PTGeneratedTokens.strokeHairline
    static let focus: CGFloat = PTGeneratedTokens.strokeFocus
    static let tvFocus: CGFloat = PTGeneratedTokens.strokeTvFocus
}

extension View {
    /// Borderless tonal panel or card surface (`TvColor.raised` default on `bg`/`surface`).
    func tvPanel(
        fill: Color = TvColor.raised,
        cornerRadius: CGFloat = 22
    ) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        return self
            .background(fill, in: shape)
            .clipShape(shape)
    }

    /// Text input container chrome using `TvColor.fieldEdge` (WCAG 1.4.11 >= 3:1) at rest.
    func tvFieldChrome(
        fill: Color = TvColor.surface,
        cornerRadius: CGFloat = 14
    ) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        return self
            .background(fill, in: shape)
            .overlay(shape.strokeBorder(TvColor.fieldEdge, lineWidth: TvStroke.hairline))
    }
}

extension Color {
    init(tvHex: UInt32, alpha: Double = 1.0) {
        let r = Double((tvHex >> 16) & 0xFF) / 255.0
        let g = Double((tvHex >> 8) & 0xFF) / 255.0
        let b = Double(tvHex & 0xFF) / 255.0
        self.init(.sRGB, red: r, green: g, blue: b, opacity: alpha)
    }
}

/// Apple TV+ pearl focus pill button style (inverts to warm pearl on focus with smooth elevation).
struct TvActionPillButtonStyle: ButtonStyle {
    var primary: Bool = false
    var compact: Bool = false
    var fill: Color = TvColor.surface.opacity(0.84)
    @Environment(\.isFocused) private var isFocused

    func makeBody(configuration: Configuration) -> some View {
        let bg: Color = {
            if isFocused { return TvColor.pearl }
            if primary { return TvColor.pearl.opacity(0.90) }
            return fill
        }()
        let fg: Color = (isFocused || primary) ? TvColor.pearlInk : TvColor.ink
        let border: Color = isFocused ? .white : .clear

        configuration.label
            .font(.system(size: compact ? 22 : 26, weight: (isFocused || primary) ? .bold : .semibold))
            .foregroundStyle(fg)
            .padding(.horizontal, compact ? 24 : 34)
            .padding(.vertical, compact ? 12 : 16)
            .background(bg, in: Capsule())
            .overlay(Capsule().strokeBorder(border, lineWidth: isFocused ? 3 : 0))
            .scaleEffect(configuration.isPressed ? 0.97 : (isFocused ? 1.06 : 1.0))
            .shadow(color: Color.black.opacity(isFocused ? 0.55 : 0.20), radius: isFocused ? 18 : 6, y: isFocused ? 8 : 3)
            .animation(.easeOut(duration: 0.16), value: isFocused)
            .animation(.easeOut(duration: 0.10), value: configuration.isPressed)
    }
}

/// Compact focusable chip style (genres, Recent Searches, Watch History filters).
struct TvChipButtonStyle: ButtonStyle {
    var selected: Bool = false
    var fill: Color = TvColor.raised
    @Environment(\.isFocused) private var isFocused

    func makeBody(configuration: Configuration) -> some View {
        let bg: Color = {
            if isFocused { return TvColor.pearl }
            if selected { return TvColor.brand.opacity(0.28) }
            return fill
        }()
        let fg: Color = isFocused ? TvColor.pearlInk : (selected ? .white : TvColor.ink.opacity(0.88))
        let border: Color = isFocused ? TvColor.brandRing : (selected ? TvColor.brand.opacity(0.75) : .clear)

        configuration.label
            .font(.system(size: 21, weight: (isFocused || selected) ? .bold : .semibold))
            .foregroundStyle(fg)
            .padding(.horizontal, 20)
            .padding(.vertical, 10)
            .background(bg, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(border, lineWidth: isFocused ? 3 : (selected ? TvStroke.hairline : 0))
            )
            .scaleEffect(configuration.isPressed ? 0.97 : (isFocused ? 1.06 : 1.0))
            .animation(.easeOut(duration: 0.15), value: isFocused)
    }
}

/// Borderless card button style for custom poster / episode / widescreen artwork cards (zero stock tvOS gray box).
struct TvPlainCardButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.97 : 1.0)
            .animation(.easeOut(duration: 0.10), value: configuration.isPressed)
    }
}
