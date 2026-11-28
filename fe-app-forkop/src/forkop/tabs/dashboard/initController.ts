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
import {
  replaceDashboardSections,
  updateDashboardJobStatus,
} from './partials/renderSections';
import { invalidateSourceEvidence } from './partials/sourceEvidence';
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
import { renderFlagEmojis, renderSections, renderWidget } from './partials';
import { fetchServicesInfo } from '../../fetchers/fetchServicesInfo';
import { Forkop } from '../../types';
import {
  getCachedRuntimeUiState,
  refreshRuntimeUiState,
  subscribeRuntimeUiState,
} from '../../services/runtimeUiState.service';
import { isActiveLuciTab } from '../../helpers/isActiveLuciTab';
import { getServiceAvailability } from '../../helpers/serviceAvailability';
import {
  dashboardJobOrder,
  rememberDashboardJob,
  selectDashboardJobs,
  type DashboardJobState,
} from './jobSelection';

const SECTIONS_REFRESH_INTERVAL_MS = 10000;
const TELEMETRY_RPC_POLL_INTERVAL_MS = 3000;
const TELEMETRY_SOCKET_IDLE_MS = 5000;
let telemetryPollTimer: ReturnType<typeof setInterval> | null = null;
let telemetryPolling = false;
let stopDirectTelemetry: (() => void) | null = null;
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
const renderedSectionState = new WeakMap<HTMLElement, string>();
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
  window.addEventListener('forkop:configuration-changed', () =>
    invalidateSourceEvidence(),
  );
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
  if (kind === 'subscription') {
    invalidateSourceEvidence(sectionName);
    if (done) void fetchServicesInfo();
  }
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

