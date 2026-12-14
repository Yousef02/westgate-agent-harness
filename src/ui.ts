import { SHIPMENT_ORDER, type QuoteLine, type Shipment } from "./env";

// Server-rendered pages. Two views of the same cases:
//   Inbox      a list of conversations and one thread. The agent's drafts sit
//              in the thread and are approved there.
//   In flight  every case with who it is waiting on; a row expands to show its
//              tasks and history.
// The look follows a few fixed rules: colours, sizes and spacing come only from
// the tokens at the top of STYLE; labels are plain sentence-case text, never
// pills, dots or capitals; one filled button, for the action that sends.
// Every interpolated value is escaped by the `html` tag unless it is already a
// Raw fragment built by `html` itself. The CSP allows no inline style
// attributes, so all styling is by class.

class Raw {
  constructor(readonly value: string) {}
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] as string);

export function html(strings: TemplateStringsArray, ...values: unknown[]): Raw {
  let out = strings[0];
  values.forEach((value, i) => {
    const parts = Array.isArray(value) ? value : [value];
    for (const part of parts) {
      if (part instanceof Raw) out += part.value;
      else if (part !== null && part !== undefined && part !== false) out += escapeHtml(String(part));
    }
    out += strings[i + 1];
  });
  return new Raw(out);
}

export interface ApprovalRow {
  id: string;
  case_id: string;
  kind: string;
  title: string;
  payload: string;
  created_at: number;
  customer: string;
  quote_number: string;
}
export interface TaskRow {
  id: string;
  case_id: string;
  kind: string;
  status: string;
  waiting_on: string | null;
  deadline: number | null;
  detail: string | null;
  created_at: number;
  updated_at: number;
}
export interface CaseRow {
  id: string;
  customer: string;
  subject: string;
  status: string;
  quote_number: string;
  created_at: number;
  updated_at: number;
}
// A vendor order that was sent, and where its shipment is.
export interface ShipmentRow {
  id: string;
  case_id: string;
  vendor: string;
  lines: string; // JSON
  shipment: Shipment;
  carrier: string | null;
  tracking_number: string | null;
  eta: number | null;
  eta_source: string | null; // lead-time | vendor
  sent_at: number | null;
  delivered_at: number | null;
  updated_at: number | null;
}
// A case with what the progress steps and the "whose turn" line need.
export interface CaseCard extends CaseRow {
  n_quotes: number;
  n_sent: number;
  n_vendor: number;
  n_vendor_sent: number;
  closed_detail: string | null;
  open: TaskRow[];
  shipments: ShipmentRow[];
}
export interface OutboxRow {
  key: string;
  case_id: string;
  message_id: string;
  to_addr: string;
  subject: string;
  body: string;
  created_at: number;
}
export interface InboxRow {
  message_id: string;
  from_addr: string;
  subject: string;
  body: string;
  received_at: number;
}
export interface EventRow {
  case_id: string;
  at: number;
  actor: string;
  type: string;
  detail: string | null;
}
export interface Thread {
  tasks: TaskRow[];
  inbox: InboxRow[];
  outbox: OutboxRow[];
  events: EventRow[];
  approvals: ApprovalRow[];
}
export interface Chrome {
  version: string;
  engine: string | null; // model id, or null for the rule-based fallback
  flash: string | null;
  open: boolean; // no ADMIN_TOKEN is set, so there is no sign-in
}

// ---------- small formatters ----------

const money = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const cap = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

// A number and its unit, kept on one line.
function span(ms: number): string {
  const abs = Math.abs(ms);
  if (abs >= 86_400_000) return `${Math.round(abs / 86_400_000)} d`;
  if (abs >= 3_600_000) return `${Math.round(abs / 3_600_000)} h`;
  return `${Math.max(1, Math.round(abs / 60_000))} min`;
}

const isPast = (deadline: number | null) => deadline !== null && Number.isFinite(deadline) && deadline < Date.now();

function due(deadline: number | null): string {
  if (!deadline || !Number.isFinite(deadline)) return "";
  const diff = deadline - Date.now();
  return diff >= 0 ? `due in ${span(diff)}` : `${span(diff)} overdue`;
}

function when(ms: number): Raw {
  const diff = Date.now() - ms;
  const text = diff < 45_000 ? "just now" : `${span(diff)} ago`;
  return html`<time datetime="${new Date(ms).toISOString()}" title="${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC">${text}</time>`;
}

// A calendar day, as "Dec 18".
const day = (ms: number) => new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).replace(" ", "\u00a0");
const vendorOf = (taskId: string) => cap((taskId.split("_vendor_")[1] ?? "vendor").replace(/_delivery$/, ""));

const HUMAN_ONLY = ["approve-quote", "vendor-order"];

function taskLabel(task: Pick<TaskRow, "kind" | "id">): string {
  switch (task.kind) {
    case "agent":
      return "Agent reads the email";
    case "approve-quote":
      return "Approve the quote";
    case "await-po":
      return "Wait for the customer’s PO";
    case "vendor-order":
      return `Vendor order to ${vendorOf(task.id)}`;
    case "delivery":
      return `Delivery from ${vendorOf(task.id)}`;
    case "review-vendor-reply":
      return "Look at a vendor email";
    case "deliveries":
      return "Sort out deliveries that were not confirmed";
    case "triage":
      return "Look at an email the agent handed over";
    case "review-reply":
      return "Look at a customer reply";
    case "orphan":
      return "Check a case that had nothing open";
    case "vendor-orders":
      return "Sort out vendor orders that were not sent";
    default:
      return cap(task.kind.replace(/-/g, " "));
  }
}

const EVENT_LABELS: Record<string, string> = {
  "case-opened": "Case opened",
  "email-received": "Reply received",
  "agent-decision": "Agent read the email",
  "quote-proposed": "Quote drafted",
  approved: "Approved",
  rejected: "Rejected",
  "quote-sent": "Quote sent",
  "below-margin-floor": "Priced below the margin floor",
  "po-received": "PO received",
  "vendor-order-drafted": "Vendor order drafted",
  "vendor-order-sent": "Vendor order sent",
  "vendor-order-rejected": "Vendor order rejected",
  "orders-sent": "All vendor orders sent",
  "vendor-email-received": "Vendor email received",
  "shipment-update": "Shipment update",
  delivered: "Delivered",
  "delivery-late": "Delivery late",
  "case-closed": "Case closed",
  "flagged-for-human": "Handed to a person",
  "wait-expired": "Deadline passed",
  "task-stale": "Task overdue",
  handled: "Marked handled",
};

const ACTORS: Record<string, string> = { human: "A person", agent: "The agent", system: "The system" };
const STATUS: Record<string, string> = { done: "Done", running: "Running", waiting: "Waiting", stale: "Overdue", failed: "Failed" };

// ---------- whose turn it is ----------

type Who = "flag" | "you" | "agent" | "customer" | "vendor" | "done";

interface Now {
  who: Who;
  waiting: string; // who the case is waiting on
  short: string; // a few words, for lists
  text: string; // a sentence, for the thread and the tracker
  deadline: number | null;
  late: boolean;
}

// A delivery that is late, or that its workflow gave up waiting for.
const stuckDelivery = (task: TaskRow) => task.kind === "delivery" && (task.status === "stale" || task.waiting_on === "human");

