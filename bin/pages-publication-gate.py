import hashlib
import json
import os
import pathlib
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

API = "https://api.github.com"
PUBLIC = "/repos/LideDevelop/ATRADE-Catalog"
PRIVATE = "/repos/LideDevelop/ATRADE-Catalog-State"
LEGACY_WORKFLOW = 444198180
FROZEN_WORKFLOW = 470199098
MANAGED_WORKFLOW = 443872841
OLD_FROZEN_SHA = "38ff935037ec1de312fe7c510b30cae70e719953"
INTEGRAL = "93c59eb91b266c28fffd6d6907546b16c8d10b984ec9f6facde07b290b7aa104"
PACKAGE = "55b43262ff50de7da2144e412664bad2f272212cff16a7d29b10c029e0c70672"
STATE = "b42456c99db0890b7d96295ab50f041c112b452bcdce022ee8d825b77b056321"
STATE_NAME = STATE + "-integral-state.json.gz"
ASSETS = {
    "pointer.json": (183, "5db73667dcc967dd8d028d19fafa7ba21976c767e329f4bd359af5c4120e5fab"),
    "coverage.json": (680947, "d36d6a04c4c68284060900b7b0c6a44e640ee9f05ab9de570d13f163a745320f"),
    STATE_NAME: (23521357, STATE),
}


class GateError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise GateError(message)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


opener = urllib.request.build_opener(NoRedirect())


def request(path, token, accept, method="GET", data=None, content_type="application/json", origin=API):
    headers = {
        "Authorization": "Bearer " + token,
        "Accept": accept,
        "Cache-Control": "no-cache, no-store",
        "X-GitHub-Api-Version": "2026-03-10",
        "Content-Type": content_type,
    }
    return opener.open(urllib.request.Request(origin + path, data=data, headers=headers, method=method), timeout=45)


def api_json(path, token):
    with request(path, token, "application/vnd.github+json") as response:
        return json.loads(response.read(2 * 1024 * 1024 + 1))


def verify_environment(get, name):
    env = get(f"/environments/{name}")
    policies = get(f"/environments/{name}/deployment-branch-policies")
    require(env["deployment_branch_policy"]["custom_branch_policies"] is True and
            [(rule["name"], rule["type"]) for rule in policies["branch_policies"]] == [("main", "branch")] and
            policies["total_count"] == 1, f"O ambiente {name} precisa autorizar apenas a branch main.")


def verify_remote(get, run_sha, phase):
    main = get("/branches/main")
    require(main["commit"]["sha"] == run_sha, "O main mudou desde o despacho.")
    require(get("/pages")["build_type"] == "workflow", "O Pages não está em modo workflow.")
    require(get(f"/actions/workflows/{LEGACY_WORKFLOW}")["state"] == "disabled_manually",
            "O workflow legado precisa estar desativado.")
    verify_environment(get, "github-pages")
    if phase == "promote":
        require(main["protected"] is True, "A branch que acessa o estado privado precisa estar protegida.")
        verify_environment(get, "ATRADE_STATE_RW_TOKEN")
    if get(f"/actions/workflows/{FROZEN_WORKFLOW}")["state"] != "disabled_manually":
        old = get(f"/actions/workflows/{FROZEN_WORKFLOW}/runs?head_sha={OLD_FROZEN_SHA}&per_page=100")
        require(old["total_count"] == len(old["workflow_runs"]) and old["total_count"] >= 3,
                "Não foi possível comprovar a janela de reexecução da publicação anterior.")
        cutoff = datetime.now(timezone.utc) - timedelta(days=30)
        require(all(run["status"] == "completed" and
                    datetime.fromisoformat(run["created_at"].replace("Z", "+00:00")) < cutoff
                    for run in old["workflow_runs"]), "Publicações congeladas anteriores ainda podem ser reexecutadas.")
    for workflow in (LEGACY_WORKFLOW, MANAGED_WORKFLOW, FROZEN_WORKFLOW):
        runs = get(f"/actions/workflows/{workflow}/runs?per_page=100")
        require(runs["total_count"] == len(runs["workflow_runs"]) and
                all(run["status"] == "completed" for run in runs["workflow_runs"]),
                "Há publicação anterior pendente ou o inventário de execuções mudou.")


