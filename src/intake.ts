import { flagForHuman, logEvent, sha256Hex } from "./db";
import type { AppEnv, CaseParams } from "./env";

export interface InboundMail {
  messageId: string;
  from: string;
  subject: string;
  body: string;
  inReplyTo?: string | null;
}

export interface IntakeResult {
  duplicate: boolean;
  caseId: string | null;
  matched: boolean;
}

// Store first, then act. The inbox row is keyed by Message-ID, so a duplicate
// delivery writes nothing. If dispatch fails after the row is written, the
// sweep finds the row still marked 'received' and dispatches it again.
export async function ingest(env: AppEnv, mail: InboundMail): Promise<IntakeResult> {
  const stored = await env.DB
    .prepare("INSERT OR IGNORE INTO inbox (message_id, from_addr, subject, body, in_reply_to, received_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(mail.messageId, mail.from, mail.subject, mail.body, mail.inReplyTo ?? null, Date.now())
    .run();

  if (stored.meta.changes === 0) {
    const existing = await env.DB.prepare("SELECT status, case_id FROM inbox WHERE message_id = ?").bind(mail.messageId).first<{ status: string; case_id: string | null }>();
    if (existing?.status === "dispatched") return { duplicate: true, caseId: existing.case_id, matched: false };
  }
  const result = await dispatch(env, mail.messageId);
  return { duplicate: stored.meta.changes === 0, ...result };
}

// Match the email to a case, or open one, and hand it to the case workflow.
// Safe to run twice for the same email.
export async function dispatch(env: AppEnv, messageId: string): Promise<{ caseId: string; matched: boolean }> {
  const db = env.DB;
  const mail = await db
    .prepare("SELECT from_addr, subject, in_reply_to FROM inbox WHERE message_id = ?")
    .bind(messageId)
    .first<{ from_addr: string; subject: string; in_reply_to: string | null }>();
  if (!mail) throw new Error(`Email ${messageId} is not in the inbox`);

  const match = await matchCase(db, mail.in_reply_to, mail.subject);
  const existingCase = match?.caseId ?? null;

  // A reply on a purchase order we sent. It goes to that order's workflow,
  // which only records where the shipment is.
  if (match?.order) {
    const { id: orderId, vendorAddr } = match.order;
    await db.prepare("UPDATE inbox SET case_id = ? WHERE message_id = ?").bind(match.caseId, messageId).run();
    const flagId = `${orderId}_mail-${(await sha256Hex(messageId)).slice(0, 6)}`;
    if (mail.from_addr.toLowerCase() !== vendorAddr.toLowerCase()) {
      // From is easy to fake, so this is a sanity check and not proof. A real
      // deployment would also look at the SPF and DKIM results on the message.
      await flagForHuman(db, match.caseId, flagId, "review-vendor-reply", `An email about order ${orderId} came from ${mail.from_addr}, not the address the order was sent to. Nothing was changed.`);
    } else {
      await logEvent(db, match.caseId, "system", "vendor-email-received", `From ${mail.from_addr}: "${mail.subject}"`);
      try {
        const instance = await env.VENDOR_ORDER.get(orderId);
        await instance.sendEvent({ type: "vendor-update", payload: { messageId } });
      } catch (error) {
        await flagForHuman(db, match.caseId, flagId, "review-vendor-reply", `An email from the vendor arrived that the order workflow could not take: "${mail.subject}"`);
      }
    }
    await db.prepare("UPDATE inbox SET status = 'dispatched' WHERE message_id = ?").bind(messageId).run();
    return { caseId: match.caseId, matched: true };
  }

  if (existingCase) {
    await db.prepare("UPDATE inbox SET case_id = ? WHERE message_id = ?").bind(existingCase, messageId).run();
    await logEvent(db, existingCase, "system", "email-received", `Reply from ${mail.from_addr}: "${mail.subject}"`);
    const kase = await db
      .prepare("SELECT c.status, EXISTS (SELECT 1 FROM tasks t WHERE t.case_id = c.id AND t.kind = 'vendor-order') AS ordered FROM cases c WHERE c.id = ?")
      .bind(existingCase)
      .first<{ status: string; ordered: number }>();
    try {
      if (kase && (kase.ordered || kase.status === "closed")) {
        // The case's workflow stopped listening for customer email once the PO
        // was in. A short run of its own reads this one and hands it to a person.
        const id = `${existingCase}_reply-${(await sha256Hex(messageId)).slice(0, 6)}`;
        try {
          await env.CASE.create({ id, params: { caseId: existingCase, messageId, replyOnly: true } });
        } catch (error) {
          if (!String(error).includes("already_exists")) throw error;
        }
      } else {
        const instance = await env.CASE.get(existingCase);
        await instance.sendEvent({ type: "customer-reply", payload: { messageId } });
      }
    } catch (error) {
      // The workflow has finished or cannot take the event. Don't drop the email.
      await flagForHuman(db, existingCase, `${existingCase}_late-${(await sha256Hex(messageId)).slice(0, 6)}`, "review-reply", `A reply arrived that the case workflow could not take: "${mail.subject}"`);
    }
    await db.prepare("UPDATE inbox SET status = 'dispatched' WHERE message_id = ?").bind(messageId).run();
    return { caseId: existingCase, matched: true };
  }

  // A new case. Its id comes from the Message-ID, so a retry opens the same case.
  const suffix = (await sha256Hex(messageId)).slice(0, 6);
  const caseId = `case-${suffix}`;
  const now = Date.now();
  const opened = await db
    .prepare("INSERT OR IGNORE INTO cases (id, customer, subject, status, quote_number, created_at, updated_at) VALUES (?, ?, ?, 'open', ?, ?, ?)")
    .bind(caseId, mail.from_addr, mail.subject, `Q-${suffix.toUpperCase()}`, now, now)
    .run();
  await db.prepare("UPDATE inbox SET case_id = ? WHERE message_id = ?").bind(caseId, messageId).run();
  if (opened.meta.changes > 0) await logEvent(db, caseId, "system", "case-opened", `Email from ${mail.from_addr}: "${mail.subject}"`);

  const params: CaseParams = { caseId, messageId };
  try {
    await env.CASE.create({ id: caseId, params });
  } catch (error) {
    if (!String(error).includes("already_exists")) throw error;
  }
  await db.prepare("UPDATE inbox SET status = 'dispatched' WHERE message_id = ?").bind(messageId).run();
  return { caseId, matched: false };
}

interface Match {
  caseId: string;
  // Set when the email is on the thread of a purchase order we sent.
  order: { id: string; vendorAddr: string } | null;
}

// A reply is matched by the message it answers, then by a quote number or a
// purchase order number in the subject.
async function matchCase(db: D1Database, inReplyTo: string | null, subject: string): Promise<Match | null> {
  const sentOrder = "SELECT o.case_id, o.to_addr, v.id AS order_id FROM outbox o LEFT JOIN vendor_orders v ON v.id = o.key";
  type Sent = { case_id: string; to_addr: string; order_id: string | null };
  const asMatch = (row: Sent): Match => ({ caseId: row.case_id, order: row.order_id ? { id: row.order_id, vendorAddr: row.to_addr } : null });

  if (inReplyTo) {
    const sent = await db.prepare(`${sentOrder} WHERE o.message_id = ?`).bind(inReplyTo).first<Sent>();
    if (sent) return asMatch(sent);
    const received = await db.prepare("SELECT case_id FROM inbox WHERE message_id = ? AND case_id IS NOT NULL").bind(inReplyTo).first<{ case_id: string }>();
    if (received) return { caseId: received.case_id, order: null };
  }
  const order = /\bcase-[a-f0-9]{6}_vendor_[a-z0-9-]+\b/i.exec(subject);
  if (order) {
    const sent = await db.prepare(`${sentOrder} WHERE o.key = ? AND v.id IS NOT NULL`).bind(order[0].toLowerCase()).first<Sent>();
    if (sent) return asMatch(sent);
  }
  const quote = /\bQ-[A-F0-9]{6}\b/.exec(subject.toUpperCase());
  if (quote) {
    const kase = await db.prepare("SELECT id FROM cases WHERE quote_number = ?").bind(quote[0]).first<{ id: string }>();
    if (kase) return { caseId: kase.id, order: null };
  }
  return null;
}
