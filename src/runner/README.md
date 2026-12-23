# OpenCI 실행 워커 (MVP)

OpenCI API에서 작업 하나를 받아, 운영자가 허용한 공개 MIT Go 데모 저장소의 **고정된 커밋**을 내려받고, 새로 만든 rootless bubblewrap 샌드박스 안에서 `go test -count=1 ./...` 만 실행한 뒤 결과를 API에 돌려줍니다. 이 큐 워커(`main.ts`)에는 임의 명령 실행 경로가 없습니다. 실행 명령은 코드에 고정되어 있고 API는 저장소·커밋·타임아웃만 정합니다. (일회용 배치 진입점에만 `.openci.yml` 명령 모드가 있습니다. 아래 참고.)

API 서버와 **다른 전용 Linux 머신**에서만 돌립니다. 이 워커는 같은 호스트의 다른 서비스를 보호하도록 설계되지 않았습니다.

## 동작 순서

1. 시작할 때 샌드박스 안에서 `go list fmt testing`을 실행합니다. 실패하면 작업을 **받지 않고** 종료 코드 3으로 끝납니다. Ubuntu 패키지에서 `src`나 `pkg/include`가 외부 심볼릭 링크라면 `OPENCI_GOROOT`를 표준 소스와 헤더까지 포함하는 독립된 Go 배포본으로 지정하세요. 호스트의 공유 경로를 통째로 노출하지 않습니다.
2. `POST /internal/claim` `{}` → `204`면 유휴로 종료, `200`이면 `{id, lease, repo, sha, timeoutSec}`를 받습니다.
3. `repo`가 `OPERATOR_ALLOWLIST`에 정확히 있고 `sha`가 40자리 소문자 16진수일 때만 `{OPENCI_ARCHIVE_BASE}/{owner}/{repo}/tar.gz/{sha}`(기본 `https://codeload.github.com`)를 가져옵니다. 리다이렉트는 따라가지 않고, 인증 헤더도 보내지 않습니다.
4. 아카이브를 직접 파싱해 검증합니다. 경로 이탈, 절대경로, 심볼릭/하드 링크, 장치·FIFO, 최상위 디렉터리 둘 이상, 중복, 크기·개수 초과, 압축 폭탄은 모두 `error`입니다. 저장소 루트에 `go.mod`가 없어도 `error`입니다.
5. 소스를 읽기 전용으로 마운트한 샌드박스에서 `go test -count=1 ./...`를 실행합니다.
6. 작업 제한 시간(`timeoutSec`)은 소스 다운로드, 샌드박스 준비, `go test` 실행을 합친 전체 시간에 적용됩니다. 서버의 작업 마감(`deadline_at`)은 이 제한 시간보다 30초 뒤이므로, 시간 초과로 끝난 작업도 결과를 폐기당하지 않고 `failed`(timed out)로 전달됩니다.
7. 실행 중에만 20초마다 `POST /internal/heartbeat`를 보내고, 끝나면 `POST /internal/complete`로 `passed | failed | error`와 로그를 보냅니다. 완료 전송은 서버 오류·네트워크 오류에서 3회 재시도합니다. claim 응답을 받은 직후 작업을 시작하기 전에 `SIGTERM`/`SIGINT`로 멈추면 그 claim을 실행하지 않고 `POST /internal/release`로 즉시 반납합니다(시도 횟수·컴퓨트 미차감, 서버 오류·네트워크 오류에서 3회 재시도).

상태 의미: `passed`는 `go test` 성공, `failed`는 테스트·빌드 실패 또는 시간/메모리/출력 한도 초과, `error`는 허용 목록·아카이브 검증·샌드박스 설정·워커 중단 같은 인프라 쪽 문제입니다.

## 실행

```sh
cd runner
bun install                  # 개발용 타입 정의만 설치합니다. 런타임 의존성은 없습니다.
bun src/main.ts --check      # 샌드박스 자체 점검만 하고 작업은 받지 않습니다.
bun src/main.ts              # 작업 1개를 받아 실행하고 종료합니다(기본).
bun src/main.ts --max-jobs 5 # 최대 5개까지 연달아 처리하고, 첫 유휴 응답에서 멈춥니다.
```

상주 루프나 폴링은 없습니다. 유휴 응답을 받으면 바로 끝납니다. 실행 시점은 바깥에서 정합니다. `deploy/openci-runner.timer` 예시는 상시 가동이 허용된 자체 장비용입니다. Cursor VM에는 설치하지 않습니다.

### 운영자 전용 단발 전달

일반 가입자 경로의 운영자 도구는 `ops/batch.ts`입니다. `OPENCI_TOKEN_FILE`은 운영자 장비에서만 읽습니다. 새 Cursor VM에 `runner/src/`와 필요한 런타임만 `/tmp/openci-batch/` 아래에 준비합니다. 실행 명령은 `bun ops/batch.ts <승인한 owner/repo> <전체 SHA 또는 --next-pr> <해당 VM의 전용 명령 전송기와 인자...>`입니다. 전송기는 운영자가 고정하며 저장소가 정할 수 없습니다.

전체 SHA를 지정하면 해당 커밋에 한해서 한 번 요청합니다. `--next-pr`은 승인한 저장소에 한해 최대 5분간 로컬에서 제어부만 조회합니다. 해당 저장소 PR 한 건을 받으면 실행하고 종료합니다. 그동안 VM에 대기 명령을 보내지 않습니다. 다른 저장소 작업이나 기본 브랜치 수동 요청을 선점하지 않습니다. 매 5초 임대 확인 실패 시 원격 종료를 요청합니다. 원격 연결 자체가 끊어졌다면 즉시 종료는 보장하지 못하며 VM 내부 제한이 적용됩니다. 실행 후 장비와 임시 연결은 재사용하지 않습니다.

### 초기 데모 전달 방식(종료)

[전달기](../ops/dispatch-demo.sh)는 운영자 장비에서 한 번 실행할 때 최대 한 건만 보냅니다. 인자는 전용 메시 장비 이름, `/tmp/open-ci-worker-숫자` 작업 경로, 격리된 로컬 메시 CLI 앞에 붙일 명령과 인자입니다. 경로에는 `src/`, 독립된 `go/`, 권한 0600의 `worker-token`이 필요합니다. 명령과 인자는 운영자가 고정하며 작업 요청에서 받아오지 않습니다.

로컬 메시 연결표 확인 → 제어 호스트에서 읽기 전용으로 데모 대기 건 존재 여부 확인 → 연결 재확인 → 이미 연결된 장비에만 실행 요청 순서입니다. 데모 시험에서는 로컬에서 60초 간격으로 확인했으며 큐가 비면 VM에 아무 명령도 보내지 않습니다. 단절(69)·명령 오류 시 전달기를 멈추고 작업을 보존합니다. 장비를 자동으로 깨우거나 재연결하지 않습니다. 원격 호출 한도 600초 중 테스트는 최대 480초입니다. 이 방식은 운영자 연결에 의존하므로 상시 서비스 보장이 아닙니다.

종료 코드: `0` 정상 또는 유휴 · `1` 설정 오류 · `2` claim 실패(인증 거부 포함) · `3` 샌드박스 미지원 · `4` 결과 전송 실패.
`SIGTERM`/`SIGINT`를 받으면 작업 전이면 claim을 반납하고, 진행 중인 소스 다운로드를 즉시 중단하거나 샌드박스를 즉시 죽이고 `error`로 보고한 뒤 끝납니다. 다운로드 단계에서 중단하면 `[openci-runner] source download aborted`, 샌드박스 실행 중에 중단하면 `[openci-runner] worker aborted the job` 노트로 보고합니다. heartbeat에서 4xx(임대 만료 등)를 받으면 작업을 중단하고 결과를 보내지 않습니다.

## 일회용 배치 진입점 (`src/batch.ts`)

자격증명이 없는 일회용 Cursor VM에서 한 건만 돌리는 진입점입니다. API 주소도 워커 토큰도 읽지 않고, 작업 큐와 통신하지 않습니다. 기존 `src/main.ts` 워커는 그대로 동작합니다.

```sh
bun src/batch.ts owner/repo <40자리 소문자 SHA> <timeoutSec>
```

표준 출력에는 **정확히 한 줄**만 나옵니다. 인자 오류·설정 오류·내려받기 실패 같은 오류도 같은 형식입니다. `SIGTERM`·`SIGINT`·`SIGHUP`을 받으면 작업을 멈추고 `error` 한 줄을 남깁니다. 진단 출력은 쓰지 않습니다.

```json
{"status":"passed|failed|error","log":"..."}
```

러너가 메모리 한도 초과를 직접 관찰해 `error`로 바꾼 결과에는 `"limit":"memory"`가 함께 붙습니다. 다른 `error`에는 붙지 않습니다.

종료 코드는 JSON 한 줄을 냈으면 `0`입니다(성패는 `status`로 읽습니다). `timeoutSec`는 1 이상 `OPENCI_MAX_TIMEOUT_SEC`(기본 600) 이하의 정수여야 하고, 범위를 벗어나면 `error`입니다.