def verify_artifact(listing, name, artifact_id, run_sha):
    matches = [item for item in listing["artifacts"] if item["name"] == name]
    require(listing["total_count"] == 1 and len(matches) == 1, "Artefato deste despacho ausente ou ambíguo.")
    artifact = matches[0]
    require(str(artifact["id"]) == artifact_id and artifact["expired"] is False and
            artifact["size_in_bytes"] > 0 and artifact["workflow_run"]["head_sha"] == run_sha and
            re.fullmatch(r"sha256:[a-f0-9]{64}", artifact.get("digest") or ""),
            "Identidade ou integridade do artefato incompatível.")


def verify_state_release(repository, release, fetch_asset):
    require(repository["full_name"] == "LideDevelop/ATRADE-Catalog-State" and repository["private"] is True,
            "Repositório privado incompatível.")
    require(release["id"] == 499415176 and release["tag_name"] == "integral-" + INTEGRAL and
            release["immutable"] is True and release["draft"] is False, "Release privada incompatível.")
    assets = release["assets"]
    require(len(assets) == len(ASSETS) and {item["name"] for item in assets} == ASSETS.keys(),
            "Inventário privado incompatível.")
    evidence = {}
    for item in assets:
        name = item["name"]
        size, digest = ASSETS[name]
        require(item["size"] == size and item["digest"] == "sha256:" + digest and item["state"] == "uploaded",
                "Metadados de ativo privado incompatíveis.")
        with fetch_asset(int(item["id"])) as response:
            data = response.read(size + 1)
        require(len(data) == size and hashlib.sha256(data).hexdigest() == digest,
                "Tamanho ou SHA-256 do ativo privado incompatível.")
        if name != STATE_NAME:
            evidence[name] = json.loads(data)
    pointer = evidence["pointer.json"]
    require(pointer["integralSha256"] == INTEGRAL and pointer["state"] == STATE_NAME and
            evidence["coverage.json"]["catalogSha256"] == PACKAGE, "Vínculo privado incompatível com o candidato.")


def download_private_asset(asset_id, token):
    try:
        return request(f"{PRIVATE}/releases/assets/{asset_id}", token, "application/octet-stream")
    except urllib.error.HTTPError as error:
        with error:
            require(error.code in (302, 303, 307, 308), "O download privado foi recusado.")
            url = error.headers.get("Location", "")
    redirect = urlsplit(url)
    require(redirect.scheme == "https" and redirect.netloc in
            ("release-assets.githubusercontent.com", "objects.githubusercontent.com"),
            "Destino do ativo privado incompatível.")
    # O token só é enviado ao endpoint autenticado da API.
    return opener.open(url, timeout=45)


def private_write(path, token, method, data=None):
    body = json.dumps(data).encode() if data is not None else None
    with request(PRIVATE + path, token, "application/vnd.github+json", method, body) as response:
        return json.load(response) if response.status != 204 else None


def upload_private(release_id, name, data, token):
    require(re.fullmatch(r"[a-z0-9.-]+", name), "Nome de ativo privado inválido.")
    path = f"{PRIVATE}/releases/{release_id}/assets?name={name}"
    with request(path, token, "application/vnd.github+json", "POST", data, "application/octet-stream",
                 "https://uploads.github.com") as response:
        asset = json.load(response)
    require(asset["name"] == name and asset["state"] == "uploaded" and asset["size"] == len(data) and
            asset["digest"] == "sha256:" + hashlib.sha256(data).hexdigest(), "Ativo privado gravado diverge.")
    return asset


