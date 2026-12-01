import SwiftUI

struct NiumaAvatarSpec {
    enum Species { case ox, horse }
    enum HornStyle { case classic, wide, stubby, perky }
    enum ManeStyle { case tuft, wave, crest }

    let key: String
    let species: Species
    let color: UInt32
    let light: UInt32
    let visor: UInt32
    let eye: UInt32
    let horns: HornStyle
    let mane: ManeStyle

    static let all: [NiumaAvatarSpec] = [
        .init(key: "bot-teal", species: .ox, color: 0x149E8D, light: 0x3CD4BE, visor: 0x0C2420, eye: 0x86FAE0, horns: .classic, mane: .tuft),
        .init(key: "bot-blue", species: .ox, color: 0x2E74C8, light: 0x5EA4F5, visor: 0x0E1D33, eye: 0xA3DCFF, horns: .wide, mane: .tuft),
        .init(key: "bot-orange", species: .ox, color: 0xCF642B, light: 0xF49257, visor: 0x2B160A, eye: 0xFFD9AD, horns: .stubby, mane: .tuft),
        .init(key: "bot-purple", species: .ox, color: 0x7C56BD, light: 0xA884E8, visor: 0x1C1230, eye: 0xE0C4FF, horns: .perky, mane: .tuft),
        .init(key: "bot-pink", species: .ox, color: 0xC44F85, light: 0xEC7EB0, visor: 0x2B101E, eye: 0xFFC2DF, horns: .perky, mane: .tuft),
        .init(key: "bot-yellow", species: .ox, color: 0xB5811C, light: 0xE5B344, visor: 0x291E08, eye: 0xFFEC9E, horns: .stubby, mane: .tuft),
        .init(key: "bot-red", species: .ox, color: 0xC44949, light: 0xED7474, visor: 0x2B1010, eye: 0xFFC2C2, horns: .wide, mane: .tuft),
        .init(key: "bot-gray", species: .ox, color: 0x546475, light: 0x7F91A4, visor: 0x151B22, eye: 0xD2E2F2, horns: .classic, mane: .tuft),
        .init(key: "horse-teal", species: .horse, color: 0x149E8D, light: 0x3CD4BE, visor: 0x0C2420, eye: 0x86FAE0, horns: .classic, mane: .tuft),
        .init(key: "horse-amber", species: .horse, color: 0xC87228, light: 0xF0A050, visor: 0x2B180A, eye: 0xFFE0B2, horns: .classic, mane: .wave),
        .init(key: "horse-blue", species: .horse, color: 0x2E74C8, light: 0x5EA4F5, visor: 0x0E1D33, eye: 0xA3DCFF, horns: .classic, mane: .crest),
        .init(key: "horse-purple", species: .horse, color: 0x7C56BD, light: 0xA884E8, visor: 0x1C1230, eye: 0xE0C4FF, horns: .classic, mane: .tuft),
        .init(key: "horse-pink", species: .horse, color: 0xC44F85, light: 0xEC7EB0, visor: 0x2B101E, eye: 0xFFC2DF, horns: .classic, mane: .wave),
        .init(key: "horse-gray", species: .horse, color: 0x546475, light: 0x7F91A4, visor: 0x151B22, eye: 0xD2E2F2, horns: .classic, mane: .crest)
    ]

    static let byKey: [String: NiumaAvatarSpec] = Dictionary(uniqueKeysWithValues: all.map { ($0.key, $0) })

    static let emojiPalette: [UInt32] = [
        0x12A594, 0x3B82F6, 0x8B5CF6, 0xEC4899, 0xF97316, 0xEAB308, 0xEF4444, 0x06B6D4, 0x64748B
    ]

    static func colorFromHex(_ hex: UInt32) -> Color {
        Color(
            red: Double((hex >> 16) & 0xff) / 255.0,
            green: Double((hex >> 8) & 0xff) / 255.0,
            blue: Double(hex & 0xff) / 255.0
        )
    }

    static func hashIndex(_ id: String, count: Int) -> Int {
        var h: Int32 = 0
        for scalar in id.unicodeScalars {
            h = h &* 31 &+ Int32(truncatingIfNeeded: scalar.value)
        }
        return Int(abs(Int64(h)) % Int64(max(1, count)))
    }
}