function followDashboardActionsFromUiState(uiState: Forkop.UiState) {
  const { jobFeedback } = store.get().sectionsWidget;
  for (const kind of ['subscription', 'latency'] as const) {
    const states = uiState.actions[kind] || [];
    for (const [
      section,
      { order, state },
    ] of selectDashboardJobs<DashboardJobState>(kind, states, jobFeedback))
      void followDashboardJob(kind, section, order.jobId, state);

    for (const state of states) {
      if (
        !state.section &&
        state.running === false &&
        state.job_id &&
        !handledJobs[kind].has(state.job_id)
      ) {
        handledJobs[kind].add(state.job_id);
        void ForkopShellMethods.uiActionAck(kind, state.job_id);
      }
    }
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

function validTelemetryValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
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
      !validTelemetryValue(snapshot.downloadTotal) ||
      !validTelemetryValue(snapshot.uploadTotal)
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
  const unsubscribe: Array<() => void> = [];
  const isCurrent = () =>
    stopDirectTelemetry === stop && canUpdateTelemetry(dataUpdatesId);
  const stop = () => {
    if (stopDirectTelemetry === stop) stopDirectTelemetry = null;
    for (const dispose of unsubscribe.splice(0)) dispose();
  };
  const useRpc = () => {
    if (!isCurrent()) return;
    stop();
    startTelemetryPolling(dataUpdatesId);
  };
  stopDirectTelemetry = stop;

  function watch(
    path: 'traffic' | 'connections',
    apply: (frame: Record<string, unknown>) => boolean,
  ) {
    if (!isCurrent()) return;
    const url = `${getClashWsUrl()}/${path}?token=${clashApiSecret}`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(useRpc, TELEMETRY_SOCKET_IDLE_MS);
    };
    const receive = (message: string) => {
      if (!isCurrent()) return;
      let frame: unknown;
      try {
        frame = JSON.parse(message);
      } catch {
        return;
      }
      if (
        frame &&
        typeof frame === 'object' &&
        apply(frame as Record<string, unknown>) &&
        isCurrent()
      )
        arm();
    };
    unsubscribe.push(() => {
      clearTimeout(timer);
      socket.unsubscribe(url, receive, useRpc);
    });
    arm();
    socket.subscribe(url, receive, useRpc);
  }

  watch('traffic', ({ up, down }) => {
    if (!validTelemetryValue(up) || !validTelemetryValue(down)) return false;
    applyBandwidth({ up, down });
    return true;
  });
  watch('connections', (frame) => {
    const { downloadTotal, uploadTotal, connections, memory } = frame;
    if (
      !validTelemetryValue(downloadTotal) ||
      !validTelemetryValue(uploadTotal) ||
      (connections !== null && !Array.isArray(connections)) ||
      !validTelemetryValue(memory)
    )
      return false;
    applyConnectionsSnapshot({
      downloadTotal,
      uploadTotal,
      connections: connections ?? [],
      memory,
    });
    return true;
  });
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
  stopDirectTelemetry?.();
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

function canUpdateSectionsInline(
  prev: StoreType['sectionsWidget'],
  next: StoreType['sectionsWidget'],
) {
  return (
    prev.loading === next.loading &&
    prev.failed === next.failed &&
    prev.stale === next.stale &&
    prev.data === next.data &&
    shallowRecordEqual(
      prev.selectorSwitchingSections,
      next.selectorSwitchingSections,
    )
  );
}

function sectionJobStatus(
  section: string,
  widget: StoreType['sectionsWidget'],
) {
  return {
    jobFeedback: widget.jobFeedback[section],
    latencyFetching: Boolean(widget.latencyFetchingSections[section]),
    subscriptionUpdating: Boolean(widget.subscriptionUpdatingSections[section]),
    latencyProgress: widget.latencyProgressSections[section],
  };
}

function updateSectionStatus(
  node: HTMLElement,
  section: string,
  widget: StoreType['sectionsWidget'],
) {
  const state = sectionJobStatus(section, widget);
  updateDashboardJobStatus(
    node,
    state.jobFeedback,
    state.latencyFetching,
    state.subscriptionUpdating,
    state.latencyProgress,
  );
}

function updateSectionStatusesInline(widget: StoreType['sectionsWidget']) {
  const container = document.getElementById('dashboard-sections-grid');
  if (!container) return false;

  const sectionNodes = container.querySelectorAll<HTMLElement>(
    '[data-connection-section]',
  );
  if (sectionNodes.length !== widget.data.length) return false;
  for (const node of sectionNodes) {
    const section = node.dataset.connectionSection;
    if (section) updateSectionStatus(node, section, widget);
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

  const previousNodes = new Map(
    [
      ...container.querySelectorAll<HTMLElement>(
        ':scope > [data-connection-section]',
      ),
    ].map((node) => [node.dataset.connectionSection, node]),
  );
  const renderedWidgets = sectionsWidget.data.map((section) => {
    const name = section.sectionName;
    const selectorSwitchingTag = sectionsWidget.selectorSwitchingSections[name];
    const model = JSON.stringify([section, selectorSwitchingTag]);
    const previous = previousNodes.get(name);
    if (previous && renderedSectionState.get(previous) === model) {
      updateSectionStatus(previous, name, sectionsWidget);
      return previous;
    }
    const node = renderSections({
      loading: sectionsWidget.loading,
      failed: sectionsWidget.failed,
      section,
      ...sectionJobStatus(name, sectionsWidget),
      onCheckJob: (kind) => {
        const feedback =
          store.get().sectionsWidget.jobFeedback[section.sectionName]?.[kind];
        if (feedback?.state === 'interrupted' && feedback.jobId)
          void followDashboardJob(kind, section.sectionName, feedback.jobId);
      },
      selectorSwitchingTag,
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
    });
    renderedSectionState.set(node, model);
    return node;
  });

  return preserveScrollForPage(() => {
    replaceDashboardSections(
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
      canUpdateSectionsInline(prev.sectionsWidget, next.sectionsWidget) &&
      updateSectionStatusesInline(next.sectionsWidget);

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
