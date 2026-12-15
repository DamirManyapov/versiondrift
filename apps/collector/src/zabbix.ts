// The Zabbix 8.0 template "VersionDrift" (integrations/zabbix/, docs/07): finds the containers Zabbix agent 2 sees,
// maps each image to a product with the image table of images.json (built in), and reads the verdict on the running
// version from the feed's status table (v1/status/<id>.json). `pnpm zabbix:gen` writes it; CI checks it is current.
import { createHash } from 'node:crypto';
import type { Images } from '@versiondrift/schema';
import { stringify } from 'yaml';

export const ZABBIX_TEMPLATE = 'VersionDrift';
const T = ZABBIX_TEMPLATE;
/** Zabbix keeps a preprocessing step's parameters in item_preproc.params: 64 KB. */
export const ZABBIX_PARAMS_LIMIT = 65_535;

/** Stable UUIDv4-shaped ids, so a regenerated template updates the imported one instead of duplicating it. */
export function zabbixUuid(name: string): string {
  const h = createHash('sha256').update(`versiondrift-zabbix:${name}`).digest('hex').slice(0, 32).split('');
  h[12] = '4';
  h[16] = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return h.join('');
}

/** The image table as the mapping script reads it: image → [product, label, label regex, env, env regex, tag regex]. */
export function compactImages(images: Images): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [image, e] of Object.entries(images.images)) {
    const row = [
      e.product,
      e.label?.name ?? '',
      e.label?.regex ?? '',
      e.env?.name ?? '',
      e.env?.regex ?? '',
      e.tag ?? '',
    ];
    while (row.length > 1 && row[row.length - 1] === '') row.pop();
    out[image] = row;
  }
  return out;
}

// Preprocessing scripts: Duktape (ES5) — no let/const, arrow functions, template literals or regex lookbehind.

/**
 * docker.container_info[<name>,full] → {image, name, product, version, source}. The input carries the container's
 * whole environment (passwords included): the script reads one variable, only when the image table names it, and
 * returns nothing else of the configuration. The item keeps no history.
 */
export const MAPPING_SCRIPT = String.raw`// VersionDrift: which product and version this container runs.
var IMAGES = __IMAGES__;
var CUSTOM = {$VD.IMAGES};
var config = JSON.parse(value).Config || {};
var ref = typeof config.Image === 'string' ? config.Image : '';
var has = function (o, k) { return o !== null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k); };

function imageName(r) {
  var n = r.replace(/^\s+|\s+$/g, '').toLowerCase().replace(/@.*$/, '');
  if (n.lastIndexOf(':') > n.lastIndexOf('/')) n = n.slice(0, n.lastIndexOf(':'));
  return n.replace(/^(?:docker\.io|index\.docker\.io|registry-1\.docker\.io)\//, '').replace(/^library\//, '');
}
function tagOf(r) {
  var n = r.replace(/@.*$/, '');
  return n.lastIndexOf(':') > n.lastIndexOf('/') ? n.slice(n.lastIndexOf(':') + 1) : '';
}
// The first capture group of the regex (the whole match without one), else the value; a leading "v" stripped.
function extract(text, regex) {
  if (typeof text !== 'string' || text === '') return '';
  if (regex) {
    var m = new RegExp(regex).exec(text);
    if (!m) return '';
    text = m.length > 1 && typeof m[1] === 'string' ? m[1] : m[0];
  }
  return text.replace(/^v(?=\d)/, '');
}
// One variable, by name; the others are never read.
function envValue(name) {
  var env = config.Env || [];
  for (var i = 0; i < env.length; i++)
    if (typeof env[i] === 'string' && env[i].indexOf(name + '=') === 0) return env[i].slice(name.length + 1);
  return '';
}
// Entries of the VD.IMAGES macro: "product", or an images.json entry {product, label?, env?, tag?}.
function customRule(e) {
  if (typeof e === 'string') return [e];
  return [e.product, e.label ? e.label.name : '', e.label ? e.label.regex : '', e.env ? e.env.name : '',
    e.env ? e.env.regex : '', e.tag];
}

var name = imageName(ref);
var custom = has(CUSTOM, name);
var rule = custom ? customRule(CUSTOM[name]) : has(IMAGES, name) ? IMAGES[name] : null;
var out = { image: ref, name: name, product: rule ? String(rule[0] || '') : '', version: '', source: '' };
if (!out.product) {
  out.source = 'image not mapped';
} else {
  var tag = tagOf(ref);
  var tries = [];
  if (rule[1]) tries.push(['label ' + rule[1], extract((config.Labels || {})[rule[1]], rule[2])]);
  if (rule[3]) tries.push(['env ' + rule[3], extract(envValue(rule[3]), rule[4])]);
  // Without a regex the tag is the version, when it looks like one ("latest", "main" say nothing).
  tries.push(['tag', rule[5] ? extract(tag, rule[5]) : /^v?\d/.test(tag) ? extract(tag) : '']);
  for (var i = 0; i < tries.length && !out.version; i++) {
    if (/^[0-9A-Za-z][0-9A-Za-z.+~:_-]*$/.test(tries[i][1])) {
      out.version = tries[i][1];
      out.source = tries[i][0];
    }
  }
  if (!out.version) out.source = 'version unknown';
  if (custom) out.source = 'custom mapping: ' + out.source;
}
return JSON.stringify(out);`;

/** The mapping → one row for the product discovery when product and version are known, else none. */
export const DISCOVERY_SCRIPT = String.raw`var d = JSON.parse(value);
var rows = [];
if (d.product && d.version) {
  // Macro names built from parts: the parent discovery must not read them as its own macros.
  var row = {};
  row['{' + '#VD.PRODUCT}'] = d.product;
  row['{' + '#VD.VERSION}'] = d.version;
  row['{' + '#VD.IMAGE}'] = d.name;
  rows.push(row);
}
return JSON.stringify(rows);`;

/** v1/status/<product>.json → the verdict on this container's version, flat, with every field always present. */
export const STATUS_SCRIPT = String.raw`var VERSION = '{#VD.VERSION}';
var table = JSON.parse(value);
var v = table.versions && Object.prototype.hasOwnProperty.call(table.versions, VERSION) ? table.versions[VERSION] : null;
function advisory(a) {
  var parts = [a.severity];
  if (typeof a.cvss === 'number') parts.push('CVSS ' + a.cvss);
  if (a.kev) parts.push('CISA KEV');
  if (a.fixedIn) parts.push('fixed in ' + a.fixedIn);
  return a.id + ' (' + parts.join(', ') + ') ' + a.url;
}
var out = {
  generatedAt: Math.floor(Date.parse(table.generatedAt) / 1000),
  stale: table.stale ? 1 : 0,
  version: VERSION,
  latest: table.latest || '',
  status: v ? v.status : 'version not in feed',
  track: v ? v.track : '',
  latestInTrack: v && v.latestInTrack ? v.latestInTrack : '',
  newerInTrack: v ? v.newerInTrack : 0,
  newMajor: v && v.otherTrackNewer ? 1 : 0,
  eol: v && v.eol ? 1 : 0,
  eolDate: v && v.eolDate ? v.eolDate : '',
  maxCvss: v && typeof v.maxCvss === 'number' ? v.maxCvss : 0,
  kev: v ? v.kevIds.length : 0,
  vulns: v ? v.vulns : { total: 0, critical: 0, high: 0, medium: 0, low: 0, unknown: 0 },
  worst: v && v.worst ? advisory(v.worst) : '',
  others: v ? v.others.join(', ') : ''
};
// Days left until the branch's end of life (0 once reached); left out when the date is unknown.
if (v && v.eolDate)
  out.eolDays = Math.max(0, Math.ceil((Date.parse(v.eolDate + 'T00:00:00Z') - new Date().getTime()) / 86400000));
return JSON.stringify(out);`;

