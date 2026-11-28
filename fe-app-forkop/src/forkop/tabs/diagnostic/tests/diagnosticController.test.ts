// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Forkop } from '../../../types';

const boundary = vi.hoisted(() => ({
  shell: {
    checkDNSAvailable: vi.fn(),
    getStatus: vi.fn(),
    getUiState: vi.fn(),
    serviceActionStart: vi.fn(),
    uiActionAck: vi.fn(),
    waitServiceActionJob: vi.fn(),
  },
  nextCheck: vi.fn(),
  toast: vi.fn(),
}));

vi.mock('../../../../helpers', async () => ({
  ...(await vi.importActual('../../../../helpers')),
  onMount: () => Promise.resolve(),
  preserveScrollForPage: (callback: () => void) => callback(),
}));
vi.mock('../../../../helpers/showToast', () => ({ showToast: boundary.toast }));
vi.mock('../../../methods', () => ({ ForkopShellMethods: boundary.shell }));
vi.mock('../checks/runSingBoxCheck', () => ({
  runSingBoxCheck: boundary.nextCheck,
}));
vi.mock('../checks/runNftCheck', () => ({
  runNftCheck: () => Promise.resolve(),
}));
vi.mock('../checks/runSectionsCheck', () => ({
  runSectionsCheck: () => Promise.resolve(),
}));
vi.mock('../checks/runFakeIPCheck', () => ({
  runFakeIPCheck: () => Promise.resolve(),
}));
vi.mock('../symptomGuide', () => ({
  renderSymptomGuide: () => document.createElement('div'),
}));
vi.mock('../partials/renderWikiDisclaimer', () => ({
  renderWikiDisclaimer: () => document.createElement('div'),
}));
vi.mock('../partials', () => ({
  renderAvailableActions: (
    actions: Record<string, { disabled: boolean; onClick: () => void }>,
  ) => {
    const container = document.createElement('div');
    for (const [action, { disabled, onClick }] of Object.entries(actions)) {
      const button = document.createElement('button');
      button.id = 'fixture-' + action;
      button.disabled = disabled;
      button.onclick = onClick;
      container.appendChild(button);
    }
    return container;
  },
  renderRunAction: ({ click }: { click: () => void }) => {
    const button = document.createElement('button');
    button.id = 'fixture-run';
    button.onclick = click;
    return button;
  },
  renderCheckSection: (check: { description: string }) => {
    const item = document.createElement('p');
    item.textContent = check.description;
    return item;
  },
  renderSystemInfo: () => document.createElement('div'),
}));

function serviceAction(
  action: Forkop.ServiceAction,
  running: boolean,
  success = true,
): Forkop.ServiceActionState {
  return { kind: 'service', job_id: 'fixture-job', action, running, success };
}

function uiState(service: Forkop.ServiceActionState[] = []): Forkop.UiState {
  return {
    service: {
      forkop: { running: 1, enabled: 1, status: 'running & enabled' },
      sing_box: { running: 1, enabled: 1, status: 'running & enabled' },
    },
    capabilities: {
      sing_box_extended: 0,
      sing_box_tiny: 0,
      sing_box_compressed: 0,
      sing_box_tailscale: 0,
      zapret_installed: 0,
      zapret2_installed: 0,
      byedpi_installed: 0,
      server_inbounds_enabled_count: 0,
    },
    actions: { service, component: [], subscription: [], latency: [] },
  };
}

function click(action: string) {
  document.querySelector<HTMLButtonElement>('#fixture-' + action)!.click();
}

async function mount() {
  const services = await import('../../../services');
  vi.spyOn(services.logger, 'error').mockImplementation(() => {});
  services.store.set({
    tabService: { ...services.store.get().tabService, current: 'diagnostic' },
  });
  const { initController } = await import('../initController');
  await initController();
  await vi.waitFor(() =>
    expect(document.querySelector('#fixture-run')).not.toBeNull(),
  );
  return services;
}

