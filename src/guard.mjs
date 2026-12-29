// src/guard.mjs
//
// 프로젝트 폴더에서 켠 Claude Code의 모든 도구 실행 앞에서 돈다(PreToolUse hook).
// 금지할 것이 아니라 허용할 것만 정한다. 새 도구나 모르는 옵션은 저절로 막힌다.
//   읽기: snapshots/ reports/ notes/   쓰기: notes/   실행: 조회 명령과 저장본 검색
// 도구 정보는 stdin의 JSON, 프로젝트 폴더는 CLAUDE_PROJECT_DIR로 받는다.
// 종료 코드 2 = 차단. 판단하지 못해도 차단한다.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const READABLE = ["snapshots", "reports", "notes"];
/** 파일이나 명령을 직접 건드리지 않는 도구. 하위 에이전트의 도구 실행도 이 검사를 거친다. */
const HARMLESS = /^(AskUserQuestion|TodoWrite|Task(Create|Update|List|Get|Output)|ToolSearch|Agent|Task|SendMessage|EnterPlanMode|ExitPlanMode)$/;

/** 심볼릭 링크를 풀어 실제 위치를 구한다. 없는 경로면 있는 상위 폴더까지만 푼다. */
function real(p) {
    try {
        return fs.realpathSync.native(p);
    } catch {
        const parent = path.dirname(p);
        return parent === p ? p : path.join(real(parent), path.basename(p));
    }
}

