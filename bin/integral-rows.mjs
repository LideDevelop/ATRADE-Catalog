import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
import jpeg from 'jpeg-js'
import decoder from 'jpeg-js/package.json' with { type: 'json' }
import { makeHashes } from '../src/vision/integral-layout.ts'
import { describeRegions } from '../src/vision/integral-regions.ts'
import { digest } from './incremental.ts'
import { algorithm, atomic, hashBytes, isHash, readOptional, rowBytes } from './integral-blocks.mjs'

const inputs = ['descriptor.ts', 'integral-layout.ts', 'integral-regions.ts']
export const fingerprint = digest(JSON.stringify({
  algorithm, jpeg: decoder.version,
  sources: await Promise.all(inputs.map(async name => {
    const source = await readFile(new URL('../src/vision/' + name, import.meta.url), 'utf8')
    return digest(source.replace(/\r\n/g, '\n'))
  })),
}))
export const integralReceiptName = (key, printing, source) =>
  digest(JSON.stringify([fingerprint, key, printing, source])) + '.json'

export function describe(image, view) {
  const decoded = jpeg.decode(image, { useTArray: true, maxResolutionInMP: 9, maxMemoryUsageInMB: 64 })
  const bytes = Buffer.alloc(rowBytes)
  makeHashes(decoded, view).bits.forEach((word, i) => bytes.writeUInt32LE(word, i * 4))
  bytes.set(describeRegions(decoded, view), hashBytes)
  return bytes
}

export function receipt(key, printing, source, jpegSha, bytes) {
  const row = { key, printing, source, jpegSha, data: bytes.toString('base64') }
  return { ...row, seal: digest(JSON.stringify(row)) }
}

function readReceipt(value) {
  const { seal, key, printing, source, jpegSha, data } = value
  assert(typeof key === 'string' && typeof printing === 'string' &&
    (source === null || isHash(source)) && isHash(jpegSha) && typeof data === 'string')
  assert.equal(seal, digest(JSON.stringify({ key, printing, source, jpegSha, data })))
  const bytes = Buffer.from(data, 'base64')
  assert.equal(bytes.length, rowBytes)
  return { key, printing, source, jpegSha, bytes }
}

export async function saveState(directory, catalog, rows) {
  const data = gzipSync(JSON.stringify({ format: 1, fingerprint, catalog, rows }), { level: 6 })
  const sha256 = digest(data)
  const file = join(directory, sha256 + '-integral-state.json.gz')
  await mkdir(directory, { recursive: true })
  if (!data.equals(await readOptional(file) ?? Buffer.alloc(0))) await atomic(file, data)
  return { file, sha256, bytes: data.length }
}

export async function readState(file, catalog) {
  if (!file) return new Map()
  const data = await readFile(file)
  assert.equal(digest(data), /([0-9a-f]{64})-integral-state\.json\.gz$/.exec(file)?.[1],
    'O estado integral deve manter seu nome por hash.')
  const state = JSON.parse(gunzipSync(data, { maxOutputLength: 128 * 1024 * 1024 }))
  assert.equal(state.format, 1)
  assert.equal(state.fingerprint, fingerprint, 'O estado usa outra versão do descritor.')
  if (catalog) assert.equal(state.catalog, catalog, 'O recibo não corresponde ao catálogo ativo.')
  const rows = state.rows.map(readReceipt)
  const byKey = new Map(rows.map(row => [row.key, row]))
  assert.equal(byKey.size, rows.length, 'O estado tem chaves de arte repetidas.')
  return byKey
}

export async function generateRows(base, references, { prior, caches, cache, maxNew, coverage, reconciled = new Set() }) {
  const entries = [...base.groups]
  const rows = new Array(entries.length).fill(null)
  const counts = { sameSource: 0, sameJpeg: 0, resumed: 0, generated: 0, removed: 0, newGroup: 0, unindexed: 0 }
  const blocked = []
  const known = new Set()
  const seeds = join(cache, 'row-receipts')
  await mkdir(seeds, { recursive: true })
  for (const [i, [key, { group, art }]] of entries.entries()) {
    const before = prior.get(key)
    const stamp = references.references[key]
    const indexed = art.some(Boolean)
    if (!indexed) {
      if (stamp || before && !coverage?.absent.has(key) && !reconciled.has(key)) blocked.push({ key, reason: 'indexed-group-lost' })
      counts.unindexed++
      continue
    }
    const [printing, source] = stamp ?? []
    const ordinal = group.links.findIndex(link => link.printing === printing) + 1
    if (!ordinal || ordinal > 65535 || !isHash(source) || references.provisionalUrls.has(source)) {
      blocked.push({ key, reason: 'unverified-reference' })
      continue
    }
    known.add(key)
    if (!before) counts.newGroup++
    let image
    for (const directory of caches) {
      image = await readOptional(join(directory, source + '.jpg'))
      if (image) break
    }
    const jpegSha = image && digest(image)
    if (before && before.source === source && before.printing === printing && (!jpegSha || before.jpegSha === jpegSha)) {
      rows[i] = { ...before, ordinal }
      counts.sameSource++
      continue
    }
    if (before && jpegSha && jpegSha === before.jpegSha) {
      rows[i] = { ...before, printing, source, ordinal }
      counts.sameJpeg++
      continue
    }
    const path = join(seeds, integralReceiptName(key, printing, source))
    let row
    const saved = await readOptional(path)
    if (saved) {
      try {
        const entry = readReceipt(JSON.parse(saved))
        if (entry.key === key && entry.printing === printing && entry.source === source &&
          (!jpegSha || entry.jpegSha === jpegSha)) row = entry
      } catch { /* Rebuild a corrupt local receipt from the verified input JPEG. */ }
    }
    if (row) {
      rows[i] = { ...row, ordinal }
      counts.resumed++
      continue
    }
    if (!image || image.length > 3 * 1024 * 1024) {
      blocked.push({ key, reason: image ? 'jpeg-limit' : 'jpeg-unavailable', printing, source })
      continue
    }
    if (counts.generated >= maxNew) {
      blocked.push({ key, reason: 'generation-budget', printing, source })
      continue
    }
    let bytes
    try { bytes = describe(image, group.view) }
    catch { blocked.push({ key, reason: 'jpeg-decode', printing, source }); continue }
    await atomic(path, JSON.stringify(receipt(key, printing, source, jpegSha, bytes)))
    rows[i] = { key, printing, source, jpegSha, bytes, ordinal }
    counts.generated++
  }
  for (const key of Object.keys(references.references)) {
    if (!known.has(key) && !base.groups.has(key)) blocked.push({ key, reason: 'orphan-reference' })
  }
  for (const [key, before] of prior) {
    if (base.groups.has(key) || coverage?.remapped.has(key) || reconciled.has(key)) continue
    if (base.printings.has(before.printing)) blocked.push({ key, reason: 'removed-group-printing-still-present' })
    else counts.removed++
  }
  return { rows, counts, blocked }
}
