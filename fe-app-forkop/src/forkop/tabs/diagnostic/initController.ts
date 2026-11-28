import { onMount, preserveScrollForPage } from '../../../helpers';
import { showToast } from '../../../helpers/showToast';
import { renderSymptomGuide } from './symptomGuide';
import { diagnosticRead } from './symptomRead';
import { runDnsCheck } from './checks/runDnsCheck';
import { runSingBoxCheck } from './checks/runSingBoxCheck';
import { runInboundsCheck } from './checks/runInboundsCheck';
import { runNftCheck } from './checks/runNftCheck';
import { runFakeIPCheck } from './checks/runFakeIPCheck';
import { runZapretCheck } from './checks/runZapretCheck';
import { runZapret2Check } from './checks/runZapret2Check';
import { runByedpiCheck } from './checks/runByedpiCheck';
import {
  DIAGNOSTICS_CHECKS,
  DIAGNOSTICS_CHECKS_MAP,
} from './checks/contstants';
import {
  DiagnosticsProviderOptions,
  getDiagnosticsChecks,
  getLoadingDiagnosticsChecks,
} from './diagnostic.store';
import {
  logger,
  getCachedRuntimeUiState,
  refreshRuntimeUiState,
  setLocalServiceAction,
  store,
  StoreType,
  subscribeRuntimeUiState,
} from '../../services';
import { ensureSystemInfo } from '../../services/systemInfo.service';
import {
  renderAvailableActions,
  renderCheckSection,
  renderRunAction,
  renderSystemInfo,
} from './partials';
import { ForkopShellMethods } from '../../methods';
import { fetchServicesInfo } from '../../fetchers/fetchServicesInfo';
import { normalizeCompiledVersion } from '../../../helpers/normalizeCompiledVersion';
import { renderModal } from '../../../partials';
import { FORKOP_LUCI_APP_VERSION } from '../../../constants';
import { renderWikiDisclaimer } from './partials/renderWikiDisclaimer';
import { runSectionsCheck } from './checks/runSectionsCheck';
import { updateCheckStore } from './checks/updateCheckStore';
import { Forkop } from '../../types';
import {
  getAvailableActionsDisabledState,
  getServiceTransition,
  hasComponentActionLoading,
  hasLocalMutatingServiceActionLoading,
  isServiceTransitionStatus,
  shouldResetDiagnosticsChecks,
  shouldDisableDiagnosticRunAction,
  shouldSkipServicesInfoAutoRefresh,
  shouldShowRestartAction,
  shouldShowStartAction,
  shouldShowStopAction,
} from './serviceTransition';
import { isActiveLuciTab } from '../../helpers/isActiveLuciTab';
import {
  formatSingBoxVersion,
  normalizeSingBoxVariantFields,
} from '../../helpers/singBoxVariant';
import {
  clearPersistedDiagnosticRun,
  PersistedDiagnosticRun,
  readPersistedDiagnosticRun,
  savePersistedDiagnosticRun,
} from './diagnosticRunPersistence';
import {
  formatMaskedSingBoxConfig,
  maskGlobalCheckText,
  stringifySingBoxConfig,
} from './helpers/maskDiagnostics';

const SERVICE_STATUS_REFRESH_INTERVAL_MS = 2000;
const SERVICE_ACTION_STATUS_TIMEOUT_MS = 45000;

let latestProviderInfoRequestId = 0;
let diagnosticLifecycleRegistered = false;
let diagnosticControllerInitialized = false;
let diagnosticMounted = false;
let diagnosticMountId = 0;
let diagnosticRevision = 0;
let diagnosticSnapshot: { completedAt: number; revision: number } | undefined;
let lastDiagnosticRuntimeRunning: number | undefined;
const completedDiagnosticServiceJobs = new Set<string>();
let servicesInfoStateUnsubscribe: (() => void) | null = null;
let servicesInfoRefreshPromise: Promise<void> | null = null;
const followedServiceActionJobs = new Set<string>();
const handledServiceActionJobs = new Set<string>();
const unconfirmedServiceActionJobs = new Set<string>();

type ServiceRuntimeAction = 'restart' | 'start' | 'stop';
type DiagnosticRunner = {
  code: DIAGNOSTICS_CHECKS;
  run: () => Promise<void>;
};

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function getDiagnosticsProviderOptions(
  systemInfo: Pick<
    StoreType['diagnosticsSystemInfo'],
    | 'zapret_installed'
    | 'zapret2_installed'
    | 'byedpi_installed'
    | 'server_inbounds_enabled_count'
  > = store.get().diagnosticsSystemInfo,
): DiagnosticsProviderOptions {
  return {
    includeZapret: Boolean(systemInfo.zapret_installed),
    includeZapret2: Boolean(systemInfo.zapret2_installed),
    includeByedpi: Boolean(systemInfo.byedpi_installed),
    includeInbounds: systemInfo.server_inbounds_enabled_count > 0,
  };
}

function getNotRunningDiagnosticsChecks() {
  return getDiagnosticsChecks(
    _('Not running'),
    getDiagnosticsProviderOptions(),
  );
}

