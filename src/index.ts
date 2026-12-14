import PostalMime from "postal-mime";
import { requireAdmin, requireInbound, signIn, signOut } from "./auth";
import { logEvent, setCaseStatus, sha256Hex } from "./db";
import type { AppEnv, Decision, Shipment } from "./env";
import { ingest, type InboundMail } from "./intake";
import { poReply, SAMPLES, vendorReply, whereReply } from "./samples";
import { isoDay } from "./shipping";
import { sweep } from "./sweep";
import { flightPage, inboxPage, pickDefault, type ApprovalRow, type CaseCard, type Chrome, type EventRow, type InboxRow, type OutboxRow, type ShipmentRow, type TaskRow, type Thread } from "./ui";

export { CaseWorkflow } from "./workflows/case";
export { VendorOrderWorkflow } from "./workflows/vendor";

const redirect = (path: string, flash?: string) =>
  new Response(null, { status: 303, headers: { Location: flash ? `${path}?msg=${encodeURIComponent(flash)}` : path } });

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data, null, 2), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

function cleanMail(input: Record<string, unknown>): InboundMail | string {
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const from = text(input.from).slice(0, 200);
  const subject = text(input.subject).slice(0, 200);
  const body = text(input.body).slice(0, 20_000);
  if (!/^[^\s@<>]+@[^\s@<>]+$/.test(from)) return "A valid 'from' address is required.";
  if (!subject || !body) return "'subject' and 'body' are required.";
  return {
    messageId: text(input.messageId).slice(0, 200) || `<${crypto.randomUUID()}@simulated.local>`,
    from,
    subject,
    body,
    inReplyTo: text(input.inReplyTo).slice(0, 200) || null,
  };
}

const APPROVALS = `SELECT a.id, a.case_id, a.kind, a.title, a.payload, a.created_at, c.customer, c.quote_number
  FROM approvals a JOIN cases c ON c.id = a.case_id WHERE a.status = 'pending'`;

// Cases with the counts the progress steps need, and their open tasks.
async function loadCases(db: D1Database, caseId: string | null): Promise<CaseCard[]> {
  const select = `SELECT c.id, c.customer, c.subject, c.status, c.quote_number, c.created_at, c.updated_at,
      (SELECT COUNT(*) FROM quotes q WHERE q.case_id = c.id) AS n_quotes,
      (SELECT COUNT(*) FROM quotes q WHERE q.case_id = c.id AND q.status = 'sent') AS n_sent,
      (SELECT COUNT(*) FROM tasks t WHERE t.case_id = c.id AND t.kind = 'vendor-order') AS n_vendor,
      (SELECT COUNT(*) FROM vendor_orders v WHERE v.case_id = c.id AND v.status = 'sent') AS n_vendor_sent,
      (SELECT e.detail FROM events e WHERE e.case_id = c.id AND e.type = 'case-closed' ORDER BY e.id DESC LIMIT 1) AS closed_detail
    FROM cases c`;
  const openTasks = "SELECT * FROM tasks WHERE status IN ('running', 'waiting', 'stale')";
  // Orders that went out, with where each shipment is.
  const sentOrders = `SELECT id, case_id, vendor, lines, shipment, carrier, tracking_number, eta, eta_source, sent_at, delivered_at, updated_at
    FROM vendor_orders WHERE status = 'sent' AND shipment IS NOT NULL`;
  const [cases, tasks, shipments] = await Promise.all([
    caseId
      ? db.prepare(`${select} WHERE c.id = ?`).bind(caseId).all<Omit<CaseCard, "open">>()
      : db.prepare(`${select} ORDER BY c.updated_at DESC LIMIT 50`).all<Omit<CaseCard, "open">>(),
    caseId ? db.prepare(`${openTasks} AND case_id = ? ORDER BY created_at`).bind(caseId).all<TaskRow>() : db.prepare(`${openTasks} ORDER BY created_at`).all<TaskRow>(),
    caseId ? db.prepare(`${sentOrders} AND case_id = ? ORDER BY vendor`).bind(caseId).all<ShipmentRow>() : db.prepare(`${sentOrders} ORDER BY vendor`).all<ShipmentRow>(),
  ]);
  return cases.results.map((kase) => ({
    ...kase,
    open: tasks.results.filter((task) => task.case_id === kase.id),
    shipments: shipments.results.filter((order) => order.case_id === kase.id),
  }));
}

