import { createHash } from "node:crypto";
import type { Db } from "./db.js";

// Reserve before filling and record intent before the RPC. A process that
// loses the reply cannot know whether a remote write committed.
export function reserveDraft(db: Db, taskId: string, origin: string, text: string): boolean {
  const fingerprint = createHash("sha256").update(JSON.stringify([origin, text.replace(/\r\n?/g, "\n").trim()])).digest("hex");
  const now = Date.now();
  const result = db.run(
    `INSERT INTO browser_writes (fingerprint,task_id,state,updated_ms) VALUES (?,?,'pending',?)
     ON CONFLICT(fingerprint) DO UPDATE SET task_id=excluded.task_id, state='pending', updated_ms=excluded.updated_ms
     WHERE browser_writes.state='verified' AND browser_writes.updated_ms < ?`,
    fingerprint, taskId, now, now - 86_400_000,
  );
  return result.changes === 1;
}

export function markWrite(db: Db, taskId: string, state: "sent" | "verified"): void {
  const result = db.run(
    "UPDATE browser_writes SET state=?, updated_ms=? WHERE task_id=? AND state=?",
    state, Date.now(), taskId, state === "sent" ? "pending" : "sent",
  );
  if (result.changes !== 1) throw new Error("draft_state_conflict");
}

export function closeWrite(db: Db, taskId: string): boolean {
  // Only a definitely unsubmitted draft is safe to retry automatically.
  db.run("DELETE FROM browser_writes WHERE task_id=? AND state='pending'", taskId);
  return db.run("UPDATE browser_writes SET state='unknown',updated_ms=? WHERE task_id=? AND state='sent'",
    Date.now(), taskId).changes === 1;
}
