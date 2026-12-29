// src/analyzer/graph.ts
//
// 모델 전체를 한 번 순회하며 "관계 인덱스"를 만든다.
// 개별 마이크로플로우를 고립시켜 보는 대신, 호출 그래프 / 엔티티 사용 / 진입점 도달성을
// 먼저 확보해야 리뷰가 "이거 크네요" 수준을 벗어난다.

import { IModel, domainmodels, microflows, scheduledevents } from "mendixmodelsdk";
import { parseXPathKeys } from "./xpath.js";

export type FlowKind = "Microflow" | "Nanoflow";

export type EntryKind =
    | "ScheduledEvent"
    | "PublishedService"
    | "EntityEvent"
    | "Workflow"
    | "Page"
    | "Navigation";

/** 진입 유형별 위험 가중치. 같은 결함도 어디서 실행되느냐에 따라 값이 다르다. */
export const ENTRY_WEIGHT: Record<EntryKind, number> = {
    ScheduledEvent: 10, // 무인·반복 실행. 사람이 못 본다.
    PublishedService: 8, // 외부 호출. 호출량을 우리가 통제 못 한다.
    EntityEvent: 7, // 해당 엔티티가 커밋될 때마다 실행. 호출처가 분산돼 추적이 어렵다.
    Workflow: 5,
    Page: 3,
    Navigation: 3,
};

export interface EntryPoint {
    kind: EntryKind;
    /** 사람이 읽을 진입 설명. 예: "스케줄 이벤트 SE_Sync (매 10분)" */
    label: string;
    /** 진입 대상 flow의 qualifiedName */
    target: string;
    weight: number;
}

export interface FlowNode {
    qName: string;
    kind: FlowKind;
    module: string;
    /**
     * 지적 대상인가. 마켓플레이스/테마 모듈은 false.
     * 그래프에는 남긴다 — 호출 관계가 정확해야 우리 코드의 도달성이 맞기 때문.
     * 다만 "이걸 고치세요"라고 말하지는 않는다. 남의 코드고 고칠 수도 없다.
     */
    reviewable: boolean;
    /** 이미 로드된 문서. 분석기들이 다시 load() 하지 않도록 공유한다. */
    doc: microflows.MicroflowBase;
    actionCount: number;
    paramCount: number;
    /** 중첩 루프 최대 깊이. 0 = 루프 없음 */
    maxLoopDepth: number;
    calls: Set<string>;
    javaCalls: Set<string>;
    reads: Set<string>;
    writes: Set<string>;
    commits: Set<string>;
    /**
     * 엔티티별로 이 flow가 XPath 조회 조건에 쓴 속성들.
     * D003이 "어느 속성에 인덱스를 걸어라"를 말할 수 있게 하는 근거다.
     */
    queryKeys: Map<string, Set<string>>;
    /** 그 중 루프 **안에서** 쓰인 것. 인덱스 부재의 비용이 반복 횟수만큼 곱해지는 자리다. */
    loopQueryKeys: Map<string, Set<string>>;
    /**
     * 조회 조건이 `or`로 묶인 엔티티.
     * `or`는 복합 인덱스가 쓰이지 않아 단일 컬럼 인덱스를 따로 만들어야 한다.
     */
    orCombinedEntities: Set<string>;
}

export interface ReachInfo {
    reachable: boolean;
    entryKinds: Set<EntryKind>;
    /** 도달 가능한 진입점 중 가장 위험한 것 */
    hottest: EntryPoint | null;
    /** 진입점으로부터의 최소 호출 깊이 */
    depth: number;
}

export interface EntityUsage {
    readBy: Set<string>;
    writtenBy: Set<string>;
    committedBy: Set<string>;
}

/** 엔티티에 실제로 정의된 인덱스. D003이 "없다"를 말하기 전에 확인해야 하는 사실. */
export interface EntityIndexInfo {
    count: number;
    /** 인덱스가 커버하는 속성명. 복합 인덱스의 2번째 이후 속성도 포함된다. */
    indexedAttrs: Set<string>;
    /** 각 인덱스의 선두 속성. leftmost prefix 규칙상 단독 조회를 받쳐주는 것은 이것뿐이다. */
    leadingAttrs: Set<string>;
    persistable: boolean;
}

/** 엔티티의 어떤 속성이 어디서 몇 번 조회 조건으로 쓰였는가. */
export interface QueryKeyUsage {
    total: number;
    inLoop: number;
    flows: Set<string>;
    hotFlows: Set<string>;
    /** 이 엔티티 조회에 `or` 결합이 쓰였는가. 인덱스 권장 형태를 가른다. */
    orCombined: boolean;
}