function resetDiagnosticsChecks() {
  store.set({
    diagnosticsChecks: getNotRunningDiagnosticsChecks(),
  });
}

function invalidateDiagnosticSnapshot() {
  diagnosticRevision++;
  if (diagnosticMounted) renderDiagnosticSnapshot();
}

function observeCompletedServiceJob(state: Forkop.ServiceActionState) {
  const jobId = state.job_id;
  if (
    state.running !== false ||
    state.success !== true ||
    !jobId ||
    completedDiagnosticServiceJobs.has(jobId)
  )
    return;
  completedDiagnosticServiceJobs.add(jobId);
  invalidateDiagnosticSnapshot();
}

function observeDiagnosticRuntime(uiState: Forkop.UiState) {
  const running = uiState.service.forkop.running;
  if (running === 0 || running === 1) {
    if (
      lastDiagnosticRuntimeRunning !== undefined &&
      running !== lastDiagnosticRuntimeRunning
    )
      invalidateDiagnosticSnapshot();
    lastDiagnosticRuntimeRunning = running;
  }
  (uiState.actions.service || []).forEach(observeCompletedServiceJob);
}

function setDiagnosticActionLoading(
  action: keyof StoreType['diagnosticsActions'],
  loading: boolean,
  local = false,
) {
  if (local || !loading) {
    setLocalServiceAction(action, loading && local);
  }

  const diagnosticsActions = store.get().diagnosticsActions;

  store.set({
    diagnosticsActions: {
      ...diagnosticsActions,
      [action]: { loading },
    },
  });
}

function isDiagnosticMountActive(mountId = diagnosticMountId) {
  return diagnosticMounted && diagnosticMountId === mountId;
}

function isLocalMutatingServiceActionLoading() {
  const actions = store.get().diagnosticsActions;

  return hasLocalMutatingServiceActionLoading(actions);
}

function isMutatingServiceActionLoading() {
  return (
    isLocalMutatingServiceActionLoading() ||
    isServiceTransitionStatus(store.get().servicesInfoWidget.data.forkopStatus)
  );
}

async function refreshDiagnosticServicesInfo({
  force = false,
  mountId = diagnosticMountId,
  allowInactive = false,
}: {
  force?: boolean;
  mountId?: number;
  allowInactive?: boolean;
} = {}) {
  if (!allowInactive && !isDiagnosticMountActive(mountId)) {
    return;
  }

  if (
    shouldSkipServicesInfoAutoRefresh({
      force,
      localMutatingActionLoading: isLocalMutatingServiceActionLoading(),
    })
  ) {
    return;
  }

  if (servicesInfoRefreshPromise) {
    return servicesInfoRefreshPromise;
  }

  const promise = fetchServicesInfo()
    .then((uiState) => {
      followServiceActionsFromUiState(uiState);
    })
    .catch((error) => {
      logger.error(
        '[DIAGNOSTIC]',
        'refreshDiagnosticServicesInfo failed',
        error,
      );
    })
    .finally(() => {
      if (servicesInfoRefreshPromise === promise) {
        servicesInfoRefreshPromise = null;
      }
    });

  servicesInfoRefreshPromise = promise;
  return promise;
}

async function waitForForkopRunningState(expectedRunning: boolean) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < SERVICE_ACTION_STATUS_TIMEOUT_MS) {
    const status = await ForkopShellMethods.getStatus();
    if (status.success && status.data.running === (expectedRunning ? 1 : 0)) {
      return true;
    }

    await sleep(SERVICE_STATUS_REFRESH_INTERVAL_MS);
  }

  return false;
}

function startServiceActionStateWatcher() {
  if (servicesInfoStateUnsubscribe) {
    return;
  }

  servicesInfoStateUnsubscribe = subscribeRuntimeUiState((uiState) => {
    if (diagnosticMounted) {
      followServiceActionsFromUiState(uiState);
    }
  });
}

function stopServiceActionStateWatcher() {
  if (!servicesInfoStateUnsubscribe) {
    return;
  }

  servicesInfoStateUnsubscribe();
  servicesInfoStateUnsubscribe = null;
}

function isVisibleServiceRuntimeAction(
  action: Forkop.ServiceActionState['action'],
): action is ServiceRuntimeAction {
  return action === 'restart' || action === 'start' || action === 'stop';
}

