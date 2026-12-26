# 人狼の村オンライン（単体サーバー版）

Muse Space版「人狼の村オンライン」を、Museランタイムに依存しない単体構成に移植したものです。
公開リンクのiframe埋め込みではマイクが委譲されずボイスチャットが使えなかったため、外部サーバーに置いて
**トップレベル（埋め込みなし）で開ける**ようにするのが目的です。

## 構成

- **サーバー**: Node.js（依存はビルド時にバンドル済み。実行時はNodeだけあればOK）
  - `POST /actions {action, args}` でゲームロジックを実行（部屋・ルームコード・役職配布・
    夜行動・投票・決選投票・ハンター道連れ・勝敗判定・AI補充・チャット・ボイスシグナリング）
  - ビルド済みクライアントを静的配信
  - データはインメモリ。`DATA_FILE` 環境変数でJSONファイルに永続化も可能（再起動後も部屋が残る）
- **クライアント**: React + Three.js（3D村・番号バッジ付きアバター）。Space版とほぼ同一
- **ボイスチャット**: WebRTCメッシュ。昼は生存者同士・夜は人狼同士・霊界は死亡者同士・
  ロビー/終了後は全員、と聞こえる相手が自動で切り替わります。
  STUNに加えて無料公開TURN（OpenRelay）も設定済みです。

## ローカルで動かす

```sh
npm install
npm run build
npm start          # http://localhost:3000
```

注意: `http://localhost` 以外のHTTPではブラウザがマイクを許可しません（WebRTCにはHTTPS必須）。
ローカル確認はゲーム進行までで、ボイスはHTTPSで公開してから試してください。

環境変数:

| 変数 | 意味 |
|---|---|
| `PORT` | 待ち受けポート（既定3000。Render/Fly.io/Railwayは自動で設定します） |
| `DATA_FILE` | 永続化JSONのパス（例 `/data/jinro.json`）。未設定ならインメモリのみ |

## ホスティング候補の比較（2026年12月時点の公開情報）

前提: このゲームは「友達9人でたまに遊ぶ」用途なので、常時起動は不要。ただし
**HTTPSが必須**（マイク許可のため）で、無料枠のスリープ明けに部屋データが消える点に注意。

| 候補 | 費用 | HTTPS | スリープ | 備考 |
|---|---|---|---|---|
| **Render**（推奨・手軽） | 無料枠あり。常時起動は$7/月〜 | 自動 | 無料は15分無アクセスで停止、復帰に約1分 | GitHub連携でデプロイが一番簡単。無料は永続ディスク不可＝再起動で部屋は消える（遊ぶ直前に起こせば問題なし） |
| **Fly.io**（推奨・東京リージョン） | カード登録で月$5分の無料枠。512MB常時起動で約$3.69/月 | 自動 | auto_stop設定でアイドル停止→数秒で復帰 | 東京（nrt）リージョンが選べて遅延が小さい。Volumeを付ければ`DATA_FILE`で永続化可。CLI操作が必要 |
| Railway | 試用クレジット後、$5/月〜の従量 | 自動 | プランによる | UIは簡単だが無料枠は実質試用のみ |
| Koyeb | 無料枠あり（小さいインスタンス） | 自動 | 無料はアイドルで停止 | Renderに似た使い勝手 |
| Oracle Cloud Always Free | 無料VM（要カード登録・審査あり） | 自分で設定（Caddy等） | なし | 完全無料で常時起動できるが、OS・TLS・更新を全部自分で管理。玄人向け |
| 自宅サーバー/VPS | VPSなら月数百円〜 | 自分で設定 | なし | さくらのVPS等。Dockerが使えればこのZIPがそのまま動く |

おすすめは、**まずRender無料枠で試して、スリープ明けの1分待ちが気になったらFly.io（東京・月$5枠内）か
Render有料（$7/月）へ**、という順番です。

## デプロイ手順

### Render（GitHub連携）

1. このフォルダをGitHubリポジトリにpushする
2. Renderにサインアップし、New → Blueprint でリポジトリを選ぶ（同梱の `render.yaml` が読まれます）
   - Blueprintを使わない場合は New → Web Service → Docker を選び、Health Check Path に `/healthz`
3. デプロイが終わると `https://jinro-online-xxxx.onrender.com` のようなURLが発行されます
4. 遊ぶ前に一度URLを開いて起こしておく（無料枠は約1分かかります）

### Fly.io（CLI）

```sh
# flyctl をインストール後
fly auth signup        # カード登録で月$5枠
fly launch --no-deploy # アプリ名を決める（fly.toml の app を書き換えても可）
fly deploy --ha=false  # 1台だけ起動（無料枠内に収める）
```

永続化したい場合:

```sh
fly volumes create jinro_data --region nrt --size 1
# fly.toml の [mounts] のコメントを外し、[env] に DATA_FILE = "/data/jinro.json" を追加
fly deploy --ha=false
```

### Dockerが使える任意のサーバー（VPS等）

```sh
docker build -t jinro-online .
docker run -d --restart unless-stopped -p 3000:3000 \
  -v jinro-data:/data -e DATA_FILE=/data/jinro.json jinro-online
```

この場合HTTPS化は別途必要です（Caddyのリバースプロキシが手軽: `caddy reverse-proxy --from game.example.com --to localhost:3000`）。

## Androidアプリの接続先を差し替える

既存アプリ（`jinro-android-project.zip`）はWebViewで公開リンクを開く方式です。
外部サーバー版に向け直すには、`app/src/main/java/ai/muse/jinro/MainActivity.java` の2か所を書き換えて再ビルドします。

```java
private static final String GAME_URL =
        "https://jinro-online-xxxx.onrender.com/";   // ← デプロイ先URL
private static final String ALLOWED_HOST = "jinro-online-xxxx.onrender.com"; // ← そのホスト名
```

- `ALLOWED_HOST` はマイク許可を与えてよいオリジンの絞り込みです。必ずデプロイ先のホスト名に合わせてください
  （サブドメインも許可されます）。
- 再ビルドはAndroid Studioでプロジェクトを開いて Run / Build APK。署名を前回と同じにすれば上書きインストールできます。
- 外部サーバー版はトップレベル表示になるので、埋め込みによるマイクブロックは起きません。

## 制限事項・注意

- **ボイスの実機確認は未実施**です。シグナリング（参加・offer中継）はローカルで検証済みですが、
  実際のマイク通話はHTTPS公開後に実機で確認してください。
- 無料公開TURN（OpenRelay）は共用サービスのため、混雑時に不安定な場合があります。
  安定させたい場合は自前TURN（coturn）や有料TURNへの差し替えを検討してください
  （`client/src/voice.ts` の `ICE_SERVERS`）。
- 部屋データは既定でインメモリです。サーバー再起動・スリープ明けで進行中の部屋は消えます。
  遊んでいる最中はアクセスが続くのでスリープしません。
- Space版の最新ボイス改善（接続診断パネル等）はこのZIPの元ソースより後の変更のため含まれていません。
  マイク許可の自動再試行・信号表示など、ZIP時点の改善は含まれています。
- 認証はありません。URLとルームコードを知っている人は誰でも入室できます。友達内での利用を想定しています。
