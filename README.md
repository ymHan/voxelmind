# VoxelMind

VoxelMind는 자연어로 받은 건축 요청을 블록 배치 계획으로 바꾸고, 사용자가 미리 보고 승인한 계획만 복셀 세계(Minecraft)에서 안전하게 실행·검증하는 AI 건축 엔진입니다.

> **한눈에 보는 실행 흐름**
>
> **서버 시작 → 상태 확인 → 건축 요청 → 계획 확인 → 승인 → 건축 실행 → 게임에서 관람 → 종료**

---

## 목차

- [1. 프로젝트 소개](#1-프로젝트-소개)
- [2. 현재 개발 상태](#2-현재-개발-상태)
- [3. 주요 기능](#3-주요-기능)
- [4. 빠른 시작](#4-빠른-시작)
- [5. 설치 및 실행 환경](#5-설치-및-실행-환경)
- [6. Windows 사용자 실행 방법](#6-windows-사용자-실행-방법)
- [7. WSL 터미널 실행 방법](#7-wsl-터미널-실행-방법)
- [8. 건축 요청 및 실행 방법](#8-건축-요청-및-실행-방법)
- [9. 마인크래프트에서 건축 결과 확인 방법](#9-마인크래프트에서-건축-결과-확인-방법)
- [10. 취소 및 복구 방법](#10-취소-및-복구-방법)
- [11. 서버 종료 방법](#11-서버-종료-방법)
- [12. 자주 발생하는 문제와 해결 방법](#12-자주-발생하는-문제와-해결-방법)
- [13. 현재 지원 범위와 한계](#13-현재-지원-범위와-한계)
- [14. 시스템 아키텍처](#14-시스템-아키텍처)
- [15. 개발 로드맵](#15-개발-로드맵)
- [16. 개발 환경 및 테스트](#16-개발-환경-및-테스트)
- [17. 관련 문서](#17-관련-문서)

---

## 1. 프로젝트 소개

VoxelMind의 핵심 흐름은 **자연어 목표 → 세계 관찰 및 설계 → 계획 생성·검증 → 명시적 사용자 승인 → 순차 블록 실행 → 전체 목표 재관찰 확인**입니다.

```mermaid
flowchart LR
  U["사용자 요청<br/>(CLI)"] --> P["1. 계획 준비<br/>(prepare, 쓰기 0회)"]
  P --> G["2. 미리보기 확인<br/>(get)"]
  G --> A["3. 명시적 승인<br/>(approve)"]
  A --> E["4. 순차 건축 실행<br/>(execute)"]
  E --> V["5. 전체 목표 재관찰<br/>(COMPLETED)"]
  V --> VIEW["6. 별도 관람 서버 확인<br/>(관전자 모드)"]
```

- **승인 전 쓰기 0회**: 계획을 만들고 미리 볼 때까지는 Minecraft 세계의 블록을 단 1개도 변경하지 않습니다.
- **결과 불명(`UNKNOWN`) 재발행 금지**: 응답이 유실되거나 프로세스가 강제 종료되어 결과를 알 수 없는 쓰기는 자동 재전송하지 않고, 서버 처리 종결 증거(`mccls-v2`)와 종결 이후 재관찰(`mcobs-v2`)을 영속 기록할 때까지 해당 세계를 격리합니다. ([실행 계약](docs/INTERFACES.md) · [보안 정책](docs/SECURITY.md))
- **장기 목표**: 현재의 5×4×5 기준 집 자동 건축 엔진을 기반으로, 향후 실제 LLM 연동(M4), MCP 연결(M5)을 거쳐 경복궁과 같은 대규모 복합 건축물의 조사·설계·분할 시공·검증·복원(M6~M12)까지 확장하는 것을 목표로 합니다.

---

## 2. 현재 개발 상태

현재 **M0 · M1 · M2 · M3 전체 완료 (`PASS`)** 상태이며, **[M4 10-B3 오프라인 승인·복원 검증](docs/M4_APPROVAL_AUTHORITY.md)**를 완료했습니다. 실제 API 실증인 10-B는 차단되어 있어 M4 10은 미완료입니다.

| 마일스톤    | 상태                | 핵심 내용                                                                                                                                                                           | 상세 문서                                                                                                               |
| ----------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| **M0**      | 완료 (`PASS`)       | 모노레포·빌드·타입·린트·테스트 기준선 구성                                                                                                                                          | [개발 로드맵](docs/ROADMAP.md)                                                                                          |
| **M1**      | 완료 (`PASS`)       | 공통 계약(`shared`), 관찰·계획 컴파일·정책 검증 엔진                                                                                                                                | [M1 검증 보고서](docs/M1_VERIFICATION.md)                                                                               |
| **M2**      | 완료 (`PASS`)       | 로컬 작업 서비스(`agent-core`), 영속 파일 저널, OS `flock` 잠금, CLI 시뮬레이션 프로파일(`AT-01~11`)                                                                                | [M2 최종 검증](docs/M2_VERIFICATION.md) · [M2 CLI 데모](docs/M2_CLI_DEMO.md)                                            |
| **M3**      | 완료 (`PASS`)       | 실제 Minecraft Paper `1.21.11` Build `133` + `VoxelMindBridge` v0.1.0 연동, 기준 집 80블록 건축·재시작 보존·역순 복구(`AT-01~05`, `AT-10`), 80/256/512블록 성능 실측·지원 한도 확정 | [M3 최종 검증](docs/M3_VERIFICATION.md) · [M3 CLI 데모](docs/M3_CLI_DEMO.md) · [지원 한도](docs/M3_SUPPORTED_LIMITS.md) |
| **M4**      | 10-B3 오프라인 완료 | [공식 근거](docs/M4_PROVIDER_EVIDENCE.md)를 대조하고 합성 승인과 비용 복원을 검증했습니다. 실제 API 실증은 `NO-GO`입니다.                                                           | [모의 평가](docs/M4_EVALUATION_DRY_RUN.md) · [실증 조건](docs/M4_LIVE_API_READINESS.md) · [M4 계획](docs/M4_PLAN.md)    |
| **M5**      | 예정                | MCP(Model Context Protocol) 서버 연결 및 호스트 신뢰 승인 경계                                                                                                                      | [개발 로드맵](docs/ROADMAP.md)                                                                                          |
| **M6~M12**  | 계획                | 재사용 부재·분할 시공·도면/사진 설계·실존 건축 조사·3D 미리보기·경복궁 규모 실증                                                                                                    | [대규모 건축 로드맵](docs/ROADMAP.md#large-builds)                                                                      |
| **M13~M20** | 설계 제안           | 인증·개인 부지·게임 명령·관람·동시 건축·비용 운영·공동 건축·통합 검증                                                                                                               | [멀티플레이 로드맵](docs/ROADMAP.md#multiplayer)                                                                        |

> **중요 구분**: 현재 M3에서는 실제 Minecraft Paper 서버에 블록을 배치하지만, 설계 생성 모델은 외부 API를 호출하지 않는 **로컬 고정 설계 모델(`llmMode: "simulation"`)**을 사용합니다. 실제 AI 모델(LLM)을 통한 자유 건축 설계는 M4에서 추가됩니다.

---

## 3. 주요 기능

- **이중 실행 프로파일**:
  - `--profile minecraft`: 실제 격리된 로컬 Minecraft Paper `1.21.11` 서버(`VoxelMindBridge` `mode=bridge-v1`) 연동
  - `--profile simulation`: Minecraft 서버 없이 즉시 동작하는 로컬 시뮬레이션 프로파일 ([CLI 가이드](docs/CLI.md))
- **단일 틱 세계 관찰 및 출처 검증**: `WorldPort`와 `VoxelMindBridge`가 단일 서버 틱 안에서 영역 전체를 스캔하고 SHA-256 해시와 `mcobs-v2` HMAC 출처 증거를 검증합니다.
- **명시적 사용자 승인 및 만료 제어**: 저장된 `BuildPlan`의 `planHash`·`revision`을 미리보기로 확인한 뒤 `yes` 또는 `planHash` 앞 8자리를 직접 입력해야 승인이 발급됩니다(승인 대기·유효기간 각 5분).
- **원자적 조건부 쓰기 및 전체 목표 최종 검증**: 매 블록마다 `WRITE_INTENT` 영속 저장 → 기대 블록 비교 후 배치 → `WRITE_RESULT` 저장을 수행하고, 완료 시 배치 대상뿐 아니라 출입구·내부 공기까지 포함한 **전체 100셀**을 재관찰해 모두 일치할 때만 `COMPLETED`로 기록합니다.
- **단독 편집 보호 및 별도 관람 서버 분리**: 건축 서버는 `max-players=0`, `127.0.0.1` 루프백 전용, 화이트리스트·정품 인증 유지로 외부 편집을 차단하며, 게임 내 관람은 별도의 복제 관람 서버(관전자 모드)로 안전하게 분리합니다.
- **취소·제한된 역순 복구·격리 해제**: 진행 중 즉시 취소(`cancel`), 소유권(`mcown-v2`)이 증명된 블록만 원래 공기로 되돌리는 별도 승인 기반 역순 복구(`recover`), 불명 쓰기 종결 및 격리 원자 해제(`reconcile`)를 제공합니다.

### 실제 기준 집 자동 건축 결과 시각화

아래 이미지는 저장된 계획이 아니라 **실제 Paper `1.21.11` 서버에서 자동 건축 후 `world.readRegion`으로 다시 관찰한 블록 데이터**를 기반으로 생성한 등각 투영 시각화입니다(Minecraft 클라이언트 화면 캡처가 아닙니다).

![VoxelMind 기준 집 자동 건축 결과](docs/assets/m3-reference-house-isometric.svg)

| 항목                      | 기준 집 사양 및 M3 실측 기준선                                                                                |
| ------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 건축 크기 / 좌표 예시     | `5 × 4 × 5` (`(0,0,0) ~ (4,3,4)`, 총 **100셀**)                                                               |
| 실제 설치 블록 (80개)     | 바닥 `minecraft:stone` **25개** (`y=0`), 벽·지붕 `minecraft:oak_planks` **55개** (`y=1..3`, 무지지 지붕 포함) |
| 명시 공기 (20셀)          | 전면 출입구 `(2,1,0)`, `(2,2,0)` **2셀** + 내부 빈 공간 **18셀**                                              |
| 실측 건축 시간 (실 Paper) | 5회 반복 평균 **`4.09초`** (`4.08~4.11초`, `19.58 blocks/sec`, 120초 예산의 `3.43%`) / 최종 CLI 데모 `4.36초` |
| 실측 역순 복구 시간       | 5회 반복 평균 **`4.08초`** (별도 복구 준비 `~4.06초` 포함 시 전체 약 `8.1초`)                                 |

---

## 4. 빠른 시작

> **개인 환경과 저장소 기본 기능의 구분**
> `.local-mc-test/personal/` 디렉터리와 내부 스크립트·서버 바이너리·인증 토큰은 보안을 위해 **Git에서 제외된 로컬 전용 환경**입니다. 이미 개인 환경이 준비된 사용자와 저장소를 처음 복제한 사용자의 시작 절차가 다릅니다.

### A. 이미 개인 전용 환경(`.local-mc-test/personal/`)이 준비된 사용자

```text
서버 시작 → 상태 확인 → 건축 요청 → 계획 확인 → 승인 → 건축 실행 → 게임에서 관람 → 종료
```

| 단계                | 실행 방법 (WSL 터미널 기준, `cd ~/workspace/voxelmind/.local-mc-test/personal`)                      | Windows 배치 파일      |
| ------------------- | ---------------------------------------------------------------------------------------------------- | ---------------------- |
| 1. 서버·서비스 시작 | `./start-voxelmind.sh`                                                                               | `start-voxelmind.bat`  |
| 2. 상태 확인        | `./status-voxelmind.sh`                                                                              | `status-voxelmind.bat` |
| 3. 건축 요청        | `./voxelmind-cli.sh prepare --goal "돌 바닥과 참나무 판자로 작은 집을 지어줘." --region 0,0,0:4,3,4` | WSL 터미널 실행        |
| 4. 계획 확인        | `./voxelmind-cli.sh get <taskId>`                                                                    | WSL 터미널 실행        |
| 5. 사용자 승인      | `./voxelmind-cli.sh approve <taskId>`                                                                | WSL 터미널 실행        |
| 6. 건축 실행        | `./voxelmind-cli.sh execute <taskId> --approval <approvalId>`                                        | WSL 터미널 실행        |
| 7. 게임에서 관람    | `./view-voxelmind.sh --stop-first <마인크래프트_계정명>`                                             | `view-voxelmind.bat`   |
| 8. 서버·서비스 종료 | `./stop-voxelmind.sh`                                                                                | `stop-voxelmind.bat`   |

### B. 저장소를 처음 복제한 신규 사용자

1. **의존성 설치 및 빌드**:
   ```bash
   pnpm install --frozen-lockfile
   pnpm build
   ```
2. **Minecraft 서버 없이 바로 체험해 보기 (시뮬레이션 프로파일)**:

   ```bash
   # 터미널 1: 로컬 시뮬레이션 서비스 시작
   pnpm voxelmind service start --profile simulation

   # 터미널 2: 상태 확인 및 기준 집 체험
   pnpm voxelmind service status
   pnpm voxelmind prepare --goal "돌 바닥과 참나무 판자로 작은 집을 지어줘." --region 0,0,0:4,3,4
   ```

   세계와 AI의 기본값은 모두 `simulation`입니다. 키나 동의 없이 사용할 수 있습니다. 두 번째 터미널에서 다음 명령으로 현재 모델과 사용량을 확인하고 서비스를 종료하세요.

   ```bash
   pnpm voxelmind service status --json
   pnpm voxelmind llm budget
   pnpm voxelmind llm usage --json
   pnpm voxelmind service stop
   ```

   로컬 모델에는 유료 원장이 없습니다. `--llm-profile openai`는 설정·동의·원장을 확인하는 단계입니다. 제품 CLI는 실제 요청과 원격 토큰 계수를 차단합니다. `llm consent status`로 동의를 확인할 수 있고, `grant`와 `revoke`는 외부 전송 동의만 관리합니다. **건축은 저장된 계획을 별도로 승인해야 합니다.** [CLI 가이드](docs/CLI.md)에서 설정 경로와 전체 건축 절차를 확인하세요.

3. **실제 Minecraft Paper 서버 연동 환경 구축**:
   - Java 플러그인 빌드(`cd integrations/minecraft-paper-plugin && ./gradlew clean build --no-daemon`), 공식 Paper `1.21.11` Build `133` JAR 다운로드 및 SHA-256 검증, 개발자 본인의 직접 `eula=true` 동의, `0600` 설정 파일([minecraft-config.example.json](docs/examples/minecraft-config.example.json)) 구성 절차는 [로컬 Paper 개발 환경 가이드](docs/MINECRAFT_DEV_SETUP.md)와 [M3 실제 CLI 데모 가이드](docs/M3_CLI_DEMO.md)를 따라 진행합니다.

---

## 5. 설치 및 실행 환경

| 항목                  | 요구 버전 / 검증 기준                                        | 비고                                                                                         |
| --------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| 운영체제 / 파일시스템 | Linux 또는 Windows 11/10 **WSL2 (`ext4`)**                   | POSIX `flock(2)` 지원 로컬 파일시스템 필수 (`drvfs`/9p 마운트 경로는 저널·잠금용으로 거절됨) |
| Node.js               | `>= 24 < 25` (`v24.13.1` 검증)                               | TypeScript 서비스 및 CLI 실행                                                                |
| pnpm                  | `>= 12 < 13` (`12.21.0` 검증)                                | 모노레포 패키지 관리                                                                         |
| Java (JDK)            | **OpenJDK 21** (`21.0.13.1` 검증)                            | Paper `1.21.11` 및 `VoxelMindBridge` 필수 요구 버전                                          |
| Gradle Wrapper        | `8.14.3` (`integrations/minecraft-paper-plugin/gradlew`)     | 전역 Gradle 설치 불필요                                                                      |
| Minecraft / Paper     | **Minecraft Java Edition `1.21.11`** / **Paper Build `133`** | 로컬 `127.0.0.1` 격리 테스트 전용 (외부 공개 금지)                                           |
| 브리지 플러그인       | `VoxelMindBridge v0.1.0` (`mode=bridge-v1`)                  | `integrations/minecraft-paper-plugin/build/libs/voxelmind-bridge-0.1.0.jar`                  |
| 메모리 권장           | WSL2 여유 RAM 2 GiB 이상                                     | Paper 기본 힙 `-Xms512M -Xmx1G`                                                              |

> **Minecraft EULA 안내**: Minecraft 서버를 실행하려면 Mojang/Microsoft 공식 EULA([https://www.minecraft.net/en-us/eula](https://www.minecraft.net/en-us/eula))를 사용자가 직접 읽고 동의(`eula=true`)해야 합니다.

---

## 6. Windows 사용자 실행 방법

Windows 환경에서는 파일 탐색기에서 배치 파일(`.bat`)을 더블클릭하는 것만으로 WSL 내부의 개인 전용 서버 시작·상태 확인·종료·관람 서버 실행을 처리할 수 있습니다.

### Windows 파일 탐색기에서 폴더 열기

1. Windows 파일 탐색기 상단 주소창에 아래 경로를 입력하고 `Enter`를 누릅니다.
   - **현재 개인 개발 환경 예시**:
     ```text
     \\wsl.localhost\Ubuntu\home\onyxsard\workspace\voxelmind\.local-mc-test\personal\windows
     ```
   - **일반화된 경로 (다른 사용자/배포판)**:
     ```text
     \\wsl.localhost\<WSL배포판이름>\home\<리눅스사용자명>\<저장소경로>\.local-mc-test\personal\windows
     ```
     _(구형 Windows/WSL 환경에서는 `\\wsl.localhost\...` 대신 `\\wsl$\...` 접두사를 사용하세요.)_

### Windows 배치 파일 안내

| 배치 파일              | 기능                              | 실행 순서 및 내부 동작                                                                                                                | 예상 출력                                                                                                        | 사용 시 주의사항                                                                                                                 |
| ---------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `start-voxelmind.bat`  | 개인 서버 + VoxelMind 서비스 시작 | `wsl.exe -d Ubuntu`로 `./start-voxelmind.sh` 실행 → Paper(`127.0.0.1:25565`) 기동 → 브리지 준비 대기 → 서비스 기동 → 연결 검증        | `Paper 서버 및 VoxelMindBridge 준비 완료`, `exclusiveEditingStatus=INTACT`, `productWriteReady=true` 및 CLI 안내 | 이미 실행 중이면 중복 기동하지 않고 현재 상태만 출력합니다. 창을 닫기 전 출력 메시지를 확인하세요.                               |
| `status-voxelmind.bat` | 실행 상태 확인                    | `./status-voxelmind.sh` 실행 → Paper/서비스 PID, 포트 `25565`, 브리지 연결, 단독 편집 상태, 원장 크기, 세계 게이트 조회               | `실행 중`, `단독 편집 보호: INTACT`, `제품 쓰기 준비: true`, `세계 게이트: AVAILABLE`                            | 서버가 꺼져 있으면 `중지됨`과 시작 명령을 안내합니다.                                                                            |
| `stop-voxelmind.bat`   | 서비스 + 서버 안전 종료           | `./stop-voxelmind.sh` 실행 → VoxelMind 서비스 먼저 종료 → Paper에 `stop` 전송 → 체크포인트·잔존 프로세스 확인                         | `VoxelMind 서비스 종료 완료`, `CHECKPOINT_SAVED`, `CLEAN_SHUTDOWN`, `잔존 프로세스 0건`                          | **Windows 작업 관리자나 강제 종료 대신 반드시 이 파일로 종료**해야 단독 편집 연속성과 청크 저장이 보존됩니다.                    |
| `view-voxelmind.bat`   | 별도 관람용 복제 서버 실행        | `./view-voxelmind.sh --stop-first` 실행 → 원본 서버 실행 중이면 먼저 안전 종료 → 월드 복제 → 관전자 서버(`127.0.0.1:25580`) 콘솔 기동 | 접속 주소 `127.0.0.1:25580`, `whitelist add`, `tp` 이동 명령 및 Paper 서버 콘솔                                  | 첫 실행 시 콘솔에서 본인 Minecraft Java 계정명을 묻습니다(입력 시 `viewer.env`에 저장). 관람 종료 시 콘솔에 `stop`을 입력하세요. |

> **참고**: 건축 요청(`prepare`)·승인(`approve`)·실행(`execute`) 명령은 계획 미리보기와 대화형 확인 입력을 위해 WSL 터미널에서 실행합니다([8. 건축 요청 및 실행 방법](#8-건축-요청-및-실행-방법)).

---

## 7. WSL 터미널 실행 방법

WSL(Ubuntu) 터미널을 열고 개인 전용 디렉터리로 이동한 뒤 아래 명령을 사용합니다.

```bash
cd ~/workspace/voxelmind/.local-mc-test/personal
```

### 서버 및 VoxelMind 서비스 시작

```bash
./start-voxelmind.sh
```

- **목적**: Java 21·Node 24·EULA·포트(`25565`)를 검사하고, 필요 시 누락된 빌드를 수행한 뒤 Paper 서버와 VoxelMind 로컬 작업 서비스를 순서대로 시작합니다.
- **정상 확인**: 출력 마지막에 `profile=minecraft | llmMode=simulation`, `exclusiveEditingStatus=INTACT | ledgersHealthy=true | productWriteReady=true`가 표시됩니다.

### 실행 상태 확인

```bash
./status-voxelmind.sh
```

- **목적**: Paper 서버 PID·포트(`127.0.0.1:25565`), VoxelMind 서비스 PID, `canonicalWorldId`, 단독 편집 상태(`INTACT`), 원장 건전성(`true`), `productWriteReady`(`true`), 세계 게이트(`AVAILABLE`), 서버 쓰기 원장(`bridge-ledger.log`) 바이트 크기를 확인합니다.

### 실행 로그 확인

```bash
./logs-voxelmind.sh
```

- **목적**: VoxelMind 서비스 로그와 Paper 서버 로그의 최근 40줄을 민감정보 마스킹 상태로 출력합니다.
- 대상과 줄 수를 지정할 수도 있습니다:
  ```bash
  ./logs-voxelmind.sh paper 80    # Paper 서버 로그 최근 80줄
  ./logs-voxelmind.sh service 80  # VoxelMind 서비스 로그 최근 80줄
  ./logs-voxelmind.sh viewer 80   # 관람용 복제 서버 로그 최근 80줄
  ```

### 서버 및 서비스 안전 종료

```bash
./stop-voxelmind.sh
```

- **목적**: VoxelMind 서비스를 먼저 정상 종료한 뒤 Paper 서버에 `stop` 명령을 전달하여 월드를 안전하게 저장·종료합니다.
- **정상 확인**: `CHECKPOINT_SAVED`, `CLEAN_SHUTDOWN 확인`, `잔존 프로세스 0건, 잔존 소켓 0건 (안전 종료 완료)` 문구를 확인합니다.

---

## 8. 건축 요청 및 실행 방법

개인 전용 환경이 실행 중(`status-voxelmind.sh`에서 `productWriteReady: true`, `세계 게이트: AVAILABLE`)이라면, `~/workspace/voxelmind/.local-mc-test/personal` 디렉터리에서 **`./voxelmind-cli.sh`** 로 전체 건축 흐름을 실행할 수 있습니다.

> **세계(`--world`) 지정 안내**: 개인 전용 서비스에는 단일 세계(`personal_world`)가 등록되어 있으므로 `--world`를 생략해도 자동으로 해당 `canonicalWorldId`가 선택됩니다. 명시적으로 지정하고 싶다면 `--world personal` 또는 `--world my-house`를 붙일 수 있습니다.

### 1단계 — 건축 요청 (`prepare`)

```bash
./voxelmind-cli.sh prepare \
  --goal "돌 바닥과 참나무 판자로 작은 집을 지어줘." \
  --region 0,0,0:4,3,4
```

- 등록 즉시 **`작업 ID (taskId)`** (예: `task-xxxxxxxx-1`)가 출력됩니다. 이 단계에서는 **실제 블록이 1개도 변경되지 않습니다.**

### 2단계 — 건축 계획 조회 (`get`)

1단계에서 받은 `<taskId>`를 넣어 저장된 계획과 미리보기를 확인합니다.

```bash
./voxelmind-cli.sh get <taskId>
```

- `현재 단계`가 **`승인 대기 (AWAITING_APPROVAL)`** 인지 확인합니다.
- 요청 영역 `(0,0,0) ~ (4,3,4) [5x4x5]`, 목표 좌표 수 `100셀 (명시 공기 20셀, 이미 일치 20셀)`, **예정 변경 수 `80건`** (`minecraft:oak_planks x55, minecraft:stone x25`), `planHash`, `revision`을 검토합니다.

### 3단계 — 사용자 승인 (`approve`)

계획을 확인했다면 아래 명령으로 명시적 승인을 발급합니다.

```bash
./voxelmind-cli.sh approve <taskId>
```

- 화면에 `[승인 미리보기 — BUILD]`가 다시 출력되고 확인 프롬프트가 나타납니다:
  ```text
  위 계획을 승인하시겠습니까? 승인하려면 'yes' 또는 '<planHash 앞 8자리>' 입력 [기본: 거부]:
  ```
- **`yes`** (또는 표시된 `planHash` 앞 8자리)를 입력하고 `Enter`를 누릅니다.
- 승인이 발급되면 출력되는 **`승인 ID (approvalId)`** 와 다음 실행 명령 안내를 확인합니다. _(실제 `approvalId`는 일회성 보안 자격이므로 외부에 공유하거나 문서에 기록하지 마세요.)_

### 4단계 — 건축 실행 (`execute`)

3단계에서 발급받은 `<approvalId>`를 사용해 실제 Minecraft 서버에 건축을 실행합니다.

```bash
./voxelmind-cli.sh execute <taskId> --approval <approvalId>
```

- 실행 시 승인 소비·실행 시작을 영속 기록한 뒤 전체 영역을 재검증(`REVALIDATING`)하고 80개 블록을 순차 배치(약 `4~5초`)한 다음, 전체 100셀을 다시 읽어 검증(`EVALUATING`)합니다.

### 5단계 — 최종 결과 확인 (`get`)

```bash
./voxelmind-cli.sh get <taskId>
```

- `현재 단계: 완료 (COMPLETED)`, `적용 80 | 미적용 0 | 미발행 0 | 미확인 0`, `목표 불일치: 0셀 | 목표 미확인: 0셀`이면 건축이 완전히 성공한 것입니다.

---

### 초보자를 위한 핵심 개념 정리

| 개념                            | 쉬운 설명                                                                                                                                                                                                                                        |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **`taskId` 확인 위치**          | `prepare`(또는 `recover`) 실행 직후 터미널에 출력되는 `작업 ID: task-...` 줄에서 확인합니다. 이후 `get`, `approve`, `execute`, `cancel`, `recover`, `reconcile`에 모두 이 값을 넣습니다.                                                         |
| **`approvalId` 확인 위치**      | `approve <taskId>`에서 `yes`를 입력한 직후 출력되는 `승인 ID (approvalId): ...` 줄(및 `다음 명령: voxelmind execute ...`)에서 확인합니다. 한 번 실행에 소비되면 재사용할 수 없습니다.                                                            |
| **좌표 입력 방법 (`--region`)** | `시작X,시작Y,시작Z:끝X,끝Y,끝Z` 형식의 정수 좌표입니다. 예: `0,0,0:4,3,4` (음수 좌표 예: `-10,0,-10:-6,3,-6`). 시작 좌표는 항상 끝 좌표보다 작거나 같아야 합니다.                                                                                |
| **X, Y, Z축의 의미**            | Minecraft 표준 좌표계와 동일합니다. **X**는 동(+) / 서(-), **Y**는 위(+) / 아래(-, 높이), **Z**는 남(+) / 북(-) 방향입니다. 기준 집의 출입구는 `z=0` 전면 중앙(`(2,1,0)`, `(2,2,0)`)에 위치합니다.                                               |
| **양 끝 좌표 포함 규칙**        | 시작 좌표와 끝 좌표를 **모두 포함**합니다. 따라서 `0,0,0:4,3,4`의 크기는 `(4-0+1) × (3-0+1) × (4-0+1)` = **`5 × 4 × 5` (100셀)** 입니다.                                                                                                         |
| **승인 대기 및 만료**           | 계획 생성 완료 후 **5분** 안에 승인하지 않으면 `EXPIRED (APPROVAL_TIMEOUT)`로 자동 만료되며, 발급된 `approvalId` 역시 **5분** 안에 실행하지 않으면 `APPROVAL_EXPIRED`로 만료됩니다. 만료되면 `prepare`부터 다시 진행하세요.                      |
| **계획된 변경 블록 수**         | 전체 목표 100셀 중 이미 공기 상태와 일치하는 20셀(출입구 2 + 내부 18)은 쓰기에서 제외되고, 실제로 놓아야 할 **`80건`** 만 `예정 변경 수`로 계산됩니다.                                                                                           |
| **`COMPLETED` 상태의 의미**     | 개별 블록 쓰기가 끝났다는 뜻이 아니라, 실행 완료 후 **실제 Minecraft 서버에서 전체 목표 100셀(이미 일치했던 공기 포함)을 다시 읽어 100% 일치함을 확인했다**는 뜻입니다. 최종 읽기에 실패하거나 1셀이라도 불일치하면 `COMPLETED`가 되지 않습니다. |

---

## 9. 마인크래프트에서 건축 결과 확인 방법

### 건축용 서버 vs 관람용 복제 서버의 역할 분리

| 구분          | 건축용 서버 (`.local-mc-test/personal/server/`)          | 관람용 복제 서버 (`.local-mc-test/personal/viewer/`)       |
| ------------- | -------------------------------------------------------- | ---------------------------------------------------------- |
| 포트          | `127.0.0.1:25565`                                        | `127.0.0.1:25580` (사용 중이면 다음 미사용 포트 자동 선택) |
| 플레이어 접속 | **차단 (`max-players=0`)** — VoxelMind 단독 편집 보호    | **허용 (`max-players=1`, 관전자 모드 `spectator`)**        |
| 브리지/원장   | `VoxelMindBridge` 활성, 영속 원장·소유권·체크포인트 관리 | **플러그인·원장·토큰 완전 미포함 (읽기 전용 복제본)**      |
| 용도          | VoxelMind CLI를 통한 실제 건축·복구 실행                 | 사용자가 Minecraft 클라이언트로 건축 결과 직접 관람        |

> **안전 원칙**: 관람을 위해 원본 건축 서버의 `max-players=0`이나 단독 편집 보호 정책을 해제하지 마세요. 원본 서버에 플레이어가 접속하면 단독 편집 연속성이 깨져 이후 건축·복구 보호 정책에 영향을 줄 수 있습니다.

### 단계별 관람 절차

1. **건축 완료 확인**: `./voxelmind-cli.sh get <taskId>`로 `COMPLETED`를 확인합니다.
2. **건축 서버 안전 종료 및 관람용 복제 서버 실행**:
   ```bash
   cd ~/workspace/voxelmind/.local-mc-test/personal
   ./view-voxelmind.sh --stop-first <마인크래프트_계정명>
   ```
   - `--stop-first` 옵션을 붙이면 실행 중인 VoxelMind 서비스와 원본 Paper 서버를 먼저 안전 종료(청크 저장 완료)한 뒤, 월드(`personal_world`)만 `.local-mc-test/personal/viewer/`로 복제해 관람 서버를 시작합니다.
   - 이미 `./stop-voxelmind.sh`로 종료한 상태라면 `--stop-first` 없이 `./view-voxelmind.sh <마인크래프트_계정명>`으로 바로 실행할 수 있습니다.
   - 입력한 계정명은 `.local-mc-test/personal/viewer.env`에 저장되므로 다음부터는 계정명을 생략해도 됩니다.
   - 기본 주소는 **`127.0.0.1:25580`** 이며, `25580` 포트가 이미 사용 중이면 `25581`, `25582` 순으로 미사용 포트를 자동 선택해 콘솔에 표시합니다.
3. **계정 화이트리스트 등록 (관람 서버 콘솔)**:
   관람 서버 로그에 `Done (...)! For help, type "help"`가 나타나면 해당 콘솔에 아래 두 줄을 입력합니다(정품 인증·화이트리스트 유지).
   ```text
   whitelist add <마인크래프트_계정명>
   whitelist reload
   ```
4. **Minecraft Java Edition `1.21.11`에서 접속**:
   - **Minecraft Java Edition `1.21.11`** 실행 → **멀티플레이어** → **직접 연결**
   - 서버 콘솔에 안내된 주소(**기본 `127.0.0.1:25580`**, 또는 `localhost:25580`) 입력 후 접속
   - 자동으로 **관전자 모드(`spectator`)** 로 입장하므로 블록을 실수로 부수지 않고 자유롭게 비행하며 둘러볼 수 있습니다.
5. **기준 집 위치 `(0,0,0)~(4,3,4)`로 이동 (관람 서버 콘솔)**:
   Superflat 지면은 `y=-61`이고 기준 집은 `y=0..3`에 배치되므로, 관람 서버 콘솔에서 아래 `tp` 명령으로 바로 이동하세요.
   ```text
   # 전면 출입구 정면 관찰 (남쪽에서 북쪽 +Z 방향 바라봄)
   tp <마인크래프트_계정명> 2.5 2.0 -4.5 0 10

   # 공중 대각선 조감 (지붕·외벽·바닥 동시 확인)
   tp <마인크래프트_계정명> 8.5 6.5 -4.5 135 28

   # 기준 집 내부 빈 공간 및 출입구 확인
   tp <마인크래프트_계정명> 2.5 1.5 2.5 180 0
   ```
6. **관람 종료**:
   관람 서버 콘솔에 `stop`을 입력해 종료합니다. 원본 건축 서버는 전혀 변경되지 않았으므로, 다시 건축하려면 `./start-voxelmind.sh`를 실행하면 됩니다.

---

## 10. 취소 및 복구 방법

### 진행 중 건축 취소 (`cancel`)

준비 중(`PREPARING`/`OBSERVING`/`PLANNING`/`VALIDATING`), 승인 대기(`AWAITING_APPROVAL`), 실행 중(`EXECUTING`) 언제든 취소할 수 있습니다.

```bash
./voxelmind-cli.sh cancel <taskId>
./voxelmind-cli.sh get <taskId>
```

- 실제 적용된 블록과 미확인 쓰기가 모두 `0건`이면 **`CANCELLED`**, 1건 이상 있으면 **`PARTIAL`** 로 종결됩니다. 취소 접수 이후 새로운 블록 쓰기는 발행되지 않으며, 취소만으로 자동 롤백이 일어나지 않습니다.

### 완료 또는 부분 완료된 건축 복구 (`recover → get → approve → execute → get`)

복구는 원본 작업이 공기(`minecraft:air`) 위에 설치했고 소유권 증거(`mcown-v2`)가 유효한 블록만 **원본 배치의 정확한 역순**으로 `minecraft:air`로 되돌립니다.

```bash
# 1) 복구 계획 생성 (복구 승인 전까지 블록 변경 0회)
./voxelmind-cli.sh recover <원본_BUILD_taskId>

# 2) 새로 생성된 복구 작업 ID로 복구 계획 및 제외 좌표 확인
./voxelmind-cli.sh get <복구_taskId>

# 3) 복구 전용 별도 사용자 승인 (원본 BUILD 승인은 재사용 불가)
./voxelmind-cli.sh approve <복구_taskId>

# 4) 승인된 복구 실행
./voxelmind-cli.sh execute <복구_taskId> --approval <복구_approvalId>

# 5) 복구 완료 결과 확인
./voxelmind-cli.sh get <복구_taskId>
```

- **복구 제한 및 외부 변경 보호**:
  - **원래 공기였던 위치**에 원본 작업이 배치한 블록만 복구할 수 있습니다(기존 지형 파괴·교체 불가).
  - 사전 확인(`verifyOwnership`)을 통과했더라도 실제 복구 직전(`RecoveryGuard`)에 외부에서 다른 블록으로 바꿨거나 **같은 블록 종류(`minecraft:stone` 등)로 다시 편집한 경우** 소유권이 무효(`OWNERSHIP_UNPROVEN`)로 판정되어 해당 좌표는 복구하지 않고 안전하게 제외합니다.
  - Paper 서버가 비정상 강제 종료(`SIGKILL`)되어 단독 편집 연속성이 끊어진 좌표 역시 보수적으로 소유권 미증명 처리됩니다.

### `UNKNOWN` 및 세계 격리(`QUARANTINED`) 발생 시 대응 (`reconcile`)

실행 중 응답이 유실되거나 프로세스가 강제 종료되어 결과 불명(`UNKNOWN`) 쓰기가 남으면 VoxelMind는 해당 세계를 **영속 격리(`QUARANTINED`)** 하여 새 건축·복구 쓰기를 모두 차단합니다(서비스를 재시작하거나 시간이 지나도 자동 해제되지 않습니다).

```bash
# 1) 상태 및 격리 원인 작업 확인
./status-voxelmind.sh
./voxelmind-cli.sh get <taskId>

# 2) 읽기 전용 사후 대조만 먼저 확인 (격리 해제 미시도)
./voxelmind-cli.sh reconcile <taskId> --no-release-quarantine

# 3) 서버 종결 증거(mccls-v2) 확보 + 종결 이후 재관찰(mcobs-v2) + 격리 원자 해제
./voxelmind-cli.sh reconcile <taskId>
```

- 모든 미확인 쓰기의 `CLOSED` 종결 증거와 종결 이후 재관찰이 확인되어야만 격리가 해제됩니다. 사후 대조가 성공하더라도 원래 실패·중단된 작업의 상태(`PARTIAL`/`INTERRUPTED`/`FAILED`)는 `COMPLETED`로 덮어쓰지 않습니다.

---

## 11. 서버 종료 방법

작업이 끝나면 항상 **VoxelMind 서비스 → Paper 서버** 순서로 정상 종료해야 영속 저널과 `VoxelMindBridge` 종료 체크포인트(`shutdown-checkpoint.json`)가 안전하게 기록됩니다.

- **WSL 터미널**:
  ```bash
  cd ~/workspace/voxelmind/.local-mc-test/personal
  ./stop-voxelmind.sh
  ```
- **Windows**: `windows\stop-voxelmind.bat` 더블클릭

> 터미널 창을 강제로 닫거나 `kill -9`로 서버를 종료하면 비정상 종료로 기록되어 다음 기동 시 단독 편집 연속성이 `BROKEN`으로 강등될 수 있습니다.

---

## 12. 자주 발생하는 문제와 해결 방법

> 아래 해결 방법에는 안전 정책 해제나 원장·세계 데이터 임의 삭제를 포함하지 않습니다.

| 증상                                                            | 주요 원인                                                                                                               | 안전한 해결 방법                                                                                                                                                                                                                                                   |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Paper 서버가 실행되지 않음**                                  | EULA 미동의(`eula=false`), 메모리 부족, 또는 플러그인 설정 파일 권한·형식 오류                                          | `./logs-voxelmind.sh paper 60`으로 정확한 오류 코드를 확인하세요. `server/eula.txt`에 사용자가 직접 동의한 `eula=true`가 있는지, `bridge-bootstrap.properties` 권한이 `0600`인지 확인합니다.                                                                       |
| **Java 버전 불일치 (`UNSUPPORTED_JAVA_VERSION`)**               | OpenJDK 21이 아닌 Java 버전으로 기동됨                                                                                  | `java -version`으로 OpenJDK 21 여부를 확인하세요. 개인 스크립트는 `/usr/lib/jvm/java-21-openjdk-amd64`를 자동 우선 사용합니다.                                                                                                                                     |
| **포트 충돌 (`FAILED TO BIND TO PORT` 또는 포트 사용 중 오류)** | 다른 프로세스가 `127.0.0.1:25565` 또는 `25580`을 이미 점유 중                                                           | `ss -tln \| grep -E ':(25565\|25580)\b'`로 점유 상태를 확인하세요. 기존 개인 서버가 실행 중이면 `./status-voxelmind.sh`로 확인하고, 다른 서버와 겹치면 `server/server.properties`의 `server-port`를 미사용 로컬 포트로 변경합니다.                                 |
| **VoxelMind 서비스 연결 실패**                                  | 로컬 작업 서비스가 중지되었거나 `--runtime-dir`이 다름                                                                  | `./status-voxelmind.sh`로 서비스 실행 여부를 확인하고 꺼져 있으면 `./start-voxelmind.sh`로 시작하세요. 직접 `pnpm voxelmind`를 쓸 때는 `VOXELMIND_RUNTIME_DIR`이 `.local-mc-test/personal/srt`인지 확인합니다.                                                     |
| **브리지 연결 실패**                                            | Paper 서버 미기동, `bridge.sock` 미생성, 또는 `expectedCanonicalWorldId`·권한(`0600`) 불일치                            | `./logs-voxelmind.sh service`와 `./logs-voxelmind.sh paper`를 확인하세요. `cfg/minecraft-config.local.json`과 비밀 파일 권한을 `chmod 600`으로 맞추고, Paper 서버가 `mode=bridge-v1`로 정상 기동됐는지 확인합니다.                                                 |
| **`productWriteReady=false`**                                   | 단독 편집 상태가 `INTACT`가 아니거나(`TAINTED`/`BROKEN`), 원장 건전성(`ledgersHealthy=false`), 또는 쓰기 승인 설정 누락 | `./status-voxelmind.sh`와 `service status --json`의 `writeBlockReason`을 확인하세요. 비정상 종료·외부 콘솔 편집 등으로 보호가 작동한 경우 원인을 파악하고, 격리가 걸려 있으면 `reconcile`을 먼저 수행합니다.                                                       |
| **`BUSY` (종료 코드 `5`)**                                      | 같은 세계에 승인 대기 중이거나 진행 중인 다른 작업이 있음, 또는 중복 서비스 기동                                        | 기존 작업이 끝날 때까지 기다리거나 `./voxelmind-cli.sh get <기존_taskId>`로 상태를 확인한 뒤 필요하면 `./voxelmind-cli.sh cancel <기존_taskId>`로 정리합니다.                                                                                                      |
| **승인 시간 만료 (`APPROVAL_TIMEOUT` / `APPROVAL_EXPIRED`)**    | 계획 준비 후 5분 내 미승인, 또는 승인 발급 후 5분 내 미실행                                                             | 만료된 작업/승인은 재사용할 수 없습니다. `./voxelmind-cli.sh prepare ...`로 새 계획을 준비해 다시 검토·승인·실행하세요.                                                                                                                                            |
| **`WORLD_UNAVAILABLE` (종료 코드 `3`)**                         | Paper 서버 또는 VoxelMind 서비스가 응답하지 않거나 연결이 끊김 (`--profile minecraft`는 모의 세계로 자동 대체하지 않음) | `./status-voxelmind.sh`와 `./logs-voxelmind.sh`로 Paper 및 서비스 상태를 확인하고, 필요 시 `./stop-voxelmind.sh` 후 `./start-voxelmind.sh`로 정상 재기동합니다.                                                                                                    |
| **세계 격리 상태 (`WORLD_QUARANTINED`, 종료 코드 `8`)**         | 이전 실행에서 결과 불명(`UNKNOWN`) 쓰기가 남아 새 쓰기가 차단됨                                                         | `./voxelmind-cli.sh get <taskId>`로 미확인 작업을 확인하고 `./voxelmind-cli.sh reconcile <taskId>`를 실행해 서버 종결 증거와 재관찰을 확정하세요.                                                                                                                  |
| **Minecraft 접속 실패**                                         | 건축용 서버 포트(`25565`)로 접속 시도했거나, 관람 서버(`25580`)가 꺼져 있거나, 클라이언트 버전이 `1.21.11`이 아님       | 건축 서버(`25565`)는 `max-players=0`으로 접속이 차단됩니다. 반드시 `./view-voxelmind.sh`로 관람 서버를 실행한 뒤 **Minecraft Java Edition `1.21.11`** 에서 콘솔에 표시된 포트(`127.0.0.1:25580` 등)로 접속하세요.                                                  |
| **화이트리스트 오류 (`You are not whitelisted`)**               | 정품 계정이 관람 서버 화이트리스트에 아직 등록되지 않음                                                                 | 관람 서버 콘솔에 `whitelist add <본인_계정명>`과 `whitelist reload`를 입력한 뒤 다시 접속하세요.                                                                                                                                                                   |
| **건축물이 보이지 않음**                                        | Superflat 기본 스폰 지점(`y=-61`)과 기준 집 위치(`(0,0,0)~(4,3,4)`, 공중 `y=0..3`)가 다름, 또는 건축 전 세계를 복제함   | 먼저 `./voxelmind-cli.sh get <taskId>`가 `COMPLETED`인지 확인하고, 관람 서버 콘솔에서 `tp <계정명> 2.5 2.0 -4.5 0 10`으로 이동하세요. 건축 직후라면 건축 서버를 `./stop-voxelmind.sh`로 저장 종료한 뒤 `./view-voxelmind.sh`를 다시 실행해 최신 월드를 복제합니다. |
| **WSL 경로 및 실행 권한 문제**                                  | Windows 경로(`/mnt/c/...`, `drvfs`)에서 실행했거나 `.sh` 파일에 실행 권한(`+x`)이 없음                                  | 저장소와 `.local-mc-test/personal/`은 반드시 WSL Linux `ext4` 경로(`~/workspace/voxelmind/...`)에 두어야 합니다. 권한 오류 시 `chmod 700 ~/workspace/voxelmind/.local-mc-test/personal/*.sh`를 실행하세요.                                                         |
| **개인 전용 실행 스크립트가 없는 경우**                         | `.local-mc-test/personal/`은 Git 제외 경로이므로 새로 복제한 저장소에는 존재하지 않음                                   | [4. 빠른 시작 (B. 신규 사용자)](#b-저장소를-처음-복제한-신규-사용자)와 [MINECRAFT_DEV_SETUP.md](docs/MINECRAFT_DEV_SETUP.md) · [M3_CLI_DEMO.md](docs/M3_CLI_DEMO.md)를 따라 격리 Paper 서버와 `0600` 설정 파일을 먼저 구성하세요.                                  |

---

## 13. 현재 지원 범위와 한계

현행 정책 한도와 실제 Paper 서버 반복 실측 결과([M3_SUPPORTED_LIMITS.md](docs/M3_SUPPORTED_LIMITS.md), [M3_PERFORMANCE_BENCHMARK.md](docs/M3_PERFORMANCE_BENCHMARK.md))를 구분해 공개합니다.

### 규모별 지원 한도 비교

| 구분                                                       | 확정 규모                                                                        | 실제 의미 및 제한                                                                                                                                                |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **현행 제품 고정 설계 생성 한도 (`SimulationLlmAdapter`)** | **최대 `80` 블록** (5×4×5 기준 집, 100셀)                                        | 현재 M3는 외부 LLM 없이 고정 설계 모델을 사용합니다(표식 목표는 1~4블록). 256/512블록 설계 자동 생성은 M4(실제 LLM)·M6(설계 언어) 범위입니다.                    |
| **실행 엔진 권장 안정 상한 (실 Paper 5/5회 실측)**         | **`256` 블록** (`12.93~25.75초`)                                                 | 120초 공통 예산의 최대 `21.46%` 사용, 연속 `fsync` 변동에도 충분한 여유를 유지하는 권장 상한입니다.                                                              |
| **정책상 단일 작업 최대 상한 (`Policy.maxChanges`)**       | **`512` 블록** (`25.72~52.13초`)                                                 | 실 Paper 5/5회 `COMPLETED`(예산 최대 `43.44%`, 최대 단일 호출 `119.98 ms`)로 검증되었으나, 연속 `fsync` 지연 증가 시 2틱/블록 양자화로 약 `52초`까지 변동합니다. |
| **관찰 영역 안전 한도 (`256 KiB` 전송 프로토콜)**          | 원점 인접 **`4,096` 셀** (`91.3~96.0%`) / 큰 좌표(5~6자리) **`≤ 2,048` 셀 권장** | 256 KiB 초과 시 부분 스냅샷을 성공 처리하지 않고 명시 거절합니다.                                                                                                |
| **실행 시간 및 호출 예산 (`NFR-02`)**                      | 실행 전체 **`120초`**, 개별 호출 **`10초`**, 사후 대조 **`30초`**                | 안전 계약 유지를 위해 임의 상향하지 않습니다.                                                                                                                    |

### 현재 지원 vs 미지원 항목

- **현재 지원**:
  - 로컬 격리 Paper `1.21.11` Build `133` 서버에서 `minecraft:stone`, `minecraft:oak_planks` 무지지 비활성 고체 블록 배치
  - 기준 5×4×5 작은 집(80블록·명시 공기 20셀·전체 100셀) 계획·승인·실행·재시작 영속 보존·역순 복구·취소·사후 대조·격리 해제
  - 로컬 시뮬레이션 프로파일(`--profile simulation`)
- **아직 미지원 (후속 마일스톤)**:
  - 실제 AI 모델(LLM)을 통한 자유로운 자연어 설계 (M4)
  - MCP 클라이언트 연동 (M5)
  - 방향성 `BlockState`(계단·문·기와 등), 유체·중력·레드스톤·엔티티 블록 (M6)
  - 단일 작업 한도(512블록)를 넘는 초대형 건축물 분할 시공·프로젝트 승인·3D 미리보기 (M7~M12)
  - 외부 공개 서버·멀티플레이어 환경 운영

---

## 14. 시스템 아키텍처

VoxelMind는 공통 계약(`@voxelmind/shared`)을 중심으로 핵심 계획·검증·실행 엔진과 외부 프로토콜 어댑터를 엄격히 분리합니다. 핵심 엔진 8개 패키지에는 Minecraft 프로토콜이나 LLM SDK 의존성이 `0건`입니다.

```mermaid
flowchart TB
  CLI["@voxelmind/cli<br/>(CLI 명령 · UDS IPC 클라이언트)"] -->|"0600 UDS NDJSON"| SVC["로컬 작업 서비스<br/>(@voxelmind/cli + @voxelmind/agent-core)"]
  SVC --> LOCK["@voxelmind/world-lock<br/>(Linux flock(2) OS 배타 잠금)"]
  SVC --> JRN["@voxelmind/journal-store<br/>(SHA-256 fdatasync 파일 저널)"]
  SVC --> ENG["핵심 엔진<br/>(world / design / voxel / build-engine)"]
  ENG -->|"WorldPort"| MC["@voxelmind/minecraft-adapter<br/>(UDS NDJSON · 동기 WriteDispatch)"]
  MC -->|"0600 UDS · mc-bridge-v1"| BR["VoxelMindBridge v0.1.0<br/>(Paper 1.21.11 메인 스레드 · 원장/소유권)"]
```

### 구현된 워크스페이스 패키지 (TypeScript 12개 + Java 브리지 1개)

| 패키지 / 모듈                  | 경로                                                       | 역할                                                                                                                                           |
| ------------------------------ | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `@voxelmind/shared`            | `packages/shared`                                          | 오류·`Result`, 데이터·포트·상태 전이 계약, 런타임 검증, 정식 `Snapshot`·`BuildPlan` SHA-256 및 `operationId`, `WorldLockPort`·IPC 계약         |
| `@voxelmind/test-support`      | `packages/test-support`                                    | 테스트 전용(`private`, 제품 런타임 의존 `0건`) 모의 세계·모델·메모리 저널, 결정론 시계, 포트 적합성 스위트, 기준 집 fixture                    |
| `@voxelmind/world-engine`      | `packages/world-engine`                                    | `WorldPort` 기반 읽기 전용 세계 관찰(`observeWorld`), 스냅샷 무결성 검증, 결정론적 차이 계산(`diffSnapshots`)                                  |
| `@voxelmind/voxel-engine`      | `packages/voxel-engine`                                    | 순수 결정론적 `BUILD` 계획 컴파일러(`compileBuildPlan`), 비파괴 규칙, `(y, x, z)` 정렬, 전체 `target`과 `operations` 분리                      |
| `@voxelmind/build-engine`      | `packages/build-engine`                                    | 정책 검증·재검증, 순차 실행 엔진(`SingleUseWritePermit`·동기 `WriteDispatch`), 전체 목표 최종 평가, 사후 대조·격리 해제, 제한된 역순 복구 엔진 |
| `@voxelmind/design-engine`     | `packages/design-engine`                                   | 무손실 `ModelWorldState` 압축(`default-exceptions-v1`), `NFR-03` 모델 호출·토큰 예산 추적, `LlmPort` 기반 설계 생성                            |
| `@voxelmind/journal-store`     | `packages/journal-store`                                   | append-only 프레이밍 파일 저널(`FileJournal`), 손상 A~H·`STORE_UNCERTAIN` 격리, `recoverWorldOnRestart`                                        |
| `@voxelmind/world-lock`        | `packages/world-lock`                                      | Node-API v8 Linux 직접 `flock(2)` 커널 잠금 어댑터(`LinuxFlockWorldLockPort`), `O_CLOEXEC`/`O_NOFOLLOW`                                        |
| `@voxelmind/agent-core`        | `packages/agent-core`                                      | 신뢰된 `WorldRegistry`, `AgentCoreService` 준비·승인·만료·원자적 시작·실행·취소·정책 직렬화·사후 대조·복구·감사 로그                           |
| `@voxelmind/llm-provider`      | [`packages/llm-provider`](packages/llm-provider/README.md) | 공급자 설정, 비밀정보·동의 검사, 모델 수명주기, 토큰·비용 원장                                                                                 |
| `@voxelmind/minecraft-adapter` | `packages/minecraft-adapter`                               | 실제 Paper `1.21.11` (`mc-bridge-v1`) 로컬 UDS NDJSON `WorldPort` 어댑터, `mcobs-v2`/`mccls-v2` HMAC 검증기                                    |
| `@voxelmind/cli`               | `apps/cli`                                                 | 실행형 CLI(`pnpm voxelmind`), 별도 로컬 작업 서비스(`--profile simulation\|minecraft`), `0600` 설정 로더, UDS IPC                              |
| `VoxelMindBridge`              | `integrations/minecraft-paper-plugin`                      | 독립 Java 21 / Gradle `8.14.3` Paper 플러그인 (단일 틱 관찰, 조건부 쓰기, `BridgeLedger`/`OwnershipLedger`, 세션 펜싱, 단독 편집 보호)         |

---

## 15. 개발 로드맵

전체 로드맵과 완료 게이트는 [docs/ROADMAP.md](docs/ROADMAP.md)에서 관리합니다.

### 1단계 첫 제품 완성 경로 (M0~M5)

- **M0~M3 (완료)**: 개발 기준선(M0) → 순수 계약·계획 엔진(M1) → 모의 환경 전체 흐름·영속 저널·CLI(M2) → 실제 Minecraft Paper `1.21.11` 연동·장애/복구·성능 확정(M3).
- **M4 (진행 중 — 실제 LLM 연동)**: 확정한 `Q-02` 정책에 따라 `LlmPort`에 실제 AI 모델을 연결해 자유로운 자연어 설계와 목표 충족률·토큰/비용 예산을 검증합니다.
- **M5 (예정 — MCP 연동)**: CLI와 동일한 로컬 작업 서비스에 MCP를 연결하고, 호스트의 신뢰 가능한 사용자 확인 경계를 검증해 첫 제품을 완성합니다.

### 2단계 대규모 건축 자동화 경로 (M6~M12 — 경복궁 규모 목표)

| 단계    | 목표                                                                              |
| ------- | --------------------------------------------------------------------------------- |
| **M6**  | 재사용 가능한 건축 부재와 설계 언어, 방향성 `BlockState`, 무손실 관찰 팔레트 압축 |
| **M7**  | 대규모 프로젝트 분할 시공과 재개, 프로젝트 단위 승인, 완료 원장 아카이브          |
| **M8**  | 사진·평면도·지도 기반 치수 추출 및 설계 변환                                      |
| **M9**  | 실존 건축물(경복궁 전각 등) 자료 조사·출처 추적과 복원 범위 관리                  |
| **M10** | 3D 미리보기와 부분 편집·영향 구역 재계획                                          |
| **M11** | 자동 품질 평가(실제 일치도 vs 설계 비례·대칭·통행성) 및 별도 승인 기반 수정 계획  |
| **M12** | 자연어 요청부터 분할 시공·재관찰·제한 복구까지 경복궁 규모 통합 실증              |

### 3단계 멀티플레이 확장 (M13~M20 제안)

M4 05-B에서 [멀티플레이 아키텍처](docs/MULTIPLAYER_ARCHITECTURE.md)와 [검증 순서](docs/MULTIPLAYER_ROADMAP.md)를 정리했습니다. 여러 사용자가 한 서버의 개인 부지에서 자연어로 설계를 요청하고, 게임 안에서 미리보기·승인·관람·취소·복구를 진행하는 것이 목표입니다. 초대를 통한 공동 궁궐 건축과 사용자별 AI 비용 관리도 계획에 포함됩니다.

현재 게임 명령과 동시 건축은 미구현입니다. 개인용 원본 서버의 `max-players=0`과 종료 후 복제 관람 방식을 그대로 유지합니다. [M4 06단계](docs/M4_OPENAI_VERIFICATION.md)에서 공급자 전송 스키마와 요청 격리를 모의 검증했습니다.

---

## 16. 개발 환경 및 테스트

저장소 루트에서 아래 품질 명령으로 전체 빌드·타입 검사·린트·테스트·포맷을 검증할 수 있습니다. (일반 자동 테스트에는 Minecraft 서버나 외부 LLM API 키가 필요하지 않습니다.)

```bash
# 의존성 설치
pnpm install --frozen-lockfile

# 저장소 루트 전체 검증 (TypeScript 12개 패키지 · 98개 테스트 파일 · 485건)
pnpm build
pnpm typecheck
pnpm lint
pnpm test
pnpm format:check

# Turbo 캐시를 우회해 전체 재실행할 때
TURBO_FORCE=true pnpm build
TURBO_FORCE=true pnpm typecheck
TURBO_FORCE=true pnpm test
```

Java `VoxelMindBridge` 플러그인 빌드 및 JUnit 5 단위 테스트(13개 스위트 · 48건):

```bash
cd integrations/minecraft-paper-plugin
./gradlew clean build --offline --no-daemon
```

---

## 17. 관련 문서

- **실제 사용 및 데모 가이드**
  - [CLI 실행 가이드 (시뮬레이션 및 기본 명령)](docs/CLI.md)
  - [M3 실제 Minecraft CLI 데모 가이드](docs/M3_CLI_DEMO.md)
  - [M3 기준 집 자동 건축 데모 및 안전 관람 가이드](docs/M3_REFERENCE_HOUSE_DEMO.md)
  - [로컬 격리 Minecraft (Paper) 개발 환경 가이드](docs/MINECRAFT_DEV_SETUP.md)
  - [Minecraft 프로파일 설정 예시 템플릿](docs/examples/minecraft-config.example.json)
- **M3 검증 및 성능 보고서**
  - [M3 최종 통합 검증 및 안전성 감사 보고서](docs/M3_VERIFICATION.md)
  - [M3 지원 한도 판정서](docs/M3_SUPPORTED_LIMITS.md)
  - [M3 성능 벤치마크 보고서](docs/M3_PERFORMANCE_BENCHMARK.md)
  - [M3 장애·취소·재시작·복구 검증 보고서](docs/M3_FAULT_RECOVERY_VERIFICATION.md)
  - [M3 기준 집 검증 보고서](docs/M3_REFERENCE_HOUSE_VERIFICATION.md)
- **M4 기술 조사 및 설계 문서 (09단계 완료 · `Q-02` 확정)**
  - [CLI 모델과 동의·비용 검증](docs/M4_CLI_INTEGRATION.md)
  - [24종 오프라인 평가 재현](docs/M4_EVALUATION_DRY_RUN.md) · [실제 API 실증 준비](docs/M4_LIVE_API_READINESS.md)
  - [작업 서비스 통합 검증](docs/M4_SERVICE_INTEGRATION.md) · [오류·취소·재시도 검증](docs/M4_ERROR_VERIFICATION.md) · [SDK 모의 검증](docs/M4_OPENAI_VERIFICATION.md)
  - [구조화 설계와 상대 좌표 검증](docs/M4_WIRE_VERIFICATION.md)
  - [오프라인 토큰 및 비용 검증](docs/M4_OFFLINE_BUDGET.md)
  - [M4 기술 조사 및 아키텍처 설계서](docs/M4_TECHNICAL_REVIEW.md) · [M4 12단계 구현 계획](docs/M4_PLAN.md)
  - [AI 공급자·모델 비교 및 로컬 실행 가능성](docs/M4_PROVIDER_COMPARISON.md) · [API 비용 및 토큰 예산 분석](docs/M4_COST_ANALYSIS.md)
  - [Q-02 최종 의사결정서](docs/M4_Q02_DECISIONS.md) · [자연어 건축 평가 계획 (24종)](docs/M4_EVALUATION_PLAN.md)
- **제품 설계 및 아키텍처 기준 문서**
  - [프로젝트 비전](docs/VISION.md) · [제품 요구사항](docs/REQUIREMENTS.md) · [개발 로드맵](docs/ROADMAP.md)
  - [시스템 아키텍처](docs/ARCHITECTURE.md) · [실행 계약](docs/INTERFACES.md) · [보안 정책](docs/SECURITY.md)
  - [아키텍처 결정 기록 (ADR-0001~0016 채택 · 0017~0021 제안)](docs/adr/README.md)
  - [M1 검증 보고서](docs/M1_VERIFICATION.md) · [M2 최종 검증 보고서](docs/M2_VERIFICATION.md) · [M2 CLI 데모](docs/M2_CLI_DEMO.md)
