import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  createRegistrySource,
  createScrapeTarget,
  deleteScrapeTarget,
  disableScrapeTargets,
  exportScrapeRegistry,
  exportScrapeRegistryRegions,
  getRegistryRefreshStatus,
  getScrapeTargetSyncStatus,
  importScrapeRegistry,
  importScrapeRegistryRegions,
  listRegistrySources,
  listScrapePlatforms,
  listScrapeRegistryOverview,
  listScrapeTargets,
  refreshRegistrySource,
  softDeleteScrapeTargets,
  syncScrapeTarget,
  updateRegistrySource,
  updateScrapeTarget,
} from "../services/api.js";
import ConfirmModal from "../components/ConfirmModal.jsx";

const EMPTY_TARGET = {
  name: "",
  state: "new-jersey",
  region: "",
  city: "",
  address: "",
  zipcode: "",
  latitude: null,
  longitude: null,
  license: "",
  market_type: "",
  website: "",
  platform: "",
  scrape_status: "pending",
  is_active: true,
  settings: {},
  tier: "",
  roster_rank: "",
  roster_status: "",
  roster_notes: "",
  roster_reviewed_at: "",
};
const EMPTY_SOURCE = {
  name: "NJ-CRC permitted businesses",
  state: "new-jersey",
  url: "https://www.nj.gov/cannabis/businesses/permitted/index.shtml",
  parser_key: "nj_crc_permitted_businesses",
  is_active: true,
};
const INTERNAL_SETTINGS_KEYS = new Set([
  "phone",
  "delivery",
  "medicinal",
  "recreational",
  "microbusiness",
  "expanded_atc",
  "seeded_by",
  "source_url",
  "registry_source",
  "registry_permit_url",
  "registry_business_type",
  "registry_expiration",
  "registry_updated_at",
  "ccc_license",
  "ccc_license_source",
  "ccc_license_mapping",
  "registry_match_confidence",
  "registry_delisted",
  "registry_delisted_at",
  "registry_inactive_reason",
  "registry_legacy_scraper_target_id",
  "registry_legacy_scraper_config_restored_at",
  "website_reviewed_at",
  "shop_menu_reviewed_at",
]);
const SCRAPER_STATUS_OPTIONS = [
  ["new", "New"],
  ["no-license-number", "No license number"],
  ["inactive", "Inactive"],
  ["missing", "No website"],
  ["no-shop-menu", "No Shop/Menu"],
  ["undetected", "Platform not detected"],
  ["unsupported", "No integration"],
  ["needs-setup", "Needs configuration"],
  ["configured-active", "Configured - Active"],
  ["configured-disabled", "Configured - Disabled"],
];
const NO_SHOP_MENU_PLATFORM = "__no_shop_menu__";
const UNREVIEWED_STATES = ["massachusetts", "ohio"];

const LAST_SCRAPE_RESULT_OPTIONS = [
  ["fresh", "Fresh menu"],
  ["empty_menu", "Empty menu"],
  ["failed", "Sync failed"],
  ["not_run", "Not synced"],
];

