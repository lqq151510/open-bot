import { memoryBodyRefused } from "../memory-secret.ts";
import { redactSecretsInText } from "../redact.ts";
import { readLibrary, saveReport, saveSuite, suiteInput, trialLocks } from "../skill-trial-store.ts";
import { skillTrial, trialFiles, trialRequest } from "../skill-trial.ts";
import { proposalInputs, proposalRequest, proposeSkill } from "../skill-proposal.ts";
import type { ReviewEngine, ReviewChange } from "../skill-review.ts";
import { skillConflicts } from "../skill-match.ts";
import { versionId } from "../skill-history.ts";
import type { LearningProgress } from "../../shared/skill-insights.ts";
import { z } from "zod";

import type { SkillsLibrarySkillWire } from "../../shared/wire.ts";
import { skillAuthoringEnabled, type AppConfig } from "../config.ts";
import { setImportedSkillEnabled } from "../imported-skills.ts";
import { botSkillTemplateSchema } from "../new-bot-defaults.ts";
import { fetchSkillFromSource } from "../skill-fetch.ts";
import { skillImportSummary } from "../skill-folder.ts";
import { installLibrarySkill, listLibrarySkills, readLibrarySkillFile, readSkillLibraryIndex, setLibrarySkillEveryBot, setLibrarySkillReviewState, skillsLibraryEnabled } from "../skill-library.ts";
import {
  skillHealthContext, learningEvents, privateMatching, setPrivateMatching, listSkills, reviewRevisions, learnedSkillHistory, restoreLearnedSkill, installSkill, listBotSkillsWithOrigin, listStagedSkillWrites, parseSkillMd, removeSkill, scanSkillText, setSkillEnabled,
  type SkillListing, type StagedSkillWrite,
} from "../skills.ts";
import type { BotRecord, Store } from "../store.ts";
import { AUTOMATIC_REVIEW_SOURCE } from "../../shared/learn-request.ts";
import { assessSkill } from "../skill-quality.ts";
import { feedbackForBot, feedbackRequest, saveFeedback } from "../skill-feedback.ts";
import { skillRecommendation, healthIssue, lastCheck, observeUpdate, type SkillAlert } from "../../shared/skill-health.ts";
import { usageForBot } from "../skill-usage.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface BotSkillsRouteDeps {
  store: Store;
  personal?: boolean;
  proposalEngine?: (botId: string) => ReviewEngine | null;
  canPropose?: (botId: string) => boolean;
  reuse?: (bot: BotRecord, files: StagedSkillWrite["files"], sourceName: string) => string | undefined;
  propose?: (bot: BotRecord, threadId: string, change: ReviewChange, merge?: string) => string | undefined;
  privateThread?: (botId: string, threadId: string) => boolean;
  progress?: (botId: string, threadId: string) => LearningProgress;
  busy?: (botId: string) => boolean;
  cfg: AppConfig;
  listBotSkills(bot: BotRecord, threadId?: string): SkillListing[];
  readBotSkillFile(bot: BotRecord, name: string): string | null;
  stagedSkillListing(staged: StagedSkillWrite): Omit<StagedSkillWrite, "files" | "baseSha256" | "baseAppliedStageId">;
}

