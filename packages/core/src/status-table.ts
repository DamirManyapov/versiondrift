// v1/status/<id>.json (docs/03): computeStatus for every stable release of a product, so clients that only know a
// version (a Zabbix template, a script) look the verdict up instead of reimplementing the status engine.
import {
  FEED_FORMAT_VERSION,
  type Advisory,
  type FeedProduct,
  type StatusTable,
  type VersionVerdict,
} from '@versiondrift/schema';
import { computeStatus, DEFAULT_SETTINGS, fixedIn, specOf, type StatusSettings } from './status.ts';
import { inTrack } from './tracks.ts';

const MAX_OTHERS = 10;
const SEVERITY_RANK: Record<Advisory['severity'], number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  unknown: 4,
};

/** KEV first, then the highest CVSS, then the vendor's severity. */
const worstFirst = (a: Advisory, b: Advisory) =>
  Number(b.kev) - Number(a.kev) ||
  (b.cvss?.score ?? -1) - (a.cvss?.score ?? -1) ||
  SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];

export function statusTable(
  product: FeedProduct,
  now: Date = new Date(),
  settings: StatusSettings = DEFAULT_SETTINGS,
): StatusTable {
  const spec = specOf(product);
  const stable = product.releases.filter((r) => !r.prerelease);
  const tracks: Record<string, string> = {};
  for (const track of product.tracks) {
    const newest = product.releases.find((r) => inTrack(product, track.id, r));
    if (newest) tracks[track.id] = newest.version;
  }
  const versions: Record<string, VersionVerdict> = {};
  for (const release of stable) {
    const s = computeStatus(product, { productId: product.id, version: release.version }, settings, now);
    const affecting = [...s.affecting].sort(worstFirst);
    const worst = affecting[0];
    const vulns = { total: affecting.length, critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };
    for (const a of affecting) vulns[a.severity]++;
    const kevIds = affecting.filter((a) => a.kev).map((a) => a.id);
    versions[release.version] = {
      status: s.status,
      track: s.track,
      latestInTrack: s.latest,
      newerInTrack: s.newer.length,
      otherTrackNewer: s.flags.includes('otherTrackNewer'),
      eol:
        s.branch !== undefined &&
        (s.branch.eol ||
          (s.branch.eolDate !== null && Date.parse(`${s.branch.eolDate}T00:00:00Z`) <= now.getTime())),
      eolDate: s.branch?.eolDate ?? null,
      eolSoon: s.flags.includes('eolSoon'),
      maxCvss: s.maxCvss ?? null,
      kev: kevIds.length > 0,
      kevIds,
      vulns,
      worst: worst
        ? {
            id: worst.id,
            severity: worst.severity,
            cvss: worst.cvss?.score ?? null,
            kev: worst.kev,
            url: worst.url,
            fixedIn: fixedIn(spec, release.version, worst.affected) ?? null,
          }
        : null,
      others: affecting.slice(1, 1 + MAX_OTHERS).map((a) => a.id),
    };
  }
  return {
    formatVersion: FEED_FORMAT_VERSION,
    generatedAt: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    product: product.id,
    stale: product.stale,
    lastSuccessAt: product.lastSuccessAt,
    latest: stable[0]?.version ?? null,
    tracks,
    criticalCvss: settings.criticalCvss,
    versions,
  };
}
