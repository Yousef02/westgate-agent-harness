# Agent harness

Customers email requests for quotes. The company prices the parts and sends a quote. When the purchase order comes back, it buys from vendors and ships.

This is a small harness that lets an agent do that work without anything going out unchecked or getting lost. An RFQ email goes in, a priced quote comes out, and a person approves it before it is sent. The PO that follows becomes one drafted order per vendor. Each order is approved before it is sent, then tracked until the parts arrive.

**Live demo:** https://agent-harness.abuhashemyousef02.workers.dev

The demo is open, with no sign-in. The data is fake, and outgoing mail is written to an outbox table instead of being sent.

```mermaid
flowchart TB
  subgraph quote [1. Quote]
    direction LR
    A[RFQ email] --> B[Agent reads it] --> C[Code prices it] --> D{Person approves} --> E[Quote sent]
  end
  subgraph order [2. Order]
    direction LR
    F[PO email] --> G[One order per vendor] --> H{Person approves each} --> I[Sent and tracked] --> J[Delivered]
  end
  quote --> order
```

## The five rules it is built on

The design write-up is in [DESIGN.md](DESIGN.md). It starts from five rules, and each one is a small piece of code.

### 1. Code owns the path. The model makes the judgment calls.

The steps from RFQ to delivered parts are known in advance, so they are a fixed workflow that can be read and tested. The model works inside a step. It never decides which step comes next.

In the code: [`src/workflows/case.ts`](src/workflows/case.ts) is one function, read top to bottom.

### 2. The model reads freely and can only propose.

It has four read tools (catalog, vendor prices, case history, delivery times) and three ways to finish: propose a quote, record a PO, or ask a person. Sending an email and placing an order are not tools. An email is untrusted text, so if the model is fooled, the worst result is a bad draft in front of a person.

In the code: the tool list in [`src/agent.ts`](src/agent.ts).

### 3. Code does the arithmetic.

The model turns "the 20 mm sealed bearings" into a part number and a quantity. Code picks the cheapest vendor and applies the margin, so the same request always gets the same price.

In the code: [`src/pricing.ts`](src/pricing.ts), 95 lines.

### 4. A person approves everything that goes out.

That means every quote before it reaches a customer and every order before it reaches a vendor. A person also gets anything the agent is unsure about: an unknown part, an unclear quantity, a margin under the floor, an email that is not an RFQ. While it waits for a person, the workflow sleeps. That uses no compute and can last days.

In the code: the `waitForEvent` calls in [`src/workflows/case.ts`](src/workflows/case.ts) and [`src/workflows/vendor.ts`](src/workflows/vendor.ts). The outbox is only written after them.

### 5. Nothing gets dropped.

One rule holds at all times: every open case has an open task, and every open task is waiting on the agent, a person or an outside party, with a deadline. Four things keep it true.

| Mechanism | What it does |
| --- | --- |
| Persist first | An email is stored before anything acts on it, so a crash never loses it |
| Idempotent steps | Intake is keyed by Message-ID, the workflow by case id, each outgoing email by its own key. A retry cannot send anything twice |
| Waits expire | When a deadline passes, the task is marked stale and a person is asked. The case does not fail and does not wait forever |
| Sweep | Every 5 minutes a job reads the tables and flags any task past its deadline, any open case with no open task, and any email that was stored but never started |


In the code: the `tasks` table and [`src/sweep.ts`](src/sweep.ts).

## How small it is

- **Three Cloudflare pieces:** a Worker for the page and intake, D1 (SQLite) for the tables, and Workflows for the durable steps. A cron trigger runs the sweep. There are no servers, queues or containers.
- **About 2,100 lines of TypeScript** for the harness, plus one file of about 1,100 lines for the page.
- **Two runtime dependencies:** the Anthropic SDK and an email parser.
- **Nothing to configure.** It runs with no secrets. Add an Anthropic API key and the agent step calls Claude. Without one it uses a rule-based stand-in that only reads exact part numbers.

