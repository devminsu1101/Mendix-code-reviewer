// src/analyzer/issue.ts
import { ReachInfo } from "./graph.js";

export interface ReviewIssue {
    category: "Domain" | "Logic" | "Page" | "Security" | "Architecture";
    /** rules.ts의 규칙 ID (L001 등). 리포트에서 규칙별로 묶는 데 쓴다. */
    ruleId: string;
    location: string;
    message: string;
    recommendation?: string;
    severity: "Warning" | "Error";
    /**
     * 왜 이게 이 위치에서 문제인지 뒷받침하는 **관측된 사실**만 담는다.
     * 추측·해석은 넣지 않는다. 리포트 신뢰도가 여기서 갈린다.
     */
    evidence?: string[];
    /** 우선순위 점수. 높을수록 먼저 고쳐야 한다. */
    score: number;
    /**
     * 규칙별 표에 **열**로 뜨는 짧은 사실. 값은 한두 단어여야 한다.
     * 리포트는 같은 규칙에서 나온 키들의 합집합으로 열을 만든다.
     *
     * 여기에는 관측값만 넣는다. "느릴 것 같다" 같은 추정은 넣지 않는다 —
     * 정적 분석은 실행 횟수도 데이터 규모도 모른다.
     */
    facts?: Record<string, string>;
    /**
     * **같은 규칙 안에서만** 쓰는 정렬 키. 클수록 먼저 본다.
     *
     * `score`는 `baseScore × 진입 가중치`라 한 규칙 안에서는 거의 평평하다
     * (실측: L002 9건 중 6건이 59점 동점). 그래서 규칙 안에서 무엇을 먼저 볼지
     * 가르지 못한다. 규칙마다 비용을 실제로 가르는 축이 다르므로 그 축을 여기 담는다.
     * 규칙이 다르면 이 값끼리 비교하지 않는다.
     */
    focusRank?: number;
    /**
     * 진입점에서 도달할 수 없는 flow에서 나온 이슈.
     * 실행되지 않으니 고칠 대상이 아니라 지울 대상이다 — KPI·점수·규칙 섹션에서 빼고
     * "삭제 후보" 섹션에서 숨은 결함으로만 보여준다. 탐지는 그대로 한다: 고아 판정이
     * 틀렸을 때(Java·문자열 호출) 결함이 조용히 사라지지 않게 하기 위해서다.
     */
    orphan?: boolean;
}

/**
 * 결함 자체의 심각도(baseScore)에 "어디서 실행되는가"를 곱한다.
 *
 * 같은 N+1 쿼리라도 10분마다 도는 스케줄 이벤트 안에 있는 것과
 * 아무도 호출하지 않는 마이크로플로우 안에 있는 것은 값이 다르다.
 * 이 배수가 리포트를 평평한 목록에서 우선순위 목록으로 바꾼다.
 */
export function scoreWithReach(baseScore: number, reach?: ReachInfo): number {
    if (!reach || !reach.reachable) return Math.round(baseScore * 0.3);
    const entryWeight = reach.hottest?.weight ?? 3;

    // 깊이 감쇠는 **약하게만** 건다.
    // 스케줄 이벤트에서 4단계 아래에 있는 flow도 실행 빈도는 진입점과 똑같다.
    // 깊이가 줄이는 것은 위험도가 아니라 "이 flow에 책임을 묻기 쉬운 정도"뿐이므로,
    // 동점 정리 수준으로만 반영하고 진입점 가중치를 뒤집지 못하게 하한을 둔다.
    const depthDecay = Math.max(0.7, 1 / (1 + reach.depth * 0.05));
    return Math.round(baseScore * (1 + entryWeight / 10) * depthDecay);
}

/** 진입 경로를 사람이 읽을 한 줄로. evidence에 넣는다. */
export function describeReach(reach?: ReachInfo): string {
    if (!reach || !reach.reachable) return "진입점에서 도달 불가 (호출하는 곳 없음)";
    const via = reach.hottest ? reach.hottest.label : "알 수 없음";
    const depth = reach.depth === 0 ? "직접 호출" : `${reach.depth}단계 아래`;
    const kinds = [...reach.entryKinds].join(", ");
    return `진입: ${via} → ${depth} (진입 유형: ${kinds})`;
}
