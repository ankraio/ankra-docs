#!/usr/bin/env node
// Merges the changelog entry files under changelog/ into changelog.mdx.
//
// Every new entry used to be inserted at the top of changelog.mdx, so two open
// pull requests always edited the same lines and the second to merge had to be
// rebased: one more CI cycle for a change that conflicted with nothing. An
// entry file is a file nobody else edits. This script puts each one into the
// page at the place its label gives it (newest first, above the archive), at
// build time and in Docs CI, so the published page and every check read one
// merged changelog.mdx.
//
// An entry file is changelog/<name>.update and holds exactly one <Update>
// block, written as STYLEGUIDE.md "Changelog" describes. The .update
// extension keeps Mintlify from treating the file as a page.
//
// Usage:
//   node scripts/build_changelog.mjs              validate, write nothing
//   node scripts/build_changelog.mjs --stdout     print the merged page
//   node scripts/build_changelog.mjs --in-place   rewrite changelog.mdx and
//                                                 remove changelog/. For the
//                                                 image build and Docs CI, and
//                                                 for folding entry files into
//                                                 the page in a commit.

import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ENTRY_DIRECTORY = "changelog";
export const ENTRY_EXTENSION = ".update";

const OPEN_PATTERN = /^<Update\b/;
const CLOSE_PATTERN = /^<\/Update>\s*$/;
const LABEL_PATTERN = /\blabel="([^"]*)"/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const INLINE_CODE_PATTERN = /`[^`]*`/g;
const MDX_SYNTAX_PATTERN = /[{}<]/;

function isDated(label) {
  return DATE_PATTERN.test(label);
}

function identityOf(block) {
  const firstBodyLine = block.lines.slice(1, -1).find((line) => line.trim() !== "") ?? "";
  return `${block.label}\n${firstBodyLine.replace(/\s+/g, " ").trim()}`;
}

// Splits a changelog page into the text before, between and after its
// <Update> blocks and the blocks themselves, in file order.
export function splitChangelog(text) {
  const segments = [];
  let textLines = [];
  let blockLines = null;
  for (const line of text.split("\n")) {
    if (blockLines === null && OPEN_PATTERN.test(line)) {
      segments.push({ kind: "text", lines: textLines });
      textLines = [];
      blockLines = [line];
      continue;
    }
    if (blockLines !== null) {
      blockLines.push(line);
      if (CLOSE_PATTERN.test(line)) {
        const label = LABEL_PATTERN.exec(blockLines[0])?.[1] ?? "";
        segments.push({ kind: "block", label, lines: blockLines });
        blockLines = null;
      }
      continue;
    }
    textLines.push(line);
  }
  if (blockLines !== null) {
    throw new Error("changelog.mdx: an <Update> is never closed");
  }
  segments.push({ kind: "text", lines: textLines });
  return segments;
}

// Reads one entry file into its block, or reports why it is not one.
export function parseEntry(name, text) {
  const problems = [];
  const lines = text.split("\n");
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  while (lines.length > 0 && lines[0].trim() === "") lines.shift();
  if (lines.length === 0) {
    return { problems: [`${name}: the file is empty`] };
  }
  if (!OPEN_PATTERN.test(lines[0]) || !lines[0].trimEnd().endsWith(">")) {
    problems.push(`${name}:1: an entry file starts with its <Update ...> tag, opened and closed on one line`);
  }
  if (!CLOSE_PATTERN.test(lines[lines.length - 1])) {
    problems.push(`${name}: an entry file ends with </Update>`);
  }
  const label = LABEL_PATTERN.exec(lines[0])?.[1] ?? "";
  if (!isDated(label)) {
    problems.push(`${name}:1: the label is the ship date, YYYY-MM-DD (found ${JSON.stringify(label)})`);
  }
  lines.slice(1, -1).forEach((line, index) => {
    const lineNumber = index + 2;
    if (OPEN_PATTERN.test(line) || CLOSE_PATTERN.test(line)) {
      problems.push(`${name}:${lineNumber}: one <Update> per entry file; a second change is a second file`);
      return;
    }
    if (MDX_SYNTAX_PATTERN.test(line.replace(INLINE_CODE_PATTERN, ""))) {
      problems.push(
        `${name}:${lineNumber}: '{', '}' and '<' are MDX syntax outside inline code and can break the whole page; put the text in backticks`,
      );
    }
  });
  return { problems, block: { kind: "block", label, lines } };
}