// Tasks a person clears with "Mark handled". A delivery is not one: it ends when the parts arrive.
const needsPerson = (task: TaskRow) =>
  task.kind !== "delivery" &&
  ((task.waiting_on === "human" && ["waiting", "stale"].includes(task.status) && !HUMAN_ONLY.includes(task.kind)) || (task.status === "stale" && task.waiting_on !== "human"));

function caseNow(kase: CaseCard): Now {
  const make = (who: Who, short: string, text: string, deadline: number | null, late = false): Now => ({
    who,
    waiting: { flag: "You", you: "You", agent: "The agent", customer: "The customer", vendor: "Vendors", done: "No one" }[who],
    short,
    text,
    deadline,
    late: late || (who !== "done" && isPast(deadline)),
  });
  if (kase.status === "closed") return make("done", "Closed", kase.closed_detail ?? "Closed.", null);
  const stuck = kase.open.find(stuckDelivery);
  if (stuck) {
    return make("flag", "Delivery is late", `The order to ${vendorOf(stuck.id)} has not arrived by its expected date. Chase the vendor, then mark it received when it lands.`, stuck.deadline, true);
  }
  const stale = kase.open.find((task) => task.status === "stale");
  if (stale) return make("flag", "Past its deadline", `“${taskLabel(stale)}” is past its deadline.`, stale.deadline, true);
  const flagged = kase.open.find(needsPerson);
  if (flagged) return make("flag", "Needs a look", flagged.detail ?? taskLabel(flagged), flagged.deadline);
  const quote = kase.open.find((task) => task.kind === "approve-quote" && task.waiting_on === "human");
  if (quote) return make("you", "Approve the quote", "The agent drafted a quote. Nothing is sent until you approve it.", quote.deadline);
  const orders = kase.open.filter((task) => task.kind === "vendor-order" && task.waiting_on === "human");
  if (orders.length > 0) {
    const text = `Approve ${plural(orders.length, "vendor order")}`;
    return make("you", text, `${text}.`, Math.min(...orders.map((task) => task.deadline ?? Infinity)));
  }
  const po = kase.open.find((task) => task.kind === "await-po");
  if (po) return make("customer", "Waiting for their PO", "The quote is out. Waiting for the customer’s PO.", po.deadline);
  const deliveries = kase.open.filter((task) => task.kind === "delivery");
  if (deliveries.length > 0) {
    const landed = kase.shipments.filter((ship) => ship.shipment === "delivered").length;
    const dates = kase.shipments.filter((ship) => ship.shipment !== "delivered" && ship.eta).map((ship) => ship.eta as number);
    const next = dates.length > 0 ? ` The next is expected ${day(Math.min(...dates))}.` : "";
    return make(
      "vendor",
      `${landed} of ${kase.shipments.length} delivered`,
      `Every order is with its vendor. ${landed} of ${plural(kase.shipments.length, "shipment")} delivered.${next}`,
      Math.min(...deliveries.map((task) => task.deadline ?? Infinity)),
    );
  }
  if (kase.open.length > 0) return make("agent", "Working on it", `${taskLabel(kase.open[0])}.`, null);
  if (kase.status === "needs_human") return make("flag", "Needs a look", "Waiting for a person.", null);
  return make("agent", "Working on it", "The agent is working on this.", null);
}

const yours = (now: Now) => now.who === "you" || now.who === "flag";
// How loudly a row speaks: overdue, yours, or neither.
const tone = (now: Now) => (now.late ? "late" : yours(now) ? "yours" : "");

const RANK: Record<Who, number> = { flag: 0, you: 1, agent: 2, customer: 3, vendor: 3, done: 4 };

function sorted(cases: CaseCard[]): { kase: CaseCard; now: Now }[] {
  return cases.map((kase) => ({ kase, now: caseNow(kase) })).sort((a, b) => RANK[a.now.who] - RANK[b.now.who] || b.kase.updated_at - a.kase.updated_at);
}

// The conversation the inbox opens on: the first one that is waiting on a person.
export const pickDefault = (cases: CaseCard[]): string | null => sorted(cases)[0]?.kase.id ?? null;

const landedCount = (kase: CaseCard) => kase.shipments.filter((ship) => ship.shipment === "delivered").length;
const allOut = (kase: CaseCard) => kase.n_vendor > 0 && kase.n_vendor_sent === kase.n_vendor && kase.shipments.length === kase.n_vendor;

function stage(kase: CaseCard): string {
  if (allOut(kase)) return landedCount(kase) === kase.shipments.length ? "Delivered" : `Shipping, ${landedCount(kase)} of ${kase.shipments.length} delivered`;
  if (kase.n_vendor > 0) return `Vendor orders, ${kase.n_vendor_sent} of ${kase.n_vendor} sent`;
  if (kase.n_sent > 0) return "Quote sent";
  if (kase.n_quotes > 0) return "Quote drafted";
  return "Email received";
}

function steps(kase: CaseCard, now: Now): Raw {
  const ordersDone = kase.n_vendor > 0 && kase.n_vendor_sent === kase.n_vendor;
  const landed = allOut(kase) && landedCount(kase) === kase.shipments.length;
  const list = [
    { label: "RFQ received", done: true },
    { label: "Quote drafted", done: kase.n_quotes > 0 },
    { label: "Quote sent", done: kase.n_sent > 0 },
    { label: "PO received", done: kase.n_vendor > 0 },
    { label: kase.n_vendor > 0 && !ordersDone ? `Orders sent (${kase.n_vendor_sent} of ${kase.n_vendor})` : "Orders sent", done: ordersDone },
    { label: allOut(kase) && !landed ? `Delivered (${landedCount(kase)} of ${kase.shipments.length})` : "Delivered", done: landed },
  ];
  const current = kase.status === "closed" ? -1 : list.findIndex((step) => !step.done);
  return html`<ol class="steps">${list.map((step, i) =>
    step.done ? html`<li class="done">${step.label}</li>` : i === current ? html`<li class="now ${now.late ? "late" : ""}" aria-current="step">${step.label}</li>` : html`<li>${step.label}</li>`,
  )}</ol>`;
}

// ---------- things in a thread ----------

