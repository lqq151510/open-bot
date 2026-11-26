import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Calendar, ChevronRight, Clock, Slack } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { appendComposerDraft } from "@/lib/drafts";
import { scheduleLabel } from "@/lib/schedule-label";
import { useStore, type Bot } from "@/state/store";
import { BotAvatar } from "../Avatar";
import { useChatMoreItems } from "../ChatMoreMenu";
import { screenFramePreview } from "../ScreenFrame";
import type { SidebarMenuItem } from "../SidebarPopoverMenu";
import type { useBotSettingsDerived } from "../bot-settings/useBotSettingsDerived";
import { BotConversations } from "./Conversations";
import { useOpenComputer } from "./ComputerTab";
import { VoiceChatSummary } from "./VoiceChatSummary";
import { RoutineRow } from "./RoutineRow";
import { useRoutineChatEdit } from "./use-routine-chat-edit";
import type { SimplePageId } from "./page-registry";
import { TryAsking } from "./TryAsking";
import { Card, LabelAction, NavRow, RowIcon, rowCls, RowText } from "./rows";

type Derived = ReturnType<typeof useBotSettingsDerived>;

export const CONVERSATION_ITEMS = ["find", "usage", "activity"];

/** A ⋯ menu item drawn as a panel row: the same label, icon, value and handler. */
export function ItemRow({ item }: { item: SidebarMenuItem }) {
  // Only the usage value is long text that should wrap; shortcuts and other values keep their full width.
  const wrapsValue = item.key === "usage";
  return (
    <button
      type="button"
      data-panel-item={item.key}
      disabled={item.disabled}
      aria-pressed={item.active || undefined}
      onClick={item.onSelect}
      className={cn(rowCls, "w-full text-left enabled:hover:bg-ink/[0.03] disabled:cursor-default disabled:opacity-45")}
    >
      <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-ink/[0.05] text-ink-secondary [&_svg]:size-[15px]" aria-hidden="true">
        {item.icon}
      </span>
      <span className={cn("min-w-0 truncate text-[14px] font-medium", !wrapsValue && "flex-1", item.active ? "text-accent-text" : "text-ink")}>{item.label}</span>
      {item.trailing && <span className={cn("flex items-center", wrapsValue ? "min-w-0 flex-1 justify-end text-right" : "shrink-0")}>{item.trailing}</span>}
    </button>
  );
}

