import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { personKey } from "../person-key.ts";
import { CLOUD_NOBODY_KEY } from "../cloud-sharing.ts";
import type { Routine } from "../routines.ts";
import type { BotRecord, Store, TaskRecord } from "../store.ts";
import { createTeamShareRoutines, type TeamShareRoutinesDeps } from "./team-share-routines.ts";

it("recovers one private notice after a lost acknowledgement without stopping routines made after sharing", () => {
  const folder = mkdtempSync(join(tmpdir(), "openbot-team-share-"));
  const owner = "owner@fixture.test";
  const teammate = "other@fixture.test";
  const person = personKey({ id: "", email: owner });
  const privateAccess = { everyone: "none", people: {} } as const;
  const sharedAccess = { everyone: "chat", people: {} } as const;
  const bot = { id: "bot", name: "Planner", createdBy: owner, createdAt: 1, access: privateAccess } as BotRecord;
  const privateTask = { threadId: "private-chat" } as TaskRecord;
  const sharedTask = { threadId: "team-chat" } as TaskRecord;
  const owned = { id: "owned", botId: bot.id, target: "bot", enabled: true, sourceThreadId: privateTask.threadId } as Routine;
  const room = { ...owned, id: "room", target: "room-goal" as const };
  const imported = { ...owned, id: "unknown" };
  const approvedInChat = { ...owned, id: "private-card" };
  const explicitlyShared = { ...owned, id: "team", sourceThreadId: sharedTask.threadId };
  const routines = [owned, room, imported, explicitlyShared, approvedInChat];
  const receipts = new Map<string, { id: string; text: string | undefined }>();
  const update = vi.fn((id: string, patch: { enabled?: boolean }) => Object.assign(routines.find((item) => item.id === id)!, patch));
  const patchTask = vi.fn<Store["patchTask"]>().mockReturnValue(privateTask);
  const appendMessage = vi.fn<Store["appendMessage"]>().mockImplementation((_thread, message, command) => {
    const key = command!.key;
    const before = receipts.get(key);
    if (before) return before as ReturnType<Store["appendMessage"]>;
    receipts.set(key, { id: "saved-notice", text: message.text });
    throw new Error("connection dropped after writing the notice");
  });
  const deps = {
    file: join(folder, "plan.json"),
    store: { bots: [bot], bot: () => bot, tasks: () => [sharedTask, privateTask],
      taskByThread: (_botId: string, threadId: string) => [sharedTask, privateTask].find((task) => task.threadId === threadId), appendMessage, patchTask },
    routines: () => ({ listRoutines: () => routines, update, approvalCreator: (id: string) => id === "private-card" ? person : undefined }),
    people: () => [{ email: owner }, { email: teammate }],
    writer: (id: string) => id === "unknown" ? undefined : id === "private-card" ? CLOUD_NOBODY_KEY : person,
    privateTo: (id: string) => id === privateTask.threadId ? person : null,
  } satisfies TeamShareRoutinesDeps;
  try {
    const share = createTeamShareRoutines(deps);
    const finish = share.prepare(bot, sharedAccess)!;
    expect(update.mock.calls).toEqual([["owned", { enabled: false }], ["private-card", { enabled: false }]]);
    createTeamShareRoutines(deps).recover();
    expect(appendMessage).not.toHaveBeenCalled();
    bot.access = sharedAccess;
    expect(() => finish(bot)).toThrow("connection dropped");
    routines.push({ ...owned, id: "new-after-share", enabled: true });
    const recovered = createTeamShareRoutines(deps);
    recovered.recover();
    expect(recovered.prepare(bot, sharedAccess)).toBeUndefined();
    expect(receipts.size).toBe(1);
    expect(appendMessage.mock.calls.map(([threadId]) => threadId)).toEqual([privateTask.threadId, privateTask.threadId]);
    expect(update).toHaveBeenCalledTimes(2);
    expect(patchTask).toHaveBeenCalledExactlyOnceWith(bot.id, privateTask.threadId, { unread: true });
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
