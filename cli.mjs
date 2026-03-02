#!/usr/bin/env node
import { createReadStream } from 'fs';
import { createInterface } from 'readline';
import { readdirSync, statSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

const PROJECTS_DIR = join(homedir(), '.claude', 'projects');
const CONCURRENCY = 8;
const JSON_MODE = process.argv.includes('--json');

// ── file discovery ──────────────────────────────────────────────────────────
function collectMainFiles() {
  const files = [];
  let dirs;
  try { dirs = readdirSync(PROJECTS_DIR); } catch { return files; }
  for (const proj of dirs) {
    const projPath = join(PROJECTS_DIR, proj);
    try {
      if (!statSync(projPath).isDirectory()) continue;
    } catch { continue; }
    let entries;
    try { entries = readdirSync(projPath); } catch { continue; }
    for (const entry of entries) {
      if (!entry.endsWith('.jsonl')) continue;
      // skip subagent directories (they'd be folders, not .jsonl here, but guard anyway)
      const fp = join(projPath, entry);
      try {
        const st = statSync(fp);
        if (st.isFile()) files.push({ path: fp, proj, mtime: st.mtime });
      } catch { continue; }
    }
  }
  return files;
}

function projectName(dir) {
  const stripped = dir.replace(/^-home-[^-]+/, '').replace(/^-/, '');
  return stripped || '~/ (home)';
}

// ── scan one file ────────────────────────────────────────────────────────────
async function scanFile(filePath) {
  let webSearch = 0;
  let webFetch = 0;
  let firstTs = null;
  return new Promise((resolve) => {
    const rl = createInterface({
      input: createReadStream(filePath, { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });
    rl.on('line', (line) => {
      if (line.includes('"WebSearch"')) webSearch++;
      if (line.includes('"WebFetch"')) webFetch++;
      if (!firstTs && line.includes('"timestamp"')) {
        const m = line.match(/"timestamp":"(\d{4}-\d{2})/)
        if (m) firstTs = m[1];
      }
    });
    rl.on('close', () => resolve({ webSearch, webFetch, firstTs }));
    rl.on('error', () => resolve({ webSearch: 0, webFetch: 0, firstTs: null }));
  });
}

// ── bar chart ────────────────────────────────────────────────────────────────
function bar(count, max, width = 24) {
  const filled = max > 0 ? Math.round((count / max) * width) : 0;
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

// ── main ─────────────────────────────────────────────────────────────────────
async function main() {
  const files = collectMainFiles();
  if (files.length === 0) {
    console.error('No session files found in ~/.claude/projects/');
    process.exit(1);
  }

  // process with concurrency cap
  const results = [];
  for (let i = 0; i < files.length; i += CONCURRENCY) {
    const batch = files.slice(i, i + CONCURRENCY);
    const batchResults = await Promise.all(
      batch.map(async (f) => ({ ...f, ...(await scanFile(f.path)) }))
    );
    results.push(...batchResults);
  }

  // ── aggregate ──────────────────────────────────────────────────────────────
  const totalSessions = results.length;
  let totalWebSearch = 0;
  let totalWebFetch = 0;
  let webSessions = 0;
  let peakCalls = 0;

  const dist = { '1-2': 0, '3-10': 0, '11-50': 0, '51+': 0 };
  const byMonth = {};   // YYYY-MM → { sessions, web }
  const byProj = {};    // proj → { sessions, web }

  for (const r of results) {
    const total = r.webSearch + r.webFetch;
    totalWebSearch += r.webSearch;
    totalWebFetch += r.webFetch;
    if (total > 0) {
      webSessions++;
      if (total > peakCalls) peakCalls = total;
      if (total <= 2)       dist['1-2']++;
      else if (total <= 10) dist['3-10']++;
      else if (total <= 50) dist['11-50']++;
      else                  dist['51+']++;
    }

    const mo = r.firstTs || r.mtime.toISOString().slice(0, 7);
    if (!byMonth[mo]) byMonth[mo] = { sessions: 0, web: 0 };
    byMonth[mo].sessions++;
    if (total > 0) byMonth[mo].web++;

    const pn = projectName(r.proj);
    if (!byProj[pn]) byProj[pn] = { sessions: 0, web: 0, calls: 0 };
    byProj[pn].sessions++;
    if (total > 0) {
      byProj[pn].web++;
      byProj[pn].calls += total;
    }
  }

  const totalWeb = totalWebSearch + totalWebFetch;
  const adoptionRate = totalSessions > 0 ? (webSessions / totalSessions * 100) : 0;
  const avgPerWeb = webSessions > 0 ? (totalWeb / webSessions) : 0;

  // ── JSON output ────────────────────────────────────────────────────────────
  if (JSON_MODE) {
    console.log(JSON.stringify({
      totalSessions, webSessions, adoptionRate: +adoptionRate.toFixed(1),
      totalWebSearch, totalWebFetch, totalWeb,
      avgPerWebSession: +avgPerWeb.toFixed(1), peakCalls,
      distribution: dist, byMonth, byProject: byProj,
    }, null, 2));
    return;
  }

  // ── CLI output ─────────────────────────────────────────────────────────────
  const W = 56;
  const line = '─'.repeat(W);

  console.log('');
  console.log('cc-web — Claude Code web search & fetch usage');
  console.log('');
  console.log(`  Total sessions:       ${totalSessions.toLocaleString()}`);
  console.log(`  Sessions w/ web:      ${webSessions.toLocaleString()} (${adoptionRate.toFixed(1)}% of sessions)`);
  console.log(`  Total web calls:      ${totalWeb.toLocaleString()}`);
  console.log(`  WebSearch:            ${totalWebSearch.toLocaleString()}  (${totalWeb > 0 ? (totalWebSearch/totalWeb*100).toFixed(1) : '0.0'}%)`);
  console.log(`  WebFetch:             ${totalWebFetch.toLocaleString()}  (${totalWeb > 0 ? (totalWebFetch/totalWeb*100).toFixed(1) : '0.0'}%)`);
  console.log(`  Avg per web session:  ${avgPerWeb.toFixed(1)} calls`);
  console.log(`  Peak in one session:  ${peakCalls}`);

  // distribution
  const maxDist = Math.max(...Object.values(dist), 1);
  console.log('');
  console.log(line);
  console.log('  Web calls per session (sessions with web)');
  console.log('');
  for (const [label, count] of Object.entries(dist)) {
    const pct = webSessions > 0 ? (count / webSessions * 100).toFixed(1) : '0.0';
    console.log(`  ${label.padEnd(8)} ${bar(count, maxDist)}  ${String(count).padStart(4)}  (${pct}%)`);
  }

  // monthly trend
  const months = Object.keys(byMonth).sort().slice(-12);
  if (months.length > 1) {
    const maxWebMonthly = Math.max(...months.map(m => byMonth[m].web), 1);
    console.log('');
    console.log(line);
    console.log('  Web sessions by month');
    console.log('');
    for (const mo of months) {
      const { sessions, web } = byMonth[mo];
      const rate = sessions > 0 ? (web / sessions * 100).toFixed(0) : '0';
      console.log(`  ${mo}  ${bar(web, maxWebMonthly)}  ${String(web).padStart(3)} sessions (${rate}% web)`);
    }
  }

  // by project
  const projList = Object.entries(byProj)
    .filter(([, d]) => d.web > 0)
    .sort((a, b) => b[1].calls - a[1].calls)
    .slice(0, 8);
  if (projList.length > 0) {
    const maxProjCalls = Math.max(...projList.map(([, d]) => d.calls), 1);
    console.log('');
    console.log(line);
    console.log('  By project (web calls, top 8)');
    console.log('');
    for (const [name, d] of projList) {
      const rate = d.sessions > 0 ? (d.web / d.sessions * 100).toFixed(0) : '0';
      const label = name.length > 22 ? name.slice(0, 21) + '…' : name;
      console.log(`  ${label.padEnd(23)} ${bar(d.calls, maxProjCalls)}  ${d.calls} calls / ${rate}%`);
    }
  }

  console.log('');
}

main().catch(e => { console.error(e.message); process.exit(1); });
