#!/usr/bin/env bash
# Transcribe long audio by 25s chunks: split_and_asr.sh <wav> <prefix>
set -e
WAV="$1"; PREFIX="$2"
cd /tmp/vids
# split into 25-second chunks
rm -f ${PREFIX}-*.wav
ffmpeg -y -v error -i "$WAV" -f segment -segment_time 25 -ac 1 -ar 16000 ${PREFIX}-%03d.wav
echo "--- chunks for $PREFIX ---"
ls ${PREFIX}-*.wav
# transcribe each chunk in order, append text
: > /tmp/vids/${PREFIX}.txt
for c in ${PREFIX}-*.wav; do
  out="${c%.wav}.json"
  z-ai asr -f "$c" -o "$out" > /dev/null 2>&1 || { echo "[chunk $c FAILED]"; continue; }
  python3 - "$out" >> /tmp/vids/${PREFIX}.txt << 'EOF'
import json, sys
try:
    d = json.load(open(sys.argv[1]))
    print(d.get('text', ''), end=' ')
except Exception as e:
    print(f'[parse error {e}]', end=' ')
EOF
done
echo
echo "===== $PREFIX transcript ====="
cat /tmp/vids/${PREFIX}.txt
echo
