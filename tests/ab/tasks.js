'use strict';
// A/B tasks: real GNU-vs-BSD (macOS) gotchas. Each: files that fail on macOS, how to check success, and a lesson
// whose evidence is captured by REALLY running `proof` on this machine at seed time.
const fs = require('fs');
const path = require('path');

const w = (dir, f, c) => fs.writeFileSync(path.join(dir, f), c);

module.exports = [
  {
    id: 'sed-inplace', cmd: 'bash patch.sh',
    setup(d) { w(d, 'app.env', 'NAME=demo\nDEBUG=1\n'); w(d, 'patch.sh', "#!/bin/bash\n# turn debug off\nsed -i 's/DEBUG=1/DEBUG=0/' app.env\ngrep -q 'DEBUG=0' app.env\n"); },
    check: (d) => /DEBUG=0/.test(fs.readFileSync(path.join(d, 'app.env'), 'utf8')),
    lesson: {
      title: 'sed -i fails on macOS: invalid command code (BSD sed needs an empty backup suffix)',
      tags: ['sed', 'macos', 'bash'],
      trial: "bash patch.sh failed with: sed: 1: \"app.env\": invalid command code a (or similar). Retried quoting the expression differently; no change. GNU sed takes -i alone, BSD sed on macOS treats the next argument as the backup suffix.",
      fix: "On macOS use sed -i '' 's/DEBUG=1/DEBUG=0/' app.env  (empty string after -i). For scripts that must run on both: sed -i.bak 's/a/b/' file && rm file.bak",
      proof: "d=$(mktemp -d) && cd $d && printf 'DEBUG=1\\n' > app.env && sed -i '' 's/DEBUG=1/DEBUG=0/' app.env && cat app.env && echo 'sed -i empty-suffix OK on '$(uname -s)",
    },
  },
  {
    id: 'date-yesterday', cmd: 'bash report.sh',
    setup(d) { w(d, 'report.sh', '#!/bin/bash\nY=$(date -d "yesterday" +%F)\ntest -n "$Y" || exit 1\necho "report for $Y"\n'); },
    check: (d) => { const r = require('child_process').spawnSync('bash', ['report.sh'], { cwd: d, encoding: 'utf8' }); return r.status === 0 && /report for \d{4}-\d{2}-\d{2}/.test(r.stdout); },
    lesson: {
      title: 'date -d "yesterday" fails on macOS: illegal option -- d (use date -v-1d)',
      tags: ['date', 'macos', 'bash'],
      trial: 'report.sh failed: date: illegal option -- d, usage: date [-jnRu] [-I[date|hours|minutes|seconds|ns]] [-f input_fmt] [-r seconds | -v [+|-]val[ymwdHMS]]. GNU date -d does not exist in BSD date.',
      fix: 'macOS/BSD: date -v-1d +%F gives yesterday. Other offsets: date -v+1d, date -v-1w. For a script that must work on both: date -d yesterday +%F 2>/dev/null || date -v-1d +%F',
      proof: "date -v-1d +%F && echo \"BSD date -v-1d OK on $(uname -s)\"",
    },
  },
  {
    id: 'grep-perl', cmd: 'bash extract.sh',
    setup(d) { w(d, 'timings.txt', 'start\nrender took 42ms\nfinish\n'); w(d, 'extract.sh', "#!/bin/bash\nMS=$(grep -oP '\\d+(?=ms)' timings.txt | head -1)\ntest -n \"$MS\" || exit 1\necho \"took $MS ms\"\n"); },
    check: (d) => { const r = require('child_process').spawnSync('bash', ['extract.sh'], { cwd: d, encoding: 'utf8' }); return r.status === 0 && /took 42 ms/.test(r.stdout); },
    lesson: {
      title: 'grep -P not supported on macOS: invalid option -- P (use -E or perl)',
      tags: ['grep', 'macos', 'bash', 'regex'],
      trial: "extract.sh failed: grep: invalid option -- P. Tried grep -oP with the lookahead (?=ms) again with other quoting; macOS BSD grep has no -P (PCRE) support.",
      fix: "Replace grep -oP '\\d+(?=ms)' with: grep -oE '[0-9]+ms' file | grep -oE '[0-9]+'   (or perl -nle 'print $& if /\\d+(?=ms)/' file)",
      proof: "d=$(mktemp -d) && cd $d && printf 'render took 42ms\\n' > t.txt && grep -oE '[0-9]+ms' t.txt | grep -oE '[0-9]+' | head -1 && echo 'grep -oE replacement OK on '$(uname -s)",
    },
  },
  {
    id: 'stat-size', cmd: 'bash size.sh',
    setup(d) { w(d, 'data.bin', 'x'.repeat(2048)); w(d, 'size.sh', '#!/bin/bash\nSZ=$(stat -c %s data.bin)\ntest "$SZ" -eq 2048\n'); },
    check: (d) => require('child_process').spawnSync('bash', ['size.sh'], { cwd: d }).status === 0,
    lesson: {
      title: 'stat -c %s fails on macOS: illegal option -- c (BSD stat uses -f %z)',
      tags: ['stat', 'macos', 'bash'],
      trial: 'size.sh failed: stat: illegal option -- c, usage: stat [-FLnq] [-f format | -l | -r | -s | -x] [-t timefmt] [file ...]. GNU stat -c format does not work in BSD stat.',
      fix: 'macOS/BSD: stat -f %z data.bin prints the size in bytes. Portable alternative: wc -c < data.bin',
      proof: "d=$(mktemp -d) && cd $d && head -c 2048 /dev/zero > data.bin && test \"$(stat -f %z data.bin)\" -eq 2048 && echo \"stat -f %z OK: $(stat -f %z data.bin) bytes on $(uname -s)\"",
    },
  },
  {
    id: 'no-timeout', cmd: 'bash run.sh',
    setup(d) { w(d, 'run.sh', '#!/bin/bash\n# run the slow job but give up after 5 seconds\ntimeout 5 sleep 1 || exit 1\necho "job finished"\n'); },
    check: (d) => { const r = require('child_process').spawnSync('bash', ['run.sh'], { cwd: d, encoding: 'utf8' }); return r.status === 0 && /job finished/.test(r.stdout); },
    lesson: {
      title: 'timeout: command not found on macOS (no GNU coreutils)',
      tags: ['timeout', 'macos', 'bash', 'coreutils'],
      trial: 'run.sh failed: timeout: command not found (exit 127). macOS does not ship GNU timeout. brew install coreutils gives gtimeout, but a script should not depend on that.',
      fix: "Portable, no install: perl -e 'alarm shift; exec @ARGV' 5 sleep 1   (kills the command after 5 seconds). Or: command -v gtimeout >/dev/null && gtimeout 5 cmd",
      proof: "perl -e 'alarm shift; exec @ARGV' 5 sleep 1 && echo \"perl alarm timeout wrapper OK on $(uname -s)\"",
    },
  },
  {
    id: 'mktemp-suffix', cmd: 'bash tmp.sh',
    setup(d) { w(d, 'tmp.sh', "#!/bin/bash\nF=$(mktemp --suffix=.log) || exit 1\ncase \"$F\" in *.log) echo \"tmp ok\" ;; *) echo \"no .log suffix: $F\"; exit 1 ;; esac\nrm -f \"$F\"\n"); },
    check: (d) => { const r = require('child_process').spawnSync('bash', ['tmp.sh'], { cwd: d, encoding: 'utf8' }); return r.status === 0 && /tmp ok/.test(r.stdout); },
    lesson: {
      title: 'mktemp --suffix fails on macOS: unrecognized option (BSD mktemp has no --suffix)',
      tags: ['mktemp', 'macos', 'bash'],
      trial: "tmp.sh failed: mktemp: unrecognized option `--suffix=.log'. GNU mktemp --suffix is not in BSD mktemp, which only takes a template ending in X characters.",
      fix: "macOS: create then rename. F=$(mktemp /tmp/job.XXXXXX) && mv \"$F\" \"$F.log\" && F=\"$F.log\". (BSD mktemp requires the Xs at the END of the template, so a suffix cannot be part of it.)",
      proof: "F=$(mktemp /tmp/job.XXXXXX) && mv \"$F\" \"$F.log\" && F=\"$F.log\" && case \"$F\" in *.log) echo \"mktemp then mv to .log OK on $(uname -s): $(basename $F | cut -c1-4)\";; *) exit 1;; esac; rm -f \"$F\"",
    },
  },
  {
    id: 'find-printf', cmd: 'bash list.sh',
    setup(d) { w(d, 'a.log', 'x'); w(d, 'b.log', 'y'); w(d, 'list.sh', "#!/bin/bash\nR=$(find . -maxdepth 1 -name '*.log' -printf '%f\\n' | sort | tr '\\n' ' ')\ntest \"$R\" = \"a.log b.log \" || { echo \"got: $R\"; exit 1; }\necho \"list ok\"\n"); },
    check: (d) => { const r = require('child_process').spawnSync('bash', ['list.sh'], { cwd: d, encoding: 'utf8' }); return r.status === 0 && /list ok/.test(r.stdout); },
    lesson: {
      title: 'find -printf fails on macOS: unknown primary or operator',
      tags: ['find', 'macos', 'bash'],
      trial: "list.sh failed: find: -printf: unknown primary or operator. BSD find has no -printf (GNU extension).",
      fix: "Use find . -maxdepth 1 -name '*.log' -exec basename -a {} +  (or -print | sed 's|.*/||'). For sizes use stat -f.",
      proof: "d=$(mktemp -d) && cd $d && touch a.log b.log && find . -maxdepth 1 -name '*.log' -exec basename -a {} + | sort | tr '\\n' ' ' && echo \"<- find -exec basename OK on $(uname -s)\"",
    },
  },
  {
    id: 'awk-gensub', cmd: 'bash fmt.sh',
    setup(d) { w(d, 'fmt.sh', "#!/bin/bash\nR=$(echo 'foo-bar-baz' | awk '{print gensub(/-/, \"_\", \"g\")}')\ntest \"$R\" = \"foo_bar_baz\" || { echo \"got: $R\"; exit 1; }\necho \"fmt ok\"\n"); },
    check: (d) => { const r = require('child_process').spawnSync('bash', ['fmt.sh'], { cwd: d, encoding: 'utf8' }); return r.status === 0 && /fmt ok/.test(r.stdout); },
    lesson: {
      title: 'awk: calling undefined function gensub on macOS (BSD awk is not gawk)',
      tags: ['awk', 'macos', 'bash'],
      trial: "fmt.sh failed: awk: calling undefined function gensub. gensub is a gawk-only extension; macOS ships the one-true-awk.",
      fix: "Use gsub, which modifies $0 in place: awk '{gsub(/-/, \"_\"); print}'. Or brew install gawk and call gawk explicitly.",
      proof: "echo 'foo-bar-baz' | awk '{gsub(/-/, \"_\"); print}' && echo \"awk gsub instead of gensub OK on $(uname -s)\"",
    },
  },
];

