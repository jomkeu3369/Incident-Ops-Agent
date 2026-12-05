# Phase 8 REST·MCP 부하 및 승인 경합 실측

200 VU의 혼합 읽기에서 처리량은 **272.10 → 589.25건/초**, p99는 **4,000.64 → 2,543.33ms**였습니다. 50개 병렬 요청을 사용한 첫 승인·완료 경합 측정에서 처리량은 **788.80 → 835.95요청/초**, p99는 **90.79 → 75.68ms**였습니다. 경합에서 `5xx` 응답과 중복 실행·포스트모템은 모두 0건이었습니다.

AG-UI는 200개 SSE 스트림을 동시에 열었으며, Caddy 경유 조사 258건 중 112건에서 45초 안에 종료 이벤트를 받지 못했습니다. 25 VU의 요청별 트레이스에서는 JDBC 시간을 뺀 MCP 호출 구간이 AG-UI 서버 시간의 **88.12%**를 차지했습니다.

조사 단위 MCP 세션 재사용을 적용한 뒤, 새로 맞춰 잰 Caddy 200 VU 비교에서 완료 p99는 **44.23 → 39.80초**, 종료 이벤트 미수신율은 **35.74% → 6.50%**였습니다. Caddy 50 VU에서는 p99가 줄고 미수신율은 **0.00% → 5.11%**로 올랐습니다.

## 측정 환경과 부하 모델

