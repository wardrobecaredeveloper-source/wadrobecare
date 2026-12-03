#!/bin/bash
# Log in to admin on the LIVE Cloudflare site, then check every admin page.
set +e
BASE=https://www.wardrobecare.com.ng
SECRET_PATH=${SECRET_PATH:-/wardrobe-hq-9xk2}
COOKIE_JAR=/tmp/wc-cloud-cookie.jar
rm -f $COOKIE_JAR

# Pages that were previously failing
PAGES=(
  /admin
  /admin/products
  /admin/customers
  /admin/categories
  /admin/inventory
  /admin/sales
  /admin/seo
  /admin/staff
  /admin/coupons
  /admin/audit
  /admin/orders
  /admin/dashboard
  /admin/settings
  /admin/analytics
  /admin/faqs
  /admin/banners
  /admin/brands
  /admin/marketing
  /admin/notifications
  /admin/reports
  /admin/reviews
  /admin/shipping
  /admin/cms
)

echo "=== Logging in at $BASE$SECRET_PATH ==="
curl -s -c $COOKIE_JAR -o /dev/null "$BASE$SECRET_PATH"
CSRF=$(curl -s -b $COOKIE_JAR -c $COOKIE_JAR "$BASE/api/auth/csrf" | grep -oE '"csrfToken":"[^"]+"' | cut -d'"' -f4)
echo "CSRF: ${CSRF:0:20}..."

curl -s -b $COOKIE_JAR -c $COOKIE_JAR \
  -X POST "$BASE/api/auth/callback/credentials" \
  -H "Content-Type: application/x-www-form-urlencoded" \
  --data-urlencode "email=wardrobecare@gmail.com" \
  --data-urlencode "password=WardrobeCare2026!" \
  --data-urlencode "csrfToken=$CSRF" \
  --data-urlencode "callbackUrl=/admin" \
  --data-urlencode "json=true" \
  -o /dev/null -w "Login HTTP %{http_code}\n"

echo ""
echo "=== Checking admin pages ==="
for p in "${PAGES[@]}"; do
  CODE=$(curl -s -b $COOKIE_JAR -o /tmp/page.html -w "%{http_code}" "$BASE$p")
  SIZE=$(wc -c < /tmp/page.html)
  if [ "$CODE" = "200" ]; then
    printf "OK   %3s   %-30s  %db\n" "$CODE" "$p" "$SIZE"
  else
    printf "FAIL %3s   %-30s  %db\n" "$CODE" "$p" "$SIZE"
  fi
done
