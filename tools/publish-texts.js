#!/usr/bin/env node
// 課題文の公開ツール（日曜の練習会のあとの手作業をまとめる）
//
// やること（この順）
//   1. 下書き（`drafts/` の `YYYYMMDD_課題N` 形式、または引数で渡したファイル）を集める
//   2. 課題ごとにテーマを対話で尋ね、`YYYYMMDD_課題N_テーマ.txt` の名前を組み立てる
//   3. tools/check-text.js の検査を通す（3,500字以上・常用漢字の範囲・半角文字なし）
//      → 1本でも落ちたら何も書かずに中止する。回避する方法は用意しない
//      （check-text.js が併せて出す難易度の参考値・直しの指示は警告だけで、ここでは止めない。
//        配信済みの課題文なので、難易度はここで直すのではなく、作るときに check-text.js で整える）
//   4. public/texts/ へ移す（同名のファイルがあれば上書きせず中止）
//   5. git add と commit（置いた課題文だけを対象にし、ほかの変更は巻き込まない）
//   6. push は確認を取ってから（日曜14〜16時は再デプロイでルームが消えるので警告する）
//   7. X の配信終了ポストの文面を標準出力に出す（参考スコアは手で足す）
//
// 使い方:
//   node tools/publish-texts.js                 drafts/ の下書きを拾う
//   node tools/publish-texts.js <file> [...]    下書きを直接渡す
//   node tools/publish-texts.js --dry-run       書き込みも commit もせず結果だけ見る
//   node tools/publish-texts.js --help

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.join(__dirname, '..');
const DRAFTS_DIR = path.join(REPO_ROOT, 'drafts');
const TEXTS_DIR = path.join(REPO_ROOT, 'public', 'texts');
const CHECK_TEXT = path.join(__dirname, 'check-text.js');
const SITE_URL = 'https://worpro-server-production.up.railway.app';

// 採点ルール（練習会の並び）。1・3本目はワープロルール、2本目は毎パソルール。
const RULE_WARPRO = '10分、ワープロルール';
const RULE_MAINICHI = '5分、毎パソルール';
function ruleOf(no) {
  return no === 2 ? RULE_MAINICHI : RULE_WARPRO;
}

const USAGE = `使い方:
  node tools/publish-texts.js                 drafts/ の下書き（YYYYMMDD_課題N）を拾う
  node tools/publish-texts.js <file> [...]    下書きを直接渡す
  node tools/publish-texts.js --dry-run       書き込みも commit もせず結果だけ見る
  node tools/publish-texts.js --help          この説明を出す`;

// ---- 入力 -------------------------------------------------------------

function createAsker() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const buffered = [];   // 先に届いてしまった行（パイプで流し込んだときに出る）
  const waiters = [];
  let closed = false;
  rl.on('line', (line) => {
    const waiter = waiters.shift();
    if (waiter) waiter.resolve(line);
    else buffered.push(line);
  });
  rl.on('close', () => {
    closed = true;
    while (waiters.length > 0) {
      waiters.shift().reject(new Error('入力が途中で終わった。中止する。'));
    }
  });
  return {
    ask(prompt) {
      if (buffered.length > 0) {
        const line = buffered.shift();
        process.stdout.write(prompt + line + '\n');
        return Promise.resolve(line);
      }
      if (closed) return Promise.reject(new Error('標準入力が終わっている。中止する。'));
      process.stdout.write(prompt);
      return new Promise((resolve, reject) => { waiters.push({ resolve, reject }); });
    },
    async confirm(prompt) {
      const answer = (await this.ask(`${prompt} [y/N]: `)).trim().toLowerCase();
      return answer === 'y' || answer === 'yes' || answer === 'はい';
    },
    close() { rl.close(); },
  };
}

// ---- 名前 -------------------------------------------------------------

