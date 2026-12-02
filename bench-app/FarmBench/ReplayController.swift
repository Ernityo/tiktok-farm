import GameController
import UIKit
import UIKit.UIGestureRecognizerSubclass

/// Sees every touch on the replay screen, including touches on the comment
/// text field, without delaying, cancelling or blocking anything. It never
/// leaves the "possible" state, so it never acts on its own.
final class TouchObserver: UIGestureRecognizer {
    var onTouches: ((Set<UITouch>, UIEvent) -> Void)?

    init() {
        super.init(target: nil, action: nil)
        cancelsTouchesInView = false
        delaysTouchesBegan = false
        delaysTouchesEnded = false
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) { onTouches?(touches, event) }
    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) { onTouches?(touches, event) }
    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) { onTouches?(touches, event) }
    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { onTouches?(touches, event) }
    override func canPrevent(_ preventedGestureRecognizer: UIGestureRecognizer) -> Bool { false }
    override func canBePrevented(by preventingGestureRecognizer: UIGestureRecognizer) -> Bool { false }
}

/// The replay screen's root view. Counts how often something reads its
/// accessibility tree (WDA / XCTest snapshots do; a person's finger doesn't,
/// except that iOS itself reads it about twice at each change of the text box).
final class ReplayRootView: UIView {
    var onAccessibilityRead: (() -> Void)?

    override var accessibilityElements: [Any]? {
        get { onAccessibilityRead?(); return super.accessibilityElements }
        set { super.accessibilityElements = newValue }
    }

    override func accessibilityElementCount() -> Int {
        onAccessibilityRead?()
        return super.accessibilityElementCount()
    }
}

/// Writes the results file off the main thread, in order, replacing it each time.
final class ResultsWriter {
    let url: URL
    private let queue = DispatchQueue(label: "farmbench.replay.results")
    private let encoder: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.sortedKeys]
        return encoder
    }()

    init(url: URL) { self.url = url }

    func write(_ results: ReplayResults, wait: Bool = false) {
        let work = { [encoder, url] in
            do { try encoder.encode(results).write(to: url, options: .atomic) }
            catch { NSLog("Farm Bench: results write failed: \(error)") }
        }
        if wait { queue.sync(execute: work) } else { queue.async(execute: work) }
    }
}

/// Full-screen replay of a scenario: shows its screens 1:1, records every
/// touch, reacts like the real app would (per the scenario's `next` links),
/// and writes results-<time>.json as it goes.
final class ReplayViewController: UIViewController, UITextFieldDelegate, UIGestureRecognizerDelegate {
    private let loaded: LoadedScenario
    private let drawingMode: DrawingMode
    private let showBoxes: Bool
    private let onFinish: (ReplayResults, URL) -> Void

    private var results: ReplayResults
    private let writer: ResultsWriter
    private let startUptime: TimeInterval

    private let root = ReplayRootView()
    private let imageView = UIImageView()
    private var inputField: UITextField?
    private var drawing: DrawingView?
    private var secureField: UITextField?
    private var overlayHost: UIView?

    private var currentId = ""
    private var images: [String: UIImage] = [:]
    private var frameTimer: Timer?
    private var frameIndex = 0
    private var flushTimer: Timer?
    private var envTimer: Timer?
    private var dirty = false
    private var envLast: [String: String] = [:]
    private var lastAccessibilityLog: TimeInterval = 0
    private var ended = false

    // A finger reference recording (bench:finger): the run ends by itself this long after the first touch.
    private let fingerSeconds: Double?
    private var fingerStartUptime: TimeInterval?
    private var countdownLabel: UILabel?
    private var countdownTimer: Timer?

    // The gesture being recorded (first finger down → last finger up).
    private struct LiveGesture {
        let screenId: String
        let downTime: TimeInterval
        var fingers: [ObjectIdentifier: Int] = [:]
        var active: Set<ObjectIdentifier> = []
        var samples: [ReplaySample] = []
        let primary: ObjectIdentifier
        let start: CGPoint
        var end: CGPoint
        var maxMove: CGFloat = 0
        var endTime: TimeInterval
    }

