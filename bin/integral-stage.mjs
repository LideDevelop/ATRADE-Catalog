import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, rmdir, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { validatePublication } from '../src/catalog/publication.ts'
import { MAX_MANIFEST } from '../src/catalog/types.ts'
import { digest, readArchive, readIndex } from './incremental.ts'
import { algorithm, atomic, blockData, chunkSize, encode, featureBytes, hashBytes,
  isHash, readOptional, verifyIntegral } from './integral-blocks.mjs'
import { fingerprint, generateRows, readState, receipt, saveState } from './integral-rows.mjs'
import provisional from './provisional-reference-urls.json' with { type: 'json' }
import prepared from './prepared-correction.json' with { type: 'json' }

const origin = 'https://lidedevelop.github.io/ATRADE-Catalog/manifest.json'
const packageName = /^full-[a-f0-9]{16}-[a-f0-9]{12}\.atrade$|^sample-[a-f0-9]{16}-[a-f0-9]{12}\.atrade$/
const indexName = /^(full|sample)-[a-f0-9]{16}-[a-f0-9]{12}-references\.json\.gz$/
const indexFile = /^integral\/[a-f0-9]{64}\.json$/
const historyFile = /^history\/[a-f0-9]{64}\.json$/
const json = async file => JSON.parse(await readFile(file, 'utf8'))
function stateName(root, publication) {
  const { integral, incremental } = publication
  assert(isHash(integral?.sha256) && isHash(incremental?.sha256), 'Recibo local inválido.')
  return join(root, '.integral-state-' + integral.sha256 + '-' + incremental.sha256 + '.json')
}

function checkedName(name, pattern) {
  assert(typeof name === 'string' && pattern.test(name), 'Caminho local de publicação inválido.')
  return name
}

async function writeIfDifferent(path, data) {
  const old = await readOptional(path)
  if (!old || !old.equals(data)) await atomic(path, data)
}

async function exclusive(directory, action) {
  await mkdir(directory, { recursive: true })
  const lock = join(directory, '.integral-stage-lock')
  await mkdir(lock)
  try { return await action() }
  finally { await rmdir(lock) }
}

async function readExtension(root, publication) {
  const item = publication.integral
  assert(item && item.blocks === 'integral/' && isHash(item.sha256), 'Publicação integral inválida.')
  assert(item.manifest === 'integral/' + item.sha256 + '.json' && item.bytes > 0 && item.bytes <= MAX_MANIFEST)
  const data = await readFile(join(root, checkedName(item.manifest, indexFile)))
  assert.equal(data.length, item.bytes)
  assert.equal(digest(data), item.sha256)
  return JSON.parse(data)
}

function validateStampFile(data, publication) {
  if (!publication.incremental) return
  const item = publication.incremental
  checkedName(item.url, indexName)
  assert(isHash(item.sha256))
  assert.equal(item.url, publication.catalog.version + '-' + item.sha256.slice(0, 12) + '-references.json.gz')
  assert.equal(digest(data), item.sha256)
  assert.equal(data.length, item.bytes)
}

async function verifyStage(root, publication) {
  const expected = validatePublication(publication, origin)
  const packageFile = await readFile(join(root, checkedName(publication.package.url, packageName)))
  assert.equal(packageFile.length, expected.bytes)
  assert.equal(digest(packageFile), expected.sha256)
  const base = await readArchive(join(root, publication.package.url), expected.sha256)
  assert.deepEqual(base.manifest, expected.manifest)
  const stampPath = join(root, checkedName(publication.incremental?.url, indexName))
  validateStampFile(await readFile(stampPath), publication)
  const stamps = await readIndex(stampPath, base.manifest.version)
  if (!publication.integral) {
    for (const [key, { group, art }] of base.groups) {
      const stamp = stamps.references[key]
      assert.equal(Boolean(stamp), art.some(Boolean), key)
      if (stamp) assert(group.links.some(link => link.printing === stamp[0]), key)
    }
    assert.equal(Object.keys(stamps.references).length, base.manifest.counts.indexed)
    return
  }
  const extension = await readExtension(root, publication)
  await verifyIntegral(extension, base, expected.sha256,
    part => readFile(join(root, 'integral', checkedName(part.sha256, /^[a-f0-9]{64}$/))),
    (key, printing) => assert.equal(printing, stamps.references[key]?.[0] ?? null, key))
  return extension
}

export async function verifyLocalIntegral(root) {
  const publication = await json(join(root, 'manifest.json'))
  const index = await verifyStage(root, publication)
  assert(index, 'O estágio ativo não contém extensão integral.')
  return index
}

