// src/project.test.ts
//
// 프로젝트 폴더 분리와 접근 차단 검증. 틀리면 다른 고객사의 코드가 답변에 섞인다.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createProject } from "./project.js";
// @ts-expect-error 타입 선언이 없는 순수 JS
import { decide } from "./guard.mjs";

let failures = 0;
const assert = (cond: boolean, msg: string) => {
    console.log(`  ${cond ? "✅" : "❌"} ${msg}`);
    if (!cond) failures++;
};

const realTool = fileURLToPath(new URL("..", import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "project 테스트-"));
const tool = path.join(root, "code-reviewer");
try {
    fs.mkdirSync(tool);
    fs.symlinkSync(path.join(realTool, "src"), path.join(tool, "src"), "junction");
    fs.symlinkSync(path.join(realTool, "node_modules"), path.join(tool, "node_modules"), "junction");

    console.log("\n🧪 createProject — 프로젝트 폴더 만들기\n");
    const { dir: ramses } = createProject(tool, "ramses");
    const { dir: hhi } = createProject(tool, "hhi");
    createProject(tool, "ramses-old");
    assert(path.dirname(ramses) === root, "도구 폴더 옆에 만든다");
    fs.writeFileSync(path.join(ramses, ".env"), "내 토큰");
    assert(createProject(tool, "ramses").created.length === 0 && fs.readFileSync(path.join(ramses, ".env"), "utf8") === "내 토큰", "다시 실행해도 기존 파일을 덮어쓰지 않는다");
    for (const bad of ["", "../x", "a/b", ".", "code-reviewer"]) {
        let threw = false;
        try {
            createProject(tool, bad);
        } catch {
            threw = true;
        }
        assert(threw, `잘못된 이름 거부: "${bad}"`);
    }

    console.log("\n🧪 명령 — 저장본은 실행한 프로젝트에서만 찾는다\n");
    const A = "aaaa".repeat(10);
    const B = "bbbb".repeat(10);
    for (const id of [A, B]) {
        const snap = path.join(ramses, "snapshots", id);
        fs.mkdirSync(path.join(snap, "microflow"), { recursive: true });
        fs.writeFileSync(path.join(snap, "microflow", "M.F.txt"), id);
        fs.writeFileSync(path.join(snap, "meta.json"), JSON.stringify({ branch: "main", commit: { id }, saved: 1, failed: [] }));
    }
    const npm = (cwd: string) => spawnSync("npm run --silent changes -- aaaa bbbb M.F", { cwd, shell: true, encoding: "utf8" });
    const mine = npm(ramses);
    assert(mine.status === 0 && mine.stdout.includes("microflow/M.F.txt"), "ramses에서는 비교된다");
    const other = npm(hhi);
    assert(other.status === 1 && other.stderr.includes("커밋을 찾을 수 없습니다"), "hhi에서는 ramses 저장본이 보이지 않는다");

    console.log("\n🧪 guard — 허용한 것만 통과\n");
    const transcript = path.join(root, "log", "s1.jsonl");
    const ok = (tool_name: string, tool_input: object, cwd = ramses) =>
        decide({ tool_name, tool_input, cwd, transcript_path: transcript }, ramses) === undefined;
    const doc = path.join(ramses, "snapshots", A, "microflow", "M.F.txt");

    assert(ok("Read", { file_path: doc }), "자기 저장본 읽기");
    assert(ok("Grep", { pattern: "x", path: "snapshots" }) && ok("Glob", { pattern: "**/*.txt", path: "snapshots" }), "자기 저장본 검색");
    assert(ok("Read", { file_path: path.join(root, "log", "s1", "tool-results", "1.txt") }), "이 세션이 저장한 긴 출력");
    assert(ok("Write", { file_path: path.join(ramses, "notes", "분석.md") }) && ok("Edit", { file_path: "notes/a.md" }), "notes에 기록");
    assert(!ok("Read", { file_path: path.join(hhi, ".env") }) && !ok("Read", { file_path: "../hhi/snapshots/x" }), "다른 프로젝트 차단");
    assert(!ok("Read", { file_path: "../ramses-old/snapshots/x" }), "이름이 비슷한 프로젝트 차단");
    assert(!ok("Read", { file_path: ".env" }) && !ok("Grep", { pattern: "x" }) && !ok("Grep", { pattern: "x", path: ".env" }), "자기 토큰 파일 차단");
    assert(!ok("Read", { file_path: path.join(root, "log", "s2", "1.txt") }), "다른 세션 기록 차단");
    assert(!ok("Glob", { pattern: "../../hhi/**", path: "snapshots" }), "Glob 패턴으로 벗어나기 차단");
    for (const f of [".claude/settings.json", "package.json", "CLAUDE.md", "snapshots/x", "notes/../.env", "../hhi/notes/a.md"]) {
        assert(!ok("Write", { file_path: f }) && !ok("Edit", { file_path: f }), `쓰기 차단: ${f}`);
    }
    fs.symlinkSync(hhi, path.join(ramses, "snapshots", "link"), "junction");
    assert(!ok("Read", { file_path: "snapshots/link/.env" }) && !ok("Bash", { command: "cat snapshots/link/.env" }), "링크로 벗어나기 차단");

    for (const command of [
        "npm run snapshot",
        "npm run snapshot -- minsu-clean 2>&1 | tail -20",
        "npm run changes -- aaaa bbbb files/javasource/a/actions/한글.java",
        `grep -rn "Mod\\.Flow" snapshots/${A} --include='*.txt' | head -30`,
        `grep -rlE 'a|b;$(x)' "${ramses}/snapshots/${A}" 2>/dev/null | sort | uniq -c`,
        "grep -rn -A 3 -e foo -e bar snapshots",
        "find snapshots -type f -iname '*Order*' | wc -l",
        `ls -la snapshots/${A}`,
        `cat snapshots/${A}/meta.json`,
    ]) {
        assert(ok("Bash", { command }), `허용: ${command.replaceAll(root, "…")}`);
    }
    for (const command of [
        "cat .env",
        "cat ../hhi/.env",
        "cat snapshots/../.env",
        "grep -r TOKEN .",
        "grep -r TOKEN",
        "ls snapshots | grep -r TOKEN",
        "grep -R x snapshots",
        "grep -f .env snapshots/x",
        "grep -rf .env snapshots",
        "grep --file=.env -r snapshots",
        "grep x snapshots/a .env",
        "grep -e x .env",
        "grep x",
        "cat snapshots/*/x",
        "cat snapshots/a > .env",
        "cat snapshots/a; cat .env",
        "cat snapshots/a && cat .env",
        "cat snapshots/a & cat .env",
        "cat snapshots/a\ncat .env",
        "cat snapshots/a || cat .env",
        "cat \"snapshots/$(cat .env)\"",
        "cat \"snapshots/`cat .env`\"",
        "cat $HOME/x",
        "cat ~/x",
        "cat {.env,snapshots/a}",
        "cat snapshots/a | sort -o .env",
        "cat snapshots/a | uniq - .env",
        "cat snapshots/a | sh",
        "find snapshots -name x -delete",
        "find snapshots -exec cat .env +",
        "find -L snapshots",
        "find . -name '*'",
        "sed -n 1p .env",
        "MENDIX_APP_ID=x npm run snapshot",
        "npm run snapshot --prefix ../hhi",
        "npm --prefix ../hhi run snapshot",
        "npm run snapshot -- `cat .env`",
        "npm run changes -- aaaa bbbb files/../../../../hhi/.env",
        "npm run guide",
        "npm install x",
        "cd ../hhi",
        "node -e 1",
        "",
    ]) {
        assert(!ok("Bash", { command }), `차단: ${JSON.stringify(command)}`);
    }
    assert(!ok("Bash", { command: "npm run snapshot" }, hhi), "다른 폴더에서 실행 차단");
    for (const t of ["PowerShell", "Monitor", "WebFetch", "NotebookEdit", "mcp__fs__read", "NewTool"]) assert(!ok(t, {}), `차단: ${t}`);
    assert(ok("Agent", { prompt: "x" }) && !ok("Agent", { prompt: "x", isolation: "remote" }), "하위 에이전트는 허용, 원격·별도 폴더는 차단");

    const guard = path.join(realTool, "src", "guard.mjs");
    const run = (input: string, dir?: string) =>
        spawnSync(process.execPath, [guard], { input, env: { ...process.env, CLAUDE_PROJECT_DIR: dir } }).status;
    assert(run(JSON.stringify({ tool_name: "Read", tool_input: { file_path: doc } }), ramses) === 0, "실행 파일로 허용(종료 코드 0)");
    assert(run(JSON.stringify({ tool_name: "Read", tool_input: { file_path: ".env" } }), ramses) === 2, "실행 파일로 차단(종료 코드 2)");
    assert(run("깨진 입력", ramses) === 2 && run("{}", ramses) === 2 && run("{}") === 2, "판단하지 못하면 차단");
} finally {
    // 링크를 먼저 끊는다. 실제 src와 node_modules를 따라가 지우지 않게 하기 위해서다.
    for (const link of [path.join(tool, "src"), path.join(tool, "node_modules"), path.join(root, "ramses", "snapshots", "link")]) {
        if (fs.lstatSync(link, { throwIfNoEntry: false })) fs.unlinkSync(link);
    }
    fs.rmSync(root, { recursive: true, force: true });
}

console.log(failures ? `\n❌ ${failures}건 실패` : "\n✅ 전부 통과");
if (failures) process.exitCode = 1;
