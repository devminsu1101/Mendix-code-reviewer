// src/ask.test.ts
//
// 저장본과 비교 로직 검증. 가짜 문서로 돌리므로 자격증명도 네트워크도 필요 없다.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanText, diffSnapshots, DocJob, maskSecrets, readMeta, resolveId, saveSnapshot } from "./ask.js";
import { extractFiles, hasFiles } from "./repoFiles.js";

let failures = 0;
const assert = (cond: boolean, msg: string) => {
    console.log(`  ${cond ? "✅" : "❌"} ${msg}`);
    if (!cond) failures++;
};
const messageOf = (fn: () => unknown): string => {
    try {
        fn();
        return "";
    } catch (err) {
        return (err as Error).message;
    }
};

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const commit = (id: string) => ({ id, author: "t", date: "2026-01-01", message: "m" });
const doc = (kind: string, name: string, text: string): DocJob => ({ kind, name, text: async () => text });
const broken = (name: string): DocJob => ({
    kind: "microflows",
    name,
    text: async () => {
        throw new Error("로드 실패");
    },
});

const base = fs.mkdtempSync(path.join(os.tmpdir(), "ask-test-"));
try {
    console.log("\n🧪 cleanText — 내용이 같으면 결과도 같아야 한다\n");
    const js = (copy: string, x: number, value: string) =>
        `(function (unit, model) {\n\n\t/*\n\t * in working copy "${copy}"\n\t * on 1-1-2026.\n\t */\n\n` +
        `\tvar a1 = microflows.ActionActivity.create(model);\n\ta1.relativeMiddlePoint = {"x":${x},"y":-20};\n` +
        `\ta1.size = {"width":120,"height":60};\n\ta1.caption = ${JSON.stringify(value)};\n})`;
    assert(cleanText(js("tmp-1", 10, "승인")) === cleanText(js("tmp-2", 999, "승인")), "날짜·작업본 이름·좌표 차이는 무시");
    assert(cleanText(js("t", 1, "승인")) !== cleanText(js("t", 1, "반려")), "내용 차이는 남는다");
    const tricky = '{"x":1,"y":2} /* 주석 */';
    assert(cleanText(js("t", 1, tricky)).includes(JSON.stringify(tricky)), "좌표처럼 생긴 문자열 값은 지우지 않는다");

    console.log("\n🧪 maskSecrets — 비밀 값은 저장하지 않는다\n");
    const constant = (name: string, value: string) => maskSecrets(`\t${name}.defaultValue = ${JSON.stringify(value)};`, "constant");
    assert(!constant("apiKey1", "12345").includes("12345"), "이름이 키인 상수는 숫자여도 가린다");
    assert(!constant("etc1", 'ab"c;d').includes("ab"), "뜻을 알 수 없는 문자열 상수는 가린다");
    assert(constant("dev_URL1", "https://a.b/c").includes("https://a.b/c"), "단순 URL 상수는 남긴다");
    assert(!constant("dev_URL1", "https://a.b/c?k=abc").includes("abc"), "쿼리가 붙은 URL 상수는 가린다");
    assert(constant("dev_URL1", "").includes('""'), "빈 상수는 빈 값으로 보인다");
    assert(!maskSecrets('\tp1.adminPassword = "pw1";', "projectsecurity").includes("pw1"), "관리자 비밀번호를 가린다");
    assert(!maskSecrets('\t김민수1.password = "pw1";', "projectsecurity").includes("pw1"), "이름이 한글인 데모 계정 비밀번호를 가린다");
    assert(maskSecrets('\ta1.password = "@M.Pw";', "microflow").includes("@M.Pw"), "상수 참조는 남긴다");
    assert(!maskSecrets('\ts1.value = "pw1";\n\tb1.password = s1;', "consumedrestservice").includes("pw1"), "분리된 비밀번호 값을 가린다");
    const settings = (prop: string, value: string) => maskSecrets(`\tc1.${prop} = "${value}";`, "projectsettings");
    assert(!settings("value", "123456").includes("123456") && !settings("databasePassword", "pw1").includes("pw1"), "실행 설정의 값과 DB 비밀번호를 가린다");
    assert(maskSecrets('\ta1.defaultValue = "승인";', "domainmodel").includes("승인"), "속성 기본값은 남긴다");

    console.log("\n🧪 saveSnapshot — 저장과 중단\n");
    await saveSnapshot(base, "main", commit(A), [
        doc("microflows", "M.Same", "1\n"),
        doc("microflows", "M.Changed", "old\n"),
        doc("microflows", "M.Removed", "x\n"),
    ]);
    await saveSnapshot(base, "main", commit(B), [
        doc("microflows", "M.Same", "1\n"),
        doc("microflows", "M.Changed", "new\n"),
        doc("pages", "M.한글페이지", "p\n"),
        broken("M.Broken"),
    ]);
    assert(readMeta(base, A)?.saved === 3, "저장본을 다시 읽을 수 있다");
    assert(readMeta(base, B)?.failed.length === 1 && readMeta(base, B)?.saved === 3, "읽지 못한 문서를 기록한다");
    const rejected = await saveSnapshot(base, "main", commit(C), [broken("M.X")]).then(() => false, () => true);
    assert(rejected && !readMeta(base, C), "전부 실패하면 저장본을 남기지 않는다");
    await saveSnapshot(base, "main", commit(C), [broken("M.X")]).catch(() => {});
    await saveSnapshot(base, "main", commit(A), [broken("M.X")]).catch(() => {});
    assert(readMeta(base, A)?.saved === 3, "다시 읽기가 실패해도 기존 저장본은 남는다");
    assert(!fs.readdirSync(base).some((d) => d.startsWith(".tmp-")), "임시 폴더가 남지 않는다");

    console.log("\n🧪 diffSnapshots — 변경 비교\n");
    const list = diffSnapshots(base, "aaaa", "bbbb");
    assert(list.includes("변경  microflows/M.Changed"), "변경된 문서");
    assert(list.includes("삭제  microflows/M.Removed"), "삭제된 문서");
    assert(list.includes("추가  pages/M.한글페이지"), "추가된 문서(한글 이름)");
    assert(!list.includes("M.Same") && !list.includes("meta.json"), "같은 문서와 meta는 나오지 않는다");
    assert(list.includes("M.Broken"), "읽지 못한 문서를 경고한다");
    const detail = diffSnapshots(base, A, B, "M.Changed");
    assert(detail.includes("-old") && detail.includes("+new"), "문서 하나의 상세 차이");
    assert(diffSnapshots(base, A, B, "M.Removed").includes("-x"), "한쪽에만 있는 문서의 상세 차이");
    assert(diffSnapshots(base, A, A) === "차이 없음", "같은 커밋은 차이 없음");
    assert(messageOf(() => diffSnapshots(base, A, "dddd")).includes("npm run snapshot"), "저장본이 없으면 받는 방법을 안내");
    assert(messageOf(() => diffSnapshots(base, A, B, "M.None")).includes("없는 문서"), "없는 문서는 오류");

    console.log("\n🧪 extractFiles — 모델 밖의 파일\n");
    const origin = path.join(base, "origin");
    const git = (...args: string[]) =>
        execFileSync("git", ["-C", origin, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    const put = (file: string, text: string) => {
        fs.mkdirSync(path.dirname(path.join(origin, file)), { recursive: true });
        fs.writeFileSync(path.join(origin, file), text);
    };
    fs.mkdirSync(origin);
    git("init", "--quiet", "-b", "main");
    git("config", "uploadpack.allowFilter", "true");
    const java = "javasource/eod/actions/한글Action.java";
    put(java, "// BEGIN USER CODE\nreturn 1;\n");
    put("userlib/a.jar", "jar-1");
    put("App.mpr", "model-1");
    put("mprcontents/00/2a/x.mxunit", "unit-1");
    put("theme/note.txt", "same");
    git("add", ".");
    git("commit", "--quiet", "-m", "1");
    const first = git("rev-parse", "HEAD");
    put(java, "// BEGIN USER CODE\nreturn 2;\n");
    put("userlib/a.jar", "jar-2");
    put("App.mpr", "model-2");
    put("mprcontents/00/2a/x.mxunit", "unit-2");
    git("commit", "--quiet", "-am", "2");
    const second = git("rev-parse", "HEAD");

    const source = { url: `file://${path.sep === "\\" ? "/" : ""}${origin.replaceAll("\\", "/")}` };
    const cache = path.join(base, ".repo.git");
    for (const id of [second, first]) {
        await saveSnapshot(base, "main", commit(id), [doc("microflow", "M.Same", "1\n")]);
        extractFiles(source, cache, "main", id, path.join(base, id));
    }
    const at = (id: string, file: string) => path.join(base, id, "files", file);
    assert(fs.readFileSync(at(first, java), "utf8").includes("return 1") && fs.readFileSync(at(second, java), "utf8").includes("return 2"), "커밋마다 그 시점의 Java 본문을 받는다");
    assert(!fs.existsSync(at(second, "userlib/a.jar")) && !fs.existsSync(at(second, "App.mpr")) && !fs.existsSync(at(second, "mprcontents")), "jar와 모델 원본(mpr, mxunit) 내용은 받지 않는다");
    assert(fs.readFileSync(path.join(base, second, "files.txt"), "utf8").includes("userlib/a.jar"), "받지 않은 파일도 목록에 남는다");
    const fileList = diffSnapshots(base, first, second);
    assert(fileList.includes(`변경  files/${java}`), "Java 변경이 목록에 나온다");
    assert(fileList.includes("변경  files/userlib/a.jar (내용 없음)"), "jar 교체를 알 수 있다");
    assert(!/App\.mpr|mxunit|note|files\.txt|⚠️/.test(fileList), "바뀌지 않은 파일과 관리용 파일은 나오지 않는다");
    assert(/-return 1;[\s\S]*\+return 2;/.test(diffSnapshots(base, first, second, `files/${java}`)), "Java 파일의 상세 차이");
    assert(diffSnapshots(base, A, second).includes("files/ 비교를 믿을 수 없습니다"), "파일을 받지 못한 커밋이면 경고한다");

    // 커밋 ID로 직접 받는 것을 막는 서버(구형 프로토콜)
    const oldCache = path.join(base, ".old.git");
    execFileSync("git", ["init", "--quiet", "--bare", oldCache]);
    execFileSync("git", ["--git-dir", oldCache, "config", "protocol.version", "0"]);
    put("theme/note.txt", "new");
    git("commit", "--quiet", "-am", "3");
    const third = git("rev-parse", "HEAD");
    fs.mkdirSync(path.join(base, "t3"));
    extractFiles(source, oldCache, "main", third, path.join(base, "t3"));
    assert(hasFiles(path.join(base, "t3")), "최신 커밋은 구형 서버에서도 받는다");
    fs.mkdirSync(path.join(base, "t2"));
    assert(messageOf(() => extractFiles(source, oldCache, "main", second, path.join(base, "t2"))) !== "" && !hasFiles(path.join(base, "t2")), "받을 수 없는 커밋을 다른 커밋으로 대신하지 않는다");
    const denied = messageOf(() => extractFiles({ url: "file:///no/such/repo", token: "SECRET-TOKEN" }, path.join(base, ".x.git"), "main", A, path.join(base, "t2")));
    assert(denied !== "" && !denied.includes("SECRET-TOKEN") && !denied.includes(Buffer.from("pat:SECRET-TOKEN").toString("base64")), "실패 메시지에 토큰이 없다");

    console.log("\n🧪 resolveId — 커밋 ID\n");
    assert(resolveId([A, B], "AAAA") === A, "앞자리로 찾는다");
    assert(messageOf(() => resolveId([A], "../x")).includes("형식"), "경로 문자는 거부한다");
    assert(messageOf(() => resolveId(["aaaa1", "aaaa2"], "aaaa")).includes("여러 개"), "겹치면 고르지 않는다");
} finally {
    fs.rmSync(base, { recursive: true, force: true });
}

console.log(failures ? `\n❌ ${failures}건 실패` : "\n✅ 전부 통과");
if (failures) process.exitCode = 1;
