# AutoDrops

> Automated Twitch Drops watcher & auto-claimer for **Windows Desktop (Electron)** and **24/7 OpenWrt Routers (zero-dependency Python 3 stdlib)**, with priority support for **Escape from Tarkov** and full support for all active Twitch Drops campaigns.

**AutoDrops**는 트위치 드롭스(Twitch Drops)를 자동으로 시청·진행·수령할 수 있는 오픈소스 도구입니다. **Windows 데스크톱 앱**과 PC를 켜두지 않아도 동작하는 **OpenWrt 공유기 24/7 에디션** 두 가지를 하나의 저장소에서 제공합니다.

---

## Downloads / 다운로드 (Releases)

최신 릴리스: [https://github.com/Y5SxZF/AutoDrops/releases/latest](https://github.com/Y5SxZF/AutoDrops/releases/latest)

- `AutoDrops-OpenWrt-Router-<tag>.tar.gz` / `.zip` — OpenWrt 공유기 24/7 에디션 번들
- `AutoDrops-<tag>-win-portable.exe` — Windows 포터블 데스크톱 앱
- `SHA256SUMS.txt` — 배포 파일 SHA-256 체크섬 (무결성 검증 및 VirusTotal 확인용)

---

## Key Features / 주요 기능

### Shared Drops Engine / 공통 드롭스 엔진
- **Escape from Tarkov 우선 지원**: 타르코프(`Escape from Tarkov` / `Arena`) 캠페인을 최우선으로 정렬하고 감지 시 자동 시작(`tarkovWatchlistAutoStart`)합니다.
- **무료 시청 드롭스 / 유료 구독 전용 드롭스 자동 분리**: `requiredSubs > 0`인 구독 전용 드롭스와 일반 시청 드롭스(`Quest Drops` 등)가 한 캠페인에 섞여 있어도, 무료로 획득 가능한 시청 드롭스만 자동으로 선별해 파밍합니다.
- **전체 활성 Twitch Drops 캠페인 지원**: 타르코프 외의 모든 활성 드롭스 캠페인도 동일하게 조회·활성화/비활성화·우선순위 정렬·자동 수령할 수 있습니다.
- **채널 필터링 및 우선순위**: 선호 채널(`preferredChannels`) 우선 선택 및 차단 채널(`blockedChannels`) 제외를 지원합니다.

### Windows Desktop App / Windows 데스크톱 앱
- **백그라운드 160p 음소거 시청기**: Electron 숨김 창에서 160p 최저 화질·음소거·채팅 접기 상태로 자동 시청하며, 필요 시 미리보기 창을 토글할 수 있습니다.
- **자동 수령 (Auto-Claim)**: 조건이 충족된 드롭스를 주기적으로 감지하여 인벤토리에서 자동 수령합니다.
- **Windows 시스템 트레이**: 창 닫기 시 트레이로 최소화, 트레이 메뉴에서 시작/중지·미리보기 토글·즉시 동기화·종료를 지원합니다.
- **독립 Twitch 세션**: `persist:twitch` 파티션에 로그인 세션을 저장하며 앱 재실행 시 유지됩니다.
- **간편 실행 및 포터블 빌드**: `AutoDrops.bat` 원클릭 실행 또는 `npm run dist`로 Windows 포터블 `.exe` 빌드를 지원합니다.

### OpenWrt Router 24/7 Edition / OpenWrt 공유기 24/7 에디션
- **외부 의존성 제로 (Python 3 stdlib only)**: `pip` 설치 없이 OpenWrt의 기본 `python3` 표준 라이브러리만으로 동작합니다.
- **Twitch TV Device OAuth 로그인**: 별도 브라우저 쿠키 추출 없이 기기 코드 인증으로 로그인 및 토큰 자동 갱신을 수행합니다.
- **초경량 Watch Heartbeat**: 영상을 디코딩하지 않고 HLS `HEAD` 요청과 Twitch Beacon `minute-watched` 하트비트(약 59초 주기)로 시청 시간을 누적합니다.
- **LAN 전용 웹 대시보드 (수동 지정 포트 `<PORT>`)**: 동일 내부망의 PC/스마트폰 브라우저에서 상태 확인, 캠페인 토글, 우선순위 조정, 수동 수령 및 로그 확인이 가능합니다. (기본 하드코딩 포트 없음 — 설치 시 직접 지정)
- **CSRF / Host 검증 보호**: 웹 API 요청에 대한 Host 및 출처 검증으로 내부망 대시보드의 악의적인 교차 출처 요청을 차단합니다.
- **NAND 플래시 수명 보호**: 상태 파일(`state.json`)을 임시 파일 작성 → `fsync` → 원자적 교체(`os.replace`) 방식으로 최소한만 기록하며, 데이터 디렉터리(`0700`)와 상태 파일(`0600`) 권한을 제한합니다.
- **`procd` 서비스 연동**: `router/autodrops.init` 스크립트가 UCI `network.lan.ipaddr`에서 LAN IP를 자동 감지(`/etc/config/autodrops`로 재정의 가능, 실패 시 `0.0.0.0` 폴백)하고 `python3 -B`로 실행하며 부팅 시 자동 실행 및 자동 재시작을 지원합니다.

---

## Edition Comparison / 에디션 비교

| 항목 | Windows Desktop App | OpenWrt Router 24/7 Edition |
| --- | --- | --- |
| 실행 환경 | Windows 10/11 (Node.js / Electron) | OpenWrt 23.05 / 24.10 / 25.12+ (Python 3) |
| PC 상시 구동 | 필요 | 불필요 (공유기 단독 24/7 동작) |
| Twitch 로그인 | 앱 내 Twitch 웹 로그인 (`persist:twitch`) | TV Device OAuth 기기 코드 인증 |
| 시청 방식 | Electron 백그라운드 플레이어 (160p 음소거) | HLS `HEAD` + Beacon 하트비트 |
| 제어 인터페이스 | 데스크톱 GUI + Windows 시스템 트레이 | LAN 전용 웹 대시보드 (`http://192.168.1.1:<PORT>`) |
| 외부 런타임 의존성 | React, Electron, Lucide | 없음 (Python 3 표준 라이브러리 전용) |

---

## Windows Desktop Quickstart / Windows 데스크톱 앱 시작하기

### Prerequisites / 요구 사항
- **Node.js** 20 이상 (CI 기준: Node.js 22)
- **npm**

### Install, Build & Run / 설치·빌드·실행

```bash
git clone https://github.com/Y5SxZF/AutoDrops.git
cd AutoDrops
npm ci
```

| 명령어 | 설명 |
| --- | --- |
| `npm run dev` | 개발 모드로 Vite + Electron 동시 실행 |
| `npm run typecheck` | 렌더러 및 Electron 메인 프로세스 TypeScript 타입 검사 |
| `npm test` | Vitest 단위 테스트 실행 (`tests/dropLogic.test.ts`) |
| `npm run test:router` | OpenWrt 공유기 데몬 Python 단위 테스트 실행 (`router/test_router.py`) |
| `npm run build` | 아이콘 생성 + 렌더러(`dist/`) + Electron(`dist-electron/`) 빌드 |
| `npm start` | 빌드된 Electron 앱 실행 |
| `npm run dist` | Windows 포터블 `.exe` 패키징 (`release/`, `signExecutable: false`) |

Windows에서는 저장소 루트의 **`AutoDrops.bat`**을 더블 클릭하면 의존성 설치 → 빌드 → 앱 실행이 자동으로 진행됩니다. Windows 시작 프로그램 자동 실행은 포터블 환경 변수(`PORTABLE_EXECUTABLE_FILE`)를 우선 참조하여 `.exe` 이동 없이 동작합니다.

> **참고**: `release/` 폴더의 포터블 실행 파일(`.exe`)은 용량이 크고 빌드 환경 경로가 포함될 수 있으므로 Git 저장소에 포함하지 않고 GitHub Releases로 배포하는 것을 권장합니다.

---

## OpenWrt Router 24/7 Deployment / OpenWrt 공유기 24/7 배포 가이드

아래 예시는 표준 OpenWrt 기본값(공유기 IP `192.168.1.1`, SSH 포트 `22`, 계정 `root`)을 기준으로 합니다. 본인의 공유기 환경에 맞게 IP/포트를 변경해 사용하세요.

### 1. Install Python 3 & CA Certificates / 필수 패키지 설치

OpenWrt 버전에 따라 패키지 관리자가 다릅니다. SSH로 공유기(`ssh -p 22 root@192.168.1.1`)에 접속한 뒤 해당 버전의 명령을 실행하세요.

**OpenWrt 23.05 / 24.10 (`opkg`):**
```sh
opkg update
opkg install python3 python3-openssl python3-urllib ca-bundle
```
(플래시 용량이 부족한 경우 `opkg install python3-light python3-urllib python3-openssl python3-email python3-codecs ca-bundle`로 최소 패키지만 설치할 수 있습니다.)

**OpenWrt 25.12+ / snapshot (`apk`):**
```sh
apk update
apk add python3 ca-bundle
```

> **TLS 인증서 확인**: `/etc/ssl/certs/ca-certificates.crt` 파일이 없거나 공유기 시스템 시간이 NTP로 동기화되지 않으면 Twitch HTTPS API 호출이 실패합니다. 반드시 `ca-bundle` 설치 및 시스템 시간을 확인하세요.

### 2. Deploy via `scp` / `ssh` (Recommended, Cross-Platform)

Windows(내장 OpenSSH), macOS, Linux 어디서나 표준 `ssh`/`scp`로 배포할 수 있습니다.

```bash
# 1) 디렉터리 준비
ssh -p 22 root@192.168.1.1 "mkdir -p /opt/autodrops /etc/autodrops && chmod 700 /etc/autodrops"

# 2) 데몬, 웹 UI, init 스크립트 업로드 (OpenSSH 9+ 환경에서 Dropbear 호환을 위해 -O 추가 권장)
scp -O -P 22 router/autodrops_router.py router/ui.html root@192.168.1.1:/opt/autodrops/
scp -O -P 22 router/autodrops.init root@192.168.1.1:/etc/init.d/autodrops

# 3) 수동 웹 포트 설정 (예: 원하는 1-65535 포트 입력)
ssh -p 22 root@192.168.1.1 "touch /etc/config/autodrops && uci set autodrops.main=autodrops && uci set autodrops.main.port='<PORT>' && uci set autodrops.main.data_dir='/etc/autodrops' && uci commit autodrops && chmod 600 /etc/config/autodrops"

# 4) 권한 설정(및 LF 줄바꿈 보장) 후 서비스 활성화·시작
ssh -p 22 root@192.168.1.1 "sed -i 's/\r$//' /etc/init.d/autodrops && chmod +x /opt/autodrops/autodrops_router.py /etc/init.d/autodrops && /etc/init.d/autodrops enable && /etc/init.d/autodrops restart"
```

### 3. Deploy via `router/deploy.ps1` (Windows PowerShell)

Windows에서는 보조 스크립트 `router/deploy.ps1`를 사용할 수도 있습니다(기본값: `-RouterHost "192.168.1.1"`, `-Port 22`). `-WebPort`를 생략하면 실행 중 대화형으로 웹 대시보드 포트를 입력받으며, 지정한 값은 `/etc/config/autodrops`에 저장됩니다. 기본적으로 내장 OpenSSH(`ssh`/`scp`)를 사용하며, OpenSSH 9+ 환경에서는 Dropbear 호환을 위해 `-O` 레거시 SCP 모드를 자동 감지하고 OpenSSH가 없거나 `-UsePutty` 지정 시 PuTTY(`plink`/`pscp`)로 폴백합니다.

```powershell
powershell -ExecutionPolicy Bypass -File .\router\deploy.ps1 -RouterHost 192.168.1.1 -Port 22 -User root -WebPort <PORT>
```

배포가 끝나면 내부망 브라우저에서 지정한 포트로 접속해 TV Device OAuth 로그인을 진행하세요:

```text
http://192.168.1.1:<PORT>
```

상태 확인용 헬스 체크:

```bash
curl http://192.168.1.1:<PORT>/api/health
```

### CLI Options & Service Management / CLI 옵션 및 서비스 관리

`router/autodrops_router.py` 주요 옵션:
- `--host` : 바인드 IP (기본값: `192.168.1.1`, LAN 인터페이스 전용 권장)
- `--port` : **필수** HTTP 포트 (`1–65535`, 생략 시 `AUTODROPS_PORT` 환경 변수 참조; 기본 하드코딩 포트 없음)
- `--data-dir` : 상태 파일 저장 디렉터리 (기본값: `/etc/autodrops`)
- `--allowed-hosts` : 추가 허용 `Host` 헤더 목록 (쉼표 구분, 선택 사항)
- `--ui` : 웹 대시보드 HTML 경로 (기본값: 스크립트와 같은 디렉터리의 `ui.html`)

(`router/autodrops.init`은 `/etc/config/autodrops`의 `port`(필수), `host`, `data_dir`, `allowed_hosts` 설정을 읽으며, `host` 미설정 시 UCI `network.lan.ipaddr`을 자동 감지합니다.)

서비스 제어 명령:
```sh
/etc/init.d/autodrops status
/etc/init.d/autodrops restart
/etc/init.d/autodrops stop
logread -e autodrops
```

---

## Testing & Verification / 테스트 및 검증

```bash
# Desktop App (Node 22)
npm run typecheck
npm test
npm run build

# OpenWrt Router Edition (Python 3.12)
python -m unittest discover -s router -p "test_*.py" -v
```

GitHub Actions(`.github/workflows/ci.yml`)가 `main` 브랜치 push/PR마다 Node 22 및 Python 3.12 환경에서 위 검사를 자동 실행합니다.

---

## Repository Structure / 저장소 구조

```text
AutoDrops/
├── assets/                  # 앱 및 트레이 아이콘 (scripts/generate-icons.mjs로 생성)
├── electron/                # Electron 메인 프로세스, preload, Twitch GQL·시청·수령 서비스
├── router/                  # OpenWrt 24/7 Python 데몬, 웹 UI, procd init, 배포 스크립트, 테스트
├── scripts/                 # 개발 실행 및 아이콘 생성 스크립트
├── shared/                  # 렌더러-메인 공용 TypeScript 타입
├── src/                     # React 대시보드 UI
├── tests/                   # Vitest 단위 테스트
├── AutoDrops.bat            # Windows 데스크톱 앱 간편 실행 스크립트
├── vite.config.mts          # Vite 빌드 설정
├── vitest.config.mts        # Vitest 테스트 설정
└── .github/workflows/ci.yml # Node 22 / Python 3.12 CI 워크플로우
```

---

## Security & Privacy Notes / 보안 및 개인정보 안내

- 런타임 사용자 설정 및 인증 상태(`state.json`, `settings.json`, `history.json`, `.env*`, `*.log`)는 `.gitignore`로 제외되어 저장소에 커밋되지 않습니다.
- 공유기의 `/etc/autodrops` 디렉터리는 `0700`, `state.json`은 `0600` 권한으로 생성되어 `root` 외 계정 접근을 차단합니다.
- `router/autodrops.init` 등 리눅스 실행 스크립트는 `.gitattributes`를 통해 항상 LF 줄바꿈을 유지합니다.

---

## Disclaimer / 면책 조항

- **비공식 오픈소스 프로젝트**: 본 프로젝트는 **Twitch** 또는 **Battlestate Games (BSG)**와 제휴, 후원 또는 공식 승인 관계가 없습니다.
- **비공식 API 사용**: 본 도구는 Twitch의 비공식 GraphQL(`gql.twitch.tv`) 및 TV Device OAuth 엔드포인트를 사용합니다. 서비스 약관(ToS) 준수 여부 및 사용에 따른 책임은 전적으로 사용자 본인에게 있으며, Twitch API 변경 시 사전 예고 없이 동작이 중단될 수 있습니다.
- **Escape from Tarkov 계정 연동 필수**: 인게임에서 타르코프 드롭스를 정상적으로 수령하려면 반드시 BSG 공식 프로필 페이지([https://www.escapefromtarkov.com/profile](https://www.escapefromtarkov.com/profile))에서 Twitch 계정을 사전 연동해야 합니다.
- **LAN 전용 경고 (WAN 노출 절대 금지)**: OpenWrt 공유기 에디션의 웹 대시보드(직접 지정한 `<PORT>`)는 **내부망(LAN) 전용**입니다. 절대로 포트 포워딩하거나 방화벽에서 WAN으로 외부 노출하지 마세요.

---

## License / 라이선스

This project is licensed under the [MIT License](LICENSE).
