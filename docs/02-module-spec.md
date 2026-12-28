# 02 — Module specification (`products/<id>.yaml`)

A module describes **where to find information about one product** and **how to recognise its versions**.
It contains no code. The source of truth is the zod schema in `packages/schema/src/module.ts`;
`pnpm schema:gen` generates `schemas/module.schema.json` from it (never edit that file by hand). Add
`# yaml-language-server: $schema=../schemas/module.schema.json` as the first line for editor validation.

## Full example

```yaml
# yaml-language-server: $schema=../schemas/module.schema.json
id: grafana                      # required, kebab-case, stable forever
name: Grafana                    # required, display name
aliases: [grafana-oss]           # optional, old ids / search synonyms
vendor: Grafana Labs
category: monitoring             # required, one of the categories below
homepage: https://grafana.com
logo: simpleicons:grafana        # optional: "simpleicons:<slug>" or a URL to an SVG in the repo
description: Observability dashboards and alerting.

versionScheme: semver            # semver | loose | calver | debian | regex
# versionRegex: '^v?(\d+)\.(\d+)\.(\d+)$'   # required only for scheme=regex
tagFilter:                       # which upstream tags/releases count as releases
  include: '^v?\d+\.\d+\.\d+$'
  exclude: '(beta|rc|preview|security-\d+)'
prerelease: skip                 # skip | include

tracks:                          # optional: named release lines users can pin
  - id: "12"
    match: '^12\.'
  - id: "11"
    match: '^11\.'
defaultTrack: latest             # "latest" (any) or a track id

sources:
  releases:                      # required: exactly one primary release source
    type: github
    repo: grafana/grafana
  releasesExtra:                 # optional: enrich notes from another source (e.g. vendor changelog page)
    - type: html
      url: https://grafana.com/docs/grafana/latest/whatsnew/
      select: { item: "h2", title: "h2", body: "h2 ~ *" }
  security:                      # optional list
    - type: ghsa
      repo: grafana/grafana
    - type: nvd
      cpe: "cpe:2.3:a:grafana:grafana"
  eol:                           # optional
    type: endoflife
    product: grafana

classify:                        # optional hints for the classifier
  sections:                      # headings in release notes that map to item types
    security: ["Security", "Security fixes"]
    breaking: ["Breaking changes"]
    deprecated: ["Deprecations"]
    feature: ["Features and enhancements"]
    fix: ["Bug fixes"]
  keywords:
    security: ["CVE-", "XSS", "privilege escalation"]
    breaking: ["removed", "no longer supported"]

detect:                          # optional (used by self-hosted detectors, Sprint 6)
  - http: { path: /api/health, jsonPath: $.version, defaultPort: 3000 }
  - docker: { image: grafana/grafana }
  - command: { run: "grafana-server -v", regex: 'Version (\S+)' }

maintainers: ["@github-handle"]  # who to ping when the module breaks
```

## Fields

