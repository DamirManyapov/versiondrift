import { parse as parseJs } from 'acorn';
import type { Images, StatusTable } from '@versiondrift/schema';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  HOST_PRODUCTS,
  hostTemplate,
  hostTemplateFile,
  sqlServerTemplate,
  ZABBIX_PARAMS_LIMIT,
  zabbixTemplate,
} from '../src/zabbix.ts';

const images: Images = {
  formatVersion: '1.5',
  generatedAt: '2000-01-01T00:00:00Z',
  images: {
    'n8nio/n8n': { product: 'n8n', tag: '^v?(\\d+\\.\\d+\\.\\d+)(?!.*[-.](?:alpha|beta|rc)[.\\d]*(?:-|$))' },
    postgres: {
      product: 'postgresql',
      env: { name: 'PG_VERSION', regex: '^(\\d+\\.\\d+)' },
      tag: '^(\\d+\\.\\d+)(?:-|$)',
    },
    traefik: { product: 'traefik', label: { name: 'org.opencontainers.image.version' } },
  },
};

type Obj = Record<string, unknown>;
const doc = parse(zabbixTemplate(images)) as {
  zabbix_export: { version: string; templates: (Obj & { items: Obj[]; discovery_rules: Obj[] })[] };
};
const template = doc.zabbix_export.templates[0]!;
const rules = template.discovery_rules as (Obj & { item_prototypes: Obj[]; trigger_prototypes?: Obj[] })[];
const allItems = [...template.items, ...rules.flatMap((r) => r.item_prototypes)];

const scriptOf = (item: Obj | undefined) => {
  const step = (item?.preprocessing as { type: string; parameters: string[] }[]).find(
    (p) => p.type === 'JAVASCRIPT',
  );
  return step!.parameters[0]!;
};
const itemByKey = (key: string) => allItems.find((i) => i.key === key);
const MAPPING = scriptOf(itemByKey('docker.container_info[{#NAME},full]'));
const DISCOVERY = scriptOf(rules[1]);
const STATUS = scriptOf(itemByKey('vd.status.get[{#NAME},{#VD.PRODUCT}]'));
const CONTAINERS = scriptOf(rules[0]);

/** Runs a preprocessing script as Zabbix does: the body of a function of `value`, macros already resolved. */
function run(script: string, value: string, macros: Record<string, string> = {}): unknown {
  let body = script;
  for (const [macro, v] of Object.entries({ '{$VD.IMAGES}': '{}', ...macros }))
    body = body.split(macro).join(v);
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const fn = new Function('value', body) as (value: string) => string;
  return JSON.parse(fn(value));
}

const container = (image: string, extra: Obj = {}) =>
  JSON.stringify({
    Id: 'abc',
    Name: '/app',
    Config: { Image: image, Env: ['PATH=/usr/bin'], Labels: {}, ...extra },
  });

