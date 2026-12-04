# Backups and restore

[← FlowSphera](../README.md) · [Install](install.md) · [Exporters](exporters.md) · [Features](features.md) · [Editions](editions.md) · [Backups](backups.md) · [Configuration](configuration.md) · [API](api.md) · [Security](security.md) · [Performance](performance.md)

*Settings → Backups* (admins) and `sudo flowsphera backup | restore` keep the flow data and every setting safe:

## Schedule

A full backup once a week (or daily) and the changes since it on the other days, at the hour you set,
run by `flowsphera-backup.timer` on the server itself. *Back up now* any time. (2.12.3) Kept: the newest full backups (as many as you set, 4 by
default), of the newest one also its 3 newest changes; older full backups keep no changes, and when the changes reach
half the size of their full backup the next backup is a full one. The first scheduled backup after an install or upgrade waits for its hour.

## Where backups are kept

Always a folder on the server (`/var/backups/flowsphera`, or `--backup-dir DIR` when installing or upgrading
— e.g. a disk mounted from a NAS), plus copies to **S3** (Amazon or any S3 storage: MinIO, Backblaze B2, Wasabi,
Cloudflare R2, Hetzner…), **SFTP** (key or password; the server's key is accepted once and then checked) and **FTP**
(FTPS by default). A copy that fails is retried with the next backup; *Test* checks a place by writing, reading back
and deleting a file.

## Encryption

Encryption of the copies with a passphrase (AES-256-GCM, key from scrypt). 

> [!CAUTION]
> Without the passphrase an encrypted copy cannot be restored.

The folder on the server is readable by root only and not encrypted (the next backup of
the changes is made against it).

## Checking a backup

*Check* (or `flowsphera backup verify ID`) compares every file with ClickHouse's list; `--deep` also counts
the rows the backup holds (each part's own count — exactly as recorded when it was made, for backups from 2.1.0
on) and restores it into a scratch database to prove every file and table. A quick check never clears what a full
check found; a check that could not run says so instead of «damaged».

## Restore

`sudo flowsphera restore [ID]`: collecting stops for the time of it, the current flow data is set aside
until the backup is in place and comes back if the restore fails (`flowsphera restore --undo` after an interruption).
`--only-settings`, `--only-data`; the license files only with `--with-license` (a license is bound to its server).
On a new server: install FlowSphera, set the same place in *Settings → Backups*, then
`sudo flowsphera restore --from s3` (or `sftp`, `ftp`, a folder with `.ftbk` files) and pick the backup.

> [!WARNING]
> **Encrypted copies are trusted only encrypted.** While the server encrypts its copies, a copy on S3 / SFTP / FTP that
> is not encrypted is refused — whoever can write to that place could have put it there, and a restore runs as root.
> A copy you made yourself before turning encryption on: add `--unencrypted`.

## Commands

```bash
sudo flowsphera backup [--full]                 # a backup now
sudo flowsphera backup list [--from s3|sftp|ftp|DIR]
sudo flowsphera backup verify [ID] [--deep]
sudo flowsphera restore [ID] [--from …] [--only-settings|--only-data] [--with-license] [--passphrase-file F] [--unencrypted]
```
