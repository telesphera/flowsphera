# Install, upgrade and server commands

[← FlowSphera](../README.md) · [Install](install.md) · [Exporters](exporters.md) · [Features](features.md) · [Editions](editions.md) · [Backups](backups.md) · [Configuration](configuration.md) · [API](api.md) · [Security](security.md) · [Performance](performance.md)

## Install

One command on a Linux server with systemd (Debian, Ubuntu, Fedora, RHEL, Rocky or Alma; x86_64 or arm64):

```bash
curl -fsSL https://raw.githubusercontent.com/telesphera/flowsphera/main/install.sh | sudo bash
```

> [!TIP]
> No `curl` on the host (e.g. a fresh Ubuntu Desktop)? Use `wget` — the installer then installs `curl` itself.

```bash
wget -qO- https://raw.githubusercontent.com/telesphera/flowsphera/main/install.sh | sudo bash
```

### What the installer does

The installer (English or Ukrainian) installs the dependencies — Python, Docker if missing (asks
first), ClickHouse in Docker, DB-IP GeoIP databases, refreshed when a new monthly edition is out (checked daily) — then asks a few questions
with defaults: free NetFlow/IPFIX and web ports (busy ports are detected and the next free one is
offered), your exporter type, its IP and WAN interface, the admin password and whether to open the ports
in ufw/firewalld. The web interface is served over **HTTPS** with an automatically generated
self-signed certificate. It finishes with the URL, the certificate fingerprint and a ready-made exporter
configuration for your vendor.

### Unattended install

```bash
curl -fsSL https://raw.githubusercontent.com/telesphera/flowsphera/main/install.sh | \
  sudo FT_ADMIN_PASSWORD='change-me-now' FT_VENDOR=Fortinet FT_EXPORTER_IP=192.0.2.1 \
  bash -s -- --yes --accept-eula
```