async function followServiceAction({
  jobId,
  action,
  observedState,
  expectedRunning,
}: {
  jobId: string;
  action: Forkop.ServiceAction;
  observedState?: Forkop.ServiceActionState;
  expectedRunning?: boolean;
}) {
  if (
    followedServiceActionJobs.has(jobId) ||
    handledServiceActionJobs.has(jobId)
  ) {
    return;
  }

  let terminal = false;
  followedServiceActionJobs.add(jobId);
  if (
    observedState?.running !== false &&
    isVisibleServiceRuntimeAction(action)
  ) {
    setDiagnosticActionLoading(action, true);
  }

  try {
    let state = observedState;
    if (state?.running !== false) {
      const result = await ForkopShellMethods.waitServiceActionJob(jobId);
      if (result.success) {
        state = result.data;
      } else {
        state = getCachedRuntimeUiState()?.actions.service.find(
          (job) => job.job_id === jobId && job.running === false,
        );
        if (!state) {
          throw new Error(result.error);
        }
      }
    }
    if (
      state.kind !== 'service' ||
      state.action !== action ||
      state.running !== false ||
      typeof state.success !== 'boolean' ||
      (state.job_id && state.job_id !== jobId)
    ) {
      throw new Error('Service action terminal state was not reported');
    }
    terminal = true;
    observeCompletedServiceJob({ ...state, job_id: jobId });

    if (!state.success) {
      logger.error('[DIAGNOSTIC]', 'Service action failed', state.message);
      showToast(_('Service action failed'), 'error');
    } else if (
      expectedRunning !== undefined &&
      !(await waitForForkopRunningState(expectedRunning))
    ) {
      throw new Error('Expected service runtime state was not reported');
    }
  } catch (error) {
    logger.error('[DIAGNOSTIC]', 'followServiceAction failed', error);
    if (!unconfirmedServiceActionJobs.has(jobId)) {
      unconfirmedServiceActionJobs.add(jobId);
      showToast(_('Could not confirm service action status'), 'error');
    }
  } finally {
    if (isVisibleServiceRuntimeAction(action)) {
      if (terminal) {
        setDiagnosticActionLoading(action, false);
      } else {
        setLocalServiceAction(action, false);
      }
    }
    if (terminal) {
      handledServiceActionJobs.add(jobId);
      unconfirmedServiceActionJobs.delete(jobId);
      void ForkopShellMethods.uiActionAck('service', jobId);
      await refreshDiagnosticServicesInfo({ force: true, allowInactive: true });
    }
    followedServiceActionJobs.delete(jobId);
  }
}

function followServiceActionsFromUiState(uiState?: Forkop.UiState) {
  if (!uiState) {
    return;
  }

  for (const action of uiState.actions.service || []) {
    if (action.job_id) {
      void followServiceAction({
        action: action.action,
        jobId: action.job_id,
        observedState: action,
      });
    }
  }
}

async function fetchSystemInfo() {
  const systemInfo = await ensureSystemInfo();

  if (store.get().diagnosticsRunAction.loading || diagnosticSnapshot) {
    return;
  }

  store.set({
    diagnosticsChecks: getDiagnosticsChecks(
      _('Not running'),
      getDiagnosticsProviderOptions(systemInfo),
    ),
  });
}

async function fetchDiagnosticsProviderInfo({
  resetChecks = true,
}: { resetChecks?: boolean } = {}) {
  const requestId = ++latestProviderInfoRequestId;

  try {
    const uiState = await refreshRuntimeUiState({ force: true });

    if (requestId !== latestProviderInfoRequestId) {
      return;
    }

    if (uiState) {
      const currentSystemInfo = store.get().diagnosticsSystemInfo;
      const nextSystemInfo = normalizeSingBoxVariantFields({
        ...currentSystemInfo,
        providerInfoLoaded: true,
        sing_box_extended: uiState.capabilities.sing_box_extended,
        sing_box_tiny: uiState.capabilities.sing_box_tiny,
        sing_box_compressed: uiState.capabilities.sing_box_compressed,
        sing_box_tailscale: uiState.capabilities.sing_box_tailscale,
        zapret_installed: uiState.capabilities.zapret_installed,
        zapret2_installed: uiState.capabilities.zapret2_installed,
        byedpi_installed: uiState.capabilities.byedpi_installed,
        server_inbounds_enabled_count:
          uiState.capabilities.server_inbounds_enabled_count,
      });

      if (!nextSystemInfo.zapret_installed) {
        nextSystemInfo.zapret_version = 'not installed';
      }

      if (!nextSystemInfo.zapret2_installed) {
        nextSystemInfo.zapret2_version = 'not installed';
      }

      if (!nextSystemInfo.byedpi_installed) {
        nextSystemInfo.byedpi_version = 'not installed';
      }

      const nextState: Partial<StoreType> = {
        diagnosticsSystemInfo: nextSystemInfo,
      };

      if (
        shouldResetDiagnosticsChecks({
          resetChecks: resetChecks && !diagnosticSnapshot,
          diagnosticsRunLoading: store.get().diagnosticsRunAction.loading,
        })
      ) {
        nextState.diagnosticsChecks = getDiagnosticsChecks(
          _('Not running'),
          getDiagnosticsProviderOptions(nextSystemInfo),
        );
      }

      store.set(nextState);
      return;
    }

    const [zapretRuntime, zapret2Runtime, byedpiRuntime, inboundsConfig] =
      await Promise.all([
        ForkopShellMethods.checkZapretRuntime(),
        ForkopShellMethods.checkZapret2Runtime(),
        ForkopShellMethods.checkByedpiRuntime(),
        ForkopShellMethods.checkInboundsConfig(),
      ]);

    if (requestId !== latestProviderInfoRequestId) {
      return;
    }

    const currentSystemInfo = store.get().diagnosticsSystemInfo;
    const nextSystemInfo = {
      ...currentSystemInfo,
      providerInfoLoaded: true,
      zapret_installed: zapretRuntime.success
        ? zapretRuntime.data.zapret_installed
        : currentSystemInfo.zapret_installed,
      zapret2_installed: zapret2Runtime.success
        ? zapret2Runtime.data.zapret2_installed
        : currentSystemInfo.zapret2_installed,
      byedpi_installed: byedpiRuntime.success
        ? byedpiRuntime.data.byedpi_installed
        : currentSystemInfo.byedpi_installed,
      server_inbounds_enabled_count: inboundsConfig.success
        ? inboundsConfig.data.enabled_count
        : -1,
    };

    if (!zapretRuntime.success) {
      logger.error('[DIAGNOSTIC]', 'fetchZapretRuntime failed', zapretRuntime);
    }

    if (!zapret2Runtime.success) {
      logger.error(
        '[DIAGNOSTIC]',
        'fetchZapret2Runtime failed',
        zapret2Runtime,
      );
    }

    if (!byedpiRuntime.success) {
      logger.error('[DIAGNOSTIC]', 'fetchByedpiRuntime failed', byedpiRuntime);
    }

    if (!inboundsConfig.success) {
      logger.error(
        '[DIAGNOSTIC]',
        'fetchInboundsConfig failed',
        inboundsConfig,
      );
    }

    if (!nextSystemInfo.zapret_installed) {
      nextSystemInfo.zapret_version = 'not installed';
    }

    if (!nextSystemInfo.zapret2_installed) {
      nextSystemInfo.zapret2_version = 'not installed';
    }

    if (!nextSystemInfo.byedpi_installed) {
      nextSystemInfo.byedpi_version = 'not installed';
    }

    const nextState: Partial<StoreType> = {
      diagnosticsSystemInfo: nextSystemInfo,
    };

    if (
      shouldResetDiagnosticsChecks({
        resetChecks: resetChecks && !diagnosticSnapshot,
        diagnosticsRunLoading: store.get().diagnosticsRunAction.loading,
      })
    ) {
      nextState.diagnosticsChecks = getDiagnosticsChecks(
        _('Not running'),
        getDiagnosticsProviderOptions(nextSystemInfo),
      );
    }

    store.set(nextState);
  } catch (error) {
    logger.error('[DIAGNOSTIC]', 'fetchDiagnosticsProviderInfo failed', error);

    if (requestId === latestProviderInfoRequestId) {
      const currentSystemInfo = store.get().diagnosticsSystemInfo;

      store.set({
        diagnosticsSystemInfo: {
          ...currentSystemInfo,
          providerInfoLoaded: true,
          server_inbounds_enabled_count: -1,
        },
      });
    }
  }
}

