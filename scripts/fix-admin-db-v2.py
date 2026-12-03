#!/usr/bin/env python3
"""
Replace ALL (await getDb()).MODEL.method({...}) calls in admin pages
with raw pg query()/queryOne() calls.

Strategy: parse each Prisma call, extract the model name, method, and
query options (where, orderBy, take, select), and generate equivalent SQL.
"""
import os, re, sys

ADMIN_DIR = '/home/z/my-project/src/app/admin'

# Prisma model → Postgres table name mapping
TABLE_MAP = {
    'product': 'Product', 'category': 'Category', 'order': 'Order',
    'orderItem': 'OrderItem', 'user': 'User', 'brand': 'Brand',
    'coupon': 'Coupon', 'fAQ': 'FAQ', 'faq': 'FAQ',
    'promotionalBanner': 'PromotionalBanner', 'banner': 'PromotionalBanner',
    'review': 'Review', 'sale': 'Sale', 'campaign': 'Campaign',
    'shippingZone': 'ShippingZone', 'shippingMethod': 'ShippingMethod',
    'productVariant': 'ProductVariant', 'auditLog': 'AuditLog',
    'redirect': 'Redirect', 'seoOverride': 'SeoOverride',
    'seoAuditLog': 'SeoAuditLog', 'seoTemplate': 'SeoTemplate',
    'adminSettings': 'AdminSettings', 'smsLog': 'SmsLog',
    'notification': 'Notification', 'dealReason': 'DealReason',
    'dealSettings': 'DealSettings', 'staffInvite': 'StaffInvite',
    'personalShoppingRequest': 'PersonalShoppingRequest',
    'pSItem': 'PSItem', 'pSEvent': 'PSEvent',
    'pSServiceSetting': 'PSServiceSetting', 'pSDeliveryZone': 'PSDeliveryZone',
    'pSPromoCode': 'PSPromoCode',
    'consultationBooking': 'ConsultationBooking',
    'consultationServiceSetting': 'ConsultationServiceSetting',
    'consultationPromoCode': 'ConsultationPromoCode',
    'consultationDiscountRule': 'ConsultationDiscountRule',
    'consultationBlockedSlot': 'ConsultationBlockedSlot',
    'consultationAvailability': 'ConsultationAvailability',
    'serviceEnquiry': 'ServiceEnquiry',
}

def get_table(model):
    return TABLE_MAP.get(model, model[0].upper() + model[1:])

def quote_col(col):
    """Quote camelCase column names"""
    if any(c.isupper() for c in col[1:]):
        return f'"{col}"'
    if col[0].isupper():
        return f'"{col}"'
    return col

