import type { AuditEntry, AuditField } from '../../../shared/types.js';
import { rows, toMs, type Tx } from '../db.js';

interface AuditRow {
  id: number;
  pursuit_id: string;
  at: Date;
  field: string;
  from_value: string | null;
  to_value: string | null;
}

function mapAudit(r: AuditRow): AuditEntry {
  return {
    id: r.id,
    pursuitId: r.pursuit_id,
    at: toMs(r.at)!,
    field: r.field as AuditField,
    fromValue: r.from_value,
    toValue: r.to_value,
  };
}

export async function insertAudit(
  q: Tx, userId: string, pursuitId: string, field: AuditField,
  fromValue: string | null, toValue: string | null,
): Promise<void> {
  if ((fromValue ?? null) === (toValue ?? null)) return;
  await q.run(
    `INSERT INTO audit_logs (user_id, pursuit_id, field, from_value, to_value)
     VALUES ($1,$2,$3,$4,$5)`,
    [userId, pursuitId, field, fromValue ?? null, toValue ?? null],
  );
}

export async function listAudit(pursuitId: string, userId: string): Promise<AuditEntry[]> {
  const rs = await rows<AuditRow>(
    `SELECT id, pursuit_id, at, field, from_value, to_value
       FROM audit_logs WHERE pursuit_id = $1 AND user_id = $2
      ORDER BY at DESC, id DESC`,
    [pursuitId, userId],
  );
  return rs.map(mapAudit);
}
