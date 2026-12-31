import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildCatalog, type Article } from "@/server/article";
import { ArticleService, ArticleStore } from "@/server/articles";
import { openDb, type Db } from "@/server/db";
import type { LLMMessage, LLMProvider } from "@/server/generations";
import {
  applyTerminology,
  canonicalTerms,
  correctTranscript,
  loadGlossary,
  parseGlossary,
  parseTerminologyVerdicts,
  replaceConfirmedOccurrences,
  scanArticleTerminology,
  scanTranscriptTerminology,
  terminologyVerifyPrompt,
  type TermRule,
} from "@/server/terminology";

const RULES: TermRule[] = [
  { canonical: "宝具", wrong: "保级" },
  { canonical: "礼装", wrong: "李庄" },
  { canonical: "这张礼装", wrong: "浙江李庄" },
  { canonical: "舒服", wrong: "修复" },
];

let dir: string;
let db: Db;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "v2t-terminology-"));
  db = openDb(path.join(dir, "test.db"));
});

afterAll(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

function makeArticle(text: string): Article {
  return {
    title: "测试文章",
    sections: [
      {
        id: "s1",
        title: "第一章",
        blocks: [
          { type: "paragraph", text },
          { type: "code", text: "保级 李庄" },
        ],
      },
    ],
    mindMap: [],
    limitations: [],
  };
}

describe("术语表解析与前置纠错", () => {
  it("解析 markdown 表格并保留最长匹配顺序", () => {
    const rules = parseGlossary([
      "# 术语表",
      "| 正词 | ASR 误识片段 | 说明 |",
      "| --- | --- | --- |",
      "| 宝具 | `保级`、`保质` | 近音 |",
      "| 礼装 | `李庄` | 同音 |",
      "| 这张礼装 | `浙江李庄` | 近音 |",
    ].join("\n"));
    expect(rules).toEqual([
      { canonical: "这张礼装", wrong: "浙江李庄" },
      { canonical: "宝具", wrong: "保级" },
      { canonical: "宝具", wrong: "保质" },
      { canonical: "礼装", wrong: "李庄" },
    ]);
    expect(canonicalTerms(rules)).toEqual(["这张礼装", "宝具", "礼装"]);
  });

  it("loadGlossary 从给定文件读取规则；缺失时返回空规则", async () => {
    const file = path.join(dir, "glossary.md");
    await writeFile(
      file,
      [
        "| 正词 | ASR 误识片段 | 说明 |",
        "| --- | --- | --- |",
        "| 宝具 | `保级` | 近音 |",
      ].join("\n"),
      "utf8",
    );
    expect(loadGlossary(file)).toEqual([{ canonical: "宝具", wrong: "保级" }]);
    expect(loadGlossary(path.join(dir, "missing-glossary.md"))).toEqual([]);
  });

  it("最长匹配优先且单遍替换不连锁误改", () => {
    expect(applyTerminology("先出浙江李庄，再带李庄上保级", RULES)).toEqual({
      text: "先出这张礼装，再带礼装上宝具",
      count: 3,
    });
  });

  it("仅按 LLM 确认的命中位置纠错，rawText 保留 ASR 原词", () => {
    const transcript = {
      durationSec: 20,
      timestampsMissing: false,
      segments: [
        { start: 1, end: 3, text: "放保级，系统修复了异常" },
        { start: 4, end: 6, text: "这页正常文本" },
      ],
    };
    const hits = scanTranscriptTerminology(transcript.segments, RULES);
    expect(hits.map((h) => [h.wrong, h.canonical, h.segmentNo])).toEqual([
      ["保级", "宝具", 1],
      ["修复", "舒服", 1],
    ]);
    // 仅确认第 0 处（保级 → 宝具），第 1 处（修复）按语境保留
    const result = correctTranscript(transcript, hits, [0]);
    expect(result.count).toBe(1);
    expect(result.transcript.segments[0]).toEqual({
      start: 1,
      end: 3,
      text: "放宝具，系统修复了异常",
      rawText: "放保级，系统修复了异常",
    });
    expect(result.transcript.segments[1]).toBe(transcript.segments[1]);
  });
});

describe("发布前术语核对", () => {
  it("扫描命中带位置与上下文，跳过代码块与引用编号", () => {
    const article = makeArticle("保级 [[t01]] 之后换李庄。");
    const hits = scanArticleTerminology(article, RULES);
    expect(hits.map((h) => [h.wrong, h.canonical, h.sectionNo])).toEqual([
      ["保级", "宝具", 1],
      ["李庄", "礼装", 1],
    ]);
    expect(hits[0].context).not.toContain("[[t01]]");
    expect(hits[0].context).toContain("之后换李庄");
  });

  it("仅替换确认的命中位置，未确认的同词语境保持原样", () => {
    const article = makeArticle("保级伤害高，但这段代码里的保级不动。");
    const hits = scanArticleTerminology(article, RULES);
    expect(hits).toHaveLength(2);
    const result = replaceConfirmedOccurrences(article, hits, [0]);
    expect(result.count).toBe(1);
    expect(result.article.sections[0].blocks[0]).toEqual({
      type: "paragraph",
      text: "宝具伤害高，但这段代码里的保级不动。",
    });
    // 代码块内容保持不变
    expect(result.article.sections[0].blocks[1]).toEqual({
      type: "code",
      text: "保级 李庄",
    });
  });

  it("参差行宽的表格按自然顺序映射，不会错位替换", () => {
    const article: Article = {
      title: "表格测试",
      sections: [
        {
          id: "s1",
          title: "第一章",
          blocks: [
            { type: "paragraph", text: "开头" },
            {
              type: "table",
              caption: "保级说明",
              header: ["名", "值"],
              rows: [["保级", "甲", "李庄"], ["乙"]],
            },
          ],
        },
      ],
      mindMap: [],
      limitations: [],
    };
    const hits = scanArticleTerminology(article, RULES);
    // caption 0, header 1-2, row0 3-5, row1 6
    expect(hits.map((h) => [h.textNo, h.wrong])).toEqual([
      [0, "保级"],
      [3, "保级"],
      [5, "李庄"],
    ]);
    // 只确认 row0 的「保级」（索引 1）
    const result = replaceConfirmedOccurrences(article, hits, [1]);
    expect(result.article.sections[0].blocks[1]).toEqual({
      type: "table",
      caption: "保级说明",
      header: ["名", "值"],
      rows: [["宝具", "甲", "李庄"], ["乙"]],
    });
  });

  it("核对提示与解析：容错 JSON，空串/布尔等脏索引一律按 ok", () => {
    const article = makeArticle("放保级时换李庄");
    const hits = scanArticleTerminology(article, RULES);
    expect(terminologyVerifyPrompt(hits)).toContain("保级");
    expect(terminologyVerifyPrompt(hits)).toContain("宝具");
    expect(parseTerminologyVerdicts("```json\n{\"results\":[{\"i\":0,\"verdict\":\"error\"},{\"i\":1,\"verdict\":\"ok\"}]}\n```", 2)).toEqual([0]);
    expect(parseTerminologyVerdicts('{"results":[{"i":"","verdict":"error"},{"i":false,"verdict":"error"},{"i":1.5,"verdict":"error"}]}', 2)).toEqual([]);
    expect(parseTerminologyVerdicts("不是 JSON", 2)).toEqual([]);
  });

  it("ArticleService 集成：确认误写后修正正文并写入 limitations", async () => {
    const catalog = buildCatalog(
      { durationSec: 30, timestampsMissing: false, segments: [{ start: 0, end: 10, text: "宝具与礼装" }] },
      null,
    );
    const seenSystems: string[] = [];
    const calls: LLMMessage[][] = [];
    const llm: LLMProvider = {
      async generate(messages) {
        calls.push(messages);
        if (messages[0].role === "system") seenSystems.push(String(messages[0].content));
        const text = JSON.stringify(messages);
        if (text.includes("术语校对员")) {
          return JSON.stringify({ results: [{ i: 0, verdict: "error", reason: "FGO 术语" }] });
        }
        if (text.includes("核对员")) {
          return JSON.stringify({ results: [{ i: 0, verdict: "supported", reason: "" }] });
        }
        if (text.includes("设计一篇图文文章的提纲")) {
          return JSON.stringify({
            title: "术语示例",
            sections: [{ id: "s1", title: "第一章", summary: "讲宝具" }],
            mindMap: [{ label: "主题" }],
          });
        }
        return JSON.stringify({
          id: "s1",
          title: "第一章",
          blocks: [{ type: "paragraph", text: "先放保级 [[t01]]，再换李庄。" }],
        });
      },
    };
    const svc = new ArticleService({ store: new ArticleStore(db), llm, glossary: RULES });
    const record = await svc.generate({
      taskId: "task-term-1",
      catalog,
      frameFiles: new Map(),
      detailLevel: "standard",
    });
    expect(record.status).toBe("done");
    expect(record.content?.sections[0].blocks[0]).toEqual({
      type: "paragraph",
      text: "先放宝具 [[t01]]，再换李庄。",
    });
    expect(record.content?.limitations.map((l) => l.text).join()).toContain("保级 → 宝具");
    expect(seenSystems[0]).toContain("术语与专有名词统一使用下列标准写法");
    expect(calls.some((m) => String(m[0].content).includes("术语校对员"))).toBe(true);
  });
});
