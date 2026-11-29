#!/usr/bin/env python3
"""Measure cold-start bundle cost for the Cloudflare Worker."""
import os
import re
import sys

BUNDLE_DIR = "/home/z/my-project/.cloudflare/output/v1/workers/default/bundle"
INDEX_JS = os.path.join(BUNDLE_DIR, "index.js")

# Read the main bundle
with open(INDEX_JS) as f:
    index_content = f.read()

# Find static imports: from"./_next/static/xxx.js"
static_imports = set()
for m in re.finditer(r'from"\./_next/static/([a-zA-Z0-9_~-]+\.js)"', index_content):
    static_imports.add(m.group(1))

# Find top-level await imports: await import(`./_next/static/xxx.js`)
await_imports = set()
for m in re.finditer(r'await import\(`\./_next/static/([a-zA-Z0-9_~-]+\.js)`\)', index_content):
    await_imports.add(m.group(1))

# Find SSR static imports (the bundle has two envs: rsc and ssr)
ssr_index = os.path.join(BUNDLE_DIR, "ssr/index.js")
if os.path.exists(ssr_index):
    with open(ssr_index) as f:
        ssr_content = f.read()
    for m in re.finditer(r'from"\./_next/static/([a-zA-Z0-9_~-]+\.js)"', ssr_content):
        static_imports.add(m.group(1))
    for m in re.finditer(r'await import\(`\./_next/static/([a-zA-Z0-9_~-]+\.js)`\)', ssr_content):
        await_imports.add(m.group(1))

# Calculate sizes
def chunk_size(name):
    for path in [
        os.path.join(BUNDLE_DIR, "_next/static", name),
        os.path.join(BUNDLE_DIR, "ssr/_next/static", name),
    ]:
        if os.path.exists(path):
            return os.path.getsize(path), path
    return None, None

index_size = os.path.getsize(INDEX_JS)
print(f"Main index.js: {index_size:,} bytes ({index_size/1024:.0f} KB)")
print()

# Static imports
print(f"Static imports ({len(static_imports)} chunks):")
static_total = 0
for name in sorted(static_imports):
    size, path = chunk_size(name)
    if size:
        static_total += size
        if size > 50_000:  # only show >50KB
            print(f"  {name:50s} {size:>8,} bytes ({size/1024:.0f} KB)")
print(f"  ... ({len(static_imports)} total)")
print(f"  Static imports total: {static_total:,} bytes ({static_total/1024:.0f} KB)")
print()

# Top-level await imports
print(f"Top-level await imports ({len(await_imports)} chunks):")
await_total = 0
for name in sorted(await_imports):
    size, path = chunk_size(name)
    if size:
        await_total += size
        print(f"  {name:50s} {size:>8,} bytes ({size/1024:.0f} KB)")
print(f"  Top-level await total: {await_total:,} bytes ({await_total/1024:.0f} KB)")
print()

# Wasm
wasm_total = 0
for root, dirs, files in os.walk(BUNDLE_DIR):
    for f in files:
        if f.endswith(".wasm"):
            path = os.path.join(root, f)
            size = os.path.getsize(path)
            wasm_total += size
            print(f"  Wasm: {path.replace(BUNDLE_DIR, '.'):60s} {size:>8,} bytes ({size/1024:.0f} KB)")
print(f"  Wasm total (all envs): {wasm_total:,} bytes ({wasm_total/1024:.0f} KB)")
print()

# Total
total = index_size + static_total + await_total + wasm_total
print(f"TOTAL COLD-START PAYLOAD:")
print(f"  index.js + static + await + wasm = {total:,} bytes ({total/1024/1024:.1f} MB)")
print()

# Top 10 biggest chunks (any kind)
all_chunks = static_imports | await_imports
chunk_sizes = []
for name in all_chunks:
    size, path = chunk_size(name)
    if size:
        chunk_sizes.append((name, size))
chunk_sizes.sort(key=lambda x: -x[1])
print(f"Top 15 biggest chunks in cold-start:")
for name, size in chunk_sizes[:15]:
    print(f"  {name:50s} {size:>8,} bytes ({size/1024:.0f} KB)")
