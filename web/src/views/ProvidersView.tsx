import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { PageHeader } from "../components/ui/PageHeader";
import { PopoverMenu, PopoverPill, type PopoverGroup } from "../components/ui/PopoverMenu";
import {
  Button,
  ErrorNotice,
  Field,
  IconButton,
  Input,
  Pill,
  Skeleton,
  SwitchControl,
  cx,
} from "../components/ui/primitives";
import { api } from "../lib/api";
import { errorMessage, isAbortError, upstreamDetail } from "../lib/errors";
import { formatDateTime } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { useApp } from "../lib/store";
import type {
  PricingCatalogStatus,
  ProviderCatalogItem,
  ProviderProfileWithStatus,
  SaveProviderProfileInput,
} from "../types/contract";

interface Draft extends ProviderProfileWithStatus {
  apiKey?: string;
  clearStoredApiKey?: boolean;
}

function toInput(draft: Draft): SaveProviderProfileInput {
  const input: SaveProviderProfileInput = {
    id: draft.id,
    name: draft.name,
    provider: draft.provider,
    api: draft.api,
    baseUrl: draft.baseUrl,
    apiKeyEnv: draft.apiKeyEnv,
    models: draft.models,
    family: draft.family,
    enabled: draft.enabled,
  };
  if (draft.apiKey && draft.apiKey.trim()) input.apiKey = draft.apiKey.trim();
  if (draft.clearStoredApiKey) input.clearStoredApiKey = true;
  return input;
}

function settingsSignature(item: ProviderProfileWithStatus): string {
  return JSON.stringify([item.name, item.api ?? "openai-completions", item.baseUrl ?? "", item.apiKeyEnv]);
}

type TestState =
  | { ok: true; latencyMs: number }
  | { ok: false; kind: "upstream"; detail?: string }
  | { ok: false; kind: "error"; cause: unknown };

