// ctrl-h/j/k/l: move through nvim splits and panes as one grid, wrapping at the edges.
// In nvim, herdr_nav (nvim keymaps.lua) is called over nvim's server: it moves to the
// next split and answers "nvim", or answers "pane" at the edge and the pane moves here.
// `hc keys` is only the fallback (outside normal mode, or no server): it waits on the
// app's view of the terminal, which made moves lag by seconds. With the key, nvim
// hands back through out-<dir> at its edge.
// Moves run one at a time: a press during a move waits for it.
// A zoomed pane unzooms to move, and the pane it lands on is zoomed again.
// alt-shift-h/j/k/l (resize-<dir>): nvim resizes a split on that axis if it has one
// (herdr_resize over its server); otherwise the pane moves.
// Sits in a 0px block so its commands stay live; draws nothing.
import { View, div } from "gpui-kit";
import { exec, focused, hc, home, nextCommand, panes, run } from "herdr";

const KEY = { left: "h", down: "j", up: "k", right: "l" };
const OPPOSITE = { left: "right", down: "up", up: "down", right: "left" };
// run() is queued, so poll until its result shows; give up (and treat as an edge) after SETTLE_MAX_MS.
const POLL_MS = 10;
const SETTLE_MAX_MS = 100;
const NVIM_REPLY_MS = 300; // how long a key sent with `hc keys` waits for nvim's out-<dir>
const MAX_PANES = 16;
const MAX_QUEUE = 3;

function until(test, cx, done, waited = 0) {
  if (test()) return done(true, cx);
  if (waited >= SETTLE_MAX_MS) return done(false, cx);
  cx.timer.after(POLL_MS, (cx) => until(test, cx, done, waited + POLL_MS));
}

function server(terminal) {
  return `${home()}/.local/state/nvim/herdr-${terminal}.sock`;
}

export default class SmartNav extends View {
  init(_props, cx) {
    this.queue = [];
    this.busy = false;
    this.waiting = null;
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c in KEY) this.enqueue((cx, done) => this.nav(c, cx, done), cx);
        else if (c.startsWith("out-")) this.out(c.slice(4), cx);
        else if (c.startsWith("resize-")) await this.resize(c.slice(7));
        else if (c === "cycle-next") this.cycle(1);
        else if (c === "cycle-prev") this.cycle(-1);
      }
    });
  }

  enqueue(job, cx) {
    if (!this.busy) return this.start(job, cx);
    if (this.queue.length < MAX_QUEUE) this.queue.push(job);
  }

  start(job, cx) {
    this.busy = true;
    let finished = false;
    job(cx, (cx) => {
      if (finished) return;
      finished = true;
      this.busy = false;
      const next = this.queue.shift();
      if (next) this.start(next, cx);
    });
  }

  current() {
    const pane = focused()?.pane;
    return panes().find((p) => p.pane === pane);
  }

  nav(dir, cx, done) {
    const p = this.current();
    if (p?.program?.key !== "nvim" || !p.terminal) return this.leave(dir, cx, done);
    cx.spawn(async (cx) => {
      let answer = null;
      if (!p.terminal.includes("/")) {
        const r = await exec("nvim", ["--server", server(p.terminal), "--remote-expr", `v:lua.herdr_nav('${KEY[dir]}')`]).catch(() => null);
        if (r?.code === 0) answer = r.stdout.trim();
      }
      if (answer === "nvim") return done(cx);
      if (answer === "pane") return this.leave(dir, cx, done);
      if (answer === "key") {
        await hc(["keys", p.terminal, `ctrl+${KEY[dir]}`]).catch(() => null);
        return done(cx);
      }
      this.sendKey(p.terminal, dir, cx, done);
    });
  }

  // No server: send the key and wait for nvim to move, or to hand back with out-<dir>.
  sendKey(terminal, dir, cx, done) {
    const waiting = { done };
    this.waiting = waiting;
    hc(["keys", terminal, `ctrl+${KEY[dir]}`]);
    cx.timer.after(NVIM_REPLY_MS, (cx) => {
      if (this.waiting !== waiting) return;
      this.waiting = null;
      done(cx);
    });
  }

  out(dir, cx) {
    if (!this.waiting) return this.enqueue((cx, done) => this.leave(dir, cx, done), cx);
    const { done } = this.waiting;
    this.waiting = null;
    this.leave(dir, cx, done);
  }

  leave(dir, cx, done) {
    const p = this.current();
    if (!p) return done(cx);
    const go = (_ok, cx) => {
      run("pane.go", { direction: dir });
      until(() => focused()?.pane !== p.pane, cx, (moved, cx) => {
        if (moved) this.finish(p.zoomed, cx, done);
        else this.wrap(OPPOSITE[dir], MAX_PANES, p.zoomed, cx, done);
      });
    };
    if (!p.zoomed) return go(true, cx);
    run("pane.zoom");
    until(() => !this.current()?.zoomed, cx, go);
  }

  // At the edge: walk the other way until focus stops moving.
  wrap(dir, left, zoom, cx, done) {
    const from = focused()?.pane;
    run("pane.go", { direction: dir });
    until(() => focused()?.pane !== from, cx, (moved, cx) => {
      if (moved && left > 0) this.wrap(dir, left - 1, zoom, cx, done);
      else this.finish(zoom, cx, done);
    });
  }

  finish(zoom, cx, done) {
    if (zoom) run("pane.zoom");
    done(cx);
  }

  async resize(dir) {
    const p = this.current();
    if (p?.program?.key === "nvim" && p.terminal && !p.terminal.includes("/")) {
      const r = await exec("nvim", ["--server", server(p.terminal), "--remote-expr", `v:lua.herdr_resize('${dir}')`]).catch(() => null);
      if (r?.code === 0 && r.stdout.trim() === "nvim") return;
    }
    run("pane.resize", { direction: dir });
  }

  cycle(step) {
    const f = focused();
    const list = panes().filter((p) => p.tab === f?.tab);
    const i = list.findIndex((p) => p.pane === f?.pane);
    if (list.length > 1) run("pane.focus", { pane: list[(i + step + list.length) % list.length].pane });
  }

  render() {
    return div();
  }
}