describe('diagnostic controller', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    sessionStorage.clear();
    document.body.innerHTML = `
      <div id="diagnostic-status"></div>
      <div id="fkp_diagnostic-page-checks"></div>
      <div id="fkp_diagnostic-page-run-check"></div>
      <div id="fkp_diagnostic-page-actions"></div>
      <div id="fkp_diagnostic-page-system-info"></div>
      <div id="fkp_diagnostic-page-wiki"></div>
    `;
    boundary.shell.getUiState.mockResolvedValue({
      success: true,
      data: uiState(),
    });
    boundary.shell.getStatus.mockResolvedValue({
      success: true,
      data: uiState().service.forkop,
    });
    boundary.shell.serviceActionStart.mockResolvedValue({
      success: true,
      data: { job_id: 'fixture-job' },
    });
    boundary.shell.uiActionAck.mockResolvedValue({ success: true });
    boundary.nextCheck.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('finishes a thrown diagnostic row as an error and continues the run', async () => {
    boundary.shell.checkDNSAvailable.mockRejectedValue(
      new Error('transport lost'),
    );
    const { store } = await mount();

    click('run');

    await vi.waitFor(() =>
      expect(store.get().diagnosticsRunAction.loading).toBe(false),
    );
    expect(
      store.get().diagnosticsChecks.find((check) => check.code === 'DNS'),
    ).toMatchObject({
      state: 'error',
      description: 'Cannot receive checks result',
    });
    expect(boundary.nextCheck).toHaveBeenCalledOnce();
  });

  it('retains completed observations across tabs and marks them stale after an actual change', async () => {
    boundary.shell.checkDNSAvailable.mockRejectedValue(
      new Error('transport lost'),
    );
    const { store } = await mount();
    click('run');
    await vi.waitFor(() =>
      expect(store.get().diagnosticsRunAction.loading).toBe(false),
    );
    const completed = () =>
      document.querySelector('[data-diagnostic-snapshot]');
    const result = completed()?.textContent;
    expect(result).toContain('Diagnostics completed at');

    const selectTab = (tab: 'diagnostic' | 'dashboard') =>
      store.set({ tabService: { ...store.get().tabService, current: tab } });
    selectTab('dashboard');
    selectTab('diagnostic');
    await vi.waitFor(() => expect(completed()?.textContent).toBe(result));
    expect(
      store.get().diagnosticsChecks.find((item) => item.code === 'DNS')?.state,
    ).toBe('error');

    selectTab('dashboard');
    window.dispatchEvent(new Event('forkop:configuration-changed'));
    selectTab('diagnostic');
    await vi.waitFor(() =>
      expect(completed()?.textContent).toContain('Run diagnostics again'),
    );
    expect(completed()?.textContent).toContain(result!);
    expect(
      store.get().diagnosticsChecks.find((item) => item.code === 'DNS')?.state,
    ).toBe('error');
  });

  it('does not launch a second diagnostic run when returning while the first is active', async () => {
    let failRequest!: (error: Error) => void;
    boundary.shell.checkDNSAvailable.mockReturnValue(
      new Promise((_resolve, reject) => {
        failRequest = reject;
      }),
    );
    const { store } = await mount();
    click('run');
    await vi.waitFor(() =>
      expect(boundary.shell.checkDNSAvailable).toHaveBeenCalledTimes(1),
    );
    store.set({
      tabService: { ...store.get().tabService, current: 'dashboard' },
    });
    store.set({
      tabService: { ...store.get().tabService, current: 'diagnostic' },
    });
    await vi.waitFor(() =>
      expect(store.get().diagnosticsRunAction.loading).toBe(true),
    );
    await Promise.resolve();
    expect(boundary.shell.checkDNSAvailable).toHaveBeenCalledTimes(1);
    failRequest(new Error('transport lost'));
    await vi.waitFor(() =>
      expect(store.get().diagnosticsRunAction.loading).toBe(false),
    );
    expect(boundary.nextCheck).toHaveBeenCalledTimes(1);
  });

  it('marks observations stale after a successful reload while the tab is hidden', async () => {
    boundary.shell.checkDNSAvailable.mockRejectedValue(
      new Error('transport lost'),
    );
    const { store, refreshRuntimeUiState } = await mount();
    click('run');
    const marker = () => document.querySelector('[data-diagnostic-snapshot]');
    await vi.waitFor(() =>
      expect(marker()?.textContent).toContain('Diagnostics completed at'),
    );

    store.set({
      tabService: { ...store.get().tabService, current: 'dashboard' },
    });
    boundary.shell.getUiState.mockResolvedValue({
      success: true,
      data: uiState([serviceAction('reload', false)]),
    });
    await refreshRuntimeUiState({ force: true });
    store.set({
      tabService: { ...store.get().tabService, current: 'diagnostic' },
    });

    await vi.waitFor(() =>
      expect(marker()?.textContent).toContain('Run diagnostics again'),
    );
    click('run');
    await vi.waitFor(() =>
      expect(marker()?.textContent).not.toContain('Run diagnostics again'),
    );
  });

  it('leaves an unobserved background job unacknowledged until a confirmed terminal update', async () => {
    const { refreshRuntimeUiState } = await mount();
    boundary.shell.waitServiceActionJob.mockResolvedValue({
      success: false,
      error: 'transport lost',
    });
    boundary.shell.getUiState.mockResolvedValue({
      success: true,
      data: uiState([serviceAction('restart', true)]),
    });

    await refreshRuntimeUiState({ force: true });
    await vi.waitFor(() =>
      expect(boundary.toast).toHaveBeenCalledWith(
        'Could not confirm service action status',
        'error',
      ),
    );
    expect(boundary.shell.uiActionAck).not.toHaveBeenCalled();

    boundary.shell.getUiState.mockResolvedValue({
      success: true,
      data: uiState([serviceAction('restart', false, false)]),
    });
    await refreshRuntimeUiState({ force: true });
    await vi.waitFor(() =>
      expect(boundary.shell.uiActionAck).toHaveBeenCalledExactlyOnceWith(
        'service',
        'fixture-job',
      ),
    );
    expect(boundary.toast).toHaveBeenLastCalledWith(
      'Service action failed',
      'error',
    );
  });

  it('keeps a locally started job unacknowledged after an observation failure', async () => {
    boundary.shell.waitServiceActionJob.mockResolvedValue({
      success: false,
      error: 'transport lost',
    });
    const { refreshRuntimeUiState, store } = await mount();

    click('restart');

    await vi.waitFor(() =>
      expect(boundary.toast).toHaveBeenCalledWith(
        'Could not confirm service action status',
        'error',
      ),
    );
    expect(store.get().servicesInfoWidget.data.forkopRunning).toBe(1);
    expect(boundary.shell.uiActionAck).not.toHaveBeenCalled();

    boundary.shell.getUiState.mockResolvedValue({
      success: true,
      data: uiState([serviceAction('restart', false)]),
    });
    await refreshRuntimeUiState({ force: true });
    await vi.waitFor(() =>
      expect(boundary.shell.uiActionAck).toHaveBeenCalledExactlyOnceWith(
        'service',
        'fixture-job',
      ),
    );
  });

  it('uses a confirmed snapshot received during a failed per-job observation', async () => {
    let releaseObservation: (
      result: Forkop.MethodFailureResponse,
    ) => void = () => {};
    boundary.shell.waitServiceActionJob.mockReturnValue(
      new Promise<Forkop.MethodFailureResponse>((resolve) => {
        releaseObservation = resolve;
      }),
    );
    const { refreshRuntimeUiState } = await mount();
    boundary.shell.getUiState.mockResolvedValue({
      success: true,
      data: uiState([serviceAction('restart', true)]),
    });
    await refreshRuntimeUiState({ force: true });
    expect(boundary.shell.waitServiceActionJob).toHaveBeenCalledOnce();

    boundary.shell.getUiState.mockResolvedValue({
      success: true,
      data: uiState([serviceAction('restart', false)]),
    });
    await refreshRuntimeUiState({ force: true });
    releaseObservation({ success: false, error: 'transport lost' });

    await vi.waitFor(() =>
      expect(boundary.shell.uiActionAck).toHaveBeenCalledExactlyOnceWith(
        'service',
        'fixture-job',
      ),
    );
    expect(boundary.toast).not.toHaveBeenCalled();
  });

  it('reports uncertainty if a confirmed stop never reaches the expected runtime state', async () => {
    vi.useFakeTimers();
    boundary.shell.waitServiceActionJob.mockResolvedValue({
      success: true,
      data: serviceAction('stop', false),
    });
    const { store } = await mount();

    click('stop');
    await vi.advanceTimersByTimeAsync(46_000);

    expect(boundary.toast).toHaveBeenCalledExactlyOnceWith(
      'Could not confirm service action status',
      'error',
    );
    expect(boundary.shell.uiActionAck).toHaveBeenCalledExactlyOnceWith(
      'service',
      'fixture-job',
    );
    expect(store.get().servicesInfoWidget.data.forkopRunning).toBe(1);
    expect(store.get().diagnosticsActions.stop.loading).toBe(false);
  });
});
