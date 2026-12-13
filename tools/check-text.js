#!/usr/bin/env node
// 課題文チェックツール（JIKAGAMI 課題文作成支援）
//
// 練習会用オリジナル課題文の作成要件のうち、機械的に検証できる項目を自動チェックする。
//   1. 3500字以上あるか
//   2. 常用漢字表（＝小中学校で習う漢字の範囲）に含まれない漢字（表外字）がないか
//   3. 半角文字（数字・記号含む）が混入していないか
// 「語彙が中学生に分かるレベルか」は機械判定できないため対象外。生成時のAIプロンプトや
// 人手レビューで別途確認すること。
//
// 上の 3 項目（合否）のほかに、難易度の「参考値」を出す。参考値は警告だけで、合否には関係しない。
//   ・漢字率・ひらがな率・カタカナ率・一文の平均字数・熟語率（漢字のうち2字以上続く並びに含まれる割合）
//   ・開き語（常用漢字で書けるのにかなで書かれた語。一覧は tools/hiraki-words.txt）
// また、漢検の準2級・2級に配当された漢字（常用漢字の中でも難しめの字。一覧は tools/kanken-kanji.txt）を
// 使っていれば一覧にする。禁止ではなく、言い換えるかどうかは人が決めるので、直しの指示には入れない。
// 目安から外れたもの・合否で落ちたものがあれば、モデルにそのまま貼れる「直しの指示」を出す。
// 目安は全国高等学校ワープロ競技大会の競技問題（令和6〜8年度の3本：漢字率 36〜38%、
// 一文 43〜46字、熟語率 80〜89%）と、JIKAGAMI の 2026年7月の課題文（漢字率 約34%）から決めた。
//
// 使い方: node tools/check-text.js <チェックするtxtファイル> [...複数可]
//        node tools/check-text.js --summary <txtファイル> [...]
//          1本1行で参考値だけを並べる（過去の課題文との見比べ用）。
//        node tools/check-text.js --fix <チェックするtxtファイル>
//          半角英数字・記号・半角スペースを全角に自動変換した <元ファイル名>.fixed.txt を書き出す。
//          （半角カタカナの変換や表外字の言い換えは対象外。手直し後に再チェックすること）

const fs = require('fs');
const path = require('path');

const MIN_CHARS = 3500;
const JOYO_LIST_PATH = path.join(__dirname, 'joyo-kanji.txt');
const HIRAKI_LIST_PATH = path.join(__dirname, 'hiraki-words.txt');
const KANKEN_LIST_PATH = path.join(__dirname, 'kanken-kanji.txt');

// 参考値の目安（この範囲を外れたら警告する）
const KANJI_RATE_MIN = 33;   // 漢字率（%）
const KANJI_RATE_MAX = 38;
const SENTENCE_LEN_MIN = 35; // 一文の平均字数
const SENTENCE_LEN_MAX = 55;
const KATAKANA_HEAVY = 10;   // カタカナ率（%）がこれ以上なら、漢字率の低さはテーマのせいかもしれないと添える
const HIRAKI_SHOW_LINES = 5; // 開き語ごとに表示する行番号の数

function loadJoyoSet() {
  const raw = fs.readFileSync(JOYO_LIST_PATH, 'utf8');
  return new Set(raw.split(/\r?\n/).filter(l => l.length > 0));
}

function isKanji(ch) {
  const cp = ch.codePointAt(0);
  return (cp >= 0x4E00 && cp <= 0x9FFF) || (cp >= 0x3400 && cp <= 0x4DBF);
}

// 開き語の一覧を読む（書式は tools/hiraki-words.txt の冒頭を参照）
function loadHirakiWords() {
  const raw = fs.readFileSync(HIRAKI_LIST_PATH, 'utf8');
  const words = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue;
    const [kana, kanji, follow = '', exclude = ''] = line.split('\t');
    if (!kana || !kanji) continue;
    words.push({ kana, kanji, follow, excludes: exclude.split('|').filter(Boolean) });
  }
  return words;
}

// 漢検の級別一覧を読む：漢字 -> 級名（書式は tools/kanken-kanji.txt の冒頭を参照）
// 一覧の並び（準2級、2級）を級の順として保つ。
function loadKankenGrades() {
  const raw = fs.readFileSync(KANKEN_LIST_PATH, 'utf8');
  const grades = new Map();
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue;
    const [grade, chars = ''] = line.split('\t');
    for (const ch of chars) grades.set(ch, grade);
  }
  return grades;
}