| Field | Req | Notes |
|---|---|---|
| `id` | ✓ | `^[a-z0-9][a-z0-9-]{1,62}$`, unique across repo, equals file name |
| `name` | ✓ | |
| `category` | ✓ | `os, virtualization, containers, orchestration, monitoring, logging, database, mail, network, web, security, storage, backup, messaging, collaboration, ci-cd, identity, other` |
| `versionScheme` | ✓ | see `docs/05-status-engine.md` |
| `versionRegex` | | required when `versionScheme: regex`; capture groups become numeric segments |
| `branchGroups` | | `versionScheme: regex` only: how many leading capture groups form the branch (default 2) |
| `sources.releases` | ✓ | exactly one primary source |
| `tagFilter` | | regexes applied to raw version strings before parsing |
| `tracks` | | needed when a product has parallel supported lines (ES 8/9, Debian 12/13, PostgreSQL majors). Ids are strings — quote numbers (`id: "12"`), unique, `latest` is reserved. Each has `match` (a version regex) **or** `current: { url, versionRegex? }` — an update channel's "newest version" URL; the track is that version's major.minor branch, re-read every run. `prereleases: true` lets release candidates count (a testing channel). `group` puts tracks into a product line ("RouterOS 7"): users then pick the line, then the channel within it. Tracks may overlap; the first matching one is what a version is assumed to follow (docs/05) |
| `defaultTrack` | | `latest` (default) or one of the track ids |
| `releaseNotesUrl` | | per-release notes page with a `{version}` placeholder (`https://www.zabbix.com/rn/rn{version}`); used as the release link |
| `advisoryRanges` | | `osv` (default): ranges read as OSV does, a union — `< 8.3.32` covers everything below. `per-branch`: a range without a lower bound covers its own line only (`< 8.3.32` → `8.3.0 … 8.3.32`), for vendors that list every affected supported line and leave out lines the bug is not in (PHP). Overlapping upper bounds (`< 2.42.1`, `< 2.41.4`) read as backports either way (docs/05) |
| `advisoryOverrides` | | corrections for advisories whose ranges a database gets wrong (an NVD entry with `versionEndIncluding` set to the release that fixes it): a list of `{ id, affected, url }` — the CVE or GHSA id, the ranges as the vendor states them (`introduced`, `fixed`, `last_affected`; they replace the source's) and the vendor's statement, which becomes the advisory's link. The advisory is published with `source: vendor`. Only with a vendor statement to point at |
| `withdrawn` | | versions the vendor announced and then took back (a changelog entry that disappeared, no download ever published): a list of version strings. They are never published and are removed from the feed if they were. The collector warns when a published release is newer than everything the sources list now, and when a withdrawn version is listed again — then take the entry out |
| `classify` | | hints; without them the generic pipeline is used |
| `detect` | | list, first match wins. `docker: { image, tag? }`: the image without tag or `docker.io/library/` (`postgres`, `grafana/grafana`, `ghcr.io/open-webui/open-webui`), each image in one module only; `tag` is a regex extracting the version from the image tag when the tag is not just the version (`'^(\d+\.\d+\.\d+)'` for `2.29.3-pg18`); `label` / `env` (`{ name, regex? }`) name an image label or environment variable that holds the product's version, for floating tags (check the image config: many OCI version labels name the base OS). The images are published as `v1/images.json` (docs/03) |
| `maintainers` | | GitHub handles |

## Source types

| `type` | For | Config | Gives |
|---|---|---|---|
| `github` | GitHub releases (falls back to tags if `useTags: true`) | `repo`, `useTags?`, `notesFrom?: release\|changelogFile\|none` (none: the body is an announcement, drop it — the advisories and `releaseNotesUrl` carry the content), `changelogPath?`, `versionRegex?` (version from the tag name, e.g. `'^release-(\d+\.\d+\.\d+)$'`; other tags are ignored) | releases + notes |
| `gitlab` | GitLab releases (tags with `useTags: true`) | `host?` (default gitlab.com), `project` (`gitlab-org/gitlab-foss`), `useTags?`, `versionRegex?` | releases + notes; tags: versions + dates |
| `gitea` | Gitea/Forgejo/Codeberg | `host` (`codeberg.org`), `repo`, `versionRegex?` | releases + notes |
| `rss` | RSS/Atom feeds | `url`, `versionFrom: title\|link`, `versionRegex` | releases (+ notes from entry body) |
| `html` | changelog pages without a feed | `url`, `select: { item, title, body, date?, section? }`, `follow?: { title, date?, perRun? }`, `versionRegex`, `versionFormat?` (build the version from several groups: `'$1-$2'`; `${2:-0}` is group 2, or `0` when it is empty), `dateFormat?` | releases + notes; without a `date` selector the date comes from the title, the start of the body, or the item's link (`./20260912` with `dateFormat: YYYYMMDD`) |
| `dockerhub` | image tags | `repo` (`analogic/poste.io`), `tagRegex?`, `versionRegex?` | versions + push dates (no notes) |
| `endoflife` | lifecycle, or releases | `product` (endoflife.date slug), `cycles?` (cycle → the version prefix it covers when versions don't start with the cycle name: Windows Server `{ "2022": "20348" }`; other cycles are left out) | branches, EOL dates, LTS flags; as `releases`: the latest release of every cycle (OS and appliances without usable notes; history grows run by run) |
| `osv` | OSV.dev advisories | `ecosystem`, `package` | advisories with affected ranges |
| `ghsa` | GitHub Security Advisories | either `repo` (repository advisories) or `ecosystem`+`package` | advisories with ranges |
| `nvd` | NVD CVE API 2.0 | `cpe` | CVEs + CVSS + CPE ranges |
| `msrc` | Microsoft Security Update Guide | `products` (as MSRC names them: `Windows Server 2022`), `months?` (6) | CVEs rated Critical or exploited, each fixed in an exact build |
| `postgresql` | PostgreSQL's security page (`www.postgresql.org/support/security/`) | — | every CVE of the supported majors with the fixed minor of each affected major (unsupported ones included), component and CVSS 3.1, on the day of the release; dated by the fixing release |
| `debian` | Debian Security Tracker | `packages: [..] \| fromInventory` | DSA/DLA per release |
| `kev` | CISA KEV catalog (global, not per module) | — | "known exploited" flag by CVE id |
| `manual` | products with no machine-readable source | `file: products/<id>.releases.yaml` | releases maintained by hand |
| `pointer` | an update server's "newest version" file | `url`, `versionRegex?`, `epoch?` (a Unix time after the version dates the release) | the current version, one a day |
| `notes` | releasesExtra only: notes per version | `url` with `{version}` (or its first four numbers `{major}`, `{minor}`, `{patch}`, `{build}`: `…/mysql/{major}.{minor}/en/news-{major}-{minor}-{patch}.html`), or `{url}` (the release's own link: the one the feed publishes, else the one a source just gave); `urlRegex?` (with `{url}`: only releases whose link matches); `select?` (CSS selector for the part of an HTML page that holds the notes, `#docContent`; self-links `§ ¶ #` dropped; its opening dates an undated release); `format?` (`text` default); `dialect?` (`debian-announcement`: the bug-fix and security tables of a point release announcement; `microsoft-kb`: a Windows update's KB article; `broadcom-techdocs`: a vSphere 7.0/8.0 release notes page — What's New, the CVEs of the patch tables and the titles of resolved issues, without known issues); `override?` (replace notes the primary source already has, e.g. an RSS summary); `perRun?` (fetches per run, default 200, for sites that throttle) | notes (and the first line's date) for releases being classified |
| `apt` | versions of a package in an APT repository | `url` (the `Packages` index), `package`, `versionRegex?` (e.g. drop the Debian revision `-1`) | versions (no dates or notes) |
| `debian-changelog` | a package's `debian/changelog` | `url`, `versionRegex?` | notes (Markdown bullets) and the signature line's date per version |
| `changelog` | a changelog file in a vendor's own layout | `url`, `dialect` (`zabbix`) | notes per version (Zabbix: one ChangeLog per release branch; a final release gathers the notes of its alpha, beta and rc versions, where Zabbix lists the changes) |

`sources.releases` may be a list: each source adds the versions it knows, the first to name a version wins and later
ones fill in missing notes, dates and links (RouterOS: stable RSS + the long-term history page + channel pointers +
endoflife.date's branch heads). The run fails only if none answers. `notes` fetches at most `perRun` (200) files a
run: for new releases first, then for published ones that still have no items (the cap or a failure left them out)
or all of them after a module change, newest first; a release whose notes are still due keeps its published items.

New source types = new adapter in `packages/adapters` + fixtures + docs row here. `gitlab` reads public projects
without a token; GitLab itself is collected from the tags of `gitlab-org/gitlab-foss` on gitlab.com (the
`gitlabhq/gitlabhq` GitHub mirror stopped updating at 19.5.1 in October 2026).

**Versions from text** (`rss`, `html`): `versionRegex` — the first non-empty capture group wins (so alternatives
like `'Debian (\d+\.\d+) released|Updated Debian \d+: (\d+\.\d+) released'` work). Without it, the first
dotted number is used (`v2.0.0`, `12.15`, `8.0.36-28`). RSS/Atom entries that yield no version are skipped as
other news.

**`html` selectors:** `item` matches one element per release. `title`, `date` and `body` are CSS selectors looked up
*inside* the item (or the item itself when it matches). Without `title` the item's text is the title. Without
`body`, an item that is a heading (`h1`–`h6`) owns its following siblings up to the next item — the common
`<h2>1.2.3</h2><ul>…</ul>` layout — otherwise the item's own content is the body. Without `date`, a date is searched
in the title using `dateFormat` (tokens `YYYY MM M DD D MMM`, e.g. `YYYYMMDD`, `D MMM YYYY`) or as an ISO date.
With `section: true` any item owns its following siblings the same way, and `title`, `date` and `body` are looked up
in them as well; when several elements match `title`, the first one that holds a version is the release (a patch
tracker that lists a full and a security-only image under one dated paragraph). A link that is a script
(`javascript:…`) is not a release link; the item's `id`, or an anchor's `name`, makes the link instead.
With `follow` the page is an index: each item links to the page of one release, and that page is where the version
and the date are — the first element matching `follow.title` whose text holds a version (`versionRegex`), the first
matching `follow.date` that holds a date (`dateFormat`). Only pages the feed does not link yet are fetched, at most
`perRun` (default 20) a run, so a daily run costs the index plus the pages of new releases.
An item that only wraps a heading (`<div class="heading-wrapper"><h2>9.5.4</h2></div>`, select it with
`div.heading-wrapper:has(> h2)`) behaves like the heading. If the title has no date, the start of the body is searched
too ("Released 05. August 2026"). Sibling combinators like `h2 ~ *` don't work (selectors are relative to the item). An `item` selector that
matches nothing is a collection failure, not "no releases".

**`manual` files:** `products/<id>.releases.yaml` is a YAML list of `{ version: "1.2", date?, url?, notes? }`
(quote versions: YAML reads `1.10` as `1.1`); a manual `eol` file, `products/lifecycle/<id>.yaml` (a subfolder: every
other `products/*.yaml` is read as a module), lists `{ name, releaseDate?, eolDate?, eol?, lts?, codename? }`.

## Validation rules (CI)

`pnpm modules:validate` checks rules 1 and 4 plus: valid YAML without duplicate keys, every regex compiles,
no alias equals another module's id. Errors are printed as `file:line:col` (and as PR annotations in GitHub
Actions). `products/_template.yaml` (any file starting with `_`) is only checked against the schema.
Rules 2, 3 and 5 need collected data and run in the collector (`pnpm collect --only <id>`).

1. Schema-valid; `id` == file name.
2. `pnpm collect --only <id>` returns ≥ 1 release, every release version parses under `versionScheme`.
3. Tracks: every release matches at most one track.
4. If `security` has no entries, the module gets a `noSecuritySource` warning shown on its page ("security data not available").
5. HTML modules must include a recorded fixture of the page (bot records it in the PR) so selector breakage is detectable.

## Examples in this repo

`products/` holds 78 modules. The first 17 were verified against their live sources in S1-T7 and cover every
source type in use: GitHub releases (grafana, elastic stack, nginx with `versionRegex`, minio with `versionScheme: regex`,
rabbitmq, outline, bigbluebutton), GitHub tags (zabbix, percona-xtradb-cluster), RSS (debian, routeros, postgresql),
HTML (poste-io, proxmox-ve and proxmox-backup-server from their roadmap wikis, elastic release-notes pages as an extra
source), Docker Hub (poste-io extra) and endoflife.date. S4-T5 added 55 more from the launch list in
`docs/11-launch-and-growth.md`: mostly GitHub releases or tags with `versionRegex` (mysql, mariadb, mongodb,
percona-server, authentik, clickhouse), and endoflife.date as the release source for distributions and appliances
(ubuntu, rhel, rocky-linux, almalinux, alpine-linux, xcp-ng, truenas, haproxy, postfix); Forgejo comes from Codeberg
(`type: gitea`). Copy `_template.yaml` for new ones.

Proxmox VE and Backup Server take their versions from the APT repositories (the `pve-manager` /
`proxmox-backup-server` package, which is what the web UI and `pveversion` show: 9.2.20, not the ISO's 9.2), with notes
and dates from the packages' `debian/changelog`; the roadmap wiki still adds the X.Y release highlights.

RouterOS models MikroTik's update channels as tracks grouped by line: RouterOS 7 (long-term by pointer, stable, testing
with release candidates) and RouterOS 6 (long-term by pointer, stable); the development channel's betas are filtered
out. Stable releases below each branch's head (7.24.0–7.24.3) are
not listed anywhere machine-readable, so they appear as they ship.

Debian takes its point releases from the yearly news archives (`www.debian.org/News/<year>/`, before 2023
`chronicles.debian.org/www/News/<year>/`; a new year needs its line) and its notes from each announcement: one line
listing the included security advisories, then a bug fix per package.

VMware ESXi has two sources that name the same releases. Broadcom TechDocs comes first (7.0 and 8.0, `follow` as
for vCenter below; the page opens with "VMware ESXi 8.0 Update 3m | 19 NOV 2026 | Build 25926933") and gives a new
release its link. The ESXi Patch Tracker (esxi-patches.v-front.de, one page per branch, built from Broadcom's
depot) covers 9.x and keeps the module working if TechDocs stops answering: an `html` source with `section: true`
per page, the dated paragraph being the item and the image profile name the title
(`ESXi-8.0U3m-25926933-standard`). ESXi patches share a version (8.0.3 from Update 3 to 3m), so an ESXi release is
the version plus its build: `8.0.3-25926933`; security-only images (`8.0U3sm`) are not releases.
vCenter's own `8.0.3.01200` is unique. For 7.0 and 8.0 it is read from Broadcom TechDocs with `follow`: the index of
update and patch release notes, then each new release's page, which names the appliance version in its download
file (`VMware-vCenter-Server-Appliance-8.0.3.01200-25934264-patch-FP.iso`). 9.x comes from endoflife.date (the
newest release per branch), with a `tagFilter` that drops its names for the older branches ("8.0 U3m").
Both products take their notes from the release's TechDocs page (`notes` with `url: '{url}'`, `urlRegex` for the
7.0 and 8.0 pages, `dialect: broadcom-techdocs`). Broadcom's build number tables (KB 316595, KB 326316) moved behind
a single-page app in December 2026.

Windows Server comes from Microsoft's release history (learn.microsoft.com, a table per LTSC version): the monthly
security updates (B), out-of-band fixes and the first release, without the optional previews and the hotpatch
calendar. A version is the OS build as winver shows it, `20348.5622` (`ver`'s `10.0.20348.5622` works too); the
notes are each KB article's list of changes plus a line for the month's security updates; advisories come from
`msrc` (Critical or exploited CVEs of the last 6 months with the build that fixes them), so a server that misses such
an update is critical. support.microsoft.com
blocks fast clients, so 12 articles a run, 5 s apart: the history fills in over weeks, newest first.

Databases taken from tags get their notes from the vendor: PostgreSQL from each release's page in the release notes
archive (which also lists every minor of the supported majors, dated by the page), MySQL from dev.mysql.com's release
notes (hotfix releases such as 9.5.1 have no page), MariaDB from the Markdown source of its documentation
(`mariadb-corporation/mariadb-docs`, its CVE table included), MongoDB from the release notes page of each supported
series (8.3, 8.0, 7.0: the CVEs and key issues of every patch; rapid-release series such as 8.2 lose theirs when they
end), ClickHouse from the changelog file per release in its repository, Percona Server and XtraDB Cluster from
docs.percona.com (ended innovation releases 9.0–9.6 have no page any more). Nextcloud's GitHub releases are empty: its
changelog page (supported versions only) gives the changes per app. A published release without items is classified
as soon as a source has notes for it, so a page that lags (Nextcloud) catches up; notes only reach releases the
primary source still lists (the tags' first pages), so older history stays without them.

Mattermost's GitHub releases are one-line announcements (`notesFrom: none`): the notes of every patch come from the
changelog page of its major on docs.mattermost.com (v10–v12; a new major needs its page added), the advisories from
NVD, where Mattermost files a range per affected branch. Its tracks are the Extended Support Releases (11.7, 10.11);
any other version follows `latest`. A new minor is tagged up to two weeks before its announced release day and is
listed from the tag on, without notes until the changelog names it.

Known gaps: Zabbix takes its notes from the ChangeLog of each supported release branch (8.0, 7.4, 7.0, 6.0);
a new LTS branch needs its line added to the module.
Other products taken from tags (dovecot, gitlab, …) have no notes
either; endoflife.date release sources only know the latest release of each cycle.
pfSense (its public repo stopped at 2.5.2), WireGuard (the tools barely change; the module is in the kernel) and 1C:Enterprise
(no public release feed) from the priority list have no usable source yet. Operating systems collected from
endoflife.date have no security source: NVD's OS-level CPEs would mark every supported release as affected.
