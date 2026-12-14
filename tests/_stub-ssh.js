'use strict';
process.stdout.write('SSH-2.0-stub\r\n');
process.stdin.setEncoding('utf8');
let n = 0;
process.stdin.on('data', (d) => {
  if (n++ >= 5) { process.exit(0); return; }
  process.stdout.write('echo:' + d.replace(/\r\n$/, '') + '\r\n');
});
process.stdin.on('end', () => { process.exit(0); });
process.stdin.resume();
