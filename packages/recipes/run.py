#!/usr/bin/env python3
"""Compile and run a recipe against one already selected results tab."""
import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
from urllib.parse import urlsplit

import yaml

HERE = Path(__file__).resolve().parent
# Add the exact digest in a reviewed change when a recipe completes live validation.
APPROVED_LIVE_RECIPES = frozenset()


class RecipeError(ValueError):
    pass


def require(condition, message):
    if not condition:
        raise RecipeError(message)


class RecipeLoader(yaml.SafeLoader):
    def compose_node(self, parent, index):
        if self.check_event(yaml.AliasEvent):
            raise RecipeError("Recipe aliases are unsupported")
        return super().compose_node(parent, index)

    def construct_mapping(self, node, deep=False):
        result = super().construct_mapping(node, deep)
        require(len(result) == len(node.value), "Duplicate recipe key")
        return result


def mapping(value, label):
    require(isinstance(value, dict), f"{label} must be a map")
    return value


def text(value, label):
    require(isinstance(value, str) and value.strip() and not any(ord(c) < 32 for c in value),
            f"{label} must be nonempty text without control characters")
    return value


def web_url(value, label):
    url = urlsplit(text(value, label))
    require(url.scheme in ("http", "https") and url.hostname and not url.username
            and not url.password and not url.fragment and not any(c.isspace() for c in value),
            f"{label} must be an HTTP(S) URL without credentials or a fragment")
    # Accessing port validates the range.
    _ = url.port
    return url


def origin(url):
    return f"{url.scheme}://{url.netloc}"


def number(value, label, *, optional=False):
    if optional and value is None:
        return 0
    minimum = 1 if optional else 0
    require(type(value) is int and minimum <= value <= 2**53 - 1,
            f"{label} must be an integer >= {minimum}" + (" or null" if optional else ""))
    return value


def path_prefix(value, label):
    value = text(value, label)
    require(value.startswith("/") and not value.startswith("//")
            and not any(c in value for c in "?#\\") and not any(c.isspace() for c in value),
            f"{label} must be an absolute URL path prefix")
    return value


def rel(value, label):
    if value is None or value == "":
        return ""
    value = text(value, label)
    require(not any(c.isspace() for c in value), f"{label} must be one HTML rel token")
    return value


def verify_extraction(value):
    extraction = mapping(value, "extraction")
    identity = mapping(extraction.get("case_id"), "extraction.case_id")
    identity["selector"] = text(identity.get("selector"), "case ID selector")
    if identity.get("attribute") is None:
        identity["attribute"] = ""
    else:
        identity["attribute"] = text(identity["attribute"], "case ID attribute")
    for name in ("cases", "parties", "docket"):
        table = mapping(extraction.get(name), f"extraction.{name}")
        text(table.get("table"), f"{name} table selector")
        fields = mapping(table.get("fields"), f"{name} fields")
        require(fields, f"{name} needs field mappings")
        for header, field in fields.items():
            text(header, f"{name} header")
            require(isinstance(field, str) and re.fullmatch(r"[a-z][a-z0-9_]*", field)
                    and field not in ("source_url", "data_trust", "__proto__", "constructor"), f"Invalid field in {name}")
        names = list(fields.values())
        require(len(set(names)) == len(names), f"Duplicate target field in {name}")
        require(("case_id" in names) == (name == "cases"),
                "Only the cases table must map a header to case_id")
    return extraction


def granted_url(env):
    target = web_url(env.get("LMBRIDGE_URL", "http://127.0.0.1:" + env.get("LMBRIDGE_PORT", "8767")), "LMBRIDGE_URL")
    require(target.scheme == "http" and target.hostname == "127.0.0.1" and target.port
            and target.path in ("", "/") and not target.query, "LMBRIDGE_URL must be the loopback bridge")
    token = env.get("LMBRIDGE_TOKEN", "")
    tab = env.get("LMBRIDGE_TAB", "")
    require((not token or re.fullmatch(r"[a-f0-9]{64}", token)) and (not tab or re.fullmatch(r"[1-9][0-9]*", tab)),
            "Set LMBRIDGE_TOKEN and LMBRIDGE_TAB from the granted bridge session")
    connection = http.client.HTTPConnection("127.0.0.1", target.port, timeout=10)
    try:
        connection.request("GET", "/tabs", headers={"Authorization": "Bearer " + token} if token else {})
        response = connection.getresponse()
        require(response.status == 200, "Bridge could not list granted tabs")
        tabs = json.load(response)["tabs"]
    finally:
        connection.close()
    if not tab and len(tabs) == 1:
        env["LMBRIDGE_TAB"] = str(tabs[0]["id"])
        return tabs[0]["url"]
    for candidate in tabs:
        if str(candidate["id"]) == tab:
            return candidate["url"]
    raise RecipeError("Selected tab is not granted in the extension")