### 실행 순서

1. `owner/repo`와 SHA를 기존 파서(`parseRepoRef`)로 검증하고, 기존 안전 추출기로 `{OPENCI_ARCHIVE_BASE}/{owner}/{repo}/tar.gz/{sha}`(기본 codeload)를 받습니다. 인증 헤더 없음, 리다이렉트 거부, 경로 이탈·링크·장치·압축 폭탄 거부는 워커와 같습니다. 허용 목록은 없습니다. 일회용 VM에 고립된 실행이 전제입니다.
2. 풀린 트리를 **정적 스캔**합니다(아래). 걸리면 실행하지 않고 `error`입니다.
3. 실행할 명령을 정합니다. 우선순위는 호출자가 보낸 명령(`OPENCI_COMMAND_B64`) > 저장소 루트 `.openci.yml`의 `command` > 고정 템플릿 자동 감지(Go, Node, Python 순) > 저장소의 GitHub Actions 워크플로에서 파생한 스크립트 > 넓힌 감지(Node 테스트 스크립트, pytest, Cargo, Gradle/Maven, Makefile, Deno) > `no-tests:`입니다. 고정 템플릿이 감지한 저장소는 4번으로 가지만, 네트워크가 설정되어 있으면(`OPENCI_NETWORK=direct` 또는 프록시 설정) **워크플로에서 파생한 스크립트가 고정 템플릿보다 먼저**입니다(#604). 고정 템플릿은 의존성을 설치하지 않기 때문입니다. 다만 지금 도는 시험이 사라지지 않게, 고른 job이 분명히 시험을 돌리거나(`pytest`, `npm test`, `go test`처럼 아는 명령과 아는 옵션) 고정 템플릿이 분명히 통과할 수 없을 때만(시험 파일 맨 위의 import가 pytest·vitest 같은 바깥 시험 도구를 부름) 그렇게 합니다. 확실하지 않으면 고정 템플릿이 먼저입니다(`src/test-evidence.ts`). 또 `go.sum`이 있고 `vendor/modules.txt`가 없는 Go 저장소는 고정 템플릿 대신 파생 스크립트 또는 `go test ./...`로 명령 모드에서 바로 실행하고, Go 고정 템플릿이 의존성 다운로드 불가(`NEEDS_DOWNLOADS`)로 끝나면 남는 시간이 있을 때 같은 작업을 명령 모드로 한 번 더 실행합니다. 명령이 있거나 파생·넓힌 감지가 스크립트를 내면 아래 `명령 모드`로 가고, 그 밖의 고정 템플릿이면 4번입니다. 예외는 Node를 `test/` 디렉터리 안쪽의 파일로만 감지한 저장소입니다(#383). 이 저장소들은 예전에 레이아웃이 없어 파생·넓힌 감지로 갔으므로, 지금도 파생 명령이 있으면 그것을 먼저 쓰고 아무 명령도 파생되지 않을 때만 고정 Node 템플릿을 씁니다.
4. 해당 런타임 루트를 읽기 전용으로 마운트한 bubblewrap 샌드박스에서 고정 명령 하나만 실행합니다. 이 경로에는 셸, YAML 워크플로, 의존성 설치(`npm install`, `pip install`, `go mod download`)가 없습니다. 명령도, 고정 템플릿으로 감지할 레이아웃도, 파생 가능한 워크플로도, 넓힌 감지에 걸리는 파일도 없으면 `status`는 `error`이고 로그의 노트가 정확히 `no-tests:`로 시작합니다(서버가 회색으로 표시하는 용도이며 `.openci.yml`에 `command:`를 추가하라는 영어 안내가 뒤따릅니다).

### 지원 명령

| 감지 조건 | 샌드박스 안 실행 명령 |
| --- | --- |
| 루트에 `go.mod` | `go test -count=1 ./...` |
| 루트에 `package.json`이 있고 `test/` 디렉터리(임의 깊이) 아래의 `.js`·`.mjs`·`.cjs` 파일 또는 Node 기본 시험 이름(`*.test`, `*-test`, `*_test`, `test-*`, `test`)의 `.js`·`.mjs`·`.cjs` 파일이 있음(`node_modules` 제외). 이름 규칙으로 감지된 저장소는 표대로 실행하고, `test/` 안쪽 파일로만 감지된 저장소는 파생 명령이 없을 때만 표대로 실행합니다 | `node --test --test-reporter=<TAP을 감싼 빈 파일 집계 리포터>` (`node:test` 러너) |
| `src/` 또는 `tests/` 바로 아래에 `test*.py` | `python3 -I -c <discover> src tests` (아래) |

Node와 Python은 **통과한 테스트가 1개 이상**이어야 `passed`입니다. 종료 코드 0이어도 0개이거나 전부 건너뛰면 `failed`(`no passing tests were executed`)입니다. Node는 내장 TAP 리포터를 감싼 리포터가 테스트를 하나도 실행하지 않은 파일에 대해 Node가 만드는 파일 단위 항목 수를 `# openci-empty-files N` 줄로 세고, 그 수만큼만 `# pass`에서 뺍니다(경로처럼 생긴 진짜 테스트 제목은 그대로 셉니다), Python은 실행 스크립트가 통과한 테스트를 직접 세어 `# openci-python-passed N` 줄로 남깁니다(`setUpClass`·`setUpModule`·subTest의 건너뛰기는 `Ran N tests`에 들어가지 않아 요약 줄로는 셀 수 없습니다. subTest를 일부만 건너뛴 테스트는 통과한 subTest가 있으면 통과로 셉니다). Go는 `go test`가 정한 종료 코드를 그대로 따릅니다.

**Python 명령은 `python3 -I -m unittest discover -s tests`와 다릅니다.** `-I`는 작업 디렉터리를 `sys.path`에서 빼므로, 그대로는 프로젝트 모듈을 import할 수 없습니다. 그래서 `-I`로 격리된 인터프리터가 뜬 **뒤에** `sys.path`의 맨 앞에 `/work/src`, `/work`를 넣고, `unittest.TestLoader().discover(<디렉터리>)`를 `src`, `tests` 중 테스트가 있는 곳마다 실행합니다(`src/test_typing_extensions.py`가 `src/typing_extensions.py`를 import하는 배치도 이 경로입니다). 두 디렉터리에 같은 이름의 테스트 파일이 있으면(`src/test_a.py`와 `tests/test_a.py`) 한 인터프리터에서는 `unittest`가 둘째 파일을 거부하므로, 그때만 디렉터리마다 인터프리터를 따로 띄우고 통과 수를 더합니다. `PYTHON*` 환경 변수는 `-I` 때문에 계속 무시됩니다. `src`를 앞에 둔 이유는 런타임이 같은 이름의 모듈을 갖고 있어도 시험 대상이 이기게 하려는 것입니다.

### 명령 모드 (`.openci.yml` / 호출자 명령)

소유자가 이 기능을 위해 "셸·의존성 설치 금지" 원칙을 명시적으로 뒤집었습니다. 명령이 있으면 이 모드로 실행합니다. 명령이 없어도 고정 템플릿이 맞지 않으면 아래 워크플로 파생·넓힌 감지가 고른 스크립트를 같은 명령 모드에서 실행하고, 네트워크가 설정되어 있으면 `go.sum`이 있고 `vendor/modules.txt`가 없는 Go 저장소는 고정 템플릿을 건너뛰어 파생 스크립트 또는 `go test ./...`로 이 모드에서 실행합니다. Go 고정 템플릿이 `NEEDS_DOWNLOADS`로 끝나도 남는 시간이 있으면 명령 모드로 한 번 더 실행합니다.

```yaml
command: make test   # 문자열, 4096바이트 이하(NUL 불가)
image: debian        # 선택. 지금은 debian만 허용
```

`command`·`image` 외의 키, 다른 `image` 값, 64KiB 초과 파일, YAML 오류는 모두 `error`와 이유 노트로 끝납니다(자동 감지로 조용히 넘어가지 않습니다). 호출자 명령이 있으면 `.openci.yml`은 읽지도 않습니다. 호출자 명령은 base64 8192자 이하, 디코딩 결과는 같은 검증을 거칩니다.

- **실행**: `/bin/bash -lc <command>`를 같은 bubblewrap(또는 docker-shim) 안에서 실행합니다. 루트 파일시스템은 `OPENCI_ROOTFS`(provision.sh가 받는 Debian bookworm-slim, 약 80MB)를 **작업마다 복사한 쓰기 가능한 디렉터리**로 `/`에 바인드합니다. 그래서 `apt-get`·`pip`·`cargo`가 `/usr`, `/etc`, `/var`, `/root`에 설치할 수 있습니다. Node 런타임은 읽기 전용이라, provision.sh가 npm 기본 설정(`npmrc`)에 `prefix=/usr/local`을 넣어 `npm install -g`도 됩니다(사용자의 `.npmrc`나 `--prefix`가 우선). 소스는 `/work`에 쓰기 가능으로 마운트합니다(작업별 복사본). `/tmp`도 이 루트의 일부라 메모리가 아니라 디스크를 씁니다.
- **도구**: git·Rust·zig·clang·lld·cmake·gcc·make 등은 이미지에 없지만 `PATH` 맨 뒤의 `/opt/openci/tools`에 실행 파일이 있어, 처음 부를 때 설치한 뒤 그대로 실행합니다(목록은 `install-scripts.ts`의 `TOOL_LAUNCHERS`). 셸을 거치지 않고 부르는 cargo 빌드 스크립트에서도 됩니다. Rust는 최소 프로필로 설치하고, `cargo fmt`·`rustfmt`·`cargo clippy`·`clippy-driver`를 부를 때 쓰는 툴체인에 그 도구가 없으면 rustfmt·clippy 구성 요소를 더합니다. rustup이 설치·갱신 때마다 만드는 프록시보다 먼저 불리도록 이 네 도구의 실행 파일은 `~/.cargo/bin` 앞의 `/opt/openci/rust-tools`에도 있고, 러너가 rustup을 설치한 뒤에는 `~/.cargo/bin`의 프록시 자리도 이 실행 파일로 잇습니다. 다만 스크립트가 `export PATH`로 `~/.cargo/bin`을 맨 앞에 둔 채 `rustup update`나 `rustup toolchain install`을 부르면 rustup이 clippy 프록시를 되살리므로, 그때는 `rustup component add clippy`가 필요합니다. git을 처음 부르면 `/work`를 해당 커밋을 가리키는 git 저장소로 만들어 `git submodule update --init`이 됩니다. zig는 현재 폴더 `build.zig.zon`의 `minimum_zig_version`, 없으면 최신 정식판입니다. 명령에는 `GITHUB_REPOSITORY`와 `GITHUB_SHA`가 들어갑니다.
- **런타임**: 고정된 Go·Node·Python은 `/opt/go`, `/opt/node`, `/opt/python`에, 러너가 쓰는 Bun은 `/opt/bun/bin/bun`에 읽기 전용으로 마운트되고 `PATH`(와 `/etc/profile.d/00-openci.sh`)에 앞서 놓입니다. 런타임 `lib/`에 들어 있는 호스트 glibc 파일은 Debian의 같은 이름 파일로 덮어 씌워(읽기 전용 바인드) RUNPATH 때문에 Debian glibc와 섞이지 않게 합니다.
- **권한**: `--uid 0 --gid 0`으로 자기만의 단일 id user namespace의 uid 0입니다. 호스트 root에는 매핑되지 않습니다. 러너가 root면 run.sh가 실행기와 bubblewrap을 계정이 없는 비특권 uid로 돌리고, 그 uid로 bubblewrap을 띄울 수 없으면 root로 다시 시도하지 않고 Docker로 넘어가거나 `error`로 끝냅니다. 바깥 샌드박스의 capability는 자기 user namespace 안의 `CAP_SETFCAP` 하나뿐이며, 중첩 user namespace가 uid 0을 매핑할 때 커널이 요구합니다. root 러너에서 런타임과 `batch.js`는 root 소유이고 작업 uid는 읽기와 실행만 합니다(작업 전에 복사만 하는 Debian 원본은 예외). `--die-with-parent`, prlimit, 메모리 감시, 출력 한도는 그대로입니다. 저장소 자체의 bubblewrap·unshare 시험이 돌도록 이 모드에서만 중첩 user namespace를 허용합니다(GitHub 호스티드 러너와 같은 수준). `bwrap --ro-bind / / true`처럼 `--unshare-user` 없는 명령에는 `CAP_SYS_ADMIN`이, `--unshare-net`에는 `CAP_NET_ADMIN`도 필요합니다. 이 둘을 바깥에 주면 작업이 읽기 전용 마운트를 풀 수 있고, 그 뒤에 있는 파일이 작업 uid 소유이면(비root 러너의 런타임, 작업마다 만드는 `/opt/openci` 도우미) 고칠 수도 있으므로, 작업을 바깥 샌드박스 안의 user+mount namespace(`rootfs.ts`의 `NESTED_LAYER`)에서 시작해 그 안에서만 줍니다. 안쪽에서는 커널이 바깥 마운트를 잠가 읽기 전용을 풀거나 떼지 못합니다. run.sh가 작업 전에 같은 두 겹 안에서 `bwrap --ro-bind / / true`를 한 번 돌려(`probe_nested`) 되면 두 겹으로, 안 되면(Docker 포함) 한 겹으로 시작합니다. 결과와 이유는 러너 로그의 `openci: nested_sandbox=` 줄에, 한 겹이면 작업 로그 첫머리에도 남습니다. 결과 판정과 과금은 이 점검으로 바뀌지 않습니다. 다만 uid 매핑이 필요한 중첩 `bwrap --unshare-user`·`unshare -Ur`는 호스트 정책이 uid_map 쓰기를 막는 환경(예: Ubuntu 24.04의 AppArmor 제한)에서 여전히 실패할 수 있고, 매핑 없는 `unshare -U`는 통과합니다(2026-12-22 일회용 Ubuntu 24.04 VM에서 A/B 비교). **위험**: 손님 코드가 샌드박스 안에서 user namespace를 또 만들 수 있어 그만큼 커널 취약점 노출면이 늘어납니다 — 바깥 샌드박스·네트워크 최소 차단·호스트 root 없음은 그대로입니다(리드 결정 2026-12-21, 사장님 #5372 범위). 단일 id 매핑이므로 root 외 소유자로 `chown`하는 패키지 파일은 `Invalid argument` 경고가 나고(예: apt의 `term.log`) 대부분의 설치는 그대로 끝납니다. 주소 공간 상한(`RLIMIT_AS`)은 빌드가 가상 메모리를 크게 예약하므로 이 모드에서만 걸지 않고, 실제 메모리는 RSS 감시가 막습니다. `RLIMIT_NOFILE`은 65536입니다.
- **네트워크**: net namespace는 그대로 비어 있습니다(`--unshare-net`). 네트워크가 설정되어 있으면 러너(샌드박스 밖)가 작업 디렉터리에 유닉스 소켓을 열고 샌드박스 `/run/openci-proxy.sock`에 바인드합니다. 연결 방식은 `OPENCI_NETWORK`가 정합니다: `direct`면 `src/direct-net.ts`가 러너 호스트에서 작은 HTTP 프록시를 열어 직접 연결합니다(`OPENCI_PROXY_URL`·`OPENCI_PROXY_TOKEN`은 무시). 대상 호스트의 주소가 러너 호스트 자신의 인터페이스 주소(`os.networkInterfaces()`의 모든 주소, IPv4 매핑 IPv6 표기 포함)이면 `runner host address`로, 루프백·사설·링크로컬·메타데이터·CGNAT·멀티캐스트·예약 대역이면(IPv4 매핑·호환 IPv6도 같은 대역으로 판정) 거부하고 SMTP 포트(25·465·587·2525)·채굴 풀 포트·일부 채굴 풀 도메인도 막으며 동시 연결 256·총 32GiB·유휴 300초로 제한합니다. `direct`가 아니고 `OPENCI_PROXY_URL`(`tls://host:port`)과 `OPENCI_PROXY_TOKEN`이 둘 다 있으면 소켓 연결마다 프록시로 TLS를 열어 `OPENCI1 <token>\n`을 먼저 보낸 뒤 바이트를 양방향으로 그대로 전달합니다(이후는 평범한 HTTP 포워드 프록시 대화: `CONNECT host:443` 또는 절대 경로 `GET`). 샌드박스 안에서는 `entry.sh`가 마운트된 Bun으로 작은 포워더(`127.0.0.1:3128` → 소켓)를 띄운 뒤 명령을 실행하고, `http_proxy`·`https_proxy`(대소문자)·`CARGO_HTTP_PROXY`와 apt 설정(`Acquire::http(s)::Proxy`)을 맞춥니다. 토큰은 샌드박스에 들어가지 않으며 로그에 쓰지 않습니다. 네트워크 설정이 없으면(`direct` 아님, 프록시 변수 중 하나라도 없음) 명령은 그대로 실행되고 오프라인입니다. 호스트의 CA 번들을 `/etc/ssl/certs/ca-certificates.crt`로 복사해 둡니다(Debian slim에는 없음).
- **결과**: 종료 코드 0이면 `passed`, 아니면 `failed`입니다. 통과 테스트 수는 확인하지 않습니다. 시간 초과·출력 초과는 `failed`입니다. 러너가 직접 관찰한 메모리 한도 초과(`limit: "memory"`)나 호스트의 user namespace 거부(바깥 샌드박스가 시작조차 못 한 경우)는 `error`로 바뀌며(고정 템플릿·명령 모드 모두), 각각 `no supported test layout: needs a bigger runner (the build ran out of memory on this one)` / `no supported test layout: this runner cannot start the job's sandbox (user namespaces are blocked on the host)` 노트로 회색 표시됩니다. 메모리 한도로 끝난 작업은 화면·체크가 회색이어도 실제 실행 초가 크레딧에 청구되고, nested-userns·내려받기·준비 실패는 청구되지 않습니다(`dispatch/public/openci/report.mjs`가 러너 결과의 `limit === "memory"`만 보고에 싣습니다). 작업 예산이 고객 명령 시작 뒤에 끝난 경우도 `failed`(시간 초과)로 실제 실행 초가 청구되고, 명령 시작 전(내려받기·준비)에 예산이 끝난 경우만 `error`(무과금)입니다.
- **디스크**: 시작하기 전에 여유를 봅니다. 작업마다 2GB와 소스 크기의 두 배가 필요하고, 저장소 맨 위에 `Cargo.toml`이 있거나 작업의 단계가 `cargo`나 `rustup`을 부르면 8GB가 더 필요합니다. sparse-checkout 작업은 필요한 파일만 작업 안에서 받으므로 러너가 소스 크기와 `Cargo.toml`을 모릅니다. 그래서 단계만 보고 정합니다. 복사한 루트와 `/work`는 러너 디스크에 있습니다. `/tmp`도 복사한 루트 안이라 디스크를 쓰며 따로 크기 제한이 없습니다. run.sh가 `여유 디스크 - 1GB`(1GB 이상, 최대 20GB)를 `OPENCI_TMP_MB`로 넘기고, bubblewrap에서는 이것이 파일 하나의 크기 상한(`RLIMIT_FSIZE`)입니다. Docker로 돌 때는 파일 크기 상한이 없습니다. 러너 폴더가 메모리 디스크(tmpfs)면 run.sh가 `/data`·`/home`·`/var/lib`·`/mnt` 중 실행이 허용된(`noexec` 아닌) 실제 디스크 중 가장 넓은 곳에 작업 폴더를 만듭니다(워크플로 입력 `visibility`가 `public`일 때만; `private`·`unknown`·모르는 값이거나 값이 없으면 옮기지 않고, 메모리가 모자라면 이유를 적고 `error`로 끝냅니다). 러너 폴더보다 여유가 큰 곳이 없으면 옮기지 않습니다. 이 폴더는 워크플로의 정리 단계가 지우며, 그 전에 러너가 강제로 꺼지면 소유자만 읽을 수 있는 채로 디스크에 남습니다. 명령을 시작하기 전에 필요한 디스크(`2GB + 소스의 2배`, Rust면 `+ 8GB`)가 없거나, 실행 중 남은 디스크가 256MB 아래로 떨어진 뒤 명령이 실패하면 시험 실패가 아니라 `error`(`not enough free disk on this OpenCI runner (…)`)로 끝나고 과금하지 않습니다. 자동으로 다시 보내지는 않습니다. 작업이 만든 읽기 불가 디렉터리는 정리 단계에서 권한을 되돌려 지웁니다.
- **docker 대체 경로**: docker-shim은 `--bind <루트> /`를 받으면 그 디렉터리를 `docker import`한 이미지로 실행하고 끝나면 지웁니다. `--bind`(쓰기), `--uid 0`, `--gid 0`도 명시적으로 허용하며 다른 옵션은 여전히 거부합니다. 컨테이너 사용자는 래퍼가 정한 값(rootful은 러너 사용자)이라 이 경로에서 `apt-get`은 rootless Docker에서만 됩니다.

### 실행 범위 (`src/run-scope.ts`)

러너가 스스로 고른 것을 돌렸고 통과·실패로 끝났으면 결과에 `scope`를 넣습니다: 돌린 job(`ran`), 전체 job 수(`total`), 더 있을 수 있는지(`more`), 돌리지 않은 job 이름(`notRun`, 최대 50개·약 1.5KB), 로그에서 읽은 시험 수(`tests`). 로그에는 쓰지 않습니다. 로그는 작업이 쓰고, 오는 길에 잘리고 가려지기 때문입니다. 제어부가 이 값으로 GitHub 체크의 제목과 결론을 정합니다.

job 수는 기본 브랜치 push나 pull request가 시작하는 워크플로의 job을 matrix 조합마다 센 것이고, 두 이벤트 모두에서 `if`가 확실히 거짓인 job은 뺍니다. GitHub만 펼칠 수 있는 matrix, 재사용 워크플로, 읽지 못한 파일, 기본 브랜치일 수도 있는 이름(`main`·`master`·`trunk` 밖)의 push 워크플로가 있으면 `more`가 참입니다. 시험 수는 흔한 도구의 요약 줄에서 읽습니다. 로그 가운데가 잘렸으면 실제보다 적을 수 있고, Gradle처럼 시험 수를 출력하지 않는 도구는 0입니다. 고정 템플릿이나 넓힌 감지로 돌렸으면 `jobs`가 0입니다. 호출자 명령과 `.openci.yml`의 명령에는 `scope`가 없습니다.

**빠진 단계와 우리 탓인 실패** (`src/run-gaps.ts`): 워크플로 job을 돌렸으면 `scope`에 GitHub에서는 돌지만 러너가 빠뜨린 단계(`leftOut`, `leftOutTotal`)와 코드 탓이 아닌 실패의 이유(`notCode`)도 넣습니다. GitHub도 건너뛰는 단계와 캐시·업로드·보고서·알림은 세지 않습니다. 통과는 통과로 두고 체크 요약에 빠진 단계를 적습니다. 실패는 **증거가 있을 때만** neutral입니다. GitHub는 필수 검사의 neutral을 통과로 치기 때문입니다. (1) 시험 결과가 하나도 없고, 실패한 단계의 로그에 프로그램이 없다는 오류가 있으며, 앞에서 빠진 단계가 그 프로그램을 설치할 때(`setup-x`처럼 이름에 무엇을 설치하는지 적힌 액션이나, `apt-get install x`·`npm install -g x` 같은 설치 명령이 정확히 그 이름을 설치할 때. 액션의 입력, 이름의 일부, 따옴표나 here-document 안의 글, `npm ci`, 프로젝트에만 넣는 `npm install x`는 아님. 셸 글은 `src/shell-words.ts`가 명령과 단어로 나눔). (2) secret 없이 돈 바로 그 단계가 실패했고, 그 로그에 인증 거부 오류가 있을 때. 분명히 배포나 게시만 하는 단계는 그 오류가 없어도 됩니다. (3) 게시 단계라서 빠진 앞 단계가 올렸을 브랜치나 태그를 git이 찾지 못해 실패했을 때(`couldn't find remote ref`가 그 단계의 마지막 줄이고 종료 코드가 128이며, 이름이 그 단계의 `git push`에 적힌 것과 같을 때만). 이때는 앞의 시험이 통과했어도 됩니다. **게시 단계를 뺐다는 사실만으로는 실패를 neutral로 바꾸지 않습니다.** 빠진 게시 단계는 목록의 맨 앞에 적습니다. 세 경우 모두 실패한 단계에 시험이나 단언(assert)의 흔적이 있거나, 앞 단계의 로그에 실패를 뜻하는 말이 하나라도 있거나, 로그가 잘렸거나 500자가 넘는 줄이 있으면 실패로 둡니다. 이때 러너 자신의 줄(`[openci] `), 러너가 스스로 하는 단계(checkout, 아는 설치 액션)의 출력, 처음 부른 프로그램을 설치하는 출력(`[openci] setup: `)은 앞 단계의 실패로 세지 않습니다. 만든 스크립트는 표준 출력과 표준 오류를 한 줄기로 보내므로 로그는 찍힌 순서 그대로이고, 단계의 출력은 그 단계가 끝났다는 줄보다 앞에 있습니다. 확실하지 않으면 실패로 두고 빠진 단계만 적습니다. 요금은 바뀌지 않습니다.

### 워크플로 파생과 넓힌 감지 (명령 모드)

호출자 명령과 `.openci.yml`이 없고, 고정 템플릿이 맞지 않거나 위 3번의 Go 온라인 예외로 고정 템플릿을 건너뛴 경우에 돕니다. 워크플로 파생과 넓힌 감지는 둘 다 명령 모드(Debian 루트, `OPENCI_NETWORK`·프록시 설정에 따른 직접 또는 프록시 경유 설치)로 실행하며, 파생한 스크립트는 `bash -lc`의 인자로 넘기므로 72KiB로 제한합니다(`.openci.yml`의 4096바이트 한도와는 별개).

**워크플로 파생** (`src/workflow.ts`, 파서는 `src/yaml.ts`, 표현식은 `src/expression.ts`): `.github/workflows/*.yml|yaml` 중 `on`에 `push` 또는 `pull_request`가 있는 파일에서 **job 하나**를 골라 bash 스크립트로 바꿉니다. 의존성 0인 작은 엄격 YAML 부분집합 파서를 쓰며(앵커·별칭·태그·탭 들여쓰기·여러 문서는 거절), 파싱하지 못한 파일은 건너뛸 뿐 작업을 깨뜨리지 않습니다.

- **job 선택**: id 또는 이름에 `test`가 있는 job > `ci`/`check` > `build` > 나머지 순입니다. `latest`만 있는 job과 `test-passed`·`tested-*`처럼 다른 시험의 결과를 다루는 job은 시험 job 바로 뒤입니다. `deploy|publish|release|testflight` job은 맨 뒤이고, 고를 수 있는 다른 job이 하나도 없을 때만 같은 순서로 고릅니다. 이름에 `test`가 함께 있으면(`deploy-and-test`, `release-test`; `deploy-testpypi`·`testflight`처럼 올리는 곳의 이름은 제외) 시험으로, `check-release`·`build-release`는 검사와 빌드로 봅니다. 다른 job을 기다리는(`needs`) job은 같은 등급에서 뒤로 갑니다. `needs` 결과만 확인하는 job은 `deploy|publish|release|testflight` job을 뺀 다른 모든 job 뒤로 갑니다. 이렇게 보는 것은 `needs`를 읽고 모든 단계가 `echo`·`exit`·`test`·`[ ]`·`if`·`for` 같은 비교와 출력만 하는 bash 단계일 때뿐입니다. `uses`가 있거나 모르는 단어나 기호가 하나라도 있으면 보통 job으로 봅니다. 규칙을 바꾸면 `bun test/helpers/check-picks.ts`로 실제 저장소 표(`test/fixtures/workflow-picks.json`)와 비교합니다. 파일 이름이 `test`(`latest` 제외)/`ci`를 담으면 먼저입니다. `runs-on`이 리눅스(`ubuntu-*`, `linux`, `self-hosted`, 또는 macOS·Windows가 아닌 값이 하나라도 있는 matrix 표현식)가 아니거나, matrix 조합이 하나도 없거나(빈 축, `exclude`로 모두 제거), `services:`·`container:`가 있거나, `if`가 secrets를 참조하거나 참으로 판정되지 않거나, 건너뛴 단계만 남아 실제로 실행할 `run` 단계가 하나도 없거나(예: secrets 참조), 스크립트가 72KiB를 넘으면 다음 후보로 넘어갑니다. **밖으로 내보내는 일은 하지 않습니다**(`src/delivery.ts`). 어느 job이든 `git push`, 패키지 게시, `docker push`, 릴리스 만들기, 배포를 하는 단계는 빼고 빠진 단계로 알립니다. `--dry-run`, `bash -n`, 이 기기의 주소로 보내는 것, 주석과 `echo`의 글은 해당하지 않습니다. 배포뿐인 job은 고르지 않습니다. 이름이나 `environment`만으로 정하지 않고 단계로 정합니다: (1) 내보내는 단계가 있거나 `environment`가 있는데 코드를 확인할 단계가 남지 않을 때, (2) 내보내는 단계가 있고 이름이 배포만 뜻하며(`lint-and-deploy`는 아님) 시험이 없거나 `environment`까지 있을 때, (3) 한 단계가 시험과 게시를 함께 할 때(둘 중 하나만 뺄 수 없음). matrix가 있으면 조합마다 정하고, 배포인 조합은 건너뛰어 같은 job의 다음 조합을 봅니다. 돌릴 것이 남지 않으면 `no-tests: nothing was run`과 이유로 끝납니다. 워크플로에 적힌 글만 보므로, 알 수 없는 이름의 스크립트가 안에서 게시하는 것은 찾지 못합니다. 조건(`if`)이 앞 작업의 결과(`needs.*`, 흔히 "바뀐 경로" 검사)를 보는 job은 러너가 그 값을 모르므로, 그 job 없이 고른 것이 시험이 아닌 게 확실할 때(린트, 결과 확인용 job)나 고를 것이 없을 때만 씁니다. 이때도 이 저장소의 시험 명령이 분명하고, 내보내는 일이나 Docker를 쓰지 않아야 합니다. 앞 작업의 결과를 지어내지는 않습니다. 단계에서는 여전히 모르는 값이고, 로그에 모른 채 돌렸다고 적습니다.
- **단계**: `run`은 `bash -e`(`shell: bash`는 `-eo pipefail`, `shell: sh`는 `sh -e`, 그 밖의 shell은 건너뜀)로 단계마다 따로 실행하고 `working-directory`(기본 `/work`, `/work` 밖이면 그 단계를 이유와 함께 건너뜀), 단계·job·워크플로 `env`를 지킵니다. 첫 실패에서 `failed`로 끝납니다(`continue-on-error: true`나 참인 표현식만 계속). `$GITHUB_ENV`·`$GITHUB_PATH`는 다음 단계에 이어지고 `sudo`는 권한을 더하지 않고 명령을 그대로 실행하는 파일이라 `sh`·`xargs`·저장소의 스크립트에서도 찾고, `/usr/bin`에도 있어 PATH를 바꿔도 찾습니다(다른 사용자로 실행하거나 모르는 옵션이면 이유를 찍고 실패). 각 단계 앞에 `[openci] step N: <이름>`이 찍히고 건너뛴 단계는 이유와 함께 찍힙니다.
- **`uses:`**: `actions/checkout`은 현재 저장소면 `/work`를 해당 커밋의 git 저장소로 만들고(커밋을 받지 못하면 한 커밋짜리 저장소), `export-ignore`로 압축본에서 빠진 파일을 되살리고 `submodules`·`fetch-depth`를 따르며, `with.path`가 있으면 그 아래로도 복사합니다(다른 저장소·알 수 없는 저장소/ref/path, 워크스페이스 밖 경로는 건너뜀; git 설치나 저장소 만들기 실패는 메모만 남기고 계속). 입력은 GitHub처럼 앞뒤 공백을 떼고 읽습니다. `mlugg/setup-zig`·`goto-bus-stop/setup-zig`는 요청한 zig를 ziglang.org 목록의 체크섬으로 확인해 설치합니다. `uses: ./dir` 로컬 composite 액션은 내부 스텝을 job 스텝과 같은 규칙으로 펼쳐 **할 수 있는 만큼 실행**하고(3단계까지 중첩), 실행하지 못하는 내부 스텝만 이유와 함께 건너뛰어 '빠진 단계'로 적습니다. **액션 전체를 건너뛰는 것은 틀린 결과가 맞아 보일 수 있을 때뿐입니다**(`src/local-action.ts`). 액션 안의 스텝이나 앞선 job 스텝이 (1) 다른 ref·저장소나 모르는 ref·저장소를 checkout하거나, 모르는 값으로 `git checkout`·`clone`·`fetch` 등을 해 시험할 코드를 바꾸거나, (2) 모르는 값(secret, 풀지 못한 식, 러너가 넣지 않는 `GITHUB_*` 변수)을 `GITHUB_ENV`·`GITHUB_PATH`로 뒤 스텝에 넘기는 경우입니다. 값이 어떻게 흘러가는지는 따지지 않습니다. 그런 명령이 있는 스크립트 어디에든 모르는 값이나 그 이름이 하나라도 있으면 해당합니다. 그래서 멈춘 액션이 있으면 뒤의 로컬 액션도 건너뜁니다. 러너가 흉내 내지 못하는 `sudo`(`sudo -u`, `sh`에서 부르는 `sudo` 등)를 쓰는 내부 스텝은 그 스텝만 뺍니다. `action.yml`이 없거나 읽을 수 없거나 composite가 아닌 액션도 건너뜁니다. secret을 받는 입력은 모르는 값이 되어 그 입력을 쓰는 내부 스텝에만 영향을 줍니다. 판단은 워크플로와 `action.yml`의 글로만 하며 액션이 부르는 스크립트 파일 안은 보지 않습니다. 펼치는 도중 72KiB를 넘으면 그 자리에서 멈추고, 다른 job으로 넘어가지 않고 로컬 액션을 건너뜁니다. secret 없이 돈 것이 아닌 명령을 실행한 액션은 job의 실행 단계로 셉니다. 바깥 스텝의 `env:`와 `GITHUB_ACTION_PATH`는 액션 안에서만 보이고, 내부 스텝이 쓴 `GITHUB_ENV`·`GITHUB_PATH`는 다음 job 스텝까지 이어집니다. `continue-on-error: true`면 내부 스텝이 실패할 때 남은 내부 스텝을 건너뛰고 다음 job 스텝을 계속합니다. `actions/setup-go|node|python`·`oven-sh/setup-bun`은 마운트된 런타임을 쓰고 요청한 버전을 로그에 남깁니다. `dtolnay/rust-toolchain`·`actions-rs/toolchain`·`actions-rust-lang/setup-rust-toolchain`은 rustup(`sh.rustup.rs`)으로, `taiki-e/install-action`은 `with: tool:` 목록(쉼표·공백 구분, `도구@버전` 허용; 없으면 `@도구` ref)을 `cargo-binstall`로 설치하고, 목록이 비거나 안전하지 않으면 이유를 남기고 건너뜁니다. 도구를 설치하지 못하면 메모만 남기고 계속합니다. rustup 연결 실패는 단계 실패로 끝나고, `astral-sh/setup-uv`는 astral 설치 스크립트로 설치합니다. `Swatinem/rust-cache`·`actions/cache*`·`actions/upload-artifact*`·`codecov/*`는 필요 없어 건너뛰고, 그 밖의 `uses:`는 이유를 남기고 건너뜁니다.
- **표현식**: `matrix.*`(축의 곱집합에서 `exclude`에 맞는 조합을 빼고 `include` 항목을 매칭되는 조합에 더하거나 새 조합으로 추가하며, 값은 축마다 첫 값·macOS·Windows가 아닌 값 우선, 원래 축 값은 덮어쓰지 않지만 앞선 `include`가 더한 비축 키는 뒤 `include`가 덮어씀), `env.*`, `runner.os`(Linux), `runner.environment`(`github-hosted`: GitHub는 저장소 소유자가 직접 둔 러너만 `self-hosted`라 부르는데 OpenCI의 기기는 GitHub의 것처럼 매번 새로 받는 남의 기기임. `runs-on`이 GitHub의 `ubuntu-*` 이름이거나, 정할 수 없는 식의 마지막 대안이 `|| 'ubuntu-latest'`처럼 그 이름일 때만이고, `self-hosted`나 다른 이름이면 모르는 값. 마지막 대안으로 정한 값은 틀릴 수 있음: `${{ vars.X != 'off' && fromJSON('["self-hosted"]') || 'ubuntu-latest' }}`처럼 적고 GitHub에서는 실제로 소유자의 self-hosted 기기에서 도는 저장소라면, 거기서는 건너뛰는 `github-hosted`용 단계가 OpenCI에서는 돌고 `self-hosted`용 단계는 돌지 않음), `github.workspace`(/work), `github.sha`, `github.repository`, `github.event_name`(push)과 커밋·저장소에서 정해지는 `github.*` 값(`repository_owner`, `event.after` 등)만 풀리고 나머지는 빈 문자열입니다. 이벤트는 항상 push이므로 `github.event.pull_request.*`, `github.head_ref`, `github.base_ref`, `inputs.*`처럼 push에 없는 값은 단계의 조건에서도 비어 있는 것으로 봅니다(job의 `if`에서는 알 수 없는 값으로 두어 고르는 job이 바뀌지 않습니다). 캐시를 복원하지 않으므로 `outputs.cache-hit`은 GitHub에서 캐시가 없을 때와 같이 `actions/cache`·`actions/cache/restore`면 빈 값입니다. 그 밖의 단계는 `true`가 아니라는 것만 확실하므로 `true`와 비교하는 조건만 판정하고, 빈 값인지 `false`인지에 따라 달라지는 조건은 알 수 없는 값으로 둡니다. 없는 단계의 출력과, 조건이 거짓인 단계의 캐시 출력(`cache-hit`·`cache-matched-key`)은 빈 값입니다. 조건이 거짓인 단계의 다른 출력은 알 수 없는 값으로 둡니다. **따옴표 밖에서 `secrets` 컨텍스트나 `github.token`을 참조하는 `run`·`with`·`if`가 있는 단계는 통째로 건너뛰고**, secrets를 참조하는 `env` 값(워크플로·job·단계)은 뺍니다(주입하지 않음). 바깥 env에 같은 이름이 있어도 가려서 식과 셸에서 빈 값처럼 보이고 단계는 그대로 실행됩니다. secrets 때문에 건너뛴 단계는 이름과 이유가 로그와 체크 요약에 남습니다. `if:`는 `always()`·`success()`·`!cancelled()`·matrix·os·`steps.<id>.outcome`/`conclusion` 비교처럼 판정할 수 있어야 하고, 판정할 수 없거나 거짓이면 건너뜁니다. 스크립트를 쓰는 시점에 정해지는 값은 그때 판정하고, `steps.<id>.outcome`/`conclusion`과 `env.*`(앞 단계가 `$GITHUB_ENV`에 쓸 수 있는 값)처럼 실행 중에야 정해지는 값은 스크립트가 실행되며 bash에서 판정합니다. 가려진 `env` 이름은 실행 중 조건에서도 빈 값으로 읽습니다. `continue-on-error` 단계가 실패하면 `outcome`은 `failure`, `conclusion`은 `success`이고, 통과하면 둘 다 `success`입니다. 실행 시점에도 알 수 없는 값(`secrets`, `github.ref`, `needs.*`, `cache-hit`이 아닌 `steps.<id>.outputs` 등)은 이유를 남기고 건너뜁니다. 로컬 composite 액션 안의 조건은 위 `uses:`에 적은 것만 받습니다. `github.action_path`는 액션 안에서만 풀립니다. `actions/checkout`의 `ref`에 쓴 `github.ref`·`github.ref_name`은 시험하는 커밋으로 봅니다.
- **`sparse-checkout`** (명령 모드의 네트워크가 있을 때): 고른 job의 유일한 `actions/checkout`에 `sparse-checkout`이 있고 값이 확실하면, 고정 템플릿보다 그 job을 먼저 고릅니다(호출자 명령과 `.openci.yml`이 여전히 먼저). 압축 소스는 워크플로 파일까지만 읽고 멈추며, 샌드박스 안의 git이 `actions/checkout`과 같은 명령으로 그 파일만 받습니다. 그래서 소스 크기·개수 상한이 걸리지 않고, 정책 스캔도 하지 않습니다. 받기가 세 번 모두 실패하면 그 단계가 실패합니다. **파일이 GitHub와 같다고 글만으로 확실할 때만** 이렇게 하고, 아니면 지금까지처럼 전체를 받습니다. 확실한 경우: checkout이 이 설정이 있는 버전(v3.5.3 이상, 또는 그 전 릴리스의 것이 아닌 커밋)이고, `if`가 없고, 입력이 러너가 아는 것뿐이며 글자 그대로이고(`ref`·`repository`의 `github.sha`·`github.repository`만 예외), job의 다른 단계가 `run`이나 파일을 바꾸지 않는다고 아는 액션(setup·cache·artifact와 러너가 실행하는 것, 안에 checkout이나 모르는 액션이 없는 `.github` 아래 로컬 composite 액션; node·docker 방식은 그 코드가 파일을 바꿀 수 있어 제외)뿐일 때입니다. 워크플로가 `.github` 밖의 로컬 액션을 쓰거나, 워크플로·`action.yml`·`.openci.yml`이 링크이거나, 이 설정을 따르면 고르는 job이 달라져도 전체를 받습니다. 압축 크기가 상한을 넘는다고 GitHub가 알려 준 저장소는 이 판단에 최대 64MB만 받고, sparse가 아니면 전과 같은 글로 거절합니다. 그 사이에 작업자가 멈추거나 시간 예산이 끝나면 중단·예산 글이 나옵니다.

**넓힌 감지**(`src/detect-command.ts`, 워크플로에서 job을 못 골랐을 때): 순서대로 `package.json`의 `scripts.test`(npm 기본값 제외 → `npm ci || npm install` 후 `npm test`, `bun.lock(b)`가 있으면 `bun install` 후 `bun run test`이고 스크립트가 없을 때는 `*.test|spec.*` 파일이 있어야 `bun test`), 어디든 `test_*.py`·`*_test.py`(venv, `pip install -e .[test]`/`requirements*.txt`는 실패해도 계속, `python -m pytest -q`), `Cargo.toml`(rustup 설치 후 `cargo test --locked || cargo test`, `Cargo.lock`이 없으면 `cargo test`), `build.gradle*`/`pom.xml`(`default-jdk-headless` 설치 후 `gradlew test` 또는 `mvn -B test`), `Makefile`의 `test:` 대상(`make test`), `deno.json(c)`(deno 설치 후 `deno test -A`). `go.mod`는 고정 템플릿이 맡습니다.

**프록시 허용 호스트** (`OPENCI_NETWORK=direct`가 아닐 때만. 디스패치 러너는 `direct`라 공개 인터넷에 직접 연결하고 이 목록을 쓰지 않습니다): 기본 목록(`static.rust-lang.org`, `github.com`, `deb.debian.org`, pypi·npm·crates·Go 프록시)에 더해 rustup에 `sh.rustup.rs`, `taiki-e/install-action`의 cargo-binstall 설치 스크립트에 `raw.githubusercontent.com`(바이너리는 `github.com`), uv에 `astral.sh`(`releases.astral.sh`는 선택, 실패하면 `github.com`), deno에 `deno.land`와 `dl.deno.land`, Gradle에 `services.gradle.org`, Maven·Gradle 의존성에 `repo.maven.apache.org`(+ `plugins.gradle.org`), zig(`setup-zig`·`openci_zig`)에 `ziglang.org`(버전 목록·미러 안내 파일·원본 배포본)가 필요합니다. 커뮤니티 미러 호스트는 `https://ziglang.org/download/community-mirrors.txt`에 적혀 있어 함께 허용해야 하며, 막히면 `ziglang.org`에서 직접 받습니다. 막히면 해당 단계가 `failed`로 끝납니다.

### 런타임 구조

세 루트는 각각 자체 완결이어야 합니다. 호스트의 `/usr`, `/lib`는 샌드박스에 없습니다. 필요한 루트 하나만 읽기 전용으로 마운트합니다. 해당 프로젝트에 필요한 변수만 필수이고, 값을 주었다면 `bin/<실행 파일>`이 있어야 합니다.

| 변수 | 샌드박스 경로 | 필요한 파일 |
| --- | --- | --- |
| `OPENCI_GOROOT` | `/opt/go` | `bin/go`와 표준 소스·`pkg`를 포함한 독립 Go 배포본 |
| `OPENCI_NODE_ROOT` | `/opt/node` | `bin/node` |
| `OPENCI_PYTHON_ROOT` | `/opt/python` | `bin/python3`와 표준 라이브러리(`lib/python3.X`)가 있는 재배치 가능한 CPython |

Node·Python 바이너리가 glibc에 동적 링크되어 있으면 루트 안에 `lib/ld-linux-x86-64.so.2`(또는 `lib64/`)와 필요한 `.so` 파일을 함께 두세요. 로더가 있으면 샌드박스의 `/lib64/ld-linux-x86-64.so.2`로 바인드하고 `LD_LIBRARY_PATH=/opt/<런타임>/lib:/opt/<런타임>/lib64`를 설정합니다. 정적(musl) 빌드는 필요 없습니다. x86-64 전용입니다.

### 정적 스캔

실행 전에 풀린 파일을 훑어 널리 알려진 채굴·프록시·스팸 지표를 찾습니다. 문서(`.md .markdown .rst .txt .adoc`)와 ELF가 아닌 바이너리(처음 8000바이트에 NUL)의 내용은 보지 않습니다.

- 채굴: stratum URL, 채굴 소프트웨어 이름, `donate-level`, 대표 풀 도메인, 모네로 주소, `xmrig`류 파일 이름
- 프록시: 대역폭 재판매 프로그램, 터널·프록시 서버 이름, 오픈 프록시 수집·검사 도구
- 스팸: 대량 메일·SMS 발송기, 폭탄·수집기, 스팸 봇, 가짜 팔로워·좋아요 도구

ELF 바이너리(미리 빌드된 실행 파일·`.so`, 실행 권한 유무 무관)는 거부하지 않고 샌드박스 안에서 실행합니다. 대신 파일 **전체** 문자열을 위 지표로 검사하므로, 채굴기 문자열이 들어 있는 바이너리는 예전처럼 걸립니다. ELF가 아닌 바이너리는 위 문장대로 내용을 보지 않고 건너뜁니다.

결과는 규칙 ID와 경로만 로그에 남기고 매치된 내용은 싣지 않습니다. **이 스캔은 휴리스틱이라 오탐과 미탐이 모두 있습니다.** 실제 방어는 자격증명 없음, 읽기 전용 소스, 자원 상한과 네트워크 제한(고정 템플릿은 네트워크 없음, 명령 모드는 공개 인터넷에 닿고 위 `네트워크` 항목의 주소·포트·일부 채굴 풀 도메인을 막음)이고, 스캔은 그 앞의 얇은 필터입니다.

### 격리와 환경 변수

샌드박스는 위의 `격리와 자원 경계` 표와 같은 구성입니다(고정 템플릿은 네트워크 없음, 명령 모드는 공개 인터넷에 직접 연결, 환경 비움, 읽기 전용 루트·소스, 쓰기는 `/tmp` tmpfs만, 자원 상한). 한도와 경로는 같은 환경 변수(`OPENCI_BWRAP`, `OPENCI_PRLIMIT`, `OPENCI_WORK_DIR`, `OPENCI_ARCHIVE_BASE`, `OPENCI_MEM_MB`, `OPENCI_MAX_PROCS`, `OPENCI_TMP_MB`, `OPENCI_CPUS`, `OPENCI_MAX_LOG_KB`, `OPENCI_MAX_*`)로 정하고, 추가로 `OPENCI_NODE_ROOT`, `OPENCI_PYTHON_ROOT`를 받습니다. `OPENCI_API_BASE`, `OPENCI_TOKEN_FILE`, `OPERATOR_ALLOWLIST`는 읽지 않습니다. 작업 디렉터리는 끝나면 지웁니다. `SIGTERM`/`SIGINT`를 받으면 진행 중인 소스 다운로드를 즉시 중단하거나 샌드박스를 죽이고 `error`를 한 줄로 냅니다. 다운로드 단계에서 중단하면 `source download aborted`, 샌드박스 실행 중에 중단하면 `worker aborted the job` 노트가 붙습니다.

## 환경 변수

| 이름 | 필수 | 기본값 | 설명 |
| --- | --- | --- | --- |
| `OPENCI_API_BASE` | 예 | | API 주소. https만 허용하고, http는 loopback만 허용합니다. `?`·`#`가 들어간 주소는 거부합니다. |
| `OPENCI_TOKEN_FILE` | 예 | | 워커 토큰 파일의 절대경로. 모드 `0600`이어야 합니다(그룹·기타 접근 시 거부). 토큰은 환경 변수로 받지 않습니다. |
| `OPERATOR_ALLOWLIST` | 예 | | 허용할 `owner/repo` 목록(공백·쉼표·줄바꿈 구분). 대소문자는 구분하지 않고, 와일드카드는 없습니다. 비어 있으면 시작하지 않습니다. |
| `OPENCI_GOROOT` | 예 | | Go 툴체인 루트(`bin/go` 포함). 샌드박스에 `/opt/go`로 읽기 전용 마운트됩니다. |
| `OPENCI_BWRAP` | 아니오 | `/usr/bin/bwrap` | bubblewrap 실행 파일 경로. 실행 가능한 일반 파일이어야 합니다. |
| `OPENCI_PRLIMIT` | 아니오 | `/usr/bin/prlimit` | util-linux `prlimit` 실행 파일 경로. 실행 가능한 일반 파일이어야 합니다. |
| `OPENCI_WORK_DIR` | 아니오 | `$TMPDIR/openci-runner-<uid>` | 작업별 임시 디렉터리 위치. 만들 수 있는 디렉터리여야 하고 소유자 전용 `0700`이어야 합니다. |
| `OPENCI_ARCHIVE_BASE` | 아니오 | `https://codeload.github.com` | 아카이브 서버. 테스트에서만 loopback으로 바꿉니다. `?`·`#`가 들어간 주소는 거부합니다. |
| `OPENCI_HEARTBEAT_SEC` | 아니오 | `20` | heartbeat 간격(1..20). 테스트 전용 조절값입니다. |
| `OPENCI_MAX_TIMEOUT_SEC` | 아니오 | `600` | 서버가 준 `timeoutSec`의 상한(하한은 1초). |
| `OPENCI_ROOTFS` | 아니오 | | (배치) 명령 모드용 Debian 루트(`bin/bash` 포함, provision.sh의 `debian`). 없으면 명령 모드는 `error`입니다. |
| `OPENCI_COMMAND_B64` | 아니오 | | (배치) 호출자 명령의 base64. `.openci.yml`보다 우선합니다. |
| `OPENCI_NETWORK` | 아니오 | | (배치) 명령 모드 네트워크. `direct`면 러너 호스트에서 직접 연결하고 `OPENCI_PROXY_URL`·`OPENCI_PROXY_TOKEN`을 무시합니다(디스패치 `run.sh`는 `direct`를 넘깁니다). 그 밖의 값이면 아래 프록시 설정을 따릅니다. |
| `OPENCI_PROXY_URL` / `OPENCI_PROXY_TOKEN` | 아니오 | | (배치) 명령 모드의 프록시 주소(`tls://host:port`)와 토큰(`[A-Za-z0-9._-]`, 256자 이하). 둘 다 있고 `OPENCI_NETWORK`가 `direct`가 아니어야 프록시 중계가 켜집니다. |
| `OPENCI_MEM_MB` | 아니오 | `2048` | 샌드박스 전체의 합산 RSS 상한. 프로세스당 주소공간 상한은 이 값의 2배입니다(명령 모드에서는 걸지 않습니다). |
| `OPENCI_MAX_PROCS` | 아니오 | `256` | 샌드박스 안 프로세스·스레드 수 상한(RLIMIT_NPROC). |
| `OPENCI_TMP_MB` | 아니오 | `1024` | 파일 하나의 크기 상한(최대 20480). 고정 템플릿에서는 `/tmp`(tmpfs) 크기이기도 하며 1GiB를 넘지 않습니다. 명령 모드의 `/tmp`는 디스크에 있습니다. |
| `OPENCI_CPUS` | 아니오 | `4` | 샌드박스 안 `GOMAXPROCS`. `RLIMIT_CPU`는 머신 코어 수와 이 값 중 큰 쪽으로 잡습니다. |
| `OPENCI_MAX_LOG_KB` | 아니오 | `256` | API로 보내는 로그 크기. 앞·뒤 절반씩 남기고 가운데를 자릅니다. |
| `OPENCI_MAX_ARCHIVE_MB` | 아니오 | `20` | 내려받는 압축 아카이브 상한. |
| `OPENCI_MAX_UNPACKED_MB` | 아니오 | `100` | 풀린 파일 크기 합계 상한(압축 해제 출력도 이 값으로 제한). |
| `OPENCI_MAX_FILE_MB` / `OPENCI_MAX_ENTRIES` | 아니오 | `20` / `5000` | 파일 하나의 크기 상한 / 엔트리 수 상한. |

## 격리와 자원 경계

샌드박스 구성(`src/sandbox.ts`의 `buildBwrapArgs`)과 각 항목을 확인하는 곳입니다.

| 경계 | 방식 | 확인 |
| --- | --- | --- |
| 네임스페이스 | user, ipc, pid, net, uts, cgroup을 모두 **엄격하게** 분리합니다(`-try` 변형 없음, 하나라도 실패하면 샌드박스가 시작되지 않음). 고정 템플릿은 중첩 user namespace를 `--disable-userns`로 막고, 명령 모드(Debian 루트)는 허용합니다(위 "권한" 참고). | 통합 테스트의 Go 프로브(`probe` 픽스처)가 샌드박스 안에서 직접 확인합니다. |
| 네트워크 | (고정 템플릿. 명령 모드는 위 `네트워크` 항목) 새 net namespace에 `lo`만 있고 외부·호스트 loopback 연결이 모두 실패합니다. 의존성은 `GOPROXY=off`라 표준 라이브러리나 vendor된 코드만 빌드됩니다. | 프로브: 호스트 API 포트·`1.1.1.1`·`::1` 연결 실패, `/proc/net/dev`에 `lo`만 있음. |
| 파일시스템 | 루트는 빈 tmpfs이고 마운트를 마친 뒤 `--remount-ro /`로 읽기 전용으로 만듭니다. Go 툴체인과 소스만 읽기 전용으로 마운트하고(`/usr`, `/etc`, 홈 없음) `/tmp`만 쓰기 가능한 새 tmpfs(크기 제한)입니다. | 프로브: `/`에는 `dev opt proc tmp work`뿐이고, 호스트 경로와 홈이 보이지 않으며, `/`·`/opt/go`·`/work`에는 쓸 수 없고 `/tmp`에만 쓸 수 있음. (프로브가 쓰기 가능한 루트를 실제로 잡아내서 `--remount-ro /`를 추가했습니다.) |
| 환경·자격증명 | `--clearenv` 후 툴체인 변수만 설정합니다. 워커의 환경 변수와 토큰은 들어가지 않고, `HOME=/tmp/home`입니다. 토큰은 파일로만 받고 샌드박스에 마운트하지 않습니다. | 프로브: 카나리 비밀 환경 변수가 보이지 않음. |
| 권한 | 모든 capability가 비어 있고 `NoNewPrivs`가 켜집니다. | 프로브: `/proc/self/status`의 `Cap*`가 0, 중첩 user namespace 생성 실패. |
| 프로세스 | 새 pid namespace입니다(pid 1은 bwrap). 종료 시 namespace째로 사라집니다(`--die-with-parent`). | 프로브 + 포크 폭탄·타임아웃 테스트 뒤 잔존 프로세스 0. |
| 시간 | 서버 `timeoutSec`(상한 `OPENCI_MAX_TIMEOUT_SEC`)까지의 벽시계 타임아웃이고 컴파일 시간을 포함합니다. 프로세스별 `RLIMIT_CPU`는 `timeoutSec × 가용 CPU 수 + 10`초(`가용 CPU 수 = max(머신 코어 수, OPENCI_CPUS)`)라서 멀티코어 작업도 벽시계 타임아웃보다 먼저 죽지 않습니다. | 타임아웃 테스트. |
| 프로세스 수 | `RLIMIT_NPROC=OPENCI_MAX_PROCS`를 **샌드박스 안**에서만 적용합니다(`--block-fd`로 멈춰 둔 상태에서 `prlimit --pid`로 건 뒤 해제). | 포크 폭탄 테스트가 한도에 도달함. |
| 메모리 | 워커가 0.25초마다 샌드박스 프로세스 트리의 RSS 합계를 읽어 `OPENCI_MEM_MB`를 넘으면 전체를 죽입니다. 프로세스별 `RLIMIT_AS`=2배, `GOMEMLIMIT`=75%도 함께 겁니다. | 메모리 hog 테스트. |
| 디스크 | `/tmp` tmpfs 크기와 `RLIMIT_FSIZE`가 `OPENCI_TMP_MB`입니다. 소스는 읽기 전용입니다. | 프로브가 rlimit 값을 확인함. |
| 로그 | `OPENCI_MAX_LOG_KB`만 보냅니다(앞뒤 보존). 누적 출력이 그 32배를 넘으면 작업을 죽입니다. | 절단·폭주 테스트. |

### 알려진 한계 (정직하게)

- **seccomp 필터는 없습니다.** 커널 시스템 콜 표면은 그대로이므로 커널 취약점에 대한 방어는 호스트 패치와 전용 머신 분리에 의존합니다.
- **cgroup 한도는 워커가 직접 걸지 못합니다**(root·위임 필요). 메모리 합계는 0.25초 표본 감시이고, 그 사이의 급증은 프로세스별 `RLIMIT_AS`가 막습니다. 합산 `RLIMIT_AS`나 CPU 시간은 프로세스 수만큼 곱해질 수 있습니다. 커널이 강제하는 합산 한도는 `deploy/openci-runner.service`의 `MemoryMax/TasksMax/CPUQuota`가 담당합니다. tmpfs 사용량은 RSS 감시에 잡히지 않고 `OPENCI_TMP_MB`로만 제한됩니다.
- 워커와 샌드박스가 **같은 UID**로 돕니다. 반드시 이 용도 전용 계정으로 실행하고 그 계정에 다른 자격증명을 두지 않습니다.
- 작업마다 빈 `GOCACHE`로 시작하므로 표준 라이브러리를 매번 다시 컴파일합니다(콜드 실행은 수십 초). 보안을 위해 캐시를 공유하지 않았습니다.
- 소스에 심볼릭 링크가 있으면 거부합니다. 외부 모듈이 필요하면 `vendor/`가 있어야 합니다. cgo(`CGO_ENABLED=0`)와 셸·`/usr` 의존 테스트는 동작하지 않습니다.
- MIT 라이선스 여부는 확인하지 않습니다. 허용 목록에 넣는 운영자의 책임입니다.

## 배포 메모

아래는 `deploy/`의 예시 파일 기준이며, **이 개발 서버에서는 systemd를 실행할 수 없어 검증하지 못했습니다.**

1. 전용 머신에 `bubblewrap`(0.9 이상 권장), `util-linux`(`prlimit`), Bun, Go 툴체인을 설치합니다. 비특권 user namespace가 허용되어야 합니다(`kernel.unprivileged_userns_clone=1`, `user.max_user_namespaces>0`). Ubuntu 24.04 이상은 `kernel.apparmor_restrict_unprivileged_userns=1`이 기본이라 bwrap용 AppArmor 프로파일이 필요합니다. 막혀 있으면 자체 점검이 실패하고 워커는 작업을 받지 않습니다.
2. 전용 사용자 `openci-runner`를 만들고 코드를 `/opt/openci-runner`에 둡니다. `bun install --production`은 필요 없습니다.
3. `/etc/openci-runner/worker-token`에 토큰을 `0600`으로 두고, `deploy/runner.env.example`을 `/etc/openci-runner/runner.env`로 복사해 채웁니다.
4. `deploy/openci-runner.service`(와 선택적으로 `.timer`)를 `/etc/systemd/system/`에 설치합니다. 먼저 `sudo -u openci-runner bun src/main.ts --check`로 점검합니다.
5. 유휴 정지 장비에는 타이머를 두지 말고, 이미 연결된 경우에만 실제 작업을 전달합니다.

## 테스트

```sh
bun run typecheck
bun test --timeout 300000   # 단위 + 로컬 통합
```

통합 테스트는 `127.0.0.1`의 가짜 API와 가짜 아카이브 서버, 그리고 `test/fixtures/go/`와 테스트 안에서 만든 아주 작은 합성 프로젝트만 사용합니다. 서드파티 코드는 내려받지도 실행하지도 않습니다. 배치 테스트는 Node와 Python 런타임도 필요합니다(`OPENCI_NODE_ROOT`, `OPENCI_PYTHON_ROOT`로 지정하거나, 없으면 `PATH`의 `node`와 `~/.local/share/uv/python`의 CPython에 호스트 라이브러리를 복사해 임시 루트를 만듭니다). 외부 네트워크에 접속하지 않습니다. 실제 bubblewrap과 Go가 필요하고(`OPENCI_GOROOT` 또는 `PATH`의 `go`로 찾습니다), Go 컴파일이 콜드로 여러 번 돌기 때문에 몇 분 걸립니다.
