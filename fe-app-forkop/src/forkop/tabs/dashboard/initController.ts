import {
  canUseDirectClashApi,
  getClashWsUrl,
  isCopyableProxyLink,
  onMount,
  preserveScrollForPage,
} from '../../../helpers';
import { copyToClipboard } from '../../../helpers/copyToClipboard';
import { showToast } from '../../../helpers/showToast';
import { prettyBytes } from '../../../helpers/prettyBytes';
import { renderCopyIcon24 } from '../../../icons';
import { replaceSectionsPreservingSearch } from './partials/renderSections';
import { CustomForkopMethods, ForkopShellMethods } from '../../methods';
import {
  logger,
  markUiActionOwned,
  setLocalLatencyAction,
  setLocalSubscriptionAction,
  shouldNotifyOwnedUiAction,
  socket,
  store,
  StoreType,
} from '../../services';
import {
  getLatencyTestLabel,
  renderFlagEmojis,
  renderSections,
  renderWidget,
} from './partials';
import { updateDashboardJobStatus } from './partials/renderSections';
import { fetchServicesInfo } from '../../fetchers/fetchServicesInfo';
import { Forkop } from '../../types';
import {
  getCachedRuntimeUiState,
  refreshRuntimeUiState,
  subscribeRuntimeUiState,
} from '../../services/runtimeUiState.service';
import { isActiveLuciTab } from '../../helpers/isActiveLuciTab';
import { getServiceAvailability } from '../../helpers/serviceAvailability';

const SECTIONS_REFRESH_INTERVAL_MS = 10000;
const TELEMETRY_RPC_POLL_INTERVAL_MS = 3000;
let telemetryPollTimer: ReturnType<typeof setInterval> | null = null;
let telemetryPolling = false;
let previousTelemetry: {
  downloadTotal: number;
  uploadTotal: number;
  time: number;
} | null = null;

type ConnectionsSnapshot = {
  downloadTotal: number;
  uploadTotal: number;
  connections?: unknown[];
  memory?: number;
};
const LATENCY_TEST_BUTTON_CLASS = 'dashboard-sections-grid-item-test-latency';
const LATENCY_TEST_BUTTON_LABEL_CLASS =
  'dashboard-sections-grid-item-test-latency__label';
let sectionsRefreshTimer: ReturnType<typeof setInterval> | null = null;
let sectionsRefreshPromise: Promise<boolean> | null = null;
let sectionsRefreshQueued = false;
let actionStateUnsubscribe: (() => void) | null = null;
let dashboardMounted = false;
let dashboardMountId = 0;
let dashboardDataUpdatesStarted = false;
let dashboardDataUpdatesId = 0;
let pageUnloading = false;
const followedJobs = {
  latency: new Set<string>(),
  subscription: new Set<string>(),
};
const handledJobs = {
  latency: new Set<string>(),
  subscription: new Set<string>(),
};

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    pageUnloading = true;
  });
  window.addEventListener('pageshow', () => {
    pageUnloading = false;
  });
}

// Fetchers

async function fetchDashboardSectionsOnce(mountId: number) {
  if (getDashboardServiceAvailability() === 'stopped') {
    return false;
  }

  const prev = store.get().sectionsWidget;
  const hasRenderedData = prev.data.length > 0;

  store.set({
    sectionsWidget: {
      ...prev,
      failed: false,
      loading: !hasRenderedData,
    },
  });

  try {
    const { data, success } = await CustomForkopMethods.getDashboardSections();

    if (
      !dashboardMounted ||
      mountId !== dashboardMountId ||
      getDashboardServiceAvailability() === 'stopped'
    ) {
      return false;
    }

    if (!success) {
      throw new Error('failed to fetch dashboard sections');
    }

    const current = store.get().sectionsWidget;

    store.set({
      sectionsWidget: {
        ...current,
        loading: false,
        failed: false,
        stale: false,
        data,
      },
    });

    return true;
  } catch (error) {
    logger.error('[DASHBOARD]', 'fetchDashboardSections: failed', error);

    if (
      !dashboardMounted ||
      mountId !== dashboardMountId ||
      getDashboardServiceAvailability() === 'stopped'
    ) {
      return false;
    }

    const current = store.get().sectionsWidget;

    store.set({
      sectionsWidget: {
        ...current,
        loading: false,
        failed: current.data.length === 0,
        stale: current.data.length > 0,
        data: current.data,
      },
    });

    return false;
  }
}

async function fetchDashboardSections(options: { force?: boolean } = {}) {
  if (sectionsRefreshPromise) {
    if (options.force) {
      sectionsRefreshQueued = true;
    }

    return sectionsRefreshPromise;
  }

  const mountId = dashboardMountId;
  const promise = (async () => {
    let success = false;

    do {
      sectionsRefreshQueued = false;
      success = await fetchDashboardSectionsOnce(mountId);
    } while (
      sectionsRefreshQueued &&
      dashboardMounted &&
      mountId === dashboardMountId
    );

    return success;
  })();

  sectionsRefreshPromise = promise;

  try {
    return await promise;
  } finally {
    if (sectionsRefreshPromise === promise) {
      sectionsRefreshPromise = null;
    }
  }
}

function setSubscriptionUpdating(
  sectionName: string,
  updating: boolean,
  local = false,
) {
  if (local || !updating) {
    setLocalSubscriptionAction(sectionName, updating && local);
  }

  const sectionsWidget = store.get().sectionsWidget;
  if (
    Boolean(sectionsWidget.subscriptionUpdatingSections[sectionName]) ===
    updating
  )
    return;
  const subscriptionUpdatingSections = {
    ...sectionsWidget.subscriptionUpdatingSections,
  };

  if (updating) {
    subscriptionUpdatingSections[sectionName] = true;
  } else {
    delete subscriptionUpdatingSections[sectionName];
  }

  store.set({
    sectionsWidget: {
      ...sectionsWidget,
      subscriptionUpdatingSections,
    },
  });
}

function setSelectorSwitching(sectionName: string, tag?: string) {
  const sectionsWidget = store.get().sectionsWidget;
  const selectorSwitchingSections = {
    ...sectionsWidget.selectorSwitchingSections,
  };

  if (tag) {
    selectorSwitchingSections[sectionName] = tag;
  } else {
    delete selectorSwitchingSections[sectionName];
  }

  store.set({
    sectionsWidget: {
      ...sectionsWidget,
      selectorSwitchingSections,
    },
  });
}

function sameLatencyProgress(
  left?: Forkop.LatencyActionProgress,
  right?: Forkop.LatencyActionProgress,
) {
  return (
    left?.completed === right?.completed &&
    left?.total === right?.total &&
    left?.failed === right?.failed
  );
}

