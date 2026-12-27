import hashlib
import json
import os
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


def request(path, token, accept):
    headers = {
        "Authorization": "Bearer " + token,
        "Accept": accept,
        "Cache-Control": "no-cache, no-store",
        "X-GitHub-Api-Version": "2026-03-10",
    }
    return opener.open(urllib.request.Request(API + path, headers=headers), timeout=45)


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
        verify_environment(get, "scanner-state-read")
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


def main(job):
    if job == "state":
        token = os.environ["STATE_TOKEN"]
        repository = api_json(PRIVATE, token)
        release = api_json(f"{PRIVATE}/releases/tags/integral-{INTEGRAL}", token)
        verify_state_release(repository, release, lambda asset_id: download_private_asset(asset_id, token))
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
            print(f"checked_at={int(time.time())}", file=output)
        print("Release privada, inventário e vínculo com o candidato conferidos.")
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
    except Exception:
        sys.exit("Publicação bloqueada. Falha ao consultar ou validar os dados esperados.")
