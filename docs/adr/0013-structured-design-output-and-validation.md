# ADR-0013: 구조화된 건축 설계 응답(`design-wire-v1`)과 안전성 검증 경계

- 상태: **채택 (`Accepted`)** — M4 02/12 15대 안전 불변 조건 전수 검토 통과 (구현 전)
- 작성일 / 보완·채택일: 2026-12-22 / 2026-12-23
- 적용 범위: `packages/llm-provider`, `packages/design-engine`
- 관련 문서: [M4_TECHNICAL_REVIEW.md](../M4_TECHNICAL_REVIEW.md) §5, [M4_COST_ANALYSIS.md](../M4_COST_ANALYSIS.md) §3·§5, [INTERFACES.md](../INTERFACES.md), [SECURITY.md](../SECURITY.md)

## 1. 배경

현재 `Design` 계약은 요청 영역 내부의 목표 블록 목록 `target: readonly Cell[]`을 표현한다. 그러나 오프라인 토큰 분석 결과, 512블록 설계를 AI가 개별 셀 JSON으로 직접 출력하면 `~8,750 ~ 13,855` 출력 토큰이 필요해 현행 `8,000`토큰 잠정값을 첫 호출부터 초과하며, 좌표 오타·빈틈·출력 잘림 위험이 크다.

## 2. 해결해야 하는 문제

1. 현행 `Design`·`BuildPlan`·`voxel-engine`·`build-engine` 계약을 변경하지 않으면서도 규칙적~중간 복잡도 설계를 `8,000`토큰 예산 안에서 안정적으로 생성해야 한다.
2. 기하학적 명세를 확장하는 과정에서 거대 범위 입력, 정수 오버플로, 과도한 명령 개수, 메모리/시간 고갈, 충돌 덮어쓰기 등 **확장기 공격 표면**을 원천 차단해야 한다.
3. M4의 제한적 기하학 표현(`design-wire-v1`)과 향후 M6의 확장 건축 DSL 사이의 경계를 명확히 분리해야 한다.

## 3. 선택 가능한 대안

- **대안 A (권장): 제한적 기하학 프리미티브 Wire DTO (`design-wire-v1`) + 15중 안전 경계를 갖춘 결정론적 `Design` 확장기**
- **대안 B**: AI가 원시 `Design.target` (`Cell[]`)을 직접 출력. 512블록에서 `8,000`토큰 초과 및 고비용·장시간 지연 발생.
- **대안 C**: AI가 자유 코드(Python/JS) 또는 루프/매크로를 생성해 실행. 임의 코드 실행 금지(`SECURITY.md` §1) 위반으로 부적합.

## 4. 공급자별 제약

- OpenAI Responses API (`text.format`, `type: "json_schema"`, `strict: true`): 모든 객체에 `additionalProperties: false` 및 `required` 전 키 명시 필요, 일부 수치 범위 키워드(`minimum`/`maximum`) 제한 가능 → 스키마는 단순 닫힌 구조로 유지하고 정수 범위·역전 좌표·명령 수 상한은 런타임 검증기로 이중 강제.
- Anthropic `output_config.format` / Google `responseJsonSchema`: 표준 `object`/`array`/`enum`/`integer` 지원.
- DeepSeek: 기존 `json_object` 모드의 공백 치환(`U+0020`) 위험이 있으며 신규 경로에서 `json_schema`가 문서화되었으나, 공급자 구현 편차와 무관하게 VoxelMind 런타임 닫힌 스키마 검증기 이중 강제가 필수.

## 5. 채택 결정 및 `design-wire-v1` 15대 안전 불변 조건 (2026-12-23 확정)

외부 LLM과의 통신 출력 계약으로 닫힌 스키마 **`design-wire-v1` (대안 A)** 을 채택하고, 확장기 구현 시 다음 **15대 안전 불변 조건**을 모두 필수 강제한다.