function setLatencyFetching(
  sectionName: string,
  fetching: boolean,
  local = false,
  progress?: Forkop.LatencyActionProgress,
) {
  if (local || !fetching) {
    setLocalLatencyAction(sectionName, fetching && local);
  }

  const sectionsWidget = store.get().sectionsWidget;
  if (
    Boolean(sectionsWidget.latencyFetchingSections[sectionName]) === fetching &&
    (!progress ||
      sameLatencyProgress(
        sectionsWidget.latencyProgressSections[sectionName],
        progress,
      ))
  )
    return;
  const latencyFetchingSections = {
    ...sectionsWidget.latencyFetchingSections,
  };
  const latencyProgressSections = {
    ...sectionsWidget.latencyProgressSections,
  };

  if (fetching) {
    latencyFetchingSections[sectionName] = true;
    if (progress) {
      latencyProgressSections[sectionName] = progress;
    }
  } else {
    delete latencyFetchingSections[sectionName];
    delete latencyProgressSections[sectionName];
  }

  store.set({
    sectionsWidget: {
      ...sectionsWidget,
      latencyFetchingSections,
      latencyProgressSections,
    },
  });
}

type DashboardJobState =
  | Forkop.LatencyActionState
  | Forkop.SubscriptionUpdateJobState;

interface DashboardJobOrder {
  jobId: string;
  startedAt: number;
  tick: number;
  updatedAt: number;
}

const lastDashboardJob = {
  latency: new Map<string, { order: DashboardJobOrder; local: boolean }>(),
  subscription: new Map<string, { order: DashboardJobOrder; local: boolean }>(),
};

function dashboardJobOrder(
  jobId: string,
  state?: DashboardJobState,
): DashboardJobOrder {
  // Both workers generate their IDs from the router's seconds and fractional tick.
  const timestamp = /^(\d+)-(\d+)$/.exec(jobId);
  return {
    jobId,
    startedAt: timestamp ? Number(timestamp[1]) : (state?.started_at ?? 0),
    tick: Number(timestamp?.[2] ?? 0),
    updatedAt: state?.updated_at ?? 0,
  };
}

function compareDashboardJobs(
  left: DashboardJobOrder,
  right: DashboardJobOrder,
) {
  return (
    left.startedAt - right.startedAt ||
    left.tick - right.tick ||
    left.updatedAt - right.updatedAt ||
    left.jobId.localeCompare(right.jobId)
  );
}

function rememberDashboardJob(
  kind: Forkop.DashboardJobKind,
  sectionName: string,
  order: DashboardJobOrder,
  local = false,
) {
  const jobs = lastDashboardJob[kind];
  const previous = jobs.get(sectionName);
  if (previous?.order.jobId === order.jobId) {
    if (compareDashboardJobs(order, previous.order) > 0)
      jobs.set(sectionName, { order, local: previous.local || local });
  } else {
    jobs.set(sectionName, { order, local });
  }
}

function setJobFeedback(
  kind: Forkop.DashboardJobKind,
  sectionName: string,
  feedback: Forkop.DashboardJobFeedback,
) {
  const sectionsWidget = store.get().sectionsWidget;
  const current = sectionsWidget.jobFeedback[sectionName]?.[kind];
  if (
    current?.state === feedback.state &&
    current.jobId === feedback.jobId &&
    current.subscriptionPhase === feedback.subscriptionPhase &&
    sameLatencyProgress(current.latencyProgress, feedback.latencyProgress)
  )
    return;
  store.set({
    sectionsWidget: {
      ...sectionsWidget,
      jobFeedback: {
        ...sectionsWidget.jobFeedback,
        [sectionName]: {
          ...sectionsWidget.jobFeedback[sectionName],
          [kind]: feedback,
        },
      },
    },
  });
}

function updateRunningJob(
  kind: Forkop.DashboardJobKind,
  sectionName: string,
  jobId: string,
  state?: DashboardJobState,
) {
  rememberDashboardJob(kind, sectionName, dashboardJobOrder(jobId, state));
  if (kind === 'latency') {
    const progress = state && 'progress' in state ? state.progress : undefined;
    const widget = store.get().sectionsWidget;
    const previous = widget.latencyProgressSections[sectionName];
    const olderProgress =
      widget.jobFeedback[sectionName]?.latency?.jobId === jobId &&
      progress &&
      previous?.total === progress.total &&
      previous.completed > progress.completed;
    setLatencyFetching(
      sectionName,
      true,
      false,
      olderProgress ? previous : progress,
    );
  } else {
    setSubscriptionUpdating(sectionName, true);
  }

  setJobFeedback(kind, sectionName, {
    state: 'running',
    jobId,
    subscriptionPhase: state && 'phase' in state ? state.phase : undefined,
  });
}

function clearJobBusy(kind: Forkop.DashboardJobKind, sectionName: string) {
  if (kind === 'latency') setLatencyFetching(sectionName, false);
  else setSubscriptionUpdating(sectionName, false);
}

function finishDashboardJob(
  kind: Forkop.DashboardJobKind,
  sectionName: string,
  jobId: string,
  state: DashboardJobState,
) {
  if (handledJobs[kind].has(jobId)) return;
  rememberDashboardJob(kind, sectionName, dashboardJobOrder(jobId, state));
  clearJobBusy(kind, sectionName);
  if (pageUnloading) return;

  handledJobs[kind].add(jobId);
  const done = state.success === true;
  setJobFeedback(kind, sectionName, {
    jobId,
    state: done ? 'done' : 'failed',
    latencyProgress: 'progress' in state ? state.progress : undefined,
  });
  void ForkopShellMethods.uiActionAck(kind, jobId);
  if (kind === 'subscription' && shouldNotifyOwnedUiAction(kind, jobId)) {
    if (done) showToast(_('Subscriptions updated'), 'success');
    else showToast(_('Failed to update subscriptions'), 'error');
  }
  if (done || kind === 'latency') void fetchDashboardSections({ force: true });
  if (done && kind === 'subscription') void fetchServicesInfo();
}

async function followDashboardJob(
  kind: Forkop.DashboardJobKind,
  sectionName: string,
  jobId: string,
  reported?: DashboardJobState,
) {
  if (handledJobs[kind].has(jobId)) return;

  const getFeedback = () =>
    store.get().sectionsWidget.jobFeedback[sectionName]?.[kind];
  const ownsSection = () => getFeedback()?.jobId === jobId;
  rememberDashboardJob(
    kind,
    sectionName,
    dashboardJobOrder(jobId, reported),
    !reported && getFeedback()?.state === 'starting',
  );
  if (reported?.running === false) {
    finishDashboardJob(kind, sectionName, jobId, reported);
    return;
  }
  if (followedJobs[kind].has(jobId)) return;

  followedJobs[kind].add(jobId);
  const onRunning = (state: DashboardJobState) => {
    if (ownsSection() && !handledJobs[kind].has(jobId))
      updateRunningJob(kind, sectionName, jobId, state);
  };
  if (reported?.running === true)
    updateRunningJob(kind, sectionName, jobId, reported);
  else if (!reported) {
    setJobFeedback(kind, sectionName, { state: 'checking', jobId });
    if (kind === 'latency') setLatencyFetching(sectionName, true);
    else setSubscriptionUpdating(sectionName, true);
  }

  try {
    const response =
      kind === 'latency'
        ? await ForkopShellMethods.waitLatencyTestJob(jobId, onRunning)
        : await ForkopShellMethods.waitSubscriptionUpdateJob(jobId, onRunning);

    if (!ownsSection() || handledJobs[kind].has(jobId)) return;
    if (response.success) {
      finishDashboardJob(kind, sectionName, jobId, response.data);
    } else {
      clearJobBusy(kind, sectionName);
      if (pageUnloading) return;
      setJobFeedback(kind, sectionName, {
        jobId,
        state: response.jobMissing ? 'expired' : 'interrupted',
      });
      if (response.jobMissing) handledJobs[kind].add(jobId);
    }
  } catch (error) {
    logger.error('[DASHBOARD]', 'Could not read dashboard job status', error);
    if (ownsSection() && !handledJobs[kind].has(jobId)) {
      clearJobBusy(kind, sectionName);
      if (!pageUnloading)
        setJobFeedback(kind, sectionName, { jobId, state: 'interrupted' });
    }
  } finally {
    followedJobs[kind].delete(jobId);
  }
}