function draftCard(approval: ApprovalRow, floor: number, back: string): Raw {
  const data = JSON.parse(approval.payload) as { lines: QuoteLine[]; total: number; unresolved?: string[]; note?: string; vendor?: string; poNumber?: string };
  const isQuote = approval.kind === "quote";

  const rows = data.lines.map((line) => {
    const low = line.unit_price < line.unit_cost * (1 + floor);
    const markup = line.unit_cost > 0 ? `${Math.round((line.unit_price / line.unit_cost - 1) * 100)}%` : "";
    return isQuote
      ? html`<tr data-qty="${line.quantity}" data-cost="${line.unit_cost}">
          <td><strong>${line.part_number}</strong><div class="sub">${line.description}</div></td>
          <td class="num">${line.quantity}</td>
          <td>${cap(line.vendor)}<div class="sub">${line.lead_days} d lead</div></td>
          <td class="num">${money(line.unit_cost)}</td>
          <td class="num"><span class="js-markup${low ? " late" : ""}">${markup}</span></td>
          <td class="num"><input class="price" type="number" step="0.01" min="0" name="price_${line.part_number}" value="${line.unit_price.toFixed(2)}" aria-label="Unit price for ${line.part_number}"></td>
          <td class="num js-line">${money(line.line_total)}</td>
        </tr>`
      : html`<tr>
          <td><strong>${line.part_number}</strong><div class="sub">${line.description}</div></td>
          <td class="num">${line.quantity}</td>
          <td class="num">${money(line.unit_cost)}</td>
          <td class="num">${money(line.unit_cost * line.quantity)}</td>
        </tr>`;
  });

  return html`<form class="card draft" method="post" action="/approvals/${approval.id}" data-floor="${floor}">
    <input type="hidden" name="back" value="${back}">
    <h2>${isQuote ? html`Draft quote ${approval.quote_number} for ${approval.customer}` : html`Draft order to ${cap(data.vendor ?? "vendor")}`}</h2>
    <p class="intro">${isQuote
      ? html`Change a unit price if you need to. Markup under ${Math.round(floor * 100)}% is marked.`
      : data.poNumber
        ? html`For customer PO ${data.poNumber}.`
        : html`For this customer’s PO.`}</p>
    <div class="scroll"><table>
      <thead>${isQuote
        ? html`<tr><th>Part</th><th class="num">Qty</th><th>Buy from</th><th class="num">Cost</th><th class="num">Markup</th><th class="num">Unit price</th><th class="num">Line total</th></tr>`
        : html`<tr><th>Part</th><th class="num">Qty</th><th class="num">Unit cost</th><th class="num">Line total</th></tr>`}</thead>
      <tbody>${rows}</tbody>
      <tfoot><tr><td colspan="${isQuote ? 6 : 3}">Total</td><td class="num js-total">${money(data.total)}</td></tr></tfoot>
    </table></div>
    ${data.unresolved && data.unresolved.length > 0 ? html`<p class="callout"><strong class="late">Left off the quote:</strong> ${data.unresolved.join("; ")}</p>` : ""}
    ${data.note ? html`<p class="callout"><strong>Agent’s note:</strong> ${data.note}</p>` : ""}
    <div class="actions">
      <label>Note for the log (optional) <input type="text" name="note" maxlength="500" autocomplete="off"></label>
      <button type="submit" name="decision" value="reject">Reject</button>
      <button type="submit" class="primary" name="decision" value="approve">Approve and send</button>
    </div>
  </form>`;
}

function flagTitle(task: TaskRow): string {
  if (task.status === "stale" && task.kind === "await-po") return "No PO from the customer yet";
  if (task.status === "stale") return `Past its deadline: ${taskLabel(task).toLowerCase()}`;
  switch (task.kind) {
    case "triage":
      return "The agent could not handle this email";
    case "review-reply":
      return "A customer reply needs a person";
    case "orphan":
      return "This case had nothing open";
    case "vendor-orders":
      return "Not every vendor order was sent";
    case "review-vendor-reply":
      return "A vendor email needs a person";
    case "deliveries":
      return "Not every delivery was confirmed";
    default:
      return taskLabel(task);
  }
}

function flagCard(task: TaskRow, back: string): Raw {
  return html`<form class="card" method="post" action="/tasks/${task.id}/resolve">
    <input type="hidden" name="back" value="${back}">
    <h2>${flagTitle(task)}</h2>
    ${task.detail ? html`<p class="intro">${task.detail}</p>` : ""}
    <div class="actions">
      <p class="sub grow">Deal with it outside this app, then mark it handled. <span class="${isPast(task.deadline) ? "late" : ""}">${cap(due(task.deadline))}</span></p>
      <button type="submit" name="resolve" value="1">Mark handled</button>
    </div>
  </form>`;
}

// ---------- shipments ----------

const SHIP_LABEL: Record<Shipment, string> = { ordered: "Ordered", confirmed: "Confirmed", shipped: "Shipped", delivered: "Delivered" };
// Late once the expected day has fully passed, the same rule the delivery task uses.
const shipLate = (ship: ShipmentRow) => ship.shipment !== "delivered" && ship.eta !== null && ship.eta + 86_400_000 < Date.now();

function shipDate(ship: ShipmentRow): string {
  if (ship.shipment === "delivered") return `Delivered ${day(ship.delivered_at ?? ship.updated_at ?? Date.now())}`;
  if (!ship.eta) return "No date yet";
  return `${ship.eta_source === "vendor" ? "Expected" : "Estimated"} ${day(ship.eta)}${shipLate(ship) ? ", late" : ""}`;
}

function shipCarrier(ship: ShipmentRow): string {
  if (ship.tracking_number) return `${ship.carrier ?? "Carrier not named"}, tracking ${ship.tracking_number}`;
  return ship.carrier ?? "";
}

// One tracker per vendor order: where it is, when it is due, and what the vendor last said.
function shipmentsBlock(kase: CaseCard, now: Now, back: string): Raw | string {
  if (kase.shipments.length === 0) return "";
  return html`<section class="ships" id="shipments">
    <h2>Shipments</h2>
    ${now.who === "vendor" || kase.open.some(stuckDelivery) ? html`<p class="intro">${now.text}</p>` : ""}
    ${kase.status === "closed"
      ? ""
      : html`<form method="post" action="/simulate" class="ship-ask"><input type="hidden" name="preset" value="where"><input type="hidden" name="case" value="${kase.id}"><button type="submit" class="small">Simulate the customer asking where it is</button></form>`}
    ${kase.shipments.map((ship) => {
      const lines = JSON.parse(ship.lines) as QuoteLine[];
      const at = SHIPMENT_ORDER.indexOf(ship.shipment);
      const late = shipLate(ship);
      const word =
        ship.shipment === "ordered"
          ? ship.eta_source === "vendor"
            ? "No confirmation from the vendor yet."
            : "No word from the vendor yet. The date is from their listed lead time."
          : shipCarrier(ship) || (ship.shipment === "delivered" ? "" : "No tracking number yet.");
      return html`<div class="ship">
        <div class="ship-row">
          <p><strong>${cap(ship.vendor)}</strong> <span class="sub">${lines.map((line) => `${line.quantity}\u00a0\u00d7\u00a0${line.part_number}`).join(", ")}</span></p>
          <p class="${late ? "late" : ""}">${shipDate(ship)}</p>
        </div>
        <ol class="steps ship-steps">${SHIPMENT_ORDER.map((name, i) =>
          i <= at ? html`<li class="done">${SHIP_LABEL[name]}</li>` : i === at + 1 ? html`<li class="now ${late ? "late" : ""}" aria-current="step">${SHIP_LABEL[name]}</li>` : html`<li>${SHIP_LABEL[name]}</li>`,
        )}</ol>
        <div class="ship-row">
          <p class="sub">${word}</p>
          ${ship.shipment === "delivered"
            ? ""
            : html`<div class="ship-acts">
                <form method="post" action="/simulate"><input type="hidden" name="preset" value="vendor"><input type="hidden" name="order" value="${ship.id}"><input type="hidden" name="back" value="${back}"><button type="submit" class="small">Simulate their next email</button></form>
                <form method="post" action="/orders/${ship.id}/received"><input type="hidden" name="back" value="${back}"><button type="submit" class="small">Mark received</button></form>
              </div>`}
        </div>
      </div>`;
    })}
  </section>`;
}

// Every part on the order and where it is.
function partsTable(shipments: ShipmentRow[]): Raw | string {
  if (shipments.length === 0) return "";
  return html`<h2>Parts</h2>
    <div class="scroll"><table>
      <thead><tr><th>Part</th><th class="num">Qty</th><th>Vendor</th><th>Status</th><th>Carrier and tracking</th><th>Delivery</th></tr></thead>
      <tbody>${shipments.flatMap((ship) =>
        (JSON.parse(ship.lines) as QuoteLine[]).map(
          (line) => html`<tr>
            <td>${line.part_number}<div class="sub">${line.description}</div></td>
            <td class="num">${line.quantity}</td>
            <td>${cap(ship.vendor)}</td>
            <td class="${ship.shipment === "delivered" ? "quiet" : ""}">${SHIP_LABEL[ship.shipment]}</td>
            <td class="wrap-any">${shipCarrier(ship)}</td>
            <td class="${shipLate(ship) ? "late" : "quiet"}">${shipDate(ship)}</td>
          </tr>`,
        ),
      )}</tbody>
    </table></div>`;
}

