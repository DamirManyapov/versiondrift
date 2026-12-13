// Changelog pages without a feed. `select.item` matches one element per release; `title`, `body` and `date`
// are looked up inside it (or are the item itself); a table row's title is its cells joined by " | ". A heading item without `body` owns the following siblings
// up to the next item — the usual "<h2>1.2.3</h2><ul>…</ul>" layout; so does an element that only wraps a heading
// (docs generators emit "<div class="heading-wrapper"><h2>…</h2></div>"). `select.section` says the same of any item:
// `title`, `date` and `body` are then looked up in those siblings too, and the title is the first match that holds
// a version (a patch tracker: "<p><a name="2026-11-19">…</a></p><p>Imageprofile <a>ESXi-8.0U3m-25926933-…").
import type { ReleaseSource } from '@versiondrift/schema';
import * as cheerio from 'cheerio';
import { SourceError, type AdapterContext, type RawRelease } from '../types.ts';
import { extractVersion, parseDate, toIso, type SourceType } from './common.ts';

type HtmlSource = SourceType<ReleaseSource, 'html'>;

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
const HEADINGS = 'h1, h2, h3, h4, h5, h6';

export function parseHtmlReleases(html: string, source: HtmlSource): RawRelease[] {
  const $ = cheerio.load(html);
  const items = $(source.select.item);
  if (items.length === 0) {
    throw new SourceError(
      `selector "${source.select.item}" matched nothing on ${source.url}: the page layout may have changed`,
    );
  }
  const out: RawRelease[] = [];
  items.each((_, node) => {
    const item = $(node);
    const section = source.select.section ? item.nextUntil(source.select.item) : undefined;
    const pickAll = (selector: string | undefined) => {
      if (selector === undefined) return [];
      if (item.is(selector)) return [item];
      const found = item.find(selector);
      const beyond = section ? section.filter(selector).add(section.find(selector)) : found.slice(0, 0);
      return [...found.toArray(), ...beyond.toArray()].map((el) => $(el));
    };
    const pick = (selector: string | undefined) => pickAll(selector)[0];
    // A table row reads as its cells joined by " | ", so a regex can tell the columns apart.
    const titleOf = (el: typeof item) => {
      const cells = el.children('td, th');
      return cells.length > 0
        ? cells
            .toArray()
            .map((cell) => clean($(cell).text()))
            .join(' | ')
        : clean(el.text());
    };
    const versionOf = (el: typeof item) =>
      extractVersion(titleOf(el), source.versionRegex, source.versionFormat);
    // In a section several elements may match `title` (a full and a security-only image): the one with a version.
    const titles = pickAll(source.select.title);
    const titleEl = (section ? titles.find((el) => versionOf(el)) : titles[0]) ?? item;
    const title = titleOf(titleEl);
    const version = versionOf(titleEl);
    if (!version) return;

    let body: string;
    if (source.select.body !== undefined) {
      body = (section ? pickAll(source.select.body) : item.find(source.select.body).toArray())
        .map((el) => $.html(el))
        .join('\n');
    } else if (section) {
      body = section
        .toArray()
        .map((el) => $.html(el))
        .join('\n');
    } else if (item.is(HEADINGS) || (item.children().length === 1 && item.children().first().is(HEADINGS))) {
      body = item
        .nextUntil(source.select.item)
        .toArray()
        .map((el) => $.html(el))
        .join('\n');
    } else {
      body = item.html() ?? '';
    }

    // Script links ("javascript:update(…)") lead nowhere.
    const link = titleEl.is('a') ? titleEl.attr('href') : titleEl.find('a[href]').first().attr('href');
    const href = link && !/^(javascript|mailto|data):/i.test(link.trim()) ? link : undefined;

    // Without a date selector: the title first, then the start of the body ("Released 05. August 2026"), then the
    // link's address when it carries one (Debian news: "./20260912", with dateFormat YYYYMMDD).
    const dateEl = pick(source.select.date);
    const date = dateEl
      ? (parseDate(dateEl.text(), source.dateFormat) ??
        toIso(dateEl.attr('datetime') ?? clean(dateEl.text())))
      : (parseDate(title, source.dateFormat) ??
        parseDate(clean(cheerio.load(body).text()).slice(0, 300), source.dateFormat) ??
        (href && source.dateFormat ? parseDate(href, source.dateFormat) : undefined));

    // An anchor's `name` is the older spelling of an id.
    const id =
      item.attr('id') ??
      titleEl.attr('id') ??
      item.find('[id]').first().attr('id') ??
      item.find('a[name]').first().attr('name');
    const url = href ? new URL(href, source.url).toString() : id ? `${source.url}#${id}` : source.url;

    out.push({
      version,
      title,
      url,
      ...(date && { date }),
      ...(body.trim() && { notes: { format: 'html', body } }),
    });
  });
  return out;
}

