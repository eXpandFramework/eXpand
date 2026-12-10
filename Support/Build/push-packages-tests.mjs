/**
 * Behavior contract for the publish gate.
 *
 * The gate decides what a refused push means, and the failure it replaces was a
 * run that reported success while nothing landed: on 2026-12-09 every package was
 * refused and the job still went green, so the release pipeline that waits on it
 * published a GitHub release for a version nuget.org did not carry.
 *
 * Every case drives the shipped file. The one seam is `Invoke-NugetPush`, the
 * single nuget call: a case redefines it to answer the exit code nuget would, and
 * every refusal path below then runs for real. The no-exit-code case instead runs
 * the REAL `Invoke-NugetPush` against a stub executable, because "answers
 * nothing" is a property of the process, not of the function.
 *
 * Run: node Support/Build/push-packages-tests.mjs
 *
 * One child process per run, and each case is its own child, so a case that
 * changes directory or the environment cannot leak into the next one.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(self), "..", "..");
const GATE = "Support/Build/PushPackages.ps1";
const WORKFLOW = ".github/workflows/publish-nuget.yml";
const FEED = "https://api.nuget.org/v3/index.json";

function pwsh(command, cwd = root) {
  const res = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", command], {
    cwd,
    encoding: "utf8",
    timeout: 240_000,
    windowsHide: true,
  });
  return { code: res.status ?? -1, text: `${res.stdout ?? ""}${res.stderr ?? ""}` };
}

/** A PowerShell body run after dot-sourcing the real gate, in its own temp folder. */
function gate(body) {
  return `
$ErrorActionPreference = "stop"
$dir = Join-Path $env:TEMP ("rxaf-push-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $dir | Out-Null
try {
  . ./${GATE}
  ${body}
}
finally {
  Remove-Item $dir -Force -Recurse -ErrorAction SilentlyContinue
}
`;
}

/** A package file named the way the build names it. */
function nupkg(name) {
  return `Set-Content -LiteralPath (Join-Path $dir '${name}') -Value 'x'`;
}

function case_(id, ok, detail) {
  console.log(`CASE ${id} ${ok ? "ok" : "fail"} ${String(detail).replace(/\s+/g, " ").trim().slice(0, 400)}`);
}

/** Every byte outside ASCII in the given files, as file:line:codepoint. */
function nonAsciiHits(files) {
  const hits = [];
  for (const name of files) {
    const bytes = readFileSync(path.join(root, name));
    const text = bytes.toString("utf8");
    if (Buffer.byteLength(text, "utf8") !== bytes.length) hits.push(`${name}: not valid UTF-8`);
    text.split(/\r?\n/).forEach((line, i) => {
      for (const ch of line) {
        const cp = ch.codePointAt(0);
        if (cp > 127) hits.push(`${name}:${i + 1}:U+${cp.toString(16).toUpperCase().padStart(4, "0")}`);
      }
    });
  }
  return hits;
}

