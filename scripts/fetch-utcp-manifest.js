#!/usr/bin/env node
/**
 * Download the UTCP manifest of a Simplifier instance into manifest/utcp.json.
 *
 *   SIMPLIFIER_BASE_URL=https://myinstance.simplifier.io pnpm run utcp:refresh
 *
 * The manifest is public (no authentication needed). The bundled copy is used at runtime
 * unless SIMPLIFIER_UTCP_MANIFEST_PATH or SIMPLIFIER_UTCP_REFRESH=true is set.
 */
import { createHash } from 'crypto';
import { mkdir, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

dotenv.config();

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const baseUrl = (process.argv[2] || process.env.SIMPLIFIER_BASE_URL || '').replace(/\/+$/, '');
if (!baseUrl) {
  console.error('Usage: SIMPLIFIER_BASE_URL=https://<instance> pnpm run utcp:refresh  (or pass the URL as argument)');
  process.exit(1);
}

const source = `${baseUrl}/.well-known/utcp`;
const response = await fetch(source, { headers: { Accept: 'application/json' } });
if (!response.ok) {
  console.error(`Fetching ${source} failed: HTTP ${response.status}`);
  process.exit(1);
}
const text = await response.text();
const manual = JSON.parse(text);
if (!Array.isArray(manual.tools)) {
  console.error(`${source} is not a UTCP manual (no tools array)`);
  process.exit(1);
}

const target = process.env.SIMPLIFIER_UTCP_MANIFEST_PATH || join(projectRoot, 'manifest', 'utcp.json');
await mkdir(dirname(target), { recursive: true });
await writeFile(target, text);
await writeFile(target.replace(/\.json$/, '.meta.json'), JSON.stringify({
  source,
  fetchedAt: new Date().toISOString(),
  sha256: createHash('sha256').update(text).digest('hex'),
  toolCount: manual.tools.length,
  utcpVersion: manual.utcp_version,
}, null, 2) + '\n');
console.log(`Saved ${manual.tools.length} tools (UTCP ${manual.utcp_version}) from ${source} to ${target}`);
