import "./style.css";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { loadSettings, saveSettings, clearKeys, convs, newConversation, normalizeRepo } from "./store.js";
import { RepoReader } from "./github.js";
import { runTurn, MODELS, EFFORTS, ChatError, makeTitle } from "./chat.js";

marked.setOptions({ gfm: true, breaks: true });
// Links from model output open in a new tab without sending a referrer.
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
});
// No remote media in rendered markdown: an image URL could carry repo text out (prompt injection).
const md = (s) =>
  DOMPurify.sanitize(marked.parse(s || ""), { FORBID_TAGS: ["img", "picture", "source", "video", "audio", "iframe", "object", "embed", "form", "input", "style"], FORBID_ATTR: ["style", "srcset"] });
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

let settings = loadSettings();
let reader = makeReader();
let current = newConversation();
let attachments = []; // [{path, text}]
let busy = null; // AbortController while a turn runs

function makeReader() {
  return new RepoReader({ token: settings.githubToken, repo: settings.repo, branch: settings.branch });
}

// One reader per repository a conversation uses (an old conversation keeps its own repository).
const readers = new Map();
function readerFor(repo, branch) {
  if (repo === settings.repo && branch === settings.branch) return reader;
  const key = `${settings.githubToken}|${repo}|${branch}`;
  if (!readers.has(key)) readers.set(key, new RepoReader({ token: settings.githubToken, repo, branch }));
  return readers.get(key);
}

// ---------- layout ----------
const side = $("#sidebar");
const scrim = $("#scrim");
function openSide(open) {
  side.classList.toggle("open", open);
  scrim.classList.toggle("hidden", !open);
}
$("#open-side").onclick = () => {
  if (matchMedia("(min-width: 900px)").matches) document.body.classList.toggle("side-collapsed");
  else openSide(true);
};
$("#close-side").onclick = () => openSide(false);
scrim.onclick = () => openSide(false);

document.querySelectorAll(".tab").forEach((t) => {
  t.onclick = () => {
    document.querySelectorAll(".tab").forEach((x) => x.classList.toggle("active", x === t));
    $("#tab-convs").classList.toggle("hidden", t.dataset.tab !== "convs");
    $("#tab-files").classList.toggle("hidden", t.dataset.tab !== "files");
    if (t.dataset.tab === "files") renderFiles();
  };
});

// ---------- selects ----------
const modelSel = $("#model-select");
modelSel.innerHTML = MODELS.map((m) => `<option value="${m.id}">${esc(m.label)}</option>`).join("");
modelSel.value = settings.model;
modelSel.onchange = () => { settings.model = modelSel.value; saveSettings(settings); };
const effortSel = $("#effort-select");
effortSel.innerHTML = EFFORTS.map((e) => `<option value="${e.id}">${esc(e.label)}</option>`).join("");
effortSel.value = settings.effort;
effortSel.onchange = () => { settings.effort = effortSel.value; saveSettings(settings); };

// ---------- settings dialog ----------
const dlg = $("#settings");
const form = $("#settings-form");
function openSettings() {
  for (const k of ["anthropicKey", "githubToken", "repo", "branch", "extraInstructions"]) form.elements[k].value = settings[k] || "";
  $("#check-result").textContent = "";
  dlg.showModal();
}
$("#open-settings").onclick = openSettings;
function readForm() {
  const s = { ...settings };
  for (const k of ["anthropicKey", "githubToken", "repo", "branch", "extraInstructions"]) s[k] = form.elements[k].value.trim();
  s.repo = normalizeRepo(s.repo);
  return s;
}
dlg.addEventListener("close", () => {
  if (dlg.returnValue !== "save") return;
  settings = readForm();
  saveSettings(settings);
  reader = makeReader();
  readers.clear();
  fileState.dir = "";
  renderConversation();
});
$("#clear-keys").onclick = () => {
  clearKeys();
  settings = loadSettings();
  form.elements.anthropicKey.value = "";
  form.elements.githubToken.value = "";
  reader = makeReader();
  $("#check-result").textContent = "이 기기에서 키를 지웠습니다.";
};
$("#check-conn").onclick = async () => {
  const s = readForm();
  const out = $("#check-result");
  out.textContent = "확인 중…";
  const lines = [];
  try {
    const r = await new RepoReader({ token: s.githubToken, repo: s.repo, branch: s.branch }).check();
    lines.push(`✓ GitHub: ${r.fullName} 읽기 가능${r.private ? " (비공개)" : ""}`);
    if (!s.branch) lines.push(`  브랜치를 비워 두어 기본 브랜치 '${r.defaultBranch}'를 읽어요`);
    else if (!r.branchOk) lines.push(`✗ 브랜치 '${s.branch}'가 없어요 (기본 브랜치: ${r.defaultBranch})`);
  } catch (e) {
    lines.push(`✗ GitHub: ${e.message}`);
  }
  try {
    const res = await fetch("https://api.anthropic.com/v1/models?limit=1", {
      headers: { "x-api-key": s.anthropicKey, "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" },
    });
    lines.push(res.ok ? "✓ Anthropic: 키 확인됨" : `✗ Anthropic: ${res.status} ${(await res.json().catch(() => ({})))?.error?.message || ""}`);
  } catch (e) {
    lines.push(`✗ Anthropic: ${e.message}`);
  }
  out.textContent = lines.join("\n");
};

