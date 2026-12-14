import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { flagForHuman, logEvent, setTask } from "../db";
import { durationMs, round2, type AppEnv, type Decision, type Shipment, type VendorOrderParams, type VendorUpdate } from "../env";
import { vendorOrderBody } from "../pricing";
import { applyUpdate, deliveryTaskId, markLate, startTracking } from "../shipping";
import { waitWithStale } from "./wait";

// How many vendor updates and missed dates one order is followed through.
const MAX_ROUNDS = 12;

// One instance per vendor on a case. It drafts the order, waits for its own
// approval, sends it, then follows the shipment until the parts arrive. It
// tells the parent case workflow when the order is sent and when it lands.
export class VendorOrderWorkflow extends WorkflowEntrypoint<AppEnv, VendorOrderParams> {
  async run(event: WorkflowEvent<VendorOrderParams>, step: WorkflowStep) {
    const { caseId, parentId, vendor, lines, poNumber } = event.payload;
    const orderId = event.instanceId;
    const env = this.env;
    const db = env.DB;
    const total = round2(lines.reduce((sum, line) => sum + line.unit_cost * line.quantity, 0));

    await step.do("draft", async () => {
      await db
        .prepare("INSERT OR IGNORE INTO vendor_orders (id, case_id, vendor, lines, total, status) VALUES (?, ?, ?, ?, ?, 'proposed')")
        .bind(orderId, caseId, vendor, JSON.stringify(lines), total)
        .run();
      await db
        .prepare(
          `INSERT OR IGNORE INTO approvals (id, case_id, kind, workflow, instance_id, event_type, title, payload, created_at)
           VALUES (?, ?, 'vendor_order', 'vendor', ?, 'order-decision', ?, ?, ?)`,
        )
        .bind(`${orderId}_order`, caseId, orderId, `Order to ${vendor}`, JSON.stringify({ lines, total, vendor, poNumber }), Date.now())
        .run();
      await setTask(db, {
        id: orderId,
        caseId,
        kind: "vendor-order",
        status: "waiting",
        waitingOn: "human",
        deadline: Date.now() + durationMs(env.APPROVAL_TIMEOUT),
        detail: `Order to ${vendor}, ${lines.length} ${lines.length === 1 ? "line" : "lines"}, total $${total.toFixed(2)}`,
      });
      await logEvent(db, caseId, "system", "vendor-order-drafted", `Drafted an order to ${vendor}, total $${total.toFixed(2)}. Waiting for approval.`);
    });

    const decision = await waitWithStale<Decision>(step, db, {
      name: "order",
      type: "order-decision",
      timeout: env.APPROVAL_TIMEOUT,
      caseId,
      taskId: orderId,
    });

    const finish = await step.do("finish", async () => {
      if (!decision) return { outcome: "unanswered", waitMs: 0 };
      if (!decision.approved) {
        await db.prepare("UPDATE vendor_orders SET status = 'rejected' WHERE id = ?").bind(orderId).run();
        await setTask(db, { id: orderId, caseId, kind: "vendor-order", status: "done", detail: `Order to ${vendor} rejected` });
        await logEvent(db, caseId, "system", "vendor-order-rejected", `Order to ${vendor} rejected by a person. Nothing was sent.`);
        return { outcome: "rejected", waitMs: 0 };
      }
      await db
        .prepare("INSERT OR IGNORE INTO outbox (key, case_id, message_id, to_addr, subject, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind(orderId, caseId, `<${orderId}@harness.local>`, `orders@${vendor}.example`, `Purchase order ${orderId}`, vendorOrderBody(orderId, poNumber, lines, total), Date.now())
        .run();
      await db.prepare("UPDATE vendor_orders SET status = 'sent' WHERE id = ?").bind(orderId).run();
      await setTask(db, { id: orderId, caseId, kind: "vendor-order", status: "done", detail: `Order to ${vendor} sent, total $${total.toFixed(2)}` });
      await logEvent(db, caseId, "system", "vendor-order-sent", `Order to ${vendor} written to the outbox, total $${total.toFixed(2)}.`);
      // The order is out. From here the open task is the delivery.
      const tracking = await startTracking(db, orderId, caseId, vendor, lines);
      return { outcome: "sent", waitMs: tracking.waitMs };
    });

    // Report back. The parent is waiting for one of these per vendor.
    const tellParent = (name: string, type: string, outcome: string) =>
      step.do(name, async () => {
        try {
          const parent = await env.CASE.get(parentId);
          await parent.sendEvent({ type, payload: { vendor, outcome } });
        } catch (error) {
          // The parent has ended (a person took the case over). The tables still hold the result.
          console.error("vendor: parent could not take", type, orderId, error);
        }
      });
    await tellParent("notify-parent", "vendor-order-done", finish.outcome);
    if (finish.outcome !== "sent") return;

    // Follow the shipment. Each vendor email on this order, and a person
    // marking it received, arrives here as an event. The wait runs out a day
    // after the expected date, which is how a late delivery gets noticed.
    let shipment: Shipment = "ordered";
    let wait = finish.waitMs;
    for (let round = 1; round <= MAX_ROUNDS && shipment !== "delivered"; round++) {
      let update: VendorUpdate;
      try {
        update = (await step.waitForEvent<VendorUpdate>(`track-wait-${round}`, { type: "vendor-update", timeout: wait })).payload;
      } catch {
        await step.do(`track-late-${round}`, () => markLate(db, orderId, caseId, vendor));
        wait = durationMs(env.VENDOR_TIMEOUT);
        continue;
      }
      const applied = await step.do(
        `track-apply-${round}`,
        { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" }, timeout: "5 minutes" },
        () => applyUpdate(env, { orderId, caseId }, update),
      );
      shipment = applied.shipment;
      wait = applied.waitMs;
    }

    if (shipment !== "delivered") {
      await step.do("track-gave-up", () =>
        flagForHuman(db, caseId, deliveryTaskId(orderId), "delivery", `The order to ${vendor} was never confirmed delivered. Check with the vendor, then mark it received.`),
      );
    }
    await tellParent("notify-delivered", "vendor-order-delivered", shipment === "delivered" ? "delivered" : "unconfirmed");
  }
}