// 下書き・既存課題文のファイル名を分解する。テーマはあってもなくてもよい。
function parseDraftName(fileName) {
  const base = fileName.replace(/\.txt$/i, '');
  const m = base.match(/^(\d{4})(\d{2})(\d{2})_課題(\d+)(?:_(.+))?$/);
  if (!m) return null;
  const [, y, mo, d, no, theme] = m;
  return { date: y + mo + d, dateLabel: `${y}-${mo}-${d}`, no: Number(no), theme: theme || '' };
}

// 半角ASCIIを全角へ直す（課題文のファイル名は全角で揃えている）。
function toFullWidthAscii(text) {
  return [...text].map(ch => {
    const cp = ch.codePointAt(0);
    if (cp === 0x20) return '　';
    if (cp >= 0x21 && cp <= 0x7E) return String.fromCodePoint(cp + 0xFEE0);
    return ch;
  }).join('');
}

const FORBIDDEN_IN_THEME = /[\\/:*?"<>|]/;

// テーマとして使える文字列か調べる。使えるなら整えた値を返す。
function normalizeTheme(input) {
  const raw = input.trim();
  if (raw === '') return { error: 'テーマが空である。' };
  if (FORBIDDEN_IN_THEME.test(raw)) return { error: 'ファイル名に使えない文字（\\ / : * ? " < > |）が入っている。' };
  if (raw.includes('_')) return { error: '「_」は課題番号との区切りに使うので、テーマには入れられない。' };
  if (/\s/.test(raw)) return { error: '空白は入れられない。' };
  const theme = toFullWidthAscii(raw);
  return { theme, converted: theme !== raw };
}

// ---- 検査 -------------------------------------------------------------

function runCheckText(filePath) {
  const result = spawnSync(process.execPath, [CHECK_TEXT, filePath], { stdio: 'inherit' });
  if (result.error) throw result.error;
  return result.status === 0;
}

// ---- git --------------------------------------------------------------

function git(args, options = {}) {
  return spawnSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', ...options });
}

function isSundayPracticeTime() {
  // Asia/Tokyo の日曜 14:00〜16:00 は練習会の最中。再デプロイでルームが消える。
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Tokyo', weekday: 'short', hour: 'numeric', hour12: false,
  }).formatToParts(new Date());
  const weekday = parts.find(p => p.type === 'weekday')?.value;
  const hour = Number(parts.find(p => p.type === 'hour')?.value);
  return weekday === 'Sun' && hour >= 14 && hour < 16;
}

// ---- 本体 -------------------------------------------------------------

function collectDrafts(args) {
  if (args.length > 0) {
    return args.map(arg => {
      const filePath = path.resolve(arg);
      if (!fs.existsSync(filePath)) throw new Error(`ファイルが見つからない: ${arg}`);
      const parsed = parseDraftName(path.basename(filePath));
      if (!parsed) throw new Error(`ファイル名が「YYYYMMDD_課題N」の形になっていない: ${path.basename(filePath)}`);
      return { filePath, ...parsed };
    });
  }

  if (!fs.existsSync(DRAFTS_DIR)) {
    throw new Error(`下書きの置き場所がない: ${DRAFTS_DIR}\nここに「YYYYMMDD_課題N」の名前で下書きを置くか、ファイルを引数で渡す。`);
  }
  const found = [];
  for (const name of fs.readdirSync(DRAFTS_DIR).sort()) {
    const filePath = path.join(DRAFTS_DIR, name);
    if (!fs.statSync(filePath).isFile()) continue;
    const parsed = parseDraftName(name);
    if (parsed) found.push({ filePath, ...parsed });
  }
  if (found.length === 0) {
    throw new Error(`drafts/ に「YYYYMMDD_課題N」の形のファイルがない: ${DRAFTS_DIR}`);
  }
  return found;
}

