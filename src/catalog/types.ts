export const CATALOG_FORMAT = 1
export const ENGINE = 'art-grid-v1'
export const PACK_MAGIC = 'ATRDPK01'
export const MAX_MANIFEST = 2 * 1024 * 1024
export const MAX_RESOURCE = 16 * 1024 * 1024

export type Finish = 'nonfoil' | 'foil' | 'etched'
export type Condition = 'unknown' | 'nm' | 'lp' | 'mp' | 'hp' | 'damaged'
export type View = 'standard' | 'upper' | 'lower' | 'left' | 'right'
export const VIEWS: readonly View[] = ['standard', 'upper', 'lower', 'left', 'right']

export interface Printing {
  id: string
  oracle_id: string | null
  name: string
  printedName?: string
  set: string
  setName: string
  collector_number: string
  lang: string
  finishes: Finish[]
  image?: string
  promo?: boolean
}

export interface ArtLink {
  printing: string
  faceName?: string
  frame?: string
}

export interface ArtGroup {
  id: string
  view: View
  links: ArtLink[]
}

export interface Resource {
  sha256: string
  bytes: number
  kind: 'prints' | 'groups' | 'visual'
  rows: number
}

export interface Manifest {
  format: typeof CATALOG_FORMAT
  engine: typeof ENGINE
  version: string
  sourceDate: string
  coverage: 'sample' | 'full'
  counts: { printings: number; groups: number; indexed: number }
  resources: Resource[]
}

export function resourceFile(resource: Resource) {
  return `${resource.sha256}.${resource.kind === 'visual' ? 'bin' : 'json.gz'}`
}

export function validateManifest(value: unknown): Manifest {
  const m = value as Manifest
  if (!m || m.format !== CATALOG_FORMAT || m.engine !== ENGINE ||
      typeof m.version !== 'string' || !/^[\w.-]{1,80}$/.test(m.version) ||
      typeof m.sourceDate !== 'string' || !Number.isFinite(Date.parse(m.sourceDate)) ||
      !['sample', 'full'].includes(m.coverage) || !m.counts ||
      !['printings', 'groups', 'indexed'].every(key => {
        const count = m.counts[key as keyof Manifest['counts']]
        return Number.isSafeInteger(count) && count > 0
      }) || m.counts.indexed > m.counts.groups || !Array.isArray(m.resources) ||
      !m.resources.length || m.resources.length > 8_000) {
    throw new Error('Manifesto de catálogo inválido ou incompatível.')
  }
  const hashes = new Set<string>()
  const rows = { prints: 0, groups: 0, visual: 0 }
  for (const r of m.resources) {
    if (!r || !['prints', 'groups', 'visual'].includes(r.kind) ||
        typeof r.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(r.sha256) ||
        hashes.has(r.sha256) || !Number.isSafeInteger(r.bytes) || r.bytes < 1 ||
        r.bytes > MAX_RESOURCE || !Number.isSafeInteger(r.rows) || r.rows < 1) {
      throw new Error('Parte de catálogo inválida.')
    }
    hashes.add(r.sha256)
    rows[r.kind] += r.rows
  }
  if (rows.prints !== m.counts.printings || rows.groups !== m.counts.groups || rows.visual !== m.counts.groups) {
    throw new Error('Contagem de partes do catálogo inconsistente.')
  }
  return m
}
