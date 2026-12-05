import { check } from 'k6';
import http from 'k6/http';
import { Counter, Trend } from 'k6/metrics';

const base = `${__ENV.PHASE8_BASE_URL}/api/incidents`;
const headers = { 'X-Internal-Token': __ENV.PHASE8_WRITE_TOKEN, 'Content-Type': 'application/json' };
const fanout = Number(__ENV.FANOUT || 50);
const rounds = Number(__ENV.ROUNDS || 40);
const run = __ENV.RUN_ID;
const action = 'phase8 simulated action';
const latency = new Trend('write_latency', true);
const replies = new Counter('write_replies');
const serverErrors = new Counter('write_5xx');
const duplicates = new Counter('duplicate_rows');
const elapsed = new Counter('burst_elapsed_ms');

export const options = {
  scenarios: { race: { executor: 'shared-iterations', vus: 1, iterations: rounds, maxDuration: '4m' } },
  batch: fanout,
  batchPerHost: fanout,
  setupTimeout: '4m',
  summaryTrendStats: ['count', 'p(50)', 'p(95)', 'p(99)', 'max'],
  systemTags: ['name', 'status', 'method', 'scenario', 'expected_response'],
  thresholds: {
    checks: ['rate==1'],
    'write_5xx': ['count==0'],
    duplicate_rows: ['count==0'],
    'http_req_failed': ['rate==0'],
    'write_latency{op:approve}': ['p(99)>=0'],
    'write_latency{op:complete}': ['p(99)>=0'],
    'write_replies{status:200}': ['count>0'],
    'write_replies{status:409}': ['count>0'],
  },
};

export function setup() {
  if (!/^[a-z0-9-]{1,18}$/.test(run || '') || fanout < 2 || rounds < 1) throw new Error('Set a unique RUN_ID and use FANOUT >= 2, ROUNDS >= 1');
  for (let index = 0; index < rounds; index++) {
    const code = `P8-${run}-${index}`;
    const planId = `PLAN-${code}`;
    const url = `${base}/${code}`;
    const fixtures = [
      [base, { incidentCode: code, title: 'Phase 8 contention', serviceName: 'phase8-test', severity: 'SEV2' }],
      [`${url}/plans`, { planId, createdBy: 'k6', verificationCriteria: 'simulated recovery verified', steps: [{ stepNo: 1, description: 'simulate recovery', actionCommand: action, evidenceChunkIds: [] }] }],
      [`${url}/approvals`, { approvalId: `APR-${code}`, planId, stepNo: 1, proposedBy: 'k6' }],
    ];
    for (const [path, data] of fixtures) {
      const response = http.post(path, JSON.stringify(data), { headers, tags: { name: 'fixture' }, timeout: '8s' });
      if (response.status !== 201) throw new Error(`Fixture ${code} failed (${response.status}): ${response.body}`);
    }
  }
}

function race(method, url, op, bodies) {
  const params = { headers, tags: { name: op }, timeout: '8s', responseCallback: http.expectedStatuses(200, 409) };
  const requests = bodies.map(body => [method, url, JSON.stringify(body), params]);
  const start = Date.now();
  const responses = http.batch(requests);
  elapsed.add(Date.now() - start, { op });
  for (const response of responses) {
    latency.add(response.timings.duration, { op, status: String(response.status) });
    replies.add(1, { status: String(response.status) });
    serverErrors.add(response.status >= 500 && response.status < 600 ? 1 : 0);
  }
  return responses;
}

export default function () {
  const code = `P8-${run}-${__ITER}`;
  const approvalId = `APR-${code}`;
  const url = `${base}/${code}`;
  const approvals = race('PATCH', `${url}/approvals/${approvalId}`, 'approve',
    Array.from({ length: fanout }, () => ({ decision: 'APPROVED', approvedBy: 'k6' })));
  check(approvals, {
    'one approval wins and all other approvals conflict': results =>
      results.filter(r => r.status === 200).length === 1 && results.filter(r => r.status === 409).length === fanout - 1,
  });

  const good = Math.ceil(fanout / 2);
  const completions = race('POST', `${url}/complete`, 'complete', Array.from({ length: fanout }, (_, i) => ({
    approvalId, actionCommand: i % 2 === 0 ? action : `${action} mismatch`, executedBy: 'k6',
    executionStatus: 'SUCCESS', verificationSummary: 'verified', rootCause: 'synthetic',
    timelineMarkdown: 'recovered', preventionItems: 'synthetic',
  })));
  check(completions, {
    'matching completions succeed and mismatches conflict': results =>
      results.every((r, i) => r.status === (i % 2 === 0 ? 200 : 409)),
    'one completion writes and matching replays are idempotent': results =>
      results.filter(r => r.status === 200 && r.json('idempotentReplay') === false).length === 1 &&
      results.filter(r => r.status === 200 && r.json('idempotentReplay') === true).length === good - 1,
  });

  const detail = http.get(url, { headers, tags: { name: 'verify_fixture' }, timeout: '8s' });
  const saved = detail.status === 200 && detail.json();
  duplicates.add(Math.max(0, (saved?.executions?.length || 0) - 1));
  check(saved, {
    'ledger has one approved decision, one execution and one postmortem': value =>
      value?.incident?.status === 'RESOLVED' && value.approvals.length === 1 &&
      value.approvals[0].decision === 'APPROVED' && value.executions.length === 1 &&
      value.executions[0].approvalId === approvalId && value.postMortem?.approvalId === approvalId,
  });
}
