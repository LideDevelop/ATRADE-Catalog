import { ENGINE, MAX_MANIFEST, PACK_MAGIC, validateManifest } from './types.ts'
import type { Resource } from './types'

const maxPackage = 256 * 1024 * 1024
const loopback = ['localhost', '127.0.0.1', '[::1]']

export function catalogUrl(value: string, base: string) {
  const url = new URL(value, base)
  if (url.username || url.password || url.hash ||
      !(url.protocol === 'https:' || url.protocol === 'http:' && (loopback.includes(url.hostname) || url.origin === new URL(base).origin))) {
    throw new Error('Use HTTPS para acessar o catálogo.')
  }
  return url
}

export function validatePublication(value: unknown, base: string) {
  const publication = value as {
    format: number; engine: string; catalog: unknown
    package: { url: string; bytes: number; sha256: string }
    rollbackFrom?: string
  }
  if (publication?.format !== 1 || publication.engine !== ENGINE || !publication.package)
    throw new Error('Manifesto de publicação incompatível.')
  const manifest = validateManifest(publication.catalog)
  const { url, bytes, sha256 } = publication.package
  if (typeof url !== 'string' || !Number.isSafeInteger(bytes) || bytes <= 12 || bytes > maxPackage ||
      typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) {
    throw new Error('Pacote inválido no manifesto de publicação.')
  }
  const address = catalogUrl(url, base)
  const headerBytes = bytes - manifest.resources.reduce((sum, resource) => sum + resource.bytes, 0)
  if (!address.pathname.endsWith('/' + manifest.version + '-' + sha256.slice(0, 12) + '.atrade') ||
      headerBytes <= 12 || headerBytes > 12 + MAX_MANIFEST) {
    throw new Error('Endereço ou tamanho do pacote incompatível com a versão publicada.')
  }
  const rollbackFrom = publication.rollbackFrom
  if (rollbackFrom !== undefined && (typeof rollbackFrom !== 'string' ||
      !/^full-[a-f0-9]{16}$/.test(rollbackFrom) || rollbackFrom === manifest.version))
    throw new Error('Origem de reversão inválida.')
  return { manifest, url: address.href, bytes, sha256, rollbackFrom }
}
export type Publication = ReturnType<typeof validatePublication>

export async function sha256(blob: Blob) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())),
    byte => byte.toString(16).padStart(2, '0')).join('')
}

export async function readPackage(blob: Blob) {
  const header = await blob.slice(0, 12).arrayBuffer()
  if (header.byteLength !== 12 || new TextDecoder().decode(header.slice(0, 8)) !== PACK_MAGIC)
    throw new Error('Selecione um pacote .atrade válido.')
  const bytes = new DataView(header).getUint32(8, true)
  if (bytes < 1 || bytes > MAX_MANIFEST || blob.size > maxPackage || 12 + bytes > blob.size)
    throw new Error('Cabeçalho de catálogo inválido.')
  const manifest = validateManifest(JSON.parse(await blob.slice(12, 12 + bytes).text()))
  let offset = 12 + bytes
  const offsets = new Map<string, number>()
  for (const resource of manifest.resources) {
    offsets.set(resource.sha256, offset)
    offset += resource.bytes
  }
  if (offset !== blob.size) throw new Error('Pacote de catálogo incompleto.')
  return { manifest, offsets }
}

export async function fetchCatalogBlob(url: string, limit: number, onBytes = (_received: number) => {}, response?: Response) {
  const result = response ?? await fetch(url, { credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(240_000) })
  if (!result.ok || !result.body) throw new Error('Fonte de catálogo indisponível (HTTP ' + result.status + ').')
  if (result.url) catalogUrl(result.url, url)
  if (Number(result.headers.get('content-length')) > limit) throw new Error('Catálogo excede o tamanho anunciado.')
  const reader = result.body.getReader()
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let received = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return new Blob(chunks)
      received += value.byteLength
      if (received > limit) throw new Error('Catálogo excede o tamanho anunciado.')
      chunks.push(value as Uint8Array<ArrayBuffer>)
      onBytes(received)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

interface PackagePart { start: number; end: number; cached?: Blob }

// Offsets are implied by the archive layout. Reassemble the original bytes and
// check the same whole-file hash regardless of how many ranges went over the wire.
export async function downloadPublication(publication: Publication, load: (resource: Resource) => Promise<Blob | undefined>,
  progress: (received: number) => void) {
  const { url, bytes, manifest, sha256: expected } = publication
  const headerBytes = bytes - manifest.resources.reduce((sum, resource) => sum + resource.bytes, 0)
  const parts: PackagePart[] = [{ start: 0, end: headerBytes }]
  let next = headerBytes
  let saved = 0
  for (const resource of manifest.resources) {
    const data = await load(resource)
    const cached = data?.size === resource.bytes ? data : undefined
    const previous = parts.at(-1)!
    if (!cached && !previous.cached) previous.end += resource.bytes
    else parts.push({ start: next, end: next + resource.bytes, cached })
    next += resource.bytes
    if (cached) saved += cached.size
  }
  let response: Response | undefined
  const requests = parts.filter(part => !part.cached).length
  if (saved >= Math.min(1024 * 1024, bytes / 4) && requests <= 4) {
    const assembled: Blob[] = []
    let received = 0
    try {
      for (const part of parts) {
        if (part.cached) { assembled.push(part.cached); continue }
        const rangeHeader = `bytes=${part.start}-${part.end - 1}`
        const ranged = await fetch(url, {
          headers: { Range: rangeHeader }, credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(240_000),
        })
        if (ranged.status === 200) { response = ranged; break }
        const range = ranged.headers.get('content-range')
        const expectedRange = `bytes ${part.start}-${part.end - 1}/${bytes}`
        if (ranged.status !== 206 || range && range !== expectedRange) {
          await ranged.body?.cancel()
          break
        }
        const length = part.end - part.start
        const blob = await fetchCatalogBlob(url, length, count => progress(received + count), ranged)
        if (blob.size !== length) break
        received += length
        assembled.push(blob)
      }
      if (assembled.length === parts.length) {
        const archive = new Blob(assembled)
        if (archive.size === bytes && await sha256(archive) === expected) return archive
      }
    } catch {
      // A host may limit range access or block it across a redirect.
    }
  }
  const archive = await fetchCatalogBlob(url, bytes, progress, response)
  if (archive.size !== bytes || await sha256(archive) !== expected)
    throw new Error('Falha de integridade SHA-256 do pacote.')
  return archive
}

export async function readPublication(url: string) {
  const address = catalogUrl(url, location.href)
  const blob = await fetchCatalogBlob(address.href, MAX_MANIFEST)
  return validatePublication(JSON.parse(await blob.text()), address.href)
}
