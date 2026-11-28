// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "MoteCore",
    platforms: [.iOS(.v17), .macOS(.v13)],
    products: [.library(name: "MoteCore", targets: ["MoteCore"])],
    targets: [
        .target(name: "MoteCore", path: "Core"),
        .testTarget(name: "MoteCoreTests", dependencies: ["MoteCore"], path: "Tests")
    ]
)
