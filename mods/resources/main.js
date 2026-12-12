// Resources: memory and CPU by space › tab › terminal › process, drilling down to single processes.
// Sample processes here and on each ssh machine that has live terminals, with core's live terminal list. Terminal details come from
// `hc get` once per live terminal. Icons and tiles follow Herdr's program table.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { appHome, exec, focused, layout, nextCommand, notify, panes, props, run, spaces, terminals, theme, window } from "herdr";
import { SAMPLE_SCRIPT, WIN_SAMPLE_SCRIPT, alertsOf, killTreeCommand, netRate, runaways, withIo, age, ageLevel, allIds, buildTree, byMachine, bytes, cpuOf, extras, filterTree, killCommand, topProcs, groupOf, jumpOf, machineCpu, parseSample, parseWindowsSample, refreshTerminals, remoteMachines, sortTree, tagMachine, ticksOf, visibleRows, withAges, withOthers } from "./res.js";

const EVERY_MS = 3000;
const WIN_EVERY_MS = 10000; // one Windows sample costs ~2 s of PowerShell + CIM
const FAR_EVERY_MS = 10000; // a sample over ssh is a few hundred KB each time
const INDENT = 14;
// shortcut: a draw that takes too long is cut off ("interrupted") and Expand all can ask for thousands of rows; upgrade to a virtual list if gpui-kit gets one here.
const MAX_ROWS = 300;
const BIG_PROC_GB = [0, 4, 8, 16]; // the "big process" alert's sizes, cycled by its chip (0: off)
const SORT_KEYS = [["mem", "Memory"], ["cpu", "CPU"], ["io", "I/O"], ["age", "Age"], ["name", "Name"]];
const GROUPS = [["sessions", "Sessions"], ["services", "Services"], ["detached", "Detached"], ["other", "Other programs"]];
const BIG = 100 * 1024 ** 2;
const APP_ICONS = "data/resources-icons"; // under the app's folder, where image() can read them
const APP_ICONS_EVERY_MS = 5 * 60000;
// Windows: saves each running program's own icon once as <first word of its name>.png (the key kindOf gives it), then lists them.
// shortcut: Windows only, Linux and macOS rows keep the shipped glyphs; add a .desktop lookup when a Linux window wants it.
const APP_ICONS_SCRIPT =
  "Add-Type -AssemblyName System.Drawing; $d='" + APP_ICONS + "'; New-Item -ItemType Directory -Force $d | Out-Null; " +
  "Get-Process | Where-Object Path | Group-Object { ($_.Name -split '[\\s/:]')[0].ToLower() } | ForEach-Object { " +
  "$f=Join-Path (Get-Location) (Join-Path $d ($_.Name + '.png')); if (-not (Test-Path -LiteralPath $f)) { try { " +
  "[Drawing.Icon]::ExtractAssociatedIcon($_.Group[0].Path).ToBitmap().Save($f, [Drawing.Imaging.ImageFormat]::Png) } catch {} } }; " +
  "(Get-ChildItem $d).Name"; // every file: icons fetched from other machines can be .svg
// Linux: each installed app's .desktop file names its program and icon; the icon is copied once as <program>.<png|svg>.
const LINUX_ICONS_SCRIPT =
  "d='" + APP_ICONS + "'; mkdir -p \"$d\"; for f in /usr/share/applications/*.desktop \"$HOME\"/.local/share/applications/*.desktop /var/lib/flatpak/exports/share/applications/*.desktop; do " +
  "[ -f \"$f\" ] || continue; e=$(sed -n 's/^Exec=//p' \"$f\" | head -1); e=${e%% *}; k=$(basename \"$e\" | tr 'A-Z' 'a-z'); i=$(sed -n 's/^Icon=//p' \"$f\" | head -1); " +
  "[ -n \"$k\" ] && [ -n \"$i\" ] || continue; ls \"$d/$k\".* >/dev/null 2>&1 && continue; " +
  "if [ -f \"$i\" ]; then p=$i; else p=$(ls /usr/share/icons/hicolor/48x48/apps/\"$i\".png /usr/share/icons/hicolor/64x64/apps/\"$i\".png /usr/share/icons/hicolor/scalable/apps/\"$i\".svg " +
  "/usr/share/pixmaps/\"$i\".png /usr/share/pixmaps/\"$i\".svg 2>/dev/null | head -1); fi; " +
  "case \"$p\" in *.png|*.svg) cp \"$p\" \"$d/$k.${p##*.}\";; esac; done; ls \"$d\"";
const HISTORY = 24; // samples kept per machine for the little history lines
const QUIET_EVERY_MS = 60000; // with the panel hidden: one sample a minute, only to raise alerts
const ICON_PATHS = (i) => ["hicolor/48x48/apps/$.png", "hicolor/64x64/apps/$.png", "hicolor/scalable/apps/$.svg"].map((p) => "/usr/share/icons/" + p.replace("$", i))
  .concat(["/usr/share/pixmaps/" + i + ".png", "/usr/share/pixmaps/" + i + ".svg"]).join(" ");
/**
 * Run on another (Linux) machine: for each wanted program, its installed app's icon as one line "<key> <png|svg> <base64>".
 * Read-only there. `keys` are checked against SAFE_KEY first, so they are safe inside the script.
 */
