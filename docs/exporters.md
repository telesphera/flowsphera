# Exporter configuration

[← FlowSphera](../README.md) · [Install](install.md) · [Exporters](exporters.md) · [Features](features.md) · [Editions](editions.md) · [Backups](backups.md) · [Configuration](configuration.md) · [API](api.md) · [Security](security.md) · [Performance](performance.md)

## Which interfaces

Enable export on every interface whose traffic you want to see: the WAN for
internet traffic, internal interfaces (LAN, VLANs, VPN tunnels) for traffic between your own networks.
Monitoring both directions (ingress and egress) is fine: when a flow is reported on the way in and again
on the way out, FlowSphera keeps one copy if the record carries the direction field (NetFlow v9
`DIRECTION` / IPFIX `flowDirection`), and Settings → Devices warns when an exporter sends copies that
cannot be told apart. The *Internet / Internal / All* selector in the top bar switches between internet
traffic and traffic between inside addresses. Inside traffic is shown client -> server: who started the session
(by the ports — the server is on a well-known port, otherwise on the lower one), the server and its service, what
the client sent (upload) and what the server answered (download); Top hosts adds how many inside hosts each one
connected to and how many connected to it.

## FortiGate (FortiOS 7.x)

NetFlow v9, full rate:

```fortios
config system netflow
    set active-flow-timeout 60
    config collectors
        edit 1
            set collector-ip <COLLECTOR_IP>
            set collector-port 2055
            set source-ip <FW_LAN_IP>
        next
    end
end
config system interface
    edit "wan"
        set netflow-sampler both
    next
    edit "internal"
        set netflow-sampler both
    next
end
```

`active-flow-timeout` defaults to 30 minutes; at 60 s long sessions show up in near real time. Interface
indexes: `show system interface <name> | grep snmp-index`. FortiOS exports per session, so a session that
crosses two sampled interfaces is still reported once. 

> [!NOTE]
> Wi-Fi SSID (VAP) interfaces cannot be sampled:
> traffic between two SSIDs is not visible; traffic between an SSID and a sampled interface is.

FortiOS starts exporting sessions created after the sampler was enabled.

### FortiGate application names

With Application Control in the firewall policies (a profile, even monitor-only),
FortiOS puts the application id into every record and sends the names with their categories in an options table —
slowly, a few at a time. FlowSphera keeps the names it has learned (state `app_names.json`) and shows a record stored
before its name arrived under that name as soon as it is known. Settings → Devices says «applications: off» for a
FortiGate or a Palo Alto that sends none.

## Cisco IOS-XE

Flexible NetFlow — a record for each direction, with `flow direction` so egress copies can be removed. (2.12.5) Catalyst 9000 switches on IOS-XE 17 take an output monitor only with a record keyed on the output interface, and absolute times instead of sys-uptime; the same lines work on IOS-XE routers. For IPFIX add `export-protocol ipfix` to the exporter and send it to port 4739:

```cisco-ios
flow record FT-REC
 match ipv4 source address
 match ipv4 destination address
 match ipv4 protocol
 match transport source-port
 match transport destination-port
 match interface input
 match flow direction
 collect interface output
 collect counter bytes long
 collect counter packets long
 collect timestamp absolute first
 collect timestamp absolute last
!
flow record FT-REC-OUT
 match ipv4 source address
 match ipv4 destination address
 match ipv4 protocol
 match transport source-port
 match transport destination-port
 match interface output
 match flow direction
 collect interface input
 collect counter bytes long
 collect counter packets long
 collect timestamp absolute first
 collect timestamp absolute last
!
flow exporter FLOWSPHERA
 destination <COLLECTOR_IP>
 transport udp 2055
 template data timeout 60
!
flow monitor FT-MON
 exporter FLOWSPHERA
 record FT-REC
 cache timeout active 60
!
flow monitor FT-MON-OUT
 exporter FLOWSPHERA
 record FT-REC-OUT
 cache timeout active 60
!
interface GigabitEthernet0/0/0
 ip flow monitor FT-MON input
 ip flow monitor FT-MON-OUT output
interface GigabitEthernet0/0/1
 ip flow monitor FT-MON input
 ip flow monitor FT-MON-OUT output
```

## MikroTik RouterOS 7

```routeros
/ip traffic-flow set enabled=yes interfaces=all active-flow-timeout=1m
/ip traffic-flow target add dst-address=<COLLECTOR_IP> port=2055 version=9
```

VPN users (SSTP, L2TP, PPTP, OpenVPN) and PPPoE clients get a new interface for every session; FlowSphera folds them
by name (2.6.0). For one interface per user, give each a static server binding:

```routeros
/interface sstp-server add name=sstp-alice user=alice
```

## Palo Alto (PAN-OS)

NetFlow v9. *Device → Server Profiles → NetFlow → Add*: active timeout 1 min, template refresh
1 min, server `<COLLECTOR_IP>` port 2055, and tick **PAN-OS Field Types**: FlowSphera then shows the application
App-ID named (Services → Applications, the `app:` filter) and the user User-ID named (`user:`). Put the profile on every
inside **and** every Internet-facing interface (*Network → Interfaces → Advanced → NetFlow Profile*), then Commit:

> [!IMPORTANT]
> PAN-OS exports only the traffic entering an interface, so without the external ones the replies are missing.

## Juniper, pmacct / Linux and others

The *Connect device* dialog in the UI shows ready-made
snippets.

## SNMP (optional)

Tick *Read interface names and IP addresses over SNMP* in the device dialog, choose v2c
(community) or v3 (user, authentication MD5 / SHA / SHA-2, privacy DES / AES / AES-192 / AES-256): the dialog adds
the matching SNMP configuration to the device snippet, and *Test SNMP* checks it before saving. The device must let
the FlowSphera server poll it (UDP 161; FortiGate: `allowaccess snmp` on the interface, the community's host list).
FlowSphera polls read-only with the net-snmp tools (package `snmp`, installed by the installer); the community and
v3 passwords are kept in `/var/lib/flowsphera/snmp.json` (readable by the service only) and are never sent back to
the browser. Use the same `ifIndex` for SNMP and NetFlow — on Cisco IOS keep `snmp-server ifindex persist`.
