#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const tvos = dirname(fileURLToPath(import.meta.url))
const root = dirname(tvos)
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

const playerUI = { package: 'TVPlayerUI', product: 'TVPlayerUI' }

function tvApp({ sources, settings = {}, plist, displayName, properties = {} }) {
  return {
    type: 'application',
    platform: 'tvOS',
    sources: [
      ...sources,
      { path: '../ios/App/GeneratedTokens.swift', group: 'SharedTokens' },
      { path: '../ios/App/SharedMediaLogic.swift', group: 'SharedCore' }
    ],
    dependencies: [playerUI],
    settings: {
      base: {
        OTHER_LDFLAGS: [
          '$(inherited)',
          '-framework AVFoundation',
          '-framework AVKit',
          '-framework CoreMedia',
          '-framework Foundation',
          '-framework Network',
          '-framework SwiftUI',
          '-framework UIKit'
        ],
        ...settings
      }
    },
    info: {
      path: plist,
      properties: {
        CFBundleDisplayName: displayName,
        CFBundleVersion: '$(CURRENT_PROJECT_VERSION)',
        CFBundleShortVersionString: '$(MARKETING_VERSION)',
        UILaunchScreen: {},
        UIUserInterfaceStyle: 'Dark',
        ...properties
      }
    }
  }
}

function uiTests(target, source, bundleID) {
  return {
    type: 'bundle.ui-testing',
    platform: 'tvOS',
    sources: [source],
    dependencies: [{ target }],
    settings: {
      base: {
        TEST_TARGET_NAME: target,
        PRODUCT_BUNDLE_IDENTIFIER: bundleID,
        GENERATE_INFOPLIST_FILE: 'YES'
      }
    }
  }
}

const config = {
  name: 'PearTubeTV',
  options: {
    deploymentTarget: { tvOS: '17.0' },
    createIntermediateGroups: true
  },
  packages: {
    TVPlayerUI: { path: '../packages/player-tv' }
  },
  settings: {
    base: {
      SWIFT_VERSION: '5.0',
      TVOS_DEPLOYMENT_TARGET: '17.0',
      TARGETED_DEVICE_FAMILY: '3',
      MARKETING_VERSION: version,
      CURRENT_PROJECT_VERSION: version,
      ENABLE_USER_SCRIPT_SANDBOXING: 'NO',
      CLANG_ENABLE_MODULES: 'YES',
      CODE_SIGN_STYLE: 'Automatic',
      PRODUCT_BUNDLE_IDENTIFIER: 'com.peartube.tv.dev',
      SUPPORTED_PLATFORMS: 'appletvos appletvsimulator'
    }
  },
  targets: {
    PearTubeTV: tvApp({
      sources: ['App'],
      plist: 'build/Info.plist',
      displayName: 'PearTube',
      properties: {
        NSLocalNetworkUsageDescription: 'PearTube discovers nearby PearTube relays and peers on your Wi-Fi network.',
        NSBonjourServices: ['_hyperdht-mdns._udp', '_peartube-cast._tcp', '_peartube-tvcast._tcp', '_peartube._tcp'],
        NSAppTransportSecurity: {
          NSAllowsLocalNetworking: true,
          NSAllowsArbitraryLoads: true
        }
      }
    }),
    TVPlayerTestHost: tvApp({
      sources: [{ path: 'App', excludes: ['PearTubeTVApp.swift'] }, 'PlayerTestHost'],
      plist: 'build/PlayerTestHost-Info.plist',
      displayName: 'TV Player Test Host',
      properties: {
        NSAppTransportSecurity: { NSAllowsLocalNetworking: true }
      },
      settings: {
        PRODUCT_BUNDLE_IDENTIFIER: 'com.peartube.tv.dev.playerhost',
        SKIP_INSTALL: 'YES'
      }
    }),
    PearTubeTVTests: {
      type: 'bundle.unit-test',
      platform: 'tvOS',
      sources: ['Tests'],
      dependencies: [
        { target: 'PearTubeTV' },
        playerUI
      ],
      settings: {
        base: {
          PRODUCT_BUNDLE_IDENTIFIER: 'com.peartube.tv.dev.tests',
          GENERATE_INFOPLIST_FILE: 'YES'
        }
      }
    },
    PearTubeTVUITests: uiTests('PearTubeTV', 'UITests', 'com.peartube.tv.dev.uitests'),
    TVPlayerRemoteTests: uiTests('TVPlayerTestHost', 'PlayerUITests', 'com.peartube.tv.dev.playerremotetests')
  },
  schemes: {
    TVPlayerRemoteTests: {
      build: {
        targets: {
          TVPlayerTestHost: ['test'],
          TVPlayerRemoteTests: ['test']
        }
      },
      test: {
        targets: ['TVPlayerRemoteTests'],
        gatherCoverageData: false
      }
    },
    PearTubeTV: {
      build: {
        targets: {
          PearTubeTV: 'all',
          PearTubeTVTests: ['test'],
          PearTubeTVUITests: ['test']
        }
      },
      test: {
        targets: ['PearTubeTVTests', 'PearTubeTVUITests'],
        gatherCoverageData: false
      }
    }
  }
}

mkdirSync(join(tvos, 'build'), { recursive: true })
writeFileSync(join(tvos, 'project.generated.json'), JSON.stringify(config, null, 2))
execFileSync('xcodegen', ['generate', '--spec', 'project.generated.json', '--project', '.'], {
  cwd: tvos,
  stdio: 'inherit',
  timeout: 60000
})
