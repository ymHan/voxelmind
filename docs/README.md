# VoxelMind 설계 문서 안내

Phase 0 P0-03의 한국어 설계 기준선이다. 제품 기능은 아직 구현되지 않았다.
기존 파일에서 확인한 사실과 이번 문서의 제안은 구분하며, ADR의 제안을 과거 승인으로 해석하지 않는다.

## 읽는 순서

1. [VISION.md](VISION.md): 무엇을 왜 만드는가.
2. [REQUIREMENTS.md](REQUIREMENTS.md): 초기 범위, FR·NFR, 인수 기준과 미해결 질문.
3. [ARCHITECTURE.md](ARCHITECTURE.md): 모듈 경계, 실행 생명주기와 저장 구조.
4. [INTERFACES.md](INTERFACES.md): 입력·출력·오류·승인·세계·저널 계약.
5. [SECURITY.md](SECURITY.md): 실행 권한, 승인·취소·복구와 데이터 처리.
6. [ADR 목록](adr/README.md): 선택의 근거와 대안, 재검토 조건.
7. [ROADMAP.md](ROADMAP.md): Phase 0 현황, M0~M5 순서와 완료 증거.

## 핵심 연결

| 비전                | 요구사항                   | 책임·계약                             | 검증                |
| ------------------- | -------------------------- | ------------------------------------- | ------------------- |
| G-01 목표·제약 해석 | FR-01~03                   | design-engine, LlmPort, Snapshot      | AT-01, AT-02        |
| G-02 전체 흐름      | FR-04, FR-07, FR-09, FR-12 | agent-core, BuildPlan, TaskService    | AT-01, AT-04        |
| G-03 판단·실행 분리 | FR-04~07                   | voxel-engine, build-engine, WorldPort | AT-02, AT-03, AT-06 |
| G-04 사용자 통제    | FR-05~08, FR-10            | Policy, Approval, JournalPort         | AT-02~05, AT-08     |
| G-05 교체·테스트    | FR-11                      | LlmPort, WorldPort와 모의 구현        | AT-06, AT-07        |

현재는 문서 작성 단계다. 인수 테스트는 미실행이며, 빌드·타입·린트·제품 테스트 통과나
실제 서버 지원을 선언하지 않는다. 다음 실행 작업은 로드맵 M0의 개발 기준선 정리다.
실제 게임·LLM 연동 선택은 요구사항 Q-01~04의 결정 게이트에서 다룬다.

아키텍처 검토 보완: 원자적 실행 시작·세계 격리는 [ADR-0005](adr/0005-durable-start-world-quarantine.md), 추가 인수 기준 AT-09~11은 [요구사항](REQUIREMENTS.md)에 기록한다.