function isRelevantReportedJob(
  kind: Forkop.DashboardJobKind,
  section: string,
  order: DashboardJobOrder,
  state: DashboardJobState,
) {
  const feedback = store.get().sectionsWidget.jobFeedback[section]?.[kind];
  if (feedback?.state === 'starting') return false;
  if (feedback?.jobId === order.jobId)
    return feedback.state !== 'interrupted' || state.running === false;
  const last = lastDashboardJob[kind].get(section);
  if (
    last?.local &&
    (feedback?.state === 'checking' ||
      feedback?.state === 'running' ||
      feedback?.state === 'interrupted')
  )
    return false;
  return !last || compareDashboardJobs(order, last.order) > 0;
}

function followDashboardActionsFromUiState(uiState: Forkop.UiState) {
  for (const kind of ['subscription', 'latency'] as const) {
    const latest = new Map<
      string,
      { order: DashboardJobOrder; state: DashboardJobState }
    >();
    for (const state of uiState.actions[kind] || []) {
      if (!state.job_id || handledJobs[kind].has(state.job_id)) continue;
      if (state.section) {
        const order = dashboardJobOrder(state.job_id, state);
        if (!isRelevantReportedJob(kind, state.section, order, state)) continue;
        const current = latest.get(state.section);
        if (!current || compareDashboardJobs(order, current.order) > 0)
          latest.set(state.section, { order, state });
      } else if (state.running === false) {
        handledJobs[kind].add(state.job_id);
        void ForkopShellMethods.uiActionAck(kind, state.job_id);
      }
    }
    for (const [section, { order, state }] of latest)
      void followDashboardJob(kind, section, order.jobId, state);
  }
}

function startActionStateWatcher() {
  if (actionStateUnsubscribe) {
    return;
  }

  actionStateUnsubscribe = subscribeRuntimeUiState((uiState) => {
    if (dashboardMounted) {
      followDashboardActionsFromUiState(uiState);
    }
  });
}

function stopActionStateWatcher() {
  if (!actionStateUnsubscribe) {
    return;
  }

  actionStateUnsubscribe();
  actionStateUnsubscribe = null;
}

function applyBandwidth(data: { up: number; down: number }) {
  store.set({ bandwidthWidget: { loading: false, failed: false, data } });
}

function applyConnectionsSnapshot(snapshot: ConnectionsSnapshot) {
  store.set({
    trafficTotalWidget: {
      loading: false,
      failed: false,
      data: {
        downloadTotal: snapshot.downloadTotal,
        uploadTotal: snapshot.uploadTotal,
      },
    },
    systemInfoWidget: {
      loading: false,
      failed: false,
      data: {
        connections: snapshot.connections?.length || 0,
        memory: snapshot.memory || 0,
      },
    },
  });
}

function canUpdateTelemetry(dataUpdatesId: number) {
  return (
    dashboardMounted &&
    dataUpdatesId === dashboardDataUpdatesId &&
    getDashboardServiceAvailability() === 'running'
  );
}

async function pollTelemetrySnapshot(dataUpdatesId: number) {
  if (
    !canUpdateTelemetry(dataUpdatesId) ||
    telemetryPolling ||
    document.hidden ||
    pageUnloading
  ) {
    return;
  }
  telemetryPolling = true;
  try {
    const response = await ForkopShellMethods.getClashApiConnections();
    if (!canUpdateTelemetry(dataUpdatesId)) {
      return;
    }
    if (
      !response.success ||
      !response.data ||
      typeof response.data !== 'object'
    ) {
      throw new Error('failed to fetch controller telemetry');
    }
    const snapshot = response.data as ConnectionsSnapshot;
    if (
      !Number.isFinite(snapshot.downloadTotal) ||
      snapshot.downloadTotal < 0 ||
      !Number.isFinite(snapshot.uploadTotal) ||
      snapshot.uploadTotal < 0
    ) {
      throw new Error('invalid controller traffic counters');
    }
    const time = performance.now();
    const previous = previousTelemetry;
    const elapsed = previous ? (time - previous.time) / 1000 : 0;
    const validDelta =
      previous &&
      elapsed > 0 &&
      snapshot.downloadTotal >= previous.downloadTotal &&
      snapshot.uploadTotal >= previous.uploadTotal;
    applyBandwidth({
      down: validDelta
        ? (snapshot.downloadTotal - previous.downloadTotal) / elapsed
        : 0,
      up: validDelta
        ? (snapshot.uploadTotal - previous.uploadTotal) / elapsed
        : 0,
    });
    previousTelemetry = {
      downloadTotal: snapshot.downloadTotal,
      uploadTotal: snapshot.uploadTotal,
      time,
    };
    applyConnectionsSnapshot(snapshot);
  } catch (error) {
    if (!canUpdateTelemetry(dataUpdatesId)) {
      return;
    }
    logger.warn('[DASHBOARD]', 'controller telemetry polling failed', error);
    previousTelemetry = null;
    const current = store.get();
    store.set({
      bandwidthWidget: {
        ...current.bandwidthWidget,
        loading: false,
        failed: true,
      },
      trafficTotalWidget: {
        ...current.trafficTotalWidget,
        loading: false,
        failed: true,
      },
      systemInfoWidget: {
        ...current.systemInfoWidget,
        loading: false,
        failed: true,
      },
    });
  } finally {
    telemetryPolling = false;
  }
}

function startTelemetryPolling(dataUpdatesId: number) {
  if (telemetryPollTimer) {
    return;
  }
  void pollTelemetrySnapshot(dataUpdatesId);
  telemetryPollTimer = setInterval(() => {
    void pollTelemetrySnapshot(dataUpdatesId);
  }, TELEMETRY_RPC_POLL_INTERVAL_MS);
}

