import { requestUrl } from "obsidian";
import type { Question, QuestionType } from "../types/models";
import type { GenerationSettings, ProviderProfile } from "../types/settings";
import { makeStableId, normalizeTags } from "../utils/id";
import { normalizeCategory } from "../utils/category";

/** Provider ID is now a free-form string (the ProviderProfile.id). */
export type ProviderId = string;

/** Re-export for callers that import OpenAiCompatibleProfile from this module. */
export type OpenAiCompatibleProfile = ProviderProfile;

export interface GenerateFromTextInput {
  providerId: ProviderId;
  profile: OpenAiCompatibleProfile;
  markdown: string;
  sourceFilePath: string;
  category: string;
  sourceTags: string[];
  generation: GenerationSettings;
  types?: QuestionType[];
  modelOverride?: string;
}

export interface GenerateFromTextResult {
  questions: Question[];
  rawText: string;
  warnings: string[];
}

export class OpenAiCompatibleProvider {
  public async generateFromText(
    input: GenerateFromTextInput,
  ): Promise<GenerateFromTextResult> {
    const warnings: string[] = [];
    const model = (input.modelOverride ?? input.profile.model).trim();
    if (!model) throw new Error("Provider model is empty.");

    const baseUrl = normalizeBaseUrl(input.profile.baseUrl);
    const url = `${baseUrl}/chat/completions`;

    const types =
      (input.types?.length ? input.types : input.generation.defaultTypes) ?? [
        "mcq",
      ];

    const prompt = buildPrompt({
      markdown: input.markdown,
      sourceFilePath: input.sourceFilePath,
      category: input.category,
      sourceTags: input.sourceTags,
      generation: input.generation,
      types,
    });

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    const apiKey = (input.profile.apiKey ?? "").trim();
    if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

    console.log("------------------- [qgr] AI PROMPT DEBUG START -------------------");
    console.log(">>> SYSTEM PROMPT:\n", prompt.system);
    console.log(">>> USER MESSAGE:\n", prompt.user);
    console.log("------------------- [qgr] AI PROMPT DEBUG END ---------------------");

    const body = JSON.stringify({
      model,
      stream: false, // Explicitly request non-streaming, though some providers ignore this
      temperature: input.generation.temperature,
      // Ask for JSON-only output (supported by OpenAI, many compatible servers)
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: prompt.system },
        { role: "user", content: prompt.user },
      ],
    });

    // Use Obsidian's requestUrl to avoid CORS restrictions
    const resp = await requestUrl({ url, method: "POST", headers, body, throw: false });

    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(
        `OpenAI-compatible request failed (${resp.status}). Body: ${resp.text.slice(0, 400)}`,
      );
    }

    let parsed: any;
    try {
      const textTrimmed = (resp.text ?? "").trim();
      if (textTrimmed.startsWith("data: ")) {
        // Fallback: The provider forced a Server-Sent Events (SSE) stream despite stream: false
        parsed = parseSseResponse(textTrimmed);
      } else {
        parsed = typeof resp.json === "string" ? JSON.parse(resp.json) : resp.json;
      }
    } catch {
      throw new Error(`Failed to parse provider response JSON: ${resp.text.slice(0, 200)}`);
    }

    const content = extractAssistantContent(parsed);
    if (!content) {
      throw new Error("Provider response contained no assistant content.");
    }

    // 1) Strip ``` fences
    // 2) If model prepended conversational text, extract the JSON substring
    let jsonText = stripCodeFences(content) ?? content.trim();
    jsonText = extractJsonSubstring(jsonText) ?? jsonText;

    const questions = parseQuestionsFromJson(jsonText, {
      providerId: input.providerId,
      model,
      defaultCategory: input.category,
      defaultTags: normalizeTags([
        ...(input.sourceTags ?? []),
        "ai-generated",
        ...types,
      ]),
      sourceFilePath: input.sourceFilePath,
      warnings,
    });

    return { questions, rawText: content, warnings };
  }

  public async fetchModels(profile: ProviderProfile): Promise<string[]> {
    const baseUrl = (profile.baseUrl ?? "").trim().replace(/\/+$/, "");
    if (!baseUrl) throw new Error("Base URL is empty.");

    const url = `${baseUrl}/models`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    const apiKey = (profile.apiKey ?? "").trim();
    if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

    const resp = await requestUrl({ url, method: "GET", headers, throw: false });
    if (resp.status < 200 || resp.status >= 300) {
      throw new Error(`HTTP error ${resp.status} when fetching models.`);
    }

    const data = typeof resp.json === "string" ? JSON.parse(resp.json) : resp.json;
    if (data && Array.isArray(data.data)) {
      return data.data.map((m: any) => m.id || m.name).filter((id): id is string => typeof id === "string" && id.length > 0);
    }
    
    // Some providers might return a slightly different structure
    if (Array.isArray(data)) {
       return data.map((m: any) => m.id || m.name).filter(Boolean);
    }

    return [];
  }
}