> [!IMPORTANT]
> (2.12.2) A new installation needs the [FlowSphera License Agreement](https://telesphera.net/legal/eula/en/) accepted
> before anything is installed: the installer asks, and with `--yes` you add `--accept-eula` (or `FT_ACCEPT_EULA=yes`);
> without it an unattended install stops and installs nothing. Upgrades are not asked.

> [!NOTE]
> Without `FT_ADMIN_PASSWORD` the installer makes a random password for `admin` and shows it at the end.
> Supported: Debian/Ubuntu (apt) and Fedora/RHEL/Rocky/Alma (dnf) with systemd, x86_64 or arm64. Details
> are logged to `/var/log/flowsphera-install.log`.

### Server size

The database (ClickHouse) needs memory that grows with the records per second. We measured each size in our lab: a day
of history at that rate, new records arriving at it, and three people opening seven pages of a whole day at the same
time — twice. With the database memory below no page failed in either try:

| Size | Records/s up to | Server | Database memory |
|---|---|---|---|
| **XS** | 500 | 4 GB RAM, 2 vCPU | 2 GiB |
| **S** | 2,500 | 8 GB RAM, 4 vCPU | 4 GiB |
| **M** | 5,000 | 8 GB RAM, 4 vCPU | 4 GiB |
| **L** | 10,000 | 16 GB RAM, 6 vCPU | 6 GiB |

No record was lost up to M; at L the collector lost 0.04 % of the records while the pages were busy — six processors
are its limit there, so give such a server more processors rather than more memory. More than 10,000 records/s was not
measured: write to flowsphera@telesphera.net and we size the server with you. On a
server smaller than its size a busy network gets slow pages and «Not enough memory»; more memory for the database on the
same server does not help — the system needs its share too.

- **The license sets the largest size** (2.14.1): Community (5,000 records/s) — size **M**, 4 GiB of database memory;
  FlowSphera Pro — the size for its records/s, never less than 8 GiB; Pro without a limit — any size the server fits.
  Larger sizes are shown as *needs FlowSphera Pro*. A size chosen earlier above it is kept and given again once the
  license allows it; when a license ends or Pro is activated, the database memory follows within about an hour (never
  during a backup or an upgrade).
- The installer shows the sizes your server fits and the license allows, and offers the largest; `--size XS|S|M|L` (or
  `FT_SIZE`) chooses one without the question (with `--license` a larger one is given once the license is active).
  Without a choice the database gets half of the RAM (at most 8 GiB, and at most the license's size), which matches the
  size of the server it runs on.
- `--ch-memory MB` sets your own amount instead; `--size auto` or `--ch-memory auto` goes back to half of the RAM. Your
  choice is kept through every upgrade.
- On a running server: **Settings → General → Database memory** shows the RAM, the sizes and the one for the records/s
  your devices send now, and changes it with your password — the database restarts for about half a minute while the
  collector keeps the records and writes them when it is back. Or on the server: `sudo flowsphera upgrade --size M`.
- After activating FlowSphera Pro the License page tells you when your server fits a bigger size the license allows.

## Upgrade

Which version you run is shown at the bottom of every page (newer versions also in Settings → General; or
`cat /opt/flowsphera/app/VERSION` on the server).

| Your version | How to upgrade |
|---|---|
| **2.0.0 build 2 or newer** | `sudo flowsphera upgrade` |
| **2.0.0** (no build shown) | once: `sudo flowsphera upgrade --force` (this version could not see builds yet), from then on `sudo flowsphera upgrade` |
| **1.3.4 – 1.18.x** | `sudo flowtrack upgrade` — it also moves the installation to the 2.0 names (`flowsphera`); `flowtrack` keeps working as a synonym until 3.0 |
| **1.3.3 or older** (any, from 1.0.0 on) | once: `curl -fsSL https://raw.githubusercontent.com/telesphera/flowsphera/main/install.sh \| sudo bash -s -- --upgrade --yes`<br>(no `curl`: `wget -qO- https://raw.githubusercontent.com/telesphera/flowsphera/main/install.sh \| sudo bash -s -- --upgrade --yes`)<br>from then on: `sudo flowsphera upgrade` |

> [!NOTE]
> The upgrade asks no questions: it installs the newest version, keeps settings, users, devices, the license and all
collected data, and restarts the services (the collector pauses for a few seconds; exporters' templates are kept).
> If the newest version is already installed, `flowsphera upgrade` says so and changes nothing.

Fixes may come as a new **build** of the same version — shown as «2.0.0 build 2» at the bottom of every page, in
Settings → General and by `flowsphera version`; `flowsphera upgrade` installs a newer build like a newer version.

## Commands on the server

| Command | What it does |
|---|---|
| `flowsphera status` | version, services, edition |
| `sudo flowsphera license status` / `activate KEY` / `renew` / `deactivate` | license of this server (`renew`: ask the license server for a renewal now; see [Editions](editions.md)) |
| `sudo flowsphera reconfigure` | the installer's questions again: ports, device, admin password, firewall |
| `sudo flowsphera uninstall` | remove FlowSphera; asks whether to keep the data |

## Requirements

- Linux with systemd on x86_64 or arm64 (ClickHouse needs ARMv8.2-A: Raspberry Pi 5 yes, Pi 4 no), reachable from your
  devices (UDP 2055 by default), Python 3.10+, Docker for the database (the installer offers to install it).
- **Disk to install: at least 4 GB free** (the installer checks and stops with a clear message otherwise). The database
  image is about 0.8 GB, the Python environment 0.1 GB, the GeoIP databases 0.15 GB, plus the system packages and Docker.
  A cloud image with a 2–3.5 GB root disk is too small — grow it first.
- **Disk for the flow records** grows with the records per second your devices send. Measured with the records and the
  summary tables that make long periods fast: about 35 bytes per record on a home network, about 58 on a busy
  multi-device network (more outside addresses and interfaces):

| records/s | per day | 30 days |
  |---|---|---|
  | 10 | 30–50 MB | 1–1.5 GB |
  | 100 | 0.3–0.5 GB | 9–15 GB |
  | 1,000 | 3–5 GB | 90–150 GB |
  | 5,000 | 15–25 GB | 450–750 GB |

Settings → General → Data retention keeps fewer days on a small disk; Settings → Server state shows what the
  records use now.
- **CPU and memory: choose the server by the records per second your devices send** — see [Server size](#server-size)
  above. In short: 4 GB / 2 vCPU up to 500 records/s, 8 GB / 4 vCPU up to 5,000, 16 GB / 6 vCPU up to 10,000.

## Other Linux distributions

The installer installs what it needs with **apt** (Debian, Ubuntu) or **dnf** (Fedora, RHEL, Rocky, Alma). On another
systemd distribution (openSUSE, Arch, …) install these yourself, then run the installer with `FT_PKG=none` — it checks
that they are there and does the rest (Docker's own script, the database, the services) as usual:

- `curl`, `ca-certificates`, `openssl`, `tar`, `gzip`, `iproute2` (the `ss` command)
- `python3` 3.10 or newer with the `venv` and `pip` modules
- the net-snmp tools (`snmpget`, `snmpwalk`) — only for reading interface names and counters over SNMP
- Docker Engine (or let the installer run Docker's official script when it asks)

```bash
curl -fsSL https://raw.githubusercontent.com/telesphera/flowsphera/main/install.sh | sudo FT_PKG=none bash
```

