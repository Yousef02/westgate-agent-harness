// End-to-end check against a running Worker.
//   node scripts/e2e.mjs                      (local: reads tokens from .dev.vars)
//   BASE_URL=https://... ADMIN_TOKEN=... INBOUND_TOKEN=... node scripts/e2e.mjs
//   BASE_URL=https://... node scripts/e2e.mjs (an open demo with no tokens set)
import { readFileSync } from "node:fs";

const vars = {};
try {
  for (const line of readFileSync(new URL("../.dev.vars", import.meta.url), "utf8").split("\n")) {
    const at = line.indexOf("=");
    if (at > 0 && !line.startsWith("#")) vars[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
} catch {}

const BASE = process.env.BASE_URL ?? "http://localhost:8791";
// Tokens come from the environment for a remote Worker and from .dev.vars locally.
const remote = Boolean(process.env.BASE_URL);
const ADMIN = remote ? process.env.ADMIN_TOKEN : vars.ADMIN_TOKEN;
const INBOUND = remote ? process.env.INBOUND_TOKEN : vars.INBOUND_TOKEN;
const admin = ADMIN ? { Authorization: `Basic ${Buffer.from(`e2e:${ADMIN}`).toString("base64")}` } : {};
const run = Date.now().toString(36);

let failed = 0;
function check(name, ok, extra = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? `  (${extra})` : ""}`);
  if (!ok) failed++;
}

const state = async () => (await fetch(`${BASE}/api/state`, { headers: admin })).json();

async function until(name, predicate, seconds = 90) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const found = predicate(await state());
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  check(name, false, `timed out after ${seconds}s`);
  throw new Error(`Timed out: ${name}`);
}

const inbound = (mail) =>
  fetch(`${BASE}/inbound`, { method: "POST", headers: { ...(INBOUND ? { Authorization: `Bearer ${INBOUND}` } : {}), "Content-Type": "application/json" }, body: JSON.stringify(mail) });

const post = (path, fields, headers = {}) =>
  fetch(`${BASE}${path}`, { method: "POST", headers: { ...admin, ...headers }, body: new URLSearchParams(fields), redirect: "manual" });

// --- auth ---
if (ADMIN) {
  check("approval page refuses a request with no credentials", (await fetch(`${BASE}/`)).status === 401);
  check("inbound refuses a request with no token", (await fetch(`${BASE}/inbound`, { method: "POST", body: "{}" })).status === 401);
} else {
  console.log("NOTE  no ADMIN_TOKEN given: testing an open demo, so the two sign-in checks are skipped");
  check("the open demo serves the page with no sign-in", (await fetch(`${BASE}/`)).status === 200);
}
check("cross-site form post is refused", (await post("/sweep", {}, { Origin: "https://evil.example" })).status === 403);

// --- RFQ in ---
const rfqId = `<rfq-${run}@harlow.example>`;
const rfq = {
  messageId: rfqId,
  from: "dana@harlowrobotics.example",
  subject: `RFQ ${run}: conveyor line parts`,
  body: "Hi,\n\nPlease quote:\n40 x BRG-6204\n6 x MTR-NEMA23\n12 x BLT-GT2-6\n\nThanks,\nDana",
};
const first = await (await inbound(rfq)).json();
check("RFQ opens a case", Boolean(first.caseId) && first.matched === false, first.caseId);
const caseId = first.caseId;

const again = await (await inbound(rfq)).json();
check("duplicate delivery opens nothing new", again.duplicate === true && again.caseId === caseId);

const approval = await until("quote proposed for approval", (s) => s.approvals.find((a) => a.case_id === caseId && a.kind === "quote" && a.status === "pending"));
const proposed = JSON.parse(approval.payload);
check("quote is priced by code", proposed.lines.length === 3 && proposed.total > 0, `total $${proposed.total}`);
const bearing = proposed.lines.find((l) => l.part_number === "BRG-6204");
check("cheapest vendor and margin applied", bearing?.vendor === "northfield" && bearing?.unit_price === 4.19, `${bearing?.vendor} at $${bearing?.unit_price}`);

let s = await state();
check("nothing is sent before approval", !s.outbox.some((o) => o.case_id === caseId));
check("the open task is waiting on a person", s.tasks.some((t) => t.case_id === caseId && t.kind === "approve-quote" && t.status === "waiting" && t.waiting_on === "human"));

// --- approve, with one edited price ---
await post(`/approvals/${approval.id}`, { decision: "approve", note: "e2e", "price_BRG-6204": "4.50" });
const quoteMail = await until("quote written to the outbox", (st) => st.outbox.find((o) => o.key === `${caseId}_quote_v1`));
check("quote sent after approval", Boolean(quoteMail), quoteMail.subject);

const second = await post(`/approvals/${approval.id}`, { decision: "approve" });
check("a second click on approve is refused", decodeURIComponent(second.headers.get("location") ?? "").includes("already decided"));
s = await state();
check("exactly one quote email exists", s.outbox.filter((o) => o.case_id === caseId).length === 1);
check("case is waiting on the customer", s.tasks.some((t) => t.case_id === caseId && t.kind === "await-po" && t.waiting_on === "customer"));

// --- PO comes back on the thread ---
const po = await (
  await inbound({
    messageId: `<po-${run}@harlow.example>`,
    from: "dana@harlowrobotics.example",
    subject: `Re: ${quoteMail.subject}`,
    inReplyTo: quoteMail.message_id,
    body: "Looks good, please proceed. Purchase order PO-77120 attached.\n\nDana",
  })
).json();
check("PO is matched to the same case", po.matched === true && po.caseId === caseId);

const orders = await until("one vendor order per vendor drafted", (st) => {
  const pending = st.approvals.filter((a) => a.case_id === caseId && a.kind === "vendor_order" && a.status === "pending");
  return pending.length === 3 ? pending : null;
});
check("PO fans out to three vendor workflows", orders.length === 3, orders.map((o) => o.id).join(", "));
s = await state();
check("no vendor order is sent before approval", s.outbox.filter((o) => o.case_id === caseId).length === 1);

for (const order of orders) await post(`/approvals/${order.id}`, { decision: "approve" });
const tracked = await until("every order sent and tracked", (st) => {
  const mine = st.orders.filter((o) => o.case_id === caseId && o.status === "sent" && o.shipment === "ordered");
  return mine.length === 3 ? mine : null;
});
s = await state();
check("three vendor orders in the outbox", s.outbox.filter((o) => o.case_id === caseId).length === 4);
check("each sent order has an estimated delivery date", tracked.every((o) => o.eta > Date.now() && o.eta_source === "lead-time"));
check(
  "the case stays open, waiting on the vendors",
  s.cases.find((c) => c.id === caseId)?.status === "ordered" && s.tasks.filter((t) => t.case_id === caseId && t.kind === "delivery" && t.waiting_on === "vendor" && t.status === "waiting").length === 3,
);

// --- the vendors report back on their orders ---
const orderOf = (vendor) => `${caseId}_vendor_${vendor}`;
const vendorMail = (vendor, tag, body, from = `orders@${vendor}.example`) =>
  inbound({ messageId: `<${tag}-${vendor}-${run}@vendor.example>`, from, subject: `Re: Purchase order ${orderOf(vendor)}`, inReplyTo: `<${orderOf(vendor)}@harness.local>`, body });
const orderIs = (name, vendor, test) => until(name, (st) => st.orders.find((o) => o.id === orderOf(vendor) && test(o)));
const soon = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);

const routed = await (await vendorMail("apex", "ship", `Purchase order ${orderOf("apex")} has shipped with UPS.\nTracking number: 1Z999AA10123456784\nExpected delivery: ${soon}.`)).json();
check("a vendor email is matched to the case", routed.matched === true && routed.caseId === caseId);
const shipped = await orderIs("shipment recorded from the vendor email", "apex", (o) => o.shipment === "shipped");
check("carrier and tracking number recorded", shipped.carrier === "UPS" && shipped.tracking_number === "1Z999AA10123456784", `${shipped.carrier} ${shipped.tracking_number}`);
check("the vendor's date replaces the estimate", shipped.eta_source === "vendor" && new Date(shipped.eta).toISOString().slice(0, 10) === soon, soon);

// --- the customer asks where the order is ---
await inbound({ messageId: `<where-${run}@harlow.example>`, from: "dana@harlowrobotics.example", subject: `Re: ${quoteMail.subject}`, inReplyTo: quoteMail.message_id, body: "Hi,\n\nWhere is our order and when will it arrive?\n\nDana" });
const asked = await until("a delivery question after the PO reaches a person", (st) => st.tasks.find((t) => t.case_id === caseId && t.kind === "review-reply" && t.status === "waiting"));
check("the agent looked up the delivery times for the person", asked.detail.includes("1Z999AA10123456784") && asked.detail.includes(soon) && asked.detail.includes("kestrel"));
await post(`/tasks/${asked.id}/resolve`, {});

await vendorMail("apex", "back", `We confirm purchase order ${orderOf("apex")}.`);
await vendorMail("apex", "land", `Purchase order ${orderOf("apex")} was delivered today and signed for.`);
const landed = await orderIs("delivery recorded", "apex", (o) => o.shipment === "delivered");
check("a late 'confirmed' email does not move a shipped order backwards", Boolean(landed.delivered_at) && landed.tracking_number === "1Z999AA10123456784");

await vendorMail("kestrel", "fake", `Purchase order ${orderOf("kestrel")} was delivered today.`, "someone@elsewhere.example");
const stranger = await until("email from another address handed to a person", (st) => st.tasks.find((t) => t.case_id === caseId && t.kind === "review-vendor-reply" && t.status === "waiting"));
s = await state();
check("an email from the wrong address changes nothing", s.orders.find((o) => o.id === orderOf("kestrel"))?.shipment === "ordered");
await post(`/tasks/${stranger.id}/resolve`, {});
check("a delivery cannot be closed with Mark handled", decodeURIComponent((await post(`/tasks/${orderOf("kestrel")}_delivery/resolve`, {})).headers.get("location") ?? "").includes("Mark received"));
s = await state();
check("the case is still open with one order delivered", s.cases.find((c) => c.id === caseId)?.status === "ordered");

// --- a person marks the other two received ---
await post(`/orders/${orderOf("kestrel")}/received`, {});
await post(`/orders/${orderOf("northfield")}/received`, {});
const closed = await until("case closed after every delivery", (st) => st.cases.find((c) => c.id === caseId && c.status === "closed"));
check("parent closes once every shipment is delivered", Boolean(closed));
s = await state();
check("all three orders delivered", s.orders.filter((o) => o.case_id === caseId && o.shipment === "delivered").length === 3);
check("no open tasks left on the closed case", !s.tasks.some((t) => t.case_id === caseId && ["running", "waiting", "stale"].includes(t.status)));

// --- an email the agent should not act on ---
const odd = await (
  await inbound({ messageId: `<odd-${run}@elsewhere.example>`, from: "sam@elsewhere.example", subject: `Complaint ${run}`, body: "Our last delivery arrived damaged. Who do I talk to?" })
).json();
const flagged = await until("non-RFQ email handed to a person", (st) => st.cases.find((c) => c.id === odd.caseId && c.status === "needs_human"));
check("an email that is not an RFQ goes to a person", Boolean(flagged));
s = await state();
check("it has an open task waiting on a person", s.tasks.some((t) => t.case_id === odd.caseId && t.waiting_on === "human" && t.status === "waiting"));
check("it sent nothing", !s.outbox.some((o) => o.case_id === odd.caseId));

// --- sweep ---
const swept = await post("/sweep", {});
check("sweep runs", swept.status === 303, decodeURIComponent(swept.headers.get("location") ?? ""));

console.log(failed === 0 ? "\nAll checks passed." : `\n${failed} check(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
