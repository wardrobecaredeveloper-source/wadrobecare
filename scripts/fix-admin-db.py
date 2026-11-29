#!/usr/bin/env python3
"""
Batch-replace all db.MODEL.findMany/findUnique/count/groupBy calls
in admin pages with raw pg query()/queryOne() calls.

Strategy: for each db.MODEL.METHOD({...}) call, generate the equivalent
raw SQL. This is a best-effort automated conversion — some complex
Prisma queries (with nested includes, complex where clauses) may need
manual fixes after.
"""
import os, re, sys

ADMIN_DIR = '/home/z/my-project/src/app/admin'

# Table name mapping (Prisma model → Postgres table)
TABLE_MAP = {
    'product': 'Product', 'category': 'Category', 'order': 'Order',
    'orderItem': 'OrderItem', 'user': 'User', 'brand': 'Brand',
    'coupon': 'Coupon', 'faq': 'FAQ', 'fAQ': 'FAQ',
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
    'consultation': 'Consultation', 'serviceEnquiry': 'ServiceEnquiry',
}

def get_table(model):
    return TABLE_MAP.get(model, model[0].upper() + model[1:])

def quote_col(col):
    """Quote a column name if it needs it (camelCase → "camelCase")"""
    if col[0].isupper() or '_' in col:
        return f'"{col}"'
    # camelCase columns need quoting
    if any(c.isupper() for c in col):
        return f'"{col}"'
    return col

def fix_file(filepath):
    with open(filepath) as f:
        content = f.read()
    
    original = content
    changes = 0
    
    # Pattern 1: db.MODEL.findMany({...}) → query('SELECT * FROM "Table" ...', [...])
    # This is complex because Prisma's findMany has where, orderBy, take, select, include
    # We'll do a simplified conversion: SELECT * with basic WHERE
    
    # For simple findMany without complex where:
    # db.MODEL.findMany() → query('SELECT * FROM "Table"')
    # db.MODEL.findMany({ where: { field: value } }) → query('SELECT * FROM "Table" WHERE field = $1', [value])
    
    # Pattern: const X = await db.MODEL.findMany({...})
    # We'll replace with: const X = await query('SELECT * FROM "Table"')
    # For more complex queries, the user will need to fix manually
    
    # Simple findMany with no args
    for model, table in TABLE_MAP.items():
        # db.MODEL.findMany() → query('SELECT * FROM "Table"')
        pattern = f'db\\.{model}\\.findMany\\(\\)'
        repl = f'query(\'SELECT * FROM "{table}"\')'
        new_content = re.sub(pattern, repl, content)
        if new_content != content:
            changes += len(re.findall(pattern, content))
            content = new_content
        
        # db.MODEL.findUnique({ where: { id: VAR } }) → queryOne('SELECT * FROM "Table" WHERE id = $1', [VAR])
        pattern = f'db\\.{model}\\.findUnique\\(\\{{\\s*where:\\s*\\{{\\s*id:\\s*(\\w+)\\s*\\}}\\s*\\}}\\)'
        def make_findunique(m):
            var = m.group(1)
            return f'queryOne(\'SELECT * FROM "{table}" WHERE id = $1\', [{var}])'
        new_content = re.sub(pattern, make_findunique, content, flags=re.DOTALL)
        if new_content != content:
            changes += len(re.findall(pattern, content, flags=re.DOTALL))
            content = new_content
        
        # db.MODEL.findUnique({ where: { slug: VAR } }) → queryOne('SELECT * FROM "Table" WHERE slug = $1', [VAR])
        pattern = f'db\\.{model}\\.findUnique\\(\\{{\\s*where:\\s*\\{{\\s*slug:\\s*(\\w+)\\s*\\}}\\s*\\}}\\)'
        def make_findunique_slug(m):
            var = m.group(1)
            return f'queryOne(\'SELECT * FROM "{table}" WHERE slug = $1\', [{var}])'
        new_content = re.sub(pattern, make_findunique_slug, content, flags=re.DOTALL)
        if new_content != content:
            changes += len(re.findall(pattern, content, flags=re.DOTALL))
            content = new_content
        
        # db.MODEL.findFirst() → queryOne('SELECT * FROM "Table" LIMIT 1')
        pattern = f'db\\.{model}\\.findFirst\\(\\)'
        repl = f'queryOne(\'SELECT * FROM "{table}" LIMIT 1\')'
        new_content = re.sub(pattern, repl, content)
        if new_content != content:
            changes += len(re.findall(pattern, content))
            content = new_content
        
        # db.MODEL.count({ where: { field: value } }) — simplified to count all
        pattern = f'db\\.{model}\\.count\\(\\)'
        repl = f'queryOne(\'SELECT COUNT(*) as c FROM "{table}"\')'
        new_content = re.sub(pattern, repl, content)
        if new_content != content:
            changes += len(re.findall(pattern, content))
            content = new_content
        
        # db.MODEL.findMany({ where: { published: true } }) → query('SELECT * FROM "Table" WHERE published = true')
        pattern = f'db\\.{model}\\.findMany\\(\\{{\\s*where:\\s*\\{{\\s*published:\\s*true\\s*\\}}\\s*\\}}\\)'
        repl = f'query(\'SELECT * FROM "{table}" WHERE published = true\')'
        new_content = re.sub(pattern, repl, content, flags=re.DOTALL)
        if new_content != content:
            changes += len(re.findall(pattern, content, flags=re.DOTALL))
            content = new_content
        
        # db.MODEL.findMany({ where: { active: true } }) → query('SELECT * FROM "Table" WHERE active = true')
        pattern = f'db\\.{model}\\.findMany\\(\\{{\\s*where:\\s*\\{{\\s*active:\\s*true\\s*\\}}\\s*\\}}\\)'
        repl = f'query(\'SELECT * FROM "{table}" WHERE active = true\')'
        new_content = re.sub(pattern, repl, content, flags=re.DOTALL)
        if new_content != content:
            changes += len(re.findall(pattern, content, flags=re.DOTALL))
            content = new_content
        
        # db.MODEL.findMany({ where: { role: 'CUSTOMER' } }) → query('SELECT * FROM "Table" WHERE role = $1', ['CUSTOMER'])
        pattern = f'db\\.{model}\\.findMany\\(\\{{\\s*where:\\s*\\{{\\s*role:\\s*\'(\\w+)\'\\s*\\}}\\s*\\}}\\)'
        def make_role_query(m):
            role = m.group(1)
            return f'query(\'SELECT * FROM "{table}" WHERE role = $1\', [\'{role}\'])'
        new_content = re.sub(pattern, make_role_query, content, flags=re.DOTALL)
        if new_content != content:
            changes += len(re.findall(pattern, content, flags=re.DOTALL))
            content = new_content
    
    if content != original:
        with open(filepath, 'w') as f:
            f.write(content)
        return changes
    return 0

count = 0
total_changes = 0
for root, dirs, files in os.walk(ADMIN_DIR):
    for f in files:
        if f.endswith('.tsx'):
            filepath = os.path.join(root, f)
            with open(filepath) as fh:
                if 'db.' in fh.read():
                    changes = fix_file(filepath)
                    if changes > 0:
                        count += 1
                        total_changes += changes
                        print(f"  fixed {changes} calls in: {filepath}")

print(f"\nTotal files fixed: {count}")
print(f"Total db. calls replaced: {total_changes}")
