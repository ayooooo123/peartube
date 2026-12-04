import SwiftUI
import UIKit

enum PTNavbarStyle: String, CaseIterable, Identifiable {
    case opticalLoupe = "OpticalLoupe"
    case hiFiMonolith = "HiFiMonolith"
    case kineticPendulum = "KineticPendulum"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .opticalLoupe: return "Optical Loupe"
        case .hiFiMonolith: return "Hi-Fi Monolith"
        case .kineticPendulum: return "Kinetic Pendulum"
        }
    }

    var shortLabel: String {
        switch self {
        case .opticalLoupe: return "Loupe"
        case .hiFiMonolith: return "Monolith"
        case .kineticPendulum: return "Pendulum"
        }
    }

    var summary: String {
        switch self {
        case .opticalLoupe:
            return "Single 60pt fused Liquid Glass bar when playing + detached P2P utility puck."
        case .hiFiMonolith:
            return "Bezel-concentric deck with inline scrubbing groove + in-place utility morph."
        case .kineticPendulum:
            return "Minimal corner anchor leaving the bottom edge open + compact thumb fan."
        }
    }
}

@MainActor
final class PTNavbarLabState: ObservableObject {
    static let shared = PTNavbarLabState()

    private let styleKey = "peartube.ui.navbarStyle"
    private let rightKey = "peartube.ui.pendulumOnRight"

    @Published var style: PTNavbarStyle {
        didSet { UserDefaults.standard.set(style.rawValue, forKey: styleKey) }
    }

    @Published var pendulumOnRight: Bool {
        didSet { UserDefaults.standard.set(pendulumOnRight, forKey: rightKey) }
    }

    private init() {
        let savedRaw = UserDefaults.standard.string(forKey: styleKey) ?? PTNavbarStyle.opticalLoupe.rawValue
        self.style = PTNavbarStyle(rawValue: savedRaw) ?? .opticalLoupe
        self.pendulumOnRight = UserDefaults.standard.bool(forKey: rightKey)
    }
}

/// Tactile spring-compression + light haptic detent button style.
struct PTTactileButtonStyle: ButtonStyle {
    var scale: CGFloat = 0.965
    var haptic: Bool = true

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? scale : 1.0)
            .animation(.spring(response: 0.22, dampingFraction: 0.72), value: configuration.isPressed)
            .onChange(of: configuration.isPressed) { _, pressed in
                if pressed && haptic {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                }
            }
    }
}

/// Official PearTube rounded-square violet Play-triangle emblem.
struct PTPearTubeLogoMark: View {
    var size: CGFloat = 28

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.27, style: .continuous)
                .fill(
                    LinearGradient(
                        colors: [PTColor.brandHover, PTColor.brand],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    )
                )
            Image(systemName: "play.fill")
                .font(.system(size: size * 0.44, weight: .bold))
                .foregroundStyle(Color.white)
                .offset(x: size * 0.04)
        }
        .frame(width: size, height: size)
        .overlay(
            RoundedRectangle(cornerRadius: size * 0.27, style: .continuous)
                .strokeBorder(Color.white.opacity(0.22), lineWidth: 0.75)
        )
    }
}

/// Swiss / Teenage Engineering engraved monospace section header directly on OLED black.
struct PTEngravedSectionHeader<Trailing: View>: View {
    let index: String
    let title: String
    var statusText: String? = nil
    var statusColor: Color = PTColor.dim
    @ViewBuilder var trailing: () -> Trailing

    init(
        index: String,
        title: String,
        statusText: String? = nil,
        statusColor: Color = PTColor.dim,
        @ViewBuilder trailing: @escaping () -> Trailing = { EmptyView() }
    ) {
        self.index = index
        self.title = title
        self.statusText = statusText
        self.statusColor = statusColor
        self.trailing = trailing
    }

    var body: some View {
        HStack(spacing: 8) {
            Text("\(index) · \(title.uppercased())")
                .font(.system(size: 11, weight: .bold, design: .monospaced))
                .tracking(1.0)
                .foregroundStyle(PTColor.dim)
                .lineLimit(1)
            Spacer(minLength: 4)
            if let statusText, !statusText.isEmpty {
                HStack(spacing: 5) {
                    Circle()
                        .fill(statusColor)
                        .frame(width: 5, height: 5)
                    Text(statusText.uppercased())
                        .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                        .tracking(0.5)
                        .foregroundStyle(statusColor)
                        .lineLimit(1)
                }
            }
            trailing()
        }
        .padding(.bottom, 2)
    }
}

