# OpenCI

OpenCI는 GitHub 공개 저장소의 테스트를 대기열에 넣고 결과를 PR에 돌려주는 무료 한정 베타입니다. **공개 저장소 관리자는 가입하고 앱을 설치해 테스트를 요청할 수 있습니다.** 자동 등록과 결과 보고는 운영 중이지만, 실제 실행에는 승인된 배치 장비 배정이 필요합니다. 개인 CPU 공유와 크레딧 발행·정산은 아직 지원하지 않습니다.

[한국어 앱](https://openci.network/ko/app/) · [영어 앱](https://openci.network/app/) · [서비스 기획안](OpenCI-Plan.md) · [내부 실측 보고서](REPORT.md)

## 실행 흐름

1. GitHub로 로그인하고 ‘GitHub 연결하기’로 필요한 공개 저장소만 선택 설치합니다. 앱으로 돌아와 해당 저장소를 켭니다. 계정은 GitHub 계정 번호로 구분하고, 인증된 이메일을 함께 저장합니다. 로그인 세션과 GitHub 토큰은 최대 8시간 보관하며, 토큰은 암호화해 저장합니다.
2. ‘테스트 실행’은 기본 브랜치의 SHA를 고정합니다. 같은 저장소의 PR은 웹훅으로 등록합니다. 포크 자체의 두 브랜치 간 PR은 가능하고, 다른 저장소에서 넘어온 PR은 제외합니다.
3. 운영자가 실행기를 배정하면 Go·Node.js·Python 중 한 가지 고정 템플릿을 격리 실행합니다. 원본 워크플로 YAML은 변경하지도 실행하지도 않습니다. 공개 모드에서 계정당 동시 실행 1건, 작업당 최대 180분입니다.
4. 앱에서 상태·시간·로그를 확인합니다. GitHub 검사에도 결과가 반영됩니다. 실행기가 없으면 대기하며 처리 기한은 보장하지 않습니다.

## 정적 화면 미리보기

`dist/`에 HTML, CSS, JavaScript, 지도 데이터와 글꼴이 들어 있습니다. 페이지 HTML과 `sitemap.xml`·`llms.txt`는 [site/pages.ts](site/pages.ts)와 [site/text](site/text) 문구 표에서 `bun site/build.ts`로 생성하므로, 문구나 페이지 틀, `dist/`의 JavaScript·CSS를 고친 뒤에는 이 명령으로 `dist/`를 다시 만듭니다. 저장소 루트에서 아래 명령을 실행하고 [로컬 미리보기](http://127.0.0.1:8000/)를 엽니다.

```sh
python -m http.server 8000 --bind 127.0.0.1 --directory dist
```

메인 페이지의 빌드 데모·지도·수치·크레딧 계산기는 예시입니다. 정적 서버만으로는 로그인이나 CI가 동작하지 않습니다. 웹 루트에는 `dist/`만 둡니다.

## 파일 구성

- [제어부](server/README.md)는 인증·SQLite 큐·임대·GitHub 검사를 관리합니다. [실행기](runner/README.md)는 별도 전용 Linux 장비에서 동작합니다.
- [운영 서비스](ops/openci.service)와 [웹 경로](ops/openci-https.conf)는 제어부용입니다. [배치 전달기](ops/batch.ts)는 운영자 장비에서 승인된 저장소와 SHA만 전용 VM으로 전달합니다. 초기 데모 전달기는 사용하지 않습니다.
- [앱](dist/app.js)은 가입·저장소 연결·작업 목록·결과 표시를 담당합니다. [한영 검증 화면](evidence/beta/)의 이메일은 예시로 교체했습니다.
- [site/pages.ts](site/pages.ts)와 [style.css](dist/style.css)에 페이지 구조와 반응형 스타일을 정의했습니다. [index.html](dist/index.html)은 이 틀과 문구 표에서 생성된 결과입니다.
- 언어 전환은 정적 언어 메뉴와 [i18n.js](dist/i18n.js)가 처리하고, [main.js](dist/main.js)는 메뉴와 크레딧 계산을 처리합니다.
- [network.js](dist/network.js)는 [land.js](dist/land.js)의 세계지도 데이터를 이용해 러너와 작업 경로를 그립니다.
- 글꼴별 라이선스는 `dist/*-license.txt`에 있습니다.
