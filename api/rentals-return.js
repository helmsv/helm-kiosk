const { requireStaff } = require("../lib/staff-auth");
const { getPool } = require("./_db");
const { ensureSchema } = require("./_ensureSchema");

async function readJson(req) {
  if (req.body !== undefined) {
    return typeof req.body === "string" || Buffer.isBuffer(req.body)
      ? JSON.parse(String(req.body)) : req.body;
  }
  let data = "";
  for await (const chunk of req) data += chunk;
  return JSON.parse(data);
}

// PostgreSQL BIGSERIAL values arrive as strings. Never round an ID supplied by a client.
function validId(value) {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0;
  return typeof value === "string" && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
}

// Only after requireStaff has verified this exact bearer through SnowOS. The
// shared account ID is an audit field, never a local authorization decision.
function verifiedAccountId(req) {
  try {
    const payload = req.headers.authorization.split(".")[1];
    const { sub } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof sub === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(sub) ? sub : null;
  } catch {
    return null;
  }
}

function parseReturnTimestamp(input) {
  // Accept:
  // - YYYY-MM-DD (interpreted as 00:00:00Z)
  // - ISO timestamp (passed through)
  if (!input) return null;
  const s = String(input).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${s}T00:00:00Z`;
  // minimal sanity check for ISO-ish
  if (s.length >= 10) return s;
  return null;
}

// Caller holds the same agreement lock as the normal return path. Match
// exactly one current event, even if a later return has the very same date.
async function undoReturn(client, agreementId, eventId, accountId) {
  const event = await client.query(
    `UPDATE return_events e
     SET voided_at = clock_timestamp(), voided_by = $3::uuid
     FROM rental_agreements a
     WHERE a.id = $1 AND a.status = 'RETURNED'
       AND e.agreement_id = a.id AND e.id = $2
       AND e.voided_at IS NULL AND e.returned_at = a.returned_at
       AND NOT EXISTS (
         SELECT 1 FROM return_events other
         WHERE other.agreement_id = a.id AND other.voided_at IS NULL AND other.id <> e.id
       );`,
    [agreementId, eventId, accountId]
  );
  if (event.rowCount !== 1) return null;
  const updated = await client.query(
    `UPDATE rental_agreements
     SET status = 'OUT', returned_at = NULL
     WHERE id = $1 AND status = 'RETURNED'
     RETURNING id, status, returned_at;`,
    [agreementId]
  );
  return updated.rowCount === 1 ? updated.rows[0] : null;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try { await requireStaff(req); } catch (error) { return res.status(error.status || 503).json({ error:error.message }); }
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  let body;
  try { body = await readJson(req); } catch { return res.status(400).json({ error: "Invalid JSON body" }); }
  const agreementId = body?.agreementId;
  const undo = body?.action === "undo";
  if (!validId(agreementId) || (!undo && body.action !== undefined)) {
    return res.status(400).json({ error: "Invalid agreement or action." });
  }
  const accountId = undo ? verifiedAccountId(req) : null;
  if (undo && !accountId) return res.status(403).json({ error: "Sign in to SnowOS again." });
  if (undo && !validId(body.returnEventId)) return res.status(400).json({ error: "A return event is required." });

  const returnedAt = undo ? null : parseReturnTimestamp(body.returnDate);
  if (!undo && !returnedAt) {
    return res.status(400).json({ error: "returnDate is required (YYYY-MM-DD or ISO timestamp)" });
  }

  try {
    await ensureSchema();
    const client = await getPool().connect();
    try {
      await client.query("BEGIN");
      const a = await client.query(
        `SELECT id, status FROM rental_agreements WHERE id = $1 FOR UPDATE;`,
        [agreementId]
      );

      if (a.rowCount === 0) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Agreement not found" });
      }

      if (undo) {
        const agreement = a.rows[0].status === "RETURNED"
          ? await undoReturn(client, agreementId, body.returnEventId, accountId) : null;
        if (!agreement) {
          await client.query("ROLLBACK");
          return res.status(409).json({ error: "This return no longer matches the agreement. Refresh and review its status." });
        }
        await client.query("COMMIT");
        return res.status(200).json({ agreement });
      }

      if (a.rows[0].status !== "OUT") {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "Agreement is not outstanding" });
      }

      const returnedBy = body.returnedBy ? String(body.returnedBy).slice(0, 200) : null;
      const comment = body.comment ? String(body.comment).slice(0, 2000) : null;
      const updated = await client.query(
        `UPDATE rental_agreements
         SET status = 'RETURNED', returned_at = $2::timestamptz
         WHERE id = $1
         RETURNING id, signer_first, signer_last, signed_at, status, returned_at;`,
        [agreementId, returnedAt]
      );
      const ev = await client.query(
        `INSERT INTO return_events (agreement_id, returned_at, returned_by, notes)
         VALUES ($1, $2::timestamptz, $3, $4)
         RETURNING id, agreement_id, returned_at, returned_by, notes, exported_at;`,
        [agreementId, returnedAt, returnedBy, comment]
      );

      await client.query("COMMIT");
      return res.status(200).json({ agreement: updated.rows[0], event: ev.rows[0] });
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  } catch {
    return res.status(500).json({ error: "Could not confirm the change. Refresh and review the agreement." });
  }
};