// 準2級・2級の漢字を使っている箇所を集める。
// どの語で使ったか分かるよう、その字を含む漢字の並び（例：暗闇、海溝）を添える。
function findKanken(text, grades) {
  const found = new Map(); // 漢字 -> {grade, count, words:Set, lines:Set}
  const lines = text.split('\n');
  lines.forEach((ln, i) => {
    const re = /[㐀-䶿一-鿿々]+/g;
    let m;
    while ((m = re.exec(ln))) {
      for (const ch of m[0]) {
        const grade = grades.get(ch);
        if (!grade) continue;
        const rec = found.get(ch) || { char: ch, grade, count: 0, words: new Set(), lines: new Set() };
        rec.count++;
        rec.words.add(m[0]);
        rec.lines.add(i + 1);
        found.set(ch, rec);
      }
    }
  });
  const order = [...new Set(grades.values())].reverse(); // 難しい級（2級）を先に
  return [...found.values()].sort((a, b) =>
    order.indexOf(a.grade) - order.indexOf(b.grade) || b.count - a.count);
}

// 開き語として数えてよい直前の字：助詞・句読点・かっこ・空白。
// 漢字やひらがなの後ろは数えない（「気持ちが」の「ちが」、「私たちが」の「ちが」などを拾わないため）。
const HIRAKI_PREV = new Set([...'をがにはでともへのやてか、。「」『』（）　']);

function findHiraki(text, words) {
  const found = [];
  for (const w of words) {
    const hits = [];
    let from = 0, idx;
    while ((idx = text.indexOf(w.kana, from)) !== -1) {
      from = idx + 1;
      const prev = idx === 0 ? '\n' : text[idx - 1];
      if (prev !== '\n' && !HIRAKI_PREV.has(prev)) continue;
      const next = text[idx + w.kana.length] || '';
      if (w.follow && !w.follow.includes(next)) continue;
      // 数えない並びの一部なら除く（「にもかかわらず」の「かかわ」など）
      if (w.excludes.some(ex => {
        for (let k = ex.indexOf(w.kana); k !== -1; k = ex.indexOf(w.kana, k + 1)) {
          if (text.startsWith(ex, idx - k)) return true;
        }
        return false;
      })) continue;
      hits.push(text.slice(0, idx).split('\n').length); // 行番号
    }
    if (hits.length) found.push({ ...w, count: hits.length, lines: hits });
  }
  return found.sort((a, b) => b.count - a.count);
}

// 難易度の参考値を計算する（段落頭の全角スペースは字種の計算から除く）
function computeStats(text) {
  const body = text.replace(/\r?\n/g, '');
  const chars = [...body].filter(ch => ch !== '　');
  const n = chars.length || 1;
  let kanji = 0, hira = 0, kata = 0;
  for (const ch of chars) {
    if (isKanji(ch) || ch === '々') kanji++;
    else if (/[\u3041-\u309F]/.test(ch)) hira++;
    else if (/[\u30A0-\u30FF]/.test(ch)) kata++;
  }
  const sentences = body.split('。').filter(s => s.trim()).length || 1;
  const runs = body.match(/[\u3400-\u4DBF\u4E00-\u9FFF々]+/g) || [];
  const inJukugo = runs.filter(r => r.length >= 2).reduce((a, r) => a + r.length, 0);
  return {
    kanjiRate: kanji / n * 100,
    hiraRate: hira / n * 100,
    kataRate: kata / n * 100,
    sentenceLen: [...body].length / sentences,
    jukugoRate: kanji ? inJukugo / kanji * 100 : 0,
  };
}

const pct = x => x.toFixed(1) + '%';

// 半角英数字・半角記号・半角スペース・半角カタカナをまとめて「半角文字」とみなす
function isHalfWidth(ch) {
  const cp = ch.codePointAt(0);
  return (cp >= 0x0020 && cp <= 0x007E) || (cp >= 0xFF61 && cp <= 0xFF9F);
}

// 半角ASCII（記号・数字・英字・スペース）を対応する全角文字へ変換する。
// 全角と半角ASCIIはU+FEE0だけコードポイントがずれているため単純な加算で変換できる
// （半角スペース0x20だけ全角スペースU+3000への対応が加算式に乗らないため個別対応）。
function toFullWidthAscii(text) {
  return [...text].map(ch => {
    const cp = ch.codePointAt(0);
    if (cp === 0x20) return '　';
    if (cp >= 0x21 && cp <= 0x7E) return String.fromCodePoint(cp + 0xFEE0);
    return ch;
  }).join('');
}

