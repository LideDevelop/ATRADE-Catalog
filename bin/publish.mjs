import { spawnSync } from "node:child_process";
import { appendFile, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fetchCatalogBlob, validatePublication } from "../src/catalog/publication.ts";
import { digest, readArchive, readIndex } from "./incremental.ts";
import { restorePreparedCorrection } from "./prepared-correction.mjs";
import preparedCorrection from "./prepared-correction.json" with { type: "json" };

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

async function remoteJson(name) {
  const url = new URL(name, origin).href;
  return JSON.parse(await (await fetchCatalogBlob(url, 2 * 1024 * 1024)).text());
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
  return { file, indexFile, validated };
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
  await writeFile(join(site, "manifest.json"), JSON.stringify(current) + "\n");
  await writeFile(join(site, ".nojekyll"), "");
  await writeFile(join(site, "index.html"), landing);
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
  if (current.previous) {
    const previous = await remoteJson(relative(current.previous, /^previous\.json$/));
    await loadActive(previous, folder);
    await writeFile(join(folder, "previous.json"), JSON.stringify(previous) + "\n");
  }
  await writeFile(join(folder, "manifest.json"), JSON.stringify(current) + "\n");
  await writeFile(join(folder, "index.html"), landing);
  await writeFile(join(folder, ".nojekyll"), "");
}

async function stageRelease(next, current, currentWithIndex, base) {
  await writeFile(join(work, "release.json"), JSON.stringify(next));
  await saveRollback(current, base);
  await writeSite(next, currentWithIndex);
  await output("release", "true");
}

async function prepare() {
  if (!["bootstrap", "update", "rollback"].includes(mode)) throw new Error("Modo inválido.");
  await mkdir(work, { recursive: true });
  await mkdir(site, { recursive: true });
  const current = await remoteJson("manifest.json");
  const preparedBase = mode === "update" && preparedCorrection.bases.find(base => base.version === current.catalog.version);
  const source = mode === "update" && !preparedBase ? await sourceMeta() : null;
  if (source && Date.parse(source.updated_at) <= Date.parse(current.catalog.sourceDate)) {
    console.log("O manifesto publicado já corresponde ao snapshot.");
    await output("publish", "false");
    return;
  }
  const base = await loadActive(current);
  const currentWithIndex = await attachIndex(current, base.indexFile);
  if (preparedBase) {
    const { publication: next, archive, index } = await restorePreparedCorrection(base, preparedBase, preparedCorrection.additionalProvisionalUrls);
    validatePublication(next, origin + "manifest.json");
    const packageFile = relative(next.package.url, /^full-[a-f0-9]+-[a-f0-9]{12}\.atrade$/);
    const indexFile = relative(next.incremental.url, /^full-[a-f0-9]+-[a-f0-9]{12}-references\.json\.gz$/);
    await writeFile(join(site, packageFile), archive);
    await writeFile(join(site, indexFile), index);
    await stageRelease(next, current, currentWithIndex, base);
    return;
  }
  if (mode === "bootstrap") {
    await saveRollback(current, base);
    if (current.previous) {
      const old = await remoteJson(relative(current.previous, /^previous\.json$/));
      const saved = await loadActive(old);
      await writeSite(currentWithIndex, await attachIndex(old, saved.indexFile));
    } else await writeSite(currentWithIndex);
    return;
  }
  if (mode === "rollback") {
    await saveRollback(current, base);
    const old = await remoteJson(relative(current.previous, /^previous\.json$/));
    const saved = await loadActive(old);
    await writeSite({ ...await attachIndex(old, saved.indexFile), rollbackFrom: current.catalog.version }, currentWithIndex);
    return;
  }
  const dump = await downloadSnapshot(source);
  node("catalog.ts", "--full", "--input", dump, "--input-is-all-cards", "--source-date", source.updated_at,
    "--cache-dir", join(work, "checkpoints"), "--out", candidate, "--base", base.file,
    "--base-sha", base.validated.sha256, "--base-index", base.indexFile);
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
  const next = await attachIndex(manifest, indexFile);
  await stageRelease(next, current, currentWithIndex, base);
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
  };
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      const live = await remoteJson("manifest.json");
      if (live.catalog.version !== expected.version || live.package.sha256 !== expected.packageSha ||
          live.incremental?.sha256 !== expected.indexSha)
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
      for (const file of [live.package, live.incremental]) {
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

try {
  if (mode === "release") await release();
  else if (mode === "verify") await verify();
  else await prepare();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
