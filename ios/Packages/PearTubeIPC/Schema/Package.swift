// swift-tools-version: 5.10
import PackageDescription

let package = Package(
  name: "Schema",
  platforms: [.macOS(.v13), .iOS(.v15)],
  products: [
    .library(name: "Schema", targets: ["Schema"])
  ],
  dependencies: [
    .package(url: "https://github.com/holepunchto/compact-encoding-swift", from: "1.0.0")
  ],
  targets: [
    .target(
      name: "Schema",
      dependencies: [.product(name: "CompactEncoding", package: "compact-encoding-swift")],
      path: "Sources"
    )
  ]
)
