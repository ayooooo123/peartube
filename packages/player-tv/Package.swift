// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "TVPlayerUI",
    platforms: [.tvOS(.v17)],
    products: [
        .library(name: "TVPlayerUI", targets: ["TVPlayerUI"])
    ],
    targets: [
        .target(name: "TVPlayerUI")
    ]
)
