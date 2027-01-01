# turnlens

Per-turn metrics visualizer for AI coding CLIs.

ユーザーの発話から AI の最終返答までの「1往復（1ターン）」を区切りとして、裏側で走った複数回の API コール・トークン消費量・ツール呼び出し内訳をリアルタイムに可視化する CLI ツールです。

## 対応 CLI

| CLI | 状態 | ログソース |
| --- | --- | --- |
| Codex CLI | 対応済み | `~/.codex/sessions/**/*.jsonl`（読み取り専用） |
| Claude Code | 対応済み | `~/.claude/projects/**/*.jsonl`（読み取り専用） |

## 動作要件

- Node.js 22 以上

## インストール / 実行

### クローンせずに試す（`npx`）

```bash
npx github:hyogamurase22/turnlens
```

### ローカルに `turnlens` コマンドとして登録する

```bash
git clone https://github.com/hyogamurase22/turnlens.git
cd turnlens
npm install
npm link
```

## 使い方

```bash
# カレントディレクトリの Codex / Claude Code セッションを両方リアルタイム監視
turnlens

# 片方の CLI のみ監視（codex / claude / all）
turnlens --provider claude
turnlens --provider codex

# 全プロジェクトのセッションを横断監視
turnlens --all

# 起動前の既存ターンも含めて表示してから監視
turnlens --history

# 1ターン = 1行の JSONL で出力
turnlens --json

# 特定のセッションログを単発ダンプ（プロバイダは自動判別）
turnlens --file ~/.codex/sessions/YYYY/MM/DD/rollout-....jsonl --history --once
```

> 注記: Claude Code では `turn_duration` が記録されなかった未完了の最終ターンは、次のユーザー発話が到着するまで出力されません（`--history --once` 実行時も同様）。

### 出力例

```text
[Turn #4 | claude | claude-sonnet-5-5 (medium) | 5 calls | 14.2s] "ログのパーサーを修正してテストを..."
Tokens  : in 12,450 | cache_w 4,200 | cache_r 48,200 | out 1,180
Tools   : exec x3 | web_search x2
Session : 4 turns | in 41,200 | cache_r 160,500 | out 4,920
```

## テスト

```bash
npm test
```

## ドキュメント

- 要件定義書: [docs/requirements.md](docs/requirements.md)
- 設計書: [docs/design.md](docs/design.md)