def capture_stop_reason(env):
    if env.get("LMBROWSER_BACKEND") == "bridge" and env.get("LMBRIDGE_TOKEN"):
        # granted_url already validated this loopback endpoint and bearer.
        port = urlsplit(env["LMBRIDGE_URL"]).port
        connection = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
        try:
            connection.request("GET", "/status", headers={"Authorization": "Bearer " + env["LMBRIDGE_TOKEN"]})
            response = connection.getresponse()
            if response.status == 200:
                paused = json.load(response).get("paused")
                if paused == "Fetch returned HTTP 403":
                    return "bridge paused on HTTP 403; no retry"
                if paused:
                    return "bridge paused; review the popup for the reason; no retry"
        except (ValueError, OSError, http.client.HTTPException):
            pass
        finally:
            connection.close()
    return "capture interrupted; pause unconfirmed; no retry"


def prepare(recipe, fixture, confirm_live, env):
    require(recipe.get("version") == 1 and type(recipe["version"]) is int, "Expected recipe version 1")
    text(recipe.get("id"), "id")
    entry = mapping(recipe.get("entry"), "entry")
    require(entry.get("start") == "human_granted_results", "Expected an already prepared results tab")
    terms = mapping(recipe.get("terms"), "terms")
    access = terms.get("access")
    require(access in ("captcha_gated", "allowed", "prohibited"), "Unknown terms access value")
    if not fixture:
        require(access != "prohibited", "Recipe terms prohibit automation")
        verification = mapping(recipe.get("verification"), "verification")
        require(verification.get("live_validated") is True, "Live selectors need operator validation")
        require(confirm_live, "Confirm permitted use with --confirm-live after reviewing current terms")
        require(env.get("LMBROWSER_BACKEND") == "bridge", "Live recipes require a human-granted bridge tab")
    active = mapping(recipe.get("fixture"), "fixture") if fixture else {}

    backend = env.get("LMBROWSER_BACKEND", "cdp")
    if backend == "bridge":
        url = granted_url(env)
    else:
        require(fixture and backend == "cdp", "Headless CDP is supported only in fixture mode")
        url = env.get("LMBROWSER_START_URL")
    parsed = web_url(url, "selected tab URL")
    base = origin(parsed)
    if fixture:
        require(parsed.hostname == "127.0.0.1" and parsed.scheme == "http",
                "Fixture mode only accepts the IPv4 loopback fixture")
    else:
        expected = web_url(entry.get("origin"), "entry.origin")
        require(origin(expected) == entry["origin"] and base == entry["origin"], "Tab origin differs from recipe")

    results = mapping(active.get("result_list", recipe.get("result_list")), "result_list")
    page = mapping(active.get("pagination", recipe.get("pagination")), "pagination")
    detail = mapping(active.get("detail_links", recipe.get("detail_links")), "detail_links")
    results_prefix = path_prefix(results.get("path_prefix"), "result list path prefix")
    require(parsed.path.startswith(results_prefix), "Open the first results page before running")
    config = mapping(recipe.get("config", {}), "config")
    require(set(config) <= {"pace_ms", "max_pages", "max_details"}, "Unknown config key")
    notices = mapping(recipe.get("stop_notices", {}), "stop_notices")
    return {
        "cap_notice": text(notices["cap"], "cap notice").lower() if "cap" in notices else "",
        "expiry_notice": text(notices["expired"], "expiry notice").lower() if "expired" in notices else "",
        "result_ceiling": number(notices.get("result_ceiling"), "result_ceiling", optional=True),
        "start_url": url,
        "results_prefix": base + results_prefix,
        "detail_prefix": base + path_prefix(detail.get("path_prefix"), "detail path prefix"),
        "page_rel": rel(page.get("rel"), "pagination.rel"),
        "detail_rel": rel(detail.get("rel"), "detail_links.rel"),
        "extraction": verify_extraction(active.get("extraction", recipe.get("extraction"))),
        "max_pages": number(config.get("max_pages"), "max_pages", optional=True),
        "max_details": number(config.get("max_details"), "max_details", optional=True),
        "pace_ms": number(config.get("pace_ms", 0), "pace_ms"),
    }


