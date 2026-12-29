// src/ask.ts
//
// 질의응답용 조회 명령. Claude Code가 질문에 답하기 전에 실행한다.
//   npm run snapshot -- <브랜치> [커밋] [--force]
//   npm run commits  -- <브랜치> [개수]
//   npm run changes  -- <커밋A> <커밋B> [모듈.문서명 | files/경로]
//
// 모델은 SDK로, Java 등 모델 밖의 파일은 Git으로 같은 커밋에서 읽는다.
// Mendix 쪽은 읽기만 한다. 모델을 커밋하는 코드는 여기에 넣지 않는다.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JavaScriptSerializer } from "mendixmodelsdk";
import { getModelAtCommit } from "./client.js";
import { CommitMeta, fetchCommits } from "./analyzer/blame.js";
import { diffUnextracted, extractFiles, hasFiles, mendixRepo } from "./repoFiles.js";

const SNAPSHOTS = fileURLToPath(new URL("../snapshots", import.meta.url));
const BATCH_SIZE = 10;

export interface DocJob {
    kind: string;
    name: string;
    text: () => Promise<string>;
}

export interface SnapshotMeta {
    branch: string;
    commit: CommitMeta;
    saved: number;
    failed: string[];
}

/**
 * SDK 출력에서 내용과 무관한 줄을 뺀다.
 * 머리말에는 생성 날짜와 임시 working copy 이름이 있어, 남기면 모든 문서가 "변경됨"이 된다.
 * 좌표·크기는 화면 배치일 뿐 로직이 아니다. 이미지·폰트 원본은 해시로 줄여 교체 여부만 남긴다.
 */
