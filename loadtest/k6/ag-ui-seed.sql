-- The demo incident has an existing approval. Copy its evidence to an unapproved benchmark incident.
INSERT IGNORE INTO incidents (incident_code, title, service_name, severity, status, summary, created_at, updated_at)
SELECT 'P8-SSE-001', title, service_name, severity, 'OPEN', summary, created_at, updated_at
FROM incidents WHERE incident_code = 'INC-2026-001';

INSERT IGNORE INTO corpus_chunks (chunk_id, corpus_type, incident_code, service_name, title, keywords, content, sequence_order)
SELECT CONCAT('P8-', chunk_id), corpus_type, 'P8-SSE-001', service_name, title, keywords, content, sequence_order
FROM corpus_chunks WHERE incident_code = 'INC-2026-001' AND corpus_type = 'LOG';
