import concurrent.futures
import hashlib
import json
import os
import pathlib
import sys
import tarfile
import time
import urllib.request

ORIGIN = "https://lidedevelop.github.io/ATRADE-Catalog/"
RELEASE = "https://github.com/LideDevelop/ATRADE-Catalog/releases/download/"
BASE = "full-035f180b69b593b1"
PREVIOUS = "full-d8a3d0cf736b6797"
PACKAGE_HASH = "55b43262ff50de7da2144e412664bad2f272212cff16a7d29b10c029e0c70672"
INTEGRAL_HASH = "93c59eb91b266c28fffd6d6907546b16c8d10b984ec9f6facde07b290b7aa104"
inventory = json.loads(pathlib.Path("bin/frozen-pages-inventory.json").read_text())
inventory_assets = inventory["assets"]
legacy = {item["url"]: item for item in inventory["legacy"]}


def check(data, part):
    assert len(data) == part["bytes"], part
    assert hashlib.sha256(data).hexdigest() == part["sha256"], part
    return data


def read(url, maximum, public=False):
    headers = {"Cache-Control": "no-cache, no-store", "Pragma": "no-cache", "Origin": "https://example.test"}
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=70) as response:
        assert response.status == 200, url
        if public:
            assert response.geturl() == url, "Redirecionamento inesperado no Pages"
            assert response.headers["Access-Control-Allow-Origin"] == "*", url
        return response.read(maximum + 1)


def require_active(expected):
    url = ORIGIN + f"manifest.json?atrade-check={time.time_ns()}"
    data = read(url, 128 * 1024, public=True)
    assert hashlib.sha256(data).hexdigest() == expected, "Active manifest changed"


def public_assets():
    verified = dict(legacy)
    for name, part in inventory_assets.items():
        if name not in {"candidate-manifest.json", "current-manifest.json"}:
            verified[name] = part
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(lambda item: check(read(ORIGIN + item[0], item[1]["bytes"], public=True), item[1]), verified.items()))
    print(f"Verified {len(verified)} public assets")


def save(root, path, data):
    target = root / path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data)


def validate_bundle(root, manifests):
    assets = inventory_assets | legacy

    def linked(part, path):
        assert path in assets, "Ativo referido ausente do inventário"
        assert all(part[key] == assets[path][key] for key in ("bytes", "sha256")), "Metadados divergentes"

    def publication(filename, value, version):
        check(value, inventory_assets[filename])
        manifest = json.loads(value)
        assert manifest["format"] == 1 and manifest["engine"] == "art-grid-v1"
        assert manifest["catalog"]["version"] == version
        for key in ("package", "incremental"):
            linked(manifest[key], manifest[key]["url"])
        assert not manifest.get("previous") or manifest["previous"] in assets
        return manifest

    candidate_bytes = manifests["candidate-manifest.json"]
    current_bytes = manifests["current-manifest.json"]
    assert hashlib.sha256(candidate_bytes).hexdigest() == inventory["candidateHash"]
    assert hashlib.sha256(current_bytes).hexdigest() == inventory["currentHash"]
    candidate = publication("candidate-manifest.json", candidate_bytes, BASE)
    current = publication("current-manifest.json", current_bytes, PREVIOUS)
    assert "integral" not in current and candidate["rollbackFrom"] == current["catalog"]["version"]
    previous = root / current["previous"]
    assert previous.is_file()
    previous_manifest = json.loads(previous.read_bytes())
    assert "integral" not in previous_manifest
    publication(current["previous"], previous.read_bytes(), "full-082de8e3a1fb17a2")
    extension = candidate["integral"]
    assert candidate["package"]["sha256"] == PACKAGE_HASH and extension["sha256"] == INTEGRAL_HASH
    linked(extension, extension["manifest"])
    integral = json.loads((root / extension["manifest"]).read_bytes())
    assert integral["format"] == 1 and integral["catalog"] == BASE and integral["catalogSha256"] == PACKAGE_HASH
    assert integral["rows"] == candidate["catalog"]["counts"]["groups"] == 57209
    assert integral["indexed"] == candidate["catalog"]["counts"]["indexed"] == 55573
    assert len(integral["resources"]) == 224
    parts = [*integral["resources"], integral["references"]]
    files = {extension["manifest"]}
    for part in parts:
        path = extension["blocks"] + part["sha256"]
        assert path not in files, "Ativo integral duplicado"
        linked(part, path)
        files.add(path)
    assert files == {name for name in assets if name.startswith(extension["blocks"])}


def prepare(mode, active_hash):
    pinned = {"bytes": 88280018, "sha256": "1c7358ba3a3610741d574b7563617b5fa42138a9718b8257c0f5e87dd4dbf9bc"}
    require_active(active_hash)
    if mode == "promote":
        public_assets()
        require_active(active_hash)
    bundle = pathlib.Path("frozen-pages.tar.gz")
    bundle.write_bytes(check(read(RELEASE + BASE + "/frozen-pages.tar.gz", pinned["bytes"]), pinned))
    root = pathlib.Path("site")
    manifests = {}
    with tarfile.open(bundle) as archive:
        files = set()
        for member in archive:
            if member.isdir():
                continue
            name = member.name.removeprefix("./")
            assert member.isfile() and name in inventory_assets and name not in files, name
            assert member.size == inventory_assets[name]["bytes"], name
            files.add(name)
            data = check(archive.extractfile(member).read(), inventory_assets[name])
            if name in {"candidate-manifest.json", "current-manifest.json"}:
                manifests[name] = data
            else:
                save(root, name, data)
        assert files == inventory_assets.keys()
    validate_bundle(root, manifests)
    for name, part in legacy.items():
        data = check(read(RELEASE + part["version"] + "/" + name, part["bytes"]), part)
        save(root, name, data)
    selected = "candidate-manifest.json" if mode == "promote" else "current-manifest.json"
    save(root, "manifest.json", manifests[selected])
    save(root, ".nojekyll", b"")
    require_active(active_hash)
    print(f"Assembled {mode}, target SHA-256 {inventory_assets[selected]['sha256']}")


def verify(mode):
    expected = inventory["candidateHash"] if mode == "promote" else inventory["currentHash"]
    require_active(expected)
    public_assets()
    for package, part in (legacy | inventory_assets).items():
        if package.endswith(".atrade"):
            request = urllib.request.Request(ORIGIN + package, headers={"Range": "bytes=0-63", "Origin": "https://example.test"})
            with urllib.request.urlopen(request, timeout=30) as response:
                assert response.status == 206 and len(response.read(65)) == 64, package
                assert response.headers["Content-Range"] == f'bytes 0-63/{part["bytes"]}', package
    require_active(expected)


if __name__ == "__main__":
    if sys.flags.optimize:
        sys.exit("As validações de integridade precisam estar habilitadas.")
    mode, job = sys.argv[1:]
    assert mode in {"promote", "rollback"}
    expected_active = inventory["candidateHash"] if mode == "rollback" else inventory["currentHash"]
    assert os.environ.get("EXPECTED_ACTIVE_SHA") == expected_active, "SHA-256 informado não é o ponto de partida aprovado"
    if job == "prepare":
        prepare(mode, expected_active)
    elif job == "predeploy":
        require_active(expected_active)
    elif job == "verify":
        verify(mode)
    else:
        sys.exit("Verificação desconhecida.")