function validateCoverage(evidence, base, sha, prior, references) {
  assert.equal(evidence.catalogSha256, sha)
  const knownImages = new Set([provisional.contentSha256, '3a54dd7273f1ea2a50f5c1313ebb8023f65c3f086f8f69a0f49f2c19e0506257'])
  const absent = new Set(), remapped = new Set(), targets = new Set()
  for (const item of evidence.absent) {
    const row = prior.get(item.key), group = base.groups.get(item.key)
    assert(row && group && !absent.has(item.key) && !group.art.some(Boolean) && !references.references[item.key], item.key)
    assert.equal(item.reason, 'official-placeholder')
    assert.equal(item.source, row.source)
    assert(references.provisionalUrls.has(item.source) && knownImages.has(row.jpegSha), item.key)
    assert.equal(row.jpegSha, item.jpegSha)
    assert.equal(row.printing, item.printing)
    assert(group.group.links.some(link => link.printing === item.printing && (link.faceName ?? null) === item.faceName), item.key)
    absent.add(item.key)
  }
  for (const item of evidence.remapped) {
    const row = prior.get(item.key), group = base.groups.get(item.target)
    assert(row && group && !base.groups.has(item.key) && !remapped.has(item.key) && !targets.has(item.target), item.key)
    assert(group.art.some(Boolean) && references.references[item.target], item.key)
    assert.equal(row.printing, item.printing)
    assert.equal(row.source, item.source)
    assert.equal(row.jpegSha, item.jpegSha)
    assert(group.group.links.some(link => link.printing === item.printing && (link.faceName ?? null) === item.faceName), item.key)
    remapped.add(item.key)
    targets.add(item.target)
  }
  return { absent, remapped }
}

function validateTransitions(transitions, base, prior, references) {
  const covered = new Set()
  for (const { key, target, printing, faceName, source, currentSource, reason } of transitions) {
    const old = prior.get(key)
    const current = base.groups.get(target)
    assert(old && current && key !== target && !covered.has(key), 'Transição de arte inválida: ' + key)
    assert(old.printing === printing && old.source === source && isHash(source) && isHash(currentSource), key)
    assert(key.endsWith(':' + current.group.view), key)
    assert(!base.groups.get(key)?.art.some(Boolean) && current.art.some(Boolean) && references.references[target], key)
    assert(!references.provisionalUrls.has(currentSource) &&
      current.group.links.some(link => link.printing === printing && (link.faceName ?? null) === faceName), key)
    const image = base.printings.get(printing)?.image
    assert((reason === 'same-image' && source === currentSource) ||
      (reason === 'single-face-token' && faceName === null && current.group.view === 'standard' &&
        !base.groups.has(key) && image && digest(image) === currentSource), key)
    covered.add(key)
  }
  return covered
}

function transfer(publication, extension, old, oldExtension) {
  const legacy = publication.catalog.resources
  const names = new Set(old?.catalog.resources.map(row => row.sha256) ?? [])
  const legacyReuse = legacy.reduce((sum, row) => sum + (names.has(row.sha256) ? row.bytes : 0), 0)
  const oldParts = new Set(oldExtension && [...oldExtension.resources, oldExtension.references].map(row => row.sha256))
  const parts = new Map([...extension.resources, extension.references].map(row => [row.sha256, row.bytes]))
  let integralBytes = 0, integralReuse = 0
  for (const [hash, bytes] of parts) {
    integralBytes += bytes
    if (oldParts.has(hash)) integralReuse += bytes
  }
  const baseBytes = publication.package.bytes
  const baseTransfer = old?.package.sha256 === publication.package.sha256 ? 0 : baseBytes - legacyReuse
  return { baseBytes, legacyReuse, integralBytes, integralReuse, integralManifestBytes: publication.integral.bytes,
    totalBytes: baseBytes + integralBytes + publication.integral.bytes,
    baseTransfer, integralTransfer: integralBytes - integralReuse,
    deltaBytes: baseTransfer + integralBytes - integralReuse +
      (old?.integral?.sha256 === publication.integral.sha256 ? 0 : publication.integral.bytes) }
}

