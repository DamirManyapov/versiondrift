// "Newest version" files of update servers, and per-version notes files (MikroTik: upgrade.mikrotik.com/routeros/
// NEWESTa7.stable → "7.24.4 1789558341"; …/7.24.4/CHANGELOG → the notes).
import type { ReleaseSource } from '@versiondrift/schema';
import * as cheerio from 'cheerio';
import { HttpError } from '../http/fetcher.ts';
import { SourceError, type AdapterContext, type RawRelease } from '../types.ts';
import { extractVersion, parseDate, type SourceType } from './common.ts';

type PointerSource = SourceType<ReleaseSource, 'pointer'>;
type NotesSource = SourceType<ReleaseSource, 'notes'>;

/** The version a pointer URL names, or throws. Also used for pointer tracks. */
export async function readPointer(
  url: string,
  versionRegex: string | undefined,
  ctx: Pick<AdapterContext, 'fetcher'>,
): Promise<{ version: string; text: string }> {
  const text = (await ctx.fetcher.text(url)).body.trim();
  const version = extractVersion(text, versionRegex);
  if (!version) throw new SourceError(`no version in ${url}: "${text.slice(0, 80)}"`);
  return { version, text };
}

export async function pointerReleases(source: PointerSource, ctx: AdapterContext): Promise<RawRelease[]> {
  const { version, text } = await readPointer(source.url, source.versionRegex, ctx);
  const seconds = source.epoch
    ? /\b(\d{9,11})\b/.exec(text.slice(text.indexOf(version) + version.length))?.[1]
    : undefined;
  const date = seconds ? new Date(Number(seconds) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z') : undefined;
  return [{ version, ...(date && { date }) }];
}

/**
 * Notes for one version from the source's URL template; undefined when the server has none (404). The first line's
 * date ("What's new in 7.24 (2026-Aug-14 11:33):") comes along when it is there.
 */
export async function fetchNotes(
  source: NotesSource,
  version: string,
  ctx: Pick<AdapterContext, 'fetcher'>,
  releaseUrl?: string,
): Promise<{ notes: NonNullable<RawRelease['notes']>; date?: string } | undefined> {
  if (source.url === '{url}' && !releaseUrl) return undefined;
  const url = source.url === '{url}' ? releaseUrl! : notesUrl(source.url, version);
  let body: string;
  try {
    body = (await ctx.fetcher.text(url)).body;
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return undefined;
    throw error;
  }
  if (!body.trim()) return undefined;
  if (source.dialect === 'debian-announcement') {
    const markdown = debianAnnouncement(body);
    return markdown ? { notes: { format: 'markdown', body: markdown } } : undefined;
  }
  if (source.dialect === 'microsoft-kb') {
    const markdown = microsoftKb(body);
    return markdown ? { notes: { format: 'markdown', body: markdown } } : undefined;
  }
  if (source.dialect === 'broadcom-techdocs') {
    const markdown = broadcomTechdocs(body);
    return markdown ? { notes: { format: 'markdown', body: markdown } } : undefined;
  }
  if (source.select !== undefined) {
    const $ = cheerio.load(body);
    const parts = $(source.select);
    if (parts.length === 0) return undefined;
    // Self-links that docs generators put next to headings and items: "§" (PostgreSQL), "¶" (Sphinx), "#".
    parts
      .find('a')
      .filter((_, a) => /^[§¶#]$/.test($(a).text().trim()))
      .remove();
    const opening = parts.first().text().replace(/\s+/g, ' ').slice(0, 500);
    const date = parseDate(opening);
    const html = parts
      .toArray()
      .map((el) => $.html(el))
      .join('\n');
    return { notes: { format: 'html', body: html }, ...(date && { date }) };
  }
  const firstLine = body.trimStart().split('\n', 1)[0] ?? '';
  const date = parseDate(firstLine) ?? parseDate(firstLine, 'YYYY-MMM-DD');
  return { notes: { format: source.format ?? 'text', body }, ...(date && { date }) };
}

/**
 * A notes URL template filled in: {version}, and its first four numbers {major}, {minor}, {patch}, {build}
 * ("8.4.6-6.1" → 8, 4, 6, 6).
 */
export function notesUrl(template: string, version: string): string {
  const [major = '0', minor = '0', patch = '0', build = '0'] = version.match(/\d+/g) ?? [];
  return template
    .replaceAll('{version}', encodeURIComponent(version))
    .replaceAll('{major}', major)
    .replaceAll('{minor}', minor)
    .replaceAll('{patch}', patch)
    .replaceAll('{build}', build);
}

/**
 * A Windows update's KB article as notes: the bullets under "Improvements" or "Summary" (the heading differs by
 * product and age) without the known issues, the "applies to" product lists and the links to earlier KBs; the
 * link to that month's security updates becomes a first, security line.
 */
export function microsoftKb(html: string): string {
  const $ = cheerio.load(html);
  const heading = $('h2')
    .filter((_, el) => /^(improvements( and fixes)?|summary|highlights)$/i.test($(el).text().trim()))
    .first();
  if (heading.length === 0) return '';
  const $s = cheerio.load(
    heading
      .nextUntil('h2')
      .toArray()
      .map((el) => $.html(el))
      .join('\n'),
  );
  $s('h3, h4')
    .filter((_, el) => /known issues/i.test($s(el).text()))
    .each((_, el) => {
      $s(el).nextUntil('h2, h3').remove();
      $s(el).remove();
    });
  const bullets = new Set<string>();
  $s('li').each((_, el) => {
    const own = $s(el).clone();
    own.find('ul, ol').remove();
    const text = own.text().replace(/\s+/g, ' ').trim();
    const earlierKb = /^\w+ \d{1,2}, \d{4}\s*[—–-]\s*KB\d+/.test(text);
    const label = text.split(' ').length < 5 && !text.includes('.'); // "Windows Server 2019", "[Sysmon]"
    if (text && !earlierKb && !label) bullets.add(text);
  });
  const month = $('a')
    .filter((_, el) => /^\w+ \d{4} Security Updates$/i.test($(el).text().trim()))
    .first()
    .text()
    .trim();
  const lines = [...(month ? [`Security update: includes the ${month}`] : []), ...bullets];
  return lines.map((line) => `- ${line}`).join('\n');
}

/**
 * A VMware release notes page on Broadcom TechDocs (vSphere 7.0 and 8.0) as notes. The page is a flat run of
 * `section` elements: a top heading ("What's New", "Resolved Issues", "Known Issues") or a sub-heading in a section
 * of its own, then one section per paragraph. What's New gives its list items and paragraphs (a bold lead-in joins
 * the paragraph after it); Resolved Issues gives each issue's bold title and the CVEs of the patch tables. Known
 * issues, build details and download tables are left out.
 */
export function broadcomTechdocs(html: string): string {
  const $ = cheerio.load(html);
  const text = (el: Parameters<typeof $>[0]) => $(el).text().replace(/\s+/g, ' ').trim();
  // Sets: a page that covers a full and a security-only image repeats their common fixes.
  const news = new Set<string>();
  const fixes = new Set<string>();
  const cves = new Set<string>();
  let part: 'new' | 'resolved' | undefined;
  let lead: string | undefined;
  $('section.section').each((_, section) => {
    const top = $(section).children().find('h2.title:not([data-outputclass])').first();
    const heading = top.length > 0 ? top : $(section).find('> h2.title:not([data-outputclass])').first();
    if (heading.length > 0) {
      const title = text(heading);
      part = /^what.s new/i.test(title) ? 'new' : /^resolved issues/i.test(title) ? 'resolved' : undefined;
      lead = undefined;
    }
    if (part === 'new') {
      $(section)
        .find('li')
        .each((__, li) => {
          if ($(li).find('li').length === 0) news.add(text(li));
        });
      $(section)
        .find('div.p')
        .each((__, p) => {
          if ($(p).closest('li, table').length > 0 || $(p).find('div.p').length > 0) return;
          const line = text(p);
          // Pointers to other pages are not changes.
          if (!line || /^(This release delivers fixes as described|For more information,? see)\b/i.test(line))
            return;
          const bold = text($(p).find('b').first());
          if (bold && bold === line) {
            lead = line;
            return;
          }
          news.add(lead ? `${lead.replace(/:$/, '')}: ${line}` : line);
          lead = undefined;
        });
    } else if (part === 'resolved') {
      $(section)
        .find('tr')
        .each((__, tr) => {
          const cells = $(tr).find('td');
          if (/^CVE numbers$/i.test(text(cells.first())))
            for (const id of text(cells.last()).match(/CVE-\d{4}-\d{4,}/g) ?? []) cves.add(id);
        });
      $(section)
        .find('div.p')
        .each((__, p) => {
          if ($(p).closest('table').length > 0 || $(p).find('div.p').length > 0) return;
          const line = text(p);
          const bold = text($(p).find('b').first());
          // An issue's title is a paragraph that is bold from start to end; its description follows.
          if (line.length >= 25 && bold === line && !line.endsWith(':')) fixes.add(line);
        });
    }
  });
  const parts: string[] = [];
  if (news.size > 0) parts.push("### What's New", ...[...news].map((line) => `- ${line}`));
  if (cves.size > 0) parts.push('', '### Security updates', `- Resolves ${[...cves].join(', ')}`);
  if (fixes.size > 0) parts.push('', '### Bug fixes', ...[...fixes].map((line) => `- ${line}`));
  return parts.join('\n').trim();
}

/**
 * A Debian point release announcement as notes: the "Miscellaneous Bugfixes" table (package → reason) and the
 * "Security Updates" table (advisory → package), security first so it survives the 40-item cap.
 */
export function debianAnnouncement(html: string): string {
  const $ = cheerio.load(html);
  const section = (heading: RegExp) => {
    const h2 = $('h2')
      .filter((_, el) => heading.test($(el).text()))
      .first();
    return h2
      .nextUntil('h2')
      .find('tr')
      .toArray()
      .map((tr) =>
        $(tr)
          .find('td')
          .toArray()
          .map((td) => $(td).text().replace(/\s+/g, ' ').trim()),
      );
  };
  const fixes = section(/Miscellaneous Bugfixes/i).filter(
    (cells) => cells.length >= 2 && cells[0] && cells[1],
  );
  const byAdvisory = new Map<string, string[]>();
  for (const [advisory, pkg] of section(/Security Updates/i)) {
    if (!advisory || !pkg) continue;
    byAdvisory.set(advisory, [...(byAdvisory.get(advisory) ?? []), pkg]);
  }
  const parts: string[] = [];
  if (byAdvisory.size > 0) {
    // One item for all advisories: dozens of "DSA-1234: package" lines would crowd out the bug fixes.
    const list = [...byAdvisory].map(
      ([id, pkgs]) => `${id} ${pkgs[0]}${pkgs.length > 1 ? ` +${pkgs.length - 1}` : ''}`,
    );
    const text = `${byAdvisory.size} security advisories included: ${list.join(', ')}`;
    parts.push(
      '### Security updates',
      `- ${text.length > 290 ? `${text.slice(0, 288).replace(/,[^,]*$/, '')}, …` : text}`,
    );
  }
  if (fixes.length > 0)
    parts.push('', '### Bug fixes', ...fixes.map(([pkg, reason]) => `- ${pkg}: ${reason}`));
  return parts.join('\n').trim();
}
