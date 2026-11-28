import { navigateToRule } from '../../../next/workflows';
import {
  renderLoaderCircleIcon24,
  renderCopyIcon24,
  renderLinkIcon24,
  renderInfoIcon24,
} from '../../../../icons';
import { isCopyableProxyLink, svgEl } from '../../../../helpers';
import { prettyBytes } from '../../../../helpers/prettyBytes';
import { Forkop } from '../../../types';
import { renderFlagEmojis } from './renderFlagEmojis';
import {
  renderSourceEvidence,
  restoreSourceEvidenceDisclosure,
} from './sourceEvidence';
import { createActionMenu } from '../../../workspace/actionMenu';

// Only the mounted dashboard session owns this display preference. It is never
// written to UCI or used to choose URLTest members or latency targets.
const localSearch = new Map<string, string>();

function disclosureKey(node: HTMLDetailsElement) {
  return node.dataset.sourceEvidence !== undefined ? 'sources' : 'actions';
}

function controlKey(control: HTMLElement) {
  const row = control.closest<HTMLElement>('[data-outbound-row]')?.dataset
    .outboundRow;
  const disclosure = control.closest<HTMLDetailsElement>('details');
  const job = control.closest<HTMLElement>('[data-dashboard-job]')?.dataset
    .dashboardJob;
  const identity = control.matches('[data-node-search]')
    ? 'search'
    : control.matches('[data-latency-section]')
      ? 'latency'
      : control.matches('[data-outbound-select]')
        ? 'select'
        : control.matches('[data-dashboard-subscription]')
          ? 'subscription'
          : control.matches('summary')
            ? 'summary'
            : control.getAttribute('aria-label') || control.textContent?.trim();
  return JSON.stringify([
    row,
    disclosure && disclosureKey(disclosure),
    job,
    identity,
  ]);
}

export function replaceDashboardSections(
  container: HTMLElement,
  nodes: HTMLElement[],
) {
  const active = document.activeElement;
  const ownedFocus =
    active instanceof HTMLElement && container.contains(active) ? active : null;
  const activeSection = ownedFocus?.closest<HTMLElement>(
    '[data-connection-section]',
  )?.dataset.connectionSection;
  const position =
    ownedFocus instanceof HTMLInputElement
      ? ([ownedFocus.selectionStart, ownedFocus.selectionEnd] as const)
      : undefined;
  const retained = new Set(nodes);
  for (const child of [...container.children]) {
    if (retained.has(child as HTMLElement)) continue;
    const replacement = nodes.find(
      (node) =>
        node.dataset.connectionSection ===
        (child as HTMLElement).dataset.connectionSection,
    );
    if (replacement?.dataset.connectionSection) {
      const open = new Set(
        [...child.querySelectorAll<HTMLDetailsElement>('details[open]')].map(
          disclosureKey,
        ),
      );
      for (const disclosure of replacement.querySelectorAll<HTMLDetailsElement>(
        'details',
      )) {
        if (!open.has(disclosureKey(disclosure))) continue;
        if (disclosure.dataset.sourceEvidence !== undefined)
          restoreSourceEvidenceDisclosure(disclosure);
        else disclosure.open = true;
      }
      child.replaceWith(replacement);
    } else child.remove();
  }
  // Reorder or insert only the sections whose position actually changed.
  nodes.forEach((node, index) => {
    if (container.children[index] !== node)
      container.insertBefore(node, container.children[index] || null);
  });
  if (ownedFocus && activeSection && document.activeElement !== ownedFocus) {
    const section = nodes.find(
      (node) => node.dataset.connectionSection === activeSection,
    );
    const key = controlKey(ownedFocus);
    const replacement = [
      ...(section?.querySelectorAll<HTMLElement>('button, summary, input, a') ||
        []),
    ].find(
      (node) =>
        controlKey(node) === key &&
        !node.matches(':disabled') &&
        !node.closest('[hidden]'),
    );
    const fallback =
      section?.querySelector<HTMLElement>('.fkp-action-menu > summary') ||
      section?.querySelector<HTMLElement>(
        '.fkp_dashboard-page__outbound-section__title-section__title',
      );
    (replacement || fallback)?.focus({ preventScroll: true });
    if (
      replacement instanceof HTMLInputElement &&
      position?.[0] != null &&
      position[1] != null
    )
      replacement.setSelectionRange(position[0], position[1]);
  }
}