// ---------------------------------------------------------------------------
// Prompt builder (supports all 4 question types)
// ---------------------------------------------------------------------------

function buildPrompt(params: {
  markdown: string;
  sourceFilePath: string;
  category: string;
  sourceTags: string[];
  generation: GenerationSettings;
  types: QuestionType[];
}): { system: string; user: string } {
  const category =
    normalizeCategory(params.category, { outputSeparator: "/" }) ||
    "Uncategorized";
  const sourceTags = normalizeTags(params.sourceTags);
  const g = params.generation;
  const types = params.types;

  // ── Detect article language hint ─────────────────────────────────────────
  // Sample the first 500 chars of markdown; if CJK chars are dominant → Chinese
  const sample = params.markdown.slice(0, 500);
  const cjkCount = (sample.match(/[\u4e00-\u9fff\u3040-\u30ff]/g) ?? []).length;
  const langHint =
    cjkCount > sample.length * 0.1
      ? "The article is written in Chinese. Write ALL question text, choices, answers, and explanations in Chinese (Simplified). Use natural, academic Chinese."
      : "Write all question text, choices, answers, and explanations in the same language as the article.";

  // ── Type-specific rules ───────────────────────────────────────────────────
  const mcqRules = types.includes("mcq")
    ? [
        "═══ MCQ (Multiple-Choice Question) RULES ═══",
        `• choices: exactly ${g.mcqChoiceCount} options (allow 4–8 if the topic demands it).`,
        `• Multi-select ratio: ~${Math.round(g.mcqMultiRatio * 100)}% of all MCQs should be multi-select.`,
        `  - Single-select: correctChoiceIdx has exactly 1 element.`,
        `  - Multi-select: correctChoiceIdx has ${g.mcqMultiCorrectMin}–${g.mcqMultiCorrectMax} elements.`,
        "• Stem (question sentence) rules:",
        "  - Must be a complete, unambiguous question or sentence-completion prompt.",
        "  - Avoid trivially obvious questions (e.g., 'What is the title of this article?').",
        "  - Prefer 'Why', 'How', 'Which of the following best describes', 'What is the effect of' stems.",
        "• Distractor (wrong choice) rules:",
        "  - Each distractor must be PLAUSIBLE and RELATED to the topic, but factually incorrect according to the article.",
        "  - You are ENCOURAGED to invent plausible false scenarios or swap key technical details to create challenging distractors.",
        "  - Do NOT use obviously absurd or off-topic distractors.",
        "  - Common strategies: negate a true statement, swap numbers/constants, use a correct fact from a different section as a wrong answer here, or invent a logical but false consequence.",
        "• Choices must be roughly equal in length; avoid one choice being much longer than others.",
        "• Do NOT give away the answer through grammatical cues (e.g., 'an ___' hints starting letter).",
      ]
    : [];

  const clozeRules = types.includes("cloze")
    ? [
        "═══ CLOZE (Fill-in-the-Blank) RULES ═══",
        "• Choose a sentence from the article that contains an important TERM, CONCEPT, or KEY PHRASE.",
        "• Replace only 1–2 crucial words/phrases with ___ (three underscores).",
        "• Do NOT blank out trivial words (articles, prepositions, common verbs like 'is', 'has').",
        "• The blanked word must be recoverable ONLY from understanding the content (not random guessing).",
        "• answers[]: list each blanked word/phrase in order of appearance.",
        "• The filled sentence must remain grammatically correct.",
        "• Avoid sentences that require the full paragraph context to answer (should be self-contained).",
      ]
    : [];

  const qaRules = types.includes("qa")
    ? [
        "═══ QA (Open Question-Answer) RULES ═══",
        "• Ask about mechanisms, causes, effects, comparisons, or definitions that require a sentence-level answer.",
        "• Question should NOT be answerable with a single word (use MCQ/cloze for that).",
        "• answers[]: provide 2–4 acceptable phrasings of the correct answer.",
        "  - Each answer should be a complete short sentence or key phrase.",
        "  - Include synonyms or paraphrases so partial matches are recognized.",
        "• Do NOT ask 'What does the article say about X?' — ask substantively about the concept itself.",
        "• Good QA stems: 'Explain why…', 'What is the relationship between X and Y?', 'How does X work?', 'Compare X and Y.', 'What are the consequences of X?'",
      ]
    : [];

  const tfRules = types.includes("tf")
    ? [
        "═══ TF (True/False) RULES ═══",
        "• Statement must be a clear, unambiguous declarative sentence.",
        "• Avoid statements with weasel words: 'sometimes', 'usually', 'often', 'may' — these make it impossible to judge.",
        "• ~50% of TF questions should be FALSE (with a subtle but definite factual error from the article).",
        "• Common FALSE strategies: negate a causal relationship, swap numbers/dates/names, reverse a process order.",
        "• The correct answer must be verifiable directly from the article text.",
        "• Do NOT make trivially obvious true statements (e.g., 'This article exists.').",
      ]
    : [];

  // ── JSON schema ───────────────────────────────────────────────────────────
  const schemaBlock = [
    "JSON SCHEMA — every question object:",
    "{",
    '  "id": "unique string",',
    '  "type": "' + types.join('" | "') + '",',
    '  "category": "' + category + '",',
    '  "tags": ["tag1", "tag2"],',
    '  "explanation": "Why this answer is correct. Required.",',
    '  "source": { "filePath": "' + params.sourceFilePath + '", "quote": "verbatim text" },',
  ];

  if (types.includes("mcq")) {
    schemaBlock.push(
      '  // MCQ only:',
      '  "stem": "Question text ending with ?",',
      '  "choices": ["A", "B", "C", "D"],',
      '  "correctChoiceIdx": [0],'
    );
  }
  if (types.includes("cloze")) {
    schemaBlock.push(
      '  // CLOZE only:',
      '  "text": "Sentence with ___.",',
      '  "answers": ["word1"]'
    );
  }
  if (types.includes("qa")) {
    schemaBlock.push(
      '  // QA only:',
      '  "question": "Open-ended question?",',
      '  "answers": ["acceptable answer"]'
    );
  }
  if (types.includes("tf")) {
    schemaBlock.push(
      '  // TF only:',
      '  "statement": "Declarative sentence.",',
      '  "answer": true'
    );
  }
  schemaBlock.push("}");

  // ── Quality rules ─────────────────────────────────────────────────────────
  const qualityRules = [
    "═══ QUESTION QUALITY REQUIREMENTS ═══",
    `• Generate exactly ${g.questionCount} questions (or as many as the article supports — quality > quantity).`,
    `• Requested types: ${JSON.stringify(types)}. You MUST generate questions ONLY from these requested types.`,
    `• STRICT ADHERENCE: If "mcq" is requested, you MUST provide "choices" and "correctChoiceIdx". Do NOT fall back to "qa" format for "mcq" types.`,
    "• COVERAGE: Questions must cover DIFFERENT concepts/sections of the article. Do NOT ask two questions about the same sentence.",
    "• DIFFICULTY: Mix difficulty levels:",
    "  - ~30% easy (direct recall of a key definition or fact)",
    "  - ~50% medium (requires understanding of a concept or relationship)",
    "  - ~20% hard (requires synthesis, comparison, or inference across sections)",
    "• NO DUPLICATION: Each question must test a distinct knowledge point.",
    "• SELF-CONTAINED: Each question must be answerable without reading other questions.",
    "• explanation is REQUIRED for every question. Cite the exact part of the article.",
    "• source.quote MUST be copied verbatim from the article — do not paraphrase.",
  ];

  if (g.customPrompt?.trim()) {
    qualityRules.push(
      "═══ CUSTOM USER INSTRUCTIONS ═══",
      g.customPrompt.trim()
    );
  }

  // ── Example output ────────────────────────────────────────────────────────
  const exampleBlock = [
    "═══ EXAMPLE OUTPUT (structure only — do not copy content) ═══",
    '{"questions":[',
    '  {"id":"","type":"mcq","category":"' + category + '","tags":' + JSON.stringify(sourceTags.slice(0, 2)) + ',"createdAt":0,',
    '   "stem":"Which of the following best describes X?",',
    '   "choices":["Correct answer","Plausible wrong 1","Plausible wrong 2","Plausible wrong 3"],',
    '   "correctChoiceIdx":[0],',
    '   "explanation":"According to the article, X is … because …",',
    '   "source":{"filePath":"' + params.sourceFilePath + '","heading":"Section Title","quote":"verbatim sentence"}},',
    '  {"id":"","type":"cloze","category":"' + category + '","tags":[],"createdAt":0,',
    '   "text":"The process of ___ enables Y to achieve Z.",',
    '   "answers":["photosynthesis"],',
    '   "explanation":"The article states that …",',
    '   "source":{"filePath":"' + params.sourceFilePath + '","heading":"","quote":"verbatim sentence"}},',
    '  {"id":"","type":"tf","category":"' + category + '","tags":[],"createdAt":0,',
    '   "statement":"X causes Y to decrease.",',
    '   "answer":false,',
    '   "explanation":"False. The article states X causes Y to INCREASE because …",',
    '   "source":{"filePath":"' + params.sourceFilePath + '","heading":"","quote":"verbatim sentence"}}',
    "]}",
  ];

  // ── Assemble system prompt ────────────────────────────────────────────────
  const system = [
    "You are an expert study-question generation engine integrated into Obsidian notes.",
    "Your only job is to analyze the provided article and output high-quality study questions as JSON.",
    "",
    "━━━ LANGUAGE ━━━",
    langHint,
    "",
    "━━━ OUTPUT FORMAT (CRITICAL — NEVER VIOLATE) ━━━",
    "1. Your ENTIRE response MUST be raw, valid JSON. Zero non-JSON characters.",
    "2. Do NOT write anything before { or after the final }.",
    "3. Do NOT use markdown code fences (``` or ```json or ``` or any backticks).",
    "4. Do NOT start with words like 'Sure', 'Here', 'OK', '好的', '是的', '当然', '以下是', etc.",
    '5. The root object MUST be: { "questions": [ ... ] }',
    "6. If you cannot generate any questions, respond with exactly: {\"questions\":[]}",
    "",
    ...qualityRules,
    "",
    ...mcqRules,
    ...(mcqRules.length ? [""] : []),
    ...clozeRules,
    ...(clozeRules.length ? [""] : []),
    ...qaRules,
    ...(qaRules.length ? [""] : []),
    ...tfRules,
    ...(tfRules.length ? [""] : []),
    "━━━ JSON SCHEMA ━━━",
    ...schemaBlock,
    "",
    "━━━ EXAMPLE ━━━",
    ...exampleBlock,
    "",
    "FINAL REMINDER: Output ONLY the JSON object. First character must be {. Last character must be }.",
  ].join("\n");

  // ── User message ──────────────────────────────────────────────────────────
  const user = [
    "════════════════ ARTICLE METADATA ════════════════",
    `File   : ${params.sourceFilePath}`,
    `Category: ${category}`,
    `Tags   : ${JSON.stringify(sourceTags)}`,
    "",
    "════════════════ GENERATION REQUEST ════════════════",
    `Question types requested : ${JSON.stringify(types)}`,
    `Total questions requested : ${g.questionCount}`,
    `Temperature setting       : ${g.temperature} (you should still produce diverse questions)`,
    "",
    "Before generating, mentally outline the key concepts in the article:",
    "- What are the main topics / arguments?",
    "- What definitions or facts are stated explicitly?",
    "- What relationships (cause-effect, comparison, sequence) exist?",
    "- What would a student most need to remember from this article?",
    "Use this mental outline to ensure full topic COVERAGE across your questions.",
    "",
    "════════════════ ARTICLE CONTENT ════════════════",
    params.markdown,
    "",
    "════════════════ NOW OUTPUT JSON ════════════════",
    "Output your JSON array of questions below. Remember: raw JSON only, no other text.",
  ].join("\n");

  return { system, user };
}


