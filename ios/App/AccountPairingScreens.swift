import SwiftUI
import UIKit
import CoreImage.CIFilterBuiltins

/// Reusable crisp QR code renderer backed by CoreImage.
struct QRImage: View {
    let content: String
    var maxWidth: CGFloat = 240

    private var image: UIImage? {
        guard !content.isEmpty else { return nil }
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(content.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage else { return nil }
        let scaled = output.transformed(by: CGAffineTransform(scaleX: 8, y: 8))
        guard let cg = CIContext().createCGImage(scaled, from: scaled.extent) else { return nil }
        return UIImage(cgImage: cg)
    }

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image)
                    .interpolation(.none)
                    .resizable()
                    .scaledToFit()
                    .padding(16)
                    .background(.white, in: RoundedRectangle(cornerRadius: PTRadius.card))
                    .frame(maxWidth: maxWidth)
            } else {
                RoundedRectangle(cornerRadius: PTRadius.card)
                    .fill(PTColor.raised)
                    .frame(width: maxWidth, height: maxWidth)
                    .overlay { ProgressView() }
            }
        }
    }
}

/// Formats a 4-digit SAS verification code with clear visual spacing ("4 8 2 1").
private func spacedSasCode(_ code: String) -> String {
    code.map(String.init).joined(separator: " ")
}

/// Formats remaining pairing countdown seconds as "M:SS".
private func countdownLabel(expiresAtMs: Double, now: Date) -> String? {
    guard expiresAtMs > 0 else { return nil }
    let remaining = Int(ceil(expiresAtMs / 1000.0 - now.timeIntervalSince1970))
    if remaining <= 0 { return nil }
    let minutes = remaining / 60
    let seconds = remaining % 60
    return String(format: "%d:%02d", minutes, seconds)
}

// MARK: - First-Run Welcome Gate

@MainActor
struct WelcomeGateView: View {
    @ObservedObject var model: AppModel

    var body: some View {
        ZStack {
            PTColor.bg.ignoresSafeArea()
            RadialGradient(
                colors: [PTColor.brand.opacity(0.24), PTColor.bg.opacity(0)],
                center: .top,
                startRadius: 20,
                endRadius: 420
            )
            .ignoresSafeArea()

            VStack(spacing: 0) {
                Spacer(minLength: 24)

                VStack(spacing: 18) {
                    ZStack {
                        Circle()
                            .fill(PTColor.brand.opacity(0.18))
                            .frame(width: 86, height: 86)
                        Circle()
                            .strokeBorder(PTColor.brand.opacity(0.45), lineWidth: 1.5)
                            .frame(width: 86, height: 86)
                        Image(systemName: "play.circle.fill")
                            .font(.system(size: 42))
                            .foregroundStyle(PTColor.ink)
                    }

                    VStack(spacing: 8) {
                        Text("Welcome to PearTube")
                            .font(.largeTitle.weight(.bold))
                            .foregroundStyle(PTColor.ink)
                            .multilineTextAlignment(.center)
                            .accessibilityIdentifier("welcome.title")

                        Text("Your private peer-to-peer media library, synced directly across your devices.")
                            .font(.callout)
                            .foregroundStyle(PTColor.dim)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 12)
                    }
                }

                Spacer(minLength: 28)

                VStack(alignment: .leading, spacing: 14) {
                    featureRow(
                        icon: "person.badge.key.fill",
                        title: "Own your channel",
                        detail: "Publish, follow, and stream directly over Holepunch with no central account."
                    )
                    featureRow(
                        icon: "lock.shield.fill",
                        title: "Private encrypted sync",
                        detail: "Followed channels, watch progress, music queues, and creators sync end-to-end."
                    )
                    featureRow(
                        icon: "qrcode",
                        title: "Direct device pairing",
                        detail: "Link phones, Macs, and home relays with a 5-minute blind QR code and 4-digit check."
                    )
                }
                .padding(18)
                .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.panel))
                .overlay(RoundedRectangle(cornerRadius: PTRadius.panel).strokeBorder(PTColor.line, lineWidth: 1))

                Spacer(minLength: 28)

