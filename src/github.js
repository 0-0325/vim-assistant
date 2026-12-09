// Read-only GitHub access for one repository, called straight from the browser.
// The token never leaves this device except in requests to api.github.com.

const API = "https://api.github.com";
const MAX_FILE_CHARS = 120_000;

export class RepoReader {
  constructor({ token, repo, branch }) {
    this.token = token;
    this.repo = repo; // "owner/name"
    this.branch = branch || ""; // empty = default branch, resolved on first use
    this.tree = null; // [{path, size}]
    this.fileCache = new Map(); // path -> text
  }

  async gh(path, { accept = "application/vnd.github+json", params } = {}) {
    const url = new URL(API + path);
    if (params) for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") url.searchParams.set(k, v);
    const res = await fetch(url, {
      headers: {
        Accept: accept,
        Authorization: `Bearer ${this.token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!res.ok) {
      let detail = "";
      try { detail = (await res.json()).message || ""; } catch {}
      const err = new Error(`GitHub ${res.status}: ${detail || res.statusText}`);
      err.status = res.status;
      throw err;
    }
    return accept.includes("raw") ? res.text() : res.json();
  }

  async check() {
    if (!/^[^/\s]+\/[^/\s]+$/.test(this.repo)) throw new Error("저장소를 '소유자/이름' 꼴로 적어 주세요");
    const r = await this.gh(`/repos/${this.repo}`);
    let branchOk = true;
    if (this.branch) {
      try { await this.gh(`/repos/${this.repo}/branches/${encodeURIComponent(this.branch)}`); } catch { branchOk = false; }
    }
    return { private: r.private, defaultBranch: r.default_branch, fullName: r.full_name, branchOk };
  }

  async ensureBranch() {
    if (!this.branch) this.branch = (await this.gh(`/repos/${this.repo}`)).default_branch;
    return this.branch;
  }

  async loadTree(force = false) {
    if (this.tree && !force) return this.tree;
    await this.ensureBranch();
    const t = await this.gh(`/repos/${this.repo}/git/trees/${encodeURIComponent(this.branch)}`, { params: { recursive: "1" } });
    this.tree = t.tree.filter((e) => e.type === "blob").map((e) => ({ path: e.path, size: e.size }));
    this.treeTruncated = !!t.truncated;
    return this.tree;
  }

  async readText(path) {
    if (this.fileCache.has(path)) return this.fileCache.get(path);
    await this.ensureBranch();
    const clean = path.replace(/^\/+/, "");
    const enc = clean.split("/").map(encodeURIComponent).join("/");
    const text = await this.gh(`/repos/${this.repo}/contents/${enc}`, {
      accept: "application/vnd.github.raw+json",
      params: { ref: this.branch },
    });
    this.fileCache.set(path, text);
    return text;
  }

  // ---- tools Claude can call -------------------------------------------

  async listFiles({ path_prefix = "", glob = "", limit = 300 }) {
    const tree = await this.loadTree();
    const prefix = path_prefix.replace(/^\/+/, "");
    const re = glob ? globToRegExp(glob) : null;
    const hits = tree.filter((f) => f.path.startsWith(prefix) && (!re || re.test(f.path)));
    const cap = Math.min(Math.max(limit, 1), 1000);
    const lines = hits.slice(0, cap).map((f) => `${f.path}  (${fmtSize(f.size)})`);
    let out = `${hits.length}개 파일` + (hits.length > cap ? ` 중 ${cap}개만 보임` : "") + "\n" + lines.join("\n");
    if (this.treeTruncated) out += "\n(주의: 레포 트리가 커서 GitHub가 목록을 잘랐습니다)";
    return out;
  }

  async readFile({ path, start_line, end_line }) {
    const text = await this.readText(path);
    const lines = text.split("\n");
    const s = Math.max(1, start_line || 1);
    const e = Math.min(lines.length, end_line || lines.length);
    let body = lines.slice(s - 1, e).map((l, i) => `${s + i}\t${l}`).join("\n");
    let note = `파일 ${path}: 전체 ${lines.length}줄, ${s}–${e}줄 표시`;
    if (body.length > MAX_FILE_CHARS) {
      body = body.slice(0, MAX_FILE_CHARS);
      const shown = body.split("\n").length;
      note += `. 길어서 앞부분만 보냄 (약 ${s + shown - 1}줄까지). 이어서 보려면 start_line을 주세요`;
    }
    return `${note}\n\n${body}`;
  }

  async searchCode({ query }) {
    const r = await this.gh(`/search/code`, {
      params: { q: `${query} repo:${this.repo}`, per_page: "30" },
      accept: "application/vnd.github.text-match+json",
    });
    if (!r.items?.length) return `검색 결과 없음: ${query} (GitHub 코드 검색은 기본 브랜치만, 한국어 낱말은 잘 안 잡힐 수 있습니다. grep 도구도 써 보세요)`;
    return r.items
      .map((it) => {
        const frags = (it.text_matches || []).map((m) => "    … " + m.fragment.replace(/\s+/g, " ").slice(0, 200)).join("\n");
        return `${it.path}${frags ? "\n" + frags : ""}`;
      })
      .join("\n");
  }

  async grep({ pattern, path_prefix = "", glob = "", ignore_case = true, max_files = 40 }) {
    let re;
    try { re = new RegExp(pattern, ignore_case ? "i" : ""); } catch (e) { return `정규식 오류: ${e.message}`; }
    const tree = await this.loadTree();
    const prefix = path_prefix.replace(/^\/+/, "");
    const gre = glob ? globToRegExp(glob) : null;
    const cands = tree.filter((f) => f.path.startsWith(prefix) && (!gre || gre.test(f.path)) && f.size < 400_000 && isTextPath(f.path));
    const cap = Math.min(Math.max(max_files, 1), 80);
    if (cands.length > cap && !this.fileCache.size) {
      // fine: we read the first `cap`, and say so below
    }
    const pick = cands.slice(0, cap);
    const results = [];
    let total = 0;
    // read in small parallel batches
    for (let i = 0; i < pick.length; i += 8) {
      const batch = pick.slice(i, i + 8);
      const texts = await Promise.all(batch.map((f) => this.readText(f.path).catch(() => null)));
      batch.forEach((f, j) => {
        const t = texts[j];
        if (t == null) return;
        t.split("\n").forEach((line, n) => {
          if (re.test(line) && total < 200) {
            results.push(`${f.path}:${n + 1}: ${line.trim().slice(0, 240)}`);
            total++;
          }
        });
      });
    }
    let head = `${pick.length}개 파일을 훑어 ${total}줄 찾음`;
    if (cands.length > cap) head += ` (후보 ${cands.length}개 중 앞 ${cap}개만 훑음. path_prefix나 glob으로 좁혀 주세요)`;
    return head + "\n" + results.join("\n");
  }

  async recentCommits({ path = "", limit = 15 }) {
    await this.ensureBranch();
    const r = await this.gh(`/repos/${this.repo}/commits`, {
      params: { sha: this.branch, path: path || undefined, per_page: String(Math.min(Math.max(limit, 1), 50)) },
    });
    return r
      .map((c) => `${c.sha.slice(0, 7)} ${c.commit.author?.date?.slice(0, 10) || ""} ${c.commit.message.split("\n")[0]}`)
      .join("\n") || "커밋 없음";
  }
}

export const TOOLS = [
  {
    name: "list_files",
    description:
      "레포의 파일 경로 목록을 봅니다. path_prefix로 폴더를 좁히고 glob(예: '**/*.md', 'sot/sessions/SES-2026-12-*')으로 거를 수 있습니다. 어떤 파일이 있는지 모를 때 먼저 씁니다.",
    input_schema: {
      type: "object",
      properties: {
        path_prefix: { type: "string", description: "이 경로로 시작하는 파일만 (예: 'learning/')" },
        glob: { type: "string", description: "경로 glob 패턴" },
        limit: { type: "integer", description: "최대 개수, 기본 300" },
      },
    },
  },
  {
    name: "read_file",
    description:
      "레포의 파일 하나를 줄 번호와 함께 읽습니다. 긴 파일은 start_line, end_line으로 나눠 읽습니다.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "레포 루트 기준 경로 (예: 'CLAUDE.md')" },
        start_line: { type: "integer" },
        end_line: { type: "integer" },
      },
      required: ["path"],
    },
  },
  {
    name: "grep",
    description:
      "정규식으로 파일 내용을 찾습니다 (한국어 잘 됨). path_prefix·glob으로 범위를 좁혀야 빠릅니다. 한 번에 최대 80개 파일을 훑습니다.",
    input_schema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "JavaScript 정규식" },
        path_prefix: { type: "string" },
        glob: { type: "string" },
        ignore_case: { type: "boolean" },
        max_files: { type: "integer", description: "훑을 파일 수, 기본 40, 최대 80" },
      },
      required: ["pattern"],
    },
  },
  {
    name: "search_code",
    description:
      "GitHub 코드 검색으로 레포 전체에서 낱말을 찾습니다 (기본 브랜치만, 영어 낱말에 강함). 넓게 찾을 때 씁니다.",
    input_schema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  },
  {
    name: "recent_commits",
    description: "최근 커밋 목록을 봅니다. path를 주면 그 파일·폴더를 바꾼 커밋만 봅니다.",
    input_schema: {
      type: "object",
      properties: { path: { type: "string" }, limit: { type: "integer" } },
    },
  },
];

const VALIDATE = {
  list_files: (i) => opt(i.path_prefix, "string") && opt(i.glob, "string") && opt(i.limit, "number"),
  read_file: (i) => typeof i.path === "string" && i.path.length > 0 && opt(i.start_line, "number") && opt(i.end_line, "number"),
  grep: (i) => typeof i.pattern === "string" && i.pattern.length > 0 && opt(i.path_prefix, "string") && opt(i.glob, "string"),
  search_code: (i) => typeof i.query === "string" && i.query.length > 0,
  recent_commits: (i) => opt(i.path, "string") && opt(i.limit, "number"),
};

export async function runTool(reader, name, input) {
  const v = VALIDATE[name];
  if (!v) return { error: true, text: `알 수 없는 도구: ${name}` };
  if (!input || typeof input !== "object" || !v(input)) return { error: true, text: `입력이 잘못되었습니다: ${JSON.stringify(input)}` };
  try {
    switch (name) {
      case "list_files": return { text: await reader.listFiles(input) };
      case "read_file": return { text: await reader.readFile(input) };
      case "grep": return { text: await reader.grep(input) };
      case "search_code": return { text: await reader.searchCode(input) };
      case "recent_commits": return { text: await reader.recentCommits(input) };
    }
  } catch (e) {
    return { error: true, text: e.message };
  }
}

function opt(v, type) { return v === undefined || v === null || typeof v === type; }

function fmtSize(n) {
  if (n == null) return "?";
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

function isTextPath(p) {
  return !/\.(png|jpe?g|gif|webp|pdf|zip|gz|ico|woff2?|ttf|mp4|mp3|xlsx?|docx?|pptx?|bin|lock)$/i.test(p);
}

export function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") { re += ".*"; i++; if (glob[i + 1] === "/") i++; }
      else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  // a glob without a slash matches the file name anywhere
  return new RegExp(glob.includes("/") ? `^${re}$` : `(^|/)${re}$`);
}
