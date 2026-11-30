import UIKit

/// Where the live tap drawings go.
enum DrawingMode: String, CaseIterable, Identifiable {
    case off
    case hidden    // inside a secure text field's layer: left out of screenshots and recordings (if iOS honours it)
    case visible

    var id: String { rawValue }
    var label: String {
        switch self {
        case .off: return "Off"
        case .hidden: return "Live, hidden from screenshots"
        case .visible: return "Live, visible"
        }
    }
}

/// The view a secure UITextField draws its text into. iOS leaves the content
/// of this layer out of screenshots and screen recordings, so anything added
/// to it is seen by the person holding the phone but (we hope) not by a
/// capture. Whether DVT screenshots honour it is checked in step 5.
enum SecureLayer {
    /// The secure canvas view, emptied and ready to hold other views; nil when
    /// this iOS version lays the text field out differently. Keep `field` alive.
    static func make(field: UITextField) -> UIView? {
        field.isSecureTextEntry = true
        field.layoutIfNeeded()
        let canvas = field.subviews.first { String(describing: type(of: $0)).contains("Canvas") } ?? field.subviews.first
        guard let canvas else { return nil }
        canvas.subviews.forEach { $0.removeFromSuperview() }
        canvas.isUserInteractionEnabled = false
        canvas.translatesAutoresizingMaskIntoConstraints = true
        canvas.backgroundColor = .clear
        return canvas
    }
}

/// Dots where taps landed, fading trails along swipes, optional button
/// outlines, and a small counter. Draws only; never takes touches.
final class DrawingView: UIView {
    struct Dot {
        let point: CGPoint
        let hit: Bool?      // nil: the screen has no buttons
    }

    struct Trail {
        var points: [CGPoint]
        var endedAt: CFTimeInterval?
    }

    var boxes: [CGRect] = [] { didSet { setNeedsDisplay() } }
    var showBoxes = false { didSet { setNeedsDisplay() } }
    private(set) var dots: [Dot] = []
    private var trails: [Trail] = []
    private var live: [Int: Trail] = [:]
    private var link: CADisplayLink?
    private let counter = UILabel()
    private let fade: CFTimeInterval = 1.5

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        backgroundColor = .clear
        isOpaque = false
        contentMode = .redraw
        counter.font = .monospacedDigitSystemFont(ofSize: 11, weight: .semibold)
        counter.textColor = .white
        counter.backgroundColor = UIColor.black.withAlphaComponent(0.55)
        counter.layer.cornerRadius = 6
        counter.layer.masksToBounds = true
        counter.textAlignment = .center
        addSubview(counter)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func layoutSubviews() {
        super.layoutSubviews()
        counter.sizeToFit()
        let size = CGSize(width: counter.bounds.width + 12, height: 20)
        counter.frame = CGRect(x: 8, y: bounds.height - size.height - 40, width: size.width, height: size.height)
    }

    func setCounter(hits: Int, misses: Int, screens: Int) {
        counter.text = "✓\(hits) ✗\(misses) ▢\(screens)"
        setNeedsLayout()
    }

    /// A new screen: the dots of the last one are cleared (they are kept in the results).
    func clearDots() {
        dots.removeAll()
        setNeedsDisplay()
    }

    func addDot(_ point: CGPoint, hit: Bool?) {
        dots.append(Dot(point: point, hit: hit))
        setNeedsDisplay()
    }

    func moveFinger(_ finger: Int, to point: CGPoint) {
        live[finger, default: Trail(points: [])].points.append(point)
        setNeedsDisplay()
    }

    /// The finger lifted: its trail fades out when it moved, and is dropped when it didn't.
    func liftFinger(_ finger: Int) {
        guard var trail = live.removeValue(forKey: finger) else { return }
        trail.endedAt = CACurrentMediaTime()
        if trail.points.count > 2 {
            trails.append(trail)
            startLink()
        }
        setNeedsDisplay()
    }

    private func startLink() {
        guard link == nil else { return }
        let link = CADisplayLink(target: self, selector: #selector(tick))
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    @objc private func tick() {
        let now = CACurrentMediaTime()
        trails.removeAll { now - ($0.endedAt ?? now) > fade }
        if trails.isEmpty {
            link?.invalidate()
            link = nil
        }
        setNeedsDisplay()
    }

    override func draw(_ rect: CGRect) {
        guard let context = UIGraphicsGetCurrentContext() else { return }
        if showBoxes {
            context.setStrokeColor(UIColor.cyan.withAlphaComponent(0.8).cgColor)
            context.setLineWidth(1)
            for box in boxes { context.stroke(box) }
        }
        let now = CACurrentMediaTime()
        for trail in trails {
            let age = now - (trail.endedAt ?? now)
            draw(trail.points, alpha: max(0, 1 - age / fade), in: context)
        }
        for trail in live.values { draw(trail.points, alpha: 1, in: context) }
        for dot in dots {
            let color: UIColor = dot.hit == nil ? .yellow : (dot.hit! ? .systemGreen : .systemRed)
            Self.drawDot(dot.point, color: color, in: context)
        }
    }

    private func draw(_ points: [CGPoint], alpha: CGFloat, in context: CGContext) {
        guard points.count > 1 else { return }
        context.setStrokeColor(UIColor.systemOrange.withAlphaComponent(alpha).cgColor)
        context.setLineWidth(3)
        context.setLineCap(.round)
        context.setLineJoin(.round)
        context.beginPath()
        context.addLines(between: points)
        context.strokePath()
    }

    static func drawDot(_ point: CGPoint, color: UIColor, in context: CGContext) {
        let r: CGFloat = 6
        let circle = CGRect(x: point.x - r, y: point.y - r, width: r * 2, height: r * 2)
        context.setFillColor(color.withAlphaComponent(0.85).cgColor)
        context.fillEllipse(in: circle)
        context.setStrokeColor(UIColor.white.cgColor)
        context.setLineWidth(1.5)
        context.strokeEllipse(in: circle)
    }
}