export interface ModelGraph {
    flows: Map<string, FlowNode>;
    /** 역방향 간선: qName -> 이 flow를 호출하는 flow들 */
    callers: Map<string, Set<string>>;
    entryPoints: EntryPoint[];
    reach: Map<string, ReachInfo>;
    entityUsage: Map<string, EntityUsage>;
    /** 엔티티 qName -> 인덱스 현황 */
    entityIndexes: Map<string, EntityIndexInfo>;
    /** 엔티티 qName -> 속성명 -> 조회 조건 사용 현황 */
    entityQueryKeys: Map<string, Map<string, QueryKeyUsage>>;
    /** 마켓플레이스·테마 모듈 이름. 지적 대상에서 제외되지만 그래프에는 남는다. */
    /** 지적 대상에서 제외된 모듈 → 제외 사유. 그래프에는 남기되 지적만 하지 않는다. */
    excludedModules: Map<string, string>;
    /** 지적 대상 모듈 이름 */
    reviewableModules: Set<string>;
    /** Studio Pro에서 Exclude되어 분석에서 뺀 문서 수 */
    excludedDocs: { flows: number; pages: number };
}

/** 모듈이 리뷰 대상인지 판정. 마켓플레이스/테마 모듈은 우리가 고칠 수 있는 코드가 아니다. */
export function isReviewableModule(graph: ModelGraph, moduleName: string): boolean {
    return !graph.excludedModules.has(moduleName) && !SYSTEM_MODULES.has(moduleName);
}

const SYSTEM_MODULES = new Set(["System", "Administration"]);

function moduleOf(qName: string): string {
    return qName.split(".")[0];
}

function isUserModule(qName: string | null | undefined): boolean {
    if (!qName) return false;
    return !SYSTEM_MODULES.has(moduleOf(qName));
}

/**
 * 마이크로플로우 본문을 재귀 순회한다.
 *
 * 주의: 이 SDK 버전(4.110)에 `microflows.LoopAction`은 존재하지 않는다.
 * 루프는 ActionActivity가 감싼 액션이 아니라 `LoopedActivity`라는 독립 MicroflowObject다.
 * 루프 본문은 `LoopedActivity.objectCollection`에 들어 있다.
 */
export function walkObjects(
    coll: microflows.MicroflowObjectCollection,
    depth: number,
    visit: (
        obj: microflows.MicroflowObject,
        loopDepth: number,
        loopStack: readonly microflows.LoopedActivity[]
    ) => void,
    loopStack: readonly microflows.LoopedActivity[] = []
): void {
    for (const obj of coll.objects) {
        visit(obj, depth, loopStack);
        if (obj instanceof microflows.LoopedActivity) {
            walkObjects(obj.objectCollection, depth + 1, visit, [...loopStack, obj]);
        }
    }
}

function addKey(target: Map<string, Set<string>>, entity: string, attr: string): void {
    let set = target.get(entity);
    if (!set) {
        set = new Set();
        target.set(entity, set);
    }
    set.add(attr);
}

/** 액션 하나에서 그래프 간선(호출·엔티티 사용)을 뽑아 노드에 기록한다. */
function recordAction(
    node: FlowNode,
    action: microflows.MicroflowAction,
    loopDepth: number
): void {
    if (action instanceof microflows.MicroflowCallAction) {
        const target = action.microflowCall?.microflowQualifiedName;
        if (target) node.calls.add(target);
        return;
    }

    if (action instanceof microflows.NanoflowCallAction) {
        const target = action.nanoflowCall?.nanoflowQualifiedName;
        if (target) node.calls.add(target);
        return;
    }

    if (action instanceof microflows.JavaActionCallAction) {
        const target = action.javaActionQualifiedName;
        if (target) node.javaCalls.add(target);
        return;
    }

    if (action instanceof microflows.RetrieveAction) {
        const source = action.retrieveSource;
        if (source instanceof microflows.DatabaseRetrieveSource) {
            const entity = source.entityQualifiedName;
            if (entity) {
                node.reads.add(entity);
                // XPath 조회 키 수집. 인덱스가 필요한 속성이 적힌 유일한 자리다.
                const keys = parseXPathKeys(source.xPathConstraint);
                if (keys.topLevelOperator === "or") node.orCombinedEntities.add(entity);
                for (const attr of keys.directAttrs) {
                    addKey(node.queryKeys, entity, attr);
                    if (loopDepth > 0) addKey(node.loopQueryKeys, entity, attr);
                }
            }
        }
        // AssociationRetrieveSource는 DB 조회가 아니라 메모리상 탐색이므로
        // 성능 관점의 read로 세지 않는다.
        return;
    }

    if (action instanceof microflows.CreateObjectAction) {
        const entity = action.entityQualifiedName;
        if (entity) node.writes.add(entity);
        if (action.commit !== microflows.CommitEnum.No && entity) node.commits.add(entity);
        return;
    }

    if (action instanceof microflows.ChangeObjectAction) {
        // ChangeObjectAction은 변경 대상 엔티티를 변수명으로만 들고 있어
        // 정확한 엔티티 해석이 어렵다. 커밋 여부만 기록한다.
        if (action.commit !== microflows.CommitEnum.No) node.commits.add("(변수)");
        return;
    }

    if (action instanceof microflows.CommitAction) {
        node.commits.add("(변수)");
        return;
    }

    if (action instanceof microflows.DeleteAction) {
        node.writes.add("(변수)");
    }
}

