// What the Resources tree shows, with no Herdr or GPUI in it, so tests can run it.
// One machine at a time: the caller samples each machine and builds its tree, then tagMachine() keeps their ids apart.

// The machine's own figures: memory, cores, disks, network counters, GPU. true: no nvidia-smi must not fail the sample.
const SYS_SCRIPT =
  "grep -E '^(MemTotal|MemAvailable):' /proc/meminfo; nproc; getconf CLK_TCK; getconf PAGESIZE; id -u; cat /proc/uptime; " +
  "echo '<<df>>'; df -kP / /home 2>/dev/null | tail -n +2; echo '<<net>>'; cat /proc/net/dev 2>/dev/null; " +
  "echo '<<gpu>>'; nvidia-smi --query-gpu=memory.used,memory.total,utilization.gpu --format=csv,noheader,nounits 2>/dev/null; true";

/** The one shell command a refresh runs: every process's stat line, then pid + full command line, then the machine's figures. */
// Git for Windows puts sh on PATH, and its fake /proc lists only its own processes: refuse it so the caller uses PowerShell.
export const SAMPLE_SCRIPT =
  "case $(uname -s) in MINGW*|MSYS*|CYGWIN*) exit 1;; esac; cat /proc/[0-9]*/stat 2>/dev/null; echo '<<cg>>'; grep -H '' /proc/[0-9]*/cgroup 2>/dev/null; echo '<<io>>'; grep -HE '^(read|write)_bytes' /proc/[0-9]*/io 2>/dev/null; echo '<<ps>>'; ps -eo pid=,uid=,args=; echo '<<sys>>'; " + SYS_SCRIPT;


/** GPU memory and load from nvidia-smi's CSV (one line per card, MiB and %), summed; null with no card or no nvidia-smi. */
// shortcut: NVIDIA only, AMD and Intel cards show nothing; add their tools when a machine has one.
export function parseGpu(text = "") {
  const rows = text.split("\n").map((l) => l.split(",").map((x) => Number(x.trim()))).filter((r) => r.length === 3 && r.every(Number.isFinite));
  if (!rows.length) return null;
  return { used: rows.reduce((a, r) => a + r[0], 0) * 1024 ** 2, total: rows.reduce((a, r) => a + r[1], 0) * 1024 ** 2, util: Math.max(...rows.map((r) => r[2])) };
}

/** Parses SAMPLE_SCRIPT output into { procs: Map<pid, proc>, sys: { memTotal, memAvail, cores } }. */
// Splits at a marker line. Plain indexOf, not a regex: the app's script engine is cut off ("interrupted") when a
// regex split runs over a busy machine's 600 KB sample, and the machine then never shows.
function cut(text, marker) {
  const at = text.startsWith(marker + "\n") ? 0 : text.indexOf("\n" + marker + "\n") + 1;
  return at === 0 && !text.startsWith(marker + "\n") ? [text, ""] : [text.slice(0, at), text.slice(at + marker.length + 1)];
}

export function parseSample(text) {
  // Markers on a line of their own: the sampling shell's own command line (in the ps list) holds them too.
  const [procPart, rest] = cut(text, "<<ps>>");
  const [statPart, cgAll] = cut(procPart, "<<cg>>");
  const [cgPart, ioPart] = cut(cgAll, "<<io>>");
  // "/proc/<pid>/io:read_bytes: N": bytes that really went to or came from disk. Only your own processes can be read.
  const ioBytes = new Map();
  for (const line of ioPart.split("\n")) {
    const m = /^\/proc\/(\d+)\/io:\w+:\s*(\d+)$/.exec(line);
    if (m) ioBytes.set(Number(m[1]), (ioBytes.get(Number(m[1])) ?? 0) + Number(m[2]));
  }
  // cgroup v2: "/proc/<pid>/cgroup:0::/user.slice/.../<unit>"; the last path part names the systemd unit.
  const units = new Map();
  for (const line of cgPart.split("\n")) {
    const m = /^\/proc\/(\d+)\/cgroup:0::.*\/([^/]+)$/.exec(line);
    if (m) units.set(Number(m[1]), m[2]);
  }
  const [psPart, sysAll] = cut(rest, "<<sys>>");
  const [sysPart, dfAll] = cut(sysAll, "<<df>>");
  const [dfNet, gpuPart] = cut(dfAll, "<<gpu>>");
  const [dfPart, netPart] = cut(dfNet, "<<net>>");
  // /proc/net/dev: "eth0: rx_bytes (7 more) tx_bytes ...". Loopback, container and bridge links would count traffic twice.
  let net = null;
  for (const line of netPart.split("\n")) {
    const m = /^\s*([^:\s]+):\s*(.+)$/.exec(line);
    if (!m || /^(lo|veth|docker|br-|virbr|tailscale|tun|wg)/.test(m[1])) continue;
    const f = m[2].trim().split(/\s+/).map(Number);
    if (f.length < 9) continue;
    net = { rx: (net?.rx ?? 0) + f[0], tx: (net?.tx ?? 0) + f[8] };
  }
  // df -kP: filesystem, 1K blocks, used, available, capacity, mount. / and /home are often one filesystem: keep it once.
  const disks = [], seenFs = new Set();
  for (const line of dfPart.split("\n")) {
    const c = line.trim().split(/\s+/);
    if (c.length < 6 || seenFs.has(c[0]) || !Number(c[1])) continue;
    seenFs.add(c[0]);
    disks.push({ name: c[5], total: Number(c[1]) * 1024, free: Number(c[3]) * 1024 });
  }
  const sysLines = sysPart.trim().split("\n");
  const kb = (name) => Number(/(\d+)/.exec(sysLines.find((l) => l.startsWith(name)) ?? "")?.[1] ?? 0) * 1024;
  const nums = sysLines.filter((l) => /^\d+$/.test(l.trim())).map(Number);
  const [cores = 1, hz = 100, page = 4096, uid = -1] = nums;
  const uptime = Number(/^(\d+\.\d+) /m.exec(sysPart)?.[1] ?? 0);
  const args = new Map(), uids = new Map();
  for (const line of psPart.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) { args.set(Number(m[1]), m[3]); uids.set(Number(m[1]), Number(m[2])); }
  }
  const procs = new Map();
  for (const line of statPart.split("\n")) {
    // comm can hold spaces and brackets, so split around the last ")".
    const open = line.indexOf("("), close = line.lastIndexOf(")");
    if (open < 0 || close < open) continue;
    const pid = Number(line.slice(0, open));
    const f = line.slice(close + 2).split(" ");
    if (!pid || f.length < 22) continue;
    procs.set(pid, {
      pid,
      comm: line.slice(open + 1, close),
      ppid: Number(f[1]),
      ticks: Number(f[11]) + Number(f[12]),
      threads: Number(f[17]),
      ageS: uptime ? Math.max(0, uptime - Number(f[19]) / hz) : 0,
      mine: uids.get(pid) === uid,
      unit: units.get(pid) ?? "",
      rss: Number(f[21]) * page,
      args: args.get(pid) ?? "",
      ioBytes: ioBytes.get(pid),
    });
  }
  return { procs, sys: { memTotal: kb("MemTotal"), memAvail: kb("MemAvailable"), cores, hz, uid, disks, gpu: parseGpu(gpuPart), net } };
}

