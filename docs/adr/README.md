# VoxelMind 아키텍처 결정 기록

ADR은 선택의 근거와 대안, 비용, 재검토 조건을 기록한다.
아래 표에 검토 결과를 모으고, 검토일과 적용 범위는 각 ADR에도 기록한다.

| 번호                                                                   | 주제                                                                        | 상태 | 검토일     |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------- | ---- | ---------- |
| [0001](0001-monorepo-typescript.md)                                    | TypeScript·pnpm·Turborepo Monorepo 기준선                                   | 채택 | 2026-11-20 |
| [0002](0002-provider-world-boundaries.md)                              | LLM·세계 어댑터와 판단·실행 분리                                            | 채택 | 2026-11-20 |
| [0003](0003-single-process-execution.md)                               | 단일 작업 서비스·순차 실행·세계별 잠금                                      | 채택 | 2026-11-20 |
| [0004](0004-cli-before-mcp.md)                                         | CLI 검증 후 같은 서비스를 MCP에 연결                                        | 채택 | 2026-11-20 |
| [0005](0005-durable-start-world-quarantine.md)                         | 영속 실행 시작과 결과 불명 쓰기의 세계 격리                                 | 채택 | 2026-11-20 |
| [0006](0006-durable-journal-storage.md)                                | 영속 저널 저장소 및 데이터 관리 (`Q-04`)                                    | 채택 | 2026-12-15 |
| [0007](0007-world-lock-and-service-ownership.md)                       | 세계별 OS 배타 잠금과 로컬 작업 서비스 소유권                               | 채택 | 2026-12-15 |
| [0008](0008-observation-and-closure-evidence.md)                       | 관찰 출처, 종결 인과 순서 및 계약 버전 정책                                 | 채택 | 2026-12-15 |
| [0009](0009-minecraft-platform-and-adapter.md)                         | 실제 Minecraft 플랫폼, 서버 배포판 및 어댑터 (`Q-01`)                       | 채택 | 2026-12-21 |
| [0010](0010-minecraft-write-safety-and-ownership.md)                   | 실제 Minecraft 조건부 쓰기, 단독 편집 및 소유권 (`Q-03`)                    | 채택 | 2026-12-21 |
| [0011](0011-minecraft-bridge-protocol.md)                              | Minecraft 브리지 로컬 통신, 인증 및 종결 펜싱 규약                          | 채택 | 2026-12-21 |
| [0012](0012-llm-provider-architecture.md)                              | 실제 LLM 공급자 및 공급자 독립 아키텍처 (`Q-02`)                            | 채택 | 2026-12-23 |
| [0013](0013-structured-design-output-and-validation.md)                | 구조화된 건축 설계 응답(`design-wire-v1`)과 안전성 검증 경계                | 채택 | 2026-12-23 |
| [0014](0014-token-and-cost-budget-enforcement.md)                      | 토큰·비용 예산 사전 강제 및 공급자 사용량 정산 (`Q-02`)                     | 채택 | 2026-12-23 |
| [0015](0015-external-data-consent-and-api-key-management.md)           | 외부 데이터 전송 동의 및 API 키 관리 (`Q-02`)                               | 채택 | 2026-12-23 |
| [0016](0016-model-selection-version-pinning-and-provider-switching.md) | 모델 선택·버전 고정·지원 종료·자동 라우팅 대응 및 공급자 교체 정책 (`Q-02`) | 채택 | 2026-12-23 |

- **관찰된 기준선:** 설정과 파일에서 확인한 현황이다. 과거 승인 절차를 추정하지 않는다.
- **제안:** 이번 설계에서 선택한 구현 기준 후보다. 기존의 승인된 결정으로 표현하지 않는다.
- **채택:** 검토일과 적용 범위를 기록하고 해당 범위의 설계 기준으로 삼는다. 구현 검증은 로드맵에서 확인한다.
- **수정:** 검토에서 필요한 변경과 재검토 조건을 기록한다.
- **보류:** 판단에 필요한 결정이나 증거와 재검토 시점을 기록한다.
- **대체·폐기:** 기존 기록을 삭제하지 않고 후속 ADR과 연결한다.

새 ADR은 상태, 맥락, 선택, 대안, 결과, 재검토 조건을 포함한다.
실제 Minecraft 환경과 공급자를 선택할 때 후속 ADR을 추가한다.
