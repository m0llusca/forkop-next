import type { Forkop } from '../../types';

export type DashboardJobState =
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

export function dashboardJobOrder(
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

export function rememberDashboardJob(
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

type DashboardFeedback = Record<
  string,
  Partial<Record<Forkop.DashboardJobKind, Forkop.DashboardJobFeedback>>
>;

function isRelevantReportedJob(
  kind: Forkop.DashboardJobKind,
  section: string,
  order: DashboardJobOrder,
  state: DashboardJobState,
  feedback?: Forkop.DashboardJobFeedback,
) {
  if (feedback?.state === 'starting') return false;
  if (feedback?.jobId === order.jobId) {
    return (
      state.running === false ||
      feedback.state === 'running' ||
      feedback.state === 'checking'
    );
  }
  const last = lastDashboardJob[kind].get(section);
  if (
    last?.local &&
    (feedback?.state === 'checking' ||
      feedback?.state === 'running' ||
      feedback?.state === 'interrupted')
  )
    return false;

  const previous =
    last?.order ??
    (feedback?.jobId ? dashboardJobOrder(feedback.jobId) : undefined);
  return !previous || compareDashboardJobs(order, previous) > 0;
}

export function selectDashboardJobs<T extends DashboardJobState>(
  kind: Forkop.DashboardJobKind,
  states: readonly T[],
  feedback: DashboardFeedback,
) {
  const latest = new Map<string, { order: DashboardJobOrder; state: T }>();
  for (const state of states) {
    if (!state.job_id || !state.section || typeof state.running !== 'boolean')
      continue;

    const order = dashboardJobOrder(state.job_id, state);
    if (
      !isRelevantReportedJob(
        kind,
        state.section,
        order,
        state,
        feedback[state.section]?.[kind],
      )
    )
      continue;

    const selected = latest.get(state.section);
    if (!selected || compareDashboardJobs(order, selected.order) > 0)
      latest.set(state.section, { order, state });
  }
  return latest;
}
