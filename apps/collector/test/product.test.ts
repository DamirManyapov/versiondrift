import { createFetcher } from '@versiondrift/adapters';
import { Module, type FeedProduct } from '@versiondrift/schema';
import { describe, expect, it } from 'vitest';
import { collectProduct } from '../src/index.ts';

const module = Module.parse({
  id: 'example',
  name: 'Example',
  category: 'other',
  versionScheme: 'semver',
  sources: {
    releases: { type: 'manual', file: 'products/example.releases.yaml' },
    security: [{ type: 'ghsa', repo: 'example/example' }],
  },
  maintainers: ['@someone'],
});

function context(advisory: Record<string, unknown>) {
  return {
    fetcher: createFetcher({
      fetch: () => Promise.resolve(Response.json([advisory])),
      sleep: () => Promise.resolve(),
    }),
    log: { info() {}, warn() {} },
    now: new Date('2026-09-26T00:00:00Z'),
    kev: new Set<string>(),
    readRepoFile: () => Promise.resolve('- { version: "1.0.0", date: "2026-09-01" }\n'),
  };
}

const advisory = {
  ghsa_id: 'GHSA-aaaa-bbbb-cccc',
  cve_id: 'CVE-2026-0001',
  summary: 'Something',
  severity: 'high',
  published_at: '2026-09-01T00:00:00Z',
  html_url: 'https://github.com/example/example/security/advisories/GHSA-aaaa-bbbb-cccc',
  vulnerabilities: [{ vulnerable_version_range: '< 1.0.1', patched_versions: '1.0.1' }],
};

describe('collectProduct', () => {
  it('publishes products that match the feed schema', async () => {
    const result = await collectProduct(module, undefined, context(advisory));
    expect(result.ok).toBe(true);
  });

  it('refuses a product the clients could not parse, keeping the previous one', async () => {
    const good = await collectProduct(module, undefined, context(advisory));
    if (!good.ok) throw new Error(good.error);
    const broken = { ...advisory, cvss: { score: 12, vector_string: 'CVSS:3.1/AV:N' } };
    const result = await collectProduct(module, good.product, context(broken));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/^invalid product data at advisories\.0\.cvss\.score/);
    expect(result.product).toMatchObject({ stale: true, advisories: good.product.advisories });
  });
});

describe('a release the vendor took back', () => {
  const two = '- { version: "1.0.1", date: "2026-09-20" }\n- { version: "1.0.0", date: "2026-09-01" }\n';
  const run = (m: Module, previous: FeedProduct | undefined, file: string) =>
    collectProduct(m, previous, { ...context(advisory), readRepoFile: () => Promise.resolve(file) });

  it('keeps it published with a warning, and drops it once the module names it', async () => {
    const first = await run(module, undefined, two);
    if (!first.ok) throw new Error(first.error);
    const one = '- { version: "1.0.0", date: "2026-09-01" }\n';

    const kept = await run(module, first.product, one);
    if (!kept.ok) throw new Error(kept.error);
    expect(kept.product.releases.map((r) => r.version)).toEqual(['1.0.1', '1.0.0']);
    expect(kept.warnings.join('\n')).toMatch(/1\.0\.1 is published, but no source lists it any more/);

    const named = { ...module, withdrawn: ['1.0.1'] };
    const dropped = await run(named, first.product, one);
    if (!dropped.ok) throw new Error(dropped.error);
    expect(dropped.product.releases.map((r) => r.version)).toEqual(['1.0.0']);
    expect(dropped.warnings.join('\n')).not.toMatch(/1\.0\.1/);

    const back = await run(named, dropped.product, two);
    if (!back.ok) throw new Error(back.error);
    expect(back.product.releases.map((r) => r.version)).toEqual(['1.0.0']);
    expect(back.warnings.join('\n')).toMatch(/withdrawn: 1\.0\.1 is listed by a source again/);
  });
});

