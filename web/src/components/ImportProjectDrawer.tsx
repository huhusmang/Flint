import { useEffect, useRef, useState, type DragEvent } from "react";
import {
  ChevronDown,
  ChevronRight,
  FileArchive,
  FolderUp,
  GitBranch,
  KeyRound,
  Upload,
  X,
} from "lucide-react";
import { api } from "../lib/api";
import { errorMessage } from "../lib/errors";
import { formatBytes, shortId } from "../lib/format";
import { useApp } from "../lib/store";
import {
  buildZipFromEntries,
  collectFolderFromDataTransfer,
  collectFolderFromFileList,
  type FolderSelection,
} from "../lib/zip";
import type { ProjectRecord } from "../types/contract";
import { Drawer } from "./ui/Drawer";
import {
  Button,
  ErrorNotice,
  Field,
  Input,
  ProgressBar,
  SegmentedControl,
  cx,
} from "./ui/primitives";

type ImportTab = "git" | "archive" | "folder";

const ARCHIVE_EXT_RE = /\.(zip|tar\.gz|tgz|tar)$/i;
const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

function deriveArchiveProjectName(filename: string): string {
  return filename.replace(/\.(tar\.gz|tgz|tar|zip)$/i, "").trim();
}

export function ImportProjectDrawer({
  open,
  onClose,
  onImported,
  defaultTab = "git",
}: {
  open: boolean;
  onClose: () => void;
  onImported: (project: ProjectRecord) => void;
  defaultTab?: ImportTab;
}) {
  const { actions } = useApp();
  const [tab, setTab] = useState<ImportTab>(defaultTab);
  const [projectName, setProjectName] = useState("");

  // Git tab state
  const [repoUrl, setRepoUrl] = useState("");
  const [branch, setBranch] = useState("");
  const [token, setToken] = useState("");
  const [showToken, setShowToken] = useState(false);

  // Archive tab state
  const [archiveFile, setArchiveFile] = useState<File | null>(null);
  const [archiveDragging, setArchiveDragging] = useState(false);
  const archiveInputRef = useRef<HTMLInputElement | null>(null);

  // Folder tab state
  const [folderSelection, setFolderSelection] = useState<FolderSelection | null>(null);
  const [folderDragging, setFolderDragging] = useState(false);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  // Shared submission state
  const [submitting, setSubmitting] = useState(false);
  const [stageLabel, setStageLabel] = useState<string | null>(null);
  const [uploadPercent, setUploadPercent] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setToken("");
    setRepoUrl("");
    if (!open) return;
    setTab(defaultTab);
    setProjectName("");
    setBranch("");
    setShowToken(false);
    setArchiveFile(null);
    setFolderSelection(null);
    setStageLabel(null);
    setUploadPercent(null);
    setError(null);
  }, [open, defaultTab]);

  // Set non-standard `webkitdirectory` DOM attribute safely on folder input
  useEffect(() => {
    const input = folderInputRef.current;
    if (!input) return;
    input.setAttribute("webkitdirectory", "");
    input.setAttribute("directory", "");
  }, [open, tab]);

  const switchTab = (next: ImportTab) => {
    if (submitting) return;
    setTab(next);
    setError(null);
  };

  const acceptArchiveFile = (file: File | null) => {
    if (!file) return;
    if (!ARCHIVE_EXT_RE.test(file.name)) {
      setError("仅支持 .zip、.tar.gz、.tgz 或 .tar 压缩包");
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      setError(`文件体积超过上限（最大 ${formatBytes(MAX_UPLOAD_BYTES)}）`);
      return;
    }
    setError(null);
    setArchiveFile(file);
  };

  const handleArchiveDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setArchiveDragging(false);
    if (submitting) return;
    const file = event.dataTransfer.files?.[0] ?? null;
    acceptArchiveFile(file);
  };

  const handleFolderDrop = async (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setFolderDragging(false);
    if (submitting) return;
    setError(null);
    try {
      const picked = await collectFolderFromDataTransfer(event.dataTransfer);
      if (!picked || picked.entries.length === 0) {
        setError("未在拖入内容中检测到有效源码文件");
        return;
      }
      if (picked.totalBytes > MAX_UPLOAD_BYTES) {
        setError(`源码总大小超过上限（最大 ${formatBytes(MAX_UPLOAD_BYTES)}）`);
        return;
      }
      setFolderSelection(picked);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  };

  const canSubmit =
    !submitting &&
    (tab === "git"
      ? repoUrl.trim().length > 0
      : tab === "archive"
        ? archiveFile !== null
        : folderSelection !== null && folderSelection.entries.length > 0);

  const submit = async () => {
    setError(null);
    setSubmitting(true);
    setUploadPercent(null);
    try {
      let project: ProjectRecord;
      let toastTitle = "项目已导入";
      let toastDetail: string | undefined;
      if (tab === "git") {
        const cleanUrl = repoUrl.trim();
        if (!cleanUrl) {
          setError("请输入 Git 仓库地址");
          setSubmitting(false);
          return;
        }
        setStageLabel("正在拉取仓库…");
        const result = await api.importGitProject({
          repoUrl: cleanUrl,
          branch: branch.trim() || undefined,
          name: projectName.trim() || undefined,
          token: token.trim() || undefined,
        });
        project = result.project;
        if (result.alreadyExisted) {
          if (result.switched && result.branch) {
            toastTitle = `项目已存在，已切换并同步分支 ${result.branch}`;
            toastDetail = result.currentCommit ? shortId(result.currentCommit, 8) : undefined;
          } else {
            toastTitle = result.updated
              ? project.gitBranch
                ? `项目已存在，已同步分支 ${project.gitBranch}`
                : "项目已存在，已同步至最新提交"
              : project.gitBranch
                ? `项目已存在，分支 ${project.gitBranch} 已是最新提交`
                : "项目已存在，已是最新提交";
            if (result.updated && result.previousCommit && result.currentCommit) {
              toastDetail = `${shortId(result.previousCommit, 8)} → ${shortId(result.currentCommit, 8)}`;
            } else if (result.currentCommit) {
              toastDetail = shortId(result.currentCommit, 8);
            }
          }
        }
      } else if (tab === "archive") {
        if (!archiveFile) {
          setError("请选择要上传的源码压缩包");
          setSubmitting(false);
          return;
        }
        setStageLabel("正在上传并解压…");
        setUploadPercent(0);
        project = await api.importArchiveProject({
          file: archiveFile,
          filename: archiveFile.name,
          name: projectName.trim() || undefined,
          sourceType: "archive",
          onProgress: (pct) => setUploadPercent(pct),
        });
      } else {
        if (!folderSelection || folderSelection.entries.length === 0) {
          setError("请选择要上传的源码文件夹");
          setSubmitting(false);
          return;
        }
        setStageLabel("正在打包源码文件…");
        const zipBlob = await buildZipFromEntries(folderSelection.entries);
        if (zipBlob.size > MAX_UPLOAD_BYTES) {
          setError(`打包后体积超过上限（最大 ${formatBytes(MAX_UPLOAD_BYTES)}）`);
          setSubmitting(false);
          setStageLabel(null);
          return;
        }
        setStageLabel("正在上传并解压…");
        setUploadPercent(0);
        project = await api.importArchiveProject({
          file: zipBlob,
          filename: `${folderSelection.rootName}.zip`,
          name: projectName.trim() || folderSelection.rootName,
          sourceType: "upload",
          onProgress: (pct) => setUploadPercent(pct),
        });
      }

      actions.notify("ok", toastTitle, toastDetail ?? project.name);
      await actions.refreshProjects();
      onImported(project);
      onClose();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSubmitting(false);
      setStageLabel(null);
      setUploadPercent(null);
    }
  };

  return (
    <Drawer
      open={open}
      busy={submitting}
      onClose={onClose}
      title="导入项目"
      widthClass="max-w-lg"
      footer={
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            {stageLabel ? (
              <div className="space-y-1">
                <p className="truncate text-[12px] text-muted">
                  {stageLabel}
                  {uploadPercent !== null ? ` ${uploadPercent}%` : ""}
                </p>
                {uploadPercent !== null ? (
                  <ProgressBar ratio={uploadPercent / 100} label="上传进度" />
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button variant="ghost" onClick={onClose} disabled={submitting}>
              取消
            </Button>
            <Button
              variant="primary"
              loading={submitting}
              disabled={!canSubmit}
              onClick={() => void submit()}
            >
              {tab === "git" ? "克隆导入" : "上传导入"}
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-4 px-5 py-4">
        <SegmentedControl
          ariaLabel="项目导入方式"
          value={tab}
          onChange={switchTab}
          fullWidth
          options={[
            { id: "git", label: "Git 仓库" },
            { id: "archive", label: "上传压缩包" },
            { id: "folder", label: "上传文件夹" },
          ]}
        />

        {tab === "git" ? (
          <div className="space-y-4">
            <Field label="仓库地址">
              <Input
                aria-label="Git 仓库地址"
                value={repoUrl}
                disabled={submitting}
                onChange={(event) => setRepoUrl(event.target.value)}
                placeholder="https://github.com/owner/repo"
                className="font-mono text-[12.5px]"
                spellCheck={false}
                autoFocus
              />
            </Field>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="分支">
                <div className="relative">
                  <GitBranch className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint" />
                  <Input
                    aria-label="分支"
                    value={branch}
                    disabled={submitting}
                    onChange={(event) => setBranch(event.target.value)}
                    placeholder="默认分支"
                    className="pl-8 font-mono text-[12.5px]"
                    spellCheck={false}
                  />
                </div>
              </Field>
              <Field label="项目名称">
                <Input
                  aria-label="项目名称"
                  value={projectName}
                  disabled={submitting}
                  onChange={(event) => setProjectName(event.target.value)}
                  placeholder="留空则使用仓库名"
                />
              </Field>
            </div>

            <div className="border-t border-line pt-3">
              <button
                type="button"
                aria-expanded={showToken}
                onClick={() => setShowToken((current) => !current)}
                className="flint-focus flex items-center gap-1.5 text-[12.5px] font-medium text-muted transition-colors duration-150 hover:text-ink"
              >
                {showToken ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                <KeyRound className="size-3.5" />
                私有仓库访问令牌
              </button>
              {showToken ? (
                <div className="mt-2.5">
                  <Input
                    aria-label="私有仓库访问令牌"
                    type="password"
                    value={token}
                    disabled={submitting}
                    onChange={(event) => setToken(event.target.value)}
                    placeholder="仅用于本次拉取，不会落盘保存"
                    className="font-mono text-[12.5px]"
                    autoComplete="off"
                  />
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {tab === "archive" ? (
          <div className="space-y-4">
            <input
              ref={archiveInputRef}
              type="file"
              accept=".zip,.tar.gz,.tgz,.tar,application/zip,application/gzip,application/x-tar"
              className="hidden"
              onChange={(event) => {
                acceptArchiveFile(event.target.files?.[0] ?? null);
                event.target.value = "";
              }}
            />

            {archiveFile ? (
              <div className="flex items-center gap-3 rounded-lg border border-line bg-subtle px-3.5 py-3">
                <FileArchive className="size-5 shrink-0 text-muted" />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-mono text-[12.5px] text-ink">{archiveFile.name}</p>
                  <p className="mt-0.5 font-mono text-[11.5px] tabular-nums text-faint">
                    {formatBytes(archiveFile.size)}
                  </p>
                </div>
                <Button
                  size="xs"
                  variant="ghost"
                  icon={<X className="size-3.5" />}
                  disabled={submitting}
                  onClick={() => setArchiveFile(null)}
                >
                  移除
                </Button>
              </div>
            ) : (
              <div
                role="button"
                tabIndex={0}
                onClick={() => archiveInputRef.current?.click()}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    archiveInputRef.current?.click();
                  }
                }}
                onDragOver={(event) => {
                  event.preventDefault();
                  setArchiveDragging(true);
                }}
                onDragLeave={() => setArchiveDragging(false)}
                onDrop={handleArchiveDrop}
                className={cx(
                  "flint-focus flex cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed px-6 py-10 text-center transition-colors duration-150",
                  archiveDragging
                    ? "border-ink bg-hover"
                    : "border-line-control bg-subtle hover:border-line-hover hover:bg-hover",
                )}
              >
                <Upload className="size-5 text-faint" />
                <p className="mt-2.5 text-[13px] font-medium text-ink">拖入或点击选择压缩包</p>
                <p className="mt-1 font-mono text-[11.5px] text-faint">
                  .zip / .tar.gz / .tgz / .tar · 最大 200 MB
                </p>
              </div>
            )}

            <Field label="项目名称">
              <Input
                aria-label="项目名称"
                value={projectName}
                disabled={submitting}
                onChange={(event) => setProjectName(event.target.value)}
                placeholder={archiveFile ? deriveArchiveProjectName(archiveFile.name) : "留空则使用文件名"}
              />
            </Field>
          </div>
        ) : null}

        {tab === "folder" ? (
          <div className="space-y-4">
            <input
              ref={folderInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(event) => {
                if (!event.target.files || event.target.files.length === 0) return;
                const picked = collectFolderFromFileList(event.target.files);
                event.target.value = "";
                if (picked.entries.length === 0) {
                  setError("所选目录中未检测到有效源码文件");
                  return;
                }
                if (picked.totalBytes > MAX_UPLOAD_BYTES) {
                  setError(`源码总大小超过上限（最大 ${formatBytes(MAX_UPLOAD_BYTES)}）`);
                  return;
                }
                setError(null);
                setFolderSelection(picked);
              }}
            />

            {folderSelection ? (
              <div className="flex items-center gap-3 rounded-lg border border-line bg-subtle px-3.5 py-3">
                <FolderUp className="size-5 shrink-0 text-muted" />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-mono text-[12.5px] text-ink">{folderSelection.rootName}</p>
                  <p className="mt-0.5 font-mono text-[11.5px] tabular-nums text-faint">
                    {folderSelection.entries.length} 个源码文件 · {formatBytes(folderSelection.totalBytes)}
                    {folderSelection.skippedCount > 0 ? ` · 已跳过 ${folderSelection.skippedCount} 项系统/版本控制元数据` : ""}
                  </p>
                </div>
                <Button
                  size="xs"
                  variant="ghost"
                  icon={<X className="size-3.5" />}
                  disabled={submitting}
                  onClick={() => setFolderSelection(null)}
                >
                  重选
                </Button>
              </div>
            ) : (
              <div
                role="button"
                tabIndex={0}
                onClick={() => folderInputRef.current?.click()}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    folderInputRef.current?.click();
                  }
                }}
                onDragOver={(event) => {
                  event.preventDefault();
                  setFolderDragging(true);
                }}
                onDragLeave={() => setFolderDragging(false)}
                onDrop={(event) => void handleFolderDrop(event)}
                className={cx(
                  "flint-focus flex cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed px-6 py-10 text-center transition-colors duration-150",
                  folderDragging
                    ? "border-ink bg-hover"
                    : "border-line-control bg-subtle hover:border-line-hover hover:bg-hover",
                )}
              >
                <FolderUp className="size-5 text-faint" />
                <p className="mt-2.5 text-[13px] font-medium text-ink">拖入或点击选择本地源码文件夹</p>
                <p className="mt-1 text-[11.5px] text-faint">
                  仅自动忽略 .git 与系统隐藏元数据文件（.DS_Store / Thumbs.db），完整保留目录内容
                </p>
              </div>
            )}

            <Field label="项目名称">
              <Input
                aria-label="项目名称"
                value={projectName}
                disabled={submitting}
                onChange={(event) => setProjectName(event.target.value)}
                placeholder={folderSelection ? folderSelection.rootName : "留空则使用文件夹名"}
              />
            </Field>
          </div>
        ) : null}

        {error ? <ErrorNotice message={error} /> : null}
      </div>
    </Drawer>
  );
}
