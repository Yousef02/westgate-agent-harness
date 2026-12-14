import type { WorkflowStep } from "cloudflare:workers";
import { logEvent } from "../db";

// A wait that expires instead of failing. waitForEvent throws when its timeout
// passes; here that marks the task stale so a person is asked, then waits
// again. After the last round it returns null and the caller hands the case to
// a person.
export async function waitWithStale<T>(
  step: WorkflowStep,
  db: D1Database,
  opts: { name: string; type: string; timeout: string; caseId: string; taskId: string; rounds?: number },
): Promise<T | null> {
  const rounds = opts.rounds ?? 3;
  for (let round = 1; round <= rounds; round++) {
    try {
      const event = await step.waitForEvent(`${opts.name}-wait-${round}`, {
        type: opts.type,
        timeout: opts.timeout as `${number} ${"second" | "minute" | "hour" | "day"}s`,
      });
      return event.payload as T;
    } catch {
      await step.do(`${opts.name}-stale-${round}`, async () => {
        await db
          .prepare("UPDATE tasks SET status = 'stale', updated_at = ? WHERE id = ? AND status IN ('waiting', 'stale')")
          .bind(Date.now(), opts.taskId)
          .run();
        await logEvent(db, opts.caseId, "system", "wait-expired", `${opts.taskId} passed its deadline (round ${round} of ${rounds}).`);
      });
    }
  }
  return null;
}
