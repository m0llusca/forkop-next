import { executeShellCommand } from '../../../../helpers/executeShellCommand';
import { navigateToRule } from '../../../next/workflows';

export interface SourceEvidence {
  id: string;
  index: number;
  usedBy: string[];
  evidence: {
    status: 'unknown' | 'success' | 'failed';
    lastAttempt: number | null;
    lastSuccess: number | null;
    error: string | null;
    import: Record<
      'added' | 'accepted' | 'skipped' | 'duplicates' | 'unsupported',
      number | null
    >;
  };
}

async function loadSourceEvidence(
  section: string,
): Promise<SourceEvidence[] | undefined> {
  try {
    const result = await executeShellCommand({
      command: '/usr/bin/forkop',
      args: ['source_evidence', section],
      timeout: 10000,
      operationName: 'История источников',
    });
    const value = JSON.parse(result.stdout);
    return (result.code ?? 0) === 0 &&
      value.success &&
      value.data?.section === section &&
      Array.isArray(value.data.sources)
      ? value.data.sources
      : undefined;
  } catch {
    return undefined;
  }
}

interface SourceHistory {
  sources?: SourceEvidence[];
  pending?: Promise<void>;
  failed?: boolean;
  revision: number;
  readRevision?: number;
  followUp?: boolean;
}

const historyBySection = new Map<string, SourceHistory>();
const restoredDisclosures = new WeakSet<HTMLDetailsElement>();
const refreshEvent = 'forkop:refresh-source-evidence';

export function invalidateSourceEvidence(section?: string) {
  for (const [name, cached] of historyBySection) {
    if (!section || name === section) cached.revision++;
  }
  for (const disclosure of document.querySelectorAll<HTMLDetailsElement>(
    '.fkp-source-evidence[open]',
  )) {
    if (!section || disclosure.dataset.sourceEvidence === section)
      disclosure.dispatchEvent(new Event(refreshEvent));
  }
}

export function restoreSourceEvidenceDisclosure(
  disclosure: HTMLDetailsElement,
) {
  restoredDisclosures.add(disclosure);
  disclosure.open = true;
}

async function readSourceHistory(section: string, cached: SourceHistory) {
  do {
    cached.followUp = false;
    const revision = cached.revision;
    cached.readRevision = revision;
    const sources = await loadSourceEvidence(section);
    if (cached.revision === revision) {
      if (sources) cached.sources = sources;
      cached.failed = !sources;
    }
  } while (cached.followUp);
}

function renderEvidenceRows(
  section: string,
  count: number,
  sources: SourceEvidence[],
) {
  const output = document.createDocumentFragment();
  const indexed = new Map(sources.map((source) => [source.index, source]));
  const line = (text: string) => {
    const p = document.createElement('p');
    p.textContent = text;
    output.append(p);
  };
  const date = (value?: number | null) =>
    typeof value === 'number' && value > 0
      ? new Date(value * 1000).toLocaleString()
      : 'неизвестно';
  const number = (value?: number | null) =>
    typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : 'неизвестно';
  for (let index = 1; index <= count; index++) {
    const source = indexed.get(index);
    const evidence = source?.evidence;
    line(
      `Источник ${index} · Используется: ${source?.usedBy.join(', ') || section}`,
    );
    line(
      `Последняя удача: ${date(evidence?.lastSuccess)} · Последняя попытка: ${date(evidence?.lastAttempt)}`,
    );
    if (evidence?.status === 'failed') {
      line(
        'Ошибка: загрузка или импорт не завершены. Повторите обновление или проверьте источник.',
      );
      if (evidence.lastSuccess) line('Последний рабочий набор сохранён.');
    } else if (!evidence || evidence.status === 'unknown')
      line('Причина ошибки: неизвестно — история ещё не записана.');
    else line('Последнее обновление источника завершено.');
    line(
      `Добавлено: ${number(evidence?.import.added)} · Принято: ${number(evidence?.import.accepted)} · Пропущено: ${number(evidence?.import.skipped)}`,
    );
    line(
      `Дубликаты: ${number(evidence?.import.duplicates)} · Не поддержано: ${number(evidence?.import.unsupported)}`,
    );
  }
  line(
    'Импорт не проверяет соединение. Пропущенные записи могут включать некорректные и неподдерживаемые форматы; отдельная разбивка неизвестна.',
  );
  return output;
}

export function renderSourceEvidence(section: string, count: number) {
  const root = document.createElement('details');
  root.className = 'fkp-source-evidence';
  root.dataset.sourceEvidence = section;
  const title = document.createElement('summary');
  title.textContent = `Источники и результат импорта (${count})`;
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  const content = document.createElement('div');
  const refresh = document.createElement('button');
  refresh.type = 'button';
  refresh.textContent = _('Refresh source history');
  const assign = document.createElement('button');
  assign.type = 'button';
  assign.textContent = 'Назначить трафик';
  assign.addEventListener('click', () =>
    navigateToRule(assign, { kind: 'edit', section, option: 'domain' }),
  );
  root.append(title, status, content, refresh, assign);

  let renderedSources: SourceEvidence[] | undefined;
  function paint() {
    if (!root.open) return;
    const cached = historyBySection.get(section);
    const text = cached?.pending
      ? _('Loading source history…')
      : cached?.failed
        ? _('Source history unavailable.')
        : '';
    const message = [
      text,
      text && cached?.sources ? _('Showing previous source history.') : '',
    ]
      .filter(Boolean)
      .join(' ');
    if (status.textContent !== message) status.textContent = message;
    status.hidden = !status.textContent;
    refresh.disabled = Boolean(cached?.pending);
    if (cached?.sources && cached.sources !== renderedSources) {
      renderedSources = cached.sources;
      content.replaceChildren(
        renderEvidenceRows(section, count, renderedSources),
      );
    }
  }

  async function refreshHistory(force = false) {
    if (!root.open) return;
    let cached = historyBySection.get(section);
    if (!cached) {
      cached = { revision: 0 };
      historyBySection.set(section, cached);
    }
    const needsUpdate = cached.readRevision !== cached.revision;
    if (cached.pending && needsUpdate) cached.followUp = true;
    if (
      !cached.pending &&
      (force || !cached.sources || cached.failed || needsUpdate)
    ) {
      const entry = cached;
      cached.pending = readSourceHistory(section, entry).finally(() => {
        entry.pending = undefined;
      });
    }
    paint();
    await cached.pending;
    paint();
  }

  let wasOpen = false;
  root.addEventListener('toggle', () => {
    if (root.open === wasOpen) return;
    wasOpen = root.open;
    if (root.open) void refreshHistory(!restoredDisclosures.delete(root));
  });
  root.addEventListener(refreshEvent, () => void refreshHistory(true));
  refresh.addEventListener('click', () => void refreshHistory(true));
  return root;
}