/** Windows has no /proc: one Windows PowerShell call gives every process as [pid, ppid, name, cmdline, rss, cpu100ns, threads, ageS, mine, ioBytes]. */
// shortcut: Windows counts all of a process's I/O (files, pipes, network); Linux counts disk only. Per-process network needs admin tracing on both.
export const WIN_SAMPLE_SCRIPT =
  "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $now=Get-Date; " +
  "$os=Get-CimInstance Win32_OperatingSystem; $me=(Get-Process -Id $PID).SessionId; " +
  "@{ sys=@{ memTotal=[double]$os.TotalVisibleMemorySize*1024; memAvail=[double]$os.FreePhysicalMemory*1024; cores=[Environment]::ProcessorCount; " +
  // shortcut: every adapter but loopback and tunnels is summed, so a Hyper-V switch can count traffic twice.
  "net=$(try { $n=Get-CimInstance Win32_PerfRawData_Tcpip_NetworkInterface | Where-Object { $_.Name -notmatch 'Loopback|isatap|Teredo' }; " +
  ",@([double](($n | Measure-Object BytesReceivedPersec -Sum).Sum), [double](($n | Measure-Object BytesSentPersec -Sum).Sum)) } catch { $null }); " +
  "disks=@(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { ,@($_.DeviceID, [double]$_.Size, [double]$_.FreeSpace) }); " +
  "gpu=$(try { (nvidia-smi --query-gpu=memory.used,memory.total,utilization.gpu --format=csv,noheader,nounits 2>$null) -join [char]10 } catch { '' }) }; " +
  "procs=@(Get-CimInstance Win32_Process | ForEach-Object { ,@($_.ProcessId, $_.ParentProcessId, $_.Name, $_.CommandLine, [double]$_.WorkingSetSize, " +
  "[double]($_.KernelModeTime + $_.UserModeTime), $_.ThreadCount, $(if ($_.CreationDate) { ($now - $_.CreationDate).TotalSeconds } else { 0 }), ($_.SessionId -eq $me), [double]($_.ReadTransferCount + $_.WriteTransferCount)) }) } " +
  "| ConvertTo-Json -Compress -Depth 4";