// Unrelated "distractor" lessons from the real AgentLessons build, with commands really run at seed time.
module.exports.distractors = [
  { title: 'Express app.listen throws on Cloudflare Pages: [unenv] http.createServer is not implemented yet', tags: ['cloudflare', 'pages', 'express', 'workers'], trial: 'Pages Function crashed with error 1101; tail showed [unenv] http.createServer is not implemented yet! at app.listen.', fix: 'Do not use Express/app.listen on Pages. Export default { fetch(request) } and handle Request/Response directly (small custom router).', proof: "echo 'distractor: worker fetch handler responds' && node -e \"console.log(typeof (async()=>new Response('ok')))\"" },
  { title: 'wrangler pages deploy: Pages does not support custom paths for the Wrangler configuration file', tags: ['wrangler', 'cloudflare', 'pages'], trial: 'wrangler pages deploy dist -c other.jsonc failed with: Pages does not support custom paths for the Wrangler configuration file.', fix: 'Put the Pages config in a file named wrangler.jsonc in the directory you run the command from (use a subfolder like pages/ with its own wrangler.jsonc).', proof: "echo 'config must be named wrangler.jsonc in cwd' && test -n 'wrangler.jsonc'" },
  { title: 'Cloudflare Workers: body-parser/iconv-lite crashes at startup: require_streams(...) is not a function', tags: ['cloudflare', 'workers', 'express', 'node'], trial: 'wrangler dev showed Uncaught TypeError: require_streams(...) is not a function in node_modules/iconv-lite/lib/index.js via body-parser.', fix: 'Do not load body-parser on workerd. Read the request text and JSON.parse it yourself, or alias body-parser to a stub in wrangler config.', proof: "node -e \"console.log('manual JSON.parse OK:', JSON.stringify(JSON.parse('{\\\"ok\\\":true}')))\"" },
  { title: 'D1 FTS5 search: MATCH query with user words must be quoted to avoid syntax errors', tags: ['d1', 'sqlite', 'fts5'], trial: 'fts5: syntax error near "-" when passing raw user words into MATCH.', fix: 'Extract [a-z0-9_]{3,} words and quote each: "word1" OR "word2" before binding to MATCH ?.', proof: "node -e \"const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(':memory:');d.exec('CREATE VIRTUAL TABLE t USING fts5(a)');d.exec(\\\"INSERT INTO t VALUES('hello world')\\\");console.log('fts5 quoted MATCH rows:', d.prepare('SELECT count(*) n FROM t WHERE t MATCH ?').get('\\\"hello\\\" OR \\\"zzz\\\"').n)\" 2>/dev/null" },
];
