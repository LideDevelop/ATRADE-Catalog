import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { finished, pipeline } from 'node:stream/promises'
import { createInterface } from 'node:readline'
import { createGunzip, gzipSync } from 'node:zlib'
import { promisify } from 'node:util'
import jpeg from 'jpeg-js'
import { CATALOG_FORMAT, ENGINE, resourceFile, validateManifest } from '../src/catalog/types.ts'
import type { ArtGroup, Finish, Manifest, Printing, Resource, View } from '../src/catalog/types'
import { ART_BYTES, describeArt, describeFrame } from '../src/vision/descriptor.ts'
import type { Pixels } from '../src/vision/descriptor'
import { digest, readArchive, readIndex, reusableGroup, writeIndex } from './incremental.ts'
import type { ReferenceIndex } from './incremental.ts'
import provisional from './provisional-reference-urls.json' with { type: 'json' }

interface Face {
  name?: string
  printed_name?: string
  illustration_id?: string
  image_uris?: Record<string, string>
}
interface Card extends Face {
  id: string
  oracle_id?: string
  name: string
  set: string
  set_name: string
  collector_number: string
  lang: string
  finishes: Finish[]
  games: string[]
  layout: string
  image_status?: string
  card_faces?: Face[]
  promo?: boolean
}
interface Source { type: string; jsonl_download_uri: string; compressed_size: number; updated_at: string }
interface Reference { image?: string; english: boolean; singleFaceToken: boolean }
interface LocalGroup { group: ArtGroup; references: Map<string, Reference> }

const cache = resolve(process.argv.includes('--cache-dir') ? process.argv[process.argv.indexOf('--cache-dir') + 1] : '.cache')
const headers = { 'User-Agent': 'ATRADE-Scanner/0.1 (local catalogue builder)', Accept: 'application/json' }
const hashes = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const fits = new Set<Finish>(['nonfoil', 'foil', 'etched'])
const fromArgs = process.argv.slice(2)
const option = (name: string) => {
  const i = fromArgs.indexOf(name)
  return i < 0 ? undefined : fromArgs[i + 1]
}
const mode = fromArgs.includes('--full') ? 'full' : 'sample'
const withFrames = mode === 'sample' || fromArgs.includes('--printing-frames')
const output = resolve(option('--out') ?? '.cache/catalog-' + mode)
const imageDir = join(cache, 'reference-images')
const previousImageDir = resolve('.cache/reference-images')
const sampleNames = ['Black Lotus', 'Sol Ring', 'Lightning Bolt', 'Counterspell', 'Delver of Secrets',
  'Fable of the Mirror-Breaker', 'Boseiju, Who Endures', 'Teferi, Hero of Dominaria', 'Fire // Ice',
  'Tarmogoyf', 'Brainstorm', 'Sheoldred, the Apocalypse', 'Narset, Parter of Veils', 'City of Brass']
const interval = fromArgs.includes('--integral-update') ? 500 : 167
const integralReceiptName = fromArgs.includes('--integral-update') ?
  (await import('./integral-rows.mjs')).integralReceiptName : undefined
let failureCount = 0
let remoteImages = 0
let remoteBytes = 0
let reusedImages = 0
let nextImageAt = 0
let pausedUntil = 0
let rateLimits = 0
const excluded = { nonPaper: 0, duplicate: 0, unsupportedFinish: 0 }
let previous: Awaited<ReturnType<typeof readArchive>> | undefined
let referenceIndex: ReferenceIndex = {}
const nextReferences: ReferenceIndex = Object.create(null)
const knownProvisionalUrls = new Set(provisional.urlSha256)
const learnedProvisionalUrls = new Set<string>()
function usableReference(reference?: Reference) {
  const image = reference?.image
  return image && !knownProvisionalUrls.has(digest(image)) ? image : undefined
}
let imageRequests = 0
let changed = false

async function json(url: string) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(35_000) })
  if (!response.ok) throw new Error('Scryfall ' + response.status + ' ' + url)
  return response.json()
}

async function* sample() {
  for (const name of sampleNames) {
    const query = new URLSearchParams({ q: '!"' + name + '" game:paper',
      unique: 'prints', include_multilingual: 'true', include_variations: 'true' })
    let url: string | undefined = 'https://api.scryfall.com/cards/search?' + query
    while (url) {
      await sleep(135)
      const page: { data: Card[]; next_page?: string } = await json(url)
      yield* page.data
      url = page.next_page
    }
  }
}