interface IRenderSectionsProps {
  loading: boolean;
  failed: boolean;
  section: Forkop.OutboundGroup;
  onTestLatency: (tag: string | string[]) => void;
  onChooseOutbound: (
    sectionName: string,
    selector: string,
    tag: string,
  ) => void;
  onCopyOutbound: (
    section: Forkop.OutboundGroup,
    outbound: Forkop.Outbound,
  ) => void;
  onShowUrlTestInfo: (outbound: Forkop.Outbound) => void;
  onShowPriorityInfo: (outbound: Forkop.Outbound) => void;
  onUpdateSubscription: (section: Forkop.OutboundGroup) => void;
  onCheckJob?: (kind: Forkop.DashboardJobKind) => void;
  latencyFetching: boolean;
  latencyProgress?: Forkop.LatencyActionProgress;
  subscriptionUpdating: boolean;
  selectorSwitchingTag?: string;
  jobFeedback?: Partial<
    Record<Forkop.DashboardJobKind, Forkop.DashboardJobFeedback>
  >;
}

function renderFailedState() {
  return E(
    'div',
    {
      class: 'fkp_dashboard-page__outbound-section centered',
      style: 'height: 127px',
    },
    E('span', {}, [E('span', {}, _('Dashboard currently unavailable'))]),
  );
}

function renderLoadingState() {
  return E('div', {
    id: 'dashboard-sections-grid-skeleton',
    class: 'fkp_dashboard-page__outbound-section skeleton',
    style: 'height: 127px',
  });
}

function isValidHttpUrl(url?: string) {
  return Boolean(url && /^https?:\/\/\S+$/i.test(url));
}

function formatBytes(value?: number) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }

  return prettyBytes(value);
}

function formatDate(seconds?: number) {
  if (
    typeof seconds !== 'number' ||
    !Number.isFinite(seconds) ||
    seconds <= 0
  ) {
    return undefined;
  }

  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) {
    return undefined;
  }

  return date.toLocaleDateString(undefined, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
}

function renderMetadataAction(label: string, url?: string) {
  if (!isValidHttpUrl(url)) {
    return undefined;
  }

  return E(
    'a',
    {
      class: 'btn fkp_dashboard-page__subscription-meta__action',
      href: url,
      target: '_blank',
      rel: 'noopener noreferrer',
      title: label,
      'aria-label': label,
    },
    renderLinkIcon24(),
  );
}

