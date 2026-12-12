#!/usr/bin/env bash
# Zero-trust deterministic verification gate v3 (observe | enforce + diff-scoped syntax/lint).
# Exit codes: 0 = PASS (or observe), 1 = GATE FAIL, 2 = POLICY/LOCK VIOLATION, 3 = CONFIG ERROR
set -euo pipefail

CONFIG_PATH="${HARNESS_CONFIG:-.harness/harness.json}"
ARTIFACTS_DIR="${HARNESS_ARTIFACTS:-.harness/artifacts}"
mkdir -p "$ARTIFACTS_DIR"

if [ ! -f "$CONFIG_PATH" ]; then
  echo "ERROR: Missing harness config at $CONFIG_PATH" >&2
  exit 3
fi

python3 - "$CONFIG_PATH" "$ARTIFACTS_DIR" <<'PY'
import fnmatch, json, os, re, shlex, subprocess, sys, time
from datetime import datetime, timezone
from pathlib import Path

cfg_path, artifacts_dir = sys.argv[1], sys.argv[2]
cfg = json.load(open(cfg_path))
mode = os.environ.get("HARNESS_MODE", cfg.get("mode", "enforce"))
base_ref = os.environ.get("HARNESS_BASE_REF", cfg.get("base_ref", "HEAD"))
locked_paths = cfg.get("locked_paths", [])
limits = cfg.get("limits", {})
max_files = int(limits.get("max_changed_files", 50))
architect_mode = os.environ.get("HARNESS_ARCHITECT") == "1"

def run(cmd, timeout=180):
    t0 = time.monotonic()
    p = subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=timeout)
    return {
        "returncode": p.returncode,
        "duration_s": round(time.monotonic() - t0, 2),
        "stdout_tail": p.stdout[-4000:],
        "stderr_tail": p.stderr[-4000:],
    }

ref_check = subprocess.run(f"git rev-parse --verify {base_ref}", shell=True, capture_output=True)
diff_base = base_ref if ref_check.returncode == 0 else "HEAD"
diff_names = subprocess.run(
    f"git diff --name-only {diff_base}", shell=True, capture_output=True, text=True
).stdout.splitlines()
untracked = subprocess.run(
    "git ls-files --others --exclude-standard", shell=True, capture_output=True, text=True
).stdout.splitlines()
changed = sorted(set(
    x.strip() for x in diff_names + untracked
    if x.strip() and not x.strip().startswith(".harness/artifacts/") and not x.strip().startswith("test-results/")
))

policy_violations = []

if not architect_mode:
    for f in changed:
        for pat in locked_paths:
            if fnmatch.fnmatch(f, pat) or (pat.endswith("/**") and f.startswith(pat[:-3])):
                policy_violations.append(f"LOCKED_PATH_MODIFIED: {f} matches {pat}")

if len(changed) > max_files:
    policy_violations.append(f"SCOPE_CREEP: {len(changed)} changed files exceeds limit {max_files}")

diff_text = subprocess.run(
    f"git diff -U0 {diff_base}", shell=True, capture_output=True, text=True
).stdout
secret_pats = [
    (r"^\+.*(AKIA[0-9A-Z]{16})", "AWS_ACCESS_KEY"),
    (r"^\+.*(ghp_[A-Za-z0-9]{36})", "GITHUB_PAT"),
    (r"^\+.*(sk-[A-Za-z0-9]{20,})", "API_SECRET_KEY"),
    (r"^\+.*-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----", "PRIVATE_KEY"),
]
for rx, label in secret_pats:
    if re.search(rx, diff_text, re.MULTILINE):
        policy_violations.append(f"SECRET_DETECTED_IN_DIFF: {label}")

if not limits.get("allow_skipped_tests", False):
    if re.search(r"^\+.*\b(?:test|it|describe)\.skip\s*\(", diff_text, re.MULTILINE):
        policy_violations.append("ZERO_SKIP_VIOLATION: added *.skip() in diff")
    if re.search(r"^\+.*@pytest\.mark\.skip", diff_text, re.MULTILINE):
        policy_violations.append("ZERO_SKIP_VIOLATION: added @pytest.mark.skip in diff")

