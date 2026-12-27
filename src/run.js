/**
 * The action, as one function over an injected `core`.
 *
 * `src/index.js` is four lines: it hands this the real `@actions/core` and
 * exits. Everything decidable — which mode, which files, what fails the build,
 * what gets written where — lives here, where a test can drive it with a fake
 * `core` and read back exactly what a runner would have been told.
 */

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { glob } from "tinyglobby";
import { homedir } from "node:os";
import { FINDING_LANGUAGES, localizeFinding } from "@attestwire/en16931";
import { PROFILES, validateFile } from "./read.js";
import { validateFileViaApi } from "./api.js";
import { buildSarif, emitAnnotations, shouldFail, summaryMarkdown, tally } from "./report.js";
import { ENGINE_VERSION } from "./version.js";

const FAIL_ON = ["error", "warning"];

const bool = (value, fallback = false) => {
  const v = String(value ?? "").trim().toLowerCase();
  if (v === "") return fallback;
  return v === "true" || v === "1" || v === "yes";
};

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Read and CHECK every input before a single file is opened.
 *
 * A typo in `fail-on` that silently fell back to the default would give a green
 * build for a reason nobody could see. Every enumerated input is therefore
 * refused with the list of what it accepts, and refused up front — before the
 * work, so the failure is cheap and unambiguous.
 *
 * `files` has no default. Until 1.4.0 it defaulted to every `.xml` file in the
 * repository, which in an ordinary one includes `pom.xml` and
 * `.idea/workspace.xml`, and each of those failed the build as a document that
 * is not an invoice. Only the workflow knows where its invoices are, so it has
 * to say. (`required: true` in action.yml is documentation only; the runner
 * does not enforce it, so this does.)
 */
export function readInputs(core) {
  const files = (core.getInput("files") || "").trim();
  if (!files) {
    throw new Error(
      "files: is required. Name your invoices, one glob per line, for example `invoices/**/*.xml` and " +
        "`invoices/**/*.pdf`. There is no default: a repository-wide `**/*.xml` also matches pom.xml, " +
        "IDE settings and every other XML file, and each of those would fail the build as not an invoice.",
    );
  }
  const language = (core.getInput("language") || "en").trim().toLowerCase() || "en";
  if (!FINDING_LANGUAGES.includes(language))
    throw new Error("No check ran. Set language to one of " + FINDING_LANGUAGES.join(", ") + " or omit it for English.");
  const profile = (core.getInput("profile") || "").trim();
  const failOn = (core.getInput("fail-on") || "error").trim().toLowerCase();
  const apiKey = (core.getInput("api-key") || "").trim();
  const record = bool(core.getInput("record"), false);
  const rawMax = (core.getInput("max-characters") || "").trim();
  const sarif = (core.getInput("sarif") || "").trim();
  const summary = bool(core.getInput("summary"), true);
  const annotations = bool(core.getInput("annotations"), true);
  const apiUrl = (core.getInput("api-url") || "https://api.attestwire.com").trim();

  if (profile && !PROFILES.includes(profile)) {
    throw new Error(
      `profile: "${profile}" is not a profile this engine knows. Use one of ${PROFILES.join(", ")}, ` +
        "or omit it to judge each document against the profile it declares.",
    );
  }
  if (!FAIL_ON.includes(failOn)) {
    throw new Error(`fail-on: "${failOn}" is not valid. Use "error" (default) or "warning".`);
  }
  let maxCharacters = null;
  if (rawMax) {
    const n = Number(rawMax);
    if (!Number.isInteger(n) || n <= 0) {
      throw new Error(`max-characters: "${rawMax}" is not a positive whole number of characters.`);
    }
    maxCharacters = n;
  }
  if (record && !apiKey) {
    throw new Error(
      "record: true needs api-key. A Validation Record is a third-party-checkable artefact minted by " +
        "the hosted validator; a runner cannot mint one about itself. Either supply api-key or drop record.",
    );
  }

  return {
    files, profile, language, failOn, apiKey, record, maxCharacters,
    sarif, summary, annotations, apiUrl,
    mode: apiKey ? "api" : "local",
  };
}

/** Expand the glob, sorted so the report is stable across runs. */
export async function discover(patterns) {
  // Evaluate exclusions in order. A later positive pattern can add a file back.
  // Never hand an all-negative pattern list to a globber that infers **/*.
  const selected = new Set();
  const ignore = [];
  async function collect(pattern) {
    // Keep unrelated roots separate, including runner temp directories outside cwd.
    const files = await glob(pattern, {
      cwd: path.parse(pattern).root, ignore: [...ignore],
      absolute: true, onlyFiles: true, dot: true,
      expandDirectories: true, followSymbolicLinks: false,
      caseSensitiveMatch: process.platform !== "win32",
      braceExpansion: false, extglob: false,
    });
    for (const file of files) {
      if (/\.(xml|pdf)$/i.test(file)) selected.add(path.normalize(file));
    }
  }
  for (let line of patterns.split("\n").reverse()) {
    line = line.trim();
    if (!line || line.startsWith("#")) continue;
    let exclude = false;
    while (line.startsWith("!")) {
      exclude = !exclude;
      line = line.slice(1);
    }
    if (!line) continue;
    if (path.sep === "\\") line = line.replaceAll("\\", "/");
    if (line.startsWith("~/")) line = homedir().split(path.sep).join("/") + line.slice(1);
    const pattern = path.resolve(line).split(path.sep).join("/");
    if (exclude) ignore.push(pattern);
    else await collect(pattern);
  }
  return [...selected].sort();
}

