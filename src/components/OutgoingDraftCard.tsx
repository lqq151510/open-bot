import { useRef, useState, type FormEvent } from "react";
import { ChevronDown, Hash, Mail, Pencil } from "lucide-react";
import type { OutgoingDraft, OutgoingDraftContent } from "../../shared/outgoing-draft";
import { t } from "@/lib/i18n";
import { DRAFT_REQUEST_TIMEOUT_MS, useOutgoingDraftReview } from "@/lib/outgoing-draft-review";
import { api, ApiError } from "@/state/api";
import type { Message } from "@/state/store";
import { SidebarPopoverMenu } from "./SidebarPopoverMenu";

const field = "w-full rounded-md border border-hairline bg-app px-2.5 py-1.5 text-sm text-ink";
const button = "rounded-md px-2.5 py-1.5 text-[13px] font-medium hover:bg-menu-hover disabled:opacity-50";
const statusKey = { draft: "outgoingDraft.draft", sending: "outgoingDraft.sending", sent: "outgoingDraft.sent", discarded: "outgoingDraft.discarded", uncertain: "outgoingDraft.uncertain" } as const;
type Action = "edit" | "send" | "discard";
type Edit = { revision: number; content: OutgoingDraftContent };

function DraftEditor({ edit, locked, stale, onLatest, onCancel, onSave }: {
  edit: Edit; locked: boolean; stale: boolean; onLatest: () => void; onCancel: () => void; onSave: (content: OutgoingDraftContent) => void;
}) {
  const { content } = edit;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (locked || stale) return;
    const data = new FormData(event.currentTarget);
    const value = (name: string) => String(data.get(name) ?? "");
    const addresses = (name: string) => value(name).split(/[,;\n]/).map((line) => line.trim()).filter(Boolean);
    const body = value("body");
    onSave(content.app === "gmail" ? { app: "gmail", to: addresses("to"), cc: addresses("cc"), subject: value("subject"), body }
      : { app: "slack", channel: value("channel").trim(), body });
  };
  return (
    <form onSubmit={submit} className="grid gap-2.5 text-xs text-ink-secondary">
      <fieldset disabled={locked} className="grid gap-2.5">
        {content.app === "gmail" ? <>
          <label className="grid gap-1">{t("outgoingDraft.to")}<textarea name="to" required rows={2} dir="auto" placeholder={t("outgoingDraft.addresses")} className={field} defaultValue={content.to.join("\n")} /></label>
          <label className="grid gap-1">{t("outgoingDraft.cc")}<textarea name="cc" rows={1} dir="auto" placeholder={t("outgoingDraft.addresses")} className={field} defaultValue={content.cc.join("\n")} /></label>
          <label className="grid gap-1">{t("outgoingDraft.subject")}<input name="subject" maxLength={998} dir="auto" className={field} defaultValue={content.subject} /></label>
        </> : <label className="grid gap-1">{t("outgoingDraft.channelId")}<input name="channel" pattern="[CDG][A-Z0-9]{6,31}" title={t("outgoingDraft.channelId")} required dir="auto" className={field} defaultValue={content.channel} /></label>}
        <label className="grid gap-1">{t("outgoingDraft.body")}<textarea name="body" maxLength={content.app === "gmail" ? 100_000 : 40_000} required rows={5} dir="auto" className={field} defaultValue={content.body} /></label>
      </fieldset>
      {stale && <p role="status">{t("outgoingDraft.changed")}</p>}
      <div className="flex gap-2">
        {stale ? <button className={button} type="button" disabled={locked} onClick={onLatest}>{t("outgoingDraft.loadLatest")}</button>
          : <button className={button} type="submit" disabled={locked}>{t("common.save")}</button>}
        <button className={button} type="button" disabled={locked} onClick={onCancel}>{t("common.cancel")}</button>
      </div>
    </form>
  );
}

function DraftContents({ content }: { content: OutgoingDraftContent }) {
  return <>
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[13px]">
      {content.app === "gmail" ? <>
        <dt className="text-ink-secondary">{t("outgoingDraft.to")}</dt><dd dir="auto" className="break-words">{content.to.join(", ")}</dd>
        {content.cc.length > 0 && <><dt className="text-ink-secondary">{t("outgoingDraft.cc")}</dt><dd dir="auto" className="break-words">{content.cc.join(", ")}</dd></>}
        <dt className="text-ink-secondary">{t("outgoingDraft.subject")}</dt><dd dir="auto" className="break-words">{content.subject}</dd>
      </> : <><dt className="text-ink-secondary">{t("outgoingDraft.channel")}</dt><dd dir="auto" className="break-words">{content.channel}</dd></>}
    </dl>
    <p dir="auto" className="my-3 whitespace-pre-wrap break-words text-sm leading-relaxed">{content.body}</p>
  </>;
}