def verify_write(token):
    with request(PRIVATE, token, "application/vnd.github+json") as response:
        repository = json.load(response)
        expires = response.headers.get("GitHub-Authentication-Token-Expiration")
    require(repository["private"] is True and repository["full_name"] == "LideDevelop/ATRADE-Catalog-State",
            "Repositório de estado incompatível.")
    if expires:
        expiry = datetime.fromisoformat(expires.replace(" UTC", "+00:00"))
        require(expiry > datetime.now(timezone.utc), "Credencial privada vencida.")
        print("Vencimento do PAT (UTC): " + expiry.astimezone(timezone.utc).isoformat())
    else:
        print("O GitHub não informou vencimento para o PAT autenticado.")
    tag = f"scanner-state-check-{int(os.environ['GITHUB_RUN_ID'])}"
    draft = private_write("/releases", token, "POST", {"tag_name": tag, "target_commitish": "main", "draft": True})
    release_path = f"/releases/{int(draft['id'])}"
    try:
        require(draft["draft"] is True and draft["tag_name"] == tag, "Rascunho de verificação incompatível.")
        data = b"ATRADE state permission check\n"
        asset = upload_private(draft["id"], "permission-check.txt", data, token)
        with download_private_asset(int(asset["id"]), token) as response:
            require(response.read(len(data) + 1) == data, "A leitura do ativo de verificação divergiu.")
    finally:
        private_write(release_path, token, "DELETE")
    print("Escrita, leitura e limpeza de rascunho verificadas no estado privado.")


def lookup_state(tag, token, missing_ok=False):
    try:
        return api_json(f"{PRIVATE}/releases/tags/{tag}", token)
    except urllib.error.HTTPError as error:
        if error.code == 404 and missing_ok:
            return None
        raise


def state_contents(release, integral, package, token):
    tag = "integral-" + integral
    require(release["tag_name"] == tag and release["immutable"] is True and release["draft"] is False,
            "A release do índice ativo precisa estar selada.")
    assets = {item["name"]: item for item in release["assets"]}
    state_names = [name for name in assets if re.fullmatch(r"[a-f0-9]{64}-integral-state\.json\.gz", name)]
    require(len(release["assets"]) == len(assets) == 3 and len(state_names) == 1 and
            {"pointer.json", "coverage.json"} <= assets.keys(), "Arquivo ou inventário do estado incompatível.")
    contents = {}
    for name, item in assets.items():
        size = item["size"]
        digest = item["digest"]
        limit = 64 * 1024 * 1024 if name == state_names[0] else 2 * 1024 * 1024
        require(0 < size <= limit and re.fullmatch(r"sha256:[a-f0-9]{64}", digest or "") and
                item["state"] == "uploaded", "Metadados do estado fora dos limites.")
        with download_private_asset(int(item["id"]), token) as response:
            data = response.read(size + 1)
        require(len(data) == size and digest == "sha256:" + hashlib.sha256(data).hexdigest(),
                "Bytes do estado privado incompatíveis.")
        contents[name] = data
    validate_state_contents(contents, integral, package)
    return contents


def validate_state_contents(contents, integral, package):
    pointer = json.loads(contents["pointer.json"])
    name = pointer["state"]
    require(re.fullmatch(r"[a-f0-9]{64}-integral-state\.json\.gz", name) and
            set(contents) == {name, "pointer.json", "coverage.json"} and
            pointer["integralSha256"] == integral and
            hashlib.sha256(contents[name]).hexdigest() == name[:64] and
            json.loads(contents["coverage.json"])["catalogSha256"] == package, "Vínculo do estado incompatível.")


def seal_state(token, directory):
    live = json.loads(pathlib.Path(".work/release.json").read_bytes())
    integral, package = live["integral"]["sha256"], live["package"]["sha256"]
    require(all(re.fullmatch(r"[a-f0-9]{64}", value) for value in (integral, package)), "Identidade inválida.")
    names = list(directory.iterdir())
    require(len(names) == 3 and all(path.is_file() and path.stat().st_size <= 64 * 1024 * 1024 for path in names),
            "Inventário local privado incompatível.")
    contents = {path.name: path.read_bytes() for path in names}
    validate_state_contents(contents, integral, package)
    tag = "integral-" + integral
    existing = lookup_state(tag, token, missing_ok=True)
    if existing:
        require(contents == state_contents(existing, integral, package, token), "O selo existente tem bytes distintos.")
        return
    draft = private_write("/releases", token, "POST", {"tag_name": tag, "target_commitish": "main", "draft": True})
    path = f"/releases/{int(draft['id'])}"
    require(draft["draft"] is True and draft["tag_name"] == tag, "Rascunho do estado incompatível.")
    try:
        for name, data in contents.items():
            upload_private(draft["id"], name, data, token)
    except Exception:
        private_write(path, token, "DELETE")
        raise
    release = private_write(path, token, "PATCH", {"draft": False})
    require(contents == state_contents(release, integral, package, token), "O estado relido diverge do selo.")
    print("Estado incremental selado e relido.")


