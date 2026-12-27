import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { gzipSync, gunzipSync } from 'node:zlib'
import { digest } from './incremental.ts'

export const algorithm = '2c-layout-regions-v1'
export const hashBytes = 40
export const featureBytes = 195
export const rowBytes = hashBytes + featureBytes
export const chunkSize = 256
export const isHash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)

export async function readOptional(path) {
  try { return await readFile(path) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}

export async function atomic(path, bytes) {
  const pending = path + '.' + randomUUID() + '.part'
  await writeFile(pending, bytes, { flag: 'wx' })
  await rename(pending, path)
}

export function encode(raw) {
  const bytes = gzipSync(raw, { level: 6 })
  return { bytes, part: { sha256: digest(bytes), rawSha256: digest(raw), bytes: bytes.length, rawBytes: raw.length } }
}

export function unpack(bytes, part, rawLength) {
  assert(isHash(part.sha256) && isHash(part.rawSha256), 'Hash integral inválido.')
  assert.equal(part.rawBytes, rawLength)
  assert(bytes.length > 0 && bytes.length <= rawLength + 256, 'Tamanho integral inválido.')
  assert.equal(bytes.length, part.bytes)
  assert.equal(digest(bytes), part.sha256)
  const raw = gunzipSync(bytes, { maxOutputLength: rawLength })
  assert.equal(raw.length, rawLength)
  assert.equal(digest(raw), part.rawSha256)
  return raw
}

export function blockData(rows) {
  const length = rows.length
  const raw = Buffer.alloc(length * (1 + rowBytes))
  for (const [i, row] of rows.entries()) {
    if (!row) continue
    raw[i] = 1
    row.bytes.copy(raw, length + i * hashBytes, 0, hashBytes)
    row.bytes.copy(raw, length * (1 + hashBytes) + i * featureBytes, hashBytes)
  }
  return raw
}

export async function verifyIntegral(index, base, catalogHash, read, onRow = () => {}) {
  const groups = [...base.groups]
  const { descriptor } = index
  assert.equal(index.format, 1)
  assert.equal(index.catalog, base.manifest.version)
  assert.equal(index.catalogSha256, catalogHash)
  assert.equal(index.rows, groups.length)
  assert.equal(index.indexed, base.manifest.counts.indexed)
  assert.equal(index.version, digest(JSON.stringify(descriptor)))
  assert.equal(descriptor.catalog, index.catalog)
  assert.equal(descriptor.catalogSha256, catalogHash)
  assert.equal(descriptor.algorithm, algorithm)
  assert.equal(descriptor.hashBytes, hashBytes)
  assert.equal(descriptor.featureBytes, featureBytes)
  assert.equal(descriptor.chunkSize, chunkSize)
  assert.equal(index.resources.length, Math.ceil(groups.length / chunkSize))
  assert.equal(index.references.format, 'group-link-u16le-v1')
  if (descriptor.contentSha256 !== undefined) {
    assert.equal(descriptor.contentSha256,
      digest(JSON.stringify([...index.resources.map(part => part.sha256), index.references.sha256])))
  }
  const refs = unpack(await read(index.references, true), index.references, groups.length * 2)
  let count = 0
  for (const [slot, part] of index.resources.entries()) {
    const first = slot * chunkSize
    const n = Math.min(chunkSize, groups.length - first)
    assert.equal(part.slot, slot)
    assert.equal(part.first, first)
    assert.equal(part.rows, n)
    assert.equal(part.version, index.version)
    const raw = unpack(await read(part, false), part, n * (1 + rowBytes))
    let covered = 0
    for (let i = 0; i < n; i++) {
      const ordinal = refs.readUInt16LE((first + i) * 2)
      const [key, { group, art }] = groups[first + i]
      assert.equal(raw[i], Number(Boolean(ordinal)), key)
      assert.equal(raw[i], Number(art.some(Boolean)), key)
      const printing = ordinal ? group.links[ordinal - 1]?.printing : null
      assert(!ordinal || printing && base.printings.has(printing), key)
      const bytes = Buffer.concat([
        raw.subarray(n + i * hashBytes, n + (i + 1) * hashBytes),
        raw.subarray(n * (1 + hashBytes) + i * featureBytes, n * (1 + hashBytes) + (i + 1) * featureBytes),
      ])
      if (!ordinal) assert(!bytes.some(Boolean), key)
      else covered++
      onRow(key, printing, bytes, first + i)
    }
    assert.equal(part.indexed, covered)
    count += covered
  }
  assert.equal(count, index.indexed)
}
