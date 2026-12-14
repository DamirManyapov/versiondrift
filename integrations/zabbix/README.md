# VersionDrift template for Zabbix 8.0

`template_versiondrift.yaml` — template **VersionDrift**: for every Docker container that Zabbix agent 2 sees, the
installed version of its software, the latest release, the advisories that affect it (CVSS, CISA KEV) and the end of
life of its branch, from the VersionDrift feed. Generated from the modules in `products/` (`pnpm zabbix:gen`; CI
checks that the committed file is current); the image → product table of `images.json` is built in.

For software that runs on the host itself, not in a container, see [Host templates](#host-templates) below.

## Requirements

- Zabbix server (or proxy) 8.0 that reaches the feed over HTTPS: `https://feed.versiondrift.dev/v1`, or a
  self-hosted VersionDrift instance (`https://<instance>/feed/v1`, see below).
- Zabbix agent 2 on the Docker host with access to the Docker socket — the same as for the stock template
  "Docker by Zabbix agent 2" (agent user in the `docker` group).

Import the file (Data collection → Templates → Import) and link the template to the Docker host. It can be linked
next to "Docker by Zabbix agent 2".

## How it works

1. **Containers discovery** `docker.containers.discovery["false"]` (every 15 min): running containers. The agent
   names them as Docker does, `/n8n`; the template adds `{#VD.CONTAINER}`, the name without the slash, used in item
   names, tags, the filter (`{$VD.LLD.FILTER.NAME.MATCHES}` / `{$VD.LLD.FILTER.NAME.NOT_MATCHES}`) and macro contexts.
2. Per container, `docker.container_info[<name>,full]` (every `{$VD.CONTAINER.INTERVAL}`) is reduced at once by a
   preprocessing script to `{image, name, product, version, source}`:
   - the image reference is normalized as in `images.json` (no tag or digest, no `docker.io/`, no `library/`) and
     looked up in `{$VD.IMAGES}`, then in the built-in table;
   - the version comes from the image label or the environment variable the table names, then from the tag (its
     regex, else the tag itself when it starts with a digit), a leading `v` stripped.
   Items: *Image*, *VersionDrift product*, *Installed version*, *Version source*.
3. **Product discovery** (nested, dependent on that item): one row with `{#VD.PRODUCT}` and `{#VD.VERSION}` when both
   are known. Its item keys carry the container and the product (`vd.status[/n8n,n8n]`: Zabbix wants a macro of the
   nested rule in them), not the version: a new version updates the items in place, history kept.
4. Per mapped container, an HTTP item fetches `{$VD.FEED.URL}/status/{#VD.PRODUCT}.json` (every
   `{$VD.STATUS.INTERVAL}`, 1 h: a few kB compressed, cached by the CDN; a new version gets its verdict at the next
   fetch) and keeps only the verdict on `{#VD.VERSION}`. Dependent items: *VersionDrift status*, *Track*, *Latest in
   track*, *Latest release*, *Newer releases in track*, *New major available*, *End of life*, *End of life date*, *Days to end
   of life*,
   *Max CVSS*, *Advisories in CISA KEV*, *Advisories* (total, critical, high, medium, low), *Worst advisory* (id,
   severity, CVSS, the release that fixes this version, link), *Other advisories*, *Product data stale*.
5. A host-level item reads `{$VD.FEED.URL}/index.json` hourly for the feed's date.

The status table format is in `docs/03-feed-format.md` ("status/<id>.json").

### States

| Where | Value | Meaning |
|---|---|---|
| Version source | `label …` / `env …` / `tag` | where the version came from (`custom mapping: …` when `{$VD.IMAGES}` mapped it) |
| Version source | `image not mapped` | VersionDrift does not know the image: map it with `{$VD.IMAGES}` or add `detect: docker` to the module |
| Version source | `version unknown` | a tag without a version (`latest`, `main`) and no version label or variable |
| VersionDrift status | `critical` / `eol` / `update` / `ok` | the verdict as VersionDrift computes it (CVSS 7, KEV counts as critical) |
| VersionDrift status | `version not in feed` | the feed has no such stable release: a pre-release, a build of your own, or a release newer than the last collection |

### Coexisting with "Docker by Zabbix agent 2"

Zabbix requires item keys to be unique per host. The stock template uses `docker.containers.discovery[false]` and
`docker.container_info["/n8n",full]`; this one uses `docker.containers.discovery["false"]` and
`docker.container_info[/n8n,full]`. The agent reads both spellings the same, Zabbix sees different keys, so both
templates can be linked to one host. The cost is a second `container_info` call per container every 15 minutes.

### The container's environment

`docker.container_info[…,full]` returns the whole environment, passwords included. The template reads one variable
only, and only when the image table names it (`PG_VERSION` for `postgres`); the script returns nothing else of the
configuration, and the item keeps no history (`history: 0`), so the raw value is never stored.

## Triggers

| Severity | Trigger | Silence |
|---|---|---|
| High | an advisory with CVSS ≥ `{$VD.CVSS.HIGH}` (7) or in CISA KEV affects the version; opdata names the worst one and its fix | raise `{$VD.CVSS.HIGH:"<container>"}` |
| Average | the release branch is end-of-life | — |
| Warning | advisories affect the version, none at or above the threshold or in KEV (so it never opens together with High) | — |
| Info | an update is available in the version's track | `{$VD.UPDATE.ALERT:"<container>"}=0` |
| Warning | the release branch ends support within `{$VD.MAJOR.EOL.LEAD}` days (180): plan the move to a newer line; opdata gives the days left and the latest release | `{$VD.MAJOR.EOL.LEAD:"<container>"}=0` |
| Info | a new major release is available, and the end of life of the installed branch is unknown (when it is known, the Warning above speaks in time instead) | `{$VD.MAJOR.ALERT:"<container>"}=0`, or `{$VD.MAJOR.ALERT}=0` |
| Info | VersionDrift has no fresh data on the product (its collection is failing) | — |
| Warning | the feed is older than `{$VD.FEED.STALE}` (2d), or unavailable that long | — |

Trigger names carry the container and the product, not the version: Zabbix fixes a problem's name when it opens, so
a problem that stays open after an update would go on naming the old version. The version is in the operational
data (`Version: 8.19.26, …`, the *Checked version* item), which is read when shown; in notifications it is
`{EVENT.OPDATA}`.

A container held back on purpose (TimescaleDB that the application does not support beyond 2.29 yet): set
`{$VD.UPDATE.ALERT:"timescaledb"}` and `{$VD.MAJOR.ALERT:"timescaledb"}` to `0` on the host; vulnerabilities and end of
life still alert. The context is the container name without the leading slash (`timescaledb`, not `/timescaledb`); a
regex context (`{$VD.UPDATE.ALERT:regex:"^timescale"}`) works too.

## Macros

| Macro | Default | |
|---|---|---|
| `{$VD.FEED.URL}` | `https://feed.versiondrift.dev/v1` | the feed, no trailing slash; a self-hosted instance: `https://<instance>/feed/v1` |
| `{$VD.FEED.STALE}` | `2d` | feed age (or unavailability) that raises a problem |
| `{$VD.CVSS.HIGH}` | `7` | CVSS from which an advisory raises High |
| `{$VD.UPDATE.ALERT}` | `1` | `0`: no "update available" |
| `{$VD.MAJOR.ALERT}` | `1` | `0`: no "new major release" |
| `{$VD.MAJOR.EOL.LEAD}` | `180` | days before the branch's end of life from which "ends support" warns; `0`: never |
| `{$VD.IMAGES}` | `{}` | your own images, JSON (below) |
| `{$VD.LLD.FILTER.NAME.MATCHES}` | `.*` | containers to discover |
| `{$VD.LLD.FILTER.NAME.NOT_MATCHES}` | `CHANGE_IF_NEEDED` | containers to skip |
| `{$VD.CONTAINER.INTERVAL}` | `15m` | how often image and version are read |
| `{$VD.STATUS.INTERVAL}` | `1h` | how often the status table is fetched |

`{$VD.IMAGES}` maps images the built-in table doesn't know (a private registry, a fork) — an image name as
`images.json` keys it, then a product id or an `images.json` entry:

```json
{"registry.example.com/team/n8n": "n8n",
 "registry.example.com/team/pg": {"product": "postgresql", "env": {"name": "PG_VERSION", "regex": "^(\\d+\\.\\d+)"}}}
```

It is inserted into the preprocessing script as is: it must be valid JSON (an error makes the container item
unsupported, with the message), at most 2048 characters. Product ids are those of `https://versiondrift.dev/catalog`.

## Closed networks

Point `{$VD.FEED.URL}` at a self-hosted VersionDrift instance: it serves its verified feed mirror at `/feed/v1/`,
`status/<id>.json` included (computed from the signed product files), and takes the feed as an offline package when
it has no Internet access itself (`docs/07-self-hosted.md`).

## Testing

New items are scheduled at a random moment within their interval: use *Execute now* on the container item and then
on the status table item, or lower the interval macros for a while. Preprocessing scripts are ES5 (Duktape); they can
be checked with `zabbix_js` or *Test* in the item form (the container item: paste the output of
`docker inspect <name>` without the surrounding `[ ]`).

## Host templates

One template per product for software on the host itself, generated by the same `pnpm zabbix:gen`:

| File | Template | Link next to | Version from |
|---|---|---|---|
| `template_versiondrift_routeros.yaml` | VersionDrift RouterOS | Mikrotik by SNMP | `system.sw.os[mtxrLicVersion.0]` |
| `template_versiondrift_windows_server.yaml` | VersionDrift Windows Server | — (own agent items) | registry `CurrentBuild` and `UBR` → `14393.9611` |
| `template_versiondrift_debian.yaml` | VersionDrift Debian | — (own agent item) | `/etc/debian_version` → `13.2` |
| `template_versiondrift_zabbix_agent.yaml` | VersionDrift Zabbix agent | Linux / Windows by Zabbix agent | `agent.version` |
| `template_versiondrift_proxmox_ve.yaml` | VersionDrift Proxmox VE | — (own agent item, on the node) | package `pve-manager` → `9.2.20` |
| `template_versiondrift_sql_server.yaml` | VersionDrift SQL Server | — (own agent items) | registry, per instance: `Setup\PatchLevel` → `16.0.4335.5` |

How it works: a calculated item `vd.info[<product>]` reads the last value of the stock template's item (a dependent
item cannot follow an item of another template) or of the template's own agent items (passive checks) every `{$VD.VERSION.INTERVAL}` and reduces it to
`{product, version, source}` (*Installed version*, *Version source*). When the value reads as a version, a dependent
discovery rule gives one row, and from there on everything is the container template's: the same status-table fetch,
items, triggers, tags and macros, with the version in the operational data. When it does not, *Version source* says
"version unknown" and there is no verdict and no problem.

