import { describe, expect, it } from "vitest";
import { formattedReplyWidth, isFormattedReply, splitReplyBlocks } from "./formatted-reply";

describe("isFormattedReply", () => {
  it.each([
    ["a bullet list", "Three things:\n- Acme\n- Priya"],
    ["a numbered list", "1. Acme wants the invoice"],
    ["a heading", "## By sender\nAcme wrote twice."],
    ["a code fence", "The filter:\n```js\nmail.filter(Boolean)\n```"],
    ["a quote", "> I archived 31 newsletters."],
    ["a table", "| Sender | Emails |\n| --- | ---: |\n| Acme | 4 |"],
  ])("treats %s as formatted", (_label, text) => {
    expect(isFormattedReply(text)).toBe(true);
  });

  it.each([
    ["a chat line", "Done. I will look every morning at 8."],
    ["two paragraphs", "Done.\n\nI will write here when something needs you."],
    ["a dash inside a sentence", "Acme - the invoice - is due Friday."],
    ["a pipe inside a sentence", "Pick red | blue"],
    ["a hashtag", "#launch went well"],
    ["a number that starts a line", "2024 was a good year."],
  ])("keeps %s as a chat line", (_label, text) => {
    expect(isFormattedReply(text)).toBe(false);
  });
});

describe("splitReplyBlocks", () => {
  it("keeps explicitly marked single-column and empty rows in their card", () => {
    const text = "| 名称 |\n| --- |\n| 郑州 |\n| |";
    expect(splitReplyBlocks(text)).toEqual([{ kind: "table", text }]);
  });

  it("uses original CRLF offsets and keeps reference definitions and thinking blocks together", () => {
    const rows = "| A | B |\r\n| 1 | ![plot](/w/plot.png) |";
    const image = "![after](/w/after.png)";
    const text = "结果\r\n\r\n" + rows + "\r\n\r\n" + image;
    expect(splitReplyBlocks(text)).toEqual([
      { kind: "prose", text: "结果" },
      { kind: "table", text: rows, sourceOffset: text.indexOf(rows) },
      { kind: "prose", text: image, sourceOffset: text.indexOf(image) },
    ]);
    for (const document of ["<think>\n\n" + rows + "\n\n</think>\n\n" + text, text + "\n\n[ref]: /w/map.png"]) {
      expect(splitReplyBlocks(document)).toEqual([{ kind: "table", text: document }]);
    }
  });
  it("gives bare, dividerless rows a wide table card, with their source untouched", () => {
    const rows = "城市 | 温度\n郑州 | 20\n北京 | 16";
    const text = "温度记录\n" + rows + "\n以上是读数。";
    expect(isFormattedReply(text)).toBe(true);
    expect(formattedReplyWidth(text)).toContain("chat-wide");
    expect(splitReplyBlocks(text)).toEqual([
      { kind: "prose", text: "温度记录" }, { kind: "table", text: rows }, { kind: "prose", text: "以上是读数。" },
    ]);
  });
  const table = "| Sender | Emails |\n|---|---:|\n| Acme | 4 |\n| Priya | 2 |";

  it("keeps a reply with no table as one prose block", () => {
    expect(splitReplyBlocks("Hello\n\n- one\n- two")).toEqual([{ kind: "prose", text: "Hello\n\n- one\n- two" }]);
  });

  it("lifts each table out between the prose around it, with the heading above it kept in the prose", () => {
    const text = `Here is the summary.\n\n## By sender\n${table}\n\nWant me to reply?`;
    expect(splitReplyBlocks(text)).toEqual([
      { kind: "prose", text: "Here is the summary.\n\n## By sender" },
      { kind: "table", text: table },
      { kind: "prose", text: "Want me to reply?" },
    ]);
  });

  it("returns a reply that is only a table as one table block, and splits two tables apart", () => {
    expect(splitReplyBlocks(table)).toEqual([{ kind: "table", text: table }]);
    expect(splitReplyBlocks(`${table}\n\n${table}`).map((block) => block.kind)).toEqual(["table", "table"]);
  });

  it("never counts pipes inside a code fence, and needs a delimiter row under the first line", () => {
    const fenced = "```md\n| a | b |\n|---|---|\n```";
    expect(splitReplyBlocks(fenced)).toEqual([{ kind: "prose", text: fenced }]);
    expect(splitReplyBlocks("| just | pipes |\nno delimiter")).toEqual([{ kind: "prose", text: "| just | pipes |\nno delimiter" }]);
  });
});