struct BotAvatarView: View {
    let botID: String
    let avatar: String?
    var size: CGFloat = 40
    var busy: Bool = false

    private var builtinSpec: NiumaAvatarSpec? {
        guard let raw = avatar, raw.hasPrefix("img:") else { return nil }
        let key = String(raw.dropFirst(4))
        return NiumaAvatarSpec.byKey[key]
    }

    private var displayEmoji: String {
        guard let raw = avatar?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty, !raw.hasPrefix("img:") else {
            return "🤖"
        }
        return raw
    }

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            if let spec = builtinSpec {
                NiumaCharacterCanvas(spec: spec)
                    .frame(width: size, height: size)
                    .background(NiumaAvatarSpec.colorFromHex(spec.color).opacity(0.14), in: Circle())
                    .clipShape(Circle())
            } else {
                let tintHex = NiumaAvatarSpec.emojiPalette[NiumaAvatarSpec.hashIndex(botID, count: NiumaAvatarSpec.emojiPalette.count)]
                let tint = NiumaAvatarSpec.colorFromHex(tintHex)
                Text(displayEmoji)
                    .font(.system(size: size * 0.5))
                    .frame(width: size, height: size)
                    .background(tint.opacity(0.18), in: Circle())
                    .overlay(Circle().stroke(tint.opacity(0.32), lineWidth: 1))
            }
            if busy {
                Circle()
                    .fill(AppTheme.accent)
                    .frame(width: max(9, size * 0.28), height: max(9, size * 0.28))
                    .overlay(Circle().stroke(AppTheme.panel, lineWidth: 2))
            }
        }
        .accessibilityHidden(true)
    }
}

private struct NiumaCharacterCanvas: View {
    let spec: NiumaAvatarSpec

    var body: some View {
        Canvas { context, canvasSize in
            let s = min(canvasSize.width, canvasSize.height) / 64.0
            let ox = (canvasSize.width - 64.0 * s) * 0.5
            let oy = (canvasSize.height - 64.0 * s) * 0.5
            func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: ox + x * s, y: oy + y * s) }
            func rect(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat) -> CGRect {
                CGRect(x: ox + x * s, y: oy + y * s, width: w * s, height: h * s)
            }

            let lightColor = NiumaAvatarSpec.colorFromHex(spec.light)
            let baseColor = NiumaAvatarSpec.colorFromHex(spec.color)
            let visorColor = NiumaAvatarSpec.colorFromHex(spec.visor)
            let eyeColor = NiumaAvatarSpec.colorFromHex(spec.eye)
            let bodyGradient = GraphicsContext.Shading.linearGradient(
                Gradient(colors: [lightColor, baseColor]),
                startPoint: pt(32, 8),
                endPoint: pt(32, 56)
            )

