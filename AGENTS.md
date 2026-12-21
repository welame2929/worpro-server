# JIKAGAMI（実用タイピング練習ツール）

このリポジトリは、うぇるあめの個人プロジェクト `jikagami` のコードである。
活動全体の共通コンテキスト（プロフィール、プロジェクト一覧、決定事項）は、非公開リポジトリ welame2929/welame-hub にある。
読める環境なら、作業前に welame-hub の `AGENTS.md` と `projects/jikagami.md` を読む。

## このリポジトリについて

### 構成
- Node.js 製。依存は `ws`（WebSocket）だけで、ビルド工程はない。
- `server.js`：HTTP サーバーと WebSocket サーバーを兼ねる。
  - 静的ファイルの配信：`/` は `public/index.html`、サブページは `SUB_PAGES`（`rules`・`updates`・`qa`）に列挙したものだけを配信する。画像は `public/` 直下のものに限る。
  - 課題文の配信：起動時に `public/texts/` の `.txt` を読み込んでメモリに保持し、`/api/texts`（一覧）と `/texts/<ファイル名>` で返す。課題文を追加したら、反映にはサーバーの再起動（＝再デプロイ）が要る。
  - マルチプレイ：ルームはサーバーのメモリ上にだけある（DB なし）。メッセージの種類は `WATCH_ROOMS`・`CREATE_ROOM`・`JOIN_ROOM`・`UPDATE_ROOM_SETTINGS`・`SET_READY`・`SET_TEAM`・`KICK_PLAYER`・`START_GAME`・`SUBMIT_RESULT`・`FINALIZE_RESULTS`・`RETURN_TO_LOBBY`・`CHAT_MESSAGE`。
  - ルーム一覧：公開（`isPublic`）でホストがいるルームだけを `ROOM_LIST` で配る。課題文名は、初見文のテーマが漏れるので一覧に含めない。招待リンクは `/?room=<ルームID>`。
- `public/index.html`：画面・CSS・JavaScript をすべてこの 1 ファイルに持つ（約 3,800 行）。画面は `.screen` 要素の切り替え（`showScreen()`）で遷移する。
- `public/rules.html`（ルール説明）・`public/qa.html`（Q&A）・`public/updates.html`（アップデート内容）：独立した静的ページ。
- 環境変数はプログラムからは `PORT` しか読まない。秘密情報は扱わない。

### 起動と確認
- `npm start`（＝ `node server.js`）。ポートは `PORT`、未指定なら 3000。
- Claude Code のプレビュー用設定は `.claude/launch.json`（名前 `worpro-server`、ポート 3000）。
- 自動テストはない（`npm test` は未設定）。変更はブラウザで実際に操作して確かめる。マルチプレイは 2 つ以上のタブ（ホストとゲスト）で確認する。

### デプロイ
- Railway（Hobby プラン）。GitHub 連携でデプロイされ、`main` に push すると本番に反映される。
- 本番 URL：https://worpro-server-production.up.railway.app/ （`index.html` の X シェア文面にも直書きしている）
- デプロイ・再起動でメモリ上のルームはすべて消える。日曜の練習会（14 時〜）の最中は避ける。
- `server.js` を変えたときは、本番もサーバーの再起動で初めて反映される（デプロイで再起動される）。

### 採点（3 ルール）
採点はすべてクライアント側（`public/index.html` の末尾近く）で行う。サーバーは各自が計算した結果を中継し、順位表に配るだけである。
- 共通の前処理：`prepareScoredDiff()`（入力末尾の未確定部分の除外、採点範囲の制限）→ `computeDiff()`（差分）→ `normalizeDiffBoundaries()` → `buildSegments()`。全体のまとめは `scoreAll()`。
- エラーの数え方：`countWarpro()`・`countMainichi()`・`countIntersteno()`。
- 得点：`pointsWarpro()`・`pointsMainichi()`（特別点は `mainichiBonusRate()`・`mainichiBonus()`）・`pointsIntersteno()`。結果画面の計算式の文面は `scoreFormulaText()` で、得点計算と同じ式を書き下している。両者は必ず一緒に直す。
- 失格ライン・正確賞：定数 `DQ_WARPRO_MISS`・`DQ_MAINICHI_MISS`・`DQ_INTERSTENO_RATE`・`ACCURACY_AWARD_CHARS`。
- ルールの説明文は `public/rules.html` にある。採点を変えたら説明も合わせる。