export function cleanText(js: string): string {
    return js
        .replace(/\r\n/g, "\n")
        .replace(/^(\(function \(unit, model\) \{\n)\s*\/\*[\s\S]*?\*\/\n+/, "$1")
        .split("\n")
        .filter((l) => !/^\s*\w+\.\w+ = \{"(x|width)":-?[\d.]+,"(y|height)":-?[\d.]+\};/.test(l))
        .join("\n")
        .replace(/^(\s*[^\s.]+\.(?:imageData|fontData) = )(".*");/gm, (_, head, data) =>
            `${head}"sha1:${createHash("sha1").update(data).digest("hex")}";`);
}

const MASK = '"***"';
const SECRET_NAME = /pass|pwd|secret|token|key|credential/i;

/**
 * 비밀번호와 상수 값을 가린다. 저장본은 AI가 읽고 대화 기록에도 남는다.
 * 상수는 비어 있거나 참/거짓, 숫자, 단순 URL일 때만 남긴다. 나머지는 키일 수 있다.
 * 마이크로플로우 식 안에 직접 적힌 비밀 값까지는 찾지 못한다.
 */
export function maskSecrets(text: string, kind: string): string {
    // 비밀번호가 별도 요소로 분리된 경우: x.password = stringValue1;  stringValue1.value = "..."
    const holders = new Set([...text.matchAll(/^\s*\w+\.\w*password = (\w+);/gim)].map((m) => m[1]));
    return text.replace(/^(\s*([^\s.]+)\.(\w+) = )("(?:[^"\\]|\\.)*")(?=;)/gm, (line, head, owner, prop, literal) => {
        const value: string = JSON.parse(literal);
        if (value === "") return line;
        // @상수, $변수 참조는 값이 아니므로 남긴다.
        if (/password$/i.test(prop)) return /^[@$][\w./]+$/.test(value) ? line : head + MASK;
        if (prop === "value" && holders.has(owner)) return head + MASK;
        if (kind === "constant" && prop === "defaultValue") {
            const plain = /^(true|false|-?\d+(\.\d+)?|https?:\/\/[^\s?#@]+)$/i.test(value);
            return plain && !SECRET_NAME.test(owner) ? line : head + MASK;
        }
        // 실행 설정에는 환경별 상수 값과 사용자 설정이 들어 있다.
        if (kind === "projectsettings" && /^(value|extraJvmParameters)$/.test(prop)) {
            return /^(true|false|https?:\/\/[^\s?#@]+)$/i.test(value) ? line : head + MASK;
        }
        return line;
    });
}

export function readMeta(base: string, commitId: string): SnapshotMeta | undefined {
    const file = path.join(base, commitId, "meta.json");
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : undefined;
}

/** 임시 폴더에 다 쓴 뒤 이름을 바꾼다. 도중에 끊기면 정상 저장본으로 보이지 않는다. */
export async function saveSnapshot(
    base: string,
    branch: string,
    commit: CommitMeta,
    jobs: DocJob[]
): Promise<SnapshotMeta> {
    const tmp = path.join(base, `.tmp-${commit.id}-${process.pid}`);
    const failed: string[] = [];
    try {
        for (const kind of new Set(jobs.map((j) => j.kind))) {
            fs.mkdirSync(path.join(tmp, kind), { recursive: true });
        }
        for (let i = 0; i < jobs.length; i += BATCH_SIZE) {
            await Promise.all(
                jobs.slice(i, i + BATCH_SIZE).map(async (job) => {
                    try {
                        fs.writeFileSync(path.join(tmp, job.kind, `${job.name}.txt`), await job.text());
                    } catch (err) {
                        failed.push(`${job.kind}/${job.name}: ${(err as Error).message}`);
                    }
                })
            );
        }
        const saved = jobs.length - failed.length;
        if (saved === 0) {
            throw new Error(`문서를 하나도 읽지 못했습니다. ${failed[0] ?? "모델에 문서가 없습니다."}`);
        }

        const meta: SnapshotMeta = { branch, commit, saved, failed: failed.sort() };
        fs.writeFileSync(path.join(tmp, "meta.json"), JSON.stringify(meta, null, 2));
        const dest = path.join(base, commit.id);
        fs.rmSync(dest, { recursive: true, force: true });
        fs.renameSync(tmp, dest);
        return meta;
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

/** 앞자리만 준 커밋 ID를 전체 ID로 바꾼다. */
export function resolveId(ids: string[], prefix: string): string {
    if (!/^[0-9a-f]{4,40}$/i.test(prefix)) throw new Error(`커밋 ID 형식이 아닙니다: ${prefix}`);
    const hits = ids.filter((id) => id.startsWith(prefix.toLowerCase()));
    if (hits.length !== 1) {
        throw new Error(hits.length ? `커밋 ID가 여러 개와 겹칩니다: ${prefix}` : `커밋을 찾을 수 없습니다: ${prefix}`);
    }
    return hits[0];
}

function gitDiff(base: string, args: string[]): string {
    const r = spawnSync(
        "git",
        ["-c", "core.quotepath=false", "-c", "core.autocrlf=false", "-c", "core.longpaths=true", "diff", "--no-index", "--no-ext-diff", "--no-color", "--no-renames", ...args],
        { cwd: base, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }
    );
    if (r.error) throw r.error;
    // --no-index의 종료 코드: 0 = 같음, 1 = 다름, 그 외 = 오류
    if (r.status !== 0 && r.status !== 1) throw new Error(`git diff 실패: ${r.stderr}`);
    return r.stdout;
}

export function diffSnapshots(base: string, a: string, b: string, docName?: string): string {
    const saved = fs.existsSync(base) ? fs.readdirSync(base).filter((d) => readMeta(base, d)) : [];
    const [from, to] = [a, b].map((p) => {
        try {
            return resolveId(saved, p);
        } catch (err) {
            throw new Error(`${(err as Error).message}\n저장본이 없으면 먼저: npm run snapshot -- <브랜치> ${p}`);
        }
    });

    if (!docName) {
        if (from === to) return "차이 없음";
        const label: Record<string, string> = { A: "추가", D: "삭제", M: "변경" };
        const rows = gitDiff(base, ["--name-status", from, to])
            .split("\n")
            .filter((l) => l && !/^\w+\t[^/]+\/(meta\.json|files\.txt)$/.test(l))
            .map((l) => {
                const [status, file] = l.split("\t");
                const rel = file.split("/").slice(1).join("/");
                return `${label[status] ?? status}  ${rel.startsWith("files/") ? rel : rel.replace(/\.txt$/, "")}`;
            });
        const dirs = [from, to].map((id) => path.join(base, id));
        if (dirs.every(hasFiles)) rows.push(...diffUnextracted(dirs[0], dirs[1]));
        else rows.push("", "⚠️ Java 등 모델 밖의 파일을 받지 못한 커밋이 있어 files/ 비교를 믿을 수 없습니다. snapshot을 다시 실행하세요.");
        // 읽지 못한 문서는 추가·삭제로 잘못 보일 수 있으므로 함께 알린다.
        const failed = [from, to].flatMap((id) => readMeta(base, id)!.failed.map((f) => `${id.slice(0, 8)} ${f}`));
        if (failed.length) rows.push("", "⚠️ 읽지 못해 비교를 믿을 수 없는 문서:", ...failed);
        return rows.length ? rows.join("\n") : "차이 없음";
    }

    // files/로 시작하면 모델 밖의 파일 하나, 아니면 모든 종류에서 같은 이름의 모델 문서를 찾는다.
    const targets = docName.startsWith("files/")
        ? [docName]
        : [...new Set(
              [from, to].flatMap((id) =>
                  fs.readdirSync(path.join(base, id), { withFileTypes: true })
                      .filter((d) => d.isDirectory() && d.name !== "files")
                      .map((d) => `${d.name}/${docName}.txt`)
              )
          )];
    const parts: string[] = [];
    for (const target of targets) {
        const files = [from, to].map((id) => `${id}/${target}`);
        const exists = files.map((f) => fs.existsSync(path.join(base, f)));
        if (!exists.some(Boolean)) continue;
        parts.push(gitDiff(base, files.map((f, i) => (exists[i] ? f : "/dev/null"))) || `${target}: 차이 없음`);
    }
    if (!parts.length) throw new Error(`두 저장본 모두에 없는 문서입니다: ${docName}`);
    return parts.join("\n");
}

type Model = Awaited<ReturnType<typeof getModelAtCommit>>;

/** 종류를 골라 담지 않고 전부 담는다. 빠진 종류가 조용히 생기지 않게 하기 위해서다. */
function jobsOf(model: Model): DocJob[] {
    const job = (p: any, name: string): DocJob => {
        const kind = p.structureTypeName.split("$")[1].toLowerCase();
        return {
            kind,
            name,
            text: async () => maskSecrets(cleanText(JavaScriptSerializer.serializeToJs(await p.load())), kind),
        };
    };
    return [
        ...model.allDocuments().map((p) => job(p, p.qualifiedName!)),
        ...model.allDomainModels().map((p) => job(p, p.containerAsModule.name)),
        ...model.allModuleSecurities().map((p) => job(p, p.containerAsModule.name)),
        ...model.allProjectSecurities().map((p) => job(p, "Project")),
        ...model.allProjectSettings().map((p) => job(p, "Project")),
        ...model.allNavigationDocuments().map((p) => job(p, "Project")),
    ];
}

function describe(meta: SnapshotMeta, base: string): string {
    const c = meta.commit;
    const lines = [
        `커밋: ${c.id}`,
        `브랜치: ${meta.branch} | ${c.date} | ${c.author}`,
        `메시지: ${c.message}`,
        `문서: ${meta.saved}개`,
        `경로: ${path.join(base, c.id)}`,
    ];
    if (meta.failed.length) {
        lines.push(`⚠️ 읽지 못한 문서 ${meta.failed.length}개 (다시 읽기: --force)`, ...meta.failed.map((f) => `  - ${f}`));
    }
    return lines.join("\n");
}

async function snapshot(branch: string, commitArg: string | undefined, force: boolean) {
    // 최신 커밋만 필요하면 한 페이지로 충분하다. fetchCommits는 오래된 것 → 최신 순이다.
    const commits = await fetchCommits(branch, commitArg ? undefined : 1);
    const id = commitArg ? resolveId(commits.map((c) => c.id), commitArg) : commits.at(-1)?.id;
    const commit = commits.find((c) => c.id === id);
    if (!commit) throw new Error(`브랜치 [${branch}]에 커밋이 없습니다.`);

    const dir = path.join(SNAPSHOTS, commit.id);
    let meta = force ? undefined : readMeta(SNAPSHOTS, commit.id);
    if (meta) {
        console.log("저장본 사용");
    } else {
        console.log(`새 커밋 ${commit.id.slice(0, 8)}을 읽습니다. 몇 분 걸릴 수 있습니다...`);
        const model = await getModelAtCommit(branch, commit.id);
        try {
            meta = await saveSnapshot(SNAPSHOTS, branch, commit, jobsOf(model));
        } finally {
            await model.closeConnection();
        }
    }

    // 파일만 실패했으면 다음 실행 때 파일만 다시 받는다. 오래 걸리는 모델 읽기는 반복하지 않는다.
    let fileError = "";
    if (!hasFiles(dir)) {
        try {
            extractFiles(mendixRepo(), path.join(SNAPSHOTS, ".repo.git"), branch, commit.id, dir);
        } catch (err) {
            fileError = (err as Error).message;
        }
    }
    console.log(describe(meta, SNAPSHOTS));
    if (fileError) {
        console.log(`⚠️ Java 등 모델 밖의 파일을 받지 못했습니다: ${fileError}`);
        process.exitCode = 1;
    }
}

async function main([command, ...rest]: string[]) {
    const force = rest.includes("--force");
    const args = rest.filter((a) => !a.startsWith("--"));
    const branch = args[0] || process.env.MENDIX_BRANCH || "main";

    if (command === "snapshot") return snapshot(branch, args[1], force);
    if (command === "commits") {
        const count = Number(args[1] ?? 30);
        if (!Number.isInteger(count) || count < 1) throw new Error(`개수가 올바르지 않습니다: ${args[1]}`);
        const commits = await fetchCommits(branch, Math.ceil(count / 100));
        for (const c of commits.slice(-count).reverse()) {
            console.log(`${c.id.slice(0, 8)} | ${c.date} | ${c.author} | ${c.message.replace(/\s+/g, " ")}`);
        }
        return;
    }
    if (command === "changes" && args.length >= 2) return console.log(diffSnapshots(SNAPSHOTS, args[0], args[1], args[2]));
    throw new Error("사용법: snapshot <브랜치> [커밋] [--force] | commits <브랜치> [개수] | changes <커밋A> <커밋B> [모듈.문서명 | files/경로]");
}

if (process.argv[1]?.endsWith("ask.ts")) {
    main(process.argv.slice(2)).catch((err) => {
        console.error(`❌ ${err?.message ?? err}`);
        process.exitCode = 1;
    });
}
