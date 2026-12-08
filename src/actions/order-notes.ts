'use server'
import { query, queryOne } from '@/lib/db-pg'

import { revalidatePath } from 'next/cache'
import { requireStaffWithPermission } from '@/lib/permissions'
import { auditLog } from '@/lib/audit'

// ────────────────────────────────────────────────────────────────────
// Order staff-notes timeline.
//
// Pattern cloned from adminCreateCustomerNote / adminDeleteCustomerNote
// (src/actions/admin.ts lines 1541–1578). Same auth gate convention
// (`requireStaffWithPermission`), same audit-log shape.
// ────────────────────────────────────────────────────────────────────

/**
 * Create an internal staff note on an order.
 * Requires `order.update_status` permission — same gate used for the
 * existing `adminUpdateOrderStatus` action.
 */
export async function adminCreateOrderNote(orderId: string, body: string, pinned: boolean = false) {
  const user = await requireStaffWithPermission('order.update_status')
  try {
    const newId = crypto.randomUUID()
    const note = await queryOne<{ id: string }>(
      `INSERT INTO "OrderNote" (id, "orderId", "authorId", body, pinned, "createdAt", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
       RETURNING id`,
      [newId, orderId, user.id, body, pinned],
    )

    const order = await queryOne<{ orderNumber: string }>(
      `SELECT "orderNumber" FROM "Order" WHERE id = $1`,
      [orderId],
    )

    await auditLog({
      actorId: user.id,
      action: 'order.note',
      entityType: 'OrderNote',
      entityId: note!.id,
      after: { orderId, body: body.slice(0, 80), pinned },
      description: `Added note to order ${order?.orderNumber ?? orderId}`,
    })

    revalidatePath('/admin/orders')
    revalidatePath('/admin/orders/console')
    revalidatePath(`/admin/orders/${orderId}`)
    revalidatePath(`/admin/orders/console/${orderId}`)
    return { ok: true, id: note!.id }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}

/**
 * Delete an order note. Same permission gate as create.
 */
export async function adminDeleteOrderNote(id: string) {
  await requireStaffWithPermission('order.update_status')
  try {
    const note = await queryOne<{ orderId: string; authorId: string }>(
      `SELECT "orderId", "authorId" FROM "OrderNote" WHERE id = $1`,
      [id],
    )
    if (!note) return { ok: false, error: 'Note not found' }
    await query(`DELETE FROM "OrderNote" WHERE id = $1`, [id])

    await auditLog({
      actorId: note.authorId,
      action: 'order.note.delete',
      entityType: 'OrderNote',
      entityId: id,
      description: `Deleted note from order ${note.orderId}`,
    })

    revalidatePath('/admin/orders')
    revalidatePath('/admin/orders/console')
    revalidatePath(`/admin/orders/${note.orderId}`)
    revalidatePath(`/admin/orders/console/${note.orderId}`)
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message }
  }
}