1. **허용 명령 종류의 닫힌 목록**: `op`는 오직 `"fill_box" | "hollow_box" | "walls_box" | "set_cell"` 4종만 허용하며, 알 수 없는 `op`나 추가 속성(`additionalProperties`)은 즉시 거절한다.
2. **좌표 및 크기 정수 검증**: 모든 좌표(`x, y, z`)는 유한한 안전 정수(`Number.isSafeInteger`)여야 하며, 소수·`NaN`·`Infinity`·문자열 숫자·상대 영역 `(0..dx-1, 0..dy-1, 0..dz-1)` 이탈을 즉시 거절(`OUT_OF_BOUNDS` / `INVALID_INPUT`)한다.
3. **상대 좌표의 안전한 절대 좌표 변환**: 확장 시 상대 좌표 `(rx, ry, rz)`에 요청 영역 원점 `(region.min.x, region.min.y, region.min.z)`를 더해 절대 좌표로 변환하고, 변환 결과가 원래 `Region` 범위(`min..max`)와 월드 높이 범위 내에 있음을 재확인한다.
4. **음수 크기 및 역전 범위 차단**: 박스 명령(`fill_box`, `hollow_box`, `walls_box`)에서 `from.x > to.x || from.y > to.y || from.z > to.z`인 역전 범위 또는 음수 치수를 즉시 거절한다.
5. **정수 오버플로 차단**: 축 크기 계산 `(to - from + 1)`과 부피 곱셈은 `Number.MAX_SAFE_INTEGER` 및 `policy.maxAxis`(`16`)·`policy.maxVolume`(`4,096`) 상한을 BigInt 또는 사전 경계 검사로 검증해 오버플로를 차단한다.
6. **명령 개수 상한**: 단일 응답의 `primitives.length`에 엄격한 상한(예: `MAX_PRIMITIVES = 256`, 향후 실측으로 보정 가능하되 무제한 금지)을 두고 초과 시 거절(`LIMIT_EXCEEDED` / `INVALID_INPUT`)한다.
7. **중복 및 충돌 좌표 처리**: 확장기는 결정론적 배열 순서 덮어쓰기(예: 외벽 배치 후 출입구 `minecraft:air` 뚫기)를 허용하되 최종 `Design.target`에는 각 좌표가 **정확히 1회만** 포함되도록 맵(`Map<CoordKey, BlockId>`)으로 정규화한다. 단, 동일 좌표의 불필요한 대규모 덮어쓰기나 비의도적 출입구 봉쇄를 방지하기 위해 총 확장 누적 셀 기록 횟수 상한도 별도 제한한다.
8. **재귀 및 무한 반복 금지**: `design-wire-v1`은 평탄한 배열(`primitives[]`)만 허용하며 중첩 그룹, 매크로 참조, `repeat`/`for` 루프, 재귀 스키마를 전면 금지한다.
9. **임의 코드 실행 금지**: 수식 평가(`eval`), 템플릿 실행, 스크립트 삽입, Minecraft 콘솔 명령(`/fill`, `/setblock`) 필드를 일절 허용하지 않는다.
10. **확장 전 예상 셀 수와 자원 사용량 검사**: 실제 셀 배열을 할당하기 전에 모든 프리미티브의 이론 셀 수 합계(`Σ volume(primitive)`)를 먼저 계산해 사전 상한(예: `MAX_EXPANSION_WRITES = 8,192`, `uniqueCells <= policy.maxVolume <= 4,096`)을 초과하면 즉시 거절한다.
11. **확장 중 메모리 및 시간 사용량 제한**: 응답 원시 UTF-8 크기 상한(`256 KiB`), 최대 고유 셀 수(`≤ 4,096`), 확장기 실행 시간 가드(예: 동기 확장 50ms 이내 완료 확인)로 CPU/메모리 고갈을 방지한다.
12. **최대 목표 셀 수와 실제 변경 수의 분리**: 확장 결과의 고유 목표 셀 수(`Design.target.length`, 최대 `policy.maxVolume = 4,096`)와 기존 `Snapshot` 대비 실제 블록 변경 수(`BuildPlan.operations.length`, 최대 `policy.maxChanges = 512`)를 엄격히 분리해 검사한다.
13. **전체 목표 상태 검증**: 실제 변경 대상이 아닌 이미 일치한 셀과 명시된 `minecraft:air` 셀(출입구·내부 공간)까지 모두 `Design.target`에 보존하여, 실행 후 최종 평가(`EVALUATING`)가 전체 목표 상태를 검증하게 한다.
14. **기존 비파괴 정책 적용**: 기존 고체 블록을 `air`나 다른 블록으로 덮어쓰려는 목표는 기존 `compileBuildPlan()`의 비파괴 규칙(`UNSUPPORTED`)으로 차단한다.
15. **기존 `voxel-engine`과 `build-engine` 검증 유지**: 확장된 `Design`은 반드시 기존 `design-engine` 스키마 검증 → `voxel-engine` `compileBuildPlan()` → `build-engine` `validateBuildPlanForPolicy()` → 사용자 명시 승인 → `REVALIDATING` 5중 관문을 단 1개도 생략하지 않고 통과해야 한다.

