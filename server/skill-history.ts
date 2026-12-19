import { createHash } from "node:crypto";
import { lstatSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import type { LearnedSkillVersion } from "../shared/skill-insights.ts";

export const HISTORY_LIMIT = 10;
let retainVersions = true;
export function disableTeamSkillArchives() {
  retainVersions = false;
}
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const snapshotPath = (botId: string, id: string) => join(DATA_DIR, "skill-state", botId, `history-${id}.json`);
export const historyIds = z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(HISTORY_LIMIT);

interface Revision {
  sha256: string;
  appliedStageId?: string;
  importedAt: string;
  referencesSha256?: string;
}

export function versionId(entry: Revision): string {
  return digest(JSON.stringify([entry.appliedStageId, entry.sha256, entry.referencesSha256, entry.importedAt]));
}

type Archive = LearnedSkillVersion & { source: string };

export function archiveVersion(botId: string, version: Archive, previous: string[] = []) {
  if (!retainVersions) return previous;
  const bytes = JSON.stringify(version);
  const id = digest(bytes);
  writeFileAtomic(snapshotPath(botId, id), bytes, { mode: 0o600 });
  return [id, ...previous].slice(0, HISTORY_LIMIT);
}

export function archivedVersion(botId: string, id: string): Archive | null {
  try {
    const path = snapshotPath(botId, id);
    if (!lstatSync(path).isFile()) return null;
    const bytes = readFileSync(path, "utf8");
    return digest(bytes) === id ? JSON.parse(bytes) as Archive : null;
  } catch {
    return null;
  }
}

export function discardArchives(botId: string, ids: readonly string[]) {
  for (const id of ids) {
    try {
      unlinkSync(snapshotPath(botId, id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("Could not clean up an old skill revision");
    }
  }
}
