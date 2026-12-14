import { NonRetryableError } from "cloudflare:workflows";
import { AgentConfigError, readVendorEmail } from "./agent";
import { flagForHuman, logEvent, setTask, sha256Hex } from "./db";
import { SHIPMENT_ORDER, type AppEnv, type QuoteLine, type Shipment, type VendorUpdate } from "./env";

// Tracking for a vendor order after it is sent. The vendor order workflow
// calls these; nothing here sends mail or spends money.

const DAY = 86_400_000;
// A delivery is treated as late once the expected day has fully passed.
const GRACE = DAY;

export const deliveryTaskId = (orderId: string) => `${orderId}_delivery`;
export const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const waitMs = (deadline: number) => Math.max(60_000, deadline - Date.now());

interface OrderRow {
  vendor: string;
  shipment: Shipment | null;
  carrier: string | null;
  tracking_number: string | null;
  eta: number | null;
  eta_source: string | null;
}

// The order has just been written to the outbox. Start the clock from the
// vendor's listed lead time; their own date replaces it when they give one.
export async function startTracking(db: D1Database, orderId: string, caseId: string, vendor: string, lines: QuoteLine[]): Promise<{ waitMs: number }> {
  const now = Date.now();
  const leadDays = Math.max(1, ...lines.map((line) => line.lead_days));
  const eta = now + leadDays * DAY;
  await db
    .prepare("UPDATE vendor_orders SET shipment = 'ordered', eta = ?, eta_source = 'lead-time', sent_at = ?, updated_at = ? WHERE id = ? AND shipment IS NULL")
    .bind(eta, now, now, orderId)
    .run();
  await setTask(db, {
    id: deliveryTaskId(orderId),
    caseId,
    kind: "delivery",
    status: "waiting",
    waitingOn: "vendor",
    deadline: eta + GRACE,
    detail: `Ordered from ${vendor}. Estimated delivery ${isoDay(eta)}, from their ${leadDays} day lead time.`,
  });
  return { waitMs: waitMs(eta + GRACE) };
}

// The expected day passed with no word from the vendor. Put it in front of a person.
export async function markLate(db: D1Database, orderId: string, caseId: string, vendor: string): Promise<void> {
  const changed = await db
    .prepare("UPDATE tasks SET status = 'stale', updated_at = ? WHERE id = ? AND status = 'waiting'")
    .bind(Date.now(), deliveryTaskId(orderId))
    .run();
  if (changed.meta.changes > 0) await logEvent(db, caseId, "system", "delivery-late", `The order to ${vendor} has not arrived by its expected date.`);
}

// A date the vendor gave, if it is a real day in a believable range.
function vendorDate(text: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return null;
  const at = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12);
  if (isoDay(at) !== text) return null; // 2026-02-31 and the like
  const now = Date.now();
  return at > now - 2 * DAY && at < now + 180 * DAY ? at : null;
}

// One update on one order: a vendor email the agent reads, or a person saying
// the parts are in. Status only ever moves forward.
export async function applyUpdate(
  env: AppEnv,
  order: { orderId: string; caseId: string },
  update: VendorUpdate,
): Promise<{ shipment: Shipment; waitMs: number }> {
  const db = env.DB;
  const { orderId, caseId } = order;
  const row = await db
    .prepare("SELECT vendor, shipment, carrier, tracking_number, eta, eta_source FROM vendor_orders WHERE id = ?")
    .bind(orderId)
    .first<OrderRow>();
  if (!row) throw new NonRetryableError(`Vendor order ${orderId} not found`);

  const current: Shipment = row.shipment ?? "ordered";
  const unchanged = { shipment: current, waitMs: waitMs((row.eta ?? Date.now()) + GRACE) };
  const next = { shipment: current, carrier: row.carrier, tracking: row.tracking_number, eta: row.eta, etaSource: row.eta_source };
  let actor: "human" | "agent" = "agent";
  let source = "";

  if ("manual" in update) {
    actor = "human";
    next.shipment = "delivered";
  } else {
    const email = await db.prepare("SELECT from_addr, subject, body FROM inbox WHERE message_id = ?").bind(update.messageId).first<{ from_addr: string; subject: string; body: string }>();
    if (!email) throw new NonRetryableError(`Email ${update.messageId} not found`);
    const flagId = `${orderId}_update-${(await sha256Hex(update.messageId)).slice(0, 6)}`;

    let result;
    try {
      const context = `Purchase order ${orderId} to ${row.vendor}. Current status: ${current}.`;
      result = await readVendorEmail(env, { from: email.from_addr, subject: email.subject, body: email.body }, context);
    } catch (error) {
      if (!(error instanceof AgentConfigError)) throw error;
      await flagForHuman(db, caseId, flagId, "review-vendor-reply", `The agent could not read an email from ${row.vendor}: ${error.message}`);
      return unchanged;
    }
    if (result.decision.action === "ask_person") {
      await flagForHuman(db, caseId, flagId, "review-vendor-reply", `Email from ${row.vendor}, "${email.subject}": ${result.decision.question}`);
      return unchanged;
    }

    // Everything the model or the email supplied is checked before it is stored.
    const said = result.decision;
    if (SHIPMENT_ORDER.indexOf(said.status) > SHIPMENT_ORDER.indexOf(current)) next.shipment = said.status;
    const carrier = said.carrier.replace(/[^A-Za-z0-9 .&-]/g, "").trim().slice(0, 40);
    if (carrier) next.carrier = carrier;
    const tracking = said.tracking_number.toUpperCase().replace(/\s+/g, "");
    if (/^[A-Z0-9-]{6,40}$/.test(tracking)) next.tracking = tracking;
    const date = vendorDate(said.expected_date);
    if (date !== null) {
      next.eta = date;
      next.etaSource = "vendor";
    }
    source = ` [${result.engine}]${said.note ? ` Note: ${said.note}` : ""}`;
  }

  const now = Date.now();
  const delivered = next.shipment === "delivered";
  await db
    .prepare("UPDATE vendor_orders SET shipment = ?, carrier = ?, tracking_number = ?, eta = ?, eta_source = ?, delivered_at = COALESCE(delivered_at, ?), updated_at = ? WHERE id = ?")
    .bind(next.shipment, next.carrier, next.tracking, next.eta, next.etaSource, delivered ? now : null, now, orderId)
    .run();

  const parts = [
    delivered ? "delivered" : next.shipment,
    next.carrier && !delivered ? `with ${next.carrier}` : "",
    next.tracking && !delivered ? `tracking ${next.tracking}` : "",
    next.eta && !delivered ? `expected ${isoDay(next.eta)}` : "",
  ].filter(Boolean);
  const summary = `Order to ${row.vendor}: ${parts.join(", ")}.`;
  const deadline = (next.eta ?? now) + GRACE;
  await setTask(db, {
    id: deliveryTaskId(orderId),
    caseId,
    kind: "delivery",
    status: delivered ? "done" : "waiting",
    waitingOn: delivered ? null : "vendor",
    deadline: delivered ? null : deadline,
    detail: summary,
  });
  await logEvent(db, caseId, actor, delivered ? "delivered" : "shipment-update", actor === "human" ? `Order to ${row.vendor} marked received by a person.` : `${summary}${source}`);
  return { shipment: next.shipment, waitMs: waitMs(deadline) };
}