/// Precision 44x26pt hardware rocker switch replacing chunky stock switches on OLED plates.
struct PTHardwareSwitch: View {
    @Binding var isOn: Bool
    var disabled: Bool = false
    var activeColor: Color = PTColor.brand

    var body: some View {
        Button {
            guard !disabled else { return }
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
            withAnimation(.spring(response: 0.22, dampingFraction: 0.76)) {
                isOn.toggle()
            }
        } label: {
            ZStack(alignment: isOn ? .trailing : .leading) {
                Capsule()
                    .fill(disabled ? PTColor.raised.opacity(0.45) : (isOn ? activeColor : PTColor.raised))
                    .overlay(
                        Capsule()
                            .strokeBorder(isOn && !disabled ? activeColor : PTColor.line, lineWidth: 0.75)
                    )
                // The checked knob is content on the active track: pearl is 2.53:1 on brand, brandOn 6.21:1.
                Circle()
                    .fill(disabled ? PTColor.dim.opacity(0.5) : (isOn ? PTColor.brandOn : PTColor.pearl))
                    .frame(width: 19, height: 19)
                    .padding(3)
            }
            .frame(width: 44, height: 25)
        }
        .buttonStyle(.plain)
        .disabled(disabled)
        .accessibilityAddTraits(.isButton)
        .accessibilityValue(isOn ? "On" : "Off")
    }
}

/// Discrete LED segment fuel gauge (Teenage Engineering / Nothing OS style).
struct PTDiscreteLedBar: View {
    let fraction: Double
    var segments: Int = 20
    var activeColor: Color = PTColor.brandHover
    var warnColor: Color = PTColor.warn
    var barHeight: CGFloat = 7

    var body: some View {
        let clamped = min(max(fraction, 0), 1)
        let filled = clamped > 0 ? max(1, min(segments, Int(clamped * Double(segments)))) : 0
        let warnAt = Int(Double(segments) * 0.8)
        HStack(spacing: 2.5) {
            ForEach(0..<segments, id: \.self) { idx in
                RoundedRectangle(cornerRadius: 2, style: .continuous)
                    .fill(
                        idx < filled
                            ? (idx >= warnAt ? warnColor : activeColor)
                            : PTColor.raised
                    )
                    .frame(height: barHeight)
            }
        }
        .frame(maxWidth: .infinity)
    }
}

/// Truthful dual-rail discrete LED oscilloscope driven by real NetworkHistory samples.
struct PTSwarmMeterBars: View {
    let downSamples: [Double]
    let upSamples: [Double]

    var body: some View {
        Canvas { ctx, size in
            let bars = 18
            let gap: CGFloat = 2
            let bw = max(2, (size.width - gap * CGFloat(bars - 1)) / CGFloat(bars))
            let midY = size.height * 0.52
            let dSlice = Array(downSamples.suffix(bars))
            let uSlice = Array(upSamples.suffix(bars))
            let maxVal = max((dSlice + uSlice).max() ?? 0, 128_000)
            let dPad = bars - dSlice.count
            let uPad = bars - uSlice.count

            for i in 0..<bars {
                let x = CGFloat(i) * (bw + gap)
                let dVal = i >= dPad ? dSlice[i - dPad] : 0
                let uVal = i >= uPad ? uSlice[i - uPad] : 0
                let dFrac = min(max(dVal / maxVal, 0), 1)
                let uFrac = min(max(uVal / maxVal, 0), 1)

                ctx.fill(
                    Path(CGRect(x: x, y: midY - 0.5, width: bw, height: 1)),
                    with: .color(PTColor.line)
                )
                if dFrac > 0.02 {
                    let h = max(2, (midY - 3) * CGFloat(dFrac))
                    ctx.fill(
                        Path(roundedRect: CGRect(x: x, y: midY - 2 - h, width: bw, height: h), cornerRadius: 1.5),
                        with: .color(PTColor.brandHover)
                    )
                }
                if uFrac > 0.02 {
                    let h = max(2, (size.height - midY - 3) * CGFloat(uFrac))
                    ctx.fill(
                        Path(roundedRect: CGRect(x: x, y: midY + 2, width: bw, height: h), cornerRadius: 1.5),
                        with: .color(PTColor.ok)
                    )
                }
            }
        }
    }
}

/// Spring-gliding segmented rail (`subtle: false` = Pearl primary workspace rail; `subtle: true` = calm matte glass).
struct PTGlidingSegmentedRail: View {
    let labels: [String]
    let selectedIndex: Int
    var height: CGFloat = 40
    var subtle: Bool = false
    let onSelect: (Int) -> Void