function renderDiagnosticSnapshot() {
  const container = document.getElementById('fkp_diagnostic-page-checks');
  if (!container) return;
  const existing = container.querySelector<HTMLElement>(
    '[data-diagnostic-snapshot]',
  );
  if (!diagnosticSnapshot) {
    existing?.remove();
    return;
  }

  const marker = existing || document.createElement('p');
  marker.className = 'fkp-next-help';
  marker.dataset.diagnosticSnapshot = '';
  marker.setAttribute('role', 'status');
  const completedAt = new Date(diagnosticSnapshot.completedAt).toLocaleString();
  const date = _('Diagnostics completed at %s').replace('%s', completedAt);
  const text =
    diagnosticSnapshot.revision === diagnosticRevision
      ? date
      : `${date}. ${_('Configuration or service state changed since these checks began. Run diagnostics again.')}`;
  if (marker.textContent !== text) marker.textContent = text;
  if (!existing) container.prepend(marker);
}

function renderDiagnosticsChecks() {
  logger.debug('[DIAGNOSTIC]', 'renderDiagnosticsChecks');
  const diagnosticsChecks = [...store.get().diagnosticsChecks].sort(
    (a, b) => a.order - b.order,
  );
  const container = document.getElementById('fkp_diagnostic-page-checks');

  const renderedDiagnosticsChecks = diagnosticsChecks.map((check) =>
    renderCheckSection(check),
  );

  return preserveScrollForPage(() => {
    container!.replaceChildren(...renderedDiagnosticsChecks);
    renderDiagnosticSnapshot();
  });
}

function renderDiagnosticRunActionWidget() {
  logger.debug('[DIAGNOSTIC]', 'renderDiagnosticRunActionWidget');

  const { loading } = store.get().diagnosticsRunAction;
  const providerInfoLoaded =
    store.get().diagnosticsSystemInfo.providerInfoLoaded;
  const servicesInfoWidget = store.get().servicesInfoWidget;
  const forkopRunning = Boolean(servicesInfoWidget.data.forkopRunning);
  const container = document.getElementById('fkp_diagnostic-page-run-check');

  const renderedAction = renderRunAction({
    loading,
    disabled: shouldDisableDiagnosticRunAction({
      providerInfoLoaded,
      servicesInfoLoading: servicesInfoWidget.loading,
      forkopRunning,
      mutatingServiceActionLoading: isMutatingServiceActionLoading(),
    }),
    click: () => runChecks(),
  });

  return preserveScrollForPage(() => {
    container!.replaceChildren(renderedAction);
  });
}

