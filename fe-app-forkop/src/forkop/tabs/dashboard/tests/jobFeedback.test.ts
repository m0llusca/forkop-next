// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Forkop } from '../../../types';

const methods = vi.hoisted(() => ({
  sections: vi.fn(),
  startLatency: vi.fn(),
  waitLatency: vi.fn(),
  startSubscription: vi.fn(),
  waitSubscription: vi.fn(),
  acknowledge: vi.fn(),
}));

vi.mock('../../../../helpers', async (original) => ({
  ...(await original<typeof import('../../../../helpers')>()),
  onMount: async () => undefined,
}));
vi.mock('../../../methods', () => ({
  CustomForkopMethods: {
    getDashboardSections: methods.sections,
    getConfigSections: async () => [],
  },
  ForkopShellMethods: {
    latencyTestStart: methods.startLatency,
    waitLatencyTestJob: methods.waitLatency,
    subscriptionUpdateStart: methods.startSubscription,
    waitSubscriptionUpdateJob: methods.waitSubscription,
    uiActionAck: methods.acknowledge,
    getClashApiConnections: async () => ({ success: false }),
  },
}));
vi.mock('../../../services/runtimeUiState.service', () => ({
  getCachedRuntimeUiState: () => true,
  refreshRuntimeUiState: async () => undefined,
  subscribeRuntimeUiState: (listener: (state: Forkop.UiState) => void) => {
    publishRuntimeState = listener;
    return () => {
      publishRuntimeState = undefined;
    };
  },
}));
vi.mock('../../../fetchers/fetchServicesInfo', () => ({
  fetchServicesInfo: vi.fn(),
}));
vi.mock('../../../../helpers/showToast', () => ({ showToast: vi.fn() }));

const group: Forkop.OutboundGroup = {
  code: 'main-out',
  sectionName: 'main',
  displayName: 'Main',
  withTagSelect: true,
  subscriptionSourceCount: 1,
  latencyTestCodes: ['node-1', 'node-2'],
  outbounds: [
    {
      code: 'node-1',
      displayName: 'Node 1',
      type: 'VLESS',
      selected: true,
      latency: 24,
    },
  ],
};
let publishRuntimeState: ((state: Forkop.UiState) => void) | undefined;

function reportLatency(...latency: Forkop.LatencyActionState[]) {
  expect(publishRuntimeState).toBeDefined();
  publishRuntimeState?.({ actions: { latency } } as Forkop.UiState);
}

function latencyState(jobId: string, running: boolean, success: boolean) {
  return {
    kind: 'latency',
    latency_type: 'proxy',
    section: 'main',
    tag: 'node-1',
    job_id: jobId,
    started_at: 100,
    running,
    success,
  } satisfies Forkop.LatencyActionState;
}

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.useFakeTimers();
  methods.sections.mockResolvedValue({ success: true, data: [group] });
  methods.acknowledge.mockResolvedValue({ success: true });
  vi.stubGlobal(
    'E',
    (tag: string, attrs: Record<string, unknown> = {}, children?: unknown) => {
      const node = document.createElement(tag);
      for (const [key, value] of Object.entries(attrs || {})) {
        if (typeof value === 'function')
          node.addEventListener(key, value as EventListener);
        else if (value != null && value !== false)
          node.setAttribute(key, String(value));
      }
      const append = (value: unknown) => {
        if (Array.isArray(value)) value.forEach(append);
        else if (value instanceof Node || typeof value === 'string')
          node.append(value);
      };
      append(children);
      return node;
    },
  );
});