/** 로드된 flow 문서 하나를 FlowNode로 변환한다. */
export function buildNode(
    doc: microflows.MicroflowBase,
    kind: FlowKind,
    /** 멤버십만 보므로 Set/Map 어느 쪽이든 받는다 (blame은 빈 Set을 넘긴다). */
    excludedModules: { has(moduleName: string): boolean }
): FlowNode {
    const qName = doc.qualifiedName ?? "(unnamed)";
    const node: FlowNode = {
        qName,
        kind,
        module: moduleOf(qName),
        reviewable: !excludedModules.has(moduleOf(qName)),
        doc,
        actionCount: 0,
        paramCount: 0,
        maxLoopDepth: 0,
        calls: new Set(),
        javaCalls: new Set(),
        reads: new Set(),
        writes: new Set(),
        commits: new Set(),
        queryKeys: new Map(),
        loopQueryKeys: new Map(),
        orCombinedEntities: new Set(),
    };

    walkObjects(doc.objectCollection, 0, (obj, loopDepth) => {
        if (loopDepth > node.maxLoopDepth) node.maxLoopDepth = loopDepth;

        if (obj instanceof microflows.MicroflowParameterObject) {
            node.paramCount++;
            return;
        }

        if (obj instanceof microflows.ActionActivity) {
            node.actionCount++;
            const action = obj.action;
            if (action) recordAction(node, action, loopDepth);
        }
    });

    // 동시성 에러 처리용 마이크로플로우도 호출 간선이다.
    // 빠뜨리면 이 용도로만 쓰이는 flow가 고아로 오판된다.
    if (doc instanceof microflows.Microflow) {
        const onError = doc.concurrencyErrorMicroflowQualifiedName;
        if (onError) node.calls.add(onError);
    }

    return node;
}

/**
 * 문서를 통째로 traverse하며 참조된 마이크로플로우/나노플로우 이름을 긁는다.
 * 페이지 위젯 트리처럼 구조가 깊고 버전마다 바뀌는 곳은 타입별 분기보다 이쪽이 안전하다.
 */
function collectFlowRefs(root: { traverse(visit: (s: any) => void): void }): Set<string> {
    const found = new Set<string>();
    root.traverse((structure: any) => {
        for (const prop of ["microflowQualifiedName", "nanoflowQualifiedName"]) {
            try {
                const value = structure?.[prop];
                if (typeof value === "string" && value.length > 0) found.add(value);
            } catch {
                // 부분 로드된 구조에서 게터가 실패할 수 있다. 무시.
            }
        }
    });
    return found;
}

/**
 * 엔티티 자신이 정한 persistable, 또는 상속이면 부모 qName.
 *
 * 부모 엔티티 객체를 바로 따라가지 않는 이유: 도메인 모델은 모듈 순서로 로드되므로
 * 부모 모듈이 아직 load() 전일 수 있다. 이름만 모아 두고 전부 읽은 뒤 해석한다.
 */
function readOwnPersistable(entity: domainmodels.Entity): boolean | string {
    const gen = entity.generalization;
    if (gen instanceof domainmodels.NoGeneralization) return gen.persistable;
    if (gen instanceof domainmodels.Generalization) return gen.generalizationQualifiedName || true;
    return true;
}

/**
 * 상속 체인을 따라 실제 persistable을 정한다. 상속 엔티티는 부모 설정을 따른다.
 * 맵에 없는 부모(System.FileDocument 등 — 시스템 모듈은 수집하지 않음)와 순환은 true.
 * 실제로 System.* 상속은 영속이고, 순환은 판정 불가이므로 기존 동작(true)을 유지한다.
 */