describe('notes from a page that lags behind the releases', () => {
  const lagging = Module.parse({
    id: 'lagging',
    name: 'Lagging',
    category: 'other',
    versionScheme: 'semver',
    sources: {
      releases: { type: 'manual', file: 'products/lagging.releases.yaml' },
      releasesExtra: [{ type: 'html', url: 'https://x.test/changelog', select: { item: 'h2' } }],
    },
    maintainers: ['@someone'],
  });
  const context = (page: string) => ({
    fetcher: createFetcher({
      fetch: () => Promise.resolve(new Response(page)),
      sleep: () => Promise.resolve(),
    }),
    log: { info() {}, warn() {} },
    now: new Date('2026-09-26T00:00:00Z'),
    kev: new Set<string>(),
    readRepoFile: () =>
      Promise.resolve('- { version: "1.1.0", date: "2026-09-20" }\n- { version: "1.0.0" }\n'),
  });

  it('classifies a published release without items once the page has its notes', async () => {
    const first = await collectProduct(
      lagging,
      undefined,
      context('<h2>1.0.0</h2><ul><li>Fixed a crash</li></ul>'),
    );
    if (!first.ok) throw new Error(first.error);
    expect(first.product.releases.map((r) => [r.version, r.items.length])).toEqual([
      ['1.1.0', 0],
      ['1.0.0', 1],
    ]);
    const page =
      '<h2>1.1.0</h2><ul><li>Added dark mode</li></ul><h2>1.0.0</h2><ul><li>Fixed a crash</li></ul>';
    const second = await collectProduct(lagging, first.product, context(page));
    if (!second.ok) throw new Error(second.error);
    expect(second.product.releases[0]?.items.map((i) => i.text)).toEqual(['Added dark mode']);
  });

  it("keeps a vendor's link when another site names the release, and reads notes from the published link", async () => {
    const sources = (extra: object[]) => ({
      id: 'twosites',
      name: 'Two sites',
      category: 'other',
      versionScheme: 'semver',
      sources: {
        releases: { type: 'html', url: 'https://tracker.test/history', select: { item: 'h2' } },
        ...(extra.length > 0 && { releasesExtra: extra }),
      },
      maintainers: ['@someone'],
    });
    const pages: Record<string, string> = {
      'https://tracker.test/history': '<h2 id="r2">1.1.0</h2><h2 id="r1">1.0.0</h2>',
      'https://vendor.test/notes/1.0.0': '<main><ul><li>Fixed a crash</li></ul></main>',
    };
    const fetched: string[] = [];
    const ctx = {
      fetcher: createFetcher({
        fetch: (url) => {
          fetched.push(url);
          return Promise.resolve(new Response(pages[url] ?? '', { status: url in pages ? 200 : 404 }));
        },
        sleep: () => Promise.resolve(),
      }),
      log: { info() {}, warn() {} },
      now: new Date('2026-09-26T00:00:00Z'),
      kev: new Set<string>(),
    };
    const first = await collectProduct(Module.parse(sources([])), undefined, ctx);
    if (!first.ok) throw new Error(first.error);
    // The feed links 1.0.0 to the vendor's notes (an earlier source gave that link).
    const published: FeedProduct = {
      ...first.product,
      releases: first.product.releases.map((r) =>
        r.version === '1.0.0' ? { ...r, url: 'https://vendor.test/notes/1.0.0' } : r,
      ),
    };
    const withNotes = Module.parse(
      sources([{ type: 'notes', url: '{url}', select: 'main', urlRegex: '^https://vendor\\.test/' }]),
    );
    fetched.length = 0;
    const second = await collectProduct(withNotes, published, ctx);
    if (!second.ok) throw new Error(second.error);
    expect(second.product.releases.map((r) => [r.version, r.url, r.items.map((i) => i.text)])).toEqual([
      ['1.1.0', 'https://tracker.test/history#r2', []],
      ['1.0.0', 'https://vendor.test/notes/1.0.0', ['Fixed a crash']],
    ]);
    // 1.1.0's link does not match urlRegex: no request for its notes.
    expect(fetched).toEqual(['https://tracker.test/history', 'https://vendor.test/notes/1.0.0']);
  });

  it('recomputes published releases only in a rebuild, which keeps when they were first seen', async () => {
    const first = await collectProduct(
      lagging,
      undefined,
      context('<h2>1.1.0</h2><ul><li>Added dark mode</li></ul><h2>1.0.0</h2><ul><li>Fixed a crash</li></ul>'),
    );
    if (!first.ok) throw new Error(first.error);
    // The page (or its parser) now gives 1.0.0 more notes than were published.
    const fuller =
      '<h2>1.1.0</h2><ul><li>Added dark mode</li></ul><h2>1.0.0</h2><ul><li>Fixed a crash</li><li>Fixed a leak</li></ul>';
    const later = { ...context(fuller), now: new Date('2026-10-01T00:00:00Z') };
    const plain = await collectProduct(lagging, first.product, later);
    if (!plain.ok) throw new Error(plain.error);
    expect(plain.product.releases[1]?.items.map((i) => i.text)).toEqual(['Fixed a crash']);

    const rebuilt = await collectProduct(lagging, first.product, { ...later, rebuild: true });
    if (!rebuilt.ok) throw new Error(rebuilt.error);
    expect(rebuilt.product.releases[1]?.items.map((i) => i.text)).toEqual(['Fixed a crash', 'Fixed a leak']);
    expect(rebuilt.product.releases.map((r) => r.firstSeenAt)).toEqual(
      first.product.releases.map((r) => r.firstSeenAt),
    );
    expect(rebuilt.newReleases).toEqual([]);
    expect(rebuilt.warnings).toContain(
      'rebuilt: every release refetched and recomputed, first-seen times kept',
    );
  });
});