afterEach(() => {
  document.body.replaceChildren();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mount() {
  const { store } = await import('../../../services/store.service');
  const { render } = await import('../render');
  const { initController } = await import('../initController');
  document.body.append(render());
  store.set({
    tabService: { current: 'dashboard', all: [] },
    servicesInfoWidget: {
      loading: false,
      failed: false,
      data: {
        singbox: 1,
        forkopRunning: 1,
        forkopEnabled: 1,
        forkopStatus: 'running',
      },
    },
  });
  await initController();
  await vi.advanceTimersByTimeAsync(0);
  return store;
}

function job(kind: Forkop.DashboardJobKind) {
  return document.querySelector<HTMLElement>(`[data-dashboard-job="${kind}"]`)!;
}

function latencyButton() {
  return document.querySelector<HTMLButtonElement>('[data-latency-section]')!;
}

it('keeps an interrupted latency check retryable across native tabs', async () => {
  methods.startLatency.mockResolvedValue({
    success: true,
    data: { job_id: 'latency-1' },
  });
  let stopFollowing!: (
    response: Forkop.JobStatusResponse<Forkop.LatencyActionState>,
  ) => void;
  methods.waitLatency
    .mockImplementationOnce(
      (_id, onRunning) =>
        new Promise((resolve) => {
          onRunning({
            running: true,
            progress: { completed: 1, total: 2, failed: 0 },
          });
          stopFollowing = resolve;
        }),
    )
    .mockResolvedValueOnce({
      success: true,
      data: { running: false, success: false },
    });
  const store = await mount();

  const initialAction = latencyButton();
  initialAction.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(latencyButton()).toBe(initialAction);
  expect(latencyButton().textContent).toContain('1/2');
  expect(document.body.textContent).toContain('24ms');

  store.set({ tabService: { current: 'diagnostic', all: [] } });
  stopFollowing({ success: false, error: 'No related RPC reply' });
  await vi.advanceTimersByTimeAsync(0);
  store.set({ tabService: { current: 'dashboard', all: [] } });
  await vi.advanceTimersByTimeAsync(0);

  expect(job('latency').textContent).toContain('Status unavailable');
  expect(latencyButton().disabled).toBe(true);
  expect(methods.acknowledge).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('24ms');

  reportLatency(latencyState('latency-1', true, true));
  reportLatency(latencyState('latency-1', true, true));
  expect(methods.waitLatency).toHaveBeenCalledOnce();
  expect(job('latency').textContent).toContain('Status unavailable');

  const check = job('latency').querySelector<HTMLButtonElement>('button')!;
  expect(check.hidden).toBe(false);
  check.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(methods.waitLatency.mock.calls.map(([id]) => id)).toEqual([
    'latency-1',
    'latency-1',
  ]);
  expect(methods.startLatency).toHaveBeenCalledOnce();
  expect(methods.acknowledge).toHaveBeenCalledExactlyOnceWith(
    'latency',
    'latency-1',
  );
  expect(job('latency').querySelector('[role="status"]')?.textContent).toBe(
    'Failed',
  );
  expect(latencyButton().disabled).toBe(false);
});

it.each([false, true])(
  'restores the newest terminal result in either snapshot order (reverse %s)',
  async (reverse) => {
    await mount();
    const oldJob = latencyState('100-9', false, true);
    const newerJob = latencyState('100-10', false, false);
    const jobs = [oldJob, newerJob];
    reportLatency(...(reverse ? jobs.reverse() : jobs));
    expect(job('latency').querySelector('[role="status"]')?.textContent).toBe(
      'Failed',
    );
    expect(methods.acknowledge).toHaveBeenCalledExactlyOnceWith(
      'latency',
      '100-10',
    );

    reportLatency(oldJob);
    expect(job('latency').querySelector('[role="status"]')?.textContent).toBe(
      'Failed',
    );
  },
);

it('carries on with a newer running or locally started action instead of an older terminal result', async () => {
  let accept!: (value: { success: true; data: { job_id: string } }) => void;
  methods.startLatency.mockImplementation(
    () =>
      new Promise((resolve) => {
        accept = resolve;
      }),
  );
  methods.waitLatency.mockImplementation(
    (_id, onRunning) =>
      new Promise(() => {
        onRunning(latencyState('100-20', true, true));
      }),
  );
  await mount();
  const oldJob = latencyState('100-9', false, true);
  latencyButton().click();

  reportLatency(oldJob, latencyState('100-10', true, true));
  expect(job('latency').textContent).toContain('Starting…');
  expect(methods.waitLatency).not.toHaveBeenCalled();

  accept({ success: true, data: { job_id: '100-20' } });
  await vi.advanceTimersByTimeAsync(0);
  reportLatency(oldJob);
  expect(job('latency').textContent).toContain('In progress…');
  expect(methods.acknowledge).not.toHaveBeenCalled();

  reportLatency(oldJob, latencyState('100-20', false, false));
  expect(job('latency').querySelector('[role="status"]')?.textContent).toBe(
    'Failed',
  );
  expect(methods.acknowledge).toHaveBeenCalledExactlyOnceWith(
    'latency',
    '100-20',
  );
});

it('ignores late progress and failure from an older followed job', async () => {
  const pending = new Map<
    string,
    {
      progress: (state: Forkop.LatencyActionState) => void;
      finish: (
        response: Forkop.JobStatusResponse<Forkop.LatencyActionState>,
      ) => void;
    }
  >();
  methods.waitLatency.mockImplementation(
    (id, onRunning) =>
      new Promise((resolve) => {
        pending.set(id, { progress: onRunning, finish: resolve });
      }),
  );
  await mount();
  const oldJob = latencyState('100-9', true, true);
  const newerJob = latencyState('100-10', true, true);
  reportLatency(oldJob);
  reportLatency(oldJob, newerJob);
  const newer = pending.get('100-10')!;
  const older = pending.get('100-9')!;
  newer.progress({
    ...newerJob,
    progress: { completed: 2, total: 5 },
  });
  older.progress({
    ...oldJob,
    progress: { completed: 1, total: 99 },
  });
  older.finish({ success: false, error: 'No related RPC reply' });
  await vi.advanceTimersByTimeAsync(0);

  expect(latencyButton().textContent).toContain('2/5');
  expect(job('latency').textContent).toContain('In progress…');
  expect(methods.acknowledge).not.toHaveBeenCalled();
});

it('leaves subscription phase visible outside the closed actions menu', async () => {
  methods.startSubscription.mockResolvedValue({
    success: true,
    data: { job_id: 'subscription-1' },
  });
  let finish!: (
    response: Forkop.JobStatusResponse<Forkop.SubscriptionUpdateJobState>,
  ) => void;
  methods.waitSubscription.mockImplementation(
    (_id, onRunning) =>
      new Promise((resolve) => {
        onRunning({ running: true, phase: 'activating' });
        finish = resolve;
      }),
  );
  await mount();

  document
    .querySelector<HTMLButtonElement>('[data-dashboard-subscription]')!
    .click();
  await vi.advanceTimersByTimeAsync(0);
  expect(job('subscription').hidden).toBe(false);
  expect(job('subscription').closest('details')).toBeNull();
  expect(job('subscription').textContent).toContain('Activating connections…');

  finish({ success: true, data: { running: false, success: true } });
  await vi.advanceTimersByTimeAsync(0);
  expect(
    job('subscription').querySelector('[role="status"]')?.textContent,
  ).toBe('Completed');
  expect(methods.acknowledge).toHaveBeenCalledExactlyOnceWith(
    'subscription',
    'subscription-1',
  );
});

it('keeps previous connection measurements visible when a refresh fails', async () => {
  await mount();
  const stale = document.getElementById('dashboard-sections-stale')!;
  const refresh = document.querySelector<HTMLButtonElement>(
    '#dashboard-sections-refresh',
  )!;
  expect(stale.hidden).toBe(true);

  methods.sections.mockResolvedValue({ success: false, error: 'unavailable' });
  await vi.advanceTimersByTimeAsync(10000);
  expect(stale.hidden).toBe(false);
  expect(document.body.textContent).toContain('24ms');

  methods.sections.mockResolvedValue({ success: true, data: [group] });
  refresh.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(stale.hidden).toBe(true);
});
