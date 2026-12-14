// Owner notifications through a configured command (cfg.notify.command = ["node", "/path/notify.mjs"], called with title, body, tag).
// No shell, no secrets. Every accepted network find is reported; if more than one arrives inside `minGapMs` they are sent as one batch.
import { spawn } from 'node:child_process';

const clean = (s) => String(s).replace(/[^\x20-\x7e\n]/g, '').slice(0, 900); // printable ASCII only: nothing from the network reaches the command as markup

export class Notifier {
  constructor({ command = null, minGapMs = 60_000, now = () => Date.now(), run = null, onError = () => {} } = {}) {
    // a string is split on spaces outside double quotes ("C:\\Program Files\\nodejs\\node.exe" script.mjs); an array is used as is. Never a shell.
    this.command = typeof command === 'string' ? (command.match(/"[^"]*"|\S+/g) || []).map((x) => x.replace(/^"|"$/g, '')) : command; this.minGapMs = minGapMs; this.now = now;
    this.run = run || ((title, body, tag) => { try { spawn(this.command[0], [...this.command.slice(1), title, body, tag], { stdio: 'ignore', windowsHide: true, shell: false }).on('error', (e) => onError(e)).unref(); } catch (e) { onError(e); } });
    this.queue = []; this.last = -Infinity; this.timer = null; this.sent = 0;
  }
  /** @param {{title:string, body:string, tag?:string, urgent?:boolean}} n urgent (a Hathor block, a guard trip) bypasses the batch gap. */
  push(n) {
    if (!this.command) return;
    this.queue.push(n);
    const wait = this.last + this.minGapMs - this.now();
    if (n.urgent || wait <= 0) return this.flush();
    if (!this.timer) { this.timer = setTimeout(() => this.flush(), wait); this.timer.unref?.(); }
  }
  flush() {
    clearTimeout(this.timer); this.timer = null;
    if (!this.queue.length) return;
    const q = this.queue.splice(0); this.last = this.now(); this.sent++;
    if (q.length === 1) return this.run(clean(q[0].title), clean(q[0].body), q[0].tag || 'tada');
    this.run(clean(`${q.length} network finds`), clean(q.map((n) => `${n.title}: ${n.body}`).join('\n')), q.some((n) => n.tag === 'warning') ? 'warning' : 'tada');
  }
  close() { clearTimeout(this.timer); this.flush(); }
}