    @Namespace private var thumbNS

    var body: some View {
        let safeIdx = labels.isEmpty ? 0 : min(max(selectedIndex, 0), labels.count - 1)
        HStack(spacing: 0) {
            ForEach(Array(labels.enumerated()), id: \.offset) { idx, label in
                let isSel = idx == safeIdx
                Button {
                    if idx != safeIdx {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        withAnimation(.spring(response: 0.28, dampingFraction: 0.80)) {
                            onSelect(idx)
                        }
                    }
                } label: {
                    ZStack {
                        if isSel {
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .fill(subtle ? PTColor.raised : PTColor.pearl)
                                .overlay(
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .strokeBorder(subtle ? PTColor.pearl.opacity(0.16) : Color.clear, lineWidth: 0.75)
                                )
                                .matchedGeometryEffect(id: "glidingThumb", in: thumbNS)
                        }
                        Text(label)
                            .font(.system(size: 12.5, weight: isSel ? .semibold : .medium))
                            .foregroundStyle(isSel ? (subtle ? PTColor.ink : PTColor.pearlInk) : PTColor.dim)
                            .lineLimit(1)
                            .minimumScaleFactor(0.85)
                            .padding(.horizontal, 4)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(3)
        .frame(height: height)
        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 13, style: .continuous)
                .strokeBorder(PTColor.line.opacity(subtle ? 0.70 : 0.40), lineWidth: 0.75)
        )
    }
}

/// Recessed dashed hardware cartridge socket for picking Debrid / Indexer slots inside trays.
struct PTUnpatchedCartridgeSlot: View {
    let code: String
    let label: String
    var badgeHint: String? = nil
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text(code)
                        .font(.system(size: 11, weight: .bold, design: .monospaced))
                        .foregroundStyle(PTColor.dim)
                    Spacer()
                    Text(badgeHint ?? "+")
                        .font(.system(size: badgeHint != nil ? 9.5 : 14, weight: .bold, design: .monospaced))
                        .foregroundStyle(badgeHint != nil ? PTColor.ok : PTColor.dim)
                }
                Text(label)
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(PTColor.ink)
                    .lineLimit(1)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 11)
            .frame(maxWidth: .infinity, minHeight: 66, alignment: .leading)
            .background(PTColor.surface.opacity(0.65), in: RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous)
                    .strokeBorder(style: StrokeStyle(lineWidth: 1, dash: [6, 5]))
                    .foregroundStyle(PTColor.line)
            )
        }
        .buttonStyle(PTTactileButtonStyle())
    }
}

/// Illuminated active hardware rack module with 3pt left LED rail, index, monogram, and inline test button.
struct PTActiveRackModule: View {
    let index: Int
    let code: String
    let accent: Color
    let title: String
    let monoDetail: String
    let testDetail: String?
    let testOk: Bool?
    let testing: Bool
    let onTest: () -> Void
    let onConfigure: () -> Void

    private var railColor: Color {
        switch testOk {
        case .some(true): return PTColor.ok
        case .some(false): return PTColor.bad
        case .none: return accent
        }
    }

    var body: some View {
        HStack(spacing: 10) {
            Text(String(format: "%02d", index + 1))
                .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                .foregroundStyle(PTColor.dim)
                .monospacedDigit()

            PTProviderMonogramBadge(code: code, tint: accent)

            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(size: 14.5, weight: .semibold))
                    .foregroundStyle(PTColor.ink)
                    .lineLimit(1)
                if !monoDetail.isEmpty {
                    Text(monoDetail)
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundStyle(PTColor.dim)
                        .lineLimit(1)
                }
                if let testDetail, !testDetail.isEmpty {
                    Text(testDetail)
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(testOk == true ? PTColor.ok : PTColor.bad)
                        .lineLimit(2)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            Button(action: onTest) {
                ZStack {
                    Circle().fill(PTColor.raised)
                    if testing {
                        ProgressView().controlSize(.mini).tint(PTColor.pearl)
                    } else {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(PTColor.ink)
                    }
                }
                .frame(width: 34, height: 34)
            }
            .buttonStyle(PTTactileButtonStyle())
            .disabled(testing)
            .accessibilityLabel("Test \(title)")
        }
        .padding(.leading, 14)
        .padding(.trailing, 10)
        .padding(.vertical, 11)
        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous))
        .overlay(alignment: .leading) {
            Rectangle()
                .fill(railColor)
                .frame(width: 3)
        }
        .clipShape(RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous)
                .strokeBorder(PTColor.line.opacity(0.6), lineWidth: 0.75)
        )
        .contentShape(Rectangle())
        .onTapGesture(perform: onConfigure)
    }
}