                VStack(spacing: 12) {
                    Button {
                        Task { await model.startNewChannelFromWelcome() }
                    } label: {
                        HStack(spacing: 8) {
                            if model.busy { ProgressView().tint(PTColor.bg) }
                            Text("Start a new channel")
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(PTPrimaryButtonStyle())
                    .disabled(model.busy)
                    .accessibilityIdentifier("welcome.startNew")

                    Button {
                        model.pairError = nil
                        model.linkDeviceInitialCode = ""
                        model.showLinkDevice = true
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "link.badge.plus")
                            Text("Link to an existing device")
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(PTQuietButtonStyle())
                    .disabled(model.busy)
                    .accessibilityIdentifier("welcome.linkExisting")
                }
            }
            .padding(.horizontal, 24)
            .padding(.vertical, 28)
        }
    }

    private func featureRow(icon: String, title: String, detail: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: icon)
                .font(.title3)
                .foregroundStyle(PTColor.brandRing)
                .frame(width: 28, height: 28)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PTColor.ink)
                Text(detail)
                    .font(.caption)
                    .foregroundStyle(PTColor.dim)
            }
        }
    }
}

// MARK: - Add a Device Sheet (Inviter)

@MainActor
struct AddDeviceSheet: View {
    @ObservedObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var copiedCode = false
    @State private var copiedLink = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 20) {
                    if let pending = model.pairStatus.pendingRequest {
                        approvalCard(pending)
                    } else if model.pairStatus.active {
                        inviteCard
                    } else if model.pairBusy {
                        VStack(spacing: 12) {
                            ProgressView()
                            Text("Starting ephemeral pairing session…")
                                .font(.callout)
                                .foregroundStyle(PTColor.dim)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 48)
                    } else {
                        inactiveCard
                    }

                    if let pairError = model.pairError {
                        VStack(spacing: 10) {
                            Text(pairError)
                                .font(.callout)
                                .foregroundStyle(PTColor.bad)
                                .multilineTextAlignment(.center)
                                .accessibilityIdentifier("pair.add.error")
                            if model.vault.configured && model.vault.locked {
                                Button("Unlock Vault & Retry") {
                                    Task { await model.startAddDevice() }
                                }
                                .buttonStyle(PTPrimaryButtonStyle(compact: true))
                                .accessibilityIdentifier("pair.add.unlockRetry")
                            }
                        }
                        .padding(14)
                        .frame(maxWidth: .infinity)
                        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
                        .overlay(RoundedRectangle(cornerRadius: PTRadius.card).strokeBorder(PTColor.bad.opacity(0.4), lineWidth: 1))
                    }
                }
                .padding(20)
            }
            .background(PTColor.bg)
            .navigationTitle("Add a Device")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") {
                        Task {
                            if model.pairStatus.active {
                                await model.cancelAddDevice()
                            }
                            dismiss()
                        }
                    }
                    .accessibilityIdentifier("pair.add.close")
                }
            }
            .task {
                if !model.pairStatus.active {
                    await model.startAddDevice()
                }
            }
            .onDisappear {
                if model.pairStatus.active && model.pairStatus.pendingRequest == nil {
                    Task { await model.cancelAddDevice() }
                }
            }
        }
    }

    private func approvalCard(_ pending: PairPendingRequest) -> some View {
        VStack(spacing: 18) {
            Image(systemName: "iphone.and.arrow.forward")
                .font(.system(size: 38))
                .foregroundStyle(PTColor.brandRing)

            VStack(spacing: 6) {
                Text("Approve \(pending.deviceName)?")
                    .font(.title2.weight(.bold))
                    .foregroundStyle(PTColor.ink)
                    .multilineTextAlignment(.center)
                    .accessibilityIdentifier("pair.approve.title")

                if !pending.channelWriterKey.isEmpty {
                    Text("Device key: \(pending.channelWriterKey.prefix(12))…")
                        .font(.caption.monospaced())
                        .foregroundStyle(PTColor.dim)
                }
            }

            VStack(spacing: 6) {
                Text("VERIFICATION CODE")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(PTColor.dim)
                    .tracking(1.2)
                Text(spacedSasCode(pending.sasCode))
                    .font(.system(size: 36, weight: .bold, design: .monospaced))
                    .foregroundStyle(PTColor.ink)
                    .accessibilityIdentifier("pair.approve.sas")
                Text("Confirm this 4-digit code matches what is shown on \(pending.deviceName).")
                    .font(.caption)
                    .foregroundStyle(PTColor.dim)
                    .multilineTextAlignment(.center)
            }
            .padding(16)
            .frame(maxWidth: .infinity)
            .background(PTColor.raised, in: RoundedRectangle(cornerRadius: PTRadius.card))
            .overlay(RoundedRectangle(cornerRadius: PTRadius.card).strokeBorder(PTColor.brand.opacity(0.6), lineWidth: 1))

            HStack(spacing: 12) {
                Button(role: .destructive) {
                    Task { await model.denyPairing(requestId: pending.requestId) }
                } label: {
                    Text("Deny").frame(maxWidth: .infinity)
                }
                .buttonStyle(PTQuietButtonStyle())
                .disabled(model.pairBusy)
                .accessibilityIdentifier("pair.deny")

                Button {
                    Task {
                        let ok = await model.approvePairing(requestId: pending.requestId)
                        if ok { dismiss() }
                    }
                } label: {
                    HStack(spacing: 6) {
                        if model.pairBusy { ProgressView().controlSize(.small).tint(PTColor.bg) }
                        Text("Approve")
                    }
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(PTPrimaryButtonStyle())
                .disabled(model.pairBusy)
                .accessibilityIdentifier("pair.approve")
            }
        }
        .padding(20)
        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.panel))
        .overlay(RoundedRectangle(cornerRadius: PTRadius.panel).strokeBorder(PTColor.line, lineWidth: 1))
    }

    private var inviteCard: some View {
        VStack(spacing: 18) {
            Text("Scan this QR code from your new device, or enter the invite code below. No recovery words are shared in this code.")
                .font(.callout)
                .foregroundStyle(PTColor.dim)
                .multilineTextAlignment(.center)

            QRImage(content: model.pairStatus.uri, maxWidth: 250)
                .accessibilityLabel("Device pairing QR code")
                .accessibilityIdentifier("pair.add.qr")

            TimelineView(.periodic(from: .now, by: 1)) { context in
                if let label = countdownLabel(expiresAtMs: model.pairStatus.expiresAt, now: context.date) {
                    Label("Expires in \(label)", systemImage: "clock")
                        .font(.footnote.monospacedDigit())
                        .foregroundStyle(PTColor.dim)
                        .accessibilityIdentifier("pair.add.countdown")
                } else {
                    HStack(spacing: 10) {
                        Text("Invite expired")
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(PTColor.warn)
                        Button("New Code") {
                            Task { await model.startAddDevice() }
                        }
                        .font(.footnote.weight(.semibold))
                    }
                }
            }

            if !model.pairStatus.code.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("SHORT INVITE CODE")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(PTColor.dim)
                        .tracking(1.0)
                    Text(model.pairStatus.code)
                        .font(.footnote.monospaced())
                        .foregroundStyle(PTColor.ink)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("pair.add.code")
                }
                .padding(14)
                .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
                .overlay(RoundedRectangle(cornerRadius: PTRadius.card).strokeBorder(PTColor.line, lineWidth: 1))
            }

            HStack(spacing: 10) {
                Button {
                    UIPasteboard.general.string = model.pairStatus.code
                    copiedCode = true
                    copiedLink = false
                    model.notice = "Copied invite code"
                } label: {
                    Label(copiedCode ? "Copied Code" : "Copy Code", systemImage: copiedCode ? "checkmark" : "doc.on.doc")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(PTQuietButtonStyle(compact: true))
                .disabled(model.pairStatus.code.isEmpty)
                .accessibilityIdentifier("pair.copyCode")

                Button {
                    UIPasteboard.general.string = model.pairStatus.uri
                    copiedLink = true
                    copiedCode = false
                    model.notice = "Copied pairing link"
                } label: {
                    Label(copiedLink ? "Copied Link" : "Copy Link", systemImage: copiedLink ? "checkmark" : "link")
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(PTQuietButtonStyle(compact: true))
                .disabled(model.pairStatus.uri.isEmpty)
                .accessibilityIdentifier("pair.copyUri")
            }

            Button(role: .destructive) {
                Task {
                    await model.cancelAddDevice()
                    dismiss()
                }
            } label: {
                Text("Cancel Pairing")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(PTQuietButtonStyle(compact: true))
            .accessibilityIdentifier("pair.cancel")
        }
    }

    private var inactiveCard: some View {
        VStack(spacing: 14) {
            Image(systemName: "qrcode")
                .font(.system(size: 36))
                .foregroundStyle(PTColor.dim)
            Text("Pairing session is not active.")
                .font(.callout)
                .foregroundStyle(PTColor.dim)
            Button("Start Pairing Session") {
                Task { await model.startAddDevice() }
            }
            .buttonStyle(PTPrimaryButtonStyle(compact: true))
            .accessibilityIdentifier("pair.add.start")
        }
        .padding(.vertical, 36)
    }
}