export async function prepareLocalIntegral({ publicationFile, packageFile, referencesFile,
  destination, cache, caches = [], reuse, maxNew = 64, coverageFile, transitions = [] }) {
  assert(Number.isSafeInteger(maxNew) && maxNew >= 0 && maxNew <= 1200, 'Limite de geração inválido.')
  const root = resolve(destination)
  return exclusive(root, async () => {
    const input = await json(publicationFile)
    const expected = validatePublication(input, origin)
    const base = await readArchive(packageFile, expected.sha256)
    assert.deepEqual(base.manifest, expected.manifest)
    const stampBytes = await readFile(referencesFile)
    validateStampFile(stampBytes, input)
    const index = await readIndex(referencesFile, base.manifest.version)
    const references = { references: index.references, provisionalUrls: new Set([
      ...index.provisionalUrls, ...provisional.urlSha256, ...prepared.additionalProvisionalUrls,
    ]) }
    const oldBytes = await readOptional(join(root, 'manifest.json'))
    const old = oldBytes && JSON.parse(oldBytes)
    assert(old?.catalog.coverage !== 'full' || base.manifest.coverage === 'full',
      'Uma amostra não pode substituir um catálogo completo.')
    const oldExtension = old?.integral && await readExtension(root, old)
    const oldState = old?.integral && await readOptional(stateName(root, old))
    const localState = oldState && JSON.parse(oldState)
    const priorFile = reuse ?? localState?.file
    assert(!old || priorFile,
      'Retome com o recibo integral da publicação ativa.')
    assert(base.manifest.coverage !== 'full' || priorFile,
      'A preparação integral exige o recibo da base aprovada para comparar cobertura.')
    const prior = await readState(priorFile, old?.integral && old.package.sha256)
    const evidence = coverageFile && await json(coverageFile)
    const coverage = evidence && validateCoverage(evidence, base, expected.sha256, prior, references)
    const reconciled = validateTransitions(transitions, base, prior, references)
    const { rows, blocked, counts } = await generateRows(base, references, { prior, caches, cache, maxNew, coverage, reconciled })
    const report = { catalog: base.manifest.version, coverage: base.manifest.counts, counts, blocked,
      documented: coverage && { absent: coverage.absent.size, remapped: coverage.remapped.size, reconciled: reconciled.size } }
    await atomic(join(root, '.integral-report.json'), JSON.stringify(report))
    if (transitions.length) console.log(`${reconciled.size} vínculos de arte reconciliados.`)
    assert(!blocked.length, blocked.length + ' vínculos integrais bloqueados. Consulte .integral-report.json.')
    assert.equal(rows.filter(Boolean).length, base.manifest.counts.indexed)

    const resources = []
    const assets = new Map()
    const refs = Buffer.alloc(rows.length * 2)
    for (const [i, row] of rows.entries()) if (row) refs.writeUInt16LE(row.ordinal, i * 2)
    for (let first = 0; first < rows.length; first += chunkSize) {
      const batch = rows.slice(first, first + chunkSize)
      const { bytes, part } = encode(blockData(batch))
      resources.push({ ...part, slot: resources.length, first, rows: batch.length, indexed: batch.filter(Boolean).length })
      assets.set(part.sha256, bytes)
    }
    const { bytes, part } = encode(refs)
    assets.set(part.sha256, bytes)
    const descriptor = { algorithm, catalog: base.manifest.version, catalogSha256: expected.sha256,
      hashBytes, featureBytes, chunkSize, fingerprint,
      contentSha256: digest(JSON.stringify([...resources.map(resource => resource.sha256), part.sha256])) }
    const version = digest(JSON.stringify(descriptor))
    const extension = { format: 1, version, catalog: descriptor.catalog, catalogSha256: expected.sha256, descriptor,
      rows: rows.length, indexed: base.manifest.counts.indexed, resources: resources.map(resource => ({ ...resource, version })),
      references: { ...part, format: 'group-link-u16le-v1' } }
    const extBytes = Buffer.from(JSON.stringify(extension))
    assert(extBytes.length <= MAX_MANIFEST, 'Manifesto integral excede o limite instalado.')
    const hash = digest(extBytes)
    const packageBytes = await readFile(packageFile)
    assert.equal(digest(packageBytes), expected.sha256)
    assert.equal(packageBytes.length, expected.bytes)
    const name = checkedName(base.manifest.version + '-' + expected.sha256.slice(0, 12) + '.atrade', packageName)
    const indexSha = digest(stampBytes)
    const stampName = base.manifest.version + '-' + indexSha.slice(0, 12) + '-references.json.gz'
    const next = {
      format: 1, engine: input.engine, catalog: input.catalog,
      package: { url: name, bytes: expected.bytes, sha256: expected.sha256 },
      incremental: { url: stampName, bytes: stampBytes.length, sha256: indexSha },
      integral: { manifest: 'integral/' + hash + '.json', blocks: 'integral/', bytes: extBytes.length, sha256: hash },
    }
    const previous = old?.integral?.sha256 === hash && old?.incremental.sha256 === indexSha
      ? old.previous : old && 'history/' + digest(oldBytes) + '.json'
    if (previous) next.previous = previous
    validatePublication(next, origin)
    await mkdir(join(root, 'integral'), { recursive: true })
    await mkdir(join(root, 'history'), { recursive: true })
    for (const [key, data] of assets) await writeIfDifferent(join(root, 'integral', key), data)
    await verifyIntegral(extension, base, expected.sha256, part => readFile(join(root, 'integral', part.sha256)),
      (key, printing, data, i) => {
        assert.equal(printing, rows[i]?.printing ?? null, key)
        if (printing) assert(data.equals(rows[i].bytes), key)
      })
    await writeIfDifferent(join(root, next.integral.manifest), extBytes)
    await writeIfDifferent(join(root, name), packageBytes)
    await writeIfDifferent(join(root, stampName), stampBytes)
    if (previous && previous !== old?.previous) await writeIfDifferent(join(root, previous), oldBytes)
    const archive = row => receipt(row.key, row.printing, row.source, row.jpegSha, row.bytes)
    const receipts = rows.filter(Boolean).map(archive)
    // Keep historical receipts for documented exclusions so future staging can
    // distinguish them from new losses and reconsider a newly available source.
    if (coverage) for (const key of [...coverage.absent, ...coverage.remapped]) receipts.push(archive(prior.get(key)))
    const saved = await saveState(join(cache, 'states'), expected.sha256, receipts)
    const manifest = Buffer.from(JSON.stringify(next))
    const result = { ...report, extensionSha256: hash, version, state: saved, publicationBytes: manifest.length,
      transfer: transfer(next, extension, old, oldExtension) }
    await atomic(join(root, '.integral-report.json'), JSON.stringify(result))
    if (evidence) await writeIfDifferent(join(root, '.coverage-' + expected.sha256 + '.json'), Buffer.from(JSON.stringify(evidence)))
    await atomic(stateName(root, next), JSON.stringify({ packageSha256: expected.sha256, file: saved.file }))
    await writeIfDifferent(join(root, 'manifest.json'), manifest)
    return result
  })
}