// ---------- conversations list ----------
async function renderConvList() {
  const list = await convs.list();
  $("#conv-list").innerHTML = list
    .map(
      (c) => `<li class="${c.id === current.id ? "active" : ""}" data-id="${c.id}">
        <span class="conv-name">${esc(c.title)}${c.repo ? `<small>${esc(c.repo.split("/")[1] || c.repo)}</small>` : ""}</span>
        <button class="icon-btn del" data-del="${c.id}" aria-label="삭제">🗑</button></li>`,
    )
    .join("");
}
$("#conv-list").onclick = async (e) => {
  const del = e.target.closest("[data-del]");
  if (del) {
    e.stopPropagation();
    if (!confirm("이 대화를 지울까요?")) return;
    await convs.remove(del.dataset.del);
    if (del.dataset.del === current.id) startNew();
    renderConvList();
    return;
  }
  const li = e.target.closest("li[data-id]");
  if (!li || busy) return;
  current = (await convs.get(li.dataset.id)) || newConversation();
  renderConversation();
  renderConvList();
  openSide(false);
};
function startNew() {
  if (busy) return;
  current = newConversation();
  attachments = [];
  renderAttachments();
  renderConversation();
  renderConvList();
  openSide(false);
  $("#input").focus();
}
$("#new-chat").onclick = startNew;

// ---------- file browser ----------
const fileState = { dir: "", filter: "" };
async function renderFiles() {
  const list = $("#file-list");
  if (!settings.githubToken || !settings.repo) {
    list.innerHTML = `<li class="muted">설정에서 GitHub 토큰과 저장소를 넣어 주세요.</li>`;
    return;
  }
  list.innerHTML = `<li class="muted">불러오는 중…</li>`;
  let tree;
  try {
    tree = await reader.loadTree();
  } catch (e) {
    list.innerHTML = `<li class="muted">${esc(e.message)}</li>`;
    return;
  }
  const f = fileState.filter.toLowerCase();
  let items;
  if (f) {
    items = tree.filter((x) => x.path.toLowerCase().includes(f)).slice(0, 200).map((x) => ({ file: x.path, label: x.path }));
    $("#file-crumbs").innerHTML = "";
  } else {
    const dir = fileState.dir;
    const dirs = new Set();
    const files = [];
    for (const x of tree) {
      if (!x.path.startsWith(dir)) continue;
      const rest = x.path.slice(dir.length);
      const i = rest.indexOf("/");
      if (i >= 0) dirs.add(rest.slice(0, i));
      else files.push(rest);
    }
    items = [...[...dirs].sort().map((d) => ({ dir: dir + d + "/", label: d + "/" })), ...files.sort().map((n) => ({ file: dir + n, label: n }))];
    const parts = dir.split("/").filter(Boolean);
    $("#file-crumbs").innerHTML =
      `<button data-dir="">${esc(settings.repo.split("/")[1] || "레포")}</button>` +
      parts.map((p, i) => ` / <button data-dir="${esc(parts.slice(0, i + 1).join("/") + "/")}">${esc(p)}</button>`).join("");
  }
  list.innerHTML = items
    .map((it) => (it.dir ? `<li class="dir" data-dir="${esc(it.dir)}">📁 ${esc(it.label)}</li>` : `<li class="file" data-file="${esc(it.file)}">📄 ${esc(it.label)}</li>`))
    .join("") || `<li class="muted">없음</li>`;
}
$("#file-crumbs").onclick = (e) => {
  const b = e.target.closest("[data-dir]");
  if (b) { fileState.dir = b.dataset.dir; renderFiles(); }
};
$("#file-list").onclick = (e) => {
  const d = e.target.closest("[data-dir]");
  if (d) { fileState.dir = d.dataset.dir; fileState.filter = ""; $("#file-filter").value = ""; renderFiles(); return; }
  const f = e.target.closest("[data-file]");
  if (f) openViewer(f.dataset.file);
};
let filterTimer;
$("#file-filter").oninput = (e) => {
  clearTimeout(filterTimer);
  filterTimer = setTimeout(() => { fileState.filter = e.target.value.trim(); renderFiles(); }, 150);
};