async function handleServiceRuntimeAction({
  action,
  expectedRunning,
}: {
  action: ServiceRuntimeAction;
  expectedRunning: boolean;
}) {
  setDiagnosticActionLoading(action, true, true);

  try {
    const startResponse = await ForkopShellMethods.serviceActionStart(action);

    if (!startResponse.success) {
      throw new Error(startResponse.error);
    }

    await followServiceAction({
      jobId: startResponse.data.job_id,
      action,
      expectedRunning,
    });
  } catch (e) {
    logger.error('[DIAGNOSTIC]', `handleServiceRuntimeAction(${action})`, e);
    showToast(_('Service action failed'), 'error');
    setDiagnosticActionLoading(action, false);
    await refreshDiagnosticServicesInfo({ force: true, allowInactive: true });
  }
}

async function handleRestart() {
  await handleServiceRuntimeAction({
    action: 'restart',
    expectedRunning: true,
  });
}

async function handleStart() {
  await handleServiceRuntimeAction({
    action: 'start',
    expectedRunning: true,
  });
}

async function handleStop() {
  await handleServiceRuntimeAction({
    action: 'stop',
    expectedRunning: false,
  });
}

async function handleEnable() {
  setDiagnosticActionLoading('enable', true);

  try {
    await ForkopShellMethods.enable();
  } catch (e) {
    logger.error('[DIAGNOSTIC]', 'handleEnable - e', e);
  } finally {
    await refreshDiagnosticServicesInfo({
      force: true,
      allowInactive: true,
    });
    setDiagnosticActionLoading('enable', false);
  }
}

async function handleDisable() {
  setDiagnosticActionLoading('disable', true);

  try {
    await ForkopShellMethods.disable();
  } catch (e) {
    logger.error('[DIAGNOSTIC]', 'handleDisable - e', e);
  } finally {
    await refreshDiagnosticServicesInfo({
      force: true,
      allowInactive: true,
    });
    setDiagnosticActionLoading('disable', false);
  }
}

async function handleShowGlobalCheck() {
  setDiagnosticActionLoading('globalCheck', true);

  try {
    const globalCheck = await ForkopShellMethods.globalCheck(false);

    if (globalCheck.success) {
      const rawGlobalCheckText = (globalCheck.data as string) ?? '';
      const maskedGlobalCheckText = maskGlobalCheckText(rawGlobalCheckText);

      ui.showModal(
        _('Global check'),
        renderModal(rawGlobalCheckText, 'global_check', {
          maskText: () => maskedGlobalCheckText,
          initialAutoRefresh: false,
          showMaskValuesToggle: true,
        }),
      );
    } else {
      logger.error('[DIAGNOSTIC]', 'handleShowGlobalCheck - e', globalCheck);
    }
  } catch (e) {
    logger.error('[DIAGNOSTIC]', 'handleShowGlobalCheck - e', e);
  } finally {
    setDiagnosticActionLoading('globalCheck', false);
  }
}

async function handleViewLogs() {
  setDiagnosticActionLoading('viewLogs', true);

  try {
    const viewLogs = await ForkopShellMethods.checkLogs();

    if (viewLogs.success) {
      const getLatestLogs = async () => {
        const latestLogs = await ForkopShellMethods.checkLogs();

        if (!latestLogs.success) {
          throw latestLogs;
        }

        return (latestLogs.data as string) ?? '';
      };

      ui.showModal(
        _('View logs'),
        renderModal(viewLogs.data as string, 'view_logs', {
          getText: getLatestLogs,
          refreshMs: 3000,
          initialAutoRefresh: true,
          showAutoRefreshToggle: true,
          startAtEnd: true,
        }),
      );
    } else {
      logger.error('[DIAGNOSTIC]', 'handleViewLogs - e', viewLogs);
    }
  } catch (e) {
    logger.error('[DIAGNOSTIC]', 'handleViewLogs - e', e);
  } finally {
    setDiagnosticActionLoading('viewLogs', false);
  }
}

async function handleShowSingBoxConfig() {
  setDiagnosticActionLoading('showSingBoxConfig', true);

  try {
    const showSingBoxConfig = await ForkopShellMethods.showSingBoxConfig(false);

    if (showSingBoxConfig.success) {
      const rawSingBoxConfigText = stringifySingBoxConfig(
        showSingBoxConfig.data,
      );
      ui.showModal(
        _('Show sing-box config'),
        renderModal(rawSingBoxConfigText, 'show_sing_box_config', {
          maskText: formatMaskedSingBoxConfig,
          initialAutoRefresh: false,
          showMaskValuesToggle: true,
        }),
      );
    } else {
      logger.error(
        '[DIAGNOSTIC]',
        'handleShowSingBoxConfig - e',
        showSingBoxConfig,
      );
    }
  } catch (e) {
    logger.error('[DIAGNOSTIC]', 'handleShowSingBoxConfig - e', e);
  } finally {
    setDiagnosticActionLoading('showSingBoxConfig', false);
  }
}

