#!/usr/bin/env node
// Checks the form of one evidence report and, given FROZEN.json, that it names
// the frozen commit. It runs no test and proves no test passed. See README.md.
import { finish, frozenSchemaErrors, readJson, reportSchemaErrors } from "./lib.mjs";

const NAME = "check-report";

// Rules between fields. Failures, missing runs and ineligible reviews are
// valid evidence; only a report that contradicts itself is refused.
function consistencyErrors(report) {
  const errors = [];
  const { status, commands, totals, passes, failures, skips, errors: problems, limits } = report.evidence;
  const counts = { totals, passes, failures, skips };

  if (status === "not-run") {
    for (const [name, count] of Object.entries(counts)) {
      if (count !== null) errors.push(`$.evidence.${name}: must be null when status is not-run`);
    }
    if (problems.length + limits.length === 0) {
      errors.push("$.evidence: not-run needs its reason in errors or limits");
    }
  } else {
    const missing = Object.keys(counts).filter((name) => counts[name] === null);
    for (const name of missing) errors.push(`$.evidence.${name}: null is allowed only when status is not-run`);
    if (missing.length === 0 && totals !== passes + failures + skips) {
      errors.push(`$.evidence.totals: ${totals} is not passes + failures + skips (${passes + failures + skips})`);
    }
    if (commands.length === 0) errors.push(`$.evidence.commands: status ${status} needs the commands that were run`);
  }

  if (status === "pass") {
    if (failures > 0) errors.push("$.evidence.status: pass contradicts failures");
    if (passes === 0) errors.push("$.evidence.status: pass needs at least one passing test");
    if (problems.length > 0) errors.push("$.evidence.status: pass contradicts errors");
    commands.forEach((command, i) => {
      if (command.exitCode !== 0 && command.note === undefined) {
        errors.push(`$.evidence.commands[${i}]: exit ${command.exitCode} under status pass needs a note`);
      }
    });
  }
  if (
    status === "fail" &&
    failures === 0 &&
    problems.length === 0 &&
    commands.every((command) => command.exitCode === 0)
  ) {
    errors.push("$.evidence.status: fail needs a failure, an error or a command that did not exit 0");
  }

  if (report.kind === "report") {
    if (report.ready && status !== "pass") errors.push(`$.ready: true contradicts evidence status ${status}`);
    if (!report.ready && report.gaps.length === 0) errors.push("$.gaps: ready false needs at least one gap");
  }
  return errors;
}

function identityErrors(evidence, frozen) {
  const expected =
    evidence.productTree === undefined
      ? { commit: frozen.commit, tree: frozen.tree }
      : { productTree: frozen.tree };
  return Object.entries(expected)
    .filter(([name, id]) => evidence[name] !== id)
    .map(([name, id]) => `$.evidence.${name}: ${evidence[name]} is not the frozen ${id}`);
}

function main([reportPath, frozenPath, ...extra]) {
  if (!reportPath || extra.length > 0) {
    console.error("usage: node delivery/tools/check-report.mjs REPORT.json [FROZEN.json]");
    process.exitCode = 2;
    return;
  }
  const report = readJson(reportPath);
  const frozen = frozenPath && readJson(frozenPath);
  const reportForm = reportSchemaErrors(report);
  const frozenForm = frozenPath ? frozenSchemaErrors(frozen) : [];
  const errors = [...reportForm, ...frozenForm];
  if (reportForm.length === 0) {
    errors.push(...consistencyErrors(report));
    if (frozenPath && frozenForm.length === 0) errors.push(...identityErrors(report.evidence, frozen));
  }
  if (errors.length > 0) return finish(NAME, errors);

  const { status, totals, passes, failures, skips } = report.evidence;
  const lines = [
    `${reportPath}: kind ${report.kind} is well formed`,
    `reported, not verified: status ${status}, totals ${totals}, passes ${passes}, failures ${failures}, skips ${skips}`,
  ];
  if (report.kind === "review") {
    lines.push(`reported, not verified: independent ${report.independent}, findings ${report.findings.length}`);
  }
  if (report.kind === "report") {
    lines.push(`reported, not verified: ready ${report.ready}, gaps ${report.gaps.length}`);
  }
  lines.push(frozenPath ? `identity matches ${frozenPath}` : "identity not compared: no FROZEN.json given");
  lines.push("this checks format and identity only; it does not prove that any test passed");
  finish(NAME, [], lines);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  finish(NAME, [error.message]);
}
