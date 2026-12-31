import { mkdirSync } from "node:fs";
import path from "node:path";
import { ActivityStore } from "./activities";
import { ArticleService, ArticleStore } from "./articles";
import { createSiliconFlowAsr } from "./asr";
import { getAsrChunkSeconds, getDataDir, getRetentionDays } from "./config";
import { openDb, type Db } from "./db";
import { applyDataFixes } from "./migration";
import { GenerationService, GenerationStore } from "./generations";
import { JobStore, JobWorker } from "./jobs";
import { runArticleJob } from "./article-jobs";
import { runReviewJob, ReviewStore } from "./reviews";
import { createOpenAiCompatibleLlm } from "./llm";
import { failOrphanTasks, purgeExpiredMedia, type MaintenanceDeps } from "./maintenance";
import { QaService, QaStore } from "./qa";
import { ShareStore } from "./shares";
import { TaskRunner } from "./runner";
import { loadGlossary } from "./terminology";
import { createYtDlpProvider, type SourceProvider } from "./source";
import { TaskStore } from "./tasks";
import { errorFields, logError, logInfo, logWarn } from "./log";

export interface Runtime extends MaintenanceDeps {
  db: Db;
  store: TaskStore;
  runner: TaskRunner;
  generations: GenerationStore;
  generationService: GenerationService;
  articles: ArticleStore;
  articleService: ArticleService;
  activities: ActivityStore;
  jobs: JobStore;
  worker: JobWorker;
  qa: QaStore;
  qaService: QaService;
  reviews: ReviewStore;
  shares: ShareStore;
  dataDir: string;
  source: SourceProvider;
}

/**
 * Runtime 结构版本：增删公开成员（如给 TaskRunner 加方法）时必须 +1。
 * dev 模式下 HMR 只替换模块、不清 globalThis，旧实例会与旧类一起留在内存里；
 * 不做版本校验就会出现「代码已是新的、拿到的 runner 还是旧的」——
 * 例如调用 runner.isQueueFull() 抛 "is not a function"。
 */
export const RUNTIME_VERSION = 5;

interface CachedRuntime {
  version: number;
  runtime: Runtime;
}

// worker 生命周期挂在 globalThis 上，与 runtime 一起重建
const globalWorker = globalThis as { __v2tWorker?: JobWorker };

// dev 模式下 HMR 会重建模块，用 globalThis 保住单例连接、队列与定时器
const globalForV2t = globalThis as {
  __v2tRuntime?: CachedRuntime;
  __v2tPurgeTimer?: ReturnType<typeof setInterval>;
};

const PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function getRuntime(): Runtime {
  // 版本不符（HMR 后代码已更新）则重建，避免复用缺少新方法的旧实例
  const cached = globalForV2t.__v2tRuntime;
  if (cached && cached.version !== RUNTIME_VERSION) {
    logWarn("runtime version changed; rebuilding", {
      from: cached.version,
      to: RUNTIME_VERSION,
    });
    // 旧 SQLite 连接与定时器需要显式释放：新实例会重新打开同一 DB 文件
    // 先停定时器再关连接，避免 purge 回调访问已关闭的数据库
    if (globalForV2t.__v2tPurgeTimer) {
      clearInterval(globalForV2t.__v2tPurgeTimer);
      globalForV2t.__v2tPurgeTimer = undefined;
    }
    // worker 先停（abort 当前 job、置内存标志），残留由下次启动 reap 兜底
    globalWorker.__v2tWorker?.stop();
    globalWorker.__v2tWorker = undefined;
    cached.runtime.db.close();
    globalForV2t.__v2tRuntime = undefined;
  }
  if (!globalForV2t.__v2tRuntime) {
    const dataDir = getDataDir();
    mkdirSync(path.join(dataDir, "tasks"), { recursive: true });
    const db = openDb(path.join(dataDir, "v2t.db"));
    // 一次性数据改判必须先于任何后台执行启动（14 号票）
    applyDataFixes(db);
    const store = new TaskStore(db);
    const source = createYtDlpProvider();
    const llm = createOpenAiCompatibleLlm();
    // 术语表仅在 runtime 初始化时读取一次；修改术语表后需重启服务生效
    const glossary = loadGlossary();
    const runner = new TaskRunner({
      store,
      dataDir,
      asr: createSiliconFlowAsr(),
      source,
      chunkSeconds: getAsrChunkSeconds(),
      glossary,
      llm,
    });
    const generations = new GenerationStore(db);
    const generationService = new GenerationService({ store: generations, llm });
    const articles = new ArticleStore(db);
    const activities = new ActivityStore(db);
    const jobs = new JobStore(db);
    const articleService = new ArticleService({
      store: articles,
      llm,
      activities,
      glossary,
      readFrame: async (file) => {
        const { readFile } = await import("node:fs/promises");
        const bytes = await readFile(file).catch(() => null);
        if (!bytes) return null;
        return `data:image/jpeg;base64,${bytes.toString("base64")}`;
      },
    });
    const reviews = new ReviewStore(db);
    const worker = new JobWorker({
      jobs,
      run: (job, signal, emit) => {
        if (job.kind === "review") {
          // 10 号票：审稿 job。单次 LLM 调用，只写 article_reviews，不碰文章正文。
          return runReviewJob(
            {
              reviews,
              llm,
              dataDir,
              articleContent: async (articleId) => articles.get(articleId)?.content ?? null,
            },
            job,
            signal,
            emit,
          );
        }
        return runArticleJob({ jobs, articles, articleService, dataDir }, job, signal, emit);
      },
    });
    const qa = new QaStore(db);
    const qaService = new QaService({ store: qa, llm });
    const shares = new ShareStore(db);
    const runtime: Runtime = {
      db,
      store,
      runner,
      generations,
      generationService,
      articles,
      articleService,
      activities,
      jobs,
      worker,
      qa,
      qaService,
      reviews,
      shares,
      dataDir,
      source,
    };
    globalForV2t.__v2tRuntime = { version: RUNTIME_VERSION, runtime };
    // 后台执行：先数据改判（已在 openDb 后完成）再启动 worker（08 号票）
    globalWorker.__v2tWorker = worker;
    worker.start();

    logInfo("runtime initialised", {
      data_dir: dataDir,
      retention_days: getRetentionDays(),
      node: process.version,
    });

    // 启动收口：孤儿任务标记失败（串行队列是内存态，重启即丢失）
    const orphans = failOrphanTasks(store);
    if (orphans > 0) logWarn("orphan tasks marked failed", { count: orphans });

    // 媒体保留期清理：启动时一次 + 每日一次（转录与文案永久保留）
    const deps: MaintenanceDeps = { store, generations, articles, activities, qa, jobs, reviews, dataDir };
    const runPurge = () =>
      purgeExpiredMedia(deps, { retentionDays: getRetentionDays() })
        .then((count) => {
          logInfo("media purge completed", {
            removed: count,
            retention_days: getRetentionDays(),
          });
        })
        .catch((err) => {
          logError("media purge failed", errorFields(err));
        });
    void runPurge();
    if (!globalForV2t.__v2tPurgeTimer) {
      globalForV2t.__v2tPurgeTimer = setInterval(() => void runPurge(), PURGE_INTERVAL_MS);
      globalForV2t.__v2tPurgeTimer.unref?.();
    }
  }
  return globalForV2t.__v2tRuntime.runtime;
}
