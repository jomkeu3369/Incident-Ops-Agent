import sse from 'k6/x/sse';

const base = __ENV.PHASE8_AGUI_URL;
const incidentCode = 'P8-SSE-001';
const prompt = '이전 버전의 502 비율이 1% 미만이면 롤백을 제안하고 14:28~14:50 사이에서 5분 작업 창을 찾아줘.';

export function streamRun({ threadId, runId, restore = false, traceparent, onOpen, onClose }) {
  const start = Date.now();
  let firstEvent;
  let firstProgress;
  let snapshotAt;
  let snapshot;
  let finished = false;
  let error = false;
  let opened = false;
  const headers = { 'Content-Type': 'application/json' };
  if (traceparent) headers.traceparent = traceparent;
  const body = JSON.stringify({
    threadId, runId, state: {}, tools: [], context: [],
    messages: restore ? [] : [{ id: `u-${runId}`, role: 'user', content: prompt }],
    forwardedProps: { incidentCode, incidentStartedAt: '2026-11-18T14:04:00+09:00', restore },
  });

  const response = sse.open(`${base}/api/ag-ui`, { method: 'POST', headers, body, timeout: restore ? '15s' : '45s' }, client => {
    client.on('open', () => {
      opened = true;
      if (onOpen) onOpen();
    });
    client.on('error', () => { client.close(); });
    client.on('event', message => {
      if (!message.data) return;
      const event = JSON.parse(message.data);
      const elapsed = Date.now() - start;
      if (firstEvent === undefined) firstEvent = elapsed;
      if (event.type === 'CUSTOM' && event.name === 'a2a_progress' && firstProgress === undefined) firstProgress = elapsed;
      if (event.type === 'STATE_SNAPSHOT') {
        snapshotAt = elapsed;
        snapshot = event.snapshot;
      }
      if (event.type === 'RUN_ERROR') error = true;
      if (event.type === 'RUN_FINISHED') {
        finished = event.runId === runId && event.threadId === threadId;
        client.close();
      }
    });
  });
  if (opened && onClose) onClose();
  return {
    firstEvent, firstProgress, snapshotAt, snapshot,
    elapsed: Date.now() - start,
    ok: response?.status === 200 && finished && !error && snapshot?.incidentCode === incidentCode && snapshot.eventSeq > 0,
    dropped: !finished && !error,
  };
}