function renderSubscriptionMetadata(
  metadata: Forkop.SubscriptionMetadata | undefined,
) {
  if (!metadata || Object.keys(metadata).length <= 1) {
    return undefined;
  }

  const title = metadata.title || metadata.fileName;
  const traffic = metadata.traffic;
  const used = formatBytes(traffic?.used) || '0 B';
  const total = traffic?.isUnlimited
    ? '∞'
    : formatBytes(traffic?.total) || '0 B';
  const expire = formatDate(metadata.expire);
  const refillDate = formatDate(metadata.refillDate);

  const rows = [
    traffic
      ? {
          label: _('Traffic'),
          value: `${used} / ${total}`,
        }
      : undefined,
    expire ? { label: _('Expires'), value: expire } : undefined,
    refillDate ? { label: _('Refill'), value: refillDate } : undefined,
  ].filter(Boolean) as { label: string; value: string }[];

  const actions = [
    renderMetadataAction(_('Profile'), metadata.webPageUrl),
    renderMetadataAction(_('Support'), metadata.supportUrl),
    renderMetadataAction(_('More details'), metadata.announceUrl),
  ].filter(Boolean) as HTMLElement[];

  return E('div', { class: 'fkp_dashboard-page__subscription-meta' }, [
    E('div', { class: 'fkp_dashboard-page__subscription-meta__main' }, [
      E(
        'div',
        { class: 'fkp_dashboard-page__subscription-meta__heading' },
        _('Subscription info:'),
      ),
      title
        ? E(
            'div',
            { class: 'fkp_dashboard-page__subscription-meta__title' },
            title,
          )
        : '',
      rows.length
        ? E(
            'div',
            { class: 'fkp_dashboard-page__subscription-meta__facts' },
            rows.map((row) =>
              E(
                'div',
                { class: 'fkp_dashboard-page__subscription-meta__fact' },
                [
                  E(
                    'span',
                    {
                      class: 'fkp_dashboard-page__subscription-meta__fact-key',
                    },
                    row.label,
                  ),
                  E(
                    'span',
                    {
                      class:
                        'fkp_dashboard-page__subscription-meta__fact-value',
                    },
                    row.value,
                  ),
                ],
              ),
            ),
          )
        : '',
      actions.length
        ? E(
            'div',
            { class: 'fkp_dashboard-page__subscription-meta__actions' },
            actions,
          )
        : '',
    ]),
    metadata.announce
      ? E(
          'blockquote',
          { class: 'fkp_dashboard-page__subscription-meta__announce' },
          metadata.announce,
        )
      : '',
  ]);
}

function renderSubscriptionUpdateAction(
  section: Forkop.OutboundGroup,
  subscriptionUpdating: boolean,
  onUpdateSubscription: (section: Forkop.OutboundGroup) => void,
) {
  if (!section.subscriptionSourceCount) {
    return undefined;
  }

  const button = E(
    'button',
    {
      type: 'button',
      class: 'btn fkp_dashboard-page__outbound-section__subscription-update',
      'aria-label': _('Update subscriptions'),
      'aria-busy': String(subscriptionUpdating),
      disabled: subscriptionUpdating ? true : undefined,
      click: (event: MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
        onUpdateSubscription(section);
      },
    },
    [renderJobSpinner(subscriptionUpdating), _('Update subscriptions')],
  );
  button.setAttribute('data-dashboard-subscription', '');
  return button;
}

function renderJobSpinner(busy: boolean) {
  const spinner = E(
    'span',
    {
      class: 'fkp-dashboard-job-spinner',
      hidden: !busy,
    },
    renderLoaderCircleIcon24(),
  );
  spinner.setAttribute('aria-hidden', 'true');
  return spinner;
}

export function getLatencyTestLabel(
  latencyProgress?: Forkop.LatencyActionProgress,
) {
  const total = Math.trunc(Number(latencyProgress?.total ?? 0));
  if (!Number.isFinite(total) || total <= 0) {
    return _('Test latency');
  }

  const completedValue = Number(latencyProgress?.completed ?? 0);
  const completed = Number.isFinite(completedValue)
    ? Math.trunc(completedValue)
    : 0;

  return `${_('Test latency')}: ${Math.min(
    Math.max(0, completed),
    total,
  )}/${total}`;
}

function jobStatusText(feedback: Forkop.DashboardJobFeedback) {
  switch (feedback.state) {
    case 'starting':
      return _('Starting…');
    case 'checking':
      return _('Checking status…');
    case 'interrupted':
      return feedback.jobId
        ? _('Status unavailable')
        : _('Start could not be confirmed');
    case 'expired':
      return _('Result is no longer available');
    case 'failed':
      return _('Failed');
    case 'done': {
      const failed = feedback.latencyProgress?.failed;
      return failed
        ? `${_('Completed with failures')} · ${failed}`
        : _('Completed');
    }
    case 'running':
      switch (feedback.subscriptionPhase) {
        case 'queued':
          return _('Queued');
        case 'waiting_for_lock':
          return _('Waiting for another operation…');
        case 'fetching':
          return _('Downloading sources…');
        case 'building':
          return _('Preparing configuration…');
        case 'activating':
          return _('Activating connections…');
        default:
          return _('In progress…');
      }
  }
}

