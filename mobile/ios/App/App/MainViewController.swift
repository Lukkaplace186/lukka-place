import UIKit
import Capacitor

/// The app's one screen (2026-12-03). Capacitor makes the web view the whole
/// screen; with `ios.contentInset: "always"` the page started below the clock
/// but SCROLLED under it, so listing text showed through behind the status
/// bar. Here the web view sits below the status bar, on a white band, so
/// nothing can scroll behind the clock — what Android's SystemBars already
/// does. The bottom keeps the inset (the tab bar stays above the home
/// indicator), and the page does not bounce past its top or bottom.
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
            web.bottomAnchor.constraint(equalTo: screen.bottomAnchor),
        ])

        // No grey gap when the page is pulled past its ends (pull-to-refresh
        // is the page's own, AppPullToRefresh, and needs no bounce).
        web.scrollView.bounces = false
        web.scrollView.alwaysBounceVertical = false
    }
}
