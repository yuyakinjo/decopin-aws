# decopin-aws

Python 製の [aws-cli](https://github.com/aws/aws-cli) v2 を、Bun / TypeScript と
[decopin-cli](https://github.com/yuyakinjo/decopin-cli) で置き換えるプロジェクト。

**現在は仕様だけがあり、実装はまだ無い。**

置き換えたかどうかは、人や LLM が宣言するのではなく、本物の `aws` と比べた記録から
機械が判定する。上流が変われば、影響を受けたコマンドの判定は自動で外れる。

| 読むもの | 内容 |
| --- | --- |
| [docs/spec.md](docs/spec.md) | 仕組みの仕様。台帳、証拠、状態、上流の追跡、作業手順 |
| [docs/decisions.md](docs/decisions.md) | なぜそうしたか |
| [schemas/](schemas/) | 台帳・ケース・証拠・免除の JSON Schema |
| [examples/](examples/) | 各 JSON の例 (値は架空) |
| [AGENTS.md](AGENTS.md) | LLM エージェントが守る手順 |

aws-cli は Apache License 2.0 で配布されている。このリポジトリは AWS の公式製品ではない。
