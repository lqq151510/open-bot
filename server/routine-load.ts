// Routines and runs as routines.json holds them, read back into the shapes RoutineManager works with: anything a hand
// edit or an older version left out of range is dropped, never trusted.
import { z } from "zod";

import type { RoutineRequestOperation } from "../shared/routine-request.ts";
import { ROUTINE_CHECKS, type RoutineCheck } from "../shared/routines.ts";
import { isEffortLevel, type ModelSelection } from "../shared/wire.ts";
import { isModelVariant } from "./contracts.ts";
import { ROUTINE_PARTS, type PartPair, type RoutinePart } from "./package-parts.ts";
import { cloneAttachments, loadAttachments, loadTimeoutMinutes } from "./routine-attachments.ts";
import { isRoutineHoldCause } from "./routine-holds.ts";
import { MAX_DATE_MS } from "./routine-intervals.ts";
import { cloneSchedule, loadSchedule } from "./routine-schedules.ts";
import { loadPageWatch, PAGE_WATCH_INTERVAL } from "./routine-page-watch.ts";
import { routineTeamBinding } from "./routine-team-binding.ts";
import type { Routine, RoutineGoalStatus, RoutinePackageStamp, RoutineRequestReceipt, RoutineRun, RoutineTarget } from "./routines.ts";

const persistedSourceThreadId = z.string().trim().min(1).optional().catch(undefined);
const persistedApprovalCreator = z.string().regex(/^p_[\w-]{22}$/).optional().catch(undefined);
const persistedCheckKey = z.union([z.string().regex(/^[\w-]{1,128}$/), z.templateLiteral(["page-watch:", z.uuid()])]).optional().catch(undefined);

export function cloneRoutine(routine: Routine): Routine {
  return { ...routine, schedule: cloneSchedule(routine.schedule), attachments: cloneAttachments(routine.attachments), ...(routine.pageWatch ? { pageWatch: structuredClone(routine.pageWatch) } : {}), ...(routine.checkTeamBinding ? { checkTeamBinding: structuredClone(routine.checkTeamBinding) } : {}) };
}

const HASH = /^[a-f0-9]{64}$/;
export function loadInstalledPackage(value: unknown): RoutinePackageStamp | undefined {
  if (!value || typeof value !== "object") return undefined;
  const stamp = value as Partial<RoutinePackageStamp>;
  if (typeof stamp.installId !== "string" || !/^[a-f0-9]{32}$/.test(stamp.installId) || typeof stamp.key !== "string" || !stamp.key || stamp.key.length > 80) return undefined;
  const parts = stamp.parts as Record<string, Partial<PartPair>> | undefined;
  if (!parts || typeof parts !== "object" || !ROUTINE_PARTS.every((part) => HASH.test(String(parts[part]?.r)) && HASH.test(String(parts[part]?.w)))) return undefined;
  return {
    installId: stamp.installId,
    key: stamp.key,
    parts: Object.fromEntries(ROUTINE_PARTS.map((part) => [part, { r: parts[part]!.r!, w: parts[part]!.w! }])) as Record<RoutinePart, PartPair>,
  };
}

function loadTarget(value: unknown): RoutineTarget {
  return value === "room-goal" ? "room-goal" : "bot";
}

const ROUTINE_GOAL_STATUSES = new Set<RoutineGoalStatus>([
  "completed",
  "needs-input",
  "blocked",
  "limit-reached",
  "paused",
  "stopped",
  "failed",
]);

function loadGoalStatus(value: unknown, target: RoutineTarget): RoutineGoalStatus | undefined {
  return target === "room-goal" && typeof value === "string" && ROUTINE_GOAL_STATUSES.has(value as RoutineGoalStatus)
    ? value as RoutineGoalStatus
    : undefined;
}

function loadGroupId(value: unknown, target: RoutineTarget): string | undefined {
  if (target !== "room-goal" || typeof value !== "string") return undefined;
  return value.trim() || undefined;
}

/** Known checks, each once, in their own order; undefined when none. */
export function loadChecks(value: unknown): RoutineCheck[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const checks = ROUTINE_CHECKS.filter((check) => value.includes(check));
  return checks.length ? checks : undefined;
}

/** A routine's checks, access and delivery as it may hold them; a field out of range is left out. */
export function withCheckFields<T extends Pick<Routine, "target" | "checks" | "access" | "deliver">>(routine: T): T {
  const clean = { ...routine, checks: routine.target === "bot" ? loadChecks(routine.checks) : undefined,
    access: routine.access === "read-and-draft" ? "read-and-draft" as const : undefined,
    deliver: routine.target === "bot" && routine.deliver === "brief" ? "brief" as const : undefined };
  return withoutUndefined(clean, ["checks", "access", "deliver"]);
}

const instant = (value: unknown): number | undefined =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_DATE_MS ? value as number : undefined;

function withoutUndefined<T extends object>(record: T, keys: ReadonlyArray<keyof T>): T {
  for (const key of keys) if (record[key] === undefined) delete record[key];
  return record;
}

/** Null when its schedule cannot load: the caller keeps it on disk, unscheduled. */
export function loadModelSelection(value: unknown): ModelSelection | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { instanceId, model, effort, variant } = value as Record<keyof ModelSelection, unknown>;
  if (typeof instanceId !== "string" || !instanceId.trim() || typeof model !== "string" || !model.trim()) return undefined;
  if (effort !== undefined && (!isEffortLevel(effort) || variant !== undefined)) return undefined;
  if (variant !== undefined && !isModelVariant(variant)) return undefined;
  return { instanceId: instanceId.trim(), model: model.trim(), ...(effort === undefined ? {} : { effort }), ...(variant === undefined ? {} : { variant }) };
}