// shortcut: Linux machines only, and icons over 20 KB are skipped (each is written here with one command line).
const remoteIconsScript = (keys) =>
  "for k in " + keys.join(" ") + "; do " +
  "f=$(grep -liE \"^Exec=([^ ]*/)?$k( |\\$)\" /usr/share/applications/*.desktop \"$HOME\"/.local/share/applications/*.desktop /var/lib/flatpak/exports/share/applications/*.desktop 2>/dev/null | head -1); " +
  "[ -n \"$f\" ] || continue; i=$(sed -n 's/^Icon=//p' \"$f\" | head -1); [ -n \"$i\" ] || continue; " +
  "if [ -f \"$i\" ]; then p=$i; else p=$(ls " + ICON_PATHS("\"$i\"") + " 2>/dev/null | head -1); fi; " +
  "case \"$p\" in *.png|*.svg) [ \"$(wc -c < \"$p\")\" -le 20000 ] && echo \"$k ${p##*.} $(base64 -w0 \"$p\")\";; esac; done; true";
const SAFE_KEY = /^[a-z0-9][a-z0-9._+-]{0,40}$/;
const ICON_CHECK = "cd icons && ls *.svg && echo '<<colour>>' && grep -lE 'fill=\"#|fill:#|stop-color|fill=\"url' *.svg";

/** Whether a layout block of this mod is on screen: no hidden ancestor, and each stack shows its branch. */
function blockShown(node, path = []) {
  if (!node || node.hidden) return false;
  if (node.content?.mod === "resources") return path.every(({ parent, child }) => parent.type !== "stack" || parent.active === child.id);
  return (node.children ?? []).some((c) => blockShown(c, [...path, { parent: node, child: c }]));
}

/** Whether this mod is being looked at: its pane on the focused tab, else a visible layout block (the side panel). */
function shown() {
  const me = panes().find((p) => p.pane === props()?.pane);
  if (me) return me.tab === focused()?.tab;
  // An overlay window is only alive while it's up; a layout block (the side panel) can be hidden.
  return Boolean(props()?.overlay) || blockShown(layout());
}

const pushHist = (hist, sys, cpu) => [...hist, { mem: sys.memTotal ? (sys.memTotal - sys.memAvail) / sys.memTotal : 0, cpu: machineCpu(cpu, sys.cores) / 100 }].slice(-HISTORY);

