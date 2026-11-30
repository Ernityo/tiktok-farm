import SwiftUI
import UIKit

/// Replay mode's menu screen: the newest scenario, the drawing options, Start,
/// and the last run's summary.
@MainActor
final class ReplayModel: ObservableObject {
    @Published private(set) var loaded: LoadedScenario?
    @Published private(set) var problem: String?
    @Published var drawings: DrawingMode {
        didSet { UserDefaults.standard.set(drawings.rawValue, forKey: Self.drawingsKey) }
    }
    @Published var boxes: Bool {
        didSet { UserDefaults.standard.set(boxes, forKey: Self.boxesKey) }
    }
    @Published private(set) var lastResults: ReplayResults?
    @Published private(set) var lastFile: URL?
    @Published private(set) var lastScenario: LoadedScenario?

    // Launch arguments with these names (devicectl ... -replayAutostart YES -replayDrawings hidden -replayBoxes NO)
    // override the saved choices for that launch.
    static let autostartKey = "replayAutostart"
    static let drawingsKey = "replayDrawings"
    static let boxesKey = "replayBoxes"
    /// -replayFingerSeconds N: a finger reference recording of N seconds (with -replayAutostart YES, it starts by itself).
    static let fingerSecondsKey = "replayFingerSeconds"
    static let defaultFingerSeconds = 60
    private static var autostarted = false

    /// The finger recording's length: the launch argument when given, else 60 s.
    var fingerSeconds: Int {
        let asked = UserDefaults.standard.integer(forKey: Self.fingerSecondsKey)
        return asked > 0 ? asked : Self.defaultFingerSeconds
    }

    init() {
        let defaults = UserDefaults.standard
        drawings = DrawingMode(rawValue: defaults.string(forKey: Self.drawingsKey) ?? "") ?? .off
        boxes = defaults.bool(forKey: Self.boxesKey)
        reload()
    }

    func reload() {
        let (loaded, problem) = LoadedScenario.newest()
        self.loaded = loaded
        self.problem = problem
    }

    /// Starts replay once per launch when the app was launched with -replayAutostart YES.
    func autostartIfAsked(udid: String) {
        guard !Self.autostarted, UserDefaults.standard.bool(forKey: Self.autostartKey) else { return }
        Self.autostarted = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
            guard let self else { return }
            self.reload()
            let finger = UserDefaults.standard.integer(forKey: Self.fingerSecondsKey) > 0
            self.start(udid: udid, autostart: true, fingerSeconds: finger ? self.fingerSeconds : nil)
        }
    }

    /// `fingerSeconds`: record the person's finger for that long instead of a farm run.
    func start(udid: String, autostart: Bool = false, fingerSeconds: Int? = nil) {
        guard let loaded else { return }
        let controller = ReplayViewController(loaded: loaded, udid: udid, drawingMode: drawings, showBoxes: boxes,
                                              autostart: autostart, fingerSeconds: fingerSeconds.map(Double.init)) { [weak self] results, url in
            self?.lastResults = results
            self?.lastFile = url
            self?.lastScenario = loaded
        }
        guard let top = Self.topController() else { return }
        top.present(controller, animated: !autostart)
    }

    private static func topController() -> UIViewController? {
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive } ?? UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        var top = scene?.windows.first { $0.isKeyWindow }?.rootViewController ?? scene?.windows.first?.rootViewController
        while let presented = top?.presentedViewController { top = presented }
        return top
    }
}

struct ReplayView: View {
    @ObservedObject var model: ReplayModel
    let udid: String
    @State private var showTaps = false