async function connectToClashSockets(dataUpdatesId: number) {
  const mountId = dashboardMountId;
  const sections = await CustomForkopMethods.getConfigSections().catch(
    (error) => {
      logger.warn('[DASHBOARD]', 'controller settings unavailable', error);
      return [];
    },
  );
  const settings = sections.find((section) => section['.type'] === 'settings');

  if (
    !dashboardMounted ||
    mountId !== dashboardMountId ||
    dataUpdatesId !== dashboardDataUpdatesId ||
    !canUpdateTelemetry(dataUpdatesId)
  ) {
    return;
  }

  if (!canUseDirectClashApi(settings)) {
    startTelemetryPolling(dataUpdatesId);
    return;
  }
  const clashApiSecret = encodeURIComponent(settings?.yacd_secret_key || '');

  socket.subscribe(
    `${getClashWsUrl()}/traffic?token=${clashApiSecret}`,
    (msg) => {
      if (
        dataUpdatesId !== dashboardDataUpdatesId ||
        getDashboardServiceAvailability() === 'stopped'
      ) {
        return;
      }

      const parsedMsg = JSON.parse(msg);

      applyBandwidth({ up: parsedMsg.up, down: parsedMsg.down });
    },
    (_err) => {
      if (
        dataUpdatesId !== dashboardDataUpdatesId ||
        getDashboardServiceAvailability() === 'stopped'
      ) {
        return;
      }

      logger.error(
        '[DASHBOARD]',
        'connectToClashSockets - traffic: failed to connect to',
        getClashWsUrl(),
      );
      store.set({
        bandwidthWidget: {
          loading: false,
          failed: true,
          data: { up: 0, down: 0 },
        },
      });
    },
  );

  socket.subscribe(
    `${getClashWsUrl()}/connections?token=${clashApiSecret}`,
    (msg) => {
      if (
        dataUpdatesId !== dashboardDataUpdatesId ||
        getDashboardServiceAvailability() === 'stopped'
      ) {
        return;
      }

      const parsedMsg = JSON.parse(msg);

      applyConnectionsSnapshot(parsedMsg);
    },
    (_err) => {
      if (
        dataUpdatesId !== dashboardDataUpdatesId ||
        getDashboardServiceAvailability() === 'stopped'
      ) {
        return;
      }

      logger.error(
        '[DASHBOARD]',
        'connectToClashSockets - connections: failed to connect to',
        getClashWsUrl(),
      );
      store.set({
        trafficTotalWidget: {
          loading: false,
          failed: true,
          data: { downloadTotal: 0, uploadTotal: 0 },
        },
        systemInfoWidget: {
          loading: false,
          failed: true,
          data: {
            connections: 0,
            memory: 0,
          },
        },
      });
    },
  );
}

function getDashboardServiceAvailability() {
  const service = store.get().servicesInfoWidget;

  return getServiceAvailability({
    loading: service.loading,
    failed: service.failed,
    running: service.data.forkopRunning,
  });
}

function stopDashboardDataUpdates() {
  dashboardDataUpdatesStarted = false;
  dashboardDataUpdatesId += 1;
  previousTelemetry = null;
  if (telemetryPollTimer) {
    clearInterval(telemetryPollTimer);
    telemetryPollTimer = null;
  }

  if (sectionsRefreshTimer) {
    clearInterval(sectionsRefreshTimer);
    sectionsRefreshTimer = null;
  }

  sectionsRefreshQueued = false;
  socket.resetAll();
}

function startDashboardDataUpdates() {
  if (
    dashboardDataUpdatesStarted ||
    !dashboardMounted ||
    getDashboardServiceAvailability() === 'stopped'
  ) {
    return;
  }

  dashboardDataUpdatesStarted = true;
  const dataUpdatesId = ++dashboardDataUpdatesId;
  void fetchDashboardSections({ force: true });
  void connectToClashSockets(dataUpdatesId);
  sectionsRefreshTimer = setInterval(() => {
    void fetchDashboardSections();
  }, SECTIONS_REFRESH_INTERVAL_MS);
}

function syncDashboardServiceAvailability() {
  const availability = getDashboardServiceAvailability();
  const stopped = availability === 'stopped';
  const container = document.getElementById('dashboard-status');

  container?.classList.toggle('fkp_dashboard-page--service-stopped', stopped);

  if (availability !== 'running') {
    stopDashboardDataUpdates();
    if (availability === 'unavailable') {
      const sectionsWidget = store.get().sectionsWidget;
      const hasData = sectionsWidget.data.length > 0;
      store.set({
        sectionsWidget: {
          ...sectionsWidget,
          loading: false,
          failed: !hasData,
          stale: hasData,
        },
      });
    }
    return;
  }

  startDashboardDataUpdates();
}

// Handlers

async function handleChooseOutbound(
  sectionName: string,
  selector: string,
  tag: string,
) {
  const sectionsWidget = store.get().sectionsWidget;
  const section = sectionsWidget.data.find(
    (item) => item.sectionName === sectionName,
  );

  if (
    !section?.withTagSelect ||
    sectionsWidget.selectorSwitchingSections[sectionName] ||
    section.outbounds.some(
      (outbound) => outbound.code === tag && outbound.selected,
    )
  ) {
    return;
  }

  setSelectorSwitching(sectionName, tag);

  try {
    await ForkopShellMethods.setClashApiGroupProxy(selector, tag);
    await fetchDashboardSections({ force: true });
  } finally {
    setSelectorSwitching(sectionName);
  }
}

function getInitialLatencyProgress(
  latencyType: Forkop.LatencyActionState['latency_type'],
  tag: string,
): Forkop.LatencyActionProgress | undefined {
  if (latencyType !== 'proxy_list') {
    return undefined;
  }

  try {
    const tags = JSON.parse(tag);
    if (!Array.isArray(tags)) {
      return undefined;
    }

    const total = tags.filter(
      (item) => typeof item === 'string' && item.length > 0,
    ).length;

    return total > 0 ? { completed: 0, total, failed: 0 } : undefined;
  } catch {
    return undefined;
  }
}

async function handleTestLatency(
  latencyType: Forkop.LatencyActionState['latency_type'],
  sectionName: string,
  tag: string,
  timeout?: string,
) {
  const widget = store.get().sectionsWidget;
  const feedback = widget.jobFeedback[sectionName]?.latency;
  if (
    widget.latencyFetchingSections[sectionName] ||
    (feedback?.state === 'interrupted' && feedback.jobId)
  ) {
    return;
  }

  setJobFeedback('latency', sectionName, { state: 'starting' });
  setLatencyFetching(
    sectionName,
    true,
    true,
    getInitialLatencyProgress(latencyType, tag),
  );
  try {
    const startResponse = await ForkopShellMethods.latencyTestStart(
      latencyType,
      sectionName,
      tag,
      timeout,
    );

    if (!startResponse.success) {
      throw new Error(startResponse.error);
    }

    await followDashboardJob('latency', sectionName, startResponse.data.job_id);
  } catch (error) {
    logger.error('[DASHBOARD]', 'handleTestLatency: failed', error);
    setLatencyFetching(sectionName, false);
    if (!pageUnloading) {
      setJobFeedback('latency', sectionName, { state: 'interrupted' });
      void refreshRuntimeUiState({ force: true });
    }
  }
}

function handleCopyOutbound(outbound: Forkop.Outbound) {
  const link = outbound.link;

  if (link && isCopyableProxyLink(link)) {
    copyToClipboard(link);
    return;
  }

  showToast(_('Proxy link is unavailable'), 'error');
}

function formatUrlTestModalValue(value: unknown) {
  if (typeof value === 'boolean') {
    return value ? _('Yes') : _('No');
  }

  const text = `${value ?? ''}`.trim();
  return text || _('No');
}