export default class Resources extends View {
  init(_props, cx) {
    this.details = new Map();     // address → PID and creation time from hc get
    this.far = new Map();         // ssh machine → { details, sample, cpu, list, prevTicks, prevAt, win, busy, error }
    this.icons = new Set();       // icons/<key>.svg that exist
    this.coloured = new Set();    // of those, the full-colour ones (drawn as pictures, not tinted)
    this.expanded = new Set();
    this.firstTree = true;
    this.sample = null;
    this.prevTicks = null;
    this.prevAt = 0;
    this.busy = false;
    this.error = null;
    // Sort and filters are remembered per viewer; the search box starts empty.
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem("view") ?? "{}"); } catch { /* no storage: defaults */ }
    this.sort = SORT_KEYS.some(([k]) => k === saved.sort) ? saved.sort : "mem";
    this.reverse = Boolean(saved.reverse);
    this.groups = new Set(Array.isArray(saved.groups) ? saved.groups : GROUPS.map(([k]) => k));
    if (saved.other === undefined) this.groups.add("other"); // saved before Other programs existed: show it
    this.big = Boolean(saved.big);
    this.cmd = Boolean(saved.cmd);
    this.top = saved.top !== false;
    this.alertsOn = saved.alerts !== false;
    this.bigProc = BIG_PROC_GB.includes(saved.bigProc) ? saved.bigProc : 8;
    this.ioCol = Boolean(saved.ioCol);
    this.search = InputState.new({ placeholder: "Search name, pid, command…" });
    this.search.on("change", (_e, cx) => cx.notify());
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", ICON_CHECK], { cwd: appHome() });
        const [names = "", colour = ""] = r.stdout.split("<<colour>>");
        const keys = (s) => s.split("\n").map((l) => l.trim().replace(/\.svg$/, "")).filter(Boolean);
        this.icons = new Set(keys(names));
        this.coloured = new Set(keys(colour));
      } catch { /* no icons folder: tiles show without glyphs */ }
      cx.notify();
    });
    this.appIcons = new Map();   // program → its own icon's file name under APP_ICONS
    this.hist = [];              // this computer's last HISTORY samples: { mem, cpu } as shares of the machine
    this.menuFor = null;         // the process row whose right-click menu is open
    this.ending = null;          // ... and whether it is asking "end it?"
    this.endTree = false;        // ... for the process alone, or with everything it started
    this.net = null;             // this computer's network speed: { down, up } bytes a second
    // Alerts already told, as "<machine>|<key>", kept across restarts so a full disk is said once, not on every start.
    try { this.alerted = new Set(JSON.parse(localStorage.getItem("alerted") ?? "[]")); } catch { this.alerted = new Set(); }
    // "herdr-app do resources.menu-<pid>" (or end-<pid>, tree-<pid>, close) opens a process's menu or its confirm line
    // without a click, so a screenshot can check them. It never presses "End it".
    cx.spawn(async (cx) => { while (true) { this.command(await nextCommand()); cx.notify(); } });
    this.tick(cx);
    cx.timer.every(EVERY_MS, (cx) => this.tick(cx));
  }

  // Called from tick, so it runs as soon as the panel is looked at (a hidden panel at start-up used to wait 5 minutes).
  // New programs get their icon on the next pass; a failure just leaves the glyphs.
  loadAppIcons(cx) {
    const os = window()?.platform;
    if ((os !== "windows" && os !== "linux") || Date.now() - (this.appIconsAt ?? 0) < APP_ICONS_EVERY_MS) return;
    this.appIconsAt = Date.now();
    cx.spawn(async (cx) => {
      try {
        const r = os === "windows"
          ? await exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", APP_ICONS_SCRIPT], { cwd: appHome(), timeout: 30000 })
          : await exec("sh", ["-c", LINUX_ICONS_SCRIPT], { cwd: appHome(), timeout: 30000 });
        this.appIcons = new Map(r.stdout.split("\n").map((l) => l.trim()).filter(Boolean).map((file) => [file.replace(/\.[^.]+$/, ""), file]));
        cx.notify();
      } catch { /* keep what we had */ }
    });
  }

  /**
   * One machine's sample. `win`: true, false, or undefined to find out (sh first, then PowerShell).
   */
  async sampleOn(on, win) {
    const opts = { timeout: 10000, ...(on ? { on } : {}) };
    if (win !== true) {
      const r = await exec("sh", ["-c", SAMPLE_SCRIPT], opts).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      if (r.code === 0 && r.stdout.includes("<<sys>>")) return { sample: parseSample(r.stdout), win: false };
      if (win === false) throw new Error(r.stderr || "Process sample failed");
    }
    const r = await exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", WIN_SAMPLE_SCRIPT], opts);
    if (r.code !== 0) throw new Error(r.stderr || "Process sample failed");
    return { sample: parseWindowsSample(r.stdout), win: true };
  }

  // Tells each new problem on a machine once (memory nearly full, a disk nearly full), and forgets it when it clears.
  alert(name, sys) {
    if (!this.alertsOn) return;
    const label = name ?? "This computer", now = new Set(alertsOf(sys).map((a) => `${name ?? ""}|${a.key}`));
    let changed = false;
    for (const a of alertsOf(sys)) {
      const key = `${name ?? ""}|${a.key}`;
      if (this.alerted.has(key)) continue;
      this.alerted.add(key); changed = true;
      notify({ title: `${label}: ${a.key === "mem" ? "memory nearly full" : "disk nearly full"}`, body: a.text, level: "warning" });
    }
    for (const key of [...this.alerted]) if (key.startsWith(`${name ?? ""}|`) && !now.has(key)) { this.alerted.delete(key); changed = true; }
    if (changed) try { localStorage.setItem("alerted", JSON.stringify([...this.alerted])); } catch { /* told again next start */ }
  }

  // A process of yours stuck on a full core for ten minutes, or over the "big process" size: told once each.
  // `holder` keeps the state between samples (this view for this computer, the machine's entry otherwise).
  runaway(name, holder, sample, cpu, now) {
    const r = runaways(holder.run, sample.procs, cpu ?? new Map(), now, { memLimit: this.bigProc * 1024 ** 3 });
    holder.run = r.state;
    if (this.alertsOn) for (const a of r.alerts) notify({ title: `${name ?? "This computer"}: ${a.title}`, body: a.text, level: "warning" });
  }

  // The test hook's commands; see init.
  command(c) {
    if (c === "expand") { this.expanded = new Set(allIds(this.full ?? [])); return; }
    const m = /^(menu|end|tree)-(\d+)$/.exec(c);
    if (!m) { if (c === "close") { this.menuFor = this.ending = null; this.search.set_value(""); } return; }
    let id = null;
    const walk = (n) => { if (!id && n.kind === "proc" && n.pid === Number(m[2])) id = n.id; for (const k of n.children ?? []) walk(k); };
    for (const n of this.full ?? []) walk(n);
    if (!id) return;
    this.search.set_value(`pid ${m[2]}`); // the search opens the path down to it
    this.menuFor = id;
    this.ending = m[1] === "menu" ? null : id;
    this.endTree = m[1] === "tree";
  }

  // Icons for programs on another machine that this computer has none for: asked for once per program, saved beside the local ones.
  fetchIcons(name, m, cx) {
    if (m.win || m.iconBusy) return;
    m.iconTried ??= new Set();
    const want = [];
    const walk = (n) => {
      if (n.kind === "proc" && n.type !== "mcp" && SAFE_KEY.test(n.key) && !this.icons.has(n.key) && !this.appIcons.has(n.key) && !m.iconTried.has(n.key)) { m.iconTried.add(n.key); want.push(n.key); }
      for (const c of n.children ?? []) walk(c);
    };
    for (const n of m.tree ?? []) walk(n);
    if (!want.length) return;
    m.iconBusy = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", remoteIconsScript(want.slice(0, 60))], { timeout: 20000, on: name });
        for (const line of r.stdout.split("\n")) {
          const [key, ext, b64] = line.trim().split(" ");
          if (!SAFE_KEY.test(key ?? "") || !/^(png|svg)$/.test(ext ?? "") || !/^[A-Za-z0-9+/=]+$/.test(b64 ?? "") || this.appIcons.has(key)) continue;
          const file = `${key}.${ext}`;
          const w = await exec("sh", ["-c", `mkdir -p '${APP_ICONS}' && printf %s '${b64}' | base64 -d > '${APP_ICONS}/${file}'`], { cwd: appHome(), timeout: 5000 });
          if (w.code === 0) this.appIcons.set(key, file);
        }
        cx.notify();
      } catch { /* glyphs stay */ }
      m.iconBusy = false;
    });
  }

  tick(cx) {
    // Hidden: one sample a minute, only so the alerts still fire; none at all with alerts off.
    const quiet = !shown();
    if (quiet && !this.alertsOn) return;
    if (!quiet) this.loadAppIcons(cx);
    this.tickFar(cx, quiet);
    const win = window()?.platform === "windows";
    if (this.busy || Date.now() - this.prevAt < (quiet ? QUIET_EVERY_MS : win ? WIN_EVERY_MS : 0)) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        const list = await refreshTerminals((args) => exec("hc", args, { timeout: 5000 }), terminals(), this.details);
        const { sample } = await this.sampleOn(null, win);
        const now = Date.now();
        this.cpu = cpuOf(this.prevTicks, sample.procs, now - this.prevAt, sample.sys.hz);
        this.prevIo = withIo(this.prevIo, sample.procs, now - this.prevAt);
        this.prevTicks = ticksOf(sample.procs);
        this.net = netRate(this.prevNet, sample.sys.net, now - this.prevAt);
        this.prevNet = sample.sys.net;
        this.prevAt = now;
        this.sample = sample;
        this.hist = pushHist(this.hist, sample.sys, this.cpu);
        this.alert(null, sample.sys);
        this.runaway(null, this, sample, this.cpu, now);
        // Built here, not in render: a draw that takes too long is cut off, and three machines' trees do.
        this.tree = withAges(withOthers(buildTree(list, sample.procs, this.cpu, spaces(), now), sample.procs, this.cpu));
        this.seq = (this.seq ?? 0) + 1;
        this.error = null;
      } catch (e) {
        this.error = String(e?.message ?? e);
        this.sample = null;
        this.tree = [];
        this.prevTicks = null;
        this.seq = (this.seq ?? 0) + 1; // rebuild without this computer's rows
      }
      this.busy = false;
      cx.notify();
    });
  }

  // Each ssh machine is sampled on its own clock, so a slow or dead one never holds up this computer's rows.
  tickFar(cx, quiet = false) {
    if (this.farBusy || (quiet && Date.now() - (this.farAt ?? 0) < QUIET_EVERY_MS)) return;
    this.farAt = Date.now();
    this.farBusy = true;
    cx.spawn(async (cx) => {
      let names = [];
      try {
        const ls = await exec("hc", ["ls", "--json"], { timeout: 5000 });
        names = ls.code === 0 ? remoteMachines(ls.stdout) : [...this.far.keys()];
      } catch { names = [...this.far.keys()]; }
      for (const gone of [...this.far.keys()].filter((m) => !names.includes(m))) { this.far.delete(gone); this.seq = (this.seq ?? 0) + 1; }
      this.farBusy = false;
      for (const name of names) {
        const m = this.far.get(name) ?? { details: new Map(), prevAt: 0 };
        this.far.set(name, m);
        // A read the engine cut off never clears busy, so one that has run 30 s is given up on.
        if ((m.busy && Date.now() - m.busyAt < 30000) || Date.now() - m.prevAt < (quiet ? QUIET_EVERY_MS : FAR_EVERY_MS)) continue;
        m.busy = true;
        m.busyAt = Date.now();
        cx.spawn(async (cx) => {
          const started = Date.now();
          try {
            const list = await refreshTerminals((args) => exec("hc", args, { timeout: 5000 }), terminals(), m.details, name);
            const { sample, win } = await this.sampleOn(name, m.win);
            m.cpu = cpuOf(m.prevTicks, sample.procs, started - m.prevAt, sample.sys.hz);
            m.prevIo = withIo(m.prevIo, sample.procs, started - m.prevAt);
            m.prevTicks = ticksOf(sample.procs);
            m.hist = pushHist(m.hist ?? [], sample.sys, m.cpu);
            m.net = netRate(m.prevNet, sample.sys.net, started - m.prevAt);
            m.prevNet = sample.sys.net;
            this.alert(name, sample.sys);
            this.runaway(name, m, sample, m.cpu, started);
            Object.assign(m, { sample, win, error: null, tree: withAges(tagMachine(withOthers(buildTree(list, sample.procs, m.cpu, spaces(), started, name), sample.procs, m.cpu), name)) });
          } catch (e) {
            Object.assign(m, { error: String(e?.message ?? e).slice(0, 120), sample: null, tree: [], prevTicks: null });
          }
          m.prevAt = started;
          m.busy = false;
          this.fetchIcons(name, m, cx);
          this.seq = (this.seq ?? 0) + 1;
          cx.notify();
        });
      }
    });
  }

  remember() {
    try { localStorage.setItem("view", JSON.stringify({ sort: this.sort, reverse: this.reverse, groups: [...this.groups], other: this.groups.has("other"), big: this.big, cmd: this.cmd, top: this.top, alerts: this.alertsOn, bigProc: this.bigProc, ioCol: this.ioCol })); } catch { /* not remembered */ }
  }

  toggle(id, cx) {
    if (this.expanded.has(id)) this.expanded.delete(id); else this.expanded.add(id);
    cx.notify();
  }

  // A terminal's tile comes from the app's table, as the terminals bar draws it; a process's from its icon and colour.
  tile(n, t) {
    const box = (bg) => div().flex_none().size(18).rounded(5).border(1).border_color("#ffffff14").bg(bg).flex().items_center().justify_center();
    if (n.kind === "term") {
      const g = n.program;
      return box(g?.tile ?? t.raised).when(Boolean(g?.icon), (el) =>
        el.child(g.tint ? svg(g.icon).size(11).text_color(g.color ?? "#ffffff") : image(g.icon).size(11)));
    }
    if (n.kind === "machine" || n.kind === "space" || n.kind === "tab") {
      return box(t.raised).child(svg(n.kind === "space" ? "mods/resources/space.svg" : "mods/resources/tab.svg").size(11).text_color(t.muted));
    }
    const key = n.type === "mcp" ? "mcp" : n.key;
    // A program Herdr ships no glyph for shows its own icon, on a plain tile so its colours read.
    if (key !== "mcp" && !this.icons.has(key) && this.appIcons.has(key)) return box(t.raised).child(image(`${APP_ICONS}/${this.appIcons.get(key)}`).size(14));
    const icon = key === "mcp" ? "mods/resources/mcp.svg" : this.icons.has(key) ? `icons/${key}.svg` : "icons/program.svg";
    return box(n.color).child(this.coloured.has(key) ? image(icon).size(11) : svg(icon).size(11).text_color("#ffffff"));
  }

  // The jump button: an arrow for something on screen in a pane (or a space/tab), an eye to peek at a hidden terminal.
  jump(n, t, paneTerms) {
    const j = jumpOf(n, paneTerms);
    const slot = div().w(20).h(20).flex_none();
    if (!j) return slot;
    const tip = j.kind === "peek" ? "Peek at its terminal" : n.kind === "space" ? "Show this space" : n.kind === "tab" ? "Show this tab" : "Go to its pane";
    return slot.id(`j-${n.id}`).flex().items_center().justify_center().rounded(5).text_color(t.dim)
      .hover((s) => s.bg(t.selected).text_color(t.foreground)).tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); for (const [name, args] of j.run) run(name, args); })
      .child(svg(j.kind === "peek" ? "mods/resources/peek.svg" : "mods/resources/go.svg").size(12));
  }

  // `sys`: the memory figures of the machine this row is on, so a bar is a share of that machine's memory.
  // The last few minutes as thin bars, oldest on the left; a fixed width so rows line up while it fills.
  spark(hist, key, color, t) {
    return h_flex().flex_none().w(HISTORY * 2).h(8).items_end().justify_end().bg(t.raised).rounded(1)
      .children(hist.map((h) => div().w(2).h(Math.max(1, Math.round(Math.min(1, h[key]) * 8))).bg(color)));
  }

  // Ends one process (or, with `tree`, it and everything it started) on the machine it is on, and says how it went.
  end(n, at, cx, tree = false) {
    const cmd = tree ? killTreeCommand(n.pid, at.win, at.procs) : killCommand(n.pid, at.win);
    this.menuFor = this.ending = null;
    cx.notify();
    if (!cmd) return;
    cx.spawn(async () => {
      const r = await exec(cmd[0], cmd[1], { timeout: 10000, ...(at.on ? { on: at.on } : {}) }).catch((e) => ({ code: 1, stderr: String(e?.message ?? e) }));
      notify(r.code === 0
        ? { title: `Ended ${n.label}`, body: `pid ${n.pid}`, level: "success", timeout: 4000 }
        : { title: `Couldn't end ${n.label}`, body: (r.stderr || r.stdout || "").trim().slice(0, 200) || `pid ${n.pid}`, level: "error" });
    });
  }

  // The right-click menu, drawn as a line under its row: copy things, or end the process (asks first).
  menu(n, depth, at, t) {
    const item = (id, label, action, color = t.foreground) => div().id(`m-${id}-${n.id}`).px(8).h(22).flex().items_center().flex_none().rounded(6).text_size(11)
      .border(1).border_color(t.border).bg(t.raised).text_color(color).hover((s) => s.bg(t.hover)).on_click(action).child(label);
    const close = (_e, cx) => { this.menuFor = this.ending = null; cx.notify(); };
    const line = h_flex().id(`menu-${n.id}`).flex_none().h(30).pl(36 + depth * INDENT).pr(8).gap(5).items_center();
    const ask = (tree) => (_e, cx) => { this.ending = n.id; this.endTree = tree; cx.notify(); };
    // A process that isn't yours (a system service, another user's) says so in red before you end it.
    const foreign = n.mine === false;
    if (this.ending === n.id) return line
      .child(div().text_size(11).text_color(foreign ? t.blocked : t.foreground).truncate()
        .child(`${foreign ? "Not yours (system or another user). " : ""}End ${n.label} (pid ${n.pid})${this.endTree ? " and everything it started" : ""}${at.on ? ` on ${at.on}` : ""}?`))
      .child(item("yes", "End it", (_e, cx) => this.end(n, at, cx, this.endTree), t.blocked))
      .child(item("no", "Cancel", close));
    return line.flex_wrap()
      .child(item("pid", "Copy PID", (e, cx) => { cx.write_to_clipboard(String(n.pid)); close(e, cx); }))
      .when(Boolean(n.args), (el) => el.child(item("cmd", "Copy command line", (e, cx) => { cx.write_to_clipboard(n.args); close(e, cx); })))
      .when(Boolean(killCommand(n.pid, at.win)), (el) => el
        .child(item("end", "End process…", ask(false), t.blocked))
        .child(item("tree", "End tree…", ask(true), t.blocked)))
      .child(item("x", "Close", close, t.muted));
  }

  // `at`: the machine this row is on: { sys, cpu, hist, procs, on, win }.
  row({ node: n, depth, open, leaf }, t, at, paneTerms) {
    const sys = at.sys;
    const cpuColor = n.cpu >= 80 ? t.blocked : n.cpu >= 20 ? t.working : t.muted;
    const lvl = ageLevel(n.ageS ?? 0);
    const ageColor = lvl === "old" ? t.blocked : lvl === "day" ? t.working : t.muted;
    // A machine's own bar is what it has in use (from the OS, not the sum of its rows, which counts shared pages twice).
    // Rows under it are drawn on a square-root scale: 500 MB of 64 GB is under 1%, a sliver nobody can compare.
    const part = sys?.memTotal ? Math.min(1, (n.kind === "machine" ? sys.memTotal - sys.memAvail : n.mem) / sys.memTotal) : 0;
    const share = part ? Math.max(0.02, n.kind === "machine" ? part : Math.sqrt(part)) : 0;
    // A machine nearly out of memory shows it: amber from 80% used, red from 90%.
    const memColor = n.kind !== "machine" ? n.color ?? t.working : part >= 0.9 ? t.blocked : part >= 0.8 ? t.working : t.accent;
    // CPU the same way: the machine's bar is its true load, a row's is its share of all cores, stretched.
    const cpuPart = n.kind === "machine" ? machineCpu(at.cpu, sys?.cores ?? 1) / 100 : Math.min(1, n.cpu / ((sys?.cores ?? 1) * 100));
    const cpuShare = cpuPart > 0.001 ? Math.max(0.04, n.kind === "machine" ? cpuPart : Math.sqrt(cpuPart)) : 0;
    const strong = n.kind === "space" || n.kind === "term";
    // With command lines on, a process shows its pid and full command; the row cuts it short and the tooltip has it all.
    const sub = this.cmd && n.kind === "proc" && n.args ? `${n.pid} · ${n.args}` : n.sub;
    return h_flex().id(`r-${n.id}`).flex_none().h(sub ? 34 : 26).pl(6 + depth * INDENT).pr(8).gap(6).items_center().rounded(5)
      .hover((s) => s.bg(t.hover))
      .when(Boolean(n.args), (el) => el.tooltip(n.args))
      .on_click((e, cx) => {
        // Double-click a terminal to go to it; a single click opens or closes any row.
        const j = e.click_count === 2 && n.kind === "term" ? jumpOf(n, paneTerms) : null;
        if (j) for (const [name, args] of j.run) run(name, args);
        else if (!leaf) this.toggle(n.id, cx);
      })
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        // A process opens its menu (a second right-click shuts it); other rows copy as before.
        if (n.kind === "proc") { this.menuFor = this.menuFor === n.id ? null : n.id; this.ending = null; cx.notify(); }
        else cx.write_to_clipboard(n.address ? `hc read ${n.address}` : n.label);
      })
      .child(div().flex_none().size(12).when(!leaf, (el) => el.child(svg(open ? "mods/files/chevron-down.svg" : "mods/files/chevron-right.svg").size(12).text_color(t.dim))))
      .child(this.tile(n, t))
      .child(v_flex().flex_1().min_w(0)
        .child(h_flex().gap(5).items_center().min_w(0)
          .child(div().truncate().text_size(12).text_color(t.foreground).when(strong, (el) => el.font_semibold()).child(n.label))
          .when(Boolean(n.status) && n.status !== "idle", (el) => el.child(n.status === "working"
            ? svg("mods/workspace-chrome/spinner.svg").size(10).flex_none().text_color(t.working).spin(900)
            : div().size(6).rounded(3).flex_none().bg(t[n.status] ?? t.dim)))
          // How many agents sit under the row (a lone agent's own row needs no "1").
          .when(n.agents > (n.kind === "term" ? 1 : 0), (el) => el.child(div().id(`ag-${n.id}`).flex_none().px(5).h(15).flex().items_center().rounded(7).bg(t.raised).text_size(9.5).text_color(n.busy ? t.working : t.muted)
            .tooltip(`${n.agents} agent${n.agents === 1 ? "" : "s"}, ${n.busy} working`).child(n.busy ? `${n.busy}/${n.agents}` : String(n.agents)))))
        .when(Boolean(sub), (el) => el.child(div().truncate().text_size(10).text_color(t.dim).child(sub))))
      .when(n.kind === "machine" && Boolean(at.hist?.length), (el) => el.child(v_flex().id(`hist-${n.id}`).flex_none().gap(1).tooltip("Memory (top) and CPU (bottom) over the last few minutes")
        .child(this.spark(at.hist, "mem", t.accent, t)).child(this.spark(at.hist, "cpu", t.working, t))))
      .when(n.kind === "machine" && Boolean(at.net), (el) => el.child(v_flex().flex_none().w(60).text_size(9).text_color(t.dim)
        .child(div().truncate().child(`↓ ${bytes(at.net.down)}/s`)).child(div().truncate().child(`↑ ${bytes(at.net.up)}/s`))))
      .child(this.jump(n, t, paneTerms))
      .child(div().relative().w(46).h(4).flex_none().rounded(2).bg(t.raised)
        .child(div().absolute().top(0).left(0).h(4).rounded(2).bg(memColor).w(`${Math.round(share * 100)}%`).transition("width", 300)))
      .child(div().w(58).flex_none().text_size(11).text_color(t.foreground).text_right().child(bytes(n.mem)))
      .child(v_flex().w(42).flex_none().items_end().gap(1)
        .child(div().text_size(11).text_color(cpuColor).child(`${Math.round(n.cpu)}%`))
        .child(div().relative().w(30).h(2).rounded(1).bg(t.raised)
          .child(div().absolute().top(0).right(0).h(2).rounded(1).bg(cpuColor).w(`${Math.round(cpuShare * 100)}%`))))
      .when(this.ioCol, (el) => el.child(div().w(56).flex_none().text_size(10).text_color(n.io >= 10 * 1024 ** 2 ? t.working : t.muted).text_right().child(n.io >= 1024 ? `${bytes(n.io)}/s` : "")))
      .child(div().w(36).flex_none().text_size(11).text_color(ageColor).text_right().child(n.ageS ? age(n.ageS) : ""));
  }

  render(cx) {
    const t = theme();
    // The trees are built when a sample lands; this only joins them.
    if (this.builtSeq !== this.seq) {
      // With ssh machines about, each machine is a parent row; alone, this computer's rows stay at the top level.
      // Short, so disk and GPU still fit a narrow panel; the row's tooltip has the whole line.
      const used = (sys, cpu) => [`${bytes(sys.memTotal - sys.memAvail)} of ${bytes(sys.memTotal)} · CPU ${Math.round(machineCpu(cpu, sys.cores))}%`, extras(sys), `${sys.cores} cores`].filter(Boolean).join(" · ");
      this.full = this.far.size === 0 ? this.tree ?? [] : byMachine([
        { name: null, label: "This computer", sub: this.sample ? used(this.sample.sys, this.cpu) : this.error ?? "reading…", tree: this.tree ?? [] },
        ...[...this.far].map(([name, m]) => ({ name, label: name, sub: m.error ?? (m.sample ? used(m.sample.sys, m.cpu) : "reading…"), tree: m.tree ?? [] })),
      ]);
      for (const n of this.full) if (n.kind === "machine") n.args = n.sub;
      this.builtSeq = this.seq;
      this.viewKey = null;
    }
    const full = this.full ?? [];
    if (this.firstTree && full.length) {
      this.firstTree = false;
      for (const s of full) this.expanded.add(s.id); // machines (or, alone, spaces) open, the rest closed
    }
    const query = this.search.value().trim();
    const key = JSON.stringify([this.sort, this.reverse, [...this.groups], this.big, query]);
    if (key !== this.viewKey) {
      const { tree: kept, open } = filterTree(full, { groups: this.groups, minMem: this.big ? BIG : 0, query });
      this.view = { tree: sortTree(kept, this.sort, this.reverse), open };
      this.viewKey = key;
    }
    const { tree, open } = this.view ?? { tree: [], open: new Set() };
    // While searching, the path to every match opens by itself; clearing the search puts back what was open.
    const rows = visibleRows(tree, query ? new Set([...this.expanded, ...open]) : this.expanded);
    const paneTerms = new Set(panes().map((p) => p.terminal).filter(Boolean));
    // Both figures cover every machine listed, so they compare like for like.
    const top = full.flatMap((n) => (n.kind === "machine" ? n.children : [n]));
    const sumOf = (g) => top.filter((n) => groupOf(n) === g).reduce((a, n) => ({ mem: a.mem + n.mem, cpu: a.cpu + n.cpu }), { mem: 0, cpu: 0 });
    const sum = sumOf("sessions"), other = sumOf("other");
    const sys = this.sample?.sys;
    // Rows come machine by machine; with no ssh machines they are all this computer's.
    const here = { sys, cpu: this.cpu, hist: this.hist, net: this.net, procs: this.sample?.procs, on: null, win: window()?.platform === "windows" };
    const atOf = (id) => { const name = id.slice(8), m = this.far.get(name); return name ? { sys: m?.sample?.sys, cpu: m?.cpu, hist: m?.hist, net: m?.net, procs: m?.sample?.procs, on: name, win: Boolean(m?.win) } : here; };
    let at = here;
    const topKey = this.sort === "cpu" || this.sort === "io" ? this.sort : "mem";
    if (this.topKey !== `${this.builtSeq}:${topKey}`) { this.tops = topProcs(full, topKey); this.topKey = `${this.builtSeq}:${topKey}`; }
    const disk = sys ? extras(sys, this.net) : "";
    const chip = (id, label, on, action) => div().id(id).px(7).h(20).flex().items_center().flex_none().rounded(10).text_size(11)
      .border(1).border_color(on ? t.accent : t.border).bg(on ? t.selected : t.surface).text_color(on ? t.foreground : t.muted)
      .hover((s) => s.bg(t.hover)).on_click(action).child(label);
    // Click a heading to sort by it; click it again to flip the order.
    const heading = (k, label, size) => size(h_flex().id(`h-${k}`).gap(2).items_center().rounded(4).cursor_pointer()
      .text_color(this.sort === k ? t.foreground : t.dim).hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => {
        if (this.sort === k) this.reverse = !this.reverse; else { this.sort = k; this.reverse = false; }
        this.remember(); cx.notify();
      })
      .child(label)
      .when(this.sort === k, (el) => el.child(div().text_size(9).child(this.reverse !== (k === "name") ? "▲" : "▼"))));
    const button = (id, label, action) => div().id(id).px(7).h(22).flex().items_center().flex_none().rounded(6).text_size(11.5)
      .text_color(t.muted).bg(t.chrome).hover((s) => s.bg(t.hover)).on_click(action).child(label);
    return v_flex().id("resources").size_full().bg(t.surface).text_color(t.foreground)
      .child(h_flex().flex_none().h(34).px(10).gap(6).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().text_size(13).font_semibold().child("Resources"))
        .child(button("expand", "Expand all", (_e, cx) => { this.expanded = new Set(allIds(tree)); cx.notify(); }))
        .child(button("collapse", "Collapse", (_e, cx) => { this.expanded = new Set(); cx.notify(); })))
      .when(Boolean(sys), (el) => el.child(h_flex().flex_none().px(12).py(6).gap(10).items_center().border_b(1).border_color(t.border)
        .child(div().text_size(11).text_color(t.muted).child(`Sessions ${bytes(sum.mem)} · ${Math.round(sum.cpu)}%${other.mem ? `   Other ${bytes(other.mem)} · ${Math.round(other.cpu)}%` : ""}`))
        .child(div().flex_1())
        .child(div().text_size(11).text_color(t.dim).child(`This computer ${bytes(sys.memTotal - sys.memAvail)} of ${bytes(sys.memTotal)} · CPU ${Math.round(machineCpu(this.cpu, sys.cores))}% of ${sys.cores} cores`))))
      // Alone, this computer has no machine row, so its disk, GPU and history sit here.
      .when(Boolean(sys) && this.far.size === 0, (el) => el.child(h_flex().flex_none().px(12).py(5).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(disk))
        .child(div().text_size(10).text_color(t.dim).child("mem")).child(this.spark(this.hist, "mem", t.accent, t))
        .child(div().text_size(10).text_color(t.dim).child("cpu")).child(this.spark(this.hist, "cpu", t.working, t))))
      .child(v_flex().flex_none().px(10).py(6).gap(6).border_b(1).border_color(t.border)
        .child(h_flex().gap(6).items_center()
          .child(div().id("res-search").flex_1().min_w(0).h(26).px(8).flex().items_center().rounded(6).border(1).border_color(query ? t.accent : t.border).bg(t.raised).cursor_text()
            .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.search.focus(); })
            .child(Input.new(this.search).flex_1().h_full().text_size(12).text_color(t.foreground)))
          .when(Boolean(query), (el) => el.child(button("clear", "Clear", (_e, cx) => { this.search.set_value(""); cx.notify(); }))))
        .child(h_flex().gap(4).items_center().flex_wrap()
          .child(div().text_size(10.5).text_color(t.dim).mr(2).child("Show"))
          .children(GROUPS.map(([k, label]) => chip(`group-${k}`, label, this.groups.has(k), (_e, cx) => {
            if (this.groups.has(k)) this.groups.delete(k); else this.groups.add(k);
            this.remember(); cx.notify();
          })))
          .child(chip("big", "≥ 100 MB", this.big, (_e, cx) => { this.big = !this.big; this.remember(); cx.notify(); }))
          .child(chip("top", "Top 5", this.top, (_e, cx) => { this.top = !this.top; this.remember(); cx.notify(); }))
          .child(chip("cmd", "Command lines", this.cmd, (_e, cx) => { this.cmd = !this.cmd; this.remember(); cx.notify(); }))
          .child(chip("io", "I/O", this.ioCol, (_e, cx) => { this.ioCol = !this.ioCol; this.remember(); cx.notify(); }))
          .child(chip("alerts", "Alerts", this.alertsOn, (_e, cx) => { this.alertsOn = !this.alertsOn; this.remember(); cx.notify(); }))
          // Click to step the size: off, 4, 8, 16 GB. Only matters with Alerts on.
          .when(this.alertsOn, (el) => el.child(chip("bigproc", this.bigProc ? `Big process ≥ ${this.bigProc} GB` : "Big process: off", this.bigProc > 0, (_e, cx) => {
            this.bigProc = BIG_PROC_GB[(BIG_PROC_GB.indexOf(this.bigProc) + 1) % BIG_PROC_GB.length];
            this.remember(); cx.notify();
          })))))
      // The heaviest five, as a small ranked list (not chips: those are the filters). Bars are against the first one.
      .when(this.top && (this.tops?.length ?? 0) > 0, (el) => el.child(v_flex().flex_none().px(10).pt(5).pb(6).gap(1).border_b(1).border_color(t.border).bg(t.chrome)
        .child(div().pb(2).text_size(10).text_color(t.dim).child(topKey === "cpu" ? "TOP CPU" : topKey === "io" ? "TOP I/O" : "TOP MEMORY"))
        .children(this.tops.map(({ node: n, machine, value }, i) => h_flex().id(`top-${n.id}`).h(20).px(4).gap(6).items_center().rounded(4).cursor_pointer()
          .hover((st) => st.bg(t.hover))
          .tooltip(`${machine ? `${machine} · ` : ""}pid ${n.pid}${n.args ? ` · ${n.args}` : ""}. Click to find it.`)
          .on_click((_e, cx) => { this.search.set_value(`pid ${n.pid}`); cx.notify(); })
          .child(div().w(10).flex_none().text_size(10).text_color(t.dim).text_right().child(String(i + 1)))
          .child(this.tile(n, t))
          .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(n.label))
          .when(Boolean(machine), (e2) => e2.child(div().flex_none().text_size(10).text_color(t.dim).child(machine)))
          .child(div().relative().w(70).h(4).flex_none().rounded(2).bg(t.raised)
            .child(div().absolute().top(0).left(0).h(4).rounded(2).bg(n.color ?? t.accent).w(`${Math.max(2, Math.round((value / (this.tops[0].value || 1)) * 100))}%`)))
          .child(div().w(64).flex_none().text_size(11).text_color(t.foreground).text_right()
            .child(topKey === "cpu" ? `${Math.round(value)}%` : topKey === "io" ? `${bytes(value)}/s` : bytes(value)))))))
      .when(rows.length > 0, (el) => el.child(h_flex().flex_none().pl(10).pr(14).pt(4).gap(6).items_center().text_size(10).text_color(t.dim)
        .child(heading("name", "Name", (d) => d.flex_1().pl(32)))
        .child(div().w(72).flex_none())
        .child(heading("mem", "Memory", (d) => d.w(58).flex_none().justify_end()))
        .child(heading("cpu", "CPU", (d) => d.w(42).flex_none().justify_end()))
        .when(this.ioCol, (el) => el.child(heading("io", "I/O", (d) => d.w(56).flex_none().justify_end())))
        .child(heading("age", "Age", (d) => d.w(36).flex_none().justify_end()))))
      .child(rows.length
        ? v_flex().id("res-list").flex_1().min_h(0).p(6).gap(1).overflow_y_scrollbar().children(rows.slice(0, MAX_ROWS).flatMap((r) => {
            if (r.node.kind === "machine") at = atOf(r.node.id);
            const line = this.row(r, t, at, paneTerms);
            return this.menuFor === r.node.id ? [line, this.menu(r.node, r.depth, at, t)] : [line];
          })).when(rows.length > MAX_ROWS, (el) => el.child(div().px(10).py(6).text_size(11).text_color(t.muted)
            .child(`${rows.length - MAX_ROWS} more rows not drawn. Search, collapse a group or turn a filter off to see them.`)))
        : div().flex_1().p(14).text_size(12.5).text_color(t.muted).child(this.error ? `Couldn't read processes: ${this.error}` : !this.sample && !full.length ? "Reading processes…" : query || this.big || this.groups.size < GROUPS.length ? "Nothing matches." : "No terminals."))
      .child(div().flex_none().px(12).py(5).border_t(1).border_color(t.border).text_size(10).text_color(t.dim)
        .child("CPU on a row is % of one core; the machine figure is % of all cores. A machine's bar is its memory in use; a row's bar is its share of that machine, stretched (square root) so small ones compare. Memory is resident (shared pages count in each process). Age: amber after a day, red after 3. ↗ goes to it, the eye peeks. Right-click a process for its menu."));
  }
}