export function createBotSkillsRoutes(deps: BotSkillsRouteDeps): RouteHandler {
  const generating = trialLocks;
  const { store, cfg, listBotSkills, readBotSkillFile, stagedSkillListing } = deps;
  return async ({ req, res, url, path, method, json, readBody, auth }) => {
    let m: RegExpMatchArray | null = null;
    const personalOwner = deps.personal && auth.scopes.includes("admin") &&
      !(auth.kind === "loopback" && (auth.trust === "service" || auth.companionDevice)) && req.headers["x-openbot-companion"] !== "1";
    const insights = path.match(/^\/api\/bots\/([\w-]+)\/skill-learning\/insights$/);
    if (insights && method === "GET") {
      if (!personalOwner) return json(res, 403, { error: "Owner only" });
      const botId = insights[1]!;
      if (!store.bot(botId)) return json(res, 404, { error: "Unknown bot" });
      return json(res, 200, { events: learningEvents(botId) });
    }
    const progress = path.match(/^\/api\/bots\/([\w-]+)\/skill-learning\/progress$/);
    if (progress && method === "GET") {
      if (!personalOwner) return json(res, 403, { error: "Owner only" });
      const botId = progress[1]!, threadId = url.searchParams.get("threadId");
      if (!threadId || !deps.privateThread?.(botId, threadId) || !deps.progress) return json(res, 404, { error: "Unknown conversation" });
      return json(res, 200, deps.progress(botId, threadId));
    }
    const origin = path.match(/^\/api\/bots\/([\w-]+)\/skills\/([a-z0-9-]+)\/origin$/);
    if (origin && method === "GET") {
      if (!personalOwner) return json(res, 403, { error: "Owner only" });
      const botId = origin[1]!, name = origin[2]!;
      const bot = store.bot(botId);
      const history = bot && learnedSkillHistory(botId, name);
      if (!history) return json(res, 404, { error: "Unknown skill" });
      const versions = [history.current, ...history.previous];
      let version = versions.find(v => v.revision === url.searchParams.get("revision"));
      const visited = new Set<string>();
      while (version?.restoredFrom && !visited.has(version.revision)) {
        visited.add(version.revision);
        const original = version.restoredFrom;
        version = versions.find(v => v.importedAt === original);
      }
      if (!version || version.restoredFrom) return json(res, 404, { error: "Unknown revision" });
      for (const threadId of new Set([bot.threadId, ...store.tasks(botId).map(task => task.threadId)])) {
        if (!deps.privateThread?.(botId, threadId)) continue;
        const message = store.activePath(threadId).findLast(m => {
          const card = m.card?.skillRequest;
          return card && m.card?.answered === "allow" && card.botId === botId && card.threadId === threadId &&
            card.name === name && card.sha256 && versionId({
              sha256: card.sha256, referencesSha256: card.referencesSha256,
              importedAt: version.importedAt, appliedStageId: card.stagedId,
            }) === version.revision;
        });
        if (message) return json(res, 200, { threadId, messageId: message.id });
      }
      return json(res, 404, { error: "Source unavailable" });
    }
    const library = path.match(/^\/api\/bots\/([\w-]+)\/skills\/([a-z0-9-]+)\/trials$/);
    if (library && (method === "GET" || method === "POST")) {
      if (!personalOwner) return json(res, 403, { error: "Owner only" });
      const botId = library[1]!, name = library[2]!;
      const body = method === "POST" ? suiteInput.safeParse(await readBody(req)) : undefined;
      if (body && !body.success) return json(res, 400, { error: "Invalid test suite" });
      if (!store.bot(botId) || !(privateMatching(botId).has(name) || listStagedSkillWrites(botId).some(s => s.name === name))) {
        return json(res, 404, { error: "Skill unavailable" });
      }
      if (body && generating.has(botId)) return json(res, 409, { error: "Tests running" });
      res.setHeader("Cache-Control", "no-store");
      const data = body ? saveSuite(botId, name, body.data) : readLibrary(botId, name);
      return data ? json(res, 200, data) : json(res, 409, { error: "Suite changed" });
    }
    const trial = path.match(/^\/api\/bots\/([\w-]+)\/skills\/([a-z0-9-]+)\/trial$/);
    if (trial && method === "POST") {
      if (!personalOwner) return json(res, 403, { error: "Owner only" });
      const input = trialRequest.safeParse(await readBody(req));
      if (!input.success) return json(res, 400, { error: "Invalid or sensitive test input" });
      const botId = trial[1]!, name = trial[2]!;
      if (!store.bot(botId) || generating.has(botId) || deps.busy?.(botId)) return json(res, 409, { error: "Bot unavailable" });
      const files = trialFiles(botId, name, input.data);
      if (!files) return json(res, 409, { error: "Skill version unavailable" });
      const engine = deps.proposalEngine?.(botId);
      if (!engine) return json(res, 503, { error: "Trial engine unavailable" });
      const controller = new AbortController();
      const unchanged = () => store.bot(botId) && JSON.stringify(files) === JSON.stringify(trialFiles(botId, name, input.data));
      const cancel = () => controller.abort();
      res.once("close", cancel);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(180000)]);
      generating.add(botId);
      try {
        const result = await skillTrial(engine, files, input.data, signal);
        if (!unchanged()) {
          return json(res, 409, { error: "Skill changed" });
        }
        res.setHeader("Cache-Control", "no-store");
        if (input.data.action === "run" && "rows" in result) {
          saveReport(botId, name, input.data.stagedId ?? input.data.revision!, input.data.baseline, input.data.cases, result.rows, false);
        }
        return json(res, 200, result);
      } catch {
        if (controller.signal.aborted) return;
        if (input.data.action === "run" && unchanged()) {
          saveReport(botId, name, input.data.stagedId ?? input.data.revision!, input.data.baseline, input.data.cases, undefined, false);
        }
        return json(res, signal.aborted ? 504 : 502, { error: "Trial failed" });
      } finally {
        res.off("close", cancel);
        generating.delete(botId);
      }
    }
    const proposal = path.match(/^\/api\/bots\/([\w-]+)\/skills\/([a-z0-9-]+)\/proposal$/);
    if (proposal && method === "POST") {
      if (!personalOwner) return json(res, 403, { error: "Owner only" });
      const input = proposalRequest.safeParse(await readBody(req));
      if (!input.success) return json(res, 400, { error: "Invalid proposal" });
      const botId = proposal[1]!, name = proposal[2]!, { threadId, merge } = input.data;
      const bot = store.bot(botId);
      const available = () => deps.privateThread?.(botId, threadId) && deps.canPropose?.(botId) && !deps.busy?.(botId);
      if (!bot || !available() || generating.has(botId)) return json(res, 409, { error: "Review unavailable" });
      const before = proposalInputs(botId, name, input.data);
      if (!before) return json(res, 409, { error: "Review inputs changed or unavailable" });
      const engine = deps.proposalEngine?.(botId);
      if (!engine) return json(res, 503, { error: "Review engine unavailable" });
      generating.add(botId);
      try {
        const change = await proposeSkill(engine, before);
        if (!change) return json(res, 200, { pending: false });
        if (!available() || JSON.stringify(before) !== JSON.stringify(proposalInputs(botId, name, input.data))) {
          return json(res, 409, { error: "Review inputs changed" });
        }
        const requestId = deps.propose?.(bot, threadId, change, merge?.name);
        return requestId ? json(res, 200, { pending: true, requestId }) : json(res, 409, { error: "Cannot stage update" });
      } catch {
        return json(res, 502, { error: "Could not generate a skill proposal" });
      } finally {
        generating.delete(botId);
      }
    }
    const matching = path.match(/^\/api\/bots\/([\w-]+)\/skills\/([a-z0-9-]+)\/matching$/);
    if (matching && method === "POST") {
      if (!personalOwner) return json(res, 403, { error: "Owner only" });
      const input = z.object({ revision: z.string().regex(/^[a-f0-9]{64}$/), matching: z.enum(["auto", "prefer", "manual"]) }).strict().safeParse(await readBody(req));
      if (!input.success) return json(res, 400, { error: "Invalid matching preference" });
      const botId = matching[1]!;
      if (!store.bot(botId) || !setPrivateMatching(botId, matching[2]!, input.data.revision, input.data.matching)) {
        return json(res, 409, { error: "Skill changed" });
      }
      return json(res, 200, { matching: input.data.matching });
    }
    const feedbackRoute = path.match(/^\/api\/bots\/([\w-]+)\/skills\/([a-z0-9-]+)\/feedback$/);
    if (feedbackRoute && method === "POST") {
      if (!personalOwner) return json(res, 403, { error: "Only the personal account owner can rate a skill" });
      const input = feedbackRequest.safeParse(await readBody(req));
      if (!input.success) return json(res, 400, { error: "Invalid or sensitive feedback" });
      const botId = feedbackRoute[1]!, name = feedbackRoute[2]!;
      if (!store.bot(botId) || reviewRevisions(botId).get(name) !== input.data.revision) {
        return json(res, 409, { error: "Skill changed or disabled" });
      }
      saveFeedback(botId, name, input.data.revision, input.data.feedback);
      return json(res, 200, { feedback: input.data.feedback });
    }
    const history = path.match(/^\/api\/bots\/([\w-]+)\/skills\/([a-z0-9-]+)\/history$/);
    if (history && (method === "GET" || method === "POST")) {
      if (!personalOwner) return json(res, 403, { error: "Only the personal account owner can manage skill history" });
      const botId = history[1]!, name = history[2]!;
      const bot = store.bot(botId);
      if (!bot) return json(res, 404, { error: "Unknown bot" });
      if (method === "POST") {
        const revision = z.string().regex(/^[a-f0-9]{64}$/);
        const input = z.object({ expected: revision, target: revision }).strict().safeParse(await readBody(req));
        if (!input.success) return json(res, 400, { error: "Invalid skill revision" });
        if (store.bot(botId) !== bot || deps.busy?.(botId)) return json(res, 409, { error: "Bot changed or busy" });
        const result = restoreLearnedSkill(botId, name, input.data.expected, input.data.target);
        if ("error" in result) return json(res, 409, { error: result.error });
      }
      const versions = learnedSkillHistory(botId, name);
      return versions ? json(res, 200, versions) : json(res, 404, { error: "No reviewed skill history" });
    }
    // Imports land DISABLED: a person enables one after reading SKILL.md and its scan warnings.
    m = path.match(/^\/api\/bots\/([\w-]+)\/skill-template$/);
    if (m && method === "POST") {
      if (!store.bot(m[1])) return json(res, 404, { error: "no such bot" });
      const checked = botSkillTemplateSchema.safeParse(await readBody(req));
      if (!checked.success) return json(res, 400, { error: checked.error.message });
      const input = checked.data;
      const parsed = parseSkillMd(input.text);
      if ("error" in parsed || parsed.name !== input.name) return json(res, 400, { error: "Skill name does not match its contents" });
      const installed = installSkill(m[1], input.source, [{ path: "SKILL.md", content: input.text }]);
      if ("error" in installed) return json(res, 422, { error: installed.error });
      if (input.enabled) {
        const enabled = setSkillEnabled(m[1], input.name, true);
        if ("error" in enabled) return json(res, 422, { error: enabled.error });
      }
      return json(res, 201, { installed });
    }
    const action = method === "POST" && path.match(/^\/api\/bots\/([\w-]+)\/skills\/([a-z0-9-]+)\/recommendation$/);
    m = action || path.match(/^\/api\/bots\/([\w-]+)\/skills$/);
    if (m && (method === "GET" || action)) {
      if (action && !personalOwner) return json(res, 403, { error: "Owner only" });
      const body = action ? z.discriminatedUnion("action", [
        z.object({ action: z.literal("archive"), revision: z.string() }).strict(),
        z.object({ action: z.literal("reuse"), revision: z.string(), target: z.string().min(1) }).strict(),
      ]).safeParse(await readBody(req)) : undefined;
      if (body && !body.success) return json(res, 400, { error: "Invalid skill action" });
      const bot = store.bot(m[1]);
      if (!bot) return json(res, 404, { error: "no such bot" });
      // The thread names a folder on disk: only one of this bot's own threads may pick it.
      const asked = url.searchParams.get("threadId");
      const threadId = asked && store.taskByThread(bot.id, asked) ? asked : bot.threadId;
      const usage = personalOwner ? usageForBot(bot.id) : null;
      const revisions = personalOwner ? reviewRevisions(bot.id) : null;
      const feedback = personalOwner ? feedbackForBot(bot.id) : null;
      const listed = listBotSkills(bot, threadId);
      const preferences = personalOwner ? privateMatching(bot.id) : null;
      const conflicts = personalOwner ? skillConflicts(listSkills(bot.id)) : null;
      const applied = personalOwner ? skillHealthContext(bot.id) : null;
      const staged = listStagedSkillWrites(bot.id);
      const checks = (skill: SkillListing) => {
        const { name } = skill;
        const context = applied?.(name);
        const prior = context?.previous;
        const draft = staged.find(item => item.name === name);
        const observation = skill.enabled && prior && usage
          ? observeUpdate(usage(skill), usage(prior), prior.revision, Boolean(draft)) : undefined;
        try {
          const { reports } = readLibrary(bot.id, name);
          return {
            observation, checkStatus: lastCheck(reports, preferences?.get(name)?.matchRevision, context?.stage),
            ...(draft ? { draftStatus: lastCheck(reports, undefined, draft.id) } : {}),
          };
        } catch {
          return { observation, checkStatus: "incomplete" as const };
        }
      };
      const details = (skill: SkillListing & { origin?: string }) => {
        if (!usage || (skill.origin && skill.origin !== "private")) return skill;
        const text = skill.source === AUTOMATIC_REVIEW_SOURCE ? readBotSkillFile(bot, skill.name) : null;
        const revision = skill.enabled && skill.editable ? revisions?.get(skill.name) : undefined;
        return { ...skill, ...preferences?.get(skill.name), conflicts: conflicts?.(skill), ...(skill.editable ? { historyAvailable: true } : {}),
          ...(revision ? { feedbackRevision: revision, feedback: feedback?.(skill.name, revision) } : {}), usage: usage(skill), ...(text ? { quality: assessSkill(text).quality, ...checks(skill) } : {}) };
      };
      if (action && body?.success) {
        const name = action[2]!;
        const source = listSkills(bot.id).find(s => s.name === name && s.source === AUTOMATIC_REVIEW_SOURCE && s.editable);
        const current = source && details(source);
        if (!current || !("matchRevision" in current) || current.matchRevision !== body.data.revision ||
            bot.hidden || deps.busy?.(bot.id) || generating.has(bot.id) || staged.some(item => item.name === name) ||
            skillRecommendation(current) !== body.data.action) return json(res, 409, { error: "Recommendation changed" });
        if (body.data.action === "archive") {
          const result = setSkillEnabled(bot.id, name, false, true);
          return "error" in result ? json(res, 409, result) : json(res, 200, { archived: true });
        }
        const target = store.bot(body.data.target);
        if (!target || target.hidden || target.id === bot.id || !skillAuthoringEnabled(cfg) ||
            !deps.privateThread?.(target.id, target.threadId) || deps.busy?.(target.id) || generating.has(target.id) ||
            listBotSkills(target, target.threadId).some(s => s.name === name)) return json(res, 409, { error: "Target unavailable" });
        const snapshot = learnedSkillHistory(bot.id, name)?.current;
        if (!snapshot || snapshot.revision !== body.data.revision || snapshot.files.some(file =>
          scanSkillText(file.content).length || memoryBodyRefused(file.content) || redactSecretsInText(file.content) !== file.content))
          return json(res, 409, { error: "Cannot safely copy this skill" });
        const requestId = deps.reuse?.(target, snapshot.files, bot.name);
        return requestId ? json(res, 200, { requestId }) : json(res, 409, { error: "Cannot propose copy" });
      }
      if (url.searchParams.get("health") === "1") {
        if (!personalOwner) return json(res, 403, { error: "Owner only" });
        res.setHeader("Cache-Control", "no-store");
        const alerts: SkillAlert[] = [];
        for (const skill of listed) {
          if (skill.source !== AUTOMATIC_REVIEW_SOURCE || !skill.enabled) continue;
          const current = details(skill);
          if (!("matchRevision" in current) || !current.matchRevision) continue;
          const issue = healthIssue(current);
          if (issue) alerts.push({ name: skill.name, revision: current.matchRevision, issue });
        }
        return json(res, 200, { alerts });
      }
      if (skillsLibraryEnabled(cfg)) {
        const { skills, library } = listBotSkillsWithOrigin(m[1]!, store.bot(m[1])!.assignedSkills);
        const names = new Set(skills.map((skill) => skill.name));
        return json(res, 200, {
          skills: [...skills, ...listed.filter((skill) => !names.has(skill.name))].map(details),
          library,
          assignedSkills: store.bot(m[1])!.assignedSkills,
          staged: staged.map(stagedSkillListing),
        });
      }
      return json(res, 200, {
        skills: listed.map(details),
        staged: staged.map(stagedSkillListing),
      });
    }
    if (m && method === "POST") {
      if (!store.bot(m[1])) return json(res, 404, { error: "no such bot" });
      const parsed = z.object({ source: z.string().min(1).max(2000) }).safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "source must be a GitHub or skills.sh URL, or owner/repo" });
      const fetched = await fetchSkillFromSource(parsed.data.source);
      if ("error" in fetched) return json(res, 422, { error: fetched.error });
      const results = fetched.skills.map((skill) => ({ skill, result: installSkill(m![1]!, skill.source, skill.files, skill.github) }));
      const errors = results.flatMap(({ result }) => ("error" in result ? [result.error] : []));
      const done = results.flatMap(({ skill, result }) => ("error" in result ? [] : [{ skill, installed: result }]));
      if (!done.length) return json(res, 422, { error: errors.join("; ") || "nothing importable found" });
      const imported = done.map(({ skill, installed }) => skillImportSummary(installed.name, skill.files, skill.skipped));
      return json(res, 201, { installed: done.map(({ installed }) => installed), imported, errors });
    }
    m = path.match(/^\/api\/bots\/([\w-]+)\/skills\/([a-z0-9-]+)$/);
    if (m && method === "GET") {
      const bot = store.bot(m[1]);
      const text = bot ? readBotSkillFile(bot, m[2]!) : null;
      if (text === null) return json(res, 404, { error: "no such skill" });
      return json(res, 200, { text });
    }
    if (m && method === "PATCH") {
      const parsed = z.object({ enabled: z.boolean() }).safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "enabled must be true or false" });
      const bot = store.bot(m[1]);
      // A skill from this computer that none of the bot's own or library skills shadows: this bot's switch for it.
      if (bot && listBotSkills(bot).some((skill) => skill.name === m![2] && (skill as { origin?: string }).origin === "imported")) {
        const result = setImportedSkillEnabled(bot.id, m[2]!, parsed.data.enabled);
        if ("error" in result) return json(res, 409, { error: result.error });
        return json(res, 200, { skill: result });
      }
      const result = setSkillEnabled(m[1]!, m[2]!, parsed.data.enabled);
      if ("error" in result) return json(res, 404, { error: result.error });
      return json(res, 200, { skill: result });
    }
    if (m && method === "DELETE") {
      const result = removeSkill(m[1]!, m[2]!);
      if ("error" in result) return json(res, 404, { error: result.error });
      return json(res, 200, { ok: true });
    }

    m = path.match(/^\/api\/skills-library$/);
    if (m && method === "GET") {
      if (!skillsLibraryEnabled(cfg)) return json(res, 404, { error: "skills library is not enabled" });
      const index = readSkillLibraryIndex();
      const skills: SkillsLibrarySkillWire[] = listLibrarySkills()
        .map((listing): SkillsLibrarySkillWire => ({
          name: listing.name,
          description: listing.description,
          source: listing.source,
          enabled: listing.enabled,
          everyBot: index[listing.name]?.everyBot === true,
          tags: listing.tags ?? [],
          version: index[listing.name]?.package?.release ?? null,
          importedAt: listing.importedAt,
          ...(listing.license ? { license: listing.license } : {}),
          ...(listing.compatibility ? { compatibility: listing.compatibility } : {}),
          warnings: listing.warnings,
          assignedBots: store.bots
            .filter((bot) => index[listing.name]?.everyBot === true || bot.assignedSkills?.includes(listing.name))
            .map((bot) => ({ id: bot.id, name: bot.name })),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return json(res, 200, { skills });
    }
    if (m && method === "POST") {
      if (!skillsLibraryEnabled(cfg)) return json(res, 404, { error: "skills library is not enabled" });
      const parsed = z.object({ text: z.string().min(1) }).safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "text must be the SKILL.md contents to import" });
      const skill = parseSkillMd(parsed.data.text);
      if ("error" in skill) return json(res, 400, { error: skill.error });
      const installed = installLibrarySkill({
        name: skill.name,
        instructions: parsed.data.text,
        source: "local-import",
        license: skill.license,
        compatibility: skill.compatibility,
        tags: skill.tags,
        warnings: scanSkillText(parsed.data.text),
        reviewState: "disabled",
      });
      if ("error" in installed) return json(res, 422, { error: installed.error });
      return json(res, 201, { skill: installed });
    }
    m = path.match(/^\/api\/skills-library\/([a-z0-9-]+)$/);
    if (m && method === "GET") {
      if (!skillsLibraryEnabled(cfg)) return json(res, 404, { error: "skills library is not enabled" });
      const text = readLibrarySkillFile(m[1]!);
      if (text === null) return json(res, 404, { error: "no such skill" });
      return json(res, 200, { text });
    }
    if (m && method === "PATCH") {
      if (!skillsLibraryEnabled(cfg)) return json(res, 404, { error: "skills library is not enabled" });
      const parsed = z.object({ enabled: z.boolean().optional(), everyBot: z.boolean().optional() })
        .refine((body) => (body.enabled !== undefined) !== (body.everyBot !== undefined)).safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "enabled or everyBot must be true or false" });
      const result = parsed.data.enabled !== undefined
        ? setLibrarySkillReviewState(m[1]!, parsed.data.enabled ? "approved" : "disabled")
        : setLibrarySkillEveryBot(m[1]!, parsed.data.everyBot!);
      if ("error" in result) return json(res, 404, { error: result.error });
      return json(res, 200, { skill: result });
    }
    m = path.match(/^\/api\/bots\/([\w-]+)\/skills-library$/);
    if (m && method === "PUT") {
      if (!skillsLibraryEnabled(cfg)) return json(res, 404, { error: "skills library is not enabled" });
      if (!store.bot(m[1])) return json(res, 404, { error: "no such bot" });
      const parsed = z.object({ skills: z.array(z.string().min(1).max(64)).max(200) }).safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "skills must be a list of skill names" });
      const index = readSkillLibraryIndex();
      const names = [...new Set(parsed.data.skills)];
      const unknown = names.filter((name) => !index[name]);
      if (unknown.length) return json(res, 422, { error: "not in the library: " + unknown.join(", ") });
      store.patchBot(m[1]!, { assignedSkills: names });
      return json(res, 200, { assignedSkills: names });
    }
    return PASS;
  };
}