commit_sha = subprocess.run("git rev-parse HEAD", shell=True, capture_output=True, text=True).stdout.strip()
bundle = {
    "timestamp_utc": datetime.now(timezone.utc).isoformat(),
    "mode": mode,
    "commit": commit_sha,
    "diff_base": diff_base,
    "changed_files_count": len(changed),
    "changed_files": changed,
    "policy_violations": policy_violations,
    "gates": [],
    "overall": "FAIL",
}

if policy_violations:
    bundle["overall"] = "POLICY_VIOLATION"
    out_file = os.path.join(artifacts_dir, "proof-bundle.json")
    json.dump(bundle, open(out_file, "w"), indent=2)
    print(f"POLICY VIOLATION ({len(policy_violations)}) [mode={mode}]:", file=sys.stderr)
    for v in policy_violations:
        print(f"  - {v}", file=sys.stderr)
    sys.exit(0 if mode == "observe" else 2)

all_ok = True

existing_changed = [f for f in changed if Path(f).is_file()]
py_changed = [f for f in existing_changed if f.endswith(".py")]
sh_changed = [f for f in existing_changed if f.endswith(".sh")]
json_changed = [f for f in existing_changed if f.endswith(".json")]
ts_changed = [f for f in existing_changed if f.endswith((".ts", ".tsx")) and not f.startswith("tests/tear/")]

diff_errs = []
t0_diff = time.monotonic()
for f in py_changed:
    p = subprocess.run(["python3", "-m", "py_compile", f], capture_output=True, text=True)
    if p.returncode != 0:
        diff_errs.append(f"py_compile {f}: {p.stderr.strip()}")
for f in sh_changed:
    p = subprocess.run(["bash", "-n", f], capture_output=True, text=True)
    if p.returncode != 0:
        diff_errs.append(f"bash -n {f}: {p.stderr.strip()}")
for f in json_changed:
    try:
        json.loads(Path(f).read_text())
    except Exception as exc:
        diff_errs.append(f"json {f}: {exc}")
if ts_changed and Path("node_modules/.bin/eslint").exists() and cfg.get("diff_eslint", True):
    quoted = " ".join(shlex.quote(f) for f in ts_changed)
    p = subprocess.run(f"npx eslint --quiet {quoted}", shell=True, capture_output=True, text=True, timeout=60)
    if p.returncode != 0:
        diff_errs.append(f"eslint (diff): {(p.stdout or p.stderr).strip()[-1200:]}")

bundle["gates"].append({
    "id": "diff_fast_check",
    "required": True,
    "status": "PASS" if not diff_errs else "FAIL",
    "duration_s": round(time.monotonic() - t0_diff, 2),
    "checked_files": len(py_changed) + len(sh_changed) + len(json_changed) + len(ts_changed),
    "errors": diff_errs,
})
if diff_errs:
    all_ok = False

if all_ok:
    for g in cfg.get("gates", []):
        required = bool(g.get("required", True))
        if not required and os.environ.get("HARNESS_RUN_OPTIONAL") != "1":
            bundle["gates"].append({"id": g["id"], "status": "SKIPPED_OPTIONAL"})
            continue
        res = run(g["command"], timeout=int(g.get("timeout_s", 300)))
        passed = res["returncode"] == 0
        if passed and not limits.get("allow_skipped_tests", False):
            if re.search(r"(?:#\s*skipped\s+[1-9]\d*|\b[1-9]\d*\s+skipped\b)", res["stdout_tail"], re.IGNORECASE):
                passed = False
                res["zero_skip_violation"] = True
        bundle["gates"].append({
            "id": g["id"],
            "command": g["command"],
            "required": required,
            "status": "PASS" if passed else "FAIL",
            **res,
        })
        if not passed:
            all_ok = False
            if required:
                break

subprocess.run("git checkout -- test-results 2>/dev/null || true", shell=True)

bundle["overall"] = "PASS" if all_ok else "FAIL"
out_file = os.path.join(artifacts_dir, "proof-bundle.json")
json.dump(bundle, open(out_file, "w"), indent=2)
passed_n = len([x for x in bundle["gates"] if x["status"] == "PASS"])
total_n = len([x for x in bundle["gates"] if x["status"] != "SKIPPED_OPTIONAL"])
print(f"verify_gate [{mode}]: {bundle['overall']} ({passed_n}/{total_n} gates passed) -> {out_file}")
sys.exit(0 if (all_ok or mode == "observe") else 1)
PY
