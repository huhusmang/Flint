import { useState } from "react";
import { api } from "../../lib/api";
import { errorMessage } from "../../lib/errors";
import { useApp } from "../../lib/store";

export function useResumeRun(runId: string) {
  const { actions } = useApp();
  const [resuming, setResuming] = useState(false);

  const resume = async (instruction?: string): Promise<boolean> => {
    setResuming(true);
    try {
      const cleaned = instruction?.trim();
      const result = await api.resumeRun(runId, cleaned ? { instruction: cleaned } : {});
      actions.notify("ok", cleaned ? "已按新方向继续运行" : "已继续运行");
      await actions.refreshRuns();
      actions.openRun(result.runId, "live");
      actions.refreshDetail();
      return true;
    } catch (cause) {
      actions.notify("danger", "继续运行失败", errorMessage(cause));
      return false;
    } finally {
      setResuming(false);
    }
  };

  return { resuming, resume };
}