async function downloadDump(source: Source) {
  const file = join(cache, new URL(source.jsonl_download_uri).pathname.split('/').at(-1)!)
  if (await stat(file).then(info => info.size === source.compressed_size, () => false)) return file
  if (!fromArgs.includes('--allow-large')) {
    throw new Error('Bulk All Cards: ' + source.compressed_size + ' bytes compactados. Autorize explicitamente com --allow-large ou forneça --input.')
  }
  const part = file + '.part'
  const offset = await stat(part).then(info => info.size, () => 0)
  const response = await fetch(source.jsonl_download_uri, {
    headers: { 'User-Agent': headers['User-Agent'], Accept: 'application/gzip', ...(offset ? { Range: 'bytes=' + offset + '-' } : {}) },
    signal: AbortSignal.timeout(45 * 60_000),
  })
  if (!response.ok || !response.body) throw new Error('Falha ao baixar dump: HTTP ' + response.status)
  const resume = response.status === 206
  if (resume && !response.headers.get('Content-Range')?.startsWith('bytes ' + offset + '-')) throw new Error('Faixa do dump incorreta.')
  await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), createWriteStream(part, { flags: resume ? 'a' : 'w' }))
  if ((await stat(part)).size !== source.compressed_size) throw new Error('O tamanho do dump não confere.')
  await rename(part, file)
  return file
}

async function* lines(file: string) {
  const stream = createReadStream(file)
  const decoded = file.endsWith('.gz') ? stream.pipe(createGunzip()) : stream
  if (decoded !== stream) stream.on('error', error => decoded.destroy(error))
  for await (const line of createInterface({ input: decoded, crlfDelay: Infinity })) {
    if (line.trim()) yield JSON.parse(line) as Card
  }
}

function referenceUrl(uris?: Record<string, string>) {
  const url = uris?.small ?? uris?.normal
  if (!url) return undefined
  const parsed = new URL(url)
  return parsed.protocol === 'https:' && parsed.hostname === 'cards.scryfall.io' ? url : undefined
}

function add(card: Card, prints: Map<string, Printing>, groups: Map<string, LocalGroup>) {
  if (!card.games?.includes('paper')) { excluded.nonPaper++; return }
  if (prints.has(card.id)) { excluded.duplicate++; return }
  const finishes = card.finishes?.filter(finish => fits.has(finish))
  if (!finishes?.length) { excluded.unsupportedFinish++; return }
  const visible = !['missing', 'placeholder'].includes(card.image_status ?? '')
  const image = visible ? referenceUrl(card.image_uris ?? card.card_faces?.[0]?.image_uris) : undefined
  prints.set(card.id, {
    id: card.id, oracle_id: card.oracle_id ?? null, name: card.name,
    printedName: card.printed_name, set: card.set, setName: card.set_name, collector_number: card.collector_number,
    lang: card.lang, finishes, image, promo: card.promo || undefined,
  })
  let faces: { face: Face; view: View }[] = [{ face: card, view: 'standard' }]
  if (card.card_faces?.length) {
    faces = card.card_faces.map((face, i) => ({
      face,
      view: face.image_uris ? 'standard' : ['split', 'aftermath'].includes(card.layout) ? (i ? 'right' : 'left') :
        card.layout === 'flip' ? (i ? 'lower' : 'upper') : 'standard',
    }))
  }
  for (const { face, view } of faces) {
    // Without an illustration UUID, keep image/face identity instead of collapsing different art into an oracle ID.
    const url = visible ? referenceUrl(face.image_uris ?? card.image_uris) : undefined
    const id = face.illustration_id ?? card.illustration_id ?? 'face:' + hashes((url?.split('?')[0] ?? card.id) + '/' + (face.name ?? ''))
    const key = id + ':' + view
    const group: LocalGroup = groups.get(key) ?? { group: { id, view, links: [] }, references: new Map() }
    if (!group.references.has(card.id)) {
      group.references.set(card.id, { image: url, english: card.lang === 'en',
        singleFaceToken: card.layout === 'token' && !card.card_faces?.length })
      group.group.links.push({ printing: card.id, faceName: face === card ? undefined : face.printed_name ?? face.name })
    }
    groups.set(key, group)
  }
}

