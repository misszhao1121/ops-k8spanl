'use strict';
/**
 * term.js — 观星运维平台 · 极简 vt100/ANSI 终端（零依赖）
 *
 * 分两层：
 *   TermScreen —— 纯逻辑（字符网格 + 转义序列状态机），不碰 DOM，可在 Node 中单测。
 *   GxTerm     —— 浏览器绑定层：渲染、键盘输入、粘贴、尺寸上报。
 *
 * 支持：可打印字符、\n \r \b \t、自动换行与滚动、
 *      CSI：A/B/C/D 光标移动、E/F 行首行尾、G/H 定位、J/K 清屏与删行、
 *           P/@ 插入删除字符、M 删除行、m 颜色与样式、n 光标位置上报、S/6n、
 *      DEC私有模式：?25l/?25h 光标显隐、?1049h/?47h 备用屏（近似为清屏）、
 *      OSC：标题设置（吞掉）、超链接 8（吞掉）。
 */

const DEFAULT_ATTR = '';
const MAX_SCROLLBACK = 1000;   // 回滚缓冲上限（行）

class TermScreen {
  constructor(cols = 100, rows = 30) {
    this.scrollback = [];      // 回滚缓冲（主屏滚动时保留的行，上限 MAX_SCROLLBACK）
    this.altScreen = false;    // 备用屏模式（vim/top 等）：滚动不进回滚缓冲
    this.resize(cols, rows);
    this.state = 'ground';
    this.csi = '';
    this.osc = '';
    this.oscBell = false;
    this.attr = { bold: 0, dim: 0, italic: 0, underline: 0, inverse: 0, strike: 0, fg: -1, bg: -1 };
    this.cursorVisible = true;
    this.title = '';
    this._pending = '';
  }

  resize(cols, rows) {
    cols = Math.max(10, Math.min(500, Number(cols) || 100));
    rows = Math.max(4, Math.min(200, Number(rows) || 30));
    const refit = (grid) => {
      const next = Array.from({ length: rows }, (_, r) => {
        const old = grid[r] || [];
        const line = new Array(cols).fill(null);
        for (let x = 0; x < Math.min(cols, old.length); x++) line[x] = old[x];
        return line;
      });
      return next;
    };
    if (this.grid && (cols !== this.cols || rows !== this.rows)) {
      this.grid = refit(this.grid);
      if (this._mainSave) this._mainSave.grid = refit(this._mainSave.grid);
      this.cy = Math.min(this.cy, rows - 1);
      this.cx = Math.min(this.cx, cols - 1);
    } else if (!this.grid) {
      this.grid = Array.from({ length: rows }, () => new Array(cols).fill(null));
      this.cx = 0; this.cy = 0;
    }
    this.cols = cols; this.rows = rows;
    this.wrapNext = false;
    this.saved = null;
    return this;
  }

  clear() {
    for (let r = 0; r < this.rows; r++) this.grid[r].fill(null);
    this.cx = 0; this.cy = 0;
  }

  /** 输入文本（已解码的字符串）。返回终端需要回传给程序的应答序列数组。 */
  write(text) {
    const replies = [];
    for (const ch of String(text)) {
      switch (this.state) {
        case 'ground': this._ground(ch, replies); break;
        case 'escape': this._escape(ch); break;
        case 'csi': this._csi(ch, replies); break;
        case 'osc': this._osc(ch); break;
        case 'charset': this._charset(ch); break;
        default: this.state = 'ground';
      }
    }
    return replies;
  }

  _ground(ch, replies) {
    const code = ch.codePointAt(0);
    if (ch === '\x1b') { this.state = 'escape'; return; }
    if (ch === '\r') { this.cx = 0; this.wrapNext = false; return; }
    if (ch === '\n') { this.wrapNext = false; this._lineFeed(1); return; }
    if (ch === '\x7f') { this.cx = Math.max(0, this.cx - 1); this.wrapNext = false; return; } // DEL：Backspace 实际发送的字符
    if (ch === '\b') { this.cx = Math.max(0, this.cx - 1); this.wrapNext = false; return; }
    if (ch === '\t') { this._advanceTab(); return; }
    if (ch === '\x07') return; // BEL（由 OSC 使用）
    if (ch === '\x0e' || ch === '\x0f') return; // GL/RG 字符集切换，忽略
    if (code < 32) return; // 其它控制字符忽略
    this._put(ch, this.attr);
  }

