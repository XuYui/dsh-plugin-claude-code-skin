/**
 * Durable usage ledger for dsh-plugin-claude-code-skin.
 *
 * The DSH projection cache is just that — a cache. Deleting a conversation drops
 * its projection file, so a summary computed from the cache alone forgets every
 * session the user ever deleted. This module keeps the history instead:
 *
 *   $DSH_HOME/storages/claude-code-skin/usage-ledger.json
 *
 * `sessions` is the source of truth (one monotonic snapshot per session id, so a
 * session that grows is never counted twice) and `days` is the pre-aggregated
 * per-day view, rebuilt on every write for humans and other tools.
 *
 * Merge rules:
 *   - a session's token/message counters only move forward (max), so a stale or
 *     half-written cache file cannot shrink history;
 *   - a session that disappears from the cache stays in the ledger, marked
 *     `deleted` in the API response;
 *   - sessions that never had a message or a token are not recorded — they are
 *     drafts, not conversations.
 */

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const LEDGER_VERSION = 1;

/** Local calendar day, matching the browser's heatmap key. */
export function dayKeyOf(ms) {
  const date = new Date(Number(ms));
  return `${String(date.getFullYear())}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function emptyLedger() {
  return { version: LEDGER_VERSION, updatedAt: 0, sessions: {} };
}

/**
 * Read the ledger, or return null when there is none yet.
 * @param {string} path - ledger file.
 * @param {{ onCorrupt?: (error: Error) => Promise<void>|void }} [options]
 */
export async function readLedger(path, options = {}) {
  let raw;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    if (options.onCorrupt) await options.onCorrupt(error);
    return null;
  }
  try {
    const parsed = JSON.parse(raw);
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      parsed.version !== LEDGER_VERSION ||
      parsed.sessions === null ||
      typeof parsed.sessions !== "object"
    ) {
      throw new Error("unexpected ledger shape");
    }
    return { version: LEDGER_VERSION, updatedAt: Number(parsed.updatedAt) || 0, sessions: parsed.sessions };
  } catch (error) {
    if (options.onCorrupt) await options.onCorrupt(error);
    return null;
  }
}

/**
 * Fold the latest projection-cache scan into the ledger.
 *
 * @param {{ sessions: Record<string, object> }} ledger - mutable ledger.
 * @param {Array<object>} rows - normalized scan rows: `{id, createdAt, messages,
 *   tokens, cacheReadTokens, model, title}`.
 * @param {number} now - timestamp for bookkeeping.
 * @returns {{ changed: boolean, live: Set<string> }} live = ids still present in
 *   the projection cache during this scan.
 */
export function mergeScan(ledger, rows, now) {
  let changed = false;
  const live = new Set();
  for (const row of rows) {
    if (typeof row.id !== "string" || row.id.length === 0) continue;
    const tokens = Math.max(0, Number(row.tokens ?? 0));
    const messages = Math.max(0, Number(row.messages ?? 0));
    if (tokens === 0 && messages === 0) continue;
    live.add(row.id);

    const prev = ledger.sessions[row.id];
    const createdAt = Number.isFinite(Number(row.createdAt))
      ? Number(row.createdAt)
      : (prev?.createdAt ?? now);
    const next = {
      day: prev?.day ?? dayKeyOf(createdAt),
      createdAt,
      messages: Math.max(prev?.messages ?? 0, messages),
      tokens: Math.max(prev?.tokens ?? 0, tokens),
      cacheRead: Math.max(prev?.cacheRead ?? 0, Math.max(0, Number(row.cacheReadTokens ?? 0))),
      model: typeof row.model === "string" && row.model.length > 0 ? row.model : (prev?.model ?? null),
      title: (typeof row.title === "string" ? row.title : "").slice(0, 160) || (prev?.title ?? ""),
      firstSeenAt: prev?.firstSeenAt ?? now,
      updatedAt: now,
    };

    if (
      prev !== undefined &&
      prev.messages === next.messages &&
      prev.tokens === next.tokens &&
      prev.cacheRead === next.cacheRead &&
      prev.model === next.model &&
      prev.title === next.title
    ) {
      continue;
    }
    ledger.sessions[row.id] = next;
    changed = true;
  }
  return { changed, live };
}

/**
 * Rebuild the per-day aggregate persisted next to the session snapshots.
 * @param {Record<string, object>} sessions - ledger sessions.
 * @returns {Record<string, {sessions:number,messages:number,tokens:number,cacheReadTokens:number,models:Record<string,number>}>}
 */
export function buildDays(sessions) {
  const days = {};
  for (const snapshot of Object.values(sessions)) {
    const key = snapshot.day ?? dayKeyOf(snapshot.createdAt);
    const day = days[key] ?? (days[key] = { sessions: 0, messages: 0, tokens: 0, cacheReadTokens: 0, models: {} });
    day.sessions += 1;
    day.messages += snapshot.messages ?? 0;
    day.tokens += snapshot.tokens ?? 0;
    day.cacheReadTokens += snapshot.cacheRead ?? 0;
    const model = snapshot.model ?? "unknown";
    day.models[model] = (day.models[model] ?? 0) + 1;
  }
  return days;
}

/**
 * Turn the ledger into the row shape the browser already understands.
 * @param {{ sessions: Record<string, object> }} ledger
 * @param {Set<string>} live - ids present in the latest scan.
 */
export function rowsFromLedger(ledger, live) {
  return Object.entries(ledger.sessions)
    .map(([id, snapshot]) => ({
      id,
      createdAt: snapshot.createdAt,
      title: snapshot.title ?? "",
      messages: snapshot.messages ?? 0,
      tokens: snapshot.tokens ?? 0,
      cacheReadTokens: snapshot.cacheRead ?? 0,
      model: snapshot.model ?? null,
      deleted: !live.has(id),
    }))
    .sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Persist the ledger atomically (`tmp` + rename), with the day view rebuilt.
 * @param {string} path - ledger file.
 * @param {{ sessions: Record<string, object> }} ledger
 */
export async function writeLedger(path, ledger) {
  await mkdir(dirname(path), { recursive: true });
  const body = JSON.stringify({
    version: LEDGER_VERSION,
    updatedAt: Date.now(),
    days: buildDays(ledger.sessions),
    sessions: ledger.sessions,
  });
  const tmp = `${path}.${String(process.pid)}.tmp`;
  await writeFile(tmp, body, "utf8");
  await rename(tmp, path);
}