/**
 * The agent names containers as Docker does, "/n8n": {#VD.CONTAINER} is the name without the slash, for item names,
 * tags, the name filter and macro contexts ({$VD.UPDATE.ALERT:"n8n"}). Keys keep {#NAME}, the name the agent reads.
 */
export const CONTAINERS_SCRIPT = String.raw`var rows = JSON.parse(value);
if (rows && !(rows instanceof Array) && rows.data instanceof Array) rows = rows.data;
for (var i = 0; i < rows.length; i++)
  rows[i]['{' + '#VD.CONTAINER}'] = String(rows[i]['{' + '#NAME}']).replace(/^\//, '');
return JSON.stringify(rows);`;

const FEED_SCRIPT = String.raw`return Math.floor(Date.parse(value) / 1000);`;

export function mappingScript(images: Images): string {
  return MAPPING_SCRIPT.replace('__IMAGES__', JSON.stringify(compactImages(images)));
}

type Obj = Record<string, unknown>;

const js = (script: string) => ({ type: 'JAVASCRIPT', parameters: [script] });
const jsonPath = (path: string) => ({ type: 'JSONPATH', parameters: [path] });
const heartbeat = (period: string) => ({ type: 'DISCARD_UNCHANGED_HEARTBEAT', parameters: [period] });
const tags = (...pairs: [string, string][]) => pairs.map(([tag, value]) => ({ tag, value }));
const YES_NO = 'VersionDrift yes/no';

const CONTAINER_TAGS = tags(['component', 'versiondrift'], ['container', '{#VD.CONTAINER}']);
const PRODUCT_TAGS = tags(
  ['component', 'versiondrift'],
  ['container', '{#VD.CONTAINER}'],
  ['product', '{#VD.PRODUCT}'],
);

function dependent(
  master: string,
  key: string,
  name: string,
  valueType: string,
  path: string,
  description: string,
  extra: Obj = {},
  uuid: (name: string) => string = zabbixUuid,
): Obj {
  return {
    uuid: uuid(`item:${key}`),
    name,
    type: 'DEPENDENT',
    key,
    ...(valueType === 'CHAR' || valueType === 'TEXT' ? { history: '30d' } : { history: '90d', trends: '0' }),
    value_type: valueType,
    description,
    ...extra,
    preprocessing: [jsonPath(path), heartbeat('6h')],
    master_item: { key: master },
  };
}

/** Keys of the containers discovery's prototypes. */
const vk = (base: string) => `${base}[{#NAME}]`;
/**
 * Keys of the product discovery's prototypes: Zabbix wants a macro of the nested rule itself in them (the parent's
 * {#NAME} is resolved before). A container that changes product gets new items; a new version keeps them.
 */
const pk = (base: string) => `${base}[{#NAME},{#VD.PRODUCT}]`;
const ref = (key: string) => `/${T}/${key}`;

/** Where a verdict's prototypes live: the container template's nested rule, or a host template's own rule. */
interface VerdictScope {
  template: string;
  /** Item name prefix and trigger subject: "Container {#VD.CONTAINER}", "RouterOS". */
  prefix: string;
  key: (base: string) => string;
  /** The context of the per-target macros: {$VD.CVSS.HIGH:"<context>"}. */
  context: string;
  one: string;
  contextName: string;
  itsName?: string;
  /** What trigger names start with; default "<prefix>: {#VD.PRODUCT}". */
  subject?: string;
  tags: Obj[];
  rawTags: Obj[];
  uuid: (name: string) => string;
}

/**
 * The status table of {#VD.PRODUCT}, reduced to the verdict on {#VD.VERSION}: its items and triggers. The same for
 * a container and for software on the host itself, so dashboards and sums read both.
 */