// ---------- file viewer ----------
const viewer = $("#viewer");
let viewerFile = null;
async function openViewer(path) {
  viewerFile = { path, text: "" };
  $("#viewer-path").textContent = path;
  $("#viewer-body").innerHTML = `<p class="muted">불러오는 중…</p>`;
  viewer.showModal();
  try {
    const text = await reader.readText(path);
    viewerFile.text = text;
    $("#viewer-body").innerHTML = /\.md$/i.test(path) ? md(text) : `<pre><code>${esc(text)}</code></pre>`;
  } catch (e) {
    $("#viewer-body").innerHTML = `<p class="muted">${esc(e.message)}</p>`;
  }
}
$("#viewer-close").onclick = () => viewer.close();
$("#viewer-attach").onclick = () => {
  if (viewerFile?.text && !attachments.some((a) => a.path === viewerFile.path)) attachments.push(viewerFile);
  renderAttachments();
  viewer.close();
  openSide(false);
  $("#input").focus();
};
function renderAttachments() {
  $("#attachments").innerHTML = attachments
    .map((a, i) => `<span class="chip">📄 ${esc(a.path)} <button type="button" data-rm="${i}" aria-label="빼기">✕</button></span>`)
    .join("");
}
$("#attachments").onclick = (e) => {
  const b = e.target.closest("[data-rm]");
  if (b) { attachments.splice(+b.dataset.rm, 1); renderAttachments(); }
};

// ---------- rendering messages ----------
const box = $("#messages");
function scrollDown(force = false) {
  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
  if (force || near) box.scrollTop = box.scrollHeight;
}

function userTextOf(msg) {
  if (typeof msg.content === "string") return { text: msg.content, files: [] };
  const files = [];
  let text = "";
  for (const b of msg.content) {
    if (b.type !== "text") continue;
    const m = b.text.match(/^<attached_file path="([^"]+)">/);
    if (m) files.push(m[1]);
    else text += b.text;
  }
  return { text, files };
}
const isToolResultMsg = (m) => m.role === "user" && Array.isArray(m.content) && m.content.every((b) => b.type === "tool_result");

function userBubble(msg) {
  const { text, files } = userTextOf(msg);
  const el = document.createElement("div");
  el.className = "msg user";
  el.innerHTML = (files.length ? `<div class="files">${files.map((f) => `<span class="chip">📄 ${esc(f)}</span>`).join("")}</div>` : "") + `<div class="bubble">${esc(text)}</div>`;
  return el;
}