function getUrlTestLatencyClass(latency: number) {
  if (!latency) {
    return 'fkp_dashboard-page__outbound-grid__item__latency--empty';
  }

  if (latency < 800) {
    return 'fkp_dashboard-page__outbound-grid__item__latency--green';
  }

  if (latency < 1500) {
    return 'fkp_dashboard-page__outbound-grid__item__latency--yellow';
  }

  return 'fkp_dashboard-page__outbound-grid__item__latency--red';
}

function formatUrlTestLatency(latency: number) {
  return latency ? `${latency}ms` : 'N/A';
}

function renderDetailsUrl(value: unknown) {
  const url = `${value ?? ''}`.trim();

  if (!/^https?:\/\//i.test(url)) {
    return E('span', {}, formatUrlTestModalValue(value));
  }

  return E(
    'a',
    {
      class: 'fkp_dashboard-page__urltest-details__url',
      href: url,
      target: '_blank',
      rel: 'noopener noreferrer',
    },
    url,
  );
}

function getDetectedCountryFlag(country?: string) {
  const code = `${country || ''}`.trim().toUpperCase();

  if (!/^[A-Z]{2}$/.test(code)) {
    return '';
  }

  return String.fromCodePoint(
    ...code.split('').map((char) => 0x1f1e6 + char.charCodeAt(0) - 65),
  );
}

function renderDetailsMemberName(member: Forkop.UrlTestMember) {
  const countryFlag = getDetectedCountryFlag(member.country);
  if (!countryFlag) {
    return renderFlagEmojis(member.displayName);
  }

  return [
    E(
      'span',
      { class: 'fkp_dashboard-page__urltest-details__country-badge' },
      countryFlag,
    ),
    ...renderFlagEmojis(member.displayName),
  ];
}

function renderUrlTestSelectedValue(info: Forkop.UrlTestInfo) {
  const selectedMember = info.outbounds.find((member) => member.selected);
  const selectedName =
    selectedMember?.displayName || info.selectedName || info.selectedCode || '';
  const name = formatUrlTestModalValue(selectedName);

  if (name === _('No')) {
    return E('span', {}, name);
  }

  return E(
    'span',
    { class: 'fkp_dashboard-page__urltest-details__selected-value' },
    [
      E(
        'span',
        { class: 'fkp_dashboard-page__urltest-details__selected-name' },
        selectedMember ? renderDetailsMemberName(selectedMember) : name,
      ),
      ...(selectedMember?.type
        ? [
            E(
              'span',
              { class: 'fkp_dashboard-page__urltest-details__selected-type' },
              selectedMember.type,
            ),
          ]
        : []),
      ...(selectedMember
        ? [
            E(
              'span',
              { class: getUrlTestLatencyClass(selectedMember.latency) },
              formatUrlTestLatency(selectedMember.latency),
            ),
          ]
        : []),
    ],
  );
}

function renderUrlTestCopyButton(
  title: string,
  onClick: (event: MouseEvent) => void,
) {
  return E(
    'button',
    {
      type: 'button',
      class: 'btn fkp_dashboard-page__urltest-details__copy-button',
      title,
      'aria-label': title,
      click: onClick,
    },
    renderCopyIcon24(),
  );
}

function renderUrlTestInfoModal(outbound: Forkop.Outbound) {
  const info = outbound.urlTestInfo;

  if (!info) {
    return E('div', {}, _('URLTest details are unavailable'));
  }

  const fields: Array<{
    label: string;
    value?: unknown;
    children?: Array<HTMLElement | string>;
  }> = [
    {
      label: _('Selected'),
      children: [renderUrlTestSelectedValue(info)],
    },
    { label: _('Testing URL'), children: [renderDetailsUrl(info.url)] },
    { label: _('Interval'), value: info.interval },
    { label: _('Tolerance'), value: info.tolerance },
    { label: _('Idle timeout'), value: info.idleTimeout },
    {
      label: _('Interrupt connections'),
      value: info.interruptExistConnections,
    },
  ];

  return E('div', { class: 'fkp_dashboard-page__urltest-details' }, [
    E(
      'dl',
      { class: 'fkp_dashboard-page__urltest-details__params' },
      fields.map(({ label, value, children }) =>
        E('div', { class: 'fkp_dashboard-page__urltest-details__param' }, [
          E('dt', {}, label),
          E(
            'dd',
            {},
            children || [E('span', {}, formatUrlTestModalValue(value))],
          ),
        ]),
      ),
    ),
    E('div', { class: 'fkp_dashboard-page__urltest-details__outbounds' }, [
      E(
        'div',
        { class: 'fkp_dashboard-page__urltest-details__outbounds-title' },
        _('Nodes'),
      ),
      E(
        'div',
        { class: 'fkp_dashboard-page__urltest-details__table' },
        info.outbounds.length
          ? info.outbounds.map((member) =>
              E(
                'div',
                {
                  class: [
                    'fkp_dashboard-page__urltest-details__row',
                    member.selected
                      ? 'fkp_dashboard-page__urltest-details__row--active'
                      : '',
                  ]
                    .filter(Boolean)
                    .join(' '),
                },
                [
                  E(
                    'div',
                    {
                      class: 'fkp_dashboard-page__urltest-details__row-name',
                    },
                    [
                      E('b', {}, renderDetailsMemberName(member)),
                      ...(member.type
                        ? [
                            E(
                              'span',
                              {
                                class:
                                  'fkp_dashboard-page__urltest-details__row-type',
                              },
                              member.type,
                            ),
                          ]
                        : []),
                    ],
                  ),
                  E(
                    'div',
                    {
                      class: 'fkp_dashboard-page__urltest-details__row-meta',
                    },
                    [
                      E(
                        'span',
                        { class: getUrlTestLatencyClass(member.latency) },
                        formatUrlTestLatency(member.latency),
                      ),
                    ],
                  ),
                  member.canCopyLink
                    ? renderUrlTestCopyButton(_('Copy proxy link'), (event) => {
                        event.preventDefault();
                        handleCopyOutbound(member);
                      })
                    : E('span', {
                        class:
                          'fkp_dashboard-page__urltest-details__copy-placeholder',
                      }),
                ],
              ),
            )
          : [
              E(
                'div',
                { class: 'fkp_dashboard-page__urltest-details__empty' },
                _('Node list is empty'),
              ),
            ],
      ),
    ]),
    E('div', { class: 'fkp_dashboard-page__urltest-details__footer' }, [
      E(
        'button',
        {
          type: 'button',
          class: 'btn cbi-button cbi-button-neutral',
          click: () => {
            ui.hideModal();
          },
        },
        _('Close'),
      ),
    ]),
  ]);
}

function handleShowUrlTestInfo(outbound: Forkop.Outbound) {
  if (!outbound.urlTestInfo) {
    return;
  }

  ui.showModal(
    `${_('URLTest details')}: ${
      outbound.urlTestInfo.displayName || outbound.displayName
    }`,
    renderUrlTestInfoModal(outbound),
  );
}

