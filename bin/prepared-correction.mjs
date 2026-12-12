import { readFile } from 'node:fs/promises';
import { gunzipSync, gzipSync } from 'node:zlib';
import { PACK_MAGIC, validateManifest } from '../src/catalog/types.ts';
import { readPackage } from '../src/catalog/publication.ts';
import { ART_BYTES } from '../src/vision/descriptor.ts';
import { digest, readIndex } from './incremental.ts';
import provisional from './provisional-reference-urls.json' with { type: 'json' };

export async function restorePreparedCorrection(base, from, additionalProvisionalUrls) {
  const original = await readFile(base.file);
  if (digest(original) !== from.sha256) throw new Error('O pacote ativo não é a base da correção preparada.');
  const { manifest, offsets } = await readPackage(new Blob([original]));
  if (manifest.version !== from.version || manifest.coverage !== 'full') {
    throw new Error('A correção exige a versão completa da base verificada.');
  }
  const { references, provisionalUrls } = await readIndex(base.indexFile, manifest.version);
  const blocked = new Set([...provisional.urlSha256, ...provisionalUrls, ...additionalProvisionalUrls]);
  const retained = Object.create(null);
  const parts = [];
  const resources = [];
  const preserved = new Set();
  const affected = new Set();
  let pending;
  let corrected = 0;
  for (const resource of manifest.resources) {
    const offset = offsets.get(resource.sha256);
    let bytes = original.subarray(offset, offset + resource.bytes);
    if (resource.kind === 'groups') {
      const groups = JSON.parse(gunzipSync(bytes));
      const correctedRows = [];
      for (const [row, group] of groups.entries()) {
        const key = group.id + ':' + group.view;
        const stamp = references[key];
        if (!stamp) continue;
        if (!blocked.has(stamp[1])) {
          retained[key] = stamp;
          continue;
        }
        correctedRows.push(row);
        for (const link of group.links) delete link.frame;
      }
      pending = { groups, correctedRows };
      if (correctedRows.length) bytes = gzipSync(JSON.stringify(groups));
    } else if (resource.kind === 'visual') {
      const { groups, correctedRows } = pending;
      const rowsToClear = new Set(correctedRows);
      if (rowsToClear.size) bytes = Buffer.from(bytes);
      groups.forEach((group, row) => {
        const start = row * ART_BYTES;
        if (!bytes.subarray(start, start + ART_BYTES).some(Boolean)) {
          if (rowsToClear.has(row)) throw new Error('Referência provisória sem descritor correspondente na base.');
          return;
        }
        const printings = rowsToClear.has(row) ? affected : preserved;
        for (const link of group.links) printings.add(link.printing);
        if (rowsToClear.has(row)) bytes.fill(0, start, start + ART_BYTES);
      });
      corrected += rowsToClear.size;
      pending = undefined;
    }
    resources.push({ ...resource, bytes: bytes.length, sha256: digest(bytes) });
    parts.push(bytes);
  }
  if (corrected !== from.corrected || [...affected].some(printing => !preserved.has(printing))) {
    throw new Error('A correção divergiu da contagem aprovada ou reduziria a cobertura das impressões.');
  }
  const next = validateManifest({ ...manifest, version: 'full-' + digest(JSON.stringify(resources)).slice(0, 16),
    counts: { ...manifest.counts, indexed: manifest.counts.indexed - corrected }, resources });
  const serialized = Buffer.from(JSON.stringify(next));
  const header = Buffer.alloc(12);
  header.write(PACK_MAGIC);
  header.writeUInt32LE(serialized.length, 8);
  const archive = Buffer.concat([header, serialized, ...parts]);
  const index = gzipSync(JSON.stringify({ catalogVersion: next.version, references: retained,
    provisionalUrls: [...new Set([...provisionalUrls, ...additionalProvisionalUrls])].sort() }));
  if (Object.keys(retained).length !== next.counts.indexed) throw new Error('Índice incremental com contagem divergente.');
  const sha256 = digest(archive);
  const indexSha = digest(index);
  const publication = { format: 1, engine: next.engine, catalog: next,
    package: { url: `${next.version}-${sha256.slice(0, 12)}.atrade`, bytes: archive.length, sha256 },
    incremental: { url: `${next.version}-${indexSha.slice(0, 12)}-references.json.gz`, bytes: index.length, sha256: indexSha } };
  return { archive, index, publication };
}