class AssistantView {
  constructor() {
    this.el = document.createElement("div");
    this.el.className = "msg assistant";
    this.cur = null;
    this.tools = new Map();
  }
  startBlock(type, block) {
    if (type === "text") {
      this.cur = { kind: "text", text: "", node: document.createElement("div") };
      this.cur.node.className = "md";
      this.el.append(this.cur.node);
    } else if (type === "thinking") {
      const d = document.createElement("details");
      d.className = "thinking";
      d.innerHTML = `<summary>생각</summary><div class="md"></div>`;
      this.cur = { kind: "thinking", text: "", node: d.querySelector(".md"), wrap: d };
      this.el.append(d);
    } else if (type === "tool_use") {
      const chip = document.createElement("div");
      chip.className = "tool running";
      chip.textContent = toolLabel(block.name, block.input);
      this.tools.set(block.id, chip);
      this.el.append(chip);
      this.cur = null;
    } else if (type === "fallback") {
      const n = document.createElement("div");
      n.className = "notice";
      n.textContent = `${block.to?.model || "다른 모델"}로 이어서 답합니다.`;
      this.el.append(n);
      this.cur = null;
    } else this.cur = null;
  }
  appendText(t) {
    if (!this.cur || this.cur.kind !== "text") this.startBlock("text");
    this.cur.text += t;
    this.cur.node.innerHTML = md(this.cur.text);
  }
  appendThinking(t) {
    if (!this.cur || this.cur.kind !== "thinking") this.startBlock("thinking");
    this.cur.text += t;
    this.cur.node.innerHTML = md(this.cur.text);
  }
  toolDone(tu, result) {
    let chip = this.tools.get(tu.id);
    if (!chip) { this.startBlock("tool_use", tu); chip = this.tools.get(tu.id); }
    chip.textContent = toolLabel(tu.name, tu.input);
    chip.classList.remove("running");
    chip.classList.toggle("error", !!result?.error);
    if (result?.error) chip.title = result.text;
  }
  notice(t, kind = "notice") {
    const n = document.createElement("div");
    n.className = kind;
    n.textContent = t;
    this.el.append(n);
  }
  finishThinkingLabels() {
    this.el.querySelectorAll("details.thinking").forEach((d) => {
      if (!d.querySelector(".md").textContent.trim()) d.remove();
    });
  }
}

function toolLabel(name, input = {}) {
  switch (name) {
    case "read_file": return `📄 ${input.path || ""}${input.start_line ? ` (${input.start_line}–${input.end_line || ""})` : ""} 읽음`;
    case "list_files": return `📁 ${input.path_prefix || "/"}${input.glob ? " " + input.glob : ""} 목록`;
    case "grep": return `🔎 '${input.pattern || ""}' 찾기${input.path_prefix ? " in " + input.path_prefix : ""}`;
    case "search_code": return `🔎 '${input.query || ""}' 코드 검색`;
    case "recent_commits": return `🕘 최근 커밋${input.path ? " · " + input.path : ""}`;
    default: return `🔧 ${name}`;
  }
}

function renderConversation() {
  box.innerHTML = "";
  $("#conv-title").textContent = current.title;
  if (!current.messages.length) {
    emptyEl.querySelector("#empty-repo").textContent = settings.repo ? `${settings.repo} 저장소를 읽으면서 함께 생각해요.` : "설정(⚙︎)에서 볼 저장소를 적어 주세요.";
    box.append(emptyEl);
    updateUsage();
    return;
  }
  let view = null;
  const results = new Map();
  for (const m of current.messages) if (isToolResultMsg(m)) for (const b of m.content) results.set(b.tool_use_id, { error: !!b.is_error, text: b.content });
  for (const m of current.messages) {
    if (m.role === "user" && !isToolResultMsg(m)) {
      view = null;
      box.append(userBubble(m));
    } else if (m.role === "assistant") {
      if (!view) { view = new AssistantView(); box.append(view.el); }
      for (const b of m.content) {
        if (b.type === "text") { view.startBlock("text"); view.appendText(b.text); }
        else if (b.type === "thinking" && b.thinking) { view.startBlock("thinking"); view.appendThinking(b.thinking); }
        else if (b.type === "tool_use") { view.startBlock("tool_use", b); view.toolDone(b, results.get(b.id) || { error: true, text: "결과 없음" }); }
        else if (b.type === "fallback") view.startBlock("fallback", b);
      }
    }
  }
  updateUsage();
  scrollDown(true);
}
const emptyEl = $("#empty");
emptyEl.querySelectorAll(".sugg").forEach((b) => (b.onclick = () => { $("#input").value = b.textContent; send(); }));

function updateUsage() {
  const u = current.usage;
  $("#usage").textContent = u ? `토큰 입력 ${fmtK(u.input + u.cacheRead + u.cacheWrite)} · 출력 ${fmtK(u.output)}` : "";
}
const fmtK = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n));

// ---------- composer ----------
const input = $("#input");
function autosize() {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, window.innerHeight * 0.35) + "px";
}
input.addEventListener("input", autosize);
const coarse = matchMedia("(pointer: coarse)").matches && !matchMedia("(any-pointer: fine)").matches;
input.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
  if (e.metaKey || e.ctrlKey || (!coarse && !e.shiftKey)) {
    e.preventDefault();
    send();
  }
});
$("#composer").addEventListener("submit", (e) => { e.preventDefault(); busy ? busy.abort() : send(); });