    var body: some View {
        Form {
            Section {
                if let loaded = model.loaded {
                    LabeledContent("Name", value: loaded.scenario.name)
                    LabeledContent("Screens", value: "\(loaded.scenario.screens.count)")
                    LabeledContent("Made", value: loaded.scenario.createdAt)
                    if !loaded.scenario.verifiedOnly {
                        Text("Has unconfirmed screens: a dry run only.").foregroundStyle(.orange)
                    }
                } else {
                    Text(model.problem ?? "No scenario yet.").foregroundStyle(.secondary)
                }
                Button("Look again") { model.reload() }
            } header: {
                Text("Scenario")
            } footer: {
                Text("The newest scenario the Mac pushed into Documents/scenarios.")
            }

            Section {
                Picker("Tap drawings", selection: $model.drawings) {
                    ForEach(DrawingMode.allCases) { Text($0.label).tag($0) }
                }
                Toggle("Show button outlines", isOn: $model.boxes)
                    .disabled(model.drawings == .off)
            } header: {
                Text("Drawings")
            } footer: {
                Text("Dots where taps land (green inside the button, red outside), trails along swipes, and a counter. \"Hidden from screenshots\" puts them in a layer iOS leaves out of screenshots.")
            }

            Section {
                Button("Start") { model.start(udid: udid) }
                    .disabled(model.loaded == nil)
                Button("Record my finger (\(model.fingerSeconds) s)") { model.start(udid: udid, fingerSeconds: model.fingerSeconds) }
                    .disabled(model.loaded == nil)
            } footer: {
                Text("Record my finger: scroll, like and tap the buttons like you normally would; it stops by itself \(model.fingerSeconds) s after your first touch (drawings off). To leave replay early, hold three fingers on the screen for 2 seconds.")
            }

            if let results = model.lastResults {
                Section("Last run") {
                    if results.recordedBy == "finger" {
                        LabeledContent("Recorded by", value: "your finger")
                    }
                    LabeledContent("Taps", value: "\(results.counts.taps)")
                    LabeledContent("Inside the button", value: "\(results.counts.hits)")
                    LabeledContent("Outside the button", value: "\(results.counts.misses)")
                    LabeledContent("Swipes", value: "\(results.counts.swipes)")
                    LabeledContent("Screens shown", value: "\(results.counts.screensShown)")
                    Button("Replay taps") { showTaps = true }
                    if let url = model.lastFile {
                        Text(url.lastPathComponent).font(.footnote.monospaced())
                        ShareLink(item: url) { Label("Share results", systemImage: "square.and.arrow.up") }
                    }
                }
            }
        }
        .navigationTitle("Replay")
        .sheet(isPresented: $showTaps) {
            if let results = model.lastResults, let scenario = model.lastScenario {
                TapReplayView(results: results, loaded: scenario)
            }
        }
    }
}

/// After a run: every screen that was shown, with all the taps and swipes made on it.
struct TapReplayView: View {
    let results: ReplayResults
    let loaded: LoadedScenario
    @Environment(\.dismiss) private var dismiss

    private var screenIds: [String] {
        var seen = Set<String>()
        return results.visits.map(\.screenId).filter { seen.insert($0).inserted }
    }

    var body: some View {
        NavigationStack {
            TabView {
                ForEach(screenIds, id: \.self) { id in
                    TapReplayPage(screen: loaded.screen(id), image: loaded.screen(id).flatMap { Self.image(loaded.imageURL($0.image)) },
                                  gestures: results.gestures.filter { $0.screenId == id }, size: loaded.scenario.device)
                        .padding(.bottom, 30)
                }
            }
            .tabViewStyle(.page(indexDisplayMode: .always))
            .background(Color.black)
            .navigationTitle("Replay taps")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
    }

    static func image(_ url: URL) -> UIImage? {
        guard let data = try? Data(contentsOf: url) else { return nil }
        return UIImage(data: data, scale: 2)
    }
}

struct TapReplayPage: View {
    let screen: ScenarioScreen?
    let image: UIImage?
    let gestures: [ReplayGesture]
    let size: ScenarioDevice

    var body: some View {
        let taps = gestures.filter { $0.kind == "tap" }
        VStack(spacing: 6) {
            Text(screen?.id ?? "?").font(.caption.monospaced()).foregroundStyle(.white)
            Text("\(taps.filter { $0.match?.hit == true }.count) inside · \(taps.filter { $0.match?.hit == false }.count) outside · \(gestures.count) gestures")
                .font(.caption2).foregroundStyle(.white.opacity(0.7))
            ZStack {
                if let image {
                    Image(uiImage: image).resizable()
                } else {
                    Color.gray
                }
                Canvas { context, canvas in
                    let scale = canvas.width / size.width
                    func point(_ x: Double, _ y: Double) -> CGPoint { CGPoint(x: x * scale, y: y * scale) }
                    for control in screen?.controls.values.map(\.rect) ?? [] {
                        let rect = CGRect(x: control.minX * scale, y: control.minY * scale, width: control.width * scale, height: control.height * scale)
                        context.stroke(Path(rect), with: .color(.cyan.opacity(0.8)), lineWidth: 1)
                    }
                    for gesture in gestures where gesture.kind.hasPrefix("swipe") || gesture.kind == "other" {
                        var path = Path()
                        let points = gesture.samples.filter { $0.finger == 0 }.map { point($0.x, $0.y) }
                        guard let first = points.first else { continue }
                        path.move(to: first)
                        points.dropFirst().forEach { path.addLine(to: $0) }
                        context.stroke(path, with: .color(.orange), style: StrokeStyle(lineWidth: 2.5, lineCap: .round, lineJoin: .round))
                    }
                    for gesture in gestures where gesture.kind == "tap" || gesture.kind == "long_press" {
                        let center = point(gesture.end.x, gesture.end.y)
                        let color: Color = gesture.match.map { $0.hit ? .green : .red } ?? .yellow
                        let rect = CGRect(x: center.x - 5, y: center.y - 5, width: 10, height: 10)
                        context.fill(Path(ellipseIn: rect), with: .color(color))
                        context.stroke(Path(ellipseIn: rect), with: .color(.white), lineWidth: 1)
                    }
                }
            }
            .aspectRatio(size.width / size.height, contentMode: .fit)
        }
        .padding(.horizontal)
    }
}