// ---------------------------------------------------------------------------
// Response parsing
// ---------------------------------------------------------------------------

/**
 * Fallback parser for providers that force stream: true and return SSE data
 * chunks instead of a single JSON response.
 */
function parseSseResponse(text: string): any {
  let content = "";
  const lines = text.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("data:") && trimmed !== "data: [DONE]") {
      try {
        const jsonStr = trimmed.slice(5).trim();
        const chunk = JSON.parse(jsonStr);
        const delta = chunk.choices?.[0]?.delta?.content;
        if (delta) content += delta;
      } catch (e) {
        // ignore malformed chunks
      }
    }
  }
  return { choices: [{ message: { content } }] };
}

function extractAssistantContent(resp: any): string | null {
  const content = resp?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const texts = content
      .map((p: any) =>
        typeof p === "string" ? p : typeof p?.text === "string" ? p.text : "",
      )
      .filter((t: string) => t);
    if (texts.length) return texts.join("\n");
  }
  return null;
}

function stripCodeFences(s: string): string | null {
  const trimmed = s.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  if (fence) return fence[1].trim();
  return null;
}

/**
 * Extract the first complete JSON object or array from a string.
 * Handles cases where the model prefixes its response with conversational
 * text (e.g. "好的，这是题目：{...}").
 *
 * Strategy: find the first '{' or '[', then walk forward counting
 * braces/brackets to find the matching close.
 */
