#!/usr/bin/env bash
# FROZEN EVALUATOR + PROFILER BREAKDOWN for Nereidas Autoresearch (read-only to builder/evolver).
# Measures main entry JS gzip KB (primary), total JS gzip KB, total dist gzip KB, build time,
# and writes detailed chunk profiler breakdown to .harness/artifacts/profiler-last.json.
# Last line of stdout is strict JSON for ratchet.py.
set -euo pipefail

export VITE_SUPABASE_URL="${VITE_SUPABASE_URL:-https://sandbox.supabase.co}"
export VITE_SUPABASE_ANON_KEY="${VITE_SUPABASE_ANON_KEY:-sandbox-anon-key-placeholder-0000000000}"
export VITE_MERCADOPAGO_PUBLIC_KEY="${VITE_MERCADOPAGO_PUBLIC_KEY:-TEST-sandbox-public-key}"

mkdir -p .harness/artifacts
rm -rf dist

python3 - <<'PY'
import gzip, json, subprocess, sys, time
from pathlib import Path

t0 = time.monotonic()
p = subprocess.run("npm run build", shell=True, capture_output=True, text=True, timeout=200)
build_s = round(time.monotonic() - t0, 2)
if p.returncode != 0:
    print(p.stderr[-1000:], file=sys.stderr)
    sys.exit(1)

dist = Path("dist")
js_chunks = []
tot_raw = tot_gz = js_raw = js_gz = main_gz = 0
for f in dist.rglob("*"):
    if not f.is_file():
        continue
    b = f.read_bytes()
    gz = len(gzip.compress(b, compresslevel=9))
    rel = str(f.relative_to(dist))
    tot_raw += len(b)
    tot_gz += gz
    if f.suffix == ".js":
        js_raw += len(b)
        js_gz += gz
        js_chunks.append({"path": rel, "raw_kb": round(len(b)/1024, 2), "gz_kb": round(gz/1024, 2)})
        if rel.startswith("assets/index-") and rel.endswith(".js"):
            main_gz = round(gz / 1024, 2)

js_chunks.sort(key=lambda x: x["gz_kb"], reverse=True)
if main_gz == 0 and js_chunks:
    main_gz = js_chunks[0]["gz_kb"]

profiler = {
    "build_time_s": build_s,
    "main_js_gz_kb": main_gz,
    "total_js_gz_kb": round(js_gz / 1024, 2),
    "total_dist_gz_kb": round(tot_gz / 1024, 2),
    "js_chunk_count": len(js_chunks),
    "top_10_js_chunks": js_chunks[:10],
}
Path(".harness/artifacts/profiler-last.json").write_text(json.dumps(profiler, indent=2))

# Strict contract line for ratchet.py
print(json.dumps({
    "metric_name": "main_js_gz_kb",
    "value": main_gz,
    "higher_is_better": False,
    "secondary": {
        "total_js_gz_kb": profiler["total_js_gz_kb"],
        "total_dist_gz_kb": profiler["total_dist_gz_kb"],
        "build_time_s": build_s,
    },
}))
PY