  /** TAB：跳到下一个 8 列制表位，途经单元格填空白并移动光标。 */
  _advanceTab() {
    const target = Math.min(this.cols - 1, (Math.floor(this.cx / 8) + 1) * 8);
    for (let x = this.cx; x < target; x++) this.grid[this.cy][x] = null;
    this.cx = target;
    this.wrapNext = false;
  }

  _escape(ch) {
    if (ch === '[') { this.csi = ''; this.state = 'csi'; return; }
    if (ch === ']') { this.osc = ''; this.oscBell = false; this.state = 'osc'; return; }
    // 字符集指定序列：ESC ( B / ESC ) 0 / ESC # 3 等，需吞掉后续一个参数字节
    if (ch === '(' || ch === ')' || ch === '*' || ch === '+' || ch === '#' || ch === '%') { this.state = 'charset'; return; }
    if (ch === 'M') { this._reverseLineFeed(1); this.state = 'ground'; return; }
    if (ch === '7') { this.saved = { cx: this.cx, cy: this.cy, attr: { ...this.attr } }; this.state = 'ground'; return; }
    if (ch === '8') { if (this.saved) { this.cx = this.saved.cx; this.cy = this.saved.cy; this.attr = { ...this.saved.attr }; } this.state = 'ground'; return; }
    if (ch === 'D' || ch === 'E' || ch === 'c') { this.state = 'ground'; if (ch === 'c') this.clear(); return; }
    this.state = 'ground'; // 其它未支持转义直接丢弃
  }

  _charset(ch) {
    // 只消费一个字节（ESC % 后可能跟两个字节，多出的字节会作为控制序列被忽略）
    this.state = 'ground';
  }

  _osc(ch) {
    if (ch === '\x07') { this._oscEnd(); return; }
    if (ch === '\x1b') { this.oscBell = true; return; }
    if (this.oscBell && ch === '\\') { this._oscEnd(); return; }
    this.osc += ch;
    if (this.osc.length > 4096) { this.osc = ''; this.oscBell = false; }
  }
  _oscEnd() {
    const m = /^(\d+);(.*)$/s.exec(this.osc);
    if (m && m[1] === '0') this.title = m[2];
    this.osc = ''; this.oscBell = false; this.state = 'ground';
  }

  _csi(ch, replies) {
    if (this.csi.length > 512) { this.state = 'ground'; this.csi = ''; return; }
    if ((ch >= '0' && ch <= '9') || ch === ';' || ch === '?' || ch === '>' || ch === '<' || ch === '!' || ch === '$' || ch === "'" || ch === '"') { this.csi += ch; return; }
    const priv = this.csi.startsWith('?');
    const body = priv ? this.csi.slice(1) : this.csi;
    const params = body === '' ? [] : body.split(';').map((x) => (x === '' ? 0 : Number(x) | 0));
    this.state = 'ground'; this.csi = '';
    this._csiAction(ch, params, priv, replies);
  }

