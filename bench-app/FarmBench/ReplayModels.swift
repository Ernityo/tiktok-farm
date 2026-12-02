import Foundation
import UIKit

// The two files replay mode reads and writes (docs/bench-replay.md).
// Field names here are the JSON names: keep them in step with
// src/bench/scenario.ts (Scenario) and src/bench/replay-results.ts (ReplayResults).
// test/replay-results.test.ts parses a sample results file written by hand
// from these structs, so a renamed field shows up there.

// MARK: - scenario.json (written by the Mac)

struct ScenarioControl: Codable {
    let box: [Double]   // [x, y, width, height] in points
    let on: Bool?

    var rect: CGRect {
        guard box.count == 4 else { return .zero }
        return CGRect(x: box[0], y: box[1], width: box[2], height: box[3])
    }
}

struct ScenarioFrames: Codable {
    let images: [String]
    let intervalMs: Double
    let loop: Bool
}

struct ScenarioTextInput: Codable {
    let box: [Double]

    var rect: CGRect {
        guard box.count == 4 else { return .zero }
        return CGRect(x: box[0], y: box[1], width: box[2], height: box[3])
    }
}

struct ScenarioScreen: Codable {
    let id: String
    let app: String
    let screen: String
    let image: String
    let controls: [String: ScenarioControl]
    let next: [String: String]
    let tapPast: Bool
    let textInput: ScenarioTextInput?
    let frames: ScenarioFrames?
    let decision: String?
}

struct ScenarioDevice: Codable {
    let model: String
    let width: Double
    let height: Double
    let scale: Double
}

struct Scenario: Codable {
    let version: Int
    let name: String
    let createdAt: String
    let device: ScenarioDevice
    let start: String
    let order: [String]
    let screens: [ScenarioScreen]
    let verifiedOnly: Bool
}

/// A scenario found in Documents/scenarios, with the folder its images are in.
struct LoadedScenario {
    let scenario: Scenario
    let folder: URL

    func screen(_ id: String) -> ScenarioScreen? { scenario.screens.first { $0.id == id } }
    func imageURL(_ path: String) -> URL { folder.appendingPathComponent(path) }

    static var documents: URL { FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0] }

    /// The newest scenario (by createdAt) in Documents/scenarios. A scenario.json is looked
    /// for one and two folders deep, so a copy that nested the folder once more still loads.
    static func newest() -> (LoadedScenario?, String?) {
        let root = documents.appendingPathComponent("scenarios")
        let manager = FileManager.default
        guard let first = try? manager.contentsOfDirectory(at: root, includingPropertiesForKeys: nil) else {
            return (nil, "No scenarios folder in Documents yet. Push one from the Mac (see the README).")
        }
        var candidates: [URL] = []
        for folder in first {
            candidates.append(folder)
            if let inner = try? manager.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil) {
                candidates.append(contentsOf: inner)
            }
        }
        var found: [LoadedScenario] = []
        var problems: [String] = []
        for folder in candidates {
            let file = folder.appendingPathComponent("scenario.json")
            guard let data = try? Data(contentsOf: file) else { continue }
            do {
                let scenario = try JSONDecoder().decode(Scenario.self, from: data)
                found.append(LoadedScenario(scenario: scenario, folder: folder))
            } catch {
                problems.append("\(folder.lastPathComponent): \(error.localizedDescription)")
            }
        }
        guard let best = found.max(by: { $0.scenario.createdAt < $1.scenario.createdAt }) else {
            return (nil, problems.isEmpty ? "No scenario.json found in Documents/scenarios." : "Couldn't read: \(problems.joined(separator: "; "))")
        }
        return (best, nil)
    }
}

// MARK: - results-<time>.json (written by the app)

struct ReplayPoint: Codable {
    let x: Double
    let y: Double
}

/// A coalesced or predicted touch sample.
struct ReplaySubSample: Codable {
    let tMs: Double             // ms since the gesture's first touch
    let timestamp: Double       // UITouch.timestamp, seconds since the phone booted
    let x: Double
    let y: Double
    let preciseX: Double
    let preciseY: Double
    let radius: Double
    let radiusTolerance: Double
    let force: Double?          // nil when the phone has no pressure sensor
}