export function DetailsTab({ bot, derived, onOpen, slackUrl, linkedRoutineId }: {
  bot: Bot;
  derived: Derived;
  onOpen: (page: SimplePageId) => void;
  slackUrl?: string | null;
  linkedRoutineId?: string;
}) {
  const [hiddenSuggestions, setHiddenSuggestions] = useState<string[]>([]);
  const { items } = useChatMoreItems(bot);
  const { state, dispatch } = useStore();
  const openComputer = useOpenComputer(bot);
  const editInChat = useRoutineChatEdit(bot, derived.botRoutines);
  const screen = [...bot.messages].reverse().find((message) => message.kind === "screen" && (message.hasImage || message.png));
  const screenSrc = screen ? screenFramePreview({ threadId: bot.threadId, messageId: screen.id }, screen.mime).src : null;
  const hasRoutines = derived.botRoutines.length > 0;
  const routinesLoading = !hasRoutines && state.routinesLoadState === "loading";
  const routinesLoadError = state.routinesLoadState === "error";
  const routinesEmpty = !hasRoutines && state.routinesLoadState === "ready";
  const now = Date.now();
  const scheduled = derived.botRoutines.filter(({ schedule }) => schedule.type !== "once" || schedule.at > now);
  const routinesOn = scheduled.filter((routine) => routine.enabled).length;
  const nextExpiry = scheduled.reduce((next, { schedule }) => schedule.type === "once" ? Math.min(next, schedule.at) : next, Infinity);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const delay = Math.max(0, Math.min(2_147_483_647, nextExpiry - Date.now()));
    const timer = window.setTimeout(() => setTick((value) => value + 1), delay);
    return () => window.clearTimeout(timer);
  }, [nextExpiry, tick]);
  const upcoming = scheduled
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity) || a.name.localeCompare(b.name))
    .slice(0, 3);
  const linkedRoutine = derived.botRoutines.find((routine) => routine.id === linkedRoutineId);
  const linkedPastRoutine = linkedRoutine && !scheduled.includes(linkedRoutine) ? linkedRoutine : undefined;
  const focusedRoutine = useRef<string | undefined>(undefined);
  const linkedLogsButton = useRef<HTMLButtonElement>(null);
  const trackLinkedTitle = useCallback((title: HTMLButtonElement | null) => {
    if (!title) return;
    return () => {
      if (title.ownerDocument.activeElement === title) focusedRoutine.current = linkedRoutineId;
    };
  }, [linkedRoutineId]);
  useLayoutEffect(() => {
    if (linkedPastRoutine && focusedRoutine.current === linkedPastRoutine.id) linkedLogsButton.current?.focus();
    focusedRoutine.current = undefined;
  });
  const visibleRoutines = linkedRoutine && !linkedPastRoutine && !upcoming.includes(linkedRoutine) ? [...upcoming.slice(0, 2), linkedRoutine] : upcoming;
  const conversationItems = CONVERSATION_ITEMS.flatMap((key) => items.filter((item) => item.key === key));

  return (
    <div data-panel-tabpanel="details">
      {routinesEmpty && hiddenSuggestions.includes(bot.id) ? (
        <div data-panel-empty="routines" className="px-3 py-7 text-center text-[13px] leading-[18px] text-ink-tertiary">
          <p>{t("botPanel.routines.empty")}</p>
          <button
            type="button"
            data-panel-page="routines"
            onClick={() => onOpen("routines")}
            className="mt-1.5 rounded-md px-1.5 py-0.5 text-[13px] font-medium text-ink-secondary hover:bg-ink/[0.04] hover:text-ink"
          >
            {t("botPanel.routines.add")}
          </button>
        </div>
      ) : hasRoutines || routinesLoading || routinesLoadError ? (
        <Card label={t(hasRoutines ? "botPanel.section.upcoming" : "botSettings.simple.routines")} anchor="routines">
          {routinesLoading && <p role="status" className="px-3 py-2 text-[13px] text-ink-secondary">{t("routines.loading")}</p>}
          {routinesLoadError && <p role="alert" className="px-3 py-2 text-[13px] text-danger">{t("routines.loadError")}</p>}
          {hasRoutines && !routinesLoadError && !visibleRoutines.length && <p className="px-3 py-2 text-[13px] text-ink-secondary">{t("botPanel.routines.noUpcoming")}</p>}
          {visibleRoutines.map((routine) => <RoutineRow key={routine.id} routine={routine} onEditInChat={editInChat}
            linked={routine.id === linkedRoutineId} titleRef={routine.id === linkedRoutineId ? trackLinkedTitle : undefined} />)}
          <NavRow
            data-panel-page="routines"
            icon={Calendar}
            title={t("botSettings.simple.routines")}
            value={hasRoutines ? t(routinesOn > 0 ? "botPanel.routinesOn" : "botPanel.none", { count: routinesOn }) : undefined}
            onClick={() => onOpen("routines")}
          />
        </Card>
      ) : null}

      {linkedPastRoutine && <Card label={t("routines.logs")} anchor="linked-routine">
        <div data-panel-routine={linkedPastRoutine.id}>
          <NavRow
            ref={linkedLogsButton}
            data-panel-routine-title
            icon={Clock}
            title={linkedPastRoutine.name}
            hint={scheduleLabel(linkedPastRoutine.schedule)}
            aria-label={t("routines.logsFor", { name: linkedPastRoutine.name })}
            onClick={() => dispatch({ type: "showRoutines", section: "logs", botId: bot.id, routineId: linkedPastRoutine.id })}
          />
        </div>
      </Card>}

      <Card label={t("botPanel.tab.computer")} anchor="computer">
        <NavRow
          data-panel-action="open-computer"
          drill={false}
          title={t("botPanel.computer.title")}
          hint={bot.busy ? t("botPanel.computer.running") : t("botPanel.computer.idle")}
          value={screenSrc ? (
            <img src={screenSrc} alt="" className="h-10 w-14 rounded-md object-cover ring-1 ring-black/10" />
          ) : (
            <span className="flex h-10 w-14 items-center justify-center overflow-hidden rounded-md bg-ink/[0.08] ring-1 ring-black/5">
              <BotAvatar bot={bot} size={24} state={bot.busy ? undefined : "sleeping"} animated={false} />
            </span>
          )}
          onClick={() => openComputer()}
        />
      </Card>

      <VoiceChatSummary />

      {!hiddenSuggestions.includes(bot.id) && (
        <Card label={t("botPanel.suggestions")} anchor="suggestions" action={<LabelAction data-panel-action="hide-suggestions" onClick={() => setHiddenSuggestions((hidden) => [...hidden, bot.id])}>{t("botPanel.suggestions.hide")}</LabelAction>}>
          {slackUrl ? <a href={slackUrl} target="_blank" rel="noopener noreferrer" data-panel-action="manage-slack" className={cn(rowCls, "w-full text-left hover:bg-ink/[0.03]")}>
            <RowIcon icon={Slack} />
            <RowText title={t("botPanel.suggestions.slack")} />
            <ChevronRight size={15} className="shrink-0 text-ink-tertiary" aria-hidden="true" />
          </a> : <button type="button" data-panel-action="suggest-slack" onClick={() => onOpen("apps")} className={cn(rowCls, "w-full text-left hover:bg-ink/[0.03]")}>
            <RowIcon icon={Slack} />
            <RowText title={t("botPanel.suggestions.slack")} />
            <ChevronRight size={15} className="shrink-0 text-ink-tertiary" aria-hidden="true" />
          </button>}
          {routinesEmpty && <NavRow data-panel-action="suggest-routine" icon={Calendar} title={t("botPanel.routines.create")} onClick={() => {
            appendComposerDraft(`bot:${bot.id}:${bot.threadId}`, t("botPanel.routines.suggestionPrompt"));
            requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('[data-tour="composer"] textarea')?.focus());
          }} />}
        </Card>
      )}

      <TryAsking bot={bot} />

      <BotConversations bot={bot} />

      {conversationItems.length > 0 && (
        <Card label={t("botPanel.section.conversation")} anchor="conversation">
          {conversationItems.map((item) => <ItemRow key={item.key} item={item} />)}
        </Card>
      )}
    </div>
  );
}
