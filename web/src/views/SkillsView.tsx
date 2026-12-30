import { useCallback, useEffect, useMemo, useState } from "react";
import { FileText, Plus, Search, Trash2 } from "lucide-react";
import { CodeBlock } from "../components/CodeBlock";
import { MarkdownView } from "../components/MarkdownView";
import { PageHeader } from "../components/ui/PageHeader";
import { Drawer } from "../components/ui/Drawer";
import {
  Button,
  EmptyState,
  ErrorNotice,
  Field,
  IconButton,
  Input,
  Pill,
  SegmentedControl,
  SwitchControl,
  Textarea,
  cx,
} from "../components/ui/primitives";
import { api } from "../lib/api";
import { errorMessage, isAbortError } from "../lib/errors";
import { formatBytes, formatRelative } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { useApp } from "../lib/store";
import type { SkillDetailItem, SkillsResponse } from "../types/contract";

const SLUG_RE = /^[a-z0-9][a-z0-9-_]{0,63}$/;

function isMarkdown(path: string): boolean {
  return path.toLowerCase().endsWith(".md");
}

const FRONTMATTER_KEY_RE = /^\s*[\w.-]+\s*:/;
const FRONTMATTER_CONTINUATION_RE = /^\s{2,}\S/;

function splitFrontmatter(source: string): { fields: string[] | null; body: string } {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  if (lines[0]?.trim() !== "---" || !FRONTMATTER_KEY_RE.test(lines[1] ?? "")) {
    return { fields: null, body: source };
  }

  for (let index = 2; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.trim() === "---") {
      return { fields: lines.slice(1, index), body: lines.slice(index + 1).join("\n") };
    }
    if (line.trim() && !FRONTMATTER_KEY_RE.test(line) && !FRONTMATTER_CONTINUATION_RE.test(line)) {
      return { fields: null, body: source };
    }
  }
  return { fields: null, body: source };
}

function stripFrontmatter(source: string): string {
  const { fields, body } = splitFrontmatter(source);
  return fields ? body : source;
}