- Keys are `vd.<name>[host,<product>]` (`vd.vulns.high[host,routeros]`): they cannot clash with a container's
  `vd.<name>[/<container>,<product>]`, so a host template and the container template link to one host, and sums such
  as `sum(last_foreach(/*/vd.vulns.high[*,*]))` count both. Several host templates link to one host as well.
  (In the template the prototype key is `vd.<name>[{#VD.TARGET},<product>]`; the discovery row sets the macro to
  `host`.)
- Macro contexts are the product id: `{$VD.CVSS.HIGH:"routeros"}`, `{$VD.UPDATE.ALERT:"routeros"}`.
- Each template brings its own feed check ("the VersionDrift feed is not updated…", Info), per host: the container
  template's `vd.feed.get` is not reused, so the templates stay independent.
- Every host fetches `status/<product>.json` once per `{$VD.STATUS.INTERVAL}` (1h): 35 routers, 35 requests an hour
  for one CDN-cached file.

RouterOS: the verdict's track is the one the feed assigns to the version — a version of the branch that is long-term
today is taken as long-term, any other as stable (the feed's rule; the channel set on the router is not read).
`{$VD.MAJOR.ALERT}` is 0 by default in this template: RouterOS tracks are channels, and for a long-term router "a
newer release outside its track" is just the stable channel.

Windows Server: `system.sw.os` of the stock template carries the update build revision on some versions only, so the
template reads `CurrentBuild` and `UBR` from the registry (`registry.data`, agent 6.2 or newer). A build the feed does
not list (a preview update, a desktop Windows) gets the status "version not in feed" and no problem.

Zabbix agent: the product is `zabbix` — server, proxy and agents share one version. The advisories counted are those
of the whole product; most are in the server and the frontend. An agent of a line that is no longer supported
(7.2, 6.4) gets the end-of-life problem.

Proxmox VE: for the node itself, a host with a Zabbix agent (6.4 or newer: `system.sw.packages.get`); the version of
the `pve-manager` package is the Proxmox VE version. The API host of "Proxmox VE by HTTP" is not covered: its node
versions are prototypes of another template's discovery, which a template of ours cannot follow.

SQL Server: the instances come from the registry (`…\Microsoft SQL Server\Instance Names\SQL`, read with
`registry.get`), without the MSSQL plugin and without a login to the server. Each instance gets its own items and
triggers, `vd.<name>[<instance>,microsoft-sql-server]` (`MSSQLSERVER` is the default instance), named "SQL Server
<instance>: …"; macro contexts are the instance name (`{$VD.UPDATE.ALERT:"REPORTS"}=0`). The build is the
instance's `Setup\PatchLevel`; the feed decides by the build which servicing line it is on (`2022-cu`, `2022-gdr`).
The feed has no security source for SQL Server yet (see `products/microsoft-sql-server.yaml`): its vulnerability
counts are always zero and mean "not known", not "none" — judge a build by how far it is behind its line.
