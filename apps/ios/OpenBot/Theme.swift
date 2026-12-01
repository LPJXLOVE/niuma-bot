import SwiftUI
import UIKit

enum AppTheme {
    private static func dynamic(light: UInt32, dark: UInt32) -> Color {
        Color(uiColor: UIColor { traits in
            let hex = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(
                red: CGFloat((hex >> 16) & 0xff) / 255.0,
                green: CGFloat((hex >> 8) & 0xff) / 255.0,
                blue: CGFloat(hex & 0xff) / 255.0,
                alpha: 1.0
            )
        })
    }

    static let accent = dynamic(light: 0x12A594, dark: 0x2EC4B0)
    static let accentSoft = dynamic(light: 0xE3F6F3, dark: 0x143A35)
    static let bg = dynamic(light: 0xFFFFFF, dark: 0x161618)
    static let sidebar = dynamic(light: 0xF6F6F7, dark: 0x1C1C1F)
    static let panel = dynamic(light: 0xFFFFFF, dark: 0x1F1F22)
    static let border = dynamic(light: 0xE8E8EA, dark: 0x2C2C30)
    static let text = dynamic(light: 0x17171A, dark: 0xEDEDEF)
    static let muted = dynamic(light: 0x8A8A90, dark: 0x8D8D94)
    static let bubble = dynamic(light: 0xF1F1F3, dark: 0x26262A)
    static let warn = dynamic(light: 0xB45309, dark: 0xF0A443)
    static let warnSoft = dynamic(light: 0xFFF6E8, dark: 0x2F2414)
    static let ok = dynamic(light: 0x12A594, dark: 0x2EC4B0)
    static let err = dynamic(light: 0xDC2626, dark: 0xF87171)
    static let code = dynamic(light: 0xF4F4F5, dark: 0x232327)
}
