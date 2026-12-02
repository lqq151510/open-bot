import { t } from "@/lib/i18n";
import { useStore } from "@/state/store";
import { ConfirmDialog } from "./ConfirmDialog";

export function ConnectAppsUnavailable() {
  const { state, dispatch } = useStore();
  const retry = () => {
    const url = new URL(window.location.href);
    url.searchParams.set("connect", state.pluginsSurface === "mcp" ? "mcp" : "apps");
    window.history.replaceState(window.history.state, "", url);
    window.location.reload();
  };
  return <ConfirmDialog
    open
    title={t("apps.title")}
    body={t("screenLoad.failed")}
    cancelLabel={t("common.close")}
    confirmLabel={t("connectors.card.tryAgain")}
    tone="neutral"
    onCancel={() => dispatch({ type: "togglePlugins", open: false })}
    onConfirm={retry}
  />;
}
