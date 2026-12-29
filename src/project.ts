// src/project.ts
//
// 프로젝트 폴더를 이 저장소 옆에 만든다.   npm run project -- <이름>
// 코드는 복사하지 않고 이 저장소를 가리키기만 한다. 여기서 git pull 하면 모든 프로젝트에 반영된다.
// 이미 있는 파일은 건드리지 않으므로 다시 실행해도 안전하다.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function createProject(toolDir: string, name: string | undefined) {
    if (!name || !/^[\p{L}\p{N}_-]+$/u.test(name)) {
        throw new Error("사용법: npm run project -- <이름>   (글자, 숫자, -, _만 가능)");
    }
    const dir = path.join(path.dirname(toolDir), name);
    const tool = `../${path.basename(toolDir)}`;
    if (path.relative(toolDir, dir) === "") throw new Error("도구 폴더와 같은 이름은 쓸 수 없습니다.");
    const run = (file: string, args = "") =>
        `node "${tool}/node_modules/tsx/dist/cli.mjs" --max-old-space-size=8192 "${tool}/src/${file}" ${args}`.trim();
    const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";

    const files: Record<string, string> = {
        ".env": `MENDIX_TOKEN=\nMENDIX_APP_ID=\nMENDIX_BRANCH=main\nMENDIX_APP_NAME=${name}\n`,
        ".gitignore": ".env\nsnapshots/\nreports/\n",
        "package.json": json({
            private: true,
            scripts: {
                snapshot: run("ask.ts", "snapshot"),
                commits: run("ask.ts", "commits"),
                changes: run("ask.ts", "changes"),
                review: run("index.ts"),
                guide: run("onboarding.ts"),
            },
        }),
        "CLAUDE.md": `# ${name}\n\n공통 답변 규칙은 ${tool}/CLAUDE.md에 있고 세션을 시작할 때 자동으로 들어온다.\n여기에는 이 프로젝트에서만 알아야 할 것을 적는다.\n`,
        ".claude/settings.json": json({
            // 공통 규칙을 @import로 부르면 승인 창이 뜨고, 한 번 거절하면 조용히 빠진다. 그래서 시작할 때 직접 넣는다.
            // 검사기가 없거나 실행되지 않아도 통과시키지 않도록 어떤 실패든 2(차단)로 바꾼다.
            hooks: {
                SessionStart: [{ hooks: [{ type: "command", command: `cat "$CLAUDE_PROJECT_DIR/${tool}/CLAUDE.md"` }] }],
                PreToolUse: [
                    { matcher: "*", hooks: [{ type: "command", command: `node "$CLAUDE_PROJECT_DIR/${tool}/src/guard.mjs" || exit 2` }] },
                ],
            },
            permissions: {
                allow: [...["snapshot", "commits", "changes", "review"].map((c) => `Bash(npm run ${c}:*)`), "Edit(/notes/**)"],
                deny: ["Read(./.env)"],
            },
            // 기록은 이 폴더의 notes/에만 남긴다.
            autoMemoryEnabled: false,
        }),
        "notes/.gitkeep": "",
    };

    const created: string[] = [];
    const kept: string[] = [];
    for (const [file, text] of Object.entries(files)) {
        const target = path.join(dir, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        if (fs.existsSync(target)) {
            kept.push(file);
            continue;
        }
        fs.writeFileSync(target, text, { mode: file === ".env" ? 0o600 : 0o644 });
        created.push(file);
    }
    const settings = fs.readFileSync(path.join(dir, ".claude/settings.json"), "utf8");
    return { dir, created, kept, guarded: settings.includes("guard.mjs") };
}

if (process.argv[1]?.endsWith("project.ts")) {
    try {
        const r = createProject(fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, ""), process.argv[2]);
        console.log(`경로: ${r.dir}`);
        if (r.created.length) console.log(`만든 파일: ${r.created.join(", ")}`);
        if (r.kept.length) console.log(`이미 있어 그대로 둔 파일: ${r.kept.join(", ")}`);
        if (!r.guarded) {
            console.error("⚠️ 기존 .claude/settings.json에 접근 차단(guard.mjs)이 없습니다. 이 상태로 원격 세션을 켜지 마세요.");
            process.exitCode = 1;
        }
        console.log("다음: .env에 MENDIX_TOKEN과 MENDIX_APP_ID를 넣고, 그 폴더에서 npm run commits -- <브랜치> 5");
    } catch (err) {
        console.error(`❌ ${(err as Error).message}`);
        process.exitCode = 1;
    }
}
