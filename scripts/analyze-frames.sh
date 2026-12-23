#!/bin/bash
# Analyze all extracted video frames with z-ai vision and save descriptions
cd /home/z/my-project
OUT=/tmp/videoframes/all_descriptions.txt
> "$OUT"
for i in $(seq -w 1 31); do
  f="/tmp/videoframes/frame_${i}.jpg"
  if [ ! -f "$f" ]; then continue; fi
  echo "===== FRAME $i =====" >> "$OUT"
  z-ai vision \
    -p "This is a frame from a mock-up video of a fashion e-commerce mobile site showing how a 'Sales & Deals' feature should work. Describe precisely: 1) what page/screen is shown, 2) all visible UI elements (buttons, cards, prices, badges, banners, toggles), 3) any sale-related elements (discount badges, sale prices, countdown timers, red text, strikethrough prices, promo banners). Keep it under 200 words, focus on sale/deal mechanics." \
    -i "$f" -o /tmp/videoframes/f.json >/dev/null 2>&1
  python3 -c "
import json
try:
    d=json.load(open('/tmp/videoframes/f.json'))
    print(d['choices'][0]['message']['content'][:1200])
except Exception as e:
    print('ANALYSIS-ERROR', e)
" >> "$OUT"
done
echo done