function setBusy(ctrl) {
  busy = ctrl;
  const b = $("#send");
  b.textContent = ctrl ? "■" : "↑";
  b.classList.toggle("stop", !!ctrl);
  b.setAttribute("aria-label", ctrl ? "멈추기" : "보내기");
}

function repairHistory() {
  // After an abort, an assistant turn can end with tool calls that never got results.
  const last = current.messages.at(-1);
  if (last?.role === "assistant") {
    const pending = last.content.filter((b) => b.type === "tool_use");
    if (pending.length)
      current.messages.push({ role: "user", content: pending.map((b) => ({ type: "tool_result", tool_use_id: b.id, content: "사용자가 멈췄습니다.", is_error: true })) });
  }
}

async function send() {
  if (busy) return;
  const text = input.value.trim();
  if (!text) return;
  if (!settings.anthropicKey || !settings.githubToken || !(current.repo || settings.repo)) { openSettings(); return; }
  if (!current.repo) {
    // conversations from before repos were per-conversation all read VIM
    if (current.messages.length) { current.repo = "0-0325/ValueInvestingMentor"; current.branch = "main"; }
    else { current.repo = settings.repo; current.branch = settings.branch; }
  }

  repairHistory();
  const content = [
    ...attachments.map((a) => ({ type: "text", text: `<attached_file path="${a.path}">\n${a.text}\n</attached_file>` })),
    { type: "text", text },
  ];
  const last = current.messages.at(-1);
  if (last?.role === "user") last.content = [...(Array.isArray(last.content) ? last.content : [{ type: "text", text: last.content }]), ...content];
  else current.messages.push({ role: "user", content });
  if (current.title === "새 대화") current.title = await makeTitle(settings, text);
  current.updatedAt = Date.now();
  await convs.put(current);
  input.value = "";
  autosize();
  attachments = [];
  renderAttachments();
  renderConversation();
  renderConvList();

  const view = new AssistantView();
  box.append(view.el);
  const typing = document.createElement("div");
  typing.className = "typing";
  typing.innerHTML = "<span></span><span></span><span></span>";
  view.el.append(typing);
  scrollDown(true);

  const ctrl = new AbortController();
  setBusy(ctrl);
  const conv = current;
  const save = async () => { conv.updatedAt = Date.now(); await convs.put(conv); updateUsage(); };
  try {
    await runTurn({
      settings: { ...settings, repo: conv.repo, branch: conv.branch },
      reader: readerFor(conv.repo, conv.branch),
      conv,
      signal: ctrl.signal,
      cb: {
        onBlockStart: (type, b) => { view.startBlock(type, b); view.el.append(typing); scrollDown(); },
        onText: (t) => { view.appendText(t); view.el.append(typing); scrollDown(); },
        onThinking: (t) => { view.appendThinking(t); scrollDown(); },
        onToolResult: (tu, r) => view.toolDone(tu, r),
        onNotice: (t) => view.notice(t),
        onSave: save,
      },
    });
  } catch (e) {
    if (ctrl.signal.aborted) view.notice("멈췄습니다.");
    else view.notice(friendlyError(e), "error");
    console.error(e);
  } finally {
    typing.remove();
    view.finishThinkingLabels();
    repairHistory();
    await save();
    setBusy(null);
    renderConvList();
  }
}

function friendlyError(e) {
  if (e instanceof ChatError) return e.message;
  const s = e?.status;
  if (s === 401) return "Anthropic API 키가 맞지 않습니다. 설정을 확인해 주세요.";
  if (s === 429) return "요청이 너무 많습니다. 잠시 뒤 다시 보내 주세요.";
  if (s === 529 || s === 503) return "Anthropic 서버가 바쁩니다. 잠시 뒤 다시 보내 주세요.";
  if (s === 400) return `요청 오류: ${e.error?.error?.message || e.message}`;
  return `오류: ${e?.message || e}`;
}

// ---------- boot ----------
renderConversation();
renderConvList();
if (!settings.anthropicKey || !settings.githubToken || !settings.repo) openSettings();
if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("./sw.js").catch(() => {});
