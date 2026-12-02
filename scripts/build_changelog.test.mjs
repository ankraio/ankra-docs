import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  buildChangelog,
  mergeEntries,
  parseEntry,
  renderChangelog,
  splitChangelog,
} from "./build_changelog.mjs";

function update(label, headline) {
  return [
    `<Update label="${label}" tags={["Pipelines"]} rss={{ title: "${headline}" }}>`,
    `## ${headline}`,
    "",
    "A sentence about the change.",
    "",
    "[Ankra Pipelines →](/guides/ankra-pipelines)",
    "</Update>",
  ].join("\n");
}

const PAGE = [
  "---",
  'title: "Changelog"',
  "---",
  "",
  "Every change, newest first.",
  "",
  update("2026-12-02", "Newest on the page"),
  "",
  update("2026-11-30", "Older on the page"),
  "",
  '<Update label="August 2026" description="Archive">',
  "# The archive month",
  "</Update>",
  "",
].join("\n");

function entry(name, label, headline) {
  const parsed = parseEntry(name, `${update(label, headline)}\n`);
  assert.deepEqual(parsed.problems, []);
  return { name, block: parsed.block };
}

function labelsAndHeadlines(text) {
  return splitChangelog(text)
    .filter((segment) => segment.kind === "block")
    .map((segment) => `${segment.label} ${segment.lines[1]}`);
}

test("a page with no entry files renders byte for byte", () => {
  assert.equal(renderChangelog(splitChangelog(PAGE)), PAGE);
});

test("an entry lands above the first block that is not newer than it", () => {
  const merged = mergeEntries(splitChangelog(PAGE), [entry("changelog/a.update", "2026-12-01", "Between the two")]);
  assert.deepEqual(merged.problems, []);
  assert.deepEqual(labelsAndHeadlines(renderChangelog(merged.segments)), [
    "2026-12-02 ## Newest on the page",
    "2026-12-01 ## Between the two",
    "2026-11-30 ## Older on the page",
    "August 2026 # The archive month",
  ]);
});

test("an entry newer than everything goes to the top, one of the same day above that day's", () => {
  const merged = mergeEntries(splitChangelog(PAGE), [
    entry("changelog/a.update", "2026-12-03", "Tomorrow"),
    entry("changelog/b.update", "2026-12-02", "Same day as the newest"),
  ]);
  assert.deepEqual(labelsAndHeadlines(renderChangelog(merged.segments)), [
    "2026-12-03 ## Tomorrow",
    "2026-12-02 ## Same day as the newest",
    "2026-12-02 ## Newest on the page",
    "2026-11-30 ## Older on the page",
    "August 2026 # The archive month",
  ]);
});

test("an entry older than every dated block still sits above the archive", () => {
  const merged = mergeEntries(splitChangelog(PAGE), [entry("changelog/a.update", "2026-09-01", "Oldest dated")]);
  assert.deepEqual(labelsAndHeadlines(renderChangelog(merged.segments)).slice(-2), [
    "2026-09-01 ## Oldest dated",
    "August 2026 # The archive month",
  ]);
});

test("blocks stay separated by one blank line after a merge", () => {
  const merged = mergeEntries(splitChangelog(PAGE), [entry("changelog/a.update", "2026-12-01", "Between the two")]);
  const text = renderChangelog(merged.segments);
  assert.ok(!text.includes("</Update>\n<Update"));
  assert.ok(!text.includes("</Update>\n\n\n"));
});

test("a page with no archive and only newer blocks takes the entry at the end", () => {
  const page = `intro\n\n${update("2026-12-02", "Only block")}\n`;
  const merged = mergeEntries(splitChangelog(page), [entry("changelog/a.update", "2026-11-01", "Older")]);
  assert.equal(renderChangelog(merged.segments), `intro\n\n${update("2026-12-02", "Only block")}\n\n${update("2026-11-01", "Older")}\n`);
});

test("an entry the page already carries is refused, not published twice", () => {
  const merged = mergeEntries(splitChangelog(PAGE), [entry("changelog/a.update", "2026-11-30", "Older on the page")]);
  assert.equal(merged.problems.length, 1);
  assert.match(merged.problems[0], /already carries this entry/);
});

test("an entry file is one dated <Update> and nothing else", () => {
  assert.match(parseEntry("x", "").problems[0], /empty/);
  assert.match(parseEntry("x", "## headline\n</Update>\n").problems[0], /starts with its <Update/);
  assert.match(parseEntry("x", '<Update label="2026-12-02">\n## headline\n').problems[0], /ends with <\/Update>/);
  assert.match(parseEntry("x", '<Update label="December 2026">\n## h\n</Update>\n').problems[0], /ship date/);
  const two = `${update("2026-12-02", "One")}\n\n${update("2026-12-02", "Two")}\n`;
  assert.ok(parseEntry("x", two).problems.some((problem) => /one <Update> per entry file/.test(problem)));
});

test("MDX syntax outside inline code is refused, inside it is fine", () => {
  const body = (line) => `<Update label="2026-12-02" tags={["CLI"]} rss={{ title: "h" }}>\n## h\n\n${line}\n</Update>\n`;
  assert.match(parseEntry("x", body("Pass --count <n> to limit it.")).problems[0], /MDX syntax/);
  assert.match(parseEntry("x", body("The value {name} is read.")).problems[0], /MDX syntax/);
  assert.deepEqual(parseEntry("x", body("Pass `--count <n>` and `${{ name }}`.")).problems, []);
});

test("buildChangelog reads changelog/*.update and refuses any other file there", () => {
  const root = mkdtempSync(join(tmpdir(), "changelog-"));
  writeFileSync(join(root, "changelog.mdx"), PAGE);
  mkdirSync(join(root, "changelog"));
  writeFileSync(join(root, "changelog", "cluster-1-one.update"), `${update("2026-12-01", "From a file")}\n`);
  const built = buildChangelog(root);
  assert.deepEqual(built.problems, []);
  assert.equal(built.entryCount, 1);
  assert.ok(labelsAndHeadlines(built.text).includes("2026-12-01 ## From a file"));
  assert.equal(readFileSync(join(root, "changelog.mdx"), "utf8"), PAGE);

  writeFileSync(join(root, "changelog", "page.mdx"), "# a page\n");
  assert.match(buildChangelog(root).problems[0], /only \.update entry files/);
});
