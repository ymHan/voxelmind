# VoxelMind 저장소 작업 지침

- 작업 범위와 완료 조건은 [로드맵](docs/ROADMAP.md), 설계 선택은 [채택된 ADR](docs/adr/README.md)을 따른다.
- 패키지 간에는 공개 API를 사용한다. 공통 계약은 `shared`에 두고, 공급자 SDK와 Minecraft 프로토콜은 각각의 어댑터 안에서 사용한다. CLI와 MCP는 같은 로컬 작업 서비스에 연결한다.
- 세계를 변경하는 경로에는 저장된 계획과 명시적 사용자 승인이 필요하다. 시작 커밋과 쓰기 의도의 영속 저장, 발행 직전 검증, 전체 목표 상태의 최종 확인은 [실행 계약](docs/INTERFACES.md)을 따른다.
- 결과 불명 쓰기의 재발행을 금지한다. 작업 종료나 서비스 재시작 뒤에도 종결 증거와 재관찰을 영속 기록할 때까지 세계 격리를 유지한다. [보안 정책](docs/SECURITY.md)
- 저장소 루트에서 `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm format:check`를 실행한다. 완료 기록에는 실제로 실행된 패키지와 테스트를 남긴다.