function verdictPrototypes(o: VerdictScope): { items: Obj[]; triggers: Obj[] } {
  const pk = o.key;
  const ref = (key: string) => `/${o.template}/${key}`;
  const CONTAINER = o.prefix;
  const STATUS = pk('vd.status.get');
  const SUBJECT = o.subject ?? `${o.prefix}: {#VD.PRODUCT}`;
  // No version in trigger names: Zabbix fixes an event's name when the problem opens, so after an update of the
  // container a problem that stays open would go on naming the old version. Operational data is read when shown.

  const s = (
    key: string,
    name: string,
    valueType: string,
    path: string,
    description: string,
    extra: Obj = {},
  ) =>
    dependent(
      STATUS,
      pk(key),
      `${CONTAINER}: ${name}`,
      valueType,
      path,
      description,
      {
        tags: o.tags,
        ...extra,
      },
      o.uuid,
    );

  const CHECKED = pk('vd.checked');
  /** Always true (the discovery row exists only with a version): puts the version into the operational data. */
  const WITH_VERSION = `length(last(${ref(CHECKED)}))>0`;
  const HIGH = `${SUBJECT} is affected by a vulnerability with CVSS ≥ {$VD.CVSS.HIGH:"${o.context}"} or in CISA KEV`;
  const HIGH_EXPRESSION = `(last(${ref(pk('vd.cvss.max'))})>={$VD.CVSS.HIGH:"${o.context}"} or last(${ref(pk('vd.kev'))})>0) and length(last(${ref(pk('vd.worst'))}))>0 and ${WITH_VERSION}`;

  const productItems: Obj[] = [
    {
      uuid: o.uuid(`item:${STATUS}`),
      name: `${CONTAINER}: VersionDrift status table (raw)`,
      type: 'HTTP_AGENT',
      key: STATUS,
      delay: '{$VD.STATUS.INTERVAL}',
      history: '0',
      value_type: 'TEXT',
      timeout: '15s',
      url: '{$VD.FEED.URL}/status/{#VD.PRODUCT}.json',
      description:
        'The verdict on every stable release of {#VD.PRODUCT} (v1/status/{#VD.PRODUCT}.json), reduced to the one on {#VD.VERSION}.',
      preprocessing: [js(STATUS_SCRIPT)],
      tags: o.rawTags,
    },
    s(
      'vd.checked',
      'Checked version',
      'CHAR',
      '$.version',
      'The version the verdict is on: the installed version at the time of the last check. Triggers show it in their operational data.',
    ),
    s(
      'vd.status',
      'VersionDrift status',
      'CHAR',
      '$.status',
      'critical, eol, update or ok as VersionDrift computes it with its default settings (CVSS 7.0); "version not in feed" when the feed has no such stable release of the product (a pre-release, a build of its own, a version newer than the last collection).',
    ),
    s('vd.track', 'Track', 'CHAR', '$.track', 'The release line the installed version belongs to.'),
    s(
      'vd.latest.track',
      'Latest in track',
      'CHAR',
      '$.latestInTrack',
      "The newest release of the installed version's track.",
    ),
    s(
      'vd.latest',
      'Latest release',
      'CHAR',
      '$.latest',
      'The newest stable release of the product, in any track.',
    ),
    s(
      'vd.newer',
      'Newer releases in track',
      'UNSIGNED',
      '$.newerInTrack',
      'Releases newer than the installed one in its track.',
    ),
    s(
      'vd.major',
      'New major available',
      'UNSIGNED',
      '$.newMajor',
      "A newer release exists outside the installed version's track: a new major line.",
      { valuemap: { name: YES_NO } },
    ),
    s(
      'vd.eol',
      'End of life',
      'UNSIGNED',
      '$.eol',
      "The installed version's release branch is end-of-life.",
      {
        valuemap: { name: YES_NO },
      },
    ),
    s(
      'vd.eol.date',
      'End of life date',
      'CHAR',
      '$.eolDate',
      "When the installed version's release branch reaches (or reached) end of life; empty when unknown.",
    ),
    {
      ...s(
        'vd.eol.days',
        'Days to end of life',
        'UNSIGNED',
        '$.eolDays',
        "Days left until the installed version's release branch reaches end of life, 0 once it has; no data when the date is unknown.",
      ),
      preprocessing: [{ ...jsonPath('$.eolDays'), error_handler: 'DISCARD_VALUE' }, heartbeat('6h')],
    },
    s(
      'vd.cvss.max',
      'Max CVSS',
      'FLOAT',
      '$.maxCvss',
      'The highest CVSS score among the advisories that affect the installed version; 0 when none does.',
    ),
    s(
      'vd.kev',
      'Advisories in CISA KEV',
      'UNSIGNED',
      '$.kev',
      'Advisories affecting the installed version that are known to be exploited (CISA KEV).',
    ),
    s(
      'vd.vulns',
      'Advisories',
      'UNSIGNED',
      '$.vulns.total',
      'Security advisories affecting the installed version.',
    ),
    s(
      'vd.vulns.critical',
      'Advisories: critical',
      'UNSIGNED',
      '$.vulns.critical',
      'Affecting advisories of critical severity.',
    ),
    s(
      'vd.vulns.high',
      'Advisories: high',
      'UNSIGNED',
      '$.vulns.high',
      'Affecting advisories of high severity.',
    ),
    s(
      'vd.vulns.medium',
      'Advisories: medium',
      'UNSIGNED',
      '$.vulns.medium',
      'Affecting advisories of medium severity.',
    ),
    s('vd.vulns.low', 'Advisories: low', 'UNSIGNED', '$.vulns.low', 'Affecting advisories of low severity.'),
    s(
      'vd.worst',
      'Worst advisory',
      'TEXT',
      '$.worst',
      'The worst advisory affecting the installed version (KEV first, then the highest CVSS): id, severity, score and the release that fixes this version, with its link.',
    ),
    s(
      'vd.others',
      'Other advisories',
      'TEXT',
      '$.others',
      'The other affecting advisories, worst first, at most 10.',
    ),
    s(
      'vd.stale',
      'Product data stale',
      'UNSIGNED',
      '$.stale',
      'VersionDrift could not collect this product recently: the verdict is from its last good data.',
      {
        valuemap: { name: YES_NO },
        trigger_prototypes: [
          {
            uuid: o.uuid('trigger:stale'),
            expression: `last(${ref(pk('vd.stale'))})=1`,
            name: `${CONTAINER}: VersionDrift has no fresh data on {#VD.PRODUCT}`,
            priority: 'INFO',
            description:
              "The product's sources failed in the last collections: new releases and advisories may be missing. See https://versiondrift.dev/status.",
            tags: tags(['scope', 'notice']),
          },
        ],
      },
    ),
  ];

  const productTriggers: Obj[] = [
    // With the version item it is a two-item trigger, so it lives in the rule, not in the end-of-life item.
    {
      uuid: o.uuid('trigger:eol'),
      expression: `last(${ref(pk('vd.eol'))})=1 and ${WITH_VERSION}`,
      name: `${SUBJECT}: the release branch is end-of-life`,
      opdata: 'Version: {ITEM.LASTVALUE2}',
      priority: 'AVERAGE',
      description:
        'The vendor no longer supports the release branch of the installed version: move to a supported one. See the "End of life date" item.',
      tags: tags(['scope', 'security']),
    },
    {
      uuid: o.uuid('trigger:vulns'),
      // The High condition is excluded here too: on the first value Zabbix evaluates both triggers at once, before
      // the dependency can hold this one back.
      expression: `last(${ref(pk('vd.vulns'))})>0 and last(${ref(pk('vd.cvss.max'))})<{$VD.CVSS.HIGH:"${o.context}"} and last(${ref(pk('vd.kev'))})=0 and ${WITH_VERSION}`,
      name: `${SUBJECT} is affected by known vulnerabilities`,
      opdata: 'Version: {ITEM.LASTVALUE4}, advisories: {ITEM.LASTVALUE1}, max CVSS: {ITEM.LASTVALUE2}',
      priority: 'WARNING',
      description:
        'Advisories below the CVSS threshold affect the installed version. The "Worst advisory" item names the worst one and the release that fixes it.',
      dependencies: [{ name: HIGH, expression: HIGH_EXPRESSION }],
      tags: tags(['scope', 'security']),
    },
    {
      uuid: o.uuid('trigger:high'),
      expression: HIGH_EXPRESSION,
      name: HIGH,
      opdata:
        'Version: {ITEM.LASTVALUE4}, max CVSS: {ITEM.LASTVALUE1}, KEV: {ITEM.LASTVALUE2}, worst: {ITEM.LASTVALUE3}',
      priority: 'HIGH',
      description: `An advisory with a CVSS score at or above {$VD.CVSS.HIGH}, or one known to be exploited (CISA KEV), affects the installed version. Update to the release named in "fixed in". The threshold can be set per ${o.one}: the VD.CVSS.HIGH macro with ${o.contextName} as context.`,
      tags: tags(['scope', 'security']),
    },
    {
      uuid: o.uuid('trigger:update'),
      expression: `last(${ref(pk('vd.newer'))})>0 and {$VD.UPDATE.ALERT:"${o.context}"}=1 and length(last(${ref(pk('vd.latest.track'))}))>0 and ${WITH_VERSION}`,
      name: `${SUBJECT}: an update is available in its track`,
      opdata: 'Version: {ITEM.LASTVALUE3}, newer releases: {ITEM.LASTVALUE1}, latest: {ITEM.LASTVALUE2}',
      priority: 'INFO',
      description: `Newer releases exist in the installed version's track. Silence it for one ${o.one} by setting the VD.UPDATE.ALERT macro with ${o.contextName} as context to 0 (vulnerabilities and end of life still alert).`,
      tags: tags(['scope', 'notice']),
    },
    {
      uuid: o.uuid('trigger:major'),
      // Only without a known end of life: with one, "ends support soon" says when to move, and nothing before.
      expression: `last(${ref(pk('vd.major'))})=1 and {$VD.MAJOR.ALERT:"${o.context}"}=1 and length(last(${ref(pk('vd.latest'))}))>0 and length(last(${ref(pk('vd.eol.date'))}))=0`,
      name: `${SUBJECT}: a new major release is available`,
      opdata: 'Latest: {ITEM.LASTVALUE2}',
      priority: 'INFO',
      description: `A newer release line than the installed one exists, and VersionDrift does not know how long the installed line is supported. (When it does, "ends support soon" warns ahead of the end of life instead.) Silence it for one ${o.one} by setting the VD.MAJOR.ALERT macro with ${o.contextName} as context to 0, or for all by setting the macro itself to 0.`,
      tags: tags(['scope', 'notice']),
    },
    {
      uuid: o.uuid('trigger:eol-soon'),
      // The date first: without one the days item has no data, and "false and unknown" is false.
      expression: `length(last(${ref(pk('vd.eol.date'))}))>0 and last(${ref(pk('vd.eol'))})=0 and last(${ref(pk('vd.eol.days'))})<{$VD.MAJOR.EOL.LEAD:"${o.context}"} and length(last(${ref(pk('vd.latest'))}))>0 and ${WITH_VERSION}`,
      name: `${SUBJECT}: its release branch ends support on {ITEM.LASTVALUE1}`,
      opdata: 'Version: {ITEM.LASTVALUE5}, days left: {ITEM.LASTVALUE3}, latest: {ITEM.LASTVALUE4}',
      priority: 'WARNING',
      description: `The release branch of the installed version reaches end of life within the VD.MAJOR.EOL.LEAD macro (days, default 180): plan the move to a supported line (the latest release is in the operational data). When the date passes, the end-of-life problem (Average) takes over. Set the macro to 0, for one ${o.one} with ${o.itsName ?? 'its name'} as context, to silence it.`,
      tags: tags(['scope', 'notice']),
    },
  ];
  return { items: productItems, triggers: productTriggers };
}