export function OutgoingDraftCard({ draft, botId, threadId, messageId, readOnly }: {
  draft: OutgoingDraft; botId: string; threadId?: string; messageId: string; readOnly?: boolean;
}) {
  const privateThread = !readOnly && draft.botId === botId ? threadId : undefined;
  const review = useOutgoingDraftReview(botId, privateThread);
  const [receipt, setReceipt] = useState<OutgoingDraft>();
  const current = receipt && receipt.revision > draft.revision ? receipt : draft;
  const [edit, setEdit] = useState<Edit | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [unknownRevision, setUnknownRevision] = useState<number>();
  const mustReload = current.revision === unknownRevision;
  const submitting = useRef(false);
  const [missing, setMissing] = useState(false);
  const owner = review.required !== undefined && !missing;
  const editable = current.status === "draft" && owner;
  const accept = (message?: Message) => {
    const updated = message?.outgoingDraft;
    if (message?.id !== messageId || !updated || updated.botId !== botId) return false;
    setReceipt((previous) => previous && previous.revision > updated.revision ? previous : updated);
    return true;
  };
  const reload = async () => {
    if (!privateThread) return;
    try {
      const { messages } = await api<{ messages: Message[] }>(`/api/threads/${encodeURIComponent(privateThread)}/messages?${new URLSearchParams({ around: messageId, limit: "1" })}`, { timeoutMs: DRAFT_REQUEST_TIMEOUT_MS });
      const found = messages.find((message) => message.id === messageId);
      if (accept(found)) {
        setUnknownRevision(undefined);
        if (found?.outgoingDraft?.status !== "draft") setError("");
      } else setUnknownRevision(current.revision);
    } catch { setUnknownRevision(current.revision); }
  };
  const act = async (action: Action, content?: OutgoingDraftContent) => {
    if (!privateThread || !editable || submitting.current || mustReload) return;
    submitting.current = true;
    setBusy(true);
    if (content && edit) setEdit({ ...edit, content });
    setError("");
    try {
      const { message } = await api<{ message: Message }>(`/api/threads/${encodeURIComponent(privateThread)}/outgoing-drafts/${encodeURIComponent(messageId)}`, {
        method: "POST", timeoutMs: DRAFT_REQUEST_TIMEOUT_MS, body: JSON.stringify({ action, revision: edit?.revision ?? current.revision, ...(content && { content }) }),
      });
      if (!accept(message)) await reload();
      setEdit(null);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        setError(t("outgoingDraft.changed"));
        if (!accept(cause.body?.message as Message | undefined)) await reload();
      } else {
        setError(t(cause instanceof ApiError && cause.status === 400 ? "outgoingDraft.invalid" : "outgoingDraft.failed"));
        if (cause instanceof ApiError && cause.status === 404) setMissing(true);
        else if (cause instanceof ApiError && [401, 403].includes(cause.status)) await review.reload();
        else await reload();
      }
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  const openEdit = () => { setEdit({ revision: current.revision, content: current.content }); setError(""); };
  const title = current.content.app === "gmail" ? t("outgoingDraft.email") : t("outgoingDraft.slack");
  return (
    <section aria-label={title} data-outgoing-draft={current.status} className="my-2 w-full max-w-xl rounded-xl border border-hairline bg-panel p-4 text-ink">
      <header className="mb-3 flex flex-wrap items-center gap-2">
        {current.content.app === "gmail" ? <Mail size={16} aria-hidden="true" /> : <Hash size={16} aria-hidden="true" />}
        <h3 className="text-sm font-semibold">{title}</h3>
        <span role="status" className="ml-auto text-xs text-ink-secondary">{t(statusKey[current.status])}</span>
      </header>
      {edit && editable ? <DraftEditor key={edit.revision} edit={edit} locked={busy || mustReload} stale={edit.revision !== current.revision}
        onLatest={openEdit} onCancel={() => { setEdit(null); setError(""); }} onSave={(content) => void act("edit", content)} />
        : <DraftContents content={current.content} />}
      {(!editable || !edit) && owner && <div className="flex flex-wrap items-center gap-1">
        <div className="inline-flex items-center gap-0.5">
          {editable && <button type="button" disabled={busy || mustReload} className="rounded-lg bg-ink px-3 py-1.5 text-[13px] font-semibold text-app disabled:opacity-50" onClick={() => void act("send")}>{t("outgoingDraft.send")}</button>}
          <SidebarPopoverMenu ariaLabel={t("outgoingDraft.preferences")} triggerTitle={t("outgoingDraft.preferences")} triggerClassName={button}
            renderTrigger={() => <span className="flex items-center gap-1">{!editable && t("outgoingDraft.preferences")}<ChevronDown size={16} aria-hidden="true" /></span>} items={[{
              key: "draft-review", disabled: review.busy,
              label: t(review.required ? "outgoingDraft.turnOff" : "outgoingDraft.turnOn"),
              onSelect: () => void review.setRequired(!review.required),
            }]} />
        </div>
        {editable && <>
          <button type="button" disabled={busy || mustReload} className={button} onClick={openEdit}><Pencil size={13} aria-hidden="true" className="mr-1 inline" />{t("outgoingDraft.edit")}</button>
          <button type="button" disabled={busy || mustReload} className={button} onClick={() => void act("discard")}>{t("outgoingDraft.discard")}</button>
        </>}
      </div>}
      {current.status === "draft" && current.failed && <p role="status" className="mt-2 text-xs text-ink-secondary">
        {t(current.failed === "account" ? "outgoingDraft.accountChanged" : "outgoingDraft.reviewRefused")}
      </p>}
      {error && <p role="alert" className="mt-2 text-xs text-danger">{error}</p>}
      {mustReload && editable && <button type="button" className={button} onClick={() => void reload()}>{t("outgoingDraft.loadLatest")}</button>}
      {review.failed && <div className="mt-2 flex items-center gap-2 text-xs" role="status">
        {t(review.failed === "save" ? "outgoingDraft.preferenceFailed" : "outgoingDraft.controlsFailed")}
        <button type="button" className={button} onClick={() => void (review.failed === "save" && owner ? review.setRequired(!review.required) : review.reload())}>{t("chat.retry")}</button>
      </div>}
    </section>
  );
}