function renderPrioritySelectedValue(info: Forkop.PriorityInfo) {
  const selectedMember = info.outbounds.find((member) => member.selected);
  const selectedName =
    selectedMember?.displayName || info.selectedName || info.selectedCode || '';
  const name = formatUrlTestModalValue(selectedName);

  if (name === _('No')) {
    return E('span', {}, name);
  }

  return E(
    'span',
    { class: 'fkp_dashboard-page__urltest-details__selected-value' },
    [
      E(
        'span',
        {
          class: [
            'fkp_dashboard-page__urltest-details__selected-name',
            selectedMember
              ? 'fkp_dashboard-page__urltest-details__priority-name'
              : '',
          ]
            .filter(Boolean)
            .join(' '),
        },
        selectedMember ? renderPriorityMemberName(selectedMember) : name,
      ),
      ...(selectedMember?.type
        ? [
            E(
              'span',
              { class: 'fkp_dashboard-page__urltest-details__selected-type' },
              selectedMember.type,
            ),
          ]
        : []),
      ...(selectedMember
        ? [
            E(
              'span',
              { class: getUrlTestLatencyClass(selectedMember.latency) },
              formatUrlTestLatency(selectedMember.latency),
            ),
          ]
        : []),
    ],
  );
}

function renderPriorityMemberName(member: Forkop.PriorityMember) {
  const levelName = member.levelName || _('Level');

  return [
    E(
      'span',
      { class: 'fkp_dashboard-page__urltest-details__priority-number' },
      `#${member.levelIndex + 1}`,
    ),
    E(
      'span',
      { class: 'fkp_dashboard-page__urltest-details__priority-level' },
      levelName,
    ),
    E(
      'span',
      { class: 'fkp_dashboard-page__urltest-details__priority-node' },
      renderDetailsMemberName(member),
    ),
  ];
}

function renderPriorityInfoModal(outbound: Forkop.Outbound) {
  const info = outbound.priorityInfo;

  if (!info) {
    return E('div', {}, _('Priority details are unavailable'));
  }

  const fields: Array<{
    label: string;
    value?: unknown;
    children?: Array<HTMLElement | string>;
  }> = [
    {
      label: _('Selected'),
      children: [renderPrioritySelectedValue(info)],
    },
    { label: _('Check URL'), children: [renderDetailsUrl(info.healthUrl)] },
    {
      label: _('Check interval'),
      value: info.activeCheckInterval,
    },
    { label: _('Unavailability timeout'), value: info.checkTimeout },
    {
      label: _('Higher-level check interval'),
      value: info.recoveryCheckInterval,
    },
    {
      label: _('Select the fastest node'),
      value: info.pickFastest,
    },
    {
      label: _('Automatically select the fastest node in the current level'),
      value: info.switchToFasterSamePriority,
    },
    ...(info.switchToFasterSamePriority
      ? [
          {
            label: _('Faster server search interval'),
            value: info.fastestCheckInterval,
          },
        ]
      : []),
    {
      label: _('Interrupt connections'),
      value: info.interruptExistConnections,
    },
  ];

  return E('div', { class: 'fkp_dashboard-page__urltest-details' }, [
    E(
      'dl',
      { class: 'fkp_dashboard-page__urltest-details__params' },
      fields.map(({ label, value, children }) =>
        E('div', { class: 'fkp_dashboard-page__urltest-details__param' }, [
          E('dt', {}, label),
          E(
            'dd',
            {},
            children || [E('span', {}, formatUrlTestModalValue(value))],
          ),
        ]),
      ),
    ),
    E('div', { class: 'fkp_dashboard-page__urltest-details__outbounds' }, [
      E(
        'div',
        { class: 'fkp_dashboard-page__urltest-details__outbounds-title' },
        _('Nodes'),
      ),
      E(
        'div',
        { class: 'fkp_dashboard-page__urltest-details__table' },
        info.outbounds.length
          ? info.outbounds.map((member) =>
              E(
                'div',
                {
                  class: [
                    'fkp_dashboard-page__urltest-details__row',
                    member.selected
                      ? 'fkp_dashboard-page__urltest-details__row--active'
                      : '',
                  ]
                    .filter(Boolean)
                    .join(' '),
                },
                [
                  E(
                    'div',
                    {
                      class: 'fkp_dashboard-page__urltest-details__row-name',
                    },
                    [
                      E(
                        'b',
                        {
                          class:
                            'fkp_dashboard-page__urltest-details__priority-name',
                        },
                        renderPriorityMemberName(member),
                      ),
                      ...(member.type
                        ? [
                            E(
                              'span',
                              {
                                class:
                                  'fkp_dashboard-page__urltest-details__row-type',
                              },
                              member.type,
                            ),
                          ]
                        : []),
                    ],
                  ),
                  E(
                    'div',
                    {
                      class: 'fkp_dashboard-page__urltest-details__row-meta',
                    },
                    [
                      E(
                        'span',
                        { class: getUrlTestLatencyClass(member.latency) },
                        formatUrlTestLatency(member.latency),
                      ),
                    ],
                  ),
                  member.canCopyLink
                    ? renderUrlTestCopyButton(_('Copy proxy link'), (event) => {
                        event.preventDefault();
                        handleCopyOutbound(member);
                      })
                    : E('span', {
                        class:
                          'fkp_dashboard-page__urltest-details__copy-placeholder',
                      }),
                ],
              ),
            )
          : [
              E(
                'div',
                { class: 'fkp_dashboard-page__urltest-details__empty' },
                _('Node list is empty'),
              ),
            ],
      ),
    ]),
    E('div', { class: 'fkp_dashboard-page__urltest-details__footer' }, [
      E(
        'button',
        {
          type: 'button',
          class: 'btn cbi-button cbi-button-neutral',
          click: () => {
            ui.hideModal();
          },
        },
        _('Close'),
      ),
    ]),
  ]);
}

function handleShowPriorityInfo(outbound: Forkop.Outbound) {
  if (!outbound.priorityInfo) {
    return;
  }

  ui.showModal(
    `${_('Priority details')}: ${
      outbound.priorityInfo.displayName || outbound.displayName
    }`,
    renderPriorityInfoModal(outbound),
  );
}

async function handleUpdateSubscription(section: Forkop.OutboundGroup) {
  const widget = store.get().sectionsWidget;
  const feedback = widget.jobFeedback[section.sectionName]?.subscription;
  if (
    widget.subscriptionUpdatingSections[section.sectionName] ||
    (feedback?.state === 'interrupted' && feedback.jobId)
  ) {
    return;
  }

  setJobFeedback('subscription', section.sectionName, { state: 'starting' });
  setSubscriptionUpdating(section.sectionName, true, true);
  window.dispatchEvent(new CustomEvent('forkop:source-pool-changed'));

  try {
    const startResponse = await ForkopShellMethods.subscriptionUpdateStart(
      section.sectionName,
    );

    if (!startResponse.success) {
      throw new Error(startResponse.error);
    }

    const jobId = startResponse.data.job_id;
    markUiActionOwned('subscription', jobId);
    await followDashboardJob('subscription', section.sectionName, jobId);
  } catch (error) {
    logger.error('[DASHBOARD]', 'handleUpdateSubscription: failed', error);
    setSubscriptionUpdating(section.sectionName, false);
    if (!pageUnloading) {
      setJobFeedback('subscription', section.sectionName, {
        state: 'interrupted',
      });
      void refreshRuntimeUiState({ force: true });
    }
  }
}