function historyBlock(tasks: TaskRow[], events: EventRow[], shipments: ShipmentRow[]): Raw {
  return html`${partsTable(shipments)}<h2>Tasks</h2>
    <div class="scroll"><table>
      <thead><tr><th>Task</th><th>Status</th><th>Waiting on</th><th>Deadline</th></tr></thead>
      <tbody>${tasks.map((task) => {
        const closed = ["done", "failed"].includes(task.status);
        return html`<tr>
          <td>${taskLabel(task)}${task.detail ? html`<div class="sub">${task.detail}</div>` : ""}</td>
          <td class="${task.status === "stale" || task.status === "failed" ? "late" : closed ? "quiet" : ""}">${STATUS[task.status] ?? cap(task.status)}</td>
          <td>${closed ? "" : task.waiting_on === "human" ? "A person" : `The ${task.waiting_on ?? "system"}`}</td>
          <td class="${!closed && isPast(task.deadline) ? "late" : "quiet"}">${closed ? "" : due(task.deadline)}</td>
        </tr>`;
      })}</tbody>
    </table></div>
    <h2>History</h2>
    <div class="scroll"><table>
      <thead><tr><th>Event</th><th>By</th><th class="num">When</th></tr></thead>
      <tbody>${events.map(
        (event) => html`<tr>
          <td>${EVENT_LABELS[event.type] ?? cap(event.type.replace(/-/g, " "))}${event.detail ? html`<div class="sub wrap-any">${event.detail}</div>` : ""}</td>
          <td class="quiet">${ACTORS[event.actor] ?? cap(event.actor)}</td>
          <td class="num quiet">${when(event.at)}</td>
        </tr>`,
      )}</tbody>
    </table></div>`;
}

// ---------- inbox ----------

function testEmailMenu(engine: string | null): Raw {
  return html`<details class="menu" id="new-email">
    <summary>Test email</summary>
    <div class="menu-body">
      <p class="sub">Stands in for a customer’s mailbox. Nothing leaves this app.</p>
      <form method="post" action="/simulate" class="stack">
        <button type="submit" name="preset" value="rfq">Send a sample RFQ</button>
        <button type="submit" name="preset" value="rfq-loose">RFQ in plain words</button>
        <button type="submit" name="preset" value="not-rfq">A complaint, not an RFQ</button>
      </form>
      ${engine ? "" : html`<p class="sub">No API key is set, so the fallback only reads part numbers. The last two go to a person.</p>`}
      <details id="custom-email">
        <summary>Write your own</summary>
        <form method="post" action="/simulate" class="stack">
          <label>From <input type="email" name="from" required autocomplete="off" value="dana@harlowrobotics.example"></label>
          <label>Subject <input type="text" name="subject" required maxlength="200" autocomplete="off"></label>
          <label>Body <textarea name="body" rows="6" required maxlength="20000"></textarea></label>
          <button type="submit">Send</button>
        </form>
      </details>
    </div>
  </details>`;
}

function threadView(kase: CaseCard, now: Now, thread: Thread, floor: number): Raw {
  const back = `/cases/${kase.id}`;
  type Item = { at: number; body: Raw };
  const items: Item[] = [
    ...thread.inbox.map((mail) => ({
      at: mail.received_at,
      body: html`<article class="msg">
        <header class="msg-head"><strong>${mail.from_addr}</strong><span class="subject">${mail.subject}</span>${when(mail.received_at)}</header>
        <pre>${mail.body}</pre>
      </article>`,
    })),
    ...thread.outbox.map((mail) => ({
      at: mail.created_at,
      body: html`<details class="msg" id="sent-${mail.key}">
        <summary class="msg-head"><strong>Sent to ${mail.to_addr}</strong><span class="subject">${mail.subject}</span>${when(mail.created_at)}</summary>
        <pre>${mail.body}</pre>
      </details>`,
    })),
    ...thread.approvals.map((approval) => ({ at: approval.created_at, body: draftCard(approval, floor, back) })),
    ...thread.tasks.filter(needsPerson).map((task) => ({ at: task.created_at, body: flagCard(task, back) })),
    ...thread.events
      .filter((event) => ["rejected", "handled", "below-margin-floor"].includes(event.type))
      .map((event) => ({ at: event.at, body: html`<p class="note">${EVENT_LABELS[event.type]}. ${event.detail ?? ""}</p>` })),
  ].sort((a, b) => a.at - b.at);

  const end =
    now.who === "customer"
      ? html`<div class="end">
          <p>${now.text} <span class="${now.late ? "late" : "quiet"}">${cap(due(now.deadline))}</span></p>
          <form method="post" action="/simulate"><input type="hidden" name="preset" value="po"><input type="hidden" name="case" value="${kase.id}"><button type="submit" class="small">Simulate their PO</button></form>
        </div>`
      : now.who === "agent"
        ? html`<div class="end"><p>The agent is working on this.</p></div>`
        : now.who === "done"
          ? html`<div class="end"><p>Done. ${now.text}</p></div>`
          : "";

  return html`<div class="thread-in">
    <a class="back" href="/">Back to the inbox</a>
    <h1>${kase.subject}</h1>
    <dl class="facts">
      <div><dt>Customer</dt><dd>${kase.customer}</dd></div>
      <div><dt>Quote</dt><dd>${kase.quote_number}</dd></div>
      <div><dt>Stage</dt><dd>${stage(kase)}</dd></div>
      <div><dt>Waiting on</dt><dd class="${tone(now)}">${now.waiting}</dd></div>
    </dl>
    ${items.map((item) => item.body)}
    ${shipmentsBlock(kase, now, back)}
    ${end}
    <details class="history" id="history">
      <summary>Details and history</summary>
      ${steps(kase, now)}
      ${historyBlock(thread.tasks, thread.events, kase.shipments)}
    </details>
  </div>`;
}

export function inboxPage(opts: Chrome & { cases: CaseCard[]; selected: string | null; atRoot: boolean; thread: Thread | null; marginFloor: number }): Response {
  const list = sorted(opts.cases);
  const current = list.find((item) => item.kase.id === opts.selected);
  return page(
    current && !opts.atRoot ? current.kase.subject : "Inbox",
    html`<main id="main" class="app ${opts.atRoot ? "at-root" : "at-thread"}">
      <nav class="list" data-pane="list" aria-label="Conversations">
        <div class="list-head"><h2>Conversations</h2>${testEmailMenu(opts.engine)}</div>
        ${list.length === 0 ? html`<p class="empty">No email yet. Customer emails land here and the agent drafts the reply. Use Test email to send a sample RFQ.</p>` : ""}
        ${list.map(
          ({ kase, now }) => html`<a class="conv ${kase.id === opts.selected ? "sel" : ""} ${tone(now)}" href="/cases/${kase.id}">
            <span class="conv-top"><span class="who">${kase.customer}</span>${when(kase.updated_at)}</span>
            <span class="subj">${kase.subject}</span>
            <span class="state">${now.short}</span>
          </a>`,
        )}
      </nav>
      <section class="thread" data-pane="thread">
        ${current && opts.thread
          ? threadView(current.kase, current.now, opts.thread, opts.marginFloor)
          : html`<div class="thread-in"><p class="empty">Open a conversation to read it. Nothing is sent to a customer or a vendor until you approve it.</p></div>`}
      </section>
    </main>`,
    opts,
    { nav: "inbox", cases: opts.cases },
  );
}