def main(job):
    if job in ("state", "load-state", "seal-state"):
        token = os.environ.get("STATE_TOKEN")
        require(token, "O secret ATRADE_STATE_RW_TOKEN do ambiente protegido está ausente.")
    if job == "state":
        repository = api_json(PRIVATE, token)
        release = api_json(f"{PRIVATE}/releases/tags/integral-{INTEGRAL}", token)
        verify_state_release(repository, release, lambda asset_id: download_private_asset(asset_id, token))
        verify_write(token)
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            print(f"checked_at={int(time.time())}", file=output)
        print("Release privada, inventário e vínculo com o candidato conferidos.")
        return
    if job == "load-state":
        directory = pathlib.Path(".work/integral-active-state")
        live = json.loads(pathlib.Path(".work/active-manifest.json").read_bytes())
        integral, package = live["integral"]["sha256"], live["package"]["sha256"]
        require(all(re.fullmatch(r"[a-f0-9]{64}", value) for value in (integral, package)), "Identidade inválida.")
        data = state_contents(lookup_state("integral-" + integral, token), integral, package, token)
        directory.mkdir(parents=True, exist_ok=False)
        for name, value in data.items():
            (directory / name).write_bytes(value)
        return
    if job == "seal-state":
        seal_state(token, pathlib.Path(".work/integral-next-state"))
        return
    if job == "storage":
        listing = api_json(f"{PUBLIC}/actions/artifacts?per_page=100", os.environ["GH_TOKEN"])
        require(listing["total_count"] == len(listing["artifacts"]), "Inventário de armazenamento incompleto.")
        used = sum(a["size_in_bytes"] for a in listing["artifacts"] if not a["expired"])
        reserve = sum(file.stat().st_size + 4096 for name in ("site", "rollback-site")
                      for file in pathlib.Path(name).rglob("*") if file.is_file())
        require(used + reserve + 2_000_000 <= 500_000_000, "Aguarde a expiração dos artefatos do Pages.")
        return

    require(job in ("preflight", "deploy"), "Verificação desconhecida.")
    token = os.environ["GH_TOKEN"]
    run = os.environ["GITHUB_RUN_ID"]
    run_sha = os.environ["GITHUB_SHA"]
    def get(path):
        return api_json(PUBLIC + path, token)

    phase = os.environ["PHASE"]
    require(phase in ("promote", "rollback"), "Fase desconhecida.")
    verify_remote(get, run_sha, phase)
    if job == "deploy":
        verify_artifact(get(f"/actions/runs/{run}/artifacts?per_page=100"), os.environ["ARTIFACT_NAME"],
                        os.environ["ARTIFACT_ID"], run_sha)
        if phase == "promote":
            checked_at = os.environ["STATE_CHECKED_AT"]
            require(checked_at.isdecimal() and 0 <= int(time.time()) - int(checked_at) <= 300,
                    "A conferência do estado privado está ausente ou expirou. Faça novo despacho.")
    print("Configuração de publicação conferida.")


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except GateError as error:
        sys.exit(f"Publicação bloqueada. {error}")
    except urllib.error.HTTPError as error:
        sys.exit(f"Publicação bloqueada. API retornou HTTP {error.code} durante a verificação.")
    except Exception:
        sys.exit("Publicação bloqueada. Falha ao consultar ou validar os dados esperados.")