export function zabbixTemplate(images: Images): string {
  const DISCOVERY = 'docker.containers.discovery["false"]';
  const INFO = 'docker.container_info[{#NAME},full]';
  const CONTAINER = 'Container {#VD.CONTAINER}';
  const containerItems: Obj[] = [
    {
      uuid: zabbixUuid(`item:${INFO}`),
      name: `${CONTAINER}: VersionDrift mapping (raw)`,
      key: INFO,
      delay: '{$VD.CONTAINER.INTERVAL}',
      history: '0',
      value_type: 'TEXT',
      description:
        'The container\'s configuration from Zabbix agent 2, reduced at once to image, product and version. Its environment (passwords included) is read for one variable only, when the image table names it, and never stored: the item keeps no history.\n\nThe key differs from "Docker by Zabbix agent 2" (docker.container_info["<name>",full]) only by the quotes, so both templates can be linked to one host.',
      preprocessing: [js(mappingScript(images))],
      tags: tags(['component', 'raw'], ['container', '{#VD.CONTAINER}']),
    },
    dependent(
      INFO,
      vk('vd.image'),
      `${CONTAINER}: Image`,
      'CHAR',
      '$.image',
      'The image reference the container was created from.',
      { tags: CONTAINER_TAGS },
    ),
    dependent(
      INFO,
      vk('vd.product'),
      `${CONTAINER}: VersionDrift product`,
      'CHAR',
      '$.product',
      'The VersionDrift product id of the image; empty when the image is not mapped (the VD.IMAGES macro maps images of your own).',
      { tags: CONTAINER_TAGS },
    ),
    dependent(
      INFO,
      vk('vd.version'),
      `${CONTAINER}: Installed version`,
      'CHAR',
      '$.version',
      'The version the container runs, from the image label, environment variable or tag that the image table names; empty when unknown.',
      { tags: CONTAINER_TAGS },
    ),
    dependent(
      INFO,
      vk('vd.mapping'),
      `${CONTAINER}: Version source`,
      'CHAR',
      '$.source',
      'Where the version came from ("label org.opencontainers.image.version", "env PG_VERSION", "tag"), or why there is none: "image not mapped", "version unknown" (a tag such as latest without a version label).',
      { tags: CONTAINER_TAGS },
    ),
  ];

  const { items: productItems, triggers: productTriggers } = verdictPrototypes({
    template: T,
    prefix: CONTAINER,
    key: pk,
    context: '{#VD.CONTAINER}',
    one: 'container',
    contextName: 'the container name (no leading slash)',
    tags: PRODUCT_TAGS,
    rawTags: tags(['component', 'raw'], ['container', '{#VD.CONTAINER}'], ['product', '{#VD.PRODUCT}']),
    uuid: zabbixUuid,
  });

  const template = {
    uuid: zabbixUuid('template'),
    template: T,
    name: T,
    description: [
      'How far the software in your Docker containers has drifted from upstream: for each container whose image VersionDrift knows, the installed version, the latest release, the advisories that affect it (CVSS, CISA KEV) and the end of life of its branch — from the VersionDrift feed (https://versiondrift.dev).',
      '',
      'Needs Zabbix agent 2 with access to the Docker socket (as "Docker by Zabbix agent 2", with which it can be linked together) and a Zabbix server or proxy that reaches the feed (the VD.FEED.URL macro). Setup and macros: https://github.com/DamirManyapov/versiondrift/tree/main/integrations/zabbix',
      '',
      `Generated from the VersionDrift modules: ${Object.keys(images.images).length} images.`,
    ].join('\n'),
    vendor: { name: 'VersionDrift', version: '8.0-1' },
    groups: [{ name: 'Templates/Applications' }],
    items: [
      {
        uuid: zabbixUuid('item:vd.feed.get'),
        name: 'VersionDrift: feed index (raw)',
        type: 'HTTP_AGENT',
        key: 'vd.feed.get',
        delay: '1h',
        history: '0',
        value_type: 'TEXT',
        timeout: '15s',
        url: '{$VD.FEED.URL}/index.json',
        description: 'The feed index, only for its date.',
        tags: tags(['component', 'raw']),
      },
      {
        uuid: zabbixUuid('item:vd.feed.generated'),
        name: 'VersionDrift: feed generated at',
        type: 'DEPENDENT',
        key: 'vd.feed.generated',
        history: '30d',
        trends: '0',
        units: 'unixtime',
        description:
          'When the feed was last generated (daily on feed.versiondrift.dev; through a self-hosted mirror, the feed it last synced).',
        preprocessing: [jsonPath('$.generatedAt'), js(FEED_SCRIPT), heartbeat('6h')],
        master_item: { key: 'vd.feed.get' },
        tags: tags(['component', 'versiondrift']),
        triggers: [
          {
            uuid: zabbixUuid('trigger:feed'),
            expression: `fuzzytime(${ref('vd.feed.generated')},{$VD.FEED.STALE})=0 or nodata(${ref('vd.feed.generated')},{$VD.FEED.STALE})=1`,
            name: 'VersionDrift: the feed is not updated for more than {$VD.FEED.STALE} or is unavailable',
            opdata: 'Generated: {ITEM.LASTVALUE1}',
            priority: 'WARNING',
            description:
              "Verdicts are only as fresh as the feed. Check that the server reaches {$VD.FEED.URL}, and https://versiondrift.dev/status (or the self-hosted instance's feed sync).",
            tags: tags(['scope', 'availability']),
          },
        ],
      },
    ],
    discovery_rules: [
      {
        uuid: zabbixUuid(`discovery:${DISCOVERY}`),
        name: 'VersionDrift: containers discovery',
        key: DISCOVERY,
        delay: '15m',
        filter: {
          evaltype: 'AND',
          conditions: [
            { macro: '{#VD.CONTAINER}', value: '{$VD.LLD.FILTER.NAME.MATCHES}' },
            {
              macro: '{#VD.CONTAINER}',
              value: '{$VD.LLD.FILTER.NAME.NOT_MATCHES}',
              operator: 'NOT_MATCHES_REGEX',
            },
          ],
        },
        description:
          'Running containers. The key differs from the one of "Docker by Zabbix agent 2" (docker.containers.discovery[false]) only by the quotes, so both templates can be linked to one host.',
        item_prototypes: containerItems,
        preprocessing: [js(CONTAINERS_SCRIPT)],
      },
      {
        uuid: zabbixUuid('discovery:vd.discovery'),
        name: 'VersionDrift: product of container {#NAME}',
        type: 'DEPENDENT',
        key: vk('vd.discovery'),
        description: "One row when the container's product and version are known: its status-table items.",
        item_prototypes: productItems,
        trigger_prototypes: productTriggers,
        parent_discovery_rule: { key: DISCOVERY },
        master_item: { key: INFO },
        preprocessing: [js(DISCOVERY_SCRIPT), heartbeat('1h')],
      },
    ],
    tags: tags(['class', 'software'], ['target', 'versiondrift']),
    macros: [
      {
        macro: '{$VD.FEED.URL}',
        value: 'https://feed.versiondrift.dev/v1',
        description:
          'The feed, without a trailing slash; a self-hosted VersionDrift serves its verified mirror at https://<instance>/feed/v1.',
      },
      {
        macro: '{$VD.FEED.STALE}',
        value: '2d',
        description: 'Alert when the feed is older than this, or unavailable for this long.',
      },
      {
        macro: '{$VD.CVSS.HIGH}',
        value: '7',
        description:
          'CVSS score from which an affecting advisory raises a High problem (below it: Warning). Per container: {$VD.CVSS.HIGH:"<container>"}.',
      },
      {
        macro: '{$VD.UPDATE.ALERT}',
        value: '1',
        description:
          'Set to 0 to silence "update available in its track", e.g. {$VD.UPDATE.ALERT:"timescaledb"}=0 for a container held back on purpose.',
      },
      {
        macro: '{$VD.MAJOR.ALERT}',
        value: '1',
        description:
          'Set to 0 to silence "a new major release is available" (per container: {$VD.MAJOR.ALERT:"<container>"}). It fires only for branches without a known end of life.',
      },
      {
        macro: '{$VD.MAJOR.EOL.LEAD}',
        value: '180',
        description:
          'Days before the end of life of the installed branch from which "its release branch ends support" warns, so the move to a newer line is planned in time. 0 turns it off (per container: {$VD.MAJOR.EOL.LEAD:"<container>"}).',
      },
      {
        macro: '{$VD.IMAGES}',
        value: '{}',
        description:
          'Your own images, as JSON: {"registry.example.com/team/n8n": "n8n", "acme/pg": {"product": "postgresql", "env": {"name": "PG_VERSION", "regex": "^(\\\\d+\\\\.\\\\d+)"}}} — an images.json entry (product, label, env, tag) or just the product id. Takes precedence over the built-in table.',
      },
      {
        macro: '{$VD.LLD.FILTER.NAME.MATCHES}',
        value: '.*',
        description: 'Discover containers whose name (without the leading slash) matches this regex.',
      },
      {
        macro: '{$VD.LLD.FILTER.NAME.NOT_MATCHES}',
        value: 'CHANGE_IF_NEEDED',
        description: 'Skip containers whose name (without the leading slash) matches this regex.',
      },
      {
        macro: '{$VD.CONTAINER.INTERVAL}',
        value: '15m',
        description: "How often the container's image and version are read.",
      },
      {
        macro: '{$VD.STATUS.INTERVAL}',
        value: '1h',
        description:
          'How often the status table is fetched (a few kB compressed, cached by the CDN). A new version gets its verdict at the next fetch.',
      },
    ],
    valuemaps: [
      {
        uuid: zabbixUuid(`valuemap:${YES_NO}`),
        name: YES_NO,
        mappings: [
          { value: '0', newvalue: 'No' },
          { value: '1', newvalue: 'Yes' },
        ],
      },
    ],
  };

  return exportOf(template);
}

