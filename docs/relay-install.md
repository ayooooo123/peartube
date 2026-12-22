# Install a relay

This guide sets up a relay that keeps running: with Docker or Podman, with `systemd`, or with `launchd`. Replace each `<...>` value before you run a command. [Settings](settings.md) lists the relay's variables.

## Docker or Podman

Use `--network host` on a Linux LAN host so mDNS and ephemeral LAN UDP reach the network; use port publishing on a WAN VPS or macOS Docker Desktop. Both forms start from the same data directory and token:

```sh
mkdir -p /srv/peartube-data && chmod 700 /srv/peartube-data
API_TOKEN=$(openssl rand -hex 32)
```

Linux LAN host:

```sh
docker run -d --name peartube-relay --restart unless-stopped \
  --network host \
  -e PEARTUBE_LAN_HOST=<lan-ipv4-if-on-lan> \
  -e PEARTUBE_API_TOKEN="$API_TOKEN" \
  -v /srv/peartube-data:/data \
  ghcr.io/ayooooo123/peartube-relay:latest
```

On macOS Docker Desktop or a WAN VPS, publish the ports instead. Add `-p 8443:8443` for HTTPS, and `-p 50300:50300` for `PEARTUBE_SLSK_LISTEN_PORT`, the TCP port Soulseek peers connect back to when they send a file (forward it on the router too, or downloads never start):

```sh
docker run -d --name peartube-relay --restart unless-stopped \
  -p 8174:8174 \
  -e PEARTUBE_LAN_HOST=<lan-ipv4-if-on-lan> \
  -e PEARTUBE_API_TOKEN="$API_TOKEN" \
  -v /srv/peartube-data:/data \
  ghcr.io/ayooooo123/peartube-relay:latest
```

A relay is meant to run on a LAN. Exposing its ports to the WAN is at your own risk: for example, `GET /v1/plugins` is readable by any client that reaches the HTTP port.

The container image is `gcr.io/distroless/cc-debian12` plus `bare` and the relay (no shell, no package manager, no Node). Keep `--restart unless-stopped`.

## HTTPS on the LAN

To unlock WebCodecs (`VideoDecoder`) and `SharedArrayBuffer` over a plain LAN IP without a reverse proxy, create a local P-256 CA and 390-day SAN cert in `PEARTUBE_STORAGE` (remove `ca.key` after signing):

```sh
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -days 3650 -nodes -keyout /srv/peartube-data/ca.key -out /srv/peartube-data/ca.crt -subj "/CN=PearTube Local CA" -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign"
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout /srv/peartube-data/tls.key -subj "/CN=peartube" | openssl x509 -req -CA /srv/peartube-data/ca.crt -CAkey /srv/peartube-data/ca.key -CAcreateserial -days 390 -out /srv/peartube-data/tls.crt -extfile <(printf "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:<lan-ipv4>,DNS:localhost\n") && rm -f /srv/peartube-data/ca.key /srv/peartube-data/ca.srl
```

When `tls.crt` and `tls.key` exist in `PEARTUBE_STORAGE` (or `PEARTUBE_TLS_CERT` / `PEARTUBE_TLS_KEY`), the relay serves HTTPS on `PEARTUBE_HTTPS_PORT` (default `8443`) and exposes `ca.crt` at `http://<relay>:8174/ca.crt`.

## Unattended host install

1. **Host & sandbox boundary:**
   - Real Linux/macOS host, NAS, or VPS: supported. Escalate out of HTTP-only command sandboxes (`udx-native` requires raw UDP sockets) and run under Docker, `systemd`, or `launchd` so process reapers do not kill the daemon when a session ends.
   - Cloud sandboxes with HTTP-only egress proxies and no inbound ports (e.g., Codex Cloud VMs): cannot host a live relay. Use loopback `createTestnet()` (`PEARTUBE_BOOTSTRAP=127.0.0.1:<port>`), target an external relay's HTTPS `/v1/acquire`, or deploy to a VPS.
