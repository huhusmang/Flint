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
import { useI18n } from "../lib/i18n";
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
  const { t } = useI18n();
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
      setError(t("drawer.import.errArchiveFormat"));
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      setError(t("drawer.import.errFileTooLarge", { max: formatBytes(MAX_UPLOAD_BYTES) }));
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
        setError(t("drawer.import.errDropNoFiles"));
        return;
      }
      if (picked.totalBytes > MAX_UPLOAD_BYTES) {
        setError(t("drawer.import.errFolderTooLarge", { max: formatBytes(MAX_UPLOAD_BYTES) }));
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
      let toastTitle = t("drawer.import.toastImported");
      let toastDetail: string | undefined;
      if (tab === "git") {
        const cleanUrl = repoUrl.trim();
        if (!cleanUrl) {
          setError(t("drawer.import.errMissingGitUrl"));
          setSubmitting(false);
          return;
        }
        setStageLabel(t("drawer.import.stageCloning"));
        const result = await api.importGitProject({
          repoUrl: cleanUrl,
          branch: branch.trim() || undefined,
          name: projectName.trim() || undefined,
          token: token.trim() || undefined,
        });
        project = result.project;
        if (result.alreadyExisted) {
          if (result.switched && result.branch) {
            toastTitle = t("drawer.import.toastExistsSwitched", { branch: result.branch });
            toastDetail = result.currentCommit ? shortId(result.currentCommit, 8) : undefined;
          } else {
            toastTitle = result.updated
              ? project.gitBranch
                ? t("drawer.import.toastExistsSyncedBranch", { branch: project.gitBranch })
                : t("drawer.import.toastExistsSyncedLatest")
              : project.gitBranch
                ? t("drawer.import.toastExistsUpToDateBranch", { branch: project.gitBranch })
                : t("drawer.import.toastExistsUpToDate");
            if (result.updated && result.previousCommit && result.currentCommit) {
              toastDetail = `${shortId(result.previousCommit, 8)} → ${shortId(result.currentCommit, 8)}`;
            } else if (result.currentCommit) {
              toastDetail = shortId(result.currentCommit, 8);
            }
          }
        }
      } else if (tab === "archive") {
        if (!archiveFile) {
          setError(t("drawer.import.errSelectArchive"));
          setSubmitting(false);
          return;
        }
        setStageLabel(t("drawer.import.stageUploading"));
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
          setError(t("drawer.import.errSelectFolder"));
          setSubmitting(false);
          return;
        }
        setStageLabel(t("drawer.import.stagePacking"));
        const zipBlob = await buildZipFromEntries(folderSelection.entries);
        if (zipBlob.size > MAX_UPLOAD_BYTES) {
          setError(t("drawer.import.errPackedTooLarge", { max: formatBytes(MAX_UPLOAD_BYTES) }));
          setSubmitting(false);
          setStageLabel(null);
          return;
        }
        setStageLabel(t("drawer.import.stageUploading"));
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
      title={t("action.importProject")}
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
                  <ProgressBar ratio={uploadPercent / 100} label={t("drawer.import.uploadProgress")} />
                ) : null}
              </div>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button variant="ghost" onClick={onClose} disabled={submitting}>
              {t("action.cancel")}
            </Button>
            <Button
              variant="primary"
              loading={submitting}
              disabled={!canSubmit}
              onClick={() => void submit()}
            >
              {tab === "git" ? t("drawer.import.submitGit") : t("drawer.import.submitUpload")}
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-4 px-5 py-4">
        <SegmentedControl
          ariaLabel={t("drawer.import.methodAria")}
          value={tab}
          onChange={switchTab}
          fullWidth
          options={[
            { id: "git", label: t("projectSource.git") },
            { id: "archive", label: t("drawer.import.tabArchive") },
            { id: "folder", label: t("drawer.import.tabFolder") },
          ]}
        />

        {tab === "git" ? (
          <div className="space-y-4">
            <Field label={t("drawer.import.repoUrlLabel")}>
              <Input
                aria-label={t("drawer.import.repoUrlAria")}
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
              <Field label={t("drawer.import.branchLabel")}>
                <div className="relative">
                  <GitBranch className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint" />
                  <Input
                    aria-label={t("drawer.import.branchLabel")}
                    value={branch}
                    disabled={submitting}
                    onChange={(event) => setBranch(event.target.value)}
                    placeholder={t("drawer.common.defaultBranch")}
                    className="pl-8 font-mono text-[12.5px]"
                    spellCheck={false}
                  />
                </div>
              </Field>
              <Field label={t("drawer.import.projectNameLabel")}>
                <Input
                  aria-label={t("drawer.import.projectNameLabel")}
                  value={projectName}
                  disabled={submitting}
                  onChange={(event) => setProjectName(event.target.value)}
                  placeholder={t("drawer.import.projectNameGitPlaceholder")}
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
                {t("drawer.import.tokenLabel")}
              </button>
              {showToken ? (
                <div className="mt-2.5">
                  <Input
                    aria-label={t("drawer.import.tokenLabel")}
                    type="password"
                    value={token}
                    disabled={submitting}
                    onChange={(event) => setToken(event.target.value)}
                    placeholder={t("drawer.import.tokenPlaceholder")}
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
                  {t("drawer.import.remove")}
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
                <p className="mt-2.5 text-[13px] font-medium text-ink">{t("drawer.import.dropArchiveTitle")}</p>
                <p className="mt-1 font-mono text-[11.5px] text-faint">
                  {t("drawer.import.dropArchiveHint")}
                </p>
              </div>
            )}

            <Field label={t("drawer.import.projectNameLabel")}>
              <Input
                aria-label={t("drawer.import.projectNameLabel")}
                value={projectName}
                disabled={submitting}
                onChange={(event) => setProjectName(event.target.value)}
                placeholder={
                  archiveFile
                    ? deriveArchiveProjectName(archiveFile.name)
                    : t("drawer.import.projectNameArchivePlaceholder")
                }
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
                  setError(t("drawer.import.errSelectNoFiles"));
                  return;
                }
                if (picked.totalBytes > MAX_UPLOAD_BYTES) {
                  setError(t("drawer.import.errFolderTooLarge", { max: formatBytes(MAX_UPLOAD_BYTES) }));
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
                    {t("projectSource.fileCount", { count: folderSelection.entries.length })} · {formatBytes(folderSelection.totalBytes)}
                    {folderSelection.skippedCount > 0
                      ? ` · ${t("drawer.import.skippedMeta", { count: folderSelection.skippedCount })}`
                      : ""}
                  </p>
                </div>
                <Button
                  size="xs"
                  variant="ghost"
                  icon={<X className="size-3.5" />}
                  disabled={submitting}
                  onClick={() => setFolderSelection(null)}
                >
                  {t("drawer.import.reselect")}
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
                <p className="mt-2.5 text-[13px] font-medium text-ink">{t("drawer.import.dropFolderTitle")}</p>
                <p className="mt-1 text-[11.5px] text-faint">
                  {t("drawer.import.dropFolderHint")}
                </p>
              </div>
            )}

            <Field label={t("drawer.import.projectNameLabel")}>
              <Input
                aria-label={t("drawer.import.projectNameLabel")}
                value={projectName}
                disabled={submitting}
                onChange={(event) => setProjectName(event.target.value)}
                placeholder={
                  folderSelection
                    ? folderSelection.rootName
                    : t("drawer.import.projectNameFolderPlaceholder")
                }
              />
            </Field>
          </div>
        ) : null}

        {error ? <ErrorNotice message={error} /> : null}
      </div>
    </Drawer>
  );
}
