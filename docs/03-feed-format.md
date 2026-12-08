# 03 — Feed format (v1)

Public, read-only, static JSON on `https://feed.versiondrift.dev/v1/`. Anyone may consume it (license CC BY 4.0).
Breaking changes to the format create `/v2/`; additive changes bump `formatVersion` minor.

## Files

| Path | Size target | Purpose |
|---|---|---|
| `v1/index.json` | < 300 KB gz | every product: latest per track, summary, hash of product file |
| `v1/index.json.minisig` | | signature |
| `v1/catalog.json` | small | ids, names, categories, logos, search keywords — for the catalog UI |
| `v1/products/<id>.json` | < 200 KB each | releases, items, advisories, branches |
| `v1/products/<id>/archive-<year>.json` | | releases older than the retention window (not implemented yet: product files keep every release; the largest are ~400 KB raw, ~60 KB gzipped) |
| `v1/health.json` | | per-module collection status (for the status page and module maintainers) |
| `v1/week/<isoYear>-W<isoWeek>.json` | | precomputed weekly digest across all products (for RSS / SEO / "This week") |
| `v1/images.json` | small | since 1.4: container image → product id (and how to read the version from its tag), from the modules' `detect: docker` rules — for clients that see running containers |
| `v1/status/<id>.json` | 10–360 KB, ~10 KB gz | since 1.5: the verdict on every stable release of the product, keyed by version — for clients that know a version but not the status engine (the Zabbix template) |
| `v1/versions.json` | small | since 1.2: per product the 20 newest stable releases, the newest release of each lifecycle branch and whether the notes have items (sitemap, links) |
| `versiondrift-feed.tar.gz` | ~4 MB | the offline package: this `v1/` tree (signed index, every product, catalog, health, versions, weekly digests; not the status tables, which an instance computes from the product files) plus a `README.txt`, as one ustar + gzip archive for instances without Internet access (docs/07) |

## `index.json`

```json
{
  "formatVersion": "1.0",
  "generatedAt": "2026-09-25T02:14:07Z",
  "collectorVersion": "0.3.1",
  "products": {
    "grafana": {
      "name": "Grafana",
      "category": "monitoring",
      "latest": "12.1.2",
      "latestDate": "2026-09-22T00:00:00Z",
      "tracks": { "12": "12.1.2", "11": "11.6.4" },
      "maxSeverityLast30d": "high",
      "hasSecuritySource": true,
      "updatedAt": "2026-09-25T02:10:00Z",
      "stale": false,
      "sha256": "9f1c…",
      "url": "products/grafana.json"
    }
  }
}
```

## `products/<id>.json`

