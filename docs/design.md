# 設計書：turnlens

要件は [requirements.md](./requirements.md) を参照。

## 1. 技術スタック

- **言語 / ランタイム**：TypeScript 5.x / Node.js 24+（ESM）
- **実行時依存**：なし（Node.js 標準ライブラリ `node:fs`, `node:path`, `node:os`, `node:util` のみ）
  - 起動が軽く、配布時（将来的な `npx` 等）の依存トラブルを避けるため
- **開発時依存**：`typescript`, `@types/node`
- **テスト**：Node.js 組み込みテストランナー（`node --test`）

## 2. ディレクトリ構成

集計コア（プロバイダ固有パーサー＋共通データモデル）と表示層（フォーマッタ）を分離し、他CLI追加時は `src/providers/<cli>/` を足すだけで済む構成にする。

```text
src/
  cli.ts                 # エントリポイント（引数パース・実行制御・シグナル処理）
  types.ts               # CLI共通データモデル（TurnRecord, SessionTotals 等）
  formatters/
    text.ts              # 人間向けログ流し型フォーマッタ
    json.ts              # 1ターン=1行のJSONLフォーマッタ
  providers/
    types.ts             # プロバイダ共通インターフェース
    paths.ts             # パス正規化・cwd判定・JSONL走査の共通ユーティリティ
    jsonl-watcher.ts     # 共通の堅牢 JSONL リアルタイム監視エンジン
    codex/
      paths.ts           # ~/.codex/sessions 探索と session_meta 読み取り
      parser.ts          # Codex JSONL → TurnRecord 変換ステートマシン
      watcher.ts         # CodexWatcher（JsonlDirectoryWatcher ラッパー）
    claude/
      paths.ts           # ~/.claude/projects 探索とヘッダ読み取り・subagents 除外
      parser.ts          # Claude Code JSONL → TurnRecord 変換（message.id 重複排除）
      watcher.ts         # ClaudeWatcher（JsonlDirectoryWatcher ラッパー）
test/
  cli.test.ts            # CLI E2Eテスト
  codex-parser.test.ts   # Codex パーサーテスト
  codex-watcher.test.ts  # 共通ウォッチャー・置き換え・切り詰め・異常系テスト
  claude-parser.test.ts  # Claude Code パーサーテスト
  claude-watcher.test.ts # Claude Code ウォッチャーテスト
  formatters.test.ts     # テキスト・JSONL出力テスト
```

## 3. CLI インターフェース

```text
turnlens [options]
```

| オプション | 既定値 | 説明 |
| --- | --- | --- |
| `--provider <name>` | `all` | 監視対象 CLI（`all`, `codex`, `claude`） |
| `--all` | `false` | 全プロジェクトのアクティブセッションを監視する（未指定時は `cwd` 一致のみ） |
| `--json` | `false` | 1ターン完了ごとに JSONL 形式で標準出力へ書き出す |
| `--history` | `false` | 起動時点で完了済みの既存ターンも出力してからリアルタイム追従する |
| `--file <path>` | なし | 指定した JSONL ログを直接読み込む（デバッグ・単発確認向け） |
| `--interval <ms>` | `500` | ログ差分チェック間隔（ミリ秒） |
| `--help`, `-h` | - | ヘルプ表示 |
| `--version`, `-v` | - | バージョン表示 |

## 4. データモデル（共通フォーマット）

```ts
export interface TokenUsage {
  input_new: number;
  cache_creation: number;
  cache_read: number;
  output: number;
  reasoning?: number;
}

export interface SessionTotals {
  turns: number;
  tokens: TokenUsage;
}

export interface TurnRecord {
  provider: string;
  session_id: string;
  turn: number;
  turn_id: string;
  status: "completed" | "aborted";
  prompt_preview: string;
  model: string | null;
  api_calls: number;
  duration_sec: number;
  tokens: TokenUsage;
  tools: Record<string, number>;
  session_totals: SessionTotals;
}
```

## 5. Codex プロバイダ設計

### 5.1 イベントと集計の対応

| 項目 | 取得元イベント | 算出ルール |
| --- | --- | --- |
| セッション属性 | `session_meta` | `session_id`, `cwd`, `thread_source` を取得。MVPでは `thread_source === "user"`（未設定時は `source` が文字列）を対象とし、サブエージェント・レビュー用スレッドを除外 |
| ターン開始・モデル | `event_msg(task_started)` / `turn_context` | `turn_id` でターン状態を初期化し、`model` を記録 |
| ユーザー発言抜粋 | `event_msg(item_completed)` の `UserMessage` | テキストを1行化し先頭30文字程度にトリミング |
| APIコール・トークン | `token_usage_record` | `turn_id` ごとにレコード数を `api_calls` として加算。`input_new = max(0, input_tokens - cached_input_tokens)`、`cache_read = cached_input_tokens`、`cache_creation = cache_write_input_tokens`、`output = output_tokens`、`reasoning = reasoning_output_tokens`。古いログで `token_usage_record` が無い場合のみ `event_msg(token_count)` にフォールバック |
| ツール内訳 | `event_msg(item_completed)` | `CommandExecution` → `exec`、`FileChange` → `file_edit`、`McpToolCall` → `mcp:<server>/<tool>`、`CollabAgentToolCall` → `agent`、`WebSearch` / `Extension(kind: "web.search")` → `web_search`（その他 `Extension` は `kind` を集計） |
| ターン完了・秒数 | `event_msg(task_complete)` / `event_msg(turn_aborted)` | `duration_ms / 1000` を `duration_sec` とし、完成した `TurnRecord` を emit |

### 5.2 リアルタイム監視とセッション追従

- **読み取り専用・チャンク差分読み込み**：各ファイルに対して読み込み済みバイト位置（`offset`）と未完行 `Buffer` を保持し、64KB チャンク単位で増分を読み取る。`0x0a`（改行バイト）で切り出してから UTF-8 デコードするため、日本語などマルチバイト文字の途中分割でも文字化けしない。ファイル縮小・切り詰め時は先頭からリセットする。
- **周期分離ポーリング**：macOS の `fs.watch` 取りこぼしを避け、追跡中ファイルの差分確認（`--interval` 既定 500ms）と新規セッションファイルの探索（3000ms）を分離して常駐負荷を抑える。
- **起動時の同期**：既存セッションを発見した際は先頭から全行をパーサーに流して `session_totals` とターン番号を正確に復元し、`--history` 未指定時は同期中に emit された過去ターンを表示せず捨てる。
- **セッション自動切替**：`realpath` 正規化後の `cwd` が完全一致する新しい `rollout-*.jsonl` が作られた場合、自動で新セッションへ追従する。