function referenceTransitions(base: NonNullable<typeof previous>, groups: Map<string, LocalGroup>) {
  const missing = new Map<string, { key: string; faceName: string | null; view: View; source: string }[]>()
  for (const [key, { group }] of base.groups) {
    const stamp = referenceIndex[key]
    // A single link lets us account for every printing covered by the old group.
    if (!stamp || nextReferences[key] || group.links.length !== 1) continue
    const [link] = group.links
    if (link.printing !== stamp[0]) continue
    const rows = missing.get(link.printing) ?? []
    rows.push({ key, faceName: link.faceName ?? null, view: group.view, source: stamp[1] })
    missing.set(link.printing, rows)
  }

  const matches = new Map<string, { key: string; target: string; printing: string; faceName: string | null;
    source: string; currentSource: string; reason: 'same-image' | 'single-face-token' }[]>()
  for (const [target, { group, references }] of groups) {
    if (!nextReferences[target]) continue
    for (const link of group.links) {
      const printing = link.printing
      const candidates = missing.get(printing)
      if (!candidates) continue
      const reference = references.get(printing)
      const image = usableReference(reference)
      if (!image) continue
      const currentSource = digest(image)
      for (const { key, faceName, view, source } of candidates) {
        if (faceName !== (link.faceName ?? null) || view !== group.view) continue
        const oldImage = base.printings.get(printing)?.image
        // A single-faced token can receive a new image as well as a new illustration ID.
        const replacesTokenImage = reference?.singleFaceToken && faceName === null && view === 'standard' &&
          !groups.has(key) && oldImage && digest(oldImage) === source
        const reason = source === currentSource ? 'same-image' : replacesTokenImage ? 'single-face-token' : undefined
        if (!reason) continue
        const targets = matches.get(key) ?? []
        targets.push({ key, target, printing, faceName, source, currentSource, reason })
        matches.set(key, targets)
      }
    }
  }
  return [...matches.values()].filter(targets => targets.length === 1).map(([transition]) => transition)
}

async function imageSlot() {
  do {
    const start = Math.max(Date.now(), nextImageAt, pausedUntil)
    nextImageAt = start + interval
    await sleep(Math.max(0, start - Date.now()))
  } while (Date.now() < pausedUntil)
}