function exportOf(template: Obj): string {
  const document = {
    zabbix_export: {
      version: '8.0',
      template_groups: [{ uuid: 'a571c0d144b14fd4a87a9d9b2aa9fcd6', name: 'Templates/Applications' }],
      templates: [template],
    },
  };
  return stringify(document, { lineWidth: 0, blockQuote: 'literal' });
}

/** The macros of a host template: the container template's names, so one global value serves both. */
const hostMacros = (
  product: string,
  majorAlert: string,
  per = 'product',
  only = 'for this product only',
): Obj[] => [
  {
    macro: '{$VD.FEED.URL}',
    value: 'https://feed.versiondrift.dev/v1',
    description:
      'The feed, without a trailing slash; a self-hosted VersionDrift serves its verified mirror at https://<instance>/feed/v1.',
  },
  {
    macro: '{$VD.FEED.STALE}',
    value: '2d',
    description: 'Alert when the feed is older than this, or unavailable for this long.',
  },
  {
    macro: '{$VD.CVSS.HIGH}',
    value: '7',
    description: `CVSS score from which an affecting advisory raises a High problem (below it: Warning). Per ${per}: {$VD.CVSS.HIGH:"${product}"}.`,
  },
  {
    macro: '{$VD.UPDATE.ALERT}',
    value: '1',
    description: `Set to 0 to silence "update available in its track" ({$VD.UPDATE.ALERT:"${product}"}=0 ${only}).`,
  },
  {
    macro: '{$VD.MAJOR.ALERT}',
    value: majorAlert,
    description: `Set to 0 to silence "a new major release is available" ({$VD.MAJOR.ALERT:"${product}"} ${only}). It fires only for branches without a known end of life.`,
  },
  {
    macro: '{$VD.MAJOR.EOL.LEAD}',
    value: '180',
    description: `Days before the end of life of the installed branch from which "its release branch ends support" warns. 0 turns it off ({$VD.MAJOR.EOL.LEAD:"${product}"} ${only}).`,
  },
  {
    macro: '{$VD.STATUS.INTERVAL}',
    value: '1h',
    description:
      'How often the status table is fetched (a few kB compressed, cached by the CDN). A new version gets its verdict at the next fetch.',
  },
  {
    macro: '{$VD.VERSION.INTERVAL}',
    value: '15m',
    description: 'How often the installed version is read from the source item.',
  },
];