/** Parse a script with Windows PowerShell, the host that misreads BOM-less UTF-8. */
function windowsParse(files) {
  const dir = mkdtempSync(path.join(tmpdir(), "rxaf-parse-"));
  try {
    const driver = path.join(dir, "parse.ps1");
    writeFileSync(
      driver,
      `param([string[]]$Files)
$bad = 0
foreach ($f in $Files) {
  $tokens = $null
  $errors = $null
  [void][System.Management.Automation.Language.Parser]::ParseFile($f, [ref]$tokens, [ref]$errors)
  foreach ($e in $errors) {
    Write-Output "PARSEFAIL $f : $($e.Message)"
    $bad++
  }
}
if ($bad -gt 0) { exit 2 }
`,
      "utf8"
    );
    const res = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", driver, ...files.map((f) => path.join(root, f))],
      { encoding: "utf8", timeout: 240_000, windowsHide: true }
    );
    return { code: res.status ?? -1, text: `${res.stdout ?? ""}${res.stderr ?? ""}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv.includes("--drive")) {
  drive();
} else {
  runDriver();
}

function drive() {
  // T1 A refused push fails the run and names the package. The loop stops there.
  {
    const res = pwsh(
      gate(`
${nupkg("Xpand.Extensions.4.261.7.nupkg")}
${nupkg("Xpand.Extensions.XAF.4.261.7.nupkg")}
$global:pushes = @()
function Invoke-NugetPush { param($Path, $Source, $ApiKey, [switch]$SkipDuplicate) $global:pushes += (Split-Path $Path -Leaf); return 1 }
$packages = Get-PublishPackage -Folder $dir
try {
  Push-PublishPackage -Packages $packages -Source '${FEED}' -ApiKey 'k' | Out-Null
  "NOFAIL"
}
catch {
  "OUT=$($_.Exception.Message)"
}
"PUSHES=$($global:pushes.Count)"
"ASKED=$($global:pushes -join ',')"
`)
    );
    const out = /OUT=([^\r\n]*)/.exec(res.text)?.[1] ?? "";
    case_(
      "T1",
      res.code === 0 &&
        out.includes("Publish failed") &&
        out.includes("Xpand.Extensions.4.261.7.nupkg") &&
        out.includes("code 1") &&
        /PUSHES=1\b/.test(res.text) &&
        !res.text.includes("Xpand.Extensions.XAF"),
      `refused push must fail and stop: ${res.text}`
    );
  }

  // T2 An accepted push reports how many packages landed.
  {
    const res = pwsh(
      gate(`
${nupkg("Xpand.Extensions.4.261.7.nupkg")}
function Invoke-NugetPush { param($Path, $Source, $ApiKey, [switch]$SkipDuplicate) return 0 }
$packages = Get-PublishPackage -Folder $dir
$pushed = Push-PublishPackage -Packages $packages -Source '${FEED}' -ApiKey 'k'
"OUT=OK pushed=$pushed"
`)
    );
    case_("T2", res.code === 0 && /OUT=OK pushed=1\b/.test(res.text), `accepted push must count: ${res.text}`);
  }

  // T3 An empty package folder is a refusal that names the folder, never "pushed: 0".
  {
    const res = pwsh(
      gate(`
try {
  Get-PublishPackage -Folder $dir
  "NOFAIL"
}
catch {
  "OUT=$($_.Exception.Message)"
}
`)
    );
    const out = /OUT=([^\r\n]*)/.exec(res.text)?.[1] ?? "";
    case_(
      "T3",
      res.code === 0 && out.includes("no *.nupkg") && out.includes("must not report success"),
      `an empty folder must refuse: ${res.text}`
    );
  }

  // T4 A nuget call that answers no exit code is a refusal, never a zero. This runs
  // the REAL Invoke-NugetPush against a stub that prints and returns.
  {
    const res = pwsh(
      gate(`
${nupkg("Xpand.Extensions.4.261.7.nupkg")}
$stub = Join-Path $dir 'nuget-stub.ps1'
Set-Content -LiteralPath $stub -Value 'Write-Output "silent"'
function Get-NugetPath { return $stub }
$package = (Get-PublishPackage -Folder $dir)[0]
try {
  $code = Invoke-NugetPush -Path $package.FullName -Source '${FEED}' -ApiKey 'k'
  "NOFAIL code=$code"
}
catch {
  "OUT=$($_.Exception.Message)"
}
`)
    );
    const out = /OUT=([^\r\n]*)/.exec(res.text)?.[1] ?? "";
    case_(
      "T4",
      res.code === 0 && out.includes("no exit code") && !res.text.includes("NOFAIL"),
      `silence from nuget must refuse: ${res.text}`
    );
  }

  // T5 A file whose name carries no id and version is refused before any push.
  {
    const res = pwsh(
      gate(`
${nupkg("not-a-package.nupkg")}
$global:asked = 0
function Invoke-NugetPush { param($Path, $Source, $ApiKey, [switch]$SkipDuplicate) $global:asked++; return 0 }
try {
  Push-PackageFolder -Folder $dir -Source '${FEED}' -ApiKey 'k' | Out-Null
  "NOFAIL"
}
catch {
  "OUT=$($_.Exception.Message)"
}
"ASKED=$($global:asked)"
`)
    );
    const out = /OUT=([^\r\n]*)/.exec(res.text)?.[1] ?? "";
    case_(
      "T5",
      res.code === 0 && out.includes("not named") && /ASKED=0\b/.test(res.text),
      `an unreadable name must refuse before any push: ${res.text}`
    );
  }

  // T6 The workflow reads no stored key and mints a one-hour one per run.
  {
    const workflow = readFileSync(path.join(root, WORKFLOW), "utf8");
    const problems = [];
    if (!/uses:\s*NuGet\/login@v1/.test(workflow)) problems.push("no NuGet/login@v1");
    if (!/id-token:\s*write/.test(workflow)) problems.push("no id-token: write");
    if (!/steps\.login\.outputs\.NUGET_API_KEY/.test(workflow)) problems.push("key not taken from the login step");
    if (/NUGET_API_KEY\s*:\s*\$\{\{\s*secrets\./i.test(workflow)) problems.push("key comes from a stored secret");
    if (/\$\{\{\s*secrets\.(NUGET_API_KEY|NugetApiKey|NuGetApiKey)/.test(workflow)) problems.push("a stored nuget key secret is referenced");
    case_("T6", problems.length === 0, problems.join("; "));
  }

  // T7 The workflow publishes the release's own package zip, and a pre-release is a
  // green skip whose reason is on the run page, with every push step gated on it.
  {
    const workflow = readFileSync(path.join(root, WORKFLOW), "utf8");
    const problems = [];
    if (!/types:\s*\[published\]/.test(workflow)) problems.push("not triggered by a published release");
    if (!/Nupkg-\*\.zip/.test(workflow)) problems.push("does not read the release's Nupkg zip");
    if (!workflow.includes("Push-PublishPackage")) problems.push("does not call the shared gate");
    if (!/publish=false/.test(workflow) || !/GITHUB_STEP_SUMMARY/.test(workflow)) problems.push("pre-release skip is not reported");
    const gated = (workflow.match(/if:\s*steps\.rel\.outputs\.publish == 'true'/g) ?? []).length;
    if (gated !== 3) problems.push(`expected 3 gated steps, found ${gated}`);
    if (!/-SkipDuplicate/.test(workflow)) problems.push("re-run is not idempotent");
    case_("T7", problems.length === 0, problems.join("; "));
  }

  // T8 The gate carries no byte outside ASCII, and Windows PowerShell parses it.
  {
    const hits = nonAsciiHits([GATE]);
    const parsed = windowsParse([GATE]);
    case_(
      "T8",
      hits.length === 0 && parsed.code === 0 && !parsed.text.includes("PARSEFAIL"),
      hits.length ? hits.join(", ") : parsed.text
    );
  }
}

function runDriver() {
  const res = spawnSync(process.execPath, [self, "--drive"], { encoding: "utf8", timeout: 900_000, windowsHide: true });
  const cases = new Map();
  for (const line of `${res.stdout ?? ""}${res.stderr ?? ""}`.split(/\r?\n/)) {
    const m = /^CASE (\w+) (ok|fail) (.*)$/.exec(line);
    if (m) cases.set(m[1], { ok: m[2] === "ok", detail: m[3] });
  }

  let ok = 0;
  let fail = 0;
  const report = (name, condition, detail) => {
    if (condition) {
      ok++;
      console.log(`PASS ${name}`);
    } else {
      fail++;
      console.log(`FAIL ${name} — ${detail}`);
    }
  };

  const names = [
    ["T1", "a refused push fails the run and names the package"],
    ["T2", "an accepted push reports how many packages landed"],
    ["T3", "an empty package folder is a refusal that names the folder"],
    ["T4", "a nuget call that answers no exit code is a refusal"],
    ["T5", "a file whose name carries no id and version is a refusal"],
    ["T6", "the workflow reads no stored key and mints a one-hour one per run"],
    ["T7", "the workflow publishes from the release's own package zip and skips a pre-release green"],
    ["T8", "the gate file carries no byte outside ASCII so Windows PowerShell can parse it"],
  ];

  report(`driver ran all ${names.length} cases`, cases.size === names.length, `ran ${cases.size}`);
  for (const [id, name] of names) {
    const t = cases.get(id);
    report(`${id} ${name}`, t?.ok === true, t?.detail ?? "no result");
  }

  console.log(`\n${ok} passed, ${fail} failed`);
  if (fail > 0) process.exitCode = 1;
}