/** Parses WIN_SAMPLE_SCRIPT output into the same shape as parseSample. CPU time is in 100 ns units, so hz is 1e7. */
export function parseWindowsSample(text) {
  const { sys = {}, procs: rows = [] } = JSON.parse(text);
  const exe = (s) => s.replace(/\.exe$/i, "");
  const procs = new Map();
  // ConvertTo-Json flattens a one-process list to a bare row; never happens on a live machine, but stay safe.
  for (const [pid, ppid, name, cmd, rss, ticks, threads, ageS, mine, ioBytes] of Array.isArray(rows[0]) ? rows : [rows]) {
    if (!pid) continue;
    // Forward slashes and no ".exe", so kindOf reads "C:\x\bun.exe run a.ts" like "/x/bun run a.ts".
    const args = (cmd ?? "").replace(/"/g, "").replace(/\\/g, "/").replace(/\.exe\b/gi, "");
    procs.set(pid, { pid, comm: exe(name ?? ""), ppid, ticks, threads, ageS: Math.max(0, ageS), mine: Boolean(mine), unit: "", rss, args, ioBytes: ioBytes ?? undefined });
  }
  // Windows never hands an orphan to pid 1: its ppid stays dead, or is reused by a younger process.
  // A dev tool whose parent is a system svchost was started by a Windows service (most likely Task Scheduler):
  // the nearest thing to a systemd unit. shortcut: svchost hides which service it runs from a non-admin read.
  for (const p of procs.values()) {
    const parent = procs.get(p.ppid);
    if (!parent || parent.ageS < p.ageS) p.orphan = true;
    else if (/^svchost$/i.test(parent.comm) && !parent.mine) p.unit = WIN_SERVICE;
  }
  const d = sys.disks ?? [];
  const disks = (Array.isArray(d[0]) ? d : d.length ? [d] : []).filter((r) => r[1] > 0).map(([name, total, free]) => ({ name, total, free }));
  return { procs, sys: { memTotal: sys.memTotal ?? 0, memAvail: sys.memAvail ?? 0, cores: sys.cores ?? 1, hz: 1e7, uid: -1, disks, gpu: parseGpu(sys.gpu ?? ""), net: Array.isArray(sys.net) ? { rx: sys.net[0], tx: sys.net[1] } : null } };
}

/** Live CPU % of one core per pid, from two samples' tick counts. A pid not in `prev` (new, or first look) gets 0. */
export function cpuOf(prev, procs, elapsedMs, hz = 100) {
  const out = new Map();
  for (const [pid, p] of procs) {
    const before = prev?.get(pid);
    out.set(pid, before !== undefined && elapsedMs > 0 ? Math.max(0, ((p.ticks - before) / hz) * (1000 / elapsedMs) * 100) : 0);
  }
  return out;
}

/**
 * Sets `io` (bytes a second) on every process from two samples' byte counts, and returns this sample's counts for next time.
 * A process seen for the first time, or one that can't be read, gets 0.
 */
export function withIo(prev, procs, elapsedMs) {
  const next = new Map();
  for (const [pid, p] of procs) {
    const before = prev?.get(pid);
    p.io = p.ioBytes !== undefined && before !== undefined && elapsedMs > 0 ? Math.max(0, ((p.ioBytes - before) * 1000) / elapsedMs) : 0;
    if (p.ioBytes !== undefined) next.set(pid, p.ioBytes);
  }
  return next;
}

/**
 * Your own processes that have run away: one holding a full core (90% or more) for `cpuMs`, or one over `memLimit` bytes (0: off).
 * `state` carries what was hot and what was already told between samples; each is told once until it stops.
 * Returns { state, alerts: [{ pid, title, text }] }.
 */
export function runaways(state, procs, cpu, now, { memLimit = 0, cpuMs = 600000 } = {}) {
  const hot = new Map(), told = new Set(), alerts = [];
  const tell = (key, p, title, text) => { told.add(key); if (!state?.told?.has(key)) alerts.push({ pid: p.pid, title, text: `${kindOf(p.comm, p.args).label} (pid ${p.pid}) ${text}` }); };
  for (const p of procs.values()) {
    if (!p.mine) continue;
    if ((cpu.get(p.pid) ?? 0) >= 90) {
      const since = state?.hot?.get(p.pid) ?? now;
      hot.set(p.pid, since);
      if (now - since >= cpuMs) tell(`cpu:${p.pid}`, p, "process stuck on a full core", `has used a full core for ${Math.round((now - since) / 60000)} minutes`);
    }
    if (memLimit && p.rss >= memLimit) tell(`mem:${p.pid}`, p, "process using a lot of memory", `is using ${bytes(p.rss)}`);
  }
  return { state: { hot, told }, alerts };
}

export const ticksOf = (procs) => new Map([...procs].map(([pid, p]) => [pid, p.ticks]));

const INTERPRETERS = new Set(["node", "bun", "bunx", "deno", "npm", "npx", "pnpm", "python", "python3", "uv", "uvx", "ruby", "perl", "java", "sh", "bash", "zsh"]);
const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "nu", "pwsh"]);