function inside(file, dir) {
    const rel = path.relative(real(dir), real(file));
    return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

/**
 * 명령을 파이프 단위의 단어 목록으로 나눈다. 셸이 다르게 해석할 여지가 있으면 undefined.
 * 변수, 명령 치환, 리다이렉션, 와일드카드, 여러 명령 연결은 따옴표 밖에서 전부 거부한다.
 */
export function parseCommand(command) {
    const part = /'[^']*'|"(?:[^"$`\\]|\\[^"$`\\\n])*"|[\p{L}\p{N}_.\/:=@%+,-]+/uy;
    const stages = [[]];
    const text = command.trim();
    for (let i = 0; i < text.length; ) {
        if (text[i] === " ") {
            i++;
            continue;
        }
        if (text[i] === "|") {
            if (!stages.at(-1).length) return;
            stages.push([]);
            i++;
            continue;
        }
        const redirect = /^2>(&1|\/dev\/null)(?= |$)/.exec(text.slice(i));
        if (redirect) {
            i += redirect[0].length;
            continue;
        }
        let word = "";
        const start = i;
        for (part.lastIndex = i; ; i = part.lastIndex) {
            part.lastIndex = i;
            const m = part.exec(text);
            if (!m) break;
            word += /^['"]/.test(m[0]) ? m[0].slice(1, -1) : m[0];
        }
        if (i === start) return;
        stages.at(-1).push(word);
    }
    return stages.at(-1).length ? stages : undefined;
}

const NUMBER = /^\+?\d+$/;
/** 명령별 허용 옵션. next는 뒤 단어를 값으로 쓰는 옵션과 그 값의 형식이다. */
const TOOLS = {
    grep: { flag: /^(-[EFGPivnrHhlLcowsaqI]*([ABCm]\d+)?|--(include|exclude|exclude-dir|color)=.*)$/, next: [[/^-[EFGPivnrHhlLcowsaqI]*[ABCm]$/, NUMBER], [/^-[EFGPivnrHhlLcowsaqI]*e$/, /^/]] },
    find: { flag: /^-(o|not)$/, next: [[/^-(i?name|i?path)$/, /^/], [/^-type$/, /^[fd]$/], [/^-(max|min)depth$/, NUMBER]] },
    ls: { flag: /^-[lahR1tSr]+$/, next: [] },
    cat: { flag: /^-n$/, next: [] },
    head: { flag: /^-[nc]?\d+$/, next: [[/^-[nc]$/, NUMBER]] },
    tail: { flag: /^-[nc]?\+?\d+$/, next: [[/^-[nc]$/, NUMBER]] },
    wc: { flag: /^-[lwcm]+$/, next: [] },
    sort: { flag: /^-[nru]+$/, next: [] },
    uniq: { flag: /^-[cd]$/, next: [] },
};

function commandAllowed(command, readable) {
    const stages = parseCommand(command);
    if (!stages) return false;
    return stages.every(([name, ...args], index) => {
        if (name === "npm") {
            if (index > 0 || args.shift() !== "run") return false;
            if (/^(-s|--silent)$/.test(args[0])) args.shift();
            if (!/^(snapshot|commits|changes|review)$/.test(args.shift())) return false;
            if (!args.length) return true;
            return args.shift() === "--" && args.every((a) => /^(--force|--blame|[\p{L}\p{N}_][\p{L}\p{N} ._/=@-]*)$/u.test(a) && !a.includes(".."));
        }
        if (!Object.hasOwn(TOOLS, name)) return false;
        const { flag, next } = TOOLS[name];
        const operands = [];
        let recursive = false;
        let pattern = false;
        for (let i = 0; i < args.length; i++) {
            const arg = args[i];
            if (!arg.startsWith("-")) {
                operands.push(arg);
                continue;
            }
            if (name === "grep" && /^-[^-]*r/.test(arg)) recursive = true;
            const value = next.find(([option]) => option.test(arg));
            if (value) {
                if (i + 1 >= args.length || !value[1].test(args[++i])) return false;
                if (name === "grep" && arg.endsWith("e")) pattern = true;
            } else if (arg === "-" || !flag.test(arg)) return false;
        }
        if (name === "grep" && !pattern && operands.shift() === undefined) return false;
        // sort·uniq는 파이프 뒤에서만 쓴다. uniq의 두 번째 인자는 덮어쓸 파일이기 때문이다.
        if (/^(sort|uniq)$/.test(name)) return index > 0 && !operands.length;
        // 경로를 생략하면 현재 폴더 전체(.env 포함)를 읽는 명령이 있다.
        if (!operands.length) return index > 0 && !recursive && !/^(find|ls)$/.test(name);
        return operands.every((p) => !p.includes("..") && readable(p));
    });
}

/** 막을 이유. 허용이면 undefined */
export function decide(event, root) {
    const { tool_name: tool, tool_input: input = {}, cwd = root, transcript_path: transcript } = event;
    const dirs = READABLE.map((d) => path.join(root, d));
    // 긴 명령 출력은 Claude Code가 이 세션 폴더에 저장하고 다시 읽는다.
    if (transcript?.endsWith(".jsonl")) dirs.push(transcript.slice(0, -".jsonl".length));
    const readable = (p) => dirs.some((dir) => inside(path.resolve(cwd, p), dir));

    if (tool === "Bash") {
        if (real(cwd) === real(root) && commandAllowed(String(input.command ?? ""), readable)) return;
        return (
            "허용되지 않는 명령입니다. 쓸 수 있는 것: npm run snapshot|commits|changes|review, " +
            "그리고 snapshots/·reports/·notes/ 경로를 지정한 grep, find, ls, cat, head, tail, wc와 파이프(sort, uniq 포함). " +
            "cd, &&, ;, 변수, 따옴표 없는 와일드카드, 파일로 내보내기는 쓸 수 없습니다. 파일 일부는 Read로 읽으세요."
        );
    }
    if (tool === "Read" || tool === "Grep" || tool === "Glob") {
        const pattern = tool === "Glob" ? String(input.pattern ?? "") : "";
        if (pattern.includes("..") || /^([/\\~]|[a-z]:)/i.test(pattern)) return "Glob 패턴에는 상위 폴더나 절대 경로를 쓸 수 없습니다. path로 폴더를 지정하세요.";
        if (readable(String(input.file_path ?? input.path ?? "."))) return;
        return "이 프로젝트의 snapshots/, reports/, notes/만 읽을 수 있습니다. 경로를 지정하세요.";
    }
    if (tool === "Write" || tool === "Edit") {
        if (input.file_path && inside(path.resolve(cwd, String(input.file_path)), path.join(root, "notes"))) return;
        return "notes/ 아래에만 쓸 수 있습니다. 모델 수정은 방법만 설명하세요.";
    }
    // 원격 에이전트나 별도 작업 폴더로 이 검사를 벗어나지 못하게 한다.
    if (HARMLESS.test(tool) && !input.isolation) return;
    return `이 세션에서는 ${tool} 도구를 쓸 수 없습니다.`;
}

if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
    let reason;
    try {
        const root = process.env.CLAUDE_PROJECT_DIR;
        if (!root) throw new Error("CLAUDE_PROJECT_DIR 없음");
        reason = decide(JSON.parse(fs.readFileSync(0, "utf8")), root);
    } catch (err) {
        reason = `접근 검사에 실패해 차단했습니다: ${err.message}`;
    }
    if (reason) {
        console.error(reason);
        process.exitCode = 2;
    }
}
