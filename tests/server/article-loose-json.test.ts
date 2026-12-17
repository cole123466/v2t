import { describe, expect, it } from "vitest";
import { looseJsonBody } from "@/server/article";

function parse<T = Record<string, unknown>>(raw: string): T {
  return JSON.parse(looseJsonBody(raw)) as T;
}

describe("looseJsonBody 缺逗号修复", () => {
  it("sections 数组结束后直接跟 mindMap（线上 426e03a6 同型）", () => {
    const out = parse<{
      title: string;
      sections: Array<{ id: string }>;
      mindMap: Array<{ t: string }>;
    }>('{"title":"T","sections":[{"id":"s1","title":"A","summary":"x"}]\n    "mindMap":[{"t":"m"}]}');
    expect(out.title).toBe("T");
    expect(out.sections).toHaveLength(1);
    expect(out.mindMap).toEqual([{ t: "m" }]);
  });

  it("对象属性之间漏逗号（此前会被引号修复二次焊死）", () => {
    const out = parse<{ sections: Array<{ id: string; title: string; summary: string }> }>(
      '{"title":"T","sections":[{"id":"s1","title":"A"\n        "summary":"第一章的内容"}]}',
    );
    expect(out.sections[0].title).toBe("A");
    expect(out.sections[0].summary).toBe("第一章的内容");
  });

  it("数值/布尔值之后漏逗号", () => {
    expect(parse('{"a": 12\n"b": "c"}')).toEqual({ a: 12, b: "c" });
    expect(parse('{"a": true\n"b": 1}')).toEqual({ a: true, b: 1 });
  });

  it("合法 JSON 原样通过，不插入多余逗号", () => {
    const src = '{"a":"x","b":{"c":1},"d":[2,3],"e":true}';
    expect(parse(src)).toEqual(JSON.parse(src));
  });

  it("冒号后的引号是值不是 key，不插逗号", () => {
    expect(parse('{"a": "x"}')).toEqual({ a: "x" });
    expect(parse('{"a" : "x"}')).toEqual({ a: "x" });
  });

  it("字符串内部形如缺逗号的内容不受影响", () => {
    const out = parse<{ a: string; b: number }>('{"a":"he said ] \\"mid\\" then","b":1}');
    expect(out.a).toBe('he said ] "mid" then');
    expect(out.b).toBe(1);
  });

  it("key 内含未转义引号时不插逗号（只靠引号修复收口，不改坏字段名）", () => {
    // 审查确认缺陷：{"x":0,"a"b"c":1} 曾被插成 {"x":0,"a"b,"c":1}，字段名被静默篡改
    const out = parse<{ x: number }>('{ "x":0,"a"b"c":1 }');
    expect(out.x).toBe(0);
    expect(Object.keys(out)).toContain('a"b"c');
  });

  it("true/false/null 之后漏逗号仍正常补", () => {
    expect(parse('{"a": null\n"b": 2}')).toEqual({ a: null, b: 2 });
    expect(parse('{"a": false\n"b": 2}')).toEqual({ a: false, b: 2 });
  });

  it("端到端：围栏 + 前后杂文 + 缺逗号", () => {
    const raw = [
      "好的，以下是提纲：",
      "```json",
      '{"title":"视频拆解","sections":[{"id":"s1","title":"开篇"}]\n"mindMap":[]}',
      "```",
      "如有问题请告知。",
    ].join("\n");
    const out = parse<{ title: string; mindMap: unknown[] }>(raw);
    expect(out.title).toBe("视频拆解");
    expect(out.mindMap).toEqual([]);
  });
});

describe("looseJsonBody 数组缺逗号与内容回归（#108 / #110）", () => {
  it("sections 数组元素之间漏逗号（}{）仍能解析出全部元素", () => {
    // #108 真实 trace 未随票附上，使用票内最小复现形态并带完整字段
    const out = parse<{
      title: string;
      sections: Array<{ id: string; title: string; summary: string }>;
      mindMap: unknown[];
    }>(
      '{"title":"T","sections":[{"id":"s1","title":"第一章","summary":"要点一"}{"id":"s2","title":"第二章","summary":"要点二"}],"mindMap":[]}',
    );
    expect(out.title).toBe("T");
    expect(out.mindMap).toEqual([]);
    expect(out.sections).toEqual([
      { id: "s1", title: "第一章", summary: "要点一" },
      { id: "s2", title: "第二章", summary: "要点二" },
    ]);
  });

  it("不往正文插逗号：标签内未转义引号只补转义", () => {
    const out = parse<{ tags: string[] }>('{"tags":["关键词"AI""]}');
    expect(out.tags).toEqual(['关键词"AI"']);
  });

  it("正文含形似 JSON 边界的字符时内容保持完整", () => {
    const out = parse<{ text: string; note: string }>(
      '{"text":"前文}{后文，仍是一段","note":"a, b"}',
    );
    expect(out).toEqual({ text: "前文}{后文，仍是一段", note: "a, b" });
  });
});

describe("looseJsonBody 合同边界（jsonrepair golden）", () => {
  it("未转义内引号：补转义后正文完整保留", () => {
    const raw = '{"text":"他说的"配置外置化"就是这个意思","id":"s1"}';
    expect(parse(raw)).toEqual({ text: '他说的"配置外置化"就是这个意思', id: "s1" });
    expect(looseJsonBody(raw)).toContain('\\"配置外置化\\"');
  });

  it("相邻字符串：带 + 的连接被合并，数组内缺逗号拆成两项", () => {
    expect(parse('{"text":"a" + "b"}')).toEqual({ text: "ab" });
    expect(parse('{"items":["a" "b"]}')).toEqual({ items: ["a", "b"] });
  });

  it("注释样式文本：结构注释被移除，畸形字符串中的注释样本文本会被拆开", () => {
    expect(parse('{"a":"foo",/*hello*/"b":"bar"}')).toEqual({ a: "foo", b: "bar" });
    expect(parse('{"a":["abc,/*comment*/"def"]}')).toEqual({ a: ["abc", "def"] });
  });

  it("单引号与尾随逗号", () => {
    expect(parse("{'a':1,'b':[2,3,],}")).toEqual({ a: 1, b: [2, 3] });
  });
});