// Changes whenever something the page shows has changed. The page polls it.
async function stateVersion(db: D1Database): Promise<string> {
  const row = await db
    .prepare(
      `SELECT (SELECT COALESCE(MAX(id), 0) FROM events) AS e, (SELECT COALESCE(MAX(updated_at), 0) FROM tasks) AS t,
         (SELECT COUNT(*) FROM outbox) AS o, (SELECT COUNT(*) FROM approvals WHERE status = 'pending') AS a, (SELECT COUNT(*) FROM inbox) AS i`,
    )
    .first<Record<string, number>>();
  return row ? `${row.e}-${row.t}-${row.o}-${row.a}-${row.i}` : "0";
}

// Everything one conversation shows.
async function loadThread(db: D1Database, caseId: string): Promise<Thread> {
  const [tasks, inbox, outbox, events, approvals] = await Promise.all([
    db.prepare("SELECT * FROM tasks WHERE case_id = ? ORDER BY created_at").bind(caseId).all<TaskRow>(),
    db.prepare("SELECT message_id, from_addr, subject, body, received_at FROM inbox WHERE case_id = ? ORDER BY received_at").bind(caseId).all<InboxRow>(),
    db.prepare("SELECT * FROM outbox WHERE case_id = ? ORDER BY created_at").bind(caseId).all<OutboxRow>(),
    db.prepare("SELECT case_id, at, actor, type, detail FROM events WHERE case_id = ? ORDER BY id DESC").bind(caseId).all<EventRow>(),
    db.prepare(`${APPROVALS} AND a.case_id = ? ORDER BY a.created_at`).bind(caseId).all<ApprovalRow>(),
  ]);
  return { tasks: tasks.results, inbox: inbox.results, outbox: outbox.results, events: events.results, approvals: approvals.results };
}

// Forms send the person back to the page they were on.
const backTo = (value: string) => (/^\/(cases\/[a-z0-9-]+|flight)$/.test(value) ? value : "/");