export function resolvePersistable(raw: Map<string, boolean | string>): Map<string, boolean> {
    const result = new Map<string, boolean>();
    for (const qName of raw.keys()) {
        const seen = new Set<string>();
        let cur: boolean | string | undefined = raw.get(qName);
        while (typeof cur === "string") {
            if (seen.has(cur) || !raw.has(cur)) {
                cur = true;
                break;
            }
            seen.add(cur);
            cur = raw.get(cur);
        }
        result.set(qName, cur ?? true);
    }
    return result;
}

function readEntityIndexes(entity: domainmodels.Entity): EntityIndexInfo {
    const indexedAttrs = new Set<string>();
    const leadingAttrs = new Set<string>();

    for (const index of entity.indexes) {
        let first = true;
        for (const indexed of index.attributes) {
            const name = indexed.attribute?.name;
            if (!name) continue;
            indexedAttrs.add(name);
            // leftmost prefix: 복합 인덱스에서 단독 조회를 받쳐주는 것은 선두 속성뿐이다.
            if (first) leadingAttrs.add(name);
            first = false;
        }
    }

    return {
        count: entity.indexes.length,
        indexedAttrs,
        leadingAttrs,
        // 상속 체인은 도메인 모델을 전부 읽은 뒤 resolvePersistable로 확정한다.
        persistable: true,
    };
}

export interface ScheduleShape {
    kind: "Minute" | "Hour" | "Day" | "Week" | "Month" | "Year" | "Legacy" | "Unknown";
    multiplier?: number;
    hour?: number;
    minute?: number;
    days?: string[];
    /** Legacy 전용: 9.12 이전 interval + intervalType */
    legacy?: string;
}

/** 스케줄 표시 문자열. SDK 객체 없이 테스트할 수 있도록 모양만 받는다. */
export function formatSchedule(s: ScheduleShape): string {
    const hhmm = () => `${String(s.hour ?? 0).padStart(2, "0")}:${String(s.minute ?? 0).padStart(2, "0")}`;
    switch (s.kind) {
        case "Minute":
            return `${s.multiplier}분마다`;
        case "Hour":
            return `${s.multiplier}시간마다` + (s.minute ? ` (매시 ${s.minute}분)` : "");
        case "Day":
            return `매일 ${hhmm()}`;
        case "Week":
            return `매주 ${(s.days ?? []).join("·") || "요일 미지정"} ${hhmm()}`;
        case "Month":
            return "매월";
        case "Year":
            return "매년";
        case "Legacy":
            return s.legacy || "주기 확인 불가";
        default:
            return "주기 확인 불가";
    }
}

/**
 * Mendix 9.12부터 주기는 `schedule` 객체에 있다. 예전 `interval`/`intervalType`은
 * 그대로 남아 0을 돌려주기 때문에, 그것만 읽으면 모든 스케줄이 "0 Minute"으로 나온다.
 */
function describeSchedule(se: scheduledevents.ScheduledEvent): string {
    let shape: ScheduleShape = { kind: "Unknown" };
    try {
        let s: scheduledevents.Schedule | null = null;
        try {
            s = se.schedule;
        } catch {
            /* 9.12 이전 메타모델에는 없는 속성 */
        }
        if (s instanceof scheduledevents.MinuteSchedule) shape = { kind: "Minute", multiplier: s.multiplier };
        else if (s instanceof scheduledevents.HourSchedule)
            shape = { kind: "Hour", multiplier: s.multiplier, minute: s.minuteOffset };
        else if (s instanceof scheduledevents.DaySchedule)
            shape = { kind: "Day", hour: s.hourOfDay, minute: s.minuteOfHour };
        else if (s instanceof scheduledevents.WeekSchedule) {
            const names: Array<[boolean, string]> = [
                [s.monday, "월"], [s.tuesday, "화"], [s.wednesday, "수"], [s.thursday, "목"],
                [s.friday, "금"], [s.saturday, "토"], [s.sunday, "일"],
            ];
            shape = { kind: "Week", hour: s.hourOfDay, minute: s.minuteOfHour, days: names.filter(([on]) => on).map(([, n]) => n) };
        } else if (s instanceof scheduledevents.MonthSchedule) shape = { kind: "Month" };
        else if (s instanceof scheduledevents.YearSchedule) shape = { kind: "Year" };
        else if (!s) shape = { kind: "Legacy", legacy: `${se.interval} ${se.intervalType?.name ?? ""}`.trim() };
    } catch {
        /* 판정 실패는 "확인 불가"로 드러낸다 */
    }
    return formatSchedule(shape);
}

