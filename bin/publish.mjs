import { spawnSync } from "node:child_process";
import { appendFile, copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { tmpdir } from "node:os";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fetchCatalogBlob, validatePublication } from "../src/catalog/publication.ts";
import { digest, readArchive, readIndex } from "./incremental.ts";
import { correctionBase, prepareGameCards } from "./game-correction.mjs";

const origin = "https://lidedevelop.github.io/ATRADE-Catalog/";
const atrade = "https://atradeapp.netlify.app";
const repository = "LideDevelop/ATRADE-Catalog";
const work = ".work", site = "site", candidate = join(work, "candidate");
const json = file => readFile(file, "utf8").then(JSON.parse);
const mode = process.argv[2] || "update";
const landing = '<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>Catálogo ATRADE</title><p>Catálogo independente ATRADE, com dados e descritores de referências do <a href="https://scryfall.com/">Scryfall</a>. Magic: The Gathering pertence à Wizards of the Coast.</p><a href="manifest.json">Manifesto</a>';
const output = async (name, value) => {
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
};
const command = (exe, args, capture = false) => {
  const result = spawnSync(exe, args, { stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit", encoding: "utf8" });
  if (result.status !== 0) throw new Error(`Falha em ${exe} ${args[0]}.`);
  return result.stdout;
};
const node = (script, ...args) => command(process.execPath, ["--experimental-transform-types", "bin/" + script, ...args]);

function relative(name, pattern) {
  if (typeof name !== "string" || !pattern.test(name)) throw new Error("Caminho publicado inválido.");
  return name;
}

async function activeManifest() {
  const url = new URL("manifest.json?atrade-check=" + Date.now(), origin).href;
  return Buffer.from(await (await fetchCatalogBlob(url, 128 * 1024)).arrayBuffer());
}

async function assertActive(expected) {
  if (digest(await activeManifest()) !== expected)
    throw new Error("A publicação ativa mudou durante a preparação.");
}

async function verifiedFile(url, file, bytes, sha) {
  if (!Number.isSafeInteger(bytes) || bytes < 1 || !/^[a-f0-9]{64}$/.test(sha))
    throw new Error("Metadados de integridade inválidos.");
  const blob = await fetchCatalogBlob(url, bytes);
  const data = new Uint8Array(await blob.arrayBuffer());
  if (data.length !== bytes || digest(data) !== sha) throw new Error("Arquivo publicado com integridade inválida.");
  await writeFile(file, data);
}

async function loadActive(manifest, directory = site) {
  const validated = validatePublication(manifest, origin + "manifest.json");
  if (validated.manifest.coverage !== "full" || !validated.url.startsWith(origin))
    throw new Error("A automação exige o catálogo completo ativo no Pages.");
  const name = relative(manifest.package.url, /^full-[a-f0-9]+-[a-f0-9]{12}\.atrade$/);
  const file = join(directory, name);
  await verifiedFile(origin + name, file, validated.bytes, validated.sha256);
  const base = await readArchive(file, validated.sha256);
  if (JSON.stringify(base.manifest) !== JSON.stringify(validated.manifest))
    throw new Error("O manifesto publicado diverge do pacote.");
  let indexFile;
  if (manifest.incremental) {
    const index = manifest.incremental;
    const indexName = relative(index.url, /^full-[a-f0-9]+-[a-f0-9]{12}-references\.json\.gz$/);
    if (index.bytes > 16 * 1024 * 1024 || indexName !== base.manifest.version + "-" + index.sha256.slice(0, 12) + "-references.json.gz")
      throw new Error("Índice publicado fora dos limites.");
    indexFile = join(directory, indexName);
    await verifiedFile(origin + indexName, indexFile, index.bytes, index.sha256);
  } else {
    const bootstrap = await json("bootstrap/manifest.json");
    indexFile = "bootstrap/references.json.gz";
    const data = await readFile(indexFile);
    if (bootstrap.catalogVersion !== base.manifest.version || bootstrap.packageSha256 !== validated.sha256 ||
        data.length !== bootstrap.bytes || digest(data) !== bootstrap.sha256)
      throw new Error("O bootstrap precisa corresponder à versão ativa.");
  }
  await readIndex(indexFile, base.manifest.version);
  if (manifest.integral) {
    const extension = manifest.integral;
    if (extension.blocks !== "integral/" || extension.manifest !== "integral/" + extension.sha256 + ".json" ||
        extension.bytes > 2 * 1024 * 1024)
      throw new Error("Endereço de extensão inválido.");
    await mkdir(join(directory, "integral"), { recursive: true });
    await verifiedFile(origin + extension.manifest, join(directory, extension.manifest), extension.bytes, extension.sha256);
    const m = await json(join(directory, extension.manifest));
    const { verifyIntegral } = await import("./integral-blocks.mjs");
    await verifyIntegral(m, base, validated.sha256, async part => {
      const hash = relative(part.sha256, /^[a-f0-9]{64}$/);
      if (part.bytes > 128 * 1024) throw new Error("Bloco integral acima do limite.");
      const target = join(directory, "integral", hash);
      await verifiedFile(origin + "integral/" + hash, target, part.bytes, hash);
      return readFile(target);
    });
  }
  return { file, indexFile, validated };
}

async function copyIntegral(manifest, from, to) {
  if (!manifest.integral) return;
  await mkdir(join(to, "integral"), { recursive: true });
  const index = await json(join(from, manifest.integral.manifest));
  for (const path of [manifest.integral.manifest, ...[...index.resources, index.references].map(part => "integral/" + part.sha256)]) {
    await copyFile(join(from, path), join(to, path));
  }
}

async function preserveHistory(current, directory, source) {
  const identity = manifest => JSON.stringify([manifest.package, manifest.incremental, manifest.integral]);
  const loaded = new Set([identity(current)]);
  const visited = new Set();
  let pointer = current.previous;
  while (pointer) {
    const name = relative(pointer, /^(?:previous\.json|history\/[a-f0-9]{64}\.json)$/);
    if (visited.has(name) || visited.size >= 16) throw new Error("Cadeia de histórico inválida.");
    visited.add(name);
    const bytes = source ? await readFile(join(source, name)) :
      Buffer.from(await (await fetchCatalogBlob(origin + name, 128 * 1024)).arrayBuffer());
    if (name.startsWith("history/") && digest(bytes) !== name.slice(8, -5))
      throw new Error("Manifesto de histórico corrompido.");
    const previous = JSON.parse(bytes);
    if (!loaded.has(identity(previous))) {
      if (source) {
        for (const item of [previous.package, previous.incremental])
          await copyFile(join(source, item.url), join(directory, item.url));
        await copyIntegral(previous, source, directory);
      } else await loadActive(previous, directory);
      loaded.add(identity(previous));
    }
    if (name.startsWith("history/")) await mkdir(join(directory, "history"), { recursive: true });
    await writeFile(join(directory, name), bytes);
    pointer = previous.previous;
  }
}

async function attachIndex(manifest, indexFile) {
  const data = await readFile(indexFile);
  const sha256 = digest(data);
  const url = manifest.catalog.version + "-" + sha256.slice(0, 12) + "-references.json.gz";
  const target = join(site, url);
  if (indexFile !== target) await copyFile(indexFile, target);
  return { ...manifest, incremental: { url, bytes: data.length, sha256 } };
}

function validateSource(source) {
  const url = new URL(source?.jsonl_download_uri);
  if (url.protocol !== "https:" || url.hostname !== "data.scryfall.io" || url.username || url.password ||
      !Number.isSafeInteger(source.compressed_size) || source.compressed_size < 1 ||
      source.compressed_size > 1024 * 1024 * 1024 || !Number.isFinite(Date.parse(source.updated_at)))
    throw new Error("Snapshot Scryfall incompatível ou fora dos limites gratuitos.");
  return source;
}

async function sourceMeta() {
  // Fixture input is accepted only from a local invocation, never via workflow inputs.
  if (!process.env.GITHUB_ACTIONS && process.env.ATRADE_CATALOG_SOURCE_FIXTURE)
    return json(process.env.ATRADE_CATALOG_SOURCE_FIXTURE);
  const response = await fetch("https://api.scryfall.com/bulk-data", {
    headers: { Accept: "application/json", "User-Agent": "ATRADE-Catalog/1.0 (GitHub Actions)" },
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error("Scryfall indisponível para detectar o snapshot.");
  return validateSource((await response.json()).data.find(source => source.type === "all_cards"));
}

async function downloadSnapshot(source) {
  const { jsonl_download_uri: url, compressed_size: length } = validateSource(source);
  const response = await fetch(url, {
    headers: { Accept: "application/gzip", "User-Agent": "ATRADE-Catalog/1.0 (GitHub Actions)" },
    redirect: "error",
    signal: AbortSignal.timeout(15 * 60000),
  });
  if (!response.ok || !response.body) throw new Error("Scryfall indisponível para baixar o snapshot.");
  let received = 0;
  const file = join(work, "all-cards.jsonl.gz");
  await pipeline(Readable.fromWeb(response.body), async function* (chunks) {
    for await (const chunk of chunks) {
      received += chunk.length;
      if (received > length) throw new Error("Snapshot maior que o tamanho anunciado.");
      yield chunk;
    }
  }, createWriteStream(file));
  if (received !== length) throw new Error("Snapshot incompleto.");
  return file;
}

async function writeSite(current, previous) {
  if (previous) {
    delete previous.previous;
    delete previous.rollbackFrom;
    current.previous = "previous.json";
    await writeFile(join(site, "previous.json"), JSON.stringify(previous) + "\n");
  }
  await writeFile(join(site, ".nojekyll"), "");
  await writeFile(join(site, "index.html"), landing);
  await writeFile(join(site, "manifest.json"), JSON.stringify(current) + "\n");
  await output("integral_sha", current.integral?.sha256 ?? "");
  await output("publish", "true");
  await output("version", current.catalog.version);
  await output("package_sha", current.package.sha256);
  await output("index_sha", current.incremental.sha256);
}

async function saveRollback(current, base) {
  const folder = "rollback-site";
  await mkdir(folder, { recursive: true });
  await copyFile(base.file, join(folder, current.package.url));
  if (current.incremental) await copyFile(base.indexFile, join(folder, current.incremental.url));
  await copyIntegral(current, site, folder);
  await preserveHistory(current, folder, site);
  await copyFile(join(work, "active-manifest.json"), join(folder, "manifest.json"));
  await writeFile(join(folder, "index.html"), landing);
  await writeFile(join(folder, ".nojekyll"), "");
}

async function stageRelease(next, current, currentWithIndex, base) {
  await assertActive(digest(await readFile(join(work, "active-manifest.json"))));
  await writeFile(join(work, "release.json"), JSON.stringify(next));
  await preserveHistory(current, site);
  await saveRollback(current, base);
  await writeSite(next, currentWithIndex);
  await output("release", "true");
}

async function plan() {
  await mkdir(work, { recursive: true });
  const data = await activeManifest();
  const current = JSON.parse(data);
  validatePublication(current, origin + "manifest.json");
  if (!current.integral || !current.incremental) throw new Error("A manutenção requer uma publicação integral ativa.");
  await writeFile(join(work, "active-manifest.json"), data);
  await output("active_sha", digest(data));
  if (process.env.MAINTENANCE_MODE === "verify") return;
  if (current.package.sha256 === correctionBase) {
    await output("refresh", "true");
    return;
  }
  const source = await sourceMeta();
  const newer = Date.parse(source.updated_at) > Date.parse(current.catalog.sourceDate);
  if (newer) await writeFile(join(work, "source.json"), JSON.stringify(source));
  await output("refresh", newer ? "true" : "false");
}

async function activeState() {
    const current = await json(join(work, "active-manifest.json"));
    const durable = join(work, "integral-active-state");
    const saved = await json(join(durable, "pointer.json"));
    if (saved.integralSha256 !== current.integral.sha256 ||
        !/^[a-f0-9]{64}-integral-state.json.gz$/.test(saved.state))
      throw new Error("Estado durável incompatível com a publicação ativa.");
    const reuse = join(durable, saved.state);
    const coverage = join(durable, "coverage.json");
    const proof = await json(coverage);
    if (proof.catalogSha256 !== current.package.sha256) throw new Error("Evidência de cobertura incompatível.");
    const { readState } = await import("./integral-rows.mjs");
    await readState(reuse, current.package.sha256);
    return { current, reuse, coverage };
}

async function prepare() {
  await mkdir(site, { recursive: true });
  const { current, reuse, coverage } = await activeState();
  await assertActive(digest(await readFile(join(work, "active-manifest.json"))));
  const base = await loadActive(current);
  const currentWithIndex = await attachIndex(current, base.indexFile);
  const next = await buildCandidate(current, base, reuse, coverage);
  if (next) await stageRelease(next, current, currentWithIndex, base);
}

async function buildCandidate(current, base, reuse, coverage) {
  if (current.package.sha256 === correctionBase) {
    await prepareGameCards(base, candidate, join(work, "checkpoints"), coverage);
  } else {
    const source = await json(join(work, "source.json"));
    const dump = await downloadSnapshot(source);
    node("catalog.ts", "--full", "--input", dump, "--input-is-all-cards", "--source-date", source.updated_at,
      "--cache-dir", join(work, "checkpoints"), "--out", candidate, "--base", base.file,
      "--base-sha", base.validated.sha256, "--base-index", base.indexFile,
      ...(coverage ? ["--integral-update", "--coverage-carry", coverage] : []));
  }
  if (!(await json(join(candidate, "result.json"))).changed) {
    console.log("Snapshot sem alterações relevantes para o scanner.");
    await output("publish", "false");
    return;
  }
  const catalog = await json(join(candidate, "manifest.json"));
  const file = join(candidate, catalog.version + ".atrade");
  node("package-catalog.ts", candidate, "--out", file);
  const sha256 = digest(await readFile(file));
  await readArchive(file, sha256);
  const name = catalog.version + "-" + sha256.slice(0, 12) + ".atrade";
  await copyFile(file, join(site, name));
  const manifest = {
    format: 1, engine: catalog.engine, catalog,
    package: { url: name, bytes: (await readFile(file)).length, sha256 },
  };
  validatePublication(manifest, origin + "manifest.json");
  const indexFile = join(candidate, "references.json.gz");
  await readIndex(indexFile, catalog.version);
  let next = await attachIndex(manifest, indexFile);
  {
    const localStage = join(work, "integral-stage");
    const publicationFile = join(candidate, "publication.json");
    await writeFile(publicationFile, JSON.stringify(next));
    const proof = await json(join(candidate, "coverage-carry.json"));
    const transitions = await json(join(candidate, "reference-transitions.json"));
    const coverageFile = join(candidate, "coverage-bound.json");
    await writeFile(coverageFile, JSON.stringify({ ...proof, catalogSha256: sha256 }));
    const { prepareLocalIntegral, verifyLocalIntegral } = await import("./integral-stage.mjs");
    const run = await prepareLocalIntegral({ publicationFile, packageFile: file, referencesFile: indexFile,
      destination: localStage, cache: join(work, "checkpoints"), caches: [join(work, "checkpoints/reference-images")],
      reuse, coverageFile, transitions, maxNew: 64 });
    await verifyLocalIntegral(localStage);
    const result = await json(join(localStage, "manifest.json"));
    next = { ...next, integral: result.integral };
    await copyIntegral(next, localStage, site);
    const stateDir = join(work, "integral-next-state");
    await mkdir(stateDir, { recursive: true });
    await copyFile(run.state.file, join(stateDir, basename(run.state.file)));
    await copyFile(coverageFile, join(stateDir, "coverage.json"));
    await writeFile(join(stateDir, "pointer.json"), JSON.stringify({
      integralSha256: next.integral.sha256, state: basename(run.state.file),
    }));
  }
  return next;
}

async function previewGameCards() {
  if (process.env.GITHUB_ACTIONS) throw new Error("Prévia exclusiva para uso local.");
  const { current, reuse, coverage } = await activeState();
  if (current.package.sha256 !== correctionBase) throw new Error("Base incorreta para a prévia.");
  const input = resolve(process.argv[3]);
  const base = { file: join(input, current.package.url), indexFile: join(input, current.incremental.url) };
  await mkdir(site, { recursive: true });
  const next = await buildCandidate(current, base, reuse, coverage);
  await writeFile(join(site, "manifest.json"), JSON.stringify(next));
  console.log(next.catalog.version, next.integral.sha256);
}

async function release() {
  const manifest = await json(join(work, "release.json"));
  const tag = manifest.catalog.version;
  const files = [manifest.package, manifest.incremental];
  const endpoint = `repos/${repository}/releases/tags/${tag}`;
  let row;
  try { row = JSON.parse(command("gh", ["api", endpoint], true)); } catch { /* A first release has no tag yet. */ }
  if (!row) {
    command("gh", ["release", "create", tag, ...files.map(file => join(site, file.url)), "--repo", repository,
      "--title", tag, "--notes", "Metadados e descritores de referências Scryfall para o Scanner ATRADE."]);
    row = JSON.parse(command("gh", ["api", endpoint], true));
  }
  for (const file of files) {
    const asset = row.assets.find(asset => asset.name === file.url);
    if (asset?.state !== "uploaded" || asset.size !== file.bytes || asset.digest !== "sha256:" + file.sha256)
      throw new Error("O GitHub não confirmou os bytes e o SHA-256 do asset da release.");
  }
}

async function verify() {
  const expected = {
    version: process.env.EXPECTED_CATALOG_VERSION,
    packageSha: process.env.EXPECTED_PACKAGE_SHA,
    indexSha: process.env.EXPECTED_INDEX_SHA,
    integralSha: process.env.EXPECTED_INTEGRAL_SHA || undefined,
  };
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      const live = JSON.parse(await activeManifest());
      if (live.catalog.version !== expected.version || live.package.sha256 !== expected.packageSha ||
          live.incremental?.sha256 !== expected.indexSha || live.integral?.sha256 !== expected.integralSha)
        throw new Error("A publicação ainda não propagou.");
      const publication = validatePublication(live, origin + "manifest.json");
      if (!publication.url.startsWith(origin)) throw new Error("O pacote deve permanecer no Pages.");
      relative(live.incremental.url, /^full-[a-f0-9]+-[a-f0-9]{12}-references\.json\.gz$/);
      for (const name of ["manifest.json", live.package.url, live.incremental.url]) {
        const response = await fetch(origin + name, { method: "HEAD", headers: { Origin: atrade },
          redirect: "error", signal: AbortSignal.timeout(8000), cache: "no-store" });
        const cors = response.headers.get("access-control-allow-origin");
        if (!response.ok || !["*", atrade].includes(cors)) throw new Error("O Pages não confirmou CORS.");
      }
      if (live.integral) await loadActive(live, await mkdtemp(join(tmpdir(), "atrade-published-")));
      for (const file of live.integral ? [] : [live.package, live.incremental]) {
        const url = origin + file.url;
        const response = await fetch(url, { headers: { Origin: atrade }, redirect: "error",
          signal: AbortSignal.timeout(120000), cache: "no-store" });
        const cors = response.headers.get("access-control-allow-origin");
        if (!["*", atrade].includes(cors)) throw new Error("CORS ausente no download publicado.");
        const bytes = await fetchCatalogBlob(url, file.bytes, undefined, response);
        if (bytes.size !== file.bytes || digest(new Uint8Array(await bytes.arrayBuffer())) !== file.sha256)
          throw new Error("Falha de integridade no download publicado.");
      }
      console.log("Catálogo disponível no Pages com CORS.");
      return;
    } catch (error) {
      if (attempt === 11) throw error;
      await new Promise(resolve => setTimeout(resolve, 10000));
    }
  }
}

async function integralLocal() {
  if (process.env.GITHUB_ACTIONS) throw new Error("A preparação integral permanece local neste marco.");
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      "catalog-dir": { type: "string" },
      publication: { type: "string" },
      package: { type: "string" },
      references: { type: "string" },
      destination: { type: "string" },
      cache: { type: "string", default: ".work/integral-cache" },
      "jpeg-cache": { type: "string", multiple: true, default: [] },
      reuse: { type: "string" },
      coverage: { type: "string" },
      "max-new": { type: "string", default: "64" },
    },
  });
  if (!values.destination) throw new Error("Informe --destination para a preparação local.");
  const integral = await import("./integral-stage.mjs");
  if (mode === "integral-local-verify") return console.log((await integral.verifyLocalIntegral(values.destination)).version);
  if (mode === "integral-local-rollback") return console.log(await integral.rollbackLocalIntegral(values.destination));
  if (mode === "integral-local-prune") return console.log(JSON.stringify(await integral.pruneLocalIntegral(values.destination)));
  if (mode !== "integral-local") throw new Error("Modo integral local inválido.");

  let { publication, package: packageFile, references } = values;
  const cache = resolve(values.cache);
  if (values["catalog-dir"]) {
    if (publication || packageFile || references) throw new Error("Use --catalog-dir ou os três arquivos já preparados.");
    const dir = resolve(values["catalog-dir"]);
    const catalog = await json(join(dir, "manifest.json"));
    await mkdir(cache, { recursive: true });
    packageFile = join(cache, catalog.version + ".atrade");
    node("package-catalog.ts", dir, "--out", packageFile);
    const bytes = await readFile(packageFile);
    const sha256 = digest(bytes);
    publication = join(cache, catalog.version + "-" + sha256.slice(0, 12) + ".publication.json");
    await writeFile(publication, JSON.stringify({ format: 1, engine: catalog.engine, catalog, package: {
      url: catalog.version + "-" + sha256.slice(0, 12) + ".atrade", bytes: bytes.length, sha256,
    } }));
    references = join(dir, "references.json.gz");
  }
  if (!publication || !packageFile || !references) {
    throw new Error("Informe --catalog-dir ou --publication, --package e --references.");
  }
  const result = await integral.prepareLocalIntegral({
    publicationFile: publication, packageFile, referencesFile: references, destination: values.destination,
    cache, caches: values["jpeg-cache"], reuse: values.reuse && resolve(values.reuse), maxNew: Number(values["max-new"]),
    coverageFile: values.coverage,
  });
  console.log(JSON.stringify(result));
}

try {
  if (mode === "release") await release();
  else if (mode === "verify") await verify();
  else if (mode === "plan") await plan();
  else if (mode === "verify-state") { await activeState(); console.log("Recibos incrementais e versão ativa conferidos."); }
  else if (mode === "predeploy") await assertActive(relative(process.env.EXPECTED_ACTIVE_SHA, /^[a-f0-9]{64}$/));
  else if (mode.startsWith("integral-local")) await integralLocal();
  else if (mode === "update") await prepare();
  else if (mode === "preview-game") await previewGameCards();
  else throw new Error("Modo inválido.");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