    private struct PendingTap {
        let time: TimeInterval
        let point: CGPoint
        let samples: [ReplaySample]
        let startedAtMs: Double
        let screenId: String
    }

    private var live: LiveGesture?
    private var lastTap: PendingTap?

    /// `fingerSeconds`: a finger reference recording of that many seconds (drawings are turned off,
    /// a countdown shows in the secure layer, and the results say `recordedBy: "finger"`).
    init(loaded: LoadedScenario, udid: String, drawingMode: DrawingMode, showBoxes: Bool, autostart: Bool,
         fingerSeconds: Double? = nil, onFinish: @escaping (ReplayResults, URL) -> Void) {
        self.loaded = loaded
        let finger = fingerSeconds.flatMap { $0 > 0 ? $0 : nil }
        self.fingerSeconds = finger
        // Nothing drawn on a finger recording: the person scrolls the screens as they are.
        self.drawingMode = finger == nil ? drawingMode : .off
        self.showBoxes = finger == nil ? showBoxes : false
        self.onFinish = onFinish
        let now = Date()
        startUptime = ProcessInfo.processInfo.systemUptime
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyyMMdd-HHmmss"
        writer = ResultsWriter(url: LoadedScenario.documents.appendingPathComponent("results-\(formatter.string(from: now)).json"))
        let screen = UIScreen.main
        results = ReplayResults(
            phoneUDID: udid,
            scenario: ReplayScenarioInfo(name: loaded.scenario.name, createdAt: loaded.scenario.createdAt, verifiedOnly: loaded.scenario.verifiedOnly),
            startedAt: now,
            startedUptime: startUptime,
            updatedAt: now,
            screen: ReplayScreenInfo(width: Double(screen.bounds.width), height: Double(screen.bounds.height),
                                     scale: Double(screen.scale), nativeScale: Double(screen.nativeScale)),
            drawings: (finger == nil ? drawingMode : .off).rawValue,
            secureLayer: false,
            boxes: finger == nil ? showBoxes : false,
            autostart: autostart
        )
        if finger != nil { results.recordedBy = "finger" }
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .fullScreen
        modalPresentationCapturesStatusBarAppearance = true
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    // MARK: System chrome: no status bar, home indicator hidden, edge swipes go to us first.

    override var prefersStatusBarHidden: Bool { true }
    override var prefersHomeIndicatorAutoHidden: Bool { true }
    override var preferredScreenEdgesDeferringSystemGestures: UIRectEdge { .all }
    override var canBecomeFirstResponder: Bool { true }
    override var supportedInterfaceOrientations: UIInterfaceOrientationMask { .portrait }

    override func loadView() {
        view = root
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        root.backgroundColor = .black
        root.isMultipleTouchEnabled = true
        root.insetsLayoutMarginsFromSafeArea = false
        imageView.contentMode = .scaleToFill
        imageView.isUserInteractionEnabled = false
        root.addSubview(imageView)

        let observer = TouchObserver()
        observer.onTouches = { [weak self] touches, event in self?.handle(touches, event: event) }
        root.addGestureRecognizer(observer)

        let exit = UILongPressGestureRecognizer(target: self, action: #selector(exitGesture(_:)))
        exit.numberOfTouchesRequired = 3
        exit.minimumPressDuration = 2
        exit.cancelsTouchesInView = false
        exit.delegate = self
        root.addGestureRecognizer(exit)

        let hover = UIHoverGestureRecognizer(target: self, action: #selector(hoverGesture(_:)))
        hover.delegate = self
        root.addGestureRecognizer(hover)

        root.onAccessibilityRead = { [weak self] in self?.accessibilityRead() }
        setUpDrawings()
        setUpCountdown()
        startEnvironmentChecks()
        show(loaded.scenario.start, reason: "start", from: nil, gesture: nil)
        flushTimer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in self?.flushIfDirty() }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        becomeFirstResponder()
        setNeedsStatusBarAppearanceUpdate()
        setNeedsUpdateOfHomeIndicatorAutoHidden()
        setNeedsUpdateOfScreenEdgesDeferringSystemGestures()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        // Exactly 1:1 from the top-left corner, ignoring safe areas: an 828 × 1792
        // image at scale 2 covers the XR's 414 × 896 points, a 750 × 1334 one the SE's 375 × 667.
        let device = loaded.scenario.device
        imageView.frame = CGRect(x: 0, y: 0, width: device.width, height: device.height)
        overlayHost?.frame = root.bounds
        drawing?.frame = root.bounds
        if abs(root.bounds.width - device.width) > 0.5 || abs(root.bounds.height - device.height) > 0.5 {
            recordIfChanged("screenSizeMismatch", .text("\(Int(root.bounds.width))x\(Int(root.bounds.height)) vs \(Int(device.width))x\(Int(device.height))"))
        }
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }

    // MARK: Time

    private var nowMs: Double { (ProcessInfo.processInfo.systemUptime - startUptime) * 1000 }
    private func ms(_ timestamp: TimeInterval) -> Double { (timestamp - startUptime) * 1000 }

    // MARK: Screens

    private func screen(_ id: String) -> ScenarioScreen? { loaded.screen(id) }
    private var current: ScenarioScreen? { screen(currentId) }

    private func image(_ path: String) -> UIImage? {
        if let cached = images[path] { return cached }
        guard let data = try? Data(contentsOf: loaded.imageURL(path)), let image = UIImage(data: data, scale: CGFloat(loaded.scenario.device.scale)) else { return nil }
        let ready = image.preparingForDisplay() ?? image
        images[path] = ready
        return ready
    }

    private func show(_ id: String, reason: String, from: String?, gesture: Int?) {
        guard let next = screen(id) else {
            recordEnvironment("missingScreen", .text(id))
            return
        }
        view.endEditing(true)
        currentId = id
        lastTap = nil
        frameTimer?.invalidate()
        frameTimer = nil
        frameIndex = 0
        imageView.image = image(next.image)
        if imageView.image == nil { recordEnvironment("missingImage", .text(next.image)) }

        inputField?.removeFromSuperview()
        inputField = nil
        if let input = next.textInput {
            let field = UITextField(frame: input.rect)
            field.delegate = self
            field.borderStyle = .none
            field.backgroundColor = .clear
            field.font = .systemFont(ofSize: 15)
            field.textColor = .label
            // A send key ("envoyer"), as in TikTok's comment box. iOS still adds an emoji key in this
            // app that the real apps don't have, so the farm reads this keyboard with its own reference
            // (src/devices/keyboards/iphone828-fr-azerty-light-emoji-key), one for every app.
            field.returnKeyType = .send
            field.addTarget(self, action: #selector(textChanged(_:)), for: .editingChanged)
            root.insertSubview(field, aboveSubview: imageView)
            inputField = field
        }

        if let frames = next.frames, frames.images.count > 1 {
            frameTimer = Timer.scheduledTimer(withTimeInterval: max(frames.intervalMs, 50) / 1000, repeats: true) { [weak self] _ in
                self?.advanceFrame()
            }
        }

        results.visits.append(ReplayVisit(index: results.visits.count, screenId: id, atMs: nowMs, reason: reason,
                                          fromScreenId: from, gestureIndex: gesture, frames: []))
        results.counts.screensShown += 1
        drawing?.boxes = next.controls.values.map(\.rect)
        drawing?.clearDots()
        updateCounter()
        flush()
    }

    private func advanceFrame() {
        guard let frames = current?.frames else { return }
        var index = frameIndex + 1
        if index >= frames.images.count {
            if frames.loop { index = 0 } else { frameTimer?.invalidate(); frameTimer = nil; return }
        }
        frameIndex = index
        imageView.image = image(frames.images[index])
        if !results.visits.isEmpty {
            results.visits[results.visits.count - 1].frames.append(ReplayFrameChange(atMs: nowMs, frame: index))
        }
        dirty = true
    }

    // MARK: Drawings

    private func setUpDrawings() {
        guard drawingMode != .off else { return }
        let drawing = DrawingView(frame: root.bounds)
        drawing.showBoxes = showBoxes
        self.drawing = drawing
        if drawingMode == .hidden {
            let field = UITextField()
            if let canvas = SecureLayer.make(field: field) {
                secureField = field
                canvas.frame = root.bounds
                canvas.autoresizingMask = [.flexibleWidth, .flexibleHeight]
                root.addSubview(canvas)
                canvas.addSubview(drawing)
                overlayHost = canvas
                results.secureLayer = true
                return
            }
            recordEnvironment("secureLayerUnavailable", .bool(true))
        }
        root.addSubview(drawing)
    }

    // MARK: Finger recording countdown

    /// A small countdown at the top, inside the secure layer (left out of screenshots and recordings).
    private func setUpCountdown() {
        guard let seconds = fingerSeconds else { return }
        let label = UILabel()
        label.font = .monospacedDigitSystemFont(ofSize: 13, weight: .semibold)
        label.textColor = .white
        label.backgroundColor = UIColor.black.withAlphaComponent(0.55)
        label.textAlignment = .center
        label.layer.cornerRadius = 8
        label.layer.masksToBounds = true
        label.isUserInteractionEnabled = false
        countdownLabel = label
        if overlayHost == nil {
            let field = UITextField()
            if let canvas = SecureLayer.make(field: field) {
                secureField = field
                canvas.frame = root.bounds
                canvas.autoresizingMask = [.flexibleWidth, .flexibleHeight]
                root.addSubview(canvas)
                overlayHost = canvas
                results.secureLayer = true
            } else {
                // No farm capture runs during a finger recording, so a visible countdown does no harm.
                recordEnvironment("secureLayerUnavailable", .bool(true))
            }
        }
        (overlayHost ?? root).addSubview(label)
        updateCountdown(remaining: seconds)
        countdownTimer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in self?.tickCountdown() }
    }

    private func tickCountdown() {
        guard let seconds = fingerSeconds, !ended else { return }
        guard let started = fingerStartUptime else {
            updateCountdown(remaining: seconds)
            return
        }
        let remaining = seconds - (ProcessInfo.processInfo.systemUptime - started)
        updateCountdown(remaining: max(0, remaining))
        // Time is up: end as soon as no finger is down (a swipe in progress is kept whole).
        if remaining <= 0 && live == nil { end(reason: "finger-time-up") }
    }

    private func updateCountdown(remaining: Double) {
        guard let label = countdownLabel else { return }
        if fingerStartUptime == nil {
            label.text = "Recording your finger · starts at your first touch · \(Int(remaining.rounded())) s"
        } else {
            let left = Int(remaining.rounded(.up))
            label.text = "Recording your finger · \(left / 60):\(String(format: "%02d", left % 60)) left"
        }
        label.sizeToFit()
        let width = min(label.bounds.width + 20, root.bounds.width - 16)
        label.frame = CGRect(x: (root.bounds.width - width) / 2, y: 48, width: width, height: 24)
    }

    private func updateCounter() {
        drawing?.setCounter(hits: results.counts.hits, misses: results.counts.misses, screens: results.counts.screensShown)
    }

    // MARK: Touches

    private func handle(_ touches: Set<UITouch>, event: UIEvent) {
        guard !ended else { return }
        for touch in touches.sorted(by: { $0.timestamp < $1.timestamp }) {
            let id = ObjectIdentifier(touch)
            if touch.phase == .began {
                if fingerSeconds != nil && fingerStartUptime == nil {
                    fingerStartUptime = touch.timestamp
                    tickCountdown()
                }
                if live == nil {
                    let point = touch.location(in: root)
                    live = LiveGesture(screenId: currentId, downTime: touch.timestamp, primary: id, start: point, end: point, endTime: touch.timestamp)
                }
                if live!.fingers[id] == nil { live!.fingers[id] = live!.fingers.count }
                live!.active.insert(id)
            }
            guard var gesture = live, let finger = gesture.fingers[id] else { continue }
            gesture.samples.append(sample(touch, finger: finger, event: event, downTime: gesture.downTime))
            let point = touch.location(in: root)
            if id == gesture.primary {
                gesture.end = point
                gesture.endTime = touch.timestamp
                gesture.maxMove = max(gesture.maxMove, hypot(point.x - gesture.start.x, point.y - gesture.start.y))
            }
            drawing?.moveFinger(finger, to: point)
            if touch.phase == .ended || touch.phase == .cancelled {
                gesture.active.remove(id)
                drawing?.liftFinger(finger)
            }
            live = gesture
            if gesture.active.isEmpty {
                live = nil
                finish(gesture, cancelled: touch.phase == .cancelled)
            }
        }
    }

    private func finish(_ gesture: LiveGesture, cancelled: Bool) {
        let durationMs = (gesture.endTime - gesture.downTime) * 1000
        let startedAtMs = ms(gesture.downTime)
        let travel = max(hypot(gesture.end.x - gesture.start.x, gesture.end.y - gesture.start.y), gesture.maxMove)
        let fingers = gesture.fingers.count
        let kind: String
        if cancelled {
            kind = "other"
        } else if travel >= 60 {
            let dx = gesture.end.x - gesture.start.x, dy = gesture.end.y - gesture.start.y
            kind = abs(dy) >= abs(dx) ? (dy < 0 ? "swipe_up" : "swipe_down") : "swipe_side"
        } else if travel < 30 && durationMs <= 350 {
            kind = "tap"
        } else if travel < 30 && durationMs >= 500 {
            kind = "long_press"
        } else {
            kind = "other"
        }
        let screenId = gesture.screenId

        if kind == "tap" {
            emit(kind: kind, screenId: screenId, startedAtMs: startedAtMs, durationMs: durationMs, fingers: fingers,
                 start: gesture.start, end: gesture.end, samples: gesture.samples)
            if fingers == 1, let previous = lastTap, previous.screenId == currentId,
               gesture.endTime - previous.time <= 0.45,
               hypot(gesture.end.x - previous.point.x, gesture.end.y - previous.point.y) < 50 {
                // One record holding both taps, with times from the first tap.
                let offset = startedAtMs - previous.startedAtMs
                let combined = previous.samples + gesture.samples.map { $0.shifted(by: offset) }
                lastTap = nil
                emit(kind: "double_tap", screenId: currentId, startedAtMs: previous.startedAtMs, durationMs: offset + durationMs,
                     fingers: 1, start: previous.point, end: gesture.end, samples: combined)
            } else if fingers == 1 && currentId == screenId {
                lastTap = PendingTap(time: gesture.endTime, point: gesture.end, samples: gesture.samples,
                                     startedAtMs: startedAtMs, screenId: currentId)
            }
        } else {
            lastTap = nil
            emit(kind: kind, screenId: screenId, startedAtMs: startedAtMs, durationMs: durationMs, fingers: fingers,
                 start: gesture.start, end: gesture.end, samples: gesture.samples)
        }
    }

    private func emit(kind: String, screenId: String, startedAtMs: Double, durationMs: Double, fingers: Int,
                      start: CGPoint, end: CGPoint, samples: [ReplaySample]) {
        let index = results.gestures.count
        let screen = self.screen(screenId)
        var match: ReplayMatch?
        if kind == "tap" || kind == "double_tap", let screen {
            match = Self.match(end, controls: screen.controls)
        }
        // Only a one-finger gesture on the screen that is still showing changes the screen.
        var action: ReplayAction?
        var target: String?
        if fingers == 1, screenId == currentId, let screen {
            (action, target) = reaction(kind: kind, at: end, on: screen)
        }
        results.gestures.append(ReplayGesture(
            index: index, kind: kind, screenId: screenId, startedAtMs: startedAtMs, durationMs: durationMs, fingers: fingers,
            start: ReplayPoint(x: Double(start.x), y: Double(start.y)), end: ReplayPoint(x: Double(end.x), y: Double(end.y)),
            samples: samples, match: match, action: action
        ))
        switch kind {
        case "tap":
            results.counts.taps += 1
            if let match { if match.hit { results.counts.hits += 1 } else { results.counts.misses += 1 } }
            drawing?.addDot(end, hit: match?.hit)
        case "swipe_up", "swipe_down", "swipe_side":
            results.counts.swipes += 1
        default:
            break
        }
        updateCounter()
        if let target { show(target, reason: action?.name ?? "none", from: screenId, gesture: index) }
        flush()
    }

    /// What the real app would do, from the scenario's links.
    private func reaction(kind: String, at point: CGPoint, on screen: ScenarioScreen) -> (ReplayAction?, String?) {
        let order = loaded.scenario.order
        let position = order.firstIndex(of: screen.id)
        let control = Self.control(at: point, controls: screen.controls)
        func go(_ name: String, _ target: String?) -> (ReplayAction?, String?) {
            (ReplayAction(name: name, target: target), target)
        }
        switch kind {
        case "tap":
            if let control, let target = screen.next[control] { return go(control, target) }
            if let input = screen.textInput, input.rect.contains(point) { return (nil, nil) }
            if screen.tapPast {
                let following = position.flatMap { $0 + 1 < order.count ? order[$0 + 1] : nil }
                return go("tapPast", screen.next["back"] ?? following)
            }
            return (nil, nil)
        case "double_tap":
            guard control == nil, let target = screen.next["doubleTap"] ?? screen.next["like"] else { return (nil, nil) }
            return go("doubleTap", target)
        case "swipe_up":
            let following = position.flatMap { $0 + 1 < order.count ? order[$0 + 1] : nil }
            if let target = screen.next["swipeUp"] ?? following { return go("swipeUp", target) }
            return go("end", nil)
        case "swipe_down":
            let previous = position.flatMap { $0 > 0 ? order[$0 - 1] : nil }
            if let target = screen.next["swipeDown"] ?? previous { return go("swipeDown", target) }
            return go("end", nil)
        case "swipe_side":
            if let target = screen.next["back"] { return go("back", target) }
            return (nil, nil)
        default:
            return (nil, nil)
        }
    }

    /// The button whose box holds the point (the smallest when boxes overlap).
    static func control(at point: CGPoint, controls: [String: ScenarioControl]) -> String? {
        controls.filter { $0.value.rect.contains(point) }
            .min { $0.value.rect.width * $0.value.rect.height < $1.value.rect.width * $1.value.rect.height }?.key
    }

    static func match(_ point: CGPoint, controls: [String: ScenarioControl]) -> ReplayMatch? {
        if let name = control(at: point, controls: controls), let rect = controls[name]?.rect {
            return ReplayMatch(control: name, hit: true, missDistancePt: 0, centreDistancePt: Double(hypot(point.x - rect.midX, point.y - rect.midY)))
        }
        let nearest = controls.map { (name: $0.key, rect: $0.value.rect, distance: distance(point, to: $0.value.rect)) }
            .min { $0.distance < $1.distance }
        guard let nearest else { return nil }
        return ReplayMatch(control: nearest.name, hit: false, missDistancePt: Double(nearest.distance),
                           centreDistancePt: Double(hypot(point.x - nearest.rect.midX, point.y - nearest.rect.midY)))
    }

    static func distance(_ point: CGPoint, to rect: CGRect) -> CGFloat {
        let dx = max(rect.minX - point.x, 0, point.x - rect.maxX)
        let dy = max(rect.minY - point.y, 0, point.y - rect.maxY)
        return hypot(dx, dy)
    }

    private func sample(_ touch: UITouch, finger: Int, event: UIEvent?, downTime: TimeInterval) -> ReplaySample {
        let point = touch.location(in: root)
        let precise = touch.preciseLocation(in: root)
        let sub: (UITouch) -> ReplaySubSample = { [root] t in
            let p = t.location(in: root), pp = t.preciseLocation(in: root)
            return ReplaySubSample(tMs: (t.timestamp - downTime) * 1000, timestamp: t.timestamp,
                                   x: Double(p.x), y: Double(p.y), preciseX: Double(pp.x), preciseY: Double(pp.y),
                                   radius: Double(t.majorRadius), radiusTolerance: Double(t.majorRadiusTolerance),
                                   force: t.maximumPossibleForce > 0 ? Double(t.force) : nil)
        }
        return ReplaySample(
            finger: finger,
            phase: Self.phaseName(touch.phase),
            tMs: (touch.timestamp - downTime) * 1000,
            timestamp: touch.timestamp,
            x: Double(point.x), y: Double(point.y),
            preciseX: Double(precise.x), preciseY: Double(precise.y),
            radius: Double(touch.majorRadius),
            radiusTolerance: Double(touch.majorRadiusTolerance),
            force: touch.maximumPossibleForce > 0 ? Double(touch.force) : nil,
            maximumPossibleForce: Double(touch.maximumPossibleForce),
            altitudeAngle: Self.finite(touch.altitudeAngle),
            azimuthAngle: Self.finite(touch.azimuthAngle(in: root)),
            type: Self.typeName(touch.type),
            tapCount: touch.tapCount,
            coalesced: (event?.coalescedTouches(for: touch) ?? []).map(sub),
            predicted: (event?.predictedTouches(for: touch) ?? []).map(sub)
        )
    }

    private static func finite(_ value: CGFloat) -> Double { value.isFinite ? Double(value) : 0 }

    private static func phaseName(_ phase: UITouch.Phase) -> String {
        switch phase {
        case .began: return "began"
        case .moved: return "moved"
        case .stationary: return "stationary"
        case .ended: return "ended"
        case .cancelled: return "cancelled"
        case .regionEntered: return "regionEntered"
        case .regionMoved: return "regionMoved"
        case .regionExited: return "regionExited"
        @unknown default: return "unknown"
        }
    }

    private static func typeName(_ type: UITouch.TouchType) -> String {
        switch type {
        case .direct: return "direct"
        case .indirect: return "indirect"
        case .pencil: return "pencil"
        case .indirectPointer: return "pointer"
        @unknown default: return "unknown"
        }
    }

    // MARK: Typing

    func textField(_ textField: UITextField, shouldChangeCharactersIn range: NSRange, replacementString string: String) -> Bool {
        let old = (textField.text ?? "") as NSString
        let text = old.replacingCharacters(in: range, with: string)
        results.typing.append(ReplayTyping(screenId: currentId, atMs: nowMs, text: text, location: range.location,
                                           length: range.length, replacement: string))
        dirty = true
        return true
    }

    @objc private func textChanged(_ field: UITextField) {
        // Changes that skip shouldChangeCharactersIn (autocorrect, dictation) still land here.
        let text = field.text ?? ""
        if results.typing.last?.text != text {
            results.typing.append(ReplayTyping(screenId: currentId, atMs: nowMs, text: text, location: 0, length: 0, replacement: ""))
            dirty = true
        }
    }

    func textFieldDidBeginEditing(_ textField: UITextField) { recordEnvironment("keyboardOpened", .text(currentId)) }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        recordEnvironment("textReturn", .text(textField.text ?? ""))
        return true
    }

    // MARK: Environment

    private func recordEnvironment(_ name: String, _ value: ReplayValue) {
        results.environment.append(ReplayEnvironmentEvent(atMs: nowMs, name: name, value: value))
        dirty = true
    }

    private func recordIfChanged(_ name: String, _ value: ReplayValue) {
        let key: String
        switch value {
        case .bool(let v): key = "\(v)"
        case .number(let v): key = "\(v)"
        case .text(let v): key = v
        }
        guard envLast[name] != key else { return }
        envLast[name] = key
        recordEnvironment(name, value)
    }

    private func startEnvironmentChecks() {
        checkEnvironment()
        let center = NotificationCenter.default
        let names: [Notification.Name] = [
            UIScreen.capturedDidChangeNotification,
            UIAccessibility.assistiveTouchStatusDidChangeNotification,
            UIAccessibility.voiceOverStatusDidChangeNotification,
            UIAccessibility.switchControlStatusDidChangeNotification,
            .GCMouseDidConnect, .GCMouseDidDisconnect,
            .GCKeyboardDidConnect, .GCKeyboardDidDisconnect,
        ]
        for name in names {
            center.addObserver(self, selector: #selector(environmentChanged), name: name, object: nil)
        }
        // The scene's capture state has no notification: it changes as a trait.
        registerForTraitChanges([UITraitSceneCaptureState.self]) { (self: Self, _: UITraitCollection) in
            self.checkEnvironment()
        }
        center.addObserver(self, selector: #selector(wentToBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)
        center.addObserver(self, selector: #selector(cameBack), name: UIApplication.willEnterForegroundNotification, object: nil)
        envTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.checkEnvironment() }
    }

    @objc private func environmentChanged() { checkEnvironment() }

    private func checkEnvironment() {
        recordIfChanged("screenCaptured", .bool(UIScreen.main.isCaptured))
        // What apps read since iOS 18 deprecated UIScreen.isCaptured.
        recordIfChanged("sceneCaptured", .bool(traitCollection.sceneCaptureState == .active))
        recordIfChanged("assistiveTouch", .bool(UIAccessibility.isAssistiveTouchRunning))
        recordIfChanged("voiceOver", .bool(UIAccessibility.isVoiceOverRunning))
        recordIfChanged("switchControl", .bool(UIAccessibility.isSwitchControlRunning))
        recordIfChanged("mice", .number(Double(GCMouse.mice().count)))
        recordIfChanged("hardwareKeyboard", .bool(GCKeyboard.coalesced != nil))
    }

    @objc private func wentToBackground() {
        recordEnvironment("background", .bool(true))
        flush(wait: true)
    }

    @objc private func cameBack() { recordEnvironment("background", .bool(false)) }

    @objc private func hoverGesture(_ recognizer: UIHoverGestureRecognizer) {
        results.counts.hoverEvents += 1
        if results.counts.hoverEvents <= 50 {
            let p = recognizer.location(in: root)
            recordEnvironment("hover", .text(String(format: "%.1f,%.1f state %d", p.x, p.y, recognizer.state.rawValue)))
        }
        dirty = true
    }

    private func accessibilityRead() {
        results.counts.accessibilityReads += 1
        if results.accessibilityReadTimes.count < 5000 { results.accessibilityReadTimes.append(nowMs) }
        let now = ProcessInfo.processInfo.systemUptime
        if now - lastAccessibilityLog >= 1 {
            lastAccessibilityLog = now
            recordEnvironment("accessibilityRead", .number(Double(results.counts.accessibilityReads)))
        }
        dirty = true
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        for press in presses {
            results.counts.keyPresses += 1
            let key = press.key.map { "key \($0.keyCode.rawValue) \($0.charactersIgnoringModifiers)" } ?? "press type \(press.type.rawValue)"
            recordEnvironment("keyPress", .text(key))
        }
        super.pressesBegan(presses, with: event)
    }

    // MARK: Saving and leaving

    private func flushIfDirty() {
        if dirty { flush() }
    }

    private func flush(wait: Bool = false) {
        dirty = false
        results.updatedAt = Date()
        writer.write(results, wait: wait)
    }

    @objc private func exitGesture(_ recognizer: UILongPressGestureRecognizer) {
        guard recognizer.state == .began else { return }
        end(reason: "human-exit")
    }

    private func end(reason: String) {
        guard !ended else { return }
        ended = true
        frameTimer?.invalidate()
        flushTimer?.invalidate()
        envTimer?.invalidate()
        countdownTimer?.invalidate()
        NotificationCenter.default.removeObserver(self)
        view.endEditing(true)
        results.finished = true
        results.endedAt = Date()
        results.endReason = reason
        flush(wait: true)
        let finished = results
        let url = writer.url
        dismiss(animated: true) { [onFinish] in onFinish(finished, url) }
    }
}

extension ReplaySample {
    func shifted(by ms: Double) -> ReplaySample {
        ReplaySample(finger: finger, phase: phase, tMs: tMs + ms, timestamp: timestamp, x: x, y: y, preciseX: preciseX, preciseY: preciseY,
                     radius: radius, radiusTolerance: radiusTolerance, force: force, maximumPossibleForce: maximumPossibleForce,
                     altitudeAngle: altitudeAngle, azimuthAngle: azimuthAngle, type: type, tapCount: tapCount,
                     coalesced: coalesced.map { $0.shifted(by: ms) }, predicted: predicted.map { $0.shifted(by: ms) })
    }
}

extension ReplaySubSample {
    func shifted(by ms: Double) -> ReplaySubSample {
        ReplaySubSample(tMs: tMs + ms, timestamp: timestamp, x: x, y: y, preciseX: preciseX, preciseY: preciseY,
                        radius: radius, radiusTolerance: radiusTolerance, force: force)
    }
}