async function collectEntryPoints(
    model: IModel,
    entityIndexes: Map<string, EntityIndexInfo>
): Promise<EntryPoint[]> {
    const entries: EntryPoint[] = [];

    // 1. 스케줄 이벤트 — 가장 위험한 진입점. 무인으로 반복 실행된다.
    for (const seProxy of model.allScheduledEvents()) {
        try {
            const se = await seProxy.load();
            const target = se.microflowQualifiedName;
            if (!target || !isUserModule(target)) continue;
            if (seProxy.excluded) continue;
            const cadence = describeSchedule(se);
            entries.push({
                kind: "ScheduledEvent",
                label: `스케줄 ${se.name} (${cadence}${se.enabled ? "" : ", 비활성"})`,
                target,
                weight: se.enabled ? ENTRY_WEIGHT.ScheduledEvent : 1,
            });
        } catch {
            /* 개별 문서 실패는 건너뛴다 */
        }
    }

    // 2. 엔티티 이벤트 핸들러 — 해당 엔티티가 커밋/삭제될 때마다 실행된다.
    //    호출처가 코드 어디에도 안 보이기 때문에, 빠뜨리면 멀쩡한 flow가 "고아"로 오판된다.
    const ownPersistable = new Map<string, boolean | string>();
    for (const dmProxy of model.allDomainModels()) {
        try {
            const dm = await dmProxy.load();
            const moduleName = dm.containerAsModule.name;
            if (SYSTEM_MODULES.has(moduleName)) continue;
            for (const entity of dm.entities) {
                // 인덱스 현황도 여기서 같이 읽는다. 도메인 모델을 두 번 열지 않기 위해서다
                // (flow 로딩이 2분 30초인 마당에 도메인 모델 재순회를 추가할 이유가 없다).
                entityIndexes.set(`${moduleName}.${entity.name}`, readEntityIndexes(entity));
                ownPersistable.set(`${moduleName}.${entity.name}`, readOwnPersistable(entity));

                for (const handler of entity.eventHandlers) {
                    const target = handler.microflowQualifiedName;
                    if (!target || !isUserModule(target)) continue;
                    entries.push({
                        kind: "EntityEvent",
                        label: `엔티티 이벤트 ${moduleName}.${entity.name} (${handler.moment?.name ?? ""} ${handler.event?.name ?? ""})`.replace(
                            /\s+/g,
                            " "
                        ),
                        target,
                        weight: ENTRY_WEIGHT.EntityEvent,
                    });
                }
            }
        } catch {
            /* 무시 */
        }
    }
    for (const [qName, persistable] of resolvePersistable(ownPersistable)) {
        const info = entityIndexes.get(qName);
        if (info) info.persistable = persistable;
    }

    // 3. 문서 유형별 일괄 수집.
    //    페이지만 훑으면 스니펫·레이아웃·네이티브 페이지·메뉴에서만 호출되는 flow가
    //    전부 고아로 잡힌다. 실제로 그렇게 나왔다.
    const documentSources: Array<{ proxies: any[]; kind: EntryKind; label: string }> = [
        {
            proxies: [...model.allPublishedRestServices(), ...model.allPublishedODataServices()],
            kind: "PublishedService",
            label: "공개 서비스",
        },
        { proxies: model.allWorkflows(), kind: "Workflow", label: "워크플로우" },
        { proxies: model.allNavigationDocuments(), kind: "Navigation", label: "네비게이션" },
        { proxies: model.allMenuDocuments(), kind: "Navigation", label: "메뉴" },
        { proxies: model.allSnippets(), kind: "Page", label: "스니펫" },
        { proxies: model.allLayouts(), kind: "Page", label: "레이아웃" },
        { proxies: model.allNativePages(), kind: "Page", label: "네이티브 페이지" },
        { proxies: model.allBuildingBlocks(), kind: "Page", label: "빌딩블록" },
    ];

    for (const { proxies, kind, label } of documentSources) {
        for (const proxy of proxies) {
            // Exclude된 문서는 앱에 포함되지 않는다. 진입점으로 치면 죽은 flow를 살려 두게 된다.
            if (proxy.excluded) continue;
            try {
                const doc = await proxy.load();
                for (const target of collectFlowRefs(doc as any)) {
                    if (!isUserModule(target)) continue;
                    entries.push({
                        kind,
                        label: `${label} ${doc.qualifiedName ?? doc.name ?? ""}`.trim(),
                        target,
                        weight: ENTRY_WEIGHT[kind],
                    });
                }
            } catch {
                /* 개별 문서 실패는 건너뛴다 */
            }
        }
    }

    return entries;
}