// MARK: - Link to Existing Device Sheet (Candidate)

@MainActor
struct LinkDeviceSheet: View {
    @ObservedObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var codeInput = ""
    @State private var showScanner = false
    @State private var showRecoveryPhrase = false
    @State private var mnemonicInput = ""

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 20) {
                    if let joining = model.pairStatus.joining {
                        waitingForApprovalCard(joining)
                    } else if model.pairBusy {
                        connectingCard
                    } else {
                        pairInputContent
                    }

                    if let pairError = model.pairError {
                        Text(pairError)
                            .font(.callout)
                            .foregroundStyle(PTColor.bad)
                            .multilineTextAlignment(.center)
                            .padding(14)
                            .frame(maxWidth: .infinity)
                            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
                            .overlay(RoundedRectangle(cornerRadius: PTRadius.card).strokeBorder(PTColor.bad.opacity(0.4), lineWidth: 1))
                            .accessibilityIdentifier("pair.join.error")
                    }
                }
                .padding(20)
            }
            .background(PTColor.bg)
            .navigationTitle("Link Existing Device")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .accessibilityIdentifier("pair.join.close")
                }
            }
            .sheet(isPresented: $showScanner) {
                QRScanner { scanned in
                    showScanner = false
                    codeInput = scanned.trimmingCharacters(in: .whitespacesAndNewlines)
                    Task {
                        let done = await model.joinDeviceWithInvite(codeInput)
                        if done { dismiss() }
                    }
                }
            }
            .onAppear {
                if !model.linkDeviceInitialCode.isEmpty {
                    let initial = model.linkDeviceInitialCode
                    model.linkDeviceInitialCode = ""
                    codeInput = initial
                    Task {
                        let done = await model.joinDeviceWithInvite(initial)
                        if done { dismiss() }
                    }
                }
            }
        }
    }

    private func waitingForApprovalCard(_ joining: PairJoining) -> some View {
        VStack(spacing: 18) {
            ProgressView()
                .controlSize(.large)
                .tint(PTColor.brandRing)

            Text("Waiting for approval…")
                .font(.title3.weight(.bold))
                .foregroundStyle(PTColor.ink)

            VStack(spacing: 6) {
                Text("VERIFICATION CODE")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(PTColor.dim)
                    .tracking(1.2)
                Text(spacedSasCode(joining.sasCode))
                    .font(.system(size: 38, weight: .bold, design: .monospaced))
                    .foregroundStyle(PTColor.ink)
                    .accessibilityIdentifier("pair.join.sas")
                Text("Check that this 4-digit code matches the approval prompt on your existing device, then tap Approve.")
                    .font(.caption)
                    .foregroundStyle(PTColor.dim)
                    .multilineTextAlignment(.center)
            }
            .padding(18)
            .frame(maxWidth: .infinity)
            .background(PTColor.raised, in: RoundedRectangle(cornerRadius: PTRadius.card))
            .overlay(RoundedRectangle(cornerRadius: PTRadius.card).strokeBorder(PTColor.brand.opacity(0.6), lineWidth: 1))
        }
        .padding(20)
        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.panel))
        .overlay(RoundedRectangle(cornerRadius: PTRadius.panel).strokeBorder(PTColor.line, lineWidth: 1))
    }

    private var connectingCard: some View {
        VStack(spacing: 14) {
            ProgressView()
                .controlSize(.large)
                .tint(PTColor.brandRing)
            Text("Connecting to your other device…")
                .font(.headline)
                .foregroundStyle(PTColor.ink)
            Text("Keep both devices online while the encrypted pairing handshake completes.")
                .font(.caption)
                .foregroundStyle(PTColor.dim)
                .multilineTextAlignment(.center)
        }
        .padding(24)
        .frame(maxWidth: .infinity)
        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.panel))
        .overlay(RoundedRectangle(cornerRadius: PTRadius.panel).strokeBorder(PTColor.line, lineWidth: 1))
    }

    private var pairInputContent: some View {
        VStack(spacing: 18) {
            Text("On your already-linked phone, Mac, or relay, open Settings → Account & Devices → Add a Device.")
                .font(.callout)
                .foregroundStyle(PTColor.dim)
                .multilineTextAlignment(.center)

            Button {
                showScanner = true
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: "qrcode.viewfinder")
                        .font(.title3)
                    Text("Scan Pairing QR Code")
                }
                .frame(maxWidth: .infinity)
            }
            .buttonStyle(PTPrimaryButtonStyle())
            .accessibilityIdentifier("pair.join.scan")

            VStack(alignment: .leading, spacing: 10) {
                Text("Or paste an invite code or link")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PTColor.ink)

                TextField("PT-… or peartube://pair/…", text: $codeInput, axis: .vertical)
                    .lineLimit(2...4)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .font(.footnote.monospaced())
                    .padding(12)
                    .background(PTColor.raised, in: RoundedRectangle(cornerRadius: PTRadius.control))
                    .overlay(RoundedRectangle(cornerRadius: PTRadius.control).strokeBorder(PTColor.line, lineWidth: 1))
                    .accessibilityIdentifier("pair.join.input")

                HStack(spacing: 10) {
                    Button {
                        if let pasted = UIPasteboard.general.string {
                            codeInput = pasted.trimmingCharacters(in: .whitespacesAndNewlines)
                        }
                    } label: {
                        Label("Paste", systemImage: "doc.on.clipboard")
                    }
                    .buttonStyle(PTQuietButtonStyle(compact: true))
                    .accessibilityIdentifier("pair.join.paste")

                    Spacer()

                    Button {
                        Task {
                            let done = await model.joinDeviceWithInvite(codeInput)
                            if done { dismiss() }
                        }
                    } label: {
                        Text("Link Device")
                    }
                    .buttonStyle(PTPrimaryButtonStyle(compact: true))
                    .disabled(codeInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("pair.join.submit")
                }
            }
            .padding(16)
            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
            .overlay(RoundedRectangle(cornerRadius: PTRadius.card).strokeBorder(PTColor.line, lineWidth: 1))

            PTDivider()

            VStack(alignment: .leading, spacing: 12) {
                Button {
                    withAnimation { showRecoveryPhrase.toggle() }
                } label: {
                    HStack {
                        Label("Use 12-word recovery phrase", systemImage: "key.fill")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(PTColor.dim)
                        Spacer()
                        Image(systemName: showRecoveryPhrase ? "chevron.up" : "chevron.down")
                            .font(.caption)
                            .foregroundStyle(PTColor.dim)
                    }
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("pair.join.phraseToggle")

                if showRecoveryPhrase {
                    TextField("Enter your 12- or 24-word recovery phrase", text: $mnemonicInput, axis: .vertical)
                        .lineLimit(3...5)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .font(.footnote.monospaced())
                        .padding(12)
                        .background(PTColor.raised, in: RoundedRectangle(cornerRadius: PTRadius.control))
                        .overlay(RoundedRectangle(cornerRadius: PTRadius.control).strokeBorder(PTColor.line, lineWidth: 1))
                        .accessibilityIdentifier("pair.join.phraseInput")

                    Button {
                        Task {
                            let done = await model.linkWithRecoveryPhrase(mnemonicInput)
                            if done { dismiss() }
                        }
                    } label: {
                        Text("Restore with Recovery Phrase")
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(PTQuietButtonStyle(compact: true))
                    .disabled(mnemonicInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("pair.join.phraseSubmit")
                }
            }
            .padding(16)
            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
            .overlay(RoundedRectangle(cornerRadius: PTRadius.card).strokeBorder(PTColor.line, lineWidth: 1))
        }
    }
}

