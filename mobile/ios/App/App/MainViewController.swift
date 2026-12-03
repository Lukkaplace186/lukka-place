import UIKit
import Capacitor

/// The app's one screen (2026-12-03). Capacitor makes the web view the whole
/// screen; with `ios.contentInset: "always"` the page started below the clock
/// but SCROLLED under it, so listing text showed through behind the status
/// bar. Here the web view sits below the status bar, on a white band, so
/// nothing can scroll behind the clock — what Android's SystemBars already
/// does. The bottom is the same (2026-12-03, mobile-native review): with
/// the web view running under the home indicator and a 34pt scroll inset,
/// listings scrolled through that strip below the tab bar. Now the page ends
/// above the indicator on the same white, with no inset of its own, and it
/// does not bounce past its top or bottom.
class MainViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        guard let web = webView else { return }

        let screen = UIView(frame: web.frame)
        // The app's surface colour (web --color-surface), behind the clock.
        screen.backgroundColor = .white
        view = screen

        web.translatesAutoresizingMaskIntoConstraints = false
        screen.addSubview(web)
        NSLayoutConstraint.activate([
            web.topAnchor.constraint(equalTo: screen.safeAreaLayoutGuide.topAnchor),
            web.leadingAnchor.constraint(equalTo: screen.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: screen.trailingAnchor),
            web.bottomAnchor.constraint(equalTo: screen.safeAreaLayoutGuide.bottomAnchor),
        ])

        // No grey gap when the page is pulled past its ends (pull-to-refresh
        // is the page's own, AppPullToRefresh, and needs no bounce).
        // The web view now sits inside the safe area, so it needs no inset.
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.scrollView.bounces = false
        web.scrollView.alwaysBounceVertical = false
    }
}