// Places each entry above the first block that is not newer than it, so the
// page stays newest first and every dated entry stays above the archive.
export function mergeEntries(segments, entries) {
  const merged = segments.map((segment) => ({ ...segment }));
  const problems = [];
  const known = new Set(merged.filter((segment) => segment.kind === "block").map(identityOf));
  for (const entry of entries) {
    const identity = identityOf(entry.block);
    if (known.has(identity)) {
      problems.push(
        `${entry.name}: changelog.mdx already carries this entry (same label and first line); delete the file or the block`,
      );
      continue;
    }
    known.add(identity);
    const position = merged.findIndex(
      (segment) => segment.kind === "block" && !(isDated(segment.label) && segment.label > entry.block.label),
    );
    if (position !== -1) {
      merged.splice(position, 0, entry.block, { kind: "text", lines: [""] });
      continue;
    }
    const lastBlock = merged.findLastIndex((segment) => segment.kind === "block");
    if (lastBlock === -1) {
      merged.push(entry.block, { kind: "text", lines: [""] });
      continue;
    }
    merged.splice(lastBlock + 1, 0, { kind: "text", lines: [""] }, entry.block);
  }
  return { segments: merged, problems };
}

// A page is its segments' lines in order, so a page with no entry files
// renders byte for byte as it was read.
export function renderChangelog(segments) {
  return segments.flatMap((segment) => segment.lines).join("\n");
}

export function readEntries(root) {
  const directory = join(root, ENTRY_DIRECTORY);
  if (!existsSync(directory)) return { entries: [], problems: [] };
  const entries = [];
  const problems = [];
  for (const fileName of readdirSync(directory).sort()) {
    const name = `${ENTRY_DIRECTORY}/${fileName}`;
    if (!fileName.endsWith(ENTRY_EXTENSION)) {
      problems.push(`${name}: only ${ENTRY_EXTENSION} entry files belong in ${ENTRY_DIRECTORY}/ (a page there would be published)`);
      continue;
    }
    const parsed = parseEntry(name, readFileSync(join(directory, fileName), "utf8"));
    problems.push(...parsed.problems);
    if (parsed.problems.length === 0) entries.push({ name, block: parsed.block });
  }
  return { entries, problems };
}

export function buildChangelog(root) {
  const page = readFileSync(join(root, "changelog.mdx"), "utf8");
  const { entries, problems } = readEntries(root);
  const merged = mergeEntries(splitChangelog(page), entries);
  return {
    text: renderChangelog(merged.segments),
    entryCount: entries.length,
    problems: [...problems, ...merged.problems],
  };
}

function main(argumentList) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const result = buildChangelog(root);
  if (result.problems.length > 0) {
    console.error("ERROR: changelog entry files cannot be merged:");
    for (const problem of result.problems) console.error(`  ${problem}`);
    console.error("\nSee STYLEGUIDE.md, section 'Changelog'.");
    return 1;
  }
  if (argumentList.includes("--stdout")) {
    process.stdout.write(result.text);
    return 0;
  }
  if (argumentList.includes("--in-place")) {
    writeFileSync(join(root, "changelog.mdx"), result.text);
    rmSync(join(root, ENTRY_DIRECTORY), { recursive: true, force: true });
    console.log(`OK: merged ${result.entryCount} changelog entry file(s) into changelog.mdx and removed ${ENTRY_DIRECTORY}/.`);
    return 0;
  }
  console.log(`OK: ${result.entryCount} changelog entry file(s) merge into changelog.mdx.`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