function stateLabel(state) {
  return state
    .replaceAll("-", " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}
function fieldLabel(key) {
  return key
    .replaceAll("_", " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}
function formatDate(value) {
  if (!value) return "Not synced";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "Not synced"
    : date.toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      });
}

function registryRefreshStatus(source) {
  const timestamp = Date.parse(source?.last_refresh_at);
  if (source?.last_refresh_error) return { tone: "overdue", label: "Last attempt failed" };
  if (!Number.isFinite(timestamp)) return { tone: "missing", label: "No refresh recorded" };

  const ageInDays = (Date.now() - timestamp) / (24 * 60 * 60 * 1000);
  if (ageInDays <= 14) return { tone: "fresh", label: "Up to date" };
  if (ageInDays <= 28) return { tone: "aging", label: "Over 2 weeks old" };
  return { tone: "overdue", label: "Over 4 weeks old" };
}

function scraperStatus(row, supportedPlatforms) {
  if (row.settings?.registry_delisted)
    return {
      key: "inactive",
      label: "Inactive",
      reason: row.settings.registry_inactive_reason || "No longer listed as active by the official registry.",
    };
  if (!row.license)
    return { key: "no-license-number", label: "No license number" };
  if (
    row.scrape_status === "new" &&
    row.settings?.registry_managed_source_id &&
    !row.settings?.website_reviewed_at &&
    !row.website &&
    !row.platform &&
    !row.settings?.store_id
  )
    return { key: "new", label: "New" };
  if (!row.website)
    return { key: "missing", label: "No website" };
  if (row.scrape_status === "no_shop_menu")
    return { key: "no-shop-menu", label: "No Shop/Menu" };
  if (!row.platform)
    return { key: "undetected", label: "Platform not detected" };
  if (!row.settings?.store_id)
    return { key: "needs-setup", label: "Needs configuration" };
  if (!supportedPlatforms.has(row.platform))
    return { key: "unsupported", label: "No integration" };
  return row.is_active
    ? { key: "configured-active", label: "Configured - Active" }
    : { key: "configured-disabled", label: "Configured - Disabled" };
}

function StatusCell({ row, supportedPlatforms }) {
  const status = scraperStatus(row, supportedPlatforms);
  return (
    <td className="registry-status-cell">
      <span className={`registry-status registry-status--${status.key}`} title={status.reason}>
        {status.label}
      </span>
    </td>
  );
}

function ScrapeResultCell({ row }) {
  const result = {
    fresh: "Fresh menu",
    empty_menu: "Empty menu",
    failed: "Sync failed",
  }[row.last_scrape_result] || "Not synced";
  const title = row.last_scrape_result === "failed" && row.last_scrape_error
    ? row.last_scrape_error
    : "Result of the most recent menu sync. Failure detail is visible only in Admin.";
  return <td title={title}>{result}</td>;
}

export default function ScrapingRegistryPage() {
  const [overview, setOverview] = useState([]);
  const [sources, setSources] = useState([]);
  const [platforms, setPlatforms] = useState([]);
  const [targets, setTargets] = useState([]);
  const [state, setState] = useState("new-jersey");
  const [stateLoading, setStateLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [platformFilter, setPlatformFilter] = useState("");
  const [marketFilter, setMarketFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [lastResultFilter, setLastResultFilter] = useState("");
  const [target, setTarget] = useState(null);
  const [settings, setSettings] = useState({});
  const [sourceUrl, setSourceUrl] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [refreshProgress, setRefreshProgress] = useState(null);
  const [syncingTargetId, setSyncingTargetId] = useState(null);
  const [openMenu, setOpenMenu] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const [selectedTargetIds, setSelectedTargetIds] = useState([]);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [regionsImporting, setRegionsImporting] = useState(false);
  const importInputRef = useRef(null);
  const importRegionsInputRef = useRef(null);
  const menuRef = useRef(null);
  const menuTriggerRef = useRef(null);

  useEffect(() => {
    if (!openMenu) return;
    menuRef.current?.querySelector("button:not(:disabled)")?.focus();
    const closeOnOutsideClick = (event) => {
      if (!menuRef.current?.contains(event.target) &&
          !menuTriggerRef.current?.contains(event.target)) setOpenMenu(null);
    };
    const closeOnEscape = (event) => {
      if (event.key === "Escape") {
        setOpenMenu(null);
        menuTriggerRef.current?.focus();
      }
    };
    const closeMenu = () => setOpenMenu(null);
    document.addEventListener("pointerdown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    window.addEventListener("scroll", closeMenu, true);
    window.addEventListener("resize", closeMenu);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsideClick);
      document.removeEventListener("keydown", closeOnEscape);
      window.removeEventListener("scroll", closeMenu, true);
      window.removeEventListener("resize", closeMenu);
    };
  }, [openMenu]);

  useEffect(() => setOpenMenu(null),
    [state, query, platformFilter, marketFilter, statusFilter, lastResultFilter, targets]);

  const load = async () => {
    try {
      const [nextOverview, nextSources, nextPlatforms, nextTargets] =
        await Promise.all([
          listScrapeRegistryOverview(),
          listRegistrySources(),
          listScrapePlatforms(),
          listScrapeTargets(state),
        ]);
      setOverview(nextOverview);
      setSources(nextSources);
      setPlatforms(nextPlatforms);
      setTargets(nextTargets);
      setSelectedTargetIds((current) =>
        current.filter((id) => nextTargets.some((row) => row.id === id)),
      );
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    }
  };

  useEffect(() => {
    let active = true;
    setStateLoading(true);
    load().finally(() => {
      if (active) setStateLoading(false);
    });
    return () => {
      active = false;
    };
  }, [state]);
  const source = sources.find((row) => row.state === state);
  const refreshStatus = registryRefreshStatus(source);
  const refreshDate = source?.last_refresh_at;
  const sourceParserMessage =
    source?.parser_message || "No parser configured for this source.";
  useEffect(() => {
    setSourceUrl(source?.url || "");
  }, [source?.id, source?.url]);

  const supportedPlatforms = useMemo(
    () => new Set(platforms.map((item) => item.key)),
    [platforms],
  );
  const filtered = useMemo(
    () =>
      targets.filter(
        (row) =>
          `${row.name} ${row.city || ""} ${row.region || ""} ${row.website || ""} ${row.platform || ""}`
            .toLowerCase()
            .includes(query.toLowerCase()) &&
          (!platformFilter ||
            (row.platform || "Not configured") === platformFilter) &&
          (!marketFilter ||
            (marketFilter === "none"
              ? !row.market_type
              : row.market_type === marketFilter)) &&
          (!statusFilter ||
            scraperStatus(row, supportedPlatforms).key === statusFilter) &&
          (!lastResultFilter ||
            (row.last_scrape_result || "not_run") === lastResultFilter),
      ),
    [targets, query, platformFilter, marketFilter, statusFilter, lastResultFilter, supportedPlatforms],
  );
  const platformConfig = platforms.find(
    (item) => item.key === target?.platform,
  );
  const isLegacyPlatform = Boolean(target?.platform && !platformConfig);
  const platformSettingKeys = platformConfig?.settings || [];
  const additionalScraperKeys = Object.keys(settings).filter(
    (key) =>
      !platformSettingKeys.includes(key) && !INTERNAL_SETTINGS_KEYS.has(key),
  );

  const openTarget = (row) => {
    setTarget(row);
    setSettings(row.settings || {});
    setError("");
  };
  const updateSetting = (key, value) =>
    setSettings((current) => ({ ...current, [key]: value }));

  const saveTarget = async (event) => {
    event.preventDefault();
    try {
      const roster_rank =
        target.roster_rank === "" ||
        target.roster_rank === null ||
        target.roster_rank === undefined
          ? null
          : Number(target.roster_rank);
      const latitude = target.latitude === "" || target.latitude == null ? null : Number(target.latitude);
      const longitude = target.longitude === "" || target.longitude == null ? null : Number(target.longitude);
      if ([latitude, longitude].some((value) => value !== null && !Number.isFinite(value)))
        throw new Error("Enter valid latitude and longitude values.");
      if ((latitude === null) !== (longitude === null))
        throw new Error("Enter both latitude and longitude, or leave both empty.");
      const payload = { ...target, settings, roster_rank, latitude, longitude };
      if (target.id) await updateScrapeTarget(target.id, payload);
      else await createScrapeTarget(payload);
      setTarget(null);
      setNotice("Store configuration saved.");
      setError("");
      load();
    } catch (requestError) {
      setError(requestError.message);
    }
  };

  const refresh = async () => {
    try {
      setRefreshing(true);
      setRefreshProgress(null);
      setNotice("");
      setError("");
      const row = source
        ? await updateRegistrySource(source.id, { ...source, url: sourceUrl })
        : await createRegistrySource({
            ...EMPTY_SOURCE,
            state,
            url: sourceUrl,
          });
      if (!row.parser_configured)
        throw new Error(
          row.parser_message || "No parser configured for this source.",
        );
      let result = await refreshRegistrySource(row.id);
      if (result.task_id) {
        let status = await getRegistryRefreshStatus(result.task_id);
        while (status.state === "running") {
          setRefreshProgress(status.progress || {});
          await new Promise((resolve) => setTimeout(resolve, 1000));
          status = await getRegistryRefreshStatus(result.task_id);
        }
        if (status.state === "error")
          throw new Error(
            status.error || "Registry refresh failed.",
          );
        result = status.result;
      }
      setNotice(
        result.matched === undefined
          ? `Registry refreshed: ${result.added} added, ${result.updated} updated.`
          : `Registry refreshed: ${result.added} added, ${result.updated} updated, ${result.matched} linked.`,
      );
      await load();
    } catch (requestError) {
      await load();
      setError(requestError.message);
    } finally {
      setRefreshing(false);
      setRefreshProgress(null);
    }
  };

  const deleteTarget = async () => {
    try {
      await deleteScrapeTarget(deleting.id);
      setDeleting(null);
      setTarget(null);
      setNotice("Store configuration deleted and disabled.");
      setError("");
      load();
    } catch (requestError) {
      setError(requestError.message);
    }
  };

  const toggleRowMenu = (row, button) => {
    const rect = button.getBoundingClientRect();
    menuTriggerRef.current = button;
    setOpenMenu((current) => current?.row.id === row.id ? null : {
      row,
      top: rect.bottom + 4 + 132 > window.innerHeight ? rect.top - 132 : rect.bottom + 4,
      right: Math.max(8, window.innerWidth - rect.right),
    });
  };

  const syncTarget = async (row) => {
    setOpenMenu(null);
    setSyncingTargetId(row.id);
    setNotice("");
    setError("");
    try {
      const queued = await syncScrapeTarget(row.id);
      let status = await getScrapeTargetSyncStatus(queued.task_id);
      while (status.state === "running") {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        status = await getScrapeTargetSyncStatus(queued.task_id);
      }
      if (status.state === "error")
        throw new Error(status.error || "Store sync failed.");
      if (status.result.status === "failed")
        throw new Error(`${row.name}: ${status.result.error || "Store sync failed."}`);
      await load();
      setNotice(status.result.status === "empty_menu"
        ? `${row.name} synced, but its menu is empty.`
        : `${row.name} synced.`);
      setError("");
    } catch (requestError) {
      setNotice("");
      await load();
      setError(requestError.message || "Store sync failed.");
    } finally {
      setSyncingTargetId(null);
    }
  };

  const toggleTarget = (targetId) =>
    setSelectedTargetIds((current) =>
      current.includes(targetId)
        ? current.filter((id) => id !== targetId)
        : [...current, targetId],
    );
  const toggleVisibleTargets = () =>
    setSelectedTargetIds((current) => {
      const visibleIds = filtered.map((row) => row.id);
      const allVisibleSelected =
        visibleIds.length > 0 && visibleIds.every((id) => current.includes(id));
      return allVisibleSelected
        ? current.filter((id) => !visibleIds.includes(id))
        : [...new Set([...current, ...visibleIds])];
    });
  const disableSelected = async () => {
    try {
      const result = await disableScrapeTargets(selectedTargetIds);
      setSelectedTargetIds([]);
      setNotice(
        `${result.disabled} store${result.disabled === 1 ? "" : "s"} disabled.`,
      );
      setError("");
      load();
    } catch (requestError) {
      setError(requestError.message);
    }
  };
  const deleteSelected = async () => {
    try {
      const result = await softDeleteScrapeTargets(selectedTargetIds);
      setBulkDeleting(false);
      setSelectedTargetIds([]);
      setNotice(
        `${result.deleted} store${result.deleted === 1 ? "" : "s"} deleted and disabled.`,
      );
      setError("");
      load();
    } catch (requestError) {
      setError(requestError.message);
    }
  };

  const exportTargets = async () => {
    try {
      const payload = await exportScrapeRegistry(
        state,
        filtered.map((row) => row.id),
      );
      const href = URL.createObjectURL(
        new Blob([JSON.stringify(payload, null, 2)], {
          type: "application/json",
        }),
      );
      const link = document.createElement("a");
      link.href = href;
      link.download = `${state}-data-registry.json`;
      link.click();
      URL.revokeObjectURL(href);
      setNotice("Registry export downloaded.");
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    }
  };

  const importTargets = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const payload = JSON.parse(await file.text());
      if (payload.state !== state || !Array.isArray(payload.targets))
        throw new Error("Choose a registry export for the selected state.");
      const result = await importScrapeRegistry({
        state,
        targets: payload.targets,
      });
      setNotice(
        `Registry imported: ${result.created} added, ${result.updated} updated.`,
      );
      setError("");
      load();
    } catch (requestError) {
      setError(requestError.message || "Registry import failed.");
    }
  };

  const exportRegions = async () => {
    try {
      const { blob, filename } = await exportScrapeRegistryRegions(state);
      const href = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = href;
      link.download = filename || `${state}-regions.xlsx`;
      link.click();
      URL.revokeObjectURL(href);
      setNotice("Region export downloaded.");
      setError("");
    } catch (requestError) {
      setError(requestError.message);
    }
  };

  const importRegions = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      setRegionsImporting(true);
      const result = await importScrapeRegistryRegions(state, file);
      setNotice(
        `Regions imported: ${result.updated} updated, ${result.skipped} skipped.`,
      );
      setError("");
      load();
    } catch (requestError) {
      setError(requestError.message || "Region import failed.");
    } finally {
      setRegionsImporting(false);
    }
  };

  const activeState = overview.find((item) => item.state === state);
  const stateTabs = [...overview].sort(
    (a, b) => UNREVIEWED_STATES.indexOf(a.state) - UNREVIEWED_STATES.indexOf(b.state),
  );
  const allVisibleSelected =
    filtered.length > 0 &&
    filtered.every((row) => selectedTargetIds.includes(row.id));

  return (
    <div className="registry-page">
      <header className="registry-page__header">
        <div>
          <div className="registry-page__eyebrow">OOS Operations</div>
          <h1>Data Registry</h1>
          <p>
            Manage stores, menu configuration, and the public registry source
            for each state.
          </p>
        </div>
        {activeState && (
          <div className="registry-page__count">
            <strong>{activeState.total}</strong>
            <span>registered stores</span>
          </div>
        )}
      </header>
      {notice && (
        <div className="registry-alert registry-alert--success">{notice}</div>
      )}
      {error && (
        <div className="registry-alert registry-alert--error">{error}</div>
      )}
      <section className="registry-state-bar" aria-label="State selector">
        <span className="registry-state-bar__label">State</span>
        <div className="registry-state-bar__controls">
          {stateTabs.map((item) => (
            <button
              key={item.state}
              className={`registry-state-button${state === item.state ? " is-active" : ""}`}
              onClick={() => {
                if (item.state === state) return;
                setStateLoading(true);
                setState(item.state);
              }}
              disabled={stateLoading || Boolean(syncingTargetId)}
            >
              {stateLabel(item.state)}{" "}
              <span>
                {item.configured_active}/{item.total}
              </span>
            </button>
          ))}
        </div>
      </section>
      <section className="registry-source">
        <div className="registry-section-heading registry-source__heading">
          <div>
            <h2>Registry source</h2>
            <p>
              {state === "new-jersey"
                ? "Refresh downloads the official retailer list, retrieves license numbers from each permit PDF in the background, then links verified menu integrations."
                : "Refresh updates the official retailer list and links verified menu integrations."}
            </p>
          </div>
          {!stateLoading && (
            <div className="registry-source__refresh">
              <span>{source?.last_refresh_error ? "Last registry refresh attempt" : "Last registry refresh"}</span>
              <span className={`registry-status registry-status--${refreshStatus.tone}`}>
                {Number.isFinite(Date.parse(refreshDate)) && (
                  <><time dateTime={refreshDate}>{formatDate(refreshDate)}</time>{" · "}</>
                )}
                {refreshStatus.label}
              </span>
            </div>
          )}
        </div>
        <div className="registry-source__controls">
          <input
            className="registry-input"
            aria-label="Registry source URL"
            placeholder="https://..."
            value={sourceUrl}
            onChange={(event) => setSourceUrl(event.target.value)}
          />
          <button
            className="registry-button registry-button--primary"
            onClick={refresh}
            disabled={
              !source ||
              !sourceUrl.trim() ||
              !source.parser_configured ||
              refreshing
            }
          >
            {refreshing ? "Refreshing..." : "Refresh registry"}
          </button>
        </div>
        {refreshing && refreshProgress && (
          <div className="registry-alert registry-alert--success">
            {refreshProgress.message ||
              "Starting registry refresh..."}
            {refreshProgress.percent !== undefined
              ? ` (${refreshProgress.percent}%)`
              : ""}
          </div>
        )}
        {!source?.parser_configured && (
          <div className="registry-alert registry-alert--error">
            {sourceParserMessage}
          </div>
        )}
        {source?.last_refresh_error && (
          <div className="registry-alert registry-alert--error">
            Source needs review: {source.last_refresh_error}
          </div>
        )}
      </section>
      <section className="registry-actions">
        <div className="registry-section-heading">
          <div>
            <h2>Actions</h2>
            <p>
              Export stores for platform and address research, import verified
              coordinates, maintain regions, and add stores for the selected state.
            </p>
          </div>
        </div>
        <div className="registry-actions__controls">
          <button
            className="registry-button"
            onClick={exportTargets}
            disabled={!filtered.length}
          >
            Export for agent
          </button>
          <button
            className="registry-button"
            onClick={() => importInputRef.current?.click()}
          >
            Import changes
          </button>
          <input
            ref={importInputRef}
            className="registry-file-input"
            type="file"
            accept="application/json"
            onChange={importTargets}
          />
          <button
            className="registry-button"
            onClick={exportRegions}
            disabled={!filtered.length}
          >
            Export regions
          </button>
          <button
            className="registry-button"
            onClick={() => importRegionsInputRef.current?.click()}
            disabled={regionsImporting}
          >
            {regionsImporting ? "Importing..." : "Import regions"}
          </button>
          <input
            ref={importRegionsInputRef}
            className="registry-file-input"
            type="file"
            accept=".xlsx"
            onChange={importRegions}
          />
          <button
            className="registry-button registry-button--primary"
            onClick={() => openTarget({ ...EMPTY_TARGET, state })}
          >
            Add store
          </button>
        </div>
      </section>
      <section
        className="registry-table-panel"
        aria-busy={stateLoading}
      >
        <div className="registry-table-panel__toolbar">
          <div>
            <h2>{stateLabel(state)} stores</h2>
            <p>
              {filtered.length} of {targets.length} records
            </p>
          </div>
          <div className="registry-table-panel__actions">
            <select
              className="registry-input registry-filter"
              aria-label="Filter by platform"
              value={platformFilter}
              onChange={(event) => setPlatformFilter(event.target.value)}
            >
              <option value="">All platforms</option>
              <option value="Not configured">Not configured</option>
              {platforms.map((platform) => (
                <option key={platform.key} value={platform.key}>
                  {platform.key}
                </option>
              ))}
            </select>
            <select
              className="registry-input registry-filter"
              aria-label="Filter by status"
              value={statusFilter}
              onChange={(event) => setStatusFilter(event.target.value)}
            >
              <option value="">All statuses</option>
              {SCRAPER_STATUS_OPTIONS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            <select
              className="registry-input registry-filter"
              aria-label="Filter by last sync result"
              value={lastResultFilter}
              onChange={(event) => setLastResultFilter(event.target.value)}
            >
              <option value="">All last results</option>
              {LAST_SCRAPE_RESULT_OPTIONS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
            <select
              className="registry-input registry-filter"
              aria-label="Filter by market type"
              value={marketFilter}
              onChange={(event) => setMarketFilter(event.target.value)}
            >
              <option value="">All markets</option>
              <option value="adult">Adult-use</option>
              <option value="medical">Medical</option>
              <option value="none">Not specified</option>
            </select>
            <input
              className="registry-input registry-input--search"
              placeholder="Search stores..."
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            {selectedTargetIds.length > 0 && (
              <>
                <button className="registry-button" onClick={disableSelected}>
                  Disable selected ({selectedTargetIds.length})
                </button>
                <button
                  className="registry-button registry-button--danger"
                  onClick={() => setBulkDeleting(true)}
                >
                  Delete selected ({selectedTargetIds.length})
                </button>
              </>
            )}
          </div>
        </div>
        <div className="registry-table-scroll">
          <table className="registry-table">
            <colgroup>
              <col style={{ width: "36px" }} />
              <col style={{ width: "17%" }} />
              <col style={{ width: "9%" }} />
              <col style={{ width: "8%" }} />
              <col style={{ width: "7%" }} />
              <col style={{ width: "8%" }} />
              <col style={{ width: "7%" }} />
              <col style={{ width: "10%" }} />
              <col style={{ width: "9%" }} />
              <col style={{ width: "10%" }} />
              <col style={{ width: "52px" }} />
            </colgroup>
            <thead>
              <tr>
                <th>
                  <input
                    type="checkbox"
                    aria-label="Select visible stores"
                    checked={allVisibleSelected}
                    onChange={toggleVisibleTargets}
                  />
                </th>
                {[
                  "Store",
                  "City",
                  "Region",
                  "Market",
                  "Website",
                  "Platform",
                  "Status",
                  "Last result",
                  "Last sync",
                  "",
                ].map((heading) => (
                  <th key={heading}>{heading}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {filtered.map((row) => (
                <tr key={row.id}>
                  <td>
                    <input
                      type="checkbox"
                      aria-label={`Select ${row.name}`}
                      checked={selectedTargetIds.includes(row.id)}
                      onChange={() => toggleTarget(row.id)}
                    />
                  </td>
                  <td className="registry-table__store">{row.name}</td>
                  <td>{row.city || "—"}</td>
                  <td>{row.region || "—"}</td>
                  <td>{row.market_type ? stateLabel(row.market_type) : "—"}</td>
                  <td>
                    {row.website ? (
                      <a href={row.website} target="_blank" rel="noreferrer">
                        Open site
                      </a>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td>{row.platform || "—"}</td>
                  <StatusCell
                    row={row}
                    supportedPlatforms={supportedPlatforms}
                  />
                  <ScrapeResultCell row={row} />
                  <td>{formatDate(row.last_scraped_at)}</td>
                  <td>
                    <div className="registry-row-actions">
                      <button
                        type="button"
                        className="registry-row-menu-trigger"
                        onClick={(event) => toggleRowMenu(row, event.currentTarget)}
                        disabled={syncingTargetId === row.id}
                        aria-label={`Actions for ${row.name}`}
                        aria-haspopup="menu"
                        aria-expanded={openMenu?.row.id === row.id}
                        title={syncingTargetId === row.id ? "Syncing store" : "Store actions"}
                      >
                        {syncingTargetId === row.id ? (
                          <span className="registry-table-loading__spinner" aria-hidden="true" />
                        ) : (
                          <svg viewBox="0 0 24 24" aria-hidden="true">
                            <circle cx="12" cy="5" r="1.6" />
                            <circle cx="12" cy="12" r="1.6" />
                            <circle cx="12" cy="19" r="1.6" />
                          </svg>
                        )}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!filtered.length && (
          <div className="registry-table-empty">
            No stores match this search.
          </div>
        )}
        {stateLoading && (
          <div className="registry-table-loading" role="status">
            <span className="registry-table-loading__spinner" aria-hidden="true" />
            Loading {stateLabel(state)} stores…
          </div>
        )}
      </section>
      {openMenu && createPortal(
        <div
          ref={menuRef}
          className="registry-row-menu"
          role="menu"
          aria-label={`Actions for ${openMenu.row.name}`}
          style={{ top: openMenu.top, right: openMenu.right }}
          onKeyDown={(event) => {
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
            event.preventDefault();
            const items = [...menuRef.current.querySelectorAll("button:not(:disabled)")];
            const index = items.indexOf(document.activeElement);
            items[(index + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
          }}
        >
          {openMenu.row.is_active && !openMenu.row.settings?.registry_delisted &&
            openMenu.row.scrape_status === "configured" && openMenu.row.license &&
            openMenu.row.settings?.store_id && supportedPlatforms.has(openMenu.row.platform) && (
            <button
              type="button"
              role="menuitem"
              disabled={stateLoading || Boolean(syncingTargetId)}
              onClick={() => syncTarget(openMenu.row)}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 7v5h-5M4 17v-5h5M5.5 9A7 7 0 0 1 18 7l2 5M4 12l2 5a7 7 0 0 0 12.5-2" /></svg>
              Sync now
            </button>
          )}
          <button type="button" role="menuitem" onClick={() => { setOpenMenu(null); openTarget(openMenu.row); }}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 20 4.5-1 10-10-3.5-3.5-10 10L4 20ZM13.5 7l3.5 3.5M15 5.5l1.5-1.5a2 2 0 0 1 3 3L18 8.5" /></svg>
            Edit
          </button>
          <button type="button" role="menuitem" className="registry-row-menu__danger" onClick={() => { setOpenMenu(null); setDeleting(openMenu.row); }}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v6m4-6v6" /></svg>
            Delete
          </button>
        </div>,
        document.body,
      )}
      {target && (
        <div className="registry-editor-backdrop">
          <form onSubmit={saveTarget} className="registry-editor">
            <div className="registry-editor__heading">
              <div>
                <h2>
                  {target.id ? "Edit store configuration" : "Add store"}
                </h2>
                <p>
                  Store details are saved to the OOS registry. Platform settings
                  control menu sync.
                </p>
              </div>
              <button
                type="button"
                className="registry-close"
                onClick={() => setTarget(null)}
                aria-label="Close editor"
              >
                ×
              </button>
            </div>
            <div className="registry-fields">
              {[
                ["Name", "name"],
                ["City", "city"],
                ["Region", "region"],
                ["Address", "address"],
                ["ZIP code", "zipcode"],
                ["License", "license"],
                ["Website", "website"],
              ].map(([label, key]) => (
                <label key={key}>
                  {label}
                  <input
                    className="registry-input"
                    value={target[key] || ""}
                    onChange={(event) => setTarget({
                      ...target,
                      [key]: event.target.value,
                      ...(["address", "city", "zipcode"].includes(key) ? { latitude: null, longitude: null } : {}),
                    })}
                  />
                </label>
              ))}
              {[["Latitude", "latitude", -90, 90], ["Longitude", "longitude", -180, 180]].map(([label, key, min, max]) => (
                <label key={key}>
                  {label}
                  <input
                    className="registry-input"
                    type="number"
                    step="any"
                    min={min}
                    max={max}
                    value={target[key] ?? ""}
                    onChange={(event) => setTarget({ ...target, [key]: event.target.value })}
                    title="Exact store location for distance search; leave both coordinates empty if unverified"
                  />
                </label>
              ))}
              <label>
                Market type
                <select
                  className="registry-input"
                  value={target.market_type || ""}
                  onChange={(event) =>
                    setTarget({ ...target, market_type: event.target.value })
                  }
                >
                  <option value="">Not specified</option>
                  <option value="adult">Adult-use</option>
                  <option value="medical">Medical</option>
                </select>
              </label>
              <label>
                Platform
                <select
                  className="registry-input"
                  value={
                    !target.platform && settings.shop_menu_reviewed_at
                      ? NO_SHOP_MENU_PLATFORM
                      : target.platform || ""
                  }
                  onChange={(event) => {
                    const noShopMenu = event.target.value === NO_SHOP_MENU_PLATFORM;
                    setTarget({
                      ...target,
                      platform: noShopMenu ? "" : event.target.value,
                    });
                    setSettings((current) => {
                      const next = { ...current };
                      if (noShopMenu)
                        next.shop_menu_reviewed_at = new Date().toISOString();
                      else delete next.shop_menu_reviewed_at;
                      return next;
                    });
                  }}
                >
                  <option value="">Not configured</option>
                  <option value={NO_SHOP_MENU_PLATFORM} disabled={!target.website}>
                    No shop/menu found
                  </option>
                  {isLegacyPlatform && (
                    <option value={target.platform}>
                      {target.platform} (not supported)
                    </option>
                  )}
                  {platforms.map((platform) => (
                    <option key={platform.key} value={platform.key}>
                      {platform.key}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <section className="registry-settings">
              <div className="registry-settings__heading">
                <div>
                  <h3>OOS ranking roster</h3>
                  <p>
                    Set roster status to put this store on the NJ ranking
                    roster; leave it blank to keep it out of ranking, pricing,
                    and insights.
                  </p>
                </div>
              </div>
              <div className="registry-fields" style={{ marginTop: 14 }}>
                {[
                  ["Tier", "tier"],
                  ["Roster status", "roster_status"],
                  ["Reviewed", "roster_reviewed_at"],
                ].map(([label, key]) => (
                  <label key={key}>
                    {label}
                    <input
                      className="registry-input"
                      value={target[key] || ""}
                      onChange={(event) =>
                        setTarget({ ...target, [key]: event.target.value })
                      }
                    />
                  </label>
                ))}
                <label>
                  Roster rank
                  <input
                    type="number"
                    className="registry-input"
                    value={target.roster_rank ?? ""}
                    onChange={(event) =>
                      setTarget({ ...target, roster_rank: event.target.value })
                    }
                  />
                </label>
                <label className="registry-field--wide">
                  Roster notes
                  <textarea
                    className="registry-input registry-input--textarea"
                    value={target.roster_notes || ""}
                    onChange={(event) =>
                      setTarget({ ...target, roster_notes: event.target.value })
                    }
                  />
                </label>
              </div>
            </section>
            <section className="registry-settings">
              <div className="registry-settings__heading">
                <div>
                  <h3>Menu sync settings</h3>
                  <p>
                    {platformConfig
                      ? settings.store_id
                        ? "This store is ready for menu sync."
                        : "An integration is available. Add the Store ID to enable menu sync."
                      : "Fields vary by the selected platform. Store ID is required; remaining fields are optional overrides."}
                  </p>
                </div>
              </div>
              {platformConfig ? (
                <div className="registry-settings__grid">
                  {platformSettingKeys.map((key) => (
                    <SettingField
                      key={key}
                      settingKey={key}
                      value={settings[key]}
                      required={key === "store_id"}
                      onChange={updateSetting}
                    />
                  ))}
                  {additionalScraperKeys.map((key) => (
                    <SettingField
                      key={key}
                      settingKey={key}
                      value={settings[key]}
                      onChange={updateSetting}
                    />
                  ))}
                </div>
              ) : (
                <p className="registry-settings__empty">
                  {isLegacyPlatform
                    ? "No integration is available for this platform. Choose a supported platform after verification."
                    : target.website
                      ? "A website is recorded, but no platform has been identified."
                      : "No website is recorded, so a platform cannot be verified."}
                </p>
              )}
            </section>
            {target.last_scrape_result && (
              <section className="registry-settings">
                <div className="registry-settings__heading">
                  <div>
                    <h3>Last sync result</h3>
                    <p>{formatDate(target.last_scrape_attempt_at)}</p>
                  </div>
                </div>
                <p className="registry-settings__empty">
                  {target.last_scrape_result === "fresh" ? "Fresh menu retrieved."
                    : target.last_scrape_result === "empty_menu" ? "The menu responded but contained no products."
                    : target.last_scrape_error || "The latest sync did not complete."}
                </p>
              </section>
            )}
            <label className="registry-toggle">
              <input
                type="checkbox"
                checked={target.is_active}
                onChange={(event) =>
                  setTarget({ ...target, is_active: event.target.checked })
                }
              />
              Active menu sync
            </label>
            <div className="registry-editor__actions">
              <button
                className="registry-button registry-button--primary"
                type="submit"
              >
                Save store
              </button>
              {target.id && (
                <button
                  className="registry-button registry-button--danger"
                  type="button"
                  onClick={() => setDeleting(target)}
                >
                  Delete
                </button>
              )}
              <button
                className="registry-button"
                type="button"
                onClick={() => setTarget(null)}
              >
                Cancel
              </button>
            </div>
          </form>
        </div>
      )}
      {deleting && (
        <ConfirmModal
          title={`Delete "${deleting.name}"?`}
          message="This disables the store and removes it from the active OOS registry. Its record is retained for audit purposes."
          confirmLabel="Delete store"
          danger
          onConfirm={deleteTarget}
          onCancel={() => setDeleting(null)}
        />
      )}
      {bulkDeleting && (
        <ConfirmModal
          title={`Delete ${selectedTargetIds.length} stores?`}
          message="This disables the selected stores and removes them from the active OOS registry. Their records are retained for audit purposes."
          confirmLabel="Delete stores"
          danger
          onConfirm={deleteSelected}
          onCancel={() => setBulkDeleting(false)}
        />
      )}
    </div>
  );
}

function SettingField({ settingKey, value, required, onChange }) {
  const isBoolean = typeof value === "boolean";
  return (
    <label
      className={`registry-setting-field${required ? " is-required" : ""}`}
    >
      {fieldLabel(settingKey)}
      {isBoolean ? (
        <span className="registry-setting-toggle">
          <input
            type="checkbox"
            checked={value}
            onChange={(event) => onChange(settingKey, event.target.checked)}
          />
          {value ? "Yes" : "No"}
        </span>
      ) : (
        <input
          className="registry-input"
          value={value ?? ""}
          onChange={(event) => onChange(settingKey, event.target.value)}
        />
      )}
      {required && (
        <span className="registry-setting-field__required">Required</span>
      )}
    </label>
  );
}
