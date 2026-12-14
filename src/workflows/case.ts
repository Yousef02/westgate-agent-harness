import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { AgentConfigError, runAgent, type AgentDecision } from "../agent";
import { flagForHuman, logEvent, setCaseStatus, setTask } from "../db";
import { durationMs, type AppEnv, type CaseParams, type Decision, type QuoteLine, type VendorOrderParams } from "../env";
import { applyPriceEdits, belowFloor, priceLines, quoteEmailBody, quoteTotal } from "../pricing";
import { waitWithStale } from "./wait";

// The longest the case waits on one delivery report before asking a person.
const DELIVERY_BACKSTOP = "90 days";

interface CaseRow {
  customer: string;
  subject: string;
  quote_number: string;
}

interface EmailRow {
  from_addr: string;
  subject: string;
  body: string;
}

// One instance per case, with the case id as the instance id. Each step's
// result is saved, so a crash resumes after the last finished step.
export class CaseWorkflow extends WorkflowEntrypoint<AppEnv, CaseParams> {
  async run(event: WorkflowEvent<CaseParams>, step: WorkflowStep) {
    const { caseId, messageId } = event.payload;
    const env = this.env;
    const db = env.DB;
    const agentRetries = { retries: { limit: 3, delay: "10 seconds" as const, backoff: "exponential" as const }, timeout: "5 minutes" as const };

    // A customer email that arrived after the PO. The case's own run is busy
    // with its orders, so this short run reads the email and hands it to a
    // person, with the delivery times if that is what was asked.
    if (event.payload.replyOnly) {
      const taskId = event.instanceId;
      const read = await step.do("agent-late-reply", agentRetries, () => agentStep(env, caseId, messageId, `${taskId}_read`));
      await step.do("late-reply-to-person", () => flagForHuman(db, caseId, taskId, "review-reply", describe(read)));
      return;
    }

    // 1. The agent reads the RFQ and proposes the next action.
    const first = await step.do("agent-rfq", agentRetries, () => agentStep(env, caseId, messageId, `${caseId}_draft`));
    if (first.action !== "propose_quote") {
      await step.do("rfq-needs-human", () => flagForHuman(db, caseId, `${caseId}_triage`, "triage", describe(first)));
      return;
    }

    // 2. Code prices it and writes a proposal for a person.
    const quoteId = `${caseId}_quote_v1`;
    const proposal = await step.do("price", async () => {
      const priced = await priceLines(db, first.lines, Number(env.MARGIN));
      const unresolved = [...first.unresolved, ...priced.unresolved];
      if (priced.lines.length === 0) return { lines: [] as QuoteLine[], unresolved, total: 0 };

      const kase = await db.prepare("SELECT customer, subject, quote_number FROM cases WHERE id = ?").bind(caseId).first<CaseRow>();
      await db
        .prepare("INSERT OR IGNORE INTO quotes (id, case_id, version, lines, total, status) VALUES (?, ?, 1, ?, ?, 'proposed')")
        .bind(quoteId, caseId, JSON.stringify(priced.lines), priced.total)
        .run();
      await db
        .prepare(
          `INSERT OR IGNORE INTO approvals (id, case_id, kind, workflow, instance_id, event_type, title, payload, created_at)
           VALUES (?, ?, 'quote', 'case', ?, 'quote-decision', ?, ?, ?)`,
        )
        .bind(
          quoteId,
          caseId,
          caseId,
          `Quote ${kase?.quote_number} for ${kase?.customer}`,
          JSON.stringify({ lines: priced.lines, total: priced.total, unresolved, note: first.note }),
          Date.now(),
        )
        .run();
      await setTask(db, {
        id: `${caseId}_approve-quote`,
        caseId,
        kind: "approve-quote",
        status: "waiting",
        waitingOn: "human",
        deadline: Date.now() + durationMs(env.APPROVAL_TIMEOUT),
        detail: `${priced.lines.length} ${priced.lines.length === 1 ? "line" : "lines"}, total $${priced.total.toFixed(2)}`,
      });
      await logEvent(db, caseId, "system", "quote-proposed", `Priced ${priced.lines.length} ${priced.lines.length === 1 ? "line" : "lines"}, total $${priced.total.toFixed(2)}. Waiting for approval.`);
      return { lines: priced.lines, unresolved, total: priced.total };
    });

    if (proposal.lines.length === 0) {
      await step.do("nothing-priced", () =>
        flagForHuman(db, caseId, `${caseId}_triage`, "triage", `Nothing could be priced. Unresolved: ${proposal.unresolved.join("; ") || "none listed"}`),
      );
      return;
    }

    // 3. Pause until a person decides. Uses no compute while waiting.
    const decision = await waitWithStale<Decision>(step, db, {
      name: "quote",
      type: "quote-decision",
      timeout: env.APPROVAL_TIMEOUT,
      caseId,
      taskId: `${caseId}_approve-quote`,
    });
    if (!decision) {
      await step.do("quote-unanswered", () => setCaseStatus(db, caseId, "needs_human"));
      return;
    }
    if (!decision.approved) {
      await step.do("quote-rejected", async () => {
        await db.prepare("UPDATE quotes SET status = 'rejected' WHERE id = ?").bind(quoteId).run();
        await setTask(db, { id: `${caseId}_approve-quote`, caseId, kind: "approve-quote", status: "done" });
        await setCaseStatus(db, caseId, "closed");
        await logEvent(db, caseId, "system", "case-closed", "Quote rejected by a person. Nothing was sent.");
      });
      return;
    }

    // 4. Send the approved quote. The outbox key makes a retried send a no-op.
    const sent = await step.do("send-quote", async () => {
      const lines = applyPriceEdits(proposal.lines, decision.prices);
      const total = quoteTotal(lines);
      const kase = await db.prepare("SELECT customer, subject, quote_number FROM cases WHERE id = ?").bind(caseId).first<CaseRow>();
      if (!kase) throw new NonRetryableError(`Case ${caseId} not found`);

      const under = belowFloor(lines, Number(env.MARGIN_FLOOR));
      await db
        .prepare("INSERT OR IGNORE INTO outbox (key, case_id, message_id, to_addr, subject, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind(quoteId, caseId, `<${quoteId}@harness.local>`, kase.customer, `Quote ${kase.quote_number}: ${kase.subject}`, quoteEmailBody(kase.quote_number, lines, total), Date.now())
        .run();
      await db.prepare("UPDATE quotes SET status = 'sent', lines = ?, total = ? WHERE id = ?").bind(JSON.stringify(lines), total, quoteId).run();
      await setTask(db, { id: `${caseId}_approve-quote`, caseId, kind: "approve-quote", status: "done" });
      await setTask(db, {
        id: `${caseId}_await-po`,
        caseId,
        kind: "await-po",
        status: "waiting",
        waitingOn: "customer",
        deadline: Date.now() + durationMs(env.PO_TIMEOUT),
        detail: `Quote ${kase.quote_number} sent, total $${total.toFixed(2)}`,
      });
      await setCaseStatus(db, caseId, "quoted");
      await logEvent(db, caseId, "system", "quote-sent", `Quote ${kase.quote_number} written to the outbox for ${kase.customer}, total $${total.toFixed(2)}.`);
      if (under.length > 0) await logEvent(db, caseId, "system", "below-margin-floor", `Approved below the margin floor: ${under.join(", ")}.`);
      return { lines, total, customer: kase.customer };
    });

    // 5. Wait for the PO. Replies on the thread arrive as events on this instance.
    let poNumber: string | null = null;
    const seen: string[] = [];
    for (let round = 1; round <= 5 && poNumber === null; round++) {
      const reply = await waitWithStale<{ messageId: string }>(step, db, {
        name: `reply-${round}`,
        type: "customer-reply",
        timeout: env.PO_TIMEOUT,
        caseId,
        taskId: `${caseId}_await-po`,
        rounds: 2,
      });
      if (!reply) {
        await step.do("po-never-came", () => setCaseStatus(db, caseId, "needs_human"));
        return;
      }
      if (seen.includes(reply.messageId)) continue; // the same email delivered twice
      seen.push(reply.messageId);

      const next = await step.do(`agent-reply-${round}`, agentRetries, () => agentStep(env, caseId, reply.messageId, `${caseId}_read-reply`));
      if (next.action === "record_purchase_order") {
        poNumber = next.po_number;
      } else {
        // Not a PO. A person reads it; the case keeps waiting for the PO.
        await step.do(`reply-needs-human-${round}`, () => flagForHuman(db, caseId, `${caseId}_reply-${round}`, "review-reply", describe(next)));
      }
    }
    if (poNumber === null) return;
    const po = poNumber;

    // 6. Fan out: one child workflow per vendor. Task rows are written first,
    //    and ids are deterministic, so re-running this creates nothing twice.
    const vendors = await step.do("plan-orders", async () => {
      const byVendor = new Map<string, QuoteLine[]>();
      for (const line of sent.lines) byVendor.set(line.vendor, [...(byVendor.get(line.vendor) ?? []), line]);
      await setTask(db, { id: `${caseId}_await-po`, caseId, kind: "await-po", status: "done" });
      for (const vendor of byVendor.keys()) {
        await setTask(db, {
          id: `${caseId}_vendor_${vendor}`,
          caseId,
          kind: "vendor-order",
          status: "running",
          waitingOn: "agent",
          deadline: Date.now() + 15 * 60_000,
          detail: `Order for ${vendor}`,
        });
      }
      await setCaseStatus(db, caseId, "ordered");
      await logEvent(db, caseId, "system", "po-received", `PO ${po} received. Splitting into ${byVendor.size} vendor orders: ${[...byVendor.keys()].join(", ")}.`);
      return [...byVendor.entries()].map(([vendor, lines]) => ({ vendor, lines }));
    });

    await step.do("start-vendor-orders", async () => {
      for (const { vendor, lines } of vendors) {
        const params: VendorOrderParams = { caseId, parentId: caseId, vendor, customer: sent.customer, poNumber: po, lines };
        try {
          await env.VENDOR_ORDER.create({ id: `${caseId}_vendor_${vendor}`, params });
        } catch (error) {
          if (!String(error).includes("already_exists")) throw error;
        }
      }
    });

    // 7. Each child reports back with an event when it finishes. A child's
    //    notify step can run more than once, so count vendors, not events.
    const outcomes = new Map<string, string>();
    const unfinished = () =>
      step.do("vendors-unfinished", () =>
        flagForHuman(db, caseId, `${caseId}_orders`, "vendor-orders", `Only ${outcomes.size} of ${vendors.length} vendor orders reported back.`),
      );
    for (let i = 1; outcomes.size < vendors.length; i++) {
      if (i > vendors.length * 3) return unfinished();
      const done = await waitWithStale<{ vendor: string; outcome: string }>(step, db, {
        name: `vendor-done-${i}`,
        type: "vendor-order-done",
        timeout: env.VENDOR_TIMEOUT,
        caseId,
        taskId: `${caseId}_orders`,
        rounds: 2,
      });
      if (!done) return unfinished();
      if (vendors.some((planned) => planned.vendor === done.vendor)) outcomes.set(done.vendor, done.outcome);
    }

    const allSent = [...outcomes.values()].every((outcome) => outcome === "sent");
    await step.do("orders-out", async () => {
      const summary = [...outcomes].map(([vendor, outcome]) => `${vendor}: ${outcome}`).join("; ");
      if (allSent) await logEvent(db, caseId, "system", "orders-sent", `All vendor orders sent. Tracking ${vendors.length} ${vendors.length === 1 ? "shipment" : "shipments"}.`);
      else await flagForHuman(db, caseId, `${caseId}_orders`, "vendor-orders", `Not every vendor order was sent. ${summary}.`);
    });
    if (!allSent) return;

    // 8. The children keep following their shipments and report once more when
    //    the parts land. They own the delivery deadlines; this wait is a backstop.
    const landed = new Map<string, string>();
    for (let i = 1; landed.size < vendors.length; i++) {
      const done =
        i > vendors.length * 3
          ? null
          : await waitWithStale<{ vendor: string; outcome: string }>(step, db, {
              name: `vendor-delivered-${i}`,
              type: "vendor-order-delivered",
              timeout: DELIVERY_BACKSTOP,
              caseId,
              taskId: `${caseId}_orders`,
              rounds: 2,
            });
      if (!done) {
        await step.do("deliveries-unfinished", () =>
          flagForHuman(db, caseId, `${caseId}_deliveries`, "deliveries", `Only ${landed.size} of ${vendors.length} shipments reported delivered.`),
        );
        return;
      }
      if (vendors.some((planned) => planned.vendor === done.vendor)) landed.set(done.vendor, done.outcome);
    }

    await step.do("close", async () => {
      // A child that gave up has already put its order in front of a person.
      if (![...landed.values()].every((outcome) => outcome === "delivered")) return;
      await setCaseStatus(db, caseId, "closed");
      await logEvent(db, caseId, "system", "case-closed", `All parts delivered, from ${[...landed.keys()].join(", ")}.`);
    });
  }
}

// Runs the agent on one email and records what it decided.
async function agentStep(env: AppEnv, caseId: string, messageId: string, taskId: string): Promise<AgentDecision> {
  const db = env.DB;
  await setTask(db, { id: taskId, caseId, kind: "agent", status: "running", waitingOn: "agent", deadline: Date.now() + 15 * 60_000 });

  const email = await db.prepare("SELECT from_addr, subject, body FROM inbox WHERE message_id = ?").bind(messageId).first<EmailRow>();
  if (!email) throw new NonRetryableError(`Email ${messageId} not found`);

  try {
    const result = await runAgent(env, { from: email.from_addr, subject: email.subject, body: email.body }, await caseHistory(db, caseId), caseId);
    await logEvent(db, caseId, "agent", "agent-decision", `${describe(result.decision)} [${result.engine}; ${result.trace.join(" > ")}]`);
    await setTask(db, { id: taskId, caseId, kind: "agent", status: "done" });
    return result.decision;
  } catch (error) {
    if (error instanceof AgentConfigError) {
      // A retry cannot fix this, so hand the email to a person instead of failing the case.
      await setTask(db, { id: taskId, caseId, kind: "agent", status: "failed", detail: error.message });
      return { action: "ask_person", question: `The agent could not run: ${error.message}` };
    }
    throw error;
  }
}

function describe(decision: AgentDecision): string {
  if (decision.action === "propose_quote") {
    const lines = decision.lines.map((line) => `${line.quantity} x ${line.part_number}`).join(", ");
    const unresolved = decision.unresolved.length > 0 ? ` Unresolved: ${decision.unresolved.join("; ")}.` : "";
    return `Proposed a quote: ${lines || "no lines"}.${unresolved}${decision.note ? ` Note: ${decision.note}` : ""}`;
  }
  if (decision.action === "record_purchase_order") return `Recorded PO ${decision.po_number}.${decision.note ? ` Note: ${decision.note}` : ""}`;
  return `Asked a person: ${decision.question}`;
}

async function caseHistory(db: D1Database, caseId: string): Promise<string> {
  const emails = await db
    .prepare("SELECT from_addr, subject, body FROM inbox WHERE case_id = ? ORDER BY received_at")
    .bind(caseId)
    .all<EmailRow>();
  const events = await db.prepare("SELECT type, detail FROM events WHERE case_id = ? ORDER BY id").bind(caseId).all<{ type: string; detail: string }>();
  return [
    "Emails on this case:",
    ...emails.results.map((email) => `- From ${email.from_addr}, subject "${email.subject}": ${email.body.slice(0, 500)}`),
    "",
    "Events on this case:",
    ...events.results.map((event) => `- ${event.type}: ${event.detail}`),
  ].join("\n");
}