function readField(fields: string[], key: string): string {
  const pattern = new RegExp(`^\\s*${key}\\s*:`);
  const index = fields.findIndex((line) => pattern.test(line));
  if (index < 0) return "";
  const parts = [fields[index].replace(pattern, "")];
  for (let cursor = index + 1; cursor < fields.length; cursor += 1) {
    if (!FRONTMATTER_CONTINUATION_RE.test(fields[cursor])) break;
    parts.push(fields[cursor].trim());
  }
  return parts
    .join(" ")
    .trim()
    .replace(/^["']|["']$/g, "");
}

function writeField(fields: string[], key: string, value: string): string[] {
  const next = [...fields];
  const pattern = new RegExp(`^\\s*${key}\\s*:`);
  const index = next.findIndex((line) => pattern.test(line));
  const line = `${key}: ${value.trim()}`;
  if (index < 0) return [line, ...next];
  let end = index + 1;
  while (end < next.length && FRONTMATTER_CONTINUATION_RE.test(next[end])) end += 1;
  next.splice(index, end - index, line);
  return next;
}

function composeSource(
  fields: string[] | null,
  body: string,
  name: string,
  description: string,
): string {
  const trimmedBody = body.replace(/^\n+/, "");
  if (fields) {
    return ["---", ...writeField(writeField(fields, "name", name), "description", description), "---", "", trimmedBody].join(
      "\n",
    );
  }
  const created = [
    ...(name.trim() ? [`name: ${name.trim()}`] : []),
    ...(description.trim() ? [`description: ${description.trim()}`] : []),
  ];
  if (created.length === 0) return trimmedBody;
  return ["---", ...created, "---", "", trimmedBody].join("\n");
}

interface EditorState {
  fields: string[] | null;
  name: string;
  description: string;
  body: string;
  raw: string;
}

function editorFromSource(source: string): EditorState {
  const { fields, body } = splitFrontmatter(source);
  return {
    fields,
    name: fields ? readField(fields, "name") : "",
    description: fields ? readField(fields, "description") : "",
    body,
    raw: source,
  };
}

export function SkillsView() {
  const { state, actions } = useApp();
  const { t } = useI18n();
  const [data, setData] = useState<SkillsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const activeSlug = state.activeSkillSlug;
  const [activeFile, setActiveFile] = useState("SKILL.md");
  const [content, setContent] = useState<string | null>(null);
  const [contentLoading, setContentLoading] = useState(false);
  const [contentError, setContentError] = useState<string | null>(null);
  const [mode, setMode] = useState<"preview" | "edit">("preview");
  const [rawMode, setRawMode] = useState(false);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [creating, setCreating] = useState(false);
  const [slugDraft, setSlugDraft] = useState("");
  const [newContent, setNewContent] = useState(() => t("skills.newTemplate"));
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => {
    setConfirmDelete(false);
    setMode("preview");
    setEditor(null);
    setActiveFile("SKILL.md");
  }, [activeSlug]);
  const [dirsOpen, setDirsOpen] = useState(false);
  const [dirDraft, setDirDraft] = useState("");
  const [importOpen, setImportOpen] = useState(false);
  const [urlDraft, setUrlDraft] = useState("");
  const [importSlug, setImportSlug] = useState("");
  const [token, setToken] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    api
      .getSkills(controller.signal)
      .then((response) => {
        setData(response);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (isAbortError(cause)) return;
        setError(errorMessage(cause));
        setLoading(false);
      });
    return () => controller.abort();
  }, [token]);

  const skills = data?.skills ?? [];

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return skills;
    return skills.filter(
      (skill) =>
        skill.name.toLowerCase().includes(needle) || skill.description.toLowerCase().includes(needle),
    );
  }, [skills, query]);

  const active: SkillDetailItem | null = useMemo(
    () => skills.find((skill) => skill.slug === activeSlug) ?? null,
    [skills, activeSlug],
  );

  useEffect(() => {
    if (creating || skills.length === 0) return;
    if (activeSlug && skills.some((skill) => skill.slug === activeSlug)) return;
    actions.selectSkill(skills[0].slug, { replace: true });
    setActiveFile("SKILL.md");
    setMode("preview");
  }, [skills, activeSlug, creating, actions]);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setContentLoading(true);
    setContentError(null);
    setContent(null);
    const full = activeFile === "SKILL.md" ? active.entryFile : `${active.id}/${activeFile}`;
    api
      .readSkillFile(full, controller.signal)
      .then((file) => {
        setContent(file.content);
        setContentLoading(false);
      })
      .catch((cause: unknown) => {
        if (isAbortError(cause)) return;
        setContentError(errorMessage(cause));
        setContentLoading(false);
      });
    return () => controller.abort();
  }, [active, activeFile]);

  const select = (skill: SkillDetailItem) => {
    setCreating(false);
    setMode("preview");
    setEditor(null);
    setConfirmDelete(false);
    setFormError(null);
    actions.selectSkill(skill.slug);
    setActiveFile("SKILL.md");
  };

  const draftContent = editor
    ? rawMode ? editor.raw : composeSource(editor.fields, editor.body, editor.name, editor.description)
    : null;

  const enterEdit = () => {
    if (!editor) {
      setEditor(editorFromSource(content ?? ""));
      setRawMode(false);
    }
    setMode("edit");
  };

  const toggle = async (skill: SkillDetailItem) => {
    if (!data) return;
    const disabled = new Set(data.disabledSkills);
    if (skill.enabled) disabled.add(skill.slug);
    else {
      disabled.delete(skill.slug);
      disabled.delete(skill.id);
      disabled.delete(skill.name);
    }
    try {
      setData(await api.updateSkillsSettings({ disabledSkills: [...disabled] }));
    } catch (cause) {
      actions.notify("danger", t("skills.toast.updateFailed"), errorMessage(cause));
    }
  };

  const startCreate = () => {
    setCreating(true);
    setMode("preview");
    setEditor(null);
    setConfirmDelete(false);
    setSlugDraft("");
    setNewContent(t("skills.newTemplate"));
    setFormError(null);
  };

  const saveNew = async () => {
    const slug = slugDraft.trim();
    if (!SLUG_RE.test(slug)) {
      setFormError(t("skills.err.invalidSlug"));
      return;
    }
    if (skills.some((skill) => skill.slug === slug)) {
      setFormError(t("skills.err.duplicateSlug"));
      return;
    }
    setBusy(true);
    try {
      const response = await api.saveSkill({ slug, content: newContent });
      setData(response);
      setCreating(false);
      const created = response.skills.find((skill) => skill.slug === slug);
      setQuery("");
      if (created) select(created);
      actions.notify("ok", t("skills.toast.created"), slug);
    } catch (cause) {
      setFormError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const saveEdit = async () => {
    if (!active || draftContent === null) return;
    setBusy(true);
    try {
      const response = await api.saveSkill({ slug: active.slug, content: draftContent });
      setData(response);
      setMode("preview");
      setEditor(null);
      setContent(draftContent);
      actions.notify("ok", t("skills.toast.saved"), active.slug);
    } catch (cause) {
      actions.notify("danger", t("providers.toast.saveFailed"), errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!active) return;
    setBusy(true);
    try {
      const response = await api.deleteSkill(active.slug);
      setData(response);
      actions.selectSkill(response.skills[0]?.slug ?? null, { replace: true });
      setActiveFile("SKILL.md");
      setMode("preview");
      setEditor(null);
      setConfirmDelete(false);
      actions.notify("ok", t("skills.toast.deleted"), active.slug);
    } catch (cause) {
      actions.notify("danger", t("skills.toast.deleteFailed"), errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const addDir = useCallback(async () => {
    if (!data) return;
    const value = dirDraft.trim();
    if (!value || data.skillsDirs.includes(value)) return;
    try {
      setData(await api.updateSkillsSettings({ skillsDirs: [...data.skillsDirs, value] }));
      setDirDraft("");
    } catch (cause) {
      actions.notify("danger", t("skills.toast.addDirFailed"), errorMessage(cause));
    }
  }, [data, dirDraft, actions, t]);

  const removeDir = async (dir: string) => {
    if (!data) return;
    try {
      setData(await api.updateSkillsSettings({ skillsDirs: data.skillsDirs.filter((item) => item !== dir) }));
    } catch (cause) {
      actions.notify("danger", t("skills.toast.removeDirFailed"), errorMessage(cause));
    }
  };

  const importUrl = async () => {
    const url = urlDraft.trim();
    if (!url) return;
    setBusy(true);
    try {
      const response = await api.importSkillUrl({ url, slug: importSlug.trim() || undefined });
      setData(response);
      setQuery("");
      setImportOpen(false);
      setUrlDraft("");
      setImportSlug("");
      actions.notify("ok", t("skills.toast.imported"));
    } catch (cause) {
      actions.notify("danger", t("skills.toast.importFailed"), errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  const files = active?.files ?? [];
  const editableFile = Boolean(active?.editable) && activeFile === "SKILL.md";

  return (
    <>
      <PageHeader title={t("nav.skills")} />

      <div className="flex min-h-0 flex-1">
        <aside className="flex w-[300px] shrink-0 flex-col border-r border-line">
          <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-3">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint" />
              <Input
                aria-label={t("skills.searchPlaceholder")}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("skills.searchPlaceholder")}
                className="h-8 pl-8"
              />
            </div>
            <Button size="sm" icon={<Plus className="size-3.5" />} disabled={creating || busy} onClick={startCreate}>
              {t("skills.new")}
            </Button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            {loading && skills.length === 0 ? (
              <div className="space-y-1.5 p-3">
                {Array.from({ length: 4 }, (_, index) => (
                  <div key={index} className="h-14 w-full animate-pulse rounded-lg bg-hover" />
                ))}
              </div>
            ) : error ? (
              <ErrorNotice message={error} onRetry={() => setToken((current) => current + 1)} className="m-3" />
            ) : filtered.length === 0 ? (
              <p className="px-4 py-10 text-center text-[12.5px] text-faint">
                {query.trim() ? t("skills.noMatches") : t("skills.empty")}
              </p>
            ) : (
              <ul className="p-1.5">
                {filtered.map((skill) => {
                  const selected = skill.id === active?.id && !creating;
                  return (
                    <li
                      key={skill.id}
                      className={cx(
                        "flex items-start gap-3 rounded-lg px-3 py-3 transition-colors duration-150",
                        selected ? "bg-active" : "hover:bg-hover",
                      )}
                    >
                      <button
                        type="button"
                        onClick={() => { if (!selected) select(skill); }}
                        aria-current={selected ? "true" : undefined}
                        className="flint-focus-inset min-w-0 flex-1 text-left"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="truncate text-[13px] font-medium text-ink">{skill.name}</span>
                          <Pill tone="neutral" className="shrink-0">
                            {skill.source === "managed" ? t("skills.source.managed") : t("skills.source.external")}
                          </Pill>
                        </span>
                        <span className="mt-1 block truncate text-[12px] text-muted">{skill.description}</span>
                      </button>
                      <SwitchControl
                        checked={skill.enabled}
                        onChange={() => void toggle(skill)}
                        label={t("skills.enableAria", { name: skill.name })}
                        size="sm"
                        className="mt-0.5"
                      />
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          <div className="flex shrink-0 items-center justify-between gap-2 border-t border-line p-2">
            <Button size="sm" variant="ghost" onClick={() => setImportOpen(true)}>
              {t("skills.importUrl.open")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setDirsOpen(true)}>
              {t("skills.externalDirs.open")}
            </Button>
          </div>
        </aside>

        <div className="flex min-w-0 flex-1 flex-col">
          {creating ? (
            <>
              <div className="flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-line px-6">
                <h2 className="text-[13.5px] font-medium text-ink">{t("skills.new")}</h2>
                <div className="flex items-center gap-2">
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => setCreating(false)}>
                    {t("action.cancel")}
                  </Button>
                  <Button size="sm" variant="primary" loading={busy} onClick={() => void saveNew()}>
                    {t("action.save")}
                  </Button>
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
                <div className="max-w-[420px]">
                  <Field label={t("skills.field.slug")}>
                    <Input
                      aria-label={t("skills.field.slug")}
                      value={slugDraft}
                      onChange={(event) => setSlugDraft(event.target.value)}
                      placeholder="my-skill"
                      className="font-mono text-[12.5px]"
                      spellCheck={false}
                    />
                  </Field>
                </div>
                {formError ? <ErrorNotice message={formError} className="mt-3 max-w-[420px]" /> : null}
                <Textarea
                  aria-label={t("skills.field.contentAria")}
                  value={newContent}
                  onChange={(event) => setNewContent(event.target.value)}
                  className="mt-4 min-h-[420px] font-mono text-[12.5px]"
                  spellCheck={false}
                />
              </div>
            </>
          ) : active ? (
            <>
              <div className="flex h-[52px] shrink-0 items-center justify-between gap-3 border-b border-line px-6">
                <div className="flex min-w-0 items-center gap-3">
                  <h2 className="truncate text-[15px] font-semibold tracking-[-0.01em] text-ink">{active.name}</h2>
                  <div className="flint-scrollbar-none flex min-w-0 items-center gap-1 overflow-x-auto">
                    {(files.includes("SKILL.md") ? files : ["SKILL.md", ...files]).map((file) => (
                      <button
                        key={file}
                        type="button"
                        aria-current={file === activeFile ? "true" : undefined}
                        onClick={() => {
                          if (file === activeFile) return;
                          setActiveFile(file);
                          setMode("preview");
                          setEditor(null);
                          setConfirmDelete(false);
                        }}
                        className={cx(
                          "flint-focus shrink-0 rounded-md px-2 py-1 font-mono text-[11.5px] transition-colors duration-150",
                          file === activeFile ? "bg-active text-ink" : "text-faint hover:text-ink",
                        )}
                      >
                        {file}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {editableFile && content !== null && !contentLoading ? (
                    <>
                      <SegmentedControl
                        ariaLabel={t("skills.mode.aria")}
                        value={mode}
                        onChange={(next) => {
                          if (next === mode) return;
                          if (next === "edit") enterEdit();
                          else setMode("preview");
                        }}
                        options={[
                          { id: "preview", label: t("skills.mode.preview") },
                          { id: "edit", label: t("action.edit") },
                        ]}
                      />
                      {mode === "edit" ? (
                        <Button size="sm" variant="primary" loading={busy} onClick={() => void saveEdit()}>
                          {t("action.save")}
                        </Button>
                      ) : null}
                    </>
                  ) : null}
                  {active.editable ? (
                    confirmDelete ? (
                      <>
                        <Button size="sm" variant="danger" loading={busy} onClick={() => void remove()}>
                          {t("providers.confirmDelete")}
                        </Button>
                        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirmDelete(false)}>
                          {t("action.cancel")}
                        </Button>
                      </>
                    ) : (
                      <IconButton
                        label={t("skills.deleteAria", { name: active.name })}
                        size="sm"
                        onClick={() => setConfirmDelete(true)}
                      >
                        <Trash2 className="size-4" />
                      </IconButton>
                    )
                  ) : null}
                </div>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
                {contentLoading ? (
                  <div className="space-y-2">
                    <div className="h-4 w-2/3 animate-pulse rounded bg-hover" />
                    <div className="h-4 w-1/2 animate-pulse rounded bg-hover" />
                    <div className="h-32 w-full animate-pulse rounded bg-hover" />
                  </div>
                ) : contentError ? (
                  <ErrorNotice message={contentError} />
                ) : mode === "edit" && editor ? (
                  <div className="max-w-[920px]">
                    <SegmentedControl
                      ariaLabel={t("skills.editorMode.aria")}
                      value={rawMode ? "raw" : "structured"}
                      onChange={(next) => {
                        const wantRaw = next === "raw";
                        if (wantRaw === rawMode) return;
                        if (wantRaw) {
                          setEditor((current) =>
                            current
                              ? {
                                  ...current,
                                  raw: composeSource(current.fields, current.body, current.name, current.description),
                                }
                              : current,
                          );
                        } else {
                          setEditor((current) => (current ? editorFromSource(current.raw) : current));
                        }
                        setRawMode(wantRaw);
                      }}
                      options={[
                        { id: "structured", label: t("skills.editorMode.structured") },
                        { id: "raw", label: t("skills.editorMode.raw") },
                      ]}
                    />

                    {rawMode ? (
                      <Textarea
                        aria-label={t("skills.field.contentAria")}
                        value={editor.raw}
                        onChange={(event) => setEditor({ ...editor, raw: event.target.value })}
                        className="mt-4 min-h-[520px] font-mono text-[12.5px]"
                        spellCheck={false}
                      />
                    ) : (
                      <>
                        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
                          <Field label={t("skills.field.name")}>
                            <Input
                              aria-label={t("skills.field.nameAria")}
                              value={editor.name}
                              onChange={(event) => setEditor({ ...editor, name: event.target.value })}
                            />
                          </Field>
                          <Field label={t("skills.field.description")}>
                            <Input
                              aria-label={t("skills.field.descriptionAria")}
                              value={editor.description}
                              onChange={(event) => setEditor({ ...editor, description: event.target.value })}
                            />
                          </Field>
                        </div>

                        <div className="mt-4">
                          <span className="text-[12.5px] font-medium text-muted">{t("skills.field.body")}</span>
                          <Textarea
                            aria-label={t("skills.field.bodyAria")}
                            value={editor.body}
                            onChange={(event) => setEditor({ ...editor, body: event.target.value })}
                            className="mt-1.5 min-h-[420px] font-mono text-[12.5px]"
                            spellCheck={false}
                          />
                        </div>
                      </>
                    )}
                  </div>
                ) : isMarkdown(activeFile) ? (
                  <div className="max-w-[920px]">
                    <MarkdownView content={stripFrontmatter(draftContent ?? content ?? "")} />
                  </div>
                ) : (
                  <CodeBlock code={content ?? ""} language={activeFile} maxHeightClass="max-h-[640px]" />
                )}

                {content !== null && mode === "preview" ? (
                  <p className="mt-4 font-mono text-[11px] text-faint">
                    {formatBytes(active.sizeBytes)} · {formatRelative(active.updatedAt)}
                  </p>
                ) : null}
              </div>
            </>
          ) : !loading && !error && skills.length === 0 ? (
            <div className="flex min-h-0 flex-1 items-center justify-center">
              <EmptyState
                icon={<FileText className="size-6" />}
                title={t("skills.empty")}
                description={t("skills.emptyDescription")}
              />
            </div>
          ) : null}
        </div>
      </div>

      <Drawer open={dirsOpen} onClose={() => setDirsOpen(false)} title={t("skills.externalDirs.title")} widthClass="max-w-md">
        <div className="px-5 py-4">
          <div className="flex items-center gap-2">
            <Input
              aria-label={t("skills.externalDirs.inputAria")}
              value={dirDraft}
              onChange={(event) => setDirDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void addDir();
                }
              }}
              placeholder={t("skills.externalDirs.inputPlaceholder")}
              className="font-mono text-[12.5px]"
              spellCheck={false}
            />
            <Button disabled={!dirDraft.trim()} onClick={() => void addDir()}>
              {t("providers.models.add")}
            </Button>
          </div>

          {data && data.skillsDirs.length > 0 ? (
            <ul className="mt-4 divide-y divide-line border-t border-line">
              {data.skillsDirs.map((dir, index) => (
                <li key={dir} className="flex items-center justify-between gap-3 py-2.5">
                  <span className="min-w-0 truncate font-mono text-[12px] text-ink">
                    {t("skills.externalDirs.item", { index: index + 1 })}
                  </span>
                  <IconButton
                    label={t("skills.externalDirs.removeAria", { index: index + 1 })}
                    size="sm"
                    onClick={() => void removeDir(dir)}
                  >
                    <Trash2 className="size-3.5" />
                  </IconButton>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-4 text-[12.5px] text-faint">{t("skills.externalDirs.empty")}</p>
          )}
        </div>
      </Drawer>

      <Drawer open={importOpen} busy={busy} onClose={() => setImportOpen(false)} title={t("skills.importUrl.title")} widthClass="max-w-md">
        <div className="space-y-4 px-5 py-4">
          <Field label={t("skills.importUrl.urlLabel")}>
            <Input
              aria-label={t("skills.importUrl.urlLabel")}
              value={urlDraft}
              onChange={(event) => setUrlDraft(event.target.value)}
              placeholder="https://github.com/owner/repo/blob/main/SKILL.md"
              className="font-mono text-[12.5px]"
              spellCheck={false}
            />
          </Field>
          <Field label={t("skills.importUrl.slugLabel")}>
            <Input
              aria-label={t("skills.field.slug")}
              value={importSlug}
              onChange={(event) => setImportSlug(event.target.value)}
              className="font-mono text-[12.5px]"
              spellCheck={false}
            />
          </Field>
          <Button variant="primary" loading={busy} disabled={!urlDraft.trim()} onClick={() => void importUrl()}>
            {t("skills.importUrl.submit")}
          </Button>
        </div>
      </Drawer>
    </>
  );
}
