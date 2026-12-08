// PostgreSQL's own security page (www.postgresql.org/support/security/): every CVE with the major versions it
// affects, the minor release that fixes each, the component and the CVSS 3.1 score — on the day of the release,
// while NVD takes weeks to add version ranges (a month after 17.12, NVD had ranges for 9 of its 47 CVEs) and now and
// then names majors the bug is not in. The index lists the supported majors; each major's page lists the CVEs that
// affect it, every affected major in a row (unsupported ones included). The page gives no dates: the collector dates
// such advisories by the release that fixes them (datedByFix), the day PostgreSQL publishes them.
import { load } from 'cheerio';
import type { SecuritySource } from '@versiondrift/schema';
import type { AdapterContext } from '../types.ts';
import type { SourceType } from '../sources/common.ts';
import { severityFromScore, type AffectedRange, type RawAdvisory } from './types.ts';

type PostgresqlSource = SourceType<SecuritySource, 'postgresql'>;

const SITE = 'https://www.postgresql.org';
const INDEX = `${SITE}/support/security/`;
const MAJOR_LINK = /^\/support\/security\/(\d+(?:\.\d+)?)\/$/;

/** The supported majors: the index's version links, less those of its "Unsupported versions" paragraph. */
export function supportedMajors(html: string): string[] {
  const $ = load(html);
  const linked = (scope: ReturnType<typeof $>) =>
    scope
      .find('a[href]')
      .toArray()
      .map((a) => MAJOR_LINK.exec($(a).attr('href') ?? '')?.[1])
      .filter((m): m is string => m !== undefined);
  const unsupported = new Set(
    linked(
      $('h3')
        .filter((_, h) => /unsupported versions/i.test($(h).text()))
        .nextAll('p')
        .first(),
    ),
  );
  return [...new Set(linked($('body')))].filter((m) => !unsupported.has(m));
}

/** The CVE rows of a security page. A major without a fix in the row gets no range (it has never happened). */
export function parseSecurityPage(html: string): RawAdvisory[] {
  const $ = load(html);
  const rows: RawAdvisory[] = [];
  for (const tr of $('table tbody tr').toArray()) {
    const cells = $(tr).children('td').toArray();
    if (cells.length !== 5) continue;
    const [ref, affectedCell, fixedCell, componentCell, descriptionCell] = cells.map((c) => $(c));
    const id = /CVE-\d{4}-\d{4,}/.exec(ref!.text())?.[0];
    if (!id) continue;
    const list = (cell: typeof ref) =>
      cell!
        .text()
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    const fixes = list(fixedCell);
    const affected: AffectedRange[] = [];
    for (const major of list(affectedCell)) {
      const fixed = fixes.find((f) => f.startsWith(`${major}.`));
      if (fixed) affected.push({ introduced: `${major}.0`, fixed });
    }
    const score = Number.parseFloat(componentCell!.find('a').first().text());
    const vector = componentCell!.find('.cvssvector').first().text().trim();
    const component = componentCell!.contents().first().text().trim();
    const description = descriptionCell!.clone();
    description.find('a').remove();
    const title = description.text().replace(/\s+/g, ' ').trim();
    rows.push({
      id,
      aliases: [],
      title: component && component !== 'core server' ? `${title} (${component})` : title,
      cvss: Number.isFinite(score)
        ? { score, vector: vector ? `CVSS:3.1/${vector}` : '', version: '3.1' }
        : null,
      severity: severityFromScore(Number.isFinite(score) ? score : null),
      kev: false,
      published: null,
      affected,
      source: 'vendor',
      url: `${SITE}/support/security/${id}/`,
    });
  }
  return rows;
}

export async function postgresqlAdvisories(
  _source: PostgresqlSource,
  ctx: AdapterContext,
): Promise<RawAdvisory[]> {
  const majors = supportedMajors((await ctx.fetcher.text(INDEX)).body);
  if (majors.length === 0) throw new Error(`${INDEX}: no supported versions found (the page changed?)`);
  const byId = new Map<string, RawAdvisory>();
  for (const major of majors) {
    for (const row of parseSecurityPage((await ctx.fetcher.text(`${INDEX}${major}/`)).body)) {
      const known = byId.get(row.id);
      if (!known) {
        byId.set(row.id, row);
        continue;
      }
      // The same row on each affected major's page; keep every range any of them gives.
      for (const range of row.affected)
        if (!known.affected.some((r) => r.introduced === range.introduced)) known.affected.push(range);
    }
  }
  if (byId.size === 0) throw new Error(`${INDEX}: no CVE rows found (the page changed?)`);
  return [...byId.values()];
}