| Path | What it does |
| --- | --- |
| `src/workflows/case.ts` | One durable workflow per case, from RFQ to closed |
| `src/workflows/vendor.ts` | One child workflow per vendor order, from draft to delivery |
| `src/agent.ts` | The agent step: Claude with its tools, the reader for vendor emails, and the rule-based stand-in |
| `src/pricing.ts` | Pricing and email text |
| `src/intake.ts` | Store the email, match it to a case, hand it to a workflow |
| `src/shipping.ts` | Shipment tracking: the estimate, vendor updates, late deliveries |
| `src/sweep.ts` | The safety net |
| `src/index.ts` | Routes, the email handler and the cron handler |
| `src/ui.ts`, `src/auth.ts` | The page and optional sign-in |
| `migrations/` | Ten tables and the fake catalog |
| `scripts/e2e.mjs` | End-to-end test against a running Worker |

## Try it

Open the [live demo](https://agent-harness.abuhashemyousef02.workers.dev). The page is an inbox: conversations on the left, the open one on the right.

1. Click **Test email**, then **Send a sample RFQ**. A draft quote appears under the customer's email.
2. Change a unit price if you like, then **Approve and send**. Nothing was written to the outbox before this.
3. Click **Simulate their PO**. The reply is matched to the same conversation, and one draft order per vendor appears. Approve each.
4. **Shipments** appears with a tracker per order. **Simulate their next email** has the vendor confirm, then ship with a tracking number, then deliver. **Simulate the customer asking where it is** comes back as a hand-over with each order's status and date attached.
5. When every order is delivered, the case closes.

**In flight**, at the top, lists every case with who it is waiting on and its deadline.

To see a failure path, send **A complaint, not an RFQ** from the Test email menu. It goes to a person and nothing is sent.

## Run it locally

```bash
npm install
npm run db:local
npm run dev -- --port 8791
```

Open http://localhost:8791. To use Claude for the agent step, put `ANTHROPIC_API_KEY=...` in a `.dev.vars` file (see `.dev.vars.example`).

With the dev server up, run the end-to-end test:

```bash
npm run e2e
```

## Deploy

```bash
npx wrangler login
npx wrangler d1 create agent-harness     # copy the database_id into wrangler.jsonc
npm run db:remote
npm run deploy
```

That is all a demo needs. Optional secrets:

```bash
npx wrangler secret put ANTHROPIC_API_KEY   # the agent step calls Claude
npx wrangler secret put ADMIN_TOKEN         # turns sign-in on
npx wrangler secret put INBOUND_TOKEN       # needed for POST /inbound once ADMIN_TOKEN is set
```

If you set `ANTHROPIC_API_KEY`, set `ADMIN_TOKEN` too. Otherwise anyone with the address can send test emails that spend your API credit.

To take real email, add an Email Routing rule in the Cloudflare dashboard that sends an address to this Worker. That needs a domain on Cloudflare. The demo does not.

## Where the prototype stops short of the design

- **No queue and no object store.** Intake writes the email to D1 and starts the workflow directly. The sweep restarts anything that was stored but not started. Production would put a queue between intake and the workflows and keep raw email in R2.
- **Outgoing mail is an outbox table.** Production would send from the outbox with the row's key as the idempotency key.
- **Sign-in is optional and basic.** With no `ADMIN_TOKEN` the app is open to anyone with the address. With it, one shared token protects the page. Production would use SSO and record who approved.
- **The agent reads the email body only.** Attachments, such as a PO sent as a PDF, are not parsed.
- **The agent does not write to customers.** A reply that is not a PO, or a question about delivery, goes to a person with what the agent found attached.
- **Tracking comes from vendor emails only.** Nothing calls a carrier's tracking API. Partial shipments, substitutions and price changes go to a person.
- **A vendor email is trusted by its From address** matching the address the order went to. Production would also check the SPF and DKIM results.

## What was tested

The end-to-end test passes locally and against the deployed Worker, using the rule-based stand-in. It covers the full path from RFQ to delivered parts and a closed case, plus: a duplicate email, a double click on approve, vendor emails moving a shipment forward and never backward, a vendor email from the wrong address, a customer asking where the order is, an email that is not an RFQ, and cross-site form posts.

Also checked by hand: an approval that times out, a workflow resuming after a server restart, a late delivery being flagged, and a request cut off midway still starting its workflow.

Not tested: the Claude agent step, for customer and vendor emails (no API key was set), a real wait until a delivery date passes (the late state was checked by backdating a row and running the sweep), and real inbound email through Email Routing.
