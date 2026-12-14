import { flagForHuman, logEvent } from "./db";
import type { AppEnv } from "./env";
import { dispatch } from "./intake";

export interface SweepResult {
  stale: number;
  orphans: number;
  redispatched: number;
}

// The safety net. It reads the tables, not the workflow engine, and enforces
// the rule: every open case has an open task, and every open task has a
// deadline that has not passed unnoticed.
export async function sweep(env: AppEnv): Promise<SweepResult> {
  const db = env.DB;
  const now = Date.now();

  // 1. Tasks past their deadline become stale, which puts them in front of a person.
  const overdue = await db
    .prepare("SELECT id, case_id, kind FROM tasks WHERE status IN ('running', 'waiting') AND deadline IS NOT NULL AND deadline < ?")
    .bind(now)
    .all<{ id: string; case_id: string; kind: string }>();
  for (const task of overdue.results) {
    await db.prepare("UPDATE tasks SET status = 'stale', updated_at = ? WHERE id = ?").bind(now, task.id).run();
    await logEvent(db, task.case_id, "system", "task-stale", `${task.kind} (${task.id}) passed its deadline.`);
  }

  // 2. An open case with no open task has been dropped. Give it to a person.
  const orphans = await db
    .prepare(
      `SELECT c.id FROM cases c
       WHERE c.status != 'closed' AND c.created_at < ?
         AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.case_id = c.id AND t.status IN ('running', 'waiting', 'stale'))
         AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.case_id = c.id AND t.updated_at > ?)
         AND NOT EXISTS (SELECT 1 FROM inbox i WHERE i.case_id = c.id AND i.status = 'received')`,
    )
    // The grace period covers the moment between one step finishing and the next writing its task.
    // A case whose email was never handed over is not dropped: step 3 restarts it.
    .bind(now - 120_000, now - 120_000)
    .all<{ id: string }>();
  for (const kase of orphans.results) {
    await flagForHuman(db, kase.id, `${kase.id}_orphan`, "orphan", "This case is open but had no open task. The sweep caught it.");
  }

  // 3. Email that was stored but never handed to a workflow.
  const stuck = await db
    .prepare("SELECT message_id FROM inbox WHERE status = 'received' AND received_at < ?")
    .bind(now - 60_000)
    .all<{ message_id: string }>();
  let redispatched = 0;
  for (const mail of stuck.results) {
    try {
      await dispatch(env, mail.message_id);
      redispatched++;
    } catch (error) {
      console.error("sweep: dispatch failed", mail.message_id, error);
    }
  }

  return { stale: overdue.results.length, orphans: orphans.results.length, redispatched };
}
