# OpenCI 이그레스 프록시

신뢰할 수 없는 판매자 머신에서 도는 샌드박스 CI 작업이 **패키지 레지스트리에만** 나갈 수 있게 하는 독립 프로세스다. 런타임 의존성 없이 Bun만 쓴다. **지금 게시된 러너는 이 프록시를 쓰지 않는다**: 명령 모드 작업은 공개 인터넷에 직접 연결되고, 고정 템플릿 작업은 네트워크가 없다(`dispatch/public/README.md`).

## 프로토콜

1. 클라이언트가 프록시에 TLS로 접속한다 (`Bun.listen`, 인증서와 키는 환경변수 경로).
2. 첫 줄은 `OPENCI1 <token>\n`. 토큰은 `<runId>.<expiresMs>.<hexHmac>`이고 `hexHmac = HMAC-SHA256(secret, "<runId>.<expiresMs>")` 소문자 16진수다. 형식·서명(상수 시간 비교)·만료 중 하나라도 어긋나면 응답 없이 끊는다. 발급과 검증은 `token.ts`의 `mintProxyToken` / `verifyProxyToken`이며 `node:crypto`만 써서 server/ 에서 그대로 가져다 쓸 수 있다.
3. 서두 뒤는 HTTP/1.1 포워드 프록시 대화다.
   - `CONNECT host:443`: 허용 목록에 있고 포트가 443일 때만 `200 Connection Established` 뒤에 업스트림 TCP로 바이트를 그대로 넘긴다. 아니면 403.
   - `GET|HEAD http://host/path` (절대 형식): apt/deb 미러 호스트의 80 포트만 허용한다. origin-form으로 바꿔 보내고 `Proxy-*` 헤더를 지우며 `Connection: close`를 강제한다. 연결 하나에 요청 하나다. 본문이 있는 요청은 400이다.
   - 형식이 틀린 요청줄·헤더·본문은 400, 형식은 맞지만 GET/HEAD/CONNECT 밖의 메서드이거나 GET/HEAD인데 대상이 절대 형식(http://...)이 아니면 405로 응답하고 끊는다.

## 허용 목록과 주소 검사

`proxy.ts`의 `DEFAULT_ALLOWED_HOSTS`(정확한 호스트 또는 그 하위 도메인)가 기준이다. `OPENCI_PROXY_ALLOW`(쉼표 목록)로 통째로 바꿀 수 있다(스테이징용). 평문 HTTP 대상은 `DEFAULT_PLAIN_HTTP_HOSTS`이고 `OPENCI_PROXY_ALLOW_HTTP`로 바꾼다. 평문 호스트는 허용 목록에도 들어 있어야 한다.

이름을 해석한 결과 중 **하나라도** 사설·루프백·링크로컬·CGNAT·멀티캐스트·예약 대역(IPv4/IPv6)이면 403으로 거부한다. 통과하면 이름이 아니라 검증한 IP로 연결하므로 DNS 재바인딩이 통하지 않는다.

## 한도

토큰(runId)당 동시 연결 32개, 양방향 합산 8 GiB, 연결당 유휴 60초. 넘으면 새 연결을 응답 없이 닫고, 바이트 한도에 닿은 진행 중 연결도 끊는다.

유휴는 양쪽 모두 진행이 없다는 뜻이다. 새로 받은 데이터뿐 아니라 상대가 쌓인 바이트를 받아 간 것도 진행으로 센다. 받아 갔는지는 상대 커널이 확인(ACK)한 바이트로 판단한다(Linux의 `TCP_INFO`). 커널에 물을 수 없으면(glibc가 없거나 Linux가 아닌 곳) 새로 받은 데이터만 진행으로 세므로, 느리게 읽는 상대도 유휴로 끊길 수 있다. 업스트림이 먼저 닫혀도 클라이언트가 남은 응답을 읽고 있으면 끊지 않는다. 남은 응답을 보내는 동안에도 동시 연결 자리를 차지한다. 상한은 두 가지다.

- 바이트를 전혀 받아 가지 않으면 유휴 시간 뒤에 끊는다(`idle`). 확인 주기 때문에 최대 1초 늦을 수 있다. 보낼 것이 남지 않은 유휴 연결은 종료를 알리고 닫으므로, 상대 커널이 이미 받아 둔 바이트는 뒤늦게 읽을 수 있다.
- 확인이 유휴 시간 안에 계속 오면 토큰 만료 시각까지만 둔다(`expired`). 제어부는 지금 토큰을 발급하지 않는다(게시된 러너가 모두 직접 인터넷을 쓴다). 이 상한은 열려 있는 모든 연결에 적용된다.

쉬지 않고 읽어도 약 3~5 KB/s 이하로 느리면 `idle`로 끊겨 남은 응답을 잃을 수 있다. 수신 버퍼가 찬 상대의 커널은 읽은 양을 모아서 한 번에 확인하므로, 그 간격이 유휴 시간을 넘으면 멈춘 상대와 구분할 수 없다. 기본 60초로 잰 값이며, 유휴 시간을 줄이면 더 빠른 상대도 끊길 수 있다.

## 환경변수

| 이름 | 기본값 | 설명 |
| --- | --- | --- |
| `OPENCI_PROXY_TLS_CERT`, `OPENCI_PROXY_TLS_KEY` | 필수 | PEM 경로. 읽을 수 없거나 TLS 초기화에 실패하면 시작 거부 |
| `OPENCI_PROXY_SECRET_FILE` | 필수 | HMAC 비밀값 파일. 시작 때 한 번 읽고 trim, 32바이트 미만이면 시작 거부 |
| `OPENCI_PROXY_HOST`, `OPENCI_PROXY_PORT` | `0.0.0.0`, `8443` | 수신 주소 |
| `OPENCI_PROXY_ALLOW`, `OPENCI_PROXY_ALLOW_HTTP` | 내장 목록 | 쉼표 목록 |
| `OPENCI_PROXY_MAX_CONNECTIONS` | 32 | 토큰당 동시 연결 |
| `OPENCI_PROXY_MAX_BYTES` | 8589934592 | 토큰당 총 바이트 |
| `OPENCI_PROXY_IDLE_SEC` | 60 | 연결당 유휴 초. 2147483 초를 넘으면 시작 거부 |

## 로그

연결마다 JSON 한 줄을 stdout에 남긴다: `{at, run, host, port, method, bytesUp, bytesDown, ms, verdict}`. `run`은 runId 앞 8자이고 토큰과 HMAC은 어디에도 남기지 않는다. `bytesDown`은 업스트림에서 받은 바이트다. 클라이언트가 응답을 다 받기 전에 닫으면 `verdict`는 `ok`가 아니라 `truncated`다.

## 캐시는 없다

이번 버전은 캐시하지 않는다. CONNECT는 클라이언트와 레지스트리 사이의 TLS를 그대로 통과시키는 불투명 터널이라 프록시가 요청·응답을 볼 수 없고, 보려면 TLS를 끊고 다시 맺는 중간자 인증서를 샌드박스에 심어야 하기 때문이다.

나중에 캐시가 필요하면 CONNECT 경로는 그대로 두고, 레지스트리 미러를 별도 엔드포인트로 추가하는 방식이 맞다. 프록시가 `pypi.org`, `registry.npmjs.org` 등을 대신 받아 디스크에 두고(URL·ETag 키, 불변 아티팩트 위주), 러너는 `PIP_INDEX_URL`, `npm_config_registry`, `GOPROXY` 같은 설정으로 그 미러를 가리키게 한다. 인증서를 심을 필요가 없고 같은 토큰·한도 검사를 재사용할 수 있다.

## 개발

```
cd proxy
bun install
bun test
bun check --no-script
```

테스트는 `openssl` CLI로 임시 자체 서명 인증서를 만들고, 업스트림은 127.0.0.1 로컬 서버를 쓴다(해석기·사설 주소 검사·포트 매핑이 주입 가능). 인터넷에는 나가지 않는다. `openssl`이 없으면 통합 테스트를 건너뛴다.
