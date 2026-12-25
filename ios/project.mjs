#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ios = dirname(fileURLToPath(import.meta.url))
const root = dirname(ios)
const fixturePath = process.env.PEARTUBE_E2E_FIXTURE || 'build/private-e2e/fixture.json'
const uiTestSources = ['UITests']
if (existsSync(resolve(ios, fixturePath))) {
  uiTestSources.push({ path: fixturePath, type: 'file', buildPhase: 'resources', optional: true, createIntermediateGroups: false })
}
const { version } = JSON.parse(readFileSync(join(root, 'package.json')))
const config = {
  name: 'PearTube',
  options: { deploymentTarget: { iOS: '17.0' }, createIntermediateGroups: true },
  packages: {
    BareStowHost: { path: 'Packages/BareStowHost' },
    BareRPC: { url: 'https://github.com/holepunchto/bare-rpc-swift', from: '1.0.0' },
    PearTubeIPCSchema: { path: 'Packages/PearTubeIPC/Schema' },
    PearTubeIPCHRPC: { path: 'Packages/PearTubeIPC/HRPC' }
  },
  settings: { base: {
    SWIFT_VERSION: '5.0', IPHONEOS_DEPLOYMENT_TARGET: '17.0', TARGETED_DEVICE_FAMILY: '1,2',
    MARKETING_VERSION: version, CURRENT_PROJECT_VERSION: version,
    ENABLE_USER_SCRIPT_SANDBOXING: 'NO', CLANG_ENABLE_MODULES: 'YES',
    CODE_SIGN_STYLE: 'Automatic',
    PRODUCT_BUNDLE_IDENTIFIER: 'com.peartube.app.dev',
    SUPPORTED_PLATFORMS: 'iphoneos iphonesimulator',
    SUPPORTS_MACCATALYST: 'NO'
  } },
  targets: {
    PearTube: {
      type: 'application', platform: 'iOS', sources: ['App', 'Runtime'],
      dependencies: [
        { target: 'PearTubeShare', embed: true },
        { package: 'BareStowHost' },
        { package: 'BareRPC', product: 'BareRPC' },
        { package: 'PearTubeIPCSchema', product: 'Schema' },
        { package: 'PearTubeIPCHRPC', product: 'HRPC' }
      ],
      settings: { base: {
        FRAMEWORK_SEARCH_PATHS: ['$(inherited)', '$(SRCROOT)/build/$(PLATFORM_NAME)/Frameworks'],
        LIBRARY_SEARCH_PATHS: ['$(inherited)', '$(SRCROOT)/build/$(PLATFORM_NAME)'],
        SWIFT_OBJC_BRIDGING_HEADER: 'Runtime/PearTube-Bridging-Header.h',
        OTHER_LDFLAGS: ['$(inherited)', '-framework BareKit', '-lpeartube_ios', '-lc++', '-liconv', '-lz', '-framework AVFoundation', '-framework AudioToolbox', '-framework CoreAudio', '-framework CoreMedia', '-framework CoreVideo', '-framework QuartzCore', '-framework CoreGraphics', '-framework Foundation', '-framework UIKit', '-framework Security', '-framework LocalAuthentication', '-framework VideoToolbox', '-framework SystemConfiguration'],
        LD_RUNPATH_SEARCH_PATHS: ['$(inherited)', '@executable_path/Frameworks']
      } },
      info: { path: 'build/Info.plist', properties: {
        CFBundleDisplayName: 'PearTube', CFBundleVersion: '$(CURRENT_PROJECT_VERSION)', CFBundleShortVersionString: '$(MARKETING_VERSION)',
        UILaunchScreen: {}, NSLocalNetworkUsageDescription: 'PearTube discovers nearby peers and TV receivers on your Wi-Fi network.',
        NSCameraUsageDescription: 'Scan PearTube channel and TV pairing QR codes.',
        NSFaceIDUsageDescription: 'Unlock your PearTube recovery vault and show your recovery words with Face ID.',
        NSBonjourServices: ['_hyperdht-mdns._udp', '_peartube-cast._tcp', '_peartube-tvcast._tcp'],
        NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
        CFBundleURLTypes: [{ CFBundleURLName: 'PearTube', CFBundleURLSchemes: ['peartube'] }],
        UISupportedInterfaceOrientations: ['UIInterfaceOrientationPortrait', 'UIInterfaceOrientationLandscapeLeft', 'UIInterfaceOrientationLandscapeRight'],
        'UISupportedInterfaceOrientations~ipad': ['UIInterfaceOrientationPortrait', 'UIInterfaceOrientationPortraitUpsideDown', 'UIInterfaceOrientationLandscapeLeft', 'UIInterfaceOrientationLandscapeRight'],
        UIRequiresFullScreen: true
      } },
      preBuildScripts: [{ name: 'Prepare shared P2P runtime and Rust player', script: 'set -eu\nexport PATH="$HOME/Library/Application Support/mbx/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/.cargo/bin:$PATH"\nnode "$SRCROOT/prepare.mjs" "$PLATFORM_NAME"', basedOnDependencyAnalysis: false }],
      postBuildScripts: [{ name: 'Embed worklet and native addons', script: 'set -eu\nsh "$SRCROOT/embed.sh"', basedOnDependencyAnalysis: false }]
    },
    PearTubeShare: {
      type: 'app-extension', platform: 'iOS', sources: ['ShareExtension'],
      settings: { base: {
        PRODUCT_BUNDLE_IDENTIFIER: 'com.peartube.app.dev.share',
        SKIP_INSTALL: 'YES',
        APPLICATION_EXTENSION_API_ONLY: 'YES'
      } },
      info: { path: 'build/ShareInfo.plist', properties: {
        CFBundleDisplayName: 'PearTube', CFBundleVersion: '$(CURRENT_PROJECT_VERSION)', CFBundleShortVersionString: '$(MARKETING_VERSION)',
        NSExtension: {
          NSExtensionPointIdentifier: 'com.apple.share-services',
          NSExtensionPrincipalClass: '$(PRODUCT_MODULE_NAME).ShareViewController',
          NSExtensionAttributes: {
            NSExtensionActivationRule: {
              NSExtensionActivationSupportsWebURLWithMaxCount: 1,
              NSExtensionActivationSupportsText: true
            }
          }
        }
      } }
    },
    PearTubeTests: {
      type: 'bundle.unit-test', platform: 'iOS', sources: ['Tests'],
      // The tests run inside the app and use its copy of the Swift packages. A package listed here too is built
      // as a dynamic framework, and HRPC then does not link.
      dependencies: [
        { target: 'PearTube' }
      ],
      settings: { base: {
        PRODUCT_BUNDLE_IDENTIFIER: 'com.peartube.app.dev.tests',
        GENERATE_INFOPLIST_FILE: 'YES',
        FRAMEWORK_SEARCH_PATHS: ['$(inherited)', '$(SRCROOT)/build/$(PLATFORM_NAME)/Frameworks']
      } }
    },
    PearTubeUITests: {
      type: 'bundle.ui-testing', platform: 'iOS', sources: uiTestSources,
      dependencies: [{ target: 'PearTube' }],
      settings: { base: { PRODUCT_BUNDLE_IDENTIFIER: 'com.peartube.app.dev.uitests', GENERATE_INFOPLIST_FILE: 'YES' } }
    }
  },
  schemes: { PearTube: { build: { targets: { PearTube: 'all', PearTubeTests: ['test'], PearTubeUITests: ['test'] } }, test: { targets: ['PearTubeTests', 'PearTubeUITests'], gatherCoverageData: false } } }
}
mkdirSync(join(ios, 'build'), { recursive: true })
writeFileSync(join(ios, 'project.generated.json'), JSON.stringify(config, null, 2))
execFileSync('xcodegen', ['generate', '--spec', 'project.generated.json', '--project', '.'], { cwd: ios, stdio: 'inherit', timeout: 60000 })
