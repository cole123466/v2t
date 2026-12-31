import { readFileSync } from "node:fs";
import path from "node:path";
import { looseJsonBody, type Article, type ArticleBlock } from "./article";
import type { Transcript, TranscriptSegment } from "./asr";
import { getDataDir } from "./config";
import { errorFields, logWarn } from "./log";

/** 一条术语替换规则：把 ASR/模型误识片段 wrong 统一为正词 canonical */
export interface TermRule {
  canonical: string;
  wrong: string;
}

/** 文章中命中的一处疑似术语误写 */
export interface TermOccurrence {
  wrong: string;
  canonical: string;
  /** 章节序号，从 1 起 */
  sectionNo: number;
  /** 块序号、文本序号与命中区间，供精确替换（不波及其他未确认的同词） */
  blockNo: number;
  textNo: number;
  start: number;
  end: number;
  /** 误写所在的句子片段，供 LLM 结合语境判定 */
  context: string;
}

/** 转写段中命中的一处疑似术语误写 */
export interface TranscriptTermHit {
  wrong: string;
  canonical: string;
  /** 与 sectionNo 同值，复用 terminologyVerifyPrompt */
  sectionNo: number;
  segmentNo: number;
  start: number;
  end: number;
  context: string;
}

const BACKTICK = /`([^`]+)`/g;
const SENTENCE_BREAKS = "。！？；!?;\n";
const CITE_TOKEN = /\[\[[tf]\d{2,}\]\]/g;

/** 默认从运行数据目录读取术语表；可用 TERMINOLOGY_GLOSSARY_FILE 覆盖 */
export function glossaryPath(): string {
  return process.env.TERMINOLOGY_GLOSSARY_FILE?.trim() || path.join(getDataDir(), "fgo-asr-glossary.md");
}

/**
 * 解析 markdown 术语表：每行「| 正词 | `误识1`、`误识2` | 说明 |」。
 * 返回按误识片段长度降序排列的规则，便于最长匹配。
 */
export function parseGlossary(markdown: string): TermRule[] {
  const rules: TermRule[] = [];
  const seen = new Set<string>();
  for (const line of markdown.split(/\r?\n/)) {
    const cols = line.split("|").map((c) => c.trim());
    if (cols.length < 4) continue;
    const canonical = cols[1].replace(/`/g, "").trim();
    if (!canonical || canonical === "正词") continue;
    for (const m of cols[2].matchAll(BACKTICK)) {
      const wrong = m[1].trim();
      if (!wrong || wrong === canonical) continue;
      const key = canonical + "\0" + wrong;
      if (seen.has(key)) continue;
      seen.add(key);
      rules.push({ canonical, wrong });
    }
  }
  return rules.sort((a, b) => b.wrong.length - a.wrong.length);
}

