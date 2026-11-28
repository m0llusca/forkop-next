// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const nativeDocument = document;

const mocks = vi.hoisted(() => ({
  config: vi.fn(),
  connections: vi.fn(),
  subscribe: vi.fn(),
  disconnect: vi.fn(),
  onService: undefined as undefined | ((state: unknown) => void),
}));
vi.mock('../../../../helpers', async () => ({
  ...(await import('../../../../helpers/getClashApiUrl')),
  ...(await import('../../../../helpers/svgEl')),
  onMount: async () => undefined,
}));
vi.mock('../../../methods', () => ({
  CustomForkopMethods: { getConfigSections: mocks.config },
  ForkopShellMethods: { getClashApiConnections: mocks.connections },
}));
vi.mock('../../../methods/custom/getConfigSections', () => ({
  getConfigSections: mocks.config,
}));
vi.mock('../../../services', () => ({
  logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
  socket: { subscribe: mocks.subscribe, disconnect: mocks.disconnect },
  store: {
    get: () => ({ tabService: { current: 'monitoring' } }),
    subscribe: vi.fn(),
  },
}));
vi.mock('../../../services/runtimeUiState.service', () => ({
  getCachedRuntimeUiState: () => true,
  refreshRuntimeUiState: async () => undefined,
  subscribeRuntimeUiState: (callback: (state: unknown) => void) => {
    mocks.onService = callback;
    callback({ service: { forkop: { running: true } } });
    return () => undefined;
  },
}));