            if spec.species == .ox {
                // Ox horns
                let (leftHorn, rightHorn) = oxHorns(style: spec.horns, pt: pt)
                context.fill(leftHorn, with: bodyGradient)
                context.fill(rightHorn, with: bodyGradient)

                // Side ears
                var leftEar = Path()
                leftEar.move(to: pt(13, 31.5))
                leftEar.addCurve(to: pt(8.8, 36.5), control1: pt(10, 32), control2: pt(8.8, 34))
                leftEar.addCurve(to: pt(13, 41.5), control1: pt(8.8, 39), control2: pt(10, 41))
                leftEar.closeSubpath()
                context.fill(leftEar, with: bodyGradient)

                var rightEar = Path()
                rightEar.move(to: pt(51, 31.5))
                rightEar.addCurve(to: pt(55.2, 36.5), control1: pt(54, 32), control2: pt(55.2, 34))
                rightEar.addCurve(to: pt(51, 41.5), control1: pt(55.2, 39), control2: pt(54, 41))
                rightEar.closeSubpath()
                context.fill(rightEar, with: bodyGradient)

                // Ox head
                context.fill(Path(ellipseIn: rect(13, 17.5, 38, 38)), with: bodyGradient)
            } else {
                // Pointed horse ears
                var leftEar = Path()
                leftEar.move(to: pt(18.5, 24))
                leftEar.addLine(to: pt(13.5, 9.5))
                leftEar.addQuadCurve(to: pt(15.8, 8.2), control: pt(13, 7))
                leftEar.addLine(to: pt(25, 18.5))
                leftEar.closeSubpath()
                context.fill(leftEar, with: bodyGradient)

                var rightEar = Path()
                rightEar.move(to: pt(45.5, 24))
                rightEar.addLine(to: pt(50.5, 9.5))
                rightEar.addQuadCurve(to: pt(48.2, 8.2), control: pt(51, 7))
                rightEar.addLine(to: pt(39, 18.5))
                rightEar.closeSubpath()
                context.fill(rightEar, with: bodyGradient)

                // Inner ears
                var leftInner = Path()
                leftInner.move(to: pt(19, 21.5))
                leftInner.addLine(to: pt(16, 11.8))
                leftInner.addLine(to: pt(22.5, 18.5))
                leftInner.closeSubpath()
                context.fill(leftInner, with: .color(visorColor.opacity(0.32)))

                var rightInner = Path()
                rightInner.move(to: pt(45, 21.5))
                rightInner.addLine(to: pt(48, 11.8))
                rightInner.addLine(to: pt(41.5, 18.5))
                rightInner.closeSubpath()
                context.fill(rightInner, with: .color(visorColor.opacity(0.32)))

                // Horse head
                context.fill(Path(ellipseIn: rect(14, 17.5, 36, 39)), with: bodyGradient)

                // Mane tuft
                context.fill(horseMane(style: spec.mane, pt: pt), with: .color(lightColor))
            }

            // Dark visor
            let visorPath = Path(roundedRect: rect(18, 28, 28, 17), cornerRadius: 8.5 * s)
            context.fill(visorPath, with: .color(visorColor))
            context.stroke(visorPath, with: .color(.white.opacity(0.16)), lineWidth: 1.2 * s)

            // Glowing eyes inside visor
            let leftEye = Path(roundedRect: rect(23.5, 33.2, 5.2, 6.8), cornerRadius: 2.6 * s)
            let rightEye = Path(roundedRect: rect(35.3, 33.2, 5.2, 6.8), cornerRadius: 2.6 * s)
            context.fill(leftEye, with: .color(eyeColor))
            context.fill(rightEye, with: .color(eyeColor))

