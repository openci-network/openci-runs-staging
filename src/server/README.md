# OpenCI 제어면 서버

Bun 단일 프로세스(`bun:sqlite`, 외부 패키지 없음)입니다. 서버는 코드를 실행하지 않습니다. 작업은 워커가 `/internal/*`로 가져가 실행하고 결과만 돌려줍니다. 승인된 공개 Go 저장소의 고정 템플릿(`go`)만 처리합니다. 기본은 운영자 허용 목록만 받는 닫힌 모드이고, `OPENCI_PUBLIC_REPOS=1`일 때만 [공개 저장소 모드](#공개-저장소-모드옵트인)가 켜집니다.

```sh
bun server/main.ts          # 127.0.0.1:$OPENCI_PORT 에서만 듣는다. 외부 노출은 nginx 가 맡는다.
bun test server/app.test.ts # 가짜 GitHub·워커 테스트. 네트워크·비밀값 불필요.
```

`server/github.ts`가 GitHub 토큰과 권한을 처리하며 `main.ts`가 이를 제어 서버에 연결합니다.

## 환경변수

비밀값은 `NAME_FILE`(파일 경로)을 우선하고 없을 때만 `NAME`을 씁니다. 하나라도 빠지면 시작하지 않고 빠진 이름을 출력합니다.

| 이름 | 설명 |
| --- | --- |
| `OPENCI_ORIGIN` | 외부 https origin. 예 `https://openci.network`. CSRF Origin 검사, 체크의 `details_url`, OAuth 콜백 기준 |
| `OPENCI_ALLOWLIST` | 쉼표로 구분한 승인 저장소. `owner/name` 또는 `owner/name:go`. `go` 외 템플릿은 거부. 공개 저장소 모드에서는 생략 가능 |
| `OPENCI_PUBLIC_REPOS` | 선택. 정확히 `1`이면 공개 저장소 모드, 비었거나 `0`이면 닫힘. 다른 값은 오타로 보고 시작하지 않는다 |
| `OPENCI_STOP_FILE` | 선택. 이 경로에 파일이 있으면 정지([운영 정지 스위치](#운영-정지-스위치)). 내용은 보지 않는다 |
| `OPENCI_CREDIT_BACK_OF_QUEUE` | 선택, 기본 꺼짐(베타 동안 마이너스 잔고는 장부에만 기록). 0 이하 정수(예: `-500`)를 넣으면 크레딧 잔고(과금된 러너 1초 = 1)가 이 값 이하인 계정의 새 빌드는 대기열 맨 뒤 |
| `OPENCI_CREDIT_REFUSE` | 선택, 기본 꺼짐. 0 이하 정수(예: `-1000`)를 넣으면 잔고가 이 값 이하인 계정의 새 빌드 거절(PR에는 안내가 담긴 중립 체크). 진행 중 빌드는 끝까지. `OPENCI_CREDIT_BACK_OF_QUEUE`보다 클 수 없다 |
| `OPENCI_DISPATCH_LANES` | 선택, 기본 `3`, 1~40. 동시에 발주해 둘 수 있는 미완료 주문(디스패치 레인) 수. 하루 지출 상한은 모든 레인이 합쳐서 나눠 쓴다. GitHub 확인은 5초마다 ETag로 하므로 바뀐 것이 없으면 시간당 5,000회 한도를 쓰지 않는다. 실행 한 건에 7~8회가 든다. 실제로 동시에 도는 기기 수보다 크게 두지 않는다. 넘친 주문은 10분 안에 시작하지 못해 취소된다. 40이 끝인 이유: fishbowl의 주문 목록은 계정의 최신 50개뿐이라, 한 번에 그보다 많이 내면 목록에 한 번도 안 보인 주문의 번호를 알 수 없다. 라벨(runs-on) 주문도 같은 50개를 나눠 쓴다 |
| `OPENCI_USER_CONCURRENCY` | 선택. `사용자id:개수`를 쉼표로 나열(예: `4:3`, 개수 1~40, 중복·형식 오류는 시작 거부). 목록에 없는 계정은 동시 1개. 실행 중인 run과 발주된 미완료 주문을 함께 센다 |
| `OPENCI_UNMATCHED_RESULTS_PER_DAY` | 선택, 기본 `3`, 0~9999. 주문 없이 끝난 job의 결과(요금 0)를 한 계정에 24시간 동안 보여 주는 횟수. 넘으면 `No matching runner job.` 오류로 닫는다 |
| `OPENCI_CONTRIB_KEY_FILE` | 선택. fishbowl openci 계정의 **read 범위** 키 파일. 있을 때만 10분마다 판매자 기여를 적립(발주용 buyer 키는 이 API에서 403) |
| `OPENCI_BIGGER_RUNNER_LABEL` | 선택. 디스크가 큰 러너만 받는 `runs-on` 라벨 하나. 있으면 러너가 서명한 보고에서 디스크 부족을 알린 첫 실행을 무과금 `error`로 끝내고 같은 커밋을 한 번만 이 라벨로 다시 넣으며, 그 저장소의 다음 실행부터는 처음부터 이 라벨로 발주한다. 큰 러너로 보낸 실행(재시도와 이후 실행)은 통과·시험 실패·디스크 부족 어느 쪽으로 끝나도 쓴 시간만큼 청구하고, 우리 쪽 오류는 청구하지 않는다. 첫 부족인지는 결과 시점의 저장소 상태가 아니라 그 실행을 보낸 러너(`fish_orders.bigger`)로 정한다. `openci-runs`의 `ci.yml`에 `runner_label` 입력이 게시된 뒤에만 설정한다(없으면 GitHub이 422로 거절). `visibility` 입력은 설정 없이 늘 보내므로, 그 입력이 게시된 뒤에만 이 서버를 배포하고 그 입력이 없는 게시본으로 되돌리기 전에 서버를 먼저 되돌린다 |
| `OPENCI_WORKER_TOKEN` / `_FILE` | 워커 Bearer 토큰, 32자 이상 |
| `GITHUB_APP_ID`, `GITHUB_CLIENT_ID`, `GITHUB_APP_SLUG` | GitHub App 값 |
| `GITHUB_CLIENT_SECRET` / `_FILE` | OAuth client secret |
| `GITHUB_PRIVATE_KEY` / `_FILE` | App 개인키 PEM |
| `GITHUB_WEBHOOK_SECRET` / `_FILE` | 웹훅 비밀값 |
| `OPENCI_RUNNERS_APP_ID`, `OPENCI_RUNNERS_SLUG`, `OPENCI_RUNNERS_PRIVATE_KEY` / `_FILE`, `OPENCI_RUNNERS_WEBHOOK_SECRET` / `_FILE` | 선택. 두 번째 GitHub App "OpenCI Runners"([아래](#runs-on-라벨jit-러너)). 네 값이 모두 있어야 켜지고, 일부만 있으면 시작하지 않는다. 예전 `OPENCI_RUNNERS_GROUP_ID`는 없어졌고 남아 있어도 무시한다. 러너 그룹은 조직마다 앱이 `OpenCI`를 찾거나 만든다(기본 그룹 1은 쓰지 않는다). 없으면 runs-on 라벨 경로가 꺼지고 대시보드 카드는 "곧 열려요"만 보여 준다 |
| `OPENCI_PORT` | 기본 `8787` (항상 127.0.0.1) |
| `OPENCI_DB` | 기본 `data/openci.sqlite`. 부모 디렉터리는 자동 생성 |

## 설치 순서와 경로

```sh
sudo install -d -m 750 -o openci -g openci /etc/openci /var/lib/openci
openssl rand -hex 32 | sudo tee /etc/openci/worker-token >/dev/null
openssl rand -hex 32 | sudo tee /etc/openci/webhook-secret >/dev/null
# GitHub 에서 받은 파일을 아래 경로에 둔다.
#   /etc/openci/github-app.pem        (App 개인키)
#   /etc/openci/client-secret         (OAuth client secret)
sudo chown openci:openci /etc/openci/* && sudo chmod 600 /etc/openci/*
```

`/etc/openci/control.env` (서비스 전용, 0600):

```sh
OPENCI_ORIGIN=https://openci.network
OPENCI_ALLOWLIST=owner/go-repo:go
OPENCI_DB=/var/lib/openci/state.sqlite
OPENCI_WORKER_TOKEN_FILE=/etc/openci/worker-token
GITHUB_WEBHOOK_SECRET_FILE=/etc/openci/webhook-secret
GITHUB_PRIVATE_KEY_FILE=/etc/openci/github-app.pem
GITHUB_CLIENT_SECRET_FILE=/etc/openci/client-secret
GITHUB_APP_ID=...
GITHUB_CLIENT_ID=...
GITHUB_APP_SLUG=...
```

실제 설치 기준은 [운영 유닛](../ops/openci.service)입니다. 이 서버에는 워커를 설치하지 않습니다. 로그인 세션은 DB에 있어 제어부를 재시작해도 유지됩니다. 세션이 만료되면 그 GitHub 토큰도 로그아웃과 같은 방식으로 보관해 폐기합니다. 다른 살아 있는 세션이 같은 토큰을 쓰면 그 세션이 끝날 때 폐기합니다.

## GitHub App 설정

- Callback URL: `$OPENCI_ORIGIN/auth/callback`. 사용자 토큰 만료(expiring user tokens)를 켠다.
- Webhook URL: `$OPENCI_ORIGIN/webhooks/github`, Secret은 위 webhook-secret.
- 권한: Repository — Metadata(read), Contents(read), Pull requests(read), Checks(read & write). Account — Email addresses(read). 이 앱은 runs-on 라벨(JIT 러너)에 쓰지 않으므로 권한을 늘리지 않는다(저장소 Administration을 요구하지 않는다).
- 이벤트: Pull request. 공개 저장소 모드에서는 Repository(비공개 전환·삭제·이전 감지)도 구독한다. Installation과 Installation repositories는 App에 항상 전달된다.
- 닫힌 모드에서는 사용자가 직접 저장소를 켜므로 App 설치를 승인된 저장소에만 한다. 공개 저장소 모드에서는 설치한 저장소의 관리자가 누구든 켤 수 있다.

## nginx

실제 경로는 [HTTPS 설정](../ops/openci-https.conf)을 참조합니다. `/app/`과 9개 언어의 `/<언어>/app/`(`/zh/`, `/ja/`, `/es/`, `/pt-br/`, `/ru/`, `/de/`, `/fr/`, `/ko/`)은 정적 앱이며 인증·API·웹훅·네 가지 워커 경로 및 상태 확인만 제어부로 전달합니다. 인증 콜백의 쿼리 문자열을 접근 기록에 남기지 않습니다.

## 엔드포인트

UI(세션 쿠키 `__Host-openci_sid_<값>`, POST는 같은 origin JSON + `X-CSRF-Token`):

| 경로 | 설명 |
| --- | --- |
| `GET /auth/github?lang=en\|zh\|ja\|es\|pt-br\|ru\|de\|fr\|ko&next=/app/...` | PKCE 로그인 시작. `lang`은 9개 언어 코드 중 하나이며, `next`는 지원 언어의 `/app`·`/<언어>/app`과 실행 하위 경로만 허용 |
| `GET /auth/callback` | 로그인 완료 후 `next`로 302. 실패 시 `next?login_error=state\|denied\|failed\|busy` |
| `GET /api/me` | `{ready, loggedIn, email?, csrf?, installUrl?, workerOnline, publicRepos, paused, error?}` (`publicRepos`·`paused`는 로그인 없이도 항상 불리언) |
| `POST /api/logout`, `POST /api/delete-account` | 세션을 끝내고 GitHub 토큰을 폐기한다. 다른 살아 있는 세션이 같은 토큰을 쓰면 남겨 두고 그 세션이 끝날 때 폐기한다. 삭제는 이메일·세션·저장소 활성화를 지우고 진행 중 실행을 취소. GitHub 토큰은 세션·계정 삭제와 한 트랜잭션으로 암호화해 보관한 뒤 폐기하고, 폐기되면 지운다. 실패하면 간격을 늘려 가며(1분~1시간) 재시도하고 7일 뒤 버리며, 응답에 `revocation:"pending"`과 안내 `message`를 붙인다 |
| `GET /api/repos` | `{repos:[{id, fullName, defaultBranch, approved, enabled, pushedAt?}], accounts:[{login, org, suspended, appUrl, runners, runnersUrl}]}`. `pushedAt`은 GitHub가 제공하는 마지막 푸시 시각(UTC ms)이고 없으면 생략된다. `accounts`는 콘솔의 조직 카드용이며 `appUrl`·`runnersUrl`은 해당 설치가 없으면 `null`, `runners`는 조직에 OpenCI Runners 설치가 있으면 true다. `enabled`는 추가 필드, `approved`는 공개 모드에서 모두 true |
| `POST /api/repos` `{repoId}` | 승인된 저장소 활성화 → `{repo}`. GitHub에서 관리자·설치·공개 여부를 다시 확인하며, 설치가 철회됐거나 비공개면 409 |
| `POST /api/runs` `{repoId}` | 기본 브랜치 실행 등록 → 201 `{run}` (이미 같은 SHA가 대기/실행 중이면 200과 기존 run. 그 run에 다른 명령이 있으면 409). 정지 중이면 503 |
| `GET /api/runs`, `GET /api/runs/:id` | `{runs}`(로그 없음), `{run}`(로그 포함). 실행에 요청한 ref/브랜치가 있으면 `ref`가 붙는다(브랜치 이름, 수동·기본 브랜치 API 실행은 기본 브랜치, sha를 직접 준 실행·PR·JIT 실행에는 없음). 테스트를 못 찾아 끝난 run(`no-tests:`로 시작하는 로그·러너 메모)에는 `noTests:true`가 붙는다(상태는 그대로 `error`). 요금이 있는 `error` run에는 `billedSeconds`가 붙는다 |
| `GET /api/tokens` | `{tokens:[{id, name, hint, createdAt, lastUsedAt}]}`. 토큰 원문은 없다 |
| `POST /api/tokens` `{name?}` | 개인 API 토큰 생성 → 201 `{token:"oci_"+base62 32자, id, name, hint, createdAt, lastUsedAt}`. **원문은 이 응답에서 한 번만** 나온다(서버에는 sha256만 저장). 사용자당 활성 5개, 넘으면 409 |
| `DELETE /api/tokens/:id` | 내 토큰 폐기(즉시 무효) → 200 `{ok:true}`, 없거나 남의 것이면 404. 이 버전은 번호를 다시 쓰지 않으므로 이미 폐기한 번호는 404다 |
| `GET /healthz` | `{ok:true}` |

개인 API 토큰(`Authorization: Bearer oci_...`, CSRF·Origin 불필요, 토큰당 분당 30회 → 429). 헤더가 있으면 세션 쿠키로 되돌아가지 않고 토큰만 본다(없거나 폐기된 토큰은 401 + `WWW-Authenticate: Bearer`):

| 경로 | 설명 |
| --- | --- |
| `POST /api/runs` `{repo:"owner/name", sha?, branch?, command?}` | 내가 켠 저장소(`enabled_by`가 나, 승인·활성)만 가능, 아니면 403. `sha`(40자리 hex)와 `branch`는 함께 못 쓰고, 둘 다 없으면 기본 브랜치. `branch`를 주면 그 브랜치 이름이 실행의 `ref`로 기록된다. 설치 토큰으로 GitHub에서 커밋을 확인한다. `command`는 NUL 없이 4096바이트 이하이고 `runs.command`에 저장(공백뿐이면 없음). **명령은 공개 실행 로그에 보이므로 비밀값을 적으면 안 된다**(화면의 API 토큰 칸에도 안내한다). PR 웹훅과 같은 한도·같은 대기열이며 `pr`은 NULL. 201 `{id, url}`. 같은 커밋의 진행 중 run이 같은 명령이면 200으로 그 run을, 명령이 다르면 409 |
| `GET /api/runs/:id` | 내 run의 `{status, exitCode, log, startedAt, finishedAt}`(+테스트를 못 찾았으면 `noTests:true`). `exitCode`는 통과 0, 그 밖에는 알 수 없어 `null`. `log`는 저장된 정리된 로그 |

오류는 항상 `{error}`. 상태 코드: 400 입력, 401 로그인, 403 CSRF·Origin·미승인, 404, 409(설치 철회·비공개 포함), 413, 415, 429 할당량·제출 제한·컴퓨트 한도, 502 GitHub 실패, 503 운영 정지.

GitHub: `POST /webhooks/github`는 서명(`X-Hub-Signature-256`)과 `X-GitHub-Delivery` 중복을 확인한다. `pull_request`의 opened/reopened/synchronize/ready_for_review만 처리하고, 같은 저장소 PR(포크 제외)·승인+활성화된 저장소일 때만 SHA를 재확인해 등록한다. closed는 대기·실행 중 run을 취소한다. 같은 SHA의 진행 중 run에 다른 명령이 있으면 `{ignored:"conflict"}`로 답한다. 처리 중 GitHub 장애가 나면 502와 함께 delivery를 풀어 재전송을 허용한다. 설치 철회·비공개 전환은 GitHub 장애가 아니므로 재전송 없이 `{ignored:"unavailable"}`로 닫는다. `installation`(deleted·suspend), `installation_repositories`(removed), `repository`(privatized·deleted·transferred) 서명 이벤트는 해당 저장소의 활성화를 풀고 대기·실행 중 run을 취소한다(실행 중은 다음 하트비트에 409).

워커(`Authorization: Bearer <worker token>`):

| 경로 | 요청 → 응답 |
| --- | --- |
| `POST /internal/claim` `{}`, `{repo,sha}` 또는 `{repo,prOnly:true}` | 204 일치하는 대기 없음, 200 `{id, lease, repo, sha, timeoutSec}`. `{}`는 기존 전체 큐, 나머지는 정확한 커밋 또는 해당 저장소 PR에만 임대 |
| `POST /internal/heartbeat` `{id, lease}` | 200 `{ok:true}`, 리스가 무효·취소·정지면 409(워커는 즉시 중단) |
| `POST /internal/complete` `{id, lease, status:"passed"\|"failed"\|"error", log}` | 200 `{ok:true}`(같은 결과 재전송도 200), 무효면 409. `log`는 1,000,000자 이하 |
| `POST /internal/release` `{id, lease}` | 200 `{ok:true}`(이미 대기 중이고 남은 시도가 없는 run도 200), 무효면 409. 작업을 시작하지 않은 claim을 대기로 되돌리고 시도 횟수·컴퓨트를 차감하지 않는다. 리스가 만료된 뒤 온 반납은 409이고 그 시도와 컴퓨트는 그대로 남는다 |

## 동작 규칙

- 작업 최대 600초(+30초 보고 유예). 리스 60초, 하트비트는 20초마다. 리스가 끊긴 작업은 한 번만 재큐잉하고 두 번째는 `error`로 닫는다. 작업 전에 워커가 반납한 claim은 리스 만료를 기다리지 않고 바로 대기로 돌아가며 시도·컴퓨트를 차감하지 않는다.
- 로그는 ANSI·제어문자 제거, 토큰·개인키·서버 비밀값 마스킹, 64,000자로 절단하며 종료 7일 뒤 삭제한다.
- 실행 하나에 체크는 하나다. 서버는 DB의 `runs.check_lease_until`로 체크를 맡은 뒤에만 GitHub에 보내므로, 이 규칙을 아는 서버끼리는 배포 중 함께 돌아도 둘 다 만들거나 옛 상태로 덮지 않는다. 규칙을 모르는 이전 버전(#583 전)과 함께 돌면 그 서버의 늦은 요청이 끝난 체크를 되돌리거나 중복을 남길 수 있으므로, 그 버전에서 올리거나 그 버전으로 되돌릴 때는 돌던 서버를 완전히 멈춘 뒤 다음 서버를 켠다. 맡은 서버가 죽으면 150초 뒤 다른 서버가 이어받는다. 만들기 전에 같은 커밋의 `OpenCI` 체크에서 `external_id`가 이 실행인 것을 찾아 이어 쓰고, 결과를 보낼 때 이 실행의 끝나지 않은 다른 체크도 함께 끝낸다. 그 정리만 실패하면 보낸 결과는 저장하고, 정리만 따로 다시 시도한다(결과와 별도로 10번까지). 한 번의 정리는 60초가 지나면 새 요청을 시작하지 않고 남은 것을 다음 시도로 넘겨, 맡은 150초를 넘기지 않는다.
- 체크 상태: queued → in_progress → success(passed) / failure(failed) / neutral(error) / cancelled. 요약은 GitHub 한도(65,535)를 넘지 않게 60,000바이트와 200줄까지만 보내고, 들어가지 않는 줄은 통째로 뺀 뒤 끝에 `…`를 붙인다. 통과한 run은 시험을 1개 이상 셌거나 돌리지 않은 job이 없으면 success다. 시험을 세지 못했고 돌리지 않은 job도 있으면 neutral이다(#560). 색과 관계없이 일부 job만 돌렸으면 제목에 `Ran 1 of 12 jobs`를, 통과했는데 시험을 세지 못했으면 `No test results found in the log`를 적고, 설명에 돌리지 않은 job을 적는다. 러너가 범위를 보내지 않은 run(명령을 돌린 run)은 작업이 같은 모양의 줄을 찍어도 범위로 읽지 않는다. 저장할 때 막으므로, 이 규칙이 없던 서버가 저장한 로그에는 적용되지 않는다. 대시보드, 실행 상세, 활동 목록도 응답의 `coverage`로 같은 내용을 보여 주고, 공개 활동 목록에는 저장소가 지은 job 이름을 빼고 수만 싣는다. 로그가 7일 뒤 지워지면 화면의 이 표시도 없어진다(러너가 보고서의 `scope` 항목으로 보내고, 제어부가 가리고 자른 로그 뒤에 줄로 붙여 저장한다. 항목이 있는데 읽지 못하면 neutral이다. 항목을 보내지 않는 러너, 곧 #562 이전 게시본의 run에는 범위 표시가 전혀 없어, 일부 job만 돌린 통과도 그냥 success다). 돌린 job이 실패하면 failure 그대로다(코드 탓이 아니라는 증거가 있으면 neutral, 아래 `neutral_reason`). 저장소나 호출자가 명령을 직접 정한 run은 종료 코드대로다. 돌릴 것을 찾지 못한 run(`no-tests:`)은 neutral이고 제목이 `No tests found`다. 배포·게시 job밖에 없어 돌리지 않았다고 러너가 적은 run은 제목이 `Nothing to run but deploy jobs`이며, 설명은 러너의 글이 아니라 정해진 말이다. **neutral도 GitHub 필수 검사는 통과로 친다**(2026-12-22 관리자까지 적용한 보호 브랜치에서 확인: neutral이 되자 병합 상태가 BLOCKED에서 CLEAN으로 바뀜). 필수 검사로 전체 CI를 대신할 수 없다. GitHub 쓰기가 실패하면 지수 백오프로 최대 10회 재시도한다. 재시도 예산은 지금 단계의 것이며, 상태(=단계)가 바뀌는 순간 새 예산으로 다시 시작한다(`runs_check_reset` 트리거).
- **과금**: `error`로 끝난 실행은 원칙적으로 크레딧을 차감하지 않는다. 다만 러너가 테스트 판정(`passed`/`failed`)을 냈거나 러너 스스로 메모리 한도(`limit === "memory"`)를 관측했으면 실제로 돌린 초를 청구한다. 메모리 한도로 끝난 실행은 화면·검사가 회색 "더 큰 러너가 필요함"으로 남아도 그 초는 사용자 몫이다. 안내는 실제로 청구한 초가 있으면 요금이 나왔다고, 0이면 차감되지 않았다고 적는다. `nested-userns`, 준비·내려받기 실패 같은 우리 쪽 장애, 시작하지 못한 작업은 차감하지 않는다. `limit` 값이 없는 옛 러너의 보고는 예전과 같이 처리하고, 이미 끝난 과거 실행의 장부는 다시 계산하지 않는다.
- **주문이 없는 job**: GitHub가 job을 다른 주문의 러너에 주면 이 실행의 주문이 fishbowl에 없다. 발주 뒤 120초까지 주문을 기다리고, 그 뒤에도 없으면 러너의 `passed`·`failed` 보고를 그대로 결과로 보여 주고 0으로 닫는다(늦게 온 주문은 요금을 바꾸지 않는다). 이런 결과는 한 계정에 24시간 동안 3번까지다(`OPENCI_UNMATCHED_RESULTS_PER_DAY`, 삭제하고 다시 만든 계정도 이어서 센다). 넘었거나 그런 보고가 없으면 `No matching runner job.` 오류이고, 보고된 판정 없이 발주 뒤 9분이 지났으면 취소다. 러너가 job을 돌렸으면 어떻게 닫히든 예약금을 돌려놓고(`charged_uusd = 0`), GitHub job의 시작과 끝을 하루 계산 한도에 한 번 센다. 이 한도는 기본 설정에서 꺼져 있다.
- 할당량(기본값, `config.ts`의 `DEFAULT_LIMITS`): 계정 동시 2·최근 1시간 10·최근 24시간 30, 저장소 동시 3·최근 24시간 60. PR 검사도 저장소를 활성화한 계정의 예산을 사용합니다.
- 계정은 GitHub 계정 번호(`users.github_id`)로만 찾는다. 이메일은 표시와 판매자 크레딧 연결에만 쓰며, 바뀌면 다음 로그인 때 따라 바뀐다. 같은 이메일을 다른 GitHub 계정이 인증하면 새 계정이 되고, 이전 계정은 데이터를 그대로 두고 이메일만 비운다(`moved <id>`). 번호가 없는 옛 행은 어떤 로그인에도 연결하지 않는다. 세션은 DB의 `sessions` 테이블에 8시간 보관하고 재시작해도 유지된다. 쿠키 값은 sha256만 저장하고, OAuth 사용자 토큰과 CSRF 값은 앱 client secret에서 뽑은 키로 암호화한다(AES-256-GCM). client secret을 바꾸면 기존 세션은 모두 로그아웃된다. 계정을 삭제하면 세션이 함께 지워지고 GitHub 토큰은 폐기된다(다른 살아 있는 세션이 같은 토큰을 쓰면 그 세션이 끝날 때 폐기). 같은 브라우저에서 다시 로그인하면 이전 세션은 끝나고, 다른 기기의 세션은 그대로다. 브라우저는 로그인을 시작할 때 주는 무작위 쿠키(`__Host-openci_browser_<값>`, 세션보다 10분 길게)로 구분하고 DB에는 sha256만 둔다. 로그인이 끝나기 전에 같은 브라우저에서 로그인을 새로 시작하거나 로그아웃하면 먼저 것은 세션을 만들지 않는다. 세션마다 쿠키 이름이 달라 늦게 온 응답이 새 세션의 쿠키를 바꾸지 못한다. 이전 버전이 준 `__Host-openci_sid` 쿠키도 받는다. 계정 삭제 뒤에도 저장소·실행 메타데이터는 남고, 로그는 종료 7일 뒤 정리한다. 로그에 개인정보를 출력하지 않는다.

## 공개 저장소 모드(옵트인)

`OPENCI_PUBLIC_REPOS=1`일 때만 켜지며 기본은 닫힘입니다. 켜면 허용 목록 대신 GitHub 확인으로 저장소를 받습니다.

- **활성화**: GitHub 로그인한 사용자가 App 설치 범위의 공개 저장소 관리자(`permissions.admin`)임을 사용자 토큰으로 확인한 뒤, 설치 토큰 발급과 저장소 공개 여부를 한 번 더 확인합니다(`resolve`). 포크로 만든 저장소도 소유자가 관리자면 허용합니다. 비공개·미설치·관리자 아님은 거부(404/409)합니다. 확인을 기다리는 동안 철회 웹훅이 저장소·설치를 닫으면 활성화하지 않고 409로 답합니다.
- **PR**: 서명된 웹훅이고 PR의 head·base 저장소가 모두 웹훅 저장소와 같은 id일 때만 실행합니다. 다른 저장소(포크)에서 온 head는 항상 무시합니다. 서명 없는 요청은 401입니다. 저장소는 이름이 아니라 서명된 payload의 id로 식별합니다. 이름이 바뀌면 GitHub API에 물어 받은 이름을 따르고, payload의 이름은 저장하지 않습니다. 확인에 실패하면 기록해 두고 다시 묻습니다. 허용 목록 모드는 이름 기준이라 목록에 없는 이름으로는 계속 실행하지 않습니다. PR 닫힘은 어떤 이름으로 와도 기록합니다. 웹훅은 순서가 바뀌어 올 수 있으므로 닫힘과 열림의 순서는 GitHub이 적은 시각으로 정합니다. 닫힘보다 늦은 시각에 열려 있던 PR이면 늦게 온 닫힘을 무시하고, 같은 초이거나 시각을 모르면 닫힘을 적용합니다. GitHub의 답이 지금까지 본 열림이나 닫힘보다 오래된 것이면 그 답 대신 본 것 중 가장 늦은 상태와 head를 따릅니다.
- **한도**(`config.ts`의 `PUBLIC_LIMITS`, 이 모드에서만 적용. 닫힌 모드의 600초·기존 한도는 그대로):
  - 작업 한 건 최대 10800초(180분). 작업 시작 시 `timeoutSec`을 `min(10800, 남은 초)`로 줄여 내려보냅니다. 하루 돈 상한에는 작업 한 건의 최악 비용 `(작업 초 + 60초) x 지금 고를 수 있는 최고 초당 단가`를 예약한다(온라인이고 저장소 조건의 tier·시간당 가격 상한에 맞는 매물 중 최고 `rate_uusd_per_sec`). 맞는 매물이 없으면 예약하지 않고 매물을 기다린다. 기기가 정해지면 예약을 그 기기의 값으로 고치고, 끝나면 실제 청구액으로 바꾼다. 기다리는 이유는 `fish_orders.capacity_limited`에 `1`(맞는 기기가 없음, `capacityLimited`)과 `2`(우리 쪽 한도, `startsLimited`)로 나눠 적으며, 금액과 상한은 손님에게 보이지 않는다. 상한에 닿으면 서버 로그에 한 줄을 남긴다. 예: 180분 x 2 uusd/s 는 약 $0.02.
  - 계정당 동시에 실행되는 작업 1건. 넘친 실행은 버리지 않고 줄을 세웁니다. 대기 중인 체크에는 줄에 섰을 때 앞에 있던 실행 수와 계정당 동시 실행 수를 보입니다. 끝나지 않은 실행은 계정당 200건(`MAX_WAITING`)까지이고(동시 실행 수를 늘려 준 계정은 그만큼 더), 넘으면 그 커밋의 체크에 이유(`fish_orders.close_reason = 'queue-full'`)와 다시 넣는 방법을 적습니다. PR의 새 커밋은 그 PR의 옛 대기를 대신합니다. 자리는 가장 오래전에 발주한 계정부터 번갈아 받습니다. 하루(`MAX_WAIT_MS`) 동안 차례가 오지 않은 실행은 이유(`waited-too-long`)를 남기고 끝냅니다. 같은 계정의 다음 작업은 앞 작업이 끝날 때까지 `/internal/claim`에서 건너뜁니다. 다른 계정은 막지 않습니다.
  - 계정별 시간당·일별 생성 횟수, 24시간 롤링 컴퓨트, 저장소별 일별 생성 횟수, 제출 횟수 제한은 없다(`Infinity`). 남은 컴퓨트가 1초 미만이면 등록은 429, 이미 대기 중이던 run은 claim 때 `error`(로그 `The daily compute budget is used up.`)로 닫지만 공개 기본값에서는 이 한도를 켜지 않는다. 실제 지출은 fishbowl 하루 상한(`spendPolicy`, 기본 $5)과 작업당 10800초 제한이 막는다.
  - **코드 탓이 아닌 실패의 이유**: 러너가 증거를 들어 코드 탓이 아니라고 한 실패(체크는 neutral, 실행은 `failed`)는 `fish_orders.neutral_reason`에 코드로 남긴다: `missing-setup`(러너가 빠뜨린 준비 단계의 프로그램이 없음), `missing-secret`(secret 없이 돈 단계가 실패), `other`(새 러너의 다른 이유). 체크를 neutral로 할지는 이 칸만 보고 정한다. 로그의 글은 작업이 흉내 낼 수 있어 설명에만 쓴다. 로그가 7일 뒤 지워져도 남는다. 요금은 바꾸지 않고 환불도 자동으로 하지 않는다. 찾기: `SELECT r.id, r.repo, r.sha, o.seconds, o.neutral_reason FROM fish_orders o JOIN runs r ON r.id = o.run_id WHERE o.neutral_reason IS NOT NULL ORDER BY r.finished_at`.
  - **우리 쪽 사정으로 닫은 이유**: 어항 주문이 있는 실행을 러너의 오류 보고 없이 `error`로 닫으면 `fish_orders.close_reason`에 코드로 남긴다: `not-placed`(주문이 거절됐거나 기기가 시작하지 않았고 러너 보고도 없음), `not-accepted`(러너는 통과로 보고했지만 주문이나 GitHub 작업의 결과가 성공이 아님), `not-confirmed`(그 밖의 모든 경우: 러너 보고가 없거나 읽을 수 없음, 주문의 끝을 확인하지 못함, 러너의 실패·오류 보고가 주문이나 GitHub 작업의 끝과 맞지 않음). 코드가 있으면 화면과 체크는 그 정해진 문장과 요금 여부만 보여 주고 작업의 로그는 이유로 쓰지 않는다. 시작한 주문에서 러너가 알린 오류, 그리고 주문을 만들거나 맞추기 전에 닫은 실행(공개 확인 실패, 발주 확인 안 됨, GitHub 실행이 사라짐, 맞는 주문 없음, 하루 한도, OpenCI Runners 앱의 작업)은 코드가 없고 지금처럼 한 줄 안내를 보여 준다. 어항이 준 이유 글은 기기나 우리 설정을 담을 수 있어 저장하지도 보여 주지도 않는다. 요금은 바꾸지 않는다.
  - **제때 시작하지 못한 실행**: 발주 뒤 9분 안에 기기를 받지 못해 취소한 실행은 상태를 `cancelled`로 두고 코드만 남긴다. GitHub가 그 워크플로 실행이 끝났다고 답했고 job이 돌았다는 흔적(보고, 실행 시간, 초, 금액)이 없으면, 같은 커밋을 같은 트랜잭션에서 한 번만 다시 넣고 `requeued`를 남긴다(`FishLedger.retryUnstarted`). 끝난 GitHub job은 다시 돌 수 없으므로 두 번 돌거나 두 번 청구되지 않는다. 이미 한 번 다시 넣은 커밋이거나 GitHub가 끝을 확인해 주지 않으면 다시 넣지 않고 `not-started`를 남긴다. 새 커밋·닫힌 PR·꺼진 저장소의 대기 실행은 그 전에 취소되므로 다시 들어가지 않으며, 정지 스위치로 닫을 때와 작업 실행도 다시 넣지 않는다. 이전 버전의 서버는 이 두 코드를 보여 주지 않을 뿐 그대로 돈다.
  - **디스크 부족 과금**: 디스크 부족은 러너가 서명한 보고(`OPENCI_REPORT`)의 러너 메모에서만 판정한다. 통과로 보고한 실행의 로그는 작업의 출력이라 보지 않는다. 보통 러너로 보낸 첫 디스크 부족 실행은 0이고 같은 커밋을 큰 러너로 한 번 다시 넣는다. 큰 러너로 보낸 실행(재시도, 또는 이미 큰 러너로 보내는 저장소의 실행)은 통과·시험 실패·디스크 부족 모두 실제로 쓴 초를 청구한다. 우리 쪽 오류(러너 유실, 배정 실패, 취소 경합, 시작 못 함)는 0이다. 공개로 확인하지 않고 보낸 실행(`fish_orders.not_public = 1`)은 러너가 디스크로 옮기지 않고 메모리에 두므로, 큰 러너에서 공간이 모자라도 청구하지 않는다(통과·시험 실패는 똑같이 청구하고, 쓴 시간은 하루 계산 한도에 센다). 지금 서버는 이런 실행을 보내지 않는다. 즉 `error`로 끝나도 `tests_ran = 1`(테스트 판정·메모리 한도) 또는 `disk_billed = 1`(큰 러너 디스크 부족)이면 초를 청구한다. 어느 쪽인지는 정산 시점의 저장소 상태가 아니라 그 실행의 주문이 큰 러너로 나갔는지(`fish_orders.bigger`)로 정해 `fish_orders.disk_billed`에 한 번만 남기며, 동시에 도는 실행이나 늦게 온 보고가 이미 정한 요금을 바꾸지 않는다. 화면·검사 안내·환불 가드·크레딧 합계는 `tests_ran`과 `disk_billed`를 모두 과금된 `error`로 본다.
  - 저장소마다 따로 세는 활성 한도는 없다. 대기는 위의 계정 한도만 본다.
- **컴퓨트 계산**: 실행 시도 한 번이 `attempts` 표의 한 행입니다. 작업 전 반납(`/internal/release`)은 열린 시도 행을 지우고 시도 횟수를 되돌려 장부에 남기지 않습니다. 종료 시각은 `runs.status`가 `running`을 벗어날 때 DB 트리거가 채웁니다. 정상·실패 종료와 취소는 그 시각까지, 리스가 끊겨 재큐잉·만료된 시도는 리스 만료 시각까지 계산하며, 모든 시도는 부여된 `limit_ms`로 잘라 셉니다. 그래서 재시도·만료·취소도 같은 장부로 공평하게 줄어듭니다. 24시간 창 밖으로 나간 부분만큼 다시 돌려받습니다.

## runs-on 라벨(JIT 러너)

사용자가 워크플로의 `runs-on: ubuntu-latest`를 `runs-on: openci-2vcpu`(`openci-4vcpu`, `openci-8vcpu`)로 바꾸면 GitHub가 보내는 `workflow_job` 웹훅이 run 하나(`runs.source = 'jit'`, `gh_job_id`, `runner_label`, `gh_install`)가 된다. `OPENCI_FISHBOWL_ONLY=1`일 때만 받는다. GitHub Checks는 쓰지 않는다(job 결과는 GitHub가 직접 보여 준다).

**별도 앱 "OpenCI Runners"**: 메인 앱(OpenCI Network)은 권한을 늘리지 않고 JIT에도 쓰지 않는다. JIT는 선택 사항인 두 번째 GitHub App이 맡고, **조직 전용**이다.

- 권한: Organization — Self-hosted runners(write). Repository — Actions(read), Metadata(read). 저장소 Administration은 없다. 이벤트: Workflow job(`installation`은 항상 전달된다). Callback·Setup URL은 쓰지 않는다(사용자 로그인은 메인 앱이 한다).
- Webhook URL: `$OPENCI_ORIGIN/webhooks/runners`, Secret은 `OPENCI_RUNNERS_WEBHOOK_SECRET`. 메인 앱의 `/webhooks/github`와 서명 검증기가 따로라 한쪽 비밀값으로 다른 쪽을 열 수 없다. 서명·`X-GitHub-Delivery` 중복 확인은 PR 웹훅과 같다.
- `installation` 이벤트(created)의 조직과 설치한 GitHub 계정(sender)을 `runner_installs`에 적는다. 그 계정의 github_id(로그인 때 `GET /user`로 받아 `users.github_id`에 저장, 한 사용자에 하나이고 바뀌지 않는다)와 같은 사용자가 조직 job의 크레딧·동시 1건 한도를 진다. 앱을 지우거나(deleted) 정지(suspend)하면 대기·실행 중인 JIT run을 모두 `cancelled`로 닫는다(정지된 설치는 GitHub가 모든 토큰 요청에 403을 돌려주므로 진행 중 주문을 정산할 수 없기 때문이다).

- **비밀값**: 사용자 워크플로가 적힌 그대로 돌기 때문에, 그 job이 쓰는 GitHub secrets를 GitHub가 실행 기기로 전달한다(`pull_request` 이벤트의 포크 PR에는 주지 않지만, [`pull_request_target` 워크플로](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request_target)는 포크 PR에서도 받는다). 주문은 항상 `tier:"locked"`로 하고 Open 기기에는 보내지 않는다. OpenCI 서버는 이 비밀값을 받거나 저장하지 않는다.
  - Locked는 fishbowl이 Open보다 높은 신뢰 등급을 준 기기라는 뜻이다. 다른 사람이 운영하는 기기일 수 있고, **기기 운영자가 비밀값을 볼 가능성을 완전히 없애지는 못한다.** OpenCI는 등급 이름이 `locked`인지만 확인하고, 하드웨어 증명은 확인하지 않는다.
  - 권하는 방법: 꼭 필요한 비밀값만, 권한이 작고 바꾸기 쉬운 것으로 쓴다. 운영 배포 키처럼 새면 피해가 큰 값은 넣지 않는다.
- **접수**(`queued`): openci-* 라벨이 정확히 하나이고 알려진 라벨이며 `self-hosted`·`linux`·`x64` 외의 다른 라벨이 없는 job만 받는다. 알 수 없는 라벨·라벨 여러 개·맞출 수 없는 라벨은 `error` run으로 남기고 이유를 로그에 적는다. openci-* 라벨이 없는 job은 무시한다. 저장소는 조직 소유의 공개 저장소이고 허용 대상(공개 모드 또는 허용 목록)이어야 한다. 개인 계정 저장소의 job은 `{ignored:"personal"}`로 건드리지 않아 GitHub 대기열에 그대로 남고, 대시보드 카드가 "무료 GitHub 조직으로 옮기세요"라고 안내한다. Runners 앱 설치가 제거(deleted)된 설치의 job은 `{ignored:"install"}`로 무시해 run을 만들지 않아 대기 슬롯과 저장소 한도를 쓰지 않는다(설치 생성 웹훅보다 먼저 도착한 queued는 기존처럼 run을 만들고, 설치와 사용자가 연결되면 펌프가 진행한다). 설치 번호는 payload의 Runners 앱 설치 번호이며 `runs.gh_install`에 적는다(메인 앱의 `repos.installation_id`와 섞지 않는다. 대시보드에서 켜지 않은 저장소는 설치 번호 0인 꺼진 `repos` 행만 둔다). 설치자에 연결된 OpenCI 사용자가 없으면 run은 `queued`로 남고 로그에 이유("No OpenCI account is linked…")를 적을 뿐 주문하지 않으며, 그 사용자가 로그인하면 펌프가 사용자를 붙이고(`JitStore.adopt`) 진행한다. 포크 PR의 job도 기반 저장소 job이라 받는다(GitHub가 포크 PR에는 비밀값을 주지 않는다). 저장소당 대기·실행 중 JIT run은 10건까지다(`REPO_ACTIVE_LIMIT`). 넘은 job은 받지 않고 GitHub 대기열에 그대로 남는다. 그 저장소에는 이유를 적은 `error` run을 하루에 하나만 남기고, 나머지는 `{ignored:"quota"}`로 답한다.
- **발급**(`server/jit-pump.ts`, 5초마다): 대기 중인 run을 `GET /repos/{repo}/actions/jobs/{id}`로 다시 확인해(이미 다른 러너가 잡았거나 취소됐으면 `cancelled`) 일일 돈 상한에 job 한 건의 최악 비용(`(10800초 + 60초) x 온라인 Locked 매물 중 시간당 상한 안의 최고 초당 단가`)을 잡고(맞는 매물이 없으면 잡지 않고 기다린다), Runners 앱 설치 토큰으로 `POST /orgs/{org}/actions/runners/generate-jitconfig`(이름 `openci-<run UUID>`, `runner_group_id` = 조직마다 앱이 찾거나 만든 `OpenCI` 그룹의 번호, 라벨 하나, `work_folder` `_work`)로 일회용 러너를 만든 뒤 run 상태를 다시 읽는다. 러너를 만드는 동안 설치 정지·삭제 등으로 run이 더 이상 `queued`가 아니면 예약을 풀고 방금 만든 러너를 지우며 시작하지 않는다. 그 삭제가 실패하면 다음 틱에 다시 지운다. 그래야만 fishbowl `POST /api/v1/runner-jobs`(`tier:"locked"`, `maxSeconds` 10800, `ref` = run id, `maxUsdPerHour` = 정책, `minVcpu`·`minMemoryGiB` = 라벨 크기 하한)로 시작한다. `minVcpu`/`minMemoryGiB`는 `openci-2vcpu` 2/4, `openci-4vcpu` 4/8, `openci-8vcpu` 8/16이며 `openci-8vcpu`도 받아 8/16으로 주문한다. JIT 설정 문자열은 메모리에서 요청에만 쓰이고 DB·로그·오류 메시지에 남지 않는다. 같은 설치(조직) 또는 같은 사용자의 JIT 주문은 한 번에 하나, 돈 상한이나 fishbowl 용량 오류(402·409·429·503)에 막히면 run은 대기열에 남고 "용량 부족"으로 표시되며 30초 뒤 다시 시도한다. 다만 409 `no_capacity_for_size`(요청한 크기의 매물 없음)는 예약을 풀고 미사용 러너를 삭제한 뒤 재시도하지 않고 run을 회색 오류로 닫으며 크레딧을 차감하지 않는다. 그 러너 삭제가 실패하면 다음 틱에 다시 지운다. 응답을 잃은 시작은 다시 보내지 않고 `ref`로 목록에서 찾는다.
- **결과**: `in_progress` 웹훅이 `running`, `completed`의 `conclusion`이 `passed`(success)·`failed`(failure, timed_out)·`cancelled`·`error`(그 밖)를 정한다. 완료 웹훅이 오지 않았을 수 있으므로, 활성 runner job 이 `starting`/`running` 이고 run 이 아직 `queued`/`running` 이면 60초 간격으로 GitHub job 상태를 대조해 `completed` 면 웹훅 없이도 그 결과로 run 을 닫는다(일시적 GitHub 오류는 다음 간격에 다시 시도하고, `RepoUnavailableError` 로 확인된 영구 접근 불가는 오류로 닫고 멈춘다). 러너는 job을 아무거나 잡을 수 있어 runner_name(`openci-<id>`)으로 같은 설치의 run을 찾는다. 같은 저장소의 다른 JIT run이 대기 중인 job을 잡았으면 두 run의 job 번호·커밋 sha·라벨·로그·생성 시각·계정을 맞바꿔 각 커밋과 계정이 자기 job의 결과를 받게 한다(저장소·주문은 옮기지 않는다). 설치한 사람이 바뀌어 두 run의 계정이 다르면 결과와 로그는 job의 계정이 보고, 초와 동시 실행 자리는 러너를 발주한 계정(`fish_orders.payer`)이 진다. job의 계정이 아직 없으면 job이 끝나기 전에 로그인하면 `JitStore`가 붙인다. 그 계정이 삭제됐으면 `payer`는 0이고 초는 GitHub 계정 번호의 빚으로 남는다. 닫힌 run의 러너가 같은 저장소의 형제 job을 집으면 그 러너의 열린 주문을 실제 job의 run으로 옮기고(옮겨진 러너는 계속 `ref_run`의 이름으로 찾는다. 공급자 ref는 `ref_run`, 대기 행의 삭제 대기 러너는 `stale_runner`로 보존해 정리) 그 run을 running으로 추적한다. 펌프는 취소·오류로 닫힌 러너를 멈추기 전에 GitHub에서 같은 저장소·라벨 형제 job의 `runner_name`을 확인해 그 러너가 실행 중이면 같은 귀속 규칙을 적용하고 멈추지 않으며, 일시 오류면 이번 틱 정지를 건너뛰고 다음 틱에 다시 확인한다(정지 스위치·시간 초과 정지는 이 확인을 거치지 않는다). 다른 저장소의 job을 잡았거나 job의 run이 이미 닫혔으면 그 러너의 run을 `error`로 닫고, OpenCI job이 아닌 job(예: 일반 `self-hosted` job)을 잡았으면 그 job을 가로채지 않고 run을 `error`로 닫아 펌프가 러너를 멈춘다. 초·청구액은 fishbowl의 job 기록을 `fish_orders`(run_id 한 줄)에 적어 크레딧(`spentSql`)·일일 지출·활동 집계가 디스패치 주문과 같은 장부를 읽는다. 러너가 job 도중 죽으면 `error`이고 크레딧은 차감하지 않는다. `running`인데 열린 주문이 없는 run은 GitHub의 job 상태와 대조해, 끝났으면 닫고 아직 러너를 기다리면 대기열로 돌려 다시 발주한다. 이전 버전 서버는 `payer`를 모르므로, 함께 돌거나 되돌린 동안에는 바뀐 job의 초를 run의 계정에 센다. 이전 버전이 주문을 되돌리면 트리거가 `payer`를 비운다. job의 계정과 러너를 발주한 계정이 다른 주문이 있으면 트리거 `fish_payer_kept`가 이전 버전에서 두 계정의 삭제를 막는다(새 버전에서는 삭제된다). 정지 스위치가 켜지면 새 JIT 러너를 만들지 않고 실행 중인 job을 취소·중지한다.
- **정지**: GitHub가 러너에 다른 run의 job을 줄 수 있으므로, 닫힌 run의 러너는 `DELETE /orgs/{org}/actions/runners/{id}`로 등록을 먼저 지우고(이미 없으면 지운 것으로 본다) 지워진 뒤에만 fishbowl에 정지를 보낸다. 422(job을 도는 중)면 그 job이 닫힌 run 자신의 것일 때만 정지하고, 장애·시간 초과·한도 오류면 정지하지 않고 다음 틱에 다시 묻는다. 디스패치 run은 취소되면 GitHub 실행만 취소하고 주문은 정지하지 않는다. 러너는 job이 취소되면 스스로 끝나고, job을 받지 못한 러너는 fishbowl이 5분 뒤 끈다. 운영 정지 스위치와 작업 시간 상한을 넘긴 주문은 바로 정지한다.
- **러너 그룹**: 조직마다 앱이 이름이 `OpenCI`인 그룹을 찾거나 만든다(접근 "Only select repositories", "Allow public repositories" 켬). 기존 그룹이 모든 저장소에 열려 있거나 공개 저장소를 막고 있으면 그 형태로 고치고, `generate-jitconfig` 전에 job 저장소를 그 그룹에 넣는다. 조직 설정에서 지워져 저장소 추가가 404를 내면 한 번 다시 만들고, 사라진 조직·설치·저장소는 `RepoUnavailableError`로 남긴다. 그룹 번호는 프로세스 메모리에 조직별로 캐시한다. GitHub 기본 그룹(1)은 쓰지 않는다. JIT 러너는 GitHub가 자동으로 붙이는 `self-hosted`·`linux`·`x64` 라벨도 가지므로, 이 그룹에 넣은 저장소에는 OpenCI 라벨 외의 `self-hosted` job을 두지 않는다.
- **한계**: 공개 조직 저장소만 받는다(비공개 저장소와 개인 계정 저장소는 받지 않는다). `openci-2vcpu`·`openci-4vcpu`·`openci-8vcpu` 세 라벨을 모두 받고 크기 하한은 fishbowl의 `minVcpu`·`minMemoryGiB`에 따른다. 그 크기 매물이 없으면 409 `no_capacity_for_size`로 run이 회색 오류로 닫히고 크레딧은 차감하지 않는다.

## 운영 정지 스위치

`OPENCI_STOP_FILE` 경로에 파일을 만들면(`touch`) 서버를 재시작하지 않고 즉시 정지합니다. 파일을 지우면 풀립니다. `/api/me.paused`가 상태를 보여 줍니다. 요청마다 `existsSync`로 확인하며 경로를 읽을 수 없으면 정지가 아닌 것으로 봅니다.

- `POST /internal/claim`은 204만 돌려주고 대기 run은 그대로 남습니다.
- `POST /internal/heartbeat`은 실행 중이던 run을 `cancelled`로 바꾸고 409를 돌려줍니다. 체크도 cancelled로 갱신됩니다. 하트비트 전에 `complete`가 먼저 오면 그 결과는 받습니다.
- `POST /internal/release`는 실행 전 반납이므로 정지 중에도 run을 취소하지 않고 대기로 돌려놓습니다.
- `POST /api/runs`는 503, PR 웹훅은 `{ignored:"paused"}`로 새 run을 받지 않습니다(정지 중 무시한 웹훅은 재전송되지 않습니다).

## 병렬 작업(작업 실행)

커밋의 워크플로 작업을 작업마다 별도 실행으로 돌리는 순서·`needs`·한도·정산이 들어 있습니다. 아직 계획이나 작업 실행을 만드는 코드는 없으므로(다음 PR) 설정이 꺼져 있으면 지금 동작과 같습니다.

- 설정: `OPENCI_PARALLEL_REPOS`는 쉼표로 구분한 `owner/name` 목록이고 형식 오류는 시작을 거부합니다. 비어 있지 않으면 `OPENCI_DISPATCH_LANES` 기본값이 7이 됩니다(명시값 우선). `OPENCI_PARALLEL_ACCOUNT_JOBS`는 계정당 동시 작업 수(1~40, 기본 4)이며 `OPENCI_USER_CONCURRENCY` 예외가 그 값을 덮습니다. 작업 실행도 기존 레인과 하루 지출 상한을 함께 씁니다. 설정을 꺼도 이미 대기 중인 작업 실행은 계속 발주·동기화됩니다. 다음 작업은 대기열 뒤로 밀리는 계정 규칙 다음에 계정의 활성 실행 수가 적은 순서, 그다음 만든 순서로 고릅니다. 활성 실행은 설정이 켜져 있으면 모든 실행을, 꺼져 있으면 남은 작업 실행만 셉니다. 설정이 켜져 있으면 활성 실행 수가 같은 계정은 마지막으로 주문한 지 가장 오래된 계정(지난 하루에 주문이 없는 계정이 맨 먼저)부터 고르므로 레인 수가 1이어도 계정이 차례로 실행됩니다. 그래서 설정이 꺼져 있고 작업 실행이 없으면 만든 순서 그대로입니다.
- `commit_plans`: 저장소·커밋·PR·계정·이벤트 종류(`event`)와 PR 동작(`action`, 없을 수 있음)·base/head 브랜치·상태(`reading`, `ready`, `done`, `single`, `cancelled`)·읽기 재시도 횟수(`read_tries`)와 다음 시각(`read_next_at`)을 저장합니다. `commit_plans_active` 고유 부분 인덱스가 저장소+커밋마다 `reading` 또는 `ready` 계획을 하나만 허용합니다. 남은 작업이 없으면 `finishPlans`가 `ready`를 `done`으로 바꿔 같은 커밋을 다시 계획할 수 있습니다. PR이 닫히거나 새 커밋이 오면 같은 PR의 계획과 남은 작업을 취소하고, 같은 커밋을 쓰는 다른 PR이 있으면 계획과 실행의 `pr`을 그 PR에 넘깁니다. 저장소 비활성화·계정 삭제도 `reading`/`ready` 계획을 취소합니다.
- `commit_plan_prs`: 같은 커밋을 함께 쓰는 PR 목록입니다.
- `run_jobs`: 실행마다 `run_id`(기본 키), 계획(`plan_id`), 워크플로 파일(`workflow_file`), 작업 id(`job_id`), 정규화한 matrix JSON(`matrix`, 빈 값은 `{}`), 표시 이름(`name`), `needs` JSON 배열(`[]` 기본), 실행하지 않은 이유(`skip_reason`, 실행하면 NULL), 안정된 작업 키(`job_key`), 같은 계획에서 다시 펼친 횟수(`attempt`, 기본 1), 이벤트 종류(`event`, 기본 `pull_request`), 시험 수(`tests`, 모르면 NULL), 의존 작업 확인 결과(`needs_state`, NULL=아직 확인 안 함, `ready`=모든 의존 작업 통과, `waiting`=아직 통과할 수 있음)를 저장합니다. `needs = '[]'`인 작업은 확인하지 않습니다. `(plan_id, job_key, attempt)` 고유 인덱스가 같은 작업을 두 번 펼치거나 두 번 재시도하지 못하게 하며, 디스크·메모리 부족 재시도는 같은 `job_key`의 `attempt = 2`입니다.
- `job_key`는 `[workflow_file, job_id, matrix]`를 키를 정렬한 정규화 JSON 배열로 만든 값입니다(`server/db.ts`의 `runJobKey`). 예: `[".github/workflows/ci.yml","lint",{}]`, `[".github/workflows/ci.yml","test",{"node":"20","os":"ubuntu-latest"}]`. 같은 파일·작업 id·matrix 조합이면 재시도에서도 같은 키입니다.
- 작업 실행은 `runs.source = 'job'`으로 넣습니다. 기존 행의 `source`는 NULL 또는 `'jit'` 그대로이며, JIT·커밋당 하나 색인·체크 전송은 작업 실행을 보지 않습니다. 발주·동기화·공개 확인은 `source IS NULL`과 `source = 'job'`을 함께 봅니다. 작업 실행은 `needs`의 각 작업 id에 대해 같은 계획·워크플로 파일의 최신 `attempt`만 보고, 모든 의존 작업이 `passed`일 때만 다음 후보가 됩니다. `closeBlocked`는 `needs_state`가 NULL인 대기 작업만 한 번에 정해진 수만큼 확인해 `ready`·`waiting`을 저장하거나, 의존 작업이 실패·취소·오류·실행 안 함이거나 없으면 실행을 `error`로 닫고 `run_jobs.skip_reason`에 `needed job "<id>" failed|was cancelled|was not run|ended with an error|is unknown`(200자 이하 한 줄)을 남기며 주문하지 않습니다. 같은 계획·워크플로 파일의 작업 실행 상태가 바뀌거나 새 시도·작업 행이 들어오거나, 작업 행의 `needs`·`job_id`·`plan_id`·`workflow_file`·`job_key`·`attempt`·`run_id`가 바뀌거나 삭제되면 트리거가 영향을 받는 옛/새 계획·워크플로 파일의 대기 작업 `needs_state`를 같은 트랜잭션에서 NULL로 되돌립니다. `next()`는 `needs = '[]'`이거나 `needs_state = 'ready'`인 작업만 고르고, 예약 트랜잭션 안에서 다시 확인합니다.
- 정산·과금: 작업 실행도 기존 `finish`·디스크/메모리 부족 규칙을 그대로 씁니다. 보통 기기에서의 첫 디스크 부족은 무료이고 `needs_bigger = 1`을 세워 저장소의 이후 단일·작업 실행을 큰 기기로 보내며, 같은 작업을 큰 기기로 한 번 다시 넣습니다(`attempt = 2`). 이미 보통 기기에서 돌던 다른 작업도 디스크가 부족하면 각각 한 번 무료로 다시 넣습니다. 메모리 부족은 작업 실행만 큰 기기로 한 번 다시 넣고 첫 실행은 무료, 재시도는 청구하며 저장소를 큰 기기로 바꾸지 않습니다. 재시도는 같은 저장소+커밋+`job_key`마다 메모리·디스크를 합쳐 한 번뿐이고 계획을 다시 만들어도 늘지 않습니다. 같은 키에 이전 재시도(`attempt > 1`)가 있거나 저장소가 `needs_bigger`면 예약 트랜잭션에서 처음부터 큰 기기로 보냅니다. 큰 러너로 간 실행의 디스크 부족·메모리 한도·통과·시험 실패는 쓴 초를 청구하고, 우리 쪽 오류(보고 없음, 잘못되거나 없는 작업 범위, 러너 유실, 시작 못 함)는 무료입니다. `OPENCI_BIGGER_RUNNER_LABEL`이 없으면 재시도는 없고 디스크 부족은 무료, 메모리 부족은 청구입니다. 큰 러너로 보낸 작업 실행(재시도나 다시 만든 계획의 같은 작업 키 포함)이 기기를 받지 못하고 대기 시간이 지나면 `cancelled` 대신 `error` + `close_reason = bigger-unavailable`로 닫고, 요청한 정지는 `cancelled`로 남깁니다. `OPENCI_CREDIT_REFUSE`가 실제 한도(`NO_LIMIT` 아님)이면, 작업 실행 후보이거나 계정에 진행 중인 작업 주문이 있을 때 그 계정이 내는 열린 주문의 남은 시간(`timeout_sec`에서 이미 돈 시간을 뺀 값)을 잔고에서 빼고 거절선보다 높아야 다음 실행을 시작합니다. JIT 주문처럼 시도 행이 없는 열린 주문은 제공자가 보고한 `seconds`를 이미 돈 시간으로 써서 남은 시간만 잡습니다. 삭제한 계정의 열린 주문은 같은 GitHub 번호로 다시 가입한 계정의 열린 주문으로 이어서 셉니다. 단일·라벨 실행만 있는 계정은 오늘과 같고, 열린 주문이 없으면 잔고가 거절선보다 높을 때 한 번 시작할 수 있습니다. `NO_LIMIT`에서는 이 규칙을 적용하지 않습니다.
- 작업 실행의 통과·실패 보고는 `scope.jobKey`가 `run_jobs.job_key`의 SHA-256과 같아야 합니다. 없거나 읽을 수 없거나 다르면 `error`로 닫고 `close_reason`에 `scope-missing`·`scope-unreadable`·`scope-mismatch`를 남기며 무료입니다. `error` 보고는 범위를 요구하지 않습니다. 작업 실행의 `finish`는 같은 트랜잭션에서 `run_jobs.tests`에 시험 수를 남깁니다. 다음 PR의 성공 규칙은 `status = 'passed'`이고 `run_jobs.tests >= 1`입니다. 부족·범위·시작 불가 코드는 `fish_orders.close_reason`에 남기고 기존 `neutral_reason`은 그대로 둡니다. 작업 결과가 주문 없이 끝나면 단일 실행과 같은 하루 횟수 제한을 함께 씁니다.
- 작업 실행 발주는 `job_b64`(워크플로 파일·작업 id·matrix·이벤트; push는 action/ref 비움)를 선택 입력으로 보내며 32,768자 이하 유효한 base64이고 명령과 함께 보낼 수 없습니다. 작업 정보가 없거나 matrix를 읽지 못하거나 입력이 너무 크거나, `attempt > 1`이거나 같은 커밋+작업 키가 이미 재시도됐는데 큰 러너 라벨이 없으면 예약 전에 `error`로 닫고 `close_reason`에 `job-missing`·`matrix-unreadable`·`input-too-large`·`bigger-unavailable`을 남깁니다. `sync`는 작업 실행에만 기록된 `gh_run`으로 최신 50개 목록 밖의 실행도 GitHub에서 직접 읽습니다.
- `credit_refunds` 표와 두 트리거가 환불을 작업 단위로 제한합니다. `credit_refunds_same_job`은 `run_id`와 `first_run_id`의 `run_jobs.job_key`가 다르면(한쪽에만 `run_jobs` 행이 있어도) 환불 원장 기록을 거부합니다. `credit_contributions_refund_recorded`는 작업 실행이 하나라도 생긴 뒤에는 `credit_refunds`에 같은 `at`으로 적힌 환불만 크레딧으로 받습니다. 그래서 원장을 쓰지 않는 옛 환불 스크립트(23b10f6)는 그때부터 보통 실행의 환불까지 모두 거부되며, 작업 실행이 없는 동안에는 전처럼 동작합니다. 원장을 쓰는 스크립트(224b7a77과 지금 판)의 보통 환불, `server/credits.ts`의 적립, `ops/promo-grant.py`의 지급은 그대로 동작합니다.
- 환불 스크립트 `ops/duplicate-run-guard.py`는 중복 묶음 키에 `run_jobs.job_key`를 더해 같은 커밋의 다른 작업은 복사본으로 보지 않고 같은 작업의 청구된 실행만 환불합니다. `run_jobs` 표가 없는 DB(스크립트와 서버를 따로 배포하는 동안)에서는 작업 키를 빈 값으로 보고 지금처럼 동작합니다. 기본 동작은 미리 보기입니다. `--apply` 없이 실행하면 DB를 읽기 전용으로 열어 `DUP`/`REFUND` 줄만 보여 주고 아무것도 쓰지 않으며, `--apply`를 줄 때만 환불을 기록합니다. `--dry-run`도 같은 미리 보기이고 `--apply`와 함께 주면 멈춥니다. `--db`·`--audit`·`--manual`·`--grants`로 DB 사본과 다른 경로를 지정할 수 있습니다. 운영자 환불 도구와 같은 지급 감사 로그 `credit-grants.jsonl`(기본값: `--audit` 파일과 같은 폴더, `--grants`로 지정)의 환원 줄에 있는 실행은 이미 돌려준 것으로 보고 다시 환불하지도, 묶음에서 남길 청구로 고르지도 않습니다. 그 파일이 없거나 읽지 못하는 줄(`at`·`user_id`·`reason` 공통 칸이 없거나 `runs`가 소문자 36자 실행 id의 목록이 아닌 줄)이 있으면 아무것도 쓰지 않고 멈춥니다.
- **운영자 환불** `python3 ops/run-refund.py --reason "사유" [--apply] RUN_ID...`: 우리 탓으로 청구된 실행의 초를 사유와 함께 한 번 돌려줍니다. 기본은 DB를 읽기 전용으로 열어 결과만 보여 주고, `--apply`를 줄 때만 씁니다. 청구된 초 전부만 돌려주며 금액을 정하는 옵션은 없습니다. 모르는 실행, 끝나지 않았거나 정산되지 않은 실행, 청구되지 않은 실행, 낸 계정이 탈퇴한 실행, 이미 환불된 실행은 이유를 적고 거절합니다. 확인과 기록이 한 쓰기 트랜잭션이라 서버가 도는 중에 써도 됩니다. 가장 오래된 중복 환불은 감사 로그에만 있으므로 `--audit`의 파일이 없거나 읽지 못하는 줄이 있으면 멈춥니다. 읽지 못하는 줄은 백업에서 되살린 뒤에 `ops/duplicate-run-guard.py --apply`를 다시 돌립니다. 그 스크립트는 잘린 마지막 줄을 건너뛰므로, 줄을 되살리지 않고 `--apply`로 돌리면 그 줄에만 남은 옛 환불을 한 번 더 할 수 있습니다. 같은 폴더의 지급 감사 로그 `credit-grants.jsonl`(기본값, `--grants`로 지정)도 읽습니다. 그 파일의 환원 줄에 있는 `runs`(돌려준 실행 id의 목록)의 실행은 운영자가 이미 돌려준 것으로 보고 거절하며, 지급 줄과 정정 줄(`runs` 없음)은 건너뜁니다. 두 파일 중 하나라도 없거나 읽지 못하는 줄(`at`·`user_id`·`reason` 공통 칸이 없거나 `runs`가 소문자 36자 실행 id의 목록이 아닌 줄)이 있으면 아무것도 쓰지 않고 멈춥니다. `ops/promo-grant.py`도 지급 감사 로그에 같은 규칙으로 읽지 못하는 줄이 있으면 그 줄을 고치거나 지우지 않고 아무것도 쓰지 않은 채 멈춥니다. 중복 환불을 한 적이 없는 서버라면 `--audit /dev/null`을 주되 지급 감사 로그는 `--grants`로 함께 지정하고(예: `--grants /var/lib/openci/credit-grants.jsonl`), 지급·환원 기록이 없는 서버라면 `--audit /dev/null --grants /dev/null`을 줍니다.
  - 사유는 `run_refunds`(실행, 받은 계정, 초, 사유, 적립 행, 시각)에 남습니다. `credit_refunds`는 "어느 실행의 사본인가"를 적는 표라 쓰지 않습니다. 한 실행이 두 표에 함께 들어가는 것은 트리거 `run_refunds_once`와 `credit_refunds_once`가 막습니다. 뒤의 것은 운영자가 환불한 실행을 남겨 둘 청구로 삼은 중복 환불도 막습니다. `duplicate-run-guard.py`는 운영자가 환불한 실행을 다시 환불하지도, 남겨 둘 청구로 고르지도 않습니다.
  - 표와 트리거는 서버가 만듭니다. 이 표가 없는 DB에서는 도구가 아무것도 쓰지 않고 멈추므로 서버를 먼저 배포합니다.
  - 손님에게는 크레딧의 적립이 그만큼 늘어 보입니다. 사유는 보이지 않고, 실행 화면의 "요금이 나왔어요" 안내도 그대로입니다.
- 공개 활동의 "다시 실행함" 연결은 두 실행의 `run_jobs.job_key`가 같거나 둘 다 없을 때만 이어집니다. 다른 작업이나 한쪽에만 작업 키가 있는 실행은 연결하지 않습니다.

## 한계와 마이그레이션 주의

- **스키마**: 부팅 시 `openDb`가 `attempts`·`api_tokens`·`commit_plans`·`commit_plan_prs`·`run_jobs`·`credit_refunds`·`run_refunds` 표와 인덱스·트리거를 `IF NOT EXISTS`로 추가하고, `runs.command`(NULL 허용)·`fish_orders.tests_ran`·`fish_orders.neutral_reason`·`fish_orders.close_reason`·`run_jobs.event`·`run_jobs.tests`·`run_jobs.needs_state`는 쓰기 잠금 안에서 없을 때만 `ALTER TABLE ADD COLUMN`합니다. 기존 열은 바꾸지 않으므로 별도 이전 작업이 없습니다. 다만 (1) 업그레이드 시점에 이미 실행 중인 작업은 장부에 없어 계산되지 않고, (2) 장부는 새 코드가 처음 claim한 시도부터 쌓이며, (3) 이전 버전으로 되돌려도 표는 남아 무해합니다. 다만 `run_refunds`에 기록이 있으면 `ops/duplicate-run-guard.py`는 되돌리지 않습니다. 옛 스크립트는 그 기록을 몰라, 운영자가 환불한 묶음에서 트리거에 막혀 오류로 멈춥니다. `attempts`는 시작 후 2일이 지나면 `purge`가 지웁니다. `api_token_ids`는 지금까지 쓴 가장 큰 API 토큰 번호를 기억한다. 옛 버전으로 되돌린 동안에는 옛 코드가 번호를 정하므로 폐기한 번호를 다시 쓸 수 있고, 새 버전으로 돌아오면 그 번호까지 세어 이어 간다. `sessions.browser_hash`(NULL 허용)도 같은 방식으로 더합니다. 이전 버전은 새 세션 쿠키 이름을 모르므로, 되돌리면 그동안 로그인한 사용자는 다시 로그인해야 합니다.
- 공개 모드를 끄면 허용 목록에 없는 저장소의 활성화 행은 남지만 claim 때 `cancelled`로 정리됩니다. 다시 켜도 이미 취소된 run은 되살아나지 않습니다.
- 계정을 삭제하면 크레딧 빚은 90일 동안 `deleted_usage`에, 아직 정산되지 않은 실행과 켜져 있는 한도의 최근 24시간에 드는 실행은 `deleted_runs`에 GitHub 계정 번호로 남고, 같은 GitHub 계정이 다시 가입하면 이어서 셉니다. 남은 크레딧은 계정과 함께 사라지고, 삭제할 때 정산 전이던 실행은 확정된 초가 그대로 빚에 들어가며, `deleted_runs`의 행은 정산이 끝나고 24시간이 지나면 지웁니다. 다시 가입한 뒤에는 빚이 그 계정이 있는 동안 남습니다. 남길 것이 없으면 행을 만들지 않습니다. 기간을 바꾸면 `site/text`의 개인정보 안내도 함께 바꿉니다.
- 트리거 `users_github_fixed`는 계정의 GitHub 번호가 바뀌는 것을 막습니다. 이메일로 계정을 찾던 옛 버전을 같은 DB에서 함께 돌리거나 그 버전으로 되돌리면, 이메일이 바뀌었거나 다른 계정이 쓰던 이메일로 하는 로그인은 새 버전이 돌아올 때까지 실패합니다. 옛 버전에서 한 계정 삭제는 빚과 사용량을 남기지 않고, 남아 있던 빚도 세지 않습니다.
- 리스가 끊긴 시도는 마지막 하트비트가 아니라 리스 만료(최대 60초 유예)까지 계산해 실제보다 조금 더 차감될 수 있습니다.
- 제출 제한은 메모리에만 있어 재시작하면 초기화되고, 서버를 여러 대로 늘리면 대 수만큼 느슨해집니다.
- 설치 철회·비공개 전환 감지는 서명된 웹훅과 등록·활성화 시점 확인이 전부입니다. claim 직전에 GitHub를 다시 조회하지 않으므로 웹훅이 유실되면 대기 중 run이 실행될 수 있고, 활성화한 사용자가 이후 관리자 권한을 잃어도 자동으로 풀리지 않습니다(`repository`·`installation` 이벤트만 반영).
- 공개 모드에서는 계정별 컴퓨트·횟수 한도를 켜지 않으며(`Infinity`), 서버 전체 컴퓨트 상한은 없고 워커 용량이 상한입니다. 또 `store.ts`·`app.ts`는 이전부터 250줄을 넘어 이번에도 분리하지 못했습니다(후속 분리 대상).
