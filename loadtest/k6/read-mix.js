import { check } from 'k6';
import http from 'k6/http';
import { Counter, Trend } from 'k6/metrics';
import sse from 'k6/x/sse';

const base = __ENV.PHASE8_BASE_URL;
const headers = { 'X-Internal-Token': __ENV.PHASE8_READ_TOKEN, 'Content-Type': 'application/json' };
const endpoints = ['rest_list', 'rest_detail', 'mcp_search', 'mcp_pull'];
const latency = new Trend('read_latency', true);
const success = new Counter('reads_ok');

export const options = {
  scenarios: { read: { executor: 'constant-vus', vus: Number(__ENV.VUS || 10), duration: __ENV.DURATION || '20s', gracefulStop: '12s' } },
  discardResponseBodies: true,
  summaryTrendStats: ['count', 'p(50)', 'p(95)', 'p(99)', 'max'],
  systemTags: ['name', 'status', 'method', 'scenario', 'expected_response'],
  thresholds: {
    checks: ['rate>0.99'],
    'http_req_failed': ['rate<0.01'],
    ...Object.fromEntries(endpoints.map(op => [`read_latency{op:${op}}`, ['p(99)>=0']])),
  },
};

function record(op, elapsed, ok) {
  latency.add(elapsed, { op });
  if (check(ok, { [op]: value => value })) success.add(1, { op });
}

export function setup() {
  const list = http.get(`${base}/api/incidents`, { headers, responseType: 'text' });
  if (list.status !== 200) throw new Error(`Incident seed lookup failed (${list.status})`);
  const codes = list.json().map(row => row.incidentCode).filter(code => code.startsWith('INC-SYN-')).sort();
  if (codes.length !== 1000) throw new Error(`Expected 1000 synthetic incidents, got ${codes.length}`);
  return codes;
}

export default function (codes) {
  const incidentCode = codes[((__VU - 1) * 137 + __ITER * 17) % codes.length];
  if ((__VU + __ITER) % 8 === 0) {
    const list = http.get(`${base}/api/incidents`, { headers, tags: { name: 'rest_list' }, timeout: '4s' });
    record('rest_list', list.timings.duration, list.status === 200);
  }
  const detail = http.get(`${base}/api/incidents/${incidentCode}`, { headers, tags: { name: 'rest_detail' }, timeout: '4s' });
  record('rest_detail', detail.timings.duration, detail.status === 200);

  let endpoint;
  let searchStarted;
  let pullStarted;
  let chunkId;
  let pulled = false;
  sse.open(`${base}/sse`, { headers, timeout: '7s' }, client => {
    function post(message, name) {
      const response = http.post(endpoint, JSON.stringify({ jsonrpc: '2.0', ...message }), {
        headers, tags: { name }, timeout: '4s',
      });
      if (response.status < 200 || response.status >= 300) client.close();
    }
    function send(method, params, id) {
      post({ id, method, params }, method === 'tools/call' ? params.name : method);
    }

    client.on('event', event => {
      if (event.name === 'endpoint') {
        if (!event.data.startsWith('/mcp/message?')) return client.close();
        endpoint = `${base}${event.data}`;
        send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'phase8-k6', version: '1' } }, 1);
        return;
      }
      if (event.name !== 'message') return;
      const reply = JSON.parse(event.data);
      if (reply.method === 'ping') return post({ id: reply.id, result: {} }, 'ping_reply');
      if (reply.error || reply.result?.isError) return client.close();
      if (reply.id === 1 && reply.result?.protocolVersion) {
        send('notifications/initialized');
        searchStarted = Date.now();
        send('tools/call', { name: 'searchCorpusIndex', arguments: { incidentCode, corpusType: 'LOG' } }, 2);
      } else if (reply.id === 2) {
        const chunks = JSON.parse(reply.result.content[0].text);
        chunkId = chunks[0]?.chunkId;
        if (!chunkId) return client.close();
        record('mcp_search', Date.now() - searchStarted, true);
        pullStarted = Date.now();
        send('tools/call', { name: 'pullCorpusChunk', arguments: { incidentCode, chunkId } }, 3);
      } else if (reply.id === 3) {
        const chunk = JSON.parse(reply.result.content[0].text);
        pulled = chunk.chunkId === chunkId && Boolean(chunk.content);
        if (pulled) record('mcp_pull', Date.now() - pullStarted, true);
        client.close();
      }
    });
    client.on('error', () => client.close());
  });
  check(pulled, { 'MCP search and pull returned valid SSE results': value => value });
}
