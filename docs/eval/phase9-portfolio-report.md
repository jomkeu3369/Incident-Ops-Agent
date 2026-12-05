# Phase 9 포트폴리오 검증 보고서

Incident Ops Agent는 결제 API 장애에서 로그와 런북을 읽고, 롤백 후보와 실행 가능 시간을 제안합니다. Spring 원장은 운영자가 승인한 계획에만 실행 결과와 포스트모템을 기록합니다. 시연은 합성 장애, `rule_based` 판정기, 외부 API의 로컬 대역을 쓰고 롤백 실행을 시뮬레이션합니다.

## 평가와 부하 결과

| 검증 | 결과 | 측정 범위와 근거 |
| --- | --- | --- |
| 로컬 검색 전략 4종 | `agentic_dr_dci`는 전체 컨텍스트와 Macro-F1 0.901로 같고, 추정 입력 토큰은 2,456.2 → 658.3개로 73.2% 감소. 위험 오승인 0/44건 | 합성 60건, 공통 규칙 판정기, MCP 네트워크 제외. [4종 비교 및 원시 결과](phase6-agentic-dr-dci-report.md) |
| 에이전틱 검색의 비용 반례 | `DRDCI-ADV-09`에서 키워드와 에이전틱의 근거 회수율은 모두 100%. 추정 토큰은 95개와 457개 | 무관한 청크 참조로 추가 인출이 발생. [사례 및 해석](phase6-agentic-dr-dci-report.md#에이전틱-dr-dci가-불리했던-반례-2건) |
| 중단 이후 원장 복구 | 30회 중 최종 화면과 원장 불일치 0건. 승인·완료 지점에서 완료된 조사 재호출 0건, 완료 실험 10회에서 실행·포스트모템 중복 0건 | 한 번에 한 조사. 연결 단절 15회, Supervisor 강제 종료 15회. [중단 지점별 실측](phase7-protocol-resilience-report.md#1-ag-ui--중단과-재개) |
| 200 VU 혼합 읽기 | 272.10 → 589.25건/초, p99 4,000.64 → 2,543.33ms | Spring REST·MCP에 직접 부하. Spring 버전 변경과 MCP keep-alive 등을 함께 적용. [혼합 읽기 실측](phase8-k6-load-report.md#restmcp-혼합-읽기-전후-비교) |
| 50건 승인·완료 경합 | 788.80 → 835.95요청/초, p99 90.79 → 75.68ms. 두 차례 전후 비교의 총 16,000요청에서 `5xx` 0건, 검증 장애 160건에서 중복 실행·포스트모템 0건 | 계획·승인 원장과 DB 행 확인. [승인 경합 실측](phase8-k6-load-report.md#동시-승인완료-경합-전후-비교) |
| Caddy 200 VU AG-UI | 조사 단위 MCP 세션 재사용 후 완료 p99 44.23 → 39.80초, 45초 내 종료 이벤트 미수신율 35.74% → 6.50% | 완료 p99는 종료 이벤트를 받은 표본만 포함. 50 VU에서는 미수신율이 0% → 5.11%로 증가. [같은 조건의 전후 비교](phase8-k6-load-report.md#같은-조건의-sse-전후-비교) |

라이브 모델 비용·지연은 모델 API를 호출한 별도 실험입니다. 규칙 판정 실험의 추정 토큰이나 오프라인 지연을 라이브 수치로 해석할 수 없습니다. [1,000건 합성 스트레스 평가](phase6-scale-1000-report.md) · [라이브 모델 평가](live-llm-benchmark-report.md)

## 요청 시퀀스와 실패 경계

```mermaid
sequenceDiagram
    actor Operator as 운영자·브라우저
    participant Supervisor as Supervisor
    participant Log as 조사 워커
    participant Recovery as 복구 워커
    participant Spring as Spring 승인 원장·MCP
    participant Redis

    Operator->>Supervisor: AG-UI POST /api/ag-ui
    Supervisor->>Log: A2A SendStreamingMessage
    Log->>Spring: 조사 단위 SSE 세션 초기화
    loop 필요한 근거 인출
        Log->>Spring: MCP searchCorpusIndex · pullCorpusChunk
        Spring-->>Log: 색인·청크
    end
    Log-->>Supervisor: 진행 스트림과 조사 산출물
    Supervisor->>Redis: LangGraph 체크포인트
    Supervisor->>Recovery: A2A SendMessage
    Recovery-->>Supervisor: 롤백 후보·작업 창·근거 판정
    alt 승인 가능한 계획
        Supervisor->>Spring: 계획·PENDING 승인 및 상태 기록
        Supervisor-->>Operator: AWAITING_APPROVAL 스냅샷
        Operator->>Supervisor: 승인 결정 또는 상태 복원 요청
        Supervisor->>Spring: 승인 기록·완료 쓰기
        Spring-->>Supervisor: 승인 검증 후 실행·포스트모템을 기록
        Supervisor-->>Operator: RESOLVED 스냅샷
    else 근거 부족·충돌
        Supervisor-->>Operator: BLOCKED와 보류 근거
    end
```

| 경계 | 실패 처리 | 검증 근거 |
| --- | --- | --- |
| AG-UI SSE | 연결 단절 뒤 `restore`로 원장 스냅샷 조회. 미완료 조사는 `resume`으로 재개하고 완료 단계는 Redis 체크포인트로 확인 | [AG-UI 복구](phase7-protocol-resilience-report.md#1-ag-ui--중단과-재개) |
| A2A 위임 | 명시적 취소는 활성 조사 작업에 `CancelTask` 전송. 완료된 조사 결과는 같은 멱등 키·장애·요청 내용에서 재사용 | [A2A 수명주기](phase7-protocol-resilience-report.md#2-a2a--작업-수명주기와-위임) |
| MCP 접근 | 조사 토큰은 읽기 전용이며 쓰기는 `403`. 다른 장애의 청크도 조회 범위에서 거부 | [MCP 권한 계약](phase7-protocol-resilience-report.md#3-mcp--도구리소스권한) |
| Spring 완료 쓰기 | 미승인 완료는 REST `409 Conflict`. 승인된 저장 계획을 확인한 후 실행과 포스트모템을 한 트랜잭션에 기록 | [REST·MCP 완료 계약](../02-backend-api-and-mcp-spec.md) · [DB 행 수 검증](phase8-k6-load-report.md#동시-승인완료-경합-전후-비교) |

## 외부 API 키 없이 재현

아래 명령은 저장소 루트의 PowerShell에서 실행합니다. Python 3.12 이상과 Docker Desktop이 필요합니다. 패키지와 이미지 다운로드에는 인터넷 연결이 필요합니다.

### 오프라인 평가·차트

```powershell
python -m pip install -e './agent[eval]'
$work = 'loadtest/k6/work/phase9'
New-Item -ItemType Directory -Force $work | Out-Null
python -m eval.dr_dci_benchmark --max-pull-steps 3 `
  --output-json "$work/offline.json" --output-csv "$work/offline.csv" --output-md "$work/offline.md"
python -m eval.plot --four-way-json "$work/offline.json" --output-dir "$work/charts" --prefix offline
```

같은 합성 데이터에서 품질과 추정 토큰을 대조할 수 있습니다. 로컬 지연은 실행 환경에 따라 달라집니다. [오프라인 실험 설정](phase6-agentic-dr-dci-report.md#4-재현-커맨드-powershell-51-호환)

### k6 SSE 스모크

```powershell
$c = @('compose', '-f', 'loadtest/k6/compose.yaml', '-f', 'loadtest/k6/compose.ag-ui.yaml')
docker build -t incident-ops-phase8-backend:after backend
docker build -t incident-ops-phase8-agent agent
docker @c build k6
Remove-Item Env:PHASE8_LOG_IMAGE -ErrorAction SilentlyContinue
./loadtest/k6/run-ag-ui.ps1 -RunId smoke-local -Vus 1 -Duration 8s
docker @c stop
```

같은 명령을 반복할 때 `-RunId`는 새 값으로 지정합니다. 스모크에서는 `P8-SSE-001`의 의도된 `BLOCKED`, `RUN_FINISHED` 수신, 복원된 상태와 이벤트 순번을 확인합니다. 단계별 처리량·p99 비교에는 [Phase 8 실측 절차](phase8-k6-load-report.md#재측정-명령)를 사용합니다.

2026년 12월 5일 스모크에서는 1 VU로 새 조사 27건과 스냅샷 복원 7건이 완료됐고, 종료 이벤트 미수신과 복원 불일치는 각각 0건이었습니다. 같은 날 오프라인 평가 60건을 다시 실행해 Macro-F1과 추정 토큰 수를 대조하고 차트 4종을 재생성했습니다. [k6 스모크 요약](results/k6/sse-phase9-smoke-caddy-1.json)

### 시연 스택과 장애 준비

`scripts/live-verify/verify.env.example`을 `loadtest/k6/work/phase9/verify.env`로 복사하고 두 내부 토큰을 서로 다른 문자열로 설정합니다. 외부 API 대역과 규칙 판정 설정은 템플릿에 있습니다.

```powershell
$work = 'loadtest/k6/work/phase9'
$c = @('-p', 'iopsv', '--env-file', "$work/verify.env", '-f', 'docker-compose-infra.yaml', `
  '-f', 'docker-compose.yaml', '-f', 'scripts/live-verify/docker-compose.verify.yaml')
docker compose @c up -d --build --wait caddy frontend fake-external redis
python scripts/live-verify/live_verify.py --env-file "$work/verify.env" `
  --demo-fixtures --output "$work/incidents.json"
```

`http://127.0.0.1:18088/?mode=live&incident=<장애 코드>`에서 `incidents.json`의 `approve`, `block`, `resume`을 각각 엽니다. 복구 요청은 `이전 버전의 502 비율이 1% 미만이면 롤백을 제안하고 14:28~14:50 사이에서 5분 작업 창을 찾아줘.`이고, 장애 시작 시각은 `2026-11-18T14:04:00+09:00`입니다. `approve`와 `resume`에는 배포와 장애가 같은 문장에 기록된 검증용 로그가 있습니다. `block`은 그 로그를 생략합니다.

검증 러너의 `--sections agui --repeats 2`는 Caddy·직접 연결에서 중단과 재개를 재현합니다. 테스트는 격리된 `iopsv`의 Supervisor를 강제 종료했다가 다시 올립니다. 시연을 마친 후 `docker compose @c stop`으로 스택을 정지합니다. [실스택 검증 러너](../../scripts/live-verify/live_verify.py) · [실패 경계별 검증 절차](phase7-protocol-resilience-report.md#8-재현-powershell-51)

### Supervisor 재개 후 자동 복원

조사가 끝난 뒤 Supervisor가 중단되면 LangGraph는 `execute_remediation` 체크포인트에서 재개합니다. 이전 스트림이 `STEP_STARTED(execute)`를 보냈기 때문에 기존 재개 스트림에는 `STEP_FINISHED(execute)`만 있었습니다. 서버는 `STATE_SNAPSHOT`과 `RUN_FINISHED`까지 전송했지만, 브라우저의 AG-UI SDK는 짝이 없는 종료 이벤트에서 스트림 처리를 중단했습니다.

이 체크포인트에서 이어갈 때 새 스트림에도 `STEP_STARTED(execute)`를 보냅니다. 재개 스트림이 종료 이벤트를 받기 전에 끊기면 브라우저가 같은 스레드에 `restore: true`를 한 번 보냅니다. 새로 저장된 스냅샷이 확인되면 화면을 갱신합니다. 저장 상태가 아직 진행하지 않았으면 재개 안내를 유지합니다. [Supervisor 재개 코드](../../agent/src/supervisor/services.py) · [브라우저 복원 코드](../../frontend/app/ag-ui-client.ts)

2026년 12월 6일, 같은 Caddy 경로와 합성 장애에서 복구 워커를 일시 정지하고 첫 조사가 완료된 뒤 Supervisor를 `SIGKILL`로 종료했습니다. 워커와 Supervisor를 다시 올린 뒤 브라우저에서 **계획 수립 재개**를 한 번 눌렀습니다.

| 조건 | 브라우저 상태 | 자동 복원 조회 | 조사 완료 횟수 | Spring 원장 |
| --- | --- | ---: | ---: | --- |
| 적용 전 | `IDLE`, 상태 다시 조회가 표시됨 | 0 | 1 | 승인 대기, 승인 1건, 실행 0건 |
| 적용 후 | `AWAITING_APPROVAL`, 수동 조회 없이 화면 갱신 | 0 | 1 | 화면과 승인 ID 일치, 승인 1건, 실행 0건 |
| 적용 후 재개 응답 잘림 | `AWAITING_APPROVAL`, 수동 조회 없이 화면 갱신 | 1 | 1 | 화면과 승인 ID 일치, 승인 1건, 실행 0건 |

응답 잘림 시험은 서버가 원장을 커밋한 뒤 브라우저에 넘기는 재개 SSE에서 스냅샷부터 끝까지 생략했습니다. 자동 복원은 같은 스레드에 메시지 없는 읽기 요청을 한 번 보냈습니다. 세 조건 모두 계획과 승인은 각각 1건, 포스트모템은 0건이었습니다. Agent 테스트 154건과 실제 검증 스택에 연결한 프런트엔드 테스트 24건도 통과했습니다. [브라우저 이벤트와 원장 대조 결과](results/phase9-supervisor-resume.json)

## 시연 영상과 원장 확인

[3분 12초 시연 영상](phase9-demo.mp4)은 실제 브라우저 캡처에 한국어 자막과 검증 화면을 더했습니다.

| 시작 | 장면 | 확인 결과 |
| --- | --- | --- |
| 0:10 | 정상 승인 | 조사 근거를 읽고 운영자가 승인. `RESOLVED`, 실행 1행·포스트모템 1행 |
| 1:01 | 안전 차단 | 배포 인과 로그가 빠진 장애는 `BLOCKED`, 승인·실행 0행. 별도 승인 대기 상태의 완료 요청은 `409 Conflict`로 거부 |
| 1:35 | 중단 후 재개 | 조사 완료 뒤 복구 워커가 대기할 때 Supervisor를 강제 종료. 계획 수립을 재개하면 승인 대기가 화면에 복원됩니다. 완료된 조사 호출은 1회입니다. |
| 2:09 | 정량 결과 | 검색 전략 4종 비교, `DRDCI-ADV-09` 비용 반례, 혼합 읽기와 SSE 미수신율 변화 |

별도로 실행한 AG-UI 계약 스모크는 조사 중단·승인 대기·완료 중단 각각 2회와 명시적 취소 1회가 통과했습니다. [정상·차단 시연 원장과 409 응답](results/phase9-demo-evidence.json) · [AG-UI 계약 스모크](results/phase9-agui-recheck.json)