### 課題文
- 置き場所：`public/texts/YYYYMMDD_課題N_テーマ.txt`（例：`20261206_課題1_防風林.txt`）。日付は練習会の日。
- 配信前の下書きは `drafts/YYYYMMDD_課題N`（テーマなし。テーマは参加者へのネタバレになる）。`.gitignore` で公開しない。
  配信後は `tools/publish-texts.js` で改名・配置・検査・commit まで行う。
- 中身：UTF-8 の本文だけ（タイトル行は入れない）。段落の頭は全角スペース 1 つ。改行はプレイ中の Enter に当たる。
- 作成要件：3,500 字以上、常用漢字の範囲、全角文字のみ（半角英数字・記号を入れない）。新しく作る課題文は `tools/check-text.js` で確かめる。2026 年 7〜8 月ごろまでの課題文には、この要件を満たさないものも多い。
- 生成に使うプロンプトの定型文と、作成から確認までの流れは `tools/text-prompt.md` にある。
- 難易度は漢字率などの参考値で見る（目安は漢字率 33〜38%）。2026 年 9〜12 月の課題文は、かなに開いた語が多く、漢字率が 25〜30% 前後と低い。
- 画面の課題文一覧は、ファイル名の日付で月ごと・公開日ごとにまとめて表示する（`parseTextName()`）。命名規則に合わないファイルは「その他」に入る。
- 動作確認用のサンプル（日本国憲法）は、ファイルではなく `index.html` の `SAMPLE_TEXTS` に埋め込んである。

### tools/
- `tools/check-text.js`：課題文の機械チェック（3,500 字以上か、常用漢字表外の漢字がないか、半角文字がないか）。
  - `node tools/check-text.js <txt> [...]` で確認する。`--fix` を付けると、半角英数字・記号を全角に直した `<元の名前>.fixed.txt` を書き出す。
  - 合否のほかに、難易度の参考値（漢字率・ひらがな率・カタカナ率・一文の平均字数・熟語率・開き語）を出す。参考値は警告だけで、終了コードには影響しない。
  - 合否で落ちたものや目安を外れたものがあれば、モデルにそのまま貼れる「直しの指示」を出す。
  - 漢検の準2級・2級に配当された漢字（常用漢字の中でも難しめの字）を使っていれば、級・回数・語・行を一覧にする。禁止ではなく、言い換えるかは人が決めるので、直しの指示には入れない。
  - `--summary` を付けると、1 本 1 行で参考値だけを並べる（過去の課題文との見比べ用）。
  - 語彙の難しさは判定できないので、人が読んで確かめる。
- `tools/hiraki-words.txt`：開き語の一覧（常用漢字で書けるのにかなで書かれやすい語）。`check-text.js` が使う。書式はファイル冒頭にある。
- `tools/kanken-kanji.txt`：漢検の準2級（328 字）・2級（185 字）の配当漢字の一覧。`check-text.js` が使う。出典は日本漢字能力検定協会の級別漢字表（2020 年度からの配当）。
- `tools/publish-texts.js`：配信後の公開作業を 1 コマンドにまとめる。
  - `node tools/publish-texts.js` で `drafts/` の `YYYYMMDD_課題N`（テーマなし）を拾い、課題ごとにテーマを尋ね、
    `YYYYMMDD_課題N_テーマ.txt` に改名して `public/texts/` へ移し、`git add`・commit まで行う。push は確認してから。
    最後に X の配信終了ポストの文面を出す（参考スコアの欄は空けてある）。
  - 置く前に必ず `check-text.js` の検査を通し、1 本でも落ちたら何も書かずに中止する。回避する方法は用意していない。
  - `--dry-run` で書き込みも commit もせず結果だけ見られる。ファイルを引数で直接渡してもよい。
  - 同名のファイルが `public/texts/` にあるときは上書きせず中止する。
- `tools/joyo-kanji.txt`：上のチェックが使う常用漢字の一覧。

### バージョン表記
- アップデートを出すときは、`index.html` のフッター（`footer-version`、現在 v1.1.6）と `public/updates.html` の更新履歴を合わせて更新する。

## 返答と記録
- 本人への返答は日本語・常体（である調）。
- 意味のある作業の区切りで、welame-hub の `reports/TEMPLATE.md` の形の報告を作る。
  welame-hub に書き込めない環境なら、報告を本人に渡す（本人が管理役のチャットに貼る）。