describe('Zabbix template', () => {
  it('imports into Zabbix 8.0: v4 uuids, unique, preprocessing within the 64 KB limit, ES5 scripts', () => {
    expect(doc.zabbix_export.version).toBe('8.0');
    const uuids: string[] = [];
    const walk = (o: unknown): void => {
      if (Array.isArray(o)) o.forEach(walk);
      else if (o && typeof o === 'object') {
        const uuid = (o as Obj).uuid;
        if (typeof uuid === 'string') uuids.push(uuid);
        Object.values(o).forEach(walk);
      }
    };
    walk(doc);
    expect(uuids.length).toBeGreaterThan(30);
    expect(new Set(uuids).size).toBe(uuids.length);
    for (const uuid of uuids) expect(uuid).toMatch(/^[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$/);

    for (const item of [...allItems, ...rules]) {
      for (const step of (item.preprocessing ?? []) as { type: string; parameters: string[] }[]) {
        expect(Buffer.byteLength(step.parameters.join('\n'))).toBeLessThan(ZABBIX_PARAMS_LIMIT);
        if (step.type !== 'JAVASCRIPT') continue;
        // Duktape runs ES5: no let/const, arrow functions, template literals.
        const body = step.parameters[0]!.split('{$VD.IMAGES}').join('{}');
        expect(() => parseJs(`(function (value) {\n${body}\n})`, { ecmaVersion: 5 })).not.toThrow();
      }
    }
  });

  it('keeps one-item triggers in their item and the others in the discovery rule', () => {
    const keysIn = (expression: string) =>
      [...expression.matchAll(/\/VersionDrift\/([^[,)]+(?:\[[^\]]*\])?)/g)].map((m) => m[1]);
    for (const item of allItems)
      for (const trigger of [
        ...((item.triggers ?? []) as Obj[]),
        ...((item.trigger_prototypes ?? []) as Obj[]),
      ])
        expect(new Set(keysIn(trigger.expression as string))).toEqual(new Set([item.key]));
    const multi = rules.flatMap((r) => r.trigger_prototypes ?? []);
    expect(multi.length).toBe(6);
    for (const trigger of multi)
      expect(new Set(keysIn(trigger.expression as string)).size).toBeGreaterThan(1);
  });

  it("gives the product discovery's prototypes keys with its own macro", () => {
    // Zabbix resolves the parent's {#NAME} first and refuses a nested prototype whose key has no LLD macro left.
    const nested = rules[1]!.item_prototypes.map((i) => i.key as string);
    expect(nested.length).toBeGreaterThan(10);
    for (const key of nested) expect(key).toContain('{#VD.PRODUCT}');
    for (const trigger of rules[1]!.trigger_prototypes ?? [])
      for (const m of (trigger.expression as string).matchAll(/\/VersionDrift\/([^(]+?\])/g))
        expect(nested).toContain(m[1]);
  });

  it('names containers without the slash the agent gives them', () => {
    expect(run(CONTAINERS, '[{"{#ID}":"abc","{#NAME}":"/n8n"}]')).toEqual([
      { '{#ID}': 'abc', '{#NAME}': '/n8n', '{#VD.CONTAINER}': 'n8n' },
    ]);
    expect(run(CONTAINERS, '{"data":[{"{#NAME}":"/db"}]}')).toEqual([
      { '{#NAME}': '/db', '{#VD.CONTAINER}': 'db' },
    ]);
  });

  it('uses keys of its own next to "Docker by Zabbix agent 2"', () => {
    const keys = [...allItems, ...rules].map((i) => i.key as string);
    expect(keys).not.toContain('docker.containers');
    expect(keys).not.toContain('docker.containers.discovery[false]');
    expect(keys).not.toContain('docker.container_info["{#NAME}",full]');
    expect(keys).toContain('docker.containers.discovery["false"]');
    // Its environment is never stored.
    expect(itemByKey('docker.container_info[{#NAME},full]')?.history).toBe('0');
  });
});

describe('mapping script', () => {
  it('reads the version from the tag', () => {
    expect(run(MAPPING, container('docker.io/n8nio/n8n:2.44.6'))).toEqual({
      image: 'docker.io/n8nio/n8n:2.44.6',
      name: 'n8nio/n8n',
      product: 'n8n',
      version: '2.44.6',
      source: 'tag',
    });
    expect(run(MAPPING, container('n8nio/n8n:2.44.6@sha256:0123'))).toMatchObject({ version: '2.44.6' });
    expect(run(MAPPING, container('n8nio/n8n:2.45.0-rc.1'))).toMatchObject({ source: 'version unknown' });
  });

  it('reads one environment variable, and returns nothing else of the environment', () => {
    const value = container('postgres:17', {
      Env: ['POSTGRES_PASSWORD=s3cret', 'PG_VERSION=17.2-1.pgdg120+1', 'PG_MAJOR=17'],
    });
    const out = run(MAPPING, value);
    expect(out).toEqual({
      image: 'postgres:17',
      name: 'postgres',
      product: 'postgresql',
      version: '17.2',
      source: 'env PG_VERSION',
    });
    expect(JSON.stringify(out)).not.toContain('s3cret');
  });

  it('prefers the image label to a floating tag, and says when there is no version', () => {
    const labelled = container('traefik:latest', {
      Labels: { 'org.opencontainers.image.version': 'v3.5.2' },
    });
    expect(run(MAPPING, labelled)).toMatchObject({
      product: 'traefik',
      version: '3.5.2',
      source: 'label org.opencontainers.image.version',
    });
    expect(run(MAPPING, container('traefik:latest'))).toMatchObject({
      product: 'traefik',
      version: '',
      source: 'version unknown',
    });
    expect(run(MAPPING, container('traefik:3.5.2'))).toMatchObject({ version: '3.5.2', source: 'tag' });
  });

  it('says when the image is not mapped, and maps images of your own from the macro', () => {
    expect(run(MAPPING, container('registry.example.com/team/n8n:2.44.6'))).toMatchObject({
      product: '',
      source: 'image not mapped',
    });
    const macros = { '{$VD.IMAGES}': '{"registry.example.com/team/n8n": "n8n"}' };
    expect(run(MAPPING, container('registry.example.com/team/n8n:2.44.6'), macros)).toMatchObject({
      product: 'n8n',
      version: '2.44.6',
      source: 'custom mapping: tag',
    });
  });

  it('feeds the product discovery only when product and version are known', () => {
    const mapped = JSON.stringify(run(MAPPING, container('n8nio/n8n:2.44.6')));
    expect(run(DISCOVERY, mapped)).toEqual([
      { '{#VD.PRODUCT}': 'n8n', '{#VD.VERSION}': '2.44.6', '{#VD.IMAGE}': 'n8nio/n8n' },
    ]);
    expect(run(DISCOVERY, JSON.stringify(run(MAPPING, container('traefik:latest'))))).toEqual([]);
  });
});