function checkText(filePath, joyoSet, hirakiWords, kankenGrades) {
  const text = fs.readFileSync(filePath, 'utf8');
  const totalChars = [...text.replace(/\n/g, '')].length;

  const kanjiViolations = new Map(); // 表外字 -> {count, lines:Set}
  const halfWidthViolations = [];

  let line = 1;
  for (const ch of text) {
    if (ch === '\n') { line++; continue; }
    if (isKanji(ch) && !joyoSet.has(ch)) {
      const rec = kanjiViolations.get(ch) || { count: 0, lines: new Set() };
      rec.count++;
      rec.lines.add(line);
      kanjiViolations.set(ch, rec);
    }
    if (isHalfWidth(ch)) {
      halfWidthViolations.push({ char: ch, line });
    }
  }

  const ok = totalChars >= MIN_CHARS && kanjiViolations.size === 0 && halfWidthViolations.length === 0;

  console.log(`\n=== ${filePath} ===`);
  console.log(`総字数（改行除く）: ${totalChars}字` +
    (totalChars >= MIN_CHARS ? '  OK' : `  NG（${MIN_CHARS}字まであと${MIN_CHARS - totalChars}字）`));

  console.log(`常用漢字表外の漢字: ${kanjiViolations.size}種`);
  for (const [ch, rec] of kanjiViolations) {
    console.log(`  ・「${ch}」 ${rec.count}回  行: ${[...rec.lines].join(',')}`);
  }

  console.log(`半角文字: ${halfWidthViolations.length}件`);
  const shown = halfWidthViolations.slice(0, 30);
  for (const v of shown) console.log(`  ・${v.line}行目 「${v.char}」`);
  if (halfWidthViolations.length > shown.length) {
    console.log(`  ...ほか${halfWidthViolations.length - shown.length}件`);
  }

  console.log(ok ? '=> 機械チェック: 合格（語彙レベルは別途目視確認）' : '=> 機械チェック: 要修正');

  // ---- 参考値（警告だけ。合否には関係しない） ----
  const st = computeStats(text);
  const hiraki = findHiraki(text, hirakiWords);
  const kanjiLow = st.kanjiRate < KANJI_RATE_MIN, kanjiHigh = st.kanjiRate > KANJI_RATE_MAX;
  const sentLong = st.sentenceLen > SENTENCE_LEN_MAX, sentShort = st.sentenceLen < SENTENCE_LEN_MIN;
  const mark = bad => (bad ? '  ⚠' : '');
  console.log('--- 難易度の参考値（警告のみ） ---');
  console.log(`漢字率: ${pct(st.kanjiRate)}（目安 ${KANJI_RATE_MIN}〜${KANJI_RATE_MAX}%）${mark(kanjiLow || kanjiHigh)}`);
  console.log(`ひらがな率: ${pct(st.hiraRate)}  カタカナ率: ${pct(st.kataRate)}` +
    (kanjiLow && st.kataRate >= KATAKANA_HEAVY ? '（カタカナが多いので、漢字率の低さはテーマのせいかもしれない）' : ''));
  console.log(`一文の平均字数: ${st.sentenceLen.toFixed(1)}字（目安 ${SENTENCE_LEN_MIN}〜${SENTENCE_LEN_MAX}字）${mark(sentLong || sentShort)}`);
  console.log(`熟語率: ${pct(st.jukugoRate)}（全商の競技問題は 80〜89%。低いほど和語・かなが多い）`);
  const hirakiTotal = hiraki.reduce((a, h) => a + h.count, 0);
  console.log(`開き語: ${hirakiTotal}か所${mark(hirakiTotal > 0)}`);
  for (const h of hiraki) {
    const lines = h.lines.slice(0, HIRAKI_SHOW_LINES).join(',') + (h.lines.length > HIRAKI_SHOW_LINES ? ',…' : '');
    console.log(`  ・${h.kana}… → ${h.kanji}…  ${h.count}回  行: ${lines}`);
  }

  // ---- 漢検準2級・2級の漢字（一覧にするだけ。言い換えるかは人が決める） ----
  const kanken = findKanken(text, kankenGrades);
  console.log(`--- 漢検準2級・2級の漢字（確認用。言い換えるかは人が決める） ---`);
  console.log(kanken.length ? `${kanken.length}種` : 'なし');
  for (const k of kanken) {
    const lines = [...k.lines];
    const shownLines = lines.slice(0, HIRAKI_SHOW_LINES).join(',') + (lines.length > HIRAKI_SHOW_LINES ? ',…' : '');
    const words = [...k.words].filter(w => w !== k.char); // 1 字だけの並び（遡る、釣り など）は字そのものなので省く
    console.log(`  ・「${k.char}」${k.grade}  ${k.count}回  ${words.length ? `語: ${words.join('・')}  ` : ''}行: ${shownLines}`);
  }

  // ---- 直しの指示（モデルにそのまま貼る文面） ----
  const advice = [];
  if (totalChars < MIN_CHARS) advice.push(`本文が${totalChars}字で、${MIN_CHARS}字に足りない。内容を足して${MIN_CHARS}字以上にする。`);
  if (kanjiViolations.size) advice.push(`常用漢字でない字（${[...kanjiViolations.keys()].map(c => `「${c}」`).join('')}）を含む語を、別の語に言い換えるか、かなで書く。`);
  if (halfWidthViolations.length) advice.push('半角の英数字・記号を全角に直す。');
  if (hiraki.length) advice.push('かなで書いている次の語を漢字で書く：' +
    hiraki.map(h => `${h.kana}…→${h.kanji}…（${h.count}か所）`).join('、') + '。');
  if (kanjiLow) advice.push(`漢字率が${pct(st.kanjiRate)}で、目安（${KANJI_RATE_MIN}〜${KANJI_RATE_MAX}%）より低い。` +
    '常用漢字で書ける語は漢字で書き、説明文でふつうに使う漢語（普及・設置・導入など）も使う。');
  if (kanjiHigh) advice.push(`漢字率が${pct(st.kanjiRate)}で、目安（${KANJI_RATE_MIN}〜${KANJI_RATE_MAX}%）より高い。` +
    '中学生に難しい漢語や専門用語を、易しい言い方に改める（漢字をかなに開いて下げるのではなく、語を選び直す）。');
  if (sentLong) advice.push(`一文が平均${st.sentenceLen.toFixed(1)}字と長い。長い文を分けて、一文をおおむね30〜60字にする。`);
  if (sentShort) advice.push(`一文が平均${st.sentenceLen.toFixed(1)}字と短い。短い文が続くところをつなげて、一文をおおむね30〜60字にする。`);
  if (advice.length) {
    console.log('--- 直しの指示（モデルにそのまま貼る） ---');
    console.log('次の点を直して、本文の全文を出力し直してほしい。');
    for (const a of advice) console.log(`・${a}`);
    if (totalChars >= MIN_CHARS) console.log(`・直したあとも${MIN_CHARS}字以上を保つ。`);
  }
  return ok;
}