/** An agent item a host template brings itself, when no stock template has the version. */
interface OwnItem {
  key: string;
  name: string;
  description: string;
  /** The value is longer than 255 characters (JSON). */
  text?: true;
}

/** Software on the host itself: where its version is in Zabbix, and how to read it. */
export interface HostProduct {
  product: string;
  /** In item and trigger names: "RouterOS". */
  label: string;
  /** Formula of the calculated item that gives the raw version: last(//key) of a stock or own item. */
  formula: string;
  /** What "Version source" names: the key(s) the version came from. */
  source: string;
  /** The stock template whose item the formula reads; without one the template brings `own` items. */
  stock?: string;
  own?: OwnItem[];
  /** First capture group: the version as the feed writes it. */
  regex: string;
  /**
   * Default of {$VD.MAJOR.ALERT}, when not 1: for products whose tracks are channels, not majors, "a newer release
   * outside the track" is no news (RouterOS long-term always has a newer stable).
   */
  majorAlert?: '0';
  /** One more paragraph for the template's description. */
  note?: string;
}

const WINDOWS_KEY = String.raw`HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion`;
const WINDOWS_BUILD = `registry.data["${WINDOWS_KEY}","CurrentBuild"]`;
const WINDOWS_UBR = `registry.data["${WINDOWS_KEY}","UBR"]`;
// Quoted, as the container template does: a different key from a stock or local item on the same file.
const DEBIAN_VERSION = 'vfs.file.contents["/etc/debian_version"]';
const PVE_MANAGER = 'system.sw.packages.get["^pve-manager$","dpkg"]';

export const HOST_PRODUCTS: HostProduct[] = [
  {
    product: 'routeros',
    label: 'RouterOS',
    formula: 'last(//system.sw.os[mtxrLicVersion.0])',
    source: 'system.sw.os[mtxrLicVersion.0]',
    stock: 'Mikrotik by SNMP',
    regex: String.raw`^(\d+\.\d+(?:\.\d+)?(?:rc\d+)?)\b`,
    majorAlert: '0',
  },
  {
    product: 'windows-server',
    label: 'Windows Server',
    // system.sw.os of "Windows by Zabbix agent" has the update build revision on some versions only (2016 yes,
    // 2019 no), so the build and the revision are read from the registry.
    formula: `concat(last(//${WINDOWS_BUILD}),".",last(//${WINDOWS_UBR}))`,
    source: 'registry CurrentBuild.UBR',
    own: [
      {
        key: WINDOWS_BUILD,
        name: 'Windows Server: OS build',
        description:
          'The build of the installed Windows version (14393 = Server 2016, 17763 = 2019, 20348 = 2022, 26100 = 2025).',
      },
      {
        key: WINDOWS_UBR,
        name: 'Windows Server: update build revision',
        description: 'The update build revision (UBR): it grows with every cumulative update.',
      },
    ],
    regex: String.raw`^(\d{5}\.\d+)$`,
    note: 'For Windows Server only: a desktop Windows build is not in the feed and gets the status "version not in feed". Needs a Zabbix agent that knows registry.data (6.2 or newer), checked passively.',
  },
  {
    product: 'debian',
    label: 'Debian',
    formula: `last(//${DEBIAN_VERSION})`,
    source: '/etc/debian_version',
    own: [
      {
        key: DEBIAN_VERSION,
        name: 'Debian: /etc/debian_version',
        description:
          'The point release of the installed Debian ("13.2"); testing and unstable name no number ("trixie/sid") and get no verdict.',
      },
    ],
    regex: String.raw`^(\d+\.\d+)$`,
    note: 'Needs a Zabbix agent on the host, checked passively.',
  },
  {
    product: 'zabbix',
    label: 'Zabbix agent',
    formula: 'last(//agent.version)',
    source: 'agent.version',
    stock: 'Linux by Zabbix agent" or "Windows by Zabbix agent',
    regex: String.raw`^(\d+\.\d+\.\d+)\b`,
    note: 'The verdict is the one on that Zabbix version: its advisories are those of the whole product, most of them in the server and the frontend, not in the agent.',
  },
  {
    product: 'proxmox-ve',
    label: 'Proxmox VE',
    formula: `last(//${PVE_MANAGER})`,
    source: 'package pve-manager',
    own: [
      {
        key: PVE_MANAGER,
        name: 'Proxmox VE: package pve-manager',
        description:
          'The installed pve-manager package, as the agent reports it: its version is the Proxmox VE version (pveversion).',
        text: true,
      },
    ],
    regex: String.raw`"version"\s*:\s*"(?:\d+:)?(\d+\.\d+(?:\.\d+)?)`,
    note: 'For the Proxmox VE node itself (its own host with a Zabbix agent 6.4 or newer, checked passively), not for the API host of "Proxmox VE by HTTP".',
  },
];

export const hostTemplateName = (h: HostProduct) => `${T} ${h.label}`;
export const hostTemplateFile = (h: HostProduct) =>
  `template_versiondrift_${h.label.toLowerCase().replace(/[^a-z0-9]+/g, '_')}.yaml`;

/** The source item's value → {product, version, source}; no version when it does not read as one. */
export const HOST_VERSION_SCRIPT = String.raw`var raw = String(value).replace(/^\s+|\s+$/g, '');
var m = new RegExp(__REGEX__).exec(raw);
var out = { product: __PRODUCT__, version: '', source: __SOURCE__ };
if (m && /^[0-9A-Za-z][0-9A-Za-z.+~:_-]*$/.test(m[1])) out.version = m[1];
else out.source = 'version unknown';
return JSON.stringify(out);`;