export function loadRoutine(routine: Routine, now: number): Routine | null {
  const schedule = loadSchedule(routine.schedule, now);
  if (!schedule) return null;
  const target = loadTarget(routine.target);
  const sourceThreadId = persistedSourceThreadId.parse(routine.sourceThreadId);
  const pageWatch = target === "bot" && sourceThreadId && schedule.type === "interval" && schedule.everyMinutes >= PAGE_WATCH_INTERVAL
    ? loadPageWatch(routine.pageWatch) : undefined;
  if (routine.pageWatch !== undefined && !pageWatch) return null;
  const binding = routineTeamBinding.safeParse(routine.checkTeamBinding);
  if (routine.checkTeamBinding !== undefined && !binding.success) return null;
  const loaded: Routine = {
    ...routine,
    ...(binding.success ? { checkTeamBinding: binding.data } : {}),
    schedule,
    pageWatch,
    target,
    groupId: loadGroupId(routine.groupId, target),
    runOn: routine.runOn ?? "maus",
    timeoutMinutes: loadTimeoutMinutes(routine.timeoutMinutes),
    attachments: loadAttachments(routine.attachments),
    sourceThreadId,
    resultsThreadId: persistedSourceThreadId.parse(routine.resultsThreadId),
    overlap: routine.overlap === "queue" ? "queue" : undefined,
    runOnStartup: routine.runOnStartup === true ? true : undefined,
    modelSelection: routine.target === "room-goal" ? undefined : loadModelSelection(routine.modelSelection),
    skippedRuns: Number.isSafeInteger(routine.skippedRuns) && routine.skippedRuns! > 0 ? routine.skippedRuns : undefined,
    lastSkippedAt: Number.isSafeInteger(routine.lastSkippedAt) && routine.lastSkippedAt! >= 0 && routine.lastSkippedAt! <= MAX_DATE_MS ? routine.lastSkippedAt : undefined,
    installedPackage: loadInstalledPackage(routine.installedPackage),
    approvalCreator: persistedApprovalCreator.parse(routine.approvalCreator),
    checkedAt: instant(routine.checkedAt),
    unreadSince: instant(routine.unreadSince),
    checkPausedAt: instant(routine.checkPausedAt),
    checkTrouble: typeof routine.checkTrouble === "string" && routine.checkTrouble ? routine.checkTrouble.slice(0, 300) : undefined,
    checkTroubleCode: typeof routine.checkTrouble === "string" && routine.checkTrouble && typeof routine.checkTroubleCode === "string" ? routine.checkTroubleCode.slice(0, 80) : undefined,
    wakeAt: instant(routine.wakeAt),
    heldFor: isRoutineHoldCause(routine.heldFor) ? routine.heldFor : undefined,
  };
  delete loaded.failureStreak;
  return withCheckFields(withoutUndefined(loaded, ["timeoutMinutes", "runOnStartup", "modelSelection", "installedPackage", "approvalCreator", "checkedAt", "unreadSince", "checkPausedAt", "checkTrouble", "checkTroubleCode", "wakeAt", "heldFor", "pageWatch"]));
}

export function cloneRun(run: RoutineRun): RoutineRun {
  return { ...run, attachments: cloneAttachments(run.attachments), denials: run.denials ? [...run.denials] : undefined };
}

export function publicRoutineRun(run: RoutineRun): RoutineRun {
  const { approvalCreator: _approvalCreator, ...visible } = cloneRun(run);
  return visible;
}

export function loadRun(run: RoutineRun): RoutineRun {
  const target = loadTarget(run.target);
  const loaded: RoutineRun = {
    ...run,
    target,
    goalStatus: loadGoalStatus(run.goalStatus, target),
    groupId: loadGroupId(run.groupId, target),
    runOn: run.runOn ?? "maus",
    timeoutMinutes: loadTimeoutMinutes(run.timeoutMinutes),
    attachments: loadAttachments(run.attachments),
    sourceThreadId: persistedSourceThreadId.parse(run.sourceThreadId),
    resultsThreadId: persistedSourceThreadId.parse(run.resultsThreadId),
    access: run.access === "read-and-draft" ? "read-and-draft" : undefined,
    deliver: run.deliver === "brief" ? "brief" : undefined,
    approvalCreator: persistedApprovalCreator.parse(run.approvalCreator),
    checkKey: persistedCheckKey.parse(run.checkKey),
  };
  return withoutUndefined(loaded, ["timeoutMinutes", "access", "deliver", "approvalCreator", "checkKey"]);
}

const REQUEST_ACTIONS = new Set<RoutineRequestOperation["action"]>(["create", "update", "pause", "resume", "run_now", "delete"]);

/** The applied routine-request receipts routines.json holds, each whole: one with a field out of shape is dropped. */
export function loadRequestReceipts(value: unknown): RoutineRequestReceipt[] {
  if (!Array.isArray(value)) return [];
  return value.filter((receipt): receipt is RoutineRequestReceipt =>
    typeof receipt?.requestId === "string" &&
    typeof receipt?.messageId === "string" &&
    typeof receipt?.botId === "string" &&
    typeof receipt?.threadId === "string" &&
    REQUEST_ACTIONS.has(receipt?.action) &&
    receipt?.fingerprintVersion === 1 &&
    typeof receipt?.fingerprint === "string" && /^[a-f0-9]{64}$/.test(receipt.fingerprint) &&
    typeof receipt?.resultId === "string" &&
    Number.isFinite(receipt?.appliedAt));
}