  _csiAction(verb, p, priv, replies) {
    const n = (i, d = 1) => (p[i] === undefined || p[i] === 0 ? d : p[i]);
    // 光标位置类指令会取消「待换行」标记；SGR / 模式设置等不会（否则末列的
    // `x\x1b[0m` 会被取消延迟换行，后续字符覆盖最后一列）。
    if ('ABCDEFGHfd'.includes(verb) || verb === 's' || verb === 'u') this.wrapNext = false;
    switch (verb) {
      case 'A': this.cy = Math.max(0, this.cy - n(0)); break;
      case 'B': this.cy = Math.min(this.rows - 1, this.cy + n(0)); break;
      case 'C': this.cx = Math.min(this.cols - 1, this.cx + n(0)); break;
      case 'D': this.cx = Math.max(0, this.cx - n(0)); break;
      case 'E': this.cy = Math.min(this.rows - 1, this.cy + n(0)); this.cx = 0; break;
      case 'F': this.cy = Math.max(0, this.cy - n(0)); this.cx = 0; break;
      case 'G': this.cx = Math.max(0, Math.min(this.cols - 1, n(0) - 1)); break;
      case 'H': case 'f': {
        const row = n(0) - 1; const col = (p.length > 1 ? p[1] : 0) - 1;
        this.cy = Math.max(0, Math.min(this.rows - 1, row));
        this.cx = Math.max(0, Math.min(this.cols - 1, col < 0 ? 0 : col));
        break;
      }
      case 'J': this._eraseDisplay(n(0, 0)); break;
      case 'K': this._eraseLine(n(0, 0)); break;
      case 'L': this._insertLines(n(0)); break;
      case 'M': this._deleteLines(n(0)); break;
      case 'P': this._deleteChars(n(0)); break;
      case '@': this._insertChars(n(0)); break;
      case 'X': this._eraseChars(n(0)); break;
      case 'd': this.cy = Math.max(0, Math.min(this.rows - 1, n(0) - 1)); break;
      case 'm': this._sgr(p); break;
      case 'h': case 'l': {
        const on = verb === 'h';
        for (const mode of p) {
          if (priv && mode === 25) this.cursorVisible = on;
          if (priv && (mode === 1049 || mode === 47 || mode === 1047)) {
            // 真·备用屏：与主屏整块交换（含光标），退出后主屏原样恢复。
            if (on && !this.altScreen) {
              this._mainSave = { grid: this.grid, cx: this.cx, cy: this.cy };
              this.grid = Array.from({ length: this.rows }, () => new Array(this.cols).fill(null));
              this.cx = 0; this.cy = 0; this.altScreen = true;
            } else if (!on && this.altScreen && this._mainSave) {
              this.grid = this._mainSave.grid; this.cx = this._mainSave.cx; this.cy = this._mainSave.cy;
              this._mainSave = null; this.altScreen = false;
            }
          }
        }
        break;
      }
      case 's': this.saved = { cx: this.cx, cy: this.cy }; break;
      case 'u': if (this.saved) { this.cx = this.saved.cx; this.cy = this.saved.cy; } break;
      case 'n': if (p[0] === 6) replies.push(`\x1b[${this.cy + 1};${this.cx + 1}R`); break;
      case 'r': this.scrollTop = 0; this.scrollBottom = this.rows - 1; break;
      default: break; // 未实现的 CSI 忽略
    }
  }