describe('monitoring controller transport', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    mocks.config.mockReset();
    mocks.connections
      .mockReset()
      .mockResolvedValue({ success: true, data: { connections: [] } });
    mocks.subscribe.mockReset();
    mocks.disconnect.mockReset();
    vi.stubGlobal('window', {
      location: { hostname: 'router.example', protocol: 'http:' },
      getSelection: () => nativeDocument.getSelection(),
    });
    vi.stubGlobal('document', {
      getElementById: () => null,
      querySelector: () => null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
  });
  afterEach(() => {
    nativeDocument.getSelection()?.removeAllRanges();
    nativeDocument.body.replaceChildren();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function mount(settings: Record<string, string | undefined>) {
    mocks.config.mockResolvedValue([
      { '.name': 'settings', '.type': 'settings', ...settings },
    ]);
    const { initController } = await import('../initController');
    await initController();
    await vi.advanceTimersByTimeAsync(0);
  }

  function mountPanel() {
    vi.stubGlobal('document', nativeDocument);
    vi.stubGlobal(
      'E',
      (
        tag: string,
        attributes: Record<string, string>,
        children: Node | string | (Node | string)[],
      ) => {
        const node = nativeDocument.createElement(tag);
        for (const [key, value] of Object.entries(attributes))
          node.setAttribute(key, value);
        node.append(...(Array.isArray(children) ? children : [children]));
        return node;
      },
    );
    const container = nativeDocument.createElement('div');
    container.id = 'monitoring-connections';
    const freshness = nativeDocument.createElement('p');
    freshness.id = 'monitoring-freshness';
    const pause = nativeDocument.createElement('button');
    pause.id = 'monitoring-pause-toggle';
    const closed = nativeDocument.createElement('button');
    closed.id = 'monitoring-tab-closed';
    const search = nativeDocument.createElement('input');
    search.id = 'monitoring-search';
    const panel = nativeDocument.createElement('div');
    panel.id = 'monitoring-status';
    panel.append(pause, closed, search, freshness, container);
    nativeDocument.body.append(panel);
    return { container, freshness, pause, closed, search };
  }

  const snapshot = (id: string, host: string) => ({
    success: true,
    data: {
      connections: [
        {
          id,
          metadata: {
            host,
            destinationPort: 443,
            network: 'tcp',
            sourceIP: '192.0.2.1',
          },
          download: 1,
          upload: 2,
          chains: ['direct'],
          start: '2026-10-23T00:00:00Z',
        },
      ],
    },
  });

  it.each([
    {},
    { enable_yacd: '0', yacd_secret_key: 'secret' },
    { enable_yacd: '1', yacd_secret_key: '' },
  ])(
    'polls rpcd immediately and repeatedly for private controllers: %j',
    async (settings) => {
      await mount(settings);
      expect(mocks.connections).toHaveBeenCalledTimes(1);
      expect(mocks.subscribe).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1500);
      expect(mocks.connections).toHaveBeenCalledTimes(2);
    },
  );

  it('subscribes directly for an authenticated exposed controller and preserves the token', async () => {
    await mount({ enable_yacd: '1', yacd_secret_key: 'a&b?c#d+e' });
    expect(mocks.connections).not.toHaveBeenCalled();
    expect(mocks.subscribe).toHaveBeenCalledTimes(1);
    const url = new URL(mocks.subscribe.mock.calls[0][0]);
    expect(url.origin).toBe('ws://router.example:9090');
    expect(url.searchParams.get('token')).toBe('a&b?c#d+e');
  });

  it('switches to rpcd when the direct connection feed stays silent', async () => {
    await mount({ enable_yacd: '1', yacd_secret_key: 'token' });
    const [url] = mocks.subscribe.mock.calls[0];
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.disconnect).toHaveBeenCalledWith(url);
    expect(mocks.connections).toHaveBeenCalledTimes(1);
  });

  it('switches to rpcd immediately on a direct transport error', async () => {
    await mount({ enable_yacd: '1', yacd_secret_key: 'token' });
    const [url, , onError] = mocks.subscribe.mock.calls[0];
    onError(new Error('WebSocket unavailable'));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.disconnect).toHaveBeenCalledWith(url);
    expect(mocks.connections).toHaveBeenCalledTimes(1);
  });

  it('ignores non-snapshot socket frames and accepts an empty snapshot', async () => {
    await mount({ enable_yacd: '1', yacd_secret_key: 'token' });
    const [, onMessage] = mocks.subscribe.mock.calls[0];
    await vi.advanceTimersByTimeAsync(4500);
    onMessage(JSON.stringify({ connections: null }));
    await vi.advanceTimersByTimeAsync(4500);
    expect(mocks.connections).not.toHaveBeenCalled();
    onMessage(JSON.stringify({ message: 'No snapshot' }));
    await vi.advanceTimersByTimeAsync(500);
    expect(mocks.connections).toHaveBeenCalledTimes(1);
  });

  it('keeps the last connection rows during a poll failure and clears the notice on recovery', async () => {
    const { container, freshness } = mountPanel();
    mocks.connections
      .mockResolvedValueOnce(snapshot('first', 'last-seen.example'))
      .mockResolvedValueOnce({ success: false, error: 'timeout' })
      .mockResolvedValue(snapshot('new', 'live-again.example'));

    await mount({});
    await vi.advanceTimersByTimeAsync(1500);
    expect(container.textContent).toContain('last-seen.example');
    expect(freshness.hidden).toBe(false);
    expect(freshness.textContent).toBe('Showing the last connection snapshot');
    expect(container.querySelector('button')?.disabled).toBe(true);

    await vi.advanceTimersByTimeAsync(1500);
    expect(container.textContent).toContain('live-again.example');
    expect(freshness.hidden).toBe(true);
  });

  it('retains rows and focus across live frames, updating only a changed counter', async () => {
    const { container } = mountPanel();
    await mount({ enable_yacd: '1', yacd_secret_key: 'token' });
    const [, onMessage] = mocks.subscribe.mock.calls[0];
    const connections = Array.from(
      { length: 200 },
      (_, index) =>
        snapshot(String(index), `host-${index}.example`).data.connections[0],
    );
    onMessage(JSON.stringify({ connections }));
    const table = container.querySelector('table');
    const rows = Array.from(
      container.querySelectorAll<HTMLTableRowElement>('tbody tr'),
    );
    expect(rows).toHaveLength(200);
    const host = rows[0].cells[0].firstElementChild;
    const download = rows[0].cells[4].firstElementChild;
    const oldDownload = download?.textContent;
    const close = rows[0].querySelector('button')!;
    close.focus();

    for (let frame = 0; frame < 10; frame++) {
      await vi.advanceTimersByTimeAsync(500);
      onMessage(JSON.stringify({ connections }));
    }
    const firstId = close.value;
    onMessage(
      JSON.stringify({
        connections: connections.map((connection) =>
          connection.id === firstId
            ? { ...connection, download: 2048 }
            : connection,
        ),
      }),
    );

    expect(container.querySelector('table') === table).toBe(true);
    const currentRows = Array.from(container.querySelectorAll('tbody tr'));
    expect(currentRows.length).toBe(rows.length);
    expect(currentRows.every((row, index) => row === rows[index])).toBe(true);
    expect(rows[0].cells[0].firstElementChild).toBe(host);
    expect(rows[0].cells[4].firstElementChild).toBe(download);
    expect(download?.textContent).not.toBe(oldDownload);
    expect(nativeDocument.activeElement).toBe(close);
  });

  it('refreshes only active ages at one second and freezes paused and closed ages', async () => {
    vi.setSystemTime(new Date('2026-10-23T00:00:00Z'));
    const { container, pause, closed } = mountPanel();
    await mount({ enable_yacd: '1', yacd_secret_key: 'token' });
    const [, onMessage] = mocks.subscribe.mock.calls[0];
    onMessage(JSON.stringify(snapshot('active', 'active.example').data));
    const row = container.querySelector('tbody tr') as HTMLTableRowElement;
    const age = row.cells[3].firstElementChild;
    expect(age?.textContent).toBe('0:00');
    await vi.advanceTimersByTimeAsync(500);
    expect(age?.textContent).toBe('0:00');
    await vi.advanceTimersByTimeAsync(500);
    expect(age?.textContent).toBe('0:01');
    expect(container.querySelector('tbody tr')).toBe(row);

    pause.click();
    await vi.advanceTimersByTimeAsync(1000);
    expect(age?.textContent).toBe('0:01');
    pause.click();
    onMessage(JSON.stringify({ connections: [] }));
    closed.click();
    const closedAge = container.querySelector('tbody tr')?.children[3];
    expect(closedAge?.textContent).toBe('0:02');
    await vi.advanceTimersByTimeAsync(1000);
    expect(container.querySelector('tbody tr')?.children[3]).toBe(closedAge);
    expect(closedAge?.textContent).toBe('0:02');
  });

  it('preserves the age filter as an active duration enters and leaves it', async () => {
    vi.setSystemTime(new Date('2026-10-23T00:00:00Z'));
    const { container, search } = mountPanel();
    await mount({ enable_yacd: '1', yacd_secret_key: 'token' });
    const [, onMessage] = mocks.subscribe.mock.calls[0];
    onMessage(JSON.stringify(snapshot('active', 'active.example').data));
    search.value = '0:01';
    search.dispatchEvent(new Event('input'));
    expect(container.textContent).not.toContain('active.example');
    await vi.advanceTimersByTimeAsync(1000);
    expect(container.textContent).toContain('active.example');
    await vi.advanceTimersByTimeAsync(1000);
    expect(container.textContent).not.toContain('active.example');
  });

  it('preserves selected text through a live frame and then updates the same cell', async () => {
    const { container } = mountPanel();
    await mount({ enable_yacd: '1', yacd_secret_key: 'token' });
    const [, onMessage] = mocks.subscribe.mock.calls[0];
    onMessage(JSON.stringify(snapshot('active', 'selected.example').data));
    const cell = container.querySelector('tbody td span')!;
    const selection = nativeDocument.getSelection()!;
    const range = nativeDocument.createRange();
    range.selectNodeContents(cell);
    selection.addRange(range);
    onMessage(JSON.stringify(snapshot('active', 'updated.example').data));
    expect(selection.toString()).toContain('selected.example');
    expect(cell.textContent).toContain('selected.example');

    selection.removeAllRanges();
    nativeDocument.dispatchEvent(new Event('selectionchange'));
    expect(container.querySelector('tbody td span')).toBe(cell);
    expect(cell.textContent).toContain('updated.example');
    expect(cell.getAttribute('data-copy-value')).toContain('updated.example');
  });

  it('falls back to rpcd if settings cannot be loaded', async () => {
    mocks.config.mockRejectedValue(new Error('uci unavailable'));
    const { initController } = await import('../initController');
    await initController();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.connections).toHaveBeenCalledTimes(1);
    expect(mocks.subscribe).not.toHaveBeenCalled();
  });

  it('does not start a transport after the service stops while loading settings', async () => {
    let resolveConfig!: (value: unknown[]) => void;
    mocks.config.mockReturnValue(
      new Promise((resolve) => {
        resolveConfig = resolve;
      }),
    );
    const { initController } = await import('../initController');
    await initController();
    await vi.advanceTimersByTimeAsync(0);
    mocks.onService?.({ service: { forkop: { running: false } } });
    resolveConfig([
      {
        '.name': 'settings',
        '.type': 'settings',
        enable_yacd: '1',
        yacd_secret_key: 'secret',
      },
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.connections).not.toHaveBeenCalled();
    expect(mocks.subscribe).not.toHaveBeenCalled();
  });

  it('keeps HTTPS on rpcd even for an authenticated exposed controller', async () => {
    vi.stubGlobal('window', {
      location: { hostname: 'router.example', protocol: 'https:' },
    });
    await mount({ enable_yacd: '1', yacd_secret_key: 'secret' });
    expect(mocks.connections).toHaveBeenCalledTimes(1);
    expect(mocks.subscribe).not.toHaveBeenCalled();
  });

  it.each(['success', 'failure'])(
    'drops a pre-stop RPC %s after restart without overlapping requests',
    async (outcome) => {
      const { container } = mountPanel();
      let resolveOld!: (value: unknown) => void;
      let rejectOld!: (error: Error) => void;
      mocks.connections.mockReturnValueOnce(
        new Promise((resolve, reject) => {
          resolveOld = resolve;
          rejectOld = reject;
        }),
      );
      await mount({});
      expect(mocks.connections).toHaveBeenCalledTimes(1);
      mocks.onService?.({ service: { forkop: { running: false } } });
      mocks.onService?.({ service: { forkop: { running: true } } });
      await vi.advanceTimersByTimeAsync(3000);
      expect(mocks.connections).toHaveBeenCalledTimes(1);
      if (outcome === 'success')
        resolveOld(snapshot('old', 'old-session.example'));
      else rejectOld(new Error('old RPC failed'));
      await vi.advanceTimersByTimeAsync(0);
      expect(container.textContent).not.toContain('old-session.example');
      expect(container.textContent).toContain('Loading connections');
      mocks.connections.mockResolvedValue(
        snapshot('new', 'new-session.example'),
      );
      await vi.advanceTimersByTimeAsync(1500);
      expect(mocks.connections).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain('new-session.example');
    },
  );
});
