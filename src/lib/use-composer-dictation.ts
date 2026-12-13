import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useDesktopCapabilities } from "@/components/DesktopCapabilities";
import { withOpenSettings } from "@/components/OpenSystemSettings";
import { useStore } from "@/state/store";
import { t } from "./i18n";
import { fishSpeech } from "./fish-speech";
import { listensHere, speechBridge } from "./speech";

export function useComposerDictation({ draftId, text, onText }: {
  draftId: string;
  text: string;
  onText: (text: string) => void;
}) {
  const { capabilities } = useDesktopCapabilities();
  const ready = listensHere(capabilities, useStore().state.config);
  const [phase, setPhase] = useState<"idle" | "recording" | "transcribing">("idle");
  const recording = phase !== "idle";
  const [speechError, setSpeechError] = useState<ReactNode>(null);
  const draft = useRef({ id: draftId, text });
  draft.current = { id: draftId, text };
  const session = useRef({ draftId: "", base: "" });
  const cancel = useRef<(() => void) | null>(null);
  // Fish Audio hears the clip only at its end, so stopping the mic must finish it.
  const finish = useRef<(() => void) | null>(null);
  const levelListeners = useRef(new Set<(level: number) => void>());
  const subscribeLevel = useCallback((listener: (level: number) => void) => {
    levelListeners.current.add(listener);
    return () => { levelListeners.current.delete(listener); };
  }, []);
  const stop = useCallback(() => {
    if (cancel.current) cancel.current();
    else setPhase("idle");
  }, []);

  useEffect(() => {
    if (!recording) return;
    const bridge = speechBridge();
    if (!bridge || session.current.draftId !== draftId) {
      setPhase("idle");
      return;
    }
    setSpeechError(null);
    const base = session.current.base;
    let lastText = base;
    let active = true;
    const cancelSession = () => {
      if (!active) return;
      active = false;
      void bridge.speechStop();
      setPhase("idle");
    };
    cancel.current = cancelSession;
    finish.current = bridge === fishSpeech ? () => void fishSpeech.speechFinish() : null;
    const offTranscript = bridge.onSpeechTranscript((line) => {
      if (!active || draft.current.id !== draftId) return;
      if (draft.current.text !== lastText) {
        cancelSession();
        return;
      }
      if (typeof line.text !== "string" || !line.text.trim()) return;
      lastText = base ? `${base}${/\s$/.test(base) ? "" : " "}${line.text}` : line.text;
      draft.current.text = lastText;
      onText(lastText);
    });
    const offEnd = bridge.onSpeechEnd(({ code, reason, message }) => {
      if (!active || draft.current.id !== draftId) return;
      active = false;
      setPhase("idle");
      if (code === 2) {
        setSpeechError(t("composer.dictation.macOnly"));
      } else if (code === 1) {
        // A refused permission comes with a way to the pane that grants it.
        setSpeechError(message ?? (reason === "speech-not-authorized" ? withOpenSettings(t("composer.dictation.permission"), "speech")
          : t(reason === "dictation-disabled" ? "composer.dictation.disabled" : "composer.dictation.failed")));
      }
    });
    const offActivity = bridge.onSpeechActivity?.(activity => {
      if (!active || draft.current.id !== draftId) return;
      if (activity.kind === "level") {
        for (const listener of levelListeners.current) listener(activity.level);
      } else if (activity.kind === "transcribing") {
        setPhase("transcribing");
      }
    });
    void bridge.speechStart({ reportActivity: true }).catch(() => {
      if (!active) return;
      cancelSession();
      setSpeechError(t("composer.dictation.failed"));
    });
    return () => {
      if (cancel.current === cancelSession) cancel.current = null;
      finish.current = null;
      offTranscript();
      offEnd();
      offActivity?.();
      if (active) {
        active = false;
        void bridge.speechStop();
      }
    };
  }, [recording, draftId, onText]);

  const toggle = () => {
    if (recording) {
      if (phase === "recording" && finish.current) finish.current();
      else stop();
    } else if (!ready || !speechBridge()) {
      setSpeechError(t("composer.dictation.unavailable"));
    } else {
      session.current = { draftId, base: text };
      setPhase("recording");
    }
  };
  return { recording, transcribing: phase === "transcribing", ready, speechError, subscribeLevel, toggle, stop };
}
