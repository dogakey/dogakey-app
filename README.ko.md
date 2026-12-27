# dogakey

사람이 지켜보지 않아도 오래 들을 수 있게 만든 애플 뮤직 데스크톱 플레이어입니다.

dogakey는 애플 뮤직 웹 플레이어(music.apple.com)를 [castLabs Electron](https://github.com/castlabs/electron-releases)으로 엽니다. castLabs Electron은 Widevine 재생 모듈이 들어간 Electron입니다. 여기에 작은 감시 스크립트(가드)를 페이지에 넣습니다. 가드는 재생이 멈추거나 시간이 멈추면 알아채고 다시 재생시킵니다. 대기열과 순서, 셔플·반복 설정은 그대로 둡니다.

[English](README.md)

> **베타입니다.** 오래 틀어 두는 용도로 매일 쓰고 있지만, 지금의 애플 웹 플레이어 동작에 기대고 있어 애플이 바꾸면 깨질 수 있습니다. 아래 복구 동작 가운데 일부는 아직 모의 시험으로만 확인했습니다.

> dogakey는 Apple과 관계가 없고 Apple의 승인을 받지 않았습니다. 애플 뮤직 구독이 필요합니다. 재생은 Apple의 웹 플레이어가 그대로 하며, dogakey는 음악을 내려받거나 풀거나 저장하지 않습니다.

## 만든 이유

웹 플레이어로 앨범 한 장을 듣는 데는 문제가 없습니다. 하지만 큰 재생목록을 몇 시간씩 틀어 두면 저절로 멈추는 일이 생깁니다.
- 화면은 「재생 중」인데 재생 시간이 멈춥니다.
- 카탈로그에서 빠진 곡에 닿으면 「알 수 없는 오류」가 뜨고 멈춥니다.
- 새로고침 뒤 다른 나라 스토어로 열려 30초 미리듣기만 나옵니다.
- 대기열이 사라집니다.

dogakey는 이런 경우를 아무도 컴퓨터를 만지지 않은 채로 처리합니다.

## 가드가 하는 일

가드는 1초마다 플레이어를 확인합니다. 대기열 순서는 바꾸지 않습니다.

| 상황 | 동작 |
|---|---|
| 대기열의 곡이 내 국가 카탈로그에서 빠짐 | 플레이어가 그 곡에 닿기 전에 재생 대기열에서만 뺍니다. 재생목록과 보관함은 건드리지 않습니다. |
| 4초 동안 정지 | 다음 곡으로 넘깁니다. |
| 10초 동안 재생 안 됨 | play()를 호출합니다. |
| 재생 중인데 10초 동안 시간이 안 감 | 이미 받아 둔 오디오 안에서 재생 위치를 살짝 앞으로 옮겨 보고, 안 되면 오디오 요소를 다시 켭니다. |
| 그 뒤 20초가 지나도 재생 안 됨 | 계정 국가 스토어로 페이지를 다시 불러오고, 같은 대기열을 같은 순서·같은 곡부터 다시 만듭니다. |
| 복구가 계속 실패 | 2번 실패하면 곡 넘기기를 멈춥니다. 그 뒤로는 1·2·5·15분 간격으로 다시 시도해 대기열을 소진하지 않습니다(이때는 새로고침이 20초보다 늦게 올 수 있습니다). |
| 네트워크 끊김 | 기다립니다. 다시 연결될 때까지 곡 넘기기·새로고침·대기열 변경을 하지 않습니다. |
| 로그아웃 상태(재생을 시작한 뒤) | 로그아웃된 페이지는 새로고침하지 않습니다. 안내 띠를 띄우고 기다리며, 로그인하면 2분 동안 플레이어를 건드리지 않습니다. |
| 재생이 막힌 채 애플이 재생 요청에 401이나 `CONTENT_UNAVAILABLE`로 답함 | MusicKit에 로그인 갱신을 요청하고 지금 곡을 다시 불러온 뒤, 10초 안팎에 재생되는지 봅니다. 안 될 때만 새로고침합니다. |
| 재생 허가 요청이 `MEDIA_LICENSE` 오류로 실패 | 다른 복구보다 먼저 1초 뒤 play()를 다시 부릅니다(최대 2번). |
| 애플 재생 서버가 응답하지 않음(재생 허가·인증서 요청이 5초 넘게 대기, 또는 연결 시간 초과·5xx) | 로컬 복구(재생 위치 이동·곡 다시 불러오기·새로고침)를 하지 않습니다. 화면 위에 「애플 서버가 응답하지 않습니다 — 다시 연결되는지 확인 중입니다」 띠와 「지금 다시 시도」 버튼을 띄우고, 같은 서버를 5·10·20초 뒤, 그 뒤로는 30초마다(30분이 지나면 60초마다) 쿠키·토큰 없이 확인합니다. 응답하면 play()를 한 번 부르고, 5초 안에 재생되지 않으면 곡을 다시 불러옵니다. 일시정지나 다음 곡을 누르면 기다림을 끝냅니다. |
| 애플 페이지에 오류 창이 뜸(「오류가 발생했습니다」 등) | 창을 로그에 남기고 저장합니다(로그 절 참고). 보이는 버튼이 「확인」·「승인」·OK 하나뿐이면 3초 뒤 그 버튼을 한 번 누릅니다. 10분에 3번까지이고, 5초 안에 다시 뜨면 누르지 않습니다. 그 밖의 창은 건드리지 않습니다. `DOGAKEY_NO_AUTOCLOSE=1`로 시작하면 끕니다. 모의 시험만 통과했고 실제 애플 오류 창에서는 아직 동작한 적이 없습니다. |
| 다른 국가 스토어로 열림(미리듣기만 나옴) | 계정 국가 스토어로 다시 불러오고 대기열을 복원합니다. |

직접 재생을 시작하기 전에는 아무것도 하지 않습니다. 직접 일시정지하면 다시 재생을 누를 때까지 저절로 재생하지 않습니다. 새로고침이나 앱 재시작 뒤에도 마찬가지입니다.

그 밖에:
- **빠른 시작:** 큰 보관함 재생목록도 한 곡(첫 곡, 셔플이면 무작위 한 곡)으로 바로 시작합니다. 그동안 전체 목록을 읽어 내 국가 카탈로그에 없는 곡을 빼고, 재생목록 순서나 셔플 순서로 정리해 100곡씩 뒤에 채웁니다. 첫 곡부터 다음 곡·이전 곡·셔플·반복이 모두 됩니다. 대기열에 넣지 못한 곡은 끝에서 한 번 더 시도한 뒤에만 뺍니다. 재생목록의 곡 ID는 `localStorage`에 14일 동안 저장해 두므로, 같은 재생목록을 다시 시작하면 목록 읽기를 건너뛰고 1초 안에 첫 곡이 나옵니다.
- **셔플·반복 설정**은 앱을 다시 켜도 유지됩니다.
- **뒤로 가기:** 상세 화면에서는 사이드바 Apple Music 로고 옆 ‹ 버튼, Alt+← (macOS는 Cmd+[), 마우스 뒤로 버튼으로 돌아갑니다. 앞으로 가기는 Alt+→ 입니다. 음악이 끊기지 않도록 페이지를 다시 불러와야 하는 기록으로는 가지 않습니다.
- **잠금:** 앱 안에서는 Apple 페이지만 열립니다. 다른 링크는 기본 브라우저로 열리며, 웹 주소만 넘깁니다. 카메라·마이크·위치·알림 요청은 거절합니다.
- **키 지연:** 곡이 바뀔 때 앞 곡의 복호화 세션을 바로 닫지 않고 약 20초 뒤에 닫습니다. 앞 곡의 마지막 부분도 끊기지 않고 재생되게 하기 위해서입니다. 끄려면 `localStorage.setItem('dogakey.keydelay', JSON.stringify({enabled:false}))`.
- **iPhone(폰)으로 로그인은 되지 않습니다.** Electron에는 패스키 창이 없어서, Apple 로그인 화면의 패스키 요청은 바로 거절하고 화면이 비밀번호 단계로 넘어가게 합니다. Apple 계정 이메일과 비밀번호로 로그인하세요(Apple이 인증 코드를 요구하면 그 코드도 입력합니다).

## 필요한 것

- Node.js 22.12 이상과 npm
- 애플 뮤직 구독
- 리눅스(x86_64), Windows(x64), macOS(Apple Silicon)에서 씁니다. 장시간 실사용 시험은 **리눅스에서만** 했습니다(Debian 13 X11, Ubuntu 24.04에서는 .deb 설치·실행). macOS·Windows판은 로그인과 재생은 되지만 **장시간 안정화 시험을 하지 않았고**, 잠자기 뒤 동작과 미디어 키도 확인하지 않았습니다.

## 설치

[Releases](https://github.com/dogakey/dogakey-app/releases) 페이지에서 받고, 적힌 SHA-256 값을 확인하세요. 처음 켜면 Widevine CDM을 Google에서 내려받느라 몇 초 걸립니다(파일에는 들어 있지 않습니다). 창에서 Apple Music에 로그인한 뒤 재생목록을 재생하면 됩니다.

- **Debian·Ubuntu**: `dogakey_0.2.1-beta_amd64.deb`를 받아 `sudo apt install ./dogakey_0.2.1-beta_amd64.deb`.
- **그 밖의 리눅스 배포판**: `dogakey-0.2.1-beta.AppImage`를 받아 `chmod +x dogakey-0.2.1-beta.AppImage` 뒤 실행합니다.
- **Windows**: `dogakey-0.2.1-beta_win_x64_setup.exe`를 실행합니다. 코드 서명 인증서가 없어 SmartScreen 경고가 뜰 수 있습니다(추가 정보 → 실행).
- **macOS(Apple Silicon)**: `dogakey_0.2.1-beta_mac_arm64.dmg`를 열어 dogakey를 응용 프로그램으로 옮깁니다. Apple 공증을 받지 않아 첫 실행이 막힐 수 있습니다. 시스템 설정 → 개인정보 보호 및 보안 → 「그래도 열기」로 허용하세요.

macOS·Windows판에는 재생에 필요한 Widevine VMP 서명(castLabs EVS)이 들어 있습니다.

## 소스에서 실행

```sh
git clone https://github.com/dogakey/dogakey-app.git
cd dogakey-app
npm install          # GitHub에서 castLabs Electron(Widevine 포함)을 받습니다
scripts/run.sh       # 리눅스
```

Windows에서는 `scripts\run.cmd`를 실행합니다. 소스에서 바로 실행하면 VMP 서명이 들어가지 않아 Windows·macOS에서는 재생이 실패할 수 있습니다.

설치 파일을 직접 만들려면(결과는 `dist/`):

- 리눅스: `npm run dist:linux`
- macOS·Windows는 VMP 서명용 [castLabs EVS](https://github.com/castlabs/electron-releases/wiki/EVS) 무료 계정이 각자 필요합니다(`pip install castlabs-evs` 뒤 `python3 -m castlabs_evs.account signup`). 기본 파이썬이 아니면 `EVS_PYTHON`에 경로를 지정합니다.
  - macOS: `npm run dist:mac`
  - Windows: `npm run pack:win` 뒤 `powershell -ExecutionPolicy Bypass -File scripts\evs-sign-win.ps1`

처음 켤 때 Widevine 모듈을 받느라 몇 초 걸립니다. 창에서 애플 뮤직에 로그인한 뒤 재생목록을 재생하세요.

### 창이 비어 있는 리눅스 기기

일부 기기에서는 Chromium의 GPU 프로세스나 샌드박스가 시작되지 않습니다. 예를 들어 nouveau 드라이버를 쓰는 오래된 NVIDIA 카드가 그렇습니다. 이때는 로그에 GPU 프로세스 오류가 남고 페이지가 뜨지 않습니다. 그런 경우 이렇게 실행합니다.

```sh
DOGAKEY_LINUX_COMPAT=1 scripts/run.sh
```

이 설정은 `--no-sandbox --no-zygote --in-process-gpu`를 붙입니다. Chromium 샌드박스가 꺼지므로 기본 실행이 안 될 때만 쓰세요.

## 로그

앱은 날짜별로 로그 파일을 하나씩 쓰며 한 파일은 2MB까지만 쌓습니다. 14일 지난 파일은 지우고, 로그 폴더가 50MB를 넘으면 오래된 파일부터 지웁니다. 기본은 기본 로그만 남깁니다: 시작, 오류·경고, 가드 조치, 오류 창, 라이선스 재시도, 로그인 타임라인, 재생이 멈출 때의 미디어 상태. 곡마다 찍는 진단 줄(`diag-boundary`, `diag-sb`, `diag-key`, `diag-samples`, `diag-summary`, `keydelay ran/close`)은 `DOGAKEY_DEBUG=1`로 앱을 시작했을 때만 남깁니다.

| OS | 폴더 |
|---|---|
| 리눅스 | `~/.local/state/dogakey/` |
| Windows | `%LOCALAPPDATA%\dogakey\logs\` |
| macOS | `~/Library/Logs/dogakey/` |

로그에 남는 것:
- **앱 시작과 페이지 불러오기**, Widevine 모듈 준비 여부
- **가드가 한 모든 조치와 그 이유.** 예: 「clock frozen for 10s … nudging the playhead」, 「reloading page, will resume at queue index 24 of 1095」, 「restore complete」
- **재생이 멈춘 순간 오디오 요소의 상태:** 준비 상태, 현재 위치, 받아 둔 구간, 오류, 최근 미디어 이벤트. 스트림이 끊긴 것인지 재생 장치가 걸린 것인지 가르는 데 쓰는 자료입니다.
- **페이지 경고·오류와 실패한 요청**(HTTP 4xx/5xx, 네트워크 오류). 분당 10줄까지만 남깁니다. 스트림·라이선스 주소의 토큰이 들어 있는 쿼리 문자열과 `#` 뒷부분은 잘라 냅니다. 쿠키·토큰·비밀번호는 남기지 않습니다.
- **로그인 흐름**(`auth-trace` 줄): MusicKit이 언제 생겼는지, 언제 로그인됐는지, 토큰이 바뀐 시점(해시 앞 6자리만).
- **멈춤 진단**: 재생이 멈추면 그 앞뒤의 미디어 버퍼 동작과, 직전 60초 동안의 Chromium 미디어 이벤트(`media-<시각>.log`). 미디어 버퍼 오류는 동작별·오류 이름별로 셉니다.
- **오류 창**(`page-dialog` 줄): 애플 페이지에 오류 창이 뜨면 그 문구, 직전 20초 동안 실패한 애플 응답 요약, 창이 사라진 시각. 페이지 사본(`dialog-<시각>.html`)과 화면 캡처(`dialog-<시각>.png`)를 로그 옆에 본인만 읽을 수 있게 저장하며, 하루 5개·전체 30개까지만 둡니다.

로그에는 들은 곡 제목, 재생목록 ID, 국가 스토어가 남습니다. 저장된 오류 창 페이지·캡처에는 그때 화면에 보이던 것(보관함 포함)이 그대로 담깁니다. 공개 이슈에 로그를 붙이기 전에 확인해 주세요.

`scripts/stats.sh [날짜 패턴]`은 로그를 요약합니다. 앱 시작, 복구, 새로고침, 네트워크 끊김, 로그아웃, 복원 문제 횟수를 보여 줍니다.

## 고급 설정

가드의 시간 값은 페이지 `localStorage`의 `dogakey.config` 키에 JSON으로 넣어 바꿀 수 있습니다. Ctrl+Shift+I로 개발자 도구를 열고 콘솔(Console) 탭에서 이렇게 입력합니다. 아래 표의 키만, 0 이상의 숫자만 쓰입니다.

```js
localStorage.setItem('dogakey.config', JSON.stringify({ frozenMs: 15000, refreshHours: 12 }))
```

| 키 | 기본값 | 뜻 |
|---|---|---|
| `stoppedMs` | 4000 | 이만큼 정지하면 다음 곡으로 |
| `notPlayingMs` | 10000 | 이만큼 재생 안 되면 play() 호출 |
| `frozenMs` | 10000 | 시간이 이만큼 멈추면 멈춤 복구 시작 |
| `stage2Ms` | 20000 | 첫 조치 뒤 이만큼 지나도 재생 안 되면 새로고침 |
| `refreshHours` | 0 | 이 시간이 지나면 곡이 끝날 때 계획 재시작(0 = 안 함) |
| `ahead` | 100 | 카탈로그에 있는지 미리 확인할 다음 곡 수 |
| `removeAtRemaining` | 4 | 재생 중에는 곡이 이 초만큼 남았을 때만 없는 곡을 대기열에서 뺌 |
| `restoreValidMs` | 2592000000 | 저장한 대기열을 복원용으로 보관하는 기간(30일) |

## 시험

```sh
npm test                                                        # 가짜 플레이어·시계·네트워크로 하는 단위 시험
node test/guard-sim.js src/guard/player-guard.js stopped 40    # frozen, signedout, recover, paused 도 있음
```

`npm test`는 주소, 재생 허가 재시도, 키 지연, 대기열, 서버 대기, 로그인 복구, 멈춤 진단, 오류 창 시험을 돌립니다. `guard-sim.js`는 가짜 플레이어를 상대로 가드를 지정한 시간(분)만큼 돌리고, 가드가 한 조치를 셉니다. `*-electron.js`는 화면이 있어야 하며 실제 Electron 창을 띄웁니다.

## 구성

```
src/main.js                 Electron 메인 프로세스: 창, 사용자 에이전트, 로그, 패스키 우회
src/guard/player-guard.js   music.apple.com 페이지에 넣는 가드
src/guard/srvwait-main.js   애플 재생 서버 무응답 감지(main 프로세스)
src/guard/keydelay.js       앞 곡 복호화 세션 지연 닫기
src/guard/authtrace.js      로그인 흐름 기록(관찰만)
src/guard/diag.js, appendlog.js  멈춤 진단(관찰만)
src/nav.js                  뒤로·앞으로 처리
scripts/                    실행 파일과 로그 요약
test/                       단위·모의·Electron 시험
assets/icon.png             앱 아이콘
```

## 라이선스

[MIT](LICENSE).

Widevine 모듈은 실행할 때 castLabs Electron이 받아 오며, Google의 별도 약관을 따릅니다. Apple Music과 MusicKit은 Apple Inc.의 상표입니다.