```json
{
  "formatVersion": "1.0",
  "id": "grafana",
  "name": "Grafana",
  "versionScheme": "semver",
  "tracks": [{ "id": "12", "match": "^12\\." }, { "id": "11", "match": "^11\\." }],
  "sources": [{ "type": "github", "url": "https://github.com/grafana/grafana/releases" }],
  "branches": [
    { "id": "12.1", "releaseDate": "2026-08-12", "eol": false, "eolDate": null, "lts": false, "latest": "12.1.2" },
    { "id": "11.3", "releaseDate": "2024-10-22", "eol": true, "eolDate": "2025-07-22", "lts": false, "latest": "11.3.8" }
  ],
  "releases": [
    {
      "version": "12.1.2",
      "sortKey": "b12a1a2`~",
      "track": "12",
      "date": "2026-09-22T00:00:00Z",
      "url": "https://github.com/grafana/grafana/releases/tag/v12.1.2",
      "prerelease": false,
      "items": [
        {
          "type": "security",
          "text": "Stored XSS via dashboard annotations",
          "refs": ["CVE-2026-XXXXX"],
          "classifiedBy": "section"
        },
        { "type": "fix", "text": "PDF export no longer truncates tall panels", "classifiedBy": "section" }
      ],
      "summary": null
    }
  ],
  "advisories": [
    {
      "id": "CVE-2026-XXXXX",
      "aliases": ["GHSA-xxxx-xxxx-xxxx"],
      "title": "Stored XSS via dashboard annotations",
      "cvss": { "score": 8.1, "vector": "CVSS:3.1/AV:N/…", "version": "3.1" },
      "severity": "high",
      "kev": false,
      "published": "2026-09-22T00:00:00Z",
      "affected": [
        { "introduced": "11.0.0", "fixed": "11.6.5" },
        { "introduced": "12.0.0", "fixed": "12.1.2" }
      ],
      "source": "ghsa",
      "url": "https://github.com/advisories/GHSA-xxxx-xxxx-xxxx"
    }
  ],
  "collectedAt": "2026-09-25T02:10:00Z",
  "stale": false
}
```

### Field rules

- `index.json` `url` values carry a version query (`products/grafana.json?v=3f72d49a4d9b`): the query changes with the
  content, so CDN caches never pair a new index with an old product file. The object in R2 is `products/<id>.json`.
- Product files are compact JSON; `index.json` stores the sha256 of exactly those bytes, so the signed index vouches
  for every product file. JSON Schemas: `schemas/feed-product.schema.json`, `schemas/feed-index.schema.json`
  (generated from `packages/schema/src/feed.ts`).
- `releases`: newest first. `date` is `null` when the source gives none; `firstSeenAt` (when the collector first saw
  the release) stands in for it (latestDate, weekly digests). `moreItems`: how many items were left out to keep 40.
- `branches`: only from a lifecycle source (`eol` in the module), ids as that source names them (`13.2`, `12`);
  releases belong to a branch by prefix (`13.2.1` → `13.2`, `12.7` → `12`). `latest` is computed from the feed's
  releases. No lifecycle source → `branches: []` (EOL unknown, never "not EOL").
- `tracks` (since 1.3 each may carry `current` and `prereleases`): `match` is always a regex. For a module track defined
  by an update channel's URL, `match` is the branch that URL named at collection time and `current` the version it named
  (RouterOS long-term: `^7\\.23(\\.|$)`, `7.23.7`); `prereleases: true` means release candidates count in the track.
  Tracks may overlap; a release is in every track whose rule it meets (docs/05), `releases[].track` is only the first.
  `index.json` `tracks` lists the latest release per track by the same rule.
- `moduleHash` (since 1.1): hash of the module definition and classifier version that produced the items. Published
  items never change unless it does; then items of the releases the source still offers are recomputed.
- `versionRegex` / `branchGroups` are included for `versionScheme: regex` so clients parse versions like the collector.
- `health.json`: `{ ok: 0–1, modules: { <id>: { status: ok|failed, lastAttemptAt, lastSuccessAt, consecutiveFailures,
  releases, error?, warnings[] } } }`.
- `week/*.json`: the last 12 ISO weeks are rewritten on every full run (not on `--only` runs).
- `versions.json` (since 1.2, full runs only): `{ products: { <id>: { recent: [..20 versions], branches: [..], notes:
  bool } } }`. `branches` holds the newest stable release of each lifecycle branch; `notes` says whether the recent
  releases carry any items (the site links comparison pages only then).
- `images.json` (since 1.4, every run): `{ images: { <image>: { product, label?, env?, tag? } } }`. Images are keyed without tag or
  digest; Docker Hub images without `docker.io/`, official ones also without `library/` (`postgres`,
  `grafana/grafana`); other registries in full (`ghcr.io/open-webui/open-webui`) — `imageName()` in
  `packages/schema` does this to a reference such as `docker.io/library/postgres:18`. `tag` is a regex whose first
  capture group is the version in the image's tag (`^(\d+\.\d+\.\d+)` for `2.29.3-pg18`); without it the version is
  the tag, a leading `v` stripped. Tags without a version (`latest`, `17`, `main`) say nothing about it: then
  `label` (an image label, `{ name, regex? }`) or `env` (an environment variable of the image, `{ name, regex? }`)
  says where the image keeps its version — `org.opencontainers.image.version` for Traefik, `PG_VERSION` with
  `^(\d+\.\d+)` for `postgres` (its value is a Debian package version, `18.7-1.pgdg13+1`). Read them first: they are
  what the image contains. Only images whose label or variable names the product are listed; many images set the OCI
  version label to their base OS (`24.04`). Each
  image belongs to one product (`pnpm modules:validate` checks this). Not in `catalog.json`: clients up to 0.1.x
  parse that file strictly and would reject a new field.
- `status/<id>.json` (since 1.5, every run, for the products collected in it): `computeStatus` (docs/05) with the
  default settings for each stable release, from `statusTable()` in `packages/core`.

  ```json
  { "formatVersion": "1.5", "generatedAt": "2026-12-08T02:14:07Z", "product": "n8n", "stale": false,
    "lastSuccessAt": "2026-12-08T02:14:07Z", "latest": "3.4.5", "tracks": { "2": "2.50.8", "1": "1.123.104" },
    "criticalCvss": 7,
    "versions": {
      "2.44.6": { "status": "critical", "track": "2", "latestInTrack": "2.50.8", "newerInTrack": 28,
        "otherTrackNewer": true, "eol": false, "eolDate": null, "eolSoon": false, "maxCvss": 8.7,
        "kev": false, "kevIds": [],
        "vulns": { "total": 19, "critical": 0, "high": 5, "medium": 14, "low": 0, "unknown": 0 },
        "worst": { "id": "GHSA-9p7v-45m2-wxgj", "severity": "high", "cvss": 8.7, "kev": false,
          "url": "https://github.com/n8n-io/n8n/security/advisories/GHSA-9p7v-45m2-wxgj", "fixedIn": "3.0.1" },
        "others": ["GHSA-w6f8-8qh4-h3j4", "…"] } } }
  ```

  Keys are the releases' `version` exactly as in the product file (as the vendor writes it, a leading `v` stripped):
  what `images.json` extracts from a tag, label or variable. A version that is not a key — a pre-release, a build of
  one's own, a release newer than the last collection — has no verdict; a client says so rather than guessing.
  Every field is always present (`null` / `[]` / `0` when empty). `track` is the track the version belongs to
  (`trackOf`), else the product's `defaultTrack`; `latestInTrack` its newest release; `otherTrackNewer` that a newer
  release exists outside it (a new major line). `eol` includes an `eolDate` already past at `generatedAt`; `eolSoon`
  is within 90 days. `vulns` counts the affecting advisories by severity; `worst` is the worst of them — KEV first,
  then the highest CVSS, then severity — with `fixedIn`, the release that fixes this version (`fixedIn()` in
  `packages/core`); `others` lists the next ten by id. The status uses `criticalCvss` 7.0 and counts KEV as critical;
  a client with its own threshold compares it with `maxCvss` and `kev`. Every release is kept (n8n: 580 versions,
  360 KB, ~8 KB gzipped): an old version is exactly what such a client needs to look up. A self-hosted instance serves
  the same file at `/feed/v1/status/<id>.json`, computed from its verified product file, with the feed's
  `generatedAt` (docs/07).
- `releases[].sortKey`: opaque, from `sortKey()` in `packages/core`; comparing two keys as plain byte strings gives
  the scheme's version order (equal keys = equal versions), so clients and SQL can `ORDER BY` it without parsing.
  Only comparable within one product. Changes to the encoding bump `formatVersion`.
- `items[].type`: `security | breaking | deprecated | feature | fix | other`.
- `items[].classifiedBy`: `section` (vendor heading), `keyword`, `llm`, `manual`, `advisory` (synthetic "Fixes CVE-…"
  item), `default` (nothing matched, type `other`). UI shows a subtle marker for `llm`.
- `items[].text`: ≤ 300 chars, one bullet, in English as the vendor wrote it (trimmed). No full copies of notes.
- `summary`: optional LLM one-paragraph summary of the release (Sprint 3+), `null` otherwise.
- `advisories[].affected`: OSV semantics; `fixed` exclusive upper bound, `last_affected` inclusive alternative.
- `severity`: from CVSS (`critical ≥ 9`, `high ≥ 7`, `medium ≥ 4`, `low > 0`) or vendor rating when no CVSS.
- `advisories[].source`: `ghsa | osv | nvd | debian | vendor`. `vendor` is the vendor's own data: MSRC, or a rated
  security item of the release notes whose GHSA advisory is not public yet (docs/04 "Advisories from release notes";
  `cvss.vector` and `cvss.version` are empty there, `url` is the release notes).
- Debian: `advisories[].id` may be `DSA-5xxx-1` / `DLA-…` with `affected` expressed per Debian release (`"release": "bookworm"`).

## Weekly digest `week/2026-W39.json`

```json
{ "week": "2026-W39", "from": "2026-09-21", "to": "2026-09-27",
  "entries": [ { "product": "grafana", "version": "12.1.2", "date": "…", "types": ["security","fix"], "maxSeverity": "high" } ] }
```

## Caching

`index.json`, `index.json.minisig`, `catalog.json`, `versions.json`, `health.json`, `images.json`, `status/*.json` and `versiondrift-feed.tar.gz` are
served with `Cache-Control: public, max-age=300, stale-while-revalidate=3600`, everything else with `max-age=3600, stale-while-revalidate=86400`; R2 adds strong ETags.
Clients must use conditional requests.