describe('update channels', () => {
  const channelled = Module.parse({
    id: 'channelled',
    name: 'Channelled',
    category: 'network',
    versionScheme: 'loose',
    defaultTrack: 'stable',
    tracks: [
      { id: 'long-term', current: { url: 'https://upd.test/NEWEST.long-term' } },
      { id: 'stable', match: '^7\\.' },
    ],
    sources: {
      releases: [
        { type: 'manual', file: 'products/channelled.releases.yaml' },
        { type: 'pointer', url: 'https://upd.test/NEWEST.long-term', epoch: true },
      ],
      releasesExtra: [{ type: 'notes', url: 'https://upd.test/{version}/CHANGELOG' }],
    },
    maintainers: ['@someone'],
  });

  function server(longTerm: string | null) {
    const asked: string[] = [];
    const fetch = (url: string | URL) => {
      const u = String(url);
      asked.push(u);
      if (u === 'https://upd.test/NEWEST.long-term')
        return Promise.resolve(
          longTerm ? new Response(`${longTerm} 1789561155`) : new Response('down', { status: 503 }),
        );
      const notes = /\/([^/]+)\/CHANGELOG$/.exec(u)?.[1];
      if (notes)
        return Promise.resolve(
          new Response(`What's new in ${notes} (2026-09-16):\n\n*) ssh - fixed a crash;\n`),
        );
      return Promise.resolve(new Response('missing', { status: 404 }));
    };
    return {
      asked,
      ctx: {
        fetcher: createFetcher({ fetch, sleep: () => Promise.resolve() }),
        log: { info() {}, warn() {} },
        now: new Date('2026-09-26T00:00:00Z'),
        kev: new Set<string>(),
        readRepoFile: () =>
          Promise.resolve('- { version: "7.24.4", date: "2026-09-16" }\n- { version: "7.22.3" }\n'),
      },
    };
  }

  it('resolves a pointer track to its branch, merges sources and fetches notes for new releases', async () => {
    const { ctx } = server('7.23.7');
    const result = await collectProduct(channelled, undefined, ctx);
    if (!result.ok) throw new Error(result.error);
    const { product } = result;
    expect(product.tracks[0]).toEqual({ id: 'long-term', match: '^7\\.23(\\.|$)', current: '7.23.7' });
    expect(product.releases.map((r) => [r.version, r.track])).toEqual([
      ['7.24.4', 'stable'],
      ['7.23.7', 'long-term'],
      ['7.22.3', 'stable'],
    ]);
    // The pointer's Unix time dates the release it names.
    expect(product.releases.find((r) => r.version === '7.23.7')?.date).toBe('2026-09-16T12:19:15Z');
    expect(product.releases.every((r) => r.items[0]?.text === 'ssh - fixed a crash')).toBe(true);
  });

  it('keeps the previous branch when the channel file is unreachable, and fetches no notes it has', async () => {
    const first = await collectProduct(channelled, undefined, server('7.23.7').ctx);
    if (!first.ok) throw new Error(first.error);
    const again = server(null);
    const result = await collectProduct(channelled, first.product, again.ctx);
    if (!result.ok) throw new Error(result.error);
    expect(result.product.tracks[0]).toMatchObject({ match: '^7\\.23(\\.|$)', current: '7.23.7' });
    expect(result.warnings.some((w) => w.includes('kept the previous branch'))).toBe(true);
    expect(again.asked.filter((u) => u.endsWith('/CHANGELOG'))).toEqual([]);
  });

  it('fetches at most perRun notes a run and fills in the rest in later runs, newest first', async () => {
    const capped = Module.parse({
      ...channelled,
      sources: {
        ...channelled.sources,
        releasesExtra: [{ type: 'notes', url: 'https://upd.test/{version}/CHANGELOG', perRun: 1 }],
      },
    });
    const withNotes = (p: FeedProduct) => p.releases.filter((r) => r.items.length > 0).map((r) => r.version);
    let previous: FeedProduct | undefined;
    const runs: string[][] = [];
    for (let i = 0; i < 3; i++) {
      const result = await collectProduct(capped, previous, server('7.23.7').ctx);
      if (!result.ok) throw new Error(result.error);
      previous = result.product;
      runs.push(withNotes(result.product));
      if (i === 0)
        expect(result.warnings).toContain(
          'notes: 3 releases need notes, 1 fetched; the rest follow in later runs',
        );
    }
    expect(runs).toEqual([['7.23.7'], ['7.24.4', '7.23.7'], ['7.24.4', '7.23.7', '7.22.3']]);
    const done = server('7.23.7');
    await collectProduct(capped, previous, done.ctx);
    expect(done.asked.filter((u) => u.endsWith('/CHANGELOG'))).toEqual([]);

    // A module change reclassifies what it can fetch this run and keeps the other releases' items meanwhile.
    const changed = Module.parse({ ...capped, name: 'Channelled 2' });
    const result = await collectProduct(changed, previous, server('7.23.7').ctx);
    if (!result.ok) throw new Error(result.error);
    expect(withNotes(result.product)).toEqual(['7.24.4', '7.23.7', '7.22.3']);
  });
});