function renderWikiDisclaimerWidget() {
  const diagnosticsChecks = store.get().diagnosticsChecks;

  function getWikiKind() {
    const allResults = diagnosticsChecks.map((check) => check.state);

    if (allResults.includes('error')) {
      return 'error';
    }

    if (allResults.includes('warning')) {
      return 'warning';
    }

    return 'default';
  }

  const container = document.getElementById('fkp_diagnostic-page-wiki');

  return preserveScrollForPage(() => {
    container!.replaceChildren(renderWikiDisclaimer(getWikiKind()));
  });
}

function renderDiagnosticAvailableActionsWidget() {
  const diagnosticsActions = store.get().diagnosticsActions;
  const updatesActions = store.get().updatesActions;
  const servicesInfoWidget = store.get().servicesInfoWidget;
  logger.debug('[DIAGNOSTIC]', 'renderDiagnosticAvailableActionsWidget');

  const forkopEnabled = Boolean(servicesInfoWidget.data.forkopEnabled);
  const forkopRunning = Boolean(servicesInfoWidget.data.forkopRunning);
  const serviceTransition = getServiceTransition(
    servicesInfoWidget.data.forkopStatus,
  );
  const restartLoading =
    diagnosticsActions.restart.loading || serviceTransition.restarting;
  const startLoading =
    diagnosticsActions.start.loading || serviceTransition.starting;
  const stopLoading =
    diagnosticsActions.stop.loading || serviceTransition.stopping;
  const atLeastOneMutatingActionLoading =
    restartLoading ||
    startLoading ||
    stopLoading ||
    diagnosticsActions.enable.loading ||
    diagnosticsActions.disable.loading;
  const componentActionLoading = hasComponentActionLoading(updatesActions);
  const { serviceControlsDisabled, utilityActionsDisabled, viewLogsDisabled } =
    getAvailableActionsDisabledState({
      servicesInfoLoading: servicesInfoWidget.loading,
      mutatingServiceActionLoading: atLeastOneMutatingActionLoading,
      componentActionLoading,
    });
  const startVisible = shouldShowStartAction({
    forkopRunning,
    restartLoading,
    startLoading,
    stopLoading,
  });
  const stopVisible = shouldShowStopAction({
    forkopRunning,
    restartLoading,
    startLoading,
    stopLoading,
  });

  const container = document.getElementById('fkp_diagnostic-page-actions');

  const renderedActions = renderAvailableActions({
    restart: {
      loading: restartLoading,
      visible: shouldShowRestartAction({
        forkopRunning,
        restartLoading,
        startLoading,
        stopLoading,
      }),
      onClick: handleRestart,
      disabled: serviceControlsDisabled,
    },
    start: {
      loading: startLoading,
      visible: startVisible,
      onClick: handleStart,
      disabled: serviceControlsDisabled,
    },
    stop: {
      loading: stopLoading,
      visible: stopVisible,
      onClick: handleStop,
      disabled: serviceControlsDisabled,
    },
    enable: {
      loading: diagnosticsActions.enable.loading,
      visible: !forkopEnabled,
      onClick: handleEnable,
      disabled: serviceControlsDisabled,
    },
    disable: {
      loading: diagnosticsActions.disable.loading,
      visible: forkopEnabled,
      onClick: handleDisable,
      disabled: serviceControlsDisabled,
    },
    globalCheck: {
      loading: diagnosticsActions.globalCheck.loading,
      visible: true,
      onClick: handleShowGlobalCheck,
      disabled: utilityActionsDisabled,
    },
    viewLogs: {
      loading: diagnosticsActions.viewLogs.loading,
      visible: true,
      onClick: handleViewLogs,
      disabled: viewLogsDisabled,
    },
    showSingBoxConfig: {
      loading: diagnosticsActions.showSingBoxConfig.loading,
      visible: true,
      onClick: handleShowSingBoxConfig,
      disabled: utilityActionsDisabled,
    },
  });

  return preserveScrollForPage(() => {
    container!.replaceChildren(renderedActions);
  });
}

function renderDiagnosticSystemInfoWidget() {
  logger.debug('[DIAGNOSTIC]', 'renderDiagnosticSystemInfoWidget');
  const diagnosticsSystemInfo = store.get().diagnosticsSystemInfo;

  const container = document.getElementById('fkp_diagnostic-page-system-info');

  const items = [
    {
      key: 'Forkop',
      value: normalizeCompiledVersion(diagnosticsSystemInfo.forkop_version),
    },
    {
      key: _('LuCI app'),
      value: normalizeCompiledVersion(FORKOP_LUCI_APP_VERSION),
    },
    {
      key: 'Sing-box',
      value: formatSingBoxVersion(diagnosticsSystemInfo),
    },
  ];

  if (diagnosticsSystemInfo.zapret_installed) {
    items.push({
      key: 'Zapret',
      value: diagnosticsSystemInfo.zapret_version,
    });
  }

  if (diagnosticsSystemInfo.zapret2_installed) {
    items.push({
      key: 'Zapret2',
      value: diagnosticsSystemInfo.zapret2_version,
    });
  }

  if (diagnosticsSystemInfo.byedpi_installed) {
    items.push({
      key: 'ByeDPI',
      value: diagnosticsSystemInfo.byedpi_version,
    });
  }

  items.push(
    {
      key: _('System'),
      value: diagnosticsSystemInfo.openwrt_version,
    },
    {
      key: _('Device'),
      value: diagnosticsSystemInfo.device_model,
    },
  );

  const renderedSystemInfo = renderSystemInfo({
    items,
  });

  return preserveScrollForPage(() => {
    container!.replaceChildren(renderedSystemInfo);
  });
}

