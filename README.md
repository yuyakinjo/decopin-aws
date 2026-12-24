# decopin-aws

Python 製の [aws-cli](https://github.com/aws/aws-cli) v2 を、Bun / TypeScript と
[decopin-cli](https://github.com/yuyakinjo/decopin-cli) で置き換えるプロジェクト。

**検証の仕組みはケースの生成まで。置き換えたコマンドはまだ無い。**
検証と並行して、実装を `unsafe` (実装済み・未検証) として増やしていく。`unsafe` のコマンドは、
`DECOPIN_AWS_UNSAFE=1` を設定したときだけ動かす。

```sh
bun install
bun flow sync                      # 最新の上流を取り込み、台帳とケースの目録を作り直す
bun flow sync --report report.md   # 前の版との差分も書き出す
bun flow cases sqs/send-message    # 生成したケースの中身を見る
bun flow check                     # 台帳と目録の形式と、手での編集が無いことを調べる
bun run test                       # 単体テスト
bun run test:upstream              # 本物の上流 2 版での検証 (初回は約 260MB を取得する)
```

[uv](https://docs.astral.sh/uv/) と `git`、`unzip`、`diff` が要る。上流の Python は台帳とケースを作るときだけ動かし、
AWS には接続しない。取得したものは `.cache/` に置く。

置き換えたかどうかは、人や LLM が宣言するのではなく、本物の `aws` と比べた記録から
機械が判定する。上流が変われば、影響を受けたコマンドの判定は自動で外れる。

| 読むもの | 内容 |
| --- | --- |
| [docs/spec.md](docs/spec.md) | 仕組みの仕様。台帳、証拠、状態、上流の追跡、作業手順 |
| [docs/decisions.md](docs/decisions.md) | なぜそうしたか |
| [ledger/](ledger/) | 台帳。1 コマンド 1 行 (`flow sync` だけが書く) |
| [cases/generated/](cases/generated/) | 生成したケースの目録。1 コマンド 1 行 (`flow sync` だけが書く) |
| [schemas/](schemas/) | 台帳・ケース・証拠・免除の JSON Schema |
| [examples/](examples/) | 各 JSON の例 (値は架空) |
| [AGENTS.md](AGENTS.md) | LLM エージェントが守る手順 |

## ライセンス

[Apache License 2.0](LICENSE)。台帳は、同じライセンスの aws-cli から作っている ([NOTICE](NOTICE))。
このリポジトリは AWS の公式製品ではない。
