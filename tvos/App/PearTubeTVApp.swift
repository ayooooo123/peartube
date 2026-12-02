import SwiftUI

@main
struct PearTubeTVApp: App {
    @StateObject private var model = TvAppModel()
    @StateObject private var clock = TvClockTicker()

    var body: some Scene {
        WindowGroup {
            TvRootView(model: model, clock: clock)
                .preferredColorScheme(.dark)
        }
    }
}
