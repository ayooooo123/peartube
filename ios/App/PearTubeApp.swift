import SwiftUI
import UIKit

@main
struct PearTubeApp: App {
    @UIApplicationDelegateAdaptor(PearTubeDelegate.self) private var delegate
    @StateObject private var model = AppModel()
    @Environment(\.scenePhase) private var scenePhase
    var body: some Scene {
        WindowGroup {
            RootView(model: model)
                .preferredColorScheme(.dark)
                .tint(PTColor.brand)
                .onOpenURL { url in Task { await model.openURI(url.absoluteString) } }
                .onChange(of: scenePhase) { _, phase in model.sceneChanged(phase) }
        }
    }
}

final class PearTubeDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, supportedInterfaceOrientationsFor window: UIWindow?) -> UIInterfaceOrientationMask { .allButUpsideDown }
}

@MainActor
struct RootView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var player: NativePlayer
    @ObservedObject var music: MusicController
    init(model: AppModel) {
        self.model = model
        self.player = model.player
        self.music = model.music
    }
    var body: some View {
        let vaultLocked = model.vaultStatus.configured && model.vaultStatus.locked
        ZStack {
            PTColor.bg.ignoresSafeArea()
            if !model.onboardingCompleted { WelcomeGateView(model: model) }
            else if player.entry != nil { PlayerScreen(model: model, player: player) }
            else { MainShellView(model: model, music: music) }

            if vaultLocked {
                VaultLockGateView(model: model, player: player, music: music)
                    .transition(.opacity)
                    .zIndex(1000)
            }
        }
        .fullScreenCover(isPresented: $model.showMusicPlayer) {
            MusicPlayerScreen(model: model, music: music)
        }
        .sheet(isPresented: $model.showAdd) { AddToLibrarySheet(model: model) }
        .sheet(isPresented: $model.showSettings) { SettingsScreen(model: model) }
        .sheet(isPresented: $model.showAddDevice) { AddDeviceSheet(model: model) }
        .sheet(isPresented: $model.showLinkDevice) { LinkDeviceSheet(model: model) }
        .sheet(item: $model.pendingLocalMigration) { migration in
            LocalMigrationSheet(model: model, migration: migration)
        }
        .sheet(isPresented: $model.showDiagnostics) { DiagnosticsScreen(model: model) }
        .sheet(item: $model.externalSourcesTarget) { target in
            ExternalSourcesSheet(model: model, target: target)
        }
        .sheet(isPresented: $model.showCast, onDismiss: { model.pendingCast = nil }) { CastScreen(model: model) }
        .sheet(isPresented: $model.showRemote) { RemoteScreen(model: model) }
        .sheet(isPresented: $model.showScanner) {
            QRScanner { value in
                model.showScanner = false
                Task {
                    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
                    let lower = trimmed.lowercased()
                    if lower.hasPrefix("peartube:") || lower.hasPrefix("pt-") || lower.hasPrefix("http://") || lower.hasPrefix("https://") || (trimmed.count == 64 && trimmed.allSatisfy(\.isHexDigit)) {
                        await model.openURI(trimmed)
                    } else {
                        await model.pairURI(trimmed)
                    }
                }
            }
        }
        .sheet(isPresented: Binding(get: { model.shareURI != nil }, set: { if !$0 { model.shareURI = nil } })) {
            if let uri = model.shareURI { ShareQR(uri: uri) }
        }
        .overlay(alignment: .top) {
            if model.vaultStatus.configured && model.vaultStatus.locked {
                EmptyView()
            } else {
                VStack(spacing: 8) {
                    if let errorMessage = model.error, !errorMessage.isEmpty {
                        HStack(alignment: .center, spacing: 10) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.callout.weight(.semibold))
                                .foregroundStyle(PTColor.bad)
                            Text(errorMessage)
                                .font(.callout)
                                .foregroundStyle(PTColor.ink)
                                .lineLimit(3)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            Button {
                                model.error = nil
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.caption.weight(.bold))
                                    .foregroundStyle(PTColor.dim)
                                    .frame(width: 28, height: 28)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Dismiss error")
                            .accessibilityIdentifier("banner.error.dismiss")
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 12)
                        .background(PTColor.raised, in: RoundedRectangle(cornerRadius: PTRadius.card))
                        .overlay(RoundedRectangle(cornerRadius: PTRadius.card).strokeBorder(PTColor.bad.opacity(0.6), lineWidth: 1))
                        .onTapGesture { model.error = nil }
                        .accessibilityIdentifier("banner.error")
                        .task(id: errorMessage) {
                            try? await Task.sleep(nanoseconds: PlaybackContinuity.errorAutoDismissNs)
                            if !Task.isCancelled && model.error == errorMessage {
                                model.error = nil
                            }
                        }
                    }

                    if model.externalPlayBusy {
                        HStack(spacing: 10) {
                            ProgressView().controlSize(.small).tint(PTColor.brandRing)
                            Text("Finding best stream…")
                                .font(.callout.weight(.medium))
                                .foregroundStyle(PTColor.ink)
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 12)
                        .background(PTColor.raised, in: RoundedRectangle(cornerRadius: PTRadius.card))
                        .overlay(RoundedRectangle(cornerRadius: PTRadius.card).strokeBorder(PTColor.brand.opacity(0.6), lineWidth: 1))
                    } else if let notice = model.notice, !notice.isEmpty {
                        HStack(spacing: 10) {
                            Text(notice)
                                .font(.callout)
                                .foregroundStyle(PTColor.ink)
                                .lineLimit(3)
                            Button {
                                model.notice = nil
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.caption.weight(.bold))
                                    .foregroundStyle(PTColor.dim)
                                    .frame(width: 24, height: 24)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Dismiss notice")
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 12)
                        .background(PTColor.raised, in: RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous).strokeBorder(PTColor.floatEdge, lineWidth: PTStroke.hairline))
                        .onTapGesture { model.notice = nil }
                        .accessibilityIdentifier("banner.notice")
                        .task(id: notice) {
                            try? await Task.sleep(nanoseconds: PlaybackContinuity.noticeAutoDismissNs)
                            if !Task.isCancelled && model.notice == notice {
                                model.notice = nil
                            }
                        }
                    }
                }
                .padding()
            }
        }
    }
}

struct IconButton: View {
    let title: String
    let icon: String
    let identifier: String
    let action: () -> Void
    var body: some View {
        Button(action: action) { Image(systemName: icon).font(.title3).frame(minWidth: 44, minHeight: 44) }
            .accessibilityLabel(title).accessibilityIdentifier(identifier)
    }
}