function buildPostText(items) {
  const lines = items.map(it => `課題${it.no}：${it.theme} / ${ruleOf(it.no)} / 参考スコア：`);
  return [
    '練習会お疲れ様でした。',
    '新作課題文と練習会での参考スコアは以下の通りです、ぜひチャレンジしてみてください',
    SITE_URL,
    '',
    ...lines,
  ].join('\n') + `\n`;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  const dryRun = argv.includes('--dry-run');
  const files = argv.filter(a => !a.startsWith('--'));
  const unknown = argv.filter(a => a.startsWith('--') && a !== '--dry-run');
  if (unknown.length > 0) {
    console.error(`知らないオプション: ${unknown.join(' ')}\n\n${USAGE}`);
    return 1;
  }

  let drafts;
  try {
    drafts = collectDrafts(files);
  } catch (e) {
    console.error(`中止：${e.message}`);
    return 1;
  }

  drafts.sort((a, b) => a.no - b.no);

  const dates = [...new Set(drafts.map(d => d.date))];
  if (dates.length > 1) {
    console.error(`中止：日付の違う下書きが混ざっている（${dates.join(' / ')}）。1回分だけを渡す。`);
    return 1;
  }
  const date = dates[0];
  const numbers = drafts.map(d => d.no);
  if (new Set(numbers).size !== numbers.length) {
    console.error(`中止：課題番号が重なっている（${numbers.join(' / ')}）。`);
    return 1;
  }

  console.log(`${dryRun ? '【dry-run】' : ''}練習会の日付：${drafts[0].dateLabel}`);
  console.log('下書き:');
  for (const d of drafts) console.log(`  課題${d.no}  ${path.relative(REPO_ROOT, d.filePath)}`);

  const asker = createAsker();
  try {
    if (numbers.length !== 3 || numbers.join(',') !== '1,2,3') {
      console.log('\n毎週の練習会は課題1〜3の3本である。拾えたのは上のとおりで、そろっていない。');
      if (!await asker.confirm('このまま続けるか')) {
        console.log('中止した。何も書いていない。');
        return 1;
      }
    }

    // 1. テーマを尋ねて名前を組み立てる
    console.log('\n--- テーマを入れる（全角・空白と「_」は使えない。半角英数字は全角に直す） ---');
    for (const d of drafts) {
      for (;;) {
        const hint = d.theme ? `（今の名前のまま使うなら Enter：${d.theme}）` : '';
        const input = await asker.ask(`課題${d.no} のテーマ${hint}: `);
        const answer = input.trim() === '' && d.theme ? d.theme : input;
        const { theme, error, converted } = normalizeTheme(answer);
        if (error) { console.log(`  入れ直す：${error}`); continue; }
        if (converted) console.log(`  半角を全角に直した：${theme}`);
        d.theme = theme;
        d.newName = `${date}_課題${d.no}_${theme}.txt`;
        d.destPath = path.join(TEXTS_DIR, d.newName);
        break;
      }
    }

    console.log('\n--- 置くファイル名 ---');
    for (const d of drafts) console.log(`  ${path.relative(REPO_ROOT, d.destPath)}`);
    if (!await asker.confirm('この名前で進めるか')) {
      console.log('中止した。何も書いていない。');
      return 1;
    }

    // 2. 検査（1本でも落ちたら何も書かずに中止する）
    console.log('\n--- tools/check-text.js の検査 ---');
    const failed = [];
    for (const d of drafts) {
      if (!runCheckText(d.filePath)) failed.push(d);
    }
    if (failed.length > 0) {
      console.error('\n中止：検査に落ちた課題文がある。何も書いていない。');
      for (const d of failed) {
        console.error(`  課題${d.no}  ${path.relative(REPO_ROOT, d.filePath)}（上の「=== ... ===」の内容を見て直す）`);
      }
      console.error('直したら、もう一度このコマンドを走らせる。');
      return 1;
    }
    console.log(`\n${drafts.length}本とも検査を通った（語彙の難しさは目で確かめる。参考値の ⚠ は警告だけで、公開は止めない）。`);

    // 3. 置き場所の衝突を調べる
    const collisions = [];
    for (const d of drafts) {
      if (path.resolve(d.filePath) === path.resolve(d.destPath)) {
        collisions.push(`${d.newName}（下書きそのものが置き場所にある。すでに公開済みではないか）`);
      } else if (fs.existsSync(d.destPath)) {
        collisions.push(`${d.newName}（同名のファイルがすでにある）`);
      }
    }
    const newNames = drafts.map(d => d.newName);
    if (new Set(newNames).size !== newNames.length) collisions.push('組み立てた名前どうしが重なっている');
    if (collisions.length > 0) {
      console.error('\n中止：public/texts/ に置けない。上書きはしない。何も書いていない。');
      for (const c of collisions) console.error(`  ・${c}`);
      return 1;
    }

    // 4. 配置
    const relPaths = drafts.map(d => path.relative(REPO_ROOT, d.destPath).split(path.sep).join('/'));
    if (dryRun) {
      console.log('\n--- 配置（dry-run なので何もしていない） ---');
      for (const d of drafts) {
        console.log(`  ${path.relative(REPO_ROOT, d.filePath)}  ->  ${path.relative(REPO_ROOT, d.destPath)}`);
      }
    } else {
      console.log('\n--- 配置 ---');
      for (const d of drafts) {
        fs.copyFileSync(d.filePath, d.destPath);
        fs.unlinkSync(d.filePath);
        console.log(`  置いた：${path.relative(REPO_ROOT, d.destPath)}`);
      }
    }

    // 5. git add と commit
    const message = `課題文を追加：${date} 課題${numbers.join('・')}（${drafts.map(d => d.theme).join('・')}）`;
    if (dryRun) {
      console.log('\n--- commit（dry-run なので何もしていない） ---');
      console.log(`  git add ${relPaths.join(' ')}`);
      console.log(`  git commit -m "${message}" -- ${relPaths.join(' ')}`);
    } else {
      console.log('\n--- commit ---');
      const inRepo = git(['rev-parse', '--is-inside-work-tree']);
      if (inRepo.status !== 0) {
        console.error('git リポジトリではないので commit はしない。ファイルは置いてある。');
      } else {
        const added = git(['add', '--', ...relPaths]);
        if (added.status !== 0) {
          console.error(`git add に失敗した：${added.stderr.trim()}`);
          console.error('ファイルは置いてある。手で commit する。');
          return 1;
        }
        // 他の変更を巻き込まないよう、この3ファイルだけを対象に commit する
        const committed = git(['commit', '-m', message, '--', ...relPaths]);
        process.stdout.write(committed.stdout || '');
        if (committed.status !== 0) {
          console.error(`git commit に失敗した：${committed.stderr.trim()}`);
          console.error('ファイルは置いてある。手で commit する。');
          return 1;
        }
        console.log(`commit した：${message}`);

        // 6. push（確認を取ってから）
        if (isSundayPracticeTime()) {
          console.log('\n⚠ いまは日曜の14〜16時である。push すると Railway が再デプロイし、練習会中のルームが全部消える。');
          console.log('  練習会が終わってから push する。');
        }
        const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
        console.log(`\n--- push（${branch} -> origin）---`);
        console.log('push すると Railway が再デプロイし、サーバーの再起動で課題文が反映される。');
        if (await asker.confirm('push するか')) {
          const pushed = git(['push'], { stdio: 'inherit', encoding: undefined });
          if (pushed.status !== 0) {
            console.error('git push に失敗した。手で push する。');
          } else {
            console.log('push した。Railway の再デプロイを待つ。');
          }
        } else {
          console.log('push しなかった。あとで `git push` する。');
        }
      }
    }

    // 7. X の終了ポストの文面
    console.log('\n--- X 配信終了ポスト（参考スコアは手で足す） ---');
    console.log('');
    process.stdout.write(buildPostText(drafts));
    console.log('');
    if (dryRun) console.log('【dry-run】書き込みも commit もしていない。');
    return 0;
  } catch (e) {
    console.error(`中止：${e.message}`);
    return 1;
  } finally {
    asker.close();
  }
}

main().then(code => { process.exitCode = code; });