2026년 12월 5일, Docker Desktop 29.10.1의 WSL2 환경에서 Spring 백엔드·MySQL·k6를 별도 Compose 프로젝트로 실행했습니다. 호스트 CPU는 Intel Core i5-13600KF이며, Docker VM에 논리 CPU 20개와 메모리 15.5 GiB가 할당되어 있었습니다. 컨테이너별 상한은 CPU 4개와 메모리 2 GiB, Java는 21.0.13.1, DB는 MySQL 8.0.46입니다. k6 2.0.0에 xk6-sse 0.2.0을 고정해 MCP SSE 응답을 수신했습니다. [격리 Compose 설정](../../loadtest/k6/compose.yaml) · [xk6-sse 릴리스](https://github.com/phymbert/xk6-sse/releases/tag/v0.2.0)

기준선은 `4f861d4`, 튜닝 후는 이 변경을 적용한 작업 트리입니다. 두 이미지에 동일한 합성 데이터(`seed=42`, 장애 1,000건, 청크 11,726개, 계획 333건)를 사용했습니다. 각 읽기 단계와 쓰기 테스트는 새 백엔드 JVM에서 시작했습니다. DB와 컨테이너 네트워크는 공유했고, k6는 Spring에 직접 접속했습니다. [기준선 이미지·DB 기록](results/k6/before-v1-db.txt) · [튜닝 후 이미지·DB 기록](results/k6/after-v1-db.txt)

- **읽기.** 5 VU에서 5초 예열 후 10·50·100·200 VU에서 각각 20초 동안 반복했습니다. 모든 반복은 장애 상세 조회, MCP 색인 검색과 청크 인출을 하고, 여덟 반복 중 하나는 목록도 조회합니다. 매 반복에서 SSE 세션을 열고 초기화합니다. 색인과 청크의 실제 SSE 결과를 파싱하고 청크 ID와 본문을 검증합니다. 처리량은 성공한 네 작업의 합계를 k6 측정 시간으로 나눈 값입니다. 이 시간에는 종료 시 진행 중이던 요청을 기다리는 시간이 포함됩니다. 읽기 지연에는 REST 응답과 MCP JSON-RPC 전송부터 해당 SSE 결과 수신까지의 시간이 들어갑니다. REST 타임아웃은 지연 표본에 포함되고, 결과가 도착하지 않은 MCP 요청은 체크 실패로 집계됩니다. [읽기 스크립트](../../loadtest/k6/read-mix.js)
- **쓰기.** 준비된 장애 40개를 하나씩 사용합니다. 매 회 같은 승인에 `PATCH` 50건을 동시에 보낸 뒤, 같은 장애에 완료 `POST` 50건을 동시에 보냅니다. 완료 요청은 승인된 조치 25건과 조치가 불일치하는 요청 25건을 섞습니다. 처리량은 응답 수를 각 병렬 요청 묶음의 경과 시간 합계로 나눈 값입니다. 픽스처 준비와 원장 재조회는 처리량·p99 집계에서 제외합니다. [경합 스크립트](../../loadtest/k6/approval-contention.js)

## 병목 진단과 변경

기준선에서 Java 힙 상한 512 MiB에 도달했습니다. 부하가 끝난 후 수집한 `jcmd GC.class_histogram`에는 `McpServerSession`과 SSE 빌더가 각각 4,179개 남아 있었고, 바이트·문자 배열이 약 413 MiB를 차지했습니다. 기존 MCP SDK의 SSE 연결은 만료 시간을 두지 않고 완료 콜백으로 세션을 회수합니다. 이미 닫힌 연결에 쓰기가 없으면 서버가 단절을 늦게 감지할 수 있습니다. Spring Boot 3.5.15와 Spring AI 1.1.8(MCP SDK 0.18.3)로 올리고 SSE keep-alive를 2초로 설정했습니다. [힙 객체 집계](results/k6/before-heap-oom.txt) · [기존 SSE 전송 구현](https://github.com/modelcontextprotocol/java-sdk/blob/v0.10.0/mcp-spring/mcp-spring-webmvc/src/main/java/io/modelcontextprotocol/server/transport/WebMvcSseServerTransportProvider.java) · [Spring AI 1.1 릴리스](https://spring.io/blog/2026/06/12/spring-ai-1-1-8-1-0-9-avaialble-now/) · [keep-alive 설정 문서](https://docs.spring.io/spring-ai/reference/1.1/api/mcp/mcp-stdio-sse-server-boot-starter-docs.html#_keep_alive)

쓰기에서는 기준선 4,000개 요청 동안 MySQL 행 잠금 대기가 3,920건, 누적 38,483 ms 발생했습니다. 완료 요청이 장애 행을 잠근 상태에서 승인을 확인하고 연결된 계획 전체를 별도로 조회하던 경로를 줄였습니다. 승인과 계획 소유 장애 코드를 한 쿼리로 읽으며, 승인·명령·계획 소속 검증과 원장 쓰기 트랜잭션은 같은 순서로 수행합니다. [완료 경로](../../backend/src/main/java/com/incidentops/backend/service/IncidentService.java) · [승인 조회 SQL](../../backend/src/main/resources/mapper/RemediationMapper.xml)

## REST·MCP 혼합 읽기 전후 비교

| 동시 VU | 처리량 전 → 후 (건/초) | p95 전 → 후 (ms) | p99 전 → 후 (ms) | HTTP 실패율 전 → 후 |
| ---: | ---: | ---: | ---: | ---: |
| 10 | 315.87 → 632.12 | 59.00 → 62.03 | 140.71 → 132.00 | 0.061% → 0.000% |
| 50 | 309.17 → 509.14 | 144.30 → 181.00 | 1,265.66 → 690.65 | 0.380% → 0.005% |
| 100 | 302.68 → 571.57 | 369.15 → 533.10 | 3,627.13 → 1,403.52 | 1.121% → 0.000% |
| 200 | 272.10 → 589.25 | 1,057.82 → 1,035.13 | 4,000.64 → 2,543.33 | 2.615% → 0.166% |

기준선에서는 네 단계 모두 JVM 힙 고갈이 발생했고 100·200 VU는 k6 임곗값을 넘었습니다. 튜닝 후 네 단계 모두 `HTTP 실패율 <1%`, 기능 체크 통과율 `>99%`를 충족했고 힙 고갈 기록은 0건이었습니다. 10·50·100 VU에서 p95는 증가했으며, 200 VU에서는 p99가 2.54초여서 고동시성 구간의 지연이 남아 있습니다. [k6 요약·DB 기록](results/k6/) · [연산별 p50·p95·p99](results/k6/comparison.csv)

![REST·MCP 혼합 읽기의 처리량과 p99](charts/phase8-read-load-curve.png)

## 동시 승인·완료 경합 전후 비교

| 요청 범위 | 처리량 전 → 후 (요청/초) | p95 전 → 후 (ms) | p99 전 → 후 (ms) |
| --- | ---: | ---: | ---: |
| 승인과 완료 합산 | 788.80 → 835.95 | 71.70 → 64.26 | 90.79 → 75.68 |
| 승인 `PATCH` | 959.23 → 977.52 | 54.17 → 50.17 | 66.43 → 60.34 |
| 완료 `POST` | 669.79 → 730.19 | 80.83 → 69.30 | 98.33 → 80.32 |

첫 측정에서 `200` 1,040건, 의도된 `409` 2,960건, `5xx` 0건을 전후 모두 기록했습니다. 각 장애에서 승인 요청 하나가 성공했고 완료 요청 하나가 최초 실행을 기록했습니다. 같은 완료 결과의 재전송은 저장된 결과를 반환했습니다. MySQL 재조회에서 장애 40개 모두 승인·실행·포스트모템이 하나씩 존재했습니다. 행 잠금 대기 횟수는 전후 모두 3,920건이고 누적 대기 시간은 38,483 → 35,975 ms였습니다. [튜닝 전 k6 요약](results/k6/before-v1-write-50.json) · [튜닝 후 k6 요약](results/k6/after-v1-write-50.json) · [MySQL 원장 확인](results/k6/after-v1-db.txt)

실행 순서를 뒤집은 반복 측정에서도 전체 처리량은 **762.49 → 865.43요청/초**, p99는 **89.01 → 77.61ms**였습니다. 완료 `POST` p99는 **93.68 → 78.65ms**였고, 승인 `PATCH`는 **58.35 → 73.28ms**로 높아졌습니다. 두 비교에서 전체 경합 처리량은 6.0–13.5% 늘고 p99는 12.8–16.6% 줄었습니다. 총 16,000건에서 `5xx`는 0건이었고, 테스트에 사용한 장애 160건 모두 원장에 실행과 포스트모템이 한 건씩 남았습니다. 아래 차트는 각 조건에서 두 측정의 평균값을 표시합니다. [반복 튜닝 전 결과](results/k6/before-v2-write-50.json) · [반복 튜닝 후 결과](results/k6/after-v2-write-50.json) · [반복 원장 확인](results/k6/before-v2-db.txt) · [반복 튜닝 후 원장 확인](results/k6/after-v2-db.txt)

![동시 승인 및 완료 요청의 처리량과 p99](charts/phase8-approval-tuning.png)

## 해석 범위

수치는 한 대의 로컬 호스트, 합성 장애, 각 20초 읽기 구간에서 관측했습니다. 전후 차이는 Spring 버전 변경, MCP keep-alive, 승인 조회 쿼리를 함께 적용한 구성의 결과입니다. 아래 AG-UI 실험에서는 튜닝 후 백엔드에 Caddy와 에이전트 3종을 연결했습니다.

튜닝 후 백엔드 JUnit 43건이 통과했습니다. Python MCP SDK 2.3.0 클라이언트로 SSE 연결을 열고 5초 동안 기다린 뒤, 도구 4종과 근거 요약 리소스, 색인·청크 조회가 동작하는지 확인했습니다. 읽기 전용 자격증명의 REST 쓰기 요청은 `403`으로 거부됐습니다.

## 재현

저장소 루트에서 실행합니다. Python 3.12 이상과 저장소의 Agent 평가 의존성을 사용합니다. 각 실행에 새로운 `-RunId`를 지정합니다.

```powershell
$compose = @('compose', '-f', 'loadtest/k6/compose.yaml')
New-Item -ItemType Directory -Force loadtest/k6/work/baseline, docs/eval/results/k6 | Out-Null
git archive --format=tar --output=loadtest/k6/work/baseline.tar 4f861d4 backend
tar -xf loadtest/k6/work/baseline.tar -C loadtest/k6/work/baseline
docker build -t incident-ops-phase8-backend:before loadtest/k6/work/baseline/backend
docker build -t incident-ops-phase8-backend:after backend
docker @compose build k6
docker @compose up -d --wait backend

python -m pip install -e './agent[eval]'
python -m eval.synthetic_generator --count 1000 --seed 42 --noise-chunks 10 `
  --output-jsonl loadtest/k6/work/synthetic.jsonl --output-sql loadtest/k6/work/synthetic.sql
docker @compose cp loadtest/k6/work/synthetic.sql mysql:/tmp/phase8.sql
docker @compose exec -T mysql sh -ec 'mysql --default-character-set=utf8mb4 -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE" < /tmp/phase8.sql'

./loadtest/k6/run.ps1 -Variant before -RunId repro
./loadtest/k6/run.ps1 -Variant after -RunId repro
./loadtest/k6/run.ps1 -Variant after -RunId repeat -ReadVus @()
./loadtest/k6/run.ps1 -Variant before -RunId repeat -ReadVus @()
python loadtest/k6/summarize.py before-repro after-repro before-repeat after-repeat
```

시드는 Phase 8 전용 빈 DB에 한 번 적재합니다. k6 JSON과 DB 확인 결과는 `docs/eval/results/k6/`에 기록되고, 요청별 원시 CSV는 `loadtest/k6/work/`에 압축 저장됩니다. Python 스크립트는 CSV 표본 수를 k6 요약과 대조한 뒤 비교표와 초 단위 시계열을 생성합니다. [실행 스크립트](../../loadtest/k6/run.ps1) · [집계·차트 코드](../../loadtest/k6/summarize.py) · [시계열 CSV](results/k6/timeseries.csv)

## AG-UI SSE 동시 구독

2026년 12월 5일, 튜닝 후 Spring·MySQL에 Caddy, Redis, Supervisor, 조사·복구 워커를 추가했습니다. 에이전트별 CPU 상한은 2개였고 Uvicorn은 프로세스 하나로 실행했습니다. GitHub·Grafana는 기존 Phase 7 고정 응답 서버, 변경 금지 일정은 로컬 어댑터, 판정기는 `rule_based`를 사용했습니다. 기존 승인이 없는 `P8-SSE-001`의 롤백 요청은 최대 네 차례 조사한 뒤 `BLOCKED`로 끝납니다. [Compose 구성](../../loadtest/k6/compose.ag-ui.yaml) · [검증 데이터 SQL](../../loadtest/k6/ag-ui-seed.sql) · [실행 이미지와 라이브러리 버전](results/k6/ag-ui-environment.txt)

k6 VU마다 새 스레드의 `POST /api/ag-ui` 스트림을 하나씩 읽었습니다. 20초 동안 새 조사를 시작하고 진행 중인 스트림을 기다렸습니다. 각 VU의 첫 번째와 이후 네 번마다 해당 조사가 성공하면 같은 스레드를 다시 열어 `workflowStatus`와 `eventSeq`를 검증했습니다. 동시 스트림 수는 HTTP 응답 시작과 클라이언트 연결 닫힘이 겹친 구간에서 계산했습니다. TTFT는 최초 SSE 이벤트 수신까지의 시간입니다. 완료/초에는 진행 중인 스트림을 기다린 시간이 포함되고, 완료 p99는 45초 안에 받은 정상 `RUN_FINISHED` 표본을 사용합니다. [동시 구독 스크립트](../../loadtest/k6/ag-ui-sse-stream.js) · [공통 SSE 클라이언트](../../loadtest/k6/ag-ui-client.js)

| 경로 | VU / 최대 동시 스트림 | 조사 완료 / 종료 이벤트 미수신 | 완료/초 | TTFT p99 | 완료 p99 | 복원 성공 / 복원 완료 p99 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Caddy | 10 / 10 | 52 / 0 | 2.24 | 59.82ms | 5.10초 | 20 / 54.86ms |
| Caddy | 50 / 50 | 67 / 0 | 2.39 | 998.12ms | 26.21초 | 50 / 52.02ms |
| Caddy | 100 / 100 | 165 / 17 | 3.27 | 2.23초 | 44.36초 | 83 / 108.00ms |
| Caddy | 200 / 200 | 146 / 112 | 2.50 | 7.76초 | 42.78초 | 88 / 6.47초 |
| Supervisor 직접 연결 | 200 / 200 | 58 / 142 | 1.29 | 6.06초 | 32.13초 | 58 / 8.60초 |

Caddy 경로는 50 VU까지 종료 이벤트를 모두 전달했습니다. 100 VU에서는 17/182건(9.3%), 200 VU에서는 112/258건(43.4%)이 45초 안에 끝나지 않았습니다. 200 VU 직접 연결도 142/200건(71.0%)에서 종료 이벤트를 받지 못했습니다. 200 VU에서 정상 완료 표본의 p99를 볼 때는 미완료율도 함께 봐야 합니다. 복원 299건에서는 상태·이벤트 순번 불일치가 0건이었지만, Caddy 200 VU의 복원 완료 p99는 6.47초였습니다. [SSE 전 구간 CSV](results/k6/ag-ui-sse-comparison.csv)

50·100·200 VU의 Caddy 경유 실험에서 조사 워커 CPU 중앙값은 각각 101.2%, 100.0%, 101.0%로 논리 코어 하나에 근접했습니다. Caddy의 중앙값은 1.0–1.3%, MySQL은 9.9–10.3%였습니다. 직접 연결에서도 조사 워커 중앙값은 101.0%였고 미완료가 이어졌습니다. 이 비교는 단일 조사 워커에서 대기가 쌓인다는 판단을 뒷받침합니다. 직접 연결은 Caddy 실험 뒤에 실행한 대조군입니다. [Caddy 50 VU 자원 표본](results/k6/sse-v1-caddy-50-cpu.csv) · [Caddy 100 VU 자원 표본](results/k6/sse-v1-caddy-100-cpu.csv) · [Caddy 200 VU 자원 표본](results/k6/sse-v1-caddy-200-cpu.csv) · [직접 연결 자원 표본](results/k6/sse-v1-direct-200-cpu.csv)

## AG-UI·A2A·MCP·MySQL 지연 분해

같은 조사 흐름을 계측 전용 스택에서 Caddy를 통해 다시 실행했습니다. 1 VU 40건과 25 VU 75건이 모두 종료됐고, k6가 보낸 W3C `traceparent`를 키로 AG-UI, 두 A2A 워커, MCP 및 JDBC 구간을 **115/115건** 연결했습니다. JDBC는 Spring에서 MySQL 드라이버 호출에 걸린 시간입니다. MCP는 워커가 SSE를 열고 초기화한 시점부터 도구 결과를 처리할 때까지를 계측하며, A2A는 Supervisor가 작업을 보낸 시점부터 최종 산출물을 받을 때까지를 계측합니다. 검색 이후 청크 인출까지 간 트레이스는 111건이었으며, 검색만 기록된 4건도 전체 집계에 포함했습니다. [1 VU k6 요약](results/k6/protocol-v1-1.json) · [25 VU k6 요약](results/k6/protocol-v1-25.json) · [요청별 추적 CSV](results/k6/protocol-per-run.csv) · [Java 에이전트](https://github.com/open-telemetry/opentelemetry-java-instrumentation/releases/tag/v2.21.0)

| 관측 구간 | 1 VU p99 | 25 VU p99 |
| --- | ---: | ---: |
| AG-UI 최초 SSE 이벤트, k6 | 7.44ms | 275.86ms |
| AG-UI 종료 이벤트, k6 | 1.37초 | 14.80초 |
| A2A 조사 스트리밍 1회 | 351.60ms | 4.29초 |
| A2A 복구 워커 위임 1회 | 20.51ms | 324.68ms |
| MCP 색인 검색 1회 | 31.85ms | 414.65ms |
| MCP 청크 인출 1회 | 33.74ms | 385.50ms |
| Spring MCP 메시지 `POST` 1회 | 5.41ms | 21.76ms |
| Spring REST 1회 | 34.91ms | 183.86ms |
| MySQL JDBC 명령 1회 | 1.11ms | 1.54ms |

AG-UI 서버 응답 구간을 겹침 없이 분해했습니다. 같은 시간에 여러 구간이 열려 있으면 JDBC, MCP, A2A, Spring REST 순서로 시간을 한 번만 귀속하고 남은 시간을 Supervisor와 기타 대기로 묶었습니다. 비중은 전체 서버 시간 합계에서 차지한 비율입니다. 표의 p50은 요청별 구간 합계에서 계산했습니다. [구간별 원시 집계](results/k6/protocol-breakdown.csv) · [집계 코드](../../loadtest/k6/summarize_protocol.py)

| 중복 제거한 서버 구간 | 1 VU p50 / 비중 | 25 VU p50 / 비중 |
| --- | ---: | ---: |
| JDBC | 31.18ms / 3.84% | 30.38ms / 0.24% |
| MCP에서 JDBC 제외 | 678.75ms / 82.45% | 11.19초 / 88.12% |
| A2A에서 MCP·JDBC 제외 | 51.16ms / 6.57% | 768.01ms / 6.45% |
| Spring REST에서 JDBC 제외 | 3.54ms / 0.59% | 27.21ms / 0.33% |
| Supervisor와 기타 대기 | 54.08ms / 6.56% | 493.40ms / 4.86% |

![동시 구독 p99와 요청 내 구간별 시간 비중](charts/phase8-ag-ui-protocol.png)

### 병목

조사 요청당 중앙값은 A2A 조사 위임 4회, MCP 도구 호출 43회, SSE 세션 43개, JDBC 명령 91회였습니다. 이때 조사 워커는 MCP 도구 호출마다 SSE 세션을 새로 초기화했습니다. 25 VU에서 Spring MCP 서버의 개별 메시지 `POST` p99는 21.76ms였고, 조사 워커가 관측한 색인 검색 전체 p99는 414.65ms였습니다. 요청당 JDBC 시간 중앙값은 약 30ms에 머물렀습니다. 관측된 병목은 단일 조사 워커에서 반복되는 MCP 세션과 도구 호출의 대기 구간입니다. 이 구간은 워커 스케줄링, 연결·초기화, SSE 응답 대기와 결과 처리를 함께 포함합니다. [요청별 호출 횟수](results/k6/protocol-per-run.csv)

### 재현

앞 절의 튜닝 후 Spring 이미지와 합성 시드를 준비한 뒤 저장소 루트에서 실행합니다. 조사 단위 세션 재사용 전의 AG-UI 수치를 재현하려면 `4f861d4`의 에이전트를 빌드합니다. SSE 동시 구독은 일반 스택에서 실행하고, 지연 분해에만 로컬 계측을 켭니다. 요청별 CSV와 Python·JDBC 시간 기록은 `loadtest/k6/work/`에 저장합니다.

```powershell
New-Item -ItemType Directory -Force loadtest/k6/work/agent-before | Out-Null
git archive --format=tar --output=loadtest/k6/work/agent-before.tar 4f861d4 agent
tar -xf loadtest/k6/work/agent-before.tar -C loadtest/k6/work/agent-before
docker build -t incident-ops-phase8-agent loadtest/k6/work/agent-before/agent
Remove-Item Env:PHASE8_LOG_IMAGE -ErrorAction SilentlyContinue
docker build -f loadtest/k6/Dockerfile.trace -t incident-ops-phase8-backend:trace loadtest/k6
./loadtest/k6/run-ag-ui.ps1 -RunId agui-repro
./loadtest/k6/run-ag-ui.ps1 -RunId agui-repro -Direct -Vus 200
./loadtest/k6/run-ag-ui.ps1 -RunId agui-repro -Trace
python loadtest/k6/summarize_protocol.py agui-repro
```

이 실험은 로컬에서 단일 조사 워커와 한 가지 근거 보류 흐름을 사용했습니다. 장시간 운영 부하와 승인 후 실행은 별도 조건으로 측정해야 합니다. [계측 구성](../../loadtest/k6/compose.trace.yaml) · [실행 스크립트](../../loadtest/k6/run-ag-ui.ps1)

## 조사 단위 MCP SSE 세션 재사용

조사 워커의 A2A 작업과 `/internal/investigate`에서 첫 MCP 호출이 세션을 열고, 해당 조사에서 수행하는 색인 검색과 청크 인출이 이 세션을 함께 씁니다. 조사 결과를 반환하거나 작업이 취소되면 세션을 닫습니다. 연결 오류가 발생한 호출은 기존 오류 경로로 반환하고, 다음 도구 호출이 있을 때 다시 연결합니다. 병렬 조사마다 세션을 분리합니다. [세션 수명 관리](../../agent/src/common/backend_client.py) · [조사 진입점](../../agent/src/log_agent/routers.py)

### 같은 조건의 SSE 전후 비교

같은 Docker 호스트와 합성 데이터, 단일 조사 워커, 시나리오, k6 옵션을 사용했습니다. 전후에 조사 워커의 소스 이미지만 바꿨습니다. 각 조건을 전후 한 번씩 실행했으며, Caddy 실험은 매 구성에서 10·50·100·200 VU 순서로 같은 스택을 사용했습니다. 직접 연결은 별도 스택 시작 후 200 VU로 실행했습니다. 부하 시간은 20초이고, 조사 스트림 제한은 45초입니다. [조사 워커 이미지 설정](../../loadtest/k6/compose.ag-ui.yaml) · [실행별 비교 CSV](results/k6/ag-ui-sse-reuse-comparison.csv)

| 경로 | VU | 완료 p99 전 → 후 | 종료 이벤트 미수신 건수 / 시도 수 전 → 후 | 미수신율 전 → 후 | 미수신율 차이 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Caddy | 10 | 6.440 → 2.338초 (−63.7%) | 0/41 → 0/152 | 0.00% → 0.00% | 0.00%p |
| Caddy | 50 | 26.736 → 7.554초 (−71.7%) | 0/71 → 9/176 | 0.00% → 5.11% | +5.11%p |
| Caddy | 100 | 44.717 → 19.412초 (−56.6%) | 15/163 → 7/190 | 9.20% → 3.68% | −5.52%p |
| Caddy | 200 | 44.232 → 39.796초 (−10.0%) | 94/263 → 13/200 | 35.74% → 6.50% | −29.24%p |
| Supervisor 직접 연결 | 200 | 38.110 → 36.839초 (−3.3%) | 166/200 → 7/200 | 83.00% → 3.50% | −79.50%p |

정상 `RUN_FINISHED`를 받은 조사에서만 완료 p99를 산출했습니다. 부하 모델에서 VU가 완료 후 다음 조사를 시작하므로 시도 수는 전후 달라집니다. 200 VU Caddy에서 조사 완료는 169 → 187건, 완료율은 64.26% → 93.50%였고, 종료 대기까지 포함한 처리량은 2.95 → 4.15건/초였습니다. 50 VU에서는 완료 요청이 늘고 p99가 낮아졌지만, 미수신 9건을 기록했습니다. 재사용 후 Caddy 50·100·200 VU는 k6의 미수신율 `<1%` 임곗값을 넘었습니다. 이 조건의 단일 실행과 트레이스만으로 미수신 원인을 특정할 수 없습니다. [50 VU 기준선](results/k6/sse-reuse-before-caddy-50.json) · [50 VU 재사용](results/k6/sse-reuse-after-caddy-50.json) · [200 VU 기준선](results/k6/sse-reuse-before-caddy-200.json) · [200 VU 재사용](results/k6/sse-reuse-after-caddy-200.json)

직접 연결 200 VU의 완료 표본은 34 → 193건으로 늘었습니다. 기준선 p99는 45초 안에 끝난 34건에서 계산했으므로 전후 p99를 해석할 때 완료 표본의 구성이 달라진 점을 고려해야 합니다. 직접 연결도 적용 후 미수신율 임곗값을 넘었습니다. 위 표는 새로운 조사 요청을 대상으로 하며, 스냅샷 복원은 같은 CSV의 `restore` 행에 기록했습니다. Caddy 100 VU에서는 복원 미수신이 양쪽 모두 0건이었고 복원 p99는 0.19 → 2.64초였습니다. [직접 연결 기준선](results/k6/sse-reuse-before-direct-200.json) · [직접 연결 재사용](results/k6/sse-reuse-after-direct-200.json) · [복원 포함 비교 CSV](results/k6/ag-ui-sse-reuse-comparison.csv)

![조사 단위 MCP SSE 재사용 전후의 Caddy 완료 p99와 미수신율](charts/phase8-mcp-reuse.png)

### 세션 수와 병목 변화

재사용 적용 후 1 VU 40건, 25 VU 75건을 계측했고, 앞 절의 재사용 전 트레이스와 같은 조건에서 비교했습니다. 요청당 중앙값은 MCP 도구 호출 **43 → 43회**, MySQL JDBC 명령 **91 → 91회**, SSE 연결 **43 → 4개**였습니다. SSE 연결은 약 **91%** 줄었으며, 재사용 후 중앙값 4개는 AG-UI 요청 안의 A2A 조사 위임 횟수와 일치합니다. 25 VU에서 Spring `/mcp/message` 요청 중앙값은 174 → 55회였습니다. [재사용 후 1 VU k6 요약](results/k6/protocol-reuse-after-1.json) · [재사용 후 25 VU k6 요약](results/k6/protocol-reuse-after-25.json) · [재사용 후 요청별 트레이스](results/k6/protocol-reuse-after-per-run.csv)

25 VU에서 AG-UI 완료 p99는 14.80 → 6.24초, A2A 조사 위임 1회의 p99는 4.29 → 1.20초였습니다. JDBC를 뺀 요청당 MCP 시간 중앙값은 11.19 → 1.88초, 전체 서버 시간에서 차지하는 비중은 88.12% → 45.24%였습니다. 이 비중은 재사용 후에도 계측한 구간 중 가장 컸습니다. 같은 조건에서 JDBC 시간의 중앙값은 30.38 → 35.91ms였습니다. 일반 스택의 Caddy 200 VU 실험에서 종료 대기까지 포함해 수집한 조사 워커 CPU 중앙값은 100.65% → 52.42%였습니다. [기준 구간 집계](results/k6/protocol-breakdown.csv) · [재사용 후 구간 집계](results/k6/protocol-reuse-after-breakdown.csv) · [200 VU 기준 CPU](results/k6/sse-reuse-before-caddy-200-cpu.csv) · [200 VU 재사용 CPU](results/k6/sse-reuse-after-caddy-200-cpu.csv)

Python 3.12에서 Agent 테스트 153건이 통과했습니다. 동시 조사 사이의 세션 격리, 도구 오류와 연결 오류의 구분, 조사 취소 후 연결 정리를 확인했습니다. [세션 재사용 회귀 테스트](../../agent/tests/test_phase2b_mcp_and_a2a.py)

### 재측정 명령

앞 절의 재현 절차에서 기준 에이전트·Spring·k6 이미지와 시드를 준비합니다. 이전 결과가 있는 경우 새로운 실행 ID를 사용합니다.

```powershell
$aguiCompose = @('compose', '-f', 'loadtest/k6/compose.yaml', '-f', 'loadtest/k6/compose.ag-ui.yaml')
docker build -f loadtest/k6/Dockerfile.reuse -t incident-ops-phase8-agent:reuse agent

Remove-Item Env:PHASE8_LOG_IMAGE -ErrorAction SilentlyContinue
docker @aguiCompose stop
./loadtest/k6/run-ag-ui.ps1 -RunId reuse-before
docker @aguiCompose stop
./loadtest/k6/run-ag-ui.ps1 -RunId reuse-before -Direct -Vus 200
docker @aguiCompose stop

$env:PHASE8_LOG_IMAGE = 'incident-ops-phase8-agent:reuse'
./loadtest/k6/run-ag-ui.ps1 -RunId reuse-after
docker @aguiCompose stop
./loadtest/k6/run-ag-ui.ps1 -RunId reuse-after -Direct -Vus 200
./loadtest/k6/run-ag-ui.ps1 -RunId reuse-after -Trace
python loadtest/k6/summarize_protocol.py reuse-after --compare-sse-to reuse-before
python loadtest/k6/summarize_protocol.py reuse-after --trace-only
Remove-Item Env:PHASE8_LOG_IMAGE
docker @aguiCompose stop
```
