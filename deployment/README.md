# Deployment

Ansible provisions the server and publishes the site. One playbook, safe to run
repeatedly, and safe on a machine with nothing but a fresh Ubuntu install.

```sh
make deploy
```

## What a run does

| Role | Does |
|---|---|
| `common` | Base packages: curl, gzip, rsync, ca-certificates |
| `fail2ban` | Installs fail2ban, writes `jail.local`, whitelists your deploy IP |
| `geoip` | Installs the nginx GeoIP2 module and the DB-IP country database, plus a monthly refresh |
| `nginx` | Installs nginx, removes the distro default site, renders the vhost and the country→payment map |
| `website` | Runs `build.py` locally, then rsyncs the built site to the web root |
| `certbot` | Obtains a Let's Encrypt certificate, re-renders the vhost with TLS, installs a renewal reload hook |

Everything is driven by [`../config.yml`](../config.yml). No value is duplicated
in this directory.

## First run on a fresh machine

Two prerequisites, both outside Ansible's control:

1. **DNS** — the domain in `config.yml` must already resolve to the server.
   Certbot cannot issue a certificate otherwise, and failed attempts count
   against Let's Encrypt's rate limit (5 per domain per week).
2. **SSH** — you can reach the host as the configured user, with a key.

Then:

```sh
make install-deps   # only if using ansible-core rather than full ansible
make ping           # confirms SSH works
make check          # dry run: shows every change, makes none
make deploy
make verify         # probes the live site from outside
```

### The certificate ordering problem

nginx refuses to start with an `ssl_certificate` path that does not exist, but
certbot needs a running web server to answer its challenge. The playbook
resolves this without manual steps:

1. `nginx` renders an **HTTP-only** vhost, because no certificate is present yet
2. `website` publishes the files, so the ACME challenge path is servable
3. `certbot` obtains the certificate over the webroot
4. `certbot` re-includes `nginx`'s vhost task, which now finds the certificate
   and renders the full TLS vhost

A second run finds the certificate immediately and renders TLS from the start.

### Why webroot instead of `certbot --nginx`

The nginx plugin edits the vhost in place. This deploy rewrites that file every
run, so those edits would be silently lost — exactly the failure that left the
site without payment routing once already. Webroot mode only writes to
`/etc/letsencrypt`, which the vhost reads.

Renewal still needs nginx reloaded to pick up the new certificate, so the role
installs `/etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh`.

## Everyday targets

```sh
make site      # content only — no server changes, fastest
make config    # re-render nginx config and reload, no file sync
make tls       # obtain or renew the certificate
make check     # dry run
make verify    # probe the live site
```

Changed a payment URL in `config.yml`? `make config`. Changed page copy?
`make site`.

## Guard rails

- **fail2ban will not install without a whitelist.** `security.fail2ban.allow_ips`
  must contain the address you deploy from. A deploy makes several connections
  in quick succession, which is what fail2ban exists to punish — omitting this
  locks you out of your own server.
- **`nginx -t` runs before any reload.** A bad template fails the play rather
  than taking the site down.
- **The web root is mirrored, not merged.** `--delete` means anything not in the
  build is removed. Point `site.web_root` only at a directory this site owns.
- **Certbot is skipped when a certificate exists**, so repeat runs cost nothing
  and cannot hit the rate limit.

## Layout

```
deployment/
├── ansible.cfg          connection settings, SSH multiplexing
├── inventory.yml        minimal; the real host comes from config.yml
├── site.yml             the playbook
├── requirements.yml     collections (ansible.posix)
├── verify.sh            external probe used by `make verify`
└── roles/
    ├── common/
    ├── fail2ban/
    ├── geoip/
    ├── nginx/           templates/site.conf.j2, templates/geoip.conf.j2
    ├── website/
    └── certbot/
```

## Requirements

- Ansible 2.10 or newer on the machine you deploy from
- The `ansible.posix` collection (bundled with the full `ansible` package;
  `make install-deps` otherwise)
- Python 3 with PyYAML locally, for `build.py`
- Ubuntu or Debian on the server — the roles use apt and Debian package names,
  and the playbook asserts this before doing anything