// ---------- in flight ----------

const FILTERS: { key: string; label: string; match: (now: Now) => boolean }[] = [
  { key: "", label: "All", match: () => true },
  { key: "you", label: "Your turn", match: yours },
  { key: "agent", label: "With the agent", match: (now) => now.who === "agent" },
  { key: "customer", label: "With customers", match: (now) => now.who === "customer" },
  { key: "vendor", label: "With vendors", match: (now) => now.who === "vendor" },
  { key: "overdue", label: "Overdue", match: (now) => now.late },
  { key: "done", label: "Done", match: (now) => now.who === "done" },
];

export function flightPage(opts: Chrome & { cases: CaseCard[]; tasks: TaskRow[]; events: EventRow[]; show: string }): Response {
  const list = sorted(opts.cases);
  const filter = FILTERS.find((item) => item.key === opts.show) ?? FILTERS[0];
  const rows = list.filter((item) => filter.match(item.now));

  const row = ({ kase, now }: { kase: CaseCard; now: Now }) => html`<details class="flight" id="f-${kase.id}">
      <summary>
        <span class="cell f-case"><strong>${kase.subject}</strong><span class="sub">${kase.customer}</span></span>
        <span class="cell f-stage"><span>${stage(kase)}</span><span class="sub">${now.short}</span></span>
        <span class="f-who ${yours(now) ? "yours" : "quiet"}">${now.who === "done" ? "" : now.waiting}</span>
        <span class="f-due ${now.late ? "late" : "quiet"}">${now.who === "done" ? html`closed ${when(kase.updated_at)}` : due(now.deadline)}</span>
      </summary>
      <div class="f-body">
        <p>${now.text} <a href="/cases/${kase.id}">Open the conversation</a></p>
        <dl class="facts">
          <div><dt>Quote</dt><dd>${kase.quote_number}</dd></div>
          <div><dt>Opened</dt><dd>${when(kase.created_at)}</dd></div>
          <div><dt>Last change</dt><dd>${when(kase.updated_at)}</dd></div>
        </dl>
        ${steps(kase, now)}
        ${historyBlock(
          opts.tasks.filter((task) => task.case_id === kase.id),
          opts.events.filter((event) => event.case_id === kase.id),
          kase.shipments,
        )}
      </div>
    </details>`;

  return page(
    "In flight",
    html`<main id="main" class="wrap">
      <h1>In flight</h1>
      <p class="lede">Every case and who it is waiting on. Open a row for its parts, tasks and history.</p>
      <nav class="filters" aria-label="Filter cases">${FILTERS.map((item) => {
        const n = list.filter((entry) => item.match(entry.now)).length;
        return html`<a href="/flight${item.key ? `?show=${item.key}` : ""}" ${item === filter ? new Raw('aria-current="page"') : ""}>${item.label} <span class="n ${item.key === "overdue" && n > 0 ? "late" : ""}">${n}</span></a>`;
      })}</nav>
      ${rows.length === 0
        ? html`<p class="empty">${list.length === 0
            ? html`No cases yet. A case opens when a customer email arrives. <a href="/">Send a test email from the inbox</a>`
            : html`No cases under “${filter.label}” right now. <a href="/flight">Show all cases</a>`}</p>`
        : html`<div class="ledger">
            <div class="ledger-head" aria-hidden="true"><span></span><span>Case</span><span>Stage</span><span>Waiting on</span><span class="f-due">Deadline</span></div>
            ${rows.map(row)}
          </div>`}
      <form method="post" action="/sweep" class="sweep">
        <input type="hidden" name="back" value="/flight">
        <button type="submit" class="small">Run the sweep now</button>
        <p class="sub">Marks tasks past their deadline and cases with nothing open. It also runs every 5 minutes.</p>
      </form>
    </main>`,
    opts,
    { nav: "flight", cases: opts.cases },
  );
}

// ---------- sign in ----------

export function signInPage(error: string | null): Response {
  return page(
    "Sign in",
    html`<main id="main"><form class="signin" method="post" action="/login">
      <p class="wordmark">Agent harness</p>
      <h1>Sign in</h1>
      ${error ? html`<p class="callout" role="alert"><strong class="late">${error}</strong></p>` : ""}
      <label>Admin token <input type="password" name="token" required autofocus autocomplete="current-password"></label>
      <button type="submit" class="primary">Sign in</button>
      <p class="sub">Running it locally? The token is the ADMIN_TOKEN value in .dev.vars.</p>
    </form></main>`,
    null,
    null,
    401,
  );
}

// ---------- page shell ----------

