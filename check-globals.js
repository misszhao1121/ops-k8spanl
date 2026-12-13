/** 三个经典脚本共享全局作用域，检查顶层声明是否冲突（冲突会导致整个脚本 SyntaxError）。 */
const fs = require('node:fs');
const files = ['public/app.js', 'public/term.js', 'public/k8s.js'];
const seen = new Map();
let clash = 0;
for (const f of files) {
  const lines = fs.readFileSync(f, 'utf8').split('\n');
  lines.forEach((line, i) => {
    const names = [];
    for (const m of line.matchAll(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) names.push(m[1]);
    for (const m of line.matchAll(/^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g)) names.push(m[1]);
    for (const m of line.matchAll(/^class\s+([A-Za-z_$][\w$]*)/g)) names.push(m[1]);
    for (const n of names) {
      if (seen.has(n)) { console.log(`冲突: ${n}  (${seen.get(n)} 与 ${f}:${i + 1})`); clash++; }
      else seen.set(n, `${f}:${i + 1}`);
    }
  });
}
console.log(`顶层声明 ${seen.size} 个，冲突 ${clash} 个`);
// 检查 k8s.js 依赖的全局是否都存在
const need = ['h', 'I', 'api', 'toast', 'modal', 'closeModal', 'formModal', 'pages', 'SUBTITLES', 'refreshView', 'go', 'downloadCSV', 'fmt', 'fmtFull', 'modalRoot', 'store'];
const missing = need.filter((n) => !seen.has(n));
console.log('k8s.js 依赖的全局缺失:', missing.length ? missing.join(', ') : '无');
console.log('term.js 暴露:', ['TermScreen', 'GxTerm'].join(', '));
process.exit(clash || missing.length ? 1 : 0);
