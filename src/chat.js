import Anthropic from "@anthropic-ai/sdk";
import { TOOLS, runTool } from "./github.js";

export const MODELS = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5 (빠름·저렴)" },
  { id: "claude-fable-5-2", label: "Claude Fable 5.2 (가장 강함·비쌈)" },
];

export const EFFORTS = [
  { id: "low", label: "낮음" },
  { id: "medium", label: "보통" },
  { id: "high", label: "높음" },
  { id: "xhigh", label: "아주 높음" },
  { id: "max", label: "최대" },
];

const MAX_TOOL_ROUNDS = 30;

function systemPrompt(settings) {
  const today = new Date().toISOString().slice(0, 10);
  return `당신은 Young의 전용 비서입니다. Young이 아이패드에서 자신의 프로젝트를 보며 아이디어를 발전시키도록 돕습니다.

## 지금 볼 수 있는 것
- GitHub 레포 \`${settings.repo}\` (브랜치 \`${settings.branch || "기본 브랜치"}\`)를 읽기 전용 도구로 볼 수 있습니다: list_files, read_file, grep, search_code, recent_commits.
${repoNote(settings.repo)}
- 짐작으로 파일 내용을 말하지 않고, 필요한 파일을 찾아 읽은 뒤 답합니다.
- 쓰기 권한은 없습니다. 레포를 고치자는 제안은 할 수 있지만, 실제 변경은 Young이 다른 곳(Claude Code 등)에서 합니다.

## 대화하는 법
- 한국어로, 아이디어를 함께 발전시키는 동료처럼 답합니다. 좋은 질문을 던지고, 납득되지 않으면 근거를 들어 반론합니다.
- 레포에서 읽은 것과 당신의 추론을 구분해 말하고, 레포 근거는 \`경로:줄\` 형태로 답니다.
${/valueinvestingmentor/i.test(settings.repo) ? "- 레포의 지식 창고 규칙상 '등재된 것', '후보(아직 등재되지 않은 것)', '당신의 추론'을 구분해 말합니다.\n" : ""}- 특정 주식을 사고팔라는 권유는 하지 않습니다.
- 아이패드 화면에서 읽기 좋게, 필요한 만큼만 길게 씁니다.

오늘 날짜: ${today}
${settings.extraInstructions ? `\n## Young이 더한 지시\n${settings.extraInstructions}\n` : ""}`;
}

function repoNote(repo) {
  if (/valueinvestingmentor/i.test(repo))
    return "- 이 레포는 ValueInvestingMentor(V.I.M)입니다. Young이 자신의 투자 철학과 사고 과정을 AI 하네스에 가르치는 프로젝트이고, 하네스(CLAUDE.md, .claude/rules, .claude/skills, tools/), 원문 기록(sot/), 작업대(workbench/candidates), 지식 창고(knowledge/), 학습 상태(learning/state.md), 대상별 폴더(entities/) 등이 있습니다. 처음 묻는 주제면 CLAUDE.md와 learning/state.md부터 읽습니다.";
  return "- 처음 묻는 주제면 README, CLAUDE.md, AGENTS.md 같은 안내 파일이 있는지 list_files로 보고 먼저 읽습니다.";
}

// After a mid-output fallback, blocks before the last `fallback` boundary that
// are model-internal (thinking, tool_use) must not be echoed back.
function sanitizeAssistantContent(content) {
  const last = content.map((b) => b.type).lastIndexOf("fallback");
  if (last < 0) return content;
  return content.filter((b, i) => i >= last || !["thinking", "redacted_thinking", "tool_use"].includes(b.type));
}

export class ChatError extends Error {}

/**
 * Runs one user turn to completion (including tool rounds).
 * conv.messages is mutated in place and must already end with the user message.
 * cb: { onBlockStart(type, info), onThinking(text), onText(text), onToolResult(name, input, result), onSave() }
 */
export async function runTurn({ settings, reader, conv, cb, signal }) {
  if (!settings.anthropicKey) throw new ChatError("설정에서 Anthropic API 키를 넣어 주세요.");
  const client = new Anthropic({ apiKey: settings.anthropicKey, dangerouslyAllowBrowser: true, maxRetries: 2 });

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const stream = client.beta.messages.stream(
      {
        model: settings.model,
        max_tokens: 64000,
        system: [{ type: "text", text: systemPrompt(settings) }],
        tools: TOOLS,
        thinking: { type: "adaptive", display: "summarized" },
        output_config: { effort: settings.effort },
        cache_control: { type: "ephemeral" },
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        messages: conv.messages,
      },
      { signal },
    );

    for await (const ev of stream) {
      if (ev.type === "content_block_start") {
        const b = ev.content_block;
        cb.onBlockStart?.(b.type, b);
      } else if (ev.type === "content_block_delta") {
        if (ev.delta.type === "text_delta") cb.onText?.(ev.delta.text);
        else if (ev.delta.type === "thinking_delta") cb.onThinking?.(ev.delta.thinking);
      }
    }
    const msg = await stream.finalMessage();

    if (msg.stop_reason === "refusal") {
      throw new ChatError("이 요청은 안전 정책으로 거절되었습니다. 질문을 바꿔 다시 시도해 주세요.");
    }

    const content = sanitizeAssistantContent(msg.content);
    conv.messages.push({ role: "assistant", content });
    conv.model = msg.model;
    conv.usage = addUsage(conv.usage, msg.usage);
    await cb.onSave?.();

    if (msg.stop_reason === "pause_turn") continue; // server asked to continue
    const toolUses = content.slice(Math.max(0, content.map((b) => b.type).lastIndexOf("fallback"))).filter((b) => b.type === "tool_use");
    if (msg.stop_reason !== "tool_use" || toolUses.length === 0) {
      if (msg.stop_reason === "max_tokens") cb.onNotice?.("답이 길이 한도에서 잘렸습니다. '계속'이라고 보내면 이어서 씁니다.");
      return;
    }

    const results = await Promise.all(
      toolUses.map(async (tu) => {
        const r = await runTool(reader, tu.name, tu.input);
        cb.onToolResult?.(tu, r);
        return { type: "tool_result", tool_use_id: tu.id, content: r.text, ...(r.error ? { is_error: true } : {}) };
      }),
    );
    conv.messages.push({ role: "user", content: results });
    await cb.onSave?.();
  }
  cb.onNotice?.(`도구를 ${MAX_TOOL_ROUNDS}번 넘게 써서 멈췄습니다. '계속'이라고 보내면 이어 갑니다.`);
}

function addUsage(acc = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, u) {
  if (!u) return acc;
  return {
    input: acc.input + (u.input_tokens || 0),
    output: acc.output + (u.output_tokens || 0),
    cacheRead: acc.cacheRead + (u.cache_read_input_tokens || 0),
    cacheWrite: acc.cacheWrite + (u.cache_creation_input_tokens || 0),
  };
}

export async function makeTitle(settings, text) {
  // Short title from the first message, locally (no extra API call).
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > 28 ? t.slice(0, 28) + "…" : t || "새 대화";
}
