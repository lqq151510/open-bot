export type OutgoingDraftContent =
  | { app: "gmail"; to: string[]; cc: string[]; subject: string; body: string }
  | { app: "slack"; channel: string; body: string };

/** Each edit, dispatch claim and outcome advances the version reviewed by the person. */
export interface OutgoingDraft {
  botId: string;
  revision: number;
  status: "draft" | "sending" | "sent" | "discarded" | "uncertain";
  content: OutgoingDraftContent;
  failed?: "account" | "review";
  /** Server-bound fingerprints for the originating operation, Bot owner and sending account. */
  sourceKey?: string;
  accountKey?: string;
  ownerKey?: string;
  personalConnection?: true;
  slackDelivery?: { tool: "SLACK_SEND_MESSAGE" | "SLACK_CHAT_POST_MESSAGE"; field: "text" | "markdown_text" };
}
