import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { error } from '@sveltejs/kit';
import { statusTable } from '@versiondrift/core';
import { FeedIndex, FeedProduct } from '@versiondrift/schema';
import { feedDir } from '$lib/server/feed-sync';
import { mode } from '$lib/server/storage';
import type { RequestHandler } from './$types';

const STATUS = /^v1\/status\/([a-z0-9][a-z0-9-]*)\.json$/;

/**
 * v1/status/<id>.json (docs/03), computed from the verified product file rather than mirrored: the index does not
 * sign the tables. Kept per product file and day, since end of life depends on the date.
 */
const tables = new Map<string, { key: string; body: Buffer }>();

async function statusFile(root: string, id: string): Promise<Buffer | undefined> {
  let productText: string;
  let indexText: string;
  try {
    [productText, indexText] = await Promise.all([
      readFile(path.join(root, 'v1/products', `${id}.json`), 'utf8'),
      readFile(path.join(root, 'v1/index.json'), 'utf8'),
    ]);
  } catch {
    return undefined;
  }
  const now = new Date();
  const index = FeedIndex.parse(JSON.parse(indexText));
  const key = `${createHash('sha256').update(productText).digest('hex')}:${index.generatedAt}:${now.toISOString().slice(0, 10)}`;
  const cached = tables.get(id);
  if (cached?.key === key) return cached.body;
  // The feed's date, not this request's: a client watching for a stale feed sees a mirror that stopped syncing too.
  const table = {
    ...statusTable(FeedProduct.parse(JSON.parse(productText)), now),
    generatedAt: index.generatedAt,
  };
  const body = Buffer.from(JSON.stringify(table));
  tables.set(id, { key, body });
  return body;
}

// The verified local feed mirror, for this instance's browsers and its own server-side loads.
export const GET: RequestHandler = async ({ params, request }) => {
  if (mode() !== 'selfhosted') error(404, 'Not found');
  const root = feedDir();
  const file = path.resolve(root, params.path);
  if (!file.startsWith(root + path.sep) || (!file.endsWith('.json') && !file.endsWith('.minisig')))
    error(404, 'Not found');
  let body: Buffer;
  const status = STATUS.exec(params.path);
  if (status) {
    const table = await statusFile(root, status[1]!);
    if (!table) error(404, 'Not found');
    body = table;
  } else {
    try {
      body = await readFile(file);
    } catch {
      if (params.path === 'v1/index.json')
        error(503, 'The feed has not been synced yet; try again in a minute');
      error(404, 'Not found');
    }
  }
  const etag = `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"`;
  const headers = {
    etag,
    'content-type': file.endsWith('.json') ? 'application/json' : 'text/plain',
    'cache-control': 'no-cache',
    // Public data, like feed.versiondrift.dev: other apps (and the e2e public site) may read it.
    'access-control-allow-origin': '*',
    'access-control-expose-headers': 'ETag',
  };
  if (request.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers });
  return new Response(new Uint8Array(body), { headers });
};
