import { useCallback, useSyncExternalStore } from "react";
import { api, ApiError } from "@/state/api";

export const DRAFT_REQUEST_TIMEOUT_MS = 20_000;

type Review = { required?: boolean; busy?: boolean; failed?: "load" | "save" };
type Entry = { state: Review; listeners: Set<() => void> };
const empty: Review = {};
const entries = new Map<string, Entry>();
const denied = (error: unknown) => error instanceof ApiError && [401, 403, 404].includes(error.status);

function publish(entry: Entry, state: Review) {
  entry.state = state;
  for (const listener of entry.listeners) listener();
}

async function request(path: string, required?: boolean) {
  const entry = entries.get(path);
  if (!entry || entry.state.busy) return;
  const previous = required === undefined ? undefined : entry.state.required;
  publish(entry, { required: previous, busy: true });
  try {
    const saved = await api<{ draftsRequired: boolean }>(path, {
      timeoutMs: DRAFT_REQUEST_TIMEOUT_MS,
      ...(required !== undefined && { method: "PUT", body: JSON.stringify({ draftsRequired: required }) }),
    });
    if (entries.get(path) === entry) publish(entry, typeof saved.draftsRequired === "boolean" ? { required: saved.draftsRequired } : {});
  } catch (error) {
    if (entries.get(path) === entry) publish(entry, denied(error) ? {} : { required: previous, failed: required === undefined ? "load" : "save" });
  }
}

export function useOutgoingDraftReview(botId: string, threadId?: string) {
  const path = threadId ? `/api/bots/${encodeURIComponent(botId)}/draft-review?${new URLSearchParams({ threadId })}` : "";
  const subscribe = useCallback((notify: () => void) => {
    if (!path) return () => {};
    let entry = entries.get(path);
    if (!entry) {
      entry = { state: empty, listeners: new Set() };
      entries.set(path, entry);
      void request(path);
    }
    entry.listeners.add(notify);
    return () => {
      entry.listeners.delete(notify);
      if (!entry.listeners.size) entries.delete(path);
    };
  }, [path]);
  const review = useSyncExternalStore(subscribe, () => entries.get(path)?.state ?? empty, () => empty);
  return { ...review, reload: () => request(path), setRequired: (value: boolean) => request(path, value) };
}
