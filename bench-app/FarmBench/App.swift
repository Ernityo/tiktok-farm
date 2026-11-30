import SwiftUI
import UIKit

/// Blocks third-party keyboards, as TikTok, Instagram and Facebook do: with one
/// installed, iOS otherwise adds a globe and an emoji key to the keyboard, and
/// the farm's keyboard references (taken in those apps) no longer match.
final class FarmBenchAppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication,
                     shouldAllowExtensionPointIdentifier extensionPointIdentifier: UIApplication.ExtensionPointIdentifier) -> Bool {
        extensionPointIdentifier != .keyboard
    }
}

@main
struct FarmBenchApp: App {
    @UIApplicationDelegateAdaptor(FarmBenchAppDelegate.self) private var appDelegate

    var body: some Scene {
        WindowGroup {
            ContentView()
        }
    }
}