/**
 * Absolute runner paths are noise in a report; repo-relative paths are not.
 * Always with forward slashes: annotations and SARIF URIs address files in the
 * repository, not on the runner's filesystem, and a `\`-separated path from a
 * Windows runner matches nothing on github.com.
 */
function relative(file, cwd = process.cwd()) {
  const rel = path.relative(cwd, file);
  if (!rel || rel.startsWith("..")) return file;
  return rel.split(path.sep).join("/");
}

export async function run(core, { fetchImpl = fetch, cwd = process.cwd() } = {}) {
  const inputs = readInputs(core);

  const found = await discover(inputs.files);
  if (found.length === 0) {
    // An empty match is a configuration error, not a clean bill of health. A
    // pipeline that reports "valid" for zero files is the exact failure this
    // action exists to prevent, so it fails and says which pattern matched
    // nothing.
    core.setOutput("valid", "false");
    core.setOutput("error-count", "0");
    core.setOutput("warning-count", "0");
    core.setOutput("file-count", "0");
    core.setOutput("sarif-path", "");
    core.setOutput("record-urls", "");
    core.setFailed(
      `No invoice files matched \`${inputs.files.replace(/\n/g, " ")}\`. ` +
        "Nothing was validated, so this run proves nothing — fix the `files` pattern. " +
        "If the pattern is right, check the job runs `actions/checkout` before this step.",
    );
    return { results: [], counts: { files: 0, errors: 0, warnings: 0, information: 0 } };
  }

  core.info(
    `Validating ${found.length} document${found.length === 1 ? "" : "s"} in ${inputs.mode} mode ` +
      (inputs.mode === "local"
        ? `with @attestwire/en16931@${ENGINE_VERSION} (pinned, offline).`
        : `via ${inputs.apiUrl} (current rule set).`),
  );

  const results = [];
  for (const absolute of found) {
    const file = relative(absolute, cwd);
    const result =
      inputs.mode === "api"
        ? await validateFileViaApi(absolute, {
            apiKey: inputs.apiKey,
            apiUrl: inputs.apiUrl,
            record: inputs.record,
            maxCharacters: inputs.maxCharacters,
            profile: inputs.profile,
            fetchImpl,
          })
        : await validateFile(absolute, {
            profile: inputs.profile,
            maxCharacters: inputs.maxCharacters,
          });
    results.push({ ...result, file });
  }

  const counts = tally(results);
  const provenance = results.find((r) => r.provenance)?.provenance ?? null;

  // Translate after validation, for people only. SARIF and outputs retain
  // their original diagnostics, rule IDs, locations and failure decisions.
  const display = inputs.language === "en" ? results : results.map(result => ({
    ...result,
    findings: result.findings.map(f => {
      if (typeof f.fix !== "string" || typeof f.message !== "string") return f;
      const view = localizeFinding(f, inputs.language);
      if (!view.translated) return f;
      return { ...f, message: view.message, fix: view.fix, englishDetail: view.original };
    }),
  }));
  const shown = inputs.annotations
    ? emitAnnotations(display, core, { summary: inputs.summary })
    : { annotated: 0, notAnnotated: 0 };

  let sarifPath = "";
  if (inputs.sarif) {
    const log = buildSarif(results, {
      engineVersion: provenance?.engine_version ?? ENGINE_VERSION,
      generatedAt: new Date().toISOString(),
    });
    sarifPath = path.resolve(cwd, inputs.sarif);
    await mkdir(path.dirname(sarifPath), { recursive: true });
    await writeFile(sarifPath, `${JSON.stringify(log, null, 2)}\n`, "utf8");
    core.info(`SARIF written to ${sarifPath}`);
  }

  if (inputs.summary) {
    const markdown = summaryMarkdown(display, {
      mode: inputs.mode,
      engineVersion: ENGINE_VERSION,
      failOn: inputs.failOn,
      provenance,
    });
    try {
      await core.summary.addRaw(markdown, true).write();
    } catch (err) {
      // No `$GITHUB_STEP_SUMMARY` means we are not on a runner, or the file is
      // unwritable. Neither is a reason to fail a validation run.
      core.debug(`Job summary not written: ${err?.message ?? err}`);
    }
  }

  const recordUrls = results.map((r) => r.recordUrl).filter(Boolean);

  core.setOutput("valid", String(counts.errors === 0));
  core.setOutput("error-count", String(counts.errors));
  core.setOutput("warning-count", String(counts.warnings));
  core.setOutput("file-count", String(counts.files));
  core.setOutput("sarif-path", sarifPath);
  core.setOutput("record-urls", recordUrls.join("\n"));

  // GitHub shows ten annotations of each kind per step; the files past that
  // were logged instead, and the closing line says so rather than letting
  // them disappear from the pull request without a word.
  const unshown = shown.notAnnotated > 0
    ? ` ${plural(shown.notAnnotated, "more file")} with findings ${shown.notAnnotated === 1 ? "is" : "are"} ` +
      "listed in the log, not annotated: GitHub shows ten annotations of each kind per step." +
      (inputs.summary ? " The job summary has every finding." : "")
    : "";

  if (shouldFail(counts, inputs.failOn)) {
    core.setFailed(
      `${counts.errors} error${counts.errors === 1 ? "" : "s"} and ${counts.warnings} ` +
        `warning${counts.warnings === 1 ? "" : "s"} across ${counts.files} document` +
        `${counts.files === 1 ? "" : "s"} (fail-on: ${inputs.failOn}).${unshown}`,
    );
  } else {
    core.info(
      `All ${counts.files} document${counts.files === 1 ? "" : "s"} pass (${counts.warnings} warning` +
        `${counts.warnings === 1 ? "" : "s"}, ${counts.information} informational).${unshown}`,
    );
  }

  return { results, counts, sarifPath, recordUrls, inputs };
}
