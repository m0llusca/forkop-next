// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import {
  renderSections,
  replaceDashboardSections,
} from '../../tabs/dashboard/partials/renderSections';
import {
  invalidateSourceEvidence,
  renderSourceEvidence,
} from '../../tabs/dashboard/partials/sourceEvidence';

const { executeShellCommand } = vi.hoisted(() => ({
  executeShellCommand: vi.fn(),
}));

vi.mock('../../../helpers/executeShellCommand', () => ({
  executeShellCommand,
}));

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

function evidenceResponse(section: string, sources: unknown[]) {
  return {
    code: 0,
    stdout: JSON.stringify({ success: true, data: { section, sources } }),
  };
}

function openHistory(node: HTMLDetailsElement) {
  node.open = true;
  node.dispatchEvent(new Event('toggle'));
}

async function settleHistory() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

it('loads history on disclosure, retaining prior evidence when refresh fails', async () => {
  executeShellCommand.mockReset();
  executeShellCommand.mockResolvedValueOnce(evidenceResponse('empty', []));
  const missing = renderSourceEvidence('empty', 1);
  expect(executeShellCommand).not.toHaveBeenCalled();
  openHistory(missing);
  expect(missing.textContent).toContain('Loading source history…');
  await settleHistory();
  expect(missing.textContent).toContain('Последняя удача: неизвестно');
  expect(missing.textContent).toContain('Последняя попытка: неизвестно');
  executeShellCommand.mockResolvedValueOnce(
    evidenceResponse('main', [
      {
        id: 'main-subscription-1',
        index: 1,
        usedBy: ['main'],
        evidence: {
          status: 'failed',
          lastAttempt: 200,
          lastSuccess: 100,
          error: 'download_or_import_failed',
          import: {
            added: 3,
            accepted: 5,
            skipped: 2,
            duplicates: null,
            unsupported: null,
          },
        },
      },
    ]),
  );
  const node = renderSourceEvidence('main', 1);
  openHistory(node);
  await settleHistory();
  expect(node.textContent).toContain('Добавлено: 3');
  expect(node.textContent).toContain('Пропущено: 2');
  expect(node.textContent).toContain('Дубликаты: неизвестно');
  expect(node.textContent).toContain('Не поддержано: неизвестно');
  expect(node.textContent).toContain('Используется: main');
  expect(node.textContent).toContain('Последний рабочий набор сохранён');
  expect(node.textContent).toContain('Назначить трафик');

  executeShellCommand.mockResolvedValueOnce({ code: 1, stdout: '' });
  node.open = false;
  node.dispatchEvent(new Event('toggle'));
  openHistory(node);
  await settleHistory();
  expect(node.textContent).toContain('Source history unavailable.');
  expect(node.textContent).toContain('Showing previous source history.');
  expect(node.textContent).toContain('Добавлено: 3');
});

it('serializes history invalidations and collapses a burst into one follow-up', async () => {
  executeShellCommand.mockReset();
  let finishFirst!: (response: ReturnType<typeof evidenceResponse>) => void;
  let finishSecond!: (response: ReturnType<typeof evidenceResponse>) => void;
  executeShellCommand
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFirst = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSecond = resolve;
        }),
    );

  const node = renderSourceEvidence('busy', 1);
  document.body.append(node);
  openHistory(node);
  invalidateSourceEvidence('busy');
  invalidateSourceEvidence('busy');
  expect(executeShellCommand).toHaveBeenCalledOnce();

  finishFirst(evidenceResponse('busy', []));
  await settleHistory();
  expect(executeShellCommand).toHaveBeenCalledTimes(2);
  expect(node.textContent).toContain('Loading source history…');

  finishSecond(evidenceResponse('busy', []));
  await settleHistory();
  expect(executeShellCommand).toHaveBeenCalledTimes(2);
  expect(node.textContent).toContain('Последняя попытка: неизвестно');
});