function renderJobStatus(
  kind: Forkop.DashboardJobKind,
  onCheckJob: IRenderSectionsProps['onCheckJob'],
) {
  const node = E('p', { hidden: true }, [
    E('strong', {}, kind === 'latency' ? _('Latency') : _('Subscriptions')),
    ' · ',
    E('span', { role: 'status' }),
    ' ',
    E(
      'button',
      {
        type: 'button',
        class: 'btn',
        hidden: true,
        click: () => onCheckJob?.(kind),
      },
      _('Check status'),
    ),
  ]);
  node.setAttribute('data-dashboard-job', kind);
  return node;
}

export function updateDashboardJobStatus(
  section: HTMLElement,
  jobs: IRenderSectionsProps['jobFeedback'],
  latencyFetching: boolean,
  subscriptionUpdating: boolean,
  latencyProgress?: Forkop.LatencyActionProgress,
) {
  for (const kind of ['latency', 'subscription'] as const) {
    const node = section.querySelector<HTMLElement>(
      `[data-dashboard-job="${kind}"]`,
    );
    const status = node?.querySelector<HTMLElement>('[role="status"]');
    const check = node?.querySelector<HTMLButtonElement>('button');
    if (!node || !status || !check) continue;
    const feedback = jobs?.[kind];
    const message = feedback ? jobStatusText(feedback) : '';
    const recheck =
      feedback?.state === 'interrupted' && Boolean(feedback.jobId);
    const primary = section.querySelector<HTMLButtonElement>(
      kind === 'latency'
        ? '[data-latency-section]'
        : '[data-dashboard-subscription]',
    );
    const busy = kind === 'latency' ? latencyFetching : subscriptionUpdating;
    if (primary) {
      primary.disabled = recheck || busy;
      primary.setAttribute('aria-busy', String(busy));
      primary
        .querySelector('.fkp-dashboard-job-spinner')
        ?.toggleAttribute('hidden', !busy);
      if (kind === 'latency') {
        const label = primary.querySelector(
          '.dashboard-sections-grid-item-test-latency__label',
        );
        const value = getLatencyTestLabel(busy ? latencyProgress : undefined);
        if (label && label.textContent !== value) label.textContent = value;
      } else {
        const menu = primary.closest('details');
        if (menu && busy) menu.dataset.busy = 'true';
        else if (menu) delete menu.dataset.busy;
      }
    }
    node.hidden = !feedback;
    if (status.textContent !== message) status.textContent = message;
    check.hidden = !recheck;
  }
}

