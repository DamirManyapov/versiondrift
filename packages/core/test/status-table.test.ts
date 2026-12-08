import { StatusTable, type Advisory, type FeedProduct, type Release } from '@versiondrift/schema';
import { describe, expect, it } from 'vitest';
import { parse, statusTable } from '../src/index.ts';

const NOW = new Date('2026-09-26T00:00:00Z');

const release = (version: string, prerelease = false): Release => ({
  version,
  sortKey: parse('semver', version)!.sortKey,
  track: version.startsWith('2.') ? '2' : '1',
  date: '2026-09-01T00:00:00Z',
  firstSeenAt: '2026-09-01T00:00:00Z',
  url: null,
  prerelease,
  items: [],
  summary: null,
});

const advisory = (id: string, extra: Partial<Advisory>): Advisory => ({
  id,
  aliases: [],
  title: id,
  cvss: null,
  severity: 'medium',
  kev: false,
  published: '2026-09-15T00:00:00Z',
  affected: [],
  source: 'ghsa',
  url: `https://example.test/${id}`,
  ...extra,
});

const product: FeedProduct = {
  formatVersion: '1.5',
  id: 'example',
  name: 'Example',
  versionScheme: 'semver',
  tracks: [
    { id: '2', match: '^2\\.' },
    { id: '1', match: '^1\\.' },
  ],
  defaultTrack: 'latest',
  sources: [],
  branches: [
    {
      id: '1',
      codename: null,
      releaseDate: null,
      eol: false,
      eolDate: '2026-09-01',
      lts: false,
      latest: '1.9.1',
    },
  ],
  releases: [
    release('2.1.0-rc.1', true),
    release('2.0.1'),
    release('2.0.0'),
    release('1.9.1'),
    release('1.9.0'),
  ],
  advisories: [
    advisory('GHSA-high', {
      cvss: { score: 8.7, vector: 'CVSS:3.1/…', version: '3.1' },
      severity: 'high',
      affected: [{ fixed: '2.0.1' }, { fixed: '1.9.1' }],
    }),
    advisory('CVE-kev', {
      severity: 'medium',
      kev: true,
      affected: [{ introduced: '1.0.0', fixed: '1.9.1' }],
    }),
    advisory('GHSA-low', { severity: 'low', affected: [{ introduced: '2.0.0', fixed: '2.0.1' }] }),
  ],
  collectedAt: '2026-09-25T02:00:00Z',
  lastSuccessAt: '2026-09-25T02:00:00Z',
  stale: false,
};

describe('statusTable', () => {
  const table = statusTable(product, NOW);

  it('gives every stable release its verdict, keyed by version, and matches the feed schema', () => {
    expect(StatusTable.parse(table)).toEqual(table);
    expect(Object.keys(table.versions)).toEqual(['2.0.1', '2.0.0', '1.9.1', '1.9.0']);
    expect(table).toMatchObject({
      generatedAt: '2026-09-26T00:00:00Z',
      product: 'example',
      stale: false,
      latest: '2.0.1',
      tracks: { '2': '2.0.1', '1': '1.9.1' },
      criticalCvss: 7,
    });
  });

  it('on the latest release: ok', () => {
    expect(table.versions['2.0.1']).toMatchObject({
      status: 'ok',
      track: '2',
      latestInTrack: '2.0.1',
      newerInTrack: 0,
      otherTrackNewer: false,
      vulns: { total: 0 },
      worst: null,
    });
  });

  it('counts the advisories by severity and names the worst one with the fix for this version', () => {
    expect(table.versions['2.0.0']).toMatchObject({
      status: 'critical',
      newerInTrack: 1,
      maxCvss: 8.7,
      kev: false,
      vulns: { total: 2, critical: 0, high: 1, medium: 0, low: 1, unknown: 0 },
      worst: { id: 'GHSA-high', severity: 'high', cvss: 8.7, kev: false, fixedIn: '2.0.1' },
      others: ['GHSA-low'],
    });
  });

  it('puts a KEV advisory first, flags the new major line and the branch end of life', () => {
    expect(table.versions['1.9.0']).toMatchObject({
      status: 'critical',
      track: '1',
      latestInTrack: '1.9.1',
      otherTrackNewer: true,
      eol: true,
      eolDate: '2026-09-01',
      kev: true,
      kevIds: ['CVE-kev'],
      worst: { id: 'CVE-kev', kev: true, cvss: null, fixedIn: '1.9.1' },
      others: ['GHSA-high'],
    });
    expect(table.versions['1.9.1']).toMatchObject({ status: 'eol', vulns: { total: 0 } });
  });
});
