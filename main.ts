// Undervisited Radar: rank the Roblox games most likely to break out.
//
// Reads one snapshot JSON from <input>/<id>.in and writes
// {"ranked": [...]} to <output>/<id>.out. Zero dependencies, Node 22+.
//
// Usage: node main.ts [inputDir] [outputDir]   (defaults: /input /output,
// or $MAKEFUN_INPUT_DIR / $MAKEFUN_OUTPUT_DIR when the grader sets them)
//
// Model (fitted on the 12 public practice snapshots):
//   * A week where nothing breaks out is recognised from the whole
//     platform's drift: when the platform's last-7-day visits are barely
//     above its first-7-day visits, the answer is an empty list.
//   * Every eligible game gets a breakout probability from a lognormal
//     projection: its current daily pace, times a growth multiplier fitted
//     to the median 30-day multiple for its recent log-slope, times a
//     quality factor from its favorites ratio and session length, is the
//     median of what it will earn in the next 30 days; the spread of that
//     multiple turns the projection into a probability of reaching 100k.
//   * Games are split by how much history they have, not by age: a game
//     with 6 or fewer nonzero days is a launch (its pace is its latest
//     day, and the slope over its nonzero days says whether the launch is
//     still rising or already fading); a game with 7+ nonzero days is
//     scored on its recent slope. Slopes are always computed over nonzero
//     days only: the zeros before a release would otherwise fake a steep
//     rise. A steep slope that is smooth and sustained is a launch ramp
//     and is capped; a steep slope with a jump, or one that only shows in
//     the last 7 days, collapses (those games never break out in practice),
//     and a single day jumping 6x or more is a spike that fades.
//   * The list length follows the expected number of breakouts: when the
//     summed probabilities reach 7 or more the week is viral-like and the
//     full 10 are listed; otherwise the count is the rounded sum.

import { readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

// Fitted constants. Each was read off the 12 public practice snapshots:
// the growth multiplier from the median 30-day multiple per log-slope
// band, the quality exponents from how the breakout rate rises with the
// favorites ratio and session length, the spread from the interquartile
// range of those multiples, and the drift gate from the gap between the
// no-breakout weeks (drift <= 1.061) and the breakout weeks (>= 1.088).
const TUNED = {
  driftGate: 1.07,
  minBestProb: 0.05,
  viralExpectation: 7,
  growthBase: 28,
  growthExp: 10,
  collapseMult: 14,
  collapseSlope: 0.28,
  cappedSlope: 0.25,
  launchMult: 22,
  launchRiseK: 4,
  qualityFavExp: 0.5,
  qualitySessExp: 0.5,
  spreadGrowth: 0.75,
  spreadLaunch: 1.0,
  oldAgeDrag: 0.7,
  veryOldAgeDrag: 0.5,
} as const;

interface Game {
  id: string;
  visits: number;
  favorites: number;
  avg_session_min: number;
  days_since_release: number;
  daily_visits: number[];
}

interface Snapshot {
  games: Game[];
}

interface Features {
  nz: number;
  last: number;
  last3: number;
  slope7: number;
  slopeAll: number;
  slopeNonzero: number;
  maxJump: number;
  spike: number;
  favRatio: number;
  session: number;
  age: number;
  need: number;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

// Ordinary-least-squares slope of y over x = 0..n-1.
function olsSlope(y: number[]): number {
  const n = y.length;
  if (n < 2) return 0;
  let sx = 0;
  let sy = 0;
  let sxy = 0;
  let sx2 = 0;
  for (let i = 0; i < n; i++) {
    sx += i;
    sy += y[i];
    sxy += i * y[i];
    sx2 += i * i;
  }
  const denom = n * sx2 - sx * sx;
  return denom === 0 ? 0 : (n * sxy - sx * sy) / denom;
}

// Standard normal CDF (Abramowitz-Stegun 7.1.26, |error| < 1.5e-7).
function normalCdf(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp((-z * z) / 2);
  const p =
    d *
    t *
    (0.3193815 +
      t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z > 0 ? 1 - p : p;
}

function features(g: Game): Features {
  const d = g.daily_visits;
  const n = d.length;
  const last = d[n - 1];
  const last3 = (d[n - 1] + d[n - 2] + (n > 2 ? d[n - 3] : d[n - 2])) / 3;
  // Nonzero history only: the zeros before a release are not days of play.
  const nonzero = d.filter((v) => v > 0);
  const nz = nonzero.length;
  const logNonzero = nonzero.map((v) => Math.log(v + 1));
  const slopeNonzero = olsSlope(logNonzero);
  const slope7 = nz >= 7 ? olsSlope(logNonzero.slice(-7)) : slopeNonzero;
  const slopeAll = olsSlope(logNonzero);
  let maxDay = 0;
  for (const v of d) if (v > maxDay) maxDay = v;
  const spike = maxDay / Math.max(1, last3);
  let maxJump = 1;
  for (let i = 1; i < n; i++) {
    if (d[i - 1] > 0) maxJump = Math.max(maxJump, d[i] / d[i - 1]);
  }
  return {
    nz,
    last,
    last3,
    slope7,
    slopeAll,
    slopeNonzero,
    maxJump,
    spike,
    favRatio: g.visits > 0 ? g.favorites / g.visits : 0,
    session: g.avg_session_min,
    age: g.days_since_release,
    need: 100000 - g.visits,
  };
}

// Breakout probability for one eligible game.
function breakoutProb(g: Game): number {
  const f = features(g);
  // Quality: favorites ratio and session length, each worth about a
  // doubling of the breakout rate across its range in practice.
  const quality =
    Math.pow(clamp(f.favRatio / 0.05, 0.25, 2.5), TUNED.qualityFavExp) *
    Math.pow(clamp(f.session / 14, 0.4, 2.0), TUNED.qualitySessExp);

  let pace: number;
  let multiplier: number;
  let spread: number;
  if (f.nz <= 6) {
    // Launch: the latest day is the pace. Level shapes the odds (a launch
    // under ~700/day rarely reaches 100k; over ~2000/day it has usually
    // already peaked), and the slope over its nonzero days says whether
    // the launch is still rising or already fading.
    pace = f.last;
    let level = 1;
    if (f.last < 700) level = 0.4 + 0.6 * (f.last / 700);
    else if (f.last > 2000) level = Math.pow(2000 / f.last, 0.5);
    const rise = clamp(Math.exp(TUNED.launchRiseK * f.slopeNonzero), 0.2, 2.0);
    multiplier = TUNED.launchMult * level * rise;
    spread = TUNED.spreadLaunch;
  } else {
    // Established game: the last-3-day pace, grown at its recent slope.
    // The multiplier is the fitted median 30-day multiple for that slope:
    // ~28x flat, ~70x at 0.1/day, ~170x at 0.2/day.
    pace = f.last3;
    let slope = f.slope7;
    let collapsed = false;
    if (slope > TUNED.collapseSlope) {
      if (f.maxJump < 2.0 && f.slopeAll > 0.15) slope = TUNED.cappedSlope;
      else collapsed = true;
    }
    multiplier = collapsed
      ? TUNED.collapseMult
      : TUNED.growthBase * Math.exp(TUNED.growthExp * slope);
    spread = TUNED.spreadGrowth;
  }

  // Old games break out less often; one-day spikes fade within days.
  let drag = 1;
  if (f.age > 120) drag = TUNED.veryOldAgeDrag;
  else if (f.age > 60) drag = TUNED.oldAgeDrag;
  let penalty = 1;
  if (f.maxJump >= 6) penalty = 0.05;
  else if (f.maxJump >= 3) penalty = 0.4;
  else if (f.spike > 2.5) penalty = 0.5;

  const median = pace * multiplier * quality * drag * penalty;
  const z =
    (Math.log(Math.max(1, f.need)) - Math.log(Math.max(1, median))) / spread;
  return clamp(1 - normalCdf(z), 0, 0.98);
}

// Ratio of the platform's last-7-day visits to its first-7-day visits,
// or null when the snapshot does not carry 14 days.
function platformDrift(games: Game[]): number | null {
  if (games.length === 0) return null;
  if (games[0].daily_visits.length !== 14) return null;
  let older = 0;
  let recent = 0;
  for (const g of games) {
    const d = g.daily_visits;
    for (let i = 0; i < 7; i++) older += d[i];
    for (let i = 7; i < 14; i++) recent += d[i];
  }
  return older > 0 ? recent / older : null;
}

function main(): void {
  // The grader mounts the case at /input and /output (docker driver), or
  // hands the directories over in MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR
  // (process driver). Command-line arguments override both, for local runs.
  const inputDir =
    process.argv[2] ?? process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const outputDir =
    process.argv[3] ?? process.env.MAKEFUN_OUTPUT_DIR ?? "/output";

  const inFiles = readdirSync(inputDir)
    .filter((f) => f.endsWith(".in"))
    .sort();
  if (inFiles.length === 0) throw new Error("no .in file in " + inputDir);
  const inFile = inFiles[0];
  const caseId = inFile.slice(0, -3);

  const snap: Snapshot = JSON.parse(
    readFileSync(join(inputDir, inFile), "utf8"),
  );
  const games = snap.games;

  let ranked: string[] = [];

  // A flat or falling platform means a week where nothing breaks out.
  const drift = platformDrift(games);
  const quietWeek = drift !== null && drift < TUNED.driftGate;

  if (!quietWeek) {
    const scored: { id: string; p: number }[] = [];
    let total = 0;
    let best = 0;
    for (const g of games) {
      if (g.visits >= 25000) continue;
      const p = breakoutProb(g);
      scored.push({ id: g.id, p });
      total += p;
      if (p > best) best = p;
    }
    if (best >= TUNED.minBestProb) {
      scored.sort((a, b) => {
        if (b.p !== a.p) return b.p - a.p;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
      // List the expected number of breakouts; when that expectation
      // reaches the viral threshold the week is viral-like and the
      // full 10 go out.
      const k =
        total >= TUNED.viralExpectation
          ? 10
          : clamp(Math.round(total), 1, 10);
      ranked = scored.slice(0, k).map((s) => s.id);
    }
  }

  mkdirSync(outputDir, { recursive: true });
  writeFileSync(
    join(outputDir, caseId + ".out"),
    JSON.stringify({ ranked }) + "\n",
    "utf8",
  );
}

main();