def new_output(path):
    path = path.absolute()
    require(".." not in path.parts, "Output path cannot contain parent traversal")
    for parent in reversed(path.parents):
        info = parent.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid in (0, os.getuid())
                and (not info.st_mode & 0o022 or info.st_mode & stat.S_ISVTX),
                "Output parent must be a trusted directory")
    path.mkdir(mode=0o700)
    return path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("recipe", type=Path)
    parser.add_argument("output", type=Path, help="new directory for this run")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--fixture", action="store_true")
    mode.add_argument("--confirm-live", action="store_true")
    args = parser.parse_args()
    try:
        source = args.recipe.read_bytes()
        recipe = mapping(yaml.load(source, Loader=RecipeLoader), "recipe")
        env = dict(os.environ)
        if not args.fixture and mapping(recipe.get("verification"), "verification").get("live_validated") is True:
            require(hashlib.sha256(source).hexdigest() in APPROVED_LIVE_RECIPES,
                    "Live recipe requires a separately approved SHA-256 digest")
        plan = prepare(recipe, args.fixture, args.confirm_live, env)
        env["LMBROWSER_PACE_MS"] = str(plan["pace_ms"])
        env["LMBROWSER_EXPECTED_TAB_URL"] = plan["start_url"]
        output = new_output(args.output)
        capture = output / "capture"
        capture.mkdir(mode=0o700)
        plan_file = output / "plan.json"
        plan_file.write_text(json.dumps(plan, indent=2) + "\n", encoding="utf-8")
        program = HERE / "capture.lms"
        subprocess.run(["lmscript", str(program), str(plan_file), str(capture)], env=env, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        offline_env = {k: v for k, v in env.items() if not k.startswith(("LMBRIDGE_", "LMBROWSER_"))}
        subprocess.run(["lmscript", str(HERE / "parse-tables.lms"), str(plan_file), str(capture), str(output)],
                       env=offline_env, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if (output / "ceiling.json").exists():
            shutil.rmtree(output)
            raise RecipeError("Results reached the site ceiling. Treat them as capped and narrow the search.")
        print(json.dumps({"ok": True, "data_trust": "untrusted_page_data", "records": str(output / "records.json")}))
    except subprocess.CalledProcessError as error:
        stage = "capture" if Path(error.cmd[1]).name == "capture.lms" else "offline parsing"
        if stage == "offline parsing":
            shutil.rmtree(output)
            reason = "schema drift or parser failure; no output retained"
        else:
            reason = capture_stop_reason(env)
            for marker, message in (("cap-notice.html", "results capped; narrow the search"),
                                    ("expiry-notice.html", "session expired; re-run the search manually")):
                if (capture / marker).is_file():
                    reason = message
                    break
            (output / "PARTIAL.json").write_text(json.dumps({
                "status": "partial", "reason": reason, "data_trust": "untrusted_page_data",
                "files": sorted(path.name for path in capture.glob("*.html")),
            }, indent=2) + "\n")
        print(f"Recipe stopped during {stage}: {reason}", file=sys.stderr)
        return 1
    except (yaml.YAMLError, RecursionError):
        print("Recipe stopped: invalid YAML", file=sys.stderr)
        return 1
    except RecipeError as error:
        print(f"Recipe stopped: {error}", file=sys.stderr)
        return 1
    except (ValueError, OSError, KeyError, http.client.HTTPException):
        print("Recipe stopped: invalid input or unavailable local resource", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