/** 진입점에서 호출 그래프를 따라 BFS하여 도달성과 위험 가중치를 전파한다. */
function computeReach(
    flows: Map<string, FlowNode>,
    entryPoints: EntryPoint[]
): Map<string, ReachInfo> {
    const reach = new Map<string, ReachInfo>();
    for (const qName of flows.keys()) {
        reach.set(qName, {
            reachable: false,
            entryKinds: new Set(),
            hottest: null,
            depth: Infinity,
        });
    }

    for (const entry of entryPoints) {
        // 진입점마다 별도 BFS. 같은 flow가 여러 진입점에서 도달되면
        // 가장 위험한 진입점과 가장 짧은 깊이를 남긴다.
        const queue: Array<[string, number]> = [[entry.target, 0]];
        const seen = new Set<string>([entry.target]);

        while (queue.length > 0) {
            const [qName, depth] = queue.shift()!;
            const info = reach.get(qName);
            if (!info) continue; // 모델에 없는 flow(시스템 모듈 등)

            info.reachable = true;
            info.entryKinds.add(entry.kind);
            if (depth < info.depth) info.depth = depth;
            if (!info.hottest || entry.weight > info.hottest.weight) {
                info.hottest = entry;
            }

            const node = flows.get(qName);
            if (!node) continue;
            for (const callee of node.calls) {
                if (seen.has(callee)) continue;
                seen.add(callee);
                queue.push([callee, depth + 1]);
            }
        }
    }

    return reach;
}

export interface OrphanGroup {
    /** 지우는 출발점. 아무도 호출하지 않는 고아 flow */
    root: string;
    /** root 포함, root를 지우면 함께 고아로 남는 flow들 */
    members: string[];
    actionCount: number;
}

/**
 * 고아 flow를 "지우는 단위"로 묶는다.
 *
 * 뿌리 = 도달 불가 + 호출자 없음 (L006과 같은 조건). 뿌리에서 callee를 따라가며 도달 불가인
 * flow를 모은다. 고아끼리 서로 부르는 순환에는 뿌리가 없으므로, 어느 묶음에도 안 든 고아는
 * 스스로 뿌리가 된다 — 안 그러면 보고서에서 조용히 사라진다.
 */
export function groupOrphans(
    graph: Pick<ModelGraph, "flows" | "reach" | "callers">
): OrphanGroup[] {
    const isOrphan = (q: string) => {
        const node = graph.flows.get(q);
        return !!node && node.reviewable && !graph.reach.get(q)?.reachable;
    };
    const orphans = [...graph.flows.keys()].filter(isOrphan).sort();
    const roots = orphans.filter((q) => (graph.callers.get(q)?.size ?? 0) === 0);

    const covered = new Set<string>();
    const groups: OrphanGroup[] = [];
    const collect = (root: string) => {
        const members: string[] = [];
        const stack = [root];
        const seen = new Set<string>([root]);
        while (stack.length > 0) {
            const q = stack.pop()!;
            members.push(q);
            covered.add(q);
            for (const callee of graph.flows.get(q)?.calls ?? []) {
                if (!seen.has(callee) && isOrphan(callee)) {
                    seen.add(callee);
                    stack.push(callee);
                }
            }
        }
        groups.push({
            root,
            members,
            actionCount: members.reduce((n, q) => n + (graph.flows.get(q)?.actionCount ?? 0), 0),
        });
    };
    for (const root of roots) collect(root);
    for (const q of orphans) if (!covered.has(q)) collect(q);

    return groups.sort((a, b) => b.actionCount - a.actionCount || a.root.localeCompare(b.root));
}

/** 도달 가능한 flow만 센다. 고아는 삭제 후보로 따로 보고하며, 엔티티의 노출 반경에 넣지 않는다. */
function computeEntityUsage(
    flows: Map<string, FlowNode>,
    reach: Map<string, ReachInfo>
): Map<string, EntityUsage> {
    const usage = new Map<string, EntityUsage>();
    const ensure = (entity: string): EntityUsage => {
        let u = usage.get(entity);
        if (!u) {
            u = { readBy: new Set(), writtenBy: new Set(), committedBy: new Set() };
            usage.set(entity, u);
        }
        return u;
    };

    for (const node of flows.values()) {
        if (!reach.get(node.qName)?.reachable) continue;
        for (const e of node.reads) ensure(e).readBy.add(node.qName);
        for (const e of node.writes) ensure(e).writtenBy.add(node.qName);
        for (const e of node.commits) ensure(e).committedBy.add(node.qName);
    }
    usage.delete("(변수)");
    return usage;
}