// MARK: - Local Channel Migration Prompt

@MainActor
struct LocalMigrationSheet: View {
    @ObservedObject var model: AppModel
    let migration: PendingLocalMigration
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            VStack(spacing: 22) {
                Image(systemName: "arrow.triangle.merge")
                    .font(.system(size: 40))
                    .foregroundStyle(PTColor.brandRing)
                    .padding(.top, 12)

                VStack(spacing: 8) {
                    Text("Local Channel Has Media")
                        .font(.title2.weight(.bold))
                        .foregroundStyle(PTColor.ink)

                    Text("This device already has \(plural(migration.localItemCount, "published item", "published items")) on its local channel. Choose how to switch to your linked account.")
                        .font(.callout)
                        .foregroundStyle(PTColor.dim)
                        .multilineTextAlignment(.center)
                }

                VStack(spacing: 12) {
                    Button {
                        Task {
                            await model.resolveLocalMigration(importLocal: true)
                            dismiss()
                        }
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Import into linked channel")
                                .font(.callout.weight(.semibold))
                            Text("Keep your local media accessible and merge local follows, watch progress, and Discover creators into Account Sync.")
                                .font(.caption)
                                .opacity(0.8)
                                .multilineTextAlignment(.leading)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .buttonStyle(PTPrimaryButtonStyle())
                    .accessibilityIdentifier("migration.import")

                    Button {
                        Task {
                            await model.resolveLocalMigration(importLocal: false)
                            dismiss()
                        }
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Replace local channel")
                                .font(.callout.weight(.semibold))
                            Text("Switch cleanly to the linked account without merging local uploads.")
                                .font(.caption)
                                .foregroundStyle(PTColor.dim)
                                .multilineTextAlignment(.leading)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .buttonStyle(PTQuietButtonStyle())
                    .accessibilityIdentifier("migration.replace")
                }

                Spacer()
            }
            .padding(24)
            .background(PTColor.bg)
            .navigationTitle("Switch Account")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        model.pendingLocalMigration = nil
                        dismiss()
                    }
                    .accessibilityIdentifier("migration.cancel")
                }
            }
        }
    }
}
