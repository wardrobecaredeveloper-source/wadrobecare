#!/usr/bin/env python3
"""Add `export const dynamic = 'force-dynamic'` to pages that query the DB
but aren't already marked dynamic. This prevents prerender errors at build
time on Vercel when DATABASE_URL points to a remote Postgres."""
import re
import sys
from pathlib import Path

# Pages to patch
PAGES = [
    "src/app/delivery-charges/page.tsx",
    "src/app/faq/page.tsx",
    "src/app/account/profiles/page.tsx",
    "src/app/account/page.tsx",
    "src/app/account/profile/page.tsx",
    "src/app/account/addresses/page.tsx",
    "src/app/account/orders/page.tsx",
    "src/app/about/page.tsx",
    "src/app/page.tsx",
    "src/app/shop/page.tsx",
    "src/app/product/[slug]/page.tsx",
]

ROOT = Path("/home/z/my-project/extracted")

DYNAMIC_LINE = "export const dynamic = 'force-dynamic'\n"

patched = 0
skipped = 0
for rel in PAGES:
    p = ROOT / rel
    if not p.exists():
        print(f"  ⚠ Missing: {rel}")
        continue
    src = p.read_text()

    # Already has force-dynamic — skip
    if "force-dynamic" in src:
        print(f"  ✓ Already has force-dynamic: {rel}")
        skipped += 1
        continue

    # Find the last import line, insert after it
    # Strategy: find the LAST `import ... from '...'` line and insert a blank line + our export after it
    lines = src.split("\n")
    last_import_idx = -1
    for i, line in enumerate(lines):
        if re.match(r"^import\s+.*\s+from\s+['\"]", line) or re.match(r"^import\s+['\"]", line):
            last_import_idx = i

    if last_import_idx == -1:
        # Fallback: insert at the very top
        lines.insert(0, DYNAMIC_LINE.rstrip())
        lines.insert(1, "")
    else:
        # Insert a blank line after the last import, then our export
        # Make sure we don't already have a blank line right after
        insert_at = last_import_idx + 1
        if insert_at < len(lines) and lines[insert_at].strip() == "":
            lines.insert(insert_at + 1, DYNAMIC_LINE.rstrip())
        else:
            lines.insert(insert_at, "")
            lines.insert(insert_at + 1, DYNAMIC_LINE.rstrip())

    p.write_text("\n".join(lines))
    print(f"  ✅ Patched: {rel}")
    patched += 1

print(f"\nDone. Patched: {patched}, Skipped (already had it): {skipped}")
