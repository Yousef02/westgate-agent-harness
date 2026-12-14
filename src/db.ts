// Small helpers over D1. Every query is parameterised with .bind().

export type Actor = "system" | "agent" | "human";
export type TaskStatus = "running" | "waiting" | "stale" | "done" | "failed";
export type WaitingOn = "agent" | "human" | "customer" | "vendor" | null;

export async function logEvent(db: D1Database, caseId: string, actor: Actor, type: string, detail = ""): Promise<void> {
  await db
    .prepare("INSERT INTO events (case_id, at, actor, type, detail) VALUES (?, ?, ?, ?, ?)")
    .bind(caseId, Date.now(), actor, type, detail)
    .run();
}

export interface TaskInput {
  id: string;
  caseId: string;
  kind: string;
  status: TaskStatus;
  waitingOn?: WaitingOn;
  deadline?: number | null;
  detail?: string | null;
}

// Upsert, so a retried workflow step leaves one row per task.
export async function setTask(db: D1Database, t: TaskInput): Promise<void> {
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO tasks (id, case_id, kind, status, waiting_on, deadline, detail, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         status = excluded.status,
         waiting_on = excluded.waiting_on,
         deadline = excluded.deadline,
         detail = COALESCE(excluded.detail, tasks.detail),
         updated_at = excluded.updated_at`,
    )
    .bind(t.id, t.caseId, t.kind, t.status, t.waitingOn ?? null, t.deadline ?? null, t.detail ?? null, now, now)
    .run();
}

export async function setCaseStatus(db: D1Database, caseId: string, status: string): Promise<void> {
  await db.prepare("UPDATE cases SET status = ?, updated_at = ? WHERE id = ?").bind(status, Date.now(), caseId).run();
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Hands a case to a person: one open task, and the case marked so it shows up.
export async function flagForHuman(db: D1Database, caseId: string, taskId: string, kind: string, detail: string): Promise<void> {
  await setTask(db, {
    id: taskId,
    caseId,
    kind,
    status: "waiting",
    waitingOn: "human",
    deadline: Date.now() + 86_400_000,
    detail,
  });
  await setCaseStatus(db, caseId, "needs_human");
  await logEvent(db, caseId, "system", "flagged-for-human", detail);
}