/** 启动时读取一次术语表；文件不存在时返回空规则。修改文件后需重启服务生效。 */
export function loadGlossary(filePath: string = glossaryPath()): TermRule[] {
  try {
    // 运行时数据目录在部署时可能变化，显式告知打包器不要追踪该路径
    return parseGlossary(readFileSync(/*turbopackIgnore: true*/ filePath, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      logWarn("terminology glossary load failed", { path: filePath, ...errorFields(err) });
    }
    return [];
  }
}

/** 去重后的标准词写法，用于提示词约束（按长度降序，保留文件原有分组顺序） */
export function canonicalTerms(rules: TermRule[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of rules) {
    if (seen.has(r.canonical)) continue;
    seen.add(r.canonical);
    out.push(r.canonical);
  }
  return out;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface CompiledRules {
  regex: RegExp;
  map: Map<string, string>;
}

function compile(rules: TermRule[]): CompiledRules | null {
  const sorted = rules
    .filter((r) => r.wrong && r.canonical && r.wrong !== r.canonical)
    .sort((a, b) => b.wrong.length - a.wrong.length || a.wrong.localeCompare(b.wrong));
  if (sorted.length === 0) return null;
  const map = new Map(sorted.map((r) => [r.wrong, r.canonical]));
  return { regex: new RegExp(sorted.map((r) => escapeRegExp(r.wrong)).join("|"), "g"), map };
}

function replaceCompiled(text: string, compiled: CompiledRules): { text: string; count: number } {
  let count = 0;
  const out = text.replace(compiled.regex, (matched) => {
    count += 1;
    return compiled.map.get(matched) ?? matched;
  });
  return { text: out, count };
}

/** 单遍最长匹配替换：替换结果不会被二次扫描，避免连锁误改 */
export function applyTerminology(text: string, rules: TermRule[]): { text: string; count: number } {
  const compiled = compile(rules);
  if (!compiled || !text) return { text, count: 0 };
  return replaceCompiled(text, compiled);
}

function sentenceAround(text: string, pos: number): string {
  let start = 0;
  for (let i = pos - 1; i >= 0; i--) {
    if (SENTENCE_BREAKS.includes(text[i])) {
      start = i + 1;
      break;
    }
  }
  let end = text.length;
  for (let i = pos; i < text.length; i++) {
    if (SENTENCE_BREAKS.includes(text[i])) {
      end = i + 1;
      break;
    }
  }
  return text.slice(start, end).replace(CITE_TOKEN, "").replace(/\s+/g, " ").trim().slice(0, 140);
}

/** 扫描转写段中的疑似术语误写，供 LLM 结合语境判定 */
export function scanTranscriptTerminology(
  segments: TranscriptSegment[],
  rules: TermRule[],
): TranscriptTermHit[] {
  const compiled = compile(rules);
  if (!compiled) return [];
  const hits: TranscriptTermHit[] = [];
  segments.forEach((seg, i) => {
    for (const m of seg.text.matchAll(compiled.regex)) {
      const canonical = compiled.map.get(m[0]);
      if (!canonical || m[0] === canonical) continue;
      const start = m.index ?? 0;
      hits.push({
        wrong: m[0],
        canonical,
        sectionNo: i + 1,
        segmentNo: i + 1,
        start,
        end: start + m[0].length,
        context: sentenceAround(seg.text, start),
      });
    }
  });
  return hits;
}

/**
 * 只按确认的命中位置纠正转写段，并在 rawText 保留 ASR 原词。
 * rawText 不进入引用目录与提示词，用于核对与回退，避免误改不可逆。
 */
export function correctTranscript(
  transcript: Transcript,
  hits: TranscriptTermHit[],
  confirmedIndices: number[],
): { transcript: Transcript; count: number } {
  const bySegment = new Map<number, Array<{ start: number; end: number; canonical: string }>>();
  for (const idx of confirmedIndices) {
    const hit = hits[idx];
    if (!hit) continue;
    const list = bySegment.get(hit.segmentNo) ?? [];
    list.push({ start: hit.start, end: hit.end, canonical: hit.canonical });
    bySegment.set(hit.segmentNo, list);
  }
  if (bySegment.size === 0) return { transcript, count: 0 };
  let count = 0;
  const segments = transcript.segments.map((seg, si) => {
    const list = bySegment.get(si + 1);
    if (!list) return seg;
    let out = seg.text;
    for (const r of list.sort((a, b) => b.start - a.start)) {
      out = out.slice(0, r.start) + r.canonical + out.slice(r.end);
      count += 1;
    }
    return { ...seg, text: out, rawText: seg.rawText ?? seg.text };
  });
  return { transcript: count > 0 ? { ...transcript, segments } : transcript, count };
}

function blockTexts(block: ArticleBlock): string[] {
  switch (block.type) {
    case "code":
      return []; // 代码/命令是原文，不做术语扫描与替换
    case "paragraph":
    case "quote":
      return [block.text];
    case "figure":
      return block.caption ? [block.caption] : [];
    case "list":
      return block.items;
    case "table":
      return [
        ...(block.caption ? [block.caption] : []),
        ...block.header,
        ...block.rows.flat(),
      ];
  }
}

/** 按与 blockTexts 完全相同的自然顺序映射块内文本（含参差行宽） */
function mapBlockTexts(block: ArticleBlock, fn: (text: string, textNo: number) => string): ArticleBlock {
  switch (block.type) {
    case "code":
      return block;
    case "paragraph":
    case "quote":
      return { ...block, text: fn(block.text, 0) };
    case "figure":
      return block.caption === undefined ? block : { ...block, caption: fn(block.caption, 0) };
    case "list":
      return { ...block, items: block.items.map(fn) };
    case "table": {
      let cursor = block.caption === undefined ? 0 : 1;
      return {
        ...block,
        ...(block.caption === undefined ? {} : { caption: fn(block.caption, 0) }),
        header: block.header.map((text) => fn(text, cursor++)),
        rows: block.rows.map((row) => row.map((text) => fn(text, cursor++))),
      };
    }
  }
}

/** 扫描文章正文中的疑似术语误写（跳过代码块与引用编号） */
export function scanArticleTerminology(article: Article, rules: TermRule[]): TermOccurrence[] {
  const compiled = compile(rules);
  if (!compiled) return [];
  const occurrences: TermOccurrence[] = [];
  article.sections.forEach((section, si) => {
    section.blocks.forEach((block, bi) => {
      blockTexts(block).forEach((text, ti) => {
        for (const m of text.matchAll(compiled.regex)) {
          const canonical = compiled.map.get(m[0]);
          if (!canonical || m[0] === canonical) continue;
          const start = m.index ?? 0;
          occurrences.push({
            wrong: m[0],
            canonical,
            sectionNo: si + 1,
            blockNo: bi,
            textNo: ti,
            start,
            end: start + m[0].length,
            context: sentenceAround(text, start),
          });
        }
      });
    });
  });
  return occurrences;
}

/** 只替换 LLM 确认的命中位置；同一词在别处被判为合理的语境保持原样 */
export function replaceConfirmedOccurrences(
  article: Article,
  occurrences: TermOccurrence[],
  confirmedIndices: number[],
): { article: Article; count: number } {
  const byText = new Map<string, Array<{ start: number; end: number; canonical: string }>>();
  for (const idx of confirmedIndices) {
    const o = occurrences[idx];
    if (!o) continue;
    const key = `${o.sectionNo}:${o.blockNo}:${o.textNo}`;
    const list = byText.get(key) ?? [];
    list.push({ start: o.start, end: o.end, canonical: o.canonical });
    byText.set(key, list);
  }
  let count = 0;
  const sections = article.sections.map((section, si) => ({
    ...section,
    blocks: section.blocks.map((block, bi) => {
      const prefix = `${si + 1}:${bi}:`;
      if (![...byText.keys()].some((k) => k.startsWith(prefix))) return block;
      return mapBlockTexts(block, (text, ti) => {
        const list = byText.get(prefix + ti);
        if (!list) return text;
        let out = text;
        // 从后往前替换，前面的命中区间不受影响
        for (const r of list.sort((a, b) => b.start - a.start)) {
          out = out.slice(0, r.start) + r.canonical + out.slice(r.end);
          count += 1;
        }
        return out;
      });
    }),
  }));
  return { article: count > 0 ? { ...article, sections } : article, count };
}

/** 批量术语核对提示：逐条判断上下文中的疑似误写是否确属错误 */
export function terminologyVerifyPrompt(
  items: Array<Pick<TermOccurrence, "sectionNo" | "wrong" | "canonical" | "context">>,
): string {
  return [
    "逐条判断下面文章中的用词是否是术语/专名误写。只依据上下文判断，不引入外部知识。",
    "verdict 取值：error（确属误写，应改为给定正词）/ ok（语境中合理，保留原文）。",
    "",
    ...items.map(
      (x, i) =>
        `${i}. 第 ${x.sectionNo} 章片段：「${x.context}」中的「${x.wrong}」是否应为「${x.canonical}」？`,
    ),
    "",
    '只输出 JSON：{"results":[{"i":0,"verdict":"error","reason":"一句话理由"}]}，i 与上面的序号一致，每条都要给。',
  ].join("\n");
}

function parseIndex(value: unknown): number {
  if (typeof value === "number") return Number.isInteger(value) ? value : -1;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
  return -1;
}

/** 解析核对结果；解析失败/条目缺失/非法索引一律按 ok，宁可漏判不可误伤正文 */
export function parseTerminologyVerdicts(raw: string, count: number): number[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(looseJsonBody(raw));
  } catch {
    return [];
  }
  const list = Array.isArray(parsed) ? parsed : (parsed as { results?: unknown } | null)?.results;
  if (!Array.isArray(list)) return [];
  const errors = new Set<number>();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const index = parseIndex(rec.i ?? rec.index);
    if (index < 0 || index >= count) continue;
    if (String(rec.verdict ?? "").toLowerCase() === "error") errors.add(index);
  }
  return [...errors].sort((a, b) => a - b);
}
