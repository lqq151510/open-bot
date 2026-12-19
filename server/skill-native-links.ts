import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { isSkillName } from "../shared/skill-md.ts";
import { DATA_DIR } from "./config.ts";
import { readManagedLinks, writeManagedLinks } from "./skill-link-registry.ts";
import { directoryEntryState, entryExistsWithoutFollowing } from "./skill-storage.ts";

function nativeLinkDirectory(root: string, relative: string, create: boolean): string | null {
  const [family, leaf] = relative.split("/");
  if (!family || !leaf) return null;
  const familyDir = join(root, family);
  let familyState = directoryEntryState(familyDir);
  if (familyState === "missing" && create) {
    try {
      mkdirSync(familyDir, { mode: 0o700 });
    } catch {
      return null;
    }
    familyState = directoryEntryState(familyDir);
  }
  if (familyState !== "directory") return null;

  const linkDir = join(familyDir, leaf);
  let linkState = directoryEntryState(linkDir);
  if (linkState === "missing" && create) {
    try {
      mkdirSync(linkDir, { mode: 0o700 });
    } catch {
      return null;
    }
    linkState = directoryEntryState(linkDir);
  }
  return linkState === "directory" ? linkDir : null;
}

function comparablePath(path: string): string {
  const normalized = resolve(path).replace(/^\\\\\?\\/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function nativeLinkPointsToSkill(link: string, target: string): boolean {
  try {
    if (!lstatSync(link).isSymbolicLink()) return false;
    try {
      return comparablePath(realpathSync(link)) === comparablePath(realpathSync(target));
    } catch {
      const rawTarget = readlinkSync(link);
      const resolvedTarget = resolve(dirname(link), rawTarget.replace(/^\\\\\?\\/, ""));
      return comparablePath(resolvedTarget) === comparablePath(target);
    }
  } catch {
    return false;
  }
}

function nativeLinkDirectlyTargetsOwnedSkill(
  link: string,
  root: string,
  name: string,
  revisionWasManaged: boolean,
  targetBaseDirectory = dirname(link),
): boolean {
  try {
    if (!lstatSync(link).isSymbolicLink()) return false;
    const rawTarget = readlinkSync(link);
    const resolvedTarget = resolve(targetBaseDirectory, rawTarget.replace(/^\\\\\?\\/, ""));
    const insideSkills = relative(join(root, "skills"), resolvedTarget).replaceAll("\\", "/");
    return insideSkills === name || (revisionWasManaged && /^\.revisions\/[a-f0-9]{64}$/.test(insideSkills));
  } catch {
    return false;
  }
}

type NativeLinkRemoval = "removed" | "preserved" | "retry";

/** renameSync is the identity boundary: a workspace process can replace the name, not which entry was moved. */
function removeOwnedNativeLink(
  botId: string,
  link: string,
  root: string,
  name: string,
  revisionWasManaged: boolean,
  beforeRemove?: (link: string) => void,
): NativeLinkRemoval {
  const quarantineDir = join(DATA_DIR, "skill-state", botId, "link-removal");
  try {
    mkdirSync(quarantineDir, { recursive: true, mode: 0o700 });
  } catch {
    return "retry";
  }
  const quarantined = join(quarantineDir, randomUUID());
  beforeRemove?.(link);
  try {
    renameSync(link, quarantined);
  } catch {
    return nativeLinkDirectlyTargetsOwnedSkill(link, root, name, revisionWasManaged)
      ? "retry"
      : "preserved";
  }

  if (nativeLinkDirectlyTargetsOwnedSkill(
    quarantined,
    root,
    name,
    revisionWasManaged,
    dirname(link),
  )) {
    try {
      unlinkSync(quarantined);
      return "removed";
    } catch {
      try {
        if (!entryExistsWithoutFollowing(link)) renameSync(quarantined, link);
      } catch {}
      return "retry";
    }
  }

  try {
    if (!entryExistsWithoutFollowing(link)) renameSync(quarantined, link);
  } catch {}
  return "preserved";
}

const NATIVE_SKILL_DIRS = [".claude/skills", ".agents/skills", ".grok/skills"];

/** Compares link text, never real paths: an unsafe skills/ root is not followed, and a user-replaced link stays. */
function removeNativeLinksForUnsafeSkillsRoot(
  botId: string,
  root: string,
  linkRoot: string,
  threadId: string | undefined,
  previouslyManaged: string[],
  beforeRemove?: (link: string) => void,
): void {
  const retry = new Set<string>();
  for (const dir of NATIVE_SKILL_DIRS) {
    const linkDir = nativeLinkDirectory(linkRoot, dir, false);
    if (!linkDir) {
      for (const name of previouslyManaged) retry.add(name);
      continue;
    }
    let existing: string[];
    try {
      existing = readdirSync(linkDir).filter(isSkillName);
    } catch {
      for (const name of previouslyManaged) retry.add(name);
      continue;
    }
    for (const name of new Set([...existing, ...previouslyManaged])) {
      const link = join(linkDir, name);
      if (!nativeLinkDirectlyTargetsOwnedSkill(link, root, name, previouslyManaged.includes(name))) continue;
      const result = removeOwnedNativeLink(
        botId,
        link,
        root,
        name,
        previouslyManaged.includes(name),
        beforeRemove,
      );
      if (result === "retry") retry.add(name);
    }
  }
  try {
    writeManagedLinks(botId, [...retry], threadId);
  } catch {
  }
}

export function syncNativeLinks(botId: string, root: string,
  options: { beforeRemove?: (link: string) => void; task?: { threadId: string; folder: string } },
  targets: () => Map<string, string>) {
  const linkRoot = options.task?.folder ?? root, threadId = options.task?.threadId;
  const previouslyManaged = readManagedLinks(botId, threadId);
  // The bot can replace its skills root: never follow it, but still revoke existing app links.
  if (directoryEntryState(join(root, "skills")) === "unsafe") {
    removeNativeLinksForUnsafeSkillsRoot(botId, root, linkRoot, threadId, previouslyManaged, options.beforeRemove);
    return;
  }
  const desired = targets();
  const managed = new Set<string>();
  for (const dir of NATIVE_SKILL_DIRS) {
    const linkDir = nativeLinkDirectory(linkRoot, dir, desired.size > 0);
    if (!linkDir) continue;
    let existing: string[] = [];
    try {
      existing = readdirSync(linkDir).filter(isSkillName);
    } catch {
    }
    for (const name of new Set([...existing, ...previouslyManaged])) {
      const link = join(linkDir, name);
      const target = desired.get(name);
      if (target && nativeLinkPointsToSkill(link, target)) {
        managed.add(name);
      } else if (nativeLinkDirectlyTargetsOwnedSkill(link, root, name, previouslyManaged.includes(name))) {
        const result = removeOwnedNativeLink(
          botId,
          link,
          root,
          name,
          previouslyManaged.includes(name),
          options.beforeRemove,
        );
        if (result === "retry") managed.add(name);
      }
    }
    if (!desired.size) continue;
    for (const [name, target] of desired) {
      const link = join(linkDir, name);
      if (nativeLinkPointsToSkill(link, target)) {
        managed.add(name);
        continue;
      }
      try {
        symlinkSync(
          target,
          link,
          process.platform === "win32" ? "junction" : "dir",
        );
        managed.add(name);
      } catch {
      }
    }
  }
  try {
    writeManagedLinks(botId, [...managed], threadId);
  } catch {
  }
}
