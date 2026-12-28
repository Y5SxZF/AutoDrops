# AutoDrops

> Streamless automated Twitch Drops farmer & auto-claimer for **Android APK (Kotlin / Compose)**, **Windows PC (Electron + pure-Node engine)**, and **24/7 OpenWrt Routers (zero-dependency Python 3 stdlib)** — with priority support for **Escape from Tarkov** and all active Twitch Drops campaigns.

**AutoDrops**는 트위치 드롭스(Twitch Drops)를 **영상 재생 없이(Streamless · 영상 트래픽 0B)** 자동으로 적립하고 수령하는 오픈소스 도구입니다. **Android 앱**, **Windows PC 앱**, **OpenWrt 공유기 24/7 에디션** 모두 동일한 실증 검증 프로토콜로 동작합니다.

---

## Downloads / 다운로드 (Releases)

최신 릴리스: [https://github.com/Y5SxZF/AutoDrops/releases/latest](https://github.com/Y5SxZF/AutoDrops/releases/latest)

- `AutoDrops-<tag>-android.apk` — Android 앱 (Android 8.0+, 무영상 포그라운드 서비스)
- `AutoDrops-<tag>-win-portable.exe` — Windows 포터블 데스크톱 앱 (무영상 엔진)
- `AutoDrops-OpenWrt-Router-<tag>.tar.gz` / `.zip` — OpenWrt 공유기 24/7 에디션 번들
- `SHA256SUMS.txt` — 배포 파일 SHA-256 체크섬 (무결성 검증 및 VirusTotal 확인용)

---

## Unified Streamless Engine / 공통 무영상 엔진 원리

3개 플랫폼 모두 실제 Twitch 서버에서 실시간 진행도 상승(`1분/1분`) 및 자동 수령이 검증된 동일 엔진을 사용합니다.

1. **Twitch TV Device OAuth**: 브라우저 쿠키 추출·비밀번호 저장 없이 기기 코드 인증으로 로그인하고, 만료 5분 전 선제 갱신 + HTTP 401/GQL 인증 오류 시 즉시 자동 갱신합니다.
2. **160p30 멀티청크 HLS `HEAD` 하트비트 (20초 주기)**: `allow_audio_only` 없이 `160p30` 플레이리스트의 모든 세그먼트에 keep-alive `HEAD` 요청만 보내 영상 바이트는 0B만 사용합니다.
3. **`minute-watched` 텔레메트리 (59초 주기)**: 인증된 GraphQL `sendSpadeEvents`(gzip+base64) 및 `beacon.twitch.tv/track`(`trowel.twitch.tv/track` 폴백)으로 시청 분 단위를 전송합니다.
4. **`dropCurrentSession` 실시간 폴링 (30초 주기)**: 캐시된 인벤토리 대신 실시간 세션 진행도를 감지해 달성 즉시 동기화 및 자동 수령을 트리거합니다.
5. **Escape from Tarkov 우선 & 전체 게임 지원**: 유료 구독 전용(`requiredSubs > 0`)과 무료 시청 드롭스를 자동 분리하고, 비영어권 `DropsEnabled` 디렉터리 채널(`fromDropsDirectory`)도 누락 없이 지원합니다.

---

## Edition Comparison / 에디션 비교

| 항목 | Android APK | Windows PC App | OpenWrt Router 24/7 |
| --- | --- | --- | --- |
| 실행 환경 | Android 8.0+ (Kotlin / Compose) | Windows 10/11 (Electron / Node 22) | OpenWrt 23.05 / 24.10 / 25.12+ (Python 3) |
| 시청 방식 | 무영상 HLS `HEAD` + Beacon | 무영상 HLS `HEAD` + Beacon | 무영상 HLS `HEAD` + Beacon |
| 영상 트래픽 / WebView | **0B / 없음** | **0B / 없음 (CDP 제거)** | **0B / 없음** |
| 로그인 | TV Device OAuth (키스토어 암호화) | TV Device OAuth (`safeStorage` 암호화) | TV Device OAuth (`0600` 로컬 저장) |
| 특수 권한 | 오버레이 권한 불필요 (`specialUse` FGS) | 일반 사용자 권한 | LAN 전용 웹 대시보드 (수동 포트) |
| 제어 UI | Material 3 다크 네이티브 앱 | 데스크톱 GUI + 시스템 트레이 | 반응형 웹 UI (`http://192.168.1.1:<PORT>`) |

---

## Android APK Quickstart / 안드로이드 앱 설치 및 빌드

### 설치 및 권한 안내
1. 릴리스에서 `AutoDrops-<tag>-android.apk`를 내려받아 설치합니다.
2. 앱 내 **Twitch 기기 로그인**을 눌러 코드를 복사하고 브라우저(`twitch.tv/activate`)에서 승인합니다.
3. **자동 드롭스 시작**을 누르면 알림과 함께 포그라운드 서비스가 가동됩니다.
4. 화면 꺼짐 중 끊김 없이 적립하려면 대시보드의 **배터리 최적화 제외** 안내에서 허용을 권장합니다.

사용하는 권한: `INTERNET`, `ACCESS_NETWORK_STATE`, `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_SPECIAL_USE`, `POST_NOTIFICATIONS`, `WAKE_LOCK`, `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS`, `RECEIVE_BOOT_COMPLETED`. (`SYSTEM_ALERT_WINDOW` / 다른 앱 위에 표시 권한 및 WebView 미사용)

### 직접 빌드
```bash
cd android
./gradlew testDebugUnitTest assembleRelease --no-daemon
```
(`ANDROID_KEYSTORE_PATH` 등 환경 변수가 없으면 자동으로 debug 서명 키로 서명된 설치 가능 APK를 생성합니다.)

---

## Windows Desktop Quickstart / Windows PC 앱 시작하기

### Prerequisites / 요구 사항
- **Node.js** 20 이상 (CI 기준: Node.js 22)
- **npm**

```bash
git clone https://github.com/Y5SxZF/AutoDrops.git
cd AutoDrops
npm ci
```

| 명령어 | 설명 |
| --- | --- |
| `npm run dev` | 개발 모드로 Vite + Electron 동시 실행 |
| `npm run typecheck` | 렌더러 및 Electron 메인 프로세스 TypeScript 타입 검사 |
| `npm test` | Vitest 단위 테스트 실행 (`tests/dropLogic.test.ts`, `tests/streamlessClient.test.ts`) |
| `npm run test:router` | OpenWrt 공유기 데몬 Python 단위 테스트 실행 (`router/test_router.py`) |
| `npm run build` | 아이콘 생성 + 렌더러(`dist/`) + Electron(`dist-electron/`) 빌드 |
| `npm start` | 빌드된 Electron 앱 실행 |
| `npm run dist` | Windows 포터블 `.exe` 패키징 (`release/`, `signExecutable: false`) |

Windows에서는 저장소 루트의 **`AutoDrops.bat`**을 더블 클릭해 실행할 수 있습니다. OAuth 토큰은 Electron `safeStorage`로 암호화되어 `auth.json`에 저장됩니다.

---

## OpenWrt Router 24/7 Deployment / OpenWrt 공유기 24/7 배포 가이드

아래 예시는 표준 OpenWrt 기본값(공유기 IP `192.168.1.1`, SSH 포트 `22`, 계정 `root`) 기준입니다. 본인 환경에 맞게 변경하세요.

### 1. 필수 패키지 설치
- **OpenWrt 23.05 / 24.10 (`opkg`)**:
  ```sh
  opkg update && opkg install python3 python3-openssl python3-urllib ca-bundle
  ```
- **OpenWrt 25.12+ / snapshot (`apk`)**:
  ```sh
  apk update && apk add python3 ca-bundle
  ```

### 2. 배포 (`scp` / `ssh`)
```bash
ssh -p 22 root@192.168.1.1 "mkdir -p /opt/autodrops /etc/autodrops && chmod 700 /etc/autodrops"
scp -O -P 22 router/autodrops_router.py router/ui.html root@192.168.1.1:/opt/autodrops/
scp -O -P 22 router/autodrops.init root@192.168.1.1:/etc/init.d/autodrops
ssh -p 22 root@192.168.1.1 "touch /etc/config/autodrops && uci set autodrops.main=autodrops && uci set autodrops.main.port='<PORT>' && uci set autodrops.main.data_dir='/etc/autodrops' && uci commit autodrops && chmod 600 /etc/config/autodrops"
ssh -p 22 root@192.168.1.1 "sed -i 's/\r$//' /etc/init.d/autodrops && chmod +x /opt/autodrops/autodrops_router.py /etc/init.d/autodrops && /etc/init.d/autodrops enable && /etc/init.d/autodrops restart"
```

Windows PowerShell 보조 스크립트:
```powershell
powershell -ExecutionPolicy Bypass -File .\router\deploy.ps1 -RouterHost 192.168.1.1 -Port 22 -User root -WebPort <PORT>
```

> **보안 주의**: OpenWrt 웹 대시보드 포트(`<PORT>`)는 반드시 **내부망(LAN) 전용**으로만 사용하세요. 절대 WAN으로 포트 포워딩하거나 외부 노출하지 마세요.

---

## Testing & Verification / 테스트 및 검증

```bash
# Windows PC App (Node 22)
npm run typecheck
npm test
npm run build

# OpenWrt Router Edition (Python 3.12)
python -B -W error -m unittest discover -s router -p "test_*.py" -v

# Android App (Kotlin / Compose)
cd android && ./gradlew testDebugUnitTest assembleDebug --no-daemon
```

---

## Repository Structure / 저장소 구조

```text
AutoDrops/
├── android/                 # Kotlin + Jetpack Compose 네이티브 안드로이드 앱 & 단위 테스트
├── assets/                  # Windows 앱 및 트레이 아이콘
├── electron/                # Electron 메인 프로세스, 순수 Node 무영상 엔진, preload
├── router/                  # OpenWrt 24/7 Python 데몬, 웹 UI, procd init, 배포 스크립트, 테스트
├── scripts/                 # 개발 실행 및 아이콘 생성 스크립트
├── shared/                  # 렌더러-메인 공용 TypeScript 타입
├── src/                     # React 대시보드 UI (DeviceAuthDialog 포함)
├── tests/                   # Vitest 단위 테스트
├── AutoDrops.bat            # Windows 간편 실행 스크립트
└── .github/workflows/       # CI(ci.yml) 및 자동 릴리스(release.yml)
```

---

## Disclaimer / 면책 조항

- **비공식 오픈소스 프로젝트**: 본 프로젝트는 **Twitch** 또는 **Battlestate Games (BSG)**와 제휴, 후원 또는 공식 승인 관계가 없습니다.
- **비공식 API 사용**: Twitch 비공식 GraphQL(`gql.twitch.tv`) 및 TV Device OAuth 엔드포인트를 사용합니다. 서비스 약관 준수 및 사용에 따른 책임은 사용자 본인에게 있으며, API 변경 시 동작이 중단될 수 있습니다.
- **타르코프 계정 연동 필수**: 인게임 수령을 위해 BSG 공식 프로필([https://www.escapefromtarkov.com/profile](https://www.escapefromtarkov.com/profile))에서 Twitch 계정을 먼저 연동하세요.

---

## License / 라이선스

This project is licensed under the [MIT License](LICENSE).