### M4 제한적 기하학 표현(`design-wire-v1`) vs M6 확장 건축 DSL 경계

| 구분              | M4 (`design-wire-v1`, 현행 제안)                                                     | M6 (재사용 가능한 건축 부재·설계 언어, 향후)             |
| ----------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------- |
| 표현 단위         | 저수준 4종 기하 프리미티브(`fill_box`, `hollow_box`, `walls_box`, `set_cell`)        | 기단·기둥·보·지붕·문루·반복 모듈 등 고수준 건축 부재 DSL |
| 블록 범위         | 현행 허용 단순 고체(`minecraft:stone`, `minecraft:oak_planks`, 명시 `minecraft:air`) | 방향성 `BlockState`(계단·문·창문·기와 등) 포함 확장      |
| 작업 규모         | 단일 작업(`≤ 16`축, `≤ 4,096`셀, `≤ 512`변경)                                        | M7 구역 분할 DAG 연계 다중 구역·대규모 건축              |
| 재사용·파라미터화 | 미지원(단발 평탄 배열)                                                               | 파라미터화 부재 라이브러리·대칭/배열 컴파일러            |

## 6. 장점 및 단점

- **장점**: 규칙적~중간 복잡도 설계의 출력 토큰을 원시 셀 방식 대비 대폭 절감(비용·지연 축소); 15중 안전 경계로 확장기 DoS·주입 차단; 기존 `voxel-engine`/`build-engine` 무변경.
- **단점**: 불규칙하거나 예외 셀이 매우 많은 512블록 형상은 `set_cell`·명령 개수 증가로 현행 `8,000`토큰 한도를 초과할 수 있다([M4_COST_ANALYSIS.md](../M4_COST_ANALYSIS.md) §5). 이 경우 무리하게 한도를 풀지 않고 `LIMIT_EXCEEDED`로 안전 거절한다.

## 7. 보안 영향

- 닫힌 명령 목록, 정수·오버플로·역전 범위 차단, 재귀·코드 실행 금지, 확장 전 자원 사전 검사로 신뢰되지 않은 LLM 출력에 의한 CPU/메모리 고갈 및 명령 주입을 차단한다.

## 8. 비용 영향

- 80블록 단순 집 기준 원시 셀 출력 대비 토큰·비용 약 3배 절감, 규칙적 512블록 기준 5배 이상 절감된다(`오프라인 추정`, M4 04·10단계 실측 필요).

## 9. 기존 계약과의 호환성

- `@voxelmind/shared`의 `Design`, `BuildPlan`, `voxel-engine`, `build-engine` 공개 계약 변경 `0건`.

## 10. M6~M12 확장성

- M4의 `design-wire-v1` → 결정론적 확장기 → `Design` 파이프라인은 M6의 건축 부재 DSL 컴파일러(`design-dsl-v2`)가 교체·확장될 동일한 경계를 제공한다.

## 11. 검증 방법 및 완료 조건

- 15대 불변 조건 각각의 경계 단위 테스트(미허용 `op`, 소수/NaN/오버플로, 역전 `from > to`, 명령 수 `256`/`257` 경계, 사전 확장 기록 수 `8,192`/`8,193` 경계, 고유 셀 `4,096`/`4,097` vs 실제 변경 `512`/`513` 분리, `256 KiB` 초과, 동기 확장 시간 가드, 비파괴 위반, 음수 절대 좌표 변환, 동일 입력 10회 결정론 일치, `voxel-engine`/`build-engine` 통과) 100% 통과(M4 05단계) + M4 10단계 24종 평가 세트 실측.

## 12. 검토 결과 및 재검토 조건

- **M4 02/12 검토·채택 근거 (2026-12-23)**: OpenAI Responses API `text.format`(`strict: true`) 제약과 15대 안전 불변 조건, 기존 `Design`/`voxel-engine`/`build-engine` 무수정 호환성, M6 DSL 경계 분리를 전수 검토하고 채택했다.
- **재검토 조건**: M4 10단계 실측에서 `MAX_PRIMITIVES` 상한 또는 4종 프리미티브 표현력이 대표 요청 합격 기준을 저해할 경우 근거와 함께 조정한다.
