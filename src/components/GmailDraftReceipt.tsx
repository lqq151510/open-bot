import { ExternalLink, Mail } from "lucide-react";
import { openExternalLink } from "@/lib/app-links";
import { t } from "@/lib/i18n";
import type { Message } from "@/state/store";

const status = { saved: "gmailDraft.saved", sent: "outgoingDraft.sent", discarded: "outgoingDraft.discarded" } as const;

export function GmailDraftReceipt({ draft }: { draft: NonNullable<Message["gmailDraft"]> }) {
  const threadId = draft.threadId && /^[A-Za-z0-9_-]{1,256}$/.test(draft.threadId) ? draft.threadId : undefined;
  const url = threadId ? `https://mail.google.com/mail/#all/${encodeURIComponent(threadId)}` : "https://mail.google.com/mail/#drafts";
  const title = t("outgoingDraft.email");
  return (
    <section aria-label={title} data-gmail-draft={draft.status} className="my-2 w-full max-w-xl rounded-xl border border-hairline bg-panel p-4 text-ink">
      <header className="flex flex-wrap items-center gap-2">
        <Mail size={16} aria-hidden="true" />
        <h3 className="text-sm font-semibold">{title}</h3>
        <span role="status" className="ml-auto text-xs text-ink-secondary">{t(status[draft.status])}</span>
      </header>
      {draft.subject && <p dir="auto" className="mt-2 break-words text-sm">{draft.subject}</p>}
      <a href={url} target="_blank" rel="noopener noreferrer" className="mt-3 inline-flex items-center gap-1 text-[13px] text-accent hover:underline"
        onClick={(event) => { if (window.ogb?.openExternal) { event.preventDefault(); void openExternalLink(url); } }}>
        {t(threadId ? "gmailDraft.openThread" : "gmailDraft.openFolder")} <ExternalLink size={13} aria-hidden="true" />
      </a>
    </section>
  );
}
