// report.ts — Single-file, zero-dependency HTML decision & evidence report (soz-guard report).
// Built for a human (developer, vibe coder, or reviewer) to judge a delivery in 30 seconds without reading
// hundreds of diff lines. Organized into three clear buckets:
//   1. What you can trust   (checks that ran and passed, Red->Green & mutation proofs)
//   2. What lacks proof     (unchecked, unverified, timed-out, or declared no-behaviour-change items)
//   3. What needs a decision (unfinished work, criteria/test changes, debt growth, deferred ignores, failed checks)

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { type Verdict } from "./verdict.ts";
import { type TaskEvaluation } from "./tasks.ts";

export type EvidenceImage = { name: string; mime: string; dataUri: string };
export type ReportOptions = {
  lang?: "tr" | "en";
  title?: string;
  images?: EvidenceImage[];
  tasks?: TaskEvaluation[];
};

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** Loads image files from a file or directory path to embed directly into the single-file HTML report. */
export function loadEvidenceImages(path: string): EvidenceImage[] {
  if (!existsSync(path)) return [];
  const files: string[] = [];
  const st = statSync(path);
  if (st.isFile()) {
    files.push(path);
  } else if (st.isDirectory()) {
    for (const entry of readdirSync(path).sort()) {
      const full = join(path, entry);
      if (statSync(full).isFile()) files.push(full);
    }
  }
  const out: EvidenceImage[] = [];
  const extOf = (f: string) => { const i = f.lastIndexOf("."); return i < 0 ? "" : f.slice(i).toLowerCase(); };
  for (const f of files) {
    const mime = MIME[extOf(f)];
    if (!mime) continue;
    const size = statSync(f).size;
    if (size === 0 || size > MAX_IMAGE_BYTES) continue;
    const b64 = readFileSync(f, "base64");
    out.push({ name: basename(f), mime, dataUri: `data:${mime};base64,${b64}` });
  }
  return out;
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const COPY = {
  tr: {
    pageTitle: "soz-guard Karar ve Kanıt Raporu",
    states: {
      verified: { label: "DOĞRULANDI", sub: "Zorunlu kontroller ve kurallar bu değişiklik üzerinde geçti." },
      unchecked: { label: "KONTROL YOK", sub: "Statik tarama temiz, ancak bu değişiklik için çalışan test komutu yok." },
      unverified: { label: "KANITLANAMADI", sub: "Bir kontrol veya kanıt adımı sonuç veremedi (zaman aşımı / hata / bütçe)." },
      open: { label: "AÇIK — BİTMEDİ", sub: "Yarım iş, başarısız kontrol, onay bekleyen kriter değişikliği veya artan borç var." },
    },
    trust: "1. Güvenebileceğin",
    lacks: "2. Kanıtı Eksik Olan",
    decide: "3. Kişinin Karar Vermesi Gereken",
    evidence: "4. Görsel Kanıtlar",
    emptyTrust: "Henüz otomatik olarak kanıtlanmış bir kontrol veya davranış testi yok.",
    emptyLacks: "Eksik veya doğrulanmamış kanıt adımı yok.",
    emptyDecide: "İnsan kararı bekleyen açık bir bulgu yok.",
    passedCheck: "Geçti",
    failedCheck: "Başarısız",
    timeoutCheck: "Zaman aşımı",
    errorCheck: "Çalışamadı",
    reused: "aynı değişiklikte önbellekten",
    findings: "Yarım bırakılan iş",
    criteria: "Test / kural / koşucu değişikliği",
    debt: "Artan teknik borç",
    deferred: "Ertelenen satırlar (soz-guard: ignore)",
    proofProven: "Davranış kanıtı (Önce başarısız → Şimdi geçti)",
    proofDeclared: "Ajan davranış değişikliği olmadığını beyan etti",
    proofMissing: "Değişikliği gösteren davranış testi eksik",
    proofUnverified: "Davranış kanıtı doğrulanamadı",
    mutation: "Mutasyon kontrolü",
    accepted: "Onaylandı",
    range: "Aralık",
    change: "Değişiklik özeti",
    at: "Zaman",
    statChecks: "Geçen kontrol",
    statIssues: "Açık bulgu",
    statDebt: "Borç artışı",
    statDeferred: "Ertelenen",
  },
  en: {
    pageTitle: "soz-guard Decision & Evidence Report",
    states: {
      verified: { label: "VERIFIED", sub: "All required checks and rules passed on exactly this change." },
      unchecked: { label: "UNCHECKED", sub: "Static scan is clean, but no check ran for what changed." },
      unverified: { label: "UNVERIFIED", sub: "A check or proof step could not produce an answer (timeout / error / budget)." },
      open: { label: "OPEN — NOT FINISHED", sub: "Unfinished work, failed checks, unaccepted criteria changes, or debt growth found." },
    },
    trust: "1. What You Can Trust",
    lacks: "2. What Lacks Proof",
    decide: "3. What Needs a Human Decision",
    evidence: "4. Visual Evidence",
    emptyTrust: "No automated check or behaviour proof passed yet.",
    emptyLacks: "No missing or unverified proof steps.",
    emptyDecide: "No open items waiting for a human decision.",
    passedCheck: "Passed",
    failedCheck: "Failed",
    timeoutCheck: "Timed out",
    errorCheck: "Error",
    reused: "reused on same change",
    findings: "Unfinished work",
    criteria: "Criteria / test / runner changes",
    debt: "Technical debt growth",
    deferred: "Deferred lines (soz-guard: ignore)",
    proofProven: "Behaviour proof (failed before → passes now)",
    proofDeclared: "Agent declared no behaviour change",
    proofMissing: "Missing behaviour proof",
    proofUnverified: "Behaviour proof unverified",
    mutation: "Mutation check",
    accepted: "Accepted",
    range: "Range",
    change: "Change digest",
    at: "Timestamp",
    statChecks: "Passed checks",
    statIssues: "Open issues",
    statDebt: "Debt increases",
    statDeferred: "Deferred",
  },
} as const;

/** Renders a self-contained single-file HTML report for VERDICT. */
export function renderHtmlReport(v: Verdict, options: ReportOptions = {}): string {
  const lang = options.lang ?? "en";
  const t = COPY[lang];
  const st = t.states[v.state];
  const title = options.title ? `${options.title} — ${t.pageTitle}` : t.pageTitle;

  const passedChecks = v.checks.filter(c => c.status === "passed");
  const failedChecks = v.checks.filter(c => c.status === "failed");
  const errChecks = v.checks.filter(c => c.status === "timeout" || c.status === "error");
  const rulesCriteria = v.criteria.filter(c => c.kind !== "debt");

  // 1. What you can trust
  const trustItems: string[] = [];
  for (const c of passedChecks) {
    trustItems.push(
      `<li class="item ok"><span class="badge ok">${esc(t.passedCheck)}</span> <strong>${esc(c.name)}</strong> <code>${esc(c.run)}</code> <span class="muted">(${c.seconds}s${c.reused ? `, ${esc(t.reused)}` : ""})</span></li>`,
    );
  }
  if (v.proof?.state === "proven") {
    const names = v.proof.cases.map(c => c.name).join("; ");
    trustItems.push(
      `<li class="item ok"><span class="badge ok">PROOF</span> <strong>${esc(t.proofProven)}</strong>: ${esc(names)}</li>`,
    );
    if (v.proof.mutation && v.proof.mutation.total > 0) {
      const m = v.proof.mutation;
      trustItems.push(
        `<li class="item ok"><span class="badge ok">MUTATION</span> <strong>${esc(t.mutation)}</strong>: ${m.killed}/${m.total} killed${m.survived ? `, ${m.survived} survived` : ""}${m.budgetExceeded ? " (budget reached)" : ""}</li>`,
      );
    }
  }

  // 2. What lacks proof
  const lackItems: string[] = [];
  if (v.state === "unchecked") {
    lackItems.push(`<li class="item warn"><span class="badge warn">UNCHECKED</span> ${esc(st.sub)}</li>`);
  }
  for (const c of errChecks) {
    const label = c.status === "timeout" ? t.timeoutCheck : t.errorCheck;
    lackItems.push(
      `<li class="item warn"><span class="badge warn">${esc(label)}</span> <strong>${esc(c.name)}</strong> <code>${esc(c.run)}</code>${c.tail ? `<pre>${esc(c.tail)}</pre>` : ""}</li>`,
    );
  }
  if (v.proof) {
    if (v.proof.state === "missing")
      lackItems.push(`<li class="item warn"><span class="badge warn">PROOF</span> <strong>${esc(t.proofMissing)}</strong>: ${esc(v.proof.detail)}</li>`);
    else if (v.proof.state === "unverified")
      lackItems.push(`<li class="item warn"><span class="badge warn">PROOF</span> <strong>${esc(t.proofUnverified)}</strong>: ${esc(v.proof.detail)}</li>`);
    else if (v.proof.state === "declared")
      lackItems.push(`<li class="item warn"><span class="badge warn">DECLARED</span> <strong>${esc(t.proofDeclared)}</strong>: ${esc(v.proof.declared ?? v.proof.detail)}</li>`);
    if (v.proof.mutation?.mutants.some(m => m.status === "survived")) {
      const surv = v.proof.mutation.mutants.filter(m => m.status === "survived")
        .map(m => `${m.file}:${m.line}: ${m.before.trim()} -> ${m.after.trim()}`).join("\n");
      lackItems.push(`<li class="item warn"><span class="badge warn">SURVIVED</span> <strong>${esc(t.mutation)}</strong><pre>${esc(surv)}</pre></li>`);
    }
  }

  // 3. What needs a human decision
  const decideItems: string[] = [];
  for (const c of failedChecks) {
    decideItems.push(
      `<li class="item err"><span class="badge err">${esc(t.failedCheck)}</span> <strong>${esc(c.name)}</strong> <code>${esc(c.run)}</code> (exit ${c.exitCode ?? "?"})${c.tail ? `<pre>${esc(c.tail)}</pre>` : ""}</li>`,
    );
  }
  for (const f of v.findings) {
    decideItems.push(
      `<li class="item err"><span class="badge err">${esc(f.rule)}</span> <strong>${esc(f.file)}:${f.line}</strong> — ${esc(f.message)}<pre>${esc(f.text)}</pre></li>`,
    );
  }
  for (const c of rulesCriteria) {
    const acc = v.criteriaAccepted ? ` <span class="badge ok">${esc(t.accepted)}: ${esc(v.criteriaAccepted)}</span>` : "";
    decideItems.push(
      `<li class="item ${v.criteriaAccepted ? "ok" : "err"}"><span class="badge ${v.criteriaAccepted ? "ok" : "err"}">${esc(c.kind)}</span> <strong>${esc(c.file)}</strong> — ${esc(c.detail)}${acc}</li>`,
    );
  }
  for (const g of v.debt ?? []) {
    decideItems.push(
      `<li class="item warn"><span class="badge warn">${esc(g.measure)}</span> <strong>${esc(g.file)}</strong>: ${g.before} &rarr; ${g.now}${g.detail ? ` <span class="muted">(${esc(g.detail)})</span>` : ""}</li>`,
    );
  }
  for (const d of v.deferred) {
    decideItems.push(
      `<li class="item info"><span class="badge info">ignore</span> <strong>${esc(d.file)}:${d.line}</strong>${d.rule ? ` [${esc(d.rule)}]` : ""} — ${esc(d.reason)}<pre>${esc(d.text)}</pre></li>`,
    );
  }

  const images = options.images ?? [];
  const tasks = options.tasks ?? [];
  for (const tk of tasks) {
    for (const item of tk.items) {
      const label = `${tk.task} / ${item.id}`;
      if (item.state === "proven" || item.state === "confirmed") {
        trustItems.push(`<li class="item ok"><span class="badge ok">${esc(item.state)}</span> <strong>${esc(label)}</strong> — ${esc(item.text)} <span class="muted">(${esc(item.detail)})</span></li>`);
      } else if (item.state === "unproven") {
        lackItems.push(`<li class="item warn"><span class="badge warn">unproven</span> <strong>${esc(label)}</strong> — ${esc(item.text)} <span class="muted">(${esc(item.detail)})</span></li>`);
      } else if (item.state === "missing" || item.state === "awaiting-person") {
        decideItems.push(`<li class="item ${item.state === "missing" ? "err" : "warn"}"><span class="badge ${item.state === "missing" ? "err" : "warn"}">${esc(item.state)}</span> <strong>${esc(label)}</strong> — ${esc(item.text)} <span class="muted">(${esc(item.detail)})</span></li>`);
      } else if (item.state === "descoped") {
        decideItems.push(`<li class="item info"><span class="badge info">descoped</span> <strong>${esc(label)}</strong> — ${esc(item.text)} <span class="muted">(${esc(item.detail)})</span></li>`);
      }
    }
  }
  const imageSection = images.length ? `
  <section class="card">
    <h2>${esc(t.evidence)}</h2>
    <div class="gallery">
      ${images.map(img => `<figure><img src="${img.dataUri}" alt="${esc(img.name)}" /><figcaption>${esc(img.name)}</figcaption></figure>`).join("\n      ")}
    </div>
  </section>` : "";

  const openCount = v.findings.length + failedChecks.length + (v.criteriaAccepted ? 0 : rulesCriteria.length);
  const rangeText = v.range.head ? `${v.range.base}..${v.range.head}` : `${v.range.base}..working-tree`;

  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(title)}</title>
<style>
  :root { --bg:#0f172a; --card:#1e293b; --fg:#e2e8f0; --muted:#94a3b8; --border:#334155; --ok:#22c55e; --warn:#f59e0b; --err:#ef4444; --info:#38bdf8; }
  @media (prefers-color-scheme: light) {
    :root { --bg:#f8fafc; --card:#ffffff; --fg:#0f172a; --muted:#475569; --border:#e2e8f0; --ok:#15803d; --warn:#b45309; --err:#b91c1c; --info:#0369a1; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: var(--bg); color: var(--fg); line-height: 1.5; }
  main { max-width: 960px; margin: 0 auto; padding: 24px 16px 48px; }
  .banner { border-radius: 12px; padding: 20px 24px; margin-bottom: 20px; border: 1px solid var(--border); background: var(--card); border-left: 6px solid var(--info); }
  .banner.verified { border-left-color: var(--ok); }
  .banner.open { border-left-color: var(--err); }
  .banner.unverified, .banner.unchecked { border-left-color: var(--warn); }
  .banner h1 { margin: 0 0 6px; font-size: 22px; }
  .meta { display: flex; flex-wrap: wrap; gap: 16px; margin-top: 12px; font-size: 13px; color: var(--muted); }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-bottom: 20px; }
  .stat { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
  .stat .num { font-size: 24px; font-weight: 700; }
  .stat .lbl { font-size: 12px; color: var(--muted); }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 18px 22px; margin-bottom: 16px; }
  .card h2 { margin: 0 0 12px; font-size: 17px; }
  ul.list { list-style: none; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 10px; }
  li.item { padding: 10px 12px; border-radius: 8px; border: 1px solid var(--border); font-size: 14px; }
  .badge { display: inline-block; font-size: 11px; font-weight: 700; padding: 2px 7px; border-radius: 999px; text-transform: uppercase; margin-right: 6px; border: 1px solid currentColor; }
  .badge.ok { color: var(--ok); } .badge.warn { color: var(--warn); } .badge.err { color: var(--err); } .badge.info { color: var(--info); }
  .muted { color: var(--muted); }
  code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12.5px; }
  pre { margin: 8px 0 0; padding: 10px; border-radius: 6px; background: rgba(127,127,127,0.1); overflow-x: auto; font-size: 12px; white-space: pre-wrap; word-break: break-word; }
  .gallery { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; }
  figure { margin: 0; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; }
  figure img { display: block; width: 100%; height: auto; }
  figcaption { padding: 8px 10px; font-size: 12px; color: var(--muted); }
</style>
</head>
<body>
<main>
  <header class="banner ${esc(v.state)}">
    <h1>${esc(st.label)}</h1>
    <div>${esc(st.sub)}</div>
    <div class="meta">
      <span><strong>${esc(t.range)}:</strong> <code>${esc(rangeText)}</code></span>
      <span><strong>${esc(t.change)}:</strong> <code>${esc(v.change.slice(0, 12))}</code></span>
      <span><strong>${esc(t.at)}:</strong> ${esc(v.at)}</span>
    </div>
  </header>
  <section class="stats">
    <div class="stat"><div class="num">${passedChecks.length}</div><div class="lbl">${esc(t.statChecks)}</div></div>
    <div class="stat"><div class="num">${openCount}</div><div class="lbl">${esc(t.statIssues)}</div></div>
    <div class="stat"><div class="num">${(v.debt ?? []).length}</div><div class="lbl">${esc(t.statDebt)}</div></div>
    <div class="stat"><div class="num">${v.deferred.length}</div><div class="lbl">${esc(t.statDeferred)}</div></div>
  </section>
  <section class="card">
    <h2>${esc(t.trust)}</h2>
    ${trustItems.length ? `<ul class="list">${trustItems.join("\n      ")}</ul>` : `<p class="muted">${esc(t.emptyTrust)}</p>`}
  </section>
  <section class="card">
    <h2>${esc(t.lacks)}</h2>
    ${lackItems.length ? `<ul class="list">${lackItems.join("\n      ")}</ul>` : `<p class="muted">${esc(t.emptyLacks)}</p>`}
  </section>
  <section class="card">
    <h2>${esc(t.decide)}</h2>
    ${decideItems.length ? `<ul class="list">${decideItems.join("\n      ")}</ul>` : `<p class="muted">${esc(t.emptyDecide)}</p>`}
  </section>${imageSection}
</main>
</body>
</html>
`;
}

/** Renders a concise Markdown decision summary for GitHub/GitLab PR comments and $GITHUB_STEP_SUMMARY. */
export function renderMarkdownReport(v: Verdict, options: { lang?: "tr" | "en"; baseRef?: string; note?: string } = {}): string {
  const lang = options.lang ?? "en";
  const t = COPY[lang];
  const st = t.states[v.state];
  const icon = { verified: "✅", unchecked: "⚠️", unverified: "❓", open: "❌" }[v.state];
  const passedChecks = v.checks.filter(c => c.status === "passed");
  const failedChecks = v.checks.filter(c => c.status === "failed");
  const errChecks = v.checks.filter(c => c.status === "timeout" || c.status === "error");
  const rulesCriteria = v.criteria.filter(c => c.kind !== "debt");
  const openCount = v.findings.length + failedChecks.length + (v.criteriaAccepted ? 0 : rulesCriteria.length);

  const out: string[] = [
    `## ${icon} soz-guard: ${st.label}${options.baseRef ? ` (\`${options.baseRef}\`)` : ""}`,
    "",
    st.sub,
    "",
    `| ${t.statChecks} | ${t.statIssues} | ${t.statDebt} | ${t.statDeferred} |`,
    `|---:|---:|---:|---:|`,
    `| ${passedChecks.length} | ${openCount} | ${(v.debt ?? []).length} | ${v.deferred.length} |`,
    "",
    `### ${t.trust}`,
  ];

  const trust: string[] = [];
  for (const c of passedChecks)
    trust.push(`- **${c.name}** (\`${c.run}\`) — ${t.passedCheck} (${c.seconds}s${c.reused ? `, ${t.reused}` : ""})`);
  if (v.proof?.state === "proven") {
    trust.push(`- **${t.proofProven}:** ${v.proof.cases.map(c => c.name).join("; ")}`);
    if (v.proof.mutation && v.proof.mutation.total > 0) {
      const m = v.proof.mutation;
      trust.push(`- **${t.mutation}:** ${m.killed}/${m.total} killed${m.survived ? `, ${m.survived} survived` : ""}${m.budgetExceeded ? " (budget reached)" : ""}`);
    }
  }
  out.push(...(trust.length ? trust : [`- _${t.emptyTrust}_`]), "", `### ${t.lacks}`);

  const lacks: string[] = [];
  if (v.state === "unchecked") lacks.push(`- ${st.sub}`);
  for (const c of errChecks)
    lacks.push(`- **${c.name}** (\`${c.run}\`) — ${c.status === "timeout" ? t.timeoutCheck : t.errorCheck}`);
  if (v.proof) {
    if (v.proof.state === "missing") lacks.push(`- **${t.proofMissing}:** ${v.proof.detail}`);
    else if (v.proof.state === "unverified") lacks.push(`- **${t.proofUnverified}:** ${v.proof.detail}`);
    else if (v.proof.state === "declared") lacks.push(`- **${t.proofDeclared}:** ${v.proof.declared ?? v.proof.detail}`);
  }
  out.push(...(lacks.length ? lacks : [`- _${t.emptyLacks}_`]), "", `### ${t.decide}`);

  const decide: string[] = [];
  for (const c of failedChecks)
    decide.push(`- **${t.failedCheck}:** \`${c.name}\` (exit ${c.exitCode ?? "?"})`);
  for (const f of v.findings)
    decide.push(`- \`${f.file}:${f.line}\` **[${f.rule}]** — ${f.message}`);
  for (const c of rulesCriteria)
    decide.push(`- \`${c.file}\` **[${c.kind}]** — ${c.detail}${v.criteriaAccepted ? ` _(${t.accepted}: ${v.criteriaAccepted})_` : ""}`);
  for (const g of v.debt ?? [])
    decide.push(`- \`${g.file}\` **[${g.measure}]** ${g.before} → ${g.now}${g.detail ? ` (${g.detail})` : ""}`);
  for (const d of v.deferred)
    decide.push(`- \`${d.file}:${d.line}\` **[ignore]** — ${d.reason}`);
  out.push(...(decide.length ? decide : [`- _${t.emptyDecide}_`]));

  if (options.note?.trim()) out.push("", `> ${options.note.trim().replace(/\n/g, "\n> ")}`);
  return out.join("\n") + "\n";
}
