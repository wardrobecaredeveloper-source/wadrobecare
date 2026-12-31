"""
Robust Google Drive folder downloader.
1. Lists all files in the folder (recursively) using gdown's `skip_download=True`
2. Filters out files already on disk (skip-if-exists)
3. Downloads each missing file individually with retries + sleeps to avoid rate limits
"""
import os
import sys
import time
import hashlib
from pathlib import Path

import gdown

FOLDER_URL = os.environ.get("GDRIVE_URL", "https://drive.google.com/drive/folders/1ljabLyPFFj0RmP6Exuy5XtG3YjUsQvtm")
OUTPUT_DIR = Path(os.environ.get("OUTPUT_DIR", "/home/z/my-project/extracted/public"))
RETRIES = int(os.environ.get("RETRIES", "3"))
SLEEP_BETWEEN = float(os.environ.get("SLEEP_BETWEEN", "0.4"))  # seconds between files
SLEEP_BETWEEN_RETRIES = float(os.environ.get("SLEEP_RETRY", "4"))

OUTPUT_DIR.mkdir(parents=True, exist_ok=True)

print(f"[1/3] Listing files in Drive folder (this can take 30-60s for large folders)...")
try:
    files = gdown.download_folder(url=FOLDER_URL, output=str(OUTPUT_DIR), skip_download=True, quiet=True, use_cookies=False)
except Exception as e:
    print(f"ERROR listing folder: {e}")
    sys.exit(1)

if not files:
    print("No files returned. Try again later.")
    sys.exit(2)

print(f"[1/3] Found {len(files)} files to download.")

# Filter: skip files that already exist on disk with the same size.
missing = []
existing = []
for f in files:
    if hasattr(f, "path"):
        rel_path = f.path
        file_id = f.id
        size = getattr(f, "size", None)
    elif isinstance(f, dict):
        rel_path = f.get("path")
        file_id = f.get("id")
        size = f.get("size")
    else:
        continue

    if not rel_path:
        continue

    abs_path = OUTPUT_DIR / rel_path
    if abs_path.exists() and size is not None and abs_path.stat().st_size == int(size):
        existing.append(rel_path)
    elif abs_path.exists() and size is None:
        existing.append(rel_path)
    else:
        missing.append((rel_path, file_id))

print(f"[1/3] Already downloaded: {len(existing)} files. Need to download: {len(missing)} files.")

if not missing:
    print("All files already present. Done.")
    sys.exit(0)

print(f"[2/3] Downloading {len(missing)} missing files (with {RETRIES} retries each, {SLEEP_BETWEEN}s between files)...")

succeeded = []
failed = []
for i, (rel_path, file_id) in enumerate(missing, 1):
    abs_path = OUTPUT_DIR / rel_path
    abs_path.parent.mkdir(parents=True, exist_ok=True)

    if abs_path.exists() and abs_path.stat().st_size > 0:
        succeeded.append(rel_path)
        print(f"  [{i}/{len(missing)}] {rel_path} (already on disk, skipping)")
        continue

    print(f"  [{i}/{len(missing)}] {rel_path}")
    last_err = None
    for attempt in range(1, RETRIES + 1):
        try:
            gdown.download(id=file_id, output=str(abs_path), quiet=True, use_cookies=False)
            if abs_path.exists() and abs_path.stat().st_size > 0:
                succeeded.append(rel_path)
                last_err = None
                break
            else:
                last_err = "downloaded file is empty/missing"
        except Exception as e:
            last_err = str(e)[:200]

        if attempt < RETRIES:
            time.sleep(SLEEP_BETWEEN_RETRIES * attempt)

    if last_err is not None:
        failed.append((rel_path, last_err))
        print(f"    FAILED after {RETRIES} retries: {last_err}")

    time.sleep(SLEEP_BETWEEN)

print(f"[3/3] Done. Succeeded: {len(succeeded)}, Failed: {len(failed)}")
if failed:
    print("\nFailed files (first 20):")
    for path, err in failed[:20]:
        print(f"  - {path}: {err}")
    fail_log = Path("/home/z/my-project/scripts/gdrive_failed.txt")
    with fail_log.open("w") as fh:
        for path, err in failed:
            fh.write(f"{path}\t{err}\n")
    print(f"\nFull failure list written to: {fail_log}")