async function imageResponse(url: string) {
  if (integralReceiptName) {
    const saved = await readFile(join(cache, 'reference-cooldown.json'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    if (saved && JSON.parse(saved).until > Date.now()) throw new Error('Aquisição pausada pelo servidor de imagens.')
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    if (++imageRequests > (integralReceiptName ? 96 : 1500)) throw new Error('Limite de requisições de imagem atingido.')
    await imageSlot()
    const response = await fetch(url, { headers: { 'User-Agent': headers['User-Agent'], Accept: 'image/jpeg' },
      signal: AbortSignal.timeout(20_000) }).catch(() => undefined)
    if (response?.status === 403) throw new Error('Scryfall respondeu 403. Consulte o serviço antes de retomar.')
    if (response?.status === 429) {
      const header = response.headers.get('Retry-After') ?? ''
      const delay = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now()
      pausedUntil = Math.max(pausedUntil, Date.now() + Math.max(60_000, delay || 0))
      console.warn('Limite do CDN. Retomada após ' + new Date(pausedUntil).toISOString())
      await response.body?.cancel()
      if (integralReceiptName) {
        await atomic(join(cache, 'reference-cooldown.json'), JSON.stringify({ until: pausedUntil }))
        throw new Error('HTTP 429. Retome somente após o prazo registrado.')
      }
      if (++rateLimits > 1) throw new Error('Limite de CDN repetido. A geração foi pausada.')
      continue
    }
    if (response && response.status < 500) return response
    await response?.body?.cancel()
    if (attempt < 2) await sleep(1000 * 4 ** attempt)
  }
}

async function pixels(url: string): Promise<Pixels | undefined> {
  const filename = hashes(url) + '.jpg'
  const file = join(imageDir, filename)
  let bytes = await readFile(file).catch(() => undefined)
  if (!bytes && imageDir !== previousImageDir) bytes = await readFile(join(previousImageDir, filename)).catch(() => undefined)
  const cached = Boolean(bytes)
  if (!bytes) {
    const response = await imageResponse(url)
    if (!response) throw new Error('Falha de rede após três tentativas. Retome a partir do checkpoint.')
    if (!response.ok && ![404, 410].includes(response.status)) {
      await response.body?.cancel()
      throw new Error('Resposta HTTP inesperada do CDN: ' + response.status + '. A geração foi pausada.')
    }
    if (response?.ok) {
      bytes = Buffer.from(await response.arrayBuffer())
      remoteImages++
      remoteBytes += bytes.length
      if (remoteBytes > 100 * 1024 * 1024) throw new Error('Limite de transferência de imagens atingido.')
    } else {
      await response?.body?.cancel()
      failureCount++
      if (failureCount <= 20) console.warn('Imagem indisponível', response?.status ?? 'rede', url)
      return
    }
  }
  if (digest(bytes) === provisional.contentSha256) {
    const urlDigest = hashes(url)
    knownProvisionalUrls.add(urlDigest)
    learnedProvisionalUrls.add(urlDigest)
    if (!cached) {
      await writeFile(file + '.part', bytes)
      await rename(file + '.part', file)
    }
    return
  }
  let decoded: Pixels
  try {
    decoded = jpeg.decode(bytes, { maxResolutionInMP: 3, maxMemoryUsageInMB: 24 })
  } catch (error) {
    failureCount++
    if (failureCount <= 20) console.warn(url, String(error))
    return
  }
  if (cached) reusedImages++
  else {
    await writeFile(file + '.part', bytes)
    await rename(file + '.part', file)
  }
  return decoded
}

async function saveResource(kind: Resource['kind'], rows: number, data: Uint8Array, target = output) {
  const resource = { kind, rows, bytes: data.byteLength, sha256: hashes(data) }
  const path = join(target, resourceFile(resource))
  if (!await stat(path).then(info => info.size === data.length, () => false)) {
    await writeFile(path + '.part', data)
    await rename(path + '.part', path)
  }
  return resource
}

interface CommittedGroup { art: string; frames: [string, string][]; failures: number; stamp?: [string, string] }

async function processGroups(rows: [string, LocalGroup][], descriptors: Uint8Array,
  progress: (indexed: boolean) => void, checkpoint?: string, markIndexed?: (group: ArtGroup) => void) {
  let cursor = 0
  const committed = new Map<string, CommittedGroup>()
  if (checkpoint) {
    const lines = (await readFile(checkpoint, 'utf8').catch(() => '')).split('\n').filter(Boolean)
    for (const line of lines) {
      try {
        const [id, row] = JSON.parse(line) as [string, CommittedGroup]
        if (row.art.length === 0 || row.art.length === ART_BYTES * 2) committed.set(id, row)
      } catch { /* An interrupted last append is rebuilt from the JPEG cache. */ }
    }
  }
  const writer = checkpoint ? createWriteStream(checkpoint, { flags: 'a' }) : undefined
  let error: unknown
  const flushed = writer ? finished(writer).catch(reason => { error ??= reason }) : undefined
  writer?.write('\n')
  const inFlight = new Map<string, Promise<Pixels | undefined>>()
  const read = (url: string) => {
    const request = inFlight.get(url) ?? pixels(url).finally(() => inFlight.delete(url))
    inFlight.set(url, request)
    return request
  }
  try {
    await Promise.all(Array.from({ length: 4 }, async () => {
      try {
        while (!error && cursor < rows.length) {
      const offset = cursor++
      const [key, { group, references }] = rows[offset]
      group.links.sort((a, b) => a.printing.localeCompare(b.printing, 'en'))
      const old = previous?.groups.get(key)
      const reusable = reusableGroup(old, referenceIndex[key], references, knownProvisionalUrls)
      if (reusable) {
        group.links.find(link => link.printing === reusable.printing)!.frame = reusable.frame
        descriptors.set(reusable.art, offset * ART_BYTES)
        nextReferences[key] = reusable.stamp
        changed ||= JSON.stringify(old!.group) !== JSON.stringify(group)
        markIndexed?.(group)
        progress(true)
        continue
      }
      let saved = committed.get(key)
      if (saved?.stamp && integralReceiptName) {
        const [printing, source] = saved.stamp
        const resume = join(cache, 'row-receipts', integralReceiptName(key, printing, source))
        const jpeg = join(imageDir, source + '.jpg')
        if (!await stat(resume).then(() => true, () => false) &&
            !await stat(jpeg).then(() => true, () => false)) saved = undefined
      }
      if (saved && (!saved.art || saved.stamp && digest(usableReference(references.get(saved.stamp[0])) ?? '') === saved.stamp[1])) {
        const frames = new Map(saved.frames)
        for (const link of group.links) link.frame = frames.get(link.printing)
        if (saved.art) {
          descriptors.set(Buffer.from(saved.art, 'hex'), offset * ART_BYTES)
          markIndexed?.(group)
          if (saved.stamp) nextReferences[key] = saved.stamp
        }
        changed ||= !old || JSON.stringify(old.group) !== JSON.stringify(group) ||
          !old.art.equals(Buffer.from(descriptors.subarray(offset * ART_BYTES, (offset + 1) * ART_BYTES)))
        failureCount += saved.failures
        progress(Boolean(saved.art))
        continue
      }
      const refs = group.links.filter(link => usableReference(references.get(link.printing)))
      refs.sort((a, b) => Number(references.get(b.printing)?.english) - Number(references.get(a.printing)?.english))
      let hasArt = false
      let failures = 0
      const frames = new Map<string, string>()
      for (const link of refs) {
        const url = usableReference(references.get(link.printing))
        if (!url) continue
        const cachedFrame = frames.get(url)
        if (cachedFrame) { link.frame = cachedFrame; continue }
        const p = await read(url)
        if (!p) { if (usableReference(references.get(link.printing))) failures++; continue }
        if (!hasArt) {
          descriptors.set(describeArt(p, group.view), offset * ART_BYTES)
          nextReferences[key] = [link.printing, digest(url)]
          hasArt = true
        }
        link.frame = Buffer.from(describeFrame(p)).toString('hex')
        frames.set(url, link.frame)
        if (!withFrames) break
      }
      if (hasArt) markIndexed?.(group)
      changed ||= !old || JSON.stringify(old.group) !== JSON.stringify(group) ||
        !old.art.equals(Buffer.from(descriptors.subarray(offset * ART_BYTES, (offset + 1) * ART_BYTES)))
      if (writer && (hasArt || ![...references.values()].some(ref => ref.image))) {
        const row: CommittedGroup = { art: hasArt ? Buffer.from(descriptors.subarray(offset * ART_BYTES, (offset + 1) * ART_BYTES)).toString('hex') : '',
          frames: group.links.flatMap(link => link.frame ? [[link.printing, link.frame]] : []), failures }
        row.stamp = nextReferences[key]
        writer.write(JSON.stringify([key, row]) + '\n')
      }
      progress(hasArt)
        }
      } catch (reason) { error ??= reason }
    }))
  } finally {
    writer?.end()
    await flushed
  }
  if (error) throw error
}

function partitions<T>(items: [string, T][], count: number) {
  const buckets = Array.from({ length: count }, () => [] as [string, T][])
  for (const item of items) buckets[Number.parseInt(hashes(item[0]).slice(0, 4), 16) % count].push(item)
  return buckets.filter(b => b.length).map(b => b.sort((a, b) => a[0].localeCompare(b[0], 'en')))
}

async function atomic(file: string, data: string) {
  await writeFile(file + '.part', data)
  await rename(file + '.part', file)
}

function csvField(value: string) {
  const safe = /^[\s]*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : value
  return '"' + safe.replaceAll('"', '""') + '"'
}

async function coverageReport(target: string, manifest: Manifest, prints: Map<string, Printing>,
  covered: Set<string>, extra: Record<string, unknown>) {
  const csv = createWriteStream(join(target, 'catalog.csv.part'), { encoding: 'utf8' })
  await pipeline(Readable.from((function* () {
    yield '\ufeffnome,edicao,codigo_edicao,numero_colecao,idioma,scryfall_id\r\n'
    for (const p of prints.values()) {
      if (covered.has(p.id)) yield [p.printedName || p.name, p.setName, p.set, p.collector_number, p.lang, p.id].map(csvField).join(',') + '\r\n'
    }
  })()), csv)
  await rename(join(target, 'catalog.csv.part'), join(target, 'catalog.csv'))
  const languages = new Map<string, number>()
  for (const p of prints.values()) languages.set(p.lang, (languages.get(p.lang) ?? 0) + 1)
  const report = { version: manifest.version, coverage: manifest.coverage, sourceDate: manifest.sourceDate,
    ...manifest.counts, printingsWithIndexedArt: covered.size, printingsWithoutIndexedArt: prints.size - covered.size,
    languages: Object.fromEntries([...languages].sort()), bytes: manifest.resources.reduce((n, r) => n + r.bytes, 0), ...extra }
  await atomic(join(target, 'coverage.json'), JSON.stringify(report, null, 2))
  return report
}

function makeManifest(resources: Resource[], sourceDate: string, coverage: Manifest['coverage'],
  counts: Manifest['counts']) {
  return validateManifest({ format: CATALOG_FORMAT, engine: ENGINE, version: coverage + '-' +
    hashes(JSON.stringify(resources)).slice(0, 16), sourceDate, coverage, counts, resources })
}

async function preview(target: string, sourceDate: string, prints: Map<string, Printing>,
  rows: [string, LocalGroup][]) {
  await mkdir(target, { recursive: true })
  const prior = await readFile(join(target, 'manifest.json'), 'utf8')
    .then(value => validateManifest(JSON.parse(value)), () => undefined)
  if (prior?.sourceDate === sourceDate) return
  // Retain the known cards used by the browser fixture and add other real groups from the dump.
  const known = new Set(sampleNames)
  const seeded = rows.filter(([, group]) => group.group.links.some(link => known.has(prints.get(link.printing)!.name)))
  const seedKeys = new Set(seeded.map(([key]) => key))
  const selection = [...seeded, ...rows.filter(([key]) => !seedKeys.has(key)).slice(0, 384)]
  const included = new Map<string, Printing>()
  for (const [, { group }] of selection) for (const link of group.links) included.set(link.printing, prints.get(link.printing)!)
  const visual = new Uint8Array(selection.length * ART_BYTES)
  const covered = new Set<string>()
  let indexed = 0, done = 0
  await processGroups(selection, visual, found => {
    indexed += Number(found)
    if (++done % 100 === 0) console.log('Intermediário: ' + done + '/' + selection.length)
  }, undefined, group => { for (const link of group.links) covered.add(link.printing) })
  const resources = [
    await saveResource('prints', included.size, gzipSync(JSON.stringify([...included.values()])), target),
    await saveResource('groups', selection.length, gzipSync(JSON.stringify(selection.map(([, value]) => value.group))), target),
    await saveResource('visual', selection.length, visual, target),
  ]
  const manifest = makeManifest(resources, sourceDate, 'sample', { printings: included.size, groups: selection.length, indexed })
  await coverageReport(target, manifest, included, covered, { intermediate: true })
  await atomic(join(target, 'manifest.json'), JSON.stringify(manifest))
  await promisify(execFile)(process.execPath, ['--experimental-transform-types', 'scripts/package-catalog.ts', target])
  console.log(JSON.stringify({ phase: 'preview-ready', directory: target, ...manifest.counts }))
}

async function run() {
  await Promise.all([mkdir(imageDir, { recursive: true }), mkdir(output, { recursive: true })])
  const input = option('--input')
  const date = option('--source-date')
  const snapshot = join(cache, 'all-cards-source.json')
  let source = mode === 'full' ? await readFile(snapshot, 'utf8').then(value => JSON.parse(value) as Source, () => undefined) : undefined
  if (!input && !source) {
    const bulk: { data: Source[] } = await json('https://api.scryfall.com/bulk-data')
    source = bulk.data.find(d => d.type === 'all_cards')
    if (!source) throw new Error('Scryfall não retornou a fonte All Cards.')
    if (mode === 'full') {
      await writeFile(snapshot + '.part', JSON.stringify(source))
      await rename(snapshot + '.part', snapshot)
    }
  }
  if (fromArgs.includes('--fetch-only')) {
    if (!source || mode !== 'full') throw new Error('--fetch-only requer --full.')
    console.log(JSON.stringify({ phase: 'dump', bytes: source.compressed_size, sourceDate: source.updated_at }))
    console.log(await downloadDump(source))
    return
  }
  const sourceDate = date ?? source?.updated_at ?? new Date().toISOString()
  const cards = input ? lines(resolve(input)) : mode === 'sample' ? sample() : lines(await downloadDump(source!))
  if (mode === 'full' && input && !fromArgs.includes('--input-is-all-cards')) {
    throw new Error('Use o dump obtido pelo pipeline ou declare que --input é All Cards integral com --input-is-all-cards.')
  }
  const prints = new Map<string, Printing>()
  const groups = new Map<string, LocalGroup>()
  for await (const card of cards) add(card, prints, groups)
  const base = option('--base')
  if (base) previous = await readArchive(base, option('--base-sha'))
  if (fromArgs.includes('--bootstrap')) {
    if (!input || !previous || previous.manifest.sourceDate !== sourceDate ||
        previous.printings.size !== prints.size || previous.groups.size !== groups.size ||
        [...previous.printings].some(([id, printing]) => JSON.stringify(printing) !== JSON.stringify(prints.get(id))))
      throw new Error('O snapshot local não corresponde ao catálogo publicado.')
    for (const [key, { group, art }] of previous.groups) {
      if (!art.some(n => n)) continue
      const refs = groups.get(key)?.references
      const framed = group.links.find(link => link.frame && refs?.get(link.printing)?.image)
      if (!framed) throw new Error('Descritor sem referência no snapshot arquivado.')
      nextReferences[key] = [framed.printing, digest(refs!.get(framed.printing)!.image!)]
    }
    await writeIndex(join(output, 'references.json.gz'), previous.manifest.version, nextReferences)
    return
  }
  // Preserve all printing links for the collection. Only the visual
  // reference should prefer a playable card over an art-only printing.
  for (const {group,references} of groups.values()) {
    if (group.links.length < 2) continue
    const art = group.links.filter(l=>prints.get(l.printing)?.setName.endsWith(' Art Series'))
    if (art.length && group.links.some(l=>!art.includes(l) && usableReference(references.get(l.printing)))) {
      for (const link of art) references.delete(link.printing)
    }
  }
  if (previous) {
    const index = option('--base-index')
    if (!index) throw new Error('Base incremental ausente. Prepare o bootstrap antes de atualizar.')
    const previousIndex = await readIndex(index, previous.manifest.version)
    referenceIndex = previousIndex.references
    for (const hash of previousIndex.provisionalUrls) {
      knownProvisionalUrls.add(hash)
      learnedProvisionalUrls.add(hash)
    }
    changed = prints.size !== previous.printings.size || groups.size !== previous.groups.size ||
      [...prints].some(([id, printing]) => JSON.stringify(printing) !== JSON.stringify(previous!.printings.get(id)))
    const work = [...groups].filter(([key, value]) =>
      !reusableGroup(previous!.groups.get(key), referenceIndex[key], value.references, knownProvisionalUrls) &&
      [...value.references.values()].some(usableReference))
    if (work.length > 1200 || (mode === 'full' && prints.size < previous.printings.size * .95))
      throw new Error('A alteração excede o limite da atualização gratuita ou indica perda de cobertura.')
    console.log(JSON.stringify({ phase: 'incremental', groupsToScan: work.length, baseline: previous.manifest.version }))
  }
  const available = [...groups.values()].filter(group => [...group.references.values()].some(usableReference)).length
  if (mode === 'full') console.log(JSON.stringify({ phase: 'plan', prints: prints.size, groups: groups.size,
    available, sourceDate, excluded, referenceRateMax: 1000 / interval,
    suggestedTemporaryBytes: available * 22_000 + (source?.compressed_size ?? 0) + 200_000_000,
    approximateDownloadHoursAtCap: Number((available * interval / 3_600_000).toFixed(2)) }))
  if (fromArgs.includes('--plan')) return
  const resources: Resource[] = []
  const shards = mode === 'sample' ? 1 : 128
  const groupShards = partitions([...groups], shards)
  const previewDir = option('--preview')
  if (previewDir) {
    await preview(resolve(previewDir), sourceDate, prints, groupShards.flat())
    failureCount = 0
  }
  for (const rows of partitions([...prints], shards)) {
    resources.push(await saveResource('prints', rows.length, gzipSync(JSON.stringify(rows.map(row => row[1])))))
  }
  const covered = new Set<string>()
  const checkpointDir = join(cache, 'checkpoints-' + hashes(sourceDate + ENGINE + withFrames + '-reference-quality-v1').slice(0, 14))
  if (mode === 'full') await mkdir(checkpointDir, { recursive: true })
  let indexed = 0, processed = 0, lastProgress = Date.now()
  const indexingStarted = Date.now()
  console.log(prints.size + ' impressões, ' + groups.size + ' grupos de arte/face.')
  for (const [shard, rows] of groupShards.entries()) {
    const descriptors = new Uint8Array(rows.length * ART_BYTES)
    await processGroups(rows, descriptors, hasArt => {
      indexed += Number(hasArt)
      processed++
      if (processed % (mode === 'sample' ? 50 : 500) === 0 || processed === groups.size) {
        console.log('Artes processadas: ' + processed + '/' + groups.size)
      }
      if (Date.now() - lastProgress > 30_000) {
        lastProgress = Date.now()
        console.log(JSON.stringify({ phase: 'indexing', processed, indexed, total: groups.size, remoteImages, remoteBytes,
          reusedImages, failureCount, etaMinutes: Math.max(Math.ceil((available - indexed) * interval / 60_000),
            Math.round((Date.now() - indexingStarted) / Math.max(1, processed) * (groups.size - processed) / 60_000)) }))
      }
    }, mode === 'full' ? join(checkpointDir, String(shard) + '.jsonl') : undefined,
    group => { for (const link of group.links) covered.add(link.printing) })
    resources.push(await saveResource('groups', rows.length, gzipSync(JSON.stringify(rows.map(row => row[1].group)))))
    resources.push(await saveResource('visual', rows.length, descriptors))
    if (mode === 'full') await atomic(join(cache, 'progress.json'), JSON.stringify({ phase: 'indexing', sourceDate,
      processed, total: groups.size, indexed, remoteImages, remoteBytes, reusedImages, failureCount,
      etaMinutesAtRateCap: Math.ceil((available - indexed) * interval / 60_000),
      updatedAt: new Date().toISOString() }, null, 2))
  }
  const eligibleAfterScan = [...groups.values()].filter(group => [...group.references.values()].some(usableReference)).length
  const uncoveredWithReference = eligibleAfterScan - indexed
  const coverage = mode === 'full' && uncoveredWithReference > 0 ? 'sample' : mode
  const manifest = makeManifest(resources, sourceDate, coverage, { printings: prints.size, groups: groups.size, indexed })
  await coverageReport(output, manifest, prints, covered, { excluded, groupsWithoutReference: groups.size - eligibleAfterScan,
    groupsWithOnlyProvisionalReference: [...groups.values()].filter(group =>
      [...group.references.values()].some(ref => ref.image) && ![...group.references.values()].some(usableReference)).length,
    groupsWithReferenceNotIndexed: uncoveredWithReference, imageFailures: failureCount, remoteImages, remoteBytes, reusedImages })
  await atomic(join(output, 'manifest.json'), JSON.stringify(manifest))
  console.log(JSON.stringify({ path: output, version: manifest.version, coverage: manifest.counts,
    bytes: Object.fromEntries(['prints', 'groups', 'visual'].map(kind => [kind, resources.filter(r => r.kind === kind).reduce((s, r) => s + r.bytes, 0)])),
    imageFailures: failureCount }, null, 2))
  if (mode === 'full' && coverage !== 'full') {
    throw new Error(uncoveredWithReference + ' grupos com referência ficaram sem índice. O rascunho não será publicado como catálogo completo.')
  }
  if (mode === 'full' && previous && indexed < previous.manifest.counts.indexed * .95)
    throw new Error('O candidato perdeu mais de 5% dos descritores.')
  await writeIndex(join(output, 'references.json.gz'), manifest.version, nextReferences, learnedProvisionalUrls)
  const coverageCarry = option('--coverage-carry')
  if (coverageCarry) {
    const evidence = JSON.parse(await readFile(coverageCarry, 'utf8'))
    const absent = evidence.absent.filter((row: { key: string; printing: string; source: string; currentSource?: string; faceName: string | null }) => {
      const entry = groups.get(row.key)
      const image = entry?.references.get(row.printing)?.image
      return image && !nextReferences[row.key] &&
        (row.currentSource ?? row.source) === digest(image) &&
        entry?.group.links.some(link => link.printing === row.printing && (link.faceName ?? null) === row.faceName)
    })
    await atomic(join(output, 'coverage-carry.json'), JSON.stringify({ ...evidence, absent }))
    const transitions = previous ? referenceTransitions(previous, groups) : []
    await atomic(join(output, 'reference-transitions.json'), JSON.stringify(transitions))
  }
  await atomic(join(output, 'result.json'), JSON.stringify({ changed: !previous || changed }))
}

await run()
