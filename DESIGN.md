# Agent harness: design

December 13, 2026 · Yousef AbuHashem

The harness is one durable state machine per case. Code owns the path from RFQ to quote to PO to vendor orders. The model makes the judgment calls inside each step. For this prototype, the very last step is a human approval.

**Nothing is sent without approval, and every step is recorded**

```mermaid
flowchart TB
  subgraph steps [" "]
    direction LR
    A["<b>Email arrives</b><br/>RFQ, PO, reply"] --> B["<b>Store, match</b><br/>Saved first"] --> C["<b>Agent step</b><br/>Model and tools"] --> D["<b>Approval</b><br/>By a person"] --> E["<b>Send</b><br/>Through outbox"]
    E -. "A PO or reply returns to the same case" .-> A
  end
  steps -- "Every step writes here" --> R["<b>Case record</b><br/>Tasks, deadlines, event log"]
```

*One case through the harness · 5 steps, 1 approval. A scheduled sweep reads the case record to catch stale work.*

## How work comes in

Every email is saved before anything acts on it, then matched to a case.

1. **Store.** The raw email goes to object storage and an inbox row is written, keyed by Message-ID.
2. **Match.** Thread headers or the quote number link the email to an open case. Otherwise it opens a new one. If the match is unclear, the new case is flagged for a person.
3. **Queue.** A queue sits between intake and processing. Failed work is retried, and work that keeps failing lands in a dead-letter queue that a person sees.

## State

| Record | Holds | Purpose |
| --- | --- | --- |
| Case | Customer, status, line items, quote versions | One per RFQ. Everything else hangs off it. |
| Task | Kind, status, who it waits on, deadline | One per piece of work. This is what we can track and goes towards the progress of the case |
| Event | What happened, when, by the agent or a person | Log for audits and observability |

Each case runs as one durable workflow. Every step's result is saved, so a crash resumes from the last finished step instead of starting over.

A PO splits into one child workflow per vendor, since each has its own approval and its own wait. The parent writes a task row for each child before starting it, and each child reports back when it finishes.

A sent order is tracked until the parts arrive. Each order starts with a delivery date estimated from the vendor's lead time. Vendor emails then update its status, carrier, tracking number and date, and a late delivery goes to a person. The case closes when every order is delivered.

## Tools

The agent can read freely, but it can only propose a write.

| Tool | What it does |
| --- | --- |
| Look up part | Reads the catalog: part, cost, lead time |
| Get vendor prices | Reads vendor price lists for a part |
| Read case history | Reads earlier emails, quotes and events on the case |
| Get delivery times | Reads each order's status, tracking number and expected delivery date |
| Draft quote | Writes a proposed quote for approval |
| Draft vendor order | Writes a proposed order for approval |
| Ask a person | Opens a task with a question and waits |

Sending an email and placing an order aren't agent tools. Code runs them, and only after an approval.

Pricing is deterministic to the best of our ability. The model extracts line items and judges what is ambiguous and never does the arithmetic.

## Where a person approves

A person approves everything that goes out, and anything the agent is unsure about.

- **Always:** a quote before it goes to a customer, and an order before it goes to a vendor.
- **When unsure:** an unknown part, an ambiguous quantity, a margin below the floor, or an email that matches no case.

An approval page lists what is pending. A person approves, edits or rejects each item. The workflow sleeps until it hears back, which uses no compute and can last days.

## How nothing gets dropped

Every open case has an open task, and every open task is waiting on the agent, a person or an outside party, with a deadline. Four things keep that true.

1. **Save first.** An email is stored before it is acted on, so a crash never loses it.
2. **Safe retries.** Intake is keyed by Message-ID, the workflow by case id, and each outgoing email or order by its own key. A retry can't send anything twice.
3. **Waits expire.** When a deadline passes, the task is marked stale and a person is asked. The case doesn't fail, and it doesn't wait forever.
4. **Sweep.** A scheduled job reads the tasks table and flags any task past its deadline and any open case with no open task.

## Prototype

The prototype covers one path: an RFQ email goes in, a priced quote comes out, and it is sent only after approval. It also handles the PO that follows, with a drafted order per vendor and tracking of each order until it is delivered.

It runs on Cloudflare: an email worker for intake, Workflows for the durable steps, and D1 for the tables. To keep it small, intake starts the workflow directly and raw email is stored in D1. Production would add a queue between them and keep raw email in R2. Data is fake, and outgoing mail is written to an outbox table instead of being sent.

The design doesn't depend on the engine. At production volume, with many long-running cases, I would evaluate Temporal (or similar durable execution services) for its tooling to inspect, replay and version workflows.
