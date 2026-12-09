// Everything stays on this device: settings (incl. keys) in localStorage,
// conversations in IndexedDB.

const SETTINGS_KEY = "vim-assistant.settings";

export const DEFAULT_SETTINGS = {
  anthropicKey: "",
  githubToken: "",
  repo: "", // "owner/name", typed by the user
  branch: "", // empty = the repository's default branch
  model: "claude-opus-5-5",
  effort: "high",
  extraInstructions: "",
};

export function loadSettings() {
  let s;
  try {
    s = { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") };
  } catch {
    s = { ...DEFAULT_SETTINGS };
  }
  // v1 saved its prefilled example repo/branch; clear them once so the user types their own.
  if (!s.settingsVersion) {
    if (s.repo === "0-0325/ValueInvestingMentor" && s.branch === "main") { s.repo = ""; s.branch = ""; }
    s.settingsVersion = 2;
    saveSettings(s);
  }
  return s;
}

// Accepts "owner/name", "github.com/owner/name", or a full GitHub URL.
export function normalizeRepo(v) {
  const t = (v || "").trim().replace(/^https?:\/\//, "").replace(/^github\.com\//, "").replace(/\.git$/, "").replace(/\/+$/, "");
  const parts = t.split("/").filter(Boolean);
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : t;
}

export function saveSettings(s) {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch {}
}

export function clearKeys() {
  const s = loadSettings();
  s.anthropicKey = "";
  s.githubToken = "";
  saveSettings(s);
}

let dbp;
function db() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open("vim-assistant", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("convs", { keyPath: "id" });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbp;
}

async function tx(mode, fn) {
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction("convs", mode);
    const store = t.objectStore("convs");
    const out = fn(store);
    t.oncomplete = () => resolve(out?.result ?? out);
    t.onerror = () => reject(t.error);
  });
}

export const convs = {
  async list() {
    const all = await tx("readonly", (s) => s.getAll());
    return all.sort((a, b) => b.updatedAt - a.updatedAt);
  },
  get: (id) => tx("readonly", (s) => s.get(id)),
  put: (c) => tx("readwrite", (s) => s.put(c)),
  remove: (id) => tx("readwrite", (s) => s.delete(id)),
};

export function newConversation() {
  return {
    id: crypto.randomUUID(),
    title: "새 대화",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    repo: "", // set on first send
    branch: "",
    // API messages, stored verbatim (assistant content incl. thinking blocks)
    messages: [],
  };
}
