// A send shows at once as an optimistic user message; the server's copy, which carries the same sendId, replaces it.
import { listenLiveFrames } from "@/lib/live-events";
import { ApiError } from "./api";
import type { Action, Message } from "./store";

export const optimisticMessageId = (sendId: string): string => `optimistic-${sendId}`;

export function messageSendBody(action: Extract<Action, { type: "send" | "sendGroup" }>, threadId: string | undefined, sendId: string): string {
  const direct = action.type === "send" ? action : undefined;
  return JSON.stringify({
    text: action.text, replyToId: action.replyToId, threadId, sendId,
    mode: action.type === "sendGroup" ? action.mode ?? "chat" : action.mode === "goal" ? "goal" : undefined,
    dataContext: direct?.dataContext || undefined,
    pointed: direct?.pointed?.length ? direct.pointed : undefined,
    followUp: direct?.followUp || undefined,
    mentions: action.mentions?.length ? action.mentions : undefined,
    effort: action.effort || undefined,
  });
}

export function optimisticUserMessage(
  text: string,
  sendId: string,
  replyToId?: string,
  parentId?: string | null,
  channelMode?: "chat" | "goal",
): Message {
  return {
    id: optimisticMessageId(sendId),
    role: "user",
    kind: "text",
    text,
    at: Date.now(),
    parentId: parentId ?? null,
    replyToId,
    sendId,
    channelMode,
  };
}

/** Whether the server's copy of a send is in these messages. */
export function sendArrived(messages: readonly Message[] | undefined, sendId: string): boolean {
  return Boolean(messages?.some((message) => message.sendId === sendId && message.id !== optimisticMessageId(sendId)));
}

export const LOST_SEND_RETRY_MS = [1_000, 3_000] as const;

/** Every retry must reuse the request's thread and sendId, which the server delivers only once. */
export async function sendReconciled<T>(
  post: () => Promise<T>,
  { threadId, sendId, arrived }: { threadId?: string; sendId: string; arrived: () => boolean },
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<{ body: T } | { arrived: true }> {
  let received = false;
  const stopListening = threadId ? listenLiveFrames({
    onFrame(frame) {
      if (frame.kind === "message" && frame.threadId === threadId &&
          frame.message?.role === "user" && frame.message.sendId === sendId) received = true;
    },
  }) : undefined;
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        return { body: await post() };
      } catch (error) {
        const retryable = error instanceof ApiError
          ? error.status >= 502 && error.status <= 504
          : (error as { name?: unknown } | null)?.name !== "AbortError";
        if (!threadId || !retryable) throw error;
        if (received || arrived()) return { arrived: true };
        const delay = LOST_SEND_RETRY_MS[attempt];
        if (delay === undefined) throw error;
        await wait(delay);
        if (received || arrived()) return { arrived: true };
      }
    }
  } finally {
    stopListening?.();
  }
}
