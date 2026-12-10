const assert = require("node:assert/strict");
const { test } = require("node:test");
const { parseTitle, titleInput } = require("../dist/chat-title");

test("only a bounded Unicode excerpt of the user's message is used for title prompts", () => {
  assert.equal(titleInput(" \n\t "), "");
  assert.equal(titleInput("     排查登录问题  \n"), "排查登录问题");
  assert.equal(titleInput("中".repeat(1999) + "😀后面"), "中".repeat(1999) + "😀");
});

test("automatic titles are normalized to one line of bounded plain text", () => {
  assert.equal(parseTitle("\n# 标题：『登录异常』\n补充说明"), "『登录异常』");
  assert.equal(parseTitle("Title: \"Fix   login\"\nComment"), "Fix login");
  assert.equal(parseTitle("修复\u202e登录\u0000问题"), "修复 登录 问题");
  assert.equal(parseTitle("中".repeat(69) + "😀尾部"), "中".repeat(69) + "😀");
  assert.equal(parseTitle("\n```\nExample\n```"), undefined);
  assert.equal(parseTitle("  —  "), undefined);
  assert.equal(parseTitle("\n \t"), undefined);
});