it('searches 200 nodes locally by name, country and type while pinning the selection', () => {
  vi.stubGlobal(
    'E',
    (
      tag: string,
      attrs: Record<string, unknown> = {},
      children: unknown = [],
    ) => {
      const node = document.createElement(tag);
      for (const [key, value] of Object.entries(attrs || {})) {
        if (typeof value === 'function')
          node.addEventListener(key, value as EventListener);
        else if (value !== undefined) node.setAttribute(key, String(value));
      }
      const add = (value: unknown) => {
        if (Array.isArray(value)) value.forEach(add);
        else if (value instanceof Node) node.append(value);
        else if (typeof value === 'string')
          node.append(document.createTextNode(value));
      };
      add(children);
      return node;
    },
  );
  const action = vi.fn();
  const section = {
    code: 'large-out',
    sectionName: 'large',
    displayName: 'Large',
    withTagSelect: true,
    outbounds: Array.from({ length: 200 }, (_, i) => ({
      code: `node-${i}`,
      displayName: `Node ${i}`,
      country: i === 199 ? 'JP' : 'FR',
      type: i === 199 ? 'trojan' : 'vless',
      selected: i === 0,
      latency: 0,
    })),
  };
  const before = JSON.stringify(section);
  const render = () =>
    renderSections({
      section,
      loading: false,
      failed: false,
      latencyFetching: false,
      subscriptionUpdating: false,
      onChooseOutbound: action,
      onCopyOutbound: action,
      onShowUrlTestInfo: action,
      onShowPriorityInfo: action,
      onTestLatency: action,
      onUpdateSubscription: action,
    });
  const root = render();
  const chosen = root.querySelector('[data-outbound-row="node-0"]')!;
  expect(
    chosen.compareDocumentPosition(
      root.querySelector('[data-latency-section]')!,
    ) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  const container = document.createElement('div');
  document.body.append(container);
  container.append(root);
  const search = root.querySelector<HTMLInputElement>('input[type="search"]');
  expect(search).not.toBeNull();
  for (const query of ['Node 199', 'JP', 'trojan']) {
    search!.value = query;
    search!.dispatchEvent(new Event('input'));
    const visible = [
      ...root.querySelectorAll<HTMLElement>('[data-outbound-row]'),
    ].filter((n) => !n.hidden);
    expect(visible.map((n) => n.dataset.outboundRow)).toEqual([
      'node-0',
      'node-199',
    ]);
    expect(
      root.querySelector('.fkp-node-search [role="status"]')?.textContent,
    ).toContain('1 из 200');
    expect(root.textContent).toContain('Выбранный узел закреплён');
  }
  expect(action).not.toHaveBeenCalled();
  expect(JSON.stringify(section)).toBe(before);
  expect(
    render().querySelector<HTMLInputElement>('input[type="search"]')?.value,
  ).toBe('trojan');
  search!.focus();
  search!.setSelectionRange(2, 3);
  replaceDashboardSections(container, [render()]);
  expect(document.activeElement).toBe(
    container.querySelector('input[type="search"]'),
  );
  expect((document.activeElement as HTMLInputElement).selectionStart).toBe(2);
  const select = '[data-outbound-select="node-199"]';
  container.querySelector<HTMLElement>(select)!.focus();
  replaceDashboardSections(container, [render()]);
  expect(document.activeElement).toBe(container.querySelector(select));
  const menu = container.querySelector<HTMLDetailsElement>('.fkp-action-menu')!;
  menu.open = true;
  menu.querySelector('summary')!.focus();
  replaceDashboardSections(container, [render()]);
  expect(
    container.querySelector<HTMLDetailsElement>('.fkp-action-menu')!.open,
  ).toBe(true);
  expect(document.activeElement).toBe(
    container.querySelector('.fkp-action-menu summary'),
  );
  container.remove();
  search!.value = '';
  search!.dispatchEvent(new Event('input'));
  expect(
    [...root.querySelectorAll<HTMLElement>('[data-outbound-row]')].filter(
      (n) => !n.hidden,
    ),
  ).toHaveLength(200);
});