const ACCEPT = { headers: { accept: 'text/html,application/xhtml+xml' } };
const FOLLOW_PER_RUN = 20;

/** The release pages an index links to (`follow`), in page order, each once. */
export function followLinks(html: string, source: HtmlSource): { url: string; title: string }[] {
  const $ = cheerio.load(html);
  const items = $(source.select.item);
  if (items.length === 0) {
    throw new SourceError(
      `selector "${source.select.item}" matched nothing on ${source.url}: the page layout may have changed`,
    );
  }
  const seen = new Map<string, string>();
  items.each((_, node) => {
    const item = $(node);
    const href = item.is('a') ? item.attr('href') : item.find('a[href]').first().attr('href');
    if (!href || /^(javascript|mailto|data):/i.test(href.trim())) return;
    const url = new URL(href, source.url);
    url.hash = '';
    if (!seen.has(url.toString())) seen.set(url.toString(), clean(item.text()));
  });
  return [...seen].map(([url, title]) => ({ url, title }));
}

/** Version and date of the one release a followed page describes; undefined when no title holds a version. */
export function parseFollowedPage(
  html: string,
  source: HtmlSource,
): { version: string; date?: string } | undefined {
  if (!source.follow) return undefined;
  const $ = cheerio.load(html);
  const texts = (selector: string) =>
    $(selector)
      .toArray()
      .map((el) => clean($(el).text()));
  let version: string | undefined;
  for (const text of texts(source.follow.title)) {
    version = extractVersion(text, source.versionRegex, source.versionFormat);
    if (version) break;
  }
  if (!version) return undefined;
  let date: string | undefined;
  for (const text of source.follow.date ? texts(source.follow.date) : []) {
    date = parseDate(text, source.dateFormat);
    if (date) break;
  }
  return { version, ...(date && { date }) };
}

export async function htmlReleases(source: HtmlSource, ctx: AdapterContext): Promise<RawRelease[]> {
  const { body } = await ctx.fetcher.text(source.url, ACCEPT);
  if (!source.follow) return parseHtmlReleases(body, source);

  // An index of release pages: only pages the previous feed does not link yet are read, a few per run.
  const fresh = followLinks(body, source).filter((link) => !ctx.knownUrls?.has(link.url));
  const limit = source.follow.perRun ?? FOLLOW_PER_RUN;
  if (fresh.length > limit)
    ctx.log.warn(
      `${source.url}: ${fresh.length} release pages to read, ${limit} this run; the rest follow in later runs`,
    );
  const out: RawRelease[] = [];
  for (const link of fresh.slice(0, limit)) {
    const page = await ctx.fetcher.text(link.url, ACCEPT);
    const found = parseFollowedPage(page.body, source);
    if (!found) {
      ctx.log.warn(`${link.url}: no version in "${source.follow.title}"`);
      continue;
    }
    out.push({ ...found, title: link.title, url: link.url });
  }
  return out;
}