/**
 * flow별 조회 키를 엔티티 단위로 합친다.
 *
 * `inLoop`과 `hotFlows`를 따로 세는 이유: 인덱스 부재의 비용은 "몇 군데서 쓰이냐"가 아니라
 * "얼마나 자주 실행되며 반복되냐"에 비례하기 때문이다. 페이지에서 한 번 도는 조회와
 * 공개 서비스 루프 안에서 도는 조회는 같은 속성이어도 값이 다르다.
 */
function computeEntityQueryKeys(
    flows: Map<string, FlowNode>,
    reach: Map<string, ReachInfo>
): Map<string, Map<string, QueryKeyUsage>> {
    const result = new Map<string, Map<string, QueryKeyUsage>>();

    const ensure = (entity: string, attr: string): QueryKeyUsage => {
        let byAttr = result.get(entity);
        if (!byAttr) {
            byAttr = new Map();
            result.set(entity, byAttr);
        }
        let usage = byAttr.get(attr);
        if (!usage) {
            usage = {
                total: 0,
                inLoop: 0,
                flows: new Set(),
                hotFlows: new Set(),
                orCombined: false,
            };
            byAttr.set(attr, usage);
        }
        return usage;
    };

    for (const node of flows.values()) {
        if (!node.reviewable) continue;
        // 고아에서만 쓰는 조회 키에 인덱스를 권하면, 지울 코드를 위해 인덱스를 만들게 된다.
        if (!reach.get(node.qName)?.reachable) continue;
        // 진입 **유형**이 아니라 **가중치**로 판정한다.
        // 비활성 스케줄은 kind가 "ScheduledEvent"인 채로 weight만 1로 낮춰 두었기 때문에,
        // kind로 보면 꺼져 있는 스케줄이 무인 경로로 계산되어
        // 같은 리포트의 "(비활성)" 표기와 모순된다.
        const hottest = reach.get(node.qName)?.hottest;
        const isHot = (hottest?.weight ?? 0) >= ENTRY_WEIGHT.PublishedService;

        for (const [entity, attrs] of node.queryKeys) {
            const loopAttrs = node.loopQueryKeys.get(entity);
            for (const attr of attrs) {
                const usage = ensure(entity, attr);
                usage.total++;
                usage.flows.add(node.qName);
                if (isHot) usage.hotFlows.add(node.qName);
                if (loopAttrs?.has(attr)) usage.inLoop++;
                if (node.orCombinedEntities.has(entity)) usage.orCombined = true;
            }
        }
    }

    return result;
}

