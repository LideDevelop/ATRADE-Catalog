import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { gunzipSync, gzipSync } from 'node:zlib'
import { readPackage } from '../src/catalog/publication.ts'
import type { ArtGroup, Printing } from '../src/catalog/types.ts'
import { ART_BYTES } from '../src/vision/descriptor.ts'

export const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')
export type ReferenceIndex = Record<string, [string, string]>
type StoredGroup = { group: ArtGroup; art: Buffer }

export async function readArchive(path: string, expectedHash?: string) {
  const bytes = await readFile(path)
  if (expectedHash && digest(bytes) !== expectedHash) throw new Error('SHA-256 do pacote divergente.')
  const { manifest, offsets } = await readPackage(new Blob([bytes]))
  const printings = new Map<string, Printing>()
  const groups = new Map<string, StoredGroup>()
  let pending: ArtGroup[] | undefined
  let indexed = 0
  for (const resource of manifest.resources) {
    const offset = offsets.get(resource.sha256)!
    const data = bytes.subarray(offset, offset + resource.bytes)
    if (digest(data) !== resource.sha256) throw new Error('SHA-256 de recurso divergente.')
    if (resource.kind === 'visual') {
      if (pending?.length !== resource.rows || data.length !== resource.rows * ART_BYTES)
        throw new Error('Descritores sem os grupos correspondentes.')
      pending.forEach((group, index) => {
        const key = group.id + ':' + group.view
        const art = data.subarray(index * ART_BYTES, (index + 1) * ART_BYTES)
        if (groups.has(key)) throw new Error('Grupo repetido no catálogo.')
        groups.set(key, { group, art })
        if (art.some(byte => byte !== 0)) indexed++
      })
      pending = undefined
    } else {
      if (pending) throw new Error('Catálogo sem bloco visual correspondente.')
      const entries = JSON.parse(gunzipSync(data).toString('utf8'))
      if (!Array.isArray(entries) || entries.length !== resource.rows) throw new Error('Contagem de recursos inválida.')
      if (resource.kind === 'groups') pending = entries
      else for (const printing of entries) printings.set(printing.id, printing)
    }
  }
  if (pending || printings.size !== manifest.counts.printings || groups.size !== manifest.counts.groups ||
      indexed !== manifest.counts.indexed) throw new Error('Cobertura do pacote inconsistente.')
  for (const { group } of groups.values()) {
    if (!Array.isArray(group.links) || !group.links.length || group.links.some(link => !printings.has(link.printing)))
      throw new Error('Grupo com impressão inválida.')
  }
  return { manifest, printings, groups }
}

export async function readIndex(path: string, version: string) {
  const { catalogVersion, references, provisionalUrls = [] } = JSON.parse(gunzipSync(await readFile(path), { maxOutputLength: 32 * 1024 * 1024 }).toString())
  if (catalogVersion !== version || !references || typeof references !== 'object' || Array.isArray(references) ||
      Object.values(references).some(value => !Array.isArray(value) || value.length !== 2 ||
        !/^[a-f0-9-]{36}$/.test(value[0]) || !/^[a-f0-9]{64}$/.test(value[1])) ||
      !Array.isArray(provisionalUrls) || provisionalUrls.some(value => typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)))
    throw new Error('Base incremental incompatível com o catálogo.')
  return { references: references as ReferenceIndex, provisionalUrls: provisionalUrls as string[] }
}

export async function writeIndex(path: string, version: string, references: ReferenceIndex, provisionalUrls: Iterable<string> = []) {
  await writeFile(path, gzipSync(JSON.stringify({ catalogVersion: version, references, provisionalUrls: [...provisionalUrls].sort() })))
}

export function reusableGroup(stored: StoredGroup | undefined, stamp: [string, string] | undefined,
  references: ReadonlyMap<string, { image?: string }>, provisionalUrls: ReadonlySet<string>) {
  if (!stored || !stamp || provisionalUrls.has(stamp[1])) return
  const [printing, expected] = stamp
  const image = references.get(printing)?.image
  const link = stored.group.links.find(link => link.printing === printing && link.frame)
  if (image && digest(image) === expected && link?.frame && stored.art.some(byte => byte !== 0))
    return { printing, frame: link.frame, art: stored.art, stamp }
}
