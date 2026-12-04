// Everything stays on this device: settings (incl. keys) in localStorage,
// conversations in IndexedDB.

const SETTINGS_KEY = "vim-assistant.settings";

export const DEFAULT_SETTINGS = {
  anthropicKey: "",
  githubToken: "",
  repo: "0-0325/ValueInvestingMentor",
  branch: "main",
  model: "claude-opus-5-5",
  effort: "high",
  extraInstructions: "",
};

export function loadSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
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
    // API messages, stored verbatim (assistant content incl. thinking blocks)
    messages: [],
  };
}
