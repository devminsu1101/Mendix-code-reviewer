// src/repoFiles.ts
//
// Java 소스, JavaScript 액션, 테마처럼 모델(.mpr) 밖에 있는 파일을 특정 커밋에서 꺼낸다.
// Model SDK로는 읽을 수 없어 Mendix Git에서 직접 가져온다. fetch만 하고 push는 하지 않는다.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** 내용을 받지 않는 파일. 이름과 해시는 files.txt에 남으므로 추가·교체는 알 수 있다. */
const NOT_EXTRACTED = [
    "*.mpr", "*.mxunit", // 모델 원본(단일 파일 / 분할 형식). SDK로 읽고 비밀 값을 가린다
    "*.jar", "*.mpk", // 컴파일된 라이브러리와 위젯
    "*.otf", "*.ttf", "*.woff", "*.woff2", "*.eot",
    "/theme-cache/", // theme에서 자동 생성된다
];

export interface RepoSource {
    url: string;
    /** Mendix Personal Access Token. 로컬 저장소로 시험할 때는 없다. */
    token?: string;
}

export function mendixRepo(): RepoSource {
    const { MENDIX_APP_ID: appId, MENDIX_TOKEN: token } = process.env;
    if (!appId || !token) throw new Error(".env 파일에 MENDIX_TOKEN 또는 MENDIX_APP_ID가 없습니다.");
    return { url: `https://git.api.mendix.com/${appId}.git/`, token };
}

function run(args: string[], source: RepoSource, extraEnv: Record<string, string> = {}): string {
    const config: [string, string][] = [
        ["credential.helper", ""], // 로그인 창을 띄우지 않는다
        ["core.autocrlf", "false"],
        ["core.longpaths", "true"],
        ["core.symlinks", "false"],
        ["core.quotepath", "false"],
        ["core.sparseCheckout", "true"],
    ];
    // 토큰은 환경 변수로만 넘긴다. URL이나 인자에 넣으면 프로세스 목록과 오류 메시지에 남는다.
    if (source.token) {
        const basic = Buffer.from(`pat:${source.token}`).toString("base64");
        config.push([`http.${source.url}.extraHeader`, `Authorization: Basic ${basic}`]);
    }
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_COUNT: String(config.length), ...extraEnv };
    config.forEach(([k, v], i) => {
        env[`GIT_CONFIG_KEY_${i}`] = k;
        env[`GIT_CONFIG_VALUE_${i}`] = v;
    });
    const r = spawnSync("git", args, { env, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`git ${args.find((a) => !a.startsWith("-"))} 실패: ${r.stderr.trim()}`);
    return r.stdout;
}

/**
 * 커밋의 파일을 `<snapshotDir>/files`에 풀고, 전체 목록을 `files.txt`에 남긴다.
 * files.txt는 마지막에 쓴다. 이 파일이 있으면 끝까지 받은 것이다.
 */
export function extractFiles(source: RepoSource, cacheDir: string, branch: string, commitId: string, snapshotDir: string): void {
    const git = (args: string[], env?: Record<string, string>) => run([`--git-dir=${cacheDir}`, ...args], source, env);

    if (!fs.existsSync(path.join(cacheDir, "HEAD"))) run(["init", "--quiet", "--bare", cacheDir], source);
    git(["config", "remote.origin.url", source.url]);
    fs.mkdirSync(path.join(cacheDir, "info"), { recursive: true });
    fs.writeFileSync(path.join(cacheDir, "info", "sparse-checkout"), ["/*", ...NOT_EXTRACTED.map((p) => `!${p}`)].join("\n") + "\n");

    const fetch = (ref: string, ...options: string[]) => git(["fetch", "--quiet", "--no-tags", "--depth=1", ...options, "origin", ref]);
    const files = path.join(snapshotDir, "files");
    const index = path.join(snapshotDir, ".index");
    const checkout = () => {
        fs.rmSync(files, { recursive: true, force: true });
        fs.mkdirSync(files, { recursive: true });
        try {
            git(["read-tree", "--reset", "-u", commitId], { GIT_WORK_TREE: files, GIT_INDEX_FILE: index });
        } finally {
            fs.rmSync(index, { force: true });
        }
    };

    try {
        // 이력과 파일 내용은 빼고 이 커밋의 목록만 받는다. 필요한 내용은 checkout이 한꺼번에 받는다.
        fetch(commitId, "--filter=blob:none");
        checkout();
    } catch (err) {
        // 커밋 ID나 파일 내용을 따로 주지 않는 서버라면 브랜치 끝을 jar까지 통째로 받는다(느림).
        // 최신 커밋일 때만 통한다. 다른 커밋으로 대신하지 않고 원래 오류를 알린다.
        try {
            fetch(`refs/heads/${branch}`, "--no-filter", "--refetch");
        } catch {
            throw err;
        }
        if (git(["rev-parse", "FETCH_HEAD"]).trim() !== commitId) throw err;
        checkout();
    }
    fs.writeFileSync(path.join(snapshotDir, "files.txt"), git(["ls-tree", "-r", "--format=%(objectname)\t%(path)", commitId]));
}

export function hasFiles(snapshotDir: string): boolean {
    return fs.existsSync(path.join(snapshotDir, "files.txt"));
}

/** 내용을 받지 않은 파일(jar 등)의 변경. 모델 원본은 SDK 문서 비교로 보므로 뺀다. */
export function diffUnextracted(fromDir: string, toDir: string): string[] {
    const read = (dir: string) =>
        new Map(
            fs.readFileSync(path.join(dir, "files.txt"), "utf8").split("\n").filter(Boolean)
                .map((l) => l.split("\t") as [string, string])
                .map(([hash, file]): [string, string] => [file, hash])
                .filter(([file]) => !/\.(mpr|mxunit)$/.test(file) && !fs.existsSync(path.join(dir, "files", file)))
        );
    const [a, b] = [read(fromDir), read(toDir)];
    return [...new Set([...a.keys(), ...b.keys()])].sort().flatMap((f) => {
        if (a.get(f) === b.get(f)) return [];
        return [`${!a.has(f) ? "추가" : !b.has(f) ? "삭제" : "변경"}  files/${f} (내용 없음)`];
    });
}