2. **Required security settings:**
   - Set `PEARTUBE_LAN_HOST=<lan-ipv4>` on a LAN host.
   - Set `PEARTUBE_API_TOKEN=$(openssl rand -hex 32)` on any non-loopback network. Keep `PEARTUBE_STORAGE` mode `0700` and env files mode `0600`.
3. **Install as a persistent service** (or use Docker above).

   **Native Linux (`systemd`, no Docker)** needs Node >= 22 and `git`:

   ```sh
   sudo apt-get update && sudo apt-get install -y --no-install-recommends git curl ca-certificates
   sudo useradd --system --home-dir /var/lib/peartube --shell /usr/sbin/nologin peartube || true
   sudo install -d -m 0700 -o peartube -g peartube /var/lib/peartube
   sudo install -d -m 0755 /etc/peartube
   sudo git clone https://github.com/ayooooo123/peartube.git /opt/peartube
   sudo npm --prefix /opt/peartube ci --omit=dev
   API_TOKEN=$(openssl rand -hex 32)
   sudo tee /etc/peartube/relay.env >/dev/null <<EOF
   PEARTUBE_STORAGE=/var/lib/peartube
   PEARTUBE_LAN_HOST=<lan-ipv4-if-on-lan>
   PEARTUBE_API_TOKEN=$API_TOKEN
   UV_THREADPOOL_SIZE=16
   EOF
   sudo chmod 0600 /etc/peartube/relay.env
   sudo tee /etc/systemd/system/peartube-relay.service >/dev/null <<'EOF'
   [Unit]
   Description=PearTube P2P Relay
   After=network-online.target
   Wants=network-online.target

   [Service]
   Type=simple
   User=peartube
   Group=peartube
   WorkingDirectory=/opt/peartube
   EnvironmentFile=/etc/peartube/relay.env
   ExecStart=/opt/peartube/node_modules/.bin/bare /opt/peartube/bin/relay.js
   Restart=always
   RestartSec=2

   [Install]
   WantedBy=multi-user.target
   EOF
   sudo systemctl daemon-reload && sudo systemctl enable --now peartube-relay
   ```

   **Native macOS (`launchd`)** needs Node >= 22 and `git`:

   ```sh
   mkdir -p ~/.local/share/peartube/data ~/Library/LaunchAgents && chmod 700 ~/.local/share/peartube/data
   git clone https://github.com/ayooooo123/peartube.git ~/.local/share/peartube/app
   npm --prefix ~/.local/share/peartube/app ci --omit=dev
   API_TOKEN=$(openssl rand -hex 32)
   cat > ~/Library/LaunchAgents/com.peartube.relay.plist <<EOF
   <?xml version="1.0" encoding="UTF-8"?>
   <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
   <plist version="1.0"><dict>
     <key>Label</key><string>com.peartube.relay</string>
     <key>WorkingDirectory</key><string>$HOME/.local/share/peartube/app</string>
     <key>ProgramArguments</key><array>
       <string>$HOME/.local/share/peartube/app/node_modules/.bin/bare</string>
       <string>$HOME/.local/share/peartube/app/bin/relay.js</string>
     </array>
     <key>EnvironmentVariables</key><dict>
       <key>PEARTUBE_STORAGE</key><string>$HOME/.local/share/peartube/data</string>
       <key>PEARTUBE_LAN_HOST</key><string><lan-ipv4></string>
       <key>PEARTUBE_API_TOKEN</key><string>$API_TOKEN</string>
     </dict>
     <key>RunAtLoad</key><true/>
     <key>KeepAlive</key><true/>
     <key>StandardOutPath</key><string>$HOME/.local/share/peartube/relay.log</string>
     <key>StandardErrorPath</key><string>$HOME/.local/share/peartube/relay.log</string>
   </dict></plist>
   EOF
   chmod 600 ~/Library/LaunchAgents/com.peartube.relay.plist
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.peartube.relay.plist
   ```
4. **Verify:** poll `curl -fsS http://127.0.0.1:8174/v1/status` until `channel` is a 64-char hex key and confirm `GET /manifest.json` returns `200` (send `GET`: a `HEAD` request for it returns `404`).
