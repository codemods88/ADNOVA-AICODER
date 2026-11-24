# Deployment

## 1. Docker Compose (single node)

```bash
cd adnova
cp .env.example .env      # set ADNOVA_PUBLIC_URL, ADNOVA_SECRET_KEY
docker compose up -d --build
docker compose logs -f
```

The compose file binds the port to `127.0.0.1` only and expects a reverse proxy in front. Data
lives in the named volume `adnova-data` (`/data` in the container): SQLite database, secret key,
workspaces and trash.

Health check: `GET /api/health` must return `200` with `{"ok":true}`.

## 2. Reverse proxy and TLS (Caddy)

```caddyfile
coder.example.com {
    encode zstd gzip
    reverse_proxy 127.0.0.1:4310
}
```

Caddy obtains and renews certificates automatically. With nginx:

```nginx
server {
    listen 443 ssl http2;
    server_name coder.example.com;
    ssl_certificate     /etc/ssl/fullchain.pem;
    ssl_certificate_key /etc/ssl/privkey.pem;
    client_max_body_size 16m;

    location / {
        proxy_pass http://127.0.0.1:4310;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 600s;          # agent runs and SSE
        proxy_buffering off;              # required for event streams
    }

    location /ws/ {
        proxy_pass http://127.0.0.1:4310;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 3600s;
    }
}
```

Set `ADNOVA_PUBLIC_URL=https://coder.example.com` so origin checks accept the real origin. Add any
additional hostnames to `ADNOVA_TRUSTED_ORIGINS` (comma separated). Session cookies are sent with
`Secure` automatically when the public URL is https.

**Never** expose a preview port directly. Previews are proxied through the authenticated
application; only the application port needs publishing.

## 3. Proxmox (self-hosted)

A practical layout on a Proxmox node:

1. **LXC or VM for the control plane** — Debian 12 or Ubuntu 24.04, 2 vCPU, 2 GB RAM, 20 GB disk.
   Install Bun and git, clone the repository, run the server as a systemd unit (below), put Caddy
   in front.
2. **Separate host or VM for inference** — Ollama with the GPU passed through (PCIe passthrough
   for a Tesla M10). 192 GB system RAM is plenty; the M10's 4×8 GB VRAM constrains model size,
   not the host. Bind Ollama to the LAN (`OLLAMA_HOST=0.0.0.0`) and point `OLLAMA_URL` at it.
3. **Backups** — schedule the script in §5 to a Proxmox storage target or a NAS.

Systemd unit:

```ini
[Unit]
Description=AD NOVA AI CODER
After=network-online.target

[Service]
Type=simple
User=adnova
WorkingDirectory=/opt/adnova/adnova
EnvironmentFile=/opt/adnova/adnova/.env
ExecStart=/home/adnova/.bun/bin/bun server/src/index.ts
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=/var/lib/adnova

[Install]
WantedBy=multi-user.target
```

`ADNOVA_DATA_DIR=/var/lib/adnova` in the environment file.

## 4. Multi-tenant hardening

- Set `ADNOVA_SANDBOX=docker` and provide a Docker daemon the service user can reach **only**
  through the API you choose; do not mount `/var/run/docker.sock` into project workspaces.
- Set `ADNOVA_ALLOW_REGISTRATION=0` and create accounts deliberately once the instance is public.
- Set a per-plan daily token limit in the `plans` table and a non-zero
  `ADNOVA_SPEND_LIMIT_USD` only if you intend to pay for cloud inference.
- Run behind TLS, keep the data directory `0700`, and rotate `ADNOVA_SECRET_KEY` only with a
  migration plan (rotating it makes existing provider keys undecryptable).

## 5. Backup and restore

```bash
#!/usr/bin/env bash
# backup-adnova.sh — consistent SQLite backup + workspaces
set -euo pipefail
DATA="${ADNOVA_DATA_DIR:-/var/lib/adnova}"
DEST="${1:-/backups/adnova-$(date +%F-%H%M)}"
mkdir -p "$DEST"
# WAL-safe copy of the database
sqlite3 "$DATA/adnova.db" ".backup '$DEST/adnova.db'"
cp "$DATA/secret.key" "$DEST/secret.key"
chmod 600 "$DEST"/*
tar -czf "$DEST/workspaces.tar.gz" -C "$DATA" workspaces
echo "Backup written to $DEST"
```

Restore: stop the service, restore `adnova.db`, `secret.key` and the workspaces directory, then
start. Test restores periodically.

If `sqlite3` is unavailable on the host, use `bun -e` with `bun:sqlite` or stop the service and
copy `adnova.db`, `adnova.db-wal` and `adnova.db-shm` together.

## 6. Advertising and plans

Advertising is **disabled by default**. Enabling it (`ADNOVA_ADS_ENABLED=1`) exposes campaign
management in the admin panel and a sidebar slot. The implementation records anonymous
impressions/clicks keyed by a salted hash of the user id; it never reads project files or sends
code to any ad system. Adding a real ad network requires your own consent flow and privacy notice
(UK GDPR/PECR) — none is configured here, and no external network is contacted.

## 7. Operating checklist

- [ ] `ADNOVA_PUBLIC_URL` matches the public origin exactly
- [ ] TLS terminates at the proxy; the app port is loopback-only
- [ ] `ADNOVA_SECRET_KEY` set and backed up
- [ ] Admin account exists; registration policy decided
- [ ] Spending limit intentional (default `0`)
- [ ] `ADNOVA_SANDBOX` chosen for your trust model
- [ ] Backups scheduled and one restore rehearsed
- [ ] `bun test tests` passes on the deployed commit