function shallowRecordEqual<T>(
  left: Record<string, T>,
  right: Record<string, T>,
) {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);

  if (leftKeys.length !== rightKeys.length) {
    return false;
  }

  return leftKeys.every((key) => left[key] === right[key]);
}

function canUpdateLatencyProgressInline(
  prev: StoreType['sectionsWidget'],
  next: StoreType['sectionsWidget'],
) {
  return (
    prev.loading === next.loading &&
    prev.failed === next.failed &&
    prev.stale === next.stale &&
    prev.data === next.data &&
    shallowRecordEqual(
      prev.latencyFetchingSections,
      next.latencyFetchingSections,
    ) &&
    shallowRecordEqual(
      prev.subscriptionUpdatingSections,
      next.subscriptionUpdatingSections,
    ) &&
    shallowRecordEqual(
      prev.selectorSwitchingSections,
      next.selectorSwitchingSections,
    )
  );
}

function findLatencyTestButton(container: HTMLElement, sectionName: string) {
  return Array.from(
    container.querySelectorAll<HTMLButtonElement>(
      `.${LATENCY_TEST_BUTTON_CLASS}`,
    ),
  ).find((button) => button.dataset.latencySection === sectionName);
}

function updateLatencyProgressInline(
  sectionsWidget: StoreType['sectionsWidget'],
) {
  const container = document.getElementById('dashboard-sections-grid');

  if (!container) {
    return false;
  }

  const sectionNodes = Array.from(
    container.querySelectorAll<HTMLElement>('[data-connection-section]'),
  );
  for (const section of sectionsWidget.data) {
    const node = sectionNodes.find(
      (item) => item.dataset.connectionSection === section.sectionName,
    );
    if (!node) return false;
    updateDashboardJobStatus(
      node,
      sectionsWidget.jobFeedback[section.sectionName],
      Boolean(sectionsWidget.latencyFetchingSections[section.sectionName]),
      Boolean(sectionsWidget.subscriptionUpdatingSections[section.sectionName]),
    );
    if (!sectionsWidget.latencyFetchingSections[section.sectionName]) {
      continue;
    }

    const button = findLatencyTestButton(node, section.sectionName);
    const label = button?.querySelector<HTMLElement>(
      `.${LATENCY_TEST_BUTTON_LABEL_CLASS}`,
    );

    if (!label) {
      return false;
    }

    const text = getLatencyTestLabel(
      sectionsWidget.latencyProgressSections[section.sectionName],
    );

    if (label.textContent !== text) {
      label.textContent = text;
    }
  }

  return true;
}

// Renderer

async function renderSectionsWidget() {
  logger.debug('[DASHBOARD]', 'renderSectionsWidget');
  const sectionsWidget = store.get().sectionsWidget;
  const container = document.getElementById('dashboard-sections-grid');

  if (!container) {
    return;
  }

  const stale = document.getElementById('dashboard-sections-stale');
  if (stale) stale.hidden = !sectionsWidget.stale;
  const refresh = document.getElementById('dashboard-sections-refresh');
  if (refresh)
    refresh.onclick = () => {
      void fetchDashboardSections({ force: true });
    };

  if (sectionsWidget.loading || sectionsWidget.failed) {
    const renderedWidget = renderSections({
      loading: sectionsWidget.loading,
      failed: sectionsWidget.failed,
      section: {
        code: '',
        sectionName: '',
        displayName: '',
        outbounds: [],
        withTagSelect: false,
      },
      onTestLatency: () => {},
      onChooseOutbound: () => {},
      onCopyOutbound: () => {},
      onShowUrlTestInfo: () => {},
      onShowPriorityInfo: () => {},
      onUpdateSubscription: () => {},
      latencyFetching: false,
      latencyProgress: undefined,
      subscriptionUpdating: false,
      selectorSwitchingTag: undefined,
    });

    return preserveScrollForPage(() => {
      container.replaceChildren(renderedWidget);
    });
  }

  const renderedWidgets = sectionsWidget.data.map((section) =>
    renderSections({
      loading: sectionsWidget.loading,
      failed: sectionsWidget.failed,
      section,
      latencyFetching: Boolean(
        sectionsWidget.latencyFetchingSections[section.sectionName],
      ),
      latencyProgress:
        sectionsWidget.latencyProgressSections[section.sectionName],
      subscriptionUpdating: Boolean(
        sectionsWidget.subscriptionUpdatingSections[section.sectionName],
      ),
      jobFeedback: sectionsWidget.jobFeedback[section.sectionName],
      onCheckJob: (kind) => {
        const feedback =
          store.get().sectionsWidget.jobFeedback[section.sectionName]?.[kind];
        if (feedback?.state === 'interrupted' && feedback.jobId)
          void followDashboardJob(kind, section.sectionName, feedback.jobId);
      },
      selectorSwitchingTag:
        sectionsWidget.selectorSwitchingSections[section.sectionName],
      onTestLatency: (tag) => {
        if (section.withTagSelect) {
          if (Array.isArray(tag)) {
            return handleTestLatency(
              'proxy_list',
              section.sectionName,
              JSON.stringify(tag),
            );
          }

          return handleTestLatency('group', section.sectionName, tag);
        }

        return handleTestLatency(
          'proxy',
          section.sectionName,
          Array.isArray(tag) ? JSON.stringify(tag) : tag,
          section.latencyTestTimeout,
        );
      },
      onChooseOutbound: (sectionName, selector, tag) => {
        void handleChooseOutbound(sectionName, selector, tag);
      },
      onCopyOutbound: (_section, outbound) => {
        handleCopyOutbound(outbound);
      },
      onShowUrlTestInfo: (outbound) => {
        handleShowUrlTestInfo(outbound);
      },
      onShowPriorityInfo: (outbound) => {
        handleShowPriorityInfo(outbound);
      },
      onUpdateSubscription: (section) => {
        void handleUpdateSubscription(section);
      },
    }),
  );

  return preserveScrollForPage(() => {
    replaceSectionsPreservingSearch(
      container,
      renderedWidgets.length
        ? renderedWidgets
        : [
            E(
              'p',
              { role: 'status' },
              _('No outgoing connections to display.'),
            ),
          ],
    );
  });
}

async function renderBandwidthWidget() {
  logger.debug('[DASHBOARD]', 'renderBandwidthWidget');
  const traffic = store.get().bandwidthWidget;

  const container = document.getElementById('dashboard-widget-traffic');

  if (!container) {
    return;
  }

  if (traffic.loading || traffic.failed) {
    const renderedWidget = renderWidget({
      loading: traffic.loading,
      failed: traffic.failed,
      title: '',
      items: [],
    });

    return container.replaceChildren(renderedWidget);
  }

  const renderedWidget = renderWidget({
    loading: traffic.loading,
    failed: traffic.failed,
    title: _('Traffic'),
    items: [
      { key: _('Uplink'), value: `${prettyBytes(traffic.data.up)}/s` },
      { key: _('Downlink'), value: `${prettyBytes(traffic.data.down)}/s` },
    ],
  });

  container.replaceChildren(renderedWidget);
}

