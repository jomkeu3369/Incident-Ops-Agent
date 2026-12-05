import { check } from 'k6';
import crypto from 'k6/crypto';
import { Trend } from 'k6/metrics';
import { streamRun } from './ag-ui-client.js';

const total = new Trend('trace_client_ms', true);
const ttft = new Trend('trace_ttft_ms', true);

export const options = {
  scenarios: { breakdown: { executor: 'per-vu-iterations', vus: Number(__ENV.VUS || 1), iterations: Number(__ENV.ITERATIONS || 30), maxDuration: '4m' } },
  summaryTrendStats: ['count', 'p(50)', 'p(95)', 'p(99)', 'max'],
  systemTags: ['name', 'status', 'method', 'scenario'],
  thresholds: { checks: ['rate==1'] },
};

function hex(bytes) {
  return Array.from(new Uint8Array(crypto.randomBytes(bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
}

export default function () {
  const trace = hex(16);
  const threadId = `p8-trace-${trace}`;
  const result = streamRun({ threadId, runId: threadId, traceparent: `00-${trace}-${hex(8)}-01` });
  if (check(result, { 'blocked snapshot and A2A progress precede RUN_FINISHED': r =>
    r.ok && r.snapshot.workflowStatus === 'BLOCKED' && r.firstProgress !== undefined })) {
    total.add(result.elapsed, { trace });
    ttft.add(result.firstEvent, { trace });
  }
}
