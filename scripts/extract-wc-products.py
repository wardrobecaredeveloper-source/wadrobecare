"""Extract all products (name + price + category) from the wardrobecare.com.ng shop page."""
import json, re

with open('/tmp/wc-shop.json') as f:
    data = json.load(f)
html = data['data']['html']

# Strip scripts/styles
html = re.sub(r'<script[^>]*>.*?</script>', '', html, flags=re.DOTALL)
html = re.sub(r'<style[^>]*>.*?</style>', '', html, flags=re.DOTALL)

# Pattern: "Quick Add [CATEGORY] [PRODUCT NAME]" followed soon by a price "₦X,XXX"
# Let's find each "Quick Add" occurrence and grab the surrounding text

# Strategy: replace all tags with newlines, normalize whitespace, then regex match
text = re.sub(r'<[^>]+>', '\n', html)
text = re.sub(r'\n\s+\n', '\n', text)
text = re.sub(r'\n+', '\n', text)
text = re.sub(r'[ \t]+', ' ', text)
lines = [l.strip() for l in text.split('\n') if l.strip()]

# Find "Quick Add" markers and grab the next 3 lines (category, name, price)
products = []
i = 0
while i < len(lines):
    if lines[i] == 'Quick Add':
        # Next lines: category, name, then somewhere the price
        # Sometimes the price comes immediately, sometimes there's a "Sale" indicator
        category = lines[i+1] if i+1 < len(lines) else ''
        name = lines[i+2] if i+2 < len(lines) else ''
        # Find the price — look ahead up to 5 lines for a ₦ price
        price = None
        for j in range(i+3, min(i+8, len(lines))):
            m = re.match(r'^₦([\d,]+)$', lines[j])
            if m:
                price = int(m.group(1).replace(',', ''))
                break
            # Sometimes sale price pattern: ₦X,XXX then ₦Y,YYY (sale + original)
            # Take the first ₦ as the displayed price
            m2 = re.match(r'^₦([\d,]+)$', lines[j])
            if m2:
                price = int(m2.group(1).replace(',', ''))
                break
        if category and name and price:
            products.append({
                'category': category,
                'name': name,
                'price': price,
                'price_label': f'₦{price:,}',
            })
        i += 3
    else:
        i += 1

print(f"Extracted {len(products)} products\n")
# Save to JSON
with open('/tmp/wc-products.json', 'w') as f:
    json.dump(products, f, indent=2)
print("Saved to /tmp/wc-products.json")
print()
print("=== Sample (first 30) ===")
for p in products[:30]:
    print(f"  [{p['category']}] {p['name']} — {p['price_label']}")
print()
print("=== Last 10 ===")
for p in products[-10:]:
    print(f"  [{p['category']}] {p['name']} — {p['price_label']}")
print()
# Category breakdown
from collections import Counter
cats = Counter(p['category'] for p in products)
print(f"=== Category breakdown ({len(cats)} categories) ===")
for c, n in cats.most_common():
    print(f"  {c}: {n}")