def fix_file(filepath):
    with open(filepath) as f:
        content = f.read()
    
    original = content
    
    # Pattern: (await getDb()).MODEL.findMany({...})
    # We need to handle various patterns:
    # 1. (await getDb()).MODEL.findMany()  → query('SELECT * FROM "Table"')
    # 2. (await getDb()).MODEL.findMany({ where: { field: val } })  → query('SELECT * FROM "Table" WHERE field = $1', [val])
    # 3. (await getDb()).MODEL.findMany({ orderBy: { field: 'desc' } })  → query('SELECT * FROM "Table" ORDER BY field DESC')
    # 4. (await getDb()).MODEL.findUnique({ where: { id: VAR } })  → queryOne('SELECT * FROM "Table" WHERE id = $1', [VAR])
    # 5. (await getDb()).MODEL.findFirst()  → queryOne('SELECT * FROM "Table" LIMIT 1')
    # 6. (await getDb()).MODEL.count()  → queryOne('SELECT COUNT(*) as c FROM "Table"')
    
    # Simple replacements (no arguments)
    for model, table in TABLE_MAP.items():
        # findMany() with no args
        content = content.replace(
            f'(await getDb()).{model}.findMany()',
            f'query(\'SELECT * FROM "{table}"\')'
        )
        # findFirst() with no args
        content = content.replace(
            f'(await getDb()).{model}.findFirst()',
            f'queryOne(\'SELECT * FROM "{table}" LIMIT 1\')'
        )
        # count() with no args
        content = content.replace(
            f'(await getDb()).{model}.count()',
            f'queryOne(\'SELECT COUNT(*) as c FROM "{table}"\')'
        )
    
    # More complex patterns — use regex for each common pattern
    
    # Pattern: findMany({ where: { active: true } })
    for model, table in TABLE_MAP.items():
        content = re.sub(
            rf'\(await getDb\(\)\)\.{model}\.findMany\(\{{\s*where:\s*\{{\s*active:\s*true\s*\}}\s*\}}\)',
            f'query(\'SELECT * FROM "{table}" WHERE active = true\')',
            content
        )
        content = re.sub(
            rf'\(await getDb\(\)\)\.{model}\.findMany\(\{{\s*where:\s*\{{\s*published:\s*true\s*\}}\s*\}}\)',
            f'query(\'SELECT * FROM "{table}" WHERE published = true\')',
            content
        )
        content = re.sub(
            rf'\(await getDb\(\)\)\.{model}\.findMany\(\{{\s*where:\s*\{{\s*role:\s*\'(\w+)\'\s*\}}\s*\}}\)',
            lambda m, t=table: f'query(\'SELECT * FROM "{t}" WHERE role = $1\', [\'{m.group(1)}\'])',
            content
        )
    
    # Pattern: findMany({ orderBy: { field: 'desc' } })
    for model, table in TABLE_MAP.items():
        content = re.sub(
            rf'\(await getDb\(\)\)\.{model}\.findMany\(\{{\s*orderBy:\s*\{{\s*(\w+):\s*\'(\w+)\'\s*\}}\s*\}}\)',
            lambda m, t=table: f'query(\'SELECT * FROM "{t}" ORDER BY "{m.group(1)}" {m.group(2).upper()}\')',
            content
        )
    
    # Pattern: findMany({ orderBy: [{ field: 'desc' }, { field2: 'asc' }] })
    for model, table in TABLE_MAP.items():
        content = re.sub(
            rf'\(await getDb\(\)\)\.{model}\.findMany\(\{{\s*orderBy:\s*\[\{{\s*(\w+):\s*\'(\w+)\'\s*\}},\s*\{\s*(\w+):\s*\'(\w+)\'\s*\}\s*\]\s*\}}\)',
            lambda m, t=table: f'query(\'SELECT * FROM "{t}" ORDER BY "{m.group(1)}" {m.group(2).upper()}, "{m.group(3)}" {m.group(4).upper()}\')',
            content
        )
    
    # Pattern: findUnique({ where: { id: VAR } })
    for model, table in TABLE_MAP.items():
        content = re.sub(
            rf'\(await getDb\(\)\)\.{model}\.findUnique\(\{{\s*where:\s*\{{\s*id:\s*(\w+)\s*\}}\s*\}}\)',
            lambda m, t=table: f'queryOne(\'SELECT * FROM "{t}" WHERE id = $1\', [{m.group(1)}])',
            content
        )
        content = re.sub(
            rf'\(await getDb\(\)\)\.{model}\.findUnique\(\{{\s*where:\s*\{{\s*slug:\s*(\w+)\s*\}}\s*\}}\)',
            lambda m, t=table: f'queryOne(\'SELECT * FROM "{t}" WHERE slug = $1\', [{m.group(1)}])',
            content
        )
        # findUnique({ where: { id: 'singleton' } })
        content = re.sub(
            rf'\(await getDb\(\)\)\.{model}\.findUnique\(\{{\s*where:\s*\{{\s*id:\s*\'singleton\'\s*\}}\s*\}}\)',
            f'queryOne(\'SELECT * FROM "{table}" WHERE id = \'singleton\'\')',
            content
        )
    
    # Pattern: findFirst(...)
    for model, table in TABLE_MAP.items():
        content = re.sub(
            rf'\(await getDb\(\)\)\.{model}\.findFirst\(\)',
            f'queryOne(\'SELECT * FROM "{table}" LIMIT 1\')',
            content
        )
    
    # Pattern: findMany({ where: { field: { in: ARRAY_VAR } }, orderBy: { field: 'desc' } })
    for model, table in TABLE_MAP.items():
        content = re.sub(
            rf'\(await getDb\(\)\)\.{model}\.findMany\(\{{\s*where:\s*\{{\s*(\w+):\s*\{\s*in:\s*(\w+)\s*\}\s*\}},\s*orderBy:\s*\{\s*(\w+):\s*\'(\w+)\'\s*\}\s*\}}\)',
            lambda m, t=table: f'query(\'SELECT * FROM "{t}" WHERE "{m.group(1)}" = ANY($1::text[]) ORDER BY "{m.group(3)}" {m.group(4).upper()}\', [{m.group(2)}])',
            content
        )
    
    # Pattern: findMany({ where: { field: { in: ARRAY_VAR } }, orderBy: { field: 'desc' }, take: N })
    for model, table in TABLE_MAP.items():
        content = re.sub(
            rf'\(await getDb\(\)\)\.{model}\.findMany\(\{{\s*where:\s*\{\s*(\w+):\s*\{\s*in:\s*(\w+)\s*\}\s*\}},\s*orderBy:\s*\{\s*(\w+):\s*\'(\w+)\'\s*\},\s*take:\s*(\d+)\s*\}}\)',
            lambda m, t=table: f'query(\'SELECT * FROM "{t}" WHERE "{m.group(1)}" = ANY($1::text[]) ORDER BY "{m.group(3)}" {m.group(4).upper()} LIMIT {m.group(5)}\', [{m.group(2)}])',
            content
        )
    
    # Pattern: findMany({ where: { recipientId: VAR }, orderBy: { createdAt: 'desc' }, take: N, select: {...} })
    # Already handled by the notification batch fix, but check for any remaining
    for model, table in TABLE_MAP.items():
        content = re.sub(
            rf'\(await getDb\(\)\)\.{model}\.findMany\(\{{\s*where:\s*\{\s*(\w+):\s*(\w+)\s*\}\s*\}}\)',
            lambda m, t=table: f'query(\'SELECT * FROM "{t}" WHERE "{m.group(1)}" = $1\', [{m.group(2)}])',
            content
        )
    
    # Pattern: count({ where })
    for model, table in TABLE_MAP.items():
        content = re.sub(
            rf'\(await getDb\(\)\)\.{model}\.count\(\{{\s*where:\s*\{\s*(\w+):\s*true\s*\}\s*\}}\)',
            lambda m, t=table: f'queryOne(\'SELECT COUNT(*) as c FROM "{t}" WHERE "{m.group(1)}" = true\')',
            content
        )
    
    if content != original:
        with open(filepath, 'w') as f:
            f.write(content)
        return True
    return False

count = 0
for root, dirs, files in os.walk(ADMIN_DIR):
    for f in files:
        if f.endswith('.tsx'):
            filepath = os.path.join(root, f)
            with open(filepath) as fh:
                if 'getDb()' in fh.read():
                    if fix_file(filepath):
                        count += 1
                        print(f"  fixed: {filepath}")

print(f"\nTotal: {count}")
