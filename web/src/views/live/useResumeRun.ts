import { useState } from "react";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";
import { useApp } from "../../lib/store";

export function useResumeRun(runId: string) {
  const { actions } = useApp();
  const [resuming, setResuming] = useState(false);

  const resume = async () => {
    setResuming(true);
    try {
      const result = await api.resumeRun(runId);
      actions.notify("ok", "已继续运行");
      await actions.refreshRuns();
      actions.openRun(result.runId, "live");
      actions.refreshDetail();
    } catch (cause) {
      actions.notify("danger", "继续运行失败", errorMessage(cause));
    } finally {
      setResuming(false);
    }
  };

  return { resuming, resume };
}