const routes = {
  async fetch(request: Request, env: AppEnv): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const db = env.DB;

    // Machine intake: a raw email as JSON, with a bearer token.
    if (path === "/inbound" && request.method === "POST") {
      const denied = await requireInbound(request, env.INBOUND_TOKEN, env.ADMIN_TOKEN);
      if (denied) return denied;
      let input: unknown;
      try {
        input = await request.json();
      } catch {
        return json({ error: "Body must be JSON." }, 400);
      }
      const mail = cleanMail((input ?? {}) as Record<string, unknown>);
      if (typeof mail === "string") return json({ error: mail }, 400);
      return json(await ingest(env, mail), 202);
    }

    if (path === "/login" && request.method === "POST") return signIn(request, env.ADMIN_TOKEN);

    // Everything else is the approval page.
    const denied = await requireAdmin(request, env.ADMIN_TOKEN);
    if (denied) return denied;
    if (path === "/logout" && request.method === "POST") return signOut(request);

    if (request.method === "GET" && path === "/api/version") {
      return new Response(await stateVersion(db), { headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" } });
    }
    const chrome = async (): Promise<Chrome> => ({
      version: await stateVersion(db),
      engine: env.ANTHROPIC_API_KEY ? env.MODEL : null,
      flash: url.searchParams.get("msg"),
      open: !env.ADMIN_TOKEN,
    });
    const marginFloor = Number(env.MARGIN_FLOOR);

    // Inbox: the list of conversations, with one of them open.
    const caseMatch = /^\/cases\/([a-z0-9-]+)$/.exec(path);
    if (request.method === "GET" && (path === "/" || caseMatch)) {
      const page = await chrome();
      const cases = await loadCases(db, null);
      const selected = caseMatch ? caseMatch[1] : pickDefault(cases);
      if (caseMatch && !cases.some((kase) => kase.id === selected)) {
        const [older] = await loadCases(db, selected);
        if (!older) return new Response("No such case.", { status: 404 });
        cases.push(older);
      }
      const thread = selected ? await loadThread(db, selected) : null;
      return inboxPage({ ...page, cases, selected, atRoot: !caseMatch, thread, marginFloor });
    }

    // In flight: every case, with its tasks and history to expand.
    if (request.method === "GET" && path === "/flight") {
      const page = await chrome();
      const [cases, tasks, events] = await Promise.all([
        loadCases(db, null),
        db.prepare("SELECT * FROM tasks ORDER BY created_at").all<TaskRow>(),
        db.prepare("SELECT case_id, at, actor, type, detail FROM events ORDER BY id DESC LIMIT 2000").all<EventRow>(),
      ]);
      return flightPage({ ...page, cases, tasks: tasks.results, events: events.results, show: url.searchParams.get("show") ?? "" });
    }

    // State as JSON, for the end-to-end test.
    if (request.method === "GET" && path === "/api/state") {
      const [cases, tasks, approvals, outbox, events, orders] = await Promise.all([
        db.prepare("SELECT * FROM cases ORDER BY created_at").all(),
        db.prepare("SELECT * FROM tasks ORDER BY created_at").all(),
        db.prepare("SELECT id, case_id, kind, status, payload FROM approvals ORDER BY created_at").all(),
        db.prepare("SELECT key, case_id, message_id, to_addr, subject FROM outbox ORDER BY created_at").all(),
        db.prepare("SELECT case_id, actor, type, detail FROM events ORDER BY id").all(),
        db.prepare("SELECT id, case_id, vendor, status, shipment, carrier, tracking_number, eta, eta_source, delivered_at FROM vendor_orders ORDER BY id").all(),
      ]);
      return json({ cases: cases.results, tasks: tasks.results, approvals: approvals.results, outbox: outbox.results, events: events.results, orders: orders.results });
    }

    if (request.method !== "POST") return new Response("Not found.", { status: 404 });
    const form = await request.formData();
    const field = (name: string) => {
      const value = form.get(name);
      return typeof value === "string" ? value : "";
    };
    const back = backTo(field("back"));

    // A person decides on a proposal. The decision is sent to the waiting workflow as an event.
    const approvalMatch = /^\/approvals\/([A-Za-z0-9_-]+)$/.exec(path);
    if (approvalMatch) {
      const approval = await db
        .prepare("SELECT id, case_id, kind, title, workflow, instance_id, event_type, status FROM approvals WHERE id = ?")
        .bind(approvalMatch[1])
        .first<{ id: string; case_id: string; kind: string; title: string; workflow: string; instance_id: string; event_type: string; status: string }>();
      if (!approval) return new Response("No such approval.", { status: 404 });

      const approved = field("decision") === "approve";
      const note = field("note").slice(0, 500);
      const decision: Decision = { approved, note };
      if (approved && approval.kind === "quote") {
        decision.prices = {};
        for (const [name, value] of form.entries()) {
          if (!name.startsWith("price_") || typeof value !== "string") continue;
          const price = Number(value);
          if (!Number.isFinite(price) || price < 0 || price > 1_000_000) return redirect(back, "A unit price was not a valid amount. Nothing was sent.");
          decision.prices[name.slice(6)] = price;
        }
      }

      // Claim the approval first, so two clicks cannot send two events.
      const claimed = await db
        .prepare("UPDATE approvals SET status = ?, note = ?, decided_at = ? WHERE id = ? AND status = 'pending'")
        .bind(approved ? "approved" : "rejected", note, Date.now(), approval.id)
        .run();
      if (claimed.meta.changes === 0) return redirect(back, "That was already decided.");

      try {
        const binding = approval.workflow === "vendor" ? env.VENDOR_ORDER : env.CASE;
        const instance = await binding.get(approval.instance_id);
        await instance.sendEvent({ type: approval.event_type, payload: decision });
      } catch (error) {
        await db.prepare("UPDATE approvals SET status = 'pending', decided_at = NULL WHERE id = ?").bind(approval.id).run();
        console.error("approval: sendEvent failed", approval.id, error);
        return redirect(back, "The workflow could not take that decision. It is still pending.");
      }
      await logEvent(db, approval.case_id, "human", approved ? "approved" : "rejected", `${approval.title} (${approval.id})${note ? `: ${note}` : ""}`);
      // No message: the thread shows what happened.
      return redirect(back);
    }

    // A person has dealt with something the agent handed over.
    const taskMatch = /^\/tasks\/([A-Za-z0-9_-]+)\/resolve$/.exec(path);
    if (taskMatch) {
      const task = await db.prepare("SELECT id, case_id, kind FROM tasks WHERE id = ?").bind(taskMatch[1]).first<{ id: string; case_id: string; kind: string }>();
      if (!task) return new Response("No such task.", { status: 404 });
      // A delivery is only finished when the parts arrive, which the order's workflow records.
      if (task.kind === "delivery") return redirect(back, "Use Mark received on the shipment instead.");
      await db.prepare("UPDATE tasks SET status = 'done', updated_at = ? WHERE id = ?").bind(Date.now(), task.id).run();
      await logEvent(db, task.case_id, "human", "handled", `${task.kind} (${task.id}) marked handled.`);
      const open = await db
        .prepare("SELECT COUNT(*) AS n FROM tasks WHERE case_id = ? AND status IN ('running', 'waiting', 'stale')")
        .bind(task.case_id)
        .first<{ n: number }>();
      if ((open?.n ?? 0) === 0) {
        await setCaseStatus(db, task.case_id, "closed");
        await logEvent(db, task.case_id, "system", "case-closed", "Closed by a person. No open tasks remained.");
      } else {
        const [quoted, ordered] = await Promise.all([
          db.prepare("SELECT 1 AS x FROM quotes WHERE case_id = ? AND status = 'sent'").bind(task.case_id).first(),
          db.prepare("SELECT 1 AS x FROM vendor_orders WHERE case_id = ? LIMIT 1").bind(task.case_id).first(),
        ]);
        await setCaseStatus(db, task.case_id, ordered ? "ordered" : quoted ? "quoted" : "open");
      }
      return redirect(back);
    }

    // A person says the parts from one vendor order are in. The order's workflow records it.
    const receivedMatch = /^\/orders\/([A-Za-z0-9_-]+)\/received$/.exec(path);
    if (receivedMatch) {
      const order = await db
        .prepare("SELECT id, case_id, shipment FROM vendor_orders WHERE id = ? AND status = 'sent' AND shipment IS NOT NULL")
        .bind(receivedMatch[1])
        .first<{ id: string; case_id: string; shipment: Shipment }>();
      if (!order) return new Response("No such order.", { status: 404 });
      if (order.shipment === "delivered") return redirect(back, "That order is already marked delivered.");
      try {
        const instance = await env.VENDOR_ORDER.get(order.id);
        await instance.sendEvent({ type: "vendor-update", payload: { manual: "delivered" } });
      } catch (error) {
        console.error("received: sendEvent failed", order.id, error);
        return redirect(back, "The order’s workflow could not take that. Nothing changed.");
      }
      return redirect(back);
    }

    if (path === "/simulate") {
      // A sample email, or one typed into the form.
      let input: Record<string, unknown> = { from: field("from"), subject: field("subject"), body: field("body"), inReplyTo: field("inReplyTo") };
      const preset = field("preset");
      if (preset === "po") {
        // Reply to the quote that was sent on this case, as the customer would.
        const quote = await db
          .prepare(
            `SELECT o.message_id, o.to_addr, o.subject FROM outbox o JOIN cases c ON c.id = o.case_id
             WHERE o.case_id = ? AND o.key LIKE '%_quote_v1' AND c.status = 'quoted'`,
          )
          .bind(field("case"))
          .first<{ message_id: string; to_addr: string; subject: string }>();
        if (!quote) return redirect(back, "That case has no quote waiting for a PO.");
        input = { from: quote.to_addr, inReplyTo: quote.message_id, ...poReply(quote.subject) };
      } else if (preset === "where") {
        // The customer asks where the order is, on the thread of the quote.
        const quote = await db
          .prepare("SELECT message_id, to_addr, subject FROM outbox WHERE case_id = ? AND key LIKE '%_quote_v1'")
          .bind(field("case"))
          .first<{ message_id: string; to_addr: string; subject: string }>();
        if (!quote) return redirect(back, "That case has no quote to reply to.");
        input = { from: quote.to_addr, inReplyTo: quote.message_id, ...whereReply(quote.subject) };
      } else if (preset === "vendor") {
        // The vendor's next email on an order we sent: confirmed, then shipped, then delivered.
        const order = await db
          .prepare(
            `SELECT v.id, v.shipment, v.eta, o.message_id, o.to_addr FROM vendor_orders v JOIN outbox o ON o.key = v.id
             WHERE v.id = ? AND v.status = 'sent' AND v.shipment IS NOT NULL`,
          )
          .bind(field("order"))
          .first<{ id: string; shipment: Shipment; eta: number | null; message_id: string; to_addr: string }>();
        const next = order ? ({ ordered: "confirmed", confirmed: "shipped", shipped: "delivered", delivered: null } as const)[order.shipment] : null;
        if (!order || !next) return redirect(back, "That order has nothing left to report.");
        const day = 86_400_000;
        const expected = next === "shipped" ? Date.now() + 2 * day : Math.max(Date.now() + day, (order.eta ?? Date.now()) - day);
        input = { from: order.to_addr, inReplyTo: order.message_id, ...vendorReply(next, order.id, isoDay(expected)) };
      } else if (preset) {
        if (!Object.hasOwn(SAMPLES, preset)) return redirect(back, "Unknown sample email.");
        input = { ...SAMPLES[preset] };
      }
      const mail = cleanMail(input);
      if (typeof mail === "string") return redirect(back, mail);
      const result = await ingest(env, mail);
      // Land on the conversation the email went to.
      return redirect(result.caseId ? `/cases/${result.caseId}` : back);
    }

    if (path === "/sweep") {
      const result = await sweep(env);
      return redirect(back, `Sweep: ${result.stale} stale, ${result.orphans} orphaned, ${result.redispatched} re-dispatched.`);
    }

    return new Response("Not found.", { status: 404 });
  },

  // Real inbound mail, when Cloudflare Email Routing points an address at this Worker.
  async email(message: ForwardableEmailMessage, env: AppEnv): Promise<void> {
    const parsed = await PostalMime.parse(message.raw);
    const mail = cleanMail({
      messageId: parsed.messageId ?? `<${await sha256Hex(`${message.from}|${parsed.subject}|${parsed.date}`)}@no-message-id.local>`,
      from: parsed.from?.address ?? message.from,
      subject: parsed.subject ?? "(no subject)",
      body: parsed.text ?? parsed.html ?? "(empty)",
      inReplyTo: parsed.inReplyTo ?? "",
    });
    if (typeof mail === "string") {
      message.setReject(mail);
      return;
    }
    // If this throws, the message is not accepted, so the failure is visible to the sender.
    await ingest(env, mail);
  },

  async scheduled(_controller: ScheduledController, env: AppEnv): Promise<void> {
    const result = await sweep(env);
    console.log("sweep", JSON.stringify(result));
  },
} satisfies ExportedHandler<AppEnv>;

export default {
  ...routes,
  // Cloudflare cancels a request when the browser goes away (a reload, a closed
  // tab). waitUntil lets a request that changes something finish anyway, so an
  // email is never left stored with no workflow, or an approval half applied.
  fetch(request: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> {
    const work = routes.fetch(request, env);
    if (request.method !== "GET" && request.method !== "HEAD") ctx.waitUntil(work.catch(() => undefined));
    return work;
  },
} satisfies ExportedHandler<AppEnv>;
