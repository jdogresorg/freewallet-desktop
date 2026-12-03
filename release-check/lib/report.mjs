import { writeFile } from "node:fs/promises";

export const STATUS = Object.freeze({ PASS: "PASS", FAIL: "FAIL", SKIP: "SKIP" });

export function check(stage, name, status, summary, details = []) {
  if (!Object.hasOwn(STATUS, status)) throw new Error(`invalid check status ${status}`);
  return { stage, name, status, summary: String(summary), details: details.map(String) };
}

function clean(value) {
  return String(value).replaceAll("\r", "").replaceAll("\0", "");
}

export function renderReport({ startedAt, finishedAt, options, checks }) {
  const counts = Object.fromEntries(Object.keys(STATUS).map((key) => [key, checks.filter((item) => item.status === key).length]));
  const overall = counts.FAIL ? "FAIL" : "PASS";
  const lines = [
    "# FreeWallet Classic release check",
    "",
    `Overall: **${overall}**`,
    "",
    `- Started: ${startedAt}`,
    `- Finished: ${finishedAt}`,
    `- Mode: ${options.full ? "full" : "quick"}`,
    `- App: \`${clean(options.app)}\``,
    `- Results: ${counts.PASS} PASS, ${counts.FAIL} FAIL, ${counts.SKIP} SKIP`,
    "",
  ];
  const stages = [...new Set(checks.map((item) => item.stage))];
  for (const stage of stages) {
    lines.push(`## ${stage}`, "");
    for (const item of checks.filter((entry) => entry.stage === stage)) {
      lines.push(`### ${item.status}: ${clean(item.name)}`, "", clean(item.summary), "");
      for (const detail of item.details) lines.push(`- ${clean(detail)}`);
      if (item.details.length) lines.push("");
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export async function writeReport(path, data) {
  const markdown = renderReport(data);
  await writeFile(path, markdown, { flag: "wx" });
  return markdown;
}
