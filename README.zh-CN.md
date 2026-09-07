# valine-cf

[English](README.md) | 中文

[Valine](https://valine.js.org/) 的 Cloudflare 替代后端。LeanCloud 即将停止服务（2027-01-12），这个项目可以让你不改前端代码，继续沿用熟悉的 Valine 评论系统。

Valine 1.5.x 通过一套简单的 REST API 与 LeanCloud 通信。`valine-cf` 用 **Cloudflare Workers + D1 + R2** 重新实现了这套 API。你只需要改 Valine 初始化配置里的一个字段。

---

## 准备工作

- Cloudflare 账号（个人站点免费版足够）
- 已安装 [Node.js](https://nodejs.org/) 和 [Wrangler](https://developers.cloudflare.com/workers/wrangler/install-and-update/)
- 从 LeanCloud 后台下载的数据导出包（`.tar.gz`）

---

## 1. 安装依赖

```bash
git clone https://github.com/YOUR_USERNAME/valine-cf.git
cd valine-cf
npm install
```

## 2. 配置 `wrangler.toml`

编辑 `wrangler.toml`，替换其中的占位符：

```toml
[vars]
APP_ID = "你的 leancloud-app-id"
IMAGE_BASE_URL = "https://你的-r2-公开域名.example.com"

[[d1_databases]]
database_name = "你的-d1-数据库名"
database_id = "你的-d1-数据库-id"

[[r2_buckets]]
bucket_name = "你的-r2- bucket-名"
```

- `APP_ID` 就是你现在传给 `new Valine({...})` 的 `appId`。
- `IMAGE_BASE_URL` 是 R2 的公开访问地址，用于存放评论里的内嵌图片。如果留空，图片会通过 Worker 自身提供（会消耗 Worker 请求）。

## 3. 创建 D1 数据库

```bash
wrangler d1 create 你的-d1-数据库名
```

命令会返回 `database_id`，把它填回 `wrangler.toml`。

然后创建数据表和索引：

```bash
wrangler d1 execute 你的-d1-数据库名 --remote --file=schema.sql
```

> 第 7 步的 `import_to_d1.py` 在导入前会自动执行 `schema.sql`——只有在没有历史数据、直接全新开始，或者用 `--dry-run`/`--skip-wrangler` 运行导入脚本时，才需要在这里手动执行。

## 4. 创建 R2 存储桶

```bash
wrangler r2 bucket create 你的-r2-bucket-名
```

如果你想用自定义域名（如 `https://images.example.com`）访问图片，请在 Cloudflare 控制台把域名绑定到该 bucket，并把域名填进 `IMAGE_BASE_URL`。

## 5. 设置 LeanCloud appKey 为密钥

```bash
wrangler secret put APP_KEY
# 输入你目前传给 new Valine({...}) 的 appKey
```

## 6. 部署 Worker

```bash
wrangler deploy
```

部署成功后记录下 URL，例如 `https://valine-cf.your-subdomain.workers.dev`。

## 7. 导入现有 LeanCloud 数据

```bash
python import_to_d1.py /path/to/leancloud-export.tar.gz --db-name 你的-d1-数据库名
```

脚本会自动解压 `.tar.gz`、生成 D1 SQL 文件，并调用 `wrangler d1 execute` 导入。超过 D1 单条大小限制的评论会被保存到 `skipped_comments.json`，方便后续处理。

> **升级已有部署？** 如果你的数据库创建于这些优化之前，请执行对应的一次性迁移：
>
> ```bash
> # has_img_data 列 + 部分索引 + (url, created_at) 复合索引
> wrangler d1 execute 你的-d1-数据库名 --remote --file=migration_perf.sql
> # url_stats 计数缓存（分页计数 O(1)，不再对全部评论 COUNT(*)）
> wrangler d1 execute 你的-d1-数据库名 --remote --file=migration_count_cache.sql
> ```

## 8. 让 Valine 指向新后端

在你网站的 Valine 初始化代码里加上 `serverURLs`：

```js
new Valine({
  el: '#vcomments',
  appId: '你的 leancloud-app-id',
  appKey: '你的 leancloud-app-key',
  serverURLs: 'https://valine-cf.your-subdomain.workers.dev',
  // ... 其他配置保持不变
});
```

刷新页面，评论、楼中楼回复和访问量统计都会照常工作。

---

## 简要原理

- `GET /1.1/classes/Comment` / `POST /1.1/classes/Comment`：评论列表与提交。
- `GET /1.1/cloudQuery`：获取嵌套回复。
- `GET/POST /1.1/classes/Counter` 和 `PUT /1.1/classes/Counter/:id`：访问量统计。
- 新评论里的 `data:` 内嵌图片会被自动提取、上传到 R2，并替换为公开 URL。
- 定时任务每 5 分钟扫描一次已有评论，迁移剩余的内嵌图片。

完整 API 映射见 `src/index.ts`。

---

## 许可证

MIT