async function onStoreUpdate(
  _next: StoreType,
  _prev: StoreType,
  diff: Partial<StoreType>,
) {
  if (diff.diagnosticsChecks) {
    renderDiagnosticsChecks();
    renderWikiDisclaimerWidget();
  }

  if (diff.diagnosticsRunAction) {
    renderDiagnosticRunActionWidget();
  }

  if (
    diff.diagnosticsActions ||
    diff.servicesInfoWidget ||
    diff.updatesActions
  ) {
    renderDiagnosticAvailableActionsWidget();
  }

  if (diff.diagnosticsActions || diff.servicesInfoWidget) {
    renderDiagnosticRunActionWidget();
  }

  if (diff.diagnosticsSystemInfo) {
    renderDiagnosticSystemInfoWidget();
    renderDiagnosticRunActionWidget();
  }
}

function persistDiagnosticRunProgress({
  providerOptions,
  nextRunnerIndex,
}: {
  providerOptions: DiagnosticsProviderOptions;
  nextRunnerIndex: number;
}) {
  savePersistedDiagnosticRun({
    providerOptions,
    nextRunnerIndex,
    diagnosticsChecks: store.get().diagnosticsChecks,
  });
}

function setDiagnosticCheckState(
  code: DIAGNOSTICS_CHECKS,
  state: 'loading' | 'error',
) {
  updateCheckStore({
    ...DIAGNOSTICS_CHECKS_MAP[code],
    description:
      state === 'loading'
        ? _('Checking, please wait')
        : _('Cannot receive checks result'),
    state,
    items: [],
  });
}

function getDiagnosticRunners(
  providerOptions: DiagnosticsProviderOptions,
): DiagnosticRunner[] {
  return [
    { code: DIAGNOSTICS_CHECKS.DNS, run: runDnsCheck },
    { code: DIAGNOSTICS_CHECKS.SINGBOX, run: runSingBoxCheck },
    ...(providerOptions.includeInbounds
      ? [{ code: DIAGNOSTICS_CHECKS.INBOUNDS, run: runInboundsCheck }]
      : []),
    { code: DIAGNOSTICS_CHECKS.NFT, run: runNftCheck },
    ...(providerOptions.includeZapret
      ? [{ code: DIAGNOSTICS_CHECKS.ZAPRET, run: runZapretCheck }]
      : []),
    ...(providerOptions.includeZapret2
      ? [{ code: DIAGNOSTICS_CHECKS.ZAPRET2, run: runZapret2Check }]
      : []),
    ...(providerOptions.includeByedpi
      ? [{ code: DIAGNOSTICS_CHECKS.BYEDPI, run: runByedpiCheck }]
      : []),
    { code: DIAGNOSTICS_CHECKS.OUTBOUNDS, run: runSectionsCheck },
    { code: DIAGNOSTICS_CHECKS.FAKEIP, run: runFakeIPCheck },
  ];
}

async function runChecks({ resume }: { resume?: PersistedDiagnosticRun } = {}) {
  if (store.get().diagnosticsRunAction.loading && !resume) {
    return;
  }

  let providerOptions =
    resume?.providerOptions ?? getDiagnosticsProviderOptions();
  let nextRunnerIndex = resume?.nextRunnerIndex ?? 0;
  const runRevision = diagnosticRevision;
  diagnosticSnapshot = undefined;

  store.set({
    diagnosticsRunAction: { loading: true },
    diagnosticsChecks:
      resume?.diagnosticsChecks ??
      getLoadingDiagnosticsChecks(providerOptions).diagnosticsChecks,
  });
  persistDiagnosticRunProgress({
    providerOptions,
    nextRunnerIndex,
  });

  try {
    if (!resume) {
      await fetchDiagnosticsProviderInfo({ resetChecks: false });

      providerOptions = getDiagnosticsProviderOptions();
      nextRunnerIndex = 0;

      store.set({
        diagnosticsChecks:
          getLoadingDiagnosticsChecks(providerOptions).diagnosticsChecks,
      });
      persistDiagnosticRunProgress({
        providerOptions,
        nextRunnerIndex,
      });
    }

    const runners = getDiagnosticRunners(providerOptions);

    for (let index = nextRunnerIndex; index < runners.length; index += 1) {
      const runner = runners[index];

      setDiagnosticCheckState(runner.code, 'loading');
      persistDiagnosticRunProgress({
        providerOptions,
        nextRunnerIndex: index,
      });

      try {
        await runner.run();
      } catch (e) {
        const row = store
          .get()
          .diagnosticsChecks.find((item) => item.code === runner.code);
        if (row?.state === 'loading') {
          setDiagnosticCheckState(runner.code, 'error');
        }
        logger.error(
          '[DIAGNOSTIC]',
          `runChecks - ${runner.run.name} failed`,
          e,
        );
      }

      persistDiagnosticRunProgress({
        providerOptions,
        nextRunnerIndex: index + 1,
      });
    }
    diagnosticSnapshot = { completedAt: Date.now(), revision: runRevision };
  } catch (e) {
    logger.error('[DIAGNOSTIC]', 'runChecks - e', e);
  } finally {
    clearPersistedDiagnosticRun();
    store.set({ diagnosticsRunAction: { loading: false } });
    if (diagnosticMounted) renderDiagnosticSnapshot();
  }
}