/** The per-target feed check of the templates that do not have the container template's vd.feed.get. */
function feedCheck(
  template: string,
  key: (base: string) => string,
  prefix: string,
  uuid: (name: string) => string,
): Obj {
  const GENERATED = key('vd.generated');
  return {
    ...dependent(
      key('vd.status.get'),
      GENERATED,
      `${prefix}: VersionDrift data generated at`,
      'UNSIGNED',
      '$.generatedAt',
      "When the product's status table was generated (daily on feed.versiondrift.dev).",
      { units: 'unixtime', tags: tags(['component', 'versiondrift'], ['product', '{#VD.PRODUCT}']) },
      uuid,
    ),
    preprocessing: [jsonPath('$.generatedAt'), heartbeat('6h')],
    trigger_prototypes: [
      {
        uuid: uuid('trigger:feed'),
        expression: `fuzzytime(/${template}/${GENERATED},{$VD.FEED.STALE})=0 or nodata(/${template}/${GENERATED},{$VD.FEED.STALE})=1`,
        name: `${prefix}: the VersionDrift feed is not updated for more than {$VD.FEED.STALE} or is unavailable`,
        opdata: 'Generated: {ITEM.LASTVALUE1}',
        // Info: with the template on many hosts a feed outage would open one problem per host.
        priority: 'INFO',
        description:
          'Verdicts are only as fresh as the feed. Check that the server reaches {$VD.FEED.URL}, and https://versiondrift.dev/status.',
        tags: tags(['scope', 'availability']),
      },
    ],
  };
}

/** The mapping → one row for the verdict when the version is known, else none. */
export const HOST_DISCOVERY_SCRIPT = String.raw`var d = JSON.parse(value);
var rows = [];
if (d.product && d.version) {
  var row = {};
  row['{' + '#VD.PRODUCT}'] = d.product;
  row['{' + '#VD.VERSION}'] = d.version;
  row['{' + '#VD.TARGET}'] = 'host';
  rows.push(row);
}
return JSON.stringify(rows);`;

/**
 * Template "VersionDrift <product>" for software that runs on the host itself. The version is read from an item
 * the host already has (a calculated item: a dependent one cannot follow another template's item); from there on
 * it is the container template's verdict. Keys are vd.x[host,<product>]: no clash with a container's
 * vd.x[/name,<product>] on the same host, and sums over vd.x[*,*] count both.
 */
export function hostTemplate(h: HostProduct): string {
  const NAME = hostTemplateName(h);
  const uuid = (name: string) => zabbixUuid(`host:${h.product}:${name}`);
  const INFO = `vd.info[${h.product}]`;
  // The product is spelled out: two host templates on one host must not have the same prototype keys. Zabbix
  // wants an LLD macro in a prototype key all the same, so "host" comes from the discovery row.
  const key = (base: string) => `${base}[{#VD.TARGET},${h.product}]`;
  const TAGS = tags(['component', 'versiondrift'], ['product', h.product]);
  const script = HOST_VERSION_SCRIPT.replace('__REGEX__', () => JSON.stringify(h.regex))
    .replace('__PRODUCT__', () => JSON.stringify(h.product))
    .replace('__SOURCE__', () => JSON.stringify(h.source));

  const { items, triggers } = verdictPrototypes({
    template: NAME,
    prefix: h.label,
    subject: h.label,
    key,
    context: '{#VD.PRODUCT}',
    one: 'product',
    contextName: `the product id (${h.product})`,
    itsName: 'the product id',
    tags: tags(['component', 'versiondrift'], ['product', '{#VD.PRODUCT}']),
    rawTags: tags(['component', 'raw'], ['product', '{#VD.PRODUCT}']),
    uuid,
  });
  const generated = feedCheck(NAME, key, h.label, uuid);

  const template = {
    uuid: uuid('template'),
    template: NAME,
    name: NAME,
    description: [
      `How far ${h.label} on this host has drifted from upstream: the installed version, the latest release, the advisories that affect it (CVSS, CISA KEV) and the end of life of its branch — from the VersionDrift feed (https://versiondrift.dev).`,
      '',
      `${
        h.stock
          ? `Link it next to "${h.stock}": the version is read from its item ${h.source}.`
          : `The version is read by the template's own items (${h.source}).`
      } Needs a Zabbix server or proxy that reaches the feed (the VD.FEED.URL macro). Setup and macros: https://github.com/DamirManyapov/versiondrift/tree/main/integrations/zabbix`,
      ...(h.note ? ['', h.note] : []),
    ].join('\n'),
    vendor: { name: 'VersionDrift', version: '8.0-1' },
    groups: [{ name: 'Templates/Applications' }],
    items: [
      {
        uuid: uuid(`item:${INFO}`),
        name: `${h.label}: VersionDrift mapping (raw)`,
        type: 'CALCULATED',
        key: INFO,
        delay: '{$VD.VERSION.INTERVAL}',
        history: '0',
        value_type: 'TEXT',
        params: h.formula,
        description: `${h.source}${h.stock ? ` ("${h.stock}")` : ''}, reduced to product and version. Not supported while the host has no such item or it has no value.`,
        preprocessing: [js(script)],
        tags: tags(['component', 'raw'], ['product', h.product]),
      },
      ...(h.own ?? []).map((item) => ({
        uuid: uuid(`item:${item.key}`),
        name: item.name,
        key: item.key,
        delay: '{$VD.VERSION.INTERVAL}',
        history: '30d',
        value_type: item.text ? 'TEXT' : 'CHAR',
        description: item.description,
        preprocessing: [heartbeat('6h')],
        tags: TAGS,
      })),
      dependent(
        INFO,
        `vd.version[${h.product}]`,
        `${h.label}: Installed version`,
        'CHAR',
        '$.version',
        'The installed version as VersionDrift reads it; empty when the source value does not read as a version.',
        { tags: TAGS },
        uuid,
      ),
      dependent(
        INFO,
        `vd.mapping[${h.product}]`,
        `${h.label}: Version source`,
        'CHAR',
        '$.source',
        'The item the version came from, or "version unknown": then there is no verdict and no problem.',
        { tags: TAGS },
        uuid,
      ),
    ],
    discovery_rules: [
      {
        uuid: uuid('discovery'),
        name: `VersionDrift: ${h.label} verdict`,
        type: 'DEPENDENT',
        key: `vd.discovery[${h.product}]`,
        description: "One row when the version is known: the product's status-table items.",
        item_prototypes: [...items, generated],
        trigger_prototypes: triggers,
        master_item: { key: INFO },
        preprocessing: [js(HOST_DISCOVERY_SCRIPT), heartbeat('1h')],
      },
    ],
    tags: tags(['class', 'software'], ['target', 'versiondrift']),
    macros: hostMacros(h.product, h.majorAlert ?? '1'),
    valuemaps: [
      {
        uuid: uuid(`valuemap:${YES_NO}`),
        name: YES_NO,
        mappings: [
          { value: '0', newvalue: 'No' },
          { value: '1', newvalue: 'Yes' },
        ],
      },
    ],
  };
  return exportOf(template);
}