// One system face, three sizes of text and a head, one green accent. The accent
// marks the primary action, the selected conversation and "your turn"; amber
// marks overdue. Everything else is ink on paper.
const STYLE = `
:root { color-scheme: light dark;
  --paper: oklch(99% 0.003 155); --paper-2: oklch(96% 0.005 155); --paper-3: oklch(93% 0.007 155);
  --ink: oklch(21% 0.012 155); --ink-2: oklch(36% 0.012 155); --muted: oklch(48% 0.012 155);
  --rule: oklch(89% 0.006 155); --edge: oklch(60% 0.012 155);
  --accent: oklch(45% 0.13 155); --accent-2: oklch(39% 0.12 155); --accent-ink: oklch(98.5% 0.01 155); --accent-soft: oklch(93.5% 0.03 155);
  --focus: oklch(48% 0.16 155); --warn: oklch(48% 0.12 70); --error: oklch(50% 0.18 27);
  --shadow: 0 2px 8px oklch(20% 0.01 155 / 0.12);
  --font: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --text-sm: 0.8125rem; --text-md: 0.9375rem; --text-lg: 1.0625rem; --text-xl: 1.375rem;
  --s-3xs: 2px; --s-2xs: 4px; --s-xs: 8px; --s-sm: 12px; --s-md: 16px; --s-lg: 24px; --s-xl: 40px; --s-2xl: 64px;
  --r: 6px; --r-card: 8px; --control: 36px; --control-sm: 32px; --bar: 52px;
  --dur-micro: 120ms; --ease-out: cubic-bezier(0.16, 1, 0.3, 1); }
@media (prefers-color-scheme: dark) { :root {
  --paper: oklch(16.5% 0.008 155); --paper-2: oklch(20% 0.009 155); --paper-3: oklch(24% 0.01 155);
  --ink: oklch(93% 0.008 155); --ink-2: oklch(82% 0.01 155); --muted: oklch(70% 0.012 155);
  --rule: oklch(29% 0.01 155); --edge: oklch(52% 0.012 155);
  --accent: oklch(76% 0.13 155); --accent-2: oklch(82% 0.12 155); --accent-ink: oklch(18% 0.03 155); --accent-soft: oklch(27% 0.035 155);
  --focus: oklch(80% 0.15 155); --warn: oklch(80% 0.11 70); --error: oklch(74% 0.14 27);
  --shadow: none; } }

* { box-sizing: border-box; }
[hidden] { display: none !important; }
html, body { overflow-x: clip; }
html { scrollbar-color: var(--edge) transparent; }
body { margin: 0; font: 400 var(--text-md)/1.5 var(--font); font-synthesis: none; color: var(--ink); background: var(--paper); accent-color: var(--accent); caret-color: var(--accent); }
::selection { background: var(--accent-soft); color: var(--ink); }
:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
a { color: inherit; text-decoration: underline; text-decoration-color: var(--edge); text-decoration-thickness: 1px; text-underline-offset: 0.2em; }
h1 { margin: 0; font-size: var(--text-xl); font-weight: 600; line-height: 1.2; text-wrap: balance; overflow-wrap: break-word; min-width: 0; }
h2 { margin: 0; font-size: var(--text-lg); font-weight: 600; line-height: 1.3; text-wrap: balance; }
p { margin: 0; text-wrap: pretty; }
strong { font-weight: 600; }
time, .n { font-variant-numeric: tabular-nums; white-space: nowrap; }
.sub { color: var(--muted); font-size: var(--text-sm); }
.quiet { color: var(--muted); }
.yours { color: var(--accent); font-weight: 600; }
.late { color: var(--warn); font-weight: 600; }
.grow { flex: 1; min-width: 0; }
.wrap-any { overflow-wrap: anywhere; }
.skip { position: absolute; left: var(--s-md); top: var(--s-xs); z-index: 600; padding: var(--s-xs) var(--s-sm); background: var(--paper); border: 1px solid var(--edge); border-radius: var(--r); transform: translateY(-300%); }
.skip:focus-visible { transform: none; }

/* Top bar */
.top { position: sticky; top: 0; z-index: 300; height: var(--bar); display: flex; align-items: center; gap: var(--s-lg); padding: 0 var(--s-lg); background: var(--paper-2); border-bottom: 1px solid var(--rule); }
.wordmark { font-weight: 600; text-decoration: none; white-space: nowrap; }
.tabs { display: flex; align-self: stretch; gap: var(--s-md); }
.tabs a, .filters a { display: flex; align-items: center; gap: var(--s-xs); color: var(--muted); font-weight: 500; text-decoration: none; white-space: nowrap; box-shadow: inset 0 -2px 0 transparent; }
.tabs a[aria-current], .filters a[aria-current] { color: var(--ink); box-shadow: inset 0 -2px 0 var(--ink); }
.tabs .n, .filters .n { font-size: var(--text-sm); font-weight: 400; }
.tabs .n.yours, .filters .n.late { font-weight: 600; }
.engine { color: var(--muted); font-size: var(--text-sm); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
@media (max-width: 45rem) { .engine { display: none; } .top { gap: var(--s-md); padding: 0 var(--s-md); } }

/* Controls: 36px, with the hit area grown to 44px. */
button, .menu > summary { position: relative; display: inline-flex; align-items: center; justify-content: center; min-height: var(--control); padding: 0 var(--s-md); border: 1px solid var(--edge); border-radius: var(--r); background: var(--paper); color: var(--ink); font: 500 var(--text-md)/1 var(--font); white-space: nowrap; cursor: pointer; transition: background-color var(--dur-micro) var(--ease-out), transform var(--dur-micro) var(--ease-out); }
button::before, .menu > summary::before { content: ""; position: absolute; inset: calc(var(--s-2xs) * -1) 0; }
button:active { transform: translateY(1px); }
button:disabled { opacity: 0.55; cursor: not-allowed; transform: none; }
button[aria-busy="true"] { cursor: progress; }
button.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-ink); }
button.small, .menu > summary { min-height: var(--control-sm); padding: 0 var(--s-sm); font-size: var(--text-sm); }
button.text { border-color: transparent; background: none; padding: 0 var(--s-2xs); color: var(--muted); font-weight: 400; font-size: var(--text-sm); }
@media (hover: hover) {
  button:hover:enabled, .menu > summary:hover { background: var(--paper-3); }
  button.primary:hover:enabled { background: var(--accent-2); border-color: var(--accent-2); }
  button.text:hover:enabled { background: none; color: var(--ink); }
  a:hover { text-decoration-color: currentColor; }
  .conv:hover { background: var(--paper-3); }
  .flight > summary:hover { background: var(--paper-2); }
  input:hover, textarea:hover { background: var(--paper-2); }
}
label { display: grid; gap: var(--s-2xs); font-size: var(--text-sm); color: var(--ink-2); }
input, textarea { font: inherit; color: inherit; }
input[type=text], input[type=email], input[type=password], input[type=number], textarea { width: 100%; min-height: var(--control); padding: 0 var(--s-sm); border: 1px solid var(--edge); border-radius: var(--r); background: var(--paper); font-size: var(--text-md); outline: 2px solid transparent; outline-offset: -3px; }
input:focus-visible, textarea:focus-visible { outline-color: var(--focus); }
textarea { min-height: 6rem; padding: var(--s-xs) var(--s-sm); resize: vertical; }
input.price { width: 5.75rem; min-height: var(--control-sm); padding: 0 var(--s-xs); text-align: right; font-variant-numeric: tabular-nums; }
@media (max-width: 60rem) { input[type=text], input[type=email], input[type=password], input[type=number], textarea { font-size: 1rem; } }
.stack { display: grid; gap: var(--s-xs); }

/* Disclosure */
details > summary { list-style: none; cursor: pointer; }
details > summary::-webkit-details-marker { display: none; }
.history > summary, .menu-body details > summary { display: flex; align-items: center; gap: var(--s-xs); color: var(--muted); font-size: var(--text-sm); }
.history > summary::before, .menu-body details > summary::before, .flight > summary::before, details.msg > summary::before { content: ""; flex: none; align-self: center; justify-self: center; width: 6px; height: 6px; border: solid var(--muted); border-width: 0 1.5px 1.5px 0; transform: rotate(-45deg); }
details[open].history > summary::before, .menu-body details[open] > summary::before, details[open].flight > summary::before, details[open].msg > summary::before { transform: rotate(45deg); }
.menu { position: relative; }
.menu-body { position: absolute; right: 0; top: calc(100% + var(--s-xs)); z-index: 100; width: 19rem; display: grid; gap: var(--s-sm); padding: var(--s-md); background: var(--paper); border: 1px solid var(--edge); border-radius: var(--r-card); box-shadow: var(--shadow); }
.menu-body details { padding-top: var(--s-sm); border-top: 1px solid var(--rule); }
.menu-body details[open] > summary { margin-bottom: var(--s-sm); }

/* Inbox: a list and a thread, each scrolling on its own. */
.app { display: grid; grid-template-columns: 21rem minmax(0, 1fr); height: calc(100dvh - var(--bar)); }
.list { overflow-y: auto; background: var(--paper-2); border-right: 1px solid var(--rule); }
.list-head { position: sticky; top: 0; z-index: 200; display: flex; align-items: center; justify-content: space-between; gap: var(--s-sm); padding: var(--s-sm) var(--s-md); background: var(--paper-2); border-bottom: 1px solid var(--rule); }
.list-head h2 { font-size: var(--text-md); }
.conv { display: grid; gap: var(--s-3xs); padding: var(--s-sm) var(--s-md); border-bottom: 1px solid var(--rule); text-decoration: none; }
.conv-top { display: flex; align-items: baseline; justify-content: space-between; gap: var(--s-sm); }
.conv .who, .conv .subj, .conv .state { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.conv .subj { font-size: var(--text-sm); color: var(--ink-2); }
.conv .state, .conv time { font-size: var(--text-sm); color: var(--muted); }
.conv.yours, .conv.late { color: var(--ink); font-weight: 400; }
.conv.yours .who, .conv.late .who { font-weight: 600; }
.conv.yours .state { color: var(--accent); font-weight: 600; }
.conv.late .state { color: var(--warn); font-weight: 600; }
.conv.sel { background: var(--accent-soft); }
.conv.sel time { color: var(--ink-2); }
.thread { overflow-y: auto; }
.thread-in { max-width: 54rem; margin: 0 auto; padding: var(--s-lg) var(--s-xl) var(--s-2xl); }
.back { display: none; margin-bottom: var(--s-md); font-size: var(--text-sm); color: var(--muted); }
.empty { padding: var(--s-lg) var(--s-md); color: var(--muted); max-width: 60ch; }
.facts { display: flex; flex-wrap: wrap; gap: var(--s-xs) var(--s-xl); margin: var(--s-md) 0 0; padding: var(--s-sm) 0; border-block: 1px solid var(--rule); font-size: var(--text-sm); }
.facts dt { color: var(--muted); }
.facts dd { margin: 0; overflow-wrap: anywhere; }
@media (max-width: 52rem) {
  .app { display: block; height: auto; }
  .app.at-root .thread, .app.at-thread .list { display: none; }
  .app.at-root .conv.sel { background: none; }
  .list { overflow: visible; border-right: 0; min-height: calc(100dvh - var(--bar)); }
  .actions { justify-content: flex-end; }
  .card .actions label { flex-basis: 100%; }
  .list-head { top: var(--bar); }
  .thread-in { padding: var(--s-md) var(--s-md) var(--s-xl); }
  .back { display: inline-block; }
}

/* A thread reads like mail: one message under another, parted by a rule. */
.msg { display: block; padding: var(--s-lg) 0; border-bottom: 1px solid var(--rule); }
.msg-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--s-2xs) var(--s-sm); margin-bottom: var(--s-sm); }
.msg-head .subject { flex: 1; min-width: 0; color: var(--muted); font-size: var(--text-sm); }
.msg-head time { color: var(--muted); font-size: var(--text-sm); }
details.msg > summary.msg-head { margin: 0; }
details.msg[open] > summary.msg-head { margin-bottom: var(--s-sm); }
.msg pre { margin: 0; max-width: 70ch; font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; }
.note { padding: var(--s-sm) 0; border-bottom: 1px solid var(--rule); color: var(--muted); font-size: var(--text-sm); }
.end { display: flex; align-items: center; justify-content: space-between; gap: var(--s-md); flex-wrap: wrap; padding: var(--s-lg) 0; color: var(--ink-2); }
/* The one card: a draft or a hand-over, the things a person acts on. */
.card { margin: var(--s-lg) 0; padding: var(--s-lg); border: 1px solid var(--edge); border-radius: var(--r-card); }
.card .intro { margin-top: var(--s-2xs); color: var(--muted); font-size: var(--text-sm); max-width: 70ch; }
.card .scroll { margin-top: var(--s-md); }
.callout { margin-top: var(--s-md); padding: var(--s-sm) var(--s-md); background: var(--paper-2); border-radius: var(--r); font-size: var(--text-sm); }
.actions { display: flex; align-items: flex-end; gap: var(--s-sm); flex-wrap: wrap; margin-top: var(--s-lg); }
.actions label { flex: 1; min-width: 12rem; }
/* Shipments: one tracker per vendor order, separated by rules. */
.ships { padding-top: var(--s-lg); }
.ships .intro { margin-top: var(--s-2xs); color: var(--ink-2); max-width: 70ch; }
.ship-ask { margin-top: var(--s-sm); }
.ship { margin-top: var(--s-md); padding: var(--s-md) 0; border-top: 1px solid var(--rule); }
.ships .ship:last-child { border-bottom: 1px solid var(--rule); }
.ship-row { display: flex; align-items: baseline; justify-content: space-between; gap: var(--s-2xs) var(--s-md); flex-wrap: wrap; }
.ship-row + .steps { margin-top: var(--s-sm); }
.steps + .ship-row { margin-top: var(--s-sm); align-items: center; }
.ship-acts { display: flex; gap: var(--s-xs); flex-wrap: wrap; margin-left: auto; }
.history { margin-top: var(--s-lg); }
.history h2, .f-body h2 { margin: var(--s-lg) 0 var(--s-xs); font-size: var(--text-md); }

/* Tables: rules across, nothing around. */
.scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; }
th { padding: 0 var(--s-sm) var(--s-xs) 0; border-bottom: 1px solid var(--rule); text-align: left; font-size: var(--text-sm); font-weight: 400; color: var(--muted); white-space: nowrap; }
td { padding: var(--s-xs) var(--s-sm) var(--s-xs) 0; border-bottom: 1px solid var(--rule); vertical-align: baseline; }
th:last-child, td:last-child { padding-right: 0; }
tfoot td { border-bottom: 0; font-weight: 600; }
.num, th.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.history table, .f-body table { font-size: var(--text-sm); }

/* Where a case is: five steps, the done ones inked in. */
.steps { list-style: none; display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: var(--s-2xs); margin: var(--s-md) 0 0; padding: 0; font-size: var(--text-sm); color: var(--muted); }
.steps li { padding-top: var(--s-xs); border-top: 2px solid var(--rule); }
.steps .done { border-color: var(--ink); color: var(--ink); }
.steps .now { border-color: var(--accent); color: var(--ink); font-weight: 600; }
.steps .now.late { border-color: var(--warn); }

/* In flight: one ledger of cases. */
.wrap { max-width: 70rem; margin: 0 auto; padding: var(--s-xl) var(--s-lg) var(--s-2xl); }
.lede { margin-top: var(--s-2xs); color: var(--muted); max-width: 60ch; }
.filters { display: flex; gap: var(--s-lg); margin-top: var(--s-lg); border-bottom: 1px solid var(--rule); overflow-x: auto; }
.filters a { padding: var(--s-xs) 0 var(--s-sm); }
.ledger-head, .flight > summary { display: grid; grid-template-columns: var(--s-md) minmax(0, 1.6fr) minmax(0, 1.2fr) 7.5rem 8.5rem; gap: var(--s-2xs) var(--s-md); align-items: baseline; }
.ledger-head { padding: var(--s-md) 0 var(--s-xs); border-bottom: 1px solid var(--rule); font-size: var(--text-sm); color: var(--muted); }
.flight { border-bottom: 1px solid var(--rule); }
.flight > summary { padding: var(--s-sm) 0; }
.cell { display: grid; min-width: 0; }
.cell > * { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.f-due { text-align: right; white-space: nowrap; font-size: var(--text-sm); }
.f-body { padding: var(--s-md) var(--s-lg) var(--s-lg) calc(var(--s-md) * 2); background: var(--paper-2); }
.wrap .empty { padding: var(--s-lg) 0; }
.sweep { display: flex; align-items: center; gap: var(--s-md); flex-wrap: wrap; margin-top: var(--s-xl); }
@media (max-width: 52rem) {
  .wrap { padding: var(--s-lg) var(--s-md) var(--s-xl); }
  .ledger-head { display: none; }
  .flight > summary { grid-template-columns: var(--s-md) minmax(0, 1fr) auto; }
  .f-case { grid-column: 2; grid-row: 1; }
  .f-who { grid-column: 3; grid-row: 1; }
  .f-stage, .f-due { grid-column: 2 / -1; text-align: left; }
  .f-body { padding: var(--s-md); }
  .steps { grid-auto-flow: row; }
  .ship-steps { grid-auto-flow: column; }
}

/* Messages from the app: only for failures and for effects the page does not show. */
.flash, .toast { position: fixed; left: 50%; z-index: 500; transform: translateX(-50%); max-width: 90%; background: var(--ink); color: var(--paper); border-radius: var(--r); font-size: var(--text-sm); }
.flash { bottom: var(--s-lg); padding: var(--s-xs) var(--s-md); animation: flash 6s var(--ease-out) forwards; }
.toast { bottom: var(--s-2xl); display: flex; align-items: center; gap: var(--s-sm); padding: var(--s-2xs) var(--s-2xs) var(--s-2xs) var(--s-md); }
@keyframes flash { 0%, 90% { opacity: 1; visibility: visible; } 100% { opacity: 0; visibility: hidden; } }

.signin { width: 20rem; max-width: 100%; margin: 14dvh auto 0; padding: 0 var(--s-md); display: grid; gap: var(--s-md); }

@media (prefers-reduced-motion: reduce) {
  button, .menu > summary { transition: none; }
  .flash { animation-timing-function: step-end; }
}
`;

