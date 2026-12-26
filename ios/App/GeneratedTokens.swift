// Generated from design/tokens.json and design/ui-contract.json.
// Do not edit by hand; run `node scripts/gen-tokens.mjs`.
import CoreGraphics

enum PTGeneratedTokens {
    static let bgHex: UInt32 = 0x06070A
    static let surfaceHex: UInt32 = 0x11141C
    static let raisedHex: UInt32 = 0x1C2030
    static let lineHex: UInt32 = 0x222634
    static let inkHex: UInt32 = 0xF4F5F7
    static let dimHex: UInt32 = 0x959CB0
    static let pearlHex: UInt32 = 0xEAE6DD
    static let pearlInkHex: UInt32 = 0x0B0C10
    static let brandHex: UInt32 = 0x9B7BFF
    static let brandHoverHex: UInt32 = 0xB096FF
    static let brandRingHex: UInt32 = 0xC2ADFF
    static let brandOnHex: UInt32 = 0x0B0C10
    static let okHex: UInt32 = 0x45D08A
    static let warnHex: UInt32 = 0xE8B45C
    static let badHex: UInt32 = 0xFF7D7D
    static let dividerHex: UInt32 = 0xF4F5F7
    static let dividerAlpha: Double = 0.1
    static let fieldEdgeHex: UInt32 = 0x666C80
    static let artEdgeHex: UInt32 = 0x8C91A0
    static let artEdgeAlpha: Double = 0.18
    static let floatEdgeHex: UInt32 = 0xFFFFFF
    static let floatEdgeAlpha: Double = 0.12
    static let overVideoEdgeHex: UInt32 = 0xFFFFFF
    static let overVideoEdgeAlpha: Double = 0.2

    static let sourceYoutubeHex: UInt32 = 0xE05252
    static let sourceSoundCloudHex: UInt32 = 0xFF7A33
    static let sourceRumbleHex: UInt32 = 0x7FD14B
    static let sourceOdyseeHex: UInt32 = 0xEF1970
    static let sourcePeerTubeHex: UInt32 = 0xF1680D

    static let radiusControl: CGFloat = 10
    static let radiusHeroButton: CGFloat = 12
    static let radiusCard: CGFloat = 14
    static let radiusPanel: CGFloat = 18
    static let radiusHero: CGFloat = 22
    static let heroBottomScrimCurve: [(CGFloat, Double)] = [(0, 0), (0.018, 0.002), (0.048, 0.008), (0.09, 0.021), (0.139, 0.042), (0.198, 0.075), (0.27, 0.126), (0.35, 0.194), (0.435, 0.278), (0.53, 0.382), (0.66, 0.541), (0.81, 0.738), (1, 1)]
    static let strokeHairline: CGFloat = 1
    static let strokeFocus: CGFloat = 2
    static let strokeTvFocus: CGFloat = 4
}

enum PTContractID {
    static let navHome = "nav.home"
    static let navWatch = "nav.watch"
    static let navListen = "nav.listen"
    static let navSearch = "nav.search"
    static let navMenu = "nav.menu"
    static let searchField = "search.field"
    static let librarySettings = "library.settings"
    static let libraryHood = "library.hood"
    static let libraryShuffleAll = "library.shuffleAll"
    static let filtersAll = "filters.all"
    static let filtersMovies = "filters.movies"
    static let filtersSeries = "filters.series"
    static let filtersClips = "filters.clips"
    static let playerSurface = "player.surface"
    static let playerPause = "player.pause"
    static let playerBack = "player.back"
    static let playerClock = "player.clock"
    static let playerCast = "player.cast"
    static let castRemote = "cast.remote"
    static let settingsClose = "settings.close"
    static let settingsSave = "settings.save"
    static let settingsCacheMaxGb = "settings.cacheMaxGb"
    static let settingsRelayMode = "settings.relayMode"
}