/// One UITouch sample, with everything an app can read from it.
struct ReplaySample: Codable {
    let finger: Int             // 0 = the first finger of the gesture
    let phase: String           // began, moved, stationary, ended, cancelled
    let tMs: Double             // ms since the gesture's first touch
    let timestamp: Double       // UITouch.timestamp, seconds since the phone booted
    let x: Double               // points
    let y: Double
    let preciseX: Double        // preciseLocation(in:)
    let preciseY: Double
    let radius: Double          // majorRadius
    let radiusTolerance: Double // majorRadiusTolerance
    let force: Double?
    let maximumPossibleForce: Double
    let altitudeAngle: Double
    let azimuthAngle: Double
    let type: String            // direct, indirect, pencil, pointer
    let tapCount: Int
    let coalesced: [ReplaySubSample]
    let predicted: [ReplaySubSample]
}

/// How a tap compares with the screen's buttons.
struct ReplayMatch: Codable {
    let control: String         // the button it landed in, or the nearest one
    let hit: Bool
    let missDistancePt: Double  // 0 for a hit; else the distance to the button's box edge
    let centreDistancePt: Double
}

/// What replay did after a gesture.
struct ReplayAction: Codable {
    let name: String            // a control name, swipeUp, swipeDown, doubleTap, back, tapPast, end, none
    let target: String?         // the screen shown next
}

struct ReplayGesture: Codable {
    let index: Int
    let kind: String            // tap, double_tap, long_press, swipe_up, swipe_down, swipe_side, other
    let screenId: String
    let startedAtMs: Double     // ms since the run started
    let durationMs: Double
    let fingers: Int
    let start: ReplayPoint
    let end: ReplayPoint
    let samples: [ReplaySample]
    let match: ReplayMatch?     // taps and double taps on a screen with buttons
    let action: ReplayAction?
}

struct ReplayFrameChange: Codable {
    let atMs: Double
    let frame: Int
}

struct ReplayVisit: Codable {
    let index: Int
    let screenId: String
    let atMs: Double
    let reason: String          // start, or the action name that led here
    let fromScreenId: String?
    let gestureIndex: Int?
    var frames: [ReplayFrameChange]
}

struct ReplayTyping: Codable {
    let screenId: String
    let atMs: Double
    let text: String            // the whole field after the change
    let location: Int           // the change: range replaced, and the new text
    let length: Int
    let replacement: String
}

enum ReplayValue: Codable {
    case bool(Bool)
    case number(Double)
    case text(String)

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let value = try? container.decode(Bool.self) { self = .bool(value) }
        else if let value = try? container.decode(Double.self) { self = .number(value) }
        else { self = .text(try container.decode(String.self)) }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .bool(let value): try container.encode(value)
        case .number(let value): try container.encode(value.isFinite ? value : 0)
        case .text(let value): try container.encode(value)
        }
    }
}

struct ReplayEnvironmentEvent: Codable {
    let atMs: Double
    let name: String
    let value: ReplayValue
}

struct ReplayCounts: Codable {
    var taps = 0
    var hits = 0
    var misses = 0
    var swipes = 0
    var screensShown = 0
    var accessibilityReads = 0
    var hoverEvents = 0
    var keyPresses = 0
}

struct ReplayScreenInfo: Codable {
    let width: Double
    let height: Double
    let scale: Double
    let nativeScale: Double
}

struct ReplayScenarioInfo: Codable {
    let name: String
    let createdAt: String
    let verifiedOnly: Bool
}

struct ReplayResults: Codable {
    var version = 1
    let phoneUDID: String
    let scenario: ReplayScenarioInfo
    let startedAt: Date
    let startedUptime: Double   // ProcessInfo.systemUptime at the start, to line up UITouch timestamps
    var updatedAt: Date
    var endedAt: Date?
    var finished = false
    var endReason: String?      // human-exit (three fingers), finger-time-up (a finger recording's time ran out)
    var recordedBy: String?     // "finger": a person's finger reference recording (bench:finger); nil: the farm
    let screen: ReplayScreenInfo
    let drawings: String        // off, hidden, visible
    var secureLayer: Bool       // the hide-from-capture layer was set up
    let boxes: Bool
    let autostart: Bool
    var visits: [ReplayVisit] = []
    var gestures: [ReplayGesture] = []
    var typing: [ReplayTyping] = []
    var environment: [ReplayEnvironmentEvent] = []
    /// When each accessibility read happened (ms since the start; the first 5000). The scorecard sets apart
    /// the ones iOS makes itself at each change of the text box (a finger gets those too).
    var accessibilityReadTimes: [Double] = []
    var counts = ReplayCounts()
}