export function ProvidersView() {
  const { state, actions } = useApp();
  const { t } = useI18n();
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [catalog, setCatalog] = useState<ProviderCatalogItem[]>([]);
  const activeId = state.activeProviderId;
  const activeIdRef = useRef<string | null>(activeId);
  activeIdRef.current = activeId;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedSignatures, setSavedSignatures] = useState<Record<string, string>>({});

  const [providerQuery, setProviderQuery] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestState | null>(null);
  const [modelTests, setModelTests] = useState<Record<string, TestState>>({});
  const [testingModel, setTestingModel] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [upstream, setUpstream] = useState<string[]>([]);
  const [upstreamQuery, setUpstreamQuery] = useState("");
  const [modelQuery, setModelQuery] = useState("");
  const [modelDraft, setModelDraft] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => setConfirmDelete(false), [activeId]);
  const [token, setToken] = useState(0);
  const [pricing, setPricing] = useState<PricingCatalogStatus | null>(null);
  const [syncingPricing, setSyncingPricing] = useState(false);

  const applyResponse = useCallback((response: { providers: Draft[]; catalog: ProviderCatalogItem[] }) => {
    setDrafts(response.providers);
    setCatalog(response.catalog);
    setSavedSignatures(
      Object.fromEntries(response.providers.map((item) => [item.id, settingsSignature(item)])),
    );
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    api
      .getProviders(controller.signal)
      .then((response) => {
        applyResponse(response);
        const current = activeIdRef.current;
        if (!current || !response.providers.some((item) => item.id === current)) {
          const fallback = response.providers[0]?.id ?? null;
          if (fallback) actions.selectProvider(fallback, { replace: true });
        }
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (isAbortError(cause)) return;
        setError(errorMessage(cause));
        setLoading(false);
      });
    return () => controller.abort();
  }, [token, applyResponse]);

  const active = useMemo(() => drafts.find((item) => item.id === activeId) ?? null, [drafts, activeId]);

  useEffect(() => {
    const controller = new AbortController();
    api
      .getPricingStatus(controller.signal)
      .then(setPricing)
      .catch((cause: unknown) => {
        if (isAbortError(cause)) return;
        setPricing(null);
      });
    return () => controller.abort();
  }, []);

  const syncPricing = async () => {
    setSyncingPricing(true);
    try {
      const status = await api.syncPricing();
      setPricing(status);
      actions.notify(
        "ok",
        t("providers.toast.pricingSynced"),
        t("providers.toast.pricingSyncedDetail", {
          providers: status.providerCount,
          models: status.modelCount,
        }),
      );
    } catch (cause) {
      actions.notify("danger", t("providers.toast.pricingSyncFailed"), errorMessage(cause));
    } finally {
      setSyncingPricing(false);
    }
  };

  const isCustom = useCallback(
    (item: Draft) =>
      !catalog.some((entry) => entry.provider.toLowerCase() === item.provider.toLowerCase()) ||
      item.id.toLowerCase() !== item.provider.toLowerCase(),
    [catalog],
  );

  const select = useCallback(
    (id: string) => {
      const next = drafts.find((item) => item.id === id);
      actions.selectProvider(id);
      setTestResult(null);
      setModelTests({});
      setFetchError(null);
      setUpstream([]);
      setUpstreamQuery("");
      setModelQuery("");
      setModelDraft("");
      setShowKey(false);
      setConfirmDelete(false);
      setAdvancedOpen(next ? isCustom(next) : false);
    },
    [drafts, isCustom, actions],
  );

  const persist = useCallback(
    async (previous: Draft[], next: Draft[], okTitle: string) => {
      setSaving(true);
      try {
        const response = await api.saveProviders(next.map(toInput));
        applyResponse(response);
        actions.notify("ok", okTitle);
        return true;
      } catch (cause) {
        setDrafts(previous);
        actions.notify("danger", t("providers.toast.saveFailed"), errorMessage(cause));
        return false;
      } finally {
        setSaving(false);
      }
    },
    [actions, applyResponse, t],
  );

  const patch = useCallback((id: string, next: Partial<Draft>) => {
    setDrafts((current) => current.map((item) => (item.id === id ? { ...item, ...next } : item)));
  }, []);

  const saveKey = async () => {
    if (!active) return;
    const ok = await persist(drafts, drafts, t("providers.toast.keySaved"));
    if (ok) setShowKey(false);
  };

  const clearKey = async () => {
    if (!active) return;
    const next = drafts.map((item) =>
      item.id === active.id ? { ...item, apiKey: undefined, clearStoredApiKey: true } : item,
    );
    setDrafts(next);
    await persist(drafts, next, t("providers.toast.keyCleared"));
  };

  const saveSettings = async () => {
    await persist(drafts, drafts, t("providers.toast.settingsSaved"));
  };

  const toggleEnabled = async (item: Draft) => {
    const next = drafts.map((draft) => (draft.id === item.id ? { ...draft, enabled: !draft.enabled } : draft));
    setDrafts(next);
    const enabled = next.find((draft) => draft.id === item.id)?.enabled ?? false;
    await persist(drafts, next, enabled ? t("providers.toast.enabled") : t("providers.toast.disabled"));
  };

  const addModel = async (model: string) => {
    if (!active) return;
    const value = model.trim();
    if (!value || active.models.includes(value)) return;
    const next = drafts.map((item) =>
      item.id === active.id ? { ...item, models: [...item.models, value] } : item,
    );
    setDrafts(next);
    await persist(drafts, next, t("providers.toast.modelAdded", { model: value }));
  };

  const removeModel = async (model: string) => {
    if (!active) return;
    const next = drafts.map((item) =>
      item.id === active.id ? { ...item, models: item.models.filter((entry) => entry !== model) } : item,
    );
    setDrafts(next);
    setModelTests((current) => {
      const rest = { ...current };
      delete rest[model];
      return rest;
    });
    await persist(drafts, next, t("providers.toast.modelRemoved", { model }));
  };

  const addCustomProvider = async () => {
    const provider = "openai-compatible";
    const id = `${provider}-${Date.now().toString(36)}`;
    const next: Draft = {
      id,
      name: t("providers.customDefaultName"),
      provider,
      api: "openai-completions",
      baseUrl: "",
      apiKeyEnv: "",
      models: [],
      enabled: true,
      hasApiKey: false,
      apiKeySource: "none",
    };
    const list = [...drafts, next];
    setDrafts(list);
    const ok = await persist(drafts, list, t("providers.toast.customAdded"));
    if (ok) {
      setProviderQuery("");
      select(id);
      setAdvancedOpen(true);
    }
  };

  const removeProvider = async () => {
    if (!active) return;
    const next = drafts.filter((item) => item.id !== active.id);
    setDrafts(next);
    actions.selectProvider(next[0]?.id ?? null, { replace: true });
    setConfirmDelete(false);
    await persist(drafts, next, t("providers.toast.removed", { name: active.name }));
  };

  const formatTestState = (res: TestState): string => {
    if (res.ok) return t("providers.test.ok", { ms: res.latencyMs });
    if (res.kind === "upstream") {
      return t("providers.test.fail", {
        detail: upstreamDetail(res.detail, t("providers.test.failFallback")),
      });
    }
    return errorMessage(res.cause);
  };

  const test = async (model: string, scope: "connection" | "model") => {
    if (!active || !model) return;
    if (scope === "connection") setTesting(true);
    else setTestingModel(model);
    const write = (state: TestState) => {
      if (activeIdRef.current !== active.id) return;
      if (scope === "connection") setTestResult(state);
      else setModelTests((current) => ({ ...current, [model]: state }));
    };
    try {
      const result = await api.testProvider({
        providerId: active.id,
        provider: active.provider,
        model,
        api: active.api,
        baseUrl: active.baseUrl,
        apiKeyEnv: active.apiKeyEnv,
        apiKey: active.apiKey,
      });
      write(
        result.ok
          ? { ok: true, latencyMs: result.latencyMs }
          : { ok: false, kind: "upstream", detail: result.detail },
      );
    } catch (cause) {
      write({ ok: false, kind: "error", cause });
    } finally {
      setTesting(false);
      setTestingModel(null);
    }
  };

  const fetchModels = async () => {
    if (!active) return;
    setFetching(true);
    setFetchError(null);
    try {
      const result = await api.fetchProviderModels({
        providerId: active.id,
        provider: active.provider,
        api: active.api,
        baseUrl: active.baseUrl,
        apiKeyEnv: active.apiKeyEnv,
        apiKey: active.apiKey,
      });
      if (activeIdRef.current !== active.id) return;
      if (result.ok) setUpstream(result.models);
      else setFetchError(upstreamDetail(result.detail, t("providers.fetch.failFallback")));
    } catch (cause) {
      if (activeIdRef.current === active.id) setFetchError(errorMessage(cause));
    } finally {
      setFetching(false);
    }
  };

  const providerGroups = useMemo(() => {
    const needle = providerQuery.trim().toLowerCase();
    const matches = needle
      ? drafts.filter(
          (item) =>
            item.name.toLowerCase().includes(needle) || item.provider.toLowerCase().includes(needle),
        )
      : drafts;
    return {
      enabled: matches.filter((item) => item.enabled),
      others: matches.filter((item) => !item.enabled),
    };
  }, [drafts, providerQuery]);

  const visibleModels = useMemo(() => {
    if (!active) return [];
    const needle = modelQuery.trim().toLowerCase();
    if (!needle) return active.models;
    return active.models.filter((model) => model.toLowerCase().includes(needle));
  }, [active, modelQuery]);

  const visibleUpstream = useMemo(() => {
    const needle = upstreamQuery.trim().toLowerCase();
    if (!needle) return upstream;
    return upstream.filter((model) => model.toLowerCase().includes(needle));
  }, [upstream, upstreamQuery]);

  const protocolGroups = useMemo<PopoverGroup[]>(
    () => [
      {
        id: "api",
        items: [
          {
            id: "openai-completions",
            label: t("providers.protocol.openai"),
            selected: (active?.api ?? "openai-completions") === "openai-completions",
            onSelect: () => active && patch(active.id, { api: "openai-completions" }),
          },
          {
            id: "anthropic-messages",
            label: t("providers.protocol.anthropic"),
            selected: active?.api === "anthropic-messages",
            onSelect: () => active && patch(active.id, { api: "anthropic-messages" }),
          },
        ],
      },
    ],
    [active, patch, t],
  );

  const keyDirty = active !== null && (Boolean(active.apiKey?.trim()) || Boolean(active.clearStoredApiKey));
  const settingsDirty =
    active !== null && settingsSignature(active) !== (savedSignatures[active.id] ?? settingsSignature(active));

  const renderRailItem = (item: Draft) => {
    const selected = item.id === activeId;
    return (
      <li
        key={item.id}
        className={cx(
          "flex items-center gap-2 rounded-lg px-2.5 py-2 transition-colors duration-150",
          selected ? "bg-active" : "hover:bg-hover",
        )}
      >
        <button
          type="button"
          onClick={() => select(item.id)}
          aria-current={selected ? "true" : undefined}
          className={cx(
            "flint-focus-inset flex min-w-0 flex-1 items-center gap-2 rounded-md text-left",
            selected ? "text-ink" : "text-muted hover:text-ink",
          )}
        >
          <span
            aria-hidden="true"
            className={cx("size-1.5 shrink-0 rounded-full", item.hasApiKey || item.apiKey ? "bg-ok" : "bg-faint")}
          />
          <span className="min-w-0 flex-1">
            <span className={cx("block truncate text-[13px]", selected && "font-medium")}>{item.name}</span>
            <span className="block truncate font-mono text-[11px] tabular-nums text-faint">
              {item.models.length === 1
                ? t("providers.modelCountOne")
                : t("providers.modelCount", { count: item.models.length })}
            </span>
          </span>
        </button>
        <SwitchControl
          disabled={saving}
          checked={item.enabled}
          onChange={() => void toggleEnabled(item)}
          label={t("providers.enableAria", { name: item.name })}
          size="sm"
        />
      </li>
    );
  };

  return (
    <>
      <PageHeader
        title={t("nav.providers")}
        actions={
          <>
            {pricing ? (
              <Pill
                tone={pricing.stale ? "warn" : "neutral"}
                title={
                  pricing.cached
                    ? t("providers.pricing.syncedTitle", {
                        time: formatDateTime(pricing.syncedAt),
                        url: pricing.sourceUrl,
                      })
                    : t("providers.pricing.unsyncedTitle")
                }
              >
                {pricing.cached
                  ? pricing.stale
                    ? t("providers.pricing.stale")
                    : t("providers.pricing.pricedCount", { count: pricing.modelCount })
                  : t("providers.pricing.unsynced")}
              </Pill>
            ) : null}
            <Button
              size="sm"
              variant="secondary"
              icon={<RefreshCw className="size-3.5" />}
              loading={syncingPricing}
              onClick={() => void syncPricing()}
            >
              {t("providers.pricing.sync")}
            </Button>
          </>
        }
      />

      <div className="flex min-h-0 flex-1">
        <aside className="flex w-[252px] shrink-0 flex-col border-r border-line">
          <div className="shrink-0 px-3 py-3">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint" />
              <Input
                aria-label={t("providers.searchAria")}
                value={providerQuery}
                onChange={(event) => setProviderQuery(event.target.value)}
                placeholder={t("providers.searchPlaceholder")}
                className="h-8 pl-8"
              />
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
            {loading && drafts.length === 0 ? (
              <div className="space-y-1.5 px-1.5">
                {Array.from({ length: 6 }, (_, index) => (
                  <Skeleton key={index} className="h-11 w-full" />
                ))}
              </div>
            ) : drafts.length === 0 ? (
              <p className="px-3 py-8 text-center text-[12.5px] text-faint">{t("providers.empty")}</p>
            ) : providerGroups.enabled.length === 0 && providerGroups.others.length === 0 ? (
              <p className="px-3 py-8 text-center text-[12.5px] text-faint">{t("providers.noMatches")}</p>
            ) : (
              <>
                {providerGroups.enabled.length > 0 ? (
                  <div className="mb-3">
                    <p className="px-2.5 pb-1 text-[11.5px] font-medium text-faint">{t("providers.group.enabled")}</p>
                    <ul className="space-y-0.5">{providerGroups.enabled.map(renderRailItem)}</ul>
                  </div>
                ) : null}
                {providerGroups.others.length > 0 ? (
                  <div>
                    <p className="px-2.5 pb-1 text-[11.5px] font-medium text-faint">{t("providers.group.others")}</p>
                    <ul className="space-y-0.5">{providerGroups.others.map(renderRailItem)}</ul>
                  </div>
                ) : null}
              </>
            )}
          </div>

          <div className="shrink-0 border-t border-line p-2">
            <Button
              variant="ghost"
              icon={<Plus className="size-3.5" />}
              className="w-full justify-start"
              disabled={saving || loading || Boolean(error)}
              onClick={() => void addCustomProvider()}
            >
              {t("providers.addCustom")}
            </Button>
          </div>
        </aside>

        <div className="min-w-0 flex-1 overflow-y-auto">
          {error ? (
            <ErrorNotice message={error} onRetry={() => setToken((current) => current + 1)} className="mx-6 mt-5" />
          ) : null}

          {active ? (
            <div className="px-6">
              <section className="flex flex-wrap items-center justify-between gap-3 py-5">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <h2 className="truncate text-[15px] font-semibold tracking-[-0.01em] text-ink">{active.name}</h2>
                  {active.apiKeySource === "vault" ? (
                    <Pill tone="ok" mono>
                      {t("providers.keySource.vault", {
                        masked: active.apiKeyMasked ?? t("providers.keySource.saved"),
                      })}
                    </Pill>
                  ) : active.apiKeySource === "env" ? (
                    <Pill tone="ok" mono>
                      {t("providers.keySource.env")}
                    </Pill>
                  ) : (
                    <Pill>{t("providers.keySource.none")}</Pill>
                  )}
                  {testResult ? (
                    <span
                      className={cx(
                        "inline-flex items-center gap-1 text-[12px]",
                        testResult.ok ? "text-ok" : "text-danger",
                      )}
                    >
                      {testResult.ok ? <Check className="size-3.5" /> : null}
                      {formatTestState(testResult)}
                    </span>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={testing}
                    disabled={active.models.length === 0}
                    icon={<RefreshCw className="size-3.5" />}
                    onClick={() => void test(active.models[0] ?? "", "connection")}
                  >
                    {t("providers.testConnection")}
                  </Button>
                  {isCustom(active) ? (
                    confirmDelete ? (
                      <>
                        <Button size="sm" variant="danger" loading={saving} onClick={() => void removeProvider()}>
                          {t("providers.confirmDelete")}
                        </Button>
                        <Button size="sm" variant="ghost" disabled={saving} onClick={() => setConfirmDelete(false)}>
                          {t("action.cancel")}
                        </Button>
                      </>
                    ) : (
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={<Trash2 className="size-3.5" />}
                        onClick={() => setConfirmDelete(true)}
                      >
                        {t("action.delete")}
                      </Button>
                    )
                  ) : null}
                </div>
              </section>

              <section className="border-t border-line py-5">
                <h3 className="text-[13px] font-medium text-ink">API Key</h3>
                <div className="mt-2 flex max-w-[520px] items-center gap-2">
                  <div className="relative min-w-0 flex-1">
                    <Input
                      aria-label="API Key"
                      type={showKey ? "text" : "password"}
                      value={active.apiKey ?? ""}
                      onChange={(event) =>
                        patch(active.id, { apiKey: event.target.value, clearStoredApiKey: false })
                      }
                      placeholder={
                        active.apiKeySource === "vault" ? t("providers.apiKey.overwritePlaceholder") : "sk-..."
                      }
                      className="pr-9 font-mono text-[12.5px]"
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <IconButton
                      label={showKey ? t("providers.apiKey.hide") : t("providers.apiKey.show")}
                      size="sm"
                      onClick={() => setShowKey((current) => !current)}
                      className="absolute top-1/2 right-1 -translate-y-1/2"
                    >
                      {showKey ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                    </IconButton>
                  </div>
                  <Button variant="primary" disabled={!keyDirty} loading={saving} onClick={() => void saveKey()}>
                    {t("providers.apiKey.save")}
                  </Button>
                  {active.apiKeySource === "vault" ? (
                    <Button variant="ghost" loading={saving} onClick={() => void clearKey()}>
                      {t("action.clear")}
                    </Button>
                  ) : null}
                </div>
              </section>

              <section className="border-t border-line py-5">
                <button
                  type="button"
                  aria-expanded={advancedOpen}
                  onClick={() => setAdvancedOpen((current) => !current)}
                  className="flint-focus flex w-full items-center gap-1.5 py-1 text-left text-[13px] font-medium text-ink transition-colors duration-150 hover:text-muted"
                >
                  {advancedOpen ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
                  {t("providers.advanced.toggle")}
                </button>

                {advancedOpen ? (
                  <div className="mt-3">
                    <div className="grid max-w-[720px] grid-cols-1 gap-4 sm:grid-cols-2">
                      <Field label={t("providers.field.name")}>
                        <Input
                          aria-label={t("providers.field.name")}
                          value={active.name}
                          onChange={(event) => patch(active.id, { name: event.target.value })}
                        />
                      </Field>

                      <div className="flex flex-col gap-1.5">
                        <span className="text-[12.5px] font-medium text-muted">{t("providers.field.protocol")}</span>
                        <PopoverMenu label={t("providers.field.protocol")} groups={protocolGroups} width={220}>
                          {({ ref, open, toggle }) => (
                            <PopoverPill
                              triggerRef={ref}
                              open={open}
                              onToggle={toggle}
                              label={t("providers.field.protocolSelectAria")}
                              className="h-8 w-full max-w-none justify-between rounded-lg border border-line-control bg-canvas px-2.5 hover:border-line-hover hover:bg-canvas"
                            >
                              {active.api === "anthropic-messages"
                                ? t("providers.protocol.anthropic")
                                : t("providers.protocol.openai")}
                            </PopoverPill>
                          )}
                        </PopoverMenu>
                      </div>

                      <Field label={t("providers.field.baseUrl")}>
                        <Input
                          aria-label={t("providers.field.baseUrl")}
                          value={active.baseUrl ?? ""}
                          onChange={(event) => patch(active.id, { baseUrl: event.target.value })}
                          placeholder="https://api.example.com/v1"
                          className="font-mono text-[12.5px]"
                          spellCheck={false}
                        />
                      </Field>

                      <Field label={t("providers.field.apiKeyEnv")}>
                        <Input
                          aria-label={t("providers.field.apiKeyEnv")}
                          value={active.apiKeyEnv}
                          onChange={(event) => patch(active.id, { apiKeyEnv: event.target.value })}
                          placeholder="OPENAI_API_KEY"
                          className="font-mono text-[12.5px]"
                          spellCheck={false}
                        />
                      </Field>
                    </div>

                    <div className="mt-4 flex items-center gap-2">
                      <Button
                        variant="primary"
                        disabled={!settingsDirty}
                        loading={saving}
                        onClick={() => void saveSettings()}
                      >
                        {t("providers.advanced.save")}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </section>

              <section className="border-t border-line py-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h3 className="text-[13px] font-medium text-ink">{t("providers.models.heading")}</h3>
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={fetching}
                    icon={<RefreshCw className="size-3.5" />}
                    onClick={() => void fetchModels()}
                  >
                    {t("providers.models.fetch")}
                  </Button>
                </div>

                {fetchError ? <ErrorNotice message={fetchError} className="mt-3" /> : null}

                <div className="mt-3 flex max-w-[520px] items-center gap-2">
                  <Input
                    aria-label={t("providers.models.addAria")}
                    value={modelDraft}
                    onChange={(event) => setModelDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key !== "Enter") return;
                      event.preventDefault();
                      void addModel(modelDraft);
                      setModelDraft("");
                    }}
                    placeholder={t("providers.models.addPlaceholder")}
                    className="font-mono text-[12.5px]"
                    spellCheck={false}
                  />
                  <Button
                    icon={<Plus className="size-4" />}
                    disabled={!modelDraft.trim()}
                    onClick={() => {
                      void addModel(modelDraft);
                      setModelDraft("");
                    }}
                  >
                    {t("providers.models.add")}
                  </Button>
                </div>

                {active.models.length > 5 ? (
                  <div className="relative mt-3 max-w-[520px]">
                    <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint" />
                    <Input
                      aria-label={t("providers.models.filterAria")}
                      value={modelQuery}
                      onChange={(event) => setModelQuery(event.target.value)}
                      placeholder={t("providers.models.filterPlaceholder")}
                      className="h-8 pl-8"
                    />
                  </div>
                ) : null}

                {active.models.length === 0 ? (
                  <p className="mt-3 text-[12.5px] text-faint">{t("providers.models.empty")}</p>
                ) : visibleModels.length === 0 ? (
                  <p className="mt-3 text-[12.5px] text-faint">{t("providers.models.noMatches")}</p>
                ) : (
                  <ul className="mt-3 max-w-[520px] divide-y divide-line border-t border-line">
                    {visibleModels.map((model) => {
                      const result = modelTests[model];
                      return (
                        <li key={model} className="flex items-center justify-between gap-3 py-2">
                          <span className="min-w-0 truncate font-mono text-[12.5px] text-ink">{model}</span>
                          <div className="flex shrink-0 items-center gap-2">
                            {result ? (
                              <span
                                className={cx(
                                  "inline-flex items-center gap-1 text-[11.5px]",
                                  result.ok ? "text-ok" : "text-danger",
                                )}
                              >
                                {result.ok ? <Check className="size-3" /> : null}
                                {formatTestState(result)}
                              </span>
                            ) : null}
                            <Button
                              size="xs"
                              variant="ghost"
                              loading={testingModel === model}
                              onClick={() => void test(model, "model")}
                            >
                              {t("providers.models.test")}
                            </Button>
                            <IconButton
                              label={t("providers.models.removeAria", { model })}
                              size="sm"
                              onClick={() => void removeModel(model)}
                            >
                              <X className="size-3.5" />
                            </IconButton>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}

                {upstream.length > 0 ? (
                  <div className="mt-5 max-w-[520px]">
                    <div className="flex items-center justify-between gap-3">
                      <h4 className="text-[12.5px] font-medium text-muted">{t("providers.upstream.heading")}</h4>
                      <span className="font-mono text-[11px] tabular-nums text-faint">{upstream.length}</span>
                    </div>

                    <div className="relative mt-2">
                      <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint" />
                      <Input
                        aria-label={t("providers.upstream.searchAria")}
                        value={upstreamQuery}
                        onChange={(event) => setUpstreamQuery(event.target.value)}
                        placeholder={t("providers.upstream.searchPlaceholder")}
                        className="h-8 pl-8"
                      />
                    </div>

                    {visibleUpstream.length === 0 ? (
                      <p className="mt-2 text-[12.5px] text-faint">{t("providers.upstream.noMatches")}</p>
                    ) : (
                      <ul className="mt-2 max-h-[320px] divide-y divide-line overflow-y-auto border-t border-line">
                        {visibleUpstream.map((model) => {
                          const added = active.models.includes(model);
                          return (
                            <li key={model} className="flex items-center justify-between gap-3 py-2">
                              <span
                                className={cx(
                                  "min-w-0 truncate font-mono text-[12.5px]",
                                  added ? "text-faint" : "text-ink",
                                )}
                              >
                                {model}
                              </span>
                              <Button
                                size="xs"
                                variant="ghost"
                                icon={added ? <Check className="size-3" /> : <Plus className="size-3" />}
                                onClick={() => void (added ? removeModel(model) : addModel(model))}
                              >
                                {added ? t("providers.upstream.added") : t("providers.models.add")}
                              </Button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                ) : null}
              </section>
            </div>
          ) : (
            <p className="px-6 py-10 text-center text-[12.5px] text-faint">{t("providers.selectHint")}</p>
          )}
        </div>
      </div>
    </>
  );
}