async function loadInitialDiagnosticData() {
  const diagnosticStatus = document.getElementById('diagnostic-status');

  if (diagnosticStatus?.isConnected && diagnosticStatus.offsetParent !== null) {
    if (store.get().diagnosticsRunAction.loading) {
      return;
    }

    await fetchSystemInfo();
    await fetchDiagnosticsProviderInfo();
  }
}

function restorePersistedDiagnosticRun() {
  const persistedRun = readPersistedDiagnosticRun();

  if (!persistedRun) {
    return false;
  }

  store.set({
    diagnosticsRunAction: { loading: true },
    diagnosticsChecks: persistedRun.diagnosticsChecks,
  });
  void runChecks({ resume: persistedRun });
  return true;
}

async function onPageMount() {
  // Cleanup before mount
  onPageUnmount();

  diagnosticMounted = true;
  diagnosticMountId += 1;
  const mountId = diagnosticMountId;
  const hasRuntimeSnapshot = Boolean(getCachedRuntimeUiState());

  if (!hasRuntimeSnapshot) {
    const uiState = await refreshRuntimeUiState({ force: true });

    if (!diagnosticMounted || mountId !== diagnosticMountId) {
      return;
    }

    if (!uiState) {
      void refreshDiagnosticServicesInfo({ force: true });
    }
  }

  const restoredPersistedRun =
    !diagnosticSnapshot &&
    !store.get().diagnosticsRunAction.loading &&
    restorePersistedDiagnosticRun();

  if (!diagnosticSnapshot && !store.get().diagnosticsRunAction.loading) {
    resetDiagnosticsChecks();
  }

  // Add new listener
  store.subscribe(onStoreUpdate);
  startServiceActionStateWatcher();

  // Initial checks render
  renderDiagnosticsChecks();

  // Initial run checks action render
  renderDiagnosticRunActionWidget();

  // Initial available actions render
  renderDiagnosticAvailableActionsWidget();

  // Initial system info render
  renderDiagnosticSystemInfoWidget();

  // Initial Wiki disclaimer render
  renderWikiDisclaimerWidget();

  if (hasRuntimeSnapshot) {
    void refreshRuntimeUiState({ force: true });
  }
  if (!restoredPersistedRun) {
    void loadInitialDiagnosticData();
  }
}

function onPageUnmount() {
  diagnosticMounted = false;
  diagnosticMountId += 1;
  stopServiceActionStateWatcher();
  servicesInfoRefreshPromise = null;

  // Remove old listener
  store.unsubscribe(onStoreUpdate);
}

function registerLifecycleListeners() {
  if (diagnosticLifecycleRegistered) {
    return;
  }

  diagnosticLifecycleRegistered = true;
  window.addEventListener(
    'forkop:configuration-changed',
    invalidateDiagnosticSnapshot,
  );
  subscribeRuntimeUiState(observeDiagnosticRuntime);

  store.subscribe((next, prev, diff) => {
    if (
      diff.tabService &&
      next.tabService.current !== prev.tabService.current
    ) {
      logger.debug(
        '[DIAGNOSTIC]',
        'active tab diff event, active tab:',
        diff.tabService.current,
      );
      const isDIAGNOSTICVisible = next.tabService.current === 'diagnostic';

      if (isDIAGNOSTICVisible) {
        logger.debug(
          '[DIAGNOSTIC]',
          'registerLifecycleListeners',
          'onPageMount',
        );
        return onPageMount();
      }

      if (!isDIAGNOSTICVisible) {
        logger.debug(
          '[DIAGNOSTIC]',
          'registerLifecycleListeners',
          'onPageUnmount',
        );
        return onPageUnmount();
      }
    }
  });
}

export async function initController(): Promise<void> {
  if (diagnosticControllerInitialized) {
    return;
  }

  diagnosticControllerInitialized = true;
  document.addEventListener(
    'forkop:diagnostic-logs',
    () => void handleViewLogs(),
  );

  onMount('diagnostic-status').then(() => {
    const host = document.getElementById('diagnostic-status');
    if (host && !document.querySelector('[data-native-symptom-guide]')) {
      const guide = renderSymptomGuide(
        diagnosticRead,
        () => void handleViewLogs(),
      );
      guide.dataset.nativeSymptomGuide = '';
      (host.querySelector('.fkp_diagnostic-page__left-bar') || host).append(
        guide,
      );
    }
    logger.debug('[DIAGNOSTIC]', 'initController', 'onMount');
    registerLifecycleListeners();
    if (
      store.get().tabService.current === 'diagnostic' ||
      isActiveLuciTab('diagnostic')
    ) {
      onPageMount();
    }
  });
}
