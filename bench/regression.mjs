import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import pg from "pg";
import { build } from "../server/app.ts";

// Each scenario owns its own schema, including CRM history and case numbers.
const audit = process.argv.includes("--audit");
const root = resolve(process.env.BENCH_OUTPUT_DIR ?? (audit ? "docs/performance/borrower-audit" : "docs/performance/regression"));
const database = process.env.TEST_DATABASE_URL ?? "postgres://servicing:local-demo@127.0.0.1:55438/servicing";
const sql = new pg.Pool({ connectionString: database });
const browser = (mode, env = {}, name = mode, separate = false) =>
  ({ name, args: ["bench/browser.mjs", mode], env, host: !separate });
const echo = { VOICE_ECHO_GAIN: "0.65" };
const scenarios = audit ? ["text", "voice"].flatMap(channel =>
  ["asha", "dev"].map(borrower => browser(channel === "voice" ? "voice-audit" : "audit",
    {AUDIT_BORROWER:borrower}, channel + "-" + borrower, true))) : [
  browser("options"), browser("voice-options"),
  browser("account"), browser("voice-account"),
  browser("loan-overview"), browser("voice-loan-overview"),
  browser("options-faults", {}, "options-faults", true),
  browser("voice-options-faults", {}, "voice-options-faults", true),
  {name:"unit", command:"npm", args:["test"]},
  {name:"browser-ui",args:["bench/ui.mjs"]}, browser("problem-a"),
  browser("voice-problem-a"), browser("voice-context"), browser("voice-clarify"),
  browser("voice-recall"), browser("voice-policy"), browser("voice-escalation"),
  browser("voice-policy",{VOICE_POLICY_FAULTS:"1"},"voice-policy-faults",true),
  browser("interaction"), browser("interaction",echo,"interaction-echo"),
  browser("voice-visible",echo,"voice-visible",true), browser("voice-slow",echo,"voice-slow",true),
  ...["loan","card"].flatMap(product => {
    const env = { ...echo, CASE_PRODUCT:product, VOICE_SLOW_BACKEND:"1" };
    return [
      browser("voice-case",env,"dispute-"+product,true),
      browser("voice-case",{...env,VOICE_CLIP_ECHO_GAIN:"1.5",VOICE_BARGE_AFTER_MS:"2700"},"amplified-"+product,true),
      browser("voice-case",{...env,VOICE_CLIP_ECHO_GAIN:"1.5",VOICE_CLIP_ECHO_DELAY_MS:"275",VOICE_BARGE_AFTER_MS:"2700"},"delayed-echo-"+product,true),
      browser("voice-case",{...env,VOICE_CLIP_ECHO_GAIN:"1.5",VOICE_CLIP_ECHO_DELAY_MS:"275",VOICE_BARGE_AFTER_MS:"2700",VOICE_PAUSE_GAIN:"0.65"},"quiet-caller-"+product,true),
    ];
  }),
  browser("text",{SAMPLES:"30"},"text-30"),
  {name:"voice-30",args:["bench/voice-cohorts.mjs"],host:true},
  {name:"faults",args:["bench/faults.ts"]}, {name:"actions",args:["bench/actions.ts"]},
  {name:"load",args:["bench/load.ts"]},
  {name:"intermittent",args:["bench/load.ts"],env:{LOAD_SIZES:"100",CADENCE_MS:"2000",LOAD_PROFILE:"intermittent"}},
];
const filters = process.argv.slice(2).filter(arg => arg !== "--audit");
const reportOnly = filters.length === 1 && filters[0] === "--report";
assert(reportOnly || filters.every(arg => scenarios.some(s => s.name === arg)), "Unknown regression scenario");
const selected = reportOnly ? [] : filters.length
  ? [...new Set(filters)].map(name => scenarios.find(s => s.name === name))
  : scenarios;
if (selected.some(s => s.args.some(arg => arg === "interaction" || arg.startsWith("voice") || arg === "bench/voice-cohorts.mjs")))
  assert(process.env.OPENAI_API_KEY, "Load the project .env for live tests.");
await mkdir(root, {recursive:true});
async function run(s) {
  const schema = "regression_" + randomUUID().replaceAll("-", "");
  const target = new URL(database);
  target.searchParams.set("options", "-c search_path=" + schema);
  const dir = join(root,s.name);
  await mkdir(dir,{recursive:true});
  const file = await open(join(dir,"run.log"),"w");
  const start = Date.now();
  let runtime, created = false, passed = false, error;
  console.log("Starting",s.name);
  try {
    await sql.query("CREATE SCHEMA " + schema);
    created = true;
    const env = { ...process.env, ...s.env, DATABASE_URL:target.href, BENCH_OUTPUT_DIR:dir,
      COHORT_REPORT:join(dir,"voice-cohorts.json") };
    if (s.host) {
      runtime = await build({ databaseUrl:target.href, apiKey:process.env.OPENAI_API_KEY });
      env.DEMO_URL = await runtime.app.listen({port:0,host:"127.0.0.1"});
    }
    const exit = await new Promise((resolve, reject) => {
      const child = spawn(s.command ?? process.execPath, s.args, { env, stdio:["ignore",file.fd,file.fd] });
      child.once("error",reject);
      child.once("close",resolve);
    });
    assert.equal(exit,0,"Scenario exited unsuccessfully");
    if (["load","intermittent"].includes(s.name)) {
      const data = JSON.parse(await readFile(join(dir,s.name === "load" ? "backend.json":"intermittent.json"),"utf8"));
      assert(data.results.every(r => r.errors === 0 && r.completed === r.offered),"Load dropped turns");
    }
    passed = true;
  } catch (e) {
    error = e.message;
  } finally {
    if (runtime) await runtime.app.close();
    if (created) await sql.query("DROP SCHEMA " + schema + " CASCADE");
    await file.close();
  }
  const result = {scenario:s.name,passed,started:new Date(start).toISOString(),durationSeconds:Math.round((Date.now()-start)/1000),error};
  await writeFile(join(dir,"result.json"),JSON.stringify(result,null,2)+"\n");
  console.log(passed ? "Passed" : "FAILED",s.name,result.durationSeconds+"s");
  return result;
}
try {
  const queue = selected.filter(s => !["voice-30","load","intermittent"].includes(s.name));
  async function next() {
    for (let task = queue.shift(); task; task = queue.shift()) await run(task);
  }
  await Promise.all([next(),next()]);
  for (const task of selected.filter(s => ["voice-30","load","intermittent"].includes(s.name))) await run(task);
  const report = [];
  for (const s of scenarios) {
    try { report.push(JSON.parse(await readFile(join(root,s.name,"result.json"),"utf8"))); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      report.push({scenario:s.name,passed:null});
    }
  }
  await writeFile(join(root,"summary.json"),JSON.stringify(report,null,2)+"\n");
  if (reportOnly) console.log(report.filter(r => r.passed).length + "/" + scenarios.length + " scenarios passed.");
  if (report.some(r => (reportOnly || selected.some(s => s.name === r.scenario)) && !r.passed)) process.exitCode=1;
} finally { await sql.end(); }
