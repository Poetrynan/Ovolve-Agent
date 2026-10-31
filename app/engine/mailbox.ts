/**
 * mailbox.ts — persistent mailboxes for sub-agent and system messages.
 *
 * One table, one box per recipient (`mailbox:<session_id>`). A message stays in
 * the box until somebody reads it with `drain` (or `consume` by id); `unread`
 * only peeks. The parent agent reads its box between turns, so a sub-agent's
 * result reaches the conversation as a message instead of being spliced into
 * the tool output.
 */

import { intSeconds, uuidHex } from "./storage.js";

export type JsonDict = Record<string, unknown>;

/** Ordinary message: progress notes, teammate reports. */
export const KIND_INFO = "info";
/** Control message: shutdown requests and approval handshakes. */
export const KIND_CONTROL = "control";

export interface MailboxMessage {
  id: string;
  box_id: string;
  sender: string;
  kind: string;
  payload: JsonDict;
  consumed: number;
  created_at: number;
}

/** The slice of `Storage` this module touches. */
export interface MailboxStorage {
  _db(name: string): {
    execute(sql: string, params?: readonly unknown[]): {
      fetchall(): Record<string, unknown>[];
      fetchone(): Record<string, unknown> | null;
    };
  };
}

export interface SendOpts {
  kind?: string;
  payload?: JsonDict;
  summary?: string | null;
}

export interface TeammateOpts {
  sender?: string;
  content?: string;
  summary?: string | null;
}

function sessions(storage: MailboxStorage) {
  return storage._db("sessions");
}

function decodePayload(raw: unknown): JsonDict {
  if (typeof raw !== "string" || !raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as JsonDict)
      : {};
  } catch {
    return {};
  }
}

function toMessage(row: Record<string, unknown>): MailboxMessage {
  return {
    id: String(row["id"] ?? ""),
    box_id: String(row["box_id"] ?? ""),
    sender: String(row["sender"] ?? ""),
    kind: String(row["kind"] ?? KIND_INFO),
    payload: decodePayload(row["payload"]),
    consumed: Number(row["consumed"] ?? 0),
    created_at: Number(row["created_at"] ?? 0),
  };
}

/**
 * Put one message in a box and return its id.
 *
 * `summary` rides along inside the payload: the table has no column for it and
 * readers treat the payload as the message body anyway.
 */
export function send(
  storage: MailboxStorage,
  box_id: string,
  sender: string,
  opts: SendOpts = {},
): string {
  const id = uuidHex();
  const kind = opts.kind ?? KIND_INFO;
  const payload: JsonDict = { ...(opts.payload ?? {}) };
  if (opts.summary !== undefined && opts.summary !== null && !("summary" in payload)) {
    payload["summary"] = opts.summary;
  }
  const boxId = String(box_id ?? "");
  sessions(storage).execute(
    "INSERT INTO mailbox_messages (id, box_id, sender, kind, payload, consumed, created_at) " +
      "VALUES (?,?,?,?,?,0,?)",
    [id, boxId, String(sender ?? ""), String(kind), JSON.stringify(payload), intSeconds()],
  );
  return id;
}

/** Teammate report: the shape the parent's notification loop emits. */
export function send_teammate(
  storage: MailboxStorage,
  box_id: string,
  opts: TeammateOpts = {},
): string {
  const summary = opts.summary === undefined || opts.summary === null ? "" : String(opts.summary);
  return send(storage, box_id, String(opts.sender ?? "teammate"), {
    kind: KIND_INFO,
    payload: { content: String(opts.content ?? ""), summary },
    summary,
  });
}

function peek(storage: MailboxStorage, box_id: string, limit: number): MailboxMessage[] {
  const rows = sessions(storage)
    .execute(
      "SELECT * FROM mailbox_messages WHERE box_id=? AND consumed=0 " +
        "ORDER BY created_at ASC, rowid ASC LIMIT ?",
      [String(box_id ?? ""), Math.max(1, Math.trunc(limit))],
    )
    .fetchall();
  return rows.map(toMessage);
}

/** Messages still waiting in the box, oldest first. Reading does not consume. */
export function unread(
  storage: MailboxStorage,
  box_id: string,
  opts: { limit?: number } = {},
): MailboxMessage[] {
  return peek(storage, box_id, opts.limit ?? 50);
}

/** Take everything waiting (up to `limit`), marking what comes back consumed. */
export function drain(
  storage: MailboxStorage,
  box_id: string,
  opts: { limit?: number } = {},
): MailboxMessage[] {
  const messages = peek(storage, box_id, opts.limit ?? 50);
  if (messages.length) {
    const placeholders = messages.map(() => "?").join(",");
    sessions(storage).execute(
      `UPDATE mailbox_messages SET consumed=1 WHERE id IN (${placeholders})`,
      messages.map((m) => m.id),
    );
    for (const message of messages) message.consumed = 1;
  }
  return messages;
}

/** Mark one message consumed; false when the id is not in the table. */
export function consume(storage: MailboxStorage, message_id: string): boolean {
  const row = sessions(storage)
    .execute("SELECT id FROM mailbox_messages WHERE id=?", [String(message_id ?? "")])
    .fetchone();
  if (!row) return false;
  sessions(storage).execute("UPDATE mailbox_messages SET consumed=1 WHERE id=?", [
    String(message_id ?? ""),
  ]);
  return true;
}

/** How many messages are waiting, without materialising them. */
export function unread_count(storage: MailboxStorage, box_id: string): number {
  const row = sessions(storage)
    .execute(
      "SELECT COUNT(*) AS n FROM mailbox_messages WHERE box_id=? AND consumed=0",
      [String(box_id ?? "")],
    )
    .fetchone();
  return Number(row?.["n"] ?? 0);
}

/** Well-known box names. Kept here so senders and readers cannot drift apart. */
export function box_id_for_session(session_id: string): string {
  return `mailbox:${String(session_id ?? "")}`;
}