async function renderTrafficTotalWidget() {
  logger.debug('[DASHBOARD]', 'renderTrafficTotalWidget');
  const trafficTotalWidget = store.get().trafficTotalWidget;

  const container = document.getElementById('dashboard-widget-traffic-total');

  if (!container) {
    return;
  }

  if (trafficTotalWidget.loading || trafficTotalWidget.failed) {
    const renderedWidget = renderWidget({
      loading: trafficTotalWidget.loading,
      failed: trafficTotalWidget.failed,
      title: '',
      items: [],
    });

    return container.replaceChildren(renderedWidget);
  }

  const renderedWidget = renderWidget({
    loading: trafficTotalWidget.loading,
    failed: trafficTotalWidget.failed,
    title: _('Traffic Total'),
    items: [
      {
        key: _('Uplink'),
        value: String(prettyBytes(trafficTotalWidget.data.uploadTotal)),
      },
      {
        key: _('Downlink'),
        value: String(prettyBytes(trafficTotalWidget.data.downloadTotal)),
      },
    ],
  });

  container.replaceChildren(renderedWidget);
}

async function renderSystemInfoWidget() {
  logger.debug('[DASHBOARD]', 'renderSystemInfoWidget');
  const systemInfoWidget = store.get().systemInfoWidget;

  const container = document.getElementById('dashboard-widget-system-info');

  if (!container) {
    return;
  }

  if (systemInfoWidget.loading || systemInfoWidget.failed) {
    const renderedWidget = renderWidget({
      loading: systemInfoWidget.loading,
      failed: systemInfoWidget.failed,
      title: '',
      items: [],
    });

    return container.replaceChildren(renderedWidget);
  }

  const renderedWidget = renderWidget({
    loading: systemInfoWidget.loading,
    failed: systemInfoWidget.failed,
    title: _('System info'),
    items: [
      {
        key: _('Active Connections'),
        value: String(systemInfoWidget.data.connections),
      },
      {
        key: _('Memory Usage'),
        value: String(prettyBytes(systemInfoWidget.data.memory)),
      },
    ],
  });

  container.replaceChildren(renderedWidget);
}

async function renderServicesInfoWidget() {
  logger.debug('[DASHBOARD]', 'renderServicesInfoWidget');
  const servicesInfoWidget = store.get().servicesInfoWidget;

  const container = document.getElementById('dashboard-widget-service-info');

  if (!container) {
    return;
  }

  if (servicesInfoWidget.loading || servicesInfoWidget.failed) {
    const renderedWidget = renderWidget({
      loading: servicesInfoWidget.loading,
      failed: servicesInfoWidget.failed,
      title: '',
      items: [],
    });

    return container.replaceChildren(renderedWidget);
  }

  const renderedWidget = renderWidget({
    loading: servicesInfoWidget.loading,
    failed: servicesInfoWidget.failed,
    title: _('Services info'),
    items: [
      {
        key: 'Forkop',
        value: servicesInfoWidget.data.forkopRunning
          ? _('✔ Running')
          : _('✘ Stopped'),
        attributes: {
          class: servicesInfoWidget.data.forkopRunning
            ? 'fkp_dashboard-page__widgets-section__item__row--success'
            : 'fkp_dashboard-page__widgets-section__item__row--error',
        },
      },
      {
        key: 'Sing-box',
        value: servicesInfoWidget.data.singbox
          ? _('✔ Running')
          : _('✘ Stopped'),
        attributes: {
          class: servicesInfoWidget.data.singbox
            ? 'fkp_dashboard-page__widgets-section__item__row--success'
            : 'fkp_dashboard-page__widgets-section__item__row--error',
        },
      },
    ],
  });

  container.replaceChildren(renderedWidget);
}

async function onStoreUpdate(
  next: StoreType,
  prev: StoreType,
  diff: Partial<StoreType>,
) {
  if (diff.sectionsWidget) {
    const inlineUpdated =
      canUpdateLatencyProgressInline(
        prev.sectionsWidget,
        next.sectionsWidget,
      ) && updateLatencyProgressInline(next.sectionsWidget);

    if (!inlineUpdated) {
      renderSectionsWidget();
    }
  }

  if (diff.bandwidthWidget) {
    renderBandwidthWidget();
  }

  if (diff.trafficTotalWidget) {
    renderTrafficTotalWidget();
  }

  if (diff.systemInfoWidget) {
    renderSystemInfoWidget();
  }

  if (diff.servicesInfoWidget) {
    syncDashboardServiceAvailability();
    renderServicesInfoWidget();
  }
}

async function onPageMount() {
  // Cleanup before mount
  onPageUnmount();

  dashboardMounted = true;
  dashboardMountId += 1;
  const mountId = dashboardMountId;
  const hasRuntimeSnapshot = Boolean(getCachedRuntimeUiState());

  if (!hasRuntimeSnapshot) {
    const uiState = await refreshRuntimeUiState({ force: true });

    if (!dashboardMounted || mountId !== dashboardMountId) {
      return;
    }

    if (!uiState) {
      void fetchServicesInfo();
    }
  }

  // Add new listener
  store.subscribe(onStoreUpdate);
  startActionStateWatcher();
  void renderSectionsWidget();
  void renderBandwidthWidget();
  void renderTrafficTotalWidget();
  void renderSystemInfoWidget();
  void renderServicesInfoWidget();
  syncDashboardServiceAvailability();

  if (hasRuntimeSnapshot) {
    void refreshRuntimeUiState({ force: true });
  }
}

function onPageUnmount() {
  dashboardMounted = false;
  dashboardMountId += 1;

  stopDashboardDataUpdates();
  stopActionStateWatcher();
  sectionsRefreshQueued = false;
  sectionsRefreshPromise = null;
  // Remove old listener
  store.unsubscribe(onStoreUpdate);
  // Clear store
  store.reset(['bandwidthWidget', 'trafficTotalWidget', 'systemInfoWidget']);
}

let dashboardLifecycleRegistered = false;
let dashboardControllerInitialized = false;

function registerLifecycleListeners() {
  if (dashboardLifecycleRegistered) {
    return;
  }

  dashboardLifecycleRegistered = true;

  store.subscribe((next, prev, diff) => {
    if (
      diff.tabService &&
      next.tabService.current !== prev.tabService.current
    ) {
      logger.debug(
        '[DASHBOARD]',
        'active tab diff event, active tab:',
        diff.tabService.current,
      );
      const isDashboardVisible = next.tabService.current === 'dashboard';

      if (isDashboardVisible) {
        logger.debug(
          '[DASHBOARD]',
          'registerLifecycleListeners',
          'onPageMount',
        );
        return onPageMount();
      }

      if (!isDashboardVisible) {
        logger.debug(
          '[DASHBOARD]',
          'registerLifecycleListeners',
          'onPageUnmount',
        );
        return onPageUnmount();
      }
    }
  });
}

export async function initController(): Promise<void> {
  if (dashboardControllerInitialized) {
    return;
  }

  dashboardControllerInitialized = true;

  onMount('dashboard-status').then(() => {
    logger.debug('[DASHBOARD]', 'initController', 'onMount');
    registerLifecycleListeners();
    if (
      store.get().tabService.current === 'dashboard' ||
      isActiveLuciTab('dashboard')
    ) {
      onPageMount();
    }
  });
}