            if spec.species == .horse {
                context.fill(Path(ellipseIn: rect(27.45, 48.65, 2.7, 2.7)), with: .color(visorColor.opacity(0.38)))
                context.fill(Path(ellipseIn: rect(33.85, 48.65, 2.7, 2.7)), with: .color(visorColor.opacity(0.38)))
            }
        }
    }

    private func oxHorns(style: NiumaAvatarSpec.HornStyle, pt: (CGFloat, CGFloat) -> CGPoint) -> (Path, Path) {
        var l = Path()
        var r = Path()
        switch style {
        case .wide:
            l.move(to: pt(18, 25))
            l.addCurve(to: pt(8, 11), control1: pt(8, 24), control2: pt(5, 17))
            l.addCurve(to: pt(12.5, 13.5), control1: pt(10, 8.5), control2: pt(13, 10.5))
            l.addCurve(to: pt(22, 20), control1: pt(12.2, 16.5), control2: pt(16, 19))
            l.closeSubpath()
            r.move(to: pt(46, 25))
            r.addCurve(to: pt(56, 11), control1: pt(56, 24), control2: pt(59, 17))
            r.addCurve(to: pt(51.5, 13.5), control1: pt(54, 8.5), control2: pt(51, 10.5))
            r.addCurve(to: pt(42, 20), control1: pt(51.8, 16.5), control2: pt(48, 19))
            r.closeSubpath()
        case .stubby:
            l.move(to: pt(19, 24))
            l.addCurve(to: pt(14.5, 13), control1: pt(13, 22), control2: pt(11, 16))
            l.addCurve(to: pt(19.5, 16), control1: pt(17, 11), control2: pt(19.5, 13.5))
            l.addCurve(to: pt(24, 19.5), control1: pt(20, 17.5), control2: pt(21.5, 19))
            l.closeSubpath()
            r.move(to: pt(45, 24))
            r.addCurve(to: pt(49.5, 13), control1: pt(51, 22), control2: pt(53, 16))
            r.addCurve(to: pt(44.5, 16), control1: pt(47, 11), control2: pt(44.5, 13.5))
            r.addCurve(to: pt(40, 19.5), control1: pt(44, 17.5), control2: pt(42.5, 19))
            r.closeSubpath()
        case .perky:
            l.move(to: pt(20, 23))
            l.addCurve(to: pt(17, 8), control1: pt(14, 19), control2: pt(13, 11))
            l.addCurve(to: pt(20, 12.5), control1: pt(19.2, 6.8), control2: pt(21, 9))
            l.addCurve(to: pt(25, 19), control1: pt(19.5, 15), control2: pt(21.5, 17.5))
            l.closeSubpath()
            r.move(to: pt(44, 23))
            r.addCurve(to: pt(47, 8), control1: pt(50, 19), control2: pt(51, 11))
            r.addCurve(to: pt(44, 12.5), control1: pt(44.8, 6.8), control2: pt(43, 9))
            r.addCurve(to: pt(39, 19), control1: pt(44.5, 15), control2: pt(42.5, 17.5))
            r.closeSubpath()
        case .classic:
            l.move(to: pt(19, 24))
            l.addCurve(to: pt(13, 9), control1: pt(10, 21), control2: pt(8, 13))
            l.addCurve(to: pt(16.5, 12.5), control1: pt(15.5, 7), control2: pt(17.5, 9.5))
            l.addCurve(to: pt(23, 19), control1: pt(15.8, 15), control2: pt(18, 17.5))
            l.closeSubpath()
            r.move(to: pt(45, 24))
            r.addCurve(to: pt(51, 9), control1: pt(54, 21), control2: pt(56, 13))
            r.addCurve(to: pt(47.5, 12.5), control1: pt(48.5, 7), control2: pt(46.5, 9.5))
            r.addCurve(to: pt(41, 19), control1: pt(48.2, 15), control2: pt(46, 17.5))
            r.closeSubpath()
        }
        return (l, r)
    }

    private func horseMane(style: NiumaAvatarSpec.ManeStyle, pt: (CGFloat, CGFloat) -> CGPoint) -> Path {
        var p = Path()
        switch style {
        case .wave:
            p.move(to: pt(25, 19))
            p.addCurve(to: pt(39, 13), control1: pt(27, 11), control2: pt(35, 8.5))
            p.addCurve(to: pt(38, 18.5), control1: pt(36.5, 13.5), control2: pt(35.5, 15.5))
            p.addCurve(to: pt(25, 19), control1: pt(34, 18), control2: pt(29, 18.5))
        case .crest:
            p.move(to: pt(27, 19))
            p.addCurve(to: pt(36, 10.5), control1: pt(28, 11), control2: pt(32, 7.5))
            p.addCurve(to: pt(38, 18.5), control1: pt(35, 13), control2: pt(36, 15.5))
            p.addCurve(to: pt(27, 19), control1: pt(34.5, 18), control2: pt(30.5, 18.5))
        case .tuft:
            p.move(to: pt(26, 19))
            p.addCurve(to: pt(37.5, 11.5), control1: pt(26.5, 11.5), control2: pt(32.5, 8))
            p.addCurve(to: pt(36.5, 17.5), control1: pt(35, 12.5), control2: pt(34.5, 14.5))
            p.addCurve(to: pt(26, 19), control1: pt(33.5, 17.5), control2: pt(30, 18.5))
        }
        p.closeSubpath()
        return p
    }
}

struct BotAvatarPicker: View {
    @Binding var selection: String

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 10) {
                ForEach(NiumaAvatarSpec.all, id: \.key) { spec in
                    let value = "img:\(spec.key)"
                    let picked = selection == value
                    Button {
                        selection = value
                    } label: {
                        BotAvatarView(botID: spec.key, avatar: value, size: 42)
                            .padding(2)
                            .overlay(
                                Circle()
                                    .stroke(picked ? AppTheme.accent : .clear, lineWidth: 2.5)
                            )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.vertical, 4)
        }
    }
}