export async function rollbackLocalIntegral(root) {
  return exclusive(root, async () => {
    const active = await readFile(join(root, 'manifest.json'))
    const current = JSON.parse(active)
    const path = checkedName(current.previous, historyFile)
    const previous = await readFile(join(root, path))
    assert.equal(path, 'history/' + digest(previous) + '.json')
    const restored = JSON.parse(previous)
    assert(current.catalog.coverage !== 'full' || restored.catalog.coverage === 'full',
      'Uma amostra não pode substituir um catálogo completo.')
    await verifyStage(root, restored)
    const recovery = 'history/' + digest(active) + '.json'
    await writeIfDifferent(join(root, recovery), active)
    restored.previous = recovery
    if (current.catalog.version !== restored.catalog.version && current.catalog.coverage === 'full') {
      restored.rollbackFrom = current.catalog.version
    }
    await atomic(join(root, 'manifest.json'), JSON.stringify(restored))
    return restored.catalog.version
  })
}

export async function pruneLocalIntegral(root) {
  return exclusive(root, async () => {
    const current = await json(join(root, 'manifest.json'))
    const keep = new Set()
    const retained = [current]
    if (current.previous) {
      const previous = checkedName(current.previous, historyFile)
      const bytes = await readFile(join(root, previous))
      assert.equal(previous, 'history/' + digest(bytes) + '.json')
      retained.push(JSON.parse(bytes))
    }
    for (const entry of retained) {
      const index = await verifyStage(root, entry)
      keep.add(entry.package.url)
      keep.add(entry.incremental.url)
      if (index) {
        keep.add(entry.integral.manifest)
        for (const part of [...index.resources, index.references]) keep.add('integral/' + part.sha256)
      }
    }
    const assets = (await readdir(join(root, 'integral'))).filter(name => /^[a-f0-9]{64}(?:\.json)?$/.test(name))
      .map(name => 'integral/' + name)
    const packages = (await readdir(root)).filter(name => packageName.test(name) || indexName.test(name))
    const removed = [...assets, ...packages].filter(name => !keep.has(name))
    for (const name of removed) await unlink(join(root, name))
    return removed
  })
}