// --summary：1本1行で参考値を並べる
function printSummary(targets, hirakiWords, kankenGrades) {
  console.log(['漢字率', 'ひらがな', 'カタカナ', '一文', '熟語率', '開き', '準2・2級', 'ファイル'].join('\t'));
  for (const t of targets) {
    const text = fs.readFileSync(t, 'utf8');
    const st = computeStats(text);
    const hiraki = findHiraki(text, hirakiWords).reduce((a, h) => a + h.count, 0);
    const kanken = findKanken(text, kankenGrades).length; // 種類の数
    console.log([pct(st.kanjiRate), pct(st.hiraRate), pct(st.kataRate), st.sentenceLen.toFixed(1),
      pct(st.jukugoRate), String(hiraki), String(kanken), path.basename(t)].join('\t'));
  }
}

function main() {
  const args = process.argv.slice(2);
  const fixMode = args.includes('--fix');
  const summaryMode = args.includes('--summary');
  const targets = args.filter(a => a !== '--fix' && a !== '--summary');
  if (targets.length === 0) {
    console.error('使い方: node tools/check-text.js [--fix | --summary] <チェックするtxtファイル> [...複数可]');
    process.exit(1);
  }

  if (fixMode) {
    for (const t of targets) {
      const text = fs.readFileSync(t, 'utf8');
      const fixed = toFullWidthAscii(text);
      const outPath = t.replace(/\.txt$/i, '') + '.fixed.txt';
      fs.writeFileSync(outPath, fixed, 'utf8');
      console.log(`半角→全角変換したファイルを書き出しました: ${outPath}`);
    }
    return;
  }

  const hirakiWords = loadHirakiWords();
  const kankenGrades = loadKankenGrades();
  if (summaryMode) { printSummary(targets, hirakiWords, kankenGrades); return; }

  const joyoSet = loadJoyoSet();
  let allOk = true;
  for (const t of targets) {
    const ok = checkText(t, joyoSet, hirakiWords, kankenGrades);
    allOk = allOk && ok;
  }
  process.exitCode = allOk ? 0 : 1;
}

if (require.main === module) main();
module.exports = { computeStats, findHiraki, loadHirakiWords, findKanken, loadKankenGrades };
