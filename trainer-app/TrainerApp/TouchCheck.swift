import Foundation
import SwiftUI
import UIKit

/// Who made a tap in the contact size check. The phone can't tell a real
/// finger from WDA, so the person running the check sets this by hand.
enum Tapper: String, Codable, CaseIterable, Identifiable {
    case me
    case wda

    var id: String { rawValue }
    var label: String { self == .me ? "Me" : "WDA" }
}

/// One touch recorded in the contact size check.
struct CheckTap: Codable {
    let tapper: Tapper
    let kind: CapturedGesture.Kind
    let startedAtMs: Double
    let durationMs: Double
    let samples: [TouchSample]
}

/// The JSON file written for one contact size check.
struct CheckFile: Codable {
    let phoneUDID: String
    let startedAt: Date
    let screenWidth: Double
    let screenHeight: Double
    var taps: [CheckTap]
}

/// Records taps from a real finger and from WDA side by side, so their
/// contact size (and the other touch values apps can read) can be compared.
@MainActor
final class TouchCheck: ObservableObject {
    @Published var tapper: Tapper = .me
    @Published private(set) var taps: [CheckTap] = []
    @Published private(set) var savedFile: URL?
    @Published private(set) var note = ""
    let startedAt = Date()

    private let udid: String
    private let fileURL: URL

    init(udid: String) {
        self.udid = udid
        let folder = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let safeUDID = udid.isEmpty ? "unknown" : String(udid.map { $0.isLetter || $0.isNumber ? $0 : "_" })
        let formatter = DateFormatter()
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        fileURL = folder.appendingPathComponent("touchcheck-\(safeUDID)-\(formatter.string(from: startedAt)).json")
    }

    func handle(_ gesture: CapturedGesture) {
        // Each finger-down of a double tap is already saved as its own tap.
        guard gesture.kind != .doubleTap else { return }
        taps.append(CheckTap(
            tapper: tapper,
            kind: gesture.kind,
            startedAtMs: gesture.startedAtMs,
            durationMs: gesture.durationMs,
            samples: gesture.samples
        ))
        save()
    }

    func taps(by who: Tapper) -> [CheckTap] { taps.filter { $0.tapper == who } }

    private func save() {
        let file = CheckFile(
            phoneUDID: udid,
            startedAt: startedAt,
            screenWidth: Double(UIScreen.main.bounds.width),
            screenHeight: Double(UIScreen.main.bounds.height),
            taps: taps
        )
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        do {
            try encoder.encode(file).write(to: fileURL, options: .atomic)
            savedFile = fileURL
            note = ""
        } catch {
            note = "Save failed: \(error.localizedDescription)"
        }
    }
}

/// What one tapper's touches looked like, using every sample taken while the
/// finger was down (the lift-off sample always reports a radius of 0).
struct TapperSummary {
    let taps: Int
    let swipes: Int
    let radii: [Double]
    let tolerances: [Double]
    let types: [String]
    let forces: [Double]

    init(_ touches: [CheckTap]) {
        let down = touches.flatMap { $0.samples.count > 1 ? Array($0.samples.dropLast()) : $0.samples }
        taps = touches.filter { $0.kind == .tap }.count
        swipes = touches.filter { [.swipeUp, .swipeDown, .swipeSide].contains($0.kind) }.count
        radii = Self.distinct(down.compactMap { $0.radius })
        tolerances = Self.distinct(down.compactMap { $0.radiusTolerance })
        types = Array(Set(down.compactMap { $0.touchType })).sorted()
        forces = Self.distinct(down.compactMap { $0.force })
    }

    private static func distinct(_ values: [Double]) -> [Double] {
        Array(Set(values.map { ($0 * 100).rounded() / 100 })).sorted()
    }

    static func text(_ values: [Double]) -> String {
        values.isEmpty ? "–" : values.map { String(format: "%.2f", $0) }.joined(separator: ", ")
    }
}

struct TouchCheckView: View {
    @StateObject private var check: TouchCheck
    @Environment(\.dismiss) private var dismiss

    init(udid: String) {
        _check = StateObject(wrappedValue: TouchCheck(udid: udid))
    }

    var body: some View {
        VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("Contact size check").font(.title3.bold())
                    Spacer()
                    if let url = check.savedFile {
                        ShareLink(item: url) { Image(systemName: "square.and.arrow.up") }
                    }
                    Button("Done") { dismiss() }
                }
                Picker("Who is tapping", selection: $check.tapper) {
                    ForEach(Tapper.allCases) { Text($0.label).tag($0) }
                }
                .pickerStyle(.segmented)
                Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 4) {
                    GridRow {
                        Text("").gridColumnAlignment(.leading)
                        Text("Me").bold()
                        Text("WDA").bold()
                    }
                    summaryRow("Taps") { "\($0.taps)" }
                    summaryRow("Swipes") { "\($0.swipes)" }
                    summaryRow("Contact size") { TapperSummary.text($0.radii) }
                    summaryRow("Size tolerance") { TapperSummary.text($0.tolerances) }
                    summaryRow("Touch type") { $0.types.isEmpty ? "–" : $0.types.joined(separator: ", ") }
                    summaryRow("Pressure") { TapperSummary.text($0.forces) }
                }
                .font(.caption.monospacedDigit())
                if !check.note.isEmpty {
                    Text(check.note).font(.caption).foregroundStyle(.red)
                }
            }
            .padding()
            .background(.regularMaterial)

            ZStack {
                (check.tapper == .me ? Color.blue : Color.orange).opacity(0.25)
                Text("Tap or swipe here\nRecording as: \(check.tapper.label)")
                    .font(.title2.bold())
                    .multilineTextAlignment(.center)
                    .foregroundStyle(.secondary)
                TouchPad(sessionStart: check.startedAt) { gesture in
                    check.handle(gesture)
                }
            }
        }
    }

    private func summaryRow(_ title: String, _ value: @escaping (TapperSummary) -> String) -> some View {
        GridRow {
            Text(title).foregroundStyle(.secondary)
            Text(value(TapperSummary(check.taps(by: .me))))
            Text(value(TapperSummary(check.taps(by: .wda))))
        }
    }
}