// Reloads when something changed on the server, and puts the view back as it
// was: scroll positions and which sections are open. Holds off while a form is
// being edited, and never reloads over a form that is being submitted, because
// that would cancel the request.
const SCRIPT = `
const version = document.body.dataset.version;
const toast = document.getElementById('changed');
const panes = [...document.querySelectorAll('[data-pane]')];
let dirty = false;
let submitting = false;
document.addEventListener('input', () => { dirty = true; });
addEventListener('pageshow', () => { submitting = false; });

const saved = JSON.parse(sessionStorage.getItem('view') || 'null');
sessionStorage.removeItem('view');
if (saved && saved.path === location.pathname) {
  Object.entries(saved.details || {}).forEach(([id, open]) => { const el = document.getElementById(id); if (el) el.open = open; });
  panes.forEach((pane) => { pane.scrollTop = (saved.panes || {})[pane.dataset.pane] || 0; });
  scrollTo(0, saved.y);
} else {
  // A thread opens at its latest message, like a mail client.
  const thread = document.querySelector('[data-pane=thread]');
  if (thread) thread.scrollTop = thread.scrollHeight;
  if (document.querySelector('.at-thread')) scrollTo(0, document.documentElement.scrollHeight);
  const row = location.hash && document.getElementById(location.hash.slice(1));
  if (row && row.tagName === 'DETAILS') row.open = true;
}
function reload() {
  sessionStorage.setItem('view', JSON.stringify({
    path: location.pathname,
    y: scrollY,
    panes: Object.fromEntries(panes.map((pane) => [pane.dataset.pane, pane.scrollTop])),
    details: Object.fromEntries([...document.querySelectorAll('details[id]')].map((el) => [el.id, el.open])),
  }));
  // Keep the filter, drop a message that has been shown.
  const query = new URLSearchParams(location.search);
  query.delete('msg');
  location.replace(location.pathname + (query.size ? '?' + query : ''));
}
async function poll() {
  if (document.hidden || submitting) return;
  try {
    const res = await fetch('/api/version', { cache: 'no-store' });
    if (!res.ok) return;
    if ((await res.text()).trim() === version) return;
    if (submitting) return;
    if (dirty) toast.hidden = false; else reload();
  } catch {}
}
if (version) setInterval(poll, 2000);
if (toast) toast.querySelector('button').addEventListener('click', reload);

// The test email menu closes when you click away from it.
document.addEventListener('click', (event) => {
  document.querySelectorAll('details.menu[open]').forEach((menu) => { if (!menu.contains(event.target)) menu.open = false; });
});

// A submitted form waits for its answer: no second click.
document.addEventListener('submit', (event) => {
  submitting = true;
  if (event.submitter) event.submitter.setAttribute('aria-busy', 'true');
  setTimeout(() => event.target.querySelectorAll('button').forEach((button) => { button.disabled = true; }));
});

const fmt = (n) => '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
document.querySelectorAll('form.draft').forEach((form) => {
  const floor = Number(form.dataset.floor);
  form.addEventListener('input', () => {
    const rows = form.querySelectorAll('tr[data-qty]');
    if (rows.length === 0) return;
    let total = 0;
    rows.forEach((row) => {
      const qty = Number(row.dataset.qty), cost = Number(row.dataset.cost);
      const input = row.querySelector('input.price');
      const price = Number(input.value);
      const ok = input.value !== '' && Number.isFinite(price) && price >= 0;
      const line = ok ? Math.round(price * qty * 100) / 100 : 0;
      total += line;
      row.querySelector('.js-line').textContent = ok ? fmt(line) : '';
      const markup = row.querySelector('.js-markup');
      markup.textContent = ok && cost > 0 ? Math.round((price / cost - 1) * 100) + '%' : '';
      markup.classList.toggle('late', ok && price < cost * (1 + floor));
    });
    form.querySelector('.js-total').textContent = fmt(Math.round(total * 100) / 100);
  });
});
`;