function renderDefaultState({
  section,
  onChooseOutbound,
  onCopyOutbound,
  onShowUrlTestInfo,
  onShowPriorityInfo,
  onTestLatency,
  onUpdateSubscription,
  onCheckJob,
  latencyFetching,
  latencyProgress,
  subscriptionUpdating,
  selectorSwitchingTag,
  jobFeedback,
}: IRenderSectionsProps) {
  function testLatency() {
    if (section.withTagSelect) {
      return onTestLatency(
        section.latencyTestCodes?.length
          ? section.latencyTestCodes
          : section.latencyTestCode || section.code,
      );
    }

    if (section.outbounds.length) {
      return onTestLatency(section.outbounds[0].code);
    }
  }

  function renderOutbound(outbound: Forkop.Outbound) {
    function getLatencyClass() {
      if (!outbound.latency) {
        return 'fkp_dashboard-page__outbound-grid__item__latency--empty';
      }

      if (outbound.latency < 800) {
        return 'fkp_dashboard-page__outbound-grid__item__latency--green';
      }

      if (outbound.latency < 1500) {
        return 'fkp_dashboard-page__outbound-grid__item__latency--yellow';
      }

      return 'fkp_dashboard-page__outbound-grid__item__latency--red';
    }

    const canCopyLink =
      Boolean(outbound.canCopyLink) || isCopyableProxyLink(outbound.link);
    const selectorSwitching = Boolean(selectorSwitchingTag);
    const outboundSwitching = selectorSwitchingTag === outbound.code;
    const canChooseOutbound =
      section.withTagSelect &&
      outbound.runtimeAvailable !== false &&
      !selectorSwitching &&
      !outbound.selected;
    const selectionButton = E(
      'button',
      {
        type: 'button',
        class: 'btn fkp_dashboard-page__outbound-grid__item__select',
        'aria-label': `${_('Выбрать сервер')}: ${outbound.displayName}`,
        'aria-busy': String(outboundSwitching),
        disabled: !canChooseOutbound ? true : undefined,
        click: (event: MouseEvent) => {
          event.preventDefault();
          event.stopPropagation();
          if (canChooseOutbound)
            onChooseOutbound(section.sectionName, section.code, outbound.code);
        },
      },
      outboundSwitching
        ? _('Переключаем…')
        : outbound.selected
          ? _('Выбран')
          : outbound.runtimeAvailable === false
            ? _('Недоступен')
            : _('Выбрать'),
    );
    selectionButton.setAttribute('data-outbound-select', outbound.code);
    selectionButton.setAttribute('aria-pressed', String(outbound.selected));
    const className = [
      'fkp_dashboard-page__outbound-grid__item',
      outbound.selected
        ? 'fkp_dashboard-page__outbound-grid__item--active'
        : '',
      canChooseOutbound
        ? 'fkp_dashboard-page__outbound-grid__item--selectable'
        : '',
      section.withTagSelect && !canChooseOutbound
        ? 'fkp_dashboard-page__outbound-grid__item--disabled'
        : '',
      outboundSwitching
        ? 'fkp_dashboard-page__outbound-grid__item--switching'
        : '',
    ]
      .filter(Boolean)
      .join(' ');
    const node = E(
      'div',
      {
        class: className,
        'aria-busy': outboundSwitching ? 'true' : undefined,
        click: () =>
          canChooseOutbound &&
          onChooseOutbound(section.sectionName, section.code, outbound.code),
      },
      [
        ...(outboundSwitching
          ? [
              svgEl(
                'svg',
                { class: 'fkp_dashboard-page__outbound-grid__item__snake' },
                [
                  svgEl('rect', {
                    width: '100%',
                    height: '100%',
                    fill: 'none',
                    rx: 4,
                    ry: 4,
                    pathLength: 100,
                  }),
                ],
              ),
            ]
          : []),
        E('div', { class: 'fkp_dashboard-page__outbound-grid__item__header' }, [
          E('b', {}, renderFlagEmojis(outbound.displayName)),
          ...(canCopyLink
            ? [
                E(
                  'button',
                  {
                    type: 'button',
                    class:
                      'btn fkp_dashboard-page__outbound-grid__item__copy-button',
                    title: _('Copy proxy link'),
                    'aria-label': _('Copy proxy link'),
                    click: (event: MouseEvent) => {
                      event.stopPropagation();
                      onCopyOutbound(section, outbound);
                    },
                  },
                  renderCopyIcon24(),
                ),
              ]
            : []),
          ...(outbound.urlTestInfo
            ? [
                E(
                  'button',
                  {
                    type: 'button',
                    class:
                      'btn fkp_dashboard-page__outbound-grid__item__copy-button',
                    title: _('URLTest details'),
                    'aria-label': _('URLTest details'),
                    click: (event: MouseEvent) => {
                      event.stopPropagation();
                      onShowUrlTestInfo(outbound);
                    },
                  },
                  renderInfoIcon24(),
                ),
              ]
            : []),
          ...(outbound.priorityInfo
            ? [
                E(
                  'button',
                  {
                    type: 'button',
                    class:
                      'btn fkp_dashboard-page__outbound-grid__item__copy-button',
                    title: _('Priority details'),
                    'aria-label': _('Priority details'),
                    click: (event: MouseEvent) => {
                      event.stopPropagation();
                      onShowPriorityInfo(outbound);
                    },
                  },
                  renderInfoIcon24(),
                ),
              ]
            : []),
        ]),
        E('div', { class: 'fkp_dashboard-page__outbound-grid__item__footer' }, [
          E(
            'div',
            { class: 'fkp_dashboard-page__outbound-grid__item__type' },
            [outbound.type].filter(Boolean),
          ),
          E(
            'div',
            {
              class: getLatencyClass(),
              title: outbound.latencyTestedAt
                ? new Date(outbound.latencyTestedAt).toLocaleString()
                : _('Not measured'),
            },
            [
              E('span', {}, outbound.latency ? `${outbound.latency}ms` : 'N/A'),
              ...(outbound.latencyTestedAt
                ? [
                    E(
                      'time',
                      {
                        dateTime: outbound.latencyTestedAt,
                        style:
                          'display:block;font-size:11px;font-weight:normal',
                      },
                      new Date(outbound.latencyTestedAt).toLocaleString(),
                    ),
                  ]
                : []),
            ],
          ),
        ]),
        ...(section.withTagSelect ? [selectionButton] : []),
      ],
    );
    node.setAttribute('data-outbound-row', outbound.code);
    return node;
  }

  const metadataNodes = (section.subscriptionMetadata || [])
    .map((metadata) => renderSubscriptionMetadata(metadata))
    .filter(Boolean) as HTMLElement[];
  const subscriptionUpdateAction = renderSubscriptionUpdateAction(
    section,
    subscriptionUpdating,
    onUpdateSubscription,
  );

  const rows = [...section.outbounds]
    .sort((a, b) => Number(b.selected) - Number(a.selected))
    .map((outbound) => ({ outbound, node: renderOutbound(outbound) }));
  const count = E('span', { role: 'status' });
  count.setAttribute('aria-live', 'polite');
  const pinned = E('span', {}, 'Выбранный узел закреплён');
  const search = E('input', {
    type: 'search',
    'aria-label': `Поиск узлов: ${section.displayName}`,
    placeholder: 'Имя, страна или тип',
  }) as HTMLInputElement;
  search.setAttribute('data-node-search', section.sectionName);
  search.value = localSearch.get(section.sectionName) || '';
  const updateSearch = () => {
    const query = search.value.trim().toLocaleLowerCase();
    let found = 0;
    let selectedOutsideSearch = false;
    for (const { outbound, node } of rows) {
      const matches = [outbound.displayName, outbound.country, outbound.type]
        .filter(Boolean)
        .join(' ')
        .toLocaleLowerCase()
        .includes(query);
      if (matches) found++;
      node.hidden = !matches && !outbound.selected;
      if (!matches && outbound.selected) selectedOutsideSearch = true;
    }
    count.textContent = `Найдено ${found} из ${rows.length}`;
    pinned.hidden = !selectedOutsideSearch;
    localSearch.set(section.sectionName, search.value);
  };
  search.addEventListener('input', updateSearch);
  updateSearch();
  const searchControls = E('div', { class: 'fkp-node-search' }, [
    search,
    count,
    pinned,
    E(
      'small',
      {},
      'Поиск меняет только список на экране. Состав URLTest сохраняется.',
    ),
  ]) as HTMLElement;
  searchControls.hidden = rows.length <= 1;

  const result = E(
    'div',
    {
      class: 'fkp_dashboard-page__outbound-section',
      'data-connection-section': section.sectionName,
    },
    [
      // Title with test latency
      E(
        'div',
        { class: 'fkp_dashboard-page__outbound-section__title-section' },
        [
          E(
            'h2',
            {
              class:
                'fkp_dashboard-page__outbound-section__title-section__title',
              tabIndex: -1,
            },
            section.displayName,
          ),
          E('div', { class: 'fkp-dashboard-jobs' }, [
            renderJobStatus('latency', onCheckJob),
            renderJobStatus('subscription', onCheckJob),
          ]),
          E(
            'div',
            {
              class: 'fkp_dashboard-page__outbound-grid fkp-dashboard-current',
              hidden: !rows.some(({ outbound }) => outbound.selected),
            },
            rows
              .filter(({ outbound }) => outbound.selected)
              .map(({ node }) => node),
          ),
          E(
            'div',
            {
              class:
                'fkp_dashboard-page__outbound-section__title-section__actions',
            },
            [
              E(
                'button',
                {
                  type: 'button',
                  class:
                    'btn dashboard-sections-grid-item-test-latency fkp-next-primary-action',
                  'data-latency-section': section.sectionName,
                  'aria-busy': String(latencyFetching),
                  disabled: latencyFetching ? true : undefined,
                  click: (event: MouseEvent) => {
                    event.preventDefault();
                    event.stopPropagation();
                    testLatency();
                  },
                },
                [
                  renderJobSpinner(latencyFetching),
                  E(
                    'span',
                    {
                      class: 'dashboard-sections-grid-item-test-latency__label',
                    },
                    getLatencyTestLabel(
                      latencyFetching ? latencyProgress : undefined,
                    ),
                  ),
                ],
              ),
              createActionMenu(
                'Ещё',
                [
                  ...(subscriptionUpdateAction
                    ? [subscriptionUpdateAction]
                    : []),
                  E(
                    'button',
                    {
                      type: 'button',
                      click: (event: MouseEvent) => {
                        const root = event.currentTarget as HTMLElement;
                        navigateToRule(root, {
                          kind: 'create',
                          option: 'subscription_url',
                        });
                      },
                    },
                    'Добавить подключение',
                  ),
                  E(
                    'button',
                    {
                      type: 'button',
                      click: (event: MouseEvent) => {
                        const root = event.currentTarget as HTMLElement;
                        navigateToRule(root, {
                          kind: 'edit',
                          section: section.sectionName,
                          option: 'subscription_url',
                        });
                      },
                    },
                    'Изменить источники',
                  ),
                  E(
                    'button',
                    {
                      type: 'button',
                      click: (event: MouseEvent) => {
                        const root = event.currentTarget as HTMLElement;
                        navigateToRule(root, {
                          kind: 'site',
                          section: section.sectionName,
                        });
                      },
                    },
                    'Добавить сайт',
                  ),
                ],
                {
                  ariaLabel: `Действия: ${section.displayName}`,
                  busy: Boolean(subscriptionUpdating),
                },
              ),
            ],
          ),
        ],
      ),
      searchControls,
      ...(section.subscriptionSourceCount
        ? [
            renderSourceEvidence(
              section.sectionName,
              section.subscriptionSourceCount,
            ),
          ]
        : []),
      E('div', { class: 'fkp_dashboard-page__outbound-grid' }, [
        ...metadataNodes,
        ...rows
          .filter(({ outbound }) => !outbound.selected)
          .map(({ node }) => node),
      ]),
    ],
  );
  updateDashboardJobStatus(
    result,
    jobFeedback,
    latencyFetching,
    subscriptionUpdating,
    latencyProgress,
  );
  return result;
}

export function renderSections(props: IRenderSectionsProps) {
  if (props.failed) {
    return renderFailedState();
  }

  if (props.loading) {
    return renderLoadingState();
  }

  return renderDefaultState(props);
}
