# turnlens

Per-turn metrics visualizer for AI coding CLIs.

ユーザーの発話から AI の最終返答までの「1往復（1ターン）」を区切りとして、裏側で走った複数回の API コール・トークン消費量・ツール呼び出し内訳・API 定価換算コスト（USD 参考値）をリアルタイムに可視化する CLI ツールです。

## 対応 CLI

| CLI | 状態 | ログソース |
| --- | --- | --- |
| Codex CLI | 対応済み | `~/.codex/sessions/**/*.jsonl`（読み取り専用） |

## 動作要件

- Node.js 22 以上

## セットアップ

```bash
npm install
npm run build
```

## 使い方

```bash
# カレントディレクトリの Codex セッションをリアルタイム監視（別ペイン常駐向け）
node dist/src/cli.js

# 全プロジェクトのセッションを横断監視
node dist/src/cli.js --all

# 起動前の既存ターンも含めて表示してから監視
node dist/src/cli.js --history

# 1ターン = 1行の JSONL で出力
node dist/src/cli.js --json

# 特定のセッションログを単発ダンプ
node dist/src/cli.js --file ~/.codex/sessions/YYYY/MM/DD/rollout-....jsonl --history --once
```

### 出力例

```text
[Turn #4 | 5 calls | 14.2s] "ログのパーサーを修正してテストを..."
Tokens  : in 12,450 | cache_w 0 | cache_r 48,200 | out 1,180
Tools   : exec x3 | web_search x2
Cost    : token $0.06 + tools $0.02 = $0.08
Session : 4 turns | in 41,200 | cache_r 160,500 | out 4,920 | $0.31
```

## テスト

```bash
npm test
```

## ドキュメント

- 要件定義書: [docs/requirements.md](docs/requirements.md)
- 設計書: [docs/design.md](docs/design.md)
