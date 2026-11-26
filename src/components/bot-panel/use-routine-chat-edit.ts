import { useCanWriteIn } from "@/lib/cloud-guest";
import { leadComposerDraft } from "@/lib/drafts";
import { t } from "@/lib/i18n";
import type { Routine } from "@/lib/routines";
import { useStore, type Bot } from "@/state/store";

export function useRoutineChatEdit(bot: Bot, routines: readonly Routine[]) {
  const { dispatch } = useStore();
  const canWrite = useCanWriteIn(bot.threadId, bot.yourAccess);
  if (!canWrite || bot.yourAccess === "none") return undefined;
  return (routine: Routine) => {
    const ambiguousName = routines.some((other) => other.id !== routine.id && other.name === routine.name);
    const prompt = ambiguousName
      ? t("botPanel.routines.editPromptWithId", { name: routine.name, id: routine.id })
      : t("botPanel.routines.editPrompt", { name: routine.name });
    leadComposerDraft(`bot:${bot.id}:${bot.threadId}`, prompt);
    dispatch({ type: "toggleSettings", open: false });
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('[data-tour="composer"] textarea')?.focus());
  };
}