describe('host templates (software on the host itself)', () => {
  const routeros = HOST_PRODUCTS.find((h) => h.product === 'routeros')!;
  const host = (
    parse(hostTemplate(routeros)) as {
      zabbix_export: { templates: (Obj & { items: Obj[]; discovery_rules: typeof rules })[] };
    }
  ).zabbix_export.templates[0]!;
  const rule = host.discovery_rules[0]!;
  const uuidsOf = (o: unknown, out: string[] = []): string[] => {
    if (Array.isArray(o)) o.forEach((x) => uuidsOf(x, out));
    else if (o && typeof o === 'object') {
      if (typeof (o as Obj).uuid === 'string') out.push((o as Obj).uuid as string);
      Object.values(o).forEach((x) => uuidsOf(x, out));
    }
    return out;
  };

  it('has ids of its own, so it imports next to the container template', () => {
    const own = uuidsOf(host);
    expect(new Set(own).size).toBe(own.length);
    const containers = new Set(uuidsOf(template));
    expect(own.filter((u) => containers.has(u))).toEqual([]);
    expect(host.name).toBe('VersionDrift RouterOS');
  });

  it("gives the verdict the container template's items under keys that cannot clash with a container's", () => {
    const base = (key: string) => key.replace(/\[.*$/, '');
    const hostKeys = rule.item_prototypes.map((i) => i.key as string);
    for (const key of hostKeys) expect(key).toMatch(/\[\{#VD\.TARGET\},routeros\]$/);
    const containerKeys = rules[1]!.item_prototypes.map((i) => base(i.key as string));
    expect(hostKeys.map(base)).toEqual([...containerKeys, 'vd.generated']);
    // Every key of the template is its own: none of the container template's, so both link to one host.
    const all = [...host.items, ...rule.item_prototypes, rule].map((i) => i.key);
    const taken = new Set([...allItems, ...rules].map((i) => i.key));
    expect(all.filter((k) => taken.has(k))).toEqual([]);
    for (const trigger of rule.trigger_prototypes ?? [])
      expect(trigger.expression).toContain('/VersionDrift RouterOS/vd.');
  });

  it('reads the version from the stock item and gives no verdict row when it is not a version', () => {
    const info = host.items.find((i) => i.key === 'vd.info[routeros]')!;
    expect(info).toMatchObject({ type: 'CALCULATED', params: 'last(//system.sw.os[mtxrLicVersion.0])' });
    const script = scriptOf(info);
    expect(() => parseJs(script, { ecmaVersion: 5, allowReturnOutsideFunction: true })).not.toThrow();
    expect(run(script, '7.24.8')).toEqual({
      product: 'routeros',
      version: '7.24.8',
      source: 'system.sw.os[mtxrLicVersion.0]',
    });
    expect(run(script, ' 7.26rc1 ')).toMatchObject({ version: '7.26rc1' });
    expect(run(script, '6.49.24 (long-term)')).toMatchObject({ version: '6.49.24' });
    const unknown = run(script, 'RouterOS');
    expect(unknown).toEqual({ product: 'routeros', version: '', source: 'version unknown' });
    const discovery = scriptOf(rule);
    expect(run(discovery, JSON.stringify(run(script, '7.24.8')))).toEqual([
      { '{#VD.PRODUCT}': 'routeros', '{#VD.VERSION}': '7.24.8', '{#VD.TARGET}': 'host' },
    ]);
    expect(run(discovery, JSON.stringify(unknown))).toEqual([]);
  });

  it('gives every host template keys, ids and a file of its own, so several link to one host', () => {
    const seen = new Set<string>([...allItems, ...rules].map((i) => i.key as string));
    const ids = new Set(uuidsOf(template));
    const files = new Set<string>();
    for (const h of HOST_PRODUCTS) {
      const t = (parse(hostTemplate(h)) as { zabbix_export: { templates: (typeof host)[] } }).zabbix_export
        .templates[0]!;
      const keys = [...t.items, ...t.discovery_rules, ...t.discovery_rules[0]!.item_prototypes].map(
        (i) => i.key as string,
      );
      for (const key of keys) {
        expect(seen.has(key), key).toBe(false);
        seen.add(key);
      }
      for (const id of uuidsOf(t)) {
        expect(ids.has(id), `${h.product} ${id}`).toBe(false);
        ids.add(id);
      }
      for (const item of [...t.items, ...t.discovery_rules[0]!.item_prototypes])
        for (const step of (item.preprocessing ?? []) as { type: string; parameters: string[] }[])
          if (step.type === 'JAVASCRIPT')
            expect(() =>
              parseJs(step.parameters[0]!, { ecmaVersion: 5, allowReturnOutsideFunction: true }),
            ).not.toThrow();
      files.add(hostTemplateFile(h));
    }
    expect(files.size).toBe(HOST_PRODUCTS.length);
  });

  it('reads Windows Server, Debian and the Zabbix agent as the feed writes their versions', () => {
    const versionOf = (product: string, value: string) => {
      const h = HOST_PRODUCTS.find((p) => p.product === product)!;
      const t = (parse(hostTemplate(h)) as { zabbix_export: { templates: (typeof host)[] } }).zabbix_export
        .templates[0]!;
      const out = run(scriptOf(t.items.find((i) => i.key === `vd.info[${product}]`)), value);
      return (out as { version: string }).version;
    };
    expect(versionOf('windows-server', '14393.9611')).toBe('14393.9611');
    expect(versionOf('windows-server', '17763.')).toBe('');
    expect(versionOf('debian', '13.2\n')).toBe('13.2');
    expect(versionOf('debian', 'trixie/sid')).toBe('');
    expect(versionOf('zabbix', '7.2.2')).toBe('7.2.2');
    const pkg =
      '[{"name":"pve-manager","manager":"dpkg","version":"9.2.20","size":3907584,"arch":"all","buildtime":{"timestamp":0,"value":""}}]';
    expect(versionOf('proxmox-ve', pkg)).toBe('9.2.20');
    expect(versionOf('proxmox-ve', '[]')).toBe('');
  });

  it('discovers SQL Server instances and gives each its verdict under its own name', () => {
    const sql = (parse(sqlServerTemplate()) as { zabbix_export: { templates: (typeof host)[] } })
      .zabbix_export.templates[0]!;
    const [instances, verdict] = sql.discovery_rules;
    const own = uuidsOf(sql);
    expect(new Set(own).size).toBe(own.length);
    const others = new Set(
      [template, ...HOST_PRODUCTS.map((h) => parse(hostTemplate(h)) as Obj)].flatMap((t) => uuidsOf(t)),
    );
    expect(own.filter((u) => others.has(u))).toEqual([]);

    const registry = JSON.stringify([
      {
        fullkey: 'HKLM\\…\\SQL',
        lastsubkey: 'SQL',
        name: 'MSSQLSERVER',
        data: 'MSSQL16.MSSQLSERVER',
        type: 'REG_SZ',
      },
      {
        fullkey: 'HKLM\\…\\SQL',
        lastsubkey: 'SQL',
        name: 'REPORTS',
        data: 'MSSQL15.REPORTS',
        type: 'REG_SZ',
      },
      { name: 'BAD', data: 'x\\..\\y' },
    ]);
    expect(run(scriptOf(instances), registry)).toEqual([
      { '{#VD.INSTANCE}': 'MSSQLSERVER', '{#VD.INSTANCE.ID}': 'MSSQL16.MSSQLSERVER' },
      { '{#VD.INSTANCE}': 'REPORTS', '{#VD.INSTANCE.ID}': 'MSSQL15.REPORTS' },
    ]);
    const level = instances!.item_prototypes[0]!;
    expect(level.key).toContain('{#VD.INSTANCE.ID}\\Setup","PatchLevel"]');
    const mapping = run(scriptOf(level), '16.0.4335.5');
    expect(mapping).toMatchObject({ product: 'microsoft-sql-server', version: '16.0.4335.5' });
    expect(run(scriptOf(level), '16.0')).toMatchObject({ version: '', source: 'version unknown' });
    expect(run(scriptOf(verdict), JSON.stringify(mapping))).toEqual([
      { '{#VD.PRODUCT}': 'microsoft-sql-server', '{#VD.VERSION}': '16.0.4335.5', '{#VD.TARGET}': 'host' },
    ]);
    for (const item of verdict!.item_prototypes)
      expect(item.key).toMatch(/\[\{#VD\.INSTANCE\},\{#VD\.PRODUCT\}\]$/);
    expect(verdict).toMatchObject({
      master_item: { key: level.key },
      parent_discovery_rule: { key: instances!.key },
    });
  });

  it('keeps "new major" quiet by default where tracks are channels', () => {
    const macros = host.macros as { macro: string; value: string }[];
    expect(macros.find((m) => m.macro === '{$VD.MAJOR.ALERT}')!.value).toBe('0');
  });
});

describe('status script', () => {
  const verdict = {
    status: 'critical',
    track: '2',
    latestInTrack: '2.50.8',
    newerInTrack: 28,
    otherTrackNewer: true,
    eol: false,
    eolDate: null,
    eolSoon: false,
    maxCvss: 8.7,
    kev: false,
    kevIds: [],
    vulns: { total: 19, critical: 0, high: 5, medium: 14, low: 0, unknown: 0 },
    worst: {
      id: 'GHSA-9p7v-45m2-wxgj',
      severity: 'high',
      cvss: 8.7,
      kev: false,
      url: 'https://github.com/n8n-io/n8n/security/advisories/GHSA-9p7v-45m2-wxgj',
      fixedIn: '2.47.0',
    },
    others: ['GHSA-a', 'GHSA-b'],
  } satisfies StatusTable['versions'][string];
  const table: StatusTable = {
    formatVersion: '1.5',
    generatedAt: '2026-12-08T02:00:00Z',
    product: 'n8n',
    stale: false,
    lastSuccessAt: '2026-12-08T02:00:00Z',
    latest: '3.4.5',
    tracks: { '2': '2.50.8', '3': '3.4.5' },
    criticalCvss: 7,
    versions: { '2.44.6': verdict },
  };

  it('picks the verdict on the container version', () => {
    expect(run(STATUS, JSON.stringify(table), { '{#VD.VERSION}': '2.44.6' })).toEqual({
      generatedAt: Date.parse('2026-12-08T02:00:00Z') / 1000,
      stale: 0,
      version: '2.44.6',
      latest: '3.4.5',
      status: 'critical',
      track: '2',
      latestInTrack: '2.50.8',
      newerInTrack: 28,
      newMajor: 1,
      eol: 0,
      eolDate: '',
      maxCvss: 8.7,
      kev: 0,
      vulns: verdict.vulns,
      worst:
        'GHSA-9p7v-45m2-wxgj (high, CVSS 8.7, fixed in 2.47.0) https://github.com/n8n-io/n8n/security/advisories/GHSA-9p7v-45m2-wxgj',
      others: 'GHSA-a, GHSA-b',
    });
  });

  it('counts the days to the end of life of the branch, when it is known', () => {
    const withEol = (eolDate: string) =>
      JSON.stringify({ ...table, versions: { '2.44.6': { ...verdict, eolDate } } });
    const days = Math.ceil((Date.parse('2029-11-08T00:00:00Z') - Date.now()) / 86_400_000);
    expect(run(STATUS, withEol('2029-11-08'), { '{#VD.VERSION}': '2.44.6' })).toMatchObject({
      eolDate: '2029-11-08',
      eolDays: days,
    });
    expect(run(STATUS, withEol('2020-01-01'), { '{#VD.VERSION}': '2.44.6' })).toMatchObject({ eolDays: 0 });
    expect(run(STATUS, JSON.stringify(table), { '{#VD.VERSION}': '2.44.6' })).not.toHaveProperty('eolDays');
  });

  it('says when the feed has no such version, with every field present', () => {
    expect(run(STATUS, JSON.stringify(table), { '{#VD.VERSION}': '2.44.7-custom' })).toMatchObject({
      status: 'version not in feed',
      newerInTrack: 0,
      maxCvss: 0,
      kev: 0,
      vulns: { total: 0 },
      worst: '',
    });
  });
});
