import { check } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import { streamRun } from './ag-ui-client.js';

const open = new Counter('sse_opened');
const close = new Counter('sse_closed');
const runs = new Counter('agui_runs_completed');
const drops = new Rate('agui_drop_rate');
const failed = new Rate('agui_failure_rate');
const restore = new Rate('agui_restore_mismatch');
const ttft = new Trend('agui_ttft', true);
const progress = new Trend('agui_first_worker_progress', true);
const snapshot = new Trend('agui_snapshot_latency', true);
const total = new Trend('agui_completed_latency', true);
const thresholds = Object.fromEntries(['run', 'restore'].flatMap(kind => [
  ...[ttft, snapshot, total].map(metric => [`${metric.name}{kind:${kind}}`, ['p(99)>=0']]),
  ...[drops, failed].map(metric => [`${metric.name}{kind:${kind}}`, ['rate<0.01']]),
  [`${runs.name}{kind:${kind}}`, ['count>0']],
]));

export const options = {
  scenarios: { subscriptions: { executor: 'constant-vus', vus: Number(__ENV.VUS || 10), duration: __ENV.DURATION || '20s', gracefulStop: '62s' } },
  summaryTrendStats: ['count', 'p(50)', 'p(95)', 'p(99)', 'max'],
  systemTags: ['name', 'status', 'method', 'scenario'],
  thresholds: { ...thresholds, agui_restore_mismatch: ['rate==0'] },
};

function run(threadId, isRestore) {
  const tags = { kind: isRestore ? 'restore' : 'run' };
  const result = streamRun({
    threadId, runId: `${threadId}-${tags.kind}`, restore: isRestore,
    onOpen: () => open.add(1, tags), onClose: () => close.add(1, tags),
  });
  const ok = result.ok && result.snapshot.workflowStatus === 'BLOCKED' && (isRestore || result.firstProgress !== undefined);
  if (__ENV.DIAGNOSTIC) {
    console.log(JSON.stringify({ kind: tags.kind, ok, status: result.snapshot?.workflowStatus, eventSeq: result.snapshot?.eventSeq }));
  }
  if (result.firstEvent !== undefined) ttft.add(result.firstEvent, tags);
  if (result.firstProgress !== undefined) progress.add(result.firstProgress);
  if (ok) {
    runs.add(1, tags);
    snapshot.add(result.snapshotAt, tags);
    total.add(result.elapsed, tags);
  }
  drops.add(result.dropped, tags);
  failed.add(!ok, tags);
  check(ok, { [`${tags.kind} reaches the expected snapshot`]: value => value });
  return ok ? result.snapshot : null;
}

export default function () {
  const threadId = `p8-${__ENV.RUN_ID || 'smoke'}-${__VU}-${__ITER}`;
  const saved = run(threadId, false);
  if (!saved || __ITER % 4 !== 0) return;
  const restored = run(threadId, true);
  restore.add(restored?.eventSeq !== saved.eventSeq || restored?.workflowStatus !== saved.workflowStatus);
}