function page(title: string, body: Raw, chrome: Chrome | null, nav: { nav: "inbox" | "flight"; cases: CaseCard[] } | null, status = 200): Response {
  // Inline style and script run only with this response's nonce.
  const nonce = crypto.randomUUID().replace(/-/g, "");
  const turns = nav ? nav.cases.map(caseNow) : [];
  const mine = turns.filter(yours).length;
  const open = turns.filter((now) => now.who !== "done").length;
  const current = new Raw('aria-current="page"');
  const doc = html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="Customer RFQs, the agent's drafts and the approvals that send them.">
<title>${title}</title>
<style nonce="${nonce}">${new Raw(STYLE)}</style>
</head>
<body data-version="${chrome?.version ?? ""}">
<a class="skip" href="#main">Skip to the content</a>
${chrome && nav
  ? html`<header class="top">
      <a class="wordmark" href="/" aria-label="Agent harness, the inbox">Agent harness</a>
      <nav class="tabs" aria-label="Views">
        <a href="/" ${nav.nav === "inbox" ? current : ""}>Inbox${mine > 0 ? html` <span class="n yours">${mine}</span>` : ""}</a>
        <a href="/flight" ${nav.nav === "flight" ? current : ""}>In flight${open > 0 ? html` <span class="n">${open}</span>` : ""}</a>
      </nav>
      <span class="grow"></span>
      <span class="engine" title="${chrome.engine ? "The agent step calls the Claude API." : "No ANTHROPIC_API_KEY is set, so a rule-based extractor stands in for the model."}">Agent: ${chrome.engine ?? "rule-based fallback"}</span>
      ${chrome.open
        ? html`<span class="engine" title="No ADMIN_TOKEN is set, so anyone with this address can use the page. The data is fake and nothing is really sent.">Open demo, no sign-in</span>`
        : html`<form method="post" action="/logout"><button type="submit" class="text">Sign out</button></form>`}
    </header>`
  : ""}
${chrome?.flash ? html`<p class="flash" role="status">${chrome.flash}</p>` : ""}
${body}
${chrome
  ? html`<div class="toast" id="changed" hidden><span>Something changed.</span><button type="button" class="small">Refresh</button></div><script nonce="${nonce}">${new Raw(SCRIPT)}</script>`
  : ""}
</body>
</html>`.value;
  return new Response(doc, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