/** What a process is: `key` picks the icon and colour, `type` groups siblings, `label` is for people. */
export function kindOf(comm, args = "") {
  // Thread-named and "npm exec x" processes report odd comms; the program is what matters.
  let key = comm.replace(/-MainThread$/, "").split(/[\s/:]/)[0].toLowerCase() || comm;
  if (/^python3(\.\d+)?$/.test(key)) key = "python";
  const words = args.split(/\s+/).filter(Boolean);
  const exe = (words[0] ?? "").split("/").pop() ?? "";
  if (key === "node" || key === "bun") key = exe === "bun" || exe === "node" ? exe : key;
  // The Claude desktop app's exe is also "claude"; it is an app, not Claude Code, so never dev tooling.
  if (/\/AnthropicClaude\//.test(words[0] ?? "")) return { key: "claude-desktop", type: "claude-desktop", label: "Claude desktop" };
  if (key === "claude" || exe === "claude") return { key: "claude", type: "claude", label: "Claude Code" };
  if (key === "codex" || exe === "codex") return { key: "codex", type: "codex", label: "Codex" };
  if (SHELLS.has(key)) {
    if (words.slice(1).some((w) => /^-[a-z]*c$/.test(w))) return { key: "shell", type: "shell", label: `${key} -c` };
    if (!words.slice(1).some((w) => !w.startsWith("-"))) return { key: "shell", type: "shell", label: key };
  }
  let label = key;
  if (INTERPRETERS.has(key) || INTERPRETERS.has(exe)) {
    // node .../node_modules/@scope/pkg/dist/x.js → @scope/pkg; bun run x.ts → x.ts.
    const script = words.slice(1).find((w) => !w.startsWith("-") && !/^(run|exec|x|-c)$/.test(w)) ?? "";
    const pkg = /node_modules\/(?:\.bin\/)?((?:@[^/]+\/)?[^/]+)/.exec(script)?.[1];
    const name = pkg ?? script.split("/").filter((s) => s && !/^(\.|dist$|build$|bin$|src$|index\.m?js$|cli\.m?js$)/.test(s)).pop() ?? "";
    if (name) label = `${key} · ${name}`;
  }
  if (/\bmcp\b|mcp-server|-mcp\b|mcp\.m?[jt]s/i.test(args)) return { key, type: "mcp", label: `MCP · ${label.replace(/^[^·]+· /, "")}` };
  if (/tsserver|typescript-language-server/.test(args)) return { key: "tsc", type: "tsserver", label: "TypeScript server" };
  return { key, type: key, label };
}

/** A stable colour for anything without a brand colour, as Herdr gives unlisted programs one. */
export function hashColor(text) {
  let h = 0;
  for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const hue = h % 360, s = 0.45, l = 0.42;
  const f = (n) => {
    const k = (n + hue / 30) % 12, a = s * Math.min(l, 1 - l);
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)))).toString(16).padStart(2, "0");
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

const BRAND = {
  claude: "#d97757", codex: "#10a37f", node: "#417e38", bun: "#b8693a", deno: "#2f3a45", python: "#3776ab",
  git: "#f05032", docker: "#2496ed", postgres: "#336791", psql: "#336791", nvim: "#4f8a3a", go: "#00add8",
  npm: "#cb3837", cargo: "#a5422b", tsc: "#3178c6", vite: "#646cff", esbuild: "#b08d00", ssh: "#4b5563",
  shell: "#3f4a5a", mcp: "#6d4fd6", "herdr-core": "#0f766e", sqlite3: "#0f80cc", redis: "#d82c20",
};
export const colorOf = (kind) => BRAND[kind.type] ?? BRAND[kind.key] ?? hashColor(kind.key);

/** Memory for people: "612 MB", "2.1 GB". */
export function bytes(n) {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  return `${Math.round(n / 1024)} KB`;
}

/** Disk and GPU for a machine's line: the system disk's free space, any other disk under 10% free, then GPU memory. */
export function extras(sys, rate = null) {
  const disks = sys?.disks ?? [];
  const main = disks.find((d) => d.name === "C:" || d.name === "/") ?? disks[0];
  const low = disks.filter((d) => d !== main && d.free / d.total < 0.1);
  return [
    ...(main ? [main, ...low] : []).map((d) => `${d.name} ${bytes(d.free)} free`),
    sys?.gpu ? `GPU ${bytes(sys.gpu.used)} of ${bytes(sys.gpu.total)} · ${Math.round(sys.gpu.util)}%` : "",
    rate ? `↓ ${bytes(rate.down)}/s ↑ ${bytes(rate.up)}/s` : "",
  ].filter(Boolean).join(" · ");
}

/** Network speed in bytes a second from two samples' counters; null on the first look or when a counter went backwards (reboot, adapter reset). */
export function netRate(prev, cur, elapsedMs) {
  if (!prev || !cur || elapsedMs <= 0 || cur.rx < prev.rx || cur.tx < prev.tx) return null;
  return { down: ((cur.rx - prev.rx) * 1000) / elapsedMs, up: ((cur.tx - prev.tx) * 1000) / elapsedMs };
}

/** What is worth a notice on a machine: memory 90% or more in use, or a disk under 5% free and under 20 GB (a big drive at 3% still has room). Each has a stable `key`, so it is told once. */
export function alertsOf(sys) {
  const out = [];
  if (sys?.memTotal && (sys.memTotal - sys.memAvail) / sys.memTotal >= 0.9) out.push({ key: "mem", text: `Memory ${Math.round(((sys.memTotal - sys.memAvail) / sys.memTotal) * 100)}% used (${bytes(sys.memAvail)} left)` });
  for (const d of sys?.disks ?? []) if (d.free / d.total < 0.05 && d.free < 20 * 1024 ** 3) out.push({ key: `disk:${d.name}`, text: `Disk ${d.name} has ${bytes(d.free)} free (${Math.round((d.free / d.total) * 100)}%)` });
  return out;
}

/** Ends a process and everything it started: [program, args]. `procs`: that machine's sample (for the children on Linux). Same refusals as killCommand. */
export function killTreeCommand(pid, win, procs) {
  if (!killCommand(pid, win)) return null;
  if (win) return ["taskkill", ["/PID", String(pid), "/T", "/F"]];
  const kids = childrenOf(procs ?? new Map()), all = [], seen = new Set();
  const walk = (p) => { if (seen.has(p)) return; seen.add(p); for (const c of kids.get(p) ?? []) walk(c); all.push(p); };
  walk(pid);
  return ["kill", all.filter((p) => p > 1).map(String)]; // children first, so none is left to be adopted
}

