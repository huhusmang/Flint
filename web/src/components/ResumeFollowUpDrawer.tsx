import { useEffect, useState } from "react";
import { RotateCcw } from "lucide-react";
import { Drawer } from "./ui/Drawer";
import { Button, Field } from "./ui/primitives";
import { useResumeRun } from "../views/live/useResumeRun";

export function ResumeFollowUpDrawer({
  runId,
  open,
  onClose,
}: {
  runId: string;
  open: boolean;
  onClose: () => void;
}) {
  const [instruction, setInstruction] = useState("");
  const { resuming, resume } = useResumeRun(runId);

  useEffect(() => {
    if (open) setInstruction("");
  }, [open, runId]);

  const submit = async () => {
    if (resuming) return;
    const ok = await resume(instruction);
    if (ok) onClose();
  };

  return (
    <Drawer
      open={open}
      busy={resuming}
      onClose={onClose}
      title="继续运行"
      widthClass="max-w-md"
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button size="sm" variant="ghost" disabled={resuming} onClick={onClose}>
            取消
          </Button>
          <Button
            size="sm"
            variant="primary"
            icon={<RotateCcw className="size-3.5" />}
            loading={resuming}
            onClick={() => void submit()}
          >
            继续运行
          </Button>
        </div>
      }
    >
      <div className="space-y-4 px-5 py-4">
        <Field label="追加方向（可选）" htmlFor={`resume-instruction-${runId}`}>
          <textarea
            id={`resume-instruction-${runId}`}
            rows={5}
            disabled={resuming}
            value={instruction}
            onChange={(event) => setInstruction(event.target.value)}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                event.preventDefault();
                void submit();
              }
            }}
            placeholder="填写需要补充的内容，留空则沿用原有记录继续运行。"
            className="flint-focus block w-full resize-y rounded-lg border border-line-control bg-canvas px-3 py-2 text-[13px] leading-relaxed text-ink placeholder:text-faint hover:border-line-hover"
          />
        </Field>
      </div>
    </Drawer>
  );
}