export async function buildGraph(model: IModel): Promise<ModelGraph> {
    console.log("🧭 [Graph] 모델 관계 인덱스 구축 시작...");

    // 마켓플레이스·테마 모듈 식별. 우리가 고칠 수 있는 코드가 아니므로 지적하지 않는다.
    // 사유를 함께 들고 간다. 목록만 출력하면 "우리 모듈인데 왜 빠졌지"를 판단할 수 없고,
    // 실제로 DesignAsset이 테마 모듈로 걸려 빠진 것을 한참 뒤에야 발견했다.
    const excludedModules = new Map<string, string>();
    const reviewableModules = new Set<string>();
    for (const mod of model.allModules()) {
        try {
            // IModule은 load() 없이 속성을 직접 노출한다.
            // isThemeModule은 메타모델 9.3.0에서 도입되어 구버전에선 undefined일 수 있다.
            if (SYSTEM_MODULES.has(mod.name)) continue;
            const reasons: string[] = [];
            if (mod.fromAppStore) reasons.push("마켓플레이스");
            if (mod.isThemeModule) reasons.push("테마 모듈");
            if (reasons.length > 0) excludedModules.set(mod.name, reasons.join("+"));
            else reviewableModules.add(mod.name);
        } catch {
            /* 판정 실패 시 리뷰 대상으로 둔다 — 조용히 빠뜨리는 것보다 낫다 */
        }
    }
    console.log(
        `   > 모듈 ${reviewableModules.size}개 리뷰 대상 / ${excludedModules.size}개 제외 (마켓플레이스·테마)`
    );

    // Exclude된 문서는 앱에 포함되지 않는다 — 고아도 아니고 분석 대상도 아니다.
    // 리팩토링 후 Exclude해 둔 *_Legacy flow가 고아·L002로 계속 잡히던 원인.
    const allFlowProxies: Array<{ proxy: any; kind: FlowKind }> = [
        ...model.allMicroflows().map((p) => ({ proxy: p, kind: "Microflow" as FlowKind })),
        ...model.allNanoflows().map((p) => ({ proxy: p, kind: "Nanoflow" as FlowKind })),
    ].filter(({ proxy }) => isUserModule(proxy.qualifiedName));
    const flowProxies = allFlowProxies.filter(({ proxy }) => !proxy.excluded);
    const excludedFlowCount = allFlowProxies.length - flowProxies.length;

    const flows = new Map<string, FlowNode>();
    const failures: string[] = [];
    const BATCH_SIZE = 10;

    for (let i = 0; i < flowProxies.length; i += BATCH_SIZE) {
        const batch = flowProxies.slice(i, i + BATCH_SIZE);
        const nodes = await Promise.all(
            batch.map(async ({ proxy, kind }) => {
                try {
                    const doc = await proxy.load();
                    return buildNode(doc, kind, excludedModules);
                } catch (err) {
                    // 조용히 삼키지 않는다. 삼키면 "이슈 0건"이 성공처럼 보인다.
                    failures.push(`${proxy.qualifiedName}: ${(err as Error).message}`);
                    return null;
                }
            })
        );
        for (const node of nodes) {
            if (node) flows.set(node.qName, node);
        }
        console.log(
            `   > flow 로딩 ${Math.min(i + BATCH_SIZE, flowProxies.length)} / ${flowProxies.length}`
        );
    }

    if (failures.length > 0) {
        console.warn(`⚠️ [Graph] flow ${failures.length}건 로드 실패:`);
        for (const f of failures.slice(0, 5)) console.warn(`     - ${f}`);
        if (failures.length > 5) console.warn(`     ... 외 ${failures.length - 5}건`);
    }

    // 역방향 간선
    const callers = new Map<string, Set<string>>();
    for (const node of flows.values()) {
        for (const callee of node.calls) {
            if (!callers.has(callee)) callers.set(callee, new Set());
            callers.get(callee)!.add(node.qName);
        }
    }

    // 페이지에서의 호출도 진입점으로 잡는다 (가장 수가 많아 별도 처리)
    const entityIndexes = new Map<string, EntityIndexInfo>();
    const entryPoints = await collectEntryPoints(model, entityIndexes);
    const allPageProxies = model.allPages().filter((p) => isUserModule(p.qualifiedName));
    const pageProxies = allPageProxies.filter((p) => !p.excluded);
    const excludedPageCount = allPageProxies.length - pageProxies.length;
    for (let i = 0; i < pageProxies.length; i += BATCH_SIZE) {
        const batch = pageProxies.slice(i, i + BATCH_SIZE);
        await Promise.all(
            batch.map(async (proxy) => {
                try {
                    const page = await proxy.load();
                    for (const target of collectFlowRefs(page as any)) {
                        if (!isUserModule(target)) continue;
                        entryPoints.push({
                            kind: "Page",
                            label: `페이지 ${page.qualifiedName}`,
                            target,
                            weight: ENTRY_WEIGHT.Page,
                        });
                    }
                } catch {
                    /* 페이지 로드 실패는 page.ts에서 별도 보고 */
                }
            })
        );
    }

    const reach = computeReach(flows, entryPoints);
    const entityUsage = computeEntityUsage(flows, reach);
    const entityQueryKeys = computeEntityQueryKeys(flows, reach);

    const indexedEntities = [...entityIndexes.values()].filter((i) => i.count > 0).length;
    const queriedEntities = entityQueryKeys.size;
    console.log(
        `   > 조회 키 수집: 엔티티 ${queriedEntities}개 / 인덱스 보유 엔티티 ${indexedEntities}개`
    );
    if (queriedEntities > 0 && indexedEntities === 0) {
        // 조용히 넘기지 않는다. 모델 전체에 인덱스가 없다는 건 그 자체로 보고할 사실이다.
        console.warn(`⚠️ [Graph] 이 모델에는 인덱스 정의가 하나도 없습니다.`);
    }

    const reviewableFlows = [...flows.values()].filter((f) => f.reviewable);
    const reachableCount = reviewableFlows.filter((f) => reach.get(f.qName)?.reachable).length;
    console.log(
        `✅ [Graph] flow ${flows.size}개 (리뷰 대상 ${reviewableFlows.length}개) / ` +
            `진입점 ${entryPoints.length}개 / ` +
            `도달 가능 ${reachableCount}개 (고아 ${reviewableFlows.length - reachableCount}개)`
    );

    return {
        flows,
        callers,
        entryPoints,
        reach,
        entityUsage,
        entityIndexes,
        entityQueryKeys,
        excludedModules,
        reviewableModules,
        excludedDocs: { flows: excludedFlowCount, pages: excludedPageCount },
    };
}