/** The command that ends one process: [program, args]. Null for the pids no one should end (the kernel, init, Windows System). */
export const killCommand = (pid, win) => (!Number.isInteger(pid) || pid <= 4 ? null : win ? ["taskkill", ["/PID", String(pid), "/F"]] : ["kill", [String(pid)]]);

/** The `n` heaviest single processes anywhere in the tree by "mem" or "cpu" (their own figures, not their children's), with their machine's label. */
export function topProcs(tree, key = "mem", n = 5) {
  const out = [];
  const walk = (node, machine) => {
    if (node.kind === "proc") out.push({ node, machine, value: node.own?.[key] ?? node[key] });
    for (const c of node.children ?? []) walk(c, node.kind === "machine" ? node.label : machine);
  };
  for (const t of tree) walk(t, null);
  return out.sort((a, b) => b.value - a.value).slice(0, n);
}

/** "3d", "5h", "12m": how long a process has run. */
export const age = (s) => (s >= 86400 ? `${Math.floor(s / 86400)}d` : s >= 3600 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 60)}m`);

// Dev tooling worth flagging when it runs with no terminal; desktop apps also hang off systemd, so they're left out.
const DEV = new Set(["node", "bun", "bunx", "deno", "npm", "npx", "pnpm", "python", "uv", "uvx", "claude", "codex", "tsc", "go", "cargo", "java"]);

/** A systemd service of its own, as opposed to herdr-core's hold units (hc-hold-*), where escaped terminal processes land. */
const WIN_SERVICE = "Windows service";
const isService = (unit) => unit === WIN_SERVICE || unit.endsWith(".service") && !unit.startsWith("hc-hold-") && !/^user@\d+\.service$/.test(unit);

/**
 * Processes of yours whose parent has gone (adopted by pid 1 or a systemd manager; on Windows, a dead or reused ppid) and that are dev tooling.
 * Two groups: Services (each runs as its own systemd unit, so it's meant to) and Detached (escaped a terminal:
 * dev servers, MCPs, daemons and stopped workers nobody ended). Shown with their age, never killed.
 */
export function detached(procs, cpu, inTerminals) {
  const reapers = new Set([1, ...[...procs.values()].filter((p) => p.comm === "systemd").map((p) => p.pid)]);
  const kids = childrenOf(procs);
  const roots = [...procs.values()].filter((p) => {
    if (!p.mine || !(reapers.has(p.ppid) || p.orphan || p.unit === WIN_SERVICE) || inTerminals.has(p.pid)) return false;
    const k = kindOf(p.comm, p.args);
    return k.type === "mcp" || DEV.has(k.key);
  });
  const group = (id, label, sub, list) => {
    const nodes = list.map((p) => {
      const n = procNode(p.pid, procs, kids, cpu);
      return n && { ...n, sub: [n.sub, isService(p.unit) ? p.unit : ""].filter(Boolean).join(" · ") };
    }).filter(Boolean);
    return nodes.length ? { id, kind: "space", label, sub, status: null, ...total(nodes), children: nodes.sort(byMem) } : null;
  };
  return [
    group("space:services", "Services", "systemd user services or Windows services", roots.filter((p) => isService(p.unit))),
    group("space:detached", "Detached", "parent gone · not in any terminal", roots.filter((p) => !isService(p.unit))),
  ].filter(Boolean);
}

/** Appends to the list at `key` (made on first use). Not a spread: copying per child is quadratic, slow in QuickJS. */
const push = (map, key, value) => { const list = map.get(key); if (list) list.push(value); else map.set(key, [value]); };

/** ppid → child pids, built once per sample and shared. */
export function childrenOf(procs) {
  const kids = new Map();
  for (const p of procs.values()) push(kids, p.ppid, p.pid);
  return kids;
}

const byMem = (a, b) => b.mem - a.mem || a.label.localeCompare(b.label);
// `agents`: agent terminals at or under the node; `busy`: those of them working right now.
const total = (nodes) => nodes.reduce((acc, n) => ({ mem: acc.mem + n.mem, cpu: acc.cpu + n.cpu, io: acc.io + (n.io ?? 0), agents: acc.agents + (n.agents ?? 0), busy: acc.busy + (n.busy ?? 0) }), { mem: 0, cpu: 0, io: 0, agents: 0, busy: 0 });

/** The machine an hc address is on ("tm-work/t7" -> "tm-work"), null for this computer. */
export const machineOf = (address) => (address.includes("/") ? address.slice(0, address.indexOf("/")) : null);

/** The other machines that have live terminals, from `hc ls --json`'s output. */
export const remoteMachines = (lsJson) => [...new Set(JSON.parse(lsJson).terminals.filter((t) => t.state === "live").map((t) => machineOf(t.address)).filter(Boolean))].sort();

/** Core owns membership. The app snapshot supplies display metadata and can lag behind removals. */
export async function refreshTerminals(read, app, details, machine = null) {
  const result = await read(["ls", "--json"]);
  if (result.code !== 0) throw new Error(result.stderr || "hc ls failed");
  const live = JSON.parse(result.stdout).terminals.filter((t) => t.state === "live" && machineOf(t.address) === machine);
  const addresses = new Set(live.map((t) => t.address));
  const display = new Map(app.map((t) => [t.address, t]));
  for (const address of details.keys()) if (!addresses.has(address)) details.delete(address);
  return (await Promise.all(live.map(async (t) => {
    let detail = details.get(t.address);
    if (!detail) {
      try {
        const result = await read(["get", t.address, "--json"]);
        if (result.code !== 0) return null;
        const { state, pid, created_ms, labels, parent, name } = JSON.parse(result.stdout);
        if (state !== "live" || !pid) return null;
        detail = { pid, created_ms, labels, parent, name };
        details.set(t.address, detail);
      } catch { return null; } // A terminal can exit between ls and get.
    }
    return { ...display.get(t.address), ...detail, ...t };
  }))).filter(Boolean);
}

/**
 * Siblings of the same type (2 or more) fold into one group node with their totals, so the tree reads
 * "MCP ×6" before the six servers. Everything still drills down to single processes.
 */
function groupSiblings(nodes, parentId) {
  const byType = new Map();
  for (const n of nodes) push(byType, n.type, n);
  const out = [];
  for (const [type, list] of byType) {
    if (list.length < 2) { out.push(list[0]); continue; }
    const first = list[0];
    out.push({
      id: `grp:${parentId}:${type}`, kind: "group", type, key: first.key, color: first.color,
      label: `${type === "mcp" ? "MCP servers" : first.label.replace(/ · .*/, "")} ×${list.length}`,
      sub: "", ...total(list), children: list.sort(byMem),
    });
  }
  return out.sort(byMem);
}

/** One process and everything under it. `kids` maps ppid → child pids. */
function procNode(pid, procs, kids, cpu, seen = new Set()) {
  const p = procs.get(pid);
  if (!p || seen.has(pid)) return null;
  seen.add(pid);
  const kind = kindOf(p.comm, p.args);
  const children = (kids.get(pid) ?? []).map((c) => procNode(c, procs, kids, cpu, seen)).filter(Boolean);
  const own = { mem: p.rss, cpu: cpu.get(pid) ?? 0, io: p.io ?? 0 };
  const below = total(children);
  return {
    id: `proc:${pid}`, kind: "proc", pid, mine: p.mine, type: kind.type, key: kind.key, color: colorOf(kind), label: kind.label,
    sub: [`pid ${pid}`, p.threads > 1 ? `${p.threads} threads` : ""].filter(Boolean).join(" · "),
    args: p.args, ageS: p.ageS ?? 0,
    own, mem: own.mem + below.mem, cpu: own.cpu + below.cpu, io: own.io + below.io,
    children: groupSiblings(children, `proc:${pid}`),
  };
}

/**
 * The whole tree: space › tab › terminal › its processes, every level carrying the totals of what's under it.
 * `terminals`: live hc terminals with `pid` filled in. `spaces`: Herdr's spaces() (for names).
 * Terminals with no Herdr space (hidden `hc run --bg` ones) go under "Background". Workers nest under their parent terminal.
 * `machine`: the machine these terminals and processes are on (null here). Its labels hold that machine's own ids;
 * the app's spaces() and addresses carry a `<machine>/` prefix, so ids are prefixed to match.
 */
export function buildTree(terminals, procs, cpu, spaces = [], now = Date.now(), machine = null) {
  const tree = sessionTree(terminals, procs, cpu, spaces, now, machine);
  const inTerminals = new Set(terminals.map((t) => t.pid).filter(Boolean));
  return [...tree, ...detached(procs, cpu, inTerminals)];
}

function sessionTree(terminals, procs, cpu, spaces, now, machine) {
  const far = (id) => (machine && id && !id.includes("/") ? `${machine}/${id}` : id);
  const kids = childrenOf(procs);
  const spaceById = new Map(spaces.map((s) => [s.id, s]));
  const tabName = new Map(spaces.flatMap((s) => (s.tabs ?? []).map((t) => [t.id, t.name])));
  const terms = new Map();
  for (const t of terminals) {
    if (t.state !== "live" || !t.pid || machineOf(t.address) !== machine) continue; // another machine's pids mean nothing here
    const proc = procNode(t.pid, procs, kids, cpu);
    if (proc) terms.set(t.address, { t, proc, workers: [] });
  }
  // A worker sits under the terminal that started it (hc `parent`), as Herdr's agent list shows it,
  // not as a session of its own in the worker's space. A parent that has gone leaves it a root.
  // `hc-pane run` panes (dev servers a worker opened) carry no hc parent, only the `hc-pane.owner` label.
  const parentOf = (t) => far(t.parent ?? t.labels?.["hc-pane.owner"]);
  const under = (a, p) => { for (let x = p; x; x = parentOf(terms.get(x)?.t ?? {})) if (x === a) return true; return false; };
  for (const [address, e] of terms) {
    const p = parentOf(e.t);
    if (p && terms.has(p) && !under(address, p)) terms.get(p).workers.push(address);
  }
  const node = (address) => {
    const { t, proc, workers } = terms.get(address);
    owned(proc, t.address);
    const ageS = t.created_ms ? Math.max(0, (now - t.created_ms) / 1000) : proc.ageS;
    const branch = t.labels?.["wtree.branch"];
    const children = [proc, ...workers.map(node).sort(byMem)];
    const sum = total(children);
    return {
      id: `term:${t.address}`, kind: "term", address: t.address, program: t.program ?? null, status: t.status ?? null,
      label: t.name || t.program?.name || t.address, ageS, args: t.labels?.where ?? t.where ?? "",
      sub: [t.address, t.turn ? `${t.turn} turns` : "", branch ?? t.labels?.where ?? t.where].filter(Boolean).join(" · "),
      paneless: !t.labels?.["herdr.space"], ...sum, agents: sum.agents + (t.agent ? 1 : 0), busy: sum.busy + (t.agent && t.status === "working" ? 1 : 0), children,
    };
  };
  const bySpace = new Map();
  for (const [address, { t }] of terms) {
    const p = parentOf(t);
    if (p && terms.has(p) && !under(address, p)) continue;
    const spaceId = far(t.labels?.["herdr.space"]) ?? "background";
    const tabId = far(t.labels?.["herdr.tab"]) ?? "background";
    const tabs = bySpace.get(spaceId) ?? new Map();
    push(tabs, tabId, node(address));
    bySpace.set(spaceId, tabs);
  }
  return [...bySpace].map(([spaceId, tabs]) => {
    const s = spaceById.get(spaceId);
    const tabNodes = [...tabs].map(([tabId, terms]) => ({
      id: `tab:${tabId}`, kind: "tab", spaceId: s ? spaceId : null, tabId: s && tabId !== "background" ? tabId : null, label: tabId === "background" ? "Hidden terminals" : tabName.get(tabId) ?? "Closed tab",
      sub: `${terms.length} terminal${terms.length === 1 ? "" : "s"}`, ...total(terms), children: terms.sort(byMem),
    })).sort(byMem);
    return {
      id: `space:${spaceId}`, kind: "space", spaceId: s ? spaceId : null, label: s?.name ?? (spaceId === "background" ? "Background" : "Closed space"),
      // One tab is just noise between the space and its terminals.
      sub: "", status: s?.status ?? null, ...total(tabNodes), children: tabNodes.length === 1 ? tabNodes[0].children : tabNodes,
    };
  }).sort(byMem);
}

/**
 * The tree plus "Other programs": every process in no terminal, service or detached row (browsers, the desktop,
 * system services, other users), folded by program. Rows are flat and carry only their own figures, so nothing counts twice.
 */
export function withOthers(tree, procs, cpu) {
  const seen = new Set();
  const walk = (n) => { if (n.pid) seen.add(n.pid); for (const c of n.children ?? []) walk(c); };
  tree.forEach(walk);
  const byKey = new Map();
  for (const p of procs.values()) {
    if (seen.has(p.pid) || !p.rss) continue; // no resident memory: a kernel thread
    const kind = kindOf(p.comm, p.args), key = kind.key || "unknown";
    push(byKey, key, {
      id: `proc:${p.pid}`, kind: "proc", pid: p.pid, mine: p.mine, type: kind.type, key, color: colorOf(kind), label: kind.label || key,
      sub: `pid ${p.pid}`, args: p.args, ageS: p.ageS ?? 0, mem: p.rss, cpu: cpu.get(p.pid) ?? 0, io: p.io ?? 0, children: [],
    });
  }
  const nodes = [...byKey].map(([key, list]) => (list.length === 1 ? list[0] : {
    id: `grp:other:${key}`, kind: "group", type: key, key, color: list[0].color, label: `${key} ×${list.length}`, sub: "", ...total(list), children: list.sort(byMem),
  })).sort(byMem);
  return nodes.length ? [...tree, { id: "space:other", kind: "space", label: "Other programs", sub: "everything else on this machine", status: null, ...total(nodes), children: nodes }] : tree;
}

/** Live CPU as a share of the whole machine (0 to 100), from the per-process figures. */
export const machineCpu = (cpu, cores) => Math.min(100, [...(cpu?.values() ?? [])].reduce((a, b) => a + b, 0) / Math.max(1, cores));

const TOP = { "space:services": "services", "space:detached": "detached", "space:other": "other" };
/** Which top-level filter group a row is in: "services", "detached", "other" or "sessions". */
export const groupOf = (n) => n.group ?? TOP[n.id] ?? "sessions";

/**
 * Marks one machine's tree as that machine's: every id gets the machine in front (pids and "Background" repeat
 * across machines). Returns the same tree.
 */
export function tagMachine(tree, machine) {
  const walk = (n) => { n.id = `${machine}|${n.id}`; for (const c of n.children ?? []) walk(c); };
  for (const n of tree) {
    n.group = groupOf(n);
    walk(n);
  }
  return tree;
}

/**
 * One parent row per machine, over that machine's tree. `parts`: [{ name, label, sub, tree }], this computer first.
 * A machine that could not be read still gets its row, with the error as `sub` and nothing under it.
 */
export const byMachine = (parts) => parts.map(({ name, label, sub, tree }) => ({
  id: `machine:${name ?? ""}`, kind: "machine", label, sub, status: null, ...total(tree),
  ageS: Math.max(0, ...tree.map((n) => n.ageS ?? 0)), children: tree,
}));

/** The rows to draw: depth-first, only under expanded nodes. */
export function visibleRows(tree, expanded, depth = 0, out = []) {
  for (const n of tree) {
    out.push({ node: n, depth, open: expanded.has(n.id), leaf: !n.children?.length });
    if (n.children?.length && expanded.has(n.id)) visibleRows(n.children, expanded, depth + 1, out);
  }
  return out;
}

/** Every id in the tree, for "expand all". */
export const allIds = (tree, out = []) => {
  for (const n of tree) { out.push(n.id); allIds(n.children ?? [], out); }
  return out;
};

/** Marks a terminal's own processes (not its workers, built separately) with the terminal they belong to, for jumping. */
function owned(n, address) {
  n.owner = address;
  for (const c of n.children ?? []) owned(c, address);
}

/** How old something is, for colour: "new" (under a day), "day" (1 to 3 days), "old" (3 days or more). */
export const ageLevel = (s) => (s >= 3 * 86400 ? "old" : s >= 86400 ? "day" : "new");

/**
 * Where a row can jump to, given the terminals that have a pane: a space, a tab, a terminal's pane ("go"),
 * a hidden terminal ("peek"), or a process's own terminal. Null when there's nowhere to go.
 */
export function jumpOf(n, paneTerms) {
  if (n.kind === "space" && n.spaceId) return { kind: "go", run: [["space.select", { id: n.spaceId }]] };
  if (n.kind === "tab" && n.tabId) return { kind: "go", run: [["space.select", { id: n.spaceId }], ["tab.select", { id: n.tabId }]] };
  const address = n.kind === "term" ? n.address : n.owner;
  if (!address) return null;
  return paneTerms.has(address)
    ? { kind: "go", run: [["pane.focus", { terminal: address }]] }
    : { kind: "peek", run: [["terminal.peek", { terminal: address }]] };
}

/** Fills `ageS` on groups, tabs and spaces from their oldest child, so every level can sort by age. */
export function withAges(tree) {
  for (const n of tree) {
    if (n.children?.length) withAges(n.children);
    if (!n.ageS) n.ageS = Math.max(0, ...(n.children ?? []).map((c) => c.ageS ?? 0));
  }
  return tree;
}

const SORTS = {
  mem: (a, b) => b.mem - a.mem,
  cpu: (a, b) => b.cpu - a.cpu || b.mem - a.mem,
  io: (a, b) => (b.io ?? 0) - (a.io ?? 0) || b.mem - a.mem,
  age: (a, b) => (b.ageS ?? 0) - (a.ageS ?? 0),
  name: (a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }),
};

/**
 * A copy of the tree with every level sorted: "mem", "cpu", "age" (oldest first) or "name" (A to Z).
 * `reverse` flips it. Services and Detached stay last either way.
 */
export function sortTree(tree, key, reverse = false, top = true) {
  const base = SORTS[key] ?? SORTS.mem;
  const cmp = reverse ? (a, b) => base(b, a) : base;
  const last = (n) => (top && groupOf(n) !== "sessions" ? 1 : 0);
  // A machine row is only a heading: what is under it sorts as the top level does (Services and Detached last).
  return tree.map((n) => (n.children?.length ? { ...n, children: sortTree(n.children, key, reverse, n.kind === "machine") } : n))
    .sort((a, b) => last(a) - last(b) || cmp(a, b));
}

const hay = (n) => [n.label, n.sub, n.args, n.address, n.pid].filter((x) => x !== undefined && x !== null).join(" ").toLowerCase();

/**
 * Narrows the tree. `groups`: which top-level groups to keep ("sessions", "services", "detached"); `minMem`: drop
 * smaller terminals and processes; `query`: words that must all appear in a row (name, pid, address, command line).
 * A matching row keeps its whole subtree; its ancestors stay so the path shows. Totals are left as they were.
 * Returns { tree, open }: `open` holds the ancestors of matches, to expand while searching.
 */
export function filterTree(tree, { groups, minMem = 0, query = "" } = {}) {
  if (tree[0]?.kind === "machine") {
    // Filter inside each machine; one with nothing left goes, unless nothing was asked for (an unreadable machine stays).
    const open = new Set(), asked = Boolean(query.trim()) || minMem > 0 || Boolean(groups);
    const kept = tree.flatMap((m) => {
      // A search for the machine's own name keeps all of it (its rows no longer carry the name).
      if (query.trim() && query.toLowerCase().split(/\s+/).filter(Boolean).every((w) => m.label.toLowerCase().includes(w))) { open.add(m.id); return [m]; }
      const r = filterTree(m.children, { groups, minMem, query });
      if (!r.tree.length && (asked && m.children.length || query.trim())) return [];
      for (const id of r.open) open.add(id);
      if (query.trim()) open.add(m.id);
      return [{ ...m, children: r.tree }];
    });
    return { tree: kept, open };
  }
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const open = new Set();
  const small = (n) => (n.kind === "proc" || n.kind === "term" || n.kind === "group") && n.mem < minMem;
  const walk = (nodes) => nodes.flatMap((n) => {
    if (small(n)) return [];
    if (words.length && words.every((w) => hay(n).includes(w))) return [prune(n)];
    const kids = walk(n.children ?? []);
    if (!kids.length) return words.length ? [] : [prune(n)];
    if (words.length) open.add(n.id);
    return [{ ...n, children: kids }];
  });
  // Keep a matched row's subtree, but still apply the size filter inside it.
  const prune = (n) => (n.children?.length ? { ...n, children: n.children.filter((c) => !small(c)).map(prune) } : n);
  const kept = tree.filter((n) => !groups || groups.has(groupOf(n)));
  return { tree: walk(kept), open };
}
