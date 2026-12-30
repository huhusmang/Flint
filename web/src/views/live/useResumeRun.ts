import { useState } from "react";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";
import { t } from "../../lib/i18n";
import { useApp } from "../../lib/store";

export function useResumeRun(runId: string) {
  const { actions } = useApp();
  const [resuming, setResuming] = useState(false);

  const resume = async (instruction?: string): Promise<boolean> => {
    setResuming(true);
    try {
      const cleaned = instruction?.trim();
      const result = await api.resumeRun(runId, cleaned ? { instruction: cleaned } : {});
      actions.notify(
        "ok",
        cleaned ? t("live.resume.resumedWithDirection") : t("live.resume.resumed"),
      );
      await actions.refreshRuns();
      actions.openRun(result.runId, "live");
      actions.refreshDetail();
      return true;
    } catch (cause) {
      actions.notify("danger", t("live.resume.failed"), errorMessage(cause));
      return false;
    } finally {
      setResuming(false);
    }
  };

  return { resuming, resume };
}