// SQL Server: several instances on one host, so the instances are discovered and each gets its verdict, as
// containers do.
const SQL = 'microsoft-sql-server';
export const SQL_TEMPLATE = `${T} SQL Server`;
export const SQL_TEMPLATE_FILE = 'template_versiondrift_sql_server.yaml';
const SQL_ROOT = String.raw`HKLM\SOFTWARE\Microsoft\Microsoft SQL Server`;

/** registry.get[…\Instance Names\SQL,values] → one row per instance: its name and its registry id. */
export const SQL_INSTANCES_SCRIPT = String.raw`var list = JSON.parse(value);
var rows = [];
for (var i = 0; i < list.length; i++) {
  var name = String(list[i].name || '');
  var id = String(list[i].data || '');
  if (!name || !/^[0-9A-Za-z_.$#-]+$/.test(id)) continue;
  var row = {};
  row['{' + '#VD.INSTANCE}'] = name;
  row['{' + '#VD.INSTANCE.ID}'] = id;
  rows.push(row);
}
return JSON.stringify(rows);`;

/**
 * Template "VersionDrift SQL Server": the instances from the registry (no MSSQL plugin, no login to the server),
 * the build of each from its Setup key, and the verdict on it — the feed picks the track (CU or GDR line of its
 * year) by the build. Keys are vd.x[<instance>,microsoft-sql-server].
 */
export function sqlServerTemplate(): string {
  const uuid = (name: string) => zabbixUuid(`host:${SQL}:${name}`);
  const DISCOVERY = String.raw`registry.get["${SQL_ROOT}\Instance Names\SQL","values"]`;
  const LEVEL = String.raw`registry.data["${SQL_ROOT}\{#VD.INSTANCE.ID}\Setup","PatchLevel"]`;
  const INSTANCE = 'SQL Server {#VD.INSTANCE}';
  const ik = (base: string) => `${base}[{#VD.INSTANCE},${SQL}]`;
  const key = (base: string) => `${base}[{#VD.INSTANCE},{#VD.PRODUCT}]`;
  const INSTANCE_TAGS = tags(['component', 'versiondrift'], ['instance', '{#VD.INSTANCE}'], ['product', SQL]);
  const script = HOST_VERSION_SCRIPT.replace('__REGEX__', () =>
    JSON.stringify(String.raw`^(\d+\.\d+\.\d+\.\d+)$`),
  )
    .replace('__PRODUCT__', () => JSON.stringify(SQL))
    .replace('__SOURCE__', () => JSON.stringify('registry Setup PatchLevel'));

  const { items, triggers } = verdictPrototypes({
    template: SQL_TEMPLATE,
    prefix: INSTANCE,
    subject: INSTANCE,
    key,
    context: '{#VD.INSTANCE}',
    one: 'instance',
    contextName: 'the instance name (MSSQLSERVER for the default one)',
    tags: tags(['component', 'versiondrift'], ['instance', '{#VD.INSTANCE}'], ['product', '{#VD.PRODUCT}']),
    rawTags: tags(['component', 'raw'], ['instance', '{#VD.INSTANCE}'], ['product', '{#VD.PRODUCT}']),
    uuid,
  });

  const template = {
    uuid: uuid('template'),
    template: SQL_TEMPLATE,
    name: SQL_TEMPLATE,
    description: [
      'How far each Microsoft SQL Server instance on this host has drifted from upstream: the installed build, the latest one of its servicing line (CU or GDR), the advisories that affect it (CVSS, CISA KEV) and the end of life of its version — from the VersionDrift feed (https://versiondrift.dev).',
      '',
      'Instances and builds are read from the registry by the Zabbix agent (registry.get and registry.data: agent 6.2 or newer, checked passively); no login to SQL Server and no MSSQL plugin. Needs a Zabbix server or proxy that reaches the feed (the VD.FEED.URL macro). Setup and macros: https://github.com/DamirManyapov/versiondrift/tree/main/integrations/zabbix',
    ].join('\n'),
    vendor: { name: 'VersionDrift', version: '8.0-1' },
    groups: [{ name: 'Templates/Applications' }],
    discovery_rules: [
      {
        uuid: uuid('discovery:instances'),
        name: 'VersionDrift: SQL Server instances discovery',
        key: DISCOVERY,
        delay: '1h',
        description: 'The SQL Server database engine instances installed on the host, from the registry.',
        item_prototypes: [
          {
            uuid: uuid(`item:${LEVEL}`),
            name: `${INSTANCE}: VersionDrift mapping (raw)`,
            key: LEVEL,
            delay: '{$VD.VERSION.INTERVAL}',
            history: '0',
            value_type: 'TEXT',
            description:
              "The instance's patch level from its Setup key (the build with every installed update), reduced to product and version.",
            preprocessing: [js(script)],
            tags: tags(['component', 'raw'], ['instance', '{#VD.INSTANCE}']),
          },
          dependent(
            LEVEL,
            ik('vd.version'),
            `${INSTANCE}: Installed version`,
            'CHAR',
            '$.version',
            'The installed build as VersionDrift reads it (16.0.4335.5); empty when the patch level does not read as a build.',
            { tags: INSTANCE_TAGS },
            uuid,
          ),
          dependent(
            LEVEL,
            ik('vd.mapping'),
            `${INSTANCE}: Version source`,
            'CHAR',
            '$.source',
            'Where the version came from, or "version unknown": then there is no verdict and no problem.',
            { tags: INSTANCE_TAGS },
            uuid,
          ),
        ],
        preprocessing: [js(SQL_INSTANCES_SCRIPT)],
      },
      {
        uuid: uuid('discovery:verdict'),
        name: 'VersionDrift: verdict on SQL Server {#VD.INSTANCE}',
        type: 'DEPENDENT',
        key: ik('vd.discovery'),
        description: "One row when the instance's build is known: its status-table items.",
        item_prototypes: [...items, feedCheck(SQL_TEMPLATE, key, INSTANCE, uuid)],
        trigger_prototypes: triggers,
        parent_discovery_rule: { key: DISCOVERY },
        master_item: { key: LEVEL },
        preprocessing: [js(HOST_DISCOVERY_SCRIPT), heartbeat('1h')],
      },
    ],
    tags: tags(['class', 'software'], ['target', 'versiondrift']),
    macros: hostMacros('MSSQLSERVER', '1', 'instance', 'for one instance'),
    valuemaps: [
      {
        uuid: uuid(`valuemap:${YES_NO}`),
        name: YES_NO,
        mappings: [
          { value: '0', newvalue: 'No' },
          { value: '1', newvalue: 'Yes' },
        ],
      },
    ],
  };
  return exportOf(template);
}
