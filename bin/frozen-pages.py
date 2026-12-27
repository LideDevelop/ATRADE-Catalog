import concurrent.futures
import hashlib
import json
import pathlib
import sys
import tarfile
import urllib.request

ORIGIN = "https://lidedevelop.github.io/ATRADE-Catalog/"
RELEASE = "https://github.com/LideDevelop/ATRADE-Catalog/releases/download/"
BASE = "full-035f180b69b593b1"
inventory = json.loads(pathlib.Path("bin/frozen-pages-inventory.json").read_text())
inventory_assets = inventory["assets"]
legacy = {item["url"]: item for item in inventory["legacy"]}
mode, job = sys.argv[1:]
assert mode in {"stage", "promote", "rollback"}
assert job in {"prepare", "verify"}


def check(data, part):
    assert len(data) == part["bytes"], part
    assert hashlib.sha256(data).hexdigest() == part["sha256"], part
    return data


def read(url, maximum, public=False):
    headers = {"Cache-Control": "no-cache", "Origin": "https://example.test"}
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=70) as response:
        assert response.status == 200, url
        if public:
            assert response.headers["Access-Control-Allow-Origin"] == "*", url
        return response.read(maximum + 1)


def require_active(expected):
    data = read(ORIGIN + "manifest.json", 128 * 1024, public=True)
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


def prepare():
    pinned = {"bytes": 88280018, "sha256": "1c7358ba3a3610741d574b7563617b5fa42138a9718b8257c0f5e87dd4dbf9bc"}
    require_active(inventory["candidateHash"] if mode == "rollback" else inventory["currentHash"])
    if mode == "promote":
        public_assets()
        require_active(inventory["currentHash"])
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
            files.add(name)
            data = check(archive.extractfile(member).read(), inventory_assets[name])
            if name in {"candidate-manifest.json", "current-manifest.json"}:
                manifests[name] = data
            else:
                save(root, name, data)
        assert files == inventory_assets.keys()
    for name, part in legacy.items():
        data = check(read(RELEASE + part["version"] + "/" + name, part["bytes"]), part)
        save(root, name, data)
    selected = "candidate-manifest.json" if mode == "promote" else "current-manifest.json"
    save(root, "manifest.json", manifests[selected])
    save(root, ".nojekyll", b"")
    require_active(inventory["candidateHash"] if mode == "rollback" else inventory["currentHash"])
    print(f"Assembled {mode}, active SHA-256 {inventory_assets[selected]['sha256']}")


if job == "prepare":
    prepare()
else:
    expected = inventory["candidateHash"] if mode == "promote" else inventory["currentHash"]
    require_active(expected)
    public_assets()
    for package, part in legacy.items():
        if package.endswith(".atrade"):
            request = urllib.request.Request(ORIGIN + package, headers={"Range": "bytes=0-63", "Origin": "https://example.test"})
            with urllib.request.urlopen(request, timeout=30) as response:
                assert response.status == 206 and len(response.read(65)) == 64, package
                assert response.headers["Content-Range"] == f'bytes 0-63/{part["bytes"]}', package
    require_active(expected)
