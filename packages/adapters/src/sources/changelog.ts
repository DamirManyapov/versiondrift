// Changelog files in a vendor's own layout. zabbix (ChangeLog on each release branch):
//
//   Changes for 7.4.15
//
//   7.4.15rc1 was released as 7.4.15 without any changes
//   --------------------------------------------------------------------------------
//   Changes for 7.4.15rc1
//
//   New features:
//   ...G...... [ZBXNEXT-10451] added Zabbix agent 2 pprof profiler (opucka)
//   Bug fixes:
//   ..F....... [ZBX-27793] fixed incorrect screen reader announcements (aluchko)
import type { ReleaseSource } from '@versiondrift/schema';
import { SourceError, type AdapterContext, type RawRelease } from '../types.ts';
import type { SourceType } from './common.ts';

type ChangelogSource = SourceType<ReleaseSource, 'changelog'>;

const BLOCK_SEPARATOR = /^-{20,}\s*$/m;
const HEADING = /^Changes for (\S+)\s*$/m;
const SAME_AS = /^\S+ was released as \S+ without any changes/;
const PRE_RELEASE = /^(\d+(?:\.\d+)+)[a-z]+\d*$/; // 8.0.0alpha1, 8.0.0beta2, 7.4.11rc2 → 8.0.0, 7.4.11
const FLAGGED = /^[.A-Z]{10} (.*)$/; // the column of component letters before each entry

/**
 * Notes (Markdown) per version from a Zabbix ChangeLog. The changes are listed under each pre-release (alpha, beta,
 * rc) and the final's own block is usually only "8.0.0rc3 was released as 8.0.0 without any changes", so a final
 * release gathers the notes of all its pre-releases: 8.0.0 gets alpha1 to rc3, 7.4.11 gets rc1 and rc2.
 */
export function parseZabbixChangelog(text: string): RawRelease[] {
  const bodies = new Map<string, string>();
  for (const block of text.split(BLOCK_SEPARATOR)) {
    const heading = HEADING.exec(block);
    if (!heading) continue;
    const body = block.slice(heading.index + heading[0].length).trim();
    const lines = SAME_AS.test(body)
      ? []
      : body.split('\n').map((line) => {
          const flagged = FLAGGED.exec(line);
          if (flagged) return `- ${flagged[1]!.trim()}`;
          const section = /^([A-Z][A-Za-z ]+):\s*$/.exec(line);
          return section ? `### ${section[1]!}` : line;
        });
    bodies.set(heading[1]!, lines.join('\n').trim());
  }
  const preReleases = new Map<string, string[]>(); // final → its pre-releases' notes, newest first as in the file
  for (const [version, body] of bodies) {
    const final = PRE_RELEASE.exec(version)?.[1];
    if (final && body) preReleases.set(final, [...(preReleases.get(final) ?? []), body]);
  }
  return [...bodies].flatMap(([version, own]) => {
    const body = [own, ...(preReleases.get(version) ?? [])].filter(Boolean).join('\n\n');
    return body ? [{ version, notes: { format: 'markdown' as const, body } }] : [];
  });
}

export async function changelogFileReleases(
  source: ChangelogSource,
  ctx: AdapterContext,
): Promise<RawRelease[]> {
  const text = (await ctx.fetcher.text(source.url)).body;
  const releases = parseZabbixChangelog(text);
  if (releases.length === 0) throw new SourceError(`no "Changes for" entries in ${source.url}`);
  return releases;
}