  _sgr(p) {
    if (!p.length) p = [0];
    for (let i = 0; i < p.length; i++) {
      const v = p[i];
      if (v === 0) this.attr = { bold: 0, dim: 0, italic: 0, underline: 0, inverse: 0, strike: 0, fg: -1, bg: -1 };
      else if (v === 1) this.attr.bold = 1;
      else if (v === 2) this.attr.dim = 1;
      else if (v === 3) this.attr.italic = 1;
      else if (v === 4) this.attr.underline = 1;
      else if (v === 7) this.attr.inverse = 1;
      else if (v === 9) this.attr.strike = 1;
      else if (v === 22) { this.attr.bold = 0; this.attr.dim = 0; }
      else if (v === 23) this.attr.italic = 0;
      else if (v === 24) this.attr.underline = 0;
      else if (v === 27) this.attr.inverse = 0;
      else if (v === 29) this.attr.strike = 0;
      else if (v >= 30 && v <= 37) this.attr.fg = v - 30;
      else if (v === 39) this.attr.fg = -1;
      else if (v >= 40 && v <= 47) this.attr.bg = v - 40;
      else if (v === 49) this.attr.bg = -1;
      else if (v >= 90 && v <= 97) this.attr.fg = v - 90 + 8;
      else if (v >= 100 && v <= 107) this.attr.bg = v - 100 + 8;
      else if (v === 38 || v === 48) {
        // 256 色 / 真彩：跳过参数，尽力映射为近似 16 色
        const kind = p[i + 1];
        if (kind === 5) { const idx = p[i + 2] || 0; if (v === 38) this.attr.fg = this._xterm2rgb(idx); else this.attr.bg = this._xterm2rgb(idx); i += 2; }
        else if (kind === 2) { i += 4; }
        else i += 1;
      }
    }
  }
  _xterm2rgb(idx) {
    // 本终端只实现 16 色，把 256 色近似映射过去（避免颜色丢失即可）。
    if (idx < 8) return idx;
    if (idx < 16) return idx - 8;
    if (idx >= 232) return idx < 244 ? 7 : 15;
    const c = idx - 16;
    const r = Math.floor(c / 36); const g = Math.floor((c % 36) / 6); const b = c % 6;
    const bright = r > 3 || g > 3 || b > 3;
    const bits = (r > 0 ? 1 : 0) | (g > 0 ? 2 : 0) | (b > 0 ? 4 : 0);
    return bright ? bits | 8 : bits;
  }

  /* ------------------------------ 网格操作 ------------------------------ */
  /**
   * 写入一个字符。使用「延迟换行」语义（与真实终端一致）：
   * 落在最后一列时不立即换行，而是等下一个可打印字符再滚动，
   * 这样 `printf 'x'` 在 80 列终端上不会让光标跑到第二行。
   */
  _put(ch, attr, atX) {
    if (atX !== undefined) {
      const x = Math.max(0, Math.min(this.cols - 1, atX));
      this.grid[this.cy][x] = { ch, attr: { ...attr } };
      return;
    }
    if (this.wrapNext) { this.wrapNext = false; this.cx = 0; this._lineFeed(1); }
    if (this.cx >= this.cols) this.cx = this.cols - 1;
    this.grid[this.cy][this.cx] = { ch, attr: { ...attr } };
    if (this.cx >= this.cols - 1) { this.cx = this.cols - 1; this.wrapNext = true; }
    else this.cx++;
  }
  _lineFeed(count) {
    for (let i = 0; i < count; i++) {
      if (this.cy >= this.rows - 1) {
        // 主屏滚动：顶行进回滚缓冲；备用屏直接丢弃
        const top = this.grid.shift();
        if (!this.altScreen) {
          this.scrollback.push(top);
          if (this.scrollback.length > MAX_SCROLLBACK) this.scrollback.splice(0, this.scrollback.length - MAX_SCROLLBACK);
          this.onScrollBack && this.onScrollBack();
        }
        this.grid.push(new Array(this.cols).fill(null));
      }
      else this.cy++;
    }
  }
  _reverseLineFeed(count) {
    for (let i = 0; i < count; i++) {
      if (this.cy === 0) { this.grid.pop(); this.grid.unshift(new Array(this.cols).fill(null)); }
      else this.cy--;
    }
  }
  _blank() { return new Array(this.cols).fill(null); }
  _eraseLine(mode) {
    const row = this.grid[this.cy];
    if (mode === 0) for (let x = this.cx; x < this.cols; x++) row[x] = null;
    else if (mode === 1) for (let x = 0; x <= this.cx; x++) row[x] = null;
    else row.fill(null);
  }
  _eraseDisplay(mode) {
    if (mode === 0) { this._eraseLine(0); for (let r = this.cy + 1; r < this.rows; r++) this.grid[r].fill(null); }
    else if (mode === 1) { for (let r = 0; r < this.cy; r++) this.grid[r].fill(null); for (let x = 0; x <= this.cx; x++) this.grid[this.cy][x] = null; }
    else this.clear();
  }
  _eraseChars(count) { for (let i = 0; i < count && this.cx + i < this.cols; i++) this.grid[this.cy][this.cx + i] = null; }
  _insertChars(count) {
    const row = this.grid[this.cy];
    row.splice(this.cx, 0, ...Array.from({ length: count }, () => null));
    row.length = this.cols;
  }
  _deleteChars(count) {
    const row = this.grid[this.cy];
    row.splice(this.cx, count);
    while (row.length < this.cols) row.push(null);
  }
  _insertLines(count) {
    for (let i = 0; i < count; i++) { this.grid.splice(this.cy, 0, this._blank()); this.grid.pop(); }
  }
  _deleteLines(count) {
    for (let i = 0; i < count; i++) { this.grid.splice(this.cy, 1); this.grid.push(this._blank()); }
  }