function extractJsonSubstring(s: string): string | null {
  const trimmed = s.trim();

  // Fast path: already starts with { or [
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return trimmed;

  // Find first JSON-looking token
  const start = trimmed.search(/[{[]/);
  if (start === -1) return null;

  const opener = trimmed[start];
  const closer = opener === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escape = false;

  for (let i = start; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (escape) { escape = false; continue; }
    if (ch === "\\" && inString) { escape = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === opener) depth++;
    else if (ch === closer) {
      depth--;
      if (depth === 0) return trimmed.slice(start, i + 1);
    }
  }

  // No complete JSON found — return the substring from start to end as best-effort
  return trimmed.slice(start);
}

function parseQuestionsFromJson(
  rawJson: string,
  ctx: {
    providerId: ProviderId;
    model: string;
    defaultCategory: string;
    defaultTags: string[];
    sourceFilePath: string;
    warnings: string[];
  },
): Question[] {
  let root: unknown;
  try {
    root = JSON.parse(rawJson);
  } catch (e) {
    throw new Error(`Failed to parse questions JSON: ${String(e)}`);
  }

  // ── Case 1: bare array  →  [{...}, {...}]
  if (Array.isArray(root)) {
    ctx.warnings.push("Provider returned a bare array instead of {\"questions\":[...]}. Parsing anyway.");
    return root
      .map((item) => coerceQuestion(item, ctx))
      .filter((q): q is Question => q !== null);
  }

  // ── Must be a non-null object from here ──
  if (!root || typeof root !== "object") {
    throw new Error(
      `Provider JSON is not an object or array. Got: ${typeof root}. Raw: ${rawJson.slice(0, 100)}`,
    );
  }

  const obj = root as Record<string, unknown>;

  // ── Case 2: standard wrapper  →  { "questions": [...] }
  if (Array.isArray(obj.questions)) {
    return obj.questions
      .map((item) => coerceQuestion(item, ctx))
      .filter((q): q is Question => q !== null);
  }

  // ── Case 3: alternative wrapper keys some models use
  //    e.g. { "data": [...] }  { "items": [...] }  { "results": [...] }  { "quiz": [...] }
  const FALLBACK_KEYS = ["data", "items", "results", "quiz", "questions_list", "questions_array"];
  for (const key of FALLBACK_KEYS) {
    if (Array.isArray(obj[key])) {
      ctx.warnings.push(`Provider used "${key}" instead of "questions" as the array field. Parsing anyway.`);
      return (obj[key] as unknown[])
        .map((item) => coerceQuestion(item, ctx))
        .filter((q): q is Question => q !== null);
    }
  }

  // ── Case 4: object has a single array-valued key → use it
  const arrayKeys = Object.keys(obj).filter((k) => Array.isArray(obj[k]));
  if (arrayKeys.length === 1) {
    ctx.warnings.push(`Provider used "${arrayKeys[0]}" as the array field. Parsing anyway.`);
    return (obj[arrayKeys[0]] as unknown[])
      .map((item) => coerceQuestion(item, ctx))
      .filter((q): q is Question => q !== null);
  }

  // ── Case 5: the root object IS a single question (type field present)
  if (typeof obj.type === "string") {
    ctx.warnings.push("Provider returned a single question object instead of an array. Wrapping it.");
    const q = coerceQuestion(obj, ctx);
    return q ? [q] : [];
  }

  throw new Error(
    `Provider JSON missing "questions" array. Keys found: [${Object.keys(obj).join(", ")}]`,
  );
}


function coerceQuestion(
  item: unknown,
  ctx: {
    providerId: ProviderId;
    model: string;
    defaultCategory: string;
    defaultTags: string[];
    sourceFilePath: string;
    warnings: string[];
  },
): Question | null {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    ctx.warnings.push("Skipped non-object question item.");
    return null;
  }

  const obj = item as Record<string, unknown>;
  let type = typeof obj.type === "string" ? (obj.type.trim() as QuestionType) : "mcq";

  // Auto-detect "dumb QA" format: AI returned { question: "...", answer: "..." } without type or choices
  if (
    type === "mcq" &&
    !obj.choices &&
    !obj.options &&
    (obj.question || obj.stem) &&
    (obj.answer || obj.answers)
  ) {
    type = "qa";
  }

  const createdAt =
    typeof obj.createdAt === "number" && Number.isFinite(obj.createdAt)
      ? obj.createdAt
      : Date.now();

  const category =
    typeof obj.category === "string" && obj.category.trim()
      ? normalizeCategory(obj.category, { outputSeparator: "/" })
      : normalizeCategory(ctx.defaultCategory, { outputSeparator: "/" }) ||
        "Uncategorized";

  const tags = normalizeTags([
    ...ctx.defaultTags,
    ...(Array.isArray(obj.tags)
      ? obj.tags.filter((t) => typeof t === "string")
      : []),
  ]);

  const sourceRaw = obj.source;
  const source =
    sourceRaw && typeof sourceRaw === "object" && !Array.isArray(sourceRaw)
      ? {
          filePath:
            typeof (sourceRaw as any).filePath === "string" &&
            (sourceRaw as any).filePath.trim()
              ? String((sourceRaw as any).filePath).trim()
              : ctx.sourceFilePath,
          heading:
            typeof (sourceRaw as any).heading === "string"
              ? String((sourceRaw as any).heading).trim()
              : undefined,
          quote:
            typeof (sourceRaw as any).quote === "string"
              ? String((sourceRaw as any).quote).trim()
              : undefined,
        }
      : { filePath: ctx.sourceFilePath };

  const providedId = typeof obj.id === "string" ? obj.id.trim() : "";
  const id =
    providedId ||
    makeStableId([
      source.filePath ?? "",
      source.heading ?? "",
      category,
      type,
      type === "mcq" ? String(obj.stem ?? "") : JSON.stringify(obj),
    ]);

  const meta = { origin: "ai", providerId: ctx.providerId, model: ctx.model };
  const explanation =
    typeof obj.explanation === "string" ? obj.explanation.trim() : undefined;

  // --- MCQ ---
  if (type === "mcq") {
    // Tolerant field extraction
    const stemRaw = obj.stem ?? obj.question;
    const stem = typeof stemRaw === "string" ? stemRaw.trim() : "";

    const choicesArray = Array.isArray(obj.choices)
      ? obj.choices
      : Array.isArray(obj.options)
        ? obj.options
        : [];
    const choices = choicesArray
      .map((c: unknown) => (typeof c === "string" ? c.trim() : ""))
      .filter((c: string) => c.length > 0);

    let correctRaw: unknown[] = [];
    const cIdxRaw = obj.correctChoiceIdx ?? obj.correctChoice ?? obj.answer ?? obj.correctAnswer;
    if (Array.isArray(cIdxRaw)) {
      correctRaw = cIdxRaw;
    } else if (typeof cIdxRaw === "number") {
      correctRaw = [cIdxRaw];
    } else if (typeof cIdxRaw === "string") {
      const parsed = parseInt(cIdxRaw, 10);
      if (!isNaN(parsed)) {
        correctRaw = [parsed];
      } else {
        // Maybe they returned the exact text of the choice?
        const matchIdx = choices.findIndex((c) => c === cIdxRaw.trim());
        if (matchIdx !== -1) correctRaw = [matchIdx];
      }
    }

    const correctIdx = Array.from(
      new Set(
        correctRaw
          .filter((n: unknown) => typeof n === "number" && Number.isFinite(n))
          .map((n: number) => Math.trunc(n)),
      ),
    ).sort((a, b) => a - b) as number[];

    // Detailed warnings for missing fields
    if (!stem) {
      ctx.warnings.push(`Skipped invalid MCQ (missing 'stem' or 'question'). id=${id}`);
      return null;
    }
    if (choices.length < 2) {
      ctx.warnings.push(`Skipped invalid MCQ (need >=2 choices, got ${choices.length}). id=${id}`);
      return null;
    }
    if (correctIdx.length < 1) {
      ctx.warnings.push(`Skipped invalid MCQ (missing or invalid 'correctChoiceIdx'). id=${id} json=${JSON.stringify(obj)}`);
      return null;
    }
    for (const idx of correctIdx) {
      if (idx < 0 || idx >= choices.length) {
        ctx.warnings.push(`Skipped MCQ with out-of-range correctIdx. id=${id}`);
        return null;
      }
    }

    return {
      id, type: "mcq", stem, choices, correctChoiceIdx: correctIdx,
      explanation, category, tags, createdAt, source, meta,
    } as Question;
  }

  // --- CLOZE ---
  if (type === "cloze") {
    const text = typeof obj.text === "string" ? obj.text.trim() : "";
    const answers = Array.isArray(obj.answers)
      ? obj.answers.filter((a: unknown) => typeof a === "string").map((a: string) => a.trim()).filter(Boolean)
      : [];
    if (!text || answers.length === 0) {
      ctx.warnings.push(`Skipped invalid cloze (missing text/answers). id=${id}`);
      return null;
    }
    return { id, type: "cloze", text, answers, explanation, category, tags, createdAt, source, meta } as Question;
  }

  // --- QA ---
  if (type === "qa") {
    const question = (typeof obj.question === "string" ? obj.question : typeof obj.stem === "string" ? obj.stem : "").trim();
    
    let answersArray: unknown[] = [];
    const ansRaw = obj.answers ?? obj.answer ?? obj.correctAnswer;
    if (Array.isArray(ansRaw)) {
      answersArray = ansRaw;
    } else if (typeof ansRaw === "string" || typeof ansRaw === "number") {
      answersArray = [String(ansRaw)];
    }

    const answers = answersArray
      .filter((a: unknown) => typeof a === "string")
      .map((a: string) => a.trim())
      .filter(Boolean);

    if (!question || answers.length === 0) {
      ctx.warnings.push(`Skipped invalid QA (missing question/answers). id=${id} json=${JSON.stringify(obj)}`);
      return null;
    }
    return { id, type: "qa", question, answers, explanation, category, tags, createdAt, source, meta } as Question;
  }

  // --- TF ---
  if (type === "tf") {
    const statementRaw = obj.statement ?? obj.question ?? obj.stem;
    const statement = typeof statementRaw === "string" ? statementRaw.trim() : "";
    
    let answer: boolean | null = null;
    const ansRaw = obj.answer ?? obj.correctAnswer;
    if (typeof ansRaw === "boolean") {
      answer = ansRaw;
    } else if (typeof ansRaw === "string") {
      const lower = ansRaw.toLowerCase();
      if (lower === "true" || lower === "yes" || lower === "correct") answer = true;
      if (lower === "false" || lower === "no" || lower === "incorrect") answer = false;
    }

    if (!statement || answer === null) {
      ctx.warnings.push(`Skipped invalid TF (missing statement/answer). id=${id} json=${JSON.stringify(obj)}`);
      return null;
    }
    return { id, type: "tf", statement, answer, explanation, category, tags, createdAt, source, meta } as Question;
  }

  ctx.warnings.push(`Skipped unsupported question type: ${String(type)} (id=${id})`);
  return null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function normalizeBaseUrl(baseUrl: string): string {
  const s = (baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!s) throw new Error("Provider baseUrl is empty.");
  return s;
}