struct PTProviderMonogramBadge: View {
    let code: String
    let tint: Color
    var size: CGFloat = 36

    var body: some View {
        Text(code)
            .font(.system(size: size * 0.33, weight: .bold, design: .monospaced))
            .foregroundStyle(tint)
            .frame(width: size, height: size)
            .background(tint.opacity(0.14), in: RoundedRectangle(cornerRadius: PTRadius.control, style: .continuous))
    }
}

/// Deterministic geometric cryptographic sigil derived from a 64-hex channel key.
struct PTChannelKeySigil: View {
    let hexKey: String
    var size: CGFloat = 46

    var body: some View {
        Canvas { ctx, sz in
            let clean = hexKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let bytes = Array(clean.utf8)
            let cells = 5
            let pad: CGFloat = 3
            let cellW = (sz.width - pad * 2) / CGFloat(cells)
            let cellH = (sz.height - pad * 2) / CGFloat(cells)
            let hue = bytes.isEmpty ? 260.0 : Double(bytes[0]) * 360.0 / 255.0
            let accent = Color.hsl(hue: hue, saturation: 0.62, lightness: 0.66)

            for r in 0..<cells {
                for c in 0..<((cells + 1) / 2) {
                    let idx = (r * 3 + c) % max(bytes.count, 1)
                    let bit = bytes.isEmpty ? ((r + c) % 2 == 0) : ((bytes[idx] & (1 << (r % 4))) != 0)
                    guard bit else { continue }
                    let rectL = CGRect(x: pad + CGFloat(c) * cellW + 1, y: pad + CGFloat(r) * cellH + 1, width: cellW - 2, height: cellH - 2)
                    ctx.fill(Path(roundedRect: rectL, cornerRadius: 2), with: .color(accent))
                    let mirrorC = cells - 1 - c
                    if mirrorC != c {
                        let rectR = CGRect(x: pad + CGFloat(mirrorC) * cellW + 1, y: pad + CGFloat(r) * cellH + 1, width: cellW - 2, height: cellH - 2)
                        ctx.fill(Path(roundedRect: rectR, cornerRadius: 2), with: .color(accent))
                    }
                }
            }
        }
        .frame(width: size, height: size)
        .background(PTColor.bg, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(PTColor.line, lineWidth: 0.75)
        )
    }
}

struct PTHardwareToggleLine: View {
    let title: String
    var subtitle: String? = nil
    @Binding var isOn: Bool
    var disabled: Bool = false
    var activeColor: Color = PTColor.brand

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(size: 14.5, weight: .medium))
                    .foregroundStyle(disabled ? PTColor.dim : PTColor.ink)
                if let subtitle, !subtitle.isEmpty {
                    Text(subtitle)
                        .font(.system(size: 12))
                        .foregroundStyle(PTColor.dim)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            PTHardwareSwitch(isOn: $isOn, disabled: disabled, activeColor: activeColor)
        }
        .padding(.vertical, 10)
    }
}

func ptDebridMonogram(_ type: String) -> String {
    switch type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "realdebrid": return "RD"
    case "torbox": return "TB"
    case "alldebrid": return "AD"
    case "premiumize": return "PM"
    case "debridlink": return "DL"
    case "torrin": return "TR"
    default:
        let s = String(type.prefix(2)).uppercased()
        return s.isEmpty ? "DB" : s
    }
}

func ptDebridAccent(_ type: String) -> Color {
    switch type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "realdebrid": return PTColor.ok
    case "torbox": return PTColor.brandHover
    case "alldebrid": return PTColor.warn
    case "premiumize": return PTColor.pearl
    default: return PTColor.brandHover
    }
}

func ptIndexerMonogram(_ type: String) -> String {
    switch type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "stremio": return "ST"
    case "torznab": return "TZ"
    case "newznab": return "NZ"
    case "zilean": return "ZL"
    case "nyaa": return "NY"
    default:
        let s = String(type.prefix(2)).uppercased()
        return s.isEmpty ? "IX" : s
    }
}

func ptIndexerAccent(_ type: String) -> Color {
    switch type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "stremio": return PTColor.brandHover
    case "torznab": return PTColor.ok
    case "newznab": return PTColor.warn
    case "nyaa": return PTColor.bad
    default: return PTColor.pearl
    }
}