  /* ------------------------------ 输出 ------------------------------ */
  static attrClass(attr) {
    if (!attr) return DEFAULT_ATTR;
    const parts = [];
    if (attr.bold) parts.push('b');
    if (attr.dim) parts.push('d');
    if (attr.italic) parts.push('i');
    if (attr.underline) parts.push('u');
    if (attr.strike) parts.push('s');
    if (attr.inverse) parts.push('inv');
    if (attr.fg >= 0) parts.push('f' + attr.fg);
    if (attr.bg >= 0) parts.push('g' + attr.bg);
    return parts.join(' ');
  }
  /** 第 r 行渲染为 HTML（同样式合并，减少节点数）。 */
  lineHTML(r) {
    const row = this.grid[r] || [];
    let html = ''; let cls = null; let buf = '';
    const flush = () => { if (!buf) return; html += cls ? `<span class="${cls}">${escHtml(buf)}</span>` : escHtml(buf); buf = ''; };
    for (let x = 0; x < this.cols; x++) {
      const cell = row[x];
      const ch = cell ? cell.ch : ' ';
      const nextCls = cell ? TermScreen.attrClass(cell.attr) : '';
      if (nextCls !== cls) { flush(); cls = nextCls; }
      buf += ch;
    }
    flush();
    return html;
  }
  /** 第 r 行渲染为 HTML；cursorY 为当前光标所在可见行（0 基）时，在光标位置插入光标 span。 */
  lineHTML(r, cursorY, cursorVisible) {
    const row = this.grid[r] || [];
    const cursor = cursorY === r && cursorVisible;
    const cx = this.cursorPos().x;
    let html = ''; let cls = null; let buf = '';
    const flush = () => {
      if (!buf) return;
      const safe = escHtml(buf);
      html += cls ? `<span class="${cls}">${safe}</span>` : safe;
      buf = '';
    };
    for (let x = 0; x < this.cols; x++) {
      if (cursor && x === cx) flush();
      const cell = row[x];
      const ch = cell ? cell.ch : ' ';
      const nextCls = cell ? TermScreen.attrClass(cell.attr) : '';
      if (cursor && x === cx) { if (cls) flush(); html += `<span class="t-caret"></span>`; cls = null; continue; }
      if (nextCls !== cls) { flush(); cls = nextCls; }
      buf += ch;
    }
    if (cursor && cx >= this.cols) html += `<span class="t-caret"></span>`;
    flush();
    return html;
  }
  /**
   * 渲染整个视口：回滚缓冲 + 活动区。
   * backLines 为希望展示的回滚行数（由绑定层根据滚动位置决定；-1 表示贴底跟随）。
   */
  viewportHTML(backOffset) {
    const back = this.scrollback;
    const start = Math.max(0, Math.min(back.length, backOffset < 0 ? back.length : backOffset));
    const shownBack = back.slice(start);
    const cur = this.cursorPos();
    const out = [];
    for (const row of shownBack) {
      let html = ''; let cls = null; let buf = '';
      const flush = () => { if (!buf) return; html += cls ? `<span class="${cls}">${escHtml(buf)}</span>` : escHtml(buf); buf = ''; };
      for (let x = 0; x < this.cols; x++) {
        const cell = row[x];
        const nextCls = cell ? TermScreen.attrClass(cell.attr) : '';
        if (nextCls !== cls) { flush(); cls = nextCls; }
        buf += cell ? cell.ch : ' ';
      }
      flush();
      out.push(`<div class="t-row">${html || '&nbsp;'}</div>`);
    }
    for (let r = 0; r < this.rows; r++) out.push(`<div class="t-row">${this.lineHTML(r, cur.y, this.cursorVisible) || '&nbsp;'}</div>`);
    return { html: out.join(''), backShown: shownBack.length, backTotal: back.length };
  }
  /** 纯文本导出（复制 / 下载用）：包含回滚缓冲与主屏，即「从打开到当前」的全部内容。 */
  text() {
    const out = [];
    const lineOf = (row) => {
      let s = '';
      for (let x = 0; x < this.cols; x++) s += row[x] ? row[x].ch : ' ';
      return s.replace(/\s+$/, '');
    };
    for (const row of this.scrollback) out.push(lineOf(row));
    for (let r = 0; r < this.rows; r++) {
      let line = '';
      for (let x = 0; x < this.cols; x++) line += this.grid[r][x] ? this.grid[r][x].ch : ' ';
      out.push(line.replace(/\s+$/, ''));
    }
    while (out.length && !out[out.length - 1]) out.pop();
    return out.join('\n');
  }
  /** 光标位置（用于绘制光标块）。 */
  cursorPos() { return { x: Math.min(this.cx, this.cols - 1), y: Math.min(this.cy, this.rows - 1) }; }
}

function escHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

/* ============================ 浏览器绑定层 ============================ */
if (typeof document !== 'undefined') {
  window.GxTerm = {
    TermScreen,
    /**
     * 在容器内挂载终端。
     * @param {HTMLElement} host
     * @param {{onSend:(data:string)=>void, cols?:number, rows?:number, echoLocal?:boolean}} opts
     */
    create(host, opts = {}) {
      const screen = new TermScreen(opts.cols || 100, opts.rows || 28);
      host.classList.add('term');
      host.tabIndex = 0;
      host.innerHTML = '<div class="term-screen"></div>';
      const screenEl = host.querySelector('.term-screen');
      let disposed = false;
      let lastKey = null;
      let stickToBottom = true;   // 用户向上翻阅时暂停贴底跟随

      let programmaticScroll = false;   // paint() 内部设 scrollTop 时屏蔽，避免把程序滚动当成用户翻阅
      let scrollOffset = -1;            // -1=贴底；>=0 表示展示的回滚起始行索引（0=最旧）

      /** 把 DOM 滚动位置翻译成回滚缓冲的起始偏移（0=最旧；-1=贴底）。 */
      const scrollOffsetOf = () => {
        const total = screen.scrollback.length;
        if (!total) return -1;
        const offset = Math.round((screenEl.scrollTop || 0) / lineHeight());
        return offset >= total - 1 ? -1 : Math.max(0, Math.min(total - 1, offset));
      };

      /** 渲染视口。backOffset: -1=贴底跟随；>=0 表示展示的回滚起始行索引（0=最旧）。 */
      const paint = (backOffset = -1) => {
        if (disposed) return;
        scrollOffset = backOffset;
        const prevBottom = screenEl.scrollHeight - screenEl.scrollTop - screenEl.clientHeight;
        const atBottom = backOffset === -1 ? (stickToBottom || prevBottom < 2) : false;
        const vp = screen.viewportHTML(atBottom ? -1 : backOffset);
        screenEl.innerHTML = vp.html;
        // 贴底时滚动到最底部；翻阅时保持当前位置
        if (atBottom) {
          programmaticScroll = true;
          screenEl.scrollTop = screenEl.scrollHeight;
          setTimeout(() => { programmaticScroll = false; }, 0);
        }
      };

      /** 滚动到回滚缓冲的相对位置（正数=向下/贴底；负数=向上翻阅）。 */
      const scrollBy = (delta) => {
        if (delta > 0) { stickToBottom = true; paint(-1); return; }
        const total = screen.scrollback.length;
        if (!total) return;
        const cur = scrollOffset < 0 ? total : scrollOffset;
        const next = Math.max(0, Math.min(total, cur + delta));
        stickToBottom = next >= total;
        paint(next);
      };

      // 行高测量：用真实行元素（含 line-height），不能用行内 span
      let lineH = null;
      const lineHeight = () => {
        if (lineH) return lineH;
        const row = screenEl.querySelector('.t-row');
        lineH = row ? row.getBoundingClientRect().height : 18;
        return lineH;
      };

      let cellCache = null;
      const measure = () => {
        if (cellCache) return cellCache;
        const row = screenEl.querySelector('.t-row');
        const probe = document.createElement('span');
        probe.className = 'term-measure';
        probe.textContent = '0'.repeat(10);
        host.appendChild(probe);
        const rect = probe.getBoundingClientRect();
        cellCache = { w: rect.width / 10 || 8, h: row ? row.getBoundingClientRect().height : 16 };
        host.removeChild(probe);
        return cellCache;
      };

      /** 自动按容器尺寸计算网格。 */
      const fit = () => {
        const c = measure();
        const cols = Math.max(20, Math.floor((host.clientWidth - 22) / c.w));
        const rows = Math.max(6, Math.floor((host.clientHeight - 18) / c.h));
        if (cols !== screen.cols || rows !== screen.rows) { screen.resize(cols, rows); return true; }
        return false;
      };

      // 回调放在可变对象里，便于连接建立后用 attach() 重新绑定（先建终端测尺寸、
      // 再拿票据建连的场景需要这个能力）。
      const hooks = { onSend: opts.onSend, onResize: opts.onResize };

      const feed = (text) => {
        const replies = screen.write(text);
        for (const reply of replies) if (hooks.onSend) hooks.onSend(reply);
        paint();
      };

      const hasSelection = () => {
        const sel = window.getSelection && window.getSelection();
        return !!(sel && !sel.isCollapsed && String(sel).length);
      };
      const keyToData = (e) => {
        // Ctrl/Meta+C：有选区时交给浏览器复制，不发送 SIGINT
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && hasSelection()) return null;
        if (e.ctrlKey && !e.altKey && !e.metaKey) {
          if (e.key === 'd') return '\x04';
          if (e.key === 'l') return '\x0c';
          if (e.key === 'z') return '\x1a';
          if (e.key === 'c') return '\x03';
          if (e.key === 'a') return '\x01';
          if (e.key === 'e') return '\x05';
          if (e.key === 'u') return '\x15';
          if (e.key === 'w') return '\x17';
          if (e.key === 'r') return '\x12';
          if (e.key === 'p') return '\x10';
          if (e.key === 'n') return '\x0e';
          if (e.key === 'k') return '\x0b';
          if (e.key === 't') return '\x14';
          if (e.key === 'h') return '\x08';
          if (e.key === 'm') return '\x0d';
          if (e.key === 'j') return '\x0a';
          if (e.key === 'g') return '\x07';
          if (e.key === 'b') return '\x02';
          if (e.key === 'f') return '\x06';
          if (e.key === '[') return '\x1b';
          if (e.key === '\\') return '\x1c';
          if (e.key === ']') return '\x1d';
          if (e.key === '^') return '\x1e';
          if (e.key === '_') return '\x1f';
          if (e.key.length === 1 && /[a-z@]/i.test(e.key)) return String.fromCharCode(e.key.toLowerCase().charCodeAt(0) & 0x1f);
          return null;
        }
        const map = {
          Enter: '\r', Tab: '\t', Backspace: '\x7f', Escape: '\x1b',
          ArrowUp: '\x1b[A', ArrowDown: '\x1b[B', ArrowRight: '\x1b[C', ArrowLeft: '\x1b[D',
          Home: '\x1b[H', End: '\x1b[F', PageUp: '\x1b[5~', PageDown: '\x1b[6~',
          Delete: '\x1b[3~', Insert: '\x1b[2~', F1: '\x1bOP', F2: '\x1bOQ', F3: '\x1bOR', F4: '\x1bOS'
        };
        if (map[e.key]) return map[e.key];
        if (e.altKey && e.key.length === 1) return '\x1b' + e.key;
        if (e.ctrlKey || e.metaKey) return null;
        if (e.key.length === 1) return e.key;
        return null;
      };

      const onKey = (e) => {
        // Shift+PageUp / Shift+PageDown：翻阅回滚缓冲（终端内程序不感知）
        if (e.shiftKey && e.key === 'PageUp') { e.preventDefault(); scrollBy(-Math.floor(host.clientHeight / lineHeight()) + 2); return; }
        if (e.shiftKey && e.key === 'PageDown') { e.preventDefault(); scrollBy(Math.floor(host.clientHeight / lineHeight()) - 2); return; }
        const data = keyToData(e);
        if (data === null || data === undefined) return;
        e.preventDefault();
        lastKey = e.key;
        stickToBottom = true;   // 任意键入回到贴底
        if (hooks.onSend) hooks.onSend(data);
        if (opts.echoLocal) feed(data);
      };
      const onPaste = (e) => {
        const text = (e.clipboardData || window.clipboardData).getData('text');
        if (text) { e.preventDefault(); if (hooks.onSend) hooks.onSend(text.replace(/\n/g, '\r')); }
      };
      // 滚轮翻阅：向上离开底部即暂停跟随，滚回底部恢复
      const onWheel = (e) => {
        if (!screen.scrollback.length) return;
        if (e.deltaY < 0) {
          e.preventDefault();
          stickToBottom = false;
          scrollBy(-Math.max(1, Math.round(-e.deltaY / lineHeight())));
        } else if (screenEl.scrollTop + screenEl.clientHeight >= screenEl.scrollHeight - 2) {
          stickToBottom = true;   // 已在底部，恢复跟随
        }
      };
      const onUserScroll = () => {
        if (programmaticScroll) return;
        const off = scrollOffsetOf();
        if (off < 0) stickToBottom = true;
        else stickToBottom = false;
      };
      const onBlur = () => paint();
      const onFocus = () => paint();
      host.addEventListener('keydown', onKey);
      host.addEventListener('paste', onPaste);
      host.addEventListener('wheel', onWheel, { passive: false });
      screenEl.addEventListener('scroll', onUserScroll, { passive: true });
      host.addEventListener('blur', onBlur);
      host.addEventListener('focus', onFocus);

      let ro = null;
      if (typeof ResizeObserver === 'function') {
        ro = new ResizeObserver(() => { cellCache = null; lineH = null; const changed = fit(); if (changed && hooks.onResize) hooks.onResize(screen.cols, screen.rows); paint(); });
        ro.observe(host);
      }

      paint();
      return {
        screen, feed, fit, paint,
        /** 连接建立后重新绑定回调（并立即上报当前尺寸）。 */
        attach(next) {
          if (next && typeof next.onSend === 'function') hooks.onSend = next.onSend;
          if (next && typeof next.onResize === 'function') hooks.onResize = next.onResize;
          return this;
        },
        focus() { host.focus(); },
        /** 回滚到最底部并恢复跟随。 */
        scrollToBottom() { stickToBottom = true; paint(-1); },
        clearScrollback() { screen.scrollback.length = 0; paint(); },
        text: () => screen.text(),
        title: () => screen.title,
        setCursor(visible) { screen.cursorVisible = visible; paint(); },
        destroy() {
          disposed = true;
          host.removeEventListener('keydown', onKey);
          host.removeEventListener('paste', onPaste);
          host.removeEventListener('wheel', onWheel);
          screenEl.removeEventListener('scroll', onUserScroll);
          host.removeEventListener('blur', onBlur);
          host.removeEventListener('focus', onFocus);
          if (ro) ro.disconnect();
        }
      };
    }
  };
}

if (typeof module !== 'undefined' && module.exports) module.exports = { TermScreen, escHtml };
